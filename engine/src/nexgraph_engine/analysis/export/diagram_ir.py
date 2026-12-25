"""Deterministic Diagram IR (`I02`) and 0-LLM 3-Scene Architecture Story (`H05`).

All outputs are strictly deterministic (0-LLM), carry real `node_id` and
`file:line` source anchors, enforce `SourcePolicy`, and adhere to the shared
`balanced` budget (9 nodes / 12 edges) via `edge_choice.py`.
"""
from __future__ import annotations

import hashlib
import json
from collections import deque
from collections.abc import Iterable, Mapping, Sequence
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.arch.builder import UnknownBlock, build_view, files_of_block
from nexgraph_engine.analysis.export.edge_choice import (
    BALANCED_EDGE_BUDGET,
    BALANCED_NODE_BUDGET,
    MAX_INFERRED_EDGE_RATIO,
    choose_diagram_kind,
    resolve_budget,
    select_diagram_budget,
)
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.core.text.sanitize import escape_display_identifier
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Node

_RELEVANT_EDGE_TYPES = (
    "CALLS",
    "HTTP_CALLS",
    "HANDLES",
    "NAVIGATES_TO",
    "IMPORTS",
    "REFERENCES",
    "INHERITS",
    "IMPLEMENTS",
    "COMPOSES",
    "DEPENDS_ON",
)


def stable_ir_node_id(source_node_id: str) -> str:
    """Deterministic Mermaid/SVG-safe node ID derived from `source_node_id`."""
    digest = hashlib.sha256(source_node_id.encode("utf-8")).hexdigest()[:12]
    return f"nd_{digest}"


def _stable_ir_edge_id(src_id: str, dst_id: str, label: str, line: int | None) -> str:
    digest = hashlib.sha256(f"{src_id}->{dst_id}:{label}:{line}".encode()).hexdigest()[:12]
    return f"ed_{digest}"


def _stable_ir_id(kind: str, revision: str, node_ids: Sequence[str], edge_ids: Sequence[str]) -> str:
    payload = json.dumps([kind, revision, list(node_ids), list(edge_ids)], separators=(",", ":"))
    return f"ir_{hashlib.sha256(payload.encode('utf-8')).hexdigest()[:12]}"


def _compute_revision(store: GraphStore) -> str:
    run = store.last_completed_run()
    run_id = int(run[0]) if run else 0
    commit_sha = str(run[1] or "") if run else ""
    rows = store.conn.execute(
        "SELECT duong_dan_tuong_doi, ma_bam FROM tep ORDER BY duong_dan_tuong_doi"
    ).fetchall()
    h = hashlib.sha256()
    h.update(f"{run_id}:{commit_sha}\n".encode())
    for rel, sha in rows:
        h.update(f"{rel}:{sha}\n".encode())
    return f"rev:{run_id}:{h.hexdigest()[:16]}"


def _file_allowed(rel: str | None, source: SourcePolicy | None) -> bool:
    if source is None or rel is None or rel == EXTERNAL_FILE:
        return True
    return source.allows(rel)


def _node_allowed(node: Node, source: SourcePolicy | None) -> bool:
    if source is None:
        return True
    if node.kind == NodeKind.DIRECTORY:
        return source.allows(node.id.removesuffix("#directory"), directory=True)
    return _file_allowed(node.file, source)


def _node_to_ir_candidate(node: Node, *, priority: int = 0, group_id: str | None = None) -> dict[str, Any]:
    rel = None if node.file == EXTERNAL_FILE else node.file
    return {
        "id": stable_ir_node_id(node.id),
        "label": escape_display_identifier(node.label),
        "kind": node.kind.value,
        "source_node_id": node.id,
        "file": rel,
        "line": node.line_start,
        "group_id": group_id,
        "priority": priority,
    }


def _edge_row_to_ir_candidate(row: Any, src_node: Node, dst_node: Node, *, order: int | None = None) -> dict[str, Any]:
    src_ir = stable_ir_node_id(src_node.id)
    dst_ir = stable_ir_node_id(dst_node.id)
    edge_type = str(row["loai_canh"])
    subtype = str(row["loai_con"] or "").strip()
    label = escape_display_identifier(subtype or edge_type)
    conf = str(row["muc_tin_cay"])
    origin = str(row["nguon_goc"])
    ev_line = int(row["dong_bang_chung"]) if row["dong_bang_chung"] is not None else None
    src_file = None if src_node.file == EXTERNAL_FILE else src_node.file
    has_evidence = (ev_line is not None and src_file is not None) or (conf == "EXTRACTED" and src_file is not None)
    inferred = conf != "EXTRACTED" or origin == "llm" or ev_line is None
    return {
        "id": _stable_ir_edge_id(src_ir, dst_ir, label, ev_line),
        "from": src_ir,
        "to": dst_ir,
        "label": label,
        "edge_type": edge_type,
        "inferred": inferred,
        "has_evidence": has_evidence,
        "is_hypothesis": not has_evidence,
        "source_file": src_file,
        "source_line": ev_line,
        "weight": 2 if conf == "EXTRACTED" else 1,
        "order": order,
    }


def _collect_from_flow(
    store: GraphStore,
    flow_id: int,
    source: SourcePolicy | None,
) -> tuple[dict[str, dict[str, Any]], list[dict[str, Any]], bool]:
    rows = store.conn.execute(
        "SELECT b.thu_tu, bn.id_nut, b.ma_nut, b.ma_nut_goi, tn.duong_dan_tuong_doi AS step_file"
        " FROM buoc_luong b"
        " JOIN nut bn ON bn.ma_nut = b.ma_nut"
        " LEFT JOIN tep tn ON tn.ma_tep = bn.ma_tep"
        " WHERE b.ma_luong = ? ORDER BY b.thu_tu ASC",
        (flow_id,),
    ).fetchall()
    if not rows:
        return {}, [], False

    nodes_map: dict[str, dict[str, Any]] = {}
    edges: list[dict[str, Any]] = []
    ordered_nodes: list[Node] = []

    for r in rows:
        if not _file_allowed(r["step_file"], source):
            return {}, [], False
        node = store.get_node(str(r["id_nut"]))
        if node is None or not _node_allowed(node, source):
            return {}, [], False
        ordered_nodes.append(node)
        cand = _node_to_ir_candidate(node, priority=100 - int(r["thu_tu"]))
        nodes_map[cand["id"]] = cand

    for idx in range(len(ordered_nodes) - 1):
        src_n = ordered_nodes[idx]
        dst_n = ordered_nodes[idx + 1]
        if src_n.id == dst_n.id:
            continue
        edge_row = store.conn.execute(
            "SELECT c.* FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " WHERE ns.id_nut = ? AND nd.id_nut = ?"
            " ORDER BY c.dong_bang_chung ASC, c.ma_canh ASC LIMIT 1",
            (src_n.id, dst_n.id),
        ).fetchone()
        if edge_row is not None:
            edges.append(_edge_row_to_ir_candidate(edge_row, src_n, dst_n, order=idx))
        else:
            src_ir = stable_ir_node_id(src_n.id)
            dst_ir = stable_ir_node_id(dst_n.id)
            src_file = None if src_n.file == EXTERNAL_FILE else src_n.file
            has_ev = src_file is not None and src_n.line_start is not None
            edges.append({
                "id": _stable_ir_edge_id(src_ir, dst_ir, "STEP", src_n.line_start),
                "from": src_ir,
                "to": dst_ir,
                "label": "STEP",
                "inferred": not has_ev,
                "has_evidence": has_ev,
                "is_hypothesis": not has_ev,
                "source_file": src_file,
                "source_line": src_n.line_start,
                "weight": 2,
                "order": idx,
            })
    return nodes_map, edges, bool(edges)


def _best_allowed_flow_id(store: GraphStore, source: SourcePolicy | None) -> int | None:
    rows = store.conn.execute(
        "SELECT ma_luong FROM luong ORDER BY diem DESC, ten ASC, ma_luong ASC LIMIT 20"
    ).fetchall()
    for r in rows:
        fid = int(r["ma_luong"])
        nodes_map, edges, has_seq = _collect_from_flow(store, fid, source)
        if nodes_map and edges and has_seq:
            return fid
    return None


def _collect_from_focus(
    store: GraphStore,
    focus_node_ids: Sequence[str],
    source: SourcePolicy | None,
) -> tuple[dict[str, dict[str, Any]], list[dict[str, Any]], set[str]]:
    nodes_map: dict[str, dict[str, Any]] = {}
    edges: list[dict[str, Any]] = []
    focus_ir_ids: set[str] = set()
    queue: deque[tuple[str, int]] = deque()
    visited: set[str] = set()

    for raw_id in focus_node_ids:
        n = store.get_node(raw_id)
        if n is None or not _node_allowed(n, source):
            continue
        cand = _node_to_ir_candidate(n, priority=100)
        nodes_map[cand["id"]] = cand
        focus_ir_ids.add(cand["id"])
        visited.add(n.id)
        queue.append((n.id, 0))

    marks = ",".join("?" * len(_RELEVANT_EDGE_TYPES))
    while queue and len(nodes_map) < 36:
        cur_id, depth = queue.popleft()
        cur_node = store.get_node(cur_id)
        if cur_node is None:
            continue
        rows = store.conn.execute(
            f"SELECT c.*, ns.id_nut AS src_id, nd.id_nut AS dst_id"
            f" FROM canh c"
            f" JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            f" JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            f" WHERE (ns.id_nut = ? OR nd.id_nut = ?)"
            f" AND c.loai_canh IN ({marks})"
            f" ORDER BY c.dong_bang_chung ASC, c.ma_canh ASC LIMIT 40",
            (cur_id, cur_id, *_RELEVANT_EDGE_TYPES),
        ).fetchall()
        for r in rows:
            s_node = store.get_node(str(r["src_id"]))
            d_node = store.get_node(str(r["dst_id"]))
            if s_node is None or d_node is None:
                continue
            if not _node_allowed(s_node, source) or not _node_allowed(d_node, source):
                continue
            if s_node.id not in visited and (s_node.is_test and not cur_node.is_test):
                continue
            if d_node.id not in visited and (d_node.is_test and not cur_node.is_test):
                continue
            s_cand = _node_to_ir_candidate(s_node)
            d_cand = _node_to_ir_candidate(d_node)
            nodes_map.setdefault(s_cand["id"], s_cand)
            nodes_map.setdefault(d_cand["id"], d_cand)
            edges.append(_edge_row_to_ir_candidate(r, s_node, d_node))
            if depth < 2:
                for nxt in (s_node.id, d_node.id):
                    if nxt not in visited:
                        visited.add(nxt)
                        queue.append((nxt, depth + 1))

    return nodes_map, edges, focus_ir_ids


def _collect_from_graph(
    store: GraphStore,
    parent_block: str | None,
    source: SourcePolicy | None,
    root: Path | None,
) -> tuple[dict[str, dict[str, Any]], list[dict[str, Any]], bool]:
    scope_files: set[str] | None = None
    if parent_block:
        try:
            scope_files = set(files_of_block(store.conn, parent_block))
        except UnknownBlock:
            scope_files = set()

    marks = ",".join("?" * len(_RELEVANT_EDGE_TYPES))
    rows = store.conn.execute(
        f"SELECT c.*, ns.id_nut AS src_id, nd.id_nut AS dst_id,"
        f" ts.duong_dan_tuong_doi AS src_file, td.duong_dan_tuong_doi AS dst_file"
        f" FROM canh c"
        f" JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        f" JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        f" LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        f" LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
        f" WHERE c.loai_canh IN ({marks}) AND ns.id_nut <> nd.id_nut"
        f" AND ns.la_kiem_thu = 0 AND nd.la_kiem_thu = 0"
        f" ORDER BY CASE WHEN c.muc_tin_cay = 'EXTRACTED' THEN 0 ELSE 1 END,"
        f" CASE WHEN ns.loai_nut <> 'file' AND nd.loai_nut <> 'file' THEN 0 ELSE 1 END,"
        f" c.dong_bang_chung ASC, c.ma_canh ASC LIMIT 200",
        _RELEVANT_EDGE_TYPES,
    ).fetchall()

    nodes_map: dict[str, dict[str, Any]] = {}
    edges: list[dict[str, Any]] = []
    for r in rows:
        sf, df = r["src_file"], r["dst_file"]
        if scope_files is not None and (sf not in scope_files or df not in scope_files):
            continue
        s_node = store.get_node(str(r["src_id"]))
        d_node = store.get_node(str(r["dst_id"]))
        if s_node is None or d_node is None:
            continue
        if not _node_allowed(s_node, source) or not _node_allowed(d_node, source):
            continue
        s_cand = _node_to_ir_candidate(s_node)
        d_cand = _node_to_ir_candidate(d_node)
        nodes_map.setdefault(s_cand["id"], s_cand)
        nodes_map.setdefault(d_cand["id"], d_cand)
        edges.append(_edge_row_to_ir_candidate(r, s_node, d_node))

    if nodes_map and edges:
        return nodes_map, edges, True

    # Fallback: architectural blocks anchored to their top allowed file/symbol
    keep_file = source.allows if source else None
    try:
        arch_view = build_view(store.conn, parent_block, root=root, keep_file=keep_file)
    except UnknownBlock:
        return {}, [], False

    block_ir: dict[str, dict[str, Any]] = {}
    for b in arch_view.blocks:
        anchor_file: str | None = None
        anchor_line: int | None = None
        anchor_nid: str = b.id
        try:
            bfiles = [f for f in files_of_block(store.conn, b.id) if _file_allowed(f, source)]
        except UnknownBlock:
            bfiles = []
        if bfiles:
            anchor_file = bfiles[0]
            anchor_nid = f"{anchor_file}#file"
            anchor_line = 1
        ir_id = stable_ir_node_id(anchor_nid)
        block_ir[b.id] = {
            "id": ir_id,
            "label": escape_display_identifier(b.label),
            "kind": b.kind,
            "source_node_id": anchor_nid,
            "file": anchor_file,
            "line": anchor_line,
            "group_id": b.id,
            "priority": b.symbols,
        }
        nodes_map[ir_id] = block_ir[b.id]

    for l in arch_view.links:
        src_b = block_ir.get(l.source)
        dst_b = block_ir.get(l.target)
        if not src_b or not dst_b:
            continue
        has_ev = bool(src_b["file"])
        edges.append({
            "id": _stable_ir_edge_id(src_b["id"], dst_b["id"], "ARCH_LINK", src_b["line"]),
            "from": src_b["id"],
            "to": dst_b["id"],
            "label": f"{l.count}",
            "inferred": False,
            "has_evidence": has_ev,
            "is_hypothesis": not has_ev,
            "source_file": src_b["file"],
            "source_line": src_b["line"],
            "weight": l.count,
        })
    return nodes_map, edges, bool(edges)


def _collect_from_candidate_edges(
    store: GraphStore,
    candidate_edges: Sequence[dict[str, Any]],
    source: SourcePolicy | None,
) -> tuple[dict[str, dict[str, Any]], list[dict[str, Any]], set[str]]:
    nodes_map: dict[str, dict[str, Any]] = {}
    edges: list[dict[str, Any]] = []
    focus_ids: set[str] = set()

    def _register_endpoint(raw_ep: str) -> str | None:
        node = store.get_node(raw_ep)
        if node is not None:
            if not _node_allowed(node, source):
                return None
            cand = _node_to_ir_candidate(node)
            nodes_map.setdefault(cand["id"], cand)
            return str(cand["id"])
        ir_id = stable_ir_node_id(raw_ep)
        nodes_map.setdefault(ir_id, {
            "id": ir_id,
            "label": escape_display_identifier(raw_ep),
            "kind": "custom",
            "source_node_id": raw_ep,
            "file": None,
            "line": None,
            "group_id": None,
            "priority": 0,
        })
        return ir_id

    for idx, raw in enumerate(candidate_edges):
        raw_src = str(raw.get("from") or raw.get("source") or raw.get("source_id") or "").strip()
        raw_dst = str(raw.get("to") or raw.get("target") or raw.get("target_id") or "").strip()
        if not raw_src or not raw_dst:
            continue
        src_ir = _register_endpoint(raw_src)
        dst_ir = _register_endpoint(raw_dst)
        if src_ir is None or dst_ir is None:
            continue

        ev_file = raw.get("source_file") or raw.get("file")
        ev_line = raw.get("source_line") if raw.get("source_line") is not None else raw.get("line")
        if isinstance(ev_file, str) and ev_file.strip():
            ev_file = ev_file.strip().replace("\\", "/")
            if not _file_allowed(ev_file, source):
                continue
        else:
            ev_file = None

        valid_line = int(ev_line) if isinstance(ev_line, int) and not isinstance(ev_line, bool) and ev_line >= 1 else None
        db_row = store.conn.execute(
            "SELECT c.dong_bang_chung, c.muc_tin_cay, ts.duong_dan_tuong_doi AS ev_file"
            " FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
            " WHERE ns.id_nut = ? AND nd.id_nut = ? LIMIT 1",
            (raw_src, raw_dst),
        ).fetchone()
        if db_row is not None and _file_allowed(db_row["ev_file"], source):
            if ev_file is None and db_row["ev_file"] and db_row["ev_file"] != EXTERNAL_FILE:
                ev_file = str(db_row["ev_file"])
            if valid_line is None and db_row["dong_bang_chung"] is not None:
                valid_line = int(db_row["dong_bang_chung"])

        explicit_ev = raw.get("has_evidence")
        has_evidence = bool(ev_file and valid_line is not None) if explicit_ev is None else (
            bool(explicit_ev) and bool(ev_file and valid_line is not None)
        )
        label = escape_display_identifier(str(raw.get("label") or "CALLS"))
        edges.append({
            "id": _stable_ir_edge_id(src_ir, dst_ir, label, valid_line),
            "from": src_ir,
            "to": dst_ir,
            "label": label,
            "inferred": bool(raw.get("inferred")) or not has_evidence,
            "has_evidence": has_evidence,
            "is_hypothesis": not has_evidence,
            "source_file": ev_file,
            "source_line": valid_line,
            "weight": int(raw.get("weight") or 1),
            "order": idx,
        })
    return nodes_map, edges, focus_ids


def _format_ir_node(raw: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": str(raw["id"]),
        "label": str(raw["label"]),
        "kind": raw.get("kind"),
        "source_node_id": raw.get("source_node_id"),
        "file": raw.get("file"),
        "line": raw.get("line"),
        "group_id": raw.get("group_id"),
    }


def _format_ir_edge(raw: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": str(raw["id"]),
        "from": str(raw["from"]),
        "to": str(raw["to"]),
        "label": raw.get("label"),
        "inferred": bool(raw.get("inferred")),
        "has_evidence": bool(raw.get("has_evidence")),
        "is_hypothesis": bool(raw.get("is_hypothesis")),
        "source_file": raw.get("source_file"),
        "source_line": raw.get("source_line"),
    }


def build_diagram_ir(
    store: GraphStore,
    *,
    intent: str = "",
    kind: str | None = None,
    focus_node_ids: Sequence[str] | None = None,
    parent_block: str | None = None,
    flow_id: int | None = None,
    candidate_edges: Sequence[dict[str, Any]] | None = None,
    preset: str = "balanced",
    node_budget: int | None = None,
    edge_budget: int | None = None,
    max_inferred_ratio: float = MAX_INFERRED_EDGE_RATIO,
    allow_hypothesis: bool = False,
    source: SourcePolicy | None = None,
    root: Path | None = None,
) -> dict[str, Any]:
    """Build a deterministic `DiagramIr` grounded in `node_id` / `file:line` anchors (G031 I02)."""
    nb, eb = resolve_budget(preset, node_budget=node_budget, edge_budget=edge_budget)
    revision = _compute_revision(store)

    has_seq = False
    has_deps = False
    has_bfs_only = False
    focus_ir_ids: set[str] = set()

    if candidate_edges is not None:
        nodes_map, cand_edges, focus_ir_ids = _collect_from_candidate_edges(store, candidate_edges, source)
        has_deps = bool(cand_edges)
    elif flow_id is not None:
        nodes_map, cand_edges, has_seq = _collect_from_flow(store, flow_id, source)
    elif focus_node_ids:
        nodes_map, cand_edges, focus_ir_ids = _collect_from_focus(store, focus_node_ids, source)
        has_bfs_only = bool(cand_edges) and not kind
    else:
        nodes_map, cand_edges, has_deps = _collect_from_graph(store, parent_block, source, root)

    selected_kind = choose_diagram_kind(
        intent,
        requested_kind=kind,
        has_dependencies=has_deps,
        has_sequence=has_seq,
        has_bfs_only=has_bfs_only,
    )

    # Ensure isolated allowed nodes are also represented when no edges exist yet.
    if not nodes_map and focus_node_ids:
        for raw_id in focus_node_ids:
            n = store.get_node(raw_id)
            if n is not None and _node_allowed(n, source):
                cand = _node_to_ir_candidate(n, priority=100)
                nodes_map[cand["id"]] = cand
                focus_ir_ids.add(cand["id"])

    chosen = select_diagram_budget(
        list(nodes_map.values()),
        cand_edges,
        node_budget=nb,
        edge_budget=eb,
        max_inferred_ratio=max_inferred_ratio,
        allow_hypothesis=allow_hypothesis,
        focus_ids=focus_ir_ids,
    )
    out_nodes = [_format_ir_node(n) for n in chosen.nodes]
    out_edges = [_format_ir_edge(e) for e in chosen.edges]
    rejected = [_format_ir_edge(e) for e in chosen.rejected_edges]
    ir_id = _stable_ir_id(
        selected_kind,
        revision,
        [n["id"] for n in out_nodes],
        [e["id"] for e in out_edges],
    )
    return {
        "id": ir_id,
        "kind": selected_kind,
        "intent": intent.strip() or None,
        "revision": revision,
        "nodes": out_nodes,
        "edges": out_edges,
        "rejected_edges": rejected,
        "node_budget": nb,
        "edge_budget": eb,
        "truncated": chosen.truncated,
    }


def suggest_diagram_plan(
    store: GraphStore,
    *,
    question: str = "",
    intent: str = "",
    kind: str | None = None,
    focus_node_ids: Sequence[str] | None = None,
    parent_block: str | None = None,
    flow_id: int | None = None,
    candidate_edges: Sequence[dict[str, Any]] | None = None,
    node_budget: int = BALANCED_NODE_BUDGET,
    edge_budget: int = BALANCED_EDGE_BUDGET,
    allow_hypothesis: bool = False,
    source: SourcePolicy | None = None,
    root: Path | None = None,
    lang: str = "vi",
) -> dict[str, Any]:
    """Deterministic `@diagram.plan` helper matching `DiagramPlanSuggestion` (G031 I02)."""
    resolved_intent = (intent or question or "Kiến trúc hệ thống").strip()
    ir = build_diagram_ir(
        store,
        intent=resolved_intent,
        kind=kind,
        focus_node_ids=focus_node_ids,
        parent_block=parent_block,
        flow_id=flow_id,
        candidate_edges=candidate_edges,
        node_budget=node_budget,
        edge_budget=edge_budget,
        allow_hypothesis=allow_hypothesis,
        source=source,
        root=root,
    )
    total_allowed = store.conn.execute(
        "SELECT count(*) FROM nut WHERE loai_nut <> 'directory' AND la_kiem_thu = 0"
    ).fetchone()[0]
    node_ids = [str(n.get("source_node_id") or n["id"]) for n in ir["nodes"]]
    coverage_pct = round(min(100.0, (len(node_ids) / max(1, int(total_allowed))) * 100.0), 1)
    warnings: list[str] = []
    if ir["truncated"]:
        warnings.append(
            f"Đã thu gọn sơ đồ theo ngân sách {node_budget} nút / {edge_budget} cạnh."
            if lang == "vi"
            else f"Diagram trimmed to {node_budget} nodes / {edge_budget} edges budget."
        )
    if ir["rejected_edges"]:
        warnings.append(
            f"Đã loại {len(ir['rejected_edges'])} cạnh thiếu bằng chứng nguồn hoặc vượt trần suy luận."
            if lang == "vi"
            else f"Rejected {len(ir['rejected_edges'])} ungrounded or over-budget inferred edges."
        )
    title_prefix = "Sơ đồ" if lang == "vi" else "Diagram"
    return {
        "kind": ir["kind"],
        "title": f"{title_prefix} ({ir['kind']}): {resolved_intent[:64]}",
        "intent": resolved_intent,
        "node_ids": node_ids,
        "coverage_pct": coverage_pct,
        "warnings": warnings,
        "ir": ir,
    }


def _pick_hotspot_node_ids(store: GraphStore, source: SourcePolicy | None, limit: int = 4) -> list[str]:
    rows = store.conn.execute(
        "SELECT n.id_nut, t.duong_dan_tuong_doi AS file, count(DISTINCT c.ma_canh) AS deg"
        " FROM nut n"
        " LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        " LEFT JOIN canh c ON c.ma_nut_nguon = n.ma_nut OR c.ma_nut_dich = n.ma_nut"
        " WHERE n.la_kiem_thu = 0 AND n.loai_nut NOT IN ('directory', 'file')"
        " GROUP BY n.ma_nut"
        " ORDER BY deg DESC, n.id_nut ASC LIMIT 40"
    ).fetchall()
    picked: list[str] = []
    for r in rows:
        if not _file_allowed(r["file"], source):
            continue
        picked.append(str(r["id_nut"]))
        if len(picked) >= limit:
            break
    if not picked:
        file_rows = store.conn.execute(
            "SELECT n.id_nut, t.duong_dan_tuong_doi AS file, count(DISTINCT c.ma_canh) AS deg"
            " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
            " LEFT JOIN canh c ON c.ma_nut_nguon = n.ma_nut OR c.ma_nut_dich = n.ma_nut"
            " WHERE n.la_kiem_thu = 0 AND n.loai_nut = 'file'"
            " GROUP BY n.ma_nut ORDER BY deg DESC, n.id_nut ASC LIMIT 20"
        ).fetchall()
        for r in file_rows:
            if _file_allowed(r["file"], source):
                picked.append(str(r["id_nut"]))
                if len(picked) >= limit:
                    break
    return picked


def _anchor_of_ir(ir: dict[str, Any]) -> tuple[str | None, int | None]:
    for n in ir["nodes"]:
        if n.get("file"):
            return str(n["file"]), (int(n["line"]) if n.get("line") is not None else 1)
    for e in ir["edges"]:
        if e.get("source_file"):
            return str(e["source_file"]), (int(e["source_line"]) if e.get("source_line") is not None else 1)
    return None, None


def _scene_target_missing(
    store: GraphStore,
    source_node_ids: Sequence[str],
    *,
    expected_ids: Sequence[str] | None,
    missing_set: set[str],
    source: SourcePolicy | None,
) -> bool:
    targets = list(expected_ids) if expected_ids else list(source_node_ids)
    if not targets:
        return True
    if missing_set and all(t in missing_set for t in targets):
        return True
    if expected_ids and any(t in missing_set for t in expected_ids):
        return True
    for tid in targets:
        if tid in missing_set:
            continue
        node = store.get_node(tid)
        if node is not None and _node_allowed(node, source):
            return False
    return True


def build_architecture_story(
    store: GraphStore,
    *,
    project_id: str | None = None,
    parent_block: str | None = None,
    focus_node_ids: Sequence[str] | None = None,
    missing_node_ids: Iterable[str] | None = None,
    expected_scene_targets: Mapping[str, Sequence[str]] | None = None,
    lang: str = "vi",
    source: SourcePolicy | None = None,
    root: Path | None = None,
) -> dict[str, Any]:
    """Build a deterministic 0-LLM 3-scene architecture story (`overview`, `business`, `detail` + closing summary).

    Every scene reuses I02 `DiagramIr` IDs, anchors to real `SourcePolicy`-allowed
    `file:line` locations, and sets `target_missing=True` + `skip_available=True`
    when a scene's target nodes are absent or removed.
    """
    if lang not in ("vi", "en"):
        raise ValueError(f"lang phải là 'vi' hoặc 'en', nhận {lang!r}")
    en = lang == "en"
    revision = _compute_revision(store)
    missing_set = {str(x) for x in (missing_node_ids or ()) if x}
    exp_map = dict(expected_scene_targets or {})

    # Scene 1: Overview (bức tranh lớn)
    overview_ir = build_diagram_ir(
        store,
        intent="architecture overview",
        kind="architecture",
        parent_block=parent_block,
        focus_node_ids=focus_node_ids,
        source=source,
        root=root,
    )

    # Scene 2: Primary Business Flow (luồng chính)
    best_fid = _best_allowed_flow_id(store, source)
    if best_fid is not None:
        business_ir = build_diagram_ir(
            store,
            intent="business flow sequence",
            kind="sequence",
            flow_id=best_fid,
            source=source,
            root=root,
        )
    else:
        business_ir = build_diagram_ir(
            store,
            intent="business flow",
            kind="flowchart",
            focus_node_ids=focus_node_ids,
            parent_block=parent_block,
            source=source,
            root=root,
        )

    # Scene 3: Hotspots & Risks (điểm nóng / rủi ro) + closing summary
    hotspot_ids = _pick_hotspot_node_ids(store, source)
    detail_ir = build_diagram_ir(
        store,
        intent="investigation hotspot risk",
        kind="investigation",
        focus_node_ids=hotspot_ids or focus_node_ids,
        parent_block=parent_block,
        source=source,
        root=root,
    )

    warnings: list[str] = []

    def _make_scene(
        order: int,
        scene_kind: str,
        ir: dict[str, Any],
        title_vi: str,
        title_en: str,
        narration_vi: str,
        narration_en: str,
        *,
        closing_summary: str | None = None,
    ) -> dict[str, Any]:
        src_ids = [
            str(n["source_node_id"])
            for n in ir["nodes"]
            if n.get("source_node_id") and str(n["source_node_id"]) not in missing_set
        ]
        ir_node_ids = [str(n["id"]) for n in ir["nodes"]]
        edge_ids = [str(e["id"]) for e in ir["edges"]]
        s_file, s_line = _anchor_of_ir(ir)
        is_missing = _scene_target_missing(
            store,
            src_ids,
            expected_ids=exp_map.get(scene_kind),
            missing_set=missing_set,
            source=source,
        )
        if is_missing:
            warnings.append(
                f"Cảnh {order} ({scene_kind}) mất nút đích — có thể bỏ qua."
                if not en
                else f"Scene {order} ({scene_kind}) target missing — skip available."
            )
        return {
            "id": f"scene-{order}-{scene_kind}-{ir['id']}",
            "order": order,
            "kind": scene_kind,
            "title": title_en if en else title_vi,
            "narration": narration_en if en else narration_vi,
            "node_ids": src_ids or ir_node_ids,
            "edge_ids": edge_ids,
            "file": s_file,
            "line": s_line,
            "target_missing": is_missing,
            "skip_available": True,
            "closing_summary": closing_summary,
        }

    ov_n, ov_e = len(overview_ir["nodes"]), len(overview_ir["edges"])
    ov_names = ", ".join(n["label"] for n in overview_ir["nodes"][:3]) or ("empty" if en else "trống")
    bz_n, bz_e = len(business_ir["nodes"]), len(business_ir["edges"])
    bz_head = business_ir["nodes"][0]["label"] if business_ir["nodes"] else ("entry" if en else "điểm vào")
    dt_n, dt_e = len(detail_ir["nodes"]), len(detail_ir["edges"])
    dt_head = detail_ir["nodes"][0]["label"] if detail_ir["nodes"] else ("hotspot" if en else "điểm nóng")
    dt_file, dt_line = _anchor_of_ir(detail_ir)
    dt_loc = f"{dt_file}:{dt_line}" if dt_file and dt_line else (dt_file or "graph")

    closing = (
        f"Summary: {ov_n} overview blocks, {bz_n} flow steps from `{bz_head}`, and hotspot `{dt_head}` at `{dt_loc}`."
        if en
        else f"Kết mạch: {ov_n} khối toàn cảnh, {bz_n} bước từ `{bz_head}`, điểm nóng `{dt_head}` tại `{dt_loc}`."
    )

    scenes = [
        _make_scene(
            1,
            "overview",
            overview_ir,
            "Bức tranh lớn kiến trúc",
            "Architecture Overview",
            f"Toàn cảnh gồm {ov_n} thành phần và {ov_e} liên kết có bằng chứng, nổi bật: {ov_names}.",
            f"Overview covers {ov_n} components and {ov_e} grounded links, led by: {ov_names}.",
        ),
        _make_scene(
            2,
            "business",
            business_ir,
            "Luồng nghiệp vụ chính",
            "Primary Business Flow",
            f"Luồng chính đi qua {bz_n} bước và {bz_e} cạnh gọi từ `{bz_head}`.",
            f"Primary flow traverses {bz_n} steps and {bz_e} call edges starting at `{bz_head}`.",
        ),
        _make_scene(
            3,
            "detail",
            detail_ir,
            "Điểm nóng & Rủi ro",
            "Hotspots & Risks",
            f"Vùng tập trung quanh `{dt_head}` ({dt_loc}) nối {dt_n} nút / {dt_e} cạnh cần chú ý khi sửa đổi.",
            f"Hotspot around `{dt_head}` ({dt_loc}) connects {dt_n} nodes / {dt_e} edges with high change impact.",
            closing_summary=closing,
        ),
    ]

    return {
        "project_id": project_id or store.project_id(),
        "revision": revision,
        "deterministic": True,
        "scenes": scenes,
        "ir_ids": [overview_ir["id"], business_ir["id"], detail_ir["id"]],
        "warnings": warnings,
    }
