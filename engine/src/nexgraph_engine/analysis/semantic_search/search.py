"""Tìm kiếm ngữ nghĩa cục bộ: cosine brute-force trên kho vector riêng + hợp nhất RRF với FTS5."""
from __future__ import annotations

import threading
from collections import OrderedDict
from contextlib import closing
from pathlib import Path

from nexgraph_engine.analysis.query.context import rrf
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.analysis.semantic_search.catalog import DEFAULT_MODEL, EmbeddingModelDef, find_model, model_dir_for, model_status, models_root
from nexgraph_engine.analysis.semantic_search.encoder import Encoder, get_encoder
from nexgraph_engine.analysis.semantic_search.index import is_enabled, open_vectors_db, vector_weight, vectors_db_path
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Node

VECTOR_CANDIDATES = 80
_MATRIX_CACHE: OrderedDict[str, tuple[tuple[int, int], list[str], object]] = OrderedDict()
_MATRIX_LOCK = threading.Lock()
_MAX_CACHE = 6


class SemanticSearchUnavailable(ValueError):
    """Tìm kiếm ngữ nghĩa chưa bật hoặc chưa có model — trả lỗi 400 rõ ràng, không âm thầm đổi sang keyword."""


def _load_matrix(vectors_path: Path, model_id: str):
    import numpy as np

    key = str(Path(vectors_path).resolve()) + ":" + model_id
    with closing(open_vectors_db(vectors_path)) as conn:
        row = conn.execute("SELECT count(*) AS n, coalesce(max(cap_nhat_luc), 0) AS ts FROM nut_vec WHERE mo_hinh = ?", (model_id,)).fetchone()
        signature = (int(row["n"]), int(row["ts"]))
        with _MATRIX_LOCK:
            cached = _MATRIX_CACHE.get(key)
            if cached is not None and cached[0] == signature:
                _MATRIX_CACHE.move_to_end(key)
                return cached[1], cached[2]
        rows = conn.execute("SELECT id_nut, vec, chieu FROM nut_vec WHERE mo_hinh = ? ORDER BY id_nut", (model_id,)).fetchall()
    ids = [str(item["id_nut"]) for item in rows]
    if not rows:
        matrix = np.zeros((0, 0), dtype=np.float32)
    else:
        matrix = np.vstack([np.frombuffer(item["vec"], dtype="<f4") for item in rows]).astype(np.float32, copy=False)
    with _MATRIX_LOCK:
        _MATRIX_CACHE[key] = (signature, ids, matrix)
        _MATRIX_CACHE.move_to_end(key)
        while len(_MATRIX_CACHE) > _MAX_CACHE:
            _MATRIX_CACHE.popitem(last=False)
    return ids, matrix


def clear_matrix_cache() -> None:
    with _MATRIX_LOCK:
        _MATRIX_CACHE.clear()


def _ranked_ids(
    store: GraphStore,
    root: Path,
    query: str,
    *,
    data_dir: Path,
    project_id: str | None,
    source: SourcePolicy | None,
    limit: int,
    kinds: set[NodeKind] | None = None,
) -> tuple[list[tuple[str, float]], float]:
    pid = project_id or store.project_id()
    if not pid:
        raise SemanticSearchUnavailable("Dự án chưa có mã định danh cho tìm kiếm ngữ nghĩa")
    vectors_path = vectors_db_path(Path(data_dir), pid)
    if not vectors_path.is_file():
        raise SemanticSearchUnavailable("Tìm kiếm ngữ nghĩa chưa bật cho dự án này. Hãy bật trong Cài đặt dự án.")
    with closing(open_vectors_db(vectors_path)) as conn:
        if not is_enabled(conn):
            raise SemanticSearchUnavailable("Tìm kiếm ngữ nghĩa đang tắt cho dự án này. Hãy bật trong Cài đặt dự án.")
        config = conn.execute("SELECT khoa, gia_tri FROM cau_hinh").fetchall()
        cfg = {str(row["khoa"]): str(row["gia_tri"]) for row in config}
        weight = vector_weight(conn)
    model: EmbeddingModelDef = find_model(cfg.get("mo_hinh") or DEFAULT_MODEL.id)
    root_models = models_root(Path(data_dir))
    status = model_status(model, root_models)
    if not status["installed"]:
        raise SemanticSearchUnavailable("Chưa tải model tìm kiếm ngữ nghĩa. Hãy tải model trong Cài đặt dự án.")
    encoder: Encoder = get_encoder(model, model_dir_for(model, root_models))
    vector = encoder.encode([query], query=True)[0]
    import numpy as np

    ids, matrix = _load_matrix(vectors_path, model.id)
    if not ids:
        return [], weight
    arr = np.asarray(vector, dtype=np.float32).reshape(-1)
    if arr.size != matrix.shape[1]:
        raise SemanticSearchUnavailable("Chiều vector trong kho không khớp model hiện tại. Hãy nhúng lại.")
    norms = np.linalg.norm(matrix, axis=1)
    scores = (matrix @ arr) / np.clip(norms * max(float(np.linalg.norm(arr)), 1e-12), 1e-12, None)
    order = np.argsort(-scores)[: max(limit * 3, VECTOR_CANDIDATES)]
    out: list[tuple[str, float]] = []
    for idx in order:
        nid = ids[int(idx)]
        node = store.get_node(nid)
        if node is None:
            continue
        if kinds is not None and node.kind not in kinds:
            continue
        if source is not None and node.file is not None and not source.allows(node.file):
            continue
        out.append((nid, round(float(scores[int(idx)]), 6)))
        if len(out) >= limit:
            break
    return out, weight


def semantic_rank_ids(
    store: GraphStore,
    root: Path,
    query: str,
    *,
    data_dir: Path,
    project_id: str | None = None,
    source: SourcePolicy | None = None,
    limit: int = 50,
    kinds: set[NodeKind] | None = None,
) -> tuple[list[str], float]:
    """Id nút xếp theo cosine (đã lọc nguồn/loại) + trọng số RRF cấu hình; lỗi rõ nếu chưa bật/chưa có model."""
    ranked, weight = _ranked_ids(store, root, query, data_dir=data_dir, project_id=project_id, source=source, limit=limit, kinds=kinds)
    return [nid for nid, _score in ranked], weight


def semantic_hits(
    store: GraphStore,
    root: Path,
    query: str,
    *,
    data_dir: Path,
    project_id: str | None = None,
    source: SourcePolicy | None = None,
    limit: int = 20,
    kinds: set[NodeKind] | None = None,
) -> list[tuple[Node, float]]:
    hits, _weight = semantic_hits_weighted(
        store, root, query, data_dir=data_dir, project_id=project_id, source=source, limit=limit, kinds=kinds)
    return hits


def semantic_hits_weighted(
    store: GraphStore,
    root: Path,
    query: str,
    *,
    data_dir: Path,
    project_id: str | None = None,
    source: SourcePolicy | None = None,
    limit: int = 20,
    kinds: set[NodeKind] | None = None,
) -> tuple[list[tuple[Node, float]], float]:
    ranked, weight = _ranked_ids(store, root, query, data_dir=data_dir, project_id=project_id, source=source, limit=limit, kinds=kinds)
    out: list[tuple[Node, float]] = []
    for nid, score in ranked:
        node = store.get_node(nid)
        if node is not None:
            out.append((node, score))
    return out, weight


def merge_hybrid(keyword: list[tuple[Node, float]], vector: list[tuple[Node, float]], weight: float, limit: int) -> list[tuple[Node, float]]:
    """Hợp nhất FTS5 và vector bằng RRF; thứ tự tất định, trọng số vector lấy từ cấu hình dự án."""
    nodes: dict[str, Node] = {node.id: node for node, _ in keyword}
    nodes.update({node.id: node for node, _ in vector})
    merged = rrf({"search": [node.id for node, _ in keyword], "vector": [node.id for node, _ in vector]},
                 {"search": 1.0, "vector": weight})
    return [(nodes[nid], round(score, 6)) for nid, score, _reasons in merged if nid in nodes][:limit]
