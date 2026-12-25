"""Route HTTP cho đọc tệp, outline CST, grep kèm enclosing symbol (G012) và đọc bảng chỉ đọc (G048)."""
from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, ConfigDict, Field

from nexgraph_engine.analysis.query import project_files
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.analysis.query.tabular import (
    DEFAULT_LIMIT,
    DEFAULT_MAX_CELL_BYTES,
    DEFAULT_MAX_RESPONSE_BYTES,
    MAX_LIMIT,
    SortDir,
    TabularFormat,
    inspect_tabular_file,
)
from nexgraph_engine.core.schema.db import UnsafeDatabasePathError
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import model_payload, open_store

router = APIRouter(prefix="/v1/projects/{project_id}")


class TabularInspectBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    path: str = Field(min_length=1, max_length=2048)
    format: TabularFormat | None = None
    table: str | None = Field(default=None, max_length=256)
    columns: list[str] | None = Field(default=None, max_length=200)
    offset: int = Field(default=0, ge=0, le=10_000_000)
    cursor: str | None = Field(default=None, max_length=1024)
    limit: int = Field(default=DEFAULT_LIMIT, ge=1, le=MAX_LIMIT)
    sort_by: str | None = Field(default=None, max_length=256)
    sort_dir: SortDir = "asc"
    filter_column: str | None = Field(default=None, max_length=256)
    filter_value: str | None = Field(default=None, max_length=1024)
    max_cell_bytes: int = Field(default=DEFAULT_MAX_CELL_BYTES, ge=1, le=65536)
    max_bytes: int = Field(default=DEFAULT_MAX_RESPONSE_BYTES, ge=1, le=1_048_576)


@router.get("/files/read")
def read_project_file(
    project_id: str,
    request: Request,
    path: str = Query(...),
    start: int | None = Query(None, ge=1),
    end: int | None = Query(None, ge=1),
    view: Literal["content", "outline"] = Query("content"),
    offset: int = Query(0, ge=0),
    limit: int = Query(200, ge=1, le=1000),
) -> dict:
    with open_store(request, project_id) as (store, info):
        policy = SourcePolicy(info.path, store.last_exclude())
        payload = project_files.read_file(
            info.path,
            policy,
            path,
            start,
            end,
            view=view,
            offset=offset,
            limit=limit,
        )
        return model_payload(request, store, info, payload)


@router.get("/files/grep")
def grep_project_files(
    project_id: str,
    request: Request,
    pattern: str = Query(...),
    path: str | None = Query(None),
    include: str | None = Query(None),
    literal: bool = Query(False),
    case_sensitive: bool = Query(True),
    limit: int = Query(100, ge=1, le=500),
    enclosing: bool = Query(False),
) -> dict:
    with open_store(request, project_id) as (store, info):
        policy = SourcePolicy(info.path, store.last_exclude())
        payload = project_files.grep(
            info.path,
            policy,
            pattern,
            path,
            include,
            literal,
            case_sensitive,
            limit,
            enclosing=enclosing,
        )
        return model_payload(request, store, info, payload)


@router.post("/files/tabular")
def inspect_project_tabular(
    project_id: str,
    body: TabularInspectBody,
    request: Request,
) -> dict[str, Any]:
    """Đọc tệp CSV/TSV phân trang hoặc truy vấn SQLite ngoài chỉ đọc (chặn symlink, trigger & SourcePolicy)."""
    with open_store(request, project_id) as (store, info):
        policy = SourcePolicy(info.path, store.last_exclude())
        try:
            payload = inspect_tabular_file(
                info.path,
                body.path,
                source=policy,
                format=body.format,
                table=body.table,
                columns=body.columns,
                offset=body.offset,
                cursor=body.cursor,
                limit=body.limit,
                sort_by=body.sort_by,
                sort_dir=body.sort_dir,
                filter_column=body.filter_column,
                filter_value=body.filter_value,
                max_cell_bytes=body.max_cell_bytes,
                max_bytes=body.max_bytes,
            )
        except UnsafeDatabasePathError as exc:
            raise ApiError(400, "unsafe_database_path", str(exc)) from exc
        return model_payload(request, store, info, payload)
