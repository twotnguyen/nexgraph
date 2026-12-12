"""Phát hiện cộng đồng mặc định bằng Leiden (`graspologic-native`, seed cố định, fallback Louvain — 2B).

Chạy trực tiếp trên đồ thị cấp tệp trong SQLite cho cả lập chỉ mục lần đầu (`Indexer`), cập nhật
tăng dần (`legacy_refresh` / `refresh_service` Pha 2) và `POST /communities` (`recluster`).
"""
from __future__ import annotations

import logging
import posixpath
from collections import Counter, defaultdict
from typing import Literal

import networkx as nx

from nexgraph_engine.analysis.arch.communities import (
    MIN_FILES,
    _SEED,
    _ai_name,
    _cohesion,
    _name,
    file_graph,
)
from nexgraph_engine.storage.store.graph_store import GraphStore

logger = logging.getLogger(__name__)


def _partition_leiden(g: nx.Graph, *, seed: int = _SEED) -> list[list[str]]:
    """Phân hoạch cộng đồng tất định bằng `graspologic_native.leiden` trên danh sách cạnh đã sắp xếp."""
    import graspologic_native as gn

    edges: list[tuple[str, str, float]] = sorted(
        (min(str(a), str(b)), max(str(a), str(b)), float(w or 1.0))
        for a, b, w in g.edges(data="weight")
        if str(a) != str(b)
    )
    if not edges:
        return []
    _quality, mapping = gn.leiden(
        edges,
        resolution=1.0,
        randomness=0.001,
        iterations=1,
        use_modularity=True,
        seed=seed,
        trials=1,
    )
    buckets: dict[int, list[str]] = defaultdict(list)
    for node, cid in mapping.items():
        buckets[int(cid)].append(str(node))
    return [sorted(members) for members in buckets.values() if len(members) >= MIN_FILES]


def _partition_louvain(g: nx.Graph, *, seed: int = _SEED) -> list[list[str]]:
    return [
        sorted(str(x) for x in c)
        for c in nx.community.louvain_communities(g, weight="weight", seed=seed)
        if len(c) >= MIN_FILES
    ]


def partition_file_graph(
    g: nx.Graph,
    *,
    algorithm: Literal["leiden", "louvain"] = "leiden",
    seed: int = _SEED,
) -> tuple[list[list[str]], str]:
    """Trả `(danh_sách_cụm_đã_sắp_xếp, tên_thuật_toán_đã_dùng)`."""
    if g.number_of_nodes() < MIN_FILES or g.number_of_edges() == 0:
        return [], algorithm
    used_algo = algorithm
    if algorithm == "leiden":
        try:
            groups = _partition_leiden(g, seed=seed)
        except Exception:  # noqa: BLE001 — fallback an toàn về Louvain khi thiếu graspologic-native
            logger.debug("Leiden không khả dụng; lùi về Louvain", exc_info=True)
            groups = _partition_louvain(g, seed=seed)
            used_algo = "louvain"
    else:
        groups = _partition_louvain(g, seed=seed)
    groups.sort(key=lambda c: (c[0], len(c)))
    return groups, used_algo


def detect_communities(
    store: GraphStore,
    *,
    algorithm: Literal["leiden", "louvain"] = "leiden",
) -> int:
    """Phát hiện cộng đồng trên đồ thị tệp trong SQLite (mặc định Leiden, fallback Louvain) và ghi vào `khoi_kien_truc`."""
    store.clear_communities()
    g = file_graph(store.conn)
    if g.number_of_nodes() < MIN_FILES:
        return 0
    groups, _used = partition_file_graph(g, algorithm=algorithm, seed=_SEED)
    if not groups:
        return 0
    dir_counts: Counter[str] = Counter(
        posixpath.dirname(r[0]) for r in store.conn.execute("SELECT duong_dan_tuong_doi FROM tep")
    )
    used: Counter[str] = Counter()
    for files in groups:
        name = _ai_name(store, files) or _name(files, g, dir_counts)
        used[name] += 1
        if used[name] > 1:
            name = f"{name} {used[name]}"
        store.add_community(name, _cohesion(set(files), g), files)
    store.commit()
    return len(groups)
