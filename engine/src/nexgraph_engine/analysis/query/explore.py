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
from nexgraph_engine.analysis.query.rwr import DEFAULT_ALPHA, DEFAULT_ITERATIONS, MAX_SUBGRAPH_NODES, rank_with_rwr
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.core.text.keywords import normalize_query
from nexgraph_engine.core.text.sanitize import escape_display_identifier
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
    rel = raw_file.strip().replace("\\", "/").lstrip("./")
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
) -> dict:
    """Truy hồi ngữ cảnh hợp nhất: line anchor + UI anchors + FTS5 + RWR + Flow + Blast Radius + Session dedup."""
    if mode not in ("keyword", "semantic", "hybrid"):
        raise ValueError(f"Chế độ tìm kiếm không hợp lệ: {mode}")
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
    search_hits = _search_candidates(store, query, source) if mode != "semantic" else []
    search_ids = [nid for nid, _ in search_hits]
    vector_ids: list[str] = []
    vector_weight = 1.0
    if mode != "keyword":
        from nexgraph_engine.analysis.semantic_search.search import semantic_rank_ids
        if data_dir is None:
            raise ValueError("Thiếu thư mục dữ liệu engine cho tìm kiếm ngữ nghĩa")
        if query.strip():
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
        if rejected_ui_anchors > 0:
            early["dropped_ui_anchors"] = rejected_ui_anchors
        anchor_partials = partial_extraction_by_file(store, [*(f for f, _ in anchors), *ui_files], source=source)
        if anchor_partials:
            early["partial_extractions"] = anchor_partials
        return model.filter(early)

    top_seed_ids, flows, ranked = _gather_ranked_candidates(
        store, anchor_ids, search_ids, dict(search_hits), use_rwr=use_rwr, source=source,
        vector_ids=vector_ids, vector_weight=vector_weight, mode=mode,
    )
    if anchored_flows:
        seen_flow_ids = {f["id"] for f in anchored_flows if isinstance(f, dict) and "id" in f}
        flows = [*anchored_flows, *[f for f in flows if f.get("id") not in seen_flow_ids]]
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
        anchor_spans=anchor_spans,
    )
    blast = _collect_blast_radius(store, top_seed_ids, source) if include_blast_radius else None
    partials = _attach_explore_partials(store, items, pointers, deduped, anchors, ui_files, source)
    result: dict = {
        "query": query,
        "items": items,
        "pointers": pointers,
        "deduped": deduped,
        "flows": flows,
        "anchors": anchor_labels,
        "blast_radius": blast,
        "tokens": tokens_used,
        "chars": chars_used,
        "deduped_count": len(deduped),
        "truncated": truncated,
        "stale": is_stale,
        "stale_banner": stale_banner,
    }
    if rejected_ui_anchors > 0:
        result["dropped_ui_anchors"] = rejected_ui_anchors
    if partials:
        result["partial_extractions"] = partials
    filtered = model.filter(result)
    _enrich_and_sanitize_explore(store, filtered, source, sanitize=redact_documents)
    return filtered
