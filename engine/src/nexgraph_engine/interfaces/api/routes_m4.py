"""API HTTP cho các góc nhìn M4: Lịch sử Git (`/git/hotspots`), Học dự án (`/study`, `/study/progress`), và Xuất báo cáo tổng hợp (`/report/bundle`)."""
from __future__ import annotations

import base64
import re
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, ConfigDict, Field

from nexgraph_engine.analysis.history.hotspots import build_git_history
from nexgraph_engine.analysis.overview.profile import build_overview
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.analysis.report.bundle_export import (
    build_report_bundle_docx,
    build_report_bundle_html,
)
from nexgraph_engine.analysis.study.builder import (
    build_behavior_challenges,
    build_local_wiki,
    build_study_plan,
    grade_behavior_challenge,
)
from nexgraph_engine.analysis.tour.build import (
    build_trail_anchor,
    rebind_trail,
    resolve_trail_ambiguous_step,
)
from nexgraph_engine.core.schema.db import open_app_db
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store
from nexgraph_engine.storage.store.app_prefs_store import (
    AppPrefsStore,
    InvestigationConflictError,
    TrailConflictError,
)
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.projects import ProjectInfo

router = APIRouter(prefix="/v1/projects/{project_id}")

_STUDY_STAGE_COUNT = 5


class StudyProgressPutBody(BaseModel):
    model_config = ConfigDict(strict=True)

    stage_id: str = Field(min_length=1, max_length=128)
    status: Literal["chua_hoc", "dang_hoc", "da_hieu"]
    quiz_score: int | None = Field(default=None, ge=0, le=100)


class TrailSaveBody(BaseModel):
    id: str | None = Field(default=None, min_length=1, max_length=128)
    title: str = Field(min_length=1, max_length=255)
    steps: list[dict[str, Any]] = Field(default_factory=list)
    current_step: int = Field(default=0, ge=0)
    path: list[str] = Field(default_factory=list)
    viewport: dict[str, Any] = Field(default_factory=dict)
    filters: dict[str, Any] = Field(default_factory=dict)
    anchors: list[dict[str, Any]] | None = None
    notes: str = ""
    expected_revision: int | None = Field(default=None, ge=0)
    base_user_edited_at: int | None = Field(default=None, ge=0)
    user_edited_at: int | None = Field(default=None, ge=0)


class TrailResolveStepBody(BaseModel):
    chosen_node_id: str = Field(min_length=1, max_length=1024)


class ChallengeGradeBody(BaseModel):
    submitted_node_id: str
    challenge: dict[str, Any] | None = None
    current_revision: str | None = None
    lang: Literal["vi", "en"] = "vi"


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
    scope: Annotated[str | None, Query(max_length=512)] = None,
    window: Annotated[str | None, Query(max_length=64)] = None,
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
            scope=scope,
            window=window,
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


def _enrich_trail_payload(
    store: GraphStore,
    root: Path,
    body: TrailSaveBody,
    *,
    trail_id: str | None = None,
) -> dict[str, Any]:
    steps: list[dict[str, Any]] = []
    raw_anchors = list(body.anchors) if body.anchors is not None else []
    anchors: list[dict[str, Any]] = []
    for idx, raw_step in enumerate(body.steps):
        step = dict(raw_step)
        if not step.get("step_id"):
            step["step_id"] = f"step-{idx + 1}"
        existing_anchor = step.get("anchor")
        anchor: dict[str, Any] = dict(existing_anchor) if isinstance(existing_anchor, dict) else {}
        node_id = step.get("node_id") or anchor.get("node_id")
        needs_enrich = (
            not anchor
            or not anchor.get("content_digest")
            or not anchor.get("kind")
            or not anchor.get("name")
            or not anchor.get("file")
        )
        enriched = False
        if needs_enrich and isinstance(node_id, str) and node_id.strip():
            built = build_trail_anchor(store, node_id.strip(), root=root)
            if built is not None:
                for key, val in built.items():
                    if anchor.get(key) in (None, "") and val is not None:
                        anchor[key] = val
                step["anchor"] = anchor
                enriched = True
                for skey, bkey in (
                    ("node_id", "node_id"),
                    ("file", "file"),
                    ("kind", "kind"),
                    ("name", "name"),
                    ("line_start", "line_start"),
                    ("line_end", "line_end"),
                ):
                    if step.get(skey) in (None, "") and built.get(bkey) is not None:
                        step[skey] = built[bkey]
        if isinstance(step.get("anchor"), dict) and (body.anchors is None or enriched):
            anchors.append(dict(step["anchor"]))
        elif idx < len(raw_anchors) and isinstance(raw_anchors[idx], dict):
            anchors.append(dict(raw_anchors[idx]))
        elif isinstance(step.get("anchor"), dict):
            anchors.append(dict(step["anchor"]))
        steps.append(step)
    if len(raw_anchors) > len(steps):
        anchors.extend(dict(a) for a in raw_anchors[len(steps):] if isinstance(a, dict))

    payload: dict[str, Any] = {
        "title": body.title,
        "steps": steps,
        "current_step": body.current_step,
        "path": list(body.path),
        "viewport": dict(body.viewport),
        "filters": dict(body.filters),
        "anchors": anchors,
        "notes": body.notes,
    }
    effective_id = trail_id or body.id
    if effective_id is not None:
        payload["id"] = effective_id
    if body.user_edited_at is not None:
        payload["user_edited_at"] = body.user_edited_at
    return payload


@router.get("/study/trails")
def list_study_trails(
    project_id: str,
    request: Request,
    rebind: bool = Query(False),
) -> dict[str, Any]:
    """Liệt kê lộ trình học (`lo_trinh_hoc`) của dự án, tuỳ chọn rebind theo đồ thị hiện tại."""
    if for_model(request):
        raise protected_source()
    try:
        with _open_prefs(request, project_id, read_only=True) as prefs:
            items = prefs.list_trails(project_id) if prefs is not None else []
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc

    if rebind and items:
        with open_store(request, project_id) as (store, info):
            items = [rebind_trail(store, item, root=info.path, save=False) for item in items]
    return {"items": items, "total": len(items)}


@router.post("/study/trails")
def create_study_trail(
    project_id: str,
    body: TrailSaveBody,
    request: Request,
) -> dict[str, Any]:
    """Tạo mới hoặc lưu lộ trình học vào `lo_trinh_hoc`."""
    if for_model(request):
        raise protected_source()
    with open_store(request, project_id) as (store, info):
        payload = _enrich_trail_payload(store, info.path, body)
    try:
        with _open_prefs(request, project_id, read_only=False) as prefs:
            assert prefs is not None
            return prefs.save_trail(
                project_id,
                payload,
                expected_revision=body.expected_revision,
                base_user_edited_at=body.base_user_edited_at,
                is_user_edit=True,
            )
    except TrailConflictError as exc:
        raise ApiError(409, "trail_conflict", str(exc)) from exc
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc


@router.put("/study/trails/{trail_id}")
def update_study_trail(
    project_id: str,
    trail_id: str,
    body: TrailSaveBody,
    request: Request,
) -> dict[str, Any]:
    """Cập nhật lộ trình học trong `lo_trinh_hoc` có kiểm soát xung đột (HTTP 409)."""
    if for_model(request):
        raise protected_source()
    with open_store(request, project_id) as (store, info):
        payload = _enrich_trail_payload(store, info.path, body, trail_id=trail_id)
    try:
        with _open_prefs(request, project_id, read_only=False) as prefs:
            assert prefs is not None
            return prefs.save_trail(
                project_id,
                payload,
                expected_revision=body.expected_revision,
                base_user_edited_at=body.base_user_edited_at,
                is_user_edit=True,
            )
    except TrailConflictError as exc:
        raise ApiError(409, "trail_conflict", str(exc)) from exc
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc


@router.delete("/study/trails/{trail_id}")
def delete_study_trail(
    project_id: str,
    trail_id: str,
    request: Request,
) -> dict[str, Any]:
    """Xoá một lộ trình học khỏi `lo_trinh_hoc`."""
    if for_model(request):
        raise protected_source()
    try:
        with _open_prefs(request, project_id, read_only=False) as prefs:
            assert prefs is not None
            deleted = prefs.delete_trail(project_id, trail_id)
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc
    if not deleted:
        raise ApiError(404, "unknown_trail", f"Không tìm thấy lộ trình {trail_id}")
    return {"deleted": True, "id": trail_id}


@router.post("/study/trails/{trail_id}/steps/{step_index}/resolve")
def resolve_study_trail_step(
    project_id: str,
    trail_id: str,
    step_index: int,
    body: TrailResolveStepBody,
    request: Request,
) -> dict[str, Any]:
    """Người dùng chọn nút đích cho bước lộ trình có trạng thái `ambiguous`."""
    if for_model(request):
        raise protected_source()
    with open_store(request, project_id) as (store, info):
        try:
            with _open_prefs(request, project_id, read_only=False) as prefs:
                assert prefs is not None
                existing = prefs.get_trail(project_id, trail_id)
                if existing is None:
                    raise ApiError(404, "unknown_trail", f"Không tìm thấy lộ trình {trail_id}")
                return resolve_trail_ambiguous_step(
                    store,
                    existing,
                    step_index,
                    body.chosen_node_id,
                    root=info.path,
                    app_prefs=prefs,
                    project_id=project_id,
                )
        except TrailConflictError as exc:
            raise ApiError(409, "trail_conflict", str(exc)) from exc
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc


@router.post("/study/trails/{trail_id}/rebind")
def rebind_study_trail(
    project_id: str,
    trail_id: str,
    request: Request,
) -> dict[str, Any]:
    """Gắn lại neo của lộ trình theo đồ thị hiện tại (giữ nguyên tiêu đề/ghi chú người dùng)."""
    if for_model(request):
        raise protected_source()
    with open_store(request, project_id) as (store, info):
        try:
            with _open_prefs(request, project_id, read_only=False) as prefs:
                assert prefs is not None
                existing = prefs.get_trail(project_id, trail_id)
                if existing is None:
                    raise ApiError(404, "unknown_trail", f"Không tìm thấy lộ trình {trail_id}")
                return rebind_trail(
                    store,
                    existing,
                    root=info.path,
                    app_prefs=prefs,
                    project_id=project_id,
                    save=True,
                )
        except TrailConflictError as exc:
            raise ApiError(409, "trail_conflict", str(exc)) from exc
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc


@router.get("/pages/wiki")
def get_pages_wiki(
    project_id: str,
    request: Request,
    changed_files: Annotated[list[str] | None, Query()] = None,
    lang: Literal["vi", "en"] = Query("vi"),
) -> dict[str, Any]:
    """Sinh wiki cục bộ 4 trang tự động kèm đánh dấu trang cũ theo `changed_files`."""
    normalized_changed: set[str] | None = None
    if changed_files is not None:
        normalized_changed = {
            part.strip()
            for entry in changed_files
            for part in entry.split(",")
            if part.strip()
        }
    with open_store(request, project_id) as (store, info):
        keep = _keep_file_for_request(request, store, info)
        try:
            payload = build_local_wiki(
                store,
                info.path,
                keep_file=keep,
                changed_files=normalized_changed,
                lang=lang,
            )
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        return model_payload(request, store, info, payload)


@router.post("/study/challenges/{challenge_id}/grade")
def post_grade_challenge(
    project_id: str,
    challenge_id: str,
    body: ChallengeGradeBody,
    request: Request,
) -> dict[str, Any]:
    """Chấm thử thách săn hành vi theo ID nút (tự dừng chấm khi revision/tệp đổi hoặc thiếu bằng chứng)."""
    with open_store(request, project_id) as (store, info):
        keep = _keep_file_for_request(request, store, info)
        challenge = body.challenge
        if challenge is None:
            challenges = build_behavior_challenges(store, info.path, keep_file=keep, lang=body.lang)
            challenge = next((c for c in challenges if c.get("id") == challenge_id), None)
            if challenge is None:
                raise ApiError(404, "unknown_challenge", f"Không tìm thấy thử thách {challenge_id}")
        result = grade_behavior_challenge(
            store,
            info.path,
            challenge,
            body.submitted_node_id,
            current_revision=body.current_revision,
            keep_file=keep,
        )
        return model_payload(request, store, info, result)


class InvestigationSaveBody(BaseModel):
    model_config = ConfigDict(extra="allow")

    id: str | None = Field(default=None, max_length=128)
    title: str | None = Field(default=None, max_length=256)
    question: str | None = Field(default=None, max_length=2000)
    hypothesis: str | None = None
    status: str = Field(default="open", max_length=32)
    claims: list[dict[str, Any]] | None = None
    questions: list[dict[str, Any]] | None = None
    evidence: list[dict[str, Any]] | None = None
    anchors: list[dict[str, Any]] | None = None
    revisions: list[dict[str, Any]] | None = None
    shared: bool = True
    notes: str | None = None
    old_content: str | None = None
    new_content: str | None = None
    author: str | None = None
    actor: str | None = None
    note: str | None = None
    session_id: str | None = Field(default=None, max_length=128)
    expected_version: int | None = None


def _build_investigation_payload(body: InvestigationSaveBody, *, inv_id: str | None = None) -> dict[str, Any]:
    raw_claims = list(body.claims) if body.claims is not None else []
    if body.questions is not None:
        seen_ids = {str(c.get("claim_id") or c.get("id") or "") for c in raw_claims}
        for idx, q in enumerate(body.questions, start=1):
            if not isinstance(q, dict):
                raise ValueError("Mỗi câu hỏi điều tra phải là object")
            qid = str(q.get("id") or q.get("claim_id") or f"q-{idx}").strip() or f"q-{idx}"
            if qid in seen_ids:
                continue
            q_open = bool(q.get("open", True))
            raw_claims.append({
                "claim_id": qid,
                "text": str(q.get("text") or ""),
                "role": "unknown" if q_open else "supporting",
                "claim_supported": not q_open,
                "notes": "question",
            })
            seen_ids.add(qid)

    notes_val = body.notes
    if notes_val is None and body.new_content is not None:
        notes_val = body.new_content

    payload: dict[str, Any] = {
        "title": body.title,
        "question": body.question,
        "hypothesis": body.hypothesis if body.hypothesis is not None else "",
        "status": body.status,
        "claims": raw_claims,
        "evidence": list(body.evidence or []),
        "anchors": list(body.anchors or []),
        "shared": body.shared,
        "notes": notes_val if notes_val is not None else "",
        "author": body.author or body.actor or "user",
    }
    if body.session_id is not None:
        payload["session_id"] = body.session_id
    if body.revisions is not None:
        payload["revisions"] = list(body.revisions)
    effective_id = inv_id or body.id
    if effective_id is not None:
        payload["id"] = effective_id
    return payload


@router.get("/study/investigations")
def list_study_investigations(
    project_id: str,
    request: Request,
) -> dict[str, Any]:
    """Liệt kê mục sổ điều tra (`so_dieu_tra`) của dự án (chặn audience model)."""
    if for_model(request):
        raise protected_source()
    try:
        with _open_prefs(request, project_id, read_only=True) as prefs:
            items = prefs.list_investigations(project_id) if prefs is not None else []
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc
    return {"items": items, "total": len(items)}


@router.post("/study/investigations")
def create_study_investigation(
    project_id: str,
    body: InvestigationSaveBody,
    request: Request,
) -> dict[str, Any]:
    """Tạo hoặc lưu mục sổ điều tra (`so_dieu_tra`), kiểm tra version xung đột (HTTP 409)."""
    if for_model(request):
        raise protected_source()
    try:
        payload = _build_investigation_payload(body)
        with _open_prefs(request, project_id, read_only=False) as prefs:
            assert prefs is not None
            return prefs.save_investigation(
                project_id,
                payload,
                expected_version=body.expected_version,
            )
    except InvestigationConflictError as exc:
        raise ApiError(409, "investigation_conflict", str(exc)) from exc
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc


@router.put("/study/investigations/{inv_id}")
def update_study_investigation(
    project_id: str,
    inv_id: str,
    body: InvestigationSaveBody,
    request: Request,
) -> dict[str, Any]:
    """Cập nhật mục sổ điều tra (`so_dieu_tra`), kiểm tra version xung đột (HTTP 409)."""
    if for_model(request):
        raise protected_source()
    try:
        payload = _build_investigation_payload(body, inv_id=inv_id)
        with _open_prefs(request, project_id, read_only=False) as prefs:
            assert prefs is not None
            return prefs.save_investigation(
                project_id,
                payload,
                expected_version=body.expected_version,
            )
    except InvestigationConflictError as exc:
        raise ApiError(409, "investigation_conflict", str(exc)) from exc
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc


@router.delete("/study/investigations/{inv_id}")
def delete_study_investigation(
    project_id: str,
    inv_id: str,
    request: Request,
) -> dict[str, Any]:
    """Xoá một mục khỏi sổ điều tra (`so_dieu_tra`)."""
    if for_model(request):
        raise protected_source()
    try:
        with _open_prefs(request, project_id, read_only=False) as prefs:
            assert prefs is not None
            deleted = prefs.delete_investigation(project_id, inv_id)
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc
    if not deleted:
        raise ApiError(404, "unknown_investigation", f"Không tìm thấy mục điều tra {inv_id}")
    return {"deleted": True, "id": inv_id}
