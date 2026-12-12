"""Kiểm kết quả của model và ghi vào CSDL đồ thị. Caller giữ transaction (mỗi khối một transaction)."""
from __future__ import annotations

import hashlib
import json
import re
import time
from typing import Any

from nexgraph_engine.adapters.graphify.llm import _LABEL_FENCE_RE, _parse_label_response, _parse_llm_json
from nexgraph_engine.adapters.graphify.llm import validate_extraction

from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.analysis.semantic.transport import ChunkError
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, Hyperedge, Node

DOCUMENTS_RELATIONS = frozenset({"references", "cites", "documents", "describes", "explains", "mentions"})
_PLACEHOLDER = re.compile(r"^(community|cluster|cụm|group|nhóm)\s*#?\d*$", re.IGNORECASE)
_SYMBOL_KINDS = ("class", "mixin", "enum", "extension", "function", "method", "test", "widget", "screen", "route",
                 "type", "variable", "table", "resource", "config_key", "module")


# --- parse + kiểm -----------------------------------------------------------------------------------
def parse_fragment(text: str) -> dict:
    """Fragment `{nodes, edges, hyperedges}` đã kiểm bằng `validate_extraction`; JSON hỏng hoặc thiếu trường thì ChunkError."""
    parsed = _parse_llm_json(text)
    if not parsed.get("nodes") and not parsed.get("edges") and '"nodes"' not in text:
        raise ChunkError("Model không trả JSON hợp lệ")  # _parse_llm_json trả fragment rỗng thay vì ném lỗi
    errors = validate_extraction(parsed)
    if errors:
        raise ChunkError(f"Kết quả sai định dạng: {'; '.join(errors[:3])}")
    raw_he = parsed.get("hyperedges")
    hyperedges = [h for h in raw_he if isinstance(h, dict)] if isinstance(raw_he, list) else []
    return {"nodes": parsed["nodes"], "edges": parsed.get("edges") or [], "hyperedges": hyperedges}


def parse_labels(text: str, ordinals: list[str]) -> dict[str, str]:
    try:
        names = _parse_label_response(text, [int(o) for o in ordinals])
    except ValueError as exc:
        raise ChunkError("Model không trả JSON tên cụm hợp lệ") from exc
    return {str(k): v for k, v in names.items()}


def parse_triage(text: str, numbers: list[int]) -> list[dict]:
    cleaned = _LABEL_FENCE_RE.sub("", text.strip())
    start, end = cleaned.find("{"), cleaned.rfind("}")
    try:
        data = json.loads(cleaned[start:end + 1]) if start != -1 and end > start else None
    except ValueError:
        data = None
    items = data.get("triage") if isinstance(data, dict) else None
    if not isinstance(items, list):
        raise ChunkError("Model không trả JSON triage hợp lệ")
    allowed = set(numbers)
    out: list[dict[str, Any]] = []
    seen: set[int] = set()
    for item in items:
        if not isinstance(item, dict):
            continue
        number, action = item.get("number"), item.get("action")
        if not isinstance(number, int) or number not in allowed or number in seen or not isinstance(action, str):
            continue
        priority = item.get("priority")
        seen.add(number)
        out.append({"number": number, "priority": priority if isinstance(priority, int) else len(out) + 1,
                    "action": action.strip()[:500]})
    if not out:
        raise ChunkError("Kết quả triage không có PR nào hợp lệ")
    return sorted(out, key=lambda x: (x["priority"], x["number"]))


def _text(value) -> str:
    """Model đôi khi trả số/mảng thay cho chuỗi: ép thành chuỗi thay vì đánh hỏng cả khối."""
    if isinstance(value, list):
        value = " ".join(str(v) for v in value)
    return "" if value is None or isinstance(value, dict) else str(value).strip()


def _key(value):
    return value if isinstance(value, str) else None


# --- ghi ----------------------------------------------------------------------------------------------
def _confidence(raw, unverified: bool) -> tuple[Confidence, float]:
    """Kết quả AI chỉ là INFERRED hoặc AMBIGUOUS; model ghi EXTRACTED thì hạ xuống INFERRED."""
    conf = Confidence.AMBIGUOUS if unverified or str(raw.get("confidence", "")).upper() == "AMBIGUOUS" \
        else Confidence.INFERRED
    try:
        score = float(raw.get("confidence_score", 0.5))
    except (TypeError, ValueError):
        score = 0.5
    return conf, max(0.0, min(1.0, score))


def _build_llm_hyperedges(
    conn,
    present: list[str],
    allowed: set[str],
    ids: dict[str, tuple[str, bool, bool]],
    raw_hyperedges: list[dict],
) -> list[Hyperedge]:
    hyperedges: list[Hyperedge] = []
    for raw_he in raw_hyperedges:
        if not isinstance(raw_he, dict):
            continue
        raw_members = raw_he.get("nodes")
        if not isinstance(raw_members, list) or len(raw_members) < 2:
            continue
        label = _text(raw_he.get("label"))[:255]
        relation = _text(raw_he.get("relation")).lower()[:100] or "participates_in"
        if not label:
            continue
        resolved_nodes: list[str] = []
        any_unverified = False
        any_in_chunk = False
        first_chunk_file: str | None = None
        for member in raw_members:
            mkey = _key(member)
            if not mkey:
                continue
            mapped = ids.get(mkey)
            if mapped is not None:
                nid, unv, in_chunk = mapped
                any_unverified = any_unverified or unv
                any_in_chunk = any_in_chunk or in_chunk
            else:
                row = conn.execute(
                    "SELECT n.id_nut, t.duong_dan_tuong_doi FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
                    " WHERE n.id_nut = ? OR n.id_graphify = ? ORDER BY n.ma_nut LIMIT 1",
                    (mkey, mkey),
                ).fetchone()
                if row is None:
                    continue
                nid = row[0]
                if row[1] in allowed:
                    any_in_chunk = True
                    first_chunk_file = first_chunk_file or row[1]
            if nid not in resolved_nodes:
                resolved_nodes.append(nid)
        if len(resolved_nodes) < 2 or not any_in_chunk:
            continue
        if first_chunk_file is None:
            row = conn.execute(
                "SELECT t.duong_dan_tuong_doi FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
                f" WHERE n.id_nut IN ({','.join('?' * len(resolved_nodes))})"
                f" AND t.duong_dan_tuong_doi IN ({','.join('?' * len(present))}) LIMIT 1",
                (*resolved_nodes, *present),
            ).fetchone()
            first_chunk_file = row[0] if row else (present[0] if present else None)
        raw_hid = _text(raw_he.get("id"))[:512]
        if not raw_hid:
            digest = hashlib.sha1(
                f"{label}|{relation}|{'|'.join(sorted(resolved_nodes))}".encode("utf-8", "replace"),
                usedforsecurity=False,
            ).hexdigest()[:16]
            raw_hid = f"he:{digest}"
        conf, score = _confidence(raw_he, any_unverified)
        rationale = _text(raw_he.get("rationale"))[:2000] or None
        hyperedges.append(
            Hyperedge(
                id=raw_hid,
                label=label,
                relation=relation,
                nodes=tuple(resolved_nodes),
                confidence=conf,
                confidence_score=score,
                origin=Origin.LLM,
                rationale=rationale,
                file=first_chunk_file,
            )
        )
    return hyperedges


def write_fragment(store: GraphStore, files: list[str], fragment: dict, *, replace: bool = True) -> tuple[int, int]:
    """Ghi fragment AI của `files`. Mặc định `replace=True` thay kết quả AI cũ; `replace=False` hợp nhất lát mới (CH-14).

    Nút gắn tệp nguồn của nó; nút ghi `source_file` không thuộc khối bị bỏ (#1895 của vendor). Nút `code` trùng nhãn
    một symbol có thật thì nối vào symbol đó; không trùng thì thành `concept` chưa kiểm chứng, cạnh AMBIGUOUS
    (`llm._bind_node_evidence`).
    """
    conn = store.conn
    present = [f for f in files if conn.execute("SELECT 1 FROM tep WHERE duong_dan_tuong_doi = ?", (f,)).fetchone()]
    if present and replace:
        marks = ",".join("?" * len(present))
        in_files = f"SELECT n.ma_nut FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep WHERE t.duong_dan_tuong_doi IN ({marks})"
        # Cạnh AI có ít nhất một đầu thuộc tệp của khối (cả cạnh từ symbol ngoài khối trỏ vào tài liệu).
        conn.execute(f"DELETE FROM canh WHERE nguon_goc = 'llm' AND (ma_nut_nguon IN ({in_files})"
                     f" OR ma_nut_dich IN ({in_files}))", present + present)
        store.delete_llm_hyperedges_for_files(present)
        conn.execute(f"DELETE FROM nut WHERE nguon_goc = 'llm' AND ma_nut IN ({in_files})", present)
        store._node_pk.clear()  # pk cũ có thể đã bị xoá
    allowed = set(present)
    ids: dict[str, tuple[str, bool, bool]] = {}  # id của model → (id NexGraph, chưa kiểm chứng, thuộc khối)
    new_nodes: dict[str, Node] = {}
    edges: list[Edge] = []
    for raw in fragment["nodes"]:
        rel, label = raw.get("source_file"), _text(raw.get("label"))[:200]
        if not isinstance(rel, str) or rel not in allowed or not label or not isinstance(raw.get("id"), str):
            continue
        unverified = False
        if raw.get("file_type") == "code":
            row = conn.execute(f"SELECT n.id_nut, t.duong_dan_tuong_doi FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
                               f" WHERE n.nhan = ? AND n.nguon_goc <> 'llm' AND n.loai_nut IN"
                               f" ({','.join('?' * len(_SYMBOL_KINDS))}) ORDER BY n.ma_nut LIMIT 1",
                               (label, *_SYMBOL_KINDS)).fetchone()
            if row:
                ids[raw["id"]] = (row[0], False, row[1] in allowed)
                continue
            unverified = True
        nid = node_id(rel, label, NodeKind.CONCEPT)
        existing = conn.execute("SELECT nguon_goc FROM nut WHERE id_nut = ?", (nid,)).fetchone()
        if nid not in new_nodes and existing is None:
            doc = raw.get("rationale") if isinstance(raw.get("rationale"), str) else None
            if unverified:
                doc = "Chưa kiểm chứng: model nêu symbol này nhưng không có trong mã nguồn." + (f"\n{doc}" if doc else "")
            new_nodes[nid] = Node(id=nid, kind=NodeKind.CONCEPT, label=label, qualified_name=label, file=rel,
                                  origin=Origin.LLM, doc=doc)
            edges.append(Edge(source=file_node_id(rel), target=nid, type=EdgeType.DEFINES,
                              confidence=Confidence.INFERRED, confidence_score=1.0, origin=Origin.LLM))
        ids[raw["id"]] = (nid, unverified, True)
    store.add_nodes(new_nodes.values())
    for raw in fragment["edges"]:
        source, target = ids.get(_key(raw.get("source"))), ids.get(_key(raw.get("target")))
        # Cả hai đầu là symbol ngoài khối: không ghi, vì ghi lại khối sau này không biết cạnh đó thuộc khối nào.
        if source is None or target is None or source[0] == target[0] or not (source[2] or target[2]):
            continue
        relation = _text(raw.get("relation")).lower()[:50] or None
        rationale = _text(raw.get("rationale"))[:2000] or None
        conf, score = _confidence(raw, source[1] or target[1])
        edges.append(Edge(source=source[0], target=target[0],
                          type=EdgeType.DOCUMENTS if relation in DOCUMENTS_RELATIONS else EdgeType.SEMANTIC_RELATED,
                          subtype=relation, confidence=conf, confidence_score=score, origin=Origin.LLM,
                          rationale=rationale))
    inserted_edges = len(store.insert_edges(edges))

    hyperedges = _build_llm_hyperedges(conn, present, allowed, ids, fragment.get("hyperedges") or [])
    if hyperedges:
        store.upsert_hyperedges(hyperedges)
    return len(new_nodes), inserted_edges


def write_labels(store: GraphStore, meta: dict, names: dict[str, str]) -> dict[int, str]:
    """Ghi tên cụm vào `nhan_cum` (kèm chữ ký thành viên) và `khoi_kien_truc.ten`. Bỏ tên giữ chỗ hoặc tên trùng."""
    conn = store.conn
    renamed = {meta[o][0]: name.strip()[:200] for o, name in names.items() if o in meta and name.strip()}
    others = {r[1].lower() for r in conn.execute("SELECT ma_khoi, ten FROM khoi_kien_truc") if r[0] not in renamed}
    written: dict[int, str] = {}
    for _ordinal, (community_id, sig) in sorted(meta.items(), key=lambda kv: int(kv[0])):
        name = renamed.get(community_id)
        if not name or _PLACEHOLDER.match(name) or name.lower() in others:
            continue
        user_named = conn.execute("SELECT 1 FROM nhan_cum WHERE chu_ky_thanh_vien = ? AND nguon = 'nguoi_dung'",
                                  (sig,)).fetchone()
        if user_named:  # tên người dùng đặt thắng tên AI
            continue
        others.add(name.lower())
        conn.execute("DELETE FROM nhan_cum WHERE chu_ky_thanh_vien = ? OR cum_id = ?", (sig, str(community_id)))
        conn.execute("INSERT INTO nhan_cum (cum_id, ten, chu_ky_thanh_vien, nguon, tao_luc) VALUES (?, ?, ?, 'llm', ?)",
                     (str(community_id), name, sig, int(time.time())))
        conn.execute("UPDATE khoi_kien_truc SET ten = ? WHERE ma_khoi = ?", (name, community_id))
        written[community_id] = name
    return written


def dedup_concepts(store: GraphStore, root) -> int:
    """Gộp nút concept do AI tạo bị trùng bằng `graphify.dedup` (chạy cục bộ, không gọi model). Trả số nút đã gộp."""
    from nexgraph_engine.adapters.graphify.llm import deduplicate_entities
    conn = store.conn
    rows = conn.execute("SELECT n.id_nut, n.nhan, t.duong_dan_tuong_doi FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
                        " WHERE n.nguon_goc = 'llm' AND n.loai_nut = 'concept' ORDER BY n.ma_nut").fetchall()
    nodes = [{"id": r[0], "label": r[1], "source_file": r[2], "file_type": "concept"} for r in rows]
    remap: dict[str, str] = {}
    deduplicate_entities(nodes, [], communities={}, root=str(root), remap_out=remap)
    for old, survivor in remap.items():
        old_pk, new_pk = store.pk_of(old), store.pk_of(survivor)
        cols = "loai_canh, loai_con, muc_tin_cay, diem_tin_cay, nguon_goc, dong_bang_chung, cot_bang_chung, giai_thich"
        conn.execute(f"INSERT OR IGNORE INTO canh (ma_nut_nguon, ma_nut_dich, {cols}) SELECT ?, ma_nut_dich, {cols}"
                     " FROM canh WHERE ma_nut_nguon = ? AND ma_nut_dich <> ?", (new_pk, old_pk, new_pk))
        conn.execute(f"INSERT OR IGNORE INTO canh (ma_nut_nguon, ma_nut_dich, {cols}) SELECT ma_nut_nguon, ?, {cols}"
                     " FROM canh WHERE ma_nut_dich = ? AND ma_nut_nguon <> ?", (new_pk, old_pk, new_pk))
        conn.execute("DELETE FROM nut WHERE ma_nut = ?", (old_pk,))
    return len(remap)
