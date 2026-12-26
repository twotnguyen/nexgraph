"""Nhóm tool MCP truy vấn, tìm kiếm, gói ngữ cảnh và mega-tool `nexgraph_explore`."""
from __future__ import annotations

from contextlib import closing
import logging
from pathlib import Path
import sqlite3
from typing import Any, Literal

from mcp.server.fastmcp import FastMCP
from mcp.server.fastmcp.exceptions import ToolError

from nexgraph_engine.analysis.query.affected import RELATION_ALIAS_MAP
from nexgraph_engine.analysis.query.context import build_context
from nexgraph_engine.analysis.query.contracts import node_json, search_json
from nexgraph_engine.analysis.query.ast_search import ast_search as ast_search_query
from nexgraph_engine.analysis.query.explore import DEFAULT_BUDGET_TOKENS, explore
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.section import section_json
from nexgraph_engine.analysis.query.topo import TopoGoal, TopoOrder, TopoScope, topo_json
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.analysis.semantic_search.catalog import DEFAULT_MODEL
from nexgraph_engine.analysis.semantic_search.index import inspect_chunks, vectors_db_path
from nexgraph_engine.analysis.semantic_search.search import SemanticSearchUnavailable, paginated_search
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.schema.db import open_app_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.indexing.docs.holders import section_contributions
from nexgraph_engine.interfaces.batch_query import (
    execute_batch_query_with_store,
    validate_batch_request,
)
from nexgraph_engine.interfaces.hook_guard import touch_query_stamp
from nexgraph_engine.interfaces.mcp.markdown_format import format_explore_markdown
from nexgraph_engine.interfaces.mcp.runtime import READ_ONLY, McpRuntime, offload
from nexgraph_engine.interfaces.mcp.tool_search import search_registered_tools
from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.search import search as fts_search

_logger = logging.getLogger(__name__)


def _edge_matches_context_filter(edge: dict, filters: list[str]) -> bool:
    etype_str = str(edge.get("type") or "")
    subtype = str(edge.get("subtype") or "").lower()
    try:
        etype: EdgeType | None = EdgeType(etype_str)
    except ValueError:
        etype = None
    for raw in filters:
        tok = raw.strip().lower()
        if not tok:
            continue
        mapped = RELATION_ALIAS_MAP.get(tok)
        if mapped and etype in mapped:
            return True
        if etype_str.lower() == tok or tok in subtype:
            return True
        if tok == "field" and (etype in (EdgeType.REFERENCES, EdgeType.USES_TYPE) or "field" in subtype or "member" in subtype):
            return True
    return False


def apply_query_graph_filters(
    store: GraphStore,
    out: dict,
    *,
    question: str,
    context_filter: list[str] | None,
    demote_docs: bool,
    source: SourcePolicy | None = None,
) -> dict:
    """Áp dụng `context_filter` và `demote_docs` lên kết quả nhánh SQLite của `query_graph` (CH-12)."""
    result = dict(out)
    nodes = list(result.get("nodes") or [])
    edges = list(result.get("edges") or [])
    seeds = list(result.get("seeds") or [])

    if context_filter:
        active_filters = [str(f).strip() for f in context_filter if str(f).strip()]
        if active_filters:
            edges = [e for e in edges if _edge_matches_context_filter(e, active_filters)]
            keep_ids = {n["id"] for n in seeds if isinstance(n, dict) and "id" in n}
            for e in edges:
                keep_ids.add(e["source"])
                keep_ids.add(e["target"])
            nodes = [n for n in nodes if n.get("id") in keep_ids]

    if demote_docs:
        nodes = sorted(nodes, key=lambda n: (1 if n.get("kind") == NodeKind.DOCUMENT.value else 0))
        seeds = sorted(seeds, key=lambda n: (1 if n.get("kind") == NodeKind.DOCUMENT.value else 0))
    else:
        # Khi demote_docs=False: không đẩy tài liệu xuống sau và bổ sung nút tài liệu khớp câu hỏi nếu chưa có.
        existing = {n.get("id") for n in nodes}
        doc_hits = fts_search(store.conn, question, kinds={NodeKind.DOCUMENT}, limit=10, any_terms=True)
        extra_docs: list[dict] = []
        for doc_node, _ in doc_hits:
            if doc_node.id in existing:
                continue
            if source is not None and doc_node.file and not source.allows(doc_node.file):
                continue
            extra_docs.append(node_json(doc_node))
            existing.add(doc_node.id)
        if extra_docs:
            nodes = [*extra_docs, *nodes]
            seed_ids = {n.get("id") for n in seeds}
            seeds = [*[d for d in extra_docs[:3] if d["id"] not in seed_ids], *seeds]
            result.pop("suggestion", None)

    result["seeds"] = seeds
    result["nodes"] = nodes
    result["edges"] = edges
    return result


def register_explore_tool(mcp: FastMCP, rt: McpRuntime) -> None:
    """Đăng ký mega-tool `nexgraph_explore` (READ_ONLY) dùng cho cả chế độ đầy đủ lẫn `--compact-tools`."""
    @mcp.tool(annotations=READ_ONLY)
    async def nexgraph_explore(
        query: str,
        session_id: str | None = None,
        budget: int = DEFAULT_BUDGET_TOKENS,
        include_blast_radius: bool = False,
        format: Literal["markdown", "json"] = "markdown",
        mode: Literal["keyword", "semantic", "hybrid", "entity", "topic", "text"] = "keyword",
        ui_anchors: list[dict[str, Any]] | None = None,
        group_by: Literal["flow", "community"] | None = None,
        intent: Literal["study"] | None = None,
        hint_level: int = 1,
        revealed: bool = False,
        cursor: str | None = None,
        snapshot: str | None = None,
        page_size: int | None = None,
        scope: str | None = None,
        kinds: list[str] | None = None,
        hide_utilities: bool = False,
        compact_tree: bool = False,
    ) -> str | dict:
        """Mega-tool khám phá mã nguồn hợp nhất (line anchor `file:line`, `ui_anchors` file/node/flow, FTS5 + RWR, luồng, blast radius).

        Hỗ trợ chế độ `keyword`, `semantic`, `hybrid`, `entity`, `topic`, `text` cùng `group_by` (`flow` | `community`) dùng chung `SourcePolicy`.
        Hỗ trợ phân trang tái lập theo `cursor`, `snapshot`, `page_size`, `scope`, `kinds`, `hide_utilities`, `compact_tree`.
        Khi `intent="study"`, trả hướng dẫn gợi ý từng bước (`hint_level` 1–3) và ẩn đáp án khi `revealed=False`.
        Trả Markdown gọn (mặc định, tiết kiệm ~20–26% token) với thân mã dạng `<dòng>\t<code>` kiểu `Read`,
        hạ kết quả điểm thấp sang con trỏ `file:start-end`, khử trùng lặp trong cùng `session_id`,
        lọc nghiêm ngặt `ui_anchors` qua `SourcePolicy`/`ModelGraph` và tự gắn cảnh báo `⚠️ Graph cũ (stale)` khi mã nguồn đã đổi. Đặt `format="json"` nếu cần JSON.
        """
        def body(s: GraphStore) -> str | dict:
            use_paginated = (
                cursor is not None
                or snapshot is not None
                or page_size is not None
                or scope is not None
                or kinds is not None
                or hide_utilities
                or compact_tree
            )
            if use_paginated:
                try:
                    out = paginated_search(
                        s,
                        rt.root,
                        query,
                        mode=mode,
                        kinds=kinds,
                        scope=scope,
                        page_size=page_size,
                        cursor=cursor,
                        snapshot=snapshot,
                        data_dir=rt.data_dir,
                        project_id=s.project_id() or rt.project_id(),
                        source=SourcePolicy(rt.root, s.last_exclude()),
                        hide_utilities=hide_utilities,
                        compact_tree=compact_tree,
                        sanitize=True,
                    )
                except SemanticSearchUnavailable as exc:
                    raise ToolError(str(exc)) from exc
                touch_query_stamp(rt.data_dir, s.project_id())
                return out
            try:
                out = explore(
                    s,
                    rt.root,
                    query,
                    budget=max(500, min(budget, 20_000)),
                    session_id=session_id,
                    include_blast_radius=include_blast_radius,
                    source=SourcePolicy(rt.root, s.last_exclude()),
                    sources_dir=rt.src(s),
                    out_dir=rt.storage_dir,
                    redact_documents=True,
                    mode=mode,
                    data_dir=rt.data_dir,
                    ui_anchors=ui_anchors,
                    group_by=group_by,
                    intent=intent,
                    hint_level=hint_level,
                    revealed=revealed,
                )
            except ValueError as exc:
                raise ToolError(str(exc)) from exc
            touch_query_stamp(rt.data_dir, s.project_id())
            return format_explore_markdown(out) if format == "markdown" else out

        return await rt.run("nexgraph_explore", body)


def _load_arch_rules_for_rewrite_mcp(
    rt: McpRuntime,
    s: GraphStore,
) -> tuple[dict[str, Any] | list[dict[str, Any]] | None, str | None]:
    if rt.data_dir is None:
        return None, None
    app_db_path = Path(rt.data_dir) / "app.db"
    if not app_db_path.is_file():
        return None, None
    pid = s.project_id() or rt.project_id()
    if not pid:
        return None, None
    try:
        with closing(open_app_db(app_db_path, read_only=True)) as app_conn:
            rec = AppPrefsStore(app_conn).get_arch_rules(pid)
            if rec is None:
                return None, None
            payload = rec.get("payload")
            return (payload if isinstance(payload, dict) else rec), None
    except (sqlite3.Error, ValueError, OSError) as exc:
        _logger.warning("Không đọc được luat_kien_truc từ app.db cho rewrite_preview", exc_info=True)
        return None, type(exc).__name__


def _register_search_and_context(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def search(query: str, kinds: list[str] | None = None, limit: int = 20,
                     mode: Literal["keyword", "semantic", "hybrid"] = "keyword",
                     explain: bool = False) -> list[dict]:
        """Tìm nút (tệp, lớp, hàm, widget...) theo tên/từ khoá hoặc ngữ nghĩa (mode semantic/hybrid khi dự án đã bật). kinds lọc theo NodeKind; `explain=True` kèm giải thích đóng góp RRF và trạng thái vector."""
        return await rt.run("search", lambda s: search_json(
            s, query, kinds, max(1, min(limit, 100)), source=SourcePolicy(rt.root, s.last_exclude()),
            mode=mode, data_dir=rt.data_dir, project_id=rt.project_id(), explain=explain))

    @mcp.tool(annotations=READ_ONLY)
    async def find(query: str, kind: str | None = None, limit: int = 20,
                   mode: Literal["keyword", "semantic", "hybrid"] = "keyword") -> list[dict]:
        """Như search, lọc theo một loại nút (class, function, method, document...) và mode keyword/semantic/hybrid."""
        return await rt.run("find", lambda s: search_json(
            s, query, [kind] if kind else None, max(1, min(limit, 100)),
            source=SourcePolicy(rt.root, s.last_exclude()), mode=mode, data_dir=rt.data_dir, project_id=rt.project_id()))

    @mcp.tool(annotations=READ_ONLY)
    async def get_reading_order(
        order: TopoOrder = "execution",
        limit: int = 100,
        goal: TopoGoal | None = None,
        flow_id: int | None = None,
        scope: TopoScope = "file",
        direction: TopoOrder | None = None,
        exclude_type_only: bool = False,
        exclude_edges: list[Any] | None = None,
    ) -> dict:
        """Thứ tự đọc topo tất định của đồ thị: execution = gốc/entry -> lá, build = ngược lại.

        Hỗ trợ `goal` (`learn` | `debug` | `modify`), `flow_id`, `scope` (`file`|`module`|`symbol`),
        `direction` (`execution`|`build`), `exclude_type_only` và `exclude_edges` (mô phỏng cắt cạnh) để xếp hạng kèm rationale;
        mỗi mục có depth (lớp topo), in_cycle/scc_id cho cụm vòng phụ thuộc; tôn trọng nguồn bị loại.
        """
        def body(s: GraphStore) -> dict:
            try:
                return topo_json(
                    s,
                    order=order,
                    direction=direction,
                    limit=max(1, min(limit, 2000)),
                    scope=scope,
                    source=SourcePolicy(rt.root, s.last_exclude()),
                    root=rt.root,
                    goal=goal,
                    flow_id=flow_id,
                    exclude_type_only=exclude_type_only,
                    exclude_edges=exclude_edges,
                )
            except ValueError as exc:
                raise ToolError(str(exc)) from exc

        return await rt.run("get_reading_order", body)

    @mcp.tool(annotations=READ_ONLY)
    async def ast_search(
        pattern: str = "",
        lang: str | None = None,
        limit: int = 100,
        captures: bool = False,
        context: int = 0,
        exclude_pattern: str | None = None,
        mode: Literal["pattern", "ast", "cst", "rules", "rewrite_preview"] = "ast",
        file: str | None = None,
        line: int | None = None,
        utf16_col: int | None = None,
        byte_offset: int | None = None,
        buffer_version: str | int | None = None,
        rules: str | dict[str, Any] | list[Any] | None = None,
        run_tests: bool = True,
        category: str | None = None,
        action: Literal["rewrite", "rename", "move"] | None = None,
        target: str | None = None,
        replacement: str | None = None,
        new_name: str | None = None,
        move_to: str | None = None,
        rule_set: dict[str, Any] | list[dict[str, Any]] | None = None,
        scope_files: list[str] | None = None,
        expected_revision: str | None = None,
    ) -> dict:
        """Tìm theo cấu trúc AST/CST (`mode='pattern'|'ast'|'cst'`), đánh giá luật AST YAML/JSON (`mode='rules'`),
        hoặc xem trước tái cấu trúc trong RAM không ghi đĩa (`mode='rewrite_preview'`).

        `lang` bỏ trống thì suy từ đuôi tệp; `limit` mặc định 100 (1–1000); hỗ trợ `captures=True`,
        `context` (số dòng xung quanh) và `exclude_pattern`. `mode='cst'` hỗ trợ `file`, `line`, `utf16_col`,
        `byte_offset`, `buffer_version`; `mode='rules'` hỗ trợ `rules`, `run_tests`, `category`;
        `mode='rewrite_preview'` hỗ trợ `action` (`rewrite`|`rename`|`move`), `target`, `replacement`,
        `new_name`, `move_to`, `rule_set`, `scope_files`, `expected_revision`.
        Chỉ đọc, tôn trọng nguồn bị loại khỏi AI.
        """
        def body(s: GraphStore) -> dict:
            effective_rule_set: dict[str, Any] | list[dict[str, Any]] | None = rule_set
            arch_rules_err: str | None = None
            if mode == "rewrite_preview" and effective_rule_set is None:
                effective_rule_set, arch_rules_err = _load_arch_rules_for_rewrite_mcp(rt, s)
            try:
                out = ast_search_query(
                    s,
                    rt.root,
                    pattern,
                    lang=lang,
                    limit=max(1, min(limit, 1000)),
                    source=SourcePolicy(rt.root, s.last_exclude()),
                    captures=captures,
                    context=context,
                    exclude_pattern=exclude_pattern,
                    mode=mode,
                    file=file,
                    line=line,
                    utf16_col=utf16_col,
                    byte_offset=byte_offset,
                    buffer_version=buffer_version,
                    rules=rules,
                    run_tests=run_tests,
                    category=category,
                    action=action,
                    target=target,
                    replacement=replacement,
                    new_name=new_name,
                    move_to=move_to,
                    rule_set=effective_rule_set,
                    scope_files=scope_files,
                    expected_revision=expected_revision,
                )
            except ApiError as exc:
                raise ToolError(exc.message) from exc
            except (ValueError, RuntimeError) as exc:
                raise ToolError(str(exc)) from exc
            if arch_rules_err is not None and isinstance(out.get("rewrite_preview"), dict):
                pv = out["rewrite_preview"]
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
            return out

        return await rt.run("ast_search", body)

    @mcp.tool(annotations=READ_ONLY)
    async def get_context(
        question: str = "",
        budget: int = 4000,
        mode: Literal["keyword", "semantic", "hybrid"] = "keyword",
        sections: str | None = None,
        excerpts: list[dict[str, Any]] | None = None,
        offset: int = 0,
        byte_budget: int | None = None,
        explain: bool = False,
        exclude: list[str] | str | None = None,
        token_budget: int | None = None,
        view: Literal["chunks"] | None = None,
        node_id: str | None = None,
        file: str | None = None,
        limit: int = 100,
    ) -> dict:
        """Gói các nút và đoạn mã liên quan nhất tới câu hỏi, xếp hạng hợp nhất và gọn trong ngân sách token (500–20000). mode semantic/hybrid khi dự án đã bật tìm kiếm ngữ nghĩa.
        Hỗ trợ `sections="excerpts"` hoặc truyền trực tiếp `excerpts` (kèm `offset`, `byte_budget`) để gộp đoạn mã theo `(file, revision)` giữ nguyên `anchors[]` gốc;
        `view="chunks"` (kèm `node_id`/`file`/`limit`) để thanh tra provenance và biên chunk vector;
        và `explain=True`, `exclude`, `token_budget` để phân rã 8 lớp ngân sách ngữ cảnh và mô phỏng loại trừ nguồn."""
        def body(s: GraphStore) -> dict:
            policy = SourcePolicy(rt.root, s.last_exclude())
            pid = s.project_id() or rt.project_id()
            vpath = vectors_db_path(rt.data_dir, pid) if (rt.data_dir is not None and pid) else (rt.graph_db.parent / "__no_vectors__.db")
            want_chunks = view == "chunks" or (
                isinstance(sections, str) and "chunks" in {p.strip().lower() for p in sections.split(",") if p.strip()}
            )
            if view == "chunks" or (want_chunks and not question.strip() and excerpts is None):
                out = inspect_chunks(
                    vpath,
                    s,
                    rt.root,
                    DEFAULT_MODEL,
                    source=policy,
                    node_id=node_id,
                    file=file,
                    limit=max(1, min(int(limit), 500)),
                )
                touch_query_stamp(rt.data_dir, s.project_id())
                return out
            try:
                out = build_context(
                    s,
                    rt.root,
                    question,
                    max(500, min(budget, 20_000)),
                    source=policy,
                    sources_dir=rt.src(s),
                    redact_documents=True,
                    mode=mode,
                    data_dir=rt.data_dir,
                    sections=sections,
                    excerpts=excerpts,
                    offset=offset,
                    byte_budget=byte_budget,
                    explain=explain,
                    exclude=exclude,
                    token_budget=token_budget,
                )
            except ValueError as exc:
                raise ToolError(str(exc)) from exc
            if want_chunks:
                out["chunks"] = inspect_chunks(
                    vpath,
                    s,
                    rt.root,
                    DEFAULT_MODEL,
                    source=policy,
                    node_id=node_id,
                    file=file,
                    limit=max(1, min(int(limit), 500)),
                )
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
                filtered = apply_query_graph_filters(
                    s,
                    out,
                    question=question,
                    context_filter=context_filter,
                    demote_docs=demote_docs,
                    source=SourcePolicy(rt.root, s.last_exclude()),
                )
                touch_query_stamp(rt.data_dir, s.project_id())  # hook-guard thôi nhắc trong 30 phút
                return filtered

            return rt.run_sync("query_graph", body)

        return await offload("query_graph", work)

    @mcp.tool(annotations=READ_ONLY)
    async def get_section(
        label: str | None = None,
        node_id: str | None = None,
        id: str | None = None,
        max_chars: int = 8000,
        project_path: str | None = None,
        include_contributions: bool = False,
    ) -> str | dict:
        """Return the text of a Markdown section (a heading node, with its subsections) or a whole
        Markdown page, read from the source file. Use it instead of opening the .md file after
        query_graph or get_node lands on a heading.

        `label`: nhãn heading, id nút, hoặc 'path/file.md::Heading' khi nhiều tệp trùng heading;
        `node_id`/`id` là tên thay thế. `max_chars`: trần ký tự trả về (mặc định 8000).
        Đặt `include_contributions=True` để bỏ qua `vendor_text` và kèm đóng góp độc quyền/dùng chung & tác động gỡ nguồn (G030 H10).
        Chưa có `.nexgraph/graph.json` → JSON của NexGraph (đã che secret, có cờ stale).
        """
        raw = label or node_id or id

        def work() -> str | dict:
            if not include_contributions:
                text = rt.vendor_text("get_section", {"label": raw, "max_chars": max_chars}, project_path)
                if text is not None:
                    return text
            else:
                rt.check_project_path(project_path)
            if not raw:
                raise ToolError("Cần label hoặc node_id")
            node: str = raw
            clamped_chars = max(1, min(int(max_chars), 200_000))

            def body(s: GraphStore) -> dict:
                policy = SourcePolicy(rt.root, s.last_exclude())
                norm_node = node.replace("\\", "/")
                file_part = norm_node.split("::", 1)[0].removesuffix("#file")
                while file_part.startswith("./"):
                    file_part = file_part[2:]
                if ("/" in file_part or "." in file_part) and not policy.allows(file_part):
                    raise protected_source()
                res = section_json(
                    s, rt.root, norm_node, source=policy,
                    max_chars=clamped_chars, sources_dir=rt.src(s),
                )
                if not include_contributions:
                    return res
                try:
                    contrib = section_contributions(
                        s.conn,
                        res["node"]["id"],
                        root=rt.root,
                        sources_dir=rt.src(s),
                        policy=policy,
                    )
                except PermissionError as exc:
                    raise protected_source() from exc
                except KeyError as exc:
                    raise ToolError(f"Không tìm thấy đóng góp cho nút {res['node']['id']}") from exc
                res["contributions"] = contrib
                return ModelGraph(s, rt.root, source=policy).filter(res)

            return rt.run_sync("get_section", body)

        return await offload("get_section", work)


def _register_batch_query(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def batch_query(
        steps: list[dict[str, Any]],
        token_budget: int | None = None,
        byte_budget: int | None = None,
        max_steps: int | None = None,
        compact: bool = False,
    ) -> dict:
        """Truy vấn gộp chỉ đọc tối đa 10 bước trong phạm vi 1 dự án (`READ_ONLY`, cấm gọi lồng `batch_query`).

        Whitelist 9 công cụ đọc: `search`, `get_node`, `get_neighbors`, `get_impact`, `trace_flow`,
        `list_routes`, `list_screens`, `get_architecture`, `recall`. Hỗ trợ `depends_on`/`ref_field`,
        ngân sách `token_budget`/`byte_budget` fail-closed và lọc qua `SourcePolicy`/`ModelGraph`."""
        req: dict[str, Any] = {"steps": steps, "compact": compact}
        if token_budget is not None:
            req["token_budget"] = token_budget
        if byte_budget is not None:
            req["byte_budget"] = byte_budget
        if max_steps is not None:
            req["max_steps"] = max_steps

        def work() -> dict:
            try:
                validate_batch_request(req)
            except ApiError as exc:
                raise ToolError(exc.message) from exc

            def body(s: GraphStore) -> dict:
                out = execute_batch_query_with_store(
                    s,
                    rt.root,
                    req,
                    graph_db=rt.graph_db,
                    data_dir=rt.data_dir,
                    audience="model",
                )
                touch_query_stamp(rt.data_dir, s.project_id())
                return out

            return rt.run_sync("batch_query", body)

        return await offload("batch_query", work)


def _register_search_tools(mcp: FastMCP) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def search_tools(
        query: str = "",
        limit: int = 8,
        read_only_only: bool = True,
        include_schema: bool = False,
        exclude_tools: list[str] | None = None,
    ) -> dict[str, Any]:
        """Tìm kiếm và khám phá dần công cụ MCP khả dụng trong phiên hiện hành (chỉ đọc, `G041` / `J09`).

        Mặc định bật `read_only_only=True` để không lộ công cụ ghi (`remember`) hay bí danh của nó ở chế độ
        chỉ đọc (`ask`/`plan`/`nexgraph_reader`). Không lộ `list_repositories` ngoài `--global` và loại bỏ toàn bộ
        bí danh của công cụ bị chặn. Đặt `include_schema=True` để lấy `inputSchema` theo nhu cầu.
        """
        registered = list(mcp._tool_manager.list_tools())
        return search_registered_tools(
            registered,
            query=query,
            limit=limit,
            read_only_only=read_only_only,
            include_schema=include_schema,
            exclude_tools=exclude_tools,
        )


def register_query_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    register_explore_tool(mcp, rt)
    _register_search_and_context(mcp, rt)
    _register_query_and_section(mcp, rt)
    _register_batch_query(mcp, rt)
    _register_search_tools(mcp)
