"""Route HTTP cho luồng thực thi (F11) và Semantic Twin / Guard-Effect (G011)."""
from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Query, Request

from nexgraph_engine.analysis.flows.query import flow_json, list_flows_json, trace_flow_data
from nexgraph_engine.analysis.flows.twin import build_file_semantic_twin, build_semantic_twin
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.analysis.report.i18n import check_lang
from nexgraph_engine.analysis.tour.build import build_tour
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store

router = APIRouter(prefix="/v1/projects/{project_id}")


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


@router.get("/flows/{flow_id}")
def get_flow(
    project_id: str,
    flow_id: int,
    request: Request,
    view: Literal["bfs", "code_order", "cross_service"] = Query("bfs"),
    include_boundaries: bool = Query(False),
    depth: int | None = Query(None, ge=1, le=20),
    include_guards: bool = Query(False),
    include_effects: bool = Query(False),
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
        )
        return model_payload(request, store, info, payload)


@router.get("/trace")
def trace_flow_route(
    project_id: str,
    request: Request,
    flow_id: int | None = Query(None, ge=1),
    entry: str | None = Query(None),
    include_http: bool = Query(True),
    view: Literal["bfs", "code_order", "cross_service"] = Query("bfs"),
    include_boundaries: bool = Query(False),
    depth: int | None = Query(None, ge=1, le=20),
    include_guards: bool = Query(False),
    include_effects: bool = Query(False),
) -> dict:
    has_flow = flow_id is not None
    has_entry = bool(entry and entry.strip())
    if view == "cross_service":
        if has_flow and has_entry:
            raise ApiError(400, "bad_param", "Chỉ truyền tối đa một trong hai tham số: flow_id hoặc entry")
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
