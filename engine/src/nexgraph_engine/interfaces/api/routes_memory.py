"""Bộ nhớ làm việc và Memory neo vào node (W10). Ghi qua `memory.writer` (khoá ghi của dự án)."""
from __future__ import annotations

import sqlite3
from collections.abc import Callable
from typing import Annotated, Literal

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, Field

from nexgraph_engine.analysis import memory
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, open_store
from nexgraph_engine.analysis.query.context import locate_json
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.storage.store.graph_store import GraphStore

router = APIRouter(prefix="/v1/projects/{project_id}")


class MemoryRecallBody(BaseModel):
    query: str | None = Field(default=None, max_length=memory.MAX_TEXT)
    node_id: str | None = Field(default=None, max_length=2048)
    node_ids: list[str] | None = Field(default=None, max_length=memory.MAX_NODES)
    limit: int = Field(default=50, ge=1, le=200)
    include_history: bool = False
    scope: Literal["memory", "investigation", "all"] | None = None


class MemoryBody(BaseModel):
    kind: str = Field(max_length=32)
    text: str = Field(max_length=memory.MAX_TEXT)
    node_ids: list[str] = Field(default_factory=list, max_length=memory.MAX_NODES)
    supersedes_id: int | None = Field(default=None, ge=1)


class MemoryPatchBody(BaseModel):
    text: str | None = Field(default=None, max_length=memory.MAX_TEXT)
    trang_thai: Literal["hieu_luc", "can_ra_lai", "het_hieu_luc"] | None = None
    confirm: bool = False


class CitationBody(BaseModel):
    file: str = Field(min_length=1, max_length=2048)
    line: int = Field(ge=1)


class RatingBody(BaseModel):
    question: str = Field(max_length=200_000)  # engine cắt còn MAX_TEXT
    answer: str = Field(max_length=200_000)
    outcome: Literal["huu_ich", "ngo_cut", "da_sua"]
    correction: str | None = Field(None, max_length=memory.MAX_TEXT)
    citations: list[CitationBody] = Field(default_factory=list, max_length=200)


def _write(request: Request, project_id: str, body: Callable[[sqlite3.Connection], dict]) -> dict:
    services = request.app.state.services
    info = services.registry.get(project_id)
    if info is None:
        raise ApiError(404, "unknown_project", f"Không có dự án {project_id}")
    if services.jobs.is_active(project_id):
        raise ApiError(409, "index_running", "Dự án đang được lập chỉ mục, thử lại khi xong")
    try:
        with memory.writer(info.graph_db) as conn:
            return body(conn)
    except memory.MemoryBusy as exc:
        raise ApiError(409, "index_running", str(exc)) from exc
    except KeyError as exc:
        raise ApiError(404, "unknown_memory", f"Không có ký ức {exc.args[0]}") from exc
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc
    except sqlite3.IntegrityError as exc:
        raise ApiError(400, "bad_param", "Dữ liệu ghi nhớ không hợp lệ") from exc


def _ai_filter(request: Request, store: GraphStore, info):
    """Chỉ khi trả cho model: ẩn ký ức có node thuộc nguồn bị loại khỏi ngữ cảnh AI."""
    return memory.source_filter(SourcePolicy(info.path, store.last_exclude()), store.conn) if for_model(request) else None


def _cited_nodes(conn: sqlite3.Connection, citations: list[CitationBody]) -> list[str]:
    store, ids = GraphStore(conn), []
    for c in citations:
        try:
            node_id = locate_json(store, c.file, c.line)["node"]["id"]
        except ApiError:
            continue  # trích dẫn tới tệp chưa lập chỉ mục: bỏ qua
        if node_id not in ids:
            ids.append(node_id)
    return ids[:memory.MAX_NODES]


def _run_recall(
    request: Request,
    project_id: str,
    *,
    query: str | None,
    node_id: str | None,
    node_ids: list[str] | None,
    limit: int,
    include_history: bool,
    scope: str | None,
) -> dict:
    with open_store(request, project_id) as (store, info):
        model_audience = for_model(request)
        source = SourcePolicy(info.path, store.last_exclude()) if model_audience else None
        allows = memory.source_filter(source, store.conn) if source is not None else None
        try:
            return memory.recall(
                store.conn,
                query=query,
                node_id=node_id,
                node_ids=node_ids,
                limit=limit,
                allows=allows,
                include_history=include_history,
                scope=scope,
                data_dir=request.app.state.services.data_dir,
                project_id=project_id,
                source=source,
                include_private=not model_audience,
            )
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc


@router.get("/memory")
def recall(
    project_id: str,
    request: Request,
    node: Annotated[str | None, Query(max_length=2048)] = None,
    node_ids: Annotated[str | None, Query(max_length=8192)] = None,
    q: Annotated[str | None, Query(max_length=memory.MAX_TEXT)] = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    include_history: Annotated[bool, Query()] = False,
    scope: Annotated[Literal["memory", "investigation", "all"] | None, Query()] = None,
) -> dict:
    parsed_ids = [s.strip() for s in node_ids.split(",") if s.strip()] if node_ids else None
    return _run_recall(
        request,
        project_id,
        query=q,
        node_id=node,
        node_ids=parsed_ids,
        limit=limit,
        include_history=include_history,
        scope=scope,
    )


@router.post("/memory/recall")
def recall_post(
    project_id: str,
    request: Request,
    body: MemoryRecallBody | None = None,
) -> dict:
    req = body or MemoryRecallBody()
    return _run_recall(
        request,
        project_id,
        query=req.query,
        node_id=req.node_id,
        node_ids=req.node_ids,
        limit=req.limit,
        include_history=req.include_history,
        scope=req.scope,
    )


@router.post("/memory")
def add_memory(project_id: str, body: MemoryBody, request: Request) -> dict:
    info = request.app.state.services.registry.get(project_id)

    def _run(conn: sqlite3.Connection) -> dict:
        allows = _ai_filter(request, GraphStore(conn), info) if info is not None else None
        return memory.remember(
            conn,
            body.kind,
            body.text,
            body.node_ids,
            "nguoi_dung",
            allows=allows,
            root=info.path if info is not None else None,
            supersedes_id=body.supersedes_id,
        )

    return _write(request, project_id, _run)


@router.patch("/memory/{memory_id}")
def patch_memory(project_id: str, memory_id: int, body: MemoryPatchBody, request: Request) -> dict:
    info = request.app.state.services.registry.get(project_id)

    def _run(conn: sqlite3.Connection) -> dict:
        allows = _ai_filter(request, GraphStore(conn), info) if info is not None else None
        return memory.update_memory(
            conn,
            memory_id,
            text=body.text,
            trang_thai=body.trang_thai,
            confirm=body.confirm,
            root=info.path if info is not None else None,
            allows=allows,
        )

    return _write(request, project_id, _run)


@router.delete("/memory/{memory_id}")
def delete_memory(project_id: str, memory_id: int, request: Request) -> dict:
    info = request.app.state.services.registry.get(project_id)

    def _run(conn: sqlite3.Connection) -> dict:
        allows = _ai_filter(request, GraphStore(conn), info) if info is not None else None
        return memory.soft_delete_memory(conn, memory_id, allows=allows)

    return _write(request, project_id, _run)


@router.post("/memory/ratings")
def add_rating(project_id: str, body: RatingBody, request: Request) -> dict:
    return _write(request, project_id, lambda conn: memory.rate(
        conn, body.question, body.answer, body.outcome, _cited_nodes(conn, body.citations), body.correction))


@router.get("/lessons")
def get_lessons(project_id: str, request: Request) -> dict:
    with open_store(request, project_id) as (store, info):
        return memory.lessons(store.conn, allows=_ai_filter(request, store, info))
