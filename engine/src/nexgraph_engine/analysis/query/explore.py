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
import hashlib
import json
from pathlib import Path
import posixpath
import re
import threading
from typing import Any

from nexgraph_engine.analysis.changes.freshness import freshness
from nexgraph_engine.analysis.flows.query import flow_json, flows_for_nodes
from nexgraph_engine.analysis.impact.analyze import propagate, tests_for
from nexgraph_engine.analysis.query.context import locate_json, rrf
from nexgraph_engine.analysis.query.contracts import (
    MAX_CODE_LINES,
    node_dicts,
    node_json,
    partial_extraction_by_file,
    read_code,
    sanitize_node_display,
)
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.project_files import (
    grep as project_grep,
    read_source_text,
)
from nexgraph_engine.analysis.query.rwr import (
    DEFAULT_ALPHA,
    DEFAULT_ITERATIONS,
    MAX_SUBGRAPH_NODES,
    get_rwr_tuning_profile,
    rank_with_rwr,
)
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.core.text.keywords import normalize_query, split_identifier
from nexgraph_engine.core.text.sanitize import escape_display_identifier
from nexgraph_engine.core.text.terms import NO_MATCH_SUGGESTION, fold, has_words
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.search import search

EXPLORE_MODES = ("keyword", "semantic", "hybrid", "entity", "topic", "text")
EXPLORE_GROUP_BY = (None, "flow", "community")
EXPLORE_INTENTS = (None, "study")
EXPLORE_WEIGHTS: dict[str, float] = {
    "anchor": 2.0,
    "search": 1.0,
    "topic": 1.1,
    "text": 1.2,
    "rwr": 0.9,
    "flow": 0.8,
    "neighbors": 0.5,
}
EXPLORE_TUNED_WEIGHTS: dict[str, float] = {
    "anchor": 4.0,
    "search": 3.5,
    "topic": 1.1,
    "text": 1.2,
    "rwr": 0.55,
    "flow": 0.15,
    "neighbors": 0.10,
}
_EN_STOPWORDS: frozenset[str] = frozenset({
    "a", "an", "and", "are", "as", "at", "be", "before", "by", "do", "does",
    "for", "from", "how", "in", "into", "is", "it", "of", "on", "or", "that",
    "the", "their", "this", "to", "what", "when", "where", "which", "who",
    "why", "with", "without",
})
_BOILERPLATE_METHODS: frozenset[str] = frozenset({
    "constructor", "__init__", "__str__", "__repr__", "__unicode__",
})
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


def _strip_dot_slash(raw: str) -> str:
    cleaned = raw.strip().replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    return cleaned


def extract_line_anchors(query: str) -> list[tuple[str, int]]:
    """Tách mọi line anchor `(rel_path, line)` từ câu truy vấn."""
    anchors: list[tuple[str, int]] = []
    seen: set[tuple[str, int]] = set()
    for match in _ANCHOR_RE.finditer(query or ""):
        rel = _strip_dot_slash(match.group(1))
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


def _parse_pos_int(value: Any) -> int | None:
    if isinstance(value, int) and not isinstance(value, bool) and value >= 1:
        return value
    return None


def _file_symbol_ids(
    store: GraphStore,
    rel: str,
    model: ModelGraph,
    *,
    limit: int = 5,
) -> list[str]:
    rows = store.conn.execute(
        "SELECT n.id_nut FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.duong_dan_tuong_doi = ? AND n.loai_nut <> 'file'"
        " AND n.dong_bat_dau IS NOT NULL AND n.dong_ket_thuc IS NOT NULL"
        " ORDER BY n.dong_bat_dau ASC, n.id_nut ASC LIMIT ?",
        (rel, limit),
    ).fetchall()
    return [str(r[0]) for r in rows if model.allows_node(str(r[0]))]


def _resolve_file_ui_anchor(
    store: GraphStore,
    anchor: dict[str, Any],
    source: SourcePolicy,
    model: ModelGraph,
) -> tuple[list[str], str, dict[str, tuple[int, int]], set[str]] | None:
    raw_file = anchor.get("file")
    if not isinstance(raw_file, str) or not raw_file.strip():
        return None
    rel = _strip_dot_slash(raw_file)
    if not rel or not source.allows(rel) or store.file_record(rel) is None:
        return None

    raw_line, raw_start, raw_end = anchor.get("line"), anchor.get("start"), anchor.get("end")
    if raw_line is not None and _parse_pos_int(raw_line) is None:
        return None
    if raw_start is not None and _parse_pos_int(raw_start) is None:
        return None
    if raw_end is not None and _parse_pos_int(raw_end) is None:
        return None
    line_i, start_i, end_i = _parse_pos_int(raw_line), _parse_pos_int(raw_start), _parse_pos_int(raw_end)
    if start_i is not None and end_i is not None and end_i < start_i:
        return None

    target_line = line_i if line_i is not None else start_i
    spans: dict[str, tuple[int, int]] = {}
    if target_line is not None:
        try:
            located = locate_json(store, rel, target_line, source=source)
        except ApiError:
            return None
        nid = str(located["node"]["id"])
        node_obj = store.get_node(nid)
        if node_obj is None or not model.allows_node(nid):
            return None
        if node_obj.kind == NodeKind.FILE:
            if start_i is not None and end_i is not None:
                spans[nid] = (start_i, min(end_i, start_i + MAX_CODE_LINES - 1))
            else:
                spans[nid] = (target_line, target_line + SHORT_BODY_LINES - 1)
        label = f"{rel}:{start_i}-{end_i}" if (start_i is not None and end_i is not None) else f"{rel}:{target_line}"
        return ([nid], label, spans, {rel})

    seed_ids = _file_symbol_ids(store, rel, model)
    if not seed_ids:
        fnode = store.get_node(f"{rel}#file")
        if fnode is None or not model.allows_node(fnode.id):
            return None
        seed_ids = [fnode.id]
        spans[fnode.id] = (1, SHORT_BODY_LINES)
    return (seed_ids, rel, spans, {rel})


def _resolve_node_ui_anchor(
    store: GraphStore,
    anchor: dict[str, Any],
    source: SourcePolicy,
    model: ModelGraph,
) -> tuple[list[str], str, dict[str, tuple[int, int]], set[str]] | None:
    raw_nid = anchor.get("node_id") if anchor.get("node_id") is not None else anchor.get("id")
    if not isinstance(raw_nid, str) or not raw_nid.strip():
        return None
    nid = raw_nid.strip()
    node_obj = store.get_node(nid)
    if node_obj is None or not model.allows_node(nid):
        return None
    if node_obj.file is not None and node_obj.file != EXTERNAL_FILE and not source.allows(node_obj.file):
        return None

    files: set[str] = {node_obj.file} if (node_obj.file and node_obj.file != EXTERNAL_FILE) else set()
    spans: dict[str, tuple[int, int]] = {}
    if node_obj.kind == NodeKind.FILE and node_obj.file and node_obj.file != EXTERNAL_FILE:
        seed_ids = _file_symbol_ids(store, node_obj.file, model)
        if not seed_ids:
            seed_ids = [nid]
            spans[nid] = (1, SHORT_BODY_LINES)
    else:
        seed_ids = [nid]

    if node_obj.file and node_obj.file != EXTERNAL_FILE:
        label = f"{node_obj.file}:{node_obj.line_start}" if node_obj.line_start else node_obj.file
    else:
        label = nid
    return (seed_ids, label, spans, files)


def _resolve_flow_ui_anchor(
    store: GraphStore,
    anchor: dict[str, Any],
    source: SourcePolicy,
    model: ModelGraph,
) -> tuple[list[str], str, set[str], dict[str, Any] | None] | None:
    raw_fid = anchor.get("flow_id") if anchor.get("flow_id") is not None else anchor.get("id")
    fid = _parse_pos_int(raw_fid)
    if fid is None:
        return None
    row = store.conn.execute("SELECT ma_luong, ma_nut_vao FROM luong WHERE ma_luong = ?", (fid,)).fetchone()
    if row is None:
        return None
    entry_nodes = store.nodes_by_pk([int(row[1])])
    if not entry_nodes or not model.allows_node(entry_nodes[0].id) or not model._allows_flow(fid):
        return None
    try:
        fdata = flow_json(store, fid)
    except ApiError:
        return None

    seed_ids: list[str] = [entry_nodes[0].id]
    files: set[str] = set()
    if entry_nodes[0].file and entry_nodes[0].file != EXTERNAL_FILE:
        if not source.allows(entry_nodes[0].file):
            return None
        files.add(entry_nodes[0].file)
    for step in fdata.get("steps") or []:
        sn = step.get("node") or {}
        sn_id = sn.get("id")
        sn_file = sn.get("file")
        if not isinstance(sn_id, str) or not model.allows_node(sn_id):
            return None
        if isinstance(sn_file, str) and sn_file != EXTERNAL_FILE:
            if not source.allows(sn_file):
                return None
            files.add(sn_file)
        if sn_id not in seed_ids and len(seed_ids) < 10:
            seed_ids.append(sn_id)
    flow_summary = fdata.get("flow") if isinstance(fdata.get("flow"), dict) else None
    return (seed_ids, f"flow:{fid}", files, flow_summary)


def _infer_ui_anchor_kind(anchor: dict[str, Any]) -> str | None:
    kind = anchor.get("kind") or anchor.get("type")
    if kind is not None:
        return str(kind) if isinstance(kind, str) else None
    if "node_id" in anchor:
        return "node"
    if "flow_id" in anchor:
        return "flow"
    if "file" in anchor:
        return "file"
    return None


def _resolve_ui_anchors(
    store: GraphStore,
    ui_anchors: list[dict[str, Any]] | None,
    source: SourcePolicy,
    model: ModelGraph,
) -> tuple[list[str], list[str], dict[str, tuple[int, int]], set[str], list[dict[str, Any]], int]:
    if not ui_anchors:
        return [], [], {}, set(), [], 0
    seed_ids: list[str] = []
    labels: list[str] = []
    spans: dict[str, tuple[int, int]] = {}
    files: set[str] = set()
    flows: list[dict[str, Any]] = []
    seen_flow_ids: set[int] = set()
    rejected = 0

    for anchor in ui_anchors:
        if not isinstance(anchor, dict):
            rejected += 1
            continue
        kind = _infer_ui_anchor_kind(anchor)
        if kind == "file":
            resolved = _resolve_file_ui_anchor(store, anchor, source, model)
            if resolved is None:
                rejected += 1
                continue
            s_ids, label, sp, fl = resolved
            spans.update({k: v for k, v in sp.items() if k not in spans})
        elif kind == "node":
            resolved = _resolve_node_ui_anchor(store, anchor, source, model)
            if resolved is None:
                rejected += 1
                continue
            s_ids, label, sp, fl = resolved
            spans.update({k: v for k, v in sp.items() if k not in spans})
        elif kind == "flow":
            flow_res = _resolve_flow_ui_anchor(store, anchor, source, model)
            if flow_res is None:
                rejected += 1
                continue
            s_ids, label, fl, fsum = flow_res
            if fsum is not None and isinstance(fsum.get("id"), int) and fsum["id"] not in seen_flow_ids:
                seen_flow_ids.add(fsum["id"])
                flows.append(fsum)
        else:
            rejected += 1
            continue

        for sid in s_ids:
            if sid not in seed_ids:
                seed_ids.append(sid)
        if label not in labels:
            labels.append(label)
        files.update(fl)

    return seed_ids, labels, spans, files, flows, rejected


def _stem_token(tok: str) -> str:
    """Rút gọn đuôi tiếng Anh cơ bản (Porter-lite: số nhiều, động từ, danh từ tác nhân -er/-or)."""
    t = tok.casefold().strip("_")
    if len(t) <= 3:
        return t
    if t.endswith("ies") and len(t) > 4:
        t = t[:-3] + "y"
    elif t.endswith("es") and len(t) > 4 and t[-3] in ("s", "x", "z", "h"):
        t = t[:-2]
    elif t.endswith("s") and not t.endswith("ss") and len(t) > 3:
        t = t[:-1]

    if t.endswith("ing") and len(t) > 5:
        t = t[:-3]
        if len(t) >= 3 and t[-1] == t[-2]:
            t = t[:-1]
    elif (t.endswith("ed") and len(t) > 4) or (t.endswith("er") and len(t) > 6):
        t = t[:-2]
        if len(t) >= 3 and t[-1] == t[-2]:
            t = t[:-1]
    elif t.endswith("or") and len(t) > 6:
        t = t[:-2]
    return t


def _tokenize_code_text(text: str) -> set[str]:
    out: set[str] = set()
    for raw in re.findall(r"[A-Za-z0-9_]+", text or ""):
        low = raw.casefold()
        if len(low) >= 2:
            out.add(low)
            out.add(_stem_token(low))
        for part in split_identifier(raw):
            p = part.casefold()
            if len(p) >= 2:
                out.add(p)
                out.add(_stem_token(p))
    return out


def _is_tuned_explore_active() -> bool:
    return get_rwr_tuning_profile().get("profile") == "m5_tuned"


def _fts_search_stemmed(
    store: GraphStore,
    tokens: list[str],
    *,
    limit: int = 80,
) -> list[tuple[Any, float]]:
    """Truy vấn FTS5 trực tiếp với tối đa 16 từ khoá đã bỏ stopword và bổ sung gốc từ (Porter-lite)."""
    import sqlite3
    from nexgraph_engine.storage.store.search import BM25_WEIGHTS, MAX_CANDIDATES

    terms: list[str] = []
    seen_terms: set[str] = set()
    for token in tokens[:16]:
        parts = split_identifier(token)
        if not parts:
            continue
        low = token.casefold()
        if len(parts) == 1:
            variants = [low]
            st = _stem_token(low)
            if st and st != low and len(st) >= 3:
                variants.append(st)
            for v in variants:
                if v not in seen_terms:
                    seen_terms.add(v)
                    terms.append(f'"{v}"*')
        else:
            clause = f'("{low}"* OR ({" AND ".join(f"{chr(34)}{p}{chr(34)}" for p in parts)}))'
            if clause not in seen_terms:
                seen_terms.add(clause)
                terms.append(clause)
            for p in parts:
                pl = p.casefold()
                if len(pl) >= 3 and pl not in _EN_STOPWORDS:
                    st = _stem_token(pl)
                    for v in (pl, st):
                        if len(v) >= 3 and v not in seen_terms:
                            seen_terms.add(v)
                            terms.append(f'"{v}"*')
    if not terms:
        return []
    match = " OR ".join(terms[:32])
    try:
        rows = store.conn.execute(
            "SELECT n.*, t.duong_dan_tuong_doi AS file, t.ngon_ngu AS language"
            " FROM nut_fts JOIN nut n ON n.ma_nut = nut_fts.rowid LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
            f" WHERE nut_fts MATCH ? AND n.loai_nut NOT IN ('repository', 'directory')"
            f" ORDER BY bm25(nut_fts, {BM25_WEIGHTS}) LIMIT ?",
            (match, min(limit * 4, MAX_CANDIDATES)),
        ).fetchall()
    except sqlite3.OperationalError:
        return []
    out: list[tuple[Any, float]] = []
    for rank, row in enumerate(rows):
        node = GraphStore.row_to_node(row)
        score = 1.0 / (1.0 + 0.25 * rank)
        if node.is_test:
            score *= 0.45
        out.append((node, score))
    return out[:limit]


def _extract_query_stems(content_words: list[str]) -> list[str]:
    stems: list[str] = []
    seen: set[str] = set()
    for w in content_words:
        for part in split_identifier(w) or [w]:
            low = part.casefold()
            if len(low) < 2 or low in _EN_STOPWORDS:
                continue
            st = _stem_token(low)
            if st and st not in seen:
                seen.add(st)
                stems.append(st)
    return stems


def _node_token_fields(node: Any) -> tuple[set[str], set[str], set[str], set[str], set[str]]:
    lbl_t = _tokenize_code_text(f"{node.label or ''} {node.qualified_name or ''}")
    rel = node.file or ""
    base_t = _tokenize_code_text(posixpath.basename(rel))
    file_t = _tokenize_code_text(rel)
    doc_t = _tokenize_code_text(f"{node.signature or ''} {node.doc or ''}")
    return (lbl_t, base_t, file_t, doc_t, lbl_t | file_t | doc_t)


def _is_test_rel(rel: str) -> bool:
    low = rel.lower()
    return "/test" in f"/{low}" or posixpath.basename(low).startswith("test_")


def _score_path_candidates(
    store: GraphStore,
    q_sub_stems: list[str],
    source: SourcePolicy,
    matched_files: dict[str, float],
) -> None:
    """Quét trực tiếp bảng `tep` để bổ sung tệp khớp mạnh theo tên tệp/đường dẫn."""
    import math

    if not q_sub_stems:
        return
    all_rel_rows = store.conn.execute("SELECT duong_dan_tuong_doi FROM tep").fetchall()
    rel_tokens_list: list[tuple[str, set[str], set[str]]] = []
    stem_path_df: dict[str, int] = {st: 0 for st in q_sub_stems}
    for (raw_rel,) in all_rel_rows:
        rel = str(raw_rel or "")
        if not rel or not source.allows(rel):
            continue
        ptoks = _tokenize_code_text(rel)
        if not any(st in ptoks for st in q_sub_stems):
            continue
        rel_tokens_list.append((rel, _tokenize_code_text(posixpath.basename(rel)), ptoks))
        for st in q_sub_stems:
            if st in ptoks:
                stem_path_df[st] += 1
    total_repo_files = max(1, len(all_rel_rows))
    path_idf = {st: math.log((total_repo_files + 1.0) / (stem_path_df[st] + 1.0)) + 1.0 for st in q_sub_stems}
    total_path_idf = sum(path_idf.values()) or 1.0
    for rel, btoks, ptoks in rel_tokens_list:
        bcov = sum(path_idf[st] for st in q_sub_stems if st in btoks) / total_path_idf
        pcov = sum(path_idf[st] for st in q_sub_stems if st in ptoks) / total_path_idf
        pscore = (1.6 * bcov + 0.8 * pcov) * (0.45 if _is_test_rel(rel) else 1.0)
        if pscore > matched_files.get(rel, 0.0):
            matched_files[rel] = pscore


def _top_symbols_in_file(store: GraphStore, rel: str, limit: int) -> list[Any]:
    rows = store.conn.execute(
        "SELECT n.*, t.duong_dan_tuong_doi AS file, t.ngon_ngu AS language"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.duong_dan_tuong_doi = ? AND n.loai_nut NOT IN ('repository', 'directory', 'file')"
        " AND n.dong_bat_dau IS NOT NULL AND n.dong_ket_thuc IS NOT NULL"
        " ORDER BY CASE WHEN n.loai_nut IN ('class', 'type', 'function') THEN 0 ELSE 1 END,"
        " (n.dong_ket_thuc - n.dong_bat_dau) DESC, n.dong_bat_dau ASC LIMIT ?",
        (rel, limit),
    ).fetchall()
    return [GraphStore.row_to_node(row) for row in rows]


def _scan_indexed_files_for_rare_stems(
    store: GraphStore,
    source: SourcePolicy,
    active_rare: list[str],
) -> dict[str, list[tuple[str, int]]]:
    """Quét 1 lượt các tệp đã lập chỉ mục hợp lệ qua `read_source_text` (tôn trọng SourcePolicy & O_NOFOLLOW)."""
    import time

    rare_re = re.compile("|".join(re.escape(st) for st in active_rare), re.IGNORECASE)
    rare_hits: dict[str, list[tuple[str, int]]] = {st: [] for st in active_rare}
    indexed_rows = store.conn.execute("SELECT duong_dan_tuong_doi FROM tep").fetchall()
    deadline = time.monotonic() + 0.4
    scanned = 0
    for (raw_rel,) in indexed_rows:
        if scanned >= 600 or time.monotonic() > deadline:
            break
        rel = str(raw_rel or "").replace("\\", "/")
        while rel.startswith("./"):
            rel = rel[2:]
        if not rel or _is_test_rel(rel) or not source.allows(rel):
            continue
        try:
            target = source.resolve(rel)
            st_info = target.lstat()
            if not target.is_file() or st_info.st_size > 262_144:
                continue
        except (ApiError, OSError):
            continue
        scanned += 1
        try:
            text = read_source_text(source, rel, target, convert=False)
        except ApiError:
            continue
        if not text or not rare_re.search(text):
            continue
        seen_stems: set[str] = set()
        for line_no, line in enumerate(text.splitlines(), start=1):
            if len(seen_stems) == len(active_rare):
                break
            for m in rare_re.finditer(line):
                matched_st = m.group(0).casefold()
                if matched_st in rare_hits and matched_st not in seen_stems:
                    seen_stems.add(matched_st)
                    if len(rare_hits[matched_st]) < 30:
                        rare_hits[matched_st].append((rel, line_no))
    return rare_hits


def _collect_body_matches(
    store: GraphStore,
    root: Path | None,
    source: SourcePolicy,
    q_sub_stems: list[str],
    file_df: dict[str, int],
    file_tokens_union: dict[str, set[str]],
    cand_tokens: dict[str, tuple[set[str], set[str], set[str], set[str], set[str]]],
    ingest: Any,
) -> tuple[dict[str, set[str]], dict[str, set[str]]]:
    """Bổ sung khớp nội dung mã nguồn cho các từ khoá hiếm/vắng mặt trong chỉ mục tên ký hiệu."""
    body_matched_stems: dict[str, set[str]] = {}
    body_matched_nodes: dict[str, set[str]] = {}
    if root is None or not root.is_dir():
        return body_matched_stems, body_matched_nodes

    rare_stems = [st for st in q_sub_stems if len(st) >= 4 and file_df.get(st, 0) <= 1]
    if not rare_stems and len(q_sub_stems) >= 5:
        rare_stems = sorted((st for st in q_sub_stems if len(st) >= 5), key=lambda s: (file_df.get(s, 0), -len(s)))[:2]
    active_rare = rare_stems[:4]
    if not active_rare:
        return body_matched_stems, body_matched_nodes

    for st, hit_list in _scan_indexed_files_for_rare_stems(store, source, active_rare).items():
        for rel, line in hit_list:
            body_matched_stems.setdefault(rel, set()).add(st)
            file_tokens_union.setdefault(rel, _tokenize_code_text(rel)).add(st)
            try:
                located = locate_json(store, rel, line, source=source)
                lnode = store.get_node(str(located["node"]["id"]))
            except ApiError:
                lnode = None
            if lnode is not None and lnode.kind != NodeKind.FILE and lnode.line_start is not None and lnode.line_end is not None:
                ingest(lnode, 1.0)
                body_matched_nodes.setdefault(lnode.id, set()).add(st)
                cand_tokens.setdefault(lnode.id, _node_token_fields(lnode))
            else:
                for fnode in _top_symbols_in_file(store, rel, 3):
                    ingest(fnode, 0.9)
                    cand_tokens.setdefault(fnode.id, _node_token_fields(fnode))
    return body_matched_stems, body_matched_nodes


def _score_tuned_node(
    node: Any,
    fields: tuple[set[str], set[str], set[str], set[str], set[str]],
    *,
    q_sub_stems: list[str],
    idf: dict[str, float],
    total_idf: float,
    ident_exact_set: set[str],
    is_short_symbol_query: bool,
    f_cov: float,
    f_dist: int,
    b_file_stems: set[str] | tuple[str, ...],
    b_node_stems: set[str] | tuple[str, ...],
    fts_score: float,
) -> float:
    lbl_toks, base_toks, file_toks, doc_toks, all_toks = fields
    label_clean = (node.label or "").removesuffix("()").casefold()
    label_stripped = label_clean.strip("_")

    exact_bonus = 0.0
    if ident_exact_set:
        if label_clean in ident_exact_set or (label_stripped and label_stripped in ident_exact_set):
            exact_bonus = 3.8 if is_short_symbol_query else 2.0
        elif node.qualified_name:
            tail = node.qualified_name.split("::")[-1].rsplit(".", 1)[-1].removesuffix("()").casefold()
            if tail in ident_exact_set or tail.strip("_") in ident_exact_set:
                exact_bonus = 3.2 if is_short_symbol_query else 1.8

    lbl_cov = sum(idf[st] for st in q_sub_stems if st in lbl_toks) / total_idf
    base_cov = sum(idf[st] for st in q_sub_stems if st in base_toks) / total_idf
    path_cov = sum(idf[st] for st in q_sub_stems if st in file_toks) / total_idf
    doc_cov = sum(idf[st] for st in q_sub_stems if st in doc_toks) / total_idf
    full_cov = sum(idf[st] for st in q_sub_stems if st in all_toks) / total_idf
    body_file_cov = sum(idf[st] for st in b_file_stems if st in idf) / total_idf if b_file_stems else 0.0
    body_node_cov = sum(idf[st] for st in b_node_stems if st in idf) / total_idf if b_node_stems else 0.0
    distinct_matched = sum(1 for st in q_sub_stems if st in all_toks)
    multi_term_boost = (full_cov ** 1.25) * (1.0 + 0.15 * min(distinct_matched, 6))
    file_multi_boost = (f_cov ** 1.25) * (1.0 + 0.12 * min(f_dist, 6))

    score = (
        exact_bonus
        + 2.8 * lbl_cov
        + 2.6 * base_cov
        + 1.2 * path_cov
        + 2.2 * multi_term_boost
        + 0.8 * doc_cov
        + 2.2 * file_multi_boost
        + 2.4 * body_file_cov
        + 1.6 * body_node_cov
        + 0.45 * min(fts_score, 2.5)
    )
    span = (node.line_end - node.line_start) if (node.line_start and node.line_end) else 0
    if span >= 3:
        score += 0.15
    if node.kind in (NodeKind.CLASS, NodeKind.TYPE, NodeKind.FUNCTION) and (exact_bonus > 0 or lbl_cov >= 0.25):
        score += 0.25
    if label_clean in _BOILERPLATE_METHODS and exact_bonus == 0.0:
        score *= 0.4
    if node.is_test:
        score *= 0.4
    return score


def _enrich_file_tokens_from_store(
    store: GraphStore,
    file_tokens_union: dict[str, set[str]],
) -> dict[str, int]:
    cand_files = list(file_tokens_union.keys())[:40]
    file_sym_counts: dict[str, int] = {}
    if not cand_files:
        return file_sym_counts
    marks = ",".join("?" * len(cand_files))
    frows = store.conn.execute(
        "SELECT t.duong_dan_tuong_doi, n.nhan FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        f" WHERE t.duong_dan_tuong_doi IN ({marks}) AND n.loai_nut NOT IN ('repository', 'directory', 'file')",
        cand_files,
    ).fetchall()
    for frel, fn in frows:
        rel_s = str(frel)
        file_sym_counts[rel_s] = file_sym_counts.get(rel_s, 0) + 1
        if fn:
            file_tokens_union[rel_s].update(_tokenize_code_text(str(fn)))
    return file_sym_counts


def _compute_file_coverage(
    q_sub_stems: list[str],
    idf: dict[str, float],
    total_idf: float,
    file_tokens_union: dict[str, set[str]],
    file_sym_counts: dict[str, int],
) -> tuple[dict[str, float], dict[str, int]]:
    import math

    file_cov: dict[str, float] = {}
    file_distinct: dict[str, int] = {}
    for rel, ftoks in file_tokens_union.items():
        raw_cov = sum(idf[st] for st in q_sub_stems if st in ftoks) / total_idf
        len_norm = 1.0 + 0.18 * math.log2(max(1.0, file_sym_counts.get(rel, 1) / 4.0))
        file_cov[rel] = raw_cov / len_norm
        file_distinct[rel] = sum(1 for st in q_sub_stems if st in ftoks)
    return file_cov, file_distinct


def _search_candidates_tuned(
    store: GraphStore,
    query: str,
    source: SourcePolicy,
    *,
    root: Path | None = None,
) -> list[tuple[str, float]]:
    """Truy hồi ứng viên FTS5 mở rộng gốc từ + xếp hạng lại theo độ phủ IDF đa từ và khớp định danh (G040 `m5_tuned`)."""
    import math

    raw_words = re.findall(r"\w+", query or "", re.UNICODE)
    content_words = [w for w in raw_words if w.casefold() not in _EN_STOPWORDS] or raw_words
    if not content_words:
        return []

    ident_tokens = [
        w for w in content_words
        if ("_" in w or (any(c.isupper() for c in w) and any(c.islower() for c in w)))
    ]
    is_short_symbol_query = len(content_words) <= 4 or bool(ident_tokens)

    nodes_by_id: dict[str, Any] = {}
    fts_best: dict[str, float] = {}
    matched_files: dict[str, float] = {}

    def _ingest(node: Any, score: float) -> None:
        if node.kind in (NodeKind.REPOSITORY, NodeKind.DIRECTORY):
            return
        if node.file is not None and not source.allows(node.file):
            return
        if node.kind == NodeKind.FILE and (node.line_start is None or node.line_end is None):
            if node.file and score > matched_files.get(node.file, 0.0):
                matched_files[node.file] = score
            return
        if node.line_start is None or node.line_end is None:
            return
        nodes_by_id[node.id] = node
        if score > fts_best.get(node.id, -1.0):
            fts_best[node.id] = score

    for node, score in _fts_search_stemmed(store, content_words, limit=100):
        _ingest(node, float(score))
    for tok in ident_tokens[:6]:
        for node, score in search(store.conn, tok, limit=25, any_terms=True):
            _ingest(node, float(score) * 1.1)

    q_sub_stems = _extract_query_stems(content_words)
    _score_path_candidates(store, q_sub_stems, source, matched_files)
    for rel, fscore in sorted(matched_files.items(), key=lambda x: -x[1])[:10]:
        for node in _top_symbols_in_file(store, rel, 6):
            _ingest(node, fscore * 0.9)

    if not nodes_by_id:
        return []
    if not q_sub_stems:
        return sorted(fts_best.items(), key=lambda item: (-item[1], item[0]))[:40]

    ident_exact_set = {
        w.casefold().strip("_")
        for w in (ident_tokens if ident_tokens else (content_words if len(content_words) <= 4 else []))
        if len(w.strip("_")) >= 3
    }

    cand_tokens: dict[str, tuple[set[str], set[str], set[str], set[str], set[str]]] = {}
    file_tokens_union: dict[str, set[str]] = {}
    for nid, node in nodes_by_id.items():
        fields = _node_token_fields(node)
        cand_tokens[nid] = fields
        if node.file:
            file_tokens_union.setdefault(node.file, set()).update(fields[4])

    file_sym_counts = _enrich_file_tokens_from_store(store, file_tokens_union)
    file_df = {st: sum(1 for ftoks in file_tokens_union.values() if st in ftoks) for st in q_sub_stems}
    body_matched_stems, body_matched_nodes = _collect_body_matches(
        store, root, source, q_sub_stems, file_df, file_tokens_union, cand_tokens, _ingest,
    )
    if body_matched_stems:
        file_df = {st: sum(1 for ftoks in file_tokens_union.values() if st in ftoks) for st in q_sub_stems}

    n_files = max(1, len(file_tokens_union))
    idf = {st: math.log((n_files + 1.0) / (file_df[st] + 1.0)) + 1.0 for st in q_sub_stems}
    total_idf = sum(idf.values()) or 1.0
    file_cov, file_distinct = _compute_file_coverage(q_sub_stems, idf, total_idf, file_tokens_union, file_sym_counts)

    scored = [
        (
            nid,
            _score_tuned_node(
                node,
                cand_tokens[nid],
                q_sub_stems=q_sub_stems,
                idf=idf,
                total_idf=total_idf,
                ident_exact_set=ident_exact_set,
                is_short_symbol_query=is_short_symbol_query,
                f_cov=file_cov.get(node.file or "", 0.0),
                f_dist=file_distinct.get(node.file or "", 0),
                b_file_stems=body_matched_stems.get(node.file or "", ()),
                b_node_stems=body_matched_nodes.get(nid, ()),
                fts_score=fts_best.get(nid, 0.0),
            ),
        )
        for nid, node in nodes_by_id.items()
    ]
    scored.sort(key=lambda item: (-item[1], item[0]))
    return scored[:40]


def _search_candidates(
    store: GraphStore,
    query: str,
    source: SourcePolicy,
    *,
    root: Path | None = None,
) -> list[tuple[str, float]]:
    """Tìm ứng viên FTS5 bằng cả câu gốc lẫn dạng đã chuẩn hoá `camelCase`/`snake_case`."""
    if _is_tuned_explore_active():
        return _search_candidates_tuned(store, query, source, root=root)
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
    topic_ids: list[str] | None = None,
    text_ids: list[str] | None = None,
    expand_neighbors: bool = True,
) -> tuple[list[str], list[dict], list[tuple[str, float, list[str]]]]:
    vectors = vector_ids or []
    topics = topic_ids or []
    texts = text_ids or []
    if mode == "semantic":
        top_seed_ids = list(dict.fromkeys([*anchor_ids, *vectors[:5]]))
    elif mode == "hybrid":
        if vectors:
            prelim = rrf({"search": search_ids, "vector": vectors}, {"search": 1.0, "vector": vector_weight})
            top_seed_ids = list(dict.fromkeys([*anchor_ids, *[nid for nid, _score, _why in prelim[:5]]]))
        else:
            top_seed_ids = list(dict.fromkeys([*anchor_ids, *search_ids[:5], *topics[:3]]))
    elif mode == "topic":
        top_seed_ids = list(dict.fromkeys([*anchor_ids, *topics[:5], *vectors[:3], *search_ids[:3]]))
    elif mode == "text":
        top_seed_ids = list(dict.fromkeys([*anchor_ids, *texts[:5], *search_ids[:3]]))
    else:
        top_seed_ids = list(dict.fromkeys([*anchor_ids, *search_ids[:5]]))
    seed_pks = [store.pk_of(nid) for nid in top_seed_ids[:5] if store.get_node(nid) is not None]

    tuned_active = _is_tuned_explore_active()
    rwr_ids: list[str] = []
    if expand_neighbors and use_rwr and top_seed_ids:
        seed_weights = {nid: (3.0 if nid in anchor_ids else search_score_map.get(nid, 1.0)) for nid in top_seed_ids}
        rwr_ranked = rank_with_rwr(
            store,
            top_seed_ids,
            seed_scores=seed_weights,
            alpha=None if tuned_active else DEFAULT_ALPHA,
            iterations=None if tuned_active else DEFAULT_ITERATIONS,
            max_nodes=None if tuned_active else MAX_SUBGRAPH_NODES,
            allowed_file=source.allows,
        )
        rwr_ids = [nid for nid, _ in rwr_ranked]

    flows = flows_for_nodes(store, seed_pks, limit=3) if expand_neighbors else []
    flow_ids = [step["node"]["id"] for step in flow_json(store, flows[0]["id"])["steps"]] if flows else []

    neighbor_ids: list[str] = []
    if expand_neighbors:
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

    ranked_lists: dict[str, list[str]] = {
        "anchor": anchor_ids,
        "search": search_ids,
        "vector": vectors,
        "rwr": rwr_ids,
        "flow": flow_ids,
        "neighbors": neighbor_ids,
    }
    if topics:
        ranked_lists["topic"] = topics
    if texts:
        ranked_lists["text"] = texts
    base_weights = EXPLORE_TUNED_WEIGHTS if tuned_active else EXPLORE_WEIGHTS
    ranked = rrf(
        ranked_lists,
        {**base_weights, "vector": vector_weight},
        k=12 if tuned_active else 60,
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
    anchor_spans: dict[str, tuple[int, int]] | None = None,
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
        if node is None or not node.file:
            continue
        if node.line_start is not None and node.line_end is not None:
            start, end = node.line_start, node.line_end
        elif anchor_spans and nid in anchor_spans:
            start, end = anchor_spans[nid]
        else:
            continue
        if node.is_test and not want_tests:
            continue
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


def _collect_explore_node_ids(result: dict[str, Any]) -> list[str]:
    node_ids: list[str] = []
    seen_ids: set[str] = set()

    def _add(node_dict: Any) -> None:
        if isinstance(node_dict, dict):
            nid = node_dict.get("id")
            if isinstance(nid, str) and nid not in seen_ids:
                seen_ids.add(nid)
                node_ids.append(nid)

    for group_key in ("items", "pointers", "deduped"):
        for entry in result.get(group_key) or []:
            _add(entry.get("node"))
    for fl in result.get("flows") or []:
        _add(fl.get("entry"))
    blast = result.get("blast_radius")
    if isinstance(blast, dict):
        for imp in blast.get("impacted") or []:
            _add(imp.get("node"))
        for tst in blast.get("tests") or []:
            _add(tst)
    return node_ids


def _apply_enriched_node(node_dict: Any, enriched_map: dict[str, dict[str, Any]], *, sanitize: bool) -> None:
    if not isinstance(node_dict, dict):
        return
    nid = node_dict.get("id")
    if isinstance(nid, str) and nid in enriched_map:
        en = enriched_map[nid]
        node_dict["community_id"] = en.get("community_id")
        node_dict["community_label"] = en.get("community_label")
        node_dict["label"] = en.get("label")
        node_dict["qualified_name"] = en.get("qualified_name")
    elif sanitize:
        sanitize_node_display(node_dict)


def _enrich_and_sanitize_explore(
    store: GraphStore,
    result: dict[str, Any],
    source: SourcePolicy,
    *,
    sanitize: bool,
) -> None:
    """Điền `community_id`/`community_label` và thoát ký tự spoofable trên tên hiển thị."""
    node_ids = _collect_explore_node_ids(result)
    nodes_objs = [n for nid in node_ids if (n := store.get_node(nid)) is not None]
    enriched_map = {
        d["id"]: d
        for d in node_dicts(store, nodes_objs, source, sanitize=sanitize)
    }

    for it in result.get("items") or []:
        _apply_enriched_node(it.get("node"), enriched_map, sanitize=sanitize)
    for ptr in result.get("pointers") or []:
        _apply_enriched_node(ptr.get("node"), enriched_map, sanitize=sanitize)
        if sanitize and isinstance(ptr.get("summary"), str):
            ptr["summary"] = escape_display_identifier(ptr["summary"])
    for d in result.get("deduped") or []:
        _apply_enriched_node(d.get("node"), enriched_map, sanitize=sanitize)
    for fl in result.get("flows") or []:
        _apply_enriched_node(fl.get("entry"), enriched_map, sanitize=sanitize)
        if sanitize:
            for k in ("name", "detail"):
                if isinstance(fl.get(k), str):
                    fl[k] = escape_display_identifier(fl[k])
    blast = result.get("blast_radius")
    if isinstance(blast, dict):
        for imp in blast.get("impacted") or []:
            _apply_enriched_node(imp.get("node"), enriched_map, sanitize=sanitize)
        for tst in blast.get("tests") or []:
            _apply_enriched_node(tst, enriched_map, sanitize=sanitize)


def _attach_explore_partials(
    store: GraphStore,
    items: list[dict[str, Any]],
    pointers: list[dict[str, Any]],
    deduped: list[dict[str, Any]],
    anchors: list[tuple[str, int]],
    ui_files: set[str],
    source: SourcePolicy,
) -> dict[str, dict[str, Any]]:
    touched_files = {
        *(f for f, _ in anchors),
        *ui_files,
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
    return partials


def _topic_candidates(
    store: GraphStore,
    query: str,
    source: SourcePolicy,
    model: ModelGraph,
) -> tuple[list[str], list[dict[str, Any]]]:
    """Thu thập nút chủ đề (`document`, `concept`) và thành viên cộng đồng có nhãn khớp truy vấn."""
    q_tokens = {fold(tok) for tok in split_identifier(query or "") if fold(tok)}
    topic_ids: list[str] = []
    seen: set[str] = set()
    matched_communities: list[dict[str, Any]] = []

    for doc_node, _ in search(store.conn, query, kinds={NodeKind.DOCUMENT, NodeKind.CONCEPT}, limit=15, any_terms=True):
        if doc_node.file is not None and not source.allows(doc_node.file):
            continue
        if not model.allows_node(doc_node.id):
            continue
        if doc_node.id not in seen:
            seen.add(doc_node.id)
            topic_ids.append(doc_node.id)

    if q_tokens:
        rows = store.conn.execute(
            "SELECT ma_khoi, ten, mo_ta FROM khoi_kien_truc ORDER BY ma_khoi"
        ).fetchall()
        for row in rows:
            cid = int(row["ma_khoi"])
            if not model._allows_block(f"com:{cid}"):
                continue
            label = str(row["ten"] or "")
            desc = str(row["mo_ta"] or "")
            hay = {fold(tok) for tok in split_identifier(f"{label} {desc}") if fold(tok)}
            overlap = sorted(q_tokens & hay)
            if not overlap:
                continue
            members = store.conn.execute(
                "SELECT n.id_nut FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
                " WHERE n.ma_khoi = ? AND n.loai_nut <> 'file' ORDER BY n.dong_bat_dau, n.id_nut LIMIT 10",
                (cid,),
            ).fetchall()
            kept_members: list[str] = []
            for mrow in members:
                nid = str(mrow[0])
                node_obj = store.get_node(nid)
                if node_obj is None or not model.allows_node(nid):
                    continue
                if node_obj.file is not None and not source.allows(node_obj.file):
                    continue
                kept_members.append(nid)
                if nid not in seen:
                    seen.add(nid)
                    topic_ids.append(nid)
            if kept_members:
                matched_communities.append({
                    "community_id": cid,
                    "label": label,
                    "matched_terms": overlap,
                    "member_count": len(kept_members),
                })

    return topic_ids, matched_communities


def _text_candidates(
    store: GraphStore,
    root: Path,
    query: str,
    source: SourcePolicy,
    model: ModelGraph,
) -> list[str]:
    """Khớp văn bản thuần qua `grep` (tôn trọng `SourcePolicy`), ánh xạ về nút chứa."""
    if not query or not query.strip():
        return []
    try:
        res = project_grep(root, source, query.strip(), literal=True, case_sensitive=False, limit=60, enclosing=False)
    except ApiError as exc:
        if exc.code == "protected_source":
            return []
        raise
    ids: list[str] = []
    seen: set[str] = set()
    for hit in res.get("matches") or []:
        rel = str(hit.get("file") or "")
        line = int(hit.get("line") or 0)
        if not rel or line < 1 or not source.allows(rel):
            continue
        nid: str | None = None
        try:
            located = locate_json(store, rel, line, source=source)
            nid = str(located["node"]["id"])
        except ApiError:
            fnode = store.get_node(f"{rel}#file")
            if fnode is not None:
                nid = fnode.id
        if nid and nid not in seen and model.allows_node(nid):
            seen.add(nid)
            ids.append(nid)
    return ids


def _finalize_group_buckets(buckets: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    groups: list[dict[str, Any]] = []
    for bucket in buckets.values():
        bucket["count"] = len(bucket["node_ids"])
        bucket["direct_count"] = len(bucket["direct_node_ids"])
        bucket["neighbor_count"] = len(bucket["neighbor_node_ids"])
        bucket["relation_reason"] = (
            f"{bucket['label']}: {bucket['direct_count']} kết quả trực tiếp, "
            f"{bucket['neighbor_count']} láng giềng mở rộng"
        )
        groups.append(bucket)
    groups.sort(key=lambda g: (-g["direct_count"], -g["count"], g["key"]))
    return groups


def _append_group_member(bucket: dict[str, Any], node: dict[str, Any], score: float, direct_set: set[str]) -> None:
    nid = str(node["id"])
    if nid in bucket["node_ids"]:
        return
    bucket["node_ids"].append(nid)
    role = "direct" if nid in direct_set else "neighbor"
    bucket["direct_node_ids" if role == "direct" else "neighbor_node_ids"].append(nid)
    bucket["items"].append({
        "id": nid,
        "label": node.get("label"),
        "kind": node.get("kind"),
        "file": node.get("file"),
        "role": role,
        "score": score,
    })


def _group_by_community(entries: list[dict[str, Any]], direct_set: set[str]) -> list[dict[str, Any]]:
    buckets: dict[str, dict[str, Any]] = {}
    for ent in entries:
        node = ent["node"]
        cid = node.get("community_id")
        clabel = node.get("community_label")
        key = f"community:{cid}" if cid is not None else "community:ungrouped"
        bucket = buckets.setdefault(key, {
            "key": key,
            "kind": "community",
            "community_id": cid,
            "label": clabel or (f"Cụm {cid}" if cid is not None else "Chưa phân cụm"),
            "node_ids": [],
            "direct_node_ids": [],
            "neighbor_node_ids": [],
            "items": [],
        })
        _append_group_member(bucket, node, ent["score"], direct_set)
    return _finalize_group_buckets(buckets)


def _group_by_flow(
    store: GraphStore,
    entries: list[dict[str, Any]],
    direct_set: set[str],
    model: ModelGraph,
) -> list[dict[str, Any]]:
    node_to_flows: dict[str, list[dict[str, Any]]] = {}
    all_nids = [str(ent["node"]["id"]) for ent in entries]
    pks = {nid: store.pk_of(nid) for nid in dict.fromkeys(all_nids) if store.get_node(nid) is not None}
    if pks:
        pk_to_nids: dict[int, list[str]] = {}
        for nid, pk in pks.items():
            pk_to_nids.setdefault(pk, []).append(nid)
        pk_list = list(pk_to_nids)
        marks = ",".join("?" * len(pk_list))
        rows = store.conn.execute(
            "SELECT b.ma_nut, l.ma_luong, l.ten, l.loai_vao"
            " FROM buoc_luong b JOIN luong l ON l.ma_luong = b.ma_luong"
            f" WHERE b.ma_nut IN ({marks}) ORDER BY l.diem DESC, l.ma_luong ASC",
            pk_list,
        ).fetchall()
        for row in rows:
            fid = int(row["ma_luong"])
            if not model._allows_flow(fid):
                continue
            finfo = {"flow_id": fid, "label": str(row["ten"]), "entry_kind": str(row["loai_vao"])}
            for nid in pk_to_nids.get(int(row["ma_nut"]), ()):
                node_to_flows.setdefault(nid, []).append(finfo)

    buckets: dict[str, dict[str, Any]] = {}
    for ent in entries:
        node = ent["node"]
        nid = str(node["id"])
        flist = node_to_flows.get(nid) or [{"flow_id": None, "label": "Ngoài luồng thực thi", "entry_kind": None}]
        for fl in flist:
            fid = fl["flow_id"]
            key = f"flow:{fid}" if fid is not None else "flow:unassigned"
            bucket = buckets.setdefault(key, {
                "key": key,
                "kind": "flow",
                "flow_id": fid,
                "label": fl["label"],
                "entry_kind": fl["entry_kind"],
                "node_ids": [],
                "direct_node_ids": [],
                "neighbor_node_ids": [],
                "items": [],
            })
            _append_group_member(bucket, node, ent["score"], direct_set)
    return _finalize_group_buckets(buckets)


def _build_explore_groups(
    store: GraphStore,
    filtered: dict[str, Any],
    group_by: str | None,
    direct_set: set[str],
    model: ModelGraph,
) -> list[dict[str, Any]]:
    if group_by is None:
        return []
    entries = [
        {"node": entry["node"], "score": entry.get("score", 0.0)}
        for key in ("items", "pointers")
        for entry in (filtered.get(key) or [])
        if isinstance(entry.get("node"), dict) and entry["node"].get("id")
    ]
    if group_by == "community":
        return _group_by_community(entries, direct_set)
    return _group_by_flow(store, entries, direct_set, model)


def _resolve_explore_vectors(
    store: GraphStore,
    root: Path,
    query: str,
    *,
    mode: str,
    data_dir: Path | None,
    source: SourcePolicy,
) -> tuple[list[str], float, bool]:
    if mode not in ("semantic", "hybrid", "topic"):
        return [], 1.0, False
    from nexgraph_engine.analysis.semantic_search.search import SemanticSearchUnavailable, semantic_rank_ids
    if mode == "semantic":
        if data_dir is None:
            raise ValueError("Thiếu thư mục dữ liệu engine cho tìm kiếm ngữ nghĩa")
        if not query.strip():
            return [], 1.0, True
        v_ids, v_w = semantic_rank_ids(store, root, query, data_dir=Path(data_dir), source=source, limit=20)
        return v_ids, v_w, True
    if data_dir is None or not query.strip():
        return [], 1.0, False
    try:
        v_ids, v_w = semantic_rank_ids(store, root, query, data_dir=Path(data_dir), source=source, limit=20)
        return v_ids, v_w, True
    except SemanticSearchUnavailable:
        return [], 1.0, False


def _attach_mode_grouping(
    store: GraphStore,
    filtered: dict[str, Any],
    *,
    mode: str,
    group_by: str | None,
    vector_enabled: bool,
    direct_candidates: set[str],
    topic_communities: list[dict[str, Any]],
    model: ModelGraph,
) -> None:
    visible_ids: list[str] = []
    for key in ("items", "pointers"):
        for entry in (filtered.get(key) or []):
            nid = (entry.get("node") or {}).get("id")
            if isinstance(nid, str) and nid not in visible_ids:
                visible_ids.append(nid)
    direct_node_ids = [nid for nid in visible_ids if nid in direct_candidates]
    direct_set = set(direct_node_ids)
    filtered["mode"] = mode
    filtered["group_by"] = group_by
    filtered["vector_enabled"] = vector_enabled
    filtered["direct_node_ids"] = direct_node_ids
    filtered["neighbor_node_ids"] = [nid for nid in visible_ids if nid not in direct_set]
    filtered["counts"] = {
        "direct": len(direct_node_ids),
        "neighbors": len(filtered["neighbor_node_ids"]),
        "total": len(visible_ids),
        "items": len(filtered.get("items") or []),
        "pointers": len(filtered.get("pointers") or []),
    }
    filtered["groups"] = _build_explore_groups(store, filtered, group_by, direct_set, model)
    if topic_communities:
        filtered["topic_communities"] = topic_communities


def _study_blind_tokens(node_dict: dict[str, Any]) -> list[str]:
    tokens: set[str] = set()
    for raw in (node_dict.get("label"), node_dict.get("qualified_name")):
        if not isinstance(raw, str) or not raw.strip():
            continue
        cleaned = raw.removesuffix("()").strip()
        if len(cleaned) >= 2:
            tokens.add(cleaned)
        for part in re.split(r"[.:/\\#\s]+", cleaned):
            p = part.strip()
            if len(p) >= 2 and not p.startswith("__"):
                tokens.add(p)
    return sorted(tokens, key=lambda s: (-len(s), s.lower()))


def _study_redact_text(text: str, forbidden: list[str], *, replacement: str = "[ẩn định danh]") -> str:
    if not text:
        return ""
    out = text
    for tok in forbidden:
        if len(tok) < 2:
            continue
        escaped = re.escape(tok)
        if len(tok) >= 4:
            pat = rf"(?<![A-Za-z0-9]){escaped}(?:\(\))?(?![A-Za-z0-9])"
        else:
            pat = rf"(?<![A-Za-z0-9_]){escaped}(?:\(\))?(?![A-Za-z0-9_])"
        out = re.sub(pat, replacement, out, flags=re.IGNORECASE)
    return out


def _collect_study_evidence(
    store: GraphStore,
    target_node: dict[str, Any],
    source: SourcePolicy,
) -> tuple[list[str], list[dict[str, Any]]]:
    nid = str(target_node.get("id") or "")
    node_obj = store.get_node(nid)
    if node_obj is None:
        return [], []
    pk = store.pk_of(nid)
    evidence_sources: list[str] = []
    evidence_items: list[dict[str, Any]] = []

    def _add(kind: str, detail: str, file_rel: str | None = None, line: int | None = None) -> None:
        if kind not in evidence_sources:
            evidence_sources.append(kind)
        evidence_items.append({
            "kind": kind,
            "detail": detail,
            "file": file_rel,
            "line": line,
        })

    # route / event từ luồng hoặc cạnh HANDLES
    for f_row in store.conn.execute(
        "SELECT l.loai_vao, l.mo_ta_vao, l.ten FROM luong l WHERE l.ma_nut_vao = ?",
        (pk,),
    ).fetchall():
        kind_f = str(f_row[0])
        desc = str(f_row[1] or f_row[2])
        if kind_f == "route":
            _add("route", f"HTTP route {desc}", node_obj.file, node_obj.line_start)
        elif kind_f == "event":
            _add("event", f"Event {desc}", node_obj.file, node_obj.line_start)

    for r_row in store.conn.execute(
        "SELECT nr.nhan, c.dong_bang_chung FROM canh c JOIN nut nr ON nr.ma_nut = c.ma_nut_dich"
        " WHERE c.ma_nut_nguon = ? AND c.loai_canh = 'HANDLES' AND nr.loai_nut = 'route'",
        (pk,),
    ).fetchall():
        _add("route", f"Handles route {r_row[0]}", node_obj.file, r_row[1])

    if node_obj.doc:
        _add("string", node_obj.doc.splitlines()[0][:120], node_obj.file, node_obj.line_start)

    for t_row in store.conn.execute(
        "SELECT nt.nhan, tt.duong_dan_tuong_doi, nt.dong_bat_dau FROM canh c"
        " JOIN nut nt ON nt.ma_nut = c.ma_nut_dich LEFT JOIN tep tt ON tt.ma_tep = nt.ma_tep"
        " WHERE c.ma_nut_nguon = ? AND c.loai_canh = 'TESTED_BY'",
        (pk,),
    ).fetchall():
        tfile = str(t_row[1]) if t_row[1] else None
        if tfile and tfile != EXTERNAL_FILE and not source.allows(tfile):
            continue
        _add("test", f"Tested by {t_row[0]}", tfile, t_row[2])

    for d_row in store.conn.execute(
        "SELECT nd.nhan, c.loai_con, c.dong_bang_chung FROM canh c JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " WHERE c.ma_nut_nguon = ? AND c.loai_canh = 'REFERENCES'"
        " AND (nd.loai_nut = 'table' OR c.loai_con IN ('reads_table', 'writes_table', 'migrates_table'))",
        (pk,),
    ).fetchall():
        _add("data", f"{d_row[1] or 'references'} table {d_row[0]}", node_obj.file, d_row[2])

    try:
        ky_rows = store.conn.execute(
            "SELECT loai, noi_dung, node_ids_json FROM ky_uc"
            " WHERE loai IN ('decision', 'incident', 'lesson') AND trang_thai <> 'het_hieu_luc'"
            " ORDER BY tao_luc DESC LIMIT 20"
        ).fetchall()
    except Exception:
        ky_rows = []
    for kloai, ktext, kjson in ky_rows:
        try:
            nids = [str(x) for x in json.loads(kjson or "[]")]
        except ValueError:
            nids = []
        if nid in nids and all((n := store.get_node(x)) is None or n.file is None or source.allows(n.file) for x in nids):
            _add("history", f"{kloai}: {str(ktext).splitlines()[0][:100]}", node_obj.file, node_obj.line_start)

    for rel_row in store.conn.execute(
        "SELECT c.loai_canh, nd.nhan, td.duong_dan_tuong_doi, c.dong_bang_chung"
        " FROM canh c JOIN nut nd ON nd.ma_nut = c.ma_nut_dich LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
        " WHERE c.ma_nut_nguon = ? AND c.loai_canh IN ('CALLS', 'INHERITS', 'IMPLEMENTS', 'HTTP_CALLS')"
        " ORDER BY c.ma_canh ASC LIMIT 5",
        (pk,),
    ).fetchall():
        tfile = str(rel_row[2]) if rel_row[2] else None
        if tfile and tfile != EXTERNAL_FILE and not source.allows(tfile):
            continue
        _add("relation", f"{rel_row[0]} -> {rel_row[1]}", node_obj.file, rel_row[3])

    return evidence_sources, evidence_items


def _opaque_study_id(raw_id: str, *, target_id: str, opaque_target_id: str, forbidden: list[str]) -> str:
    if raw_id == target_id:
        return opaque_target_id
    if _study_redact_text(raw_id, forbidden) != raw_id:
        return f"study:node:{hashlib.sha256(raw_id.encode('utf-8')).hexdigest()[:12]}"
    return raw_id


def _is_study_target_file(val: Any, *, tfile: str, forbidden: list[str]) -> bool:
    if not isinstance(val, str) or not val:
        return False
    return (bool(tfile) and val == tfile) or (_study_redact_text(val, forbidden) != val)


def _redact_study_node(
    node: dict[str, Any],
    *,
    target_id: str,
    opaque_target_id: str,
    tfile: str,
    forbidden: list[str],
    force_blind: bool = False,
) -> None:
    raw_id = str(node.get("id") or "")
    is_target = force_blind or (raw_id == target_id)
    if is_target or _study_redact_text(raw_id, forbidden) != raw_id:
        node["id"] = (
            _opaque_study_id(raw_id, target_id=target_id, opaque_target_id=opaque_target_id, forbidden=forbidden)
            if raw_id
            else opaque_target_id
        )
    if is_target:
        node["label"] = "[ẩn định danh]"
        node["qualified_name"] = "[ẩn định danh]"
        node["file"] = "[ẩn định danh]"
    else:
        for key in ("label", "qualified_name", "community_label"):
            if isinstance(node.get(key), str):
                node[key] = _study_redact_text(node[key], forbidden)
        if _is_study_target_file(node.get("file"), tfile=tfile, forbidden=forbidden):
            node["file"] = "[ẩn định danh]"
    if isinstance(node.get("signature"), str):
        node["signature"] = _study_redact_text(node["signature"], forbidden)


def _redact_study_pointer(
    ptr: dict[str, Any],
    *,
    target_id: str,
    opaque_target_id: str,
    tfile: str,
    forbidden: list[str],
) -> None:
    node = ptr.get("node")
    was_target = isinstance(node, dict) and node.get("id") == target_id
    if isinstance(node, dict):
        _redact_study_node(
            node,
            target_id=target_id,
            opaque_target_id=opaque_target_id,
            tfile=tfile,
            forbidden=forbidden,
            force_blind=was_target,
        )
    raw_ptr = ptr.get("pointer")
    if was_target or (
        isinstance(raw_ptr, str)
        and ((tfile and raw_ptr.startswith(f"{tfile}:")) or _study_redact_text(raw_ptr, forbidden) != raw_ptr)
    ):
        ptr["pointer"] = "[ẩn định danh]"
    if isinstance(ptr.get("summary"), str):
        ptr["summary"] = _study_redact_text(ptr["summary"], forbidden)


def _redact_study_items(
    items: list[dict[str, Any]],
    *,
    target_id: str,
    opaque_target_id: str,
    tfile: str,
    forbidden: list[str],
) -> None:
    for entry in items:
        node = entry.get("node")
        was_target = isinstance(node, dict) and node.get("id") == target_id
        if isinstance(node, dict):
            _redact_study_node(
                node,
                target_id=target_id,
                opaque_target_id=opaque_target_id,
                tfile=tfile,
                forbidden=forbidden,
                force_blind=was_target,
            )
        if "file" in entry and (was_target or _is_study_target_file(entry.get("file"), tfile=tfile, forbidden=forbidden)):
            entry["file"] = "[ẩn định danh]"
        code = entry.get("code")
        if isinstance(code, dict):
            if was_target or _is_study_target_file(code.get("file"), tfile=tfile, forbidden=forbidden):
                code["file"] = "[ẩn định danh]"
            for ckey in ("text", "numbered"):
                if isinstance(code.get(ckey), str):
                    code[ckey] = _study_redact_text(code[ckey], forbidden)
        if isinstance(entry.get("pointers"), list):
            new_ptrs: list[Any] = []
            for sub_ptr in entry["pointers"]:
                if isinstance(sub_ptr, dict):
                    _redact_study_pointer(
                        sub_ptr,
                        target_id=target_id,
                        opaque_target_id=opaque_target_id,
                        tfile=tfile,
                        forbidden=forbidden,
                    )
                    new_ptrs.append(sub_ptr)
                else:
                    s_ptr = str(sub_ptr)
                    is_leak = was_target or (tfile and s_ptr.startswith(f"{tfile}:")) or _study_redact_text(s_ptr, forbidden) != s_ptr
                    new_ptrs.append("[ẩn định danh]" if is_leak else sub_ptr)
            entry["pointers"] = new_ptrs


def _redact_study_collections(
    filtered: dict[str, Any],
    *,
    target_id: str,
    opaque_target_id: str,
    tfile: str,
    forbidden: list[str],
) -> None:
    blast = filtered.get("blast_radius")
    if isinstance(blast, dict):
        if isinstance(blast.get("seeds"), list):
            blast["seeds"] = [
                _opaque_study_id(str(s), target_id=target_id, opaque_target_id=opaque_target_id, forbidden=forbidden)
                for s in blast["seeds"]
            ]
        for imp in blast.get("impacted") or []:
            if isinstance(imp.get("node"), dict):
                _redact_study_node(imp["node"], target_id=target_id, opaque_target_id=opaque_target_id, tfile=tfile, forbidden=forbidden)
        for tst in blast.get("tests") or []:
            if isinstance(tst, dict):
                _redact_study_node(tst, target_id=target_id, opaque_target_id=opaque_target_id, tfile=tfile, forbidden=forbidden)

    for id_key in ("direct_node_ids", "neighbor_node_ids"):
        if isinstance(filtered.get(id_key), list):
            filtered[id_key] = [
                _opaque_study_id(str(x), target_id=target_id, opaque_target_id=opaque_target_id, forbidden=forbidden)
                for x in filtered[id_key]
            ]
    for grp in filtered.get("groups") or []:
        for g_key in ("node_ids", "direct_node_ids", "neighbor_node_ids"):
            if isinstance(grp.get(g_key), list):
                grp[g_key] = [
                    _opaque_study_id(str(x), target_id=target_id, opaque_target_id=opaque_target_id, forbidden=forbidden)
                    for x in grp[g_key]
                ]
        for git in grp.get("items") or []:
            if isinstance(git, dict):
                _redact_study_node(
                    git,
                    target_id=target_id,
                    opaque_target_id=opaque_target_id,
                    tfile=tfile,
                    forbidden=forbidden,
                    force_blind=(git.get("id") == target_id),
                )


def _redact_study_payload(
    filtered: dict[str, Any],
    *,
    target_id: str,
    opaque_target_id: str,
    tfile: str,
    forbidden: list[str],
) -> None:
    """Che toàn bộ định danh chứa tên symbol/tệp đáp án khỏi payload trả về khi chưa mở (`revealed=False`)."""
    _redact_study_items(
        filtered.get("items") or [],
        target_id=target_id,
        opaque_target_id=opaque_target_id,
        tfile=tfile,
        forbidden=forbidden,
    )
    for ptr in filtered.get("pointers") or []:
        if isinstance(ptr, dict):
            _redact_study_pointer(ptr, target_id=target_id, opaque_target_id=opaque_target_id, tfile=tfile, forbidden=forbidden)

    for d in filtered.get("deduped") or []:
        node = d.get("node")
        was_target = isinstance(node, dict) and node.get("id") == target_id
        if isinstance(node, dict):
            _redact_study_node(node, target_id=target_id, opaque_target_id=opaque_target_id, tfile=tfile, forbidden=forbidden, force_blind=was_target)
        raw_ref = d.get("ref")
        if was_target or (
            isinstance(raw_ref, str)
            and ((tfile and raw_ref.startswith(f"{tfile}:")) or _study_redact_text(raw_ref, forbidden) != raw_ref)
        ):
            d["ref"] = "[ẩn định danh]"

    for fl in filtered.get("flows") or []:
        if isinstance(fl.get("entry"), dict):
            _redact_study_node(fl["entry"], target_id=target_id, opaque_target_id=opaque_target_id, tfile=tfile, forbidden=forbidden)
        for k in ("name", "detail"):
            if isinstance(fl.get(k), str):
                fl[k] = _study_redact_text(fl[k], forbidden)

    if isinstance(filtered.get("anchors"), list):
        filtered["anchors"] = [
            "[ẩn định danh]"
            if ((tfile and str(a).startswith(f"{tfile}:")) or str(a) == tfile or _study_redact_text(str(a), forbidden) != str(a))
            else a
            for a in filtered["anchors"]
        ]

    _redact_study_collections(
        filtered,
        target_id=target_id,
        opaque_target_id=opaque_target_id,
        tfile=tfile,
        forbidden=forbidden,
    )


def _attach_study_intent(
    store: GraphStore,
    filtered: dict[str, Any],
    source: SourcePolicy,
    *,
    hint_level: int,
    revealed: bool,
    is_stale: bool,
) -> None:
    """Bổ sung gợi ý từng mức cho `nexgraph_explore(intent='study')` — che tên đáp án khi chưa mở (`revealed=False`)."""
    items = filtered.get("items") or []
    pointers = filtered.get("pointers") or []
    target_node: dict[str, Any] | None = None
    if items and isinstance(items[0].get("node"), dict):
        target_node = items[0]["node"]
    elif pointers and isinstance(pointers[0].get("node"), dict):
        target_node = pointers[0]["node"]

    if target_node is None:
        filtered["study_guidance"] = {
            "intent": "study",
            "hint_level": hint_level,
            "revealed": revealed,
            "target_node_id": None,
            "evidence_sources": [],
            "hints": [],
            "current_hint": None,
            "evidence_explanation": None,
            "grading_suspended": bool(is_stale),
        }
        return

    target_id = str(target_node.get("id") or "")
    opaque_target_id = f"study:target:{hashlib.sha256(target_id.encode('utf-8')).hexdigest()[:12]}"
    forbidden = _study_blind_tokens(target_node)
    ev_sources, ev_items = _collect_study_evidence(store, target_node, source)

    clue_parts = [_study_redact_text(str(e["detail"]), forbidden) for e in ev_items[:3]]
    clue_summary = "; ".join(clue_parts) if clue_parts else "Quan sát hành vi gọi hàm và xử lý dữ liệu liên quan."
    h1 = _study_redact_text(f"Gợi ý mức 1 (Hành vi): {clue_summary}", forbidden)

    tfile = str(target_node.get("file") or "")
    tdir = posixpath.dirname(tfile) or "."
    tkind = str(target_node.get("kind") or "symbol")
    comm_label = target_node.get("community_label")
    scope_txt = f"cụm {comm_label}, " if comm_label else ""
    h2 = _study_redact_text(f"Gợi ý mức 2 (Phạm vi): Tìm {tkind} trong {scope_txt}thư mục `{tdir}/`.", forbidden)

    l_start = target_node.get("line_start") or 1
    l_end = target_node.get("line_end") or l_start
    h3 = (
        f"Gợi ý mức 3 (Vị trí): Xem `{tfile}` dòng {l_start}–{l_end}."
        if tfile
        else "Gợi ý mức 3 (Vị trí): Đối chiếu trực tiếp định nghĩa nút mục tiêu."
    )
    all_hints = [
        {"level": 1, "text": h1},
        {"level": 2, "text": h2},
        {"level": 3, "text": h3},
    ]
    unlocked_hints = all_hints[:hint_level]

    if not revealed:
        _redact_study_payload(
            filtered,
            target_id=target_id,
            opaque_target_id=opaque_target_id,
            tfile=tfile,
            forbidden=forbidden,
        )

    filtered["study_guidance"] = {
        "intent": "study",
        "hint_level": hint_level,
        "revealed": revealed,
        "target_node_id": target_id if revealed else opaque_target_id,
        "evidence_sources": ev_sources,
        "hints": unlocked_hints,
        "current_hint": unlocked_hints[-1]["text"] if unlocked_hints else None,
        "evidence_explanation": ev_items if revealed else None,
        "grading_suspended": bool(is_stale),
    }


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
    ui_anchors: list[dict[str, Any]] | None = None,
    group_by: str | None = None,
    intent: str | None = None,
    hint_level: int = 1,
    revealed: bool = False,
) -> dict:
    """Truy hồi ngữ cảnh hợp nhất: line anchor + UI anchors + FTS5 + RWR + Flow + Blast Radius + Session dedup."""
    if mode not in EXPLORE_MODES:
        raise ValueError(f"Chế độ tìm kiếm không hợp lệ: {mode}")
    if group_by not in EXPLORE_GROUP_BY:
        raise ValueError(f"group_by không hợp lệ: {group_by}")
    if intent not in EXPLORE_INTENTS:
        raise ValueError(f"intent không hợp lệ: {intent}")
    if isinstance(hint_level, bool) or not isinstance(hint_level, int) or not 1 <= hint_level <= 3:
        raise ValueError(f"hint_level phải trong khoảng 1..3, nhận {hint_level!r}")
    source = source or SourcePolicy(root, store.last_exclude())
    model = ModelGraph(store, root, source=source)
    is_stale, stale_banner = _stale_status(store, root, sources_dir, out_dir, source=source)
    anchors = [(f, ln) for f, ln in extract_line_anchors(query) if source.allows(f)]
    query_anchor_ids = _resolve_anchor_seeds(store, anchors, source)
    ui_seed_ids, ui_anchor_labels, anchor_spans, ui_files, anchored_flows, rejected_ui_anchors = _resolve_ui_anchors(
        store, ui_anchors, source, model,
    )
    anchor_ids = list(dict.fromkeys([*query_anchor_ids, *ui_seed_ids]))
    anchor_labels = list(dict.fromkeys([*(f"{f}:{ln}" for f, ln in anchors), *ui_anchor_labels]))

    search_hits = _search_candidates(store, query, source, root=root) if mode != "semantic" else []
    if mode == "entity":
        search_hits = [
            (nid, sc) for nid, sc in search_hits
            if (n := store.get_node(nid)) is not None and n.kind not in (NodeKind.DOCUMENT, NodeKind.CONCEPT)
        ]
    search_ids = [nid for nid, _ in search_hits]
    topic_ids, topic_communities = _topic_candidates(store, query, source, model) if mode in ("topic", "hybrid") else ([], [])
    text_ids = _text_candidates(store, root, query, source, model) if mode == "text" else []
    vector_ids, vector_weight, vector_enabled = _resolve_explore_vectors(
        store, root, query, mode=mode, data_dir=data_dir, source=source,
    )

    if not anchor_ids and not search_ids and not vector_ids and not topic_ids and not text_ids:
        if not has_words(query):
            raise ValueError("Câu hỏi không có từ nào tìm được")
        early: dict = {
            "query": query,
            "items": [],
            "pointers": [],
            "deduped": [],
            "flows": [],
            "anchors": anchor_labels,
            "blast_radius": None,
            "tokens": 0,
            "chars": 0,
            "deduped_count": 0,
            "truncated": False,
            "stale": is_stale,
            "stale_banner": stale_banner,
            "suggestion": NO_MATCH_SUGGESTION,
        }
        if mode in ("entity", "topic", "text") or group_by is not None:
            early.update({
                "mode": mode, "group_by": group_by, "groups": [],
                "direct_node_ids": [], "neighbor_node_ids": [],
                "counts": {"direct": 0, "neighbors": 0, "total": 0, "items": 0, "pointers": 0},
            })
        if rejected_ui_anchors > 0:
            early["dropped_ui_anchors"] = rejected_ui_anchors
        anchor_partials = partial_extraction_by_file(store, [*(f for f, _ in anchors), *ui_files], source=source)
        if anchor_partials:
            early["partial_extractions"] = anchor_partials
        filtered_early = model.filter(early)
        if intent == "study":
            _attach_study_intent(store, filtered_early, source, hint_level=hint_level, revealed=revealed, is_stale=is_stale)
        return filtered_early

    top_seed_ids, flows, ranked = _gather_ranked_candidates(
        store, anchor_ids, search_ids, dict(search_hits), use_rwr=use_rwr, source=source,
        vector_ids=vector_ids, vector_weight=vector_weight, mode=mode,
        topic_ids=topic_ids, text_ids=text_ids, expand_neighbors=(mode != "text"),
    )
    if anchored_flows:
        seen_flow_ids = {f["id"] for f in anchored_flows if isinstance(f, dict) and "id" in f}
        flows = [*anchored_flows, *[f for f in flows if f.get("id") not in seen_flow_ids]]
    q_lower = query.lower()
    items, pointers, deduped, tokens_used, chars_used, truncated = _pack_explore_budget(
        store, root, ranked, anchor_ids,
        want_tests=("test" in q_lower or "kiểm thử" in q_lower),
        char_cap=min(max(500, int(budget)) * 4, max_inline_chars),
        skey=_session_key(session_id, store, root) if session_id else None,
        source=source, sources_dir=sources_dir, redact_documents=redact_documents, anchor_spans=anchor_spans,
    )
    blast = _collect_blast_radius(store, top_seed_ids, source) if include_blast_radius else None
    partials = _attach_explore_partials(store, items, pointers, deduped, anchors, ui_files, source)
    result: dict = {
        "query": query, "items": items, "pointers": pointers, "deduped": deduped, "flows": flows,
        "anchors": anchor_labels, "blast_radius": blast, "tokens": tokens_used, "chars": chars_used,
        "deduped_count": len(deduped), "truncated": truncated, "stale": is_stale, "stale_banner": stale_banner,
    }
    if rejected_ui_anchors > 0:
        result["dropped_ui_anchors"] = rejected_ui_anchors
    if partials:
        result["partial_extractions"] = partials
    filtered = model.filter(result)
    _enrich_and_sanitize_explore(store, filtered, source, sanitize=redact_documents)

    if mode in ("entity", "topic", "text") or group_by is not None:
        direct_candidates = set(anchor_ids) | set(search_ids) | set(vector_ids) | set(text_ids)
        if mode == "topic":
            direct_candidates |= set(topic_ids)
        _attach_mode_grouping(
            store, filtered, mode=mode, group_by=group_by, vector_enabled=vector_enabled,
            direct_candidates=direct_candidates, topic_communities=topic_communities, model=model,
        )
    if intent == "study":
        _attach_study_intent(store, filtered, source, hint_level=hint_level, revealed=revealed, is_stale=is_stale)
    return filtered
