"""API HTTP cho các góc nhìn M4: Lịch sử Git (`/git/hotspots`), Học dự án (`/study`, `/study/progress`), và Xuất báo cáo tổng hợp (`/report/bundle`)."""
from __future__ import annotations

import base64
import re
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, ConfigDict, Field

from nexgraph_engine.analysis.history.hotspots import build_git_history
from nexgraph_engine.analysis.overview.profile import build_overview
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.analysis.report.bundle_export import (
    build_report_bundle_docx,
    build_report_bundle_html,
)
from nexgraph_engine.analysis.study.builder import build_study_plan
from nexgraph_engine.core.schema.db import open_app_db
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store
from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.projects import ProjectInfo

router = APIRouter(prefix="/v1/projects/{project_id}")

_STUDY_STAGE_COUNT = 5


class StudyProgressPutBody(BaseModel):
    model_config = ConfigDict(strict=True)

    stage_id: str = Field(min_length=1, max_length=128)
    status: Literal["chua_hoc", "dang_hoc", "da_hieu"]
    quiz_score: int | None = Field(default=None, ge=0, le=100)


def _keep_file_for_request(
    request: Request,
    store: GraphStore,
    info: ProjectInfo,
) -> Callable[[str], bool] | None:
    return SourcePolicy(info.path, store.last_exclude()).allows if for_model(request) else None


def _resolve_app_db(request: Request, project_id: str) -> Path:
    services = getattr(request.app.state, "services", None)
    if services is not None:
        if services.registry.get(project_id) is None:
            raise ApiError(404, "unknown_project", f"Không có dự án {project_id}")
        return Path(services.data_dir) / "app.db"
    app_db = getattr(request.app.state, "app_db", None)
    if app_db is None:
        raise ApiError(500, "internal_error", "Thiếu cấu hình app_db")
    return Path(app_db)


@contextmanager
def _open_prefs(
    request: Request,
    project_id: str,
    *,
    read_only: bool = False,
) -> Iterator[AppPrefsStore | None]:
    app_db_path = _resolve_app_db(request, project_id)
    if read_only and not app_db_path.exists():
        yield None
        return
    conn = open_app_db(app_db_path, read_only=read_only)
    try:
        yield AppPrefsStore(conn)
    finally:
        conn.close()


def _slugify(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", (name or "").lower()).strip("-")
    if not slug or not slug[0].isalpha():
        slug = f"ng-{slug or 'report'}"
    return slug[:40]


@router.get("/git/hotspots")
def project_git_hotspots(
    project_id: str,
    request: Request,
    max_commits: int = Query(200, ge=1, le=2000),
    lang: Literal["vi", "en"] = Query("vi"),
) -> dict[str, Any]:
    """Phân tích lịch sử Git, điểm nóng thay đổi, bus factor, change coupling và ảnh chụp kiến trúc."""
    with open_store(request, project_id) as (store, info):
        keep = _keep_file_for_request(request, store, info)
        payload = build_git_history(
            store,
            info.path,
            keep_file=keep,
            max_commits=max_commits,
            lang=lang,
        )
        return model_payload(request, store, info, payload)


@router.get("/study")
def project_study_plan(
    project_id: str,
    request: Request,
    lang: Literal["vi", "en"] = Query("vi"),
) -> dict[str, Any]:
    """Lộ trình học dự án 5 chặng, quiz tất định, bảng thuật ngữ và tiến độ học cá nhân (ẩn với model)."""
    with open_store(request, project_id) as (store, info):
        model_audience = for_model(request)
        keep = SourcePolicy(info.path, store.last_exclude()).allows if model_audience else None
        if model_audience:
            # Không đọc app.db khi phục vụ mô hình AI; chỉ trả lộ trình suy ra từ đồ thị đã lọc.
            payload = build_study_plan(
                store,
                info.path,
                app_conn=None,
                project_id=project_id,
                keep_file=keep,
                lang=lang,
            )
            return model_payload(request, store, info, payload)

        with _open_prefs(request, project_id, read_only=True) as prefs:
            app_conn = prefs.conn if prefs is not None else None
            try:
                payload = build_study_plan(
                    store,
                    info.path,
                    app_conn=app_conn,
                    project_id=project_id,
                    keep_file=None,
                    lang=lang,
                )
            except ValueError as exc:
                raise ApiError(400, "bad_param", str(exc)) from exc
            return payload


@router.put("/study/progress")
def put_study_progress(
    project_id: str,
    body: StudyProgressPutBody,
    request: Request,
) -> dict[str, Any]:
    """Lưu tiến độ học (`tien_do_hoc`) vào `app.db` và trả tổng hợp tiến độ cập nhật."""
    if for_model(request):
        raise protected_source()
    try:
        with _open_prefs(request, project_id, read_only=False) as prefs:
            assert prefs is not None
            prefs.save_study_progress(project_id, body.stage_id, body.status, body.quiz_score)
            items = prefs.get_study_progress(project_id)
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc

    completed_stages = sum(1 for item in items if item["status"] == "da_hieu")
    in_progress_stages = sum(1 for item in items if item["status"] == "dang_hoc")
    total_stages = max(_STUDY_STAGE_COUNT, len(items))
    understood_pct = round(completed_stages * 100.0 / total_stages, 1) if total_stages else 0.0
    return {
        "items": items,
        "total_stages": total_stages,
        "completed_stages": completed_stages,
        "in_progress_stages": in_progress_stages,
        "understood_pct": understood_pct,
    }


@router.get("/report/bundle")
def get_report_bundle(
    project_id: str,
    request: Request,
    format: Literal["html", "docx"] = Query("html"),
    title: str | None = Query(None, max_length=200),
    lang: Literal["vi", "en"] = Query("vi"),
) -> dict[str, Any]:
    """Xuất báo cáo tổng hợp HTML offline hoặc Word (.docx) từ các mục ghim trong `app.db`."""
    if for_model(request):
        raise protected_source()
    with open_store(request, project_id) as (store, info):
        try:
            with _open_prefs(request, project_id, read_only=True) as prefs:
                pins = prefs.list_pins(project_id) if prefs is not None else []
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc

        policy = SourcePolicy(info.path, store.last_exclude())
        keep = policy.allows
        overview = build_overview(store, info.path, project_id=project_id, keep_file=keep, lang=lang)
        slug = _slugify(info.name)
        if format == "html":
            html_content = build_report_bundle_html(
                store,
                info.path,
                pins=pins,
                title=title,
                lang=lang,
                overview=overview,
                keep_file=keep,
            )
            return {
                "format": "html",
                "filename": f"{slug}-report-bundle.html",
                "content": html_content,
                "content_base64": None,
                "pins_count": len(pins),
            }

        docx_bytes = build_report_bundle_docx(
            store,
            info.path,
            pins=pins,
            title=title,
            lang=lang,
            overview=overview,
            keep_file=keep,
        )
        return {
            "format": "docx",
            "filename": f"{slug}-report-bundle.docx",
            "content": None,
            "content_base64": base64.b64encode(docx_bytes).decode("ascii"),
            "pins_count": len(pins),
        }
