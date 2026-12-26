from contextlib import closing
import json
import logging
from pathlib import Path
import sqlite3
from typing import Annotated, Any, Literal, cast

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, ConfigDict, Field

from nexgraph_engine.analysis.changes.coupling import git_coupling_report
from nexgraph_engine.analysis.impact.analyze import impact_for_anchor, tests_for_with_fallback
from nexgraph_engine.analysis.query.contracts import changes_json
from nexgraph_engine.analysis.query.project_files import read_source_text
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store
from nexgraph_engine.interfaces.batch_query import AudienceMode, execute_batch_query_with_store
from nexgraph_engine.interfaces.mcp.markdown_format import format_explore_markdown
from nexgraph_engine.analysis.query.affected import affected_query
from nexgraph_engine.analysis.query.ask import ask_graph
from nexgraph_engine.analysis.query.context import build_context, locate_json, resolve_symbol_profile
from nexgraph_engine.analysis.query.explain import explain_json
from nexgraph_engine.analysis.query.explore import DEFAULT_BUDGET_TOKENS, explore
from nexgraph_engine.analysis.query.paths import find_paths, impact_of
from nexgraph_engine.analysis.query.ast_search import ast_search
from nexgraph_engine.analysis.query.section import section_json
from nexgraph_engine.analysis.query.topo import TopoGoal, TopoOrder, TopoScope, topo_json
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.analysis.semantic_search.catalog import DEFAULT_MODEL
from nexgraph_engine.analysis.semantic_search.index import inspect_chunks, vectors_db_path
from nexgraph_engine.analysis.semantic_search.search import SemanticSearchUnavailable, paginated_search
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.schema.db import open_app_db
from nexgraph_engine.indexing.docs.holders import section_contributions
from nexgraph_engine.indexing.sources import sources_root
from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore

_logger = logging.getLogger(__name__)

router = APIRouter(prefix="/v1/projects/{project_id}")


class PathsBody(BaseModel):
    node_ids: list[str] = Field(min_length=2, max_length=10)
    max_hops: int = Field(4, ge=1, le=6)
    directed: bool = True
    alternatives: int = Field(1, ge=1, le=5)
    relations: list[str] | str | None = None
    direction: Literal["out", "in", "both"] | None = None


class ContextBody(BaseModel):
    question: str = ""
    budget: int = Field(4000, ge=500, le=20_000)
    format: Literal["json", "markdown"] = "json"
    session_id: str | None = None
    include_blast_radius: bool = False
    use_rwr: bool = True
    mode: Literal["keyword", "semantic", "hybrid", "entity", "topic", "text"] = "keyword"
    group_by: Literal["flow", "community"] | None = None
    ui_anchors: list[dict[str, Any]] | None = None
    sections: list[str] | str | None = None
    excerpts: list[dict[str, Any]] | None = None
    offset: int = Field(0, ge=0)
    byte_budget: int | None = Field(None, ge=100, le=1_000_000)
    explain: bool = False
    exclude: list[str] | str | None = None
    token_budget: int | None = Field(None, ge=1, le=100_000)
    measured_tokens: dict[str, int] | None = None
    selection_items: list[dict[str, Any]] | None = None
    history_tokens: int | None = Field(None, ge=0)
    tool_output_tokens: int | None = Field(None, ge=0)
    intent: Literal["study"] | None = None
    hint_level: int = Field(1, ge=1, le=3)
    revealed: bool = False
    view: Literal["chunks"] | None = None
    node_id: str | None = None
    file: str | None = None
    limit: int = Field(100, ge=1, le=500)


class ExploreBody(BaseModel):
    query: str
    budget: int = Field(DEFAULT_BUDGET_TOKENS, ge=500, le=20_000)
    session_id: str | None = None
    include_blast_radius: bool = False
    format: Literal["json", "markdown"] = "markdown"
    mode: Literal["keyword", "semantic", "hybrid", "entity", "topic", "text"] = "keyword"
    group_by: Literal["flow", "community"] | None = None
    ui_anchors: list[dict[str, Any]] | None = None
    intent: Literal["study"] | None = None
    hint_level: int = Field(1, ge=1, le=3)
    revealed: bool = False
    cursor: str | dict[str, Any] | None = None
    snapshot: str | dict[str, Any] | None = None
    page_size: int | None = Field(None, ge=1, le=200)
    scope: str | None = None
    kinds: list[str] | None = None
    hide_utilities: bool = False
    compact_tree: bool = False
    include_tests: bool = False


class AffectedBody(BaseModel):
    seed: str | list[str]
    relation_filter: str | list[str] | None = None
    depth: int = Field(2, ge=1, le=6)
    exclude_hubs: bool = False
    exclude_hubs_percentile: float | None = Field(None, ge=0.0, le=100.0)
    include_http: bool | None = None


class AskBody(BaseModel):
    question: str
    depth: int = Field(2, ge=1, le=6)
    budget: int = Field(2000, ge=1, le=100_000)
    mode: Literal["bfs", "dfs"] = "bfs"


class AstSearchBody(BaseModel):
    pattern: str = Field("", max_length=2000)
    lang: str | None = None
    limit: int = Field(200, ge=1, le=1000)
    timeout_s: float = Field(5.0, ge=0.0, le=30.0)
    captures: bool = False
    context: int = Field(0, ge=0, le=20)
    exclude_pattern: str | None = Field(None, max_length=2000)
    mode: Literal["pattern", "ast", "cst", "rules", "rewrite_preview"] = "ast"
    file: str | None = None
    line: int | None = Field(None, ge=1)
    utf16_col: int | None = Field(None, ge=0)
    byte_offset: int | None = Field(None, ge=0)
    buffer_version: str | int | None = None
    rules: str | dict[str, Any] | list[Any] | None = None
    run_tests: bool = True
    category: str | None = None
    text_override: str | None = None
    action: Literal["rewrite", "rename", "move"] | None = None
    target: str | None = Field(None, max_length=2000)
    replacement: str | None = Field(None, max_length=4000)
    new_name: str | None = Field(None, max_length=512)
    move_to: str | None = Field(None, max_length=1024)
    rule_set: dict[str, Any] | list[dict[str, Any]] | None = None
    scope_files: list[str] | None = Field(None, max_length=500)
    expected_revision: str | None = Field(None, max_length=128)


class ImpactBody(BaseModel):
    node: str | None = None
    include_http: bool = True
    incompatible_calls: bool = False
    anchor: str | dict[str, Any] | None = None
    diff_scope: str | dict[str, Any] | None = None
    include_cochange: bool = False
    scope: str | None = Field(default=None, max_length=512)
    window: str | None = Field(default=None, max_length=64)
    files: list[str] | None = Field(default=None, max_length=200)
    min_co_changes: int = Field(default=3, ge=1, le=100)
    min_coupling: float = Field(default=0.3, ge=0.0, le=1.0)


@router.get("/ai/source-scope")
def ai_source_scope(project_id: str, request: Request) -> dict:
    with open_store(request, project_id) as (store, _):
        return {"exclude": store.last_exclude()}


@router.post("/paths")
def paths(project_id: str, request: Request, body: PathsBody) -> dict:
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        if source is not None:
            model = ModelGraph(store, info.path, source=source)
            if not all(model.allows_node(node_id) for node_id in body.node_ids):
                raise protected_source()
        try:
            payload = find_paths(
                store,
                body.node_ids,
                body.max_hops,
                body.directed,
                relations=body.relations,
                direction=body.direction,
                alternatives=body.alternatives,
                source=source,
            )
            return model_payload(request, store, info, payload)
        except KeyError as exc:
            raise ApiError(404, "unknown_node", f"Không có nút {exc.args[0]}") from exc
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc


def _parse_json_or_str(raw: str | None) -> str | dict[str, Any] | None:
    if raw is None:
        return None
    stripped = raw.strip()
    if stripped.startswith("{"):
        try:
            parsed = json.loads(stripped)
            if isinstance(parsed, dict):
                return parsed
        except ValueError:
            pass
    return raw


def _filter_impact_cochange(raw: dict[str, Any], source: SourcePolicy | None) -> dict[str, Any]:
    if source is None:
        return raw
    pairs = [
        p for p in raw.get("pairs") or []
        if source.allows(str(p.get("file_a") or "")) and source.allows(str(p.get("file_b") or ""))
    ]
    missing = [
        m for m in raw.get("missing_partners") or []
        if source.allows(str(m.get("changed_file") or "")) and source.allows(str(m.get("partner_file") or ""))
    ]
    commits = [
        {**c, "files": [str(f) for f in c.get("files") or [] if source.allows(str(f))]}
        for c in raw.get("commits") or []
    ]
    return {
        **raw,
        "pairs": pairs,
        "missing_partners": missing,
        "commits": commits,
        "coupling_max": pairs[0].get("coupling_max") if pairs else None,
    }


def _sanitize_impact_files(files: list[str] | None, source: SourcePolicy | None) -> list[str] | None:
    if files is None:
        return None
    out: list[str] = []
    for raw in files:
        cleaned = str(raw).strip().replace("\\", "/")
        while cleaned.startswith("./"):
            cleaned = cleaned[2:]
        if not cleaned or cleaned == "." or cleaned.startswith("/") or "\0" in cleaned or ".." in cleaned.split("/"):
            raise ApiError(400, "bad_param", f"Đường dẫn tệp không hợp lệ: {raw}")
        if source is not None and not source.allows(cleaned):
            raise protected_source()
        out.append(cleaned)
    return out


def _attach_impact_cochange(
    payload: dict[str, Any],
    root: Any,
    source: SourcePolicy | None,
    *,
    target_files: list[str],
    scope: str | None,
    window: str | None,
    min_co_changes: int,
    min_coupling: float,
) -> dict[str, Any]:
    safe_targets = [
        f for f in target_files
        if f and f != EXTERNAL_FILE and (source is None or source.allows(f))
    ]
    raw_co = git_coupling_report(
        root,
        target_files=safe_targets,
        scope=scope,
        window=window,
        min_co_changes=min_co_changes,
        min_coupling=min_coupling,
        source=source,
    )
    filtered = _filter_impact_cochange(raw_co, source)
    return {
        **payload,
        "cochange": filtered,
        "missing_partners": list(filtered["missing_partners"]),
    }


def _run_impact(
    project_id: str,
    request: Request,
    *,
    node: str | None,
    include_http: bool,
    incompatible_calls: bool,
    anchor: str | dict[str, Any] | None,
    diff_scope: str | dict[str, Any] | None,
    include_cochange: bool = False,
    scope: str | None = None,
    window: str | None = None,
    files: list[str] | None = None,
    min_co_changes: int = 3,
    min_coupling: float = 0.3,
) -> dict:
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        safe_files = _sanitize_impact_files(files, source)
        if anchor is None and diff_scope is None:
            if not node:
                if not include_cochange and not safe_files:
                    raise ApiError(400, "bad_param", "Cần tham số node hoặc anchor")
                if safe_files:
                    targets = safe_files
                    payload: dict[str, Any] = {
                        "node": None,
                        "changed_files": [{"path": f, "status": "M", "old_path": None} for f in targets],
                        "impacted": [],
                        "tests": [],
                        "truncated": False,
                    }
                else:
                    payload = changes_json(store, info.path, include_http=include_http, source=source)
                    targets = [
                        str(f["path"])
                        for f in payload.get("changed_files") or []
                        if isinstance(f, dict) and f.get("path")
                    ]
                if include_cochange:
                    payload = _attach_impact_cochange(
                        payload,
                        info.path,
                        source,
                        target_files=targets,
                        scope=scope,
                        window=window,
                        min_co_changes=min_co_changes,
                        min_coupling=min_coupling,
                    )
                return model_payload(request, store, info, payload)
            try:
                payload = impact_of(
                    store,
                    node,
                    include_http=include_http,
                    incompatible_calls=incompatible_calls,
                    root=info.path,
                    source=source,
                )
            except KeyError as exc:
                raise ApiError(404, "unknown_node", f"Không có nút {node}") from exc
            if include_cochange:
                targets = list(safe_files or [])
                nfile = (payload.get("node") or {}).get("file") if isinstance(payload.get("node"), dict) else None
                if isinstance(nfile, str) and nfile and nfile not in targets:
                    targets.insert(0, nfile)
                payload = _attach_impact_cochange(
                    payload,
                    info.path,
                    source,
                    target_files=targets,
                    scope=scope,
                    window=window,
                    min_co_changes=min_co_changes,
                    min_coupling=min_coupling,
                )
            return model_payload(request, store, info, payload)
        parsed_anchor = _parse_json_or_str(anchor) if isinstance(anchor, str) else anchor
        parsed_scope = _parse_json_or_str(diff_scope) if isinstance(diff_scope, str) else diff_scope
        payload = impact_for_anchor(
            store,
            anchor=parsed_anchor,
            diff_scope=parsed_scope,
            node_id=node,
            include_http=include_http,
            incompatible_calls=incompatible_calls,
            root=info.path,
            db_path=info.graph_db,
            source=source,
        )
        if include_cochange:
            targets = list(safe_files or [])
            cur_file = (payload.get("cursor") or {}).get("file") if isinstance(payload.get("cursor"), dict) else None
            node_file = (payload.get("node") or {}).get("file") if isinstance(payload.get("node"), dict) else None
            for cand in (cur_file, node_file):
                if isinstance(cand, str) and cand and cand not in targets:
                    targets.append(cand)
            payload = _attach_impact_cochange(
                payload,
                info.path,
                source,
                target_files=targets,
                scope=scope,
                window=window,
                min_co_changes=min_co_changes,
                min_coupling=min_coupling,
            )
        return model_payload(request, store, info, payload)


@router.get("/impact")
def impact(
    project_id: str,
    request: Request,
    node: str | None = Query(None),
    include_http: bool = Query(True),
    incompatible_calls: bool = Query(False),
    anchor: str | None = Query(None),
    diff_scope: str | None = Query(None),
    include_cochange: bool = Query(False),
    scope: str | None = Query(None, max_length=512),
    window: str | None = Query(None, max_length=64),
    files: Annotated[list[str] | None, Query()] = None,
    min_co_changes: int = Query(3, ge=1, le=100),
    min_coupling: float = Query(0.3, ge=0.0, le=1.0),
) -> dict:
    expanded_files: list[str] | None = None
    if files is not None:
        expanded_files = [
            part.strip()
            for entry in files
            for part in entry.split(",")
            if part.strip()
        ]
    return _run_impact(
        project_id,
        request,
        node=node,
        include_http=include_http,
        incompatible_calls=incompatible_calls,
        anchor=anchor,
        diff_scope=diff_scope,
        include_cochange=include_cochange,
        scope=scope,
        window=window,
        files=expanded_files,
        min_co_changes=min_co_changes,
        min_coupling=min_coupling,
    )


@router.post("/impact")
def impact_post(project_id: str, request: Request, body: ImpactBody) -> dict:
    return _run_impact(
        project_id,
        request,
        node=body.node,
        include_http=body.include_http,
        incompatible_calls=body.incompatible_calls,
        anchor=body.anchor,
        diff_scope=body.diff_scope,
        include_cochange=body.include_cochange,
        scope=body.scope,
        window=body.window,
        files=body.files,
        min_co_changes=body.min_co_changes,
        min_coupling=body.min_coupling,
    )


@router.post("/ask")
def ask(project_id: str, request: Request, body: AskBody) -> dict:
    with open_store(request, project_id) as (store, info):
        try:
            return model_payload(request, store, info, ask_graph(store, body.question, body.depth, body.budget, body.mode))
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc


def _wants_chunks_section(sections: list[str] | str | None) -> bool:
    if isinstance(sections, str):
        return "chunks" in {s.strip().lower() for s in sections.split(",") if s.strip()}
    if isinstance(sections, list):
        return "chunks" in {str(s).strip().lower() for s in sections if str(s).strip()}
    return False


def _normalize_explore_cursor(raw: str | dict[str, Any] | None) -> str | None:
    if raw is None:
        return None
    if isinstance(raw, str):
        cleaned = raw.strip()
        return cleaned or None
    if isinstance(raw, dict):
        tok = raw.get("token")
        if not isinstance(tok, str) or not tok.strip():
            raise ApiError(400, "bad_param", "cursor.token không hợp lệ")
        return tok.strip()
    raise ApiError(400, "bad_param", "cursor không hợp lệ")


@router.post("/context")
def context(project_id: str, request: Request, body: ContextBody) -> dict:
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        data_dir = request.app.state.services.data_dir
        want_chunks = body.view == "chunks" or _wants_chunks_section(body.sections)
        if body.view == "chunks" or (want_chunks and not body.question.strip() and body.excerpts is None):
            payload = inspect_chunks(
                vectors_db_path(data_dir, project_id),
                store,
                info.path,
                DEFAULT_MODEL,
                source=source,
                node_id=body.node_id,
                file=body.file,
                limit=body.limit,
            )
            return model_payload(request, store, info, payload)
        try:
            use_build_context = (
                body.excerpts is not None
                or body.sections is not None
                or body.explain
                or body.exclude is not None
                or body.token_budget is not None
                or body.measured_tokens is not None
                or body.selection_items is not None
                or body.history_tokens is not None
                or body.tool_output_tokens is not None
            )
            if use_build_context:
                result = build_context(
                    store,
                    info.path,
                    body.question,
                    budget=body.budget,
                    source=source,
                    sources_dir=sources_root(data_dir, project_id),
                    redact_documents=for_model(request),
                    mode=body.mode,
                    data_dir=data_dir,
                    sections=body.sections,
                    excerpts=body.excerpts,
                    offset=body.offset,
                    byte_budget=body.byte_budget,
                    explain=body.explain,
                    exclude=body.exclude,
                    token_budget=body.token_budget,
                    measured_tokens=body.measured_tokens,
                    selection_items=body.selection_items,
                    history_tokens=body.history_tokens,
                    tool_output_tokens=body.tool_output_tokens,
                )
                if want_chunks:
                    result["chunks"] = inspect_chunks(
                        vectors_db_path(data_dir, project_id),
                        store,
                        info.path,
                        DEFAULT_MODEL,
                        source=source,
                        node_id=body.node_id,
                        file=body.file,
                        limit=body.limit,
                    )
                return model_payload(request, store, info, result)
            result = explore(
                store,
                info.path,
                body.question,
                budget=body.budget,
                session_id=body.session_id,
                include_blast_radius=body.include_blast_radius,
                use_rwr=body.use_rwr,
                source=source,
                sources_dir=sources_root(data_dir, project_id),
                redact_documents=for_model(request),
                mode=body.mode,
                data_dir=data_dir,
                ui_anchors=body.ui_anchors,
                group_by=body.group_by,
                intent=body.intent,
                hint_level=body.hint_level,
                revealed=body.revealed,
            )
        except SemanticSearchUnavailable as exc:
            raise ApiError(400, "semantic_disabled", str(exc)) from exc
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        if body.format == "markdown":
            return {
                "format": "markdown",
                "markdown": format_explore_markdown(result),
                "tokens": result["tokens"],
                "truncated": result["truncated"],
                "stale": result["stale"],
                "anchors": result["anchors"],
            }
        return result


@router.post("/explore")
def explore_route(project_id: str, request: Request, body: ExploreBody) -> dict:
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        cursor_str = _normalize_explore_cursor(body.cursor)
        use_paginated = (
            cursor_str is not None
            or body.snapshot is not None
            or body.page_size is not None
            or body.scope is not None
            or body.kinds is not None
            or body.hide_utilities
            or body.compact_tree
        )
        if use_paginated:
            try:
                payload = paginated_search(
                    store,
                    info.path,
                    body.query,
                    mode=body.mode,
                    kinds=body.kinds,
                    scope=body.scope,
                    page_size=body.page_size,
                    cursor=cursor_str,
                    snapshot=body.snapshot,
                    data_dir=request.app.state.services.data_dir,
                    project_id=project_id,
                    source=source,
                    hide_utilities=body.hide_utilities,
                    compact_tree=body.compact_tree,
                    include_tests=body.include_tests,
                    sanitize=for_model(request),
                )
            except SemanticSearchUnavailable as exc:
                raise ApiError(400, "semantic_disabled", str(exc)) from exc
            return model_payload(request, store, info, payload)
        try:
            result = explore(
                store,
                info.path,
                body.query,
                budget=body.budget,
                session_id=body.session_id,
                include_blast_radius=body.include_blast_radius,
                source=source,
                sources_dir=sources_root(request.app.state.services.data_dir, project_id),
                redact_documents=for_model(request),
                mode=body.mode,
                data_dir=request.app.state.services.data_dir,
                ui_anchors=body.ui_anchors,
                group_by=body.group_by,
                intent=body.intent,
                hint_level=body.hint_level,
                revealed=body.revealed,
            )
        except SemanticSearchUnavailable as exc:
            raise ApiError(400, "semantic_disabled", str(exc)) from exc
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        if body.format == "markdown":
            return {
                "format": "markdown",
                "markdown": format_explore_markdown(result),
                "tokens": result["tokens"],
                "truncated": result["truncated"],
                "stale": result["stale"],
                "anchors": result["anchors"],
            }
        return result


@router.post("/affected")
def affected_route(project_id: str, request: Request, body: AffectedBody) -> dict:
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        try:
            out = affected_query(
                store,
                body.seed,
                root=info.path,
                relation_filter=body.relation_filter,
                depth=body.depth,
                exclude_hubs=body.exclude_hubs,
                exclude_hubs_percentile=body.exclude_hubs_percentile,
                source=source,
                include_http=body.include_http,
            )
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        return model_payload(request, store, info, out)


@router.get("/locate")
def locate(project_id: str, request: Request, file: str = Query(...), line: int = Query(..., ge=1)) -> dict:
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        if source is not None and not source.allows(file):
            raise protected_source()
        return model_payload(request, store, info, locate_json(store, file, line, source=source))


@router.get("/symbol-profile")
def symbol_profile(
    project_id: str,
    request: Request,
    node_id: str | None = Query(None),
    label: str | None = Query(None),
    file: str | None = Query(None),
    kind: str | None = Query(None),
    anchor: str | None = Query(None),
    reading_level: Literal["plain", "technical"] = Query("plain"),
) -> dict:
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        if node_id and source is not None and not ModelGraph(store, info.path, source=source).allows_node(node_id):
            raise protected_source()
        payload = resolve_symbol_profile(
            store,
            info.path,
            node_id=node_id,
            label=label,
            file=file,
            kind=kind,
            anchor=anchor,
            source=source,
            reading_level=reading_level,
        )
        return model_payload(request, store, info, payload)


@router.get("/section")
def section(
    project_id: str,
    request: Request,
    node: str = Query(...),
    include_contributions: bool = Query(False),
) -> dict:
    with open_store(request, project_id) as (store, info):
        # Đường tới model dùng policy strict: tài liệu tên nhạy cảm bị từ chối như trên main, không miễn theo tên.
        # Đường UI (không phải model) vẫn trả bản đã che.
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        src_dir = sources_root(request.app.state.services.data_dir, project_id)
        payload = section_json(
            store, info.path, node, source=source,
            transcript_dir=request.app.state.services.registry.app_data_dir / "transcripts" / project_id,
            sources_dir=src_dir,
        )
        if not include_contributions:
            return payload
        try:
            contrib = section_contributions(
                store.conn,
                payload["node"]["id"],
                root=info.path,
                sources_dir=src_dir,
                policy=source,
            )
        except PermissionError as exc:
            raise protected_source() from exc
        except KeyError as exc:
            raise ApiError(404, "unknown_node", f"Không tìm thấy đóng góp cho nút {payload['node']['id']}") from exc
        payload["contributions"] = contrib
        return model_payload(request, store, info, payload)


@router.get("/explain")
def explain(project_id: str, request: Request, node: str = Query(...), limit: int = Query(20, ge=1, le=200)) -> dict:
    with open_store(request, project_id) as (store, info):
        return model_payload(request, store, info, explain_json(store, node, limit))


def _load_arch_rules_for_rewrite(request: Request, project_id: str) -> tuple[dict[str, Any] | None, str | None]:
    services = getattr(request.app.state, "services", None)
    data_dir = getattr(services, "data_dir", None) if services is not None else None
    app_db_override = getattr(request.app.state, "app_db", None)
    app_db_path = Path(data_dir) / "app.db" if data_dir is not None else (Path(app_db_override) if app_db_override else None)
    if app_db_path is None or not app_db_path.is_file():
        return None, None
    try:
        with closing(open_app_db(app_db_path, read_only=True)) as app_conn:
            rec = AppPrefsStore(app_conn).get_arch_rules(project_id)
            if rec is None:
                return None, None
            payload = rec.get("payload")
            return (payload if isinstance(payload, dict) else rec), None
    except (sqlite3.Error, ValueError, OSError) as exc:
        _logger.warning("Không đọc được luat_kien_truc từ app.db cho rewrite_preview", exc_info=True)
        return None, type(exc).__name__


@router.post("/search/ast")
@router.post("/ast-search")
def search_ast(project_id: str, request: Request, body: AstSearchBody) -> dict:
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        effective_rule_set = body.rule_set
        arch_rules_err: str | None = None
        if body.mode == "rewrite_preview" and effective_rule_set is None:
            effective_rule_set, arch_rules_err = _load_arch_rules_for_rewrite(request, project_id)
        try:
            payload = ast_search(
                store,
                info.path,
                body.pattern,
                lang=body.lang,
                limit=body.limit,
                timeout_s=body.timeout_s,
                source=source,
                captures=body.captures,
                context=body.context,
                exclude_pattern=body.exclude_pattern,
                mode=body.mode,
                file=body.file,
                line=body.line,
                utf16_col=body.utf16_col,
                byte_offset=body.byte_offset,
                buffer_version=body.buffer_version,
                rules=body.rules,
                run_tests=body.run_tests,
                category=body.category,
                text_override=body.text_override,
                action=body.action,
                target=body.target,
                replacement=body.replacement,
                new_name=body.new_name,
                move_to=body.move_to,
                rule_set=effective_rule_set,
                scope_files=body.scope_files,
                expected_revision=body.expected_revision,
            )
            if arch_rules_err is not None and isinstance(payload.get("rewrite_preview"), dict):
                pv = payload["rewrite_preview"]
                pv["arch_rules_unavailable"] = True
                warnings = list(pv.get("warnings") or [])
                warnings.append({
                    "kind": "app_db_read_error",
                    "file": None,
                    "line": None,
                    "symbol": None,
                    "detail": f"app_db_read_error: không đọc được luật kiến trúc G035 từ app.db ({arch_rules_err})",
                    "blocking": False,
                })
                pv["warnings"] = warnings
            return model_payload(request, store, info, payload)
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        except RuntimeError as exc:
            raise ApiError(503, "ast_grep_unavailable", str(exc)) from exc


def _parse_csv_or_json_list(raw: str | None) -> list[str] | None:
    if raw is None:
        return None
    text = raw.strip()
    if not text:
        return []
    if text.startswith("["):
        parsed = json.loads(text)
        if not isinstance(parsed, list):
            raise ValueError("Danh sách query phải là mảng JSON")
        return [str(item) for item in parsed]
    return [part.strip() for part in text.split(",") if part.strip()]


def _parse_exclude_edges_param(raw: str | None) -> list[Any] | None:
    if raw is None:
        return None
    text = raw.strip()
    if not text:
        return []
    if text.startswith("["):
        parsed = json.loads(text)
        if not isinstance(parsed, list):
            raise ValueError("exclude_edges phải là mảng JSON")
        return parsed
    out: list[Any] = []
    for item in text.split(","):
        piece = item.strip()
        if not piece:
            continue
        if "->" in piece:
            src, dst = piece.split("->", 1)
            out.append([src.strip(), dst.strip()])
        elif "|" in piece:
            src, dst = piece.split("|", 1)
            out.append([src.strip(), dst.strip()])
        else:
            out.append(piece)
    return out


@router.get("/topo")
@router.get("/topo-order")
def topo(project_id: str, request: Request,
         order: str = Query("execution", pattern="^(execution|build)$"),
         direction: Annotated[TopoOrder | None, Query()] = None,
         limit: int = Query(200, ge=1, le=2000),
         scope: str = Query("file", pattern="^(file|module|symbol)$"),
         include_tests: bool = Query(False),
         exclude_type_only: bool = Query(False),
         exclude_edges: str | None = Query(None),
         relations: str | None = Query(None),
         goal: Annotated[TopoGoal | None, Query()] = None,
         flow_id: Annotated[int | None, Query(ge=1)] = None) -> dict:
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        try:
            parsed_edges = _parse_exclude_edges_param(exclude_edges)
            parsed_relations = _parse_csv_or_json_list(relations)
            payload = topo_json(
                store,
                order=cast(TopoOrder, order),
                direction=direction,
                limit=limit,
                scope=cast(TopoScope, scope),
                include_tests=include_tests,
                source=source,
                root=info.path,
                goal=goal,
                flow_id=flow_id,
                exclude_type_only=exclude_type_only,
                exclude_edges=parsed_edges,
                relations=parsed_relations,
            )
        except (ValueError, json.JSONDecodeError) as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        return model_payload(request, store, info, payload)


@router.get("/tests-for")
def get_tests_for(
    project_id: str,
    request: Request,
    node_id: str = Query(..., min_length=1, max_length=1024),
    include_paths: bool = Query(False),
) -> dict:
    """Tra cứu test cho một `node_id`: ưu tiên cạnh `TESTED_BY`, fallback tìm chữ trong `*spec*`/`*test*`."""
    with open_store(request, project_id) as (store, info):
        model = ModelGraph(store, info.path) if for_model(request) else None
        if model is not None and not model.allows_node(node_id):
            raise protected_source()
        source = model.source if model is not None else None
        payload = tests_for_with_fallback(
            store,
            info.path,
            node_id,
            source=source,
            text_reader=read_source_text,
            include_paths=include_paths,
        )
        return model.filter(payload) if model is not None else payload


class BatchQueryBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    steps: list[dict[str, Any]]
    token_budget: int | None = None
    byte_budget: int | None = None
    max_steps: int | None = None
    compact: bool = False


@router.post("/batch-query")
def batch_query_route(project_id: str, request: Request, body: BatchQueryBody) -> dict[str, Any]:
    """Truy vấn gộp READ_ONLY tối đa 10 bước trong phạm vi 1 dự án (G041 / D06)."""
    with open_store(request, project_id) as (store, info):
        audience: AudienceMode = "model" if for_model(request) else "ui"
        services = getattr(request.app.state, "services", None)
        data_dir = getattr(services, "data_dir", None) if services is not None else None
        return execute_batch_query_with_store(
            store,
            info.path,
            body.model_dump(exclude_none=True),
            graph_db=info.graph_db,
            data_dir=data_dir,
            audience=audience,
        )
