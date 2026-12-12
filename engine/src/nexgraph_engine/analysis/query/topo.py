"""Thứ tự đọc topo 2 chiều (execution/build) trên đồ thị SQLite hiện hữu.

Thuật toán: Tarjan SCC lặp (không đệ quy — tránh recursion limit trên đồ thị lớn),
ngưng tụ SCC thành DAG rồi sắp xếp topo theo kiểu Kahn. Mọi điểm không tất định đều
được phá vỡ theo khóa `(label, id)` đã sắp xếp nên đầu ra ổn định theo từng byte.

Chiều cạnh phụ thuộc: cạnh `u -> v` nghĩa là `u` phụ thuộc `v` (import/gọi/kế thừa).
`execution` đi từ gốc/entry xuống lá theo chiều cạnh (u trước v); `build` là bản đảo
ngược của `execution` (lá/nền tảng trước, gốc sau). `depth` là lớp topo trong DAG đã
ngưng tụ theo chiều execution (gốc = 0), không đổi theo chiều hiển thị.
"""
from __future__ import annotations

import heapq
from typing import Literal

from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.indexing.index.discovery import is_test_path
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Node

TopoOrder = Literal["execution", "build"]
TopoScope = Literal["file", "symbol"]

# Loại nút ký hiệu (fallback của scope=file và scope=symbol tường minh).
_SYMBOL_KINDS = frozenset({
    NodeKind.CLASS, NodeKind.MIXIN, NodeKind.ENUM, NodeKind.EXTENSION, NodeKind.FUNCTION,
    NodeKind.METHOD, NodeKind.TEST, NodeKind.WIDGET, NodeKind.SCREEN, NodeKind.ROUTE,
    NodeKind.TYPE, NodeKind.VARIABLE, NodeKind.TABLE, NodeKind.RESOURCE, NodeKind.CONFIG_KEY,
})
# Cạnh phụ thuộc dùng để sắp xếp: import/gọi/kế thừa/cài đặt/phụ thuộc khai báo.
# Không dùng CONTAINS/DEFINES (cấu trúc chứa-xuống-ký-hiệu làm nhiễu thứ tự đọc).
_DEPENDENCY_TYPES = ("IMPORTS", "CALLS", "INHERITS", "IMPLEMENTS", "DEPENDS_ON")


def _key(node: Node) -> tuple[str, str]:
    return (node.label, node.id)


def _tarjan_scc(order: list[str], succ: dict[str, list[str]]) -> list[list[str]]:
    """SCC bằng thuật toán Tarjan lặp; `order` quyết định thứ tự duyệt tất định."""
    index: dict[str, int] = {}
    low: dict[str, int] = {}
    on_stack: set[str] = set()
    stack: list[str] = []
    result: list[list[str]] = []
    counter = 0
    for root in order:
        if root in index:
            continue
        work: list[tuple[str, int]] = [(root, 0)]
        while work:
            node, i = work[-1]
            descending = False
            neighbors = succ.get(node, [])
            if i == 0:
                index[node] = low[node] = counter
                counter += 1
                stack.append(node)
                on_stack.add(node)
            while i < len(neighbors):
                nxt = neighbors[i]
                i += 1
                if nxt not in index:
                    work[-1] = (node, i)
                    work.append((nxt, 0))
                    descending = True
                    break
                if nxt in on_stack:
                    low[node] = min(low[node], index[nxt])
            if descending:
                continue
            if low[node] == index[node]:
                comp: list[str] = []
                while True:
                    member = stack.pop()
                    on_stack.discard(member)
                    comp.append(member)
                    if member == node:
                        break
                result.append(comp)
            work.pop()
            if work:
                parent = work[-1][0]
                low[parent] = min(low[parent], low[node])
    return result


def _candidate_nodes(store: GraphStore, scope: TopoScope, include_tests: bool,
                     source: SourcePolicy | None) -> dict[str, Node]:
    if scope == "file":
        nodes = list(store.all_nodes({NodeKind.FILE}))
        if not nodes:
            nodes = list(store.all_nodes(set(_SYMBOL_KINDS)))
    else:
        nodes = list(store.all_nodes(set(_SYMBOL_KINDS)))
    nodes = [n for n in nodes if n.file != EXTERNAL_FILE]
    if not include_tests:
        nodes = [n for n in nodes if not n.is_test and not (n.file and is_test_path(n.file))]
    if source is not None:
        nodes = [n for n in nodes if n.file is None or source.allows(n.file)]
    return {n.id: n for n in nodes}


def _dependency_edges(store: GraphStore, by_id: dict[str, Node]) -> dict[str, set[str]]:
    succ_sets: dict[str, set[str]] = {nid: set() for nid in by_id}
    if not by_id:
        return succ_sets
    marks = ",".join("?" * len(_DEPENDENCY_TYPES))
    for src, dst in store.conn.execute(
            "SELECT DISTINCT ns.id_nut, nd.id_nut FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            f" WHERE c.loai_canh IN ({marks})", _DEPENDENCY_TYPES):
        # Vòng tự tham chiếu một nút không tạo SCC chu trình (size>=2) theo hợp đồng.
        if src in by_id and dst in by_id and src != dst:
            succ_sets[src].add(dst)
    return succ_sets


def _execution_sequence(by_id: dict[str, Node], succ_sets: dict[str, set[str]]):
    """Ngưng tụ SCC + Kahn: trả (dãy nút chiều execution, depth theo nút, comp theo nút, thành viên theo comp)."""
    succ = {nid: sorted(targets, key=lambda t: _key(by_id[t])) for nid, targets in succ_sets.items()}
    node_order = sorted(by_id, key=lambda nid: _key(by_id[nid]))
    comp_members: list[list[str]] = []
    comp_of: dict[str, int] = {}
    for members in _tarjan_scc(node_order, succ):
        ordered = sorted(members, key=lambda nid: _key(by_id[nid]))
        for nid in ordered:
            comp_of[nid] = len(comp_members)
        comp_members.append(ordered)
    comp_key = [_key(by_id[members[0]]) for members in comp_members]

    dag_succ: list[set[int]] = [set() for _ in comp_members]
    indegree = [0] * len(comp_members)
    for src, targets in succ_sets.items():
        cs = comp_of[src]
        for dst in targets:
            cd = comp_of[dst]
            if cd != cs and cd not in dag_succ[cs]:
                dag_succ[cs].add(cd)
                indegree[cd] += 1

    depth_comp = [0] * len(comp_members)
    ready: list[tuple[tuple[str, str], int]] = [
        (comp_key[i], i) for i in range(len(comp_members)) if indegree[i] == 0
    ]
    heapq.heapify(ready)
    depth_by_node: dict[str, int] = {}
    flat: list[str] = []
    while ready:
        _, cur = heapq.heappop(ready)
        flat.extend(comp_members[cur])
        for nid in comp_members[cur]:
            depth_by_node[nid] = depth_comp[cur]
        for nxt in sorted(dag_succ[cur], key=lambda c: comp_key[c]):
            depth_comp[nxt] = max(depth_comp[nxt], depth_comp[cur] + 1)
            indegree[nxt] -= 1
            if indegree[nxt] == 0:
                heapq.heappush(ready, (comp_key[nxt], nxt))
    return flat, depth_by_node, comp_of, comp_members


def topo_json(store: GraphStore, *, order: TopoOrder = "execution", limit: int = 200,
              scope: TopoScope = "file", include_tests: bool = False,
              source: SourcePolicy | None = None) -> dict:
    """Thứ tự đọc tất định: `{order, items, total, truncated, scc_count}`.

    `scope="file"` chỉ lấy nút tệp (`loai_nut='file'`); không có nút tệp nào thì tự
    động rơi về nút ký hiệu. `source` (khi có) loại nút thuộc nguồn bị chính sách loại.
    """
    if order not in ("execution", "build"):
        raise ValueError(f"order phải là execution|build: {order!r}")
    if scope not in ("file", "symbol"):
        raise ValueError(f"scope phải là file|symbol: {scope!r}")
    if limit < 1:
        raise ValueError(f"limit phải >= 1: {limit}")

    by_id = _candidate_nodes(store, scope, include_tests, source)
    flat, depth_by_node, comp_of, comp_members = _execution_sequence(
        by_id, _dependency_edges(store, by_id))
    sequence = flat if order == "execution" else flat[::-1]

    cyclic_keys = {
        nid: tuple(comp_members[comp_of[nid]])
        for nid in by_id if len(comp_members[comp_of[nid]]) >= 2
    }
    scc_ids: dict[tuple[str, ...], int] = {}
    items = []
    for nid in sequence[:limit]:
        key = cyclic_keys.get(nid)
        if key is not None and key not in scc_ids:
            scc_ids[key] = len(scc_ids)
        node = by_id[nid]
        items.append({
            "id": nid, "label": node.label, "kind": node.kind.value, "file": node.file,
            "depth": depth_by_node[nid], "in_cycle": key is not None,
            "scc_id": scc_ids.get(key) if key is not None else None,
        })
    total = len(by_id)
    return {"order": order, "items": items, "total": total, "truncated": total > limit,
            "scc_count": len(set(cyclic_keys.values()))}
