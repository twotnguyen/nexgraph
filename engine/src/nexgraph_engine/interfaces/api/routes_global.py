"""Graph chung nhiều repo (W8): thành viên, tìm kiếm chung, graph gộp chỉ đọc, xuất graph.json gộp."""
from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, Field

from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_export import _writable_dir
from nexgraph_engine.interfaces.api.routes_graph import for_model
from nexgraph_engine.analysis.global_graph.link import open_members
from nexgraph_engine.analysis.global_graph.store import GlobalStore
from nexgraph_engine.analysis.global_graph.view import (
    contract_detail_global,
    contracts_global,
    export_global,
    graph_global,
    search_global,
)
from nexgraph_engine.analysis.policy import protected_source
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.storage.store.graph_store import GraphStore

router = APIRouter(prefix="/v1/global")


def _models(members) -> dict[str, ModelGraph]:
    """Một chính sách cho mỗi dự án thành viên: nút trong graph chung mang tiền tố `<project_id>::`."""
    return {m.project_id: ModelGraph(GraphStore(m.conn), m.info.path) for m in members}


def _filter_graph(payload: dict, models: dict[str, ModelGraph]) -> dict:
    nodes = []
    for node in payload["nodes"]:
        project_id, _, node_id = node["id"].partition("::")
        model = models.get(project_id)
        if model is None or model.allows_node(node_id):
            nodes.append(node)
    keep = {node["id"] for node in nodes}
    filtered_he = []
    for he in payload.get("hyperedges") or []:
        he_nodes = he.get("nodes") or []
        he_pid = he.get("project_id")
        he_file = he.get("file")
        if he_pid and he_file:
            model = models.get(str(he_pid))
            if model is not None and not model.source.allows(str(he_file)):
                continue
        if he_nodes and all(nid in keep for nid in he_nodes):
            filtered_he.append(he)
    return {**payload, "nodes": nodes,
            "edges": [edge for edge in payload["edges"] if edge["source"] in keep and edge["target"] in keep],
            "hyperedges": filtered_he,
            "truncated": payload.get("truncated") or len(nodes) != len(payload["nodes"])}


class MemberBody(BaseModel):
    project_id: str = Field(min_length=36, max_length=36)


class GlobalExportBody(BaseModel):
    out_dir: str
    projects: list[str] | None = Field(default=None, max_length=100)


def _ids(raw: str | None) -> list[str] | None:
    return [p for p in raw.split(",") if p] if raw else None


@router.get("/projects")
def list_members(request: Request) -> list[dict]:
    services = request.app.state.services
    out = []
    for pid, added in GlobalStore(services.data_dir).members():
        info = services.registry.get(pid)
        out.append({"project_id": pid, "name": info.name if info else None, "path": str(info.path) if info else None,
                    "added_at": added, "available": bool(info and info.path.is_dir() and info.graph_db.is_file())})
    return out


@router.post("/projects", status_code=202)
def add_member(body: MemberBody, request: Request) -> dict:
    if for_model(request):
        raise protected_source()
    services = request.app.state.services
    if services.registry.get(body.project_id) is None:
        raise ApiError(404, "unknown_project", f"Không có dự án {body.project_id}")
    GlobalStore(services.data_dir).add(body.project_id)
    return {"project_id": body.project_id, "job_id": services.relink_global()}


@router.delete("/projects/{project_id}")
def remove_member(project_id: str, request: Request) -> dict:
    if for_model(request):
        raise protected_source()
    services = request.app.state.services
    if not GlobalStore(services.data_dir).remove(project_id):  # cạnh của dự án mất ngay (ON DELETE CASCADE)
        raise ApiError(404, "not_member", f"Dự án {project_id} không nằm trong graph chung")
    return {"removed": True, "job_id": services.relink_global()}


@router.get("/search")
def global_search(request: Request, q: str = Query(...), limit: int = Query(20, ge=1, le=100),
                  projects: str | None = None) -> list[dict]:
    services = request.app.state.services
    is_model = for_model(request)
    with open_members(services.data_dir, services.registry, _ids(projects)) as (members, _):
        hits = search_global(members, q, limit, for_model=is_model)
        if not is_model:
            return hits
        models = _models(members)
        return [hit for hit in hits if models[hit["project_id"]].allows_node(hit["node"]["id"])]


@router.get("/graph")
def global_graph(
    request: Request,
    projects: str | None = None,
    limit: Annotated[int, Query(ge=0, le=50000)] = 5000,
) -> dict:
    services = request.app.state.services
    is_model = for_model(request)
    with open_members(services.data_dir, services.registry, _ids(projects)) as (members, skipped):
        cross = GlobalStore(services.data_dir).edges([m.project_id for m in members])
        payload = {**graph_global(members, cross, limit, for_model=is_model), "skipped": skipped}
        return _filter_graph(payload, _models(members)) if is_model else payload


@router.post("/export")
def global_export(body: GlobalExportBody, request: Request) -> dict:
    if for_model(request):
        raise protected_source()
    services = request.app.state.services
    out_dir = _writable_dir(body.out_dir)
    with open_members(services.data_dir, services.registry, body.projects) as (members, skipped):
        if not members:
            raise ApiError(409, "no_members", "Graph chung chưa có dự án nào đã lập chỉ mục")
        cross = GlobalStore(services.data_dir).edges([m.project_id for m in members])
        try:
            return {**export_global(members, cross, out_dir), "skipped": skipped}
        except OSError as exc:
            raise ApiError(500, "export_failed", f"Không ghi được graph.json gộp: {exc.strerror}") from exc


@router.get("/contracts")
def global_contracts(
    request: Request,
    projects: str | None = Query(None),
    cursor: str | None = Query(None, max_length=512),
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    protocol: str | None = Query(None, max_length=64),
    status: str | None = Query(None, max_length=64),
    repo_id: str | None = Query(None, max_length=128),
    project_id: str | None = Query(None, max_length=128),
    include_unmatched: bool = Query(False),
    q: str | None = Query(None, max_length=256),
) -> dict:
    """Liệt kê hợp đồng API/gRPC/GraphQL/Event/SCIP liên repo, phân trang cursor & thu hồi thành viên tức thì."""
    services = request.app.state.services
    effective_repo = repo_id if repo_id is not None else project_id
    try:
        return contracts_global(
            services.data_dir,
            services.registry,
            project_ids=_ids(projects),
            cursor=cursor,
            limit=limit,
            protocol=protocol,
            status=status,
            repo_id=effective_repo,
            include_unmatched=include_unmatched,
            for_model=for_model(request),
            q=q,
        )
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc


@router.get("/contracts/{contract_id}")
def global_contract_detail(
    contract_id: str,
    request: Request,
    projects: str | None = Query(None),
) -> dict:
    """Chi tiết một hợp đồng liên repo theo `contract_id`."""
    services = request.app.state.services
    detail = contract_detail_global(
        services.data_dir,
        services.registry,
        contract_id,
        project_ids=_ids(projects),
        for_model=for_model(request),
    )
    if detail is None:
        raise ApiError(404, "not_found", f"Không có hợp đồng {contract_id}")
    return detail
