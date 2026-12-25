"""Route HTTP cho luồng thực thi (F11), Semantic Twin / Guard-Effect (G011), Motifs (G026 C11) và Runtime Trace (G029 F04–F05)."""
from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from contextlib import closing, contextmanager
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, Field

from nexgraph_engine.analysis.flows.motifs import compare_flow_motifs, find_shared_motifs_for_flow
from nexgraph_engine.analysis.flows.query import FlowView, flow_json, list_flows_json, trace_flow_data
from nexgraph_engine.analysis.flows.runtime_diff import (
    compute_runtime_diff,
    list_adapter_capabilities,
    probe_runtime_trace_adapter,
)
from nexgraph_engine.analysis.flows.twin import build_file_semantic_twin, build_semantic_twin
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.analysis.report.i18n import check_lang
from nexgraph_engine.analysis.tour.build import build_tour
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.indexing.runtime_trace.importer import (
    RuntimeTraceOptInError,
    RuntimeTraceParseError,
    delete_runtime_trace_run,
    import_runtime_trace,
    list_runtime_trace_runs,
    preview_runtime_trace,
)
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.projects import ProjectInfo
from nexgraph_engine.storage.store.publication import GraphWriteBusy, graph_writer

router = APIRouter(prefix="/v1/projects/{project_id}")

RuntimeTraceFormatParam = Literal[
    "nexgraph_json", "coverage_py", "istanbul", "v8", "cpu_profile", "pprof", "har", "otlp",
]
RuntimeDiffStatusParam = Literal[
    "matched", "runtime_only", "static_unobserved", "stale_revision", "coverage_only",
]


class RuntimeTracePreviewBody(BaseModel):
    file_path: str | None = Field(default=None, max_length=2048)
    trace: str | dict[str, Any] | None = None
    format: RuntimeTraceFormatParam | None = None
    commit_sha: str | None = Field(default=None, max_length=64)
    run_id: str | None = Field(default=None, max_length=128)


class RuntimeTraceImportBody(BaseModel):
    run_id: str | None = Field(default=None, max_length=128)
    file_path: str | None = Field(default=None, max_length=2048)
    trace: str | dict[str, Any] | None = None
    opt_in: bool = False
    format: RuntimeTraceFormatParam | None = None
    replace: bool = True
    replace_run: bool | None = None
    commit_sha: str | None = Field(default=None, max_length=64)


class RuntimeTraceProbeBody(BaseModel):
    file_path: str | None = Field(default=None, max_length=2048)
    trace: str | dict[str, Any] | None = None
    format: RuntimeTraceFormatParam | None = None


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


@router.get("/flows")
def get_flows(
    project_id: str,
    request: Request,
    q: str | None = Query(None),
    kind: str | None = Query(None),
    node: str | None = Query(None),
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
) -> dict:
    with open_store(request, project_id) as (store, info):
        flows = list_flows_json(store, q=q, kind=kind, node=node, limit=limit, offset=offset)
        return model_payload(request, store, info, flows)


@router.get("/flows/twin")
def get_semantic_twin(
    project_id: str,
    request: Request,
    node: str | None = Query(None),
    file: str | None = Query(None),
) -> dict:
    has_node = bool(node and node.strip())
    has_file = bool(file and file.strip())
    if has_node == has_file:
        raise ApiError(400, "bad_param", "Phải cung cấp đúng một trong hai tham số: node hoặc file")
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        if has_node:
            assert node is not None
            if source is not None and not ModelGraph(store, info.path, source=source).allows_node(node):
                raise protected_source()
            payload = build_semantic_twin(store, node, root=info.path, source=source)
        else:
            assert file is not None
            if source is not None and not source.allows(file):
                raise protected_source()
            payload = build_file_semantic_twin(store, file, root=info.path, source=source)
        return model_payload(request, store, info, payload)


@router.get("/flows/cross-service")
def get_flows_cross_service(
    project_id: str,
    request: Request,
) -> dict:
    """Truy vết 6 loại kênh xuyên tiến trình (`G025 E03`), tuân thủ `SourcePolicy`."""
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        payload = trace_flow_data(
            store,
            root=info.path,
            view="cross_service",
            source=source,
        )
        return model_payload(request, store, info, payload)


def _preview_runtime_trace_impl(
    project_id: str,
    request: Request,
    body: RuntimeTracePreviewBody,
) -> dict[str, Any]:
    source_arg = body.file_path if body.file_path is not None else body.trace
    if source_arg is None:
        raise ApiError(400, "bad_param", "Cần file_path hoặc trace để xem trước vết chạy")
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        if source is not None and isinstance(source_arg, str) and not source.allows(source_arg):
            raise protected_source()
        try:
            payload = preview_runtime_trace(
                store,
                info.path,
                source_arg,
                format=body.format,
                commit_sha=body.commit_sha,
            )
        except RuntimeTraceParseError as exc:
            raise ApiError(400, exc.error_kind, str(exc)) from exc
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        return model_payload(request, store, info, payload)


def _import_runtime_trace_impl(
    project_id: str,
    request: Request,
    body: RuntimeTraceImportBody,
) -> dict[str, Any]:
    if for_model(request):
        raise protected_source()
    if body.opt_in is not True:
        raise ApiError(400, "opt_in_required", "Nhập runtime trace cần bật tường minh (opt_in=True); mặc định tắt")
    source_arg = body.file_path if body.file_path is not None else body.trace
    if source_arg is None:
        raise ApiError(400, "bad_param", "Cần file_path hoặc trace để nạp vết chạy")
    with _open_writable_store(request, project_id) as (store, info):
        try:
            return import_runtime_trace(
                store,
                info.path,
                source_arg,
                run_id=body.run_id,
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


def _list_runtime_runs_impl(project_id: str, request: Request) -> dict[str, Any]:
    with open_store(request, project_id) as (store, info):
        runs = list_runtime_trace_runs(store)
        return model_payload(request, store, info, {"runs": runs})


def _delete_runtime_run_impl(project_id: str, run_id: str, request: Request) -> dict[str, Any]:
    if for_model(request):
        raise protected_source()
    with _open_writable_store(request, project_id) as (store, _info):
        try:
            return delete_runtime_trace_run(store, run_id)
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc


def _runtime_diff_impl(
    project_id: str,
    request: Request,
    *,
    run_id: list[str] | None,
    status: RuntimeDiffStatusParam | None,
    flow_id: int | None,
    working_tree_revision: str | None,
) -> dict[str, Any]:
    with open_store(request, project_id) as (store, info):
        if flow_id is not None:
            exists = store.conn.execute("SELECT 1 FROM luong WHERE ma_luong = ?", (flow_id,)).fetchone()
            if exists is None:
                raise ApiError(404, "unknown_flow", f"Không có luồng {flow_id}")
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        payload = compute_runtime_diff(
            store,
            info.path,
            run_ids=run_id,
            flow_id=flow_id,
            source_policy=source,
            working_tree_revision=working_tree_revision,
        )
        if status is not None:
            payload["items"] = [it for it in payload["items"] if it["status"] == status]
        return model_payload(request, store, info, payload)


def _probe_adapter_impl(
    project_id: str,
    request: Request,
    body: RuntimeTraceProbeBody,
) -> dict[str, Any]:
    source_arg = body.file_path if body.file_path is not None else body.trace
    if source_arg is None:
        raise ApiError(400, "bad_param", "Cần file_path hoặc trace để kiểm tra adapter")
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        if source is not None and isinstance(source_arg, str) and not source.allows(source_arg):
            raise protected_source()
        payload = probe_runtime_trace_adapter(info.path, source_arg, format=body.format)
        return model_payload(request, store, info, payload)


@router.post("/flows/runtime-trace/preview")
@router.post("/runtime-trace/preview")
def preview_runtime_trace_route(
    project_id: str,
    request: Request,
    body: RuntimeTracePreviewBody,
) -> dict[str, Any]:
    """Xem trước vết chạy đã lọc bí mật (chưa ghi DB, G029 F04)."""
    return _preview_runtime_trace_impl(project_id, request, body)


@router.post("/flows/runtime-trace/import")
@router.post("/runtime-trace/import")
def import_runtime_trace_route(
    project_id: str,
    request: Request,
    body: RuntimeTraceImportBody,
) -> dict[str, Any]:
    """Nạp vết chạy theo `run_id` với xác nhận tường minh `opt_in=True` (G029 F04)."""
    return _import_runtime_trace_impl(project_id, request, body)


@router.get("/flows/runtime-trace/runs")
@router.get("/runtime-trace/runs")
def list_runtime_trace_runs_route(project_id: str, request: Request) -> dict[str, Any]:
    """Liệt kê các lần chạy runtime đã nạp trong `vet_chay_lan` (G029 F04)."""
    return _list_runtime_runs_impl(project_id, request)


@router.delete("/flows/runtime-trace/runs/{run_id}")
@router.delete("/runtime-trace/runs/{run_id}")
def delete_runtime_trace_run_route(project_id: str, run_id: str, request: Request) -> dict[str, Any]:
    """Xóa riêng một `run_id` khỏi `vet_chay_lan` (giữ nguyên run khác & cạnh tĩnh, G029 F04)."""
    return _delete_runtime_run_impl(project_id, run_id, request)


@router.get("/flows/runtime-diff")
@router.get("/runtime-trace/diff")
def get_runtime_diff_route(
    project_id: str,
    request: Request,
    run_id: Annotated[list[str] | None, Query()] = None,
    status: Annotated[RuntimeDiffStatusParam | None, Query()] = None,
    flow_id: int | None = Query(None, ge=1),
    working_tree_revision: str | None = Query(None, max_length=128),
) -> dict[str, Any]:
    """Đối chiếu hai chiều giữa đồ thị tĩnh và vết chạy thực tế theo revision (G029 F05)."""
    return _runtime_diff_impl(
        project_id,
        request,
        run_id=run_id,
        status=status,
        flow_id=flow_id,
        working_tree_revision=working_tree_revision,
    )


@router.get("/flows/runtime-trace/adapters")
@router.get("/runtime-trace/adapters")
def get_runtime_trace_adapters_route(project_id: str, request: Request) -> dict[str, Any]:
    """Danh mục năng lực 8 adapter vết chạy (G029 F05)."""
    with open_store(request, project_id) as (store, info):
        return model_payload(request, store, info, {"adapters": list_adapter_capabilities()})


@router.post("/flows/runtime-trace/adapters/probe")
@router.post("/runtime-trace/adapters/probe")
def probe_runtime_trace_adapter_route(
    project_id: str,
    request: Request,
    body: RuntimeTraceProbeBody,
) -> dict[str, Any]:
    """Kiểm tra định dạng một tệp trace, phân biệt `unrecognized` vs `truncated` (G029 F05)."""
    return _probe_adapter_impl(project_id, request, body)


@router.get("/flows/{flow_id}/motifs")
def get_flow_motifs(
    project_id: str,
    flow_id: int,
    request: Request,
    compare: int | None = Query(None, ge=1),
    exclude_utilities: bool = Query(False),
    exclude_tests: bool = Query(True),
    min_length: int = Query(1, ge=1, le=50),
) -> dict[str, Any]:
    """So sánh đoạn luồng dùng chung và điểm phân kỳ (`G026 C11`), tuân thủ `SourcePolicy`."""
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        if compare is not None:
            payload = compare_flow_motifs(
                store,
                flow_id,
                compare,
                root=info.path,
                source=source,
                exclude_utilities=exclude_utilities,
                exclude_tests=exclude_tests,
                min_length=min_length,
            )
        else:
            payload = find_shared_motifs_for_flow(
                store,
                flow_id,
                root=info.path,
                source=source,
                exclude_utilities=exclude_utilities,
                exclude_tests=exclude_tests,
                min_length=min_length,
            )
        return model_payload(request, store, info, payload)


@router.get("/flows/{flow_id}")
def get_flow(
    project_id: str,
    flow_id: int,
    request: Request,
    view: Annotated[FlowView, Query()] = "bfs",
    include_boundaries: bool = Query(False),
    depth: int | None = Query(None, ge=1, le=20),
    include_guards: bool = Query(False),
    include_effects: bool = Query(False),
    include_runtime: bool = Query(False),
    run_id: str | None = Query(None, max_length=128),
    compare: int | None = Query(None, ge=1),
) -> dict:
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        payload = flow_json(
            store,
            flow_id,
            root=info.path,
            view=view,
            include_boundaries=include_boundaries,
            depth=depth,
            source=source,
            include_guards=include_guards,
            include_effects=include_effects,
            include_runtime=include_runtime,
            run_id=run_id,
            compare=compare,
        )
        return model_payload(request, store, info, payload)


@router.get("/trace")
def trace_flow_route(
    project_id: str,
    request: Request,
    flow_id: int | None = Query(None, ge=1),
    entry: str | None = Query(None),
    include_http: bool = Query(True),
    view: Annotated[FlowView, Query()] = "bfs",
    include_boundaries: bool = Query(False),
    depth: int | None = Query(None, ge=1, le=20),
    include_guards: bool = Query(False),
    include_effects: bool = Query(False),
    include_runtime: bool = Query(False),
    run_id: str | None = Query(None, max_length=128),
    compare: int | None = Query(None, ge=1),
) -> dict:
    has_flow = flow_id is not None
    has_entry = bool(entry and entry.strip())
    if view in ("cross_service", "runtime_diff"):
        if has_flow and has_entry:
            raise ApiError(400, "bad_param", "Chỉ truyền tối đa một trong hai tham số: flow_id hoặc entry")
    elif view == "motifs":
        if has_flow == has_entry:
            raise ApiError(400, "bad_param", "Phải cung cấp đúng một trong hai tham số: flow_id hoặc entry")
    elif has_flow == has_entry:
        raise ApiError(400, "bad_param", "Phải cung cấp đúng một trong hai tham số: flow_id hoặc entry")
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        if has_entry and source is not None and not ModelGraph(store, info.path, source=source).allows_node(str(entry)):
            raise protected_source()
        payload = trace_flow_data(
            store,
            flow_id=flow_id,
            entry=entry,
            include_http=include_http,
            root=info.path,
            view=view,
            include_boundaries=include_boundaries,
            depth=depth,
            source=source,
            include_guards=include_guards,
            include_effects=include_effects,
            include_runtime=include_runtime,
            run_id=run_id,
            compare=compare,
        )
        return model_payload(request, store, info, payload)


@router.get("/tour")
def get_tour(project_id: str, request: Request, lang: str = Query("vi")) -> dict:
    """`lang=vi|en`: tour do engine sinh; mặc định `vi` như trước E4."""
    try:
        tour_lang = check_lang(lang, "vi")
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc
    with open_store(request, project_id) as (store, info):
        payload = build_tour(store, lang=tour_lang, root=info.path)
        if not for_model(request):
            return payload
        # `ModelGraph.filter` từ chối cả payload khi một bước bị bỏ (luồng có lỗ hổng); tour thì bỏ bước đó là đủ.
        return ModelGraph(store, info.path).filter_tour(payload)
