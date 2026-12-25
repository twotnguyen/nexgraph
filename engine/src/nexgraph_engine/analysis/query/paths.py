"""Tìm đường giữa các nút chỉ qua cạnh thật (spec gốc §5.8) và vùng ảnh hưởng của một nút."""
from __future__ import annotations

from collections.abc import Iterable
from itertools import pairwise
from pathlib import Path
from typing import Any, Literal

from nexgraph_engine.analysis.impact.analyze import propagate, tests_for
from nexgraph_engine.analysis.impact.signature import incompatible_calls_for_pks
from nexgraph_engine.analysis.policy import SourcePolicy, protected_source
from nexgraph_engine.analysis.query.common import edges_by_id, nodes_by_pk
from nexgraph_engine.analysis.query.contracts import edge_json, node_json
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore

PathDirection = Literal["out", "in", "both"]

PATH_TYPES = {EdgeType.CALLS, EdgeType.IMPORTS, EdgeType.INHERITS, EdgeType.IMPLEMENTS, EdgeType.REFERENCES,
              EdgeType.USES_TYPE, EdgeType.COMPOSES, EdgeType.NAVIGATES_TO}
_TYPES = tuple(sorted(t.value for t in PATH_TYPES))

_RELATION_ALIASES: dict[str, tuple[EdgeType, ...]] = {
    "calls": (EdgeType.CALLS,),
    "call": (EdgeType.CALLS,),
    "imports": (EdgeType.IMPORTS,),
    "import": (EdgeType.IMPORTS,),
    "imports_from": (EdgeType.IMPORTS,),
    "re_exports": (EdgeType.IMPORTS,),
    "dynamic_import": (EdgeType.IMPORTS,),
    "inherits": (EdgeType.INHERITS,),
    "extends": (EdgeType.INHERITS,),
    "implements": (EdgeType.IMPLEMENTS,),
    "references": (EdgeType.REFERENCES,),
    "reference": (EdgeType.REFERENCES,),
    "uses_type": (EdgeType.USES_TYPE,),
    "uses": (EdgeType.USES_TYPE, EdgeType.COMPOSES),
    "composes": (EdgeType.COMPOSES,),
    "embeds": (EdgeType.COMPOSES,),
    "navigates_to": (EdgeType.NAVIGATES_TO,),
    "depends_on": (EdgeType.DEPENDS_ON,),
    "requires": (EdgeType.IMPORTS, EdgeType.DEPENDS_ON),
    "http_calls": (EdgeType.HTTP_CALLS,),
    "http": (EdgeType.HTTP_CALLS, EdgeType.HANDLES),
    "handles": (EdgeType.HANDLES,),
    "tested_by": (EdgeType.TESTED_BY,),
    "documents": (EdgeType.DOCUMENTS,),
}

MAX_SHORTEST_PATHS = 256  # đủ để tìm đường yếu nhất mà không liệt kê số mũ đường (Graphify #4881)
MAX_ALTERNATIVES = 20
MAX_FRONTIER_STATES = 2000
MAX_PATH_EXPANSIONS = 20_000
HUB_FLOOR = 50
_RANK = {"AMBIGUOUS": 1, "INFERRED": 2, "EXTRACTED": 3}  # như `_CONFIDENCE_RANK` của Graphify


def _resolve_relations(relations: Iterable[str] | str | None) -> tuple[str, ...]:
    if relations is None:
        return _TYPES
    if isinstance(relations, str):
        raw_items = [part.strip() for part in relations.split(",") if part.strip()]
        if not raw_items:
            return _TYPES
    else:
        raw_items = [str(part).strip() for part in relations if str(part).strip()]
        if not raw_items:
            return ()

    resolved: list[str] = []
    seen: set[str] = set()
    for token in raw_items:
        mapped = _RELATION_ALIASES.get(token.lower())
        if mapped:
            for et in mapped:
                if et.value not in seen:
                    seen.add(et.value)
                    resolved.append(et.value)
            continue
        try:
            et = EdgeType(token.upper())
        except ValueError as exc:
            raise ValueError(f"Loại quan hệ không hợp lệ: {token}") from exc
        if et.value not in seen:
            seen.add(et.value)
            resolved.append(et.value)
    return tuple(sorted(resolved))


def _resolve_direction(directed: bool, direction: PathDirection | None) -> PathDirection:
    if direction is None:
        return "out" if directed else "both"
    if direction not in ("out", "in", "both"):
        raise ValueError(f"direction phải là out|in|both: {direction!r}")
    return direction


def _is_file_allowed(source: SourcePolicy | None, rel: str | None) -> bool:
    if source is None or rel is None or rel == EXTERNAL_FILE:
        return True
    return source.allows(rel)


def _pk_allowed(
    store: GraphStore,
    source: SourcePolicy | None,
    pk: int,
    cache: dict[int, bool],
) -> bool:
    if source is None:
        return True
    cached = cache.get(pk)
    if cached is not None:
        return cached
    row = store.conn.execute(
        "SELECT n.loai_nut, n.id_nut, t.duong_dan_tuong_doi"
        " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep WHERE n.ma_nut = ?",
        (pk,),
    ).fetchone()
    if row is None:
        cache[pk] = False
        return False
    kind, nid, rel = str(row[0]), str(row[1]), row[2]
    if kind == NodeKind.DIRECTORY.value:
        allowed = source.allows(nid.removesuffix("#directory"), directory=True)
    else:
        allowed = _is_file_allowed(source, str(rel) if rel is not None else None)
    cache[pk] = allowed
    return allowed


def _step(
    store: GraphStore,
    pks: list[int],
    direction: PathDirection,
    edge_types: tuple[str, ...],
    source: SourcePolicy | None,
    pk_cache: dict[int, bool],
) -> list[tuple[int, int, int]]:
    """(nút đang ở, nút kế, mã cạnh) cho cả tầng `pks`, đã lọc loại quan hệ, hướng và SourcePolicy."""
    if not pks or not edge_types:
        return []
    marks, marks_t = ",".join("?" * len(pks)), ",".join("?" * len(edge_types))
    rows: list[tuple[int, int, int]] = []
    seen_steps: set[tuple[int, int, int]] = set()
    if direction in ("out", "both"):
        for r in store.conn.execute(
            f"SELECT c.ma_nut_nguon, c.ma_nut_dich, c.ma_canh, ts.duong_dan_tuong_doi"
            f" FROM canh c"
            f" JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            f" LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
            f" WHERE c.ma_nut_nguon IN ({marks}) AND c.loai_canh IN ({marks_t})"
            f" ORDER BY c.ma_canh",
            [*pks, *edge_types],
        ):
            at, other, eid, ev_file = int(r[0]), int(r[1]), int(r[2]), r[3]
            if not _is_file_allowed(source, str(ev_file) if ev_file is not None else None):
                continue
            if not _pk_allowed(store, source, other, pk_cache):
                continue
            step = (at, other, eid)
            if step not in seen_steps:
                seen_steps.add(step)
                rows.append(step)
    if direction in ("in", "both"):
        for r in store.conn.execute(
            f"SELECT c.ma_nut_nguon, c.ma_nut_dich, c.ma_canh, ts.duong_dan_tuong_doi"
            f" FROM canh c"
            f" JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            f" LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
            f" WHERE c.ma_nut_dich IN ({marks}) AND c.loai_canh IN ({marks_t})"
            f" ORDER BY c.ma_canh",
            [*pks, *edge_types],
        ):
            other, at, eid, ev_file = int(r[0]), int(r[1]), int(r[2]), r[3]
            if not _is_file_allowed(source, str(ev_file) if ev_file is not None else None):
                continue
            if not _pk_allowed(store, source, other, pk_cache):
                continue
            step = (at, other, eid)
            if step not in seen_steps:
                seen_steps.add(step)
                rows.append(step)
    return rows


def _layers(
    store: GraphStore,
    src: int,
    dst: int,
    max_hops: int,
    direction: PathDirection,
    edge_types: tuple[str, ...],
    source: SourcePolicy | None,
    pk_cache: dict[int, bool],
) -> dict[int, list[tuple[int, int]]] | None:
    """Mọi cha cùng tầng BFS {nút: [(nút trước, mã cạnh)]} tới khi chạm `dst`; None khi không tới được."""
    parents: dict[int, list[tuple[int, int]]] = {}
    seen, frontier = {src}, [src]
    for _ in range(max_hops):
        layer: dict[int, list[tuple[int, int]]] = {}
        for i in range(0, len(frontier), 400):
            for at, other, eid in _step(store, frontier[i:i + 400], direction, edge_types, source, pk_cache):
                if other not in seen:
                    layer.setdefault(other, []).append((at, eid))
        if not layer:
            return None
        parents.update(layer)
        if dst in layer:
            return parents
        seen.update(layer)
        frontier = list(layer)
    return None


def _routes(parents: dict[int, list[tuple[int, int]]], src: int, dst: int) -> list[list[tuple[int, int]]]:
    """Tối đa MAX_SHORTEST_PATHS đường [(nút, mã cạnh dẫn tới nút)], liệt kê ngược từ `dst`."""
    out: list[list[tuple[int, int]]] = []
    stack: list[tuple[int, list[tuple[int, int]]]] = [(dst, [])]
    while stack and len(out) < MAX_SHORTEST_PATHS:
        node, tail = stack.pop()
        if node == src:
            out.append(tail)
            continue
        for prev, eid in reversed(parents[node]):
            stack.append((prev, [(node, eid), *tail]))
    return out


def _hub_threshold(store: GraphStore) -> int:
    degrees = [r[0] for r in store.conn.execute(
        "SELECT count(*) FROM (SELECT ma_nut_nguon AS n FROM canh UNION ALL SELECT ma_nut_dich FROM canh)"
        " GROUP BY n ORDER BY 1")]
    return max(HUB_FLOOR, degrees[int(len(degrees) * 0.99)]) if degrees else HUB_FLOOR


def _degree(store: GraphStore, pk: int) -> int:
    return store.conn.execute("SELECT (SELECT count(*) FROM canh WHERE ma_nut_nguon = ?)"
                              " + (SELECT count(*) FROM canh WHERE ma_nut_dich = ?)", (pk, pk)).fetchone()[0]


def _confidence(store: GraphStore, edge_ids: list[int]) -> dict | None:
    """Hop yếu nhất: hạng AMBIGUOUS < INFERRED < EXTRACTED, rồi điểm thấp hơn (EXTRACTED không mang điểm)."""
    weakest = None
    for hop, eid in enumerate(edge_ids, 1):
        level, score = store.conn.execute("SELECT muc_tin_cay, diem_tin_cay FROM canh WHERE ma_canh = ?",
                                          (eid,)).fetchone()
        score = None if level == "EXTRACTED" or score is None else float(score)
        key = (_RANK.get(level, 0), score is None, score or 0.0, hop)
        if weakest is None or key < weakest[0]:
            weakest = (key, {"level": level, "score": score, "hop": hop})
    return weakest[1] if weakest else None


def _rank_routes(
    store: GraphStore,
    routes: list[list[tuple[int, int]]],
    hub_at: int,
) -> list[list[tuple[int, int]]]:
    degree: dict[int, int] = {}

    def hubs(route: list[tuple[int, int]]) -> int:
        return sum(degree.setdefault(pk, _degree(store, pk)) >= hub_at for pk, _ in route[:-1])

    def weakest(route: list[tuple[int, int]]) -> tuple:
        c = _confidence(store, [eid for _, eid in route])
        return (_RANK.get(c["level"], 0), c["score"] is None, c["score"] or 0.0, c["hop"]) if c else (-1, True, 0.0, 0)

    return sorted(
        routes,
        key=lambda r: (len(r), hubs(r), weakest(r), tuple(eid for _, eid in r)),
    )


def _shortest(
    store: GraphStore,
    src: int,
    dst: int,
    max_hops: int,
    direction: PathDirection,
    edge_types: tuple[str, ...],
    hub_at: int,
    source: SourcePolicy | None,
    pk_cache: dict[int, bool],
) -> list[tuple[int, int]] | None:
    """Trong các đường ngắn nhất: ít hub nhất, rồi đường có hop yếu nhất (cách bảo thủ của Graphify)."""
    if src == dst:
        return []
    parents = _layers(store, src, dst, max_hops, direction, edge_types, source, pk_cache)
    if parents is None:
        return None
    routes = _routes(parents, src, dst)
    if len(routes) == 1:
        return routes[0]
    return _rank_routes(store, routes, hub_at)[0]


def _unpack_pred(pred: tuple[Any, int, int] | None) -> list[tuple[int, int]]:
    items: list[tuple[int, int]] = []
    cur = pred
    while cur is not None:
        prev, pk, eid = cur
        items.append((pk, eid))
        cur = prev
    items.reverse()
    return items


def _alternative_routes(
    store: GraphStore,
    src: int,
    dst: int,
    max_hops: int,
    direction: PathDirection,
    edge_types: tuple[str, ...],
    alternatives: int,
    hub_at: int,
    source: SourcePolicy | None,
    pk_cache: dict[int, bool],
) -> list[list[tuple[int, int]]]:
    """BFS theo độ dài với `predecessor` & `visited` riêng cho từng đường để tìm tối đa `alternatives` đường đơn."""
    if src == dst:
        return [[]]
    cap = max(MAX_SHORTEST_PATHS, alternatives * 16)
    completed: list[list[tuple[int, int]]] = []
    seen_edge_seqs: set[tuple[int, ...]] = set()
    frontier: list[tuple[int, tuple[Any, int, int] | None, frozenset[int]]] = [(src, None, frozenset({src}))]
    expansions = 0

    for hop in range(1, max_hops + 1):
        if not frontier or len(completed) >= cap or expansions >= MAX_PATH_EXPANSIONS:
            break
        distinct_pks = list(dict.fromkeys(state[0] for state in frontier))
        adj: dict[int, list[tuple[int, int]]] = {}
        for i in range(0, len(distinct_pks), 400):
            for at, other, eid in _step(store, distinct_pks[i:i + 400], direction, edge_types, source, pk_cache):
                adj.setdefault(at, []).append((other, eid))

        next_frontier: list[tuple[int, tuple[Any, int, int] | None, frozenset[int]]] = []
        for cur_pk, pred, visited in frontier:
            for other, eid in adj.get(cur_pk, ()):
                expansions += 1
                if other in visited:
                    continue
                if other == dst:
                    route = [*_unpack_pred(pred), (other, eid)]
                    sig = tuple(e for _, e in route)
                    if sig not in seen_edge_seqs:
                        seen_edge_seqs.add(sig)
                        completed.append(route)
                        if len(completed) >= cap:
                            break
                elif hop < max_hops and len(next_frontier) < MAX_FRONTIER_STATES:
                    next_frontier.append((other, (pred, other, eid), visited | {other}))
                if expansions >= MAX_PATH_EXPANSIONS:
                    break
            if len(completed) >= cap or expansions >= MAX_PATH_EXPANSIONS:
                break
        frontier = next_frontier

    if not completed:
        return []
    return _rank_routes(store, completed, hub_at)[:alternatives]


def find_paths(
    store: GraphStore,
    node_ids: list[str],
    max_hops: int = 4,
    directed: bool = True,
    *,
    relations: Iterable[str] | str | None = None,
    direction: PathDirection | None = None,
    alternatives: int = 1,
    source: SourcePolicy | None = None,
) -> dict:
    if len(node_ids) < 2:
        raise ValueError("Cần ít nhất 2 node_ids để tìm đường")
    if max_hops < 1:
        raise ValueError(f"max_hops phải >= 1: {max_hops}")
    if alternatives < 1:
        raise ValueError(f"alternatives phải >= 1: {alternatives}")

    resolved_direction = _resolve_direction(directed, direction)
    edge_types = _resolve_relations(relations)
    capped_alternatives = min(alternatives, MAX_ALTERNATIVES)
    capped_hops = min(max_hops, 8)
    pk_cache: dict[int, bool] = {}

    pks = [store.pk_of(n) for n in node_ids]  # KeyError khi nút lạ
    for pk in pks:
        if not _pk_allowed(store, source, pk, pk_cache):
            raise protected_source()

    hub_at = _hub_threshold(store)
    node_order: list[int] = [pks[0]]
    edge_ids: list[int] = []
    primary_edge_ids: list[int] = []
    unconnected: list[str] = []
    paths_meta: list[dict[str, Any]] = []

    for (a, b), (a_id, b_id) in zip(pairwise(pks), pairwise(node_ids), strict=True):
        if capped_alternatives == 1:
            best = _shortest(store, a, b, capped_hops, resolved_direction, edge_types, hub_at, source, pk_cache)
            routes = [best] if best is not None else []
        else:
            routes = _alternative_routes(
                store, a, b, capped_hops, resolved_direction, edge_types, capped_alternatives, hub_at, source, pk_cache
            )
        if not routes:
            unconnected.append(b_id)
            node_order.append(b)
            continue

        for route in routes:
            r_pks = [a, *(pk for pk, _ in route)]
            r_eids = [eid for _, eid in route]
            for pk in r_pks:
                node_order.append(pk)
            for eid in r_eids:
                edge_ids.append(eid)
            paths_meta.append({
                "source": a_id,
                "target": b_id,
                "pks": r_pks,
                "edge_ids": r_eids,
                "hops": len(r_eids),
                "confidence": _confidence(store, r_eids),
            })
        primary_edge_ids.extend(eid for _, eid in routes[0])

    node_order = list(dict.fromkeys(node_order))
    edge_ids = list(dict.fromkeys(edge_ids))
    nodes = nodes_by_pk(store, node_order)
    edges = edges_by_id(store, edge_ids)
    pk_to_id = {pk: node.id for pk, node in zip(node_order, nodes, strict=True)}
    edges_by_eid = {e.id: e for e in edges}

    paths_out = [
        {
            "source": pm["source"],
            "target": pm["target"],
            "node_ids": [pk_to_id[pk] for pk in pm["pks"] if pk in pk_to_id],
            "edge_ids": pm["edge_ids"],
            "edges": [edge_json(edges_by_eid[eid]) for eid in pm["edge_ids"] if eid in edges_by_eid],
            "hops": pm["hops"],
            "confidence": pm["confidence"],
        }
        for pm in paths_meta
    ]

    return {
        "nodes": [node_json(n) for n in nodes],
        "edges": [edge_json(e) for e in edges],
        "unconnected": unconnected,
        "confidence": _confidence(store, primary_edge_ids),
        "paths": paths_out,
        "relations": list(edge_types),
        "direction": resolved_direction,
        "max_hops": capped_hops,
    }


def impact_of(
    store: GraphStore,
    node_id: str,
    *,
    include_http: bool = True,
    incompatible_calls: bool = False,
    root: Path | None = None,
    source: SourcePolicy | None = None,
) -> dict:
    node = store.get_node(node_id)
    if node is None:
        raise KeyError(node_id)
    impacted, truncated = propagate(store.conn, [node_id], include_http=include_http)
    payload: dict = {
        "node": node_json(node),
        "impacted": [
            {"node": node_json(i.node), "score": i.score, "hops": i.hops}
            for i in impacted
            if not i.node.is_test
        ],
        "tests": [node_json(t) for t in tests_for(store.conn, node_id, source=source)],
        "truncated": truncated,
    }
    if incompatible_calls:
        payload["incompatible_calls"] = incompatible_calls_for_pks(
            store,
            [store.pk_of(node_id)],
            root=root,
            source=source,
        )
    return payload
