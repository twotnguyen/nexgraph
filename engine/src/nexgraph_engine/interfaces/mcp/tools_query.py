"""Nhóm tool MCP truy vấn, tìm kiếm và gói ngữ cảnh (`search`, `find`, `query_graph`, `get_context`, `get_section`)."""
from __future__ import annotations

from typing import Literal

from mcp.server.fastmcp import FastMCP
from mcp.server.fastmcp.exceptions import ToolError

from nexgraph_engine.analysis.query.context import build_context
from nexgraph_engine.analysis.query.contracts import search_json
from nexgraph_engine.analysis.query.section import section_json
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.interfaces.hook_guard import touch_query_stamp
from nexgraph_engine.interfaces.mcp.runtime import READ_ONLY, McpRuntime, offload
from nexgraph_engine.storage.store.graph_store import GraphStore


def _register_search_and_context(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def search(query: str, kinds: list[str] | None = None, limit: int = 20) -> list[dict]:
        """Tìm nút (tệp, lớp, hàm, widget...) theo tên/từ khoá, xếp hạng giảm dần. kinds lọc theo NodeKind."""
        return await rt.run("search", lambda s: search_json(s, query, kinds, max(1, min(limit, 100))))

    @mcp.tool(annotations=READ_ONLY)
    async def find(query: str, kind: str | None = None, limit: int = 20) -> list[dict]:
        """Như search, lọc theo một loại nút (class, function, method, document...)."""
        return await rt.run("find", lambda s: search_json(s, query, [kind] if kind else None, max(1, min(limit, 100))))

    @mcp.tool(annotations=READ_ONLY)
    async def get_context(question: str, budget: int = 4000) -> dict:
        """Gói các nút và đoạn mã liên quan nhất tới câu hỏi, xếp hạng hợp nhất và gọn trong ngân sách token (500–20000)."""
        def body(s: GraphStore) -> dict:
            try:
                out = build_context(s, rt.root, question, max(500, min(budget, 20_000)), sources_dir=rt.src(s),
                                    redact_documents=True)
            except ValueError as exc:
                raise ToolError(str(exc)) from exc
            touch_query_stamp(rt.data_dir, s.project_id())
            return out

        return await rt.run("get_context", body)


def _register_query_and_section(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def query_graph(question: str, mode: Literal["bfs", "dfs"] = "bfs", depth: int | None = None,
                          token_budget: int | None = None, context_filter: list[str] | None = None,
                          demote_docs: bool = True, budget: int | None = None,
                          project_path: str | None = None) -> str | dict:
        """Search the knowledge graph using BFS or DFS. Returns relevant nodes and edges as text context.

        `question`: câu hỏi hoặc từ khoá. `mode`: bfs = ngữ cảnh rộng, dfs = lần theo một nhánh.
        `depth` 1–6 — bỏ trống thì 3 khi có `.nexgraph/graph.json` (như bản gốc), 2 khi chưa có
        (như NexGraph trước đây). `token_budget`: ngân sách token đầu ra, bỏ trống thì 2000.
        `context_filter`: lọc ngữ cảnh cạnh, ví dụ ["call", "field"]. `demote_docs`: xếp hạng mã
        nguồn trên tài liệu. `budget`: tên cũ của `token_budget`, vẫn nhận.
        """
        def work() -> str | dict:
            effective_budget = budget if budget is not None else (2000 if token_budget is None else token_budget)
            text = rt.vendor_text("query_graph", {
                "question": question, "mode": mode,
                "depth": 3 if depth is None else depth,
                "token_budget": effective_budget,
                "context_filter": context_filter, "demote_docs": demote_docs,
            }, project_path)
            if text is not None:
                touch_query_stamp(rt.data_dir, rt.project_id())  # hook-guard thôi nhắc trong 30 phút
                return text

            def body(s: GraphStore) -> dict:
                try:
                    out = rt.ask_graph_fn(s, question, max(1, min(2 if depth is None else depth, 6)),
                                          max(1, min(effective_budget, 100_000)), mode)
                except ValueError as exc:
                    raise ToolError(str(exc)) from exc
                touch_query_stamp(rt.data_dir, s.project_id())  # hook-guard thôi nhắc trong 30 phút
                return out

            return rt.run_sync("query_graph", body)

        return await offload("query_graph", work)

    @mcp.tool(annotations=READ_ONLY)
    async def get_section(label: str | None = None, node_id: str | None = None, id: str | None = None,
                          max_chars: int = 8000, project_path: str | None = None) -> str | dict:
        """Return the text of a Markdown section (a heading node, with its subsections) or a whole
        Markdown page, read from the source file. Use it instead of opening the .md file after
        query_graph or get_node lands on a heading.

        `label`: nhãn heading, id nút, hoặc 'path/file.md::Heading' khi nhiều tệp trùng heading;
        `node_id`/`id` là tên thay thế. `max_chars`: trần ký tự trả về (mặc định 8000).
        Chưa có `.nexgraph/graph.json` → JSON của NexGraph (đã che secret, có cờ stale).
        """
        raw = label or node_id or id

        def work() -> str | dict:
            text = rt.vendor_text("get_section", {"label": raw, "max_chars": max_chars}, project_path)
            if text is not None:
                return text
            if not raw:
                raise ToolError("Cần label hoặc node_id")
            node: str = raw
            return rt.run_sync("get_section", lambda s: section_json(
                s, rt.root, node, source=SourcePolicy(rt.root, s.last_exclude()), sources_dir=rt.src(s)))

        return await offload("get_section", work)


def register_query_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    _register_search_and_context(mcp, rt)
    _register_query_and_section(mcp, rt)
