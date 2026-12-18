"""API tìm kiếm ngữ nghĩa cục bộ opt-in theo dự án (H2): bật/tắt, tải model, nhúng nền, trạng thái."""
from __future__ import annotations

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, Field

from nexgraph_engine.interfaces.api.errors import ApiError

router = APIRouter(prefix="/v1/projects/{project_id}/semantic-search")


class ConfigureBody(BaseModel):
    enabled: bool
    weight: float | None = Field(default=None, ge=0.05, le=10.0)


def _service(request: Request, project_id: str):
    services = request.app.state.services
    if services.registry.get(project_id) is None:
        raise ApiError(404, "unknown_project", f"Không có dự án {project_id}")
    return services.semantic


@router.get("")
def semantic_status(project_id: str, request: Request) -> dict:
    return _service(request, project_id).status(project_id)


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
