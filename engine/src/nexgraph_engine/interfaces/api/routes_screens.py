"""API HTTP cho góc nhìn M3: Màn hình & Giao diện (`/screens`, `/screens/components`, `/screens/state`, `/screens/journeys`)."""
from __future__ import annotations

from collections.abc import Callable
from typing import Any, Literal

from fastapi import APIRouter, Query, Request

from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.analysis.screens.builder import (
    component_tree,
    list_screens,
    state_management,
    user_journeys,
)
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.projects import ProjectInfo

router = APIRouter(prefix="/v1/projects/{project_id}")
_VALID_SCREEN_SECTIONS = frozenset({"props", "state", "events", "navigation", "design_tokens", "all"})


def _validate_screen_sections(sections: str | None) -> None:
    if sections is None:
        return
    parts = [p.strip().lower() for p in sections.split(",") if p.strip()]
    bad = [p for p in parts if p not in _VALID_SCREEN_SECTIONS]
    if not parts or bad:
        raise ApiError(400, "bad_param", f"Mục màn hình không hợp lệ: {', '.join(bad) if bad else sections}")


def _keep_file_for_request(
    request: Request,
    store: GraphStore,
    info: ProjectInfo,
) -> Callable[[str], bool] | None:
    return SourcePolicy(info.path, store.last_exclude()).allows if for_model(request) else None


@router.get("/screens")
def project_screens(
    project_id: str,
    request: Request,
    lang: Literal["vi", "en"] = Query("vi"),
    sections: str | None = Query(None),
    include_events: bool = Query(False),
) -> dict[str, Any]:
    """Storyboard các màn hình UI, route path, params, API gọi, state sử dụng và cạnh điều hướng."""
    _validate_screen_sections(sections)
    with open_store(request, project_id) as (store, info):
        keep = _keep_file_for_request(request, store, info)
        try:
            payload = list_screens(
                store,
                info.path,
                keep_file=keep,
                lang=lang,
                sections=sections,
                include_events=include_events,
            )
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        return model_payload(request, store, info, payload)


@router.get("/screens/components")
def project_screen_components(
    project_id: str,
    request: Request,
    lang: Literal["vi", "en"] = Query("vi"),
    include_events: bool = Query(False),
) -> dict[str, Any]:
    """Cây Component / Widget phân cấp kèm props, số lần sử dụng và kích thước LOC."""
    with open_store(request, project_id) as (store, info):
        keep = _keep_file_for_request(request, store, info)
        payload = component_tree(
            store,
            info.path,
            keep_file=keep,
            lang=lang,
            include_events=include_events,
        )
        return model_payload(request, store, info, payload)


@router.get("/screens/state")
def project_screen_state(
    project_id: str,
    request: Request,
    lang: Literal["vi", "en"] = Query("vi"),
) -> dict[str, Any]:
    """Phát hiện Store/BLoC/Provider/Slice, ánh xạ readers/writers và chuỗi luồng sự kiện UI."""
    with open_store(request, project_id) as (store, info):
        keep = _keep_file_for_request(request, store, info)
        payload = state_management(store, info.path, keep_file=keep, lang=lang)
        return model_payload(request, store, info, payload)


@router.get("/screens/journeys")
def project_screen_journeys(
    project_id: str,
    request: Request,
    lang: Literal["vi", "en"] = Query("vi"),
) -> dict[str, Any]:
    """Hành trình người dùng end-to-end từ Screen -> Navigate -> API -> Handler -> DB Table."""
    with open_store(request, project_id) as (store, info):
        keep = _keep_file_for_request(request, store, info)
        payload = user_journeys(store, info.path, keep_file=keep, lang=lang)
        return model_payload(request, store, info, payload)
