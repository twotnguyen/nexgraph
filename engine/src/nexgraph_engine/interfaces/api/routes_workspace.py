"""API HTTP cho tuỳ chọn thẻ workspace và danh sách ghim vào báo cáo (lưu ở `app.db` v6)."""
from __future__ import annotations

import json
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator

from nexgraph_engine.analysis.query.source_policy import protected_source
from nexgraph_engine.core.schema.db import open_app_db
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model
from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore, DEFAULT_PROJECT_ID

router = APIRouter(prefix="/v1/projects/{project_id}")


class TabPrefItemBody(BaseModel):
    model_config = ConfigDict(strict=True)

    id: str = Field(min_length=1, max_length=64)
    pinned: bool
    hidden: bool
    order: int


class TabPrefsPutBody(BaseModel):
    items: list[TabPrefItemBody] = Field(max_length=100)


MAX_PIN_DATA_BYTES = 524_288  # 512 KiB, khớp giới hạn IPC phía desktop


class PinnedReportCreateBody(BaseModel):
    view_id: str = Field(min_length=1, max_length=64)
    title: str = Field(min_length=1, max_length=255)
    kind: Literal["summary", "table", "diagram", "metrics", "evidence"]
    data: dict[str, Any]

    @field_validator("data")
    @classmethod
    def _validate_data_size(cls, value: dict[str, Any]) -> dict[str, Any]:
        try:
            encoded = json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8")
        except (TypeError, ValueError) as exc:
            raise ValueError(f"Dữ liệu ghim báo cáo không phải JSON hợp lệ: {exc}") from exc
        if len(encoded) > MAX_PIN_DATA_BYTES:
            raise ValueError(f"Dữ liệu ghim báo cáo vượt giới hạn {MAX_PIN_DATA_BYTES} byte")
        return value


def _resolve_app_db(request: Request, project_id: str, *, allow_default: bool = False) -> Path:
    services = getattr(request.app.state, "services", None)
    if services is not None:
        if not (allow_default and project_id == DEFAULT_PROJECT_ID) and services.registry.get(project_id) is None:
            raise ApiError(404, "unknown_project", f"Không có dự án {project_id}")
        return Path(services.data_dir) / "app.db"
    app_db = getattr(request.app.state, "app_db", None)
    if app_db is None:
        raise ApiError(500, "internal_error", "Thiếu cấu hình app_db")
    return Path(app_db)


@contextmanager
def _open_prefs(
    request: Request,
    project_id: str,
    *,
    allow_default: bool = False,
    read_only: bool = False,
) -> Iterator[AppPrefsStore]:
    app_db_path = _resolve_app_db(request, project_id, allow_default=allow_default)
    use_ro = read_only and app_db_path.exists()
    conn = open_app_db(app_db_path, read_only=use_ro)
    try:
        yield AppPrefsStore(conn)
    finally:
        conn.close()


@router.get("/workspace/tab-prefs")
def get_tab_prefs(project_id: str, request: Request) -> dict[str, Any]:
    if for_model(request):
        raise protected_source()
    app_db_path = _resolve_app_db(request, project_id, allow_default=True)
    if not app_db_path.exists():
        return {"items": []}
    try:
        with _open_prefs(request, project_id, allow_default=True, read_only=True) as store:
            return {"items": store.get_tab_prefs(project_id)}
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc


@router.put("/workspace/tab-prefs")
def put_tab_prefs(project_id: str, body: TabPrefsPutBody, request: Request) -> dict[str, Any]:
    if for_model(request):
        raise protected_source()
    items = [item.model_dump() for item in body.items]
    try:
        with _open_prefs(request, project_id, allow_default=True) as store:
            return {"items": store.save_tab_prefs(project_id, items)}
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc


@router.get("/report/pinned")
def list_pinned_reports(project_id: str, request: Request) -> dict[str, Any]:
    if for_model(request):
        raise protected_source()
    app_db_path = _resolve_app_db(request, project_id)
    if not app_db_path.exists():
        return {"items": []}
    try:
        with _open_prefs(request, project_id, read_only=True) as store:
            return {"items": store.list_pins(project_id)}
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc


@router.post("/report/pinned")
def create_pinned_report(project_id: str, body: PinnedReportCreateBody, request: Request) -> dict[str, Any]:
    if for_model(request):
        raise protected_source()
    try:
        with _open_prefs(request, project_id) as store:
            return store.add_pin(project_id, body.view_id, body.title, body.kind, body.data)
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc


@router.delete("/report/pinned/{pin_id}")
def delete_pinned_report(project_id: str, pin_id: int, request: Request) -> dict[str, Any]:
    if for_model(request):
        raise protected_source()
    try:
        with _open_prefs(request, project_id) as store:
            deleted = store.delete_pin(project_id, pin_id)
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc
    if not deleted:
        raise ApiError(404, "unknown_pin", f"Không có mục báo cáo ghim {pin_id}")
    return {"deleted": True, "id": pin_id}
