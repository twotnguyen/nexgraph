# Copyright 2026 Safi Shamsi and the Graphify contributors (original tool handlers in graphify/serve.py)
# Copyright 2026 Nguyễn Ngọc Tình, Nguyễn Hoàng Tùng, Võ Thành Đông (NexGraph modifications)
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
#
# Notice of modification (Apache-2.0 §4(b)):
# This file contains code adapted from Graphify (`graphify/serve.py`, v0.9.120,
# Apache-2.0; see `engine/third_party/graphify/NOTICE` and `NOTICE`), modified by
# the NexGraph authors to add thread-safe lazy caching, source-policy filtering,
# output rebranding, and integration with the NexGraph MCP server.

"""Lớp ``graphify_view``: nạp lười đồ thị ``.nexgraph/graph.json`` và gọi thẳng hàm vendor.

ADR 0025 mục 2: 11 tool trùng tên trong MCP ``nexgraph`` phải chạy **đúng như bản gốc**
— cùng đầu vào, cùng tham số, cùng văn bản đầu ra (sau khi đổi tên hiển thị). Vì vậy
mỗi thân hàm ở đây là bản chép 1:1 của ``_tool_*`` trong ``graphify/serve.py``
(dòng 3143–3403), gọi đúng các helper module-level của vendor; không viết lại thuật toán.

Đồ thị networkx nạp lười bằng chính ``graphify.serve._load_graph`` (kèm dựng
``communities`` như ``serve()`` làm), cache theo ``(đường dẫn, mtime_ns, size)``,
nhả sau :data:`IDLE_TTL_SECONDS` giây không dùng, có khoá luồng.

Phần NexGraph thêm (bằng chứng tệp:dòng, độ mới, vùng ảnh hưởng…) không nằm ở đây.
"""

from __future__ import annotations

import threading
import time
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

from nexgraph_engine.core.text.rebrand import replace_phrases

if TYPE_CHECKING:  # pragma: no cover - chỉ để gợi ý kiểu, không nạp networkx khi khởi động
    import networkx as nx

OUT_DIR_NAME = ".nexgraph"
GRAPH_JSON_NAME = "graph.json"
IDLE_TTL_SECONDS = 600.0

#: Khoá vendor tự ghi vào ``G.graph`` để cache chỉ mục; view đã lọc phải có dict riêng, sạch các
#: khoá này, kẻo tái dùng chỉ mục tính trên đồ thị chưa lọc.
_VENDOR_CACHE_KEYS = frozenset({"_trigram_index", "_idf_cache", "_traversal_view"})

def rebrand_text(text: str) -> str:
    """Đổi **chỉ các cụm mẫu cố định** của vendor sang tên NexGraph (ADR 0025 mục 3).

    Không thay id, nhãn, đường dẫn tệp hay nội dung mã/tài liệu của người dùng, kể cả khi
    chúng chứa chữ "graphify" — dữ liệu phải trùng byte với bản gốc (QA #69 finding 1).
    """
    return replace_phrases(text)[0]


class VendorToolError(Exception):
    """Lỗi tool do vendor phát ra (``graphify.serve.ToolError``) — server đổi thành lỗi tool MCP."""


@dataclass
class LoadedGraph:
    """Đồ thị vendor đã nạp cho một ``graph.json``, kèm cộng đồng dựng từ thuộc tính nút."""

    G: nx.Graph
    communities: dict[int, list[str]]
    graph_path: Path
    root: Path
    dropped_nodes: int = 0  # số nút bị chính sách nguồn loại khỏi view này
    #: ``json`` = đọc tệp xuất; ``sqlite`` = dựng tương đương từ SQLite khi JSON cũ/mất (F2).
    source: str = "json"


def graph_json_path(project: Path, *, out_dir: Path | None = None) -> Path:
    """Vị trí NexGraph lưu `graph.json` kiểu vendor (`<out_dir>/graph.json` cho `app_dir`, mặc định `<project>/.nexgraph/graph.json`)."""
    return (Path(out_dir) / GRAPH_JSON_NAME) if out_dir is not None else (Path(project) / OUT_DIR_NAME / GRAPH_JSON_NAME)


def loaded_graph_from_store(store: Any, project_root: Path, graph_path: Path, *, compute_drop: Any = None) -> LoadedGraph | None:
    """F2: dựng ``LoadedGraph`` tương đương Graphify **từ SQLite** khi ``graph.json`` cũ hoặc mất.

    Cùng hệ ID ``id_graphify`` và cùng thuộc tính nút/cạnh mà bản xuất JSON dùng, nên 8 tool
    ``vendor_text`` giữ nguyên định dạng phản hồi mà vẫn thấy dữ liệu vừa refresh.
    """
    from nexgraph_engine.analysis.bridge.to_nx import Scope, build_nx

    bg = build_nx(store, Scope(), id_mode="graphify")
    if bg.G.number_of_nodes() == 0:
        return None
    for _, data in bg.G.nodes(data=True):
        data["community_name"] = bg.labels.get(data.get("community"))
        if data.get("kind") == "document":
            # Graphify phân biệt heading/page; SQLite gộp cả hai thành `document`. Nút trang có nhãn
            # trùng tên tệp; heading còn lại — đủ để `get_section` đọc đúng đoạn Markdown trên đĩa.
            source = str(data.get("source_file") or "")
            name = source.rsplit("/", 1)[-1]
            data["node_kind"] = "page" if str(data.get("label") or "") in (name, source) else "heading"
    run = store.last_completed_run()
    if run and run[1]:
        bg.G.graph["_built_at_commit"] = run[1]
    drop = set(compute_drop(bg.G)) if compute_drop is not None else set()
    # Vendor `_read_graph` luôn nạp graph.json thành đồ thị có hướng (cạnh giữ đúng source→target
    # đã xuất) rồi mới gọi các tool; `build_nx` trả nx.Graph vô hướng nên `get_neighbors` sẽ lỗi
    # `successors`. Dựng lại đúng dạng có hướng đó trên cùng cạnh/thuộc tính để 8 tool tương đương.
    import networkx as nx

    allowed = set(bg.G.nodes) - drop
    G = nx.DiGraph()
    G.graph.update({k: v for k, v in bg.G.graph.items() if k not in _VENDOR_CACHE_KEYS})
    G.graph.setdefault("_logical_directed", False)
    for node_id, data in bg.G.nodes(data=True):
        if node_id in allowed:
            G.add_node(node_id, **dict(data))
    for u, v, data in bg.G.edges(data=True):
        src = data.get("_src", u)
        tgt = data.get("_tgt", v)
        if src in allowed and tgt in allowed:
            G.add_edge(src, tgt, **dict(data))
    communities = bg.communities
    if drop:
        communities = {cid: [node for node in members if node in allowed]
                       for cid, members in bg.communities.items()}
        communities = {cid: members for cid, members in communities.items() if members}
    return LoadedGraph(
        G=G, communities=communities, graph_path=Path(graph_path), root=Path(project_root).resolve(),
        dropped_nodes=len(drop), source="sqlite",
    )


class GraphView:
    """Nạp lười + cache + nhả đồ thị của **một** tệp ``graph.json``; an toàn luồng."""

    def __init__(self, graph_path: Path, *, project_root: Path | None = None, idle_ttl: float = IDLE_TTL_SECONDS,
                 clock: Any = time.monotonic) -> None:
        self.graph_path = Path(graph_path)
        self.root = Path(project_root).resolve() if project_root is not None else self.graph_path.parent.parent
        self._idle_ttl = float(idle_ttl)
        self._clock = clock
        self._lock = threading.RLock()
        self._entry: LoadedGraph | None = None
        self._key: tuple[int, int] | None = None
        self._last_used = 0.0
        self._timer: threading.Timer | None = None
        # View đã lọc theo chính sách nguồn: chỉ giữ bản gần nhất, khoá theo (graph, chính sách).
        self._filtered_entry: LoadedGraph | None = None
        self._filtered_key: tuple | None = None
        self._filtered_source_key: tuple[int, int] | None = None
        self.loads = 0  # số lần nạp thật (test dùng)

    # -- trạng thái ---------------------------------------------------------
    @property
    def is_loaded(self) -> bool:
        with self._lock:
            return self._entry is not None

    def release(self) -> None:
        """Nhả đồ thị ngay (test và khi tắt server)."""
        with self._lock:
            self._entry = None
            self._key = None
            self._filtered_entry = None
            self._filtered_key = None
            self._filtered_source_key = None
            timer, self._timer = self._timer, None
        if timer is not None:
            timer.cancel()

    # -- nạp ---------------------------------------------------------------
    def get(self) -> LoadedGraph | None:
        """Đồ thị đã nạp, hoặc ``None`` khi chưa có ``graph.json`` (R-N3: rơi về NexGraph)."""
        if self.graph_path.is_symlink() or (self.graph_path.parent.name == OUT_DIR_NAME
                                            and self.graph_path.parent.is_symlink()):
            self.release()
            return None
        try:
            stat = self.graph_path.stat()
        except OSError:
            self.release()
            return None
        key = (stat.st_mtime_ns, stat.st_size)
        with self._lock:
            now = self._clock()
            if self._entry is not None and self._key == key:
                if now - self._last_used <= self._idle_ttl:
                    self._last_used = now
                    return self._entry
                self._drop_locked()  # quá hạn rảnh → nhả rồi nạp lại
            entry = self._load_locked()
            if entry is None:
                return None
            self._entry, self._key, self._last_used = entry, key, now
            self._arm_timer_locked()
            return entry

    def _drop_locked(self) -> None:
        self._entry = None
        self._key = None
        self._filtered_entry = None
        self._filtered_key = None
        self._filtered_source_key = None

    def _load_locked(self) -> LoadedGraph | None:
        """Nạp bằng đúng hàm vendor; lỗi tệp hỏng/thiếu → coi như chưa có đồ thị."""
        from nexgraph_engine.adapters.graphify.serve import serve as vendor_serve

        try:
            G = vendor_serve._load_graph(str(self.graph_path))
        except (SystemExit, OSError, ValueError):
            # _load_graph gọi sys.exit(1) khi tệp hỏng/thiếu: MCP không được chết theo.
            self._drop_locked()
            return None
        with suppress(Exception):  # pragma: no cover - chỉ mục là tối ưu, không phải điều kiện đúng
            vendor_serve._get_trigram_index(G)  # vendor làm nóng chỉ mục ngay sau khi nạp
        self.loads += 1
        resolved = self.graph_path.resolve()
        return LoadedGraph(G=G, communities=vendor_serve._communities_from_graph(G),
                           graph_path=resolved, root=self.root)

    # -- chính sách nguồn ---------------------------------------------------
    def policy_view(self, fingerprint: tuple, compute_drop: Any) -> LoadedGraph | None:
        """Bản xem đã bỏ nút bị chính sách nguồn loại, cache theo ``(graph, fingerprint)``.

        ``compute_drop(G)`` trả tập id nút cần bỏ; chỉ gọi khi chính sách hoặc tệp đồ thị đổi.
        Không bỏ nút nào → trả nguyên bản gốc (không tốn thêm bộ nhớ).
        """
        base = self.get()
        if base is None:
            return None
        with self._lock:
            source_key = self._key
            if (self._filtered_entry is not None and self._filtered_key == fingerprint
                    and self._filtered_source_key == source_key):
                return self._filtered_entry
        drop = compute_drop(base.G)
        with self._lock:
            if (self._filtered_entry is not None and self._filtered_key == fingerprint
                    and self._filtered_source_key == source_key):
                return self._filtered_entry
            if not drop:
                entry = base
            else:
                import networkx as nx

                from nexgraph_engine.adapters.graphify.serve import serve as vendor_serve

                view = nx.subgraph_view(base.G, filter_node=lambda node: node not in drop)
                # Cache của vendor (`_trigram_index`, `_idf_cache`, `_traversal_view`) nằm trong
                # `G.graph` dùng chung với đồ thị gốc; tách ra để không tái dùng chỉ mục đã tính
                # trên đồ thị CHƯA lọc (sẽ trả về nút đã bị bỏ).
                view.graph = {k: v for k, v in base.G.graph.items() if k not in _VENDOR_CACHE_KEYS}
                entry = LoadedGraph(G=view, communities=vendor_serve._communities_from_graph(view),
                                    graph_path=base.graph_path, root=base.root,
                                    dropped_nodes=len(drop))
            if self._key != source_key:  # đồ thị vừa được nạp lại trong lúc lọc: không cache bản cũ
                return entry
            self._filtered_entry = entry
            self._filtered_key = fingerprint
            self._filtered_source_key = source_key
            return entry

    # -- nhả sau khi rảnh ---------------------------------------------------
    def _arm_timer_locked(self) -> None:
        if self._timer is not None:
            return
        # Chỉ một hẹn giờ sống tại một thời điểm; khi bắn nó tự hẹn lại nếu còn được dùng.
        timer = threading.Timer(self._idle_ttl, self._expire)
        timer.daemon = True
        self._timer = timer
        timer.start()

    def _expire(self) -> None:
        with self._lock:
            self._timer = None
            if self._entry is None:
                return
            idle = self._clock() - self._last_used
            if idle >= self._idle_ttl:
                self._drop_locked()
                return
            delay = max(0.001, self._idle_ttl - idle)
            timer = threading.Timer(delay, self._expire)
            timer.daemon = True
            self._timer = timer
        timer.start()


_VIEWS: dict[Path, GraphView] = {}
_VIEWS_LOCK = threading.Lock()


def view_for(project: Path, *, out_dir: Path | None = None) -> GraphView:
    """``GraphView`` dùng chung cho một dự án (cache theo đường dẫn ``graph.json`` đã resolve)."""
    project_root = Path(project).resolve()
    path = graph_json_path(project_root, out_dir=out_dir).resolve()
    with _VIEWS_LOCK:
        view = _VIEWS.get(path)
        if view is None:
            view = GraphView(path, project_root=project_root)
            _VIEWS[path] = view
        return view


def clear_views() -> None:
    """Nhả mọi đồ thị đã cache (test, hoặc khi engine đổi dự án)."""
    with _VIEWS_LOCK:
        views = list(_VIEWS.values())
        _VIEWS.clear()
    for view in views:
        view.release()


# ── 8 tool đồ thị: thân hàm chép 1:1 từ graphify/serve.py ────────────────────


def tool_query_graph(view: LoadedGraph, arguments: dict) -> str:
    """graphify/serve.py:3143–3175 ``_tool_query_graph``."""
    import time as _time

    from nexgraph_engine.adapters.graphify.serve import querylog
    from nexgraph_engine.adapters.graphify.serve import _query_graph_text

    question = arguments["question"]
    mode = arguments.get("mode", "bfs")
    depth = min(int(arguments.get("depth", 3)), 6)
    budget = int(arguments.get("token_budget", 2000))
    context_filter = arguments.get("context_filter")
    demote_docs = arguments.get("demote_docs", True)
    if isinstance(demote_docs, str):
        demote_docs = demote_docs.lower() not in ("false", "0", "no")
    _t0 = _time.perf_counter()
    result = _query_graph_text(
        view.G,
        question,
        mode=mode,
        depth=depth,
        token_budget=budget,
        context_filters=context_filter,
        graph_path=str(view.graph_path),
        demote_docs=demote_docs,
    )
    querylog.log_query(
        kind="mcp_query",
        question=question,
        corpus=str(view.graph_path),
        result=result,
        mode=mode,
        depth=depth,
        token_budget=budget,
        duration_ms=(_time.perf_counter() - _t0) * 1000,
    )
    return result


def tool_get_node(view: LoadedGraph, arguments: dict) -> str:
    """graphify/serve.py:3177–3212 ``_tool_get_node``."""
    import json

    from nexgraph_engine.adapters.graphify.security import sanitize_label
    from nexgraph_engine.adapters.graphify.serve import is_section_node as _is_section_node
    from nexgraph_engine.adapters.graphify.serve import _CONTROL_CHAR_RE, _node_arg, _resolve_single_node

    G = view.G
    raw = _node_arg(arguments)
    if not raw:
        return "Provide a node label or id (accepted keys: label, node_id, id)."
    label = raw
    nid, err = _resolve_single_node(G, label)
    if err or nid is None:
        return err or f"Node '{label}' not found."
    d = G.nodes[nid]
    attrs = d.get("attributes")
    attrs_line = []
    if isinstance(attrs, dict) and attrs:
        raw_attrs = json.dumps(attrs, sort_keys=True)
        if len(raw_attrs) > 1000:
            raw_attrs = raw_attrs[:997] + "..."
        attrs_line = [f"  Attributes: {_CONTROL_CHAR_RE.sub('', raw_attrs)}"]
    # Sanitise every LLM-derived field before concatenation (F-010).
    return "\n".join([
        f"Node: {sanitize_label(d.get('label', nid))}",
        f"  ID: {sanitize_label(nid)}",
        f"  Source: {sanitize_label(str(d.get('source_file', '')))} {sanitize_label(str(d.get('source_location', '')))}",
        # A C/C++/ObjC symbol declared in a header and defined in the sibling
        # impl file is ONE node keyed to the header, so Source alone points at
        # the declaration. Name where it is implemented too, when known.
        *([f"  Defined in: {sanitize_label(str(d.get('definition_file', '')))} "
           f"{sanitize_label(str(d.get('definition_location', '')))}"]
          if d.get("definition_file") else []),
        *(["  Section: get_section returns this Markdown section's text"]
          if _is_section_node(d) else []),
        f"  Type: {sanitize_label(str(d.get('file_type', '')))}",
        f"  Community: {sanitize_label(str(d.get('community_name') or d.get('community', '')))}",
        f"  Degree: {G.degree(nid)}",
        *attrs_line,
    ])


def tool_get_section(view: LoadedGraph, arguments: dict) -> str:
    """graphify/serve.py:3214–3234 ``_tool_get_section``.

    Khác đúng một chỗ: gốc đọc là **gốc dự án** (``view.root``) thay cho
    ``section_root(Path(active_graph_path))`` — với ``graph.json`` trong
    ``graphify-out/`` thì ``section_root`` trả về gốc dự án, còn ``.nexgraph/``
    không khớp mẫu ``graphify-out`` nên helper đó sẽ trả về chính ``.nexgraph/``.
    """
    from nexgraph_engine.adapters.graphify.security import sanitize_label
    from nexgraph_engine.adapters.graphify.serve import (
        DEFAULT_MAX_CHARS,
        format_section,
        read_section,
        resolve_section_query,
    )
    from nexgraph_engine.adapters.graphify.serve import _node_arg

    G = view.G
    raw = _node_arg(arguments)
    if not raw:
        return "Provide a node label or id (accepted keys: label, node_id, id)."
    nid, err = resolve_section_query(G, raw)
    if nid is None:
        return err
    d = G.nodes[nid]
    max_chars = max(1, int(arguments.get("max_chars", DEFAULT_MAX_CHARS)))
    section, reason = read_section(d, view.root, max_chars)
    if section is None:
        return sanitize_label(reason)
    return format_section(section, sanitize_label(d.get("label", nid)))


def tool_get_neighbors(view: LoadedGraph, arguments: dict) -> str:
    """graphify/serve.py:3236–3250 ``_tool_get_neighbors``."""
    from nexgraph_engine.adapters.graphify.security import sanitize_label
    from nexgraph_engine.adapters.graphify.serve import _cut_lines_to_budget, _neighbor_lines, _node_arg, _resolve_single_node

    G = view.G
    raw = _node_arg(arguments)
    if not raw:
        return "Provide a node label or id (accepted keys: label, node_id, id)."
    label = raw
    rel_filter = (arguments.get("relation_filter") or "").lower()
    nid, err = _resolve_single_node(G, label)
    if err or nid is None:
        return err or f"Node '{label}' not found."
    lines = [f"Neighbors of {sanitize_label(G.nodes[nid].get('label', nid))}:"]
    lines.extend(_neighbor_lines(G, nid, rel_filter))
    budget = int(arguments.get("token_budget", 2000))
    return _cut_lines_to_budget(
        lines, budget, "Narrow with relation_filter or use get_node for a specific symbol"
    )


def tool_get_community(view: LoadedGraph, arguments: dict) -> str:
    """graphify/serve.py:3252–3269 ``_tool_get_community``."""
    from nexgraph_engine.adapters.graphify.security import sanitize_label
    from nexgraph_engine.adapters.graphify.serve import _community_header, _cut_lines_to_budget

    G = view.G
    cid = int(arguments["community_id"])
    nodes = view.communities.get(cid, [])
    if not nodes:
        return f"Community {cid} not found."
    header = _community_header(cid, G.nodes[nodes[0]].get("community_name"))
    lines = [f"{header} ({len(nodes)} nodes):"]
    for n in nodes:
        d = G.nodes[n]
        # Sanitise label and source_file (F-010).
        lines.append(
            f"  {sanitize_label(d.get('label', n))} "
            f"[{sanitize_label(str(d.get('source_file', '')))}]"
        )
    budget = int(arguments.get("token_budget", 2000))
    return _cut_lines_to_budget(
        lines, budget, "Raise token_budget or use get_node for specific members"
    )


def tool_god_nodes(view: LoadedGraph, arguments: dict) -> str:
    """graphify/serve.py:3271–3280 ``_tool_god_nodes``."""
    from nexgraph_engine.adapters.graphify.analysis import god_nodes as _god_nodes
    from nexgraph_engine.adapters.graphify.security import sanitize_label

    _pct = arguments.get("exclude_hubs_percentile")
    nodes = _god_nodes(
        view.G, top_n=int(arguments.get("top_n", 10)),
        exclude_hubs_percentile=float(_pct) if _pct is not None else None,
    )
    lines = ["God nodes (most connected):"]
    lines += [f"  {i}. {sanitize_label(n['label'])} - {n['degree']} edges" for i, n in enumerate(nodes, 1)]
    return "\n".join(lines)


def _build_commit_line(view: LoadedGraph) -> str:
    """graphify/serve.py:3295–3315 ``_build_commit_line`` (closure của ``_build_server``).

    HEAD đọc từ thư mục chứa ``graph.json`` như bản gốc; với ``.nexgraph/`` thì
    thường không có ``.git`` nên chỉ in dòng "Built at commit".
    """
    G = view.G
    commit = getattr(G, "graph", {}).get("_built_at_commit")
    if not commit:
        return ""
    from nexgraph_engine.adapters.graphify.export import _git_head

    head = _git_head(view.graph_path.parent)
    if not head:
        return f"Built at commit: {commit}\n"
    if head == commit:
        return f"Built at commit: {commit} (matches HEAD)\n"
    return (
        f"Built at commit: {commit}\n"
        f"HEAD is {head[:7]}, graph built at {commit[:7]}: graph may be stale\n"
    )


def tool_graph_stats(view: LoadedGraph, _arguments: dict) -> str:
    """graphify/serve.py:3282–3293 ``_tool_graph_stats``."""
    G = view.G
    confs = [d.get("confidence", "EXTRACTED") for _, _, d in G.edges(data=True)]
    total = len(confs) or 1
    return (
        f"Nodes: {G.number_of_nodes()}\n"
        f"Edges: {G.number_of_edges()}\n"
        f"Communities: {len(view.communities)}\n"
        f"EXTRACTED: {round(confs.count('EXTRACTED')/total*100)}%\n"
        f"INFERRED: {round(confs.count('INFERRED')/total*100)}%\n"
        f"AMBIGUOUS: {round(confs.count('AMBIGUOUS')/total*100)}%\n"
        f"{_build_commit_line(view)}"
    )


def tool_shortest_path(view: LoadedGraph, arguments: dict) -> str:
    """graphify/serve.py:3317–3318 ``_tool_shortest_path``."""
    from nexgraph_engine.adapters.graphify.serve import _shortest_path_text

    return _shortest_path_text(view.G, arguments)


# H-03: 3 tool PR (`list_prs`, `get_pr_impact`, `triage_prs`) đã chuyển hẳn sang `analysis/prs/`
# cho cả hai đường lập chỉ mục (`cwd=root`, khoá `repo` khớp remote dự án, chèn `--` trước tham số).
HANDLERS = {
    "query_graph": tool_query_graph,
    "get_node": tool_get_node,
    "get_section": tool_get_section,
    "get_neighbors": tool_get_neighbors,
    "get_community": tool_get_community,
    "god_nodes": tool_god_nodes,
    "graph_stats": tool_graph_stats,
    "shortest_path": tool_shortest_path,
}
