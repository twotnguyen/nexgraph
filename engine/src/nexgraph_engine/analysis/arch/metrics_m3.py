"""Chỉ số vai trò, độ tập trung và mô phỏng ẩn nút cho Bản đồ › Vai trò (G022 B07).

Tính PageRank, HITS (hub/authority), betweenness, điểm khớp (articulation points), cầu (bridges),
k-core, onion decomposition, disparity filter (Serrano et al. 2009) và mô phỏng ẩn nút (`simulate_hide_node`)
kèm metadata minh bạch về hướng đồ thị, phép chiếu, xấp xỉ, hội tụ, ngân sách và lọc `SourcePolicy`.
"""
from __future__ import annotations

import math
import posixpath
import random
import sqlite3
import threading
from collections import Counter, defaultdict, deque
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from typing import Any, Literal

import networkx as nx

from nexgraph_engine.analysis.arch.builder import files_of_block
from nexgraph_engine.analysis.policy import SourcePolicy, protected_source
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.schema.enums import EdgeType
from nexgraph_engine.core.text.sanitize import escape_display_identifier

RoleMetricKind = Literal[
    "pagerank",
    "hits_hub",
    "hits_authority",
    "betweenness",
    "articulation",
    "bridge",
    "k_core",
    "onion",
    "disparity",
]
RoleGraphDirection = Literal["directed", "undirected"]
RoleProjectionUnit = Literal["file", "module", "symbol", "community"]
DuplicateEdgePolicy = Literal["collapse", "sum_weight", "preserve"]

_VALID_METRICS = frozenset({
    "pagerank",
    "hits_hub",
    "hits_authority",
    "betweenness",
    "articulation",
    "bridge",
    "k_core",
    "onion",
    "disparity",
})
_DIRECTED_ONLY_METRICS = frozenset({"pagerank", "hits_hub", "hits_authority"})
_UNDIRECTED_ONLY_METRICS = frozenset({"articulation", "bridge", "k_core", "onion"})
_VALID_UNITS = frozenset({"file", "module", "symbol", "community"})
_VALID_DUP_POLICIES = frozenset({"collapse", "sum_weight", "preserve"})

_DEFAULT_FILE_RELATIONS = ("IMPORTS", "CALLS")
_DEFAULT_SYMBOL_RELATIONS = (
    "CALLS",
    "IMPORTS",
    "INHERITS",
    "IMPLEMENTS",
    "REFERENCES",
    "USES_TYPE",
    "DEPENDS_ON",
    "COMPOSES",
    "NAVIGATES_TO",
    "HTTP_CALLS",
    "HANDLES",
)

_METRIC_DEFINITIONS: dict[str, str] = {
    "pagerank": "PageRank có hướng (damping=0.85): đánh giá tầm quan trọng dựa trên luồng phụ thuộc đi vào từ các nút quan trọng.",
    "hits_hub": "HITS Hub có hướng: nút gọi/điều phối tới nhiều nút Authority quan trọng.",
    "hits_authority": "HITS Authority có hướng: nút lõi được nhiều nút Hub gọi/tham chiếu tới.",
    "betweenness": "Betweenness Centrality: tỷ lệ đường đi ngắn nhất giữa các cặp nút đi qua nút này (điểm nghẽn trung gian).",
    "articulation": "Điểm khớp (Articulation Point, vô hướng): nút mà khi ẩn/loại bỏ sẽ làm tăng số thành phần liên thông.",
    "bridge": "Cầu (Bridge, vô hướng): cạnh mà khi cắt bỏ sẽ tách thành phần liên thông (không tính khi có cạnh song song).",
    "k_core": "k-core (vô hướng): đồ thị con cực đại mà mọi đỉnh đều có bậc >= k.",
    "onion": "Onion Decomposition (vô hướng): phân lớp bóc vỏ từ ngoài vào trong; lớp cao hơn nằm sâu hơn trong lõi k-core.",
    "disparity": "Disparity Filter (Serrano et al. 2009): lọc cạnh xương sống có trọng số vượt trội so với phân bố đều tại hai đầu nút.",
}


@dataclass
class _ProjectedGraph:
    g_dir: nx.DiGraph
    g_undir: nx.Graph
    node_meta: dict[str, dict[str, Any]]
    dir_mult: Counter[tuple[str, str]]
    undir_mult: Counter[tuple[str, str]]
    edge_relations: dict[tuple[str, str], Counter[str]]
    undir_relations: dict[tuple[str, str], Counter[str]]
    total_raw_edges: int


def _module_of(rel_path: str) -> str:
    parent = posixpath.dirname(rel_path)
    return parent if parent else rel_path


def _resolve_keep_fn(
    source: SourcePolicy | None,
    keep_file: Callable[[str], bool] | None,
) -> Callable[[str], bool] | None:
    if source is not None and keep_file is not None:
        return lambda rel: source.allows(rel) and keep_file(rel)
    if source is not None:
        return source.allows
    return keep_file


def _resolve_relations(
    relations: Iterable[str] | str | None,
    projection_unit: RoleProjectionUnit,
) -> tuple[str, ...]:
    if relations is None:
        return _DEFAULT_SYMBOL_RELATIONS if projection_unit == "symbol" else _DEFAULT_FILE_RELATIONS
    if isinstance(relations, str):
        raw = [p.strip() for p in relations.split(",") if p.strip()]
    else:
        raw = [str(p).strip() for p in relations if str(p).strip()]
    if not raw:
        return _DEFAULT_SYMBOL_RELATIONS if projection_unit == "symbol" else _DEFAULT_FILE_RELATIONS
    out: list[str] = []
    seen: set[str] = set()
    for tok in raw:
        try:
            et = EdgeType(tok.upper()).value
        except ValueError as exc:
            raise ValueError(f"Loại quan hệ không hợp lệ: {tok}") from exc
        if et not in seen:
            seen.add(et)
            out.append(et)
    return tuple(sorted(out))


def _load_allowed_communities(
    conn: sqlite3.Connection,
    keep: Callable[[str], bool] | None,
) -> tuple[dict[int, str], dict[str, int]]:
    names = {int(r[0]): str(r[1]) for r in conn.execute("SELECT ma_khoi, ten FROM khoi_kien_truc")}
    comm_files: dict[int, list[str]] = defaultdict(list)
    for rel, cid in conn.execute(
        "SELECT t.duong_dan_tuong_doi, n.ma_khoi FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.ma_khoi IS NOT NULL AND t.duong_dan_tuong_doi <> ?",
        (EXTERNAL_FILE,),
    ):
        comm_files[int(cid)].append(str(rel))

    allowed_names: dict[int, str] = {}
    file_to_comm: dict[str, int] = {}
    for cid, label in names.items():
        paths = comm_files.get(cid, [])
        if keep is not None and any(not keep(p) for p in paths):
            continue
        allowed_names[cid] = label
        for p in paths:
            file_to_comm[p] = cid
    return allowed_names, file_to_comm


def _populate_role_nodes(
    conn: sqlite3.Connection,
    *,
    projection_unit: RoleProjectionUnit,
    keep: Callable[[str], bool] | None,
    sanitize_labels: bool,
    g_dir: nx.DiGraph,
    g_undir: nx.Graph,
) -> tuple[dict[str, dict[str, Any]], dict[str, int]]:
    node_meta: dict[str, dict[str, Any]] = {}

    def _clean(text: str) -> str:
        return escape_display_identifier(text) if sanitize_labels else text

    def _ensure_node(nid: str, label: str, kind: str, file_path: str | None) -> None:
        if nid not in node_meta:
            node_meta[nid] = {
                "node_id": nid,
                "label": _clean(label),
                "kind": kind,
                "file": _clean(file_path) if file_path is not None else None,
            }
            g_dir.add_node(nid)
            g_undir.add_node(nid)

    if projection_unit in ("file", "module"):
        for (rel,) in conn.execute(
            "SELECT duong_dan_tuong_doi FROM tep WHERE duong_dan_tuong_doi <> ? ORDER BY duong_dan_tuong_doi",
            (EXTERNAL_FILE,),
        ):
            rel_s = str(rel)
            if "://" in rel_s:
                continue
            if keep is not None and not keep(rel_s):
                continue
            if projection_unit == "file":
                _ensure_node(rel_s, posixpath.basename(rel_s) or rel_s, "file", rel_s)
            else:
                mod = _module_of(rel_s)
                _ensure_node(mod, mod.rsplit("/", 1)[-1] or mod, "module", None)
        return node_meta, {}

    if projection_unit == "community":
        allowed_comms, file_to_comm = _load_allowed_communities(conn, keep)
        for cid, label in sorted(allowed_comms.items()):
            _ensure_node(f"com:{cid}", label, "community", None)
        return node_meta, file_to_comm

    rows = conn.execute(
        "SELECT n.id_nut, n.nhan, n.loai_nut, t.duong_dan_tuong_doi"
        " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.loai_nut NOT IN ('repository', 'directory', 'file')"
        " ORDER BY n.ma_nut"
    ).fetchall()
    if not rows:
        rows = conn.execute(
            "SELECT n.id_nut, n.nhan, n.loai_nut, t.duong_dan_tuong_doi"
            " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE n.loai_nut NOT IN ('repository', 'directory')"
            " ORDER BY n.ma_nut"
        ).fetchall()
    for r in rows:
        rel_path = str(r[3]) if r[3] is not None else None
        if rel_path == EXTERNAL_FILE or (rel_path is not None and "://" in rel_path):
            continue
        if rel_path is not None and keep is not None and not keep(rel_path):
            continue
        _ensure_node(str(r[0]), str(r[1]), str(r[2]), rel_path)
    return node_meta, {}


def _resolve_role_edge_endpoints(
    r: sqlite3.Row,
    *,
    projection_unit: RoleProjectionUnit,
    file_to_comm: dict[str, int],
    keep: Callable[[str], bool] | None,
) -> tuple[str, str] | None:
    src_file = str(r["src_file"]) if r["src_file"] is not None else None
    dst_file = str(r["dst_file"]) if r["dst_file"] is not None else None
    if src_file == EXTERNAL_FILE or dst_file == EXTERNAL_FILE:
        return None
    if (src_file is not None and "://" in src_file) or (dst_file is not None and "://" in dst_file):
        return None
    if keep is not None and ((src_file is not None and not keep(src_file)) or (dst_file is not None and not keep(dst_file))):
        return None
    if projection_unit == "symbol":
        u, v = str(r["src_id"]), str(r["dst_id"])
        return (u, v) if u != v else None
    if not src_file or not dst_file:
        return None
    if projection_unit == "file":
        return (src_file, dst_file) if src_file != dst_file else None
    if projection_unit == "module":
        u, v = _module_of(src_file), _module_of(dst_file)
        return (u, v) if u != v else None
    scid, dcid = file_to_comm.get(src_file), file_to_comm.get(dst_file)
    if scid is None or dcid is None or scid == dcid:
        return None
    return (f"com:{scid}", f"com:{dcid}")


def _build_role_graph(
    conn: sqlite3.Connection,
    *,
    projection_unit: RoleProjectionUnit,
    relations: tuple[str, ...],
    duplicate_edge_policy: DuplicateEdgePolicy,
    keep: Callable[[str], bool] | None,
    sanitize_labels: bool,
) -> _ProjectedGraph:
    g_dir = nx.DiGraph()
    g_undir = nx.Graph()
    dir_mult: Counter[tuple[str, str]] = Counter()
    undir_mult: Counter[tuple[str, str]] = Counter()
    edge_relations: dict[tuple[str, str], Counter[str]] = defaultdict(Counter)
    undir_relations: dict[tuple[str, str], Counter[str]] = defaultdict(Counter)
    total_raw_edges = 0

    node_meta, file_to_comm = _populate_role_nodes(
        conn,
        projection_unit=projection_unit,
        keep=keep,
        sanitize_labels=sanitize_labels,
        g_dir=g_dir,
        g_undir=g_undir,
    )
    if not relations or not node_meta:
        return _ProjectedGraph(
            g_dir=g_dir,
            g_undir=g_undir,
            node_meta=node_meta,
            dir_mult=dir_mult,
            undir_mult=undir_mult,
            edge_relations=edge_relations,
            undir_relations=undir_relations,
            total_raw_edges=0,
        )

    marks = ",".join("?" * len(relations))
    edge_rows = conn.execute(
        "SELECT c.ma_canh, c.loai_canh, ns.id_nut AS src_id, nd.id_nut AS dst_id,"
        " ts.duong_dan_tuong_doi AS src_file, td.duong_dan_tuong_doi AS dst_file"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
        f" WHERE c.loai_canh IN ({marks})"
        " ORDER BY c.ma_canh",
        relations,
    ).fetchall()

    for r in edge_rows:
        endpoints = _resolve_role_edge_endpoints(
            r, projection_unit=projection_unit, file_to_comm=file_to_comm, keep=keep,
        )
        if endpoints is None:
            continue
        u, v = endpoints
        if u not in node_meta or v not in node_meta:
            continue

        rel_type = str(r["loai_canh"])
        total_raw_edges += 1
        dir_mult[(u, v)] += 1
        edge_relations[(u, v)][rel_type] += 1
        pair = (u, v) if u <= v else (v, u)
        undir_mult[pair] += 1
        undir_relations[pair][rel_type] += 1

        if duplicate_edge_policy == "collapse":
            if not g_dir.has_edge(u, v):
                g_dir.add_edge(u, v, weight=1.0)
            if not g_undir.has_edge(pair[0], pair[1]):
                g_undir.add_edge(pair[0], pair[1], weight=1.0)
        else:
            prev_d = g_dir.get_edge_data(u, v, default={"weight": 0.0})["weight"]
            g_dir.add_edge(u, v, weight=float(prev_d) + 1.0)
            prev_u = g_undir.get_edge_data(pair[0], pair[1], default={"weight": 0.0})["weight"]
            g_undir.add_edge(pair[0], pair[1], weight=float(prev_u) + 1.0)

    return _ProjectedGraph(
        g_dir=g_dir,
        g_undir=g_undir,
        node_meta=node_meta,
        dir_mult=dir_mult,
        undir_mult=undir_mult,
        edge_relations=edge_relations,
        undir_relations=undir_relations,
        total_raw_edges=total_raw_edges,
    )


def _compute_pagerank(
    g_dir: nx.DiGraph,
    *,
    alpha: float = 0.85,
    max_iter: int = 100,
    tol: float = 1e-6,
    cancel_event: threading.Event | None = None,
) -> tuple[dict[str, float], int, bool, bool]:
    nodes = sorted(g_dir.nodes())
    n = len(nodes)
    if n == 0:
        return {}, 0, True, False
    if cancel_event is not None and cancel_event.is_set():
        return {}, 0, False, True

    out_strength: dict[str, float] = {}
    for u in nodes:
        out_strength[u] = float(sum(float(d.get("weight", 1.0)) for _, _, d in g_dir.out_edges(u, data=True)))
    dangling = [u for u in nodes if out_strength[u] <= 0.0]

    rank = {u: 1.0 / n for u in nodes}
    iters = 0
    converged = False
    for it in range(1, max(1, max_iter) + 1):
        if cancel_event is not None and cancel_event.is_set():
            return rank, iters, False, True
        iters = it
        dangling_sum = alpha * sum(rank[u] for u in dangling) / n
        base = (1.0 - alpha) / n + dangling_sum
        nxt = {u: base for u in nodes}
        for u in nodes:
            s_u = out_strength[u]
            if s_u <= 0.0:
                continue
            share = alpha * rank[u] / s_u
            for _, v, d in g_dir.out_edges(u, data=True):
                nxt[v] += share * float(d.get("weight", 1.0))
        err = sum(abs(nxt[u] - rank[u]) for u in nodes)
        rank = nxt
        if err < n * tol:
            converged = True
            break
    return rank, iters, converged, False


def _compute_hits(
    g_dir: nx.DiGraph,
    *,
    max_iter: int = 100,
    tol: float = 1e-6,
    cancel_event: threading.Event | None = None,
) -> tuple[dict[str, float], dict[str, float], int, bool, bool]:
    nodes = sorted(g_dir.nodes())
    n = len(nodes)
    if n == 0:
        return {}, {}, 0, True, False
    if g_dir.number_of_edges() == 0:
        zeros = {u: 0.0 for u in nodes}
        return zeros, dict(zeros), 0, True, False
    if cancel_event is not None and cancel_event.is_set():
        return {}, {}, 0, False, True

    hubs = {u: 1.0 / n for u in nodes}
    auths = {u: 1.0 / n for u in nodes}
    iters = 0
    converged = False

    for it in range(1, max(1, max_iter) + 1):
        if cancel_event is not None and cancel_event.is_set():
            return hubs, auths, iters, False, True
        iters = it
        new_auth = {u: 0.0 for u in nodes}
        for u, v, d in g_dir.edges(data=True):
            new_auth[v] += hubs[u] * float(d.get("weight", 1.0))
        auth_norm = sum(new_auth.values())
        if auth_norm > 0.0:
            for u in nodes:
                new_auth[u] /= auth_norm

        new_hub = {u: 0.0 for u in nodes}
        for u, v, d in g_dir.edges(data=True):
            new_hub[u] += new_auth[v] * float(d.get("weight", 1.0))
        hub_norm = sum(new_hub.values())
        if hub_norm > 0.0:
            for u in nodes:
                new_hub[u] /= hub_norm

        err = sum(abs(new_hub[u] - hubs[u]) for u in nodes) + sum(abs(new_auth[u] - auths[u]) for u in nodes)
        hubs, auths = new_hub, new_auth
        if err < n * tol:
            converged = True
            break

    return hubs, auths, iters, converged, False


def _compute_betweenness(
    graph: nx.Graph | nx.DiGraph,
    *,
    sample_threshold: int = 500,
    sample_k: int | None = None,
    cancel_event: threading.Event | None = None,
) -> tuple[dict[str, float], bool, int | None, bool]:
    nodes = sorted(graph.nodes())
    n = len(nodes)
    if n == 0:
        return {}, False, None, False
    if cancel_event is not None and cancel_event.is_set():
        return {}, False, None, True

    approximated = False
    sample_count: int | None = None
    if sample_k is not None and sample_k < n:
        k = max(1, int(sample_k))
        sources = random.Random(42).sample(nodes, k)
        approximated = True
        sample_count = k
    elif n > sample_threshold:
        k = max(1, min(sample_threshold, n))
        sources = random.Random(42).sample(nodes, k)
        approximated = True
        sample_count = k
    else:
        sources = nodes

    bt = {str(v): 0.0 for v in nodes}
    for s in sources:
        if cancel_event is not None and cancel_event.is_set():
            return bt, approximated, sample_count, True
        stack: list[Any] = []
        preds: dict[Any, list[Any]] = {w: [] for w in nodes}
        sigma: dict[Any, float] = {w: 0.0 for w in nodes}
        sigma[s] = 1.0
        dist: dict[Any, int] = {s: 0}
        queue: deque[Any] = deque([s])
        while queue:
            v = queue.popleft()
            stack.append(v)
            dv = dist[v]
            sigmav = sigma[v]
            for w in graph.neighbors(v):
                if w not in dist:
                    queue.append(w)
                    dist[w] = dv + 1
                if dist[w] == dv + 1:
                    sigma[w] += sigmav
                    preds[w].append(v)
        delta: dict[Any, float] = {w: 0.0 for w in stack}
        while stack:
            w = stack.pop()
            coeff = (1.0 + delta[w]) / sigma[w]
            for v in preds[w]:
                delta[v] += sigma[v] * coeff
            if w != s:
                bt[str(w)] += delta[w]

    if n > 2:
        scale = 1.0 / ((n - 1) * (n - 2))
        if sample_count is not None:
            scale = scale * n / sample_count
        for v in bt:
            bt[v] *= scale
    return bt, approximated, sample_count, False


def _compute_articulation_and_bridges(
    g_undir: nx.Graph,
    *,
    cancel_event: threading.Event | None = None,
) -> tuple[set[str], set[tuple[str, str]], bool]:
    art_points: set[str] = set()
    raw_bridges: set[tuple[str, str]] = set()
    for comp in nx.connected_components(g_undir):
        if cancel_event is not None and cancel_event.is_set():
            return art_points, raw_bridges, True
        if len(comp) < 2:
            continue
        sub = g_undir.subgraph(comp)
        art_points.update(str(u) for u in nx.articulation_points(sub))
        for a, b in nx.bridges(sub):
            pair = (str(a), str(b)) if str(a) <= str(b) else (str(b), str(a))
            raw_bridges.add(pair)
    return art_points, raw_bridges, False


def _compute_k_core_and_onion(
    g_undir: nx.Graph,
    *,
    cancel_event: threading.Event | None = None,
) -> tuple[dict[str, int], dict[str, int], bool]:
    g_simple = g_undir.copy()
    g_simple.remove_edges_from(nx.selfloop_edges(g_simple))
    if g_simple.number_of_nodes() == 0:
        return {}, {}, False

    deg: dict[str, int] = {str(u): int(g_simple.degree(u)) for u in g_simple.nodes()}
    core: dict[str, int] = {}
    onion: dict[str, int] = {}
    isolated = [u for u, d in deg.items() if d == 0]
    for u in isolated:
        core[u] = 0
        onion[u] = 1
    remaining = {u for u, d in deg.items() if d > 0}
    layer = 2 if isolated else 1
    current_k = 1

    while remaining:
        if cancel_event is not None and cancel_event.is_set():
            return core, onion, True
        min_d = min(deg[u] for u in remaining)
        if min_d > current_k:
            current_k = min_d
        peel = [u for u in remaining if deg[u] <= current_k]
        while peel:
            if cancel_event is not None and cancel_event.is_set():
                return core, onion, True
            for u in peel:
                core[u] = current_k
                onion[u] = layer
                remaining.remove(u)
            for u in peel:
                for v in g_simple.neighbors(u):
                    vs = str(v)
                    if vs in remaining:
                        deg[vs] -= 1
            layer += 1
            peel = [u for u in remaining if deg[u] <= current_k]
    return core, onion, False


def _compute_disparity(
    pg: _ProjectedGraph,
    *,
    directed: bool,
    alpha_threshold: float = 0.05,
    precomputed_bridges: set[tuple[str, str]] | None = None,
    cancel_event: threading.Event | None = None,
) -> tuple[list[dict[str, Any]], bool]:
    out: list[dict[str, Any]] = []
    if directed:
        out_strength = {
            u: float(sum(float(d.get("weight", 1.0)) for _, _, d in pg.g_dir.out_edges(u, data=True)))
            for u in pg.g_dir.nodes()
        }
        in_strength = {
            v: float(sum(float(d.get("weight", 1.0)) for _, _, d in pg.g_dir.in_edges(v, data=True)))
            for v in pg.g_dir.nodes()
        }
        out_deg = dict(pg.g_dir.out_degree())
        in_deg = dict(pg.g_dir.in_degree())
        for u, v, d in sorted(pg.g_dir.edges(data=True), key=lambda item: (item[0], item[1])):
            if cancel_event is not None and cancel_event.is_set():
                return out, True
            w = float(d.get("weight", 1.0))
            alphas: list[float] = []
            ku = out_deg.get(u, 0)
            su = out_strength.get(u, 0.0)
            if ku > 1 and su > 0.0:
                p_out = min(1.0, max(0.0, w / su))
                alphas.append((1.0 - p_out) ** (ku - 1))
            kv = in_deg.get(v, 0)
            sv = in_strength.get(v, 0.0)
            if kv > 1 and sv > 0.0:
                p_in = min(1.0, max(0.0, w / sv))
                alphas.append((1.0 - p_in) ** (kv - 1))
            alpha_val = round(min(alphas), 6) if alphas else 1.0
            rels = pg.edge_relations.get((u, v), Counter())
            top_rel = max(rels.items(), key=lambda kv_item: (kv_item[1], kv_item[0]))[0] if rels else None
            out.append({
                "source": u,
                "target": v,
                "source_label": pg.node_meta[u]["label"],
                "target_label": pg.node_meta[v]["label"],
                "relation": top_rel,
                "weight": w,
                "is_bridge": False,
                "disparity_alpha": alpha_val,
                "disparity_retained": alpha_val < alpha_threshold,
            })
        return out, False

    strength = {
        u: float(sum(float(d.get("weight", 1.0)) for _, _, d in pg.g_undir.edges(u, data=True)))
        for u in pg.g_undir.nodes()
    }
    deg = dict(pg.g_undir.degree())
    if precomputed_bridges is None:
        _, raw_bridges, br_cancel = _compute_articulation_and_bridges(pg.g_undir, cancel_event=cancel_event)
        if br_cancel:
            return out, True
    else:
        raw_bridges = precomputed_bridges

    for u, v, d in sorted(
        pg.g_undir.edges(data=True), key=lambda item: (min(item[0], item[1]), max(item[0], item[1]))
    ):
        if cancel_event is not None and cancel_event.is_set():
            return out, True
        pair = (u, v) if u <= v else (v, u)
        a, b = pair
        w = float(d.get("weight", 1.0))
        alphas = []
        for node in (a, b):
            k = deg.get(node, 0)
            s = strength.get(node, 0.0)
            if k > 1 and s > 0.0:
                p = min(1.0, max(0.0, w / s))
                alphas.append((1.0 - p) ** (k - 1))
        alpha_val = round(min(alphas), 6) if alphas else 1.0
        rels = pg.undir_relations.get(pair, Counter())
        top_rel = max(rels.items(), key=lambda kv_item: (kv_item[1], kv_item[0]))[0] if rels else None
        is_br = pair in raw_bridges
        out.append({
            "source": a,
            "target": b,
            "source_label": pg.node_meta[a]["label"],
            "target_label": pg.node_meta[b]["label"],
            "relation": top_rel,
            "weight": w,
            "is_bridge": is_br,
            "disparity_alpha": alpha_val,
            "disparity_retained": alpha_val < alpha_threshold,
        })
    return out, False


def _hub_cutoff_degree(degrees: list[int], percentile: float | None) -> float | None:
    if percentile is None or not degrees:
        return None
    p = max(0.0, min(100.0, float(percentile)))
    ordered = sorted(degrees)
    idx = (p / 100.0) * (len(ordered) - 1)
    lo = math.floor(idx)
    hi = math.ceil(idx)
    if lo == hi:
        return float(ordered[lo])
    frac = idx - lo
    return float(ordered[lo] * (1.0 - frac) + ordered[hi] * frac)


def _validate_role_request(
    metric: RoleMetricKind,
    scope: RoleProjectionUnit | str,
    graph_direction: RoleGraphDirection | None,
    duplicate_edge_policy: DuplicateEdgePolicy,
) -> tuple[RoleProjectionUnit, RoleGraphDirection]:
    if metric not in _VALID_METRICS:
        raise ValueError(f"Chỉ số không hợp lệ: {metric!r}")
    if scope not in _VALID_UNITS:
        raise ValueError(f"Đơn vị chiếu không hợp lệ: {scope!r}")
    if duplicate_edge_policy not in _VALID_DUP_POLICIES:
        raise ValueError(f"duplicate_edge_policy không hợp lệ: {duplicate_edge_policy!r}")
    unit: RoleProjectionUnit = scope  # type: ignore[assignment]
    if metric in _DIRECTED_ONLY_METRICS:
        if graph_direction == "undirected":
            raise ValueError(f"Không dùng kết quả vô hướng cho phép đo có hướng ({metric})")
        return unit, "directed"
    if metric in _UNDIRECTED_ONLY_METRICS:
        if graph_direction == "directed":
            raise ValueError(f"Chỉ số {metric} chỉ xác định trên đồ thị vô hướng")
        return unit, "undirected"
    effective_dir = graph_direction if graph_direction is not None else "undirected"
    if effective_dir not in ("directed", "undirected"):
        raise ValueError(f"graph_direction không hợp lệ: {effective_dir!r}")
    return unit, effective_dir


def _apply_hub_exclusion(
    pg: _ProjectedGraph,
    *,
    effective_dir: RoleGraphDirection,
    exclude_hubs_percentile: float | None,
) -> bool:
    if exclude_hubs_percentile is None or pg.g_dir.number_of_nodes() == 0:
        return False
    deg_src = dict(pg.g_dir.degree()) if effective_dir == "directed" else dict(pg.g_undir.degree())
    cutoff = _hub_cutoff_degree(list(deg_src.values()), exclude_hubs_percentile)
    if cutoff is None:
        return False
    drop = [u for u, d in deg_src.items() if d > cutoff]
    if not drop:
        return False
    pg.g_dir.remove_nodes_from(drop)
    pg.g_undir.remove_nodes_from(drop)
    for u in drop:
        pg.node_meta.pop(u, None)
    return True


def _cancelled_role_report(
    *,
    metric: RoleMetricKind,
    effective_dir: RoleGraphDirection,
    unit: RoleProjectionUnit,
    duplicate_edge_policy: DuplicateEdgePolicy,
    approximated: bool,
    sample_count: int | None,
    iterations: int | None,
    converged: bool | None,
    budget_exhausted: bool,
    hub_excluded: bool,
    snapshot_label: str | None,
    total_nodes: int,
    total_edges: int,
) -> dict[str, Any]:
    return {
        "meta": {
            "graph_direction": effective_dir,
            "projection_unit": unit,
            "scope": unit,
            "duplicate_edge_policy": duplicate_edge_policy,
            "approximated": approximated,
            "sample_count": sample_count,
            "iterations": iterations,
            "converged": converged,
            "budget_exhausted": budget_exhausted,
            "hub_excluded": hub_excluded,
            "snapshot_label": snapshot_label,
            "cancelled": True,
            "definition": _METRIC_DEFINITIONS[metric],
        },
        "metric": metric,
        "total_nodes": total_nodes,
        "total_edges": total_edges,
        "nodes": [],
        "bridges": [],
        "articulation_points": [],
        "max_k_core": None,
        "max_onion_layer": None,
        "disparity_retained_edges": None,
        "disparity_total_edges": None,
    }


def _metric_sort_key(
    metric: RoleMetricKind,
    nid: str,
    *,
    pagerank_map: dict[str, float],
    hits_hub_map: dict[str, float],
    hits_auth_map: dict[str, float],
    betweenness_map: dict[str, float],
    art_points: set[str],
    bridges_out: list[dict[str, Any]],
    k_core_map: dict[str, int],
    onion_map: dict[str, int],
    edge_disp_score: dict[str, float],
) -> float:
    lookup: dict[str, float] = {
        "pagerank": pagerank_map.get(nid, 0.0),
        "hits_hub": hits_hub_map.get(nid, 0.0),
        "hits_authority": hits_auth_map.get(nid, 0.0),
        "betweenness": betweenness_map.get(nid, 0.0),
        "articulation": (1.0 if nid in art_points else 0.0) * 1000.0 + betweenness_map.get(nid, 0.0),
        "k_core": float(k_core_map.get(nid, 0)),
        "onion": float(onion_map.get(nid, 0)),
        "disparity": edge_disp_score.get(nid, 0.0),
    }
    if metric == "bridge":
        return float(sum(1 for e in bridges_out if e["source"] == nid or e["target"] == nid))
    return lookup[metric]


def _scope_keep_with_parent(
    conn: sqlite3.Connection,
    parent: str | None,
    keep: Callable[[str], bool] | None,
) -> Callable[[str], bool] | None:
    if not parent:
        return keep
    allowed_files = set(files_of_block(conn, parent))
    if keep is None:
        return allowed_files.__contains__
    return lambda rel: keep(rel) and rel in allowed_files


def _run_undirected_metrics(
    pg: _ProjectedGraph,
    *,
    sample_threshold: int,
    sample_k: int | None,
    cancel_event: threading.Event | None,
) -> tuple[dict[str, float], bool, int | None, set[str], set[tuple[str, str]], dict[str, int], dict[str, int], bool]:
    betweenness_map, approximated, sample_count, bt_cancel = _compute_betweenness(
        pg.g_undir,
        sample_threshold=sample_threshold,
        sample_k=sample_k,
        cancel_event=cancel_event,
    )
    if bt_cancel:
        return betweenness_map, approximated, sample_count, set(), set(), {}, {}, True
    art_points, raw_bridges, ab_cancel = _compute_articulation_and_bridges(
        pg.g_undir,
        cancel_event=cancel_event,
    )
    if ab_cancel:
        return betweenness_map, approximated, sample_count, art_points, raw_bridges, {}, {}, True
    k_core_map, onion_map, ko_cancel = _compute_k_core_and_onion(
        pg.g_undir,
        cancel_event=cancel_event,
    )
    return betweenness_map, approximated, sample_count, art_points, raw_bridges, k_core_map, onion_map, ko_cancel


def compute_role_metrics(
    conn: sqlite3.Connection,
    *,
    metric: RoleMetricKind = "pagerank",
    scope: RoleProjectionUnit | str = "file",
    parent: str | None = None,
    graph_direction: RoleGraphDirection | None = None,
    duplicate_edge_policy: DuplicateEdgePolicy = "sum_weight",
    relations: Iterable[str] | str | None = None,
    source: SourcePolicy | None = None,
    keep_file: Callable[[str], bool] | None = None,
    exclude_hubs_percentile: float | None = None,
    limit: int | None = None,
    max_iter: int = 100,
    tol: float = 1e-6,
    sample_threshold: int = 500,
    sample_k: int | None = None,
    disparity_alpha: float = 0.05,
    cancel_event: threading.Event | None = None,
    snapshot_label: str | None = None,
) -> dict[str, Any]:
    """Tính các chỉ số B07 kèm `meta` minh bạch và lọc `SourcePolicy` trước khi tính."""
    unit, effective_dir = _validate_role_request(metric, scope, graph_direction, duplicate_edge_policy)
    keep = _scope_keep_with_parent(conn, parent, _resolve_keep_fn(source, keep_file))
    resolved_rels = _resolve_relations(relations, unit)
    pg = _build_role_graph(
        conn,
        projection_unit=unit,
        relations=resolved_rels,
        duplicate_edge_policy=duplicate_edge_policy,
        keep=keep,
        sanitize_labels=source is not None,
    )
    total_edges = pg.g_dir.number_of_edges() if effective_dir == "directed" else pg.g_undir.number_of_edges()

    if cancel_event is not None and cancel_event.is_set():
        return _cancelled_role_report(
            metric=metric,
            effective_dir=effective_dir,
            unit=unit,
            duplicate_edge_policy=duplicate_edge_policy,
            approximated=False,
            sample_count=None,
            iterations=None,
            converged=None,
            budget_exhausted=False,
            hub_excluded=exclude_hubs_percentile is not None,
            snapshot_label=snapshot_label,
            total_nodes=pg.g_dir.number_of_nodes(),
            total_edges=total_edges,
        )

    hub_excluded = _apply_hub_exclusion(
        pg, effective_dir=effective_dir, exclude_hubs_percentile=exclude_hubs_percentile,
    )
    total_edges = pg.g_dir.number_of_edges() if effective_dir == "directed" else pg.g_undir.number_of_edges()

    iterations: int | None = None
    converged: bool | None = None
    budget_exhausted = False
    approximated = False
    sample_count: int | None = None
    cancelled = False

    pagerank_map: dict[str, float] = {}
    hits_hub_map: dict[str, float] = {}
    hits_auth_map: dict[str, float] = {}
    betweenness_map: dict[str, float] = {}
    art_points: set[str] = set()
    raw_bridges: set[tuple[str, str]] | None = None
    k_core_map: dict[str, int] = {}
    onion_map: dict[str, int] = {}

    if effective_dir == "directed":
        pagerank_map, pr_iters, pr_conv, pr_cancel = _compute_pagerank(
            pg.g_dir, max_iter=max_iter, tol=tol, cancel_event=cancel_event,
        )
        hits_hub_map, hits_auth_map, hits_iters, hits_conv, hits_cancel = _compute_hits(
            pg.g_dir, max_iter=max_iter, tol=tol, cancel_event=cancel_event,
        )
        cancelled = pr_cancel or hits_cancel
        if metric == "pagerank":
            iterations, converged = pr_iters, pr_conv
            budget_exhausted = (not pr_conv) and (not pr_cancel)
        elif metric in ("hits_hub", "hits_authority"):
            iterations, converged = hits_iters, hits_conv
            budget_exhausted = (not hits_conv) and (not hits_cancel)
        if not cancelled:
            betweenness_map, approximated, sample_count, bt_cancel = _compute_betweenness(
                pg.g_dir,
                sample_threshold=sample_threshold,
                sample_k=sample_k,
                cancel_event=cancel_event,
            )
            cancelled = bt_cancel
    else:
        (
            betweenness_map,
            approximated,
            sample_count,
            art_points,
            raw_bridges,
            k_core_map,
            onion_map,
            cancelled,
        ) = _run_undirected_metrics(
            pg,
            sample_threshold=sample_threshold,
            sample_k=sample_k,
            cancel_event=cancel_event,
        )

    if cancelled:
        return _cancelled_role_report(
            metric=metric,
            effective_dir=effective_dir,
            unit=unit,
            duplicate_edge_policy=duplicate_edge_policy,
            approximated=approximated,
            sample_count=sample_count,
            iterations=iterations,
            converged=converged,
            budget_exhausted=budget_exhausted,
            hub_excluded=hub_excluded,
            snapshot_label=snapshot_label,
            total_nodes=pg.g_dir.number_of_nodes(),
            total_edges=total_edges,
        )

    disparity_edges, disp_cancel = _compute_disparity(
        pg,
        directed=(effective_dir == "directed"),
        alpha_threshold=disparity_alpha,
        precomputed_bridges=raw_bridges,
        cancel_event=cancel_event,
    )
    if disp_cancel:
        return _cancelled_role_report(
            metric=metric,
            effective_dir=effective_dir,
            unit=unit,
            duplicate_edge_policy=duplicate_edge_policy,
            approximated=approximated,
            sample_count=sample_count,
            iterations=iterations,
            converged=converged,
            budget_exhausted=budget_exhausted,
            hub_excluded=hub_excluded,
            snapshot_label=snapshot_label,
            total_nodes=pg.g_dir.number_of_nodes(),
            total_edges=total_edges,
        )
    bridges_out = [e for e in disparity_edges if e["is_bridge"]] if effective_dir == "undirected" else []

    edge_disp_score: dict[str, float] = defaultdict(float)
    for e in disparity_edges:
        if e["disparity_retained"]:
            edge_disp_score[e["source"]] += 1.0
            edge_disp_score[e["target"]] += 1.0

    ordered_ids = sorted(
        pg.node_meta.keys(),
        key=lambda nid: (
            -_metric_sort_key(
                metric,
                nid,
                pagerank_map=pagerank_map,
                hits_hub_map=hits_hub_map,
                hits_auth_map=hits_auth_map,
                betweenness_map=betweenness_map,
                art_points=art_points,
                bridges_out=bridges_out,
                k_core_map=k_core_map,
                onion_map=onion_map,
                edge_disp_score=edge_disp_score,
            ),
            nid,
        ),
    )
    n_total = len(ordered_ids)
    items: list[dict[str, Any]] = []
    for rank_idx, nid in enumerate(ordered_ids, start=1):
        meta_n = pg.node_meta[nid]
        pct = round(((n_total - rank_idx) / (n_total - 1)) * 100.0, 2) if n_total > 1 else 100.0
        if unit == "file":
            map_nid = f"file:{nid}"
        elif unit == "module":
            map_nid = f"dir:{nid}"
        else:
            map_nid = nid
        items.append({
            "node_id": nid,
            "map_node_id": map_nid,
            "label": meta_n["label"],
            "kind": meta_n["kind"],
            "file": meta_n["file"],
            "degree": int(pg.g_undir.degree(nid)),
            "in_degree": int(pg.g_dir.in_degree(nid)),
            "out_degree": int(pg.g_dir.out_degree(nid)),
            "pagerank": round(pagerank_map[nid], 8) if nid in pagerank_map else None,
            "hits_hub": round(hits_hub_map[nid], 8) if nid in hits_hub_map else None,
            "hits_authority": round(hits_auth_map[nid], 8) if nid in hits_auth_map else None,
            "betweenness": round(betweenness_map[nid], 8) if nid in betweenness_map else None,
            "is_articulation_point": nid in art_points,
            "k_core": k_core_map.get(nid),
            "onion_layer": onion_map.get(nid),
            "percentile": pct,
            "rank": rank_idx,
        })

    if limit is not None and limit > 0:
        items = items[:limit]

    return {
        "meta": {
            "graph_direction": effective_dir,
            "projection_unit": unit,
            "scope": unit,
            "duplicate_edge_policy": duplicate_edge_policy,
            "approximated": approximated,
            "sample_count": sample_count,
            "iterations": iterations,
            "converged": converged,
            "budget_exhausted": budget_exhausted,
            "hub_excluded": hub_excluded,
            "snapshot_label": snapshot_label,
            "cancelled": False,
            "definition": _METRIC_DEFINITIONS[metric],
        },
        "metric": metric,
        "total_nodes": n_total,
        "total_edges": total_edges,
        "nodes": items,
        "bridges": disparity_edges if metric == "disparity" else bridges_out,
        "articulation_points": sorted(art_points),
        "max_k_core": max(k_core_map.values()) if k_core_map else None,
        "max_onion_layer": max(onion_map.values()) if onion_map else None,
        "disparity_retained_edges": sum(1 for e in disparity_edges if e["disparity_retained"]),
        "disparity_total_edges": len(disparity_edges),
    }


def _assert_hide_allowed(
    conn: sqlite3.Connection,
    requested: list[str],
    *,
    unit: RoleProjectionUnit,
    source: SourcePolicy | None,
) -> None:
    if source is None:
        return
    for req_id in requested:
        if unit == "file" and req_id != EXTERNAL_FILE and not source.allows(req_id):
            raise protected_source()
        if unit == "module" and not source.allows(req_id, directory=True):
            raise protected_source()
        if unit == "symbol":
            row = conn.execute(
                "SELECT t.duong_dan_tuong_doi FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
                " WHERE n.id_nut = ? LIMIT 1",
                (req_id,),
            ).fetchone()
            if row is not None and row[0] and row[0] != EXTERNAL_FILE and not source.allows(str(row[0])):
                raise protected_source()


def _find_disconnected_nodes(
    g_before: nx.Graph,
    g_after: nx.Graph,
    hidden_set: set[str],
) -> list[str]:
    disconnected: set[str] = set()
    for comp in nx.connected_components(g_before):
        if not (comp & hidden_set):
            continue
        remaining = comp - hidden_set
        if not remaining:
            continue
        sub_comps = [sorted(sc) for sc in nx.connected_components(g_after.subgraph(remaining))]
        if len(sub_comps) <= 1:
            continue
        sub_comps.sort(key=lambda sc: (-len(sc), sc[0]))
        if len(sub_comps[0]) == 1:
            for sc in sub_comps:
                disconnected.update(sc)
        else:
            for sc in sub_comps[1:]:
                disconnected.update(sc)
    return sorted(disconnected)


def simulate_hide_node(
    conn: sqlite3.Connection,
    node_ids: str | Iterable[str],
    *,
    scope: RoleProjectionUnit | str = "file",
    parent: str | None = None,
    duplicate_edge_policy: DuplicateEdgePolicy = "sum_weight",
    relations: Iterable[str] | str | None = None,
    source: SourcePolicy | None = None,
    keep_file: Callable[[str], bool] | None = None,
) -> dict[str, Any]:
    """Mô phỏng ẩn một hoặc nhiều nút và đo thay đổi thành phần liên thông + cạnh đứt gãy (B07)."""
    if scope not in _VALID_UNITS:
        raise ValueError(f"Đơn vị chiếu không hợp lệ: {scope!r}")
    if duplicate_edge_policy not in _VALID_DUP_POLICIES:
        raise ValueError(f"duplicate_edge_policy không hợp lệ: {duplicate_edge_policy!r}")

    unit: RoleProjectionUnit = scope  # type: ignore[assignment]
    raw_ids = [node_ids] if isinstance(node_ids, str) else list(node_ids)
    requested: list[str] = []
    for x in raw_ids:
        item = str(x).strip()
        if not item:
            continue
        if unit == "file" and item.startswith("file:"):
            item = item[len("file:"):]
        elif unit == "module" and item.startswith("dir:"):
            item = item[len("dir:"):]
        requested.append(item)
    _assert_hide_allowed(conn, requested, unit=unit, source=source)

    keep = _scope_keep_with_parent(conn, parent, _resolve_keep_fn(source, keep_file))
    resolved_rels = _resolve_relations(relations, unit)
    pg = _build_role_graph(
        conn,
        projection_unit=unit,
        relations=resolved_rels,
        duplicate_edge_policy=duplicate_edge_policy,
        keep=keep,
        sanitize_labels=source is not None,
    )

    hidden_set = {nid for nid in requested if nid in pg.g_undir}
    components_before = nx.number_connected_components(pg.g_undir) if pg.g_undir.number_of_nodes() > 0 else 0

    if duplicate_edge_policy == "preserve":
        broken_edges = sum(mult for (a, b), mult in pg.undir_mult.items() if a in hidden_set or b in hidden_set)
    else:
        broken_edges = sum(1 for a, b in pg.g_undir.edges() if a in hidden_set or b in hidden_set)

    g_after = pg.g_undir.copy()
    g_after.remove_nodes_from(hidden_set)
    components_after = nx.number_connected_components(g_after) if g_after.number_of_nodes() > 0 else 0
    disconnected_node_ids = _find_disconnected_nodes(pg.g_undir, g_after, hidden_set)

    return {
        "hidden_node_ids": sorted(hidden_set),
        "components_before": components_before,
        "components_after": components_after,
        "broken_edges": broken_edges,
        "disconnected_node_ids": disconnected_node_ids,
        "meta": {
            "graph_direction": "undirected",
            "projection_unit": unit,
            "scope": unit,
            "duplicate_edge_policy": duplicate_edge_policy,
            "approximated": False,
            "sample_count": None,
            "iterations": None,
            "converged": None,
            "budget_exhausted": False,
            "hub_excluded": False,
            "snapshot_label": None,
            "cancelled": False,
            "definition": "Mô phỏng ẩn nút trên đồ thị vô hướng để đo phân mảnh thành phần liên thông.",
        },
    }
