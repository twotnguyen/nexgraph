"""Nhóm tool MCP đồ thị, kiến trúc, luồng, ký ức, PR và 6 tài nguyên `nexgraph://`."""
from __future__ import annotations

import json
import logging
import sqlite3
from collections.abc import Callable
from typing import Any, Literal

from mcp.server.fastmcp import FastMCP
from mcp.server.fastmcp.exceptions import ToolError

from nexgraph_engine.adapters.graphify.analysis import god_nodes as vendor_god_nodes
from nexgraph_engine.analysis import memory
from nexgraph_engine.analysis.arch.delta import arch_delta_for_project
from nexgraph_engine.analysis.arch.pattern import detect_arch_pattern
from nexgraph_engine.analysis.bridge.to_nx import Scope, build_nx
from nexgraph_engine.analysis.flows.query import flow_json, list_flows_json, trace_from_json
from nexgraph_engine.analysis.history.hotspots import build_git_history
from nexgraph_engine.analysis.impact.analyze import tests_for as tests_for_node
from nexgraph_engine.analysis.prs.gh import GhError
from nexgraph_engine.analysis.prs.listing import list_prs_json, triage_json
from nexgraph_engine.analysis.prs.review import pr_detail_json, review_status_json
from nexgraph_engine.analysis.query.affected import affected_query, parse_relation_filter
from nexgraph_engine.analysis.query.contracts import (
    architecture_json,
    changes_json,
    evidence_json,
    get_node_json,
    neighbors_json,
    node_json,
    parse_edge_types,
    partial_extraction_for_file,
    stats_json,
)
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.paths import impact_of
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.analysis.report.build import audit_json, report_json, report_markdown
from nexgraph_engine.analysis.routes.catalog import (
    list_routes as list_routes_catalog,
    route_sequence as build_route_sequence,
)
from nexgraph_engine.analysis.screens.builder import list_screens as list_screens_view
from nexgraph_engine.analysis.stack.analyzer import build_tech_stack
from nexgraph_engine.analysis.verify.runner import run_verify
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType
from nexgraph_engine.interfaces.mcp.runtime import (
    READ_ONLY,
    WRITES_MEMORY,
    McpRuntime,
    community_json,
    offload,
)
from nexgraph_engine.storage.store.graph_store import GraphStore

logger = logging.getLogger(__name__)


def _estimate_tokens(obj: Any) -> int:
    return max(1, len(json.dumps(obj, ensure_ascii=False, separators=(",", ":"))) // 4)


def _trim_neighbors_to_budget(result: dict, root_node: str, token_budget: int) -> dict:
    if token_budget <= 0:
        return result
    nodes = list(result.get("nodes") or [])
    edges = list(result.get("edges") or [])
    if not nodes:
        return result
    kept_nodes: list[dict] = []
    spent = 0
    trimmed = False
    for node in nodes:
        cost = _estimate_tokens(node)
        if kept_nodes and node.get("id") != root_node and spent + cost > token_budget:
            trimmed = True
            break
        kept_nodes.append(node)
        spent += cost
    if not trimmed:
        return result
    kept_ids = {n["id"] for n in kept_nodes if "id" in n}
    kept_edges = [e for e in edges if e.get("source") in kept_ids and e.get("target") in kept_ids]
    return {**result, "nodes": kept_nodes, "edges": kept_edges, "truncated": True}


def _trim_community_to_budget(result: dict, token_budget: int) -> dict:
    if token_budget <= 0:
        return result
    nodes = list(result.get("nodes") or [])
    if not nodes:
        return result
    kept: list[dict] = []
    spent = _estimate_tokens(result.get("community") or {})
    trimmed = False
    for node in nodes:
        cost = _estimate_tokens(node)
        if kept and spent + cost > token_budget:
            trimmed = True
            break
        kept.append(node)
        spent += cost
    if not trimmed:
        return result
    return {**result, "nodes": kept, "truncated": True}


def _sqlite_god_nodes(
    store: GraphStore,
    root: Any,
    top_n: int,
    exclude_hubs_percentile: float | None,
) -> list[dict]:
    bg = build_nx(store, Scope(limit=10**9), keep_file=SourcePolicy(root, store.last_exclude()).allows)
    raw = vendor_god_nodes(
        bg.G,
        top_n=max(top_n * 5, 50),
        exclude_hubs_percentile=float(exclude_hubs_percentile) if exclude_hubs_percentile is not None else None,
    )
    out: list[dict] = []
    for item in raw:
        attrs = bg.G.nodes[item["id"]]
        if attrs.get("is_test") or attrs.get("kind") == "file":
            continue
        node = store.get_node(item["id"])
        if node is not None:
            out.append({"node": node_json(node), "degree": item["degree"]})
        if len(out) >= top_n:
            break
    return out


def _trace_flow_by_id(store: GraphStore, flow_id: int, *, include_http: bool = True) -> dict:
    if include_http:
        return flow_json(store, flow_id)
    row = store.conn.execute(
        "SELECT ma_luong, ten, loai_vao, mo_ta_vao, ma_nut_vao FROM luong WHERE ma_luong = ?",
        (flow_id,),
    ).fetchone()
    if not row:
        raise ApiError(404, "unknown_flow", f"Không có luồng {flow_id}")
    entry_node = store.nodes_by_pk([row["ma_nut_vao"]])[0]
    traced = trace_from_json(store, entry_node.id, include_http=False)
    traced["flow"] = {
        **traced["flow"],
        "id": row["ma_luong"],
        "name": row["ten"],
        "kind": row["loai_vao"],
        "detail": row["mo_ta_vao"],
    }
    return traced


def _filter_verify_result(result: dict[str, Any], policy: SourcePolicy, model: ModelGraph) -> dict[str, Any]:
    """Lọc mọi đường dẫn/chu trình thuộc nguồn bị loại khỏi báo cáo kiểm chứng 4 lớp."""
    out = dict(result)
    sd = out.get("structural_delta")
    if isinstance(sd, dict) and isinstance(sd.get("data"), dict):
        data = dict(sd["data"])
        data["touched_files"] = [f for f in data.get("touched_files") or [] if policy.allows(str(f))]
        data["suppressed_files"] = [f for f in data.get("suppressed_files") or [] if policy.allows(str(f))]
        data["new_import_cycles"] = [
            c for c in data.get("new_import_cycles") or []
            if all(policy.allows(str(f)) for f in c.get("files") or [])
        ]
        data["dangling_callers"] = [
            item for item in data.get("dangling_callers") or []
            if (not item.get("caller_file") or policy.allows(str(item["caller_file"])))
            and (not item.get("target_file") or policy.allows(str(item["target_file"])))
            and (not item.get("caller_id") or model.allows_node(str(item["caller_id"])))
            and (not item.get("target_id") or model.allows_node(str(item["target_id"])))
        ]
        data["dangling_importers"] = [
            item for item in data.get("dangling_importers") or []
            if (not item.get("importer_file") or policy.allows(str(item["importer_file"])))
            and (not item.get("target_file") or policy.allows(str(item["target_file"])))
        ]
        out["structural_delta"] = {**sd, "data": data}
    arch = out.get("architecture_rules")
    if isinstance(arch, dict):
        cycles = [
            c for c in arch.get("new_cycles") or []
            if all(policy.allows(str(f)) for f in c.get("files") or [])
        ]
        out["architecture_rules"] = {**arch, "new_cycles": cycles}
    return out


def _vendor_partial_extraction(
    rt: McpRuntime,
    raw: str,
    vendor_text: str | None = None,
) -> dict[str, Any] | None:
    """Tra thông tin `parse_partial` trong SQLite cho nhánh `vendor_text` của `get_node` (tôn trọng `SourcePolicy`)."""
    if not rt.graph_db.exists():
        return None
    try:
        conn = open_graph_db(rt.graph_db, read_only=True)
    except (sqlite3.Error, OSError):
        logger.warning("Không mở được graph.db để kiểm tra parse_partial tại %s", rt.graph_db, exc_info=True)
        return None
    try:
        partial_rows = conn.execute(
            "SELECT t.duong_dan_tuong_doi FROM loi_phan_tich l JOIN tep t ON t.ma_tep = l.ma_tep"
            " WHERE l.loai = 'parse_partial'"
        ).fetchall()
        if not partial_rows:
            return None
        partial_files = {str(r[0]) for r in partial_rows}
        store = GraphStore(conn)
        policy = SourcePolicy(rt.root, store.last_exclude())
        bare = raw.removesuffix("()")
        rows = conn.execute(
            "SELECT n.id_nut, n.id_graphify, t.duong_dan_tuong_doi"
            " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE n.id_nut IN (?, ?) OR n.id_graphify IN (?, ?) OR n.nhan IN (?, ?) OR n.ten_day_du IN (?, ?)"
            " LIMIT 10",
            (raw, bare, raw, bare, raw, bare, raw, bare),
        ).fetchall()
        rel_path: str | None = None
        for r in rows:
            if r[0] in (raw, bare) or r[1] in (raw, bare):
                rel_path = str(r[2])
                break
        if rel_path is None and len(rows) == 1:
            rel_path = str(rows[0][2])
        if rel_path is None and ("::" in raw or raw.endswith("#file")):
            candidate = raw.split("::", 1)[0].removesuffix("#file")
            if candidate in partial_files:
                rel_path = candidate
        if rel_path is None and vendor_text:
            for line in vendor_text.splitlines():
                if line.startswith("  Source: "):
                    rest = line[len("  Source: "):]
                    matched = [
                        p for p in partial_files
                        if rest == p or rest.startswith(p + " ")
                    ]
                    if matched:
                        rel_path = max(matched, key=len)
                    break
        if rel_path is None:
            return None
        return partial_extraction_for_file(store, rel_path, source=policy)
    except (sqlite3.Error, OSError):
        logger.warning("Không truy vấn được parse_partial cho %s từ %s", raw, rt.graph_db, exc_info=True)
        return None
    finally:
        conn.close()


_STATS_SECTIONS = frozenset({"coverage", "freshness", "health", "stats", "summary"})


def _parse_stats_sections(sections: list[str] | str) -> list[str]:
    if isinstance(sections, str):
        raw_items = [part.strip() for part in sections.split(",") if part.strip()]
    else:
        raw_items = [str(part).strip() for part in sections if str(part).strip()]
    if not raw_items:
        raise ToolError("sections không được rỗng; chọn trong: coverage, freshness, health, stats")
    invalid = [item for item in raw_items if item not in _STATS_SECTIONS]
    if invalid:
        raise ToolError(f"Mục thống kê không hợp lệ: {', '.join(invalid)}")
    return list(dict.fromkeys(raw_items))


def _select_stats_sections(full: dict[str, Any], requested: list[str]) -> dict[str, Any]:
    out: dict[str, Any] = {"sections": requested}
    for sec in requested:
        if sec == "coverage":
            out["coverage"] = full["coverage"]
            out["parse_errors"] = full["parse_errors"]
            out["unmapped_files"] = full["unmapped_files"]
        elif sec == "freshness":
            out["freshness"] = {
                key: full[key]
                for key in (
                    "indexed_at",
                    "index_commit",
                    "head_commit",
                    "changed_files",
                    "changed_file_paths",
                    "stale",
                    "pipeline_mismatch",
                    "resolution_config_changed",
                    "stale_reasons",
                )
            }
        elif sec == "health":
            out["health"] = {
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
                "files": full["files"],
                "nodes_by_kind": full["nodes_by_kind"],
                "edges_by_type": full["edges_by_type"],
                "languages": full["languages"],
                "generic_languages": full["generic_languages"],
                "unresolved": full["unresolved"],
                "unresolved_ref_count": full["unresolved_ref_count"],
                "call_resolution_rate": full["call_resolution_rate"],
                "hyperedge_count": full["hyperedge_count"],
            }
    return out


def _get_node_sync(rt: McpRuntime, raw: str | None, project_path: str | None) -> str | dict:
    text = rt.vendor_text("get_node", {"label": raw}, project_path)
    if text is not None:
        if raw:
            partial = _vendor_partial_extraction(rt, raw, text)
            if partial is not None:
                return f"{text}\n  Partial extraction: {partial['warning']}"
        return text
    if not raw:
        raise ToolError("Cần label hoặc node_id")
    node: str = raw
    return rt.run_sync(
        "get_node",
        lambda s: get_node_json(s, node, source=SourcePolicy(rt.root, s.last_exclude())),
        (node,),
    )


def _register_node_and_neighbor_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def get_node(label: str | None = None, node_id: str | None = None, id: str | None = None,
                       project_path: str | None = None) -> str | dict:
        """Get full details for a specific node by label or ID.

        `label`: nhãn hoặc id nút; `node_id`/`id` là tên thay thế cùng nghĩa. Có `.nexgraph/graph.json`
        thì trả văn bản như bản gốc (nguồn, loại, cộng đồng, bậc); chưa có thì trả JSON của NexGraph theo id.
        """
        raw = label or node_id or id
        return await offload("get_node", lambda: _get_node_sync(rt, raw, project_path))

    @mcp.tool(annotations=READ_ONLY)
    async def get_neighbors(label: str | None = None, node_id: str | None = None, id: str | None = None,
                            relation_filter: str = "", token_budget: int = 2000,
                            types: list[str] | None = None,
                            direction: Literal["in", "out", "both"] = "both", depth: int = 1,
                            limit: int = 200, project_path: str | None = None) -> str | dict:
        """Get all direct neighbors of a node with edge details.

        `label`/`node_id`/`id`: nhãn hoặc id nút. `relation_filter`: lọc theo loại quan hệ;
        `token_budget`: ngân sách token đầu ra. `types`/`direction`/`depth`/`limit` là tham số
        của NexGraph, hoạt động trên cả nhánh SQLite mặc định.
        """
        raw = label or node_id or id

        def work() -> str | dict:
            text = rt.vendor_text("get_neighbors", {
                "label": raw, "relation_filter": relation_filter, "token_budget": token_budget,
            }, project_path)
            if text is not None:
                return text
            if not raw:
                raise ToolError("Cần label hoặc node_id")
            node: str = raw
            wanted = parse_edge_types(types) if types else None
            rel_filter = (relation_filter or "").strip()
            unmatched_rel = False
            if rel_filter:
                try:
                    rel_types = set(parse_relation_filter(rel_filter))
                except ValueError:
                    rel_types = set()
                    unmatched_rel = True
                if not unmatched_rel:
                    wanted = (wanted & rel_types) if wanted is not None else rel_types

            def body(s: GraphStore) -> dict:
                if unmatched_rel or (wanted is not None and not wanted):
                    found = s.get_node(node)
                    if found is None:
                        raise ApiError(404, "unknown_node", f"Không có nút {node}")
                    return {"nodes": [node_json(found)], "edges": [], "truncated": False, "total": 1}
                hood = neighbors_json(
                    s, node, wanted, direction, max(1, min(depth, 3)), max(1, min(limit, 2000)),
                    source=SourcePolicy(rt.root, s.last_exclude()),
                )
                return _trim_neighbors_to_budget(hood, node, int(token_budget))

            return rt.run_sync("get_neighbors", body, (node,))

        return await offload("get_neighbors", work)

    @mcp.tool(annotations=READ_ONLY)
    async def get_callers(node_id: str, depth: int = 1, limit: int = 200) -> dict:
        """Ai gọi nút này (cạnh CALLS chiều vào), depth 1–3."""
        return await rt.run("get_callers", lambda s: neighbors_json(
            s, node_id, {EdgeType.CALLS}, "in", max(1, min(depth, 3)), max(1, min(limit, 2000)),
            source=SourcePolicy(rt.root, s.last_exclude())), (node_id,))

    @mcp.tool(annotations=READ_ONLY)
    async def tests_for(node_id: str) -> list[dict]:
        """Test kiểm nút này: test gọi thẳng nút hoặc gọi một hàm gọi nó (tối đa 2 bước)."""
        def body(s: GraphStore) -> list[dict]:
            if s.get_node(node_id) is None:
                raise ToolError(f"Không có nút {node_id}")
            return [node_json(n) for n in tests_for_node(s.conn, node_id)]

        return await rt.run("tests_for", body, (node_id,))


def _register_verify_and_delta_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def get_architecture_delta(base: str | None = None, head: str | None = None) -> dict:
        """So sánh chênh lệch kiến trúc (khối/liên kết thêm-xoá-đổi, mũi tên ngược chiều, chu trình mới)
        giữa hai bản chụp kiến trúc hoặc hai mốc Git (`base`, `head`)."""
        res = await rt.run(
            "get_architecture_delta",
            lambda s: arch_delta_for_project(s, rt.root, base=base, head=head),
        )
        if isinstance(res, dict) and isinstance(res.get("summary"), dict):
            summary_keys = (
                "added_blocks", "removed_blocks", "changed_blocks",
                "added_links", "removed_links", "changed_links",
                "new_reverse_links", "new_cycle_links",
            )
            res["summary"] = {k: len(res.get(k) or []) for k in summary_keys}
            res["new_cycle_link"] = len(res.get("new_cycle_links") or []) > 0
        return res

    @mcp.tool(annotations=READ_ONLY)
    async def verify_changes(files: list[str] | None = None, include_http: bool = True) -> dict:
        """Chạy kiểm chứng tất định 4 lớp chỉ đọc (Structural Delta, LSP Diagnostics, quy tắc kiến trúc,
        test mục tiêu & điểm rủi ro 4 bậc) cho các tệp thay đổi hiện tại hoặc danh sách `files` chỉ định."""
        def body(s: GraphStore) -> dict:
            policy = SourcePolicy(rt.root, s.last_exclude())
            if files is not None:
                for rel in files:
                    cleaned = rel.replace("\\", "/").lstrip("/")
                    if cleaned and not policy.allows(cleaned):
                        raise protected_source()
            raw = run_verify(
                s,
                rt.root,
                files=files,
                include_http=include_http,
                db_path=rt.graph_db,
            )
            return _filter_verify_result(raw, policy, ModelGraph(s, rt.root, source=policy))

        return await rt.run("verify_changes", body)


def _register_path_and_arch_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def get_architecture(parent: str | None = None) -> dict:
        """Bản đồ kiến trúc: tối đa 12 khối và mũi tên (đếm cạnh IMPORTS/CALLS). parent = id khối để đi sâu."""
        return await rt.run("get_architecture", lambda s: architecture_json(s.conn, parent))

    @mcp.tool(annotations=READ_ONLY)
    async def get_evidence(from_block: str, to_block: str, limit: int = 50) -> list[dict]:
        """Bằng chứng tệp:dòng cho mũi tên giữa hai khối kiến trúc."""
        return await rt.run("get_evidence", lambda s: evidence_json(s.conn, from_block, to_block,
                                                                    max(1, min(limit, 200))))

    @mcp.tool(annotations=READ_ONLY)
    async def get_arch_pattern(lang: Literal["vi", "en"] = "vi") -> dict:
        """Nhận diện mô hình kiến trúc mã nguồn (Clean, Layered, MVC, MVVM, Feature-based...), các tầng thực tế, luồng phụ thuộc và vi phạm tầng."""
        return await rt.run(
            "get_arch_pattern",
            lambda s: detect_arch_pattern(
                s,
                rt.root,
                lang=lang,
                keep_file=SourcePolicy(rt.root, s.last_exclude()).allows,
            ),
        )

    @mcp.tool(annotations=READ_ONLY)
    async def get_impact(node_id: str | None = None, include_http: bool = True) -> dict:
        """Vùng ảnh hưởng. Không tham số: thay đổi chưa commit (hoặc so với lần lập chỉ mục nếu không có Git),
        vùng ảnh hưởng, test liên quan và hàm đổi chưa có test. Có `node_id`: vùng ảnh hưởng của riêng
        tệp/symbol đó (ví dụ `lib/a.dart::A.run#method`, `lib/a.dart#file`) cùng test liên quan.
        `include_http=True` (mặc định) lan truyền cả xuyên tuyến `HTTP_CALLS`/`HANDLES`.
        Dựa trên đồ thị đã lập chỉ mục; không tự lập chỉ mục lại."""
        if node_id is None:
            return await rt.run("get_impact", lambda s: changes_json(s, rt.root, include_http=include_http))

        def body(s: GraphStore) -> dict:
            try:
                return impact_of(s, node_id, include_http=include_http)
            except KeyError as exc:
                raise ToolError(f"Không có nút {node_id}") from exc

        return await rt.run("get_impact", body, (node_id,))

    @mcp.tool(annotations=READ_ONLY)
    async def affected(
        seed: str | list[str],
        relation_filter: str = "",
        depth: int = 2,
        exclude_hubs: bool = False,
        exclude_hubs_percentile: float | None = None,
        project_path: str | None = None,
    ) -> dict:
        """Truy vết ảnh hưởng ngược từ một hoặc nhiều hạt giống (nút/tệp) trên SQLite (tool #12 khớp Graphify).

        Hỗ trợ lọc quan hệ (`relation_filter`, vd. "calls,imports"), độ sâu `depth` (1–6),
        bỏ nút hub (`exclude_hubs` / `exclude_hubs_percentile`) và lan truyền ghi đè phương thức
        siêu lớp (kể cả khớp arity/kiểu Java).
        """
        def work() -> dict:
            rt.check_project_path(project_path)

            def body(s: GraphStore) -> dict:
                try:
                    return affected_query(
                        s,
                        seed,
                        root=rt.root,
                        relation_filter=relation_filter or None,
                        depth=depth,
                        exclude_hubs=exclude_hubs,
                        exclude_hubs_percentile=exclude_hubs_percentile,
                        source=SourcePolicy(rt.root, s.last_exclude()),
                    )
                except ValueError as exc:
                    raise ToolError(str(exc)) from exc

            return rt.run_sync("affected", body)

        return await offload("affected", work)

    @mcp.tool(annotations=READ_ONLY)
    async def shortest_path(source: str, target: str, max_hops: int | None = None, undirected: bool = False,
                            directed: bool | None = None,
                            project_path: str | None = None) -> str | dict:
        """Find the shortest path between two concepts in the knowledge graph. Follows stored edge
        direction by default; set `undirected=true` to ignore it. Ends with the path's confidence.

        `source`/`target`: nhãn hoặc id nút. `max_hops`: số bước tối đa (1–8) — bỏ trống thì 8 khi có
        `.nexgraph/graph.json`, 4 khi chưa có (như NexGraph trước đây). `directed` là tên cũ
        (nghịch đảo của `undirected`), vẫn nhận. Chưa có graph.json → JSON của NexGraph.
        """
        def work() -> str | dict:
            text = rt.vendor_text("shortest_path", {
                "source": source, "target": target,
                "max_hops": 8 if max_hops is None else max_hops,
                "undirected": (not directed) if directed is not None else undirected,
            }, project_path)
            if text is not None:
                return text
            go_directed = directed if directed is not None else not undirected
            hops = max(1, min(4 if max_hops is None else max_hops, 8))

            def body(s: GraphStore) -> dict:
                try:
                    return rt.find_paths_fn(s, [source, target], hops, go_directed)
                except KeyError as exc:
                    raise ToolError(f"Không có nút {exc.args[0]}") from exc

            return rt.run_sync("shortest_path", body, (source, target))

        return await offload("shortest_path", work)


def _register_summary_and_flow_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def god_nodes(top_n: int = 10, exclude_hubs_percentile: float | None = None,
                        top: int | None = None, project_path: str | None = None) -> str | list[dict]:
        """Return the most connected nodes - the core abstractions of the knowledge graph.

        `top_n`: số nút (mặc định 10, tối đa 100). `exclude_hubs_percentile` (0–100): bỏ nút có bậc vượt
        phân vị này. `top` là tên cũ của `top_n`, vẫn nhận. Chưa có `.nexgraph/graph.json` →
        JSON của NexGraph (bỏ tệp và test).
        """
        def work() -> str | list[dict]:
            text = rt.vendor_text("god_nodes", {
                "top_n": top if top is not None else top_n,
                "exclude_hubs_percentile": exclude_hubs_percentile,
            }, project_path)
            if text is not None:
                return text
            n = max(1, min(top if top is not None else top_n, 100))
            return rt.run_sync("god_nodes", lambda s: _sqlite_god_nodes(s, rt.root, n, exclude_hubs_percentile))

        return await offload("god_nodes", work)

    @mcp.tool(annotations=READ_ONLY)
    async def graph_stats(
        project_path: str | None = None,
        sections: list[str] | str | None = None,
    ) -> str | dict:
        """Return summary statistics: node count, edge count, communities, confidence breakdown.

        Có `.nexgraph/graph.json` và `sections=None` → văn bản như bản gốc (kèm commit dựng đồ thị);
        khi truyền `sections` (`"coverage"`, `"freshness"`, `"health"`, `"stats"`) hoặc chưa có `graph.json` →
        JSON của NexGraph đã lọc qua `SourcePolicy` (độ phủ, lỗi phân tích, độ mới, số nút/cạnh).
        """
        def work() -> str | dict:
            if sections is not None:
                rt.check_project_path(project_path)
                requested = _parse_stats_sections(sections)
                return rt.run_sync(
                    "graph_stats",
                    lambda s: _select_stats_sections(
                        stats_json(
                            s,
                            rt.root,
                            rt.src(s),
                            out_dir=rt.storage_dir,
                            source=SourcePolicy(rt.root, s.last_exclude()),
                        ),
                        requested,
                    ),
                )
            text = rt.vendor_text("graph_stats", {}, project_path)
            if text is not None:
                return text
            return rt.run_sync(
                "graph_stats",
                lambda s: stats_json(
                    s,
                    rt.root,
                    rt.src(s),
                    out_dir=rt.storage_dir,
                    source=SourcePolicy(rt.root, s.last_exclude()),
                ),
            )

        return await offload("graph_stats", work)

    @mcp.tool(annotations=READ_ONLY)
    async def get_community(community_id: int | str, limit: int = 200, token_budget: int = 2000,
                            project_path: str | None = None) -> str | dict:
        """Get all nodes in a community by community ID.

        `community_id`: số nguyên (0-indexed theo kích thước); dạng cũ `com:<số>` vẫn nhận.
        `token_budget`: ngân sách token đầu ra. Chưa có `.nexgraph/graph.json` → JSON của
        NexGraph (khối kiến trúc mức tệp; `limit` là số nút tối đa).
        """
        def work() -> str | dict:
            raw = str(community_id)
            candidate = raw[4:] if raw.startswith("com:") else raw
            try:
                cid: int | str = int(candidate)
            except ValueError:
                cid = community_id  # không phải số: để vendor báo lỗi như bản gốc
            text = rt.vendor_text("get_community", {
                "community_id": cid, "token_budget": token_budget,
            }, project_path)
            if text is not None:
                return text
            return rt.run_sync("get_community", lambda s: _trim_community_to_budget(
                community_json(s, f"com:{cid}" if isinstance(cid, int) else raw, max(1, min(limit, 2000))),
                int(token_budget),
            ))

        return await offload("get_community", work)

    @mcp.tool(annotations=READ_ONLY)
    async def list_flows(query: str | None = None, kind: str | None = None, limit: int = 20) -> dict:
        """Danh sách các luồng thực thi (chức năng/route) từ các điểm vào của hệ thống."""
        return await rt.run("list_flows", lambda s: list_flows_json(s, q=query, kind=kind, limit=max(1, min(limit, 200))))

    @mcp.tool(annotations=READ_ONLY)
    async def trace_flow(flow_id: int | None = None, entry: str | None = None,
                         include_http: bool = True) -> dict:
        """Truy vết chi tiết luồng thực thi: các bước từ điểm vào tới nơi kết thúc kèm tệp:dòng.
        `include_http=True` (mặc định) nối cả bước xuyên tuyến `HTTP_CALLS -> route <- HANDLES`."""
        if (flow_id is None and entry is None) or (flow_id is not None and entry is not None):
            raise ToolError("Phải cung cấp đúng một trong hai tham số: flow_id hoặc entry")
        if flow_id is not None:
            return await rt.run("trace_flow", lambda s: _trace_flow_by_id(s, flow_id, include_http=include_http))
        assert entry is not None
        return await rt.run("trace_flow", lambda s: trace_from_json(s, entry, include_http=include_http))


def _register_route_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def list_routes(
        method: str | None = None,
        module: str | None = None,
        query: str | None = None,
        limit: int = 100,
    ) -> dict:
        """Danh mục các HTTP endpoint của dự án kèm handler, middleware, DTO, bảng DB chạm tới và client gọi tới."""
        def work() -> dict:
            try:
                conn = open_graph_db(rt.graph_db, read_only=True)
            except (sqlite3.Error, OSError) as exc:
                raise ToolError(f"Không mở được dữ liệu đồ thị: {exc}") from exc
            try:
                store = GraphStore(conn)
                if not store.has_published_graph():
                    raise ToolError("Dự án chưa được lập chỉ mục xong")
                policy = SourcePolicy(rt.root, store.last_exclude())
                result = list_routes_catalog(
                    store,
                    rt.root,
                    keep_file=policy.allows,
                    method=method,
                    module=module,
                    q=query,
                    limit=max(1, min(limit, 2000)),
                )
                rt.guard_state["consulted"] = True
                return result
            except ApiError as exc:
                raise ToolError(exc.message) from exc
            finally:
                conn.close()

        return await offload("list_routes", work)

    @mcp.tool(annotations=READ_ONLY)
    async def route_sequence(route_id: str, full: bool = False) -> dict:
        """Sơ đồ tuần tự end-to-end của một HTTP endpoint (`Client -> Route -> Handler -> Service -> Repo -> DB`), hỗ trợ cả route chạm 0 bảng DB."""
        def work() -> dict:
            try:
                conn = open_graph_db(rt.graph_db, read_only=True)
            except (sqlite3.Error, OSError) as exc:
                raise ToolError(f"Không mở được dữ liệu đồ thị: {exc}") from exc
            try:
                store = GraphStore(conn)
                if not store.has_published_graph():
                    raise ToolError("Dự án chưa được lập chỉ mục xong")
                policy = SourcePolicy(rt.root, store.last_exclude())
                node = store.get_node(route_id)
                if node is not None and node.file != EXTERNAL_FILE and not ModelGraph(store, rt.root, source=policy).allows_node(route_id):
                    raise protected_source()
                detail = build_route_sequence(
                    store,
                    rt.root,
                    route_id,
                    full=full,
                    keep_file=policy.allows,
                )
                if detail is None:
                    raise ToolError(f"Không có route {route_id}")
                rt.guard_state["consulted"] = True
                return detail
            except ApiError as exc:
                raise ToolError(exc.message) from exc
            finally:
                conn.close()

        return await offload("route_sequence", work)


def _register_stack_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def tech_stack(lang: Literal["vi", "en"] = "vi") -> dict:
        """Danh mục Tech Stack, manifest/lockfile, phụ thuộc (phiên bản, giấy phép, số tệp import, cờ `unused_declared`) và vòng Tech Radar."""
        def work() -> dict:
            try:
                conn = open_graph_db(rt.graph_db, read_only=True)
            except (sqlite3.Error, OSError) as exc:
                raise ToolError(f"Không mở được dữ liệu đồ thị: {exc}") from exc
            try:
                store = GraphStore(conn)
                if not store.has_published_graph():
                    raise ToolError("Dự án chưa được lập chỉ mục xong")
                policy = SourcePolicy(rt.root, store.last_exclude())
                result = build_tech_stack(
                    store,
                    rt.root,
                    keep_file=policy.allows,
                    lang=lang,
                )
                rt.guard_state["consulted"] = True
                return result
            except ApiError as exc:
                raise ToolError(exc.message) from exc
            finally:
                conn.close()

        return await offload("tech_stack", work)


def _register_screen_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def list_screens(lang: Literal["vi", "en"] = "vi") -> dict:
        """Storyboard màn hình UI, route path, tham số, API gọi tới, state sử dụng và cạnh điều hướng giữa các màn hình."""
        def work() -> dict:
            try:
                conn = open_graph_db(rt.graph_db, read_only=True)
            except (sqlite3.Error, OSError) as exc:
                raise ToolError(f"Không mở được dữ liệu đồ thị: {exc}") from exc
            try:
                store = GraphStore(conn)
                if not store.has_published_graph():
                    raise ToolError("Dự án chưa được lập chỉ mục xong")
                policy = SourcePolicy(rt.root, store.last_exclude())
                result = list_screens_view(
                    store,
                    rt.root,
                    keep_file=policy.allows,
                    lang=lang,
                )
                rt.guard_state["consulted"] = True
                return result
            except ApiError as exc:
                raise ToolError(exc.message) from exc
            finally:
                conn.close()

        return await offload("list_screens", work)


def _register_history_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def git_hotspots(max_commits: int = 200, lang: Literal["vi", "en"] = "vi") -> dict:
        """Lịch sử commit Git, điểm nóng thay đổi (tần suất × độ phức tạp), Bus Factor, Change Coupling và ảnh chụp kiến trúc."""
        def work() -> dict:
            try:
                conn = open_graph_db(rt.graph_db, read_only=True)
            except (sqlite3.Error, OSError) as exc:
                raise ToolError(f"Không mở được dữ liệu đồ thị: {exc}") from exc
            try:
                store = GraphStore(conn)
                if not store.has_published_graph():
                    raise ToolError("Dự án chưa được lập chỉ mục xong")
                policy = SourcePolicy(rt.root, store.last_exclude())
                result = build_git_history(
                    store,
                    rt.root,
                    keep_file=policy.allows,
                    max_commits=max(1, min(int(max_commits), 1000)),
                    lang=lang,
                )
                rt.guard_state["consulted"] = True
                return result
            except ApiError as exc:
                raise ToolError(exc.message) from exc
            finally:
                conn.close()

        return await offload("git_hotspots", work)


def _register_memory_and_pr_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=WRITES_MEMORY)
    async def remember(kind: Literal["lesson", "decision", "incident", "owner"], text: str,
                       node_ids: list[str] | None = None,
                       supersedes_id: int | None = None) -> dict:
        """Ghi một bài học / quyết định / sự cố / người phụ trách, neo vào các nút (id). Chỉ ghi bộ nhớ của NexGraph.
        Trùng nội dung (không phân biệt hoa thường, dấu câu) và cùng tập nút thì trả bản đã có (created=false).
        Truyền `supersedes_id` để thay thế bản cũ theo hai trục thời gian (đánh dấu bản cũ `het_hieu_luc`)."""
        def work() -> dict:
            try:
                with memory.writer(rt.graph_db) as conn:
                    store = GraphStore(conn)
                    allows = memory.source_filter(SourcePolicy(rt.root, store.last_exclude()), conn)
                    return memory.remember(
                        conn,
                        kind,
                        text,
                        node_ids or [],
                        "mcp",
                        allows=allows,
                        root=rt.root,
                        supersedes_id=supersedes_id,
                    )
            except ApiError as exc:
                raise ToolError(exc.message) from exc
            except (memory.MemoryBusy, ValueError) as exc:
                raise ToolError(str(exc)) from exc
            except (sqlite3.Error, OSError) as exc:  # không đưa câu lỗi SQLite cho agent
                raise ToolError("Không ghi được bộ nhớ của dự án") from exc

        return await offload("remember", work)

    @mcp.tool(annotations=READ_ONLY)
    async def recall(query: str | None = None, node_id: str | None = None, limit: int = 20,
                     include_history: bool = False) -> dict:
        """Ký ức đã ghi (bài học, quyết định, sự cố, người phụ trách, đánh giá câu trả lời) theo nút và/hoặc từ khoá.
        Mỗi mục kèm cờ `needs_review` và trạng thái hai trục thời gian; mặc định chỉ trả bản đang hiệu lực/cần rà lại
        (`include_history=True` trả cả chuỗi đã hết hiệu lực). Theo nút kèm `lesson` và `node_exists`."""
        def body(s: GraphStore) -> dict:
            try:
                return memory.recall(
                    s.conn,
                    query=query,
                    node_id=node_id,
                    limit=max(1, min(limit, 200)),
                    allows=memory.source_filter(SourcePolicy(rt.root, s.last_exclude()), s.conn),
                    include_history=include_history,
                )
            except ValueError as exc:
                raise ToolError(str(exc)) from exc

        return await rt.run("recall", body)

    def pr_call(work: Callable[[], Any]) -> Any:
        try:
            return work()
        except GhError as exc:
            raise ToolError(exc.api_error(for_model=True).message) from None
        except ValueError as exc:
            raise ToolError(str(exc)) from exc

    @mcp.tool(annotations=READ_ONLY)
    async def list_prs(base: str | None = None, repo: str | None = None, limit: int = 50,
                       project_path: str | None = None) -> dict:
        """List open GitHub PRs with CI status, review state, conflicts, and graph impact.

        Luôn đi qua `analysis/prs/` cho cả hai đường lập chỉ mục (H-03): chạy `gh` với `cwd=root`,
        chỉ chấp nhận `repo` khớp remote của dự án đang mở.
        """
        def work() -> dict:
            rt.check_project_path(project_path)
            return rt.run_sync("list_prs", lambda s: pr_call(lambda: list_prs_json(
                s, rt.root_resolved, max(1, min(limit, 100)), base=base, repo=repo,
                model=ModelGraph(s, rt.root_resolved))))

        return await offload("list_prs", work)

    @mcp.tool(annotations=READ_ONLY)
    async def get_pr_impact(pr_number: int, repo: str | None = None,
                            project_path: str | None = None) -> dict:
        """Get detailed graph impact for a specific PR: changed files, changed nodes, impacted nodes, and tests.

        Luôn đi qua `analysis/prs/` cho cả hai đường lập chỉ mục (H-03): chạy `gh` với `cwd=root`,
        khoá `repo` khớp remote dự án và chèn `--` trước số PR.
        """
        def work() -> dict:
            rt.check_project_path(project_path)
            return rt.run_sync("get_pr_impact", lambda s: pr_call(lambda: pr_detail_json(
                s, rt.root_resolved, pr_number, repo=repo, model=ModelGraph(s, rt.root_resolved),
                data_dir=rt.data_dir)))

        return await offload("get_pr_impact", work)

    @mcp.tool(annotations=READ_ONLY)
    async def triage_prs(base: str | None = None, repo: str | None = None,
                         project_path: str | None = None) -> dict:
        """Return actionable open PRs ranked by review priority and graph impact.

        Luôn đi qua `analysis/prs/` cho cả hai đường lập chỉ mục (H-03): chạy `gh` với `cwd=root`,
        chỉ chấp nhận `repo` khớp remote của dự án đang mở.
        """
        def work() -> dict:
            rt.check_project_path(project_path)
            return rt.run_sync("triage_prs", lambda s: pr_call(lambda: triage_json(
                list_prs_json(s, rt.root_resolved, base=base, repo=repo, model=ModelGraph(s, rt.root_resolved)))))

        return await offload("triage_prs", work)

    @mcp.tool(annotations=READ_ONLY)
    async def review_status(pr_number: int) -> dict:
        """Tóm tắt review cục bộ của một PR: gate pass|advisory, số phát hiện, các phát hiện đầu và test nên chạy.
        Không đăng gì lên GitHub."""
        return await rt.run("review_status", lambda s: pr_call(lambda: review_status_json(
            pr_detail_json(s, rt.root, pr_number, model=ModelGraph(s, rt.root), data_dir=rt.data_dir))))


def register_graph_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    _register_node_and_neighbor_tools(mcp, rt)
    _register_path_and_arch_tools(mcp, rt)
    _register_verify_and_delta_tools(mcp, rt)
    _register_summary_and_flow_tools(mcp, rt)
    _register_route_tools(mcp, rt)
    _register_stack_tools(mcp, rt)
    _register_screen_tools(mcp, rt)
    _register_history_tools(mcp, rt)
    _register_memory_and_pr_tools(mcp, rt)


def register_resources(mcp: FastMCP, rt: McpRuntime) -> None:
    def resource_json(uri: str, body: Callable[[GraphStore], Any], doc: str) -> None:
        async def read() -> str:
            return json.dumps(await rt.run(uri, body), ensure_ascii=False)

        mcp.resource(uri, name=uri.removeprefix("nexgraph://"), description=doc, mime_type="application/json")(read)

    @mcp.resource("nexgraph://report", name="report", mime_type="text/markdown",
                  description="Báo cáo đồ thị dạng Markdown: nút trung tâm, cộng đồng, kết nối bất ngờ, câu hỏi gợi ý.")
    async def report_resource() -> str:
        return await rt.run("nexgraph://report", lambda s: report_markdown(
            s, rt.root.name, SourcePolicy(rt.root, s.last_exclude())))

    resource_json(
        "nexgraph://stats",
        lambda s: stats_json(s, rt.root, rt.src(s), out_dir=rt.storage_dir, source=SourcePolicy(rt.root, s.last_exclude())),
        "Số liệu tổng và độ mới của graph.",
    )
    resource_json("nexgraph://god-nodes", lambda s: report_json(
        s, rt.root, SourcePolicy(rt.root, s.last_exclude()), rt.src(s), out_dir=rt.storage_dir)["god_nodes"],
        "Các nút có nhiều liên kết nhất.")
    resource_json("nexgraph://surprises", lambda s: report_json(
        s, rt.root, SourcePolicy(rt.root, s.last_exclude()), rt.src(s), out_dir=rt.storage_dir)["surprising"],
        "Kết nối bất ngờ giữa các cộng đồng.")
    resource_json("nexgraph://questions", lambda s: report_json(
        s, rt.root, SourcePolicy(rt.root, s.last_exclude()), rt.src(s), out_dir=rt.storage_dir)["questions"],
        "Câu hỏi gợi ý để khám phá graph.")
    resource_json(
        "nexgraph://audit",
        audit_json,
        "Tỉ lệ cạnh EXTRACTED/INFERRED/AMBIGUOUS, lỗi phân tích và chẩn đoán đa cạnh multigraph_diagnostics.",
    )
