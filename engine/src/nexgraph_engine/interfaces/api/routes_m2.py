"""API HTTP cho các góc nhìn M2: Kiến trúc C4 (`/c4`), Tech Stack (`/stack`), Hạ tầng & Cấu hình (`/infra`), và So sánh Pattern (`/architecture/compare`)."""
from __future__ import annotations

from collections.abc import Callable
from typing import Any, Literal

from fastapi import APIRouter, Query, Request

from nexgraph_engine.analysis.arch.pattern_compare import build_pattern_compare
from nexgraph_engine.analysis.c4.builder import build_c4
from nexgraph_engine.analysis.infra.scanner import build_deployment_view, build_infra_config
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.analysis.stack.analyzer import build_tech_stack
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.projects import ProjectInfo

router = APIRouter(prefix="/v1/projects/{project_id}")


def _keep_file_for_request(
    request: Request,
    store: GraphStore,
    info: ProjectInfo,
) -> Callable[[str], bool] | None:
    return SourcePolicy(info.path, store.last_exclude()).allows if for_model(request) else None


@router.get("/c4")
def project_c4(
    project_id: str,
    request: Request,
    lang: Literal["vi", "en"] = Query("vi"),
    projection: Literal["structure", "sequence", "deployment"] | None = Query(None),
    level: Literal["context", "container", "component"] = Query("container"),
) -> dict[str, Any]:
    """Sơ đồ kiến trúc C4 3 mức (Context, Container, Component) kèm Mermaid, PlantUML và phép chiếu G027."""
    with open_store(request, project_id) as (store, info):
        keep = _keep_file_for_request(request, store, info)
        try:
            payload = build_c4(
                store,
                info.path,
                keep_file=keep,
                lang=lang,
                projection=projection,
                level=level,
            )
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        return model_payload(request, store, info, payload)


@router.get("/stack")
def project_stack(
    project_id: str,
    request: Request,
    lang: Literal["vi", "en"] = Query("vi"),
    sections: str | None = Query(None),
) -> dict[str, Any]:
    """Danh mục Tech Stack, phụ thuộc từ manifest/lockfile, import thực tế, Tech Radar và usage/deprecations."""
    with open_store(request, project_id) as (store, info):
        keep = _keep_file_for_request(request, store, info)
        try:
            payload = build_tech_stack(
                store,
                info.path,
                keep_file=keep,
                lang=lang,
                sections=sections,
            )
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        return model_payload(request, store, info, payload)


@router.get("/infra")
def project_infra(
    project_id: str,
    request: Request,
    lang: Literal["vi", "en"] = Query("vi"),
    view: Literal["config", "deployment"] | None = Query(None),
) -> dict[str, Any]:
    """Cấu trúc container/K8s, Helm, OCI, pipeline CI/CD và bảng khoá biến môi trường (không đọc giá trị bí mật)."""
    with open_store(request, project_id) as (store, info):
        keep = _keep_file_for_request(request, store, info)
        if view == "deployment":
            payload = build_deployment_view(store, info.path, keep_file=keep, lang=lang)
        else:
            payload = build_infra_config(store, info.path, keep_file=keep, lang=lang)
        return model_payload(request, store, info, payload)


@router.get("/architecture/compare")
def architecture_compare(
    project_id: str,
    request: Request,
    lang: Literal["vi", "en"] = Query("vi"),
) -> dict[str, Any]:
    """So sánh tầng kiến trúc chuẩn của pattern với luồng phụ thuộc thực tế và vi phạm kèm `file:line`."""
    with open_store(request, project_id) as (store, info):
        keep = _keep_file_for_request(request, store, info)
        payload = build_pattern_compare(store, info.path, keep_file=keep, lang=lang)
        return model_payload(request, store, info, payload)
