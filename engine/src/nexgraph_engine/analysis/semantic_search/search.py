"""Tìm kiếm ngữ nghĩa cục bộ: cosine brute-force trên kho vector riêng + hợp nhất RRF với FTS5."""
from __future__ import annotations

import threading
from collections import OrderedDict
from collections.abc import Iterable, Iterator
from contextlib import closing, contextmanager
from contextvars import ContextVar
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.analysis.semantic_search.catalog import (
    DEFAULT_MODEL,
    EmbeddingModelDef,
    find_model,
    model_dir_for,
    model_status,
    models_root,
)
from nexgraph_engine.analysis.semantic_search.cursor import (
    decode_cursor,
    graph_revision,
    index_fingerprint_for,
    normalize_cursor_input,
    normalize_scope,
    options_digest,
    paginate_with_cursor,
    policy_digest,
    query_digest,
    validate_cursor,
)
from nexgraph_engine.analysis.semantic_search.encoder import Encoder, get_encoder
from nexgraph_engine.analysis.semantic_search.index import (
    compute_index_fingerprint,
    get_config,
    is_enabled,
    open_vectors_db,
    vector_weight,
    vectors_db_path,
)
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.core.text.fusion import compound_match_boost, hub_bias_penalty, rrf_explain
from nexgraph_engine.core.text.sanitize import escape_display_identifier
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.json_v1 import node_json
from nexgraph_engine.storage.store.models import Node
from nexgraph_engine.storage.store.search import build_match_query, search as fts_search

VECTOR_CANDIDATES = 80
DEFAULT_SEARCH_TUNING = "baseline"
TUNING_APPROVED = False
SEARCH_TUNING_PROFILES: dict[str, dict[str, Any]] = {
    "baseline": {
        "rrf_k": 60,
        "search_weight": 1.0,
        "vector_weight_scale": 1.0,
        "compound_boost_scale": 1.0,
        "score_cutoff": 0.0,
    },
    "m5_tuned": {
        "rrf_k": 45,
        "search_weight": 1.0,
        "vector_weight_scale": 1.2,
        "compound_boost_scale": 1.15,
        "score_cutoff": 0.005,
    },
}
_SEARCH_TUNING_CTX: ContextVar[str] = ContextVar("nexgraph_search_tuning", default=DEFAULT_SEARCH_TUNING)
_MATRIX_CACHE: OrderedDict[str, tuple[tuple[int, int, str | None], list[str], object, int]] = OrderedDict()
_MATRIX_LOCK = threading.Lock()
_MAX_CACHE = 6


def get_search_tuning_profile(profile: str | None = None) -> dict[str, Any]:
    """Lấy cấu hình trọng số/cutoff cho tìm kiếm lai; mặc định luôn giữ `baseline` an toàn (G040)."""
    name = profile or _SEARCH_TUNING_CTX.get()
    if name not in SEARCH_TUNING_PROFILES:
        raise ValueError(f"Cấu hình tuning tìm kiếm không hợp lệ: {name}")
    return {"profile": name, **SEARCH_TUNING_PROFILES[name]}


@contextmanager
def use_search_tuning(profile: str) -> Iterator[dict[str, Any]]:
    """Ngữ cảnh tạm để bộ đo `eval_retrieval.py` thử nghiệm cấu hình tuning mà không đổi mặc định."""
    cfg = get_search_tuning_profile(profile)
    token = _SEARCH_TUNING_CTX.set(profile)
    try:
        yield cfg
    finally:
        _SEARCH_TUNING_CTX.reset(token)


class SemanticSearchUnavailable(ValueError):
    """Tìm kiếm ngữ nghĩa chưa bật hoặc chưa có model — trả lỗi 400 rõ ràng, không âm thầm đổi sang keyword."""


def _is_compatible_row(
    row: Any,
    *,
    model_id: str,
    expected_dim: int | None,
    expected_encoder_version: str | None,
) -> bool:
    if str(row["mo_hinh"]) != model_id:
        return False
    dim = int(row["chieu"])
    if expected_dim is not None and dim != expected_dim:
        return False
    row_enc = row["encoder_version"]
    if row_enc is not None and expected_encoder_version is not None and str(row_enc) != str(expected_encoder_version):
        return False
    vec = row["vec"]
    return isinstance(vec, (bytes, bytearray, memoryview)) and len(vec) == dim * 4


def _load_matrix(
    vectors_path: Path,
    model_id: str,
    *,
    expected_dim: int | None = None,
    expected_encoder_version: str | None = None,
):
    import numpy as np

    key = f"{Path(vectors_path).resolve()}:{model_id}:{expected_dim}:{expected_encoder_version or ''}"
    with closing(open_vectors_db(vectors_path)) as conn:
        agg = conn.execute(
            "SELECT count(*) AS n, coalesce(max(cap_nhat_luc), 0) AS ts FROM nut_vec"
        ).fetchone()
        fp = compute_index_fingerprint(conn)
        signature = (int(agg["n"]), int(agg["ts"]), fp)
        with _MATRIX_LOCK:
            cached = _MATRIX_CACHE.get(key)
            if cached is not None and cached[0] == signature:
                _MATRIX_CACHE.move_to_end(key)
                return cached[1], cached[2], cached[3]
        rows = conn.execute(
            "SELECT id_nut, mo_hinh, chieu, vec, encoder_version FROM nut_vec ORDER BY id_nut"
        ).fetchall()

    ids: list[str] = []
    vectors: list[Any] = []
    incompatible_count = 0
    for item in rows:
        if not _is_compatible_row(
            item,
            model_id=model_id,
            expected_dim=expected_dim,
            expected_encoder_version=expected_encoder_version,
        ):
            incompatible_count += 1
            continue
        ids.append(str(item["id_nut"]))
        vectors.append(np.frombuffer(item["vec"], dtype="<f4"))

    if not vectors:
        matrix = np.zeros((0, 0), dtype=np.float32)
    else:
        matrix = np.vstack(vectors).astype(np.float32, copy=False)
    with _MATRIX_LOCK:
        _MATRIX_CACHE[key] = (signature, ids, matrix, incompatible_count)
        _MATRIX_CACHE.move_to_end(key)
        while len(_MATRIX_CACHE) > _MAX_CACHE:
            _MATRIX_CACHE.popitem(last=False)
    return ids, matrix, incompatible_count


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
        cfg = get_config(conn)
        weight = vector_weight(conn)
    model: EmbeddingModelDef = find_model(cfg.get("mo_hinh") or DEFAULT_MODEL.id)
    if cfg.get("chieu"):
        try:
            cfg_dim = int(cfg["chieu"])
        except ValueError as exc:
            raise SemanticSearchUnavailable("Cấu hình chiều vector trong kho không hợp lệ.") from exc
        if cfg_dim != model.dim:
            raise SemanticSearchUnavailable("Chiều vector trong kho không khớp model hiện tại. Hãy nhúng lại.")
    root_models = models_root(Path(data_dir))
    status = model_status(model, root_models)
    if not status["installed"]:
        raise SemanticSearchUnavailable("Chưa tải model tìm kiếm ngữ nghĩa. Hãy tải model trong Cài đặt dự án.")
    encoder: Encoder = get_encoder(model, model_dir_for(model, root_models))
    expected_enc = getattr(encoder, "encoder_version", None) or cfg.get("encoder_version")
    vector = encoder.encode([query], query=True)[0]
    import numpy as np

    ids, matrix, incompatible_count = _load_matrix(
        vectors_path,
        model.id,
        expected_dim=model.dim,
        expected_encoder_version=expected_enc,
    )
    if not ids:
        if incompatible_count > 0:
            raise SemanticSearchUnavailable("Kho vector không có vector tương thích với model/encoder hiện tại. Hãy nhúng lại.")
        return [], weight
    arr = np.asarray(vector, dtype=np.float32).reshape(-1)
    if arr.size != matrix.shape[1]:
        raise SemanticSearchUnavailable("Chiều vector trong kho không khớp model hiện tại. Hãy nhúng lại.")
    norms = np.linalg.norm(matrix, axis=1)
    scores = (matrix @ arr) / np.clip(norms * max(float(np.linalg.norm(arr)), 1e-12), 1e-12, None)
    # Sắp xếp tất định theo (-round(score, 6), id_nut) trước khi cắt limit để hoà điểm ổn định tuyệt đối.
    candidates = [
        (ids[idx], round(float(scores[idx]), 6))
        for idx in range(len(ids))
    ]
    candidates.sort(key=lambda pair: (-pair[1], pair[0]))

    out: list[tuple[str, float]] = []
    for nid, score in candidates:
        node = store.get_node(nid)
        if node is None:
            continue
        if kinds is not None and node.kind not in kinds:
            continue
        if source is not None and node.file is not None and not source.allows(node.file):
            continue
        out.append((nid, score))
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


def merge_hybrid_explain(
    keyword: list[tuple[Node, float]],
    vector: list[tuple[Node, float]],
    weight: float,
    limit: int,
    *,
    k: int | None = None,
    degrees: dict[str, int] | None = None,
    query: str = "",
    tuning: str | None = None,
    score_cutoff: float | None = None,
) -> list[dict[str, Any]]:
    """Hợp nhất FTS5 và vector bằng RRF, giữ đầy đủ thứ hạng từng nguồn, đóng góp, lý do và hoà điểm."""
    cfg = get_search_tuning_profile(tuning)
    eff_k = int(cfg["rrf_k"] if k is None else k)
    eff_cutoff = float(cfg["score_cutoff"] if score_cutoff is None else score_cutoff)
    search_w = float(cfg["search_weight"])
    vector_w = float(weight) * float(cfg["vector_weight_scale"])
    boost_scale = float(cfg["compound_boost_scale"])

    nodes: dict[str, Node] = {node.id: node for node, _ in keyword}
    nodes.update({node.id: node for node, _ in vector})
    kw_scores = {node.id: float(score) for node, score in keyword}
    vec_scores = {node.id: float(score) for node, score in vector}

    lists: dict[str, list[str]] = {}
    weights: dict[str, float] = {}
    if keyword:
        lists["search"] = [node.id for node, _ in keyword]
        weights["search"] = search_w
    if vector:
        lists["vector"] = [node.id for node, _ in vector]
        weights["vector"] = vector_w

    merged = rrf_explain(lists, weights, k=eff_k)
    explained: list[dict[str, Any]] = []
    for row in merged:
        nid = row["id"]
        node = nodes.get(nid)
        if node is None:
            continue
        base_score = float(row["rrf_score"])
        boost_raw, boost_reasons = (
            compound_match_boost(query, node.label, node.qualified_name)
            if query
            else (0.0, [])
        )
        compound_boost = round((boost_raw * boost_scale) / (eff_k + 1), 6) if boost_raw > 0.0 else 0.0
        deg = int((degrees or {}).get(nid, 0))
        final_score, hub_pen = hub_bias_penalty(base_score + compound_boost, deg)
        if eff_cutoff > 0.0 and final_score < eff_cutoff:
            continue

        reasons = list(row["reasons"])
        for r in boost_reasons:
            if r not in reasons:
                reasons.append(r)
        if hub_pen > 0.0:
            reasons.append("hub_penalty")

        source_scores: dict[str, float] = {}
        if nid in kw_scores:
            source_scores["search"] = round(kw_scores[nid], 6)
        if nid in vec_scores:
            source_scores["vector"] = round(vec_scores[nid], 6)

        explained.append({
            "node": node,
            "score": final_score,
            "rrf_score": row["rrf_score"],
            "reasons": reasons,
            "ranks": row["ranks"],
            "contributions": row["contributions"],
            "weights": weights,
            "k": eff_k,
            "source_scores": source_scores,
            "compound_boost": compound_boost,
            "compound_reasons": boost_reasons,
            "hub_degree": deg,
            "hub_penalty": hub_pen,
            "tie_breaker": row["tie_breaker"],
            "vector_enabled": bool(vector),
        })

    explained.sort(key=lambda item: (-item["score"], item["node"].id))
    return explained[:limit]


def merge_hybrid(
    keyword: list[tuple[Node, float]],
    vector: list[tuple[Node, float]],
    weight: float,
    limit: int,
    *,
    explain: bool = False,
    degrees: dict[str, int] | None = None,
    query: str = "",
    tuning: str | None = None,
    score_cutoff: float | None = None,
) -> list[tuple[Node, float]] | list[dict[str, Any]]:
    """Hợp nhất FTS5 và vector bằng RRF; giữ thứ tự tất định và không làm rơi lý do khi `explain=True`."""
    explained = merge_hybrid_explain(
        keyword,
        vector,
        weight,
        limit,
        degrees=degrees,
        query=query,
        tuning=tuning,
        score_cutoff=score_cutoff,
    )
    if explain:
        return explained
    return [(item["node"], round(float(item["score"]), 6)) for item in explained]


def _is_utility_node(node: Node) -> bool:
    if node.is_test:
        return True
    if node.file and ("/utils/" in node.file or "/helpers/" in node.file or node.file.startswith(("utils/", "helpers/"))):
        return True
    return node.label.startswith("_") and node.kind != NodeKind.ROUTE


def _serialize_node(node: Node, *, sanitize: bool) -> dict[str, Any]:
    d = node_json(node)
    if sanitize:
        for key in ("label", "qualified_name"):
            if isinstance(d.get(key), str):
                d[key] = escape_display_identifier(d[key])
    return d


def _collect_keyword_hits(
    store: GraphStore,
    query: str,
    wanted: set[NodeKind] | None,
    source: SourcePolicy,
    limit_pool: int,
) -> list[tuple[Node, float]]:
    if build_match_query(query) is None:
        return []
    raw = fts_search(store.conn, query, kinds=wanted, limit=limit_pool, any_terms=True)
    return [(n, float(s)) for n, s in raw if n.file is None or source.allows(n.file)]


def _score_single_mode(
    hits: list[tuple[Node, float]],
    *,
    query: str,
    is_vector: bool,
) -> list[tuple[Node, float]]:
    scored: list[tuple[Node, float]] = []
    for node, raw_score in hits:
        boost_raw, _ = compound_match_boost(query, node.label, node.qualified_name)
        boost = round(boost_raw / 61.0, 6) if (is_vector and boost_raw > 0.0) else boost_raw
        final_score, _ = hub_bias_penalty(float(raw_score) + boost, 0)
        scored.append((node, round(float(final_score), 6)))
    scored.sort(key=lambda pair: (-pair[1], pair[0].id))
    return scored


_PAGINATED_MODES = frozenset({"keyword", "semantic", "hybrid", "entity", "topic", "text"})
_ENTITY_SKIP_KINDS = frozenset({NodeKind.FILE, NodeKind.DIRECTORY, NodeKind.REPOSITORY, NodeKind.DOCUMENT})


def _build_scope_predicate(store: GraphStore, scope: str | None) -> Any:
    if not scope:
        return None
    cleaned = scope.strip().replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    cleaned = cleaned.strip("/")
    if not cleaned or cleaned.lower() in ("all", "project"):
        return None
    if cleaned.startswith("com:") and cleaned[4:].isdigit():
        cid = int(cleaned[4:])
        allowed_ids = {
            str(r[0]) for r in store.conn.execute("SELECT id_nut FROM nut WHERE ma_khoi = ?", (cid,))
        }
        return lambda node: node.id in allowed_ids
    prefix = cleaned
    return lambda node: bool(node.file) and (node.file == prefix or node.file.startswith(prefix + "/"))


def _build_compact_tree(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    grouped: dict[str, list[dict[str, Any]]] = {}
    for item in items:
        node = item.get("node") or {}
        rel = str(node.get("file") or "(other)")
        grouped.setdefault(rel, []).append({
            "id": item.get("id") or node.get("id"),
            "label": node.get("label"),
            "kind": node.get("kind"),
            "line_start": node.get("line_start"),
            "score": item.get("score"),
        })
    out: list[dict[str, Any]] = []
    for rel in sorted(grouped):
        entries = sorted(grouped[rel], key=lambda x: (x.get("line_start") or 0, str(x.get("id") or "")))
        out.append({"file": rel, "count": len(entries), "nodes": entries})
    return out


def paginated_search(
    store: GraphStore,
    root: Path,
    query: str,
    *,
    mode: str = "keyword",
    kinds: Iterable[str] | None = None,
    scope: str | None = None,
    page_size: int | None = None,
    cursor: str | dict[str, Any] | None = None,
    snapshot: str | dict[str, Any] | None = None,
    data_dir: Path | None = None,
    project_id: str | None = None,
    source: SourcePolicy | None = None,
    hide_utilities: bool = False,
    compact_tree: bool = False,
    include_tests: bool = False,
    limit_pool: int = 200,
    sanitize: bool = True,
    tuning: str | None = None,
    score_cutoff: float | None = None,
) -> dict[str, Any]:
    """Tìm kiếm có phân trang cursor ổn định, gắn vào `revision`, `scope`, `SourcePolicy` và `index_fingerprint` (D09)."""
    if not query or not query.strip():
        raise ApiError(400, "bad_param", "Cần ít nhất một từ để tìm kiếm")
    if mode not in _PAGINATED_MODES:
        raise ApiError(400, "bad_param", f"Chế độ tìm kiếm không hợp lệ: {mode}")
    try:
        wanted = {NodeKind(k) for k in kinds if k} if kinds else None
    except ValueError as exc:
        raise ApiError(400, "bad_param", f"Loại nút không hợp lệ: {exc}") from exc

    active_source = source or SourcePolicy(Path(root), store.last_exclude())
    pid = project_id or store.project_id()
    rev = graph_revision(store)
    pol_dig = policy_digest(active_source)
    retrieval_mode = mode if mode in ("semantic", "hybrid") else "keyword"
    idx_fp = index_fingerprint_for(data_dir, pid, mode=retrieval_mode, store=store)
    norm_scope = normalize_scope(scope, kinds=kinds)
    opts_dig = options_digest(
        kinds=kinds,
        hide_utilities=hide_utilities,
        compact_tree=compact_tree,
        include_tests=include_tests,
    )

    cursor_token = normalize_cursor_input(cursor)
    if cursor_token is not None:
        decoded = decode_cursor(cursor_token)
        validate_cursor(
            decoded,
            expected_query_digest=query_digest(query),
            expected_scope=norm_scope,
            expected_mode=mode,
            expected_options_digest=opts_dig,
            expected_revision=rev,
            expected_policy_digest=pol_dig,
            expected_index_fingerprint=idx_fp,
            expected_snapshot=snapshot,
            source=active_source,
        )

    if retrieval_mode == "keyword":
        kw_raw = _collect_keyword_hits(store, query, wanted, active_source, limit_pool)
        if mode == "entity" and wanted is None:
            symbol_hits = [(n, s) for n, s in kw_raw if n.kind not in _ENTITY_SKIP_KINDS]
            if symbol_hits:
                kw_raw = symbol_hits
        raw_pairs = _score_single_mode(kw_raw, query=query, is_vector=False)
    else:
        if data_dir is None:
            raise ApiError(400, "bad_param", "Tìm kiếm ngữ nghĩa cần thư mục dữ liệu engine")
        vec_hits, weight = semantic_hits_weighted(
            store, Path(root), query,
            data_dir=Path(data_dir), project_id=pid, source=active_source, limit=limit_pool, kinds=wanted,
        )
        if retrieval_mode == "semantic":
            raw_pairs = _score_single_mode(vec_hits, query=query, is_vector=True)
        else:
            kw_hits = _collect_keyword_hits(store, query, wanted, active_source, limit_pool)
            merged = merge_hybrid(
                kw_hits,
                vec_hits,
                weight,
                limit_pool,
                query=query,
                tuning=tuning,
                score_cutoff=score_cutoff,
            )
            raw_pairs = [(n, float(sc)) for n, sc in merged]  # type: ignore[misc]

    scope_pred = _build_scope_predicate(store, scope)
    skipped_count = 0
    filtered_items: list[dict[str, Any]] = []
    for node, score in raw_pairs:
        if scope_pred is not None and not scope_pred(node):
            skipped_count += 1
            continue
        if node.is_test and not include_tests:
            skipped_count += 1
            continue
        if hide_utilities and _is_utility_node(node):
            skipped_count += 1
            continue
        filtered_items.append({
            "id": node.id,
            "node": _serialize_node(node, sanitize=sanitize),
            "score": round(float(score), 6),
        })

    result = paginate_with_cursor(
        filtered_items,
        query=query,
        mode=mode,
        scope=norm_scope,
        revision=rev,
        policy_digest_val=pol_dig,
        index_fingerprint_val=idx_fp,
        options_digest_val=opts_dig,
        page_size=page_size,
        cursor_token=cursor_token,
        snapshot=snapshot,
        source=active_source,
        skipped_count=skipped_count,
    )
    if compact_tree:
        result["tree"] = _build_compact_tree(list(result.get("items") or []))
    return result
