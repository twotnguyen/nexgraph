"""Gói ngữ cảnh theo ngân sách token cho chat và MCP, cộng định vị nút theo `tệp:dòng`.

Ý tưởng (hợp nhất xếp hạng bằng Reciprocal Rank Fusion, dựng ngữ cảnh theo ngân sách token) port từ coderag
(Apache-2.0, commit a3b13ceac38dfd0f420e0dd9e94447675e1a4a69, `retrieval/fusion.py` và `context/builder.py`).
Modified by NexGraph contributors, 2026.
"""
from __future__ import annotations

import hashlib
import subprocess
from collections import Counter
from pathlib import Path
from typing import Any

from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.subprocesses import run_captured, safe_git_cmd, safe_git_env
from nexgraph_engine.core.text.fusion import rrf
from nexgraph_engine.analysis.flows.query import flow_json, flows_for_nodes
from nexgraph_engine.analysis.query.contracts import node_dicts, node_json, partial_extraction_for_file, read_code
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.project_files import read_source_text
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.core.text.terms import NO_MATCH_SUGGESTION, has_words
from nexgraph_engine.core.schema.enums import EdgeType
from nexgraph_engine.indexing.index.discovery import sha256_file
from nexgraph_engine.indexing.index.extra_sources import is_source_path
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.search import search

WEIGHTS = {"search": 1.0, "flow": 0.8, "neighbors": 0.6}
MAX_CODE_SPAN = 60
SEEDS = 3
NEIGHBORS_PER_SEED = 20
def build_context(store: GraphStore, root: Path, question: str, budget: int = 4000, *,
                  source: SourcePolicy | None = None, sources_dir: Path | None = None,
                  redact_documents: bool = False, mode: str = "keyword",
                  data_dir: Path | None = None, sections: list[str] | str | None = None,
                  excerpts: list[dict[str, Any]] | None = None, offset: int = 0,
                  byte_budget: int | None = None) -> dict:
    if excerpts is not None:
        return build_excerpts_context(
            store, root, excerpts, budget=budget, offset=offset, byte_budget=byte_budget,
            source=source, sources_dir=sources_dir, redact_documents=redact_documents,
        )
    if mode not in ("keyword", "semantic", "hybrid"):
        raise ValueError(f"Chế độ tìm kiếm không hợp lệ: {mode}")
    source = source or SourcePolicy(root, store.last_exclude())
    keyword_hits = ([n for n, _ in search(store.conn, question, limit=20, any_terms=True)
                     if n.file is None or source.allows(n.file)] if mode != "semantic" else [])
    vector_ids: list[str] = []
    vector_weight = 1.0
    if mode != "keyword":
        from nexgraph_engine.analysis.semantic_search.search import semantic_rank_ids
        if data_dir is None:
            raise ValueError("Thiếu thư mục dữ liệu engine cho tìm kiếm ngữ nghĩa")
        vector_ids, vector_weight = semantic_rank_ids(
            store, root, question, data_dir=Path(data_dir), source=source, limit=20)
    if not keyword_hits and not vector_ids:
        if not has_words(question):  # "???" vẫn là lỗi tham số; câu có từ thì gợi ý cách hỏi
            raise ValueError("Câu hỏi không có từ nào tìm được")
        return ModelGraph(store, root, source=source).filter({
            "items": [], "flows": [], "tokens": 0, "truncated": False, "suggestion": NO_MATCH_SUGGESTION})
    if mode == "semantic":
        seeds = [n for nid in vector_ids[:SEEDS] if (n := store.get_node(nid)) is not None]
    elif mode == "hybrid":
        prelim = rrf({"search": [n.id for n in keyword_hits], "vector": vector_ids},
                     {"search": 1.0, "vector": vector_weight})
        seeds = [n for nid, _score, _why in prelim[:SEEDS] if (n := store.get_node(nid)) is not None]
    else:
        seeds = keyword_hits[:SEEDS]
    seed_pks = [store.pk_of(n.id) for n in seeds]
    neighbor_ids: list[str] = []
    for n in seeds:
        hood = store.neighbors(n.id, types={EdgeType.CALLS}, direction="both", depth=1, limit=NEIGHBORS_PER_SEED + 1)
        neighbor_ids += [m.id for m in hood.nodes if m.id != n.id][:NEIGHBORS_PER_SEED]
    flow_ids: list[str] = []
    top_flow = flows_for_nodes(store, seed_pks, limit=1)
    if top_flow:
        flow_ids = [s["node"]["id"] for s in flow_json(store, top_flow[0]["id"])["steps"]]
    ranked = rrf({"search": [n.id for n in keyword_hits], "vector": vector_ids,
                  "neighbors": neighbor_ids, "flow": flow_ids}, {**WEIGHTS, "vector": vector_weight})

    q = question.lower()
    want_tests = "test" in q or "kiểm thử" in q
    items: list[dict] = []
    spans: dict[str, list[tuple[int, int]]] = {}
    tokens, truncated = 0, False
    for nid, score, reasons in ranked:
        node = store.get_node(nid)
        if node is None or not node.file or node.line_start is None or node.line_end is None:
            continue
        if node.is_test and not want_tests:
            continue
        if any(a <= node.line_start and node.line_end <= b for a, b in spans.get(node.file, [])):
            continue
        end = min(node.line_end, node.line_start + MAX_CODE_SPAN - 1)
        span_cut = end < node.line_end  # thân hàm dài hơn MAX_CODE_SPAN: gói ngữ cảnh bị cắt, phải báo (REV-21)
        try:
            code = read_code(store, root, node.file, node.line_start, end, source=source,
                             sources_dir=sources_dir, redact_documents=redact_documents)
        except ApiError:
            continue
        truncated = truncated or span_cut
        cost = len(code["text"]) // 4 + 20
        if tokens + cost > budget:
            truncated = True
            break
        tokens += cost
        spans.setdefault(node.file, []).append((node.line_start, node.line_end))
        items.append({"node": node_json(node), "score": score, "reasons": sorted(reasons),
                      "code": {"file": node.file, "start": code["start"], "end": code["end"], "text": code["text"]}})
    result = ModelGraph(store, root, source=source).filter({
        "items": items, "flows": flows_for_nodes(store, seed_pks, limit=3), "tokens": tokens, "truncated": truncated,
    })
    want_excerpts = False
    if isinstance(sections, str):
        want_excerpts = "excerpts" in {s.strip().lower() for s in sections.split(",") if s.strip()}
    elif isinstance(sections, list):
        want_excerpts = "excerpts" in {str(s).strip().lower() for s in sections if str(s).strip()}
    if want_excerpts:
        raw_anchors = [
            {
                "id": it["node"]["id"],
                "file": it["code"]["file"],
                "start_line": it["code"]["start"],
                "end_line": it["code"]["end"],
                "label": it["node"].get("label"),
            }
            for it in result.get("items") or []
            if isinstance(it.get("code"), dict)
        ]
        excerpt_pack = build_excerpts_context(
            store, root, raw_anchors, budget=budget, offset=offset, byte_budget=byte_budget,
            source=source, sources_dir=sources_dir, redact_documents=redact_documents,
        )
        result["excerpts"] = excerpt_pack["items"]
        result["excerpts_meta"] = {
            "ranges": excerpt_pack["ranges"],
            "anchors": excerpt_pack["anchors"],
            "total_anchors": excerpt_pack["total_anchors"],
            "total_excerpts": excerpt_pack["total_excerpts"],
            "offset": excerpt_pack["offset"],
            "next_offset": excerpt_pack["next_offset"],
            "truncated": excerpt_pack["truncated"],
            "bytes_used": excerpt_pack["bytes_used"],
        }
    return result


def locate_json(store: GraphStore, file: str, line: int, *, source: SourcePolicy | None = None) -> dict:
    if source is not None and not source.allows(file):
        raise protected_source()
    if store.file_record(file) is None:
        raise ApiError(404, "file_not_found", f"Tệp chưa được lập chỉ mục: {file}")
    row = store.conn.execute(
        "SELECT n.id_nut FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep WHERE t.duong_dan_tuong_doi = ?"
        " AND n.loai_nut <> 'file' AND n.dong_bat_dau <= ? AND n.dong_ket_thuc >= ?"
        " ORDER BY n.dong_ket_thuc - n.dong_bat_dau, n.id_nut LIMIT 1", (file, line, line)).fetchone()
    node = store.get_node(row[0] if row else f"{file}#file")
    if node is None:
        raise ApiError(404, "file_not_found", f"Tệp chưa được lập chỉ mục: {file}")
    out: dict = {"node": node_json(node)}
    partial = partial_extraction_for_file(store, file, source=source)
    if partial is not None:
        out["partial_extraction"] = partial
    return out


# --- C05: Hồ sơ symbol phân giải theo (node_id, file, kind) trước tên trần -----------------

def _norm_rel(path: str | None) -> str | None:
    if not path:
        return None
    cleaned = path.strip().replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    return cleaned or None


def _has_real_location(node: Any) -> bool:
    return bool(
        node.file
        and node.file != EXTERNAL_FILE
        and not is_source_path(node.file)
        and node.line_start is not None
        and node.line_start >= 1
    )


def _summary_kind(node: Any) -> str | None:
    if _has_real_location(node):
        return None
    if node.file and is_source_path(node.file):
        return "virtual_source"
    return "summary_only"


def _vcs_authors_for_file(root: Path, rel_file: str | None, source: SourcePolicy | None) -> tuple[list[dict[str, Any]], str | None]:
    if not rel_file or rel_file == EXTERNAL_FILE or is_source_path(rel_file):
        return [], None
    if source is not None and not source.allows(rel_file):
        return [], None
    try:
        inside = run_captured(
            safe_git_cmd("rev-parse", "--is-inside-work-tree"),
            cwd=root,
            env=safe_git_env(),
            timeout=3.0,
        )
    except (OSError, subprocess.SubprocessError):
        return [], None
    if inside.returncode != 0 or inside.stdout.decode("utf-8", "replace").strip() != "true":
        return [], None
    try:
        proc = run_captured(
            safe_git_cmd("log", "-n", "20", "--format=%aN%x09%at", "--", rel_file),
            cwd=root,
            env=safe_git_env(),
            timeout=5.0,
        )
    except (OSError, subprocess.SubprocessError):
        return [], "git"
    if proc.returncode != 0:
        return [], "git"
    counts: Counter[str] = Counter()
    last_ts: dict[str, int] = {}
    for line in proc.stdout.decode("utf-8", "replace").splitlines():
        if "\t" not in line:
            continue
        author, raw_ts = line.split("\t", 1)
        author = author.strip()
        if not author:
            continue
        counts[author] += 1
        try:
            ts = int(raw_ts.strip())
        except ValueError:
            ts = 0
        if ts > last_ts.get(author, 0):
            last_ts[author] = ts
    authors = [
        {"author": name, "commits": cnt, "last_timestamp": last_ts.get(name, 0) or None, "source": "git"}
        for name, cnt in sorted(counts.items(), key=lambda item: (-item[1], -(last_ts.get(item[0], 0)), item[0]))
    ]
    return authors, "git"


def _deterministic_intent(
    node: Any,
    *,
    callers: list[dict[str, Any]],
    callees: list[dict[str, Any]],
    exports: list[dict[str, Any]],
    data_touches: list[dict[str, Any]],
    reachable: list[dict[str, Any]],
    reading_level: str,
) -> str:
    doc_line = ""
    if node.doc:
        first = next((ln.strip() for ln in str(node.doc).splitlines() if ln.strip()), "")
        doc_line = first[:200]
    if reading_level == "technical":
        parts = [f"{node.kind.value} `{node.qualified_name}`"]
        if node.signature:
            parts.append(f"chữ ký `{node.signature}`")
        parts.append(f"{len(callers)} caller, {len(callees)} callee")
        if exports:
            parts.append(f"{len(exports)} export")
        if data_touches:
            parts.append(f"chạm {len(data_touches)} nguồn dữ liệu")
        if reachable:
            top = reachable[0]
            parts.append(f"vào từ `{top['entry_label']}` (độ sâu {top['depth']})")
        summary = " · ".join(parts)
        return f"{summary} — {doc_line}" if doc_line else summary

    role_parts: list[str] = []
    if doc_line:
        role_parts.append(doc_line)
    if reachable:
        top = reachable[0]
        role_parts.append(f"Thuộc luồng từ {top['entry_label']} (cách điểm vào {top['depth']} bước).")
    if callers or callees:
        role_parts.append(f"Được gọi từ {len(callers)} nơi và gọi tới {len(callees)} thành phần.")
    if data_touches:
        names = ", ".join(d["label"] for d in data_touches[:3])
        role_parts.append(f"Tác động dữ liệu: {names}.")
    if exports:
        role_parts.append(f"Cung cấp {len(exports)} export.")
    if not role_parts:
        return f"{node.kind.value} {node.label}" + (f" trong {node.file}" if node.file else "")
    return " ".join(role_parts)


def _resolve_profile_file_node(
    store: GraphStore,
    rel_file: str,
    source: SourcePolicy | None,
    model: ModelGraph | None,
) -> Any:
    if source is not None and not source.allows(rel_file):
        raise protected_source()
    target_id = f"{rel_file}#file"
    if model is not None and not model.allows_node(target_id):
        raise protected_source()
    node = store.get_node(target_id)
    if node is None:
        raise ApiError(404, "file_not_found", f"Tệp chưa được lập chỉ mục: {rel_file}")
    return node


def _resolve_profile_anchor(
    store: GraphStore,
    anchor: dict[str, Any] | str,
    source: SourcePolicy | None,
    model: ModelGraph | None,
) -> Any | None:
    if isinstance(anchor, dict):
        if anchor.get("node_id"):
            return _resolve_profile_by_id(store, str(anchor["node_id"]), model)
        a_file = _norm_rel(str(anchor.get("file") or ""))
        a_line = anchor.get("line") or anchor.get("start_line")
        if a_file and isinstance(a_line, int) and a_line >= 1:
            return store.get_node(locate_json(store, a_file, a_line, source=source)["node"]["id"])
        if a_file:
            return _resolve_profile_file_node(store, a_file, source, model)
        return None
    if isinstance(anchor, str):
        raw_anchor = anchor.strip()
        if ":" in raw_anchor and not store.get_node(raw_anchor):
            a_file, _, raw_line = raw_anchor.rpartition(":")
            norm_a = _norm_rel(a_file)
            if norm_a and raw_line.isdigit():
                return store.get_node(locate_json(store, norm_a, int(raw_line), source=source)["node"]["id"])
        return _resolve_profile_by_id(store, raw_anchor, model)
    return None


def _resolve_profile_by_id(store: GraphStore, node_id: str, model: ModelGraph | None) -> Any:
    node = store.get_node(node_id)
    if node is None:
        raise ApiError(404, "unknown_node", f"Không có nút {node_id}")
    if model is not None and not model.allows_node(node.id):
        raise protected_source()
    return node


def _resolve_profile_node(
    store: GraphStore,
    root: Path,
    *,
    node_id: str | None,
    label: str | None,
    norm_file: str | None,
    kind: str | None,
    anchor: dict[str, Any] | str | None,
    source: SourcePolicy | None,
    model: ModelGraph | None,
) -> tuple[Any | None, dict[str, Any] | None]:
    if node_id:
        return _resolve_profile_by_id(store, node_id, model), None
    if anchor is not None:
        resolved = _resolve_profile_anchor(store, anchor, source, model)
        if resolved is not None:
            return resolved, None
    raw_label = (label or "").strip()
    if not raw_label:
        raise ApiError(400, "bad_param", "Cần node_id, anchor hoặc label để dựng hồ sơ")
    bare = raw_label.removesuffix("()")
    conds = ["(n.id_nut = ? OR n.nhan IN (?, ?) OR n.ten_day_du IN (?, ?))"]
    args: list[Any] = [raw_label, bare, f"{bare}()", bare, f"{bare}()"]
    if norm_file is not None:
        conds.append("t.duong_dan_tuong_doi = ?")
        args.append(norm_file)
    if kind is not None:
        conds.append("n.loai_nut = ?")
        args.append(kind)
    rows = store.conn.execute(
        f"{store._NODE_SQL} WHERE {' AND '.join(conds)} ORDER BY t.duong_dan_tuong_doi, n.dong_bat_dau, n.id_nut",
        args,
    ).fetchall()
    candidates = [store._node(r) for r in rows if model is None or model.allows_node(str(r["id_nut"]))]
    if not candidates:
        raise ApiError(404, "unknown_node", f"Không tìm thấy ký hiệu: {raw_label}")
    if len(candidates) > 1:
        cand_dicts = node_dicts(store, candidates, source)
        for item, cand in zip(cand_dicts, candidates, strict=True):
            item["has_real_location"] = _has_real_location(cand)
            item["summary_only"] = not item["has_real_location"]
        return None, {
            "resolved": False,
            "ambiguous": True,
            "reason": "multiple_candidates",
            "query": {"label": raw_label, "file": norm_file, "kind": kind},
            "candidates": cand_dicts,
        }
    return candidates[0], None


def _profile_call_sides(
    store: GraphStore,
    node_id: str,
    source: SourcePolicy | None,
    model: ModelGraph | None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    call_types = {EdgeType.CALLS, EdgeType.HTTP_CALLS, EdgeType.HANDLES}
    in_hood = store.neighbors(node_id, types=call_types, direction="in", depth=1, limit=50)
    out_hood = store.neighbors(node_id, types=call_types, direction="out", depth=1, limit=50)
    in_nodes = {d["id"]: d for d in node_dicts(store, in_hood.nodes, source)}
    out_nodes = {d["id"]: d for d in node_dicts(store, out_hood.nodes, source)}
    callers = [
        {"node": in_nodes[e.edge.source], "line": e.edge.line, "edge_type": e.edge.type.value, "confidence": e.edge.confidence.value}
        for e in in_hood.edges
        if e.edge.target == node_id and (model is None or model.allows_node(e.edge.source)) and e.edge.source in in_nodes
    ]
    callees = [
        {"node": out_nodes[e.edge.target], "line": e.edge.line, "edge_type": e.edge.type.value, "confidence": e.edge.confidence.value}
        for e in out_hood.edges
        if e.edge.source == node_id and (model is None or model.allows_node(e.edge.target)) and e.edge.target in out_nodes
    ]
    return callers, callees


def _profile_exports_and_data(
    store: GraphStore,
    pk: int,
    model: ModelGraph | None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    export_rows = store.conn.execute(
        "SELECT nd.id_nut, nd.nhan, nd.loai_nut, td.duong_dan_tuong_doi AS file, c.loai_canh, c.loai_con"
        " FROM canh c JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
        " WHERE c.ma_nut_nguon = ? AND ((c.loai_canh = 'IMPORTS' AND c.loai_con IN ('export', 'part')) OR c.loai_canh = 'DEFINES')"
        " ORDER BY nd.dong_bat_dau, nd.id_nut LIMIT 50",
        (pk,),
    ).fetchall()
    exports = [
        {"id": str(r["id_nut"]), "label": str(r["nhan"]), "kind": str(r["loai_nut"]), "file": r["file"], "relation": str(r["loai_canh"]), "subtype": r["loai_con"]}
        for r in export_rows if model is None or model.allows_node(str(r["id_nut"]))
    ]
    exported_by_rows = store.conn.execute(
        "SELECT ns.id_nut, ns.nhan, ts.duong_dan_tuong_doi AS file"
        " FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " WHERE c.ma_nut_dich = ? AND c.loai_canh = 'IMPORTS' AND c.loai_con IN ('export', 'part') LIMIT 20",
        (pk,),
    ).fetchall()
    exported_by = [
        {"id": str(r["id_nut"]), "label": str(r["nhan"]), "file": r["file"]}
        for r in exported_by_rows if model is None or model.allows_node(str(r["id_nut"]))
    ]
    data_rows = store.conn.execute(
        "SELECT nd.id_nut, nd.nhan, nd.loai_nut, td.duong_dan_tuong_doi AS file, c.loai_canh, c.dong_bang_chung"
        " FROM canh c JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
        " WHERE c.ma_nut_nguon = ? AND nd.loai_nut IN ('table', 'config_key', 'resource')"
        " ORDER BY c.dong_bang_chung, nd.id_nut LIMIT 30",
        (pk,),
    ).fetchall()
    data_touches = [
        {"id": str(r["id_nut"]), "label": str(r["nhan"]), "kind": str(r["loai_nut"]), "file": r["file"], "relation": str(r["loai_canh"]), "line": r["dong_bang_chung"]}
        for r in data_rows if model is None or model.allows_node(str(r["id_nut"]))
    ]
    return exports, exported_by, data_touches


def _profile_entry_reachability(
    store: GraphStore,
    pk: int,
    model: ModelGraph | None,
) -> tuple[list[dict[str, Any]], int | None]:
    flow_rows = store.conn.execute(
        "SELECT l.ma_luong, l.ten, l.loai_vao, l.mo_ta_vao, b.thu_tu, b.do_sau,"
        " e.id_nut AS entry_id, e.nhan AS entry_label, te.duong_dan_tuong_doi AS entry_file"
        " FROM buoc_luong b JOIN luong l ON l.ma_luong = b.ma_luong"
        " JOIN nut e ON e.ma_nut = l.ma_nut_vao LEFT JOIN tep te ON te.ma_tep = e.ma_tep"
        " WHERE b.ma_nut = ? ORDER BY b.do_sau ASC, l.diem DESC, l.ma_luong ASC LIMIT 10",
        (pk,),
    ).fetchall()
    reachable: list[dict[str, Any]] = []
    for r in flow_rows:
        eid = str(r["entry_id"])
        if model is not None and not model.allows_node(eid):
            continue
        depth_val = int(r["do_sau"])
        reachable.append({
            "flow_id": int(r["ma_luong"]), "flow_name": str(r["ten"]), "entry_kind": str(r["loai_vao"]),
            "detail": r["mo_ta_vao"], "entry_id": eid, "entry_label": str(r["entry_label"]),
            "entry_file": r["entry_file"], "step_order": int(r["thu_tu"]), "depth": depth_val,
            "reason": (
                f"Là điểm vào {r['loai_vao']} ({r['ten']})" if depth_val == 0
                else f"Đi từ điểm vào {r['entry_label']} ({r['loai_vao']}) qua {depth_val} bước"
            ),
        })
    return reachable, min((item["depth"] for item in reachable), default=None)


def resolve_symbol_profile(
    store: GraphStore,
    root: Path,
    *,
    node_id: str | None = None,
    label: str | None = None,
    file: str | None = None,
    kind: str | None = None,
    anchor: dict[str, Any] | str | None = None,
    source: SourcePolicy | None = None,
    reading_level: str = "plain",
) -> dict[str, Any]:
    """Phân giải nút theo `(node_id, file, kind)` trước tên trần; trả hồ sơ tất định hoặc danh sách ứng viên khi trùng tên (C05)."""
    norm_file = _norm_rel(file)
    if norm_file is not None and source is not None and not source.allows(norm_file):
        raise protected_source()
    model = ModelGraph(store, root, source=source) if source is not None else None
    resolved_node, ambiguous_out = _resolve_profile_node(
        store, root, node_id=node_id, label=label, norm_file=norm_file,
        kind=kind, anchor=anchor, source=source, model=model,
    )
    if ambiguous_out is not None:
        return ambiguous_out
    assert resolved_node is not None
    pk = store.pk_of(resolved_node.id)
    node_dict = node_dicts(store, [resolved_node], source)[0]
    has_loc = _has_real_location(resolved_node)
    s_kind = _summary_kind(resolved_node)
    node_dict["has_real_location"] = has_loc
    node_dict["summary_only"] = not has_loc
    if s_kind is not None:
        node_dict["summary_kind"] = s_kind

    callers, callees = _profile_call_sides(store, resolved_node.id, source, model)
    exports, exported_by, data_touches = _profile_exports_and_data(store, pk, model)
    reachable, depth = _profile_entry_reachability(store, pk, model)

    bare_name = resolved_node.label.removesuffix("()")
    dup_rows = store.conn.execute(
        f"{store._NODE_SQL} WHERE n.id_nut <> ? AND n.nhan IN (?, ?)"
        " ORDER BY t.duong_dan_tuong_doi, n.dong_bat_dau, n.id_nut LIMIT 20",
        (resolved_node.id, bare_name, f"{bare_name}()"),
    ).fetchall()
    duplicates = node_dicts(
        store,
        [store._node(r) for r in dup_rows if model is None or model.allows_node(str(r["id_nut"]))],
        source,
    )
    authors, vcs_source = _vcs_authors_for_file(root, resolved_node.file, source)
    intent = _deterministic_intent(
        resolved_node, callers=callers, callees=callees, exports=exports,
        data_touches=data_touches, reachable=reachable, reading_level=reading_level,
    )

    out: dict[str, Any] = {
        "resolved": True,
        "ambiguous": False,
        "node": node_dict,
        "has_real_location": has_loc,
        "summary_only": not has_loc,
        "summary_kind": s_kind,
        "reading_level": reading_level,
        "intent": intent,
        "depth": depth,
        "reachable_from_entries": reachable,
        "exports": exports,
        "exported_by": exported_by,
        "callers": callers,
        "callees": callees,
        "data_touches": data_touches,
        "authors": authors,
        "vcs_source": vcs_source,
        "duplicates": duplicates,
    }
    partial = partial_extraction_for_file(store, resolved_node.file, source=source)
    if partial is not None:
        out["partial_extraction"] = partial
    return ModelGraph(store, root, source=source).filter(out)

# --- C10: Gộp nhiều đoạn mã theo (file, revision), giữ anchors gốc & phân trang ---------------

def _read_excerpt_lines(
    store: GraphStore,
    root: Path,
    rel_file: str,
    start: int,
    end: int,
    *,
    source: SourcePolicy | None,
    sources_dir: Path | None,
    redact_documents: bool,
) -> tuple[str, str, bool]:
    """Đọc nội dung dòng `[start, end]`, trả `(text, current_revision_sha256, stale_in_graph)`."""
    if store.file_record(rel_file) is not None:
        code = read_code(
            store, root, rel_file, start, end,
            source=source, sources_dir=sources_dir, redact_documents=redact_documents,
        )
        path = source.resolve(rel_file) if source else (root / rel_file)
        disk_rev = sha256_file(path) if path.is_file() else ""
        return code["text"], disk_rev, bool(code.get("stale"))
    if source is None:
        raise ApiError(404, "file_not_found", f"Tệp chưa được lập chỉ mục: {rel_file}")
    resolved = source.resolve(rel_file)
    if not resolved.is_file():
        raise ApiError(404, "file_not_found", f"Tệp không còn tồn tại: {rel_file}")
    full_text = read_source_text(source, rel_file, resolved, convert=True)
    if full_text is None:
        raise ApiError(415, "binary_file", f"Tệp nhị phân: {rel_file}")
    lines = full_text.splitlines()
    last = min(len(lines), end)
    text = "\n".join(lines[start - 1:last])
    disk_rev = hashlib.sha256(full_text.encode("utf-8", errors="replace")).hexdigest()
    return text, disk_rev, False


def build_excerpts_context(
    store: GraphStore,
    root: Path,
    excerpts: list[dict[str, Any]],
    *,
    budget: int = 4000,
    offset: int = 0,
    byte_budget: int | None = None,
    source: SourcePolicy | None = None,
    sources_dir: Path | None = None,
    redact_documents: bool = True,
) -> dict[str, Any]:
    """Chuẩn hoá theo `(file, revision)`, gộp khoảng chồng/kề nhau không lặp dòng, giữ toàn bộ `anchors[]` gốc và phân trang."""
    if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
        raise ApiError(400, "bad_param", "offset phải là số nguyên >= 0")
    source = source or SourcePolicy(root, store.last_exclude())

    excluded: list[dict[str, str]] = []
    groups: dict[tuple[str, str], list[dict[str, Any]]] = {}
    group_order: list[tuple[str, str]] = []
    disk_revisions: dict[str, str] = {}

    for idx, raw in enumerate(excerpts):
        rel = _norm_rel(str(raw.get("file") or ""))
        if not rel:
            continue
        if source is not None and not source.allows(rel):
            excluded.append({"file": rel, "reason": "protected_source"})
            continue
        s_line = raw.get("start_line") or raw.get("start") or raw.get("line") or 1
        e_line = raw.get("end_line") or raw.get("end") or raw.get("line") or s_line
        start_line = max(1, int(s_line))
        end_line = max(start_line, int(e_line))
        req_rev = str(raw.get("revision") or "").strip()

        if rel not in disk_revisions:
            try:
                _txt, drev, _stale = _read_excerpt_lines(
                    store, root, rel, 1, 1,
                    source=source, sources_dir=sources_dir, redact_documents=redact_documents,
                )
                disk_revisions[rel] = drev
            except ApiError as exc:
                excluded.append({"file": rel, "reason": exc.code})
                continue
        effective_rev = req_rev or disk_revisions[rel]
        key = (rel, effective_rev)
        if key not in groups:
            groups[key] = []
            group_order.append(key)
        anchor_id = str(raw.get("id") or raw.get("anchor_id") or f"{rel}:{start_line}-{end_line}#{idx}")
        groups[key].append({
            "id": anchor_id,
            "file": rel,
            "start_line": start_line,
            "end_line": end_line,
            "focus_line": int(raw.get("focus_line") or raw.get("line") or start_line),
            "revision": effective_rev,
            "label": raw.get("label"),
            "order": idx,
        })

    merged: list[dict[str, Any]] = []
    total_anchors = 0
    for key in group_order:
        rel, rev = key
        anchors = groups[key]
        total_anchors += len(anchors)
        sorted_anchors = sorted(anchors, key=lambda a: (a["start_line"], a["end_line"], a["order"]))
        intervals: list[dict[str, Any]] = []
        for anc in sorted_anchors:
            if intervals and anc["start_line"] <= intervals[-1]["end_line"] + 1:
                intervals[-1]["end_line"] = max(intervals[-1]["end_line"], anc["end_line"])
                intervals[-1]["anchors"].append(anc)
            else:
                intervals.append({
                    "file": rel,
                    "revision": rev,
                    "start_line": anc["start_line"],
                    "end_line": anc["end_line"],
                    "anchors": [anc],
                })
        for iv in intervals:
            # Giữ thứ tự chọn của người dùng cho danh sách anchors trong đoạn đã gộp.
            iv["anchors"].sort(key=lambda a: a["order"])
            for anc in iv["anchors"]:
                anc.pop("order", None)
            try:
                text, disk_rev, graph_stale = _read_excerpt_lines(
                    store, root, rel, iv["start_line"], iv["end_line"],
                    source=source, sources_dir=sources_dir, redact_documents=redact_documents,
                )
            except ApiError as exc:
                excluded.append({"file": rel, "reason": exc.code})
                continue
            rev_mismatch = bool(rev and disk_rev and rev != disk_rev)
            merged.append({
                "id": f"{rel}:{iv['start_line']}-{iv['end_line']}",
                "file": rel,
                "start_line": iv["start_line"],
                "end_line": iv["end_line"],
                "line_count": len(text.splitlines()),
                "revision": rev,
                "disk_revision": disk_rev,
                "stale": graph_stale or rev_mismatch,
                "stale_reason": "revision_mismatch" if rev_mismatch else ("graph_stale" if graph_stale else None),
                "text": text,
                "anchors": iv["anchors"],
            })

    max_bytes = byte_budget if byte_budget is not None else max(256, int(budget) * 4)
    page_items: list[dict[str, Any]] = []
    bytes_used = 0
    tokens_used = 0
    next_offset: int | None = None
    truncated = False

    for idx in range(offset, len(merged)):
        item = merged[idx]
        item_bytes = len(item["text"].encode("utf-8", errors="replace"))
        item_tokens = len(item["text"]) // 4 + 20
        if page_items and (bytes_used + item_bytes > max_bytes or tokens_used + item_tokens > budget):
            truncated = True
            next_offset = idx
            break
        page_items.append(item)
        bytes_used += item_bytes
        tokens_used += item_tokens

    page_anchors = sum(len(it["anchors"]) for it in page_items)
    out = {
        "items": page_items,
        "flows": [],
        "ranges": [it["id"] for it in page_items],
        "anchors": page_anchors,
        "total_anchors": total_anchors,
        "total_excerpts": len(merged),
        "offset": offset,
        "next_offset": next_offset,
        "truncated": truncated,
        "bytes_used": bytes_used,
        "tokens": tokens_used,
        "excluded": excluded,
    }
    return ModelGraph(store, root, source=source).filter(out)
