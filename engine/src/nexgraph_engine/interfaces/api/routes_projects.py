import logging
import sqlite3
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, Field

from nexgraph_engine.analysis.query.model_view import MODEL_AUDIENCE_HEADER
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.interfaces.api.errors import ApiError, error_response
from nexgraph_engine.indexing.index.discovery import normalize_include_globs
from nexgraph_engine.indexing.index.extra_sources import ExtraSources
from nexgraph_engine.indexing.index.scan import resolve_subdir
from nexgraph_engine.indexing.preflight import scan_project as preflight_scan_project
from nexgraph_engine.pipeline.job_manager import IndexAlreadyRunning, UnknownProject
from nexgraph_engine.core.schema.db import (
    SchemaOutdatedError,
    SchemaVersionError,
    UnsupportedSqliteError,
    open_graph_db,
)
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.projects import ProjectGraphUnreadable, ProjectInfo, ProjectPathError

router = APIRouter(prefix="/v1")
logger = logging.getLogger(__name__)


class OpenBody(BaseModel):
    path: str


class SourcesBody(BaseModel):
    """Nguồn bổ sung (W11). DSN do Electron main gửi kèm từng lần index; engine không ghi đĩa hay log."""
    postgres_dsn: str | None = Field(default=None, max_length=4096, repr=False)
    cargo: bool = False
    manifests: bool = False
    scip_files: list[str] = Field(default_factory=list, max_length=50)
    mcp_files: list[str] = Field(default_factory=list, max_length=50)


WhisperModelName = Literal["tiny", "base", "small", "medium", "large-v3"]


class IndexBody(BaseModel):
    subdir: str | None = None
    exclude: list[str] = Field(default_factory=list, max_length=200)
    # None = giữ tuỳ chọn của lần index trước (nút "Index lại" không gửi cờ); hộp thoại gửi giá trị tường minh.
    include_docs: bool | None = None
    include_media: bool | None = None
    include_config: bool | None = None
    # Ảnh cục bộ (E10): tách khỏi `include_media` để bản đóng gói (không có faster-whisper) vẫn index ảnh được.
    include_images: bool | None = None
    workers: int | None = Field(default=None, ge=1, le=64)  # None = tự chọn theo số tệp
    force: bool = False  # bỏ cache AST, trích lại mọi tệp
    # None = giữ chế độ tương thích cũ nếu có; True = chạy Graphify ("Tương thích Graphify"); False = tắt tường minh.
    graphify_compat: bool | None = None
    whisper_model: WhisperModelName | None = None
    precision_mode: Literal["standard", "scip"] = "standard"
    sources: SourcesBody | None = None
    include_globs: list[str] = Field(default_factory=list, max_length=200)
    scope_snapshot: dict[str, Any] | None = None


def _transient_read_error(exc: BaseException) -> bool:
    """Lỗi đọc chỉ là tạm thời: CSDL đang bị tiến trình khác giữ, chưa có bảng, hoặc schema mới hơn app.

    Không phải lỗi đọc thật (file hỏng) nên không được hiện "Không đọc được lần lập chỉ mục cuối"
    như thể đồ thị đã mất (F6 của review PR #41).
    """
    if isinstance(exc, (SchemaVersionError, SchemaOutdatedError, UnsupportedSqliteError)):
        return True
    if not isinstance(exc, sqlite3.DatabaseError):
        return True  # OSError khi mở tệp… cũng chỉ là tạm thời với người dùng
    text = str(exc).lower()
    return "locked" in text or "busy" in text or "no such table" in text


def _last_run(info: ProjectInfo) -> tuple[int | None, str | None, str | None]:
    """(thời điểm, commit, lỗi đọc) — lỗi đọc phải đến người dùng, không chỉ ghi log (ENG-07/M3)."""
    if not info.graph_db.exists():
        return None, None, None
    try:
        conn = open_graph_db(info.graph_db, read_only=True)
        try:
            store = GraphStore(conn)
            run = store.last_completed_run() if store.has_published_graph() else None
        finally:
            conn.close()
    except Exception as exc:
        if _transient_read_error(exc):
            logger.info("Bỏ qua lần đọc trạng thái lập chỉ mục tạm thời của %s: %s", info.graph_db, exc)
            return None, None, None
        logger.warning("Không đọc được lần lập chỉ mục cuối trong %s", info.graph_db, exc_info=True)
        return None, None, (f"Không đọc được lần lập chỉ mục cuối trong {info.graph_db} "
                            f"({type(exc).__name__}: {exc})")
    return (run[0], run[1], None) if run else (None, None, None)


def _summary(info: ProjectInfo) -> dict:
    return {"project_id": info.project_id, "path": str(info.path), "name": info.name, "is_git": info.is_git,
            "storage": info.storage}


@router.post("/projects")
def open_project(body: OpenBody, request: Request) -> dict:
    try:
        info = request.app.state.services.registry.open_project(body.path)
    except ProjectPathError as exc:
        raise ApiError(400, "bad_path", str(exc)) from exc
    except SchemaVersionError as exc:
        raise ApiError(400, "schema_version", str(exc)) from exc
    except ProjectGraphUnreadable as exc:
        raise ApiError(400, "graph_unreadable", str(exc)) from exc
    at, commit, read_error = _last_run(info)
    return {**_summary(info), "last_indexed_at": at, "last_index_commit": commit,
            "last_index_error": read_error}


@router.get("/projects")
def list_projects(request: Request) -> list[dict]:
    out = []
    for info in request.app.state.services.registry.list_projects():
        at, commit, read_error = _last_run(info)
        out.append({**_summary(info), "last_indexed_at": at, "last_index_commit": commit,
                    "last_index_error": read_error})
    return out


@router.delete("/projects/{project_id}")
def remove_project(project_id: str, request: Request) -> dict:
    services = request.app.state.services
    if services.registry.get(project_id) is None:
        raise ApiError(404, "unknown_project", f"Không có dự án {project_id}")
    if services.jobs.is_active(project_id):
        raise ApiError(409, "project_busy", "Dự án đang được cập nhật. Hãy đợi hoàn tất hoặc hủy lập chỉ mục rồi thử lại.")
    # Huỷ hẹn & đợi lượt dựng trang nền và Two-tier Watch Mode đang chạy thả handle graph.db trước khi gỡ (WinError 32).
    services.pages.cancel(project_id, wait=True)
    services.refresh.cancel_watch(project_id, wait=True)
    try:
        services.jobs.remove_project(project_id)
    except UnknownProject as exc:
        raise ApiError(404, "unknown_project", f"Không có dự án {project_id}") from exc
    except IndexAlreadyRunning as exc:
        raise ApiError(409, "project_busy", "Dự án đang được cập nhật. Hãy đợi hoàn tất hoặc hủy lập chỉ mục rồi thử lại.") from exc
    # Huỷ lại phòng trường hợp refresh nền vừa hoàn tất trong lúc chờ khoá và kịp xếp hẹn mới.
    services.pages.cancel(project_id, wait=True)
    services.refresh.cancel_watch(project_id, wait=True)
    services.leave_global(project_id)  # W8: gỡ khỏi app thì gỡ khỏi graph chung
    return {"removed": True}


def _sources(body: IndexBody | None) -> ExtraSources | None:
    s = body.sources if body else None
    if s is None:
        return None
    clean = lambda paths: tuple(p for p in paths if p.strip())  # noqa: E731
    return ExtraSources(postgres_dsn=s.postgres_dsn or None, cargo=s.cargo, manifests=s.manifests,
                        scip_files=clean(s.scip_files), mcp_files=clean(s.mcp_files))


def _prepare_index_scope(
    body: IndexBody | None,
) -> tuple[list[str] | None, list[str] | None, dict[str, Any] | None]:
    if body is None:
        return None, None, None
    raw_snapshot = body.scope_snapshot
    clean_exclude = [e.strip() for e in body.exclude if e.strip()]
    snap_exclude = (
        [e.strip() for e in raw_snapshot["exclude"] if isinstance(e, str) and e.strip()]
        if isinstance(raw_snapshot, dict) and isinstance(raw_snapshot.get("exclude"), list)
        else []
    )
    snap_policy_exclude = (
        [e.strip() for e in raw_snapshot["policy_exclude"] if isinstance(e, str) and e.strip()]
        if isinstance(raw_snapshot, dict) and isinstance(raw_snapshot.get("policy_exclude"), list)
        else []
    )
    effective_exclude = list(dict.fromkeys([*clean_exclude, *snap_exclude, *snap_policy_exclude]))
    body_globs = normalize_include_globs(body.include_globs)
    snap_globs_raw = (
        (raw_snapshot.get("include_globs") or raw_snapshot.get("includeGlobs"))
        if isinstance(raw_snapshot, dict)
        else None
    )
    snap_globs = normalize_include_globs(snap_globs_raw) if isinstance(snap_globs_raw, list) else []
    effective_globs = body_globs or snap_globs

    snapshot: dict[str, Any] | None
    if isinstance(raw_snapshot, dict):
        snapshot = dict(raw_snapshot)
        snapshot.setdefault("subdir", body.subdir)
        snapshot["exclude"] = list(dict.fromkeys([*clean_exclude, *snap_exclude]))
        if snap_policy_exclude:
            snapshot["policy_exclude"] = snap_policy_exclude
        snapshot["include_globs"] = list(effective_globs)
        snapshot.setdefault("precision_mode", body.precision_mode)
        snapshot.setdefault("policy_enforced", True)
    elif effective_globs:
        snapshot = {
            "subdir": body.subdir,
            "exclude": list(effective_exclude),
            "include_globs": list(effective_globs),
            "include_docs": body.include_docs,
            "include_media": body.include_media,
            "include_config": body.include_config,
            "include_images": body.include_images,
            "precision_mode": body.precision_mode,
            "policy_enforced": True,
        }
    else:
        snapshot = None
    return effective_exclude or None, effective_globs or None, snapshot


@router.post("/projects/{project_id}/index", status_code=202)
def start_index(project_id: str, request: Request, body: IndexBody | None = None):
    exclude, include_globs, snapshot = _prepare_index_scope(body)
    try:
        return {"job_id": request.app.state.services.jobs.start_index(project_id, subdir=body.subdir if body else None,
                                                                       exclude=exclude,
                                                                       include_docs=body.include_docs if body else None,
                                                                       include_media=body.include_media if body else None,
                                                                       include_config=body.include_config if body else None,
                                                                       include_images=body.include_images if body else None,
                                                                       workers=body.workers if body else None,
                                                                       force=body.force if body else False,
                                                                       graphify_compat=body.graphify_compat if body else None,
                                                                       whisper_model=body.whisper_model if body else None,
                                                                       precision_mode=body.precision_mode if body else "standard",
                                                                       sources=_sources(body),
                                                                       include_globs=include_globs,
                                                                       scope_snapshot=snapshot)}
    except ProjectPathError as exc:
        raise ApiError(400, "bad_path", str(exc)) from exc
    except UnknownProject as exc:
        raise ApiError(404, "unknown_project", f"Không có dự án {project_id}") from exc
    except IndexAlreadyRunning as exc:
        return error_response(409, "index_running", "Dự án đang được lập chỉ mục", job_id=exc.job_id)


@router.get("/jobs/{job_id}")
async def get_job(job_id: str, request: Request) -> dict:
    job = request.app.state.services.jobs.get(job_id)
    if job is None:
        raise ApiError(404, "unknown_job", f"Không có công việc {job_id}")
    return job


@router.delete("/jobs/{job_id}")
async def cancel_job(job_id: str, request: Request) -> dict:
    jobs = request.app.state.services.jobs
    if jobs.get(job_id) is None:
        raise ApiError(404, "unknown_job", f"Không có công việc {job_id}")
    return {"cancelled": jobs.cancel(job_id)}


def _filter_scan_for_model(result: dict[str, Any], policy: SourcePolicy) -> None:
    raw_unreadable = result.get("unreadable_paths")
    unreadable = [
        u for u in (raw_unreadable if isinstance(raw_unreadable, list) else ())
        if isinstance(u, str) and policy.allows(u, directory=True) and policy.allows(u)
    ]
    result["unreadable_paths"] = unreadable
    result["unreadable_count"] = len(unreadable)

    raw_top_dirs = result.get("top_dirs")
    if isinstance(raw_top_dirs, list):
        result["top_dirs"] = [
            d for d in raw_top_dirs
            if isinstance(d, dict) and isinstance(d.get("path"), str) and policy.allows(d["path"], directory=True)
        ]

    pf = result.get("preflight")
    if not isinstance(pf, dict):
        return
    pf["excluded_samples"] = {}
    for key, is_dir in (
        ("suggested_subdirs", True),
        ("generated_dirs", True),
        ("heavy_files", False),
        ("long_line_files", False),
    ):
        raw_items = pf.get(key)
        if isinstance(raw_items, list):
            pf[key] = [
                item for item in raw_items
                if isinstance(item, dict) and isinstance(item.get("path"), str)
                and policy.allows(item["path"], directory=is_dir)
            ]


@router.get("/projects/{project_id}/scan")
def scan_project(
    project_id: str,
    request: Request,
    subdir: str | None = None,
    exclude: Annotated[list[str] | None, Query()] = None,
    policy_exclude: Annotated[list[str] | None, Query()] = None,
    include_globs: Annotated[list[str] | None, Query()] = None,
    include_docs: bool = False,
    include_media: bool = False,
    include_config: bool = False,
    include_images: bool = False,
) -> dict:
    info = request.app.state.services.registry.get(project_id)
    if info is None:
        raise ApiError(404, "unknown_project", f"Không có dự án {project_id}")
    if subdir is not None:
        try:
            subdir = resolve_subdir(info.path, subdir)
        except ProjectPathError as exc:
            raise ApiError(400, "bad_path", str(exc)) from exc

    is_model = request.headers.get(MODEL_AUDIENCE_HEADER) == "model"
    effective_policy = [p for p in (policy_exclude or ()) if p.strip()]
    if is_model and info.graph_db.exists():
        try:
            conn = open_graph_db(info.graph_db, read_only=True)
            try:
                effective_policy.extend(GraphStore(conn).last_exclude())
            finally:
                conn.close()
        except Exception as exc:
            logger.warning("Không đọc được chính sách loại trừ từ %s", info.graph_db, exc_info=True)
            raise ApiError(503, "graph_unavailable", "Không đọc được chính sách loại trừ từ CSDL đồ thị.") from exc

    result = preflight_scan_project(
        info.path,
        subdir=subdir,
        exclude=[e for e in (exclude or ()) if e.strip()] or None,
        policy_exclude=effective_policy or None,
        include_globs=[g for g in (include_globs or ()) if g.strip()] or None,
        include_docs=include_docs,
        include_media=include_media,
        include_config=include_config,
        include_images=include_images,
    )
    if is_model:
        _filter_scan_for_model(result, SourcePolicy(info.path, effective_policy))
    return result


@router.post("/projects/{project_id}/communities")
def recluster(project_id: str, request: Request) -> dict:
    from nexgraph_engine.pipeline.refresh_service import NotIndexed
    try:
        return {"communities": request.app.state.services.refresh.recluster(project_id)}
    except UnknownProject as exc:
        raise ApiError(404, "unknown_project", f"Không có dự án {project_id}") from exc
    except IndexAlreadyRunning as exc:
        raise ApiError(409, "index_running", "Dự án đang được lập chỉ mục hoặc cập nhật") from exc
    except NotIndexed as exc:
        raise ApiError(409, "not_indexed", "Dự án chưa được lập chỉ mục xong") from exc
