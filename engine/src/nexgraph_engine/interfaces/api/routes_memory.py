"""Bộ nhớ làm việc, ghi chú neo (`ghi_chu_neo`), truy vấn hai trục thời gian và đóng góp tài liệu ngoài."""
from __future__ import annotations

import sqlite3
from collections.abc import Callable
from contextlib import closing
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, Field

from nexgraph_engine.analysis import memory
from nexgraph_engine.analysis.memory.annotations import (
    _node_at_line,
    compute_line_digest_for_file,
    manual_rebind_annotation,
    rebind_annotations,
)
from nexgraph_engine.analysis.query.context import locate_json
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.core.schema.db import open_app_db
from nexgraph_engine.indexing.docs.holders import (
    compute_source_contributions,
    preview_source_removal,
)
from nexgraph_engine.indexing.sources import sources_root
from nexgraph_engine.interfaces.api.errors import ApiError, graph_error, open_graph_readonly
from nexgraph_engine.interfaces.api.routes_graph import for_model, open_store
from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore
from nexgraph_engine.storage.store.graph_store import GraphStore

router = APIRouter(prefix="/v1/projects/{project_id}")

RecallScope = Literal["memory", "investigation", "annotations", "lessons", "all"]


class MemoryRecallBody(BaseModel):
    query: str | None = Field(default=None, max_length=memory.MAX_TEXT)
    node_id: str | None = Field(default=None, max_length=2048)
    node_ids: list[str] | None = Field(default=None, max_length=memory.MAX_NODES)
    limit: int = Field(default=50, ge=1, le=200)
    include_history: bool = False
    scope: RecallScope | None = None
    as_of: int | str | None = None
    known_at: int | str | None = None
    filters: list[list[dict[str, Any]]] | None = None
    list_all: bool = False


class MemoryBody(BaseModel):
    kind: str = Field(max_length=32)
    text: str = Field(max_length=memory.MAX_TEXT)
    node_ids: list[str] = Field(default_factory=list, max_length=memory.MAX_NODES)
    supersedes_id: int | None = Field(default=None, ge=1)
    valid_at: int | str | None = None
    invalid_at: int | str | None = None


class MemoryPatchBody(BaseModel):
    text: str | None = Field(default=None, max_length=memory.MAX_TEXT)
    trang_thai: Literal["hieu_luc", "can_ra_lai", "het_hieu_luc"] | None = None
    confirm: bool = False
    valid_at: int | str | None = None
    invalid_at: int | str | None = None


class CitationBody(BaseModel):
    file: str = Field(min_length=1, max_length=2048)
    line: int = Field(ge=1)


class RatingBody(BaseModel):
    question: str = Field(max_length=200_000)  # engine cắt còn MAX_TEXT
    answer: str = Field(max_length=200_000)
    outcome: Literal["huu_ich", "ngo_cut", "da_sua"]
    correction: str | None = Field(None, max_length=memory.MAX_TEXT)
    citations: list[CitationBody] = Field(default_factory=list, max_length=200)


class AnnotationCreateBody(BaseModel):
    id: str | None = Field(default=None, max_length=128)
    rel_path: str = Field(min_length=1, max_length=1024)
    line: int = Field(ge=1)
    node_id: str | None = Field(default=None, max_length=2048)
    content_digest: str | None = Field(default=None, min_length=64, max_length=64)
    line_text: str | None = Field(default=None, max_length=8000)
    body: str = Field(min_length=1, max_length=8000)
    shared: bool = False
    author: Literal["user", "nex_pinned"] = "user"


class AnnotationPatchBody(BaseModel):
    rel_path: str | None = Field(default=None, max_length=1024)
    line: int | None = Field(default=None, ge=1)
    node_id: str | None = Field(default=None, max_length=2048)
    content_digest: str | None = Field(default=None, min_length=64, max_length=64)
    line_text: str | None = Field(default=None, max_length=8000)
    body: str | None = Field(default=None, min_length=1, max_length=8000)
    shared: bool | None = None


class AnnotationRebindBody(BaseModel):
    rel_path: str | None = Field(default=None, max_length=1024)
    annotation_id: str | None = Field(default=None, max_length=128)


class AnnotationManualRebindBody(BaseModel):
    line: int = Field(ge=1)
    node_id: str | None = Field(default=None, max_length=2048)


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
    as_of: int | str | None,
    known_at: int | str | None,
    filters: list[list[dict[str, Any]]] | None,
    list_all: bool = False,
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
                as_of=as_of,
                known_at=known_at,
                filters=filters,
                list_all=list_all,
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
    scope: Annotated[RecallScope | None, Query()] = None,
    as_of: Annotated[int | str | None, Query()] = None,
    known_at: Annotated[int | str | None, Query()] = None,
    list_all: Annotated[bool, Query()] = False,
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
        as_of=as_of,
        known_at=known_at,
        filters=None,
        list_all=list_all,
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
        as_of=req.as_of,
        known_at=req.known_at,
        filters=req.filters,
        list_all=req.list_all,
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
            valid_at=body.valid_at,
            invalid_at=body.invalid_at,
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
            valid_at=body.valid_at,
            invalid_at=body.invalid_at,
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
        model_audience = for_model(request)
        source = SourcePolicy(info.path, store.last_exclude()) if model_audience else None
        allows = memory.source_filter(source, store.conn) if source is not None else None
        return memory.lessons(store.conn, allows=allows, source=source)


# --- H06: Ghi chú neo dòng bền vững (`ghi_chu_neo`) ------------------------------------------------

def _require_project(request: Request, project_id: str):
    services = request.app.state.services
    info = services.registry.get(project_id)
    if info is None:
        raise ApiError(404, "unknown_project", f"Không có dự án {project_id}")
    return services, info


def _optional_graph_conn(graph_db) -> sqlite3.Connection | None:
    if not graph_db.exists() and not graph_db.is_symlink():
        return None
    try:
        return open_graph_readonly(graph_db)
    except ApiError:
        raise
    except (sqlite3.Error, OSError) as exc:
        raise (graph_error(exc) or ApiError(503, "graph_unavailable", f"Không mở được CSDL đồ thị: {exc}")) from exc


@router.get("/memory/annotations")
def list_annotations(
    project_id: str,
    request: Request,
    rel_path: Annotated[str | None, Query(max_length=1024)] = None,
    node_id: Annotated[str | None, Query(max_length=2048)] = None,
    include_private: Annotated[bool, Query()] = True,
) -> dict:
    services, info = _require_project(request, project_id)
    model_audience = for_model(request)
    app_db_path = services.data_dir / "app.db"
    if not app_db_path.is_file():
        return {"annotations": [], "total": 0}
    shared_only = True if model_audience else (not include_private)
    policy: SourcePolicy | None = None
    if model_audience:
        gconn = _optional_graph_conn(info.graph_db)
        try:
            excludes = GraphStore(gconn).last_exclude() if gconn is not None else []
        except (sqlite3.Error, OSError) as exc:
            raise (graph_error(exc) or ApiError(503, "graph_unavailable", f"Không đọc được cấu hình loại trừ: {exc}")) from exc
        finally:
            if gconn is not None:
                gconn.close()
        policy = SourcePolicy(info.path, excludes)
    try:
        with closing(open_app_db(app_db_path, read_only=True)) as app_conn:
            items = AppPrefsStore(app_conn).list_annotations(
                project_id,
                rel_path=rel_path,
                node_id=node_id,
                shared_only=shared_only,
            )
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc
    if policy is not None:
        items = [it for it in items if policy.allows(it["rel_path"])]
    return {"annotations": items, "total": len(items)}


@router.post("/memory/annotations")
def create_annotation(project_id: str, body: AnnotationCreateBody, request: Request) -> dict:
    if for_model(request):
        raise protected_source()
    services, info = _require_project(request, project_id)
    digest = body.content_digest
    if digest is None and body.line_text is None:
        digest = compute_line_digest_for_file(info.path, body.rel_path, body.line)
        if digest is None:
            raise ApiError(400, "bad_param", "Cần content_digest hoặc line_text hợp lệ")
    node_id = body.node_id
    if node_id is None:
        gconn = _optional_graph_conn(info.graph_db)
        if gconn is not None:
            try:
                node_id = _node_at_line(gconn, body.rel_path, body.line)
            finally:
                gconn.close()
    payload = {
        "id": body.id,
        "rel_path": body.rel_path,
        "line": body.line,
        "node_id": node_id,
        "content_digest": digest,
        "line_text": body.line_text,
        "body": body.body,
        "shared": body.shared,
        "author": body.author,
    }
    try:
        with closing(open_app_db(services.data_dir / "app.db")) as app_conn:
            return AppPrefsStore(app_conn).save_annotation(project_id, payload)
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc


@router.patch("/memory/annotations/{annotation_id}")
def patch_annotation(project_id: str, annotation_id: str, body: AnnotationPatchBody, request: Request) -> dict:
    if for_model(request):
        raise protected_source()
    services, _ = _require_project(request, project_id)
    app_db_path = services.data_dir / "app.db"
    if not app_db_path.is_file():
        raise ApiError(404, "unknown_annotation", f"Không có ghi chú neo {annotation_id}")
    patch_dict = body.model_dump(exclude_unset=True)
    try:
        with closing(open_app_db(app_db_path)) as app_conn:
            updated = AppPrefsStore(app_conn).update_annotation(project_id, annotation_id, patch_dict)
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc
    if updated is None:
        raise ApiError(404, "unknown_annotation", f"Không có ghi chú neo {annotation_id}")
    return updated


@router.delete("/memory/annotations/{annotation_id}")
def remove_annotation(project_id: str, annotation_id: str, request: Request) -> dict:
    if for_model(request):
        raise protected_source()
    services, _ = _require_project(request, project_id)
    app_db_path = services.data_dir / "app.db"
    if not app_db_path.is_file():
        raise ApiError(404, "unknown_annotation", f"Không có ghi chú neo {annotation_id}")
    try:
        with closing(open_app_db(app_db_path)) as app_conn:
            deleted = AppPrefsStore(app_conn).delete_annotation(project_id, annotation_id)
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc
    if not deleted:
        raise ApiError(404, "unknown_annotation", f"Không có ghi chú neo {annotation_id}")
    return {"deleted": True, "id": annotation_id}


@router.post("/memory/annotations/rebind")
def rebind_project_annotations(
    project_id: str,
    request: Request,
    body: AnnotationRebindBody | None = None,
) -> dict:
    if for_model(request):
        raise protected_source()
    services, info = _require_project(request, project_id)
    app_db_path = services.data_dir / "app.db"
    if not app_db_path.is_file():
        return {"annotations": [], "updated": 0}
    req = body or AnnotationRebindBody()
    gconn = _optional_graph_conn(info.graph_db)
    try:
        with closing(open_app_db(app_db_path)) as app_conn:
            return rebind_annotations(
                app_conn,
                gconn,
                project_id,
                info.path,
                rel_path=req.rel_path,
                annotation_id=req.annotation_id,
            )
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc
    finally:
        if gconn is not None:
            gconn.close()


@router.post("/memory/annotations/{annotation_id}/rebind")
def rebind_single_annotation(
    project_id: str,
    annotation_id: str,
    body: AnnotationManualRebindBody,
    request: Request,
) -> dict:
    if for_model(request):
        raise protected_source()
    services, info = _require_project(request, project_id)
    app_db_path = services.data_dir / "app.db"
    if not app_db_path.is_file():
        raise ApiError(404, "unknown_annotation", f"Không có ghi chú neo {annotation_id}")
    gconn = _optional_graph_conn(info.graph_db)
    try:
        with closing(open_app_db(app_db_path)) as app_conn:
            updated = manual_rebind_annotation(
                app_conn,
                gconn,
                project_id,
                info.path,
                annotation_id,
                line=body.line,
                node_id=body.node_id,
            )
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc
    finally:
        if gconn is not None:
            gconn.close()
    if updated is None:
        raise ApiError(404, "unknown_annotation", f"Không có ghi chú neo {annotation_id}")
    return updated


# --- H10: Xem trước đóng góp & tác động gỡ nguồn tài liệu ngoài -----------------------------------

@router.get("/sources/contributions")
def get_source_contributions(
    project_id: str,
    request: Request,
    source: Annotated[str | None, Query(max_length=1024)] = None,
) -> dict:
    with open_store(request, project_id) as (store, info):
        policy = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        sdir = sources_root(request.app.state.services.data_dir, project_id)
        try:
            return compute_source_contributions(
                store.conn,
                source_filter=source,
                root=info.path,
                sources_dir=sdir,
                policy=policy,
            )
        except KeyError as exc:
            raise ApiError(404, "unknown_source", f"Không có nguồn {exc.args[0]}") from exc
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc


@router.get("/sources/impact")
def get_source_removal_impact(
    project_id: str,
    request: Request,
    name: Annotated[str, Query(min_length=1, max_length=1024)],
) -> dict:
    with open_store(request, project_id) as (store, info):
        policy = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        sdir = sources_root(request.app.state.services.data_dir, project_id)
        try:
            return preview_source_removal(
                store.conn,
                name,
                root=info.path,
                sources_dir=sdir,
                policy=policy,
            )
        except KeyError as exc:
            raise ApiError(404, "unknown_source", f"Không có nguồn {exc.args[0]}") from exc
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
