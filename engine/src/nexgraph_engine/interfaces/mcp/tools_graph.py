"""Nhóm tool MCP đồ thị, kiến trúc, luồng, ký ức, PR và 6 tài nguyên `nexgraph://`."""
from __future__ import annotations

import json
import sqlite3
from collections.abc import Callable
from typing import Any, Literal

from mcp.server.fastmcp import FastMCP
from mcp.server.fastmcp.exceptions import ToolError

from nexgraph_engine.analysis import memory
from nexgraph_engine.analysis.arch.pattern import detect_arch_pattern
from nexgraph_engine.analysis.flows.query import flow_json, list_flows_json, trace_from_json
from nexgraph_engine.analysis.impact.analyze import tests_for as tests_for_node
from nexgraph_engine.analysis.prs.gh import GhError
from nexgraph_engine.analysis.prs.listing import list_prs_json, triage_json
from nexgraph_engine.analysis.prs.review import pr_detail_json, review_status_json
from nexgraph_engine.analysis.query.contracts import (
    architecture_json,
    changes_json,
    evidence_json,
    get_node_json,
    neighbors_json,
    node_json,
    parse_edge_types,
    stats_json,
)
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.paths import impact_of
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.analysis.report.build import audit_json, report_json, report_markdown
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.schema.enums import EdgeType
from nexgraph_engine.interfaces.mcp.runtime import (
    READ_ONLY,
    WRITES_MEMORY,
    McpRuntime,
    community_json,
    offload,
)
from nexgraph_engine.storage.store.graph_store import GraphStore


def _register_node_and_neighbor_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def get_node(label: str | None = None, node_id: str | None = None, id: str | None = None,
                       project_path: str | None = None) -> str | dict:
        """Get full details for a specific node by label or ID.

        `label`: nhãn hoặc id nút; `node_id`/`id` là tên thay thế cùng nghĩa. Có `.nexgraph/graph.json`
        thì trả văn bản như bản gốc (nguồn, loại, cộng đồng, bậc); chưa có thì trả JSON của NexGraph theo id.
        """
        raw = label or node_id or id

        def work() -> str | dict:
            text = rt.vendor_text("get_node", {"label": raw}, project_path)
            if text is not None:
                return text
            if not raw:
                raise ToolError("Cần label hoặc node_id")
            node: str = raw
            return rt.run_sync("get_node", lambda s: get_node_json(s, node), (node,))

        return await offload("get_node", work)

    @mcp.tool(annotations=READ_ONLY)
    async def get_neighbors(label: str | None = None, node_id: str | None = None, id: str | None = None,
                            relation_filter: str = "", token_budget: int = 2000,
                            types: list[str] | None = None,
                            direction: Literal["in", "out", "both"] = "both", depth: int = 1,
                            limit: int = 200, project_path: str | None = None) -> str | dict:
        """Get all direct neighbors of a node with edge details.

        `label`/`node_id`/`id`: nhãn hoặc id nút. `relation_filter`: lọc theo loại quan hệ;
        `token_budget`: ngân sách token đầu ra. `types`/`direction`/`depth`/`limit` là tham số
        của NexGraph, chỉ dùng khi chưa có `.nexgraph/graph.json` (khi đó trả JSON như trước).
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
            return rt.run_sync("get_neighbors", lambda s: neighbors_json(
                s, node, wanted, direction, max(1, min(depth, 3)), max(1, min(limit, 2000))), (node,))

        return await offload("get_neighbors", work)

    @mcp.tool(annotations=READ_ONLY)
    async def get_callers(node_id: str, depth: int = 1, limit: int = 200) -> dict:
        """Ai gọi nút này (cạnh CALLS chiều vào), depth 1–3."""
        return await rt.run("get_callers", lambda s: neighbors_json(
            s, node_id, {EdgeType.CALLS}, "in", max(1, min(depth, 3)), max(1, min(limit, 2000))), (node_id,))

    @mcp.tool(annotations=READ_ONLY)
    async def tests_for(node_id: str) -> list[dict]:
        """Test kiểm nút này: test gọi thẳng nút hoặc gọi một hàm gọi nó (tối đa 2 bước)."""
        def body(s: GraphStore) -> list[dict]:
            if s.get_node(node_id) is None:
                raise ToolError(f"Không có nút {node_id}")
            return [node_json(n) for n in tests_for_node(s.conn, node_id)]

        return await rt.run("tests_for", body, (node_id,))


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
    async def get_impact(node_id: str | None = None) -> dict:
        """Vùng ảnh hưởng. Không tham số: thay đổi chưa commit (hoặc so với lần lập chỉ mục nếu không có Git),
        vùng ảnh hưởng, test liên quan và hàm đổi chưa có test. Có `node_id`: vùng ảnh hưởng của riêng
        tệp/symbol đó (ví dụ `lib/a.dart::A.run#method`, `lib/a.dart#file`) cùng test liên quan.
        Dựa trên đồ thị đã lập chỉ mục; không tự lập chỉ mục lại."""
        if node_id is None:
            return await rt.run("get_impact", lambda s: changes_json(s, rt.root))

        def body(s: GraphStore) -> dict:
            try:
                return impact_of(s, node_id)
            except KeyError as exc:
                raise ToolError(f"Không có nút {node_id}") from exc

        return await rt.run("get_impact", body, (node_id,))

    @mcp.tool(annotations=READ_ONLY)
    async def shortest_path(source: str, target: str, max_hops: int | None = None, undirected: bool = False,
                            directed: bool | None = None,
                            project_path: str | None = None) -> str | dict:
        """Find the shortest path between two concepts in the knowledge graph. Follows stored edge
        direction by default; set `undirected=true` to ignore it. Ends with the path's confidence.

        `source`/`target`: nhãn hoặc id nút. `max_hops`: số bước tối đa — bỏ trống thì 8 khi có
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
            hops = max(1, min(4 if max_hops is None else max_hops, 6))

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

        `top_n`: số nút (mặc định 10). `exclude_hubs_percentile` (0–100): bỏ nút có bậc vượt
        phân vị này. `top` là tên cũ của `top_n`, vẫn nhận. Chưa có `.nexgraph/graph.json` →
        JSON của NexGraph (bỏ tệp và test, tối đa 10).
        """
        def work() -> str | list[dict]:
            text = rt.vendor_text("god_nodes", {
                "top_n": top if top is not None else top_n,
                "exclude_hubs_percentile": exclude_hubs_percentile,
            }, project_path)
            if text is not None:
                return text
            n = top if top is not None else top_n
            return rt.run_sync("god_nodes", lambda s: report_json(
                s, rt.root, SourcePolicy(rt.root, s.last_exclude()), rt.src(s), out_dir=rt.storage_dir)["god_nodes"][:max(1, min(n, 10))])

        return await offload("god_nodes", work)

    @mcp.tool(annotations=READ_ONLY)
    async def graph_stats(project_path: str | None = None) -> str | dict:
        """Return summary statistics: node count, edge count, communities, confidence breakdown.

        Có `.nexgraph/graph.json` → văn bản như bản gốc (kèm commit dựng đồ thị); chưa có →
        JSON của NexGraph (số tệp, nút/cạnh theo loại, ngôn ngữ, độ mới).
        """
        def work() -> str | dict:
            text = rt.vendor_text("graph_stats", {}, project_path)
            if text is not None:
                return text
            return rt.run_sync("graph_stats", lambda s: stats_json(s, rt.root, rt.src(s), out_dir=rt.storage_dir))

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
            return rt.run_sync("get_community", lambda s: community_json(
                s, f"com:{cid}" if isinstance(cid, int) else raw, max(1, min(limit, 2000))))

        return await offload("get_community", work)

    @mcp.tool(annotations=READ_ONLY)
    async def list_flows(query: str | None = None, kind: str | None = None, limit: int = 20) -> dict:
        """Danh sách các luồng thực thi (chức năng/route) từ các điểm vào của hệ thống."""
        return await rt.run("list_flows", lambda s: list_flows_json(s, q=query, kind=kind, limit=max(1, min(limit, 200))))

    @mcp.tool(annotations=READ_ONLY)
    async def trace_flow(flow_id: int | None = None, entry: str | None = None) -> dict:
        """Truy vết chi tiết luồng thực thi: các bước từ điểm vào tới nơi kết thúc kèm tệp:dòng."""
        if (flow_id is None and entry is None) or (flow_id is not None and entry is not None):
            raise ToolError("Phải cung cấp đúng một trong hai tham số: flow_id hoặc entry")
        if flow_id is not None:
            return await rt.run("trace_flow", lambda s: flow_json(s, flow_id))
        assert entry is not None
        return await rt.run("trace_flow", lambda s: trace_from_json(s, entry))


def _register_memory_and_pr_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=WRITES_MEMORY)
    async def remember(kind: Literal["lesson", "decision", "incident", "owner"], text: str,
                       node_ids: list[str] | None = None) -> dict:
        """Ghi một bài học / quyết định / sự cố / người phụ trách, neo vào các nút (id). Chỉ ghi bộ nhớ của NexGraph.
        Trùng nội dung (không phân biệt hoa thường, dấu câu) và cùng tập nút thì trả bản đã có (created=false)."""
        def work() -> dict:
            try:
                with memory.writer(rt.graph_db) as conn:
                    store = GraphStore(conn)
                    allows = memory.source_filter(SourcePolicy(rt.root, store.last_exclude()), conn)
                    return memory.remember(conn, kind, text, node_ids or [], "mcp", allows=allows)
            except ApiError as exc:
                raise ToolError(exc.message) from exc
            except (memory.MemoryBusy, ValueError) as exc:
                raise ToolError(str(exc)) from exc
            except (sqlite3.Error, OSError) as exc:  # không đưa câu lỗi SQLite cho agent
                raise ToolError("Không ghi được bộ nhớ của dự án") from exc

        return await offload("remember", work)

    @mcp.tool(annotations=READ_ONLY)
    async def recall(query: str | None = None, node_id: str | None = None, limit: int = 20) -> dict:
        """Ký ức đã ghi (bài học, quyết định, sự cố, người phụ trách, đánh giá câu trả lời) theo nút và/hoặc từ khoá.
        Theo nút thì kèm `lesson` (preferred/tentative/contested) và `node_exists`; nút đã mất có trong `missing_node_ids`."""
        def body(s: GraphStore) -> dict:
            try:
                return memory.recall(s.conn, query=query, node_id=node_id, limit=max(1, min(limit, 200)),
                                     allows=memory.source_filter(SourcePolicy(rt.root, s.last_exclude()), s.conn))
            except ValueError as exc:
                raise ToolError(str(exc)) from exc

        return await rt.run("recall", body)

    def pr_call(work: Callable[[], Any]) -> Any:
        try:
            return work()
        except (GhError, ValueError) as exc:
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
    _register_summary_and_flow_tools(mcp, rt)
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

    resource_json("nexgraph://stats", lambda s: stats_json(s, rt.root, rt.src(s), out_dir=rt.storage_dir), "Số liệu tổng và độ mới của graph.")
    resource_json("nexgraph://god-nodes", lambda s: report_json(
        s, rt.root, SourcePolicy(rt.root, s.last_exclude()), rt.src(s), out_dir=rt.storage_dir)["god_nodes"],
        "Các nút có nhiều liên kết nhất.")
    resource_json("nexgraph://surprises", lambda s: report_json(
        s, rt.root, SourcePolicy(rt.root, s.last_exclude()), rt.src(s), out_dir=rt.storage_dir)["surprising"],
        "Kết nối bất ngờ giữa các cộng đồng.")
    resource_json("nexgraph://questions", lambda s: report_json(
        s, rt.root, SourcePolicy(rt.root, s.last_exclude()), rt.src(s), out_dir=rt.storage_dir)["questions"],
        "Câu hỏi gợi ý để khám phá graph.")
    resource_json("nexgraph://audit", audit_json, "Tỉ lệ cạnh EXTRACTED/INFERRED/AMBIGUOUS và lỗi phân tích.")
