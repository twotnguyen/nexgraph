"""Danh sách bằng chứng (tệp:dòng) đứng sau một mũi tên giữa hai khối."""
from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass
from typing import Any

from nexgraph_engine.analysis.arch.builder import LINK_TYPES, files_of_block
from nexgraph_engine.analysis.policy import SourcePolicy, protected_source
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import EXTERNAL_FILE, EXTERNAL_LABEL
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Node, StoredEdge


@dataclass(frozen=True)
class EvidenceItem:
    edge: StoredEdge
    source_label: str
    target_label: str
    target_file: str


def _clean_label(label: str | None, file_path: str) -> str:
    if file_path == EXTERNAL_FILE:
        return EXTERNAL_LABEL if not label or label == EXTERNAL_FILE else label
    return (label or "").strip() or file_path.rsplit("/", 1)[-1]


def evidence_between(conn: sqlite3.Connection, source_block: str, target_block: str, *,
                     limit: int = 50) -> list[StoredEdge]:
    src = files_of_block(conn, source_block)
    dst = files_of_block(conn, target_block)
    rows = conn.execute(
        "SELECT c.*, ns.id_nut AS src_id, nd.id_nut AS dst_id, ts.duong_dan_tuong_doi AS ev_file"
        " FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " JOIN tep ts ON ts.ma_tep = ns.ma_tep JOIN tep td ON td.ma_tep = nd.ma_tep"
        f" WHERE c.loai_canh IN ({','.join('?' * len(LINK_TYPES))}) AND ns.ma_tep <> nd.ma_tep"
        " AND ts.duong_dan_tuong_doi IN (SELECT value FROM json_each(?))"
        " AND td.duong_dan_tuong_doi IN (SELECT value FROM json_each(?))"
        " ORDER BY ts.duong_dan_tuong_doi, c.dong_bang_chung, c.ma_canh LIMIT ?",
        [*LINK_TYPES, json.dumps(src), json.dumps(dst), limit]).fetchall()
    return [GraphStore.row_to_edge(r) for r in rows]


def evidence_items(conn: sqlite3.Connection, source_block: str, target_block: str, *,
                   limit: int = 50) -> list[EvidenceItem]:
    """Bằng chứng kèm nhãn nguồn/đích dễ đọc (giữ đúng số lượng 1-1 với mũi tên Kiến trúc)."""
    src = files_of_block(conn, source_block)
    dst = files_of_block(conn, target_block)
    rows = conn.execute(
        "SELECT c.*, ns.id_nut AS src_id, nd.id_nut AS dst_id, ts.duong_dan_tuong_doi AS ev_file,"
        " ns.nhan AS src_label, nd.nhan AS dst_label, td.duong_dan_tuong_doi AS dst_file"
        " FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " JOIN tep ts ON ts.ma_tep = ns.ma_tep JOIN tep td ON td.ma_tep = nd.ma_tep"
        f" WHERE c.loai_canh IN ({','.join('?' * len(LINK_TYPES))}) AND ns.ma_tep <> nd.ma_tep"
        " AND ts.duong_dan_tuong_doi IN (SELECT value FROM json_each(?))"
        " AND td.duong_dan_tuong_doi IN (SELECT value FROM json_each(?))"
        " ORDER BY ts.duong_dan_tuong_doi, c.dong_bang_chung, c.ma_canh LIMIT ?",
        [*LINK_TYPES, json.dumps(src), json.dumps(dst), limit]).fetchall()
    out: list[EvidenceItem] = []
    for r in rows:
        se = GraphStore.row_to_edge(r)
        src_label = _clean_label(r["src_label"], r["ev_file"])
        dst_label = _clean_label(r["dst_label"], r["dst_file"])
        dst_file = EXTERNAL_LABEL if r["dst_file"] == EXTERNAL_FILE else r["dst_file"]
        out.append(EvidenceItem(edge=se, source_label=src_label, target_label=dst_label, target_file=dst_file))
    return out


def _node_allowed(source: SourcePolicy, node: Node) -> bool:
    if node.kind == NodeKind.DIRECTORY:
        return source.allows(node.id.removesuffix("#directory"), directory=True)
    if node.file is None or node.file == EXTERNAL_FILE:
        return True
    return source.allows(node.file)


def _resolution_method_for_row(subtype: str | None, origin: str, confidence: str) -> str:
    clean_sub = (subtype or "").strip()
    if clean_sub:
        return clean_sub
    if origin == "ast":
        return "ast.direct" if confidence == "EXTRACTED" else "ast.inferred"
    if origin == "resolver":
        return "resolver.exact" if confidence == "EXTRACTED" else "resolver.inferred"
    if origin == "llm":
        return "llm.inferred"
    return f"{origin}.{confidence.lower()}"


def _edge_rationale_and_missing(
    *,
    edge_type: str,
    method: str,
    origin: str,
    confidence: str,
    score: float,
    source_file: str | None,
    line: int | None,
    col: int | None,
    raw_rationale: str | None,
) -> tuple[str, str | None]:
    clean_raw = (raw_rationale or "").strip()
    if line is None:
        missing_reason = (
            f"Cạnh suy luận ({method}, nguồn {origin}, loại {edge_type}) không có số dòng bằng chứng trực tiếp; "
            f"độ tin cậy {confidence} ({score:.2f}) nên giữ line=None và không bịa số dòng."
        )
        if clean_raw:
            rationale = f"{clean_raw} ({method}, giới hạn: không có dòng bằng chứng trực tiếp)"
        else:
            loc = f"tại {source_file}" if source_file else "không gắn tệp nguồn"
            rationale = (
                f"Suy luận cạnh {edge_type} bằng phương pháp {method} (nguồn {origin}, {confidence} {score:.2f}) {loc}; "
                "chưa xác định được dòng gọi trực tiếp trong mã nguồn."
            )
        return rationale, missing_reason

    loc_part = f"{source_file}:{line}" if source_file else f"dòng {line}"
    if col is not None:
        loc_part = f"{loc_part}:{col}"
    if clean_raw:
        return clean_raw, None
    if confidence == "INFERRED":
        return (
            f"Phân giải cạnh {edge_type} bằng {method} (nguồn {origin}, {confidence} {score:.2f}) tại {loc_part}; "
            "giới hạn ở mức suy luận tĩnh theo ngữ cảnh/kiểu hiện có."
        ), None
    return f"Trích xuất trực tiếp cạnh {edge_type} bằng {method} (nguồn {origin}, {confidence} {score:.2f}) tại {loc_part}.", None


def edge_evidence(
    store: GraphStore,
    *,
    source_id: str,
    target_id: str,
    line: int | None = None,
    source: SourcePolicy | None = None,
) -> dict[str, Any]:
    """Chuỗi bằng chứng và phương pháp phân giải cho từng cạnh giữa `source_id` và `target_id` (C12)."""
    src_node = store.get_node(source_id)
    if src_node is None:
        raise ApiError(404, "unknown_node", f"Không có nút {source_id}")
    dst_node = store.get_node(target_id)
    if dst_node is None:
        raise ApiError(404, "unknown_node", f"Không có nút {target_id}")
    if source is not None and (not _node_allowed(source, src_node) or not _node_allowed(source, dst_node)):
        raise protected_source()

    sql = (
        "SELECT c.*, ns.id_nut AS src_id, nd.id_nut AS dst_id, ts.duong_dan_tuong_doi AS ev_file"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " WHERE ns.id_nut = ? AND nd.id_nut = ?"
    )
    params: list[Any] = [source_id, target_id]
    if line is not None:
        sql += " AND c.dong_bang_chung = ?"
        params.append(int(line))
    sql += (
        " ORDER BY CASE WHEN c.loai_canh = 'CALLS' THEN 0"
        " WHEN c.loai_canh IN ('HTTP_CALLS', 'HANDLES') THEN 1 ELSE 2 END,"
        " COALESCE(c.thu_tu_goi, 2147483647) ASC, c.dong_bang_chung ASC, c.ma_canh ASC"
    )
    rows = store.conn.execute(sql, params).fetchall()

    chain: list[dict[str, Any]] = []
    for r in rows:
        raw_file = r["ev_file"]
        ev_file = None if raw_file in (None, EXTERNAL_FILE) else str(raw_file)
        if source is not None and ev_file is not None and not source.allows(ev_file):
            continue
        ev_line = int(r["dong_bang_chung"]) if r["dong_bang_chung"] is not None else None
        ev_col = int(r["cot_bang_chung"]) if r["cot_bang_chung"] is not None else None
        edge_type = str(r["loai_canh"])
        origin = str(r["nguon_goc"])
        confidence = str(r["muc_tin_cay"])
        score = float(r["diem_tin_cay"])
        method = _resolution_method_for_row(r["loai_con"], origin, confidence)
        rationale, missing_reason = _edge_rationale_and_missing(
            edge_type=edge_type,
            method=method,
            origin=origin,
            confidence=confidence,
            score=score,
            source_file=ev_file,
            line=ev_line,
            col=ev_col,
            raw_rationale=r["giai_thich"],
        )
        chain.append({
            "edge_id": int(r["ma_canh"]),
            "edge_type": edge_type,
            "source_id": source_id,
            "target_id": target_id,
            "source_file": ev_file,
            "line": ev_line,
            "col": ev_col,
            "call_order": int(r["thu_tu_goi"]) if r["thu_tu_goi"] is not None else None,
            "control_label": str(r["nhan_dieu_khien"]) if r["nhan_dieu_khien"] else None,
            "resolution_method": method,
            "confidence": confidence,
            "confidence_score": score,
            "origin": origin,
            "rationale": rationale,
            "missing_reason": missing_reason,
        })

    if not chain:
        src_file_fallback = None if src_node.file in (None, EXTERNAL_FILE) else src_node.file
        missing = (
            f"Không tìm thấy cạnh giữa {source_id} và {target_id} tại dòng {line}."
            if line is not None
            else f"Không tìm thấy cạnh giữa {source_id} và {target_id} trong đồ thị."
        )
        return {
            "source_id": source_id,
            "target_id": target_id,
            "edge_count": 0,
            "source_file": src_file_fallback,
            "line": line,
            "col": None,
            "resolution_method": None,
            "confidence": None,
            "confidence_score": None,
            "rationale": missing,
            "missing_reason": missing,
            "resolution_chain": [],
        }

    head = chain[0]
    return {
        "source_id": source_id,
        "target_id": target_id,
        "edge_count": len(chain),
        "source_file": head["source_file"],
        "line": head["line"],
        "col": head["col"],
        "resolution_method": head["resolution_method"],
        "confidence": head["confidence"],
        "confidence_score": head["confidence_score"],
        "rationale": head["rationale"],
        "missing_reason": head["missing_reason"],
        "resolution_chain": chain,
    }
