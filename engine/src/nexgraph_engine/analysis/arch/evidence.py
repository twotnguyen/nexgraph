"""Danh sách bằng chứng (tệp:dòng) đứng sau một mũi tên giữa hai khối."""
from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass

from nexgraph_engine.analysis.arch.builder import LINK_TYPES, files_of_block
from nexgraph_engine.core.ids import EXTERNAL_FILE, EXTERNAL_LABEL
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import StoredEdge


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
