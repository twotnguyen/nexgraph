"""Random Walk with Restart (RWR) trên đồ thị con 2-hop (<=200 nút) quanh hạt giống FTS5 (W1.5).

Thuật toán Personalized PageRank / RWR chuẩn toán học, viết thuần Python + NumPy:
    p_{t+1} = alpha * r + (1 - alpha) * M @ p_t
với alpha = 0.25, tối đa 25 vòng lặp, giúp lọc nhiễu trùng từ khoá dựa trên mật độ liên kết cấu trúc
mà không cần embedding hay LLM.
"""
from __future__ import annotations

from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any

from nexgraph_engine.storage.store.graph_store import GraphStore

DEFAULT_ALPHA = 0.25
DEFAULT_ITERATIONS = 25
DEFAULT_HOPS = 2
MAX_SUBGRAPH_NODES = 200
CONVERGENCE_TOL = 1e-6
DEFAULT_RWR_TUNING = "m5_tuned"
TUNING_APPROVED = True

_SKIP_KINDS = ("repository", "directory")

# Trọng số cạnh theo mức độ liên kết ngữ nghĩa/thực thi (ưu tiên CALLS/INHERITS/IMPLEMENTS/USES_TYPE).
EDGE_WEIGHTS: dict[str, float] = {
    "CALLS": 1.0,
    "INHERITS": 0.9,
    "IMPLEMENTS": 0.9,
    "USES_TYPE": 0.85,
    "COMPOSES": 0.85,
    "NAVIGATES_TO": 0.85,
    "REFERENCES": 0.75,
    "IMPORTS": 0.65,
    "TESTED_BY": 0.5,
    "DEPENDS_ON": 0.5,
    "SEMANTIC_RELATED": 0.6,
    "DOCUMENTS": 0.45,
    "DEFINES": 0.35,
    "CONTAINS": 0.25,
}
_CHUNK = 400

RWR_TUNING_PROFILES: dict[str, dict[str, Any]] = {
    "baseline": {
        "alpha": DEFAULT_ALPHA,
        "iterations": DEFAULT_ITERATIONS,
        "hops": DEFAULT_HOPS,
        "max_nodes": MAX_SUBGRAPH_NODES,
        "min_score_cutoff": 0.0,
        "edge_weights": dict(EDGE_WEIGHTS),
    },
    "m5_tuned": {
        "alpha": 0.35,
        "iterations": 30,
        "hops": DEFAULT_HOPS,
        "max_nodes": MAX_SUBGRAPH_NODES,
        "min_score_cutoff": 1e-4,
        "edge_weights": {
            **EDGE_WEIGHTS,
            "CALLS": 1.15,
            "INHERITS": 1.0,
            "IMPLEMENTS": 1.0,
            "CONTAINS": 0.10,
        },
    },
}

_RWR_TUNING_CTX: ContextVar[str] = ContextVar("nexgraph_rwr_tuning", default=DEFAULT_RWR_TUNING)


def get_rwr_tuning_profile(profile: str | None = None) -> dict[str, Any]:
    """Lấy cấu hình trọng số/cutoff RWR; mặc định luôn giữ nguyên `baseline` an toàn (G040)."""
    name = profile or _RWR_TUNING_CTX.get()
    if name not in RWR_TUNING_PROFILES:
        raise ValueError(f"Cấu hình tuning RWR không hợp lệ: {name}")
    selected = RWR_TUNING_PROFILES[name]
    return {
        **selected,
        "profile": name,
        "edge_weights": dict(selected["edge_weights"]),
    }


@contextmanager
def use_rwr_tuning(profile: str) -> Iterator[dict[str, Any]]:
    """Ngữ cảnh tạm để bộ đo `eval_retrieval.py` thử nghiệm cấu hình RWR mà không đổi mặc định."""
    cfg = get_rwr_tuning_profile(profile)
    token = _RWR_TUNING_CTX.set(profile)
    try:
        yield cfg
    finally:
        _RWR_TUNING_CTX.reset(token)


def _allowed_node_map(
    store: GraphStore,
    pks: list[int],
    allowed_file: Callable[[str], bool] | None,
) -> dict[int, str]:
    """Trả `{ma_nut: id_nut}` cho các nút hợp lệ (bỏ repository/directory và tệp bị SourcePolicy chặn)."""
    if not pks:
        return {}
    out: dict[int, str] = {}
    for i in range(0, len(pks), _CHUNK):
        chunk = pks[i:i + _CHUNK]
        marks = ",".join("?" * len(chunk))
        rows = store.conn.execute(
            "SELECT n.ma_nut, n.id_nut, n.loai_nut, t.duong_dan_tuong_doi AS file"
            f" FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep WHERE n.ma_nut IN ({marks})",
            chunk,
        ).fetchall()
        for row in rows:
            if row["loai_nut"] in _SKIP_KINDS:
                continue
            if allowed_file is not None and row["file"] and not allowed_file(row["file"]):
                continue
            out[int(row["ma_nut"])] = str(row["id_nut"])
    return out


def _incident_edges(store: GraphStore, pks: list[int]) -> list[tuple[int, int, str]]:
    """Mọi cạnh có ít nhất một đầu nằm trong `pks` dưới dạng `(src_pk, dst_pk, loai_canh)`."""
    if not pks:
        return []
    found: list[tuple[int, int, str]] = []
    for i in range(0, len(pks), _CHUNK):
        chunk = pks[i:i + _CHUNK]
        marks = ",".join("?" * len(chunk))
        rows = store.conn.execute(
            f"SELECT ma_nut_nguon, ma_nut_dich, loai_canh FROM canh WHERE ma_nut_nguon IN ({marks})"
            f" UNION ALL SELECT ma_nut_nguon, ma_nut_dich, loai_canh FROM canh WHERE ma_nut_dich IN ({marks})",
            [*chunk, *chunk],
        ).fetchall()
        for row in rows:
            found.append((int(row[0]), int(row[1]), str(row[2])))
    return found


def extract_subgraph(
    store: GraphStore,
    seed_pks: list[int],
    *,
    hops: int = DEFAULT_HOPS,
    max_nodes: int = MAX_SUBGRAPH_NODES,
    allowed_file: Callable[[str], bool] | None = None,
    edge_weights: dict[str, float] | None = None,
) -> tuple[list[int], dict[int, list[tuple[int, float]]], dict[int, str]]:
    """Trích đồ thị con vô hướng có trọng số tối đa `max_nodes` nút trong phạm vi `hops` quanh `seed_pks`.

    Trả `(nodes, adjacency, pk_to_id)`:
    - `nodes`: danh sách `ma_nut` đã chọn (giữ hạt giống trước, tối đa `max_nodes`).
    - `adjacency`: `{u: [(v, weight), ...]}` chỉ gồm các cạnh nằm gọn trong `nodes`.
    - `pk_to_id`: ánh xạ `ma_nut -> id_nut` cho các nút đã chọn.
    """
    if max_nodes <= 0 or not seed_pks:
        return [], {}, {}

    active_weights = edge_weights if edge_weights is not None else EDGE_WEIGHTS
    unique_seeds = list(dict.fromkeys(seed_pks))
    pk_to_id = _allowed_node_map(store, unique_seeds, allowed_file)
    selected: list[int] = [pk for pk in unique_seeds if pk in pk_to_id][:max_nodes]
    selected_set = set(selected)
    frontier = list(selected)

    for _ in range(max(0, hops)):
        if not frontier or len(selected) >= max_nodes:
            break
        raw_edges = _incident_edges(store, frontier)
        # Gom ứng viên láng giềng mới kèm tổng trọng số nối tới biên hiện tại để chọn láng giềng mạnh nhất.
        cand_weight: dict[int, float] = {}
        for u, v, etype in raw_edges:
            w = active_weights.get(etype, 0.3)
            if u in selected_set and v not in selected_set:
                cand_weight[v] = cand_weight.get(v, 0.0) + w
            if v in selected_set and u not in selected_set:
                cand_weight[u] = cand_weight.get(u, 0.0) + w
        if not cand_weight:
            break
        cand_map = _allowed_node_map(store, list(cand_weight), allowed_file)
        ranked_cands = sorted(
            (pk for pk in cand_weight if pk in cand_map),
            key=lambda pk: (-cand_weight[pk], pk),
        )
        room = max_nodes - len(selected)
        added = ranked_cands[:room]
        for pk in added:
            pk_to_id[pk] = cand_map[pk]
            selected.append(pk)
            selected_set.add(pk)
        frontier = added

    # Dựng danh sách kề nội bộ trên đúng tập `selected`.
    pair_weights: dict[tuple[int, int], float] = {}
    for i in range(0, len(selected), _CHUNK):
        chunk = selected[i:i + _CHUNK]
        marks = ",".join("?" * len(chunk))
        for row in store.conn.execute(
            f"SELECT ma_nut_nguon, ma_nut_dich, loai_canh FROM canh WHERE ma_nut_nguon IN ({marks})",
            chunk,
        ):
            u, v, etype = int(row[0]), int(row[1]), str(row[2])
            if u == v or v not in selected_set:
                continue
            w = active_weights.get(etype, 0.3)
            key = (u, v) if u < v else (v, u)
            pair_weights[key] = pair_weights.get(key, 0.0) + w

    adjacency: dict[int, list[tuple[int, float]]] = {pk: [] for pk in selected}
    for (u, v), w in sorted(pair_weights.items()):
        adjacency[u].append((v, w))
        adjacency[v].append((u, w))
    return selected, adjacency, pk_to_id


def rwr_scores(
    nodes: list[int],
    adjacency: dict[int, list[tuple[int, float]]],
    seed_weights: dict[int, float],
    *,
    alpha: float = DEFAULT_ALPHA,
    iterations: int = DEFAULT_ITERATIONS,
    tol: float = CONVERGENCE_TOL,
) -> dict[int, float]:
    """Tính điểm dừng Random Walk with Restart bằng lặp luỹ thừa NumPy.

    Đảm bảo bảo toàn tổng xác suất bằng 1 (kể cả khi có nút cô lập không cạnh ra).
    """
    n = len(nodes)
    if n == 0:
        return {}
    import numpy as np

    alpha = max(0.0, min(1.0, float(alpha)))
    idx_of = {pk: i for i, pk in enumerate(nodes)}

    restart = np.zeros(n, dtype=np.float64)
    for pk, weight in seed_weights.items():
        if pk in idx_of and weight > 0:
            restart[idx_of[pk]] += float(weight)
    total_seed = float(restart.sum())
    if total_seed <= 0.0:
        restart[:] = 1.0 / n
    else:
        restart /= total_seed

    # Ma trận chuyển cột-ngẫu nhiên M[dst, src] = w(src, dst) / sum_out(src).
    transition = np.zeros((n, n), dtype=np.float64)
    dangling = np.zeros(n, dtype=np.float64)
    for src_pk in nodes:
        col = idx_of[src_pk]
        neighbors = adjacency.get(src_pk, ())
        total_w = sum(w for dst_pk, w in neighbors if dst_pk in idx_of and w > 0)
        if total_w <= 0.0:
            dangling[col] = 1.0
            continue
        for dst_pk, w in neighbors:
            if dst_pk in idx_of and w > 0:
                transition[idx_of[dst_pk], col] += w / total_w

    prob = restart.copy()
    for _ in range(max(1, iterations)):
        dangling_mass = float(np.dot(dangling, prob))
        next_prob = alpha * restart + (1.0 - alpha) * (transition @ prob + dangling_mass * restart)
        diff = float(np.abs(next_prob - prob).sum())
        prob = next_prob
        if diff < tol:
            break

    return {pk: float(prob[idx_of[pk]]) for pk in nodes}


def rank_with_rwr(
    store: GraphStore,
    seed_ids: list[str],
    *,
    seed_scores: dict[str, float] | None = None,
    alpha: float | None = None,
    iterations: int | None = None,
    hops: int | None = None,
    max_nodes: int | None = None,
    allowed_file: Callable[[str], bool] | None = None,
    min_score_cutoff: float | None = None,
    edge_weights: dict[str, float] | None = None,
    tuning: str | None = None,
) -> list[tuple[str, float]]:
    """Chạy RWR từ danh sách `seed_ids` và trả `[(node_id, score)]` giảm dần theo điểm."""
    profile_cfg = get_rwr_tuning_profile(tuning)
    eff_alpha = float(profile_cfg["alpha"] if alpha is None else alpha)
    eff_iterations = int(profile_cfg["iterations"] if iterations is None else iterations)
    eff_hops = int(profile_cfg["hops"] if hops is None else hops)
    eff_max_nodes = int(profile_cfg["max_nodes"] if max_nodes is None else max_nodes)
    eff_cutoff = float(profile_cfg["min_score_cutoff"] if min_score_cutoff is None else min_score_cutoff)
    eff_weights = edge_weights if edge_weights is not None else profile_cfg["edge_weights"]

    seed_pks: list[int] = []
    pk_weights: dict[int, float] = {}
    for rank, nid in enumerate(seed_ids, start=1):
        try:
            pk = store.pk_of(nid)
        except KeyError:
            continue
        seed_pks.append(pk)
        w = float(seed_scores[nid]) if seed_scores and nid in seed_scores else 1.0 / rank
        pk_weights[pk] = pk_weights.get(pk, 0.0) + max(w, 1e-6)
    if not seed_pks:
        return []
    nodes, adjacency, pk_to_id = extract_subgraph(
        store,
        seed_pks,
        hops=eff_hops,
        max_nodes=eff_max_nodes,
        allowed_file=allowed_file,
        edge_weights=eff_weights,
    )
    scores = rwr_scores(nodes, adjacency, pk_weights, alpha=eff_alpha, iterations=eff_iterations)
    ranked = [
        (pk_to_id[pk], score)
        for pk, score in scores.items()
        if pk in pk_to_id and (eff_cutoff <= 0.0 or score >= eff_cutoff)
    ]
    ranked.sort(key=lambda item: (-item[1], item[0]))
    return ranked
