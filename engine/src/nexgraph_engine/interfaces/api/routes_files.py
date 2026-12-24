"""Route HTTP cho đọc tệp, outline CST và grep kèm enclosing symbol (G012)."""
from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Query, Request

from nexgraph_engine.analysis.query import project_files
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.interfaces.api.routes_graph import model_payload, open_store

router = APIRouter(prefix="/v1/projects/{project_id}")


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
