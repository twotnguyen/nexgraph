"""API tìm kiếm ngữ nghĩa cục bộ opt-in theo dự án (H2 + G024 D07/D09): trạng thái, provenance, phân trang cursor."""
from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, Field

from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.analysis.semantic_search.catalog import DEFAULT_MODEL, models_root
from nexgraph_engine.analysis.semantic_search.cursor import graph_revision, policy_digest
from nexgraph_engine.analysis.semantic_search.index import (
    inspect_chunks,
    retrieval_health,
    vectors_db_path,
    vectors_overview,
)
from nexgraph_engine.analysis.semantic_search.search import SemanticSearchUnavailable, paginated_search
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store

router = APIRouter(prefix="/v1/projects/{project_id}/semantic-search")


class ConfigureBody(BaseModel):
    enabled: bool
    weight: float | None = Field(default=None, ge=0.05, le=10.0)


class SemanticQueryBody(BaseModel):
    query: str = Field(..., min_length=1, max_length=2000)
    mode: Literal["keyword", "semantic", "hybrid"] = "semantic"
    kinds: list[str] | None = None
    scope: str | None = None
    page_size: int | None = Field(default=None, ge=1, le=200)
    cursor: str | dict[str, Any] | None = None
    snapshot: str | dict[str, Any] | None = None
    hide_utilities: bool = False
    compact_tree: bool = False
    include_tests: bool = False


def _service(request: Request, project_id: str):
    services = request.app.state.services
    if services.registry.get(project_id) is None:
        raise ApiError(404, "unknown_project", f"Không có dự án {project_id}")
    return services.semantic


@router.get("")
def semantic_status(project_id: str, request: Request) -> dict:
    service = _service(request, project_id)
    out = service.status(project_id)
    info = request.app.state.services.registry.get(project_id)
    if info is not None and info.graph_db.is_file():
        vpath = vectors_db_path(request.app.state.services.data_dir, project_id)
        if vpath.is_file():
            overview = vectors_overview(
                vpath,
                DEFAULT_MODEL,
                models_root(request.app.state.services.data_dir),
                graph_db=info.graph_db,
            )
            out["model"] = overview["model"]
            out["index"] = overview["index"]
        try:
            with open_store(request, project_id) as (store, pinfo):
                source = SourcePolicy(pinfo.path, store.last_exclude())
                out["index"]["revision"] = graph_revision(store)
                out["index"]["policy_digest"] = policy_digest(source)
        except ApiError:
            pass
    return out


@router.get("/health")
def semantic_health(project_id: str, request: Request) -> dict:
    services = request.app.state.services
    info = services.registry.get(project_id)
    if info is None:
        raise ApiError(404, "unknown_project", f"Không có dự án {project_id}")
    vpath = vectors_db_path(services.data_dir, project_id)
    source = None
    if for_model(request) and info.graph_db.is_file():
        with open_store(request, project_id) as (store, pinfo):
            source = SourcePolicy(pinfo.path, store.last_exclude())
    health = retrieval_health(
        vpath,
        info.graph_db if info.graph_db.is_file() else None,
        DEFAULT_MODEL,
        models_root(services.data_dir),
        source=source,
    )
    health["download"] = services.semantic.download_status()
    return health


@router.get("/chunks")
def semantic_chunks(
    project_id: str,
    request: Request,
    node_id: str | None = Query(None),
    file: str | None = Query(None),
    status: Literal["verified", "unverified", "orphaned", "incompatible_encoder"] | None = Query(None),
    offset: int = Query(0, ge=0),
    limit: int = Query(100, ge=1, le=500),
) -> dict:
    services = request.app.state.services
    vpath = vectors_db_path(services.data_dir, project_id)
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        payload = inspect_chunks(
            vpath,
            store,
            info.path,
            DEFAULT_MODEL,
            source=source,
            node_id=node_id,
            file=file,
            status=status,
            offset=offset,
            limit=limit,
        )
        return model_payload(request, store, info, payload)


@router.post("/query")
def semantic_query_paginated(project_id: str, request: Request, body: SemanticQueryBody) -> dict:
    services = request.app.state.services
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        try:
            payload = paginated_search(
                store,
                info.path,
                body.query,
                mode=body.mode,
                kinds=body.kinds,
                scope=body.scope,
                page_size=body.page_size,
                cursor=body.cursor,
                snapshot=body.snapshot,
                data_dir=services.data_dir,
                project_id=project_id,
                source=source,
                hide_utilities=body.hide_utilities,
                compact_tree=body.compact_tree,
                include_tests=body.include_tests,
                sanitize=for_model(request),
            )
            return model_payload(request, store, info, payload)
        except SemanticSearchUnavailable as exc:
            raise ApiError(400, "semantic_disabled", str(exc)) from exc


@router.put("")
def configure_semantic(project_id: str, request: Request, body: ConfigureBody) -> dict:
    try:
        return _service(request, project_id).configure(project_id, body.enabled, body.weight)
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc


@router.post("/index")
def start_semantic_index(project_id: str, request: Request, force: bool = Query(False)) -> dict:
    service = _service(request, project_id)
    try:
        return service.start_index(project_id, force=force)
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc


@router.post("/index/cancel")
def cancel_semantic_index(project_id: str, request: Request) -> dict:
    service = _service(request, project_id)
    service.cancel_index(project_id)
    return service.status(project_id)


@router.post("/download")
def start_semantic_download(project_id: str, request: Request) -> dict:
    service = _service(request, project_id)
    service.start_download()
    return service.status(project_id)


@router.post("/download/cancel")
def cancel_semantic_download(project_id: str, request: Request) -> dict:
    service = _service(request, project_id)
    service.cancel_download()
    return service.status(project_id)
