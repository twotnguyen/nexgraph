"""API HTTP cho Tổng quan dự án (`/overview`) và Danh mục / Sequence / Export API Routes (`/api/*`)."""
from __future__ import annotations

import re
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query, Request

from nexgraph_engine.analysis.export.openapi_draft import export_openapi_yaml, export_routes_markdown
from nexgraph_engine.analysis.overview.profile import build_overview
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.analysis.routes.catalog import list_routes, route_sequence
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store

router = APIRouter(prefix="/v1/projects/{project_id}")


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
        keep = SourcePolicy(info.path, store.last_exclude()).allows if for_model(request) else None
        payload = build_overview(store, info.path, project_id=project_id, keep_file=keep, lang=lang)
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
) -> dict[str, Any]:
    """Danh mục HTTP routes, client calls, DTOs, middlewares và bảng DB chạm tới."""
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
        )
        return payload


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
