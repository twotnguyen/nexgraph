"""Truy hồi hợp nhất `explore()` cho `nexgraph_explore` và `POST /context` (W1.5).

Kết hợp:
- Nhận diện line anchor `tệp:dòng` qua `locate_json()`.
- FTS5 + tách từ `camelCase`/`snake_case` + Random Walk with Restart (RWR, alpha=0.25, 25 vòng, <=200 nút).
- Flow spine (`flows_for_nodes`) + 1-hop neighbors hợp nhất bằng RRF.
- Tuỳ chọn Blast Radius (`propagate` + `tests_for`).
- Phân bổ ngân sách tỉ lệ điểm tối đa ~24K ký tự inline dạng `<dòng>\t<code>` kiểu `Read` (không cắt cụt thân hàm ngắn)
  và hạ các kết quả điểm thấp thành con trỏ gọn `file:start-end`.
- Khử trùng lặp theo `session_id` trong bộ nhớ để không gửi lại cùng khoảng dòng trong cùng phiên.
- Gắn banner `⚠️ Graph cũ (stale)` khi `freshness.stale == True`.
"""
from __future__ import annotations

from collections import OrderedDict
from pathlib import Path
import re
import threading

from nexgraph_engine.analysis.changes.freshness import freshness
from nexgraph_engine.analysis.flows.query import flow_json, flows_for_nodes
from nexgraph_engine.analysis.impact.analyze import propagate, tests_for
from nexgraph_engine.analysis.query.context import locate_json, rrf
from nexgraph_engine.analysis.query.contracts import node_json, partial_extraction_by_file, read_code
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.rwr import DEFAULT_ALPHA, DEFAULT_ITERATIONS, MAX_SUBGRAPH_NODES, rank_with_rwr
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.schema.enums import EdgeType
from nexgraph_engine.core.text.keywords import normalize_query
from nexgraph_engine.core.text.terms import NO_MATCH_SUGGESTION, has_words
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.search import search

EXPLORE_WEIGHTS: dict[str, float] = {
    "anchor": 2.0,
    "search": 1.0,
    "rwr": 0.9,
    "flow": 0.8,
    "neighbors": 0.5,
}
DEFAULT_BUDGET_TOKENS = 6000
MAX_INLINE_CHARS = 24_000
SHORT_BODY_LINES = 60
MIN_ALLOCATED_LINES = 20
MAX_ALLOCATED_LINES = 160
POINTER_SCORE_RATIO = 0.35
MIN_INLINE_BEFORE_POINTER = 3
MAX_POINTERS = 15
_MAX_SESSIONS = 128

# Nhận diện line anchor `path/to/file.ext:42` hoặc `file.py:10-20` trong câu truy vấn.
_ANCHOR_RE = re.compile(
    r"(?:^|(?<=[\s(\"'`]))([A-Za-z0-9_./\\-]+\.[A-Za-z0-9]{1,10}):(\d+)(?:-\d+)?(?=$|[\s)\"'`,;?!])"
)
_STALE_BANNER = (
    "⚠️ Graph cũ (stale): mã nguồn đã thay đổi sau lần lập chỉ mục gần nhất; "
    "hãy kiểm tra lại tệp nguồn nếu cần."
)

_SESSION_LOCK = threading.Lock()
# session_key -> {rel_file: set[(start, end)]}
_SESSION_SEEN: OrderedDict[str, dict[str, set[tuple[int, int]]]] = OrderedDict()


def clear_session(session_id: str | None = None) -> None:
    """Xoá bộ nhớ dedup của một phiên (hoặc toàn bộ nếu `session_id` là None)."""
    with _SESSION_LOCK:
        if session_id is None:
            _SESSION_SEEN.clear()
            return
        prefix = f"{session_id}::"
        for key in [k for k in _SESSION_SEEN if k == session_id or k.startswith(prefix)]:
            _SESSION_SEEN.pop(key, None)


def _session_key(session_id: str, store: GraphStore, root: Path) -> str:
    pid = store.project_id() or str(root.resolve())
    return f"{session_id}::{pid}"


def _was_delivered(skey: str, rel_file: str, start: int, end: int) -> bool:
    with _SESSION_LOCK:
        files = _SESSION_SEEN.get(skey)
        if not files:
            return False
        _SESSION_SEEN.move_to_end(skey)
        return any(a <= start and end <= b for a, b in files.get(rel_file, ()))


def _record_delivered(skey: str, rel_file: str, start: int, end: int) -> None:
    with _SESSION_LOCK:
        files = _SESSION_SEEN.get(skey)
        if files is None:
            files = {}
            _SESSION_SEEN[skey] = files
            while len(_SESSION_SEEN) > _MAX_SESSIONS:
                _SESSION_SEEN.popitem(last=False)
        else:
            _SESSION_SEEN.move_to_end(skey)
        files.setdefault(rel_file, set()).add((start, end))


def extract_line_anchors(query: str) -> list[tuple[str, int]]:
    """Tách mọi line anchor `(rel_path, line)` từ câu truy vấn."""
    anchors: list[tuple[str, int]] = []
    seen: set[tuple[str, int]] = set()
    for match in _ANCHOR_RE.finditer(query or ""):
        rel = match.group(1).replace("\\", "/").lstrip("./")
        line = int(match.group(2))
        if line < 1 or not rel:
            continue
        pair = (rel, line)
        if pair not in seen:
            seen.add(pair)
            anchors.append(pair)
    return anchors


def _format_numbered_lines(text: str, start: int) -> str:
    lines = text.splitlines()
    return "\n".join(f"{start + idx}\t{line}" for idx, line in enumerate(lines))


def _resolve_anchor_seeds(
    store: GraphStore,
    anchors: list[tuple[str, int]],
    source: SourcePolicy,
) -> list[str]:
    seed_ids: list[str] = []
    for rel, line in anchors:
        if not source.allows(rel):
            continue
        try:
            located = locate_json(store, rel, line)
        except ApiError:
            continue
        nid = located["node"]["id"]
        if nid not in seed_ids:
            seed_ids.append(nid)
    return seed_ids


def _search_candidates(store: GraphStore, query: str, source: SourcePolicy) -> list[tuple[str, float]]:
    """Tìm ứng viên FTS5 bằng cả câu gốc lẫn dạng đã chuẩn hoá `camelCase`/`snake_case`."""
    best: dict[str, float] = {}
    queries = [query]
    norm = normalize_query(query)
    if norm and norm.lower() != query.strip().lower():
        queries.append(norm)
    for idx, q in enumerate(queries):
        weight = 1.0 if idx == 0 else 0.9
        for node, score in search(store.conn, q, limit=25, any_terms=True):
            if node.file is not None and not source.allows(node.file):
                continue
            val = float(score) * weight
            if node.id not in best or val > best[node.id]:
                best[node.id] = val
    return sorted(best.items(), key=lambda item: (-item[1], item[0]))


def _collect_blast_radius(
    store: GraphStore,
    seed_ids: list[str],
    source: SourcePolicy,
) -> dict | None:
    if not seed_ids:
        return None
    top_seeds = seed_ids[:3]
    impacted, truncated = propagate(store.conn, top_seeds)
    tests_seen: dict[str, dict] = {}
    for sid in top_seeds:
        for t in tests_for(store.conn, sid):
            if t.file is None or source.allows(t.file):
                tests_seen.setdefault(t.id, node_json(t))
    impacted_items = [
        {"node": node_json(item.node), "score": item.score, "hops": item.hops}
        for item in impacted
        if not item.node.is_test and (item.node.file is None or source.allows(item.node.file))
    ]
    return {
        "seeds": top_seeds,
        "impacted": impacted_items[:30],
        "tests": list(tests_seen.values())[:20],
        "truncated": truncated,
    }


def _stale_status(
    store: GraphStore,
    root: Path,
    sources_dir: Path | None,
    out_dir: Path | None,
    source: SourcePolicy | None = None,
) -> tuple[bool, str | None]:
    info = freshness(store, root, sources_dir, out_dir=out_dir, source=source)
    is_stale = bool(info.get("stale"))
    return is_stale, (_STALE_BANNER if is_stale else None)


def _gather_ranked_candidates(
    store: GraphStore,
    anchor_ids: list[str],
    search_ids: list[str],
    search_score_map: dict[str, float],
    *,
    use_rwr: bool,
    source: SourcePolicy,
    vector_ids: list[str] | None = None,
    vector_weight: float = 1.0,
    mode: str = "keyword",
) -> tuple[list[str], list[dict], list[tuple[str, float, list[str]]]]:
    vectors = vector_ids or []
    if mode == "semantic":
        top_seed_ids = list(dict.fromkeys([*anchor_ids, *vectors[:5]]))
    elif mode == "hybrid":
        prelim = rrf({"search": search_ids, "vector": vectors}, {"search": 1.0, "vector": vector_weight})
        top_seed_ids = list(dict.fromkeys([*anchor_ids, *[nid for nid, _score, _why in prelim[:5]]]))
    else:
        top_seed_ids = list(dict.fromkeys([*anchor_ids, *search_ids[:5]]))
    seed_pks = [store.pk_of(nid) for nid in top_seed_ids[:5] if store.get_node(nid) is not None]

    rwr_ids: list[str] = []
    if use_rwr and top_seed_ids:
        seed_weights = {nid: (3.0 if nid in anchor_ids else search_score_map.get(nid, 1.0)) for nid in top_seed_ids}
        rwr_ranked = rank_with_rwr(
            store,
            top_seed_ids,
            seed_scores=seed_weights,
            alpha=DEFAULT_ALPHA,
            iterations=DEFAULT_ITERATIONS,
            max_nodes=MAX_SUBGRAPH_NODES,
            allowed_file=source.allows,
        )
        rwr_ids = [nid for nid, _ in rwr_ranked]

    flows = flows_for_nodes(store, seed_pks, limit=3)
    flow_ids = [step["node"]["id"] for step in flow_json(store, flows[0]["id"])["steps"]] if flows else []

    neighbor_ids: list[str] = []
    for nid in top_seed_ids[:3]:
        try:
            hood = store.neighbors(
                nid,
                types={EdgeType.CALLS, EdgeType.IMPORTS, EdgeType.USES_TYPE},
                direction="both",
                depth=1,
                limit=21,
            )
        except KeyError:
            continue
        for member in hood.nodes:
            if member.id != nid and member.id not in neighbor_ids:
                neighbor_ids.append(member.id)

    ranked = rrf(
        {
            "anchor": anchor_ids,
            "search": search_ids,
            "vector": vectors,
            "rwr": rwr_ids,
            "flow": flow_ids,
            "neighbors": neighbor_ids,
        },
        {**EXPLORE_WEIGHTS, "vector": vector_weight},
    )
    return top_seed_ids, flows, ranked


def _pack_explore_budget(
    store: GraphStore,
    root: Path,
    ranked: list[tuple[str, float, list[str]]],
    anchor_ids: list[str],
    *,
    want_tests: bool,
    char_cap: int,
    skey: str | None,
    source: SourcePolicy,
    sources_dir: Path | None,
    redact_documents: bool,
) -> tuple[list[dict], list[dict], list[dict], int, int, bool]:
    top_score = ranked[0][1] if ranked else 1.0
    total_top_score = sum(s for _, s, _ in ranked[:10]) or 1.0
    items: list[dict] = []
    pointers: list[dict] = []
    deduped: list[dict] = []
    spans: dict[str, list[tuple[int, int]]] = {}
    chars_used = 0
    tokens_used = 0
    truncated = False

    def _add_pointer(node, score: float, reasons: list[str], start: int, end: int) -> None:
        if len(pointers) < MAX_POINTERS:
            pointers.append({
                "node": node_json(node),
                "score": score,
                "reasons": sorted(reasons),
                "pointer": f"{node.file}:{start}-{end}",
                "summary": node.signature or node.label,
            })
            spans.setdefault(node.file, []).append((start, end))

    for nid, score, reasons in ranked:
        node = store.get_node(nid)
        if node is None or not node.file or node.line_start is None or node.line_end is None:
            continue
        if node.is_test and not want_tests:
            continue
        start, end = node.line_start, node.line_end
        if any(a <= start and end <= b for a, b in spans.get(node.file, ())):
            continue
        if skey is not None and _was_delivered(skey, node.file, start, end):
            deduped.append({
                "node": node_json(node),
                "score": score,
                "reasons": sorted(reasons),
                "deduped": True,
                "ref": f"{node.file}:{start}-{end}",
            })
            spans.setdefault(node.file, []).append((start, end))
            continue

        if len(items) >= MIN_INLINE_BEFORE_POINTER and score < top_score * POINTER_SCORE_RATIO and nid not in anchor_ids:
            _add_pointer(node, score, reasons, start, end)
            continue

        body_lines = end - start + 1
        if body_lines <= SHORT_BODY_LINES:
            read_end = end
        else:
            allocated = max(MIN_ALLOCATED_LINES, min(MAX_ALLOCATED_LINES, int(round((score / total_top_score) * 320))))
            read_end = min(end, start + allocated - 1)
        span_cut = read_end < end

        try:
            code = read_code(
                store, root, node.file, start, read_end,
                source=source, sources_dir=sources_dir, redact_documents=redact_documents,
            )
        except ApiError:
            continue

        numbered = _format_numbered_lines(code["text"], code["start"])
        item_chars = len(numbered) + 80
        if chars_used + item_chars > char_cap:
            truncated = True
            _add_pointer(node, score, reasons, start, end)
            continue

        truncated = truncated or span_cut
        chars_used += item_chars
        tokens_used += max(1, item_chars // 4)
        spans.setdefault(node.file, []).append((code["start"], code["end"]))
        if skey is not None:
            _record_delivered(skey, node.file, code["start"], code["end"])
        items.append({
            "node": node_json(node),
            "score": score,
            "reasons": sorted(reasons),
            "code": {
                "file": node.file,
                "start": code["start"],
                "end": code["end"],
                "text": code["text"],
                "numbered": numbered,
            },
        })
    return items, pointers, deduped, tokens_used, chars_used, truncated


def explore(
    store: GraphStore,
    root: Path,
    query: str,
    *,
    budget: int = DEFAULT_BUDGET_TOKENS,
    session_id: str | None = None,
    include_blast_radius: bool = False,
    use_rwr: bool = True,
    source: SourcePolicy | None = None,
    sources_dir: Path | None = None,
    out_dir: Path | None = None,
    redact_documents: bool = True,
    max_inline_chars: int = MAX_INLINE_CHARS,
    mode: str = "keyword",
    data_dir: Path | None = None,
) -> dict:
    """Truy hồi ngữ cảnh hợp nhất: line anchor + FTS5 + RWR + Flow + Blast Radius + Session dedup."""
    if mode not in ("keyword", "semantic", "hybrid"):
        raise ValueError(f"Chế độ tìm kiếm không hợp lệ: {mode}")
    source = source or SourcePolicy(root, store.last_exclude())
    is_stale, stale_banner = _stale_status(store, root, sources_dir, out_dir, source=source)
    anchors = extract_line_anchors(query)
    anchor_ids = _resolve_anchor_seeds(store, anchors, source)
    search_hits = _search_candidates(store, query, source) if mode != "semantic" else []
    search_ids = [nid for nid, _ in search_hits]
    vector_ids: list[str] = []
    vector_weight = 1.0
    if mode != "keyword":
        from nexgraph_engine.analysis.semantic_search.search import semantic_rank_ids
        if data_dir is None:
            raise ValueError("Thiếu thư mục dữ liệu engine cho tìm kiếm ngữ nghĩa")
        vector_ids, vector_weight = semantic_rank_ids(
            store, root, query, data_dir=Path(data_dir), source=source, limit=20)

    if not anchor_ids and not search_ids and not vector_ids:
        if not has_words(query):
            raise ValueError("Câu hỏi không có từ nào tìm được")
        early: dict = {
            "query": query,
            "items": [],
            "pointers": [],
            "deduped": [],
            "flows": [],
            "anchors": [f"{f}:{ln}" for f, ln in anchors],
            "blast_radius": None,
            "tokens": 0,
            "chars": 0,
            "deduped_count": 0,
            "truncated": False,
            "stale": is_stale,
            "stale_banner": stale_banner,
            "suggestion": NO_MATCH_SUGGESTION,
        }
        anchor_partials = partial_extraction_by_file(store, [f for f, _ in anchors], source=source)
        if anchor_partials:
            early["partial_extractions"] = anchor_partials
        return ModelGraph(store, root, source=source).filter(early)

    top_seed_ids, flows, ranked = _gather_ranked_candidates(
        store, anchor_ids, search_ids, dict(search_hits), use_rwr=use_rwr, source=source,
        vector_ids=vector_ids, vector_weight=vector_weight, mode=mode,
    )
    q_lower = query.lower()
    items, pointers, deduped, tokens_used, chars_used, truncated = _pack_explore_budget(
        store,
        root,
        ranked,
        anchor_ids,
        want_tests=("test" in q_lower or "kiểm thử" in q_lower),
        char_cap=min(max(500, int(budget)) * 4, max_inline_chars),
        skey=_session_key(session_id, store, root) if session_id else None,
        source=source,
        sources_dir=sources_dir,
        redact_documents=redact_documents,
    )
    blast = _collect_blast_radius(store, top_seed_ids, source) if include_blast_radius else None
    touched_files = {
        *(f for f, _ in anchors),
        *(it["code"]["file"] for it in items),
        *(ptr["node"]["file"] for ptr in pointers if ptr["node"].get("file")),
        *(d["node"]["file"] for d in deduped if d["node"].get("file")),
    }
    partials = partial_extraction_by_file(store, touched_files, source=source)
    for it in items:
        f = it["code"]["file"]
        if f in partials:
            it["partial_extraction"] = partials[f]
    for ptr in pointers:
        f = ptr["node"].get("file")
        if f and f in partials:
            ptr["partial_extraction"] = partials[f]
    for d in deduped:
        f = d["node"].get("file")
        if f and f in partials:
            d["partial_extraction"] = partials[f]
    result: dict = {
        "query": query,
        "items": items,
        "pointers": pointers,
        "deduped": deduped,
        "flows": flows,
        "anchors": [f"{f}:{ln}" for f, ln in anchors],
        "blast_radius": blast,
        "tokens": tokens_used,
        "chars": chars_used,
        "deduped_count": len(deduped),
        "truncated": truncated,
        "stale": is_stale,
        "stale_banner": stale_banner,
    }
    if partials:
        result["partial_extractions"] = partials
    return ModelGraph(store, root, source=source).filter(result)
