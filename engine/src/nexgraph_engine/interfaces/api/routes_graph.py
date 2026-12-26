import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any, Literal

from fastapi import APIRouter, Query, Request

from nexgraph_engine.analysis.arch.map import paginate_neighbors_result
from nexgraph_engine.analysis.db.crud_matrix import get_crud_matrix
from nexgraph_engine.analysis.db.service import ProtectedTableError, get_table_usage
from nexgraph_engine.analysis.flows.twin import build_semantic_twin
from nexgraph_engine.analysis.query.affected import parse_relation_filter
from nexgraph_engine.analysis.query.context import resolve_symbol_profile
from nexgraph_engine.analysis.query.contracts import (
    callers_json,
    get_node_json,
    neighbors_json,
    node_json,
    parse_edge_types,
    read_code,
    search_json,
    stats_json,
)
from nexgraph_engine.analysis.query.model_view import MODEL_AUDIENCE_HEADER, ModelGraph
from nexgraph_engine.analysis.query.eval_summary import EvalReportError, build_eval_stats_section
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.analysis.report.health import compute_health
from nexgraph_engine.analysis.semantic_search.catalog import DEFAULT_MODEL, models_root
from nexgraph_engine.analysis.semantic_search.index import retrieval_health, vectors_db_path
from nexgraph_engine.analysis.study.builder import build_feature_lessons
from nexgraph_engine.analysis.tour.build import build_feature_tour
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.indexing.cross_layer.implementation_resolver import (
    find_implementation_candidates,
    implementation_neighbors_payload,
)
from nexgraph_engine.indexing.preflight import run_preflight
from nexgraph_engine.indexing.scip import inspect_scip_node, inspect_scip_stats
from nexgraph_engine.indexing.sources import sources_root
from nexgraph_engine.interfaces.api.errors import ApiError, open_graph_readonly
from nexgraph_engine.storage.store.db_store import DbStore
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.projects import ProjectInfo

router = APIRouter(prefix="/v1/projects/{project_id}")

_HTTP_STATS_SECTIONS = frozenset({
    "coverage", "freshness", "health", "stats", "summary", "preflight", "index_runs", "scip", "retrieval_health", "eval",
})
_HTTP_NODE_SECTIONS = frozenset({"calls", "lesson", "scip", "twin", "profile"})


def for_model(request: Request) -> bool:
    return request.headers.get(MODEL_AUDIENCE_HEADER) == "model"


def model_payload(request: Request, store: GraphStore, info: ProjectInfo, value: Any) -> Any:
    return ModelGraph(store, info.path).filter(value) if for_model(request) else value


def _last_run_phases(request: Request, project_id: str) -> dict[str, Any]:
    services = getattr(request.app.state, "services", None)
    if services is None:
        return {}
    refresh = getattr(services, "refresh", None)
    if refresh is not None and hasattr(refresh, "last_run_phases"):
        phases = refresh.last_run_phases(project_id)
        if phases:
            return phases
    jobs = getattr(services, "jobs", None)
    if jobs is not None and hasattr(jobs, "last_run_phases"):
        return jobs.last_run_phases(project_id)
    return {}


@contextmanager
def open_store(request: Request, project_id: str) -> Iterator[tuple[GraphStore, ProjectInfo]]:
    """Đọc bản đã công bố, kể cả khi đang dựng lại ở CSDL tạm."""
    info = request.app.state.services.registry.get(project_id)
    if info is None:
        raise ApiError(404, "unknown_project", f"Không có dự án {project_id}")
    try:
        conn = open_graph_readonly(info.graph_db)
    except (sqlite3.Error, OSError) as exc:
        raise ApiError(404, "graph_unavailable", f"Chưa có dữ liệu đồ thị: {exc}") from exc
    try:
        store = GraphStore(conn)
        if not store.has_published_graph():
            if request.app.state.services.jobs.is_active(project_id):
                raise ApiError(409, "index_running", "Dự án đang được lập chỉ mục, thử lại khi xong")
            raise ApiError(409, "not_indexed", "Dự án chưa được lập chỉ mục xong")
        yield store, info
    finally:
        conn.close()


def _index_runs_summary(store: GraphStore, request: Request, project_id: str) -> dict[str, Any]:
    rows = store.conn.execute(
        "SELECT ma_lan, loai, trang_thai, bat_dau_luc, ket_thuc_luc, so_tep_tong, so_tep_xu_ly,"
        " commit_sha, thu_muc_con FROM lan_lap_chi_muc ORDER BY ma_lan DESC LIMIT 20"
    ).fetchall()
    runs = [
        {
            "run_id": int(r[0]),
            "kind": str(r[1]),
            "status": str(r[2]),
            "started_at": r[3],
            "finished_at": r[4],
            "files_total": r[5],
            "files_done": r[6],
            "commit_sha": r[7],
            "subdir": r[8],
        }
        for r in rows
    ]
    return {"runs": runs, "last_run_phases": _last_run_phases(request, project_id)}


@router.get("/stats")
def stats(project_id: str, request: Request, sections: str | None = None) -> dict:
    with open_store(request, project_id) as (store, info):
        storage_dir = info.graph_db.parent if info.storage == "app_dir" else None
        source = _model_source(request, store, info)
        full = stats_json(
            store,
            info.path,
            sources_root(request.app.state.services.data_dir, project_id),
            out_dir=storage_dir,
            source=source,
        )
        phases = _last_run_phases(request, project_id)
        if sections is None:
            return model_payload(request, store, info, {**full, "last_run_phases": phases})

        requested = [part.strip() for part in sections.split(",") if part.strip()]
        if not requested or any(part not in _HTTP_STATS_SECTIONS for part in requested):
            raise ApiError(400, "bad_param", f"Mục thống kê không hợp lệ: {sections}")
        out: dict[str, Any] = {"sections": list(dict.fromkeys(requested)), "last_run_phases": phases}
        for sec in out["sections"]:
            if sec == "coverage":
                out["coverage"] = full["coverage"]
                out["parse_errors"] = full["parse_errors"]
                out["unmapped_files"] = full["unmapped_files"]
            elif sec == "freshness":
                out["freshness"] = {
                    k: full[k]
                    for k in (
                        "indexed_at", "index_commit", "head_commit", "changed_files",
                        "changed_file_paths", "stale", "pipeline_mismatch",
                        "resolution_config_changed", "stale_reasons",
                    )
                }
            elif sec == "health":
                health = compute_health(store.conn, root=info.path, source=source)
                if source is not None:
                    health = {
                        **health,
                        "anti_patterns": [
                            ap for ap in health.get("anti_patterns") or []
                            if (not ap.get("file") or source.allows(str(ap["file"])))
                            and (not ap.get("files") or all(source.allows(str(p)) for p in ap["files"]))
                        ],
                    }
                out["health"] = {
                    **health,
                    "stale": full["stale"],
                    "stale_reasons": full["stale_reasons"],
                    "pipeline_mismatch": full["pipeline_mismatch"],
                    "resolution_config_changed": full["resolution_config_changed"],
                    "call_resolution_rate": full["call_resolution_rate"],
                    "unresolved_ref_count": full["unresolved_ref_count"],
                    "parse_error_count": full["parse_errors"]["total"],
                    "coverage_pct": full["coverage"]["coverage_pct"],
                }
            elif sec in ("stats", "summary"):
                out[sec] = {
                    k: full[k]
                    for k in (
                        "files", "nodes_by_kind", "edges_by_type", "languages",
                        "generic_languages", "unresolved", "unresolved_ref_count",
                        "call_resolution_rate", "hyperedge_count",
                    )
                }
            elif sec == "preflight":
                docs, media = store.last_doc_flags()
                excludes = store.last_exclude()
                pf = run_preflight(
                    info.path,
                    subdir=store.last_scope(),
                    exclude=excludes or None,
                    policy_exclude=excludes or None,
                    include_docs=docs,
                    include_media=media,
                    include_config=store.last_config_flag(),
                    include_images=store.last_image_flag(),
                ).to_dict()
                if source is not None:
                    pf["excluded_samples"] = {}
                out["preflight"] = pf
            elif sec == "index_runs":
                out["index_runs"] = _index_runs_summary(store, request, project_id)
            elif sec == "scip":
                out["scip"] = inspect_scip_stats(store, info.path, source=source)
            elif sec == "retrieval_health":
                data_dir = request.app.state.services.data_dir
                out["retrieval_health"] = retrieval_health(
                    vectors_db_path(data_dir, project_id),
                    info.graph_db,
                    DEFAULT_MODEL,
                    models_root(data_dir),
                    source=source,
                )
            elif sec == "eval":
                data_dir = request.app.state.services.data_dir
                try:
                    out["eval"] = build_eval_stats_section(
                        store,
                        info.path,
                        data_dir=data_dir,
                        source=source,
                    )
                except EvalReportError as exc:
                    raise ApiError(400, "eval_report_invalid", str(exc)) from exc
        return model_payload(request, store, info, out)


@router.get("/scip")
def scip_stats(project_id: str, request: Request) -> dict:
    with open_store(request, project_id) as (store, info):
        source = _model_source(request, store, info)
        return model_payload(request, store, info, inspect_scip_stats(store, info.path, source=source))


def _model_source(request: Request, store: GraphStore, info: ProjectInfo) -> SourcePolicy | None:
    return SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None


@router.get("/nodes/{node_id:path}")
def get_node(
    project_id: str,
    node_id: str,
    request: Request,
    sections: str | None = None,
    anchor: str | None = None,
    reading_level: Literal["plain", "technical"] = Query("plain"),
) -> dict:
    with open_store(request, project_id) as (store, info):
        source = _model_source(request, store, info)
        if sections is None and anchor is None:
            return model_payload(request, store, info, get_node_json(store, node_id, source=source))

        raw_sections = [part.strip() for part in sections.split(",") if part.strip()] if sections else []
        if sections is not None and (not raw_sections or any(s not in _HTTP_NODE_SECTIONS for s in raw_sections)):
            raise ApiError(400, "bad_param", f"Mục nút không hợp lệ: {sections}")
        requested = list(dict.fromkeys(raw_sections))
        if anchor is not None and "profile" not in requested:
            requested.append("profile")

        model = ModelGraph(store, info.path, source=source) if source is not None else None
        if model is not None and not model.allows_node(node_id):
            raise protected_source()

        resolved_id = node_id
        profile_payload: dict[str, Any] | None = None
        if "profile" in requested:
            profile_payload = resolve_symbol_profile(
                store,
                info.path,
                node_id=None if anchor else node_id,
                anchor=anchor,
                source=source,
                reading_level=reading_level,
            )
            if profile_payload.get("ambiguous"):
                return model_payload(request, store, info, {**profile_payload, "sections": requested})
            if isinstance(profile_payload.get("node"), dict) and profile_payload["node"].get("id"):
                resolved_id = str(profile_payload["node"]["id"])

        if model is not None and resolved_id != node_id and not model.allows_node(resolved_id):
            raise protected_source()

        out = get_node_json(store, resolved_id, source=source)
        out["sections"] = requested
        if profile_payload is not None:
            out["profile"] = profile_payload
        if "scip" in requested:
            out["scip"] = inspect_scip_node(store, info.path, resolved_id, source=source)
        if "twin" in requested:
            out["twin"] = build_semantic_twin(store, resolved_id, root=info.path, source=source)
        if "calls" in requested:
            call_types = {EdgeType.CALLS, EdgeType.HTTP_CALLS, EdgeType.HANDLES}
            callers_data = neighbors_json(store, resolved_id, call_types, "in", 1, 200, source=source)
            callees_data = neighbors_json(store, resolved_id, call_types, "out", 1, 200, source=source)
            caller_ids = {
                str(e["source"]) for e in (callers_data.get("edges") or [])
                if e.get("target") == resolved_id and e.get("source")
            }
            callee_ids = {
                str(e["target"]) for e in (callees_data.get("edges") or [])
                if e.get("source") == resolved_id and e.get("target")
            }
            out["calls"] = {
                "callers": callers_data,
                "callees": callees_data,
                "bidirectional_ids": sorted((caller_ids & callee_ids) - {resolved_id}),
                "self_recursive": resolved_id in caller_ids or resolved_id in callee_ids,
            }
        if "lesson" in requested:
            keep = source.allows if source is not None else None
            lessons = [
                ls for ls in build_feature_lessons(store, info.path, keep_file=keep)
                if any(st.get("node_id") == resolved_id for st in (ls.get("steps") or []))
            ]
            if not lessons:
                tour = build_feature_tour(store, entry_node_id=resolved_id, keep_file=keep, root=info.path)
                raw_steps = list(tour.get("steps") or [])
                if raw_steps:
                    fid = str(tour.get("feature_id") or f"entry:{resolved_id}")
                    node_obj = store.get_node(resolved_id)
                    title = node_obj.label if node_obj is not None else resolved_id
                    lessons = [{
                        "id": f"lesson:{fid}",
                        "feature_id": fid,
                        "flow_id": tour.get("flow_id"),
                        "title": title,
                        "goal": None,
                        "rationale": f"Truy vết trực tiếp từ nút `{title}`",
                        "ephemeral": True,
                        "steps": [
                            {
                                "step": idx,
                                "node_id": rs.get("node_id"),
                                "label": rs.get("label"),
                                "phase": rs.get("kind"),
                                "kind": (rs.get("node") or {}).get("kind") or rs.get("kind"),
                                "file": rs.get("file"),
                                "line_start": rs.get("line_start"),
                                "line_end": rs.get("line_end"),
                                "purpose": rs.get("purpose") or rs.get("body"),
                                "return_anchor": rs.get("return_anchor"),
                            }
                            for idx, rs in enumerate(raw_steps, start=1)
                        ],
                    }]
            out["lessons"] = lessons
            out["lesson"] = lessons[0] if lessons else None
        return model_payload(request, store, info, out)


@router.get("/implementations")
def implementations(
    project_id: str,
    request: Request,
    node: str = Query(...),
    line: int | None = Query(None, ge=1),
    arg_count: int | None = Query(None, ge=0),
) -> dict:
    with open_store(request, project_id) as (store, info):
        source = _model_source(request, store, info)
        if source is not None and not ModelGraph(store, info.path, source=source).allows_node(node):
            raise protected_source()
        try:
            res = find_implementation_candidates(
                store, info.path, node, source=source, line=line, arg_count=arg_count,
            )
        except KeyError as exc:
            raise ApiError(404, "unknown_node", f"Không có nút {node}") from exc
        except PermissionError as exc:
            raise protected_source() from exc
        return model_payload(request, store, info, res)


def _database_neighbors_payload(
    store: GraphStore,
    root: Any,
    node: str,
    *,
    depth: int,
    limit: int,
    cursor: str | None,
    source: SourcePolicy | None,
) -> dict[str, Any]:
    keep = source.allows if source is not None else None
    fetch_limit = 2000 if cursor is not None else limit
    snap = DbStore(store.conn).load_snapshot()
    found = None if node.startswith("db:") else store.get_node(node)
    if found is None and not node.startswith("db:"):
        raise ApiError(404, "unknown_node", f"Không có nút {node}")
    if found is not None and source is not None and not ModelGraph(store, root, source=source).allows_node(node):
        raise protected_source()

    if node.startswith("db:") or (found is not None and found.kind == NodeKind.TABLE):
        table_id = node
        if found is not None and found.kind == NodeKind.TABLE:
            matched = next((t for t in snap.tables if t.node_id == found.id), None)
            if matched is None:
                raise ApiError(404, "unknown_node", f"Không có bảng cho nút {node}")
            table_id = f"db:{matched.full_name}"
        try:
            usage = get_table_usage(store, root, table_id, keep_file=keep)
        except ProtectedTableError as exc:
            raise protected_source() from exc
        if usage is None:
            raise ApiError(404, "unknown_node", f"Không có nút {node}")
        tbl_node_id = usage["table"].get("node_id")
        hood = (
            neighbors_json(store, tbl_node_id, {EdgeType.REFERENCES}, "in", depth, fetch_limit, source=source)
            if tbl_node_id
            else {"nodes": [], "edges": [], "truncated": False, "total": 0}
        )
        out: dict[str, Any] = {**hood, "view": "database", "tables": [usage["table"]], "usage": usage}
        if source is not None:
            out = ModelGraph(store, root, source=source).filter(out)
        if cursor is not None:
            try:
                out = paginate_neighbors_result(out, cursor=cursor, limit=limit)
            except ValueError as exc:
                raise ApiError(400, "bad_param", str(exc)) from exc
        return out

    assert found is not None
    raw_hood = neighbors_json(store, node, {EdgeType.REFERENCES}, "out", depth, fetch_limit, source=source)
    table_nodes = [
        n for n in (raw_hood.get("nodes") or [])
        if n.get("id") == node or n.get("kind") == NodeKind.TABLE.value
    ]
    kept_ids = {n["id"] for n in table_nodes if n.get("id")}
    table_edges = [
        e for e in (raw_hood.get("edges") or [])
        if e.get("source") in kept_ids and e.get("target") in kept_ids
    ]
    group: Literal["file", "block", "function"] = "file" if found.kind == NodeKind.FILE else "function"
    matrix = get_crud_matrix(store, root, keep_file=keep, group=group)
    target_row_id = f"file:{found.file}" if found.kind == NodeKind.FILE and found.file else node
    row_obj = next((r for r in (matrix.get("rows") or []) if r.get("id") == target_row_id), None)
    row_cells = dict(row_obj.get("cells") or {}) if row_obj else {}

    touched_ids = set(row_cells) | {
        f"db:{t.full_name}"
        for t in snap.tables
        if t.node_id in kept_ids and (keep is None or t.file is None or keep(t.file))
    }
    touched_tables = [t for t in (matrix.get("tables") or []) if t.get("id") in touched_ids]
    for t in touched_tables:
        tnid = t.get("node_id")
        if tnid and tnid not in kept_ids:
            tnode = store.get_node(tnid)
            if tnode is not None and (keep is None or tnode.file is None or keep(tnode.file)):
                table_nodes.append(node_json(tnode))
                kept_ids.add(tnid)

    payload: dict[str, Any] = {
        "nodes": table_nodes,
        "edges": table_edges,
        "truncated": bool(raw_hood.get("truncated")),
        "total": len(table_nodes),
        "view": "database",
        "tables": touched_tables,
        "crud": row_cells,
    }
    if matrix.get("ddl_warnings"):
        payload["ddl_warnings"] = matrix["ddl_warnings"]
    if matrix.get("unresolved_dynamic_count"):
        payload["unresolved_dynamic_count"] = matrix["unresolved_dynamic_count"]
    if matrix.get("unresolved_dynamic_queries"):
        payload["unresolved_dynamic_queries"] = matrix["unresolved_dynamic_queries"]
    if source is not None:
        payload = ModelGraph(store, root, source=source).filter(payload)
    if cursor is not None:
        try:
            payload = paginate_neighbors_result(payload, cursor=cursor, limit=limit)
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
    return payload


@router.get("/neighbors")
def neighbors(
    project_id: str,
    request: Request,
    node: str = Query(...),
    types: str | None = None,
    relations: str | None = None,
    direction: str = Query("both", pattern="^(in|out|both)$"),
    depth: int = Query(1, ge=1, le=3),
    limit: int = Query(500, ge=1, le=2000),
    cursor: str | None = None,
    cross_check: bool = Query(False),
    view: Literal["database"] | None = Query(None),
) -> dict:
    rel_items = [r.strip().lower() for r in relations.split(",") if r.strip()] if relations else []
    wanted = parse_edge_types(types.split(",")) if types else None
    with open_store(request, project_id) as (store, info):
        source = _model_source(request, store, info)
        if view == "database":
            return _database_neighbors_payload(
                store, info.path, node, depth=depth, limit=limit, cursor=cursor, source=source,
            )
        if source is not None and not ModelGraph(store, info.path, source=source).allows_node(node):
            raise protected_source()
        if cross_check:
            payload = callers_json(
                store,
                info.path,
                node,
                depth=depth,
                limit=limit,
                cross_check=True,
                source=source,
            )
            return model_payload(request, store, info, payload)
        if "implementations" in rel_items:
            try:
                impl_payload = implementation_neighbors_payload(store, info.path, node, source=source)
            except KeyError as exc:
                raise ApiError(404, "unknown_node", f"Không có nút {node}") from exc
            except PermissionError as exc:
                raise protected_source() from exc
            if cursor is not None:
                filtered_impl = model_payload(request, store, info, impl_payload)
                try:
                    return paginate_neighbors_result(filtered_impl, cursor=cursor, limit=limit)
                except ValueError as exc:
                    raise ApiError(400, "bad_param", str(exc)) from exc
            return model_payload(request, store, info, impl_payload)
        if rel_items:
            try:
                rel_types = set(parse_relation_filter(",".join(rel_items)))
            except ValueError:
                rel_types = set()
            wanted = (wanted & rel_types) if wanted is not None else rel_types
            if not wanted:
                found = store.get_node(node)
                if found is None:
                    raise ApiError(404, "unknown_node", f"Không có nút {node}")
                empty_hood = {"nodes": [node_json(found)], "edges": [], "truncated": False, "total": 1}
                if cursor is not None:
                    try:
                        return paginate_neighbors_result(empty_hood, cursor=cursor, limit=limit)
                    except ValueError as exc:
                        raise ApiError(400, "bad_param", str(exc)) from exc
                return model_payload(request, store, info, empty_hood)
        fetch_limit = 2000 if cursor is not None else limit
        if not for_model(request):
            hood = neighbors_json(store, node, wanted, direction, depth, fetch_limit)
        else:
            model = ModelGraph(store, info.path, source=source)
            hood = model.filter(neighbors_json(store, node, wanted, direction, depth, fetch_limit, source=source))
        if cursor is not None:
            try:
                return paginate_neighbors_result(hood, cursor=cursor, limit=limit)
            except ValueError as exc:
                raise ApiError(400, "bad_param", str(exc)) from exc
        return hood


@router.get("/callers")
def callers(
    project_id: str,
    request: Request,
    node: str = Query(...),
    depth: int = Query(1, ge=1, le=3),
    limit: int = Query(200, ge=1, le=2000),
    cross_check: bool = Query(False),
) -> dict:
    with open_store(request, project_id) as (store, info):
        source = _model_source(request, store, info)
        if source is not None and not ModelGraph(store, info.path, source=source).allows_node(node):
            raise protected_source()
        payload = callers_json(
            store,
            info.path,
            node,
            depth=depth,
            limit=limit,
            cross_check=cross_check,
            source=source,
        )
        return model_payload(request, store, info, payload)


@router.get("/code")
def code(project_id: str, request: Request, file: str = Query(...), start: int | None = None,
         end: int | None = None) -> dict:
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        return read_code(store, info.path, file, start, end,
                         transcript_dir=request.app.state.services.registry.app_data_dir / "transcripts" / project_id,
                         source=source, sources_dir=sources_root(request.app.state.services.data_dir, project_id),
                         redact_documents=for_model(request))


@router.get("/search")
def search_nodes(project_id: str, request: Request, q: str = Query(...), kinds: str | None = None,
                 limit: int = Query(20, ge=1, le=100),
                 mode: str = Query("keyword", pattern="^(keyword|semantic|hybrid)$"),
                 explain: bool = Query(False)) -> list[dict]:
    with open_store(request, project_id) as (store, info):
        hits = search_json(store, q, kinds.split(",") if kinds else None, limit,
                           source=_model_source(request, store, info), mode=mode,
                           data_dir=request.app.state.services.data_dir, project_id=project_id,
                           explain=explain, root=info.path)
        return model_payload(request, store, info, hits)
