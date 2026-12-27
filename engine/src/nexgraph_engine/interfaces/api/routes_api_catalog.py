"""API HTTP cho Tổng quan dự án (`/overview`) và Danh mục / Sequence / Export / Observed Diff API Routes (`/api/*`)."""
from __future__ import annotations

import re
import sqlite3
import threading
from collections import OrderedDict
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, ConfigDict, Field

from nexgraph_engine.analysis.export.openapi_draft import export_openapi_yaml, export_routes_markdown
from nexgraph_engine.analysis.overview.profile import build_overview
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.analysis.routes.catalog import list_routes, route_sequence
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.indexing.runtime_trace.importer import (
    RuntimeTraceOptInError,
    RuntimeTraceParseError,
    delete_runtime_trace_run,
    import_runtime_trace,
    list_runtime_trace_runs,
)
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.projects import ProjectInfo
from nexgraph_engine.storage.store.publication import GraphWriteBusy, graph_writer

router = APIRouter(prefix="/v1/projects/{project_id}")

_SAFE_RUN_ID_RE = re.compile(r"^[A-Za-z0-9._:@+-]{1,128}$")
_OVERVIEW_CACHE_MAX = 16
_OVERVIEW_CACHE_LOCK = threading.Lock()
_OVERVIEW_CACHE: OrderedDict[tuple[Any, ...], dict[str, Any]] = OrderedDict()
_OVERVIEW_INFLIGHT: dict[tuple[Any, ...], threading.Event] = {}


def _file_sig(path: Path) -> tuple[int, int] | None:
    try:
        st = path.stat()
    except OSError:
        return None
    return (st.st_mtime_ns, st.st_size)


def _overview_cache_key(project_id: str, info: ProjectInfo, store: GraphStore, lang: str) -> tuple[Any, ...]:
    db_path = info.graph_db
    wal_path = db_path.with_name(f"{db_path.name}-wal")
    return (
        project_id,
        str(db_path),
        _file_sig(db_path),
        _file_sig(wal_path),
        store.last_completed_run(),
        lang,
    )


def _cached_overview(project_id: str, info: ProjectInfo, store: GraphStore, lang: str) -> dict[str, Any]:
    """Bộ đệm snapshot + chống tính trùng song song (single-flight) cho `/overview` phía UI."""
    key = _overview_cache_key(project_id, info, store, lang)
    while True:
        with _OVERVIEW_CACHE_LOCK:
            cached = _OVERVIEW_CACHE.get(key)
            if cached is not None:
                _OVERVIEW_CACHE.move_to_end(key)
                return cached
            inflight = _OVERVIEW_INFLIGHT.get(key)
            if inflight is None:
                inflight = threading.Event()
                _OVERVIEW_INFLIGHT[key] = inflight
                owner = True
                break
            owner = False
        inflight.wait(timeout=30.0)
        with _OVERVIEW_CACHE_LOCK:
            cached = _OVERVIEW_CACHE.get(key)
            if cached is not None:
                _OVERVIEW_CACHE.move_to_end(key)
                return cached
        # Lượt trước thất bại hoặc quá hạn chờ: tự tính lại.
    assert owner
    try:
        payload = build_overview(store, info.path, project_id=project_id, keep_file=None, lang=lang)
        with _OVERVIEW_CACHE_LOCK:
            _OVERVIEW_CACHE[key] = payload
            _OVERVIEW_CACHE.move_to_end(key)
            while len(_OVERVIEW_CACHE) > _OVERVIEW_CACHE_MAX:
                _OVERVIEW_CACHE.popitem(last=False)
        return payload
    finally:
        with _OVERVIEW_CACHE_LOCK:
            done = _OVERVIEW_INFLIGHT.pop(key, None)
            if done is not None:
                done.set()


class ObservedHttpTraceImportBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    run_id: str | None = Field(default=None, max_length=128)
    file_path: str | None = Field(default=None, max_length=2048)
    trace: str | dict[str, Any] | None = None
    opt_in: bool = False
    format: Literal["har", "playwright_trace"] | None = None
    replace: bool = True
    replace_run: bool | None = None
    commit_sha: str | None = Field(default=None, max_length=64)


def _validate_run_id(raw: str) -> str:
    clean = raw.strip()
    if (
        not clean
        or clean.startswith("-")
        or ".." in clean
        or not _SAFE_RUN_ID_RE.match(clean)
    ):
        raise ApiError(400, "bad_param", f"run_id không hợp lệ: {raw!r}")
    return clean


@contextmanager
def _open_writable_store(request: Request, project_id: str) -> Iterator[tuple[GraphStore, ProjectInfo]]:
    services = request.app.state.services
    info = services.registry.get(project_id)
    if info is None:
        raise ApiError(404, "unknown_project", f"Không có dự án {project_id}")
    if services.jobs.is_active(project_id):
        raise ApiError(409, "index_running", "Dự án đang được lập chỉ mục, thử lại khi xong")
    if not info.graph_db.is_file():
        raise ApiError(409, "not_indexed", "Dự án chưa được lập chỉ mục xong")
    try:
        with graph_writer(info.graph_db) as path, closing(open_graph_db(path)) as conn:
            store = GraphStore(conn)
            if not store.has_published_graph():
                raise ApiError(409, "not_indexed", "Dự án chưa được lập chỉ mục xong")
            yield store, info
    except GraphWriteBusy as exc:
        raise ApiError(409, "index_running", str(exc)) from exc
    except (sqlite3.Error, OSError) as exc:
        raise ApiError(404, "graph_unavailable", f"Không mở được dữ liệu đồ thị: {exc}") from exc


def _slugify(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", (name or "").lower()).strip("-")
    if not slug or not slug[0].isalpha():
        slug = f"ng-{slug or 'api'}"
    return slug[:40]


@router.get("/overview")
def project_overview(
    project_id: str,
    request: Request,
    lang: Literal["vi", "en"] = Query("vi"),
    goal: Annotated[Literal["learn", "debug", "modify"] | None, Query()] = None,
) -> dict[str, Any]:
    """Hồ sơ tổng quan dự án: danh tính, ngôn ngữ/LOC, số liệu, điểm bắt đầu và thẻ xem trước."""
    with open_store(request, project_id) as (store, info):
        if for_model(request):
            keep = SourcePolicy(info.path, store.last_exclude()).allows
            payload = build_overview(store, info.path, project_id=project_id, keep_file=keep, lang=lang)
        else:
            payload = dict(_cached_overview(project_id, info, store, lang))
        if goal is not None:
            payload = {
                **payload,
                "goal": goal,
                "reading_order": payload.get("reading_orders", {}).get(goal, []),
            }
        return model_payload(request, store, info, payload)


@router.get("/api/routes")
def api_routes_catalog(
    project_id: str,
    request: Request,
    method: str | None = Query(None),
    module: str | None = Query(None),
    q: str | None = Query(None),
    limit: int = Query(500, ge=1, le=2000),
    drift: bool = Query(False),
    view: Literal["observed_diff"] | None = Query(None),
    run_id: str | None = Query(None, max_length=128),
) -> dict[str, Any]:
    """Danh mục HTTP routes, client calls, DTOs, middlewares, bảng DB chạm tới và `observed_diff` runtime."""
    clean_run_id = _validate_run_id(run_id) if run_id is not None else None
    with open_store(request, project_id) as (store, info):
        keep = SourcePolicy(info.path, store.last_exclude()).allows if for_model(request) else None
        payload = list_routes(
            store,
            info.path,
            keep_file=keep,
            method=method,
            module=module,
            q=q,
            limit=limit,
            drift=drift,
            view=view,
            run_id=clean_run_id,
        )
        return payload


@router.post("/api/observed-traces/import")
def api_import_observed_trace(
    project_id: str,
    request: Request,
    body: ObservedHttpTraceImportBody,
) -> dict[str, Any]:
    """Nạp vết HTTP runtime (HAR 1.2 / Playwright trace ZIP) với xác nhận tường minh `opt_in=True`."""
    if for_model(request):
        raise protected_source()
    if body.opt_in is not True:
        raise ApiError(400, "opt_in_required", "Nhập runtime trace cần bật tường minh (opt_in=True); mặc định tắt")
    clean_run_id = _validate_run_id(body.run_id) if body.run_id is not None else None
    source_arg = body.file_path if body.file_path is not None else body.trace
    if source_arg is None:
        raise ApiError(400, "bad_param", "Cần file_path hoặc trace để nạp vết chạy HTTP")
    with _open_writable_store(request, project_id) as (store, info):
        try:
            return import_runtime_trace(
                store,
                info.path,
                source_arg,
                run_id=clean_run_id,
                format=body.format,
                replace=body.replace,
                replace_run=body.replace_run,
                commit_sha=body.commit_sha,
                opt_in=body.opt_in,
            )
        except RuntimeTraceOptInError as exc:
            raise ApiError(400, "opt_in_required", str(exc)) from exc
        except RuntimeTraceParseError as exc:
            raise ApiError(400, exc.error_kind, str(exc)) from exc
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc


@router.get("/api/observed-traces/runs")
def api_list_observed_trace_runs(
    project_id: str,
    request: Request,
) -> dict[str, Any]:
    """Liệt kê các lần chạy HTTP trace (`har` / `playwright_trace`) đã nạp trong dự án."""
    with open_store(request, project_id) as (store, info):
        runs = [
            r for r in list_runtime_trace_runs(store)
            if r.get("format") in ("har", "playwright_trace")
        ]
        return model_payload(request, store, info, {"runs": runs})


@router.delete("/api/observed-traces/runs/{run_id}")
def api_delete_observed_trace_run(
    project_id: str,
    run_id: str,
    request: Request,
) -> dict[str, Any]:
    """Xóa riêng một lần chạy HTTP trace theo `run_id`."""
    if for_model(request):
        raise protected_source()
    clean_run_id = _validate_run_id(run_id)
    with _open_writable_store(request, project_id) as (store, _info):
        try:
            return delete_runtime_trace_run(store, clean_run_id)
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc


@router.get("/api/route-sequence")
def api_route_sequence(
    project_id: str,
    request: Request,
    route_id: str = Query(..., min_length=1, max_length=1024),
    full: bool = Query(False),
    include_contract: bool = Query(False),
) -> dict[str, Any]:
    """Sơ đồ tuần tự Client -> Route -> Handler -> Service -> Repo -> DB cho một `route_id`."""
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        if source is not None:
            node = store.get_node(route_id)
            if node is not None and node.file != EXTERNAL_FILE and not ModelGraph(store, info.path, source=source).allows_node(route_id):
                raise protected_source()
        detail = route_sequence(
            store,
            info.path,
            route_id,
            full=full,
            keep_file=source.allows if source else None,
            include_contract=include_contract,
        )
        if detail is None:
            raise ApiError(404, "not_found", f"Không có route {route_id}")
        return detail


@router.get("/api/routes/export")
def api_routes_export(
    project_id: str,
    request: Request,
    format: Literal["openapi", "markdown"] = Query("openapi"),
    method: str | None = Query(None),
    module: str | None = Query(None),
    q: str | None = Query(None),
) -> dict[str, str]:
    """Xuất danh mục API routes sang OpenAPI 3.0.3 YAML hoặc Markdown."""
    with open_store(request, project_id) as (store, info):
        keep = SourcePolicy(info.path, store.last_exclude()).allows if for_model(request) else None
        catalog = list_routes(
            store,
            info.path,
            keep_file=keep,
            method=method,
            module=module,
            q=q,
            limit=2000,
        )
        slug = _slugify(info.name)
        if format == "openapi":
            content = export_openapi_yaml(catalog, title=f"{info.name} API")
            filename = f"{slug}-openapi.yaml"
        else:
            content = export_routes_markdown(catalog)
            filename = f"{slug}-api-routes.md"
        return {"format": format, "content": content, "filename": filename}
