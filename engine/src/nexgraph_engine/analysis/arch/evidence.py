"""Danh sách bằng chứng (tệp:dòng) đứng sau một mũi tên giữa hai khối và kiểm chứng bằng chứng theo nhận định."""
from __future__ import annotations

import json
import re
import sqlite3
import unicodedata
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.arch.builder import LINK_TYPES, files_of_block
from nexgraph_engine.analysis.arch.diagram_diff import diff_diagram_with_graph
from nexgraph_engine.analysis.policy import MAX_MODEL_SOURCE_BYTES, SourcePolicy, protected_source, safe_project_path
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


_CLAIM_ROLES = ("supporting", "contradicting", "unknown")

_CONCEPT_GROUPS: dict[str, tuple[str, ...]] = {
    "persist": (
        "save", "saved", "saves", "saving", "persist", "persisted", "store", "stored",
        "insert", "write", "written", "lưu", "lưu trữ", "ghi lại",
    ),
    "enroll": (
        "enroll", "enrolled", "enrolls", "enrolling", "enrollment", "enrol",
        "register", "registered", "registration", "ghi danh", "đăng ký",
    ),
    "order": ("order", "orders", "đơn", "đơn hàng"),
    "payment": (
        "pay", "paid", "payment", "payments", "checkout", "charge", "charged",
        "thanh toán", "trả tiền",
    ),
    "create": ("create", "created", "creates", "creating", "make", "build", "generate", "tạo", "khởi tạo"),
    "delete": ("delete", "deleted", "deletes", "remove", "removed", "unlink", "drop", "xóa", "xoá"),
    "update": ("update", "updated", "modify", "modified", "patch", "edit", "cập nhật", "sửa"),
    "read": ("read", "get", "fetch", "load", "find", "select", "query", "đọc", "lấy", "truy vấn"),
    "call": ("call", "calls", "called", "calling", "invoke", "invoked", "gọi"),
    "send": ("send", "sent", "emit", "publish", "dispatch", "notify", "gửi", "phát"),
    "check": ("check", "validate", "verify", "assert", "auth", "authenticate", "login", "kiểm tra", "xác thực", "đăng nhập"),
    "retry_callback": ("retry", "retries", "callback", "backoff", "gọi lại", "thử lại"),
    "error": (
        "fail", "failed", "failure", "error", "exception", "throw", "throws",
        "raise", "raises", "abort", "lỗi", "thất bại", "ngoại lệ", "hủy", "huỷ",
    ),
}

_PHRASE_TO_CONCEPT: list[tuple[str, str]] = sorted(
    [(phrase, concept) for concept, phrases in _CONCEPT_GROUPS.items() for phrase in phrases],
    key=lambda pair: -len(pair[0]),
)

_COMPLETION_PHRASES = (
    "thành công", "hoàn tất", "hoàn thành", "xác nhận đã", "chứng minh đã",
    "succeeded", "success", "successfully", "completed", "complete", "confirmed",
    "guaranteed", "always", "luôn",
)

_META_STOPWORDS = frozenset({
    "hàm", "dòng", "tệp", "câu", "hỏi", "nhận", "định", "chứng", "minh", "bằng", "chỉ",
    "mới", "này", "đó", "của", "trong", "khi", "sau", "trước", "với", "cho", "và", "hay",
    "hoặc", "là", "có", "không", "chưa", "đã", "đang", "sẽ", "rồi", "được", "về", "để",
    "theo", "tại", "từ", "trên", "dưới", "một", "các", "những", "vào", "ra", "nên", "thì",
    "thành", "công", "hoàn", "tất", "luôn", "chắc", "chắn", "chính", "xác", "đúng",
    "function", "method", "class", "line", "file", "claim", "prove", "proves", "proven",
    "confirm", "confirms", "confirmed", "complete", "completed", "success", "successful",
    "successfully", "succeeded", "guaranteed", "always", "the", "and", "for", "with",
    "from", "into", "that", "this", "only", "just", "after", "before", "then", "when",
    "does", "did", "has", "have", "had", "not", "true", "false", "are", "was", "were",
    "via", "its", "it", "can", "will", "should", "must", "still", "yet",
})

_IDENT_RE = re.compile(
    r"`([A-Za-z_][A-Za-z0-9_.]*(?:\(\))?)`"
    r"|([A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*)"
    r"|([A-Za-z_][A-Za-z0-9_]*)\(\)"
    r"|\b([a-z]+(?:_[a-z0-9]+)+|[a-z]+[A-Z][A-Za-z0-9]*)\b"
)
_CAMEL_SPLIT_RE = re.compile(r"[A-Z]?[a-z0-9]+|[A-Z]+(?=[A-Z]|$)")
_WORD_RE = re.compile(r"[0-9a-zA-ZÀ-ỹ_]+")


def _norm_text(text: str) -> str:
    return unicodedata.normalize("NFKC", text).casefold()


def _split_ident_parts(ident: str) -> set[str]:
    parts: set[str] = set()
    for seg in ident.replace("()", "").split("."):
        low = seg.casefold()
        if low:
            parts.add(low)
        for sub in seg.split("_"):
            if sub:
                parts.add(sub.casefold())
                for piece in _CAMEL_SPLIT_RE.findall(sub):
                    if piece:
                        parts.add(piece.casefold())
    return parts


def _extract_identifiers(text: str) -> set[str]:
    idents: set[str] = set()
    for m in _IDENT_RE.finditer(text or ""):
        raw = next((g for g in m.groups() if g), "")
        cleaned = raw.strip().removesuffix("()").casefold()
        if len(cleaned) >= 2:
            idents.add(cleaned)
    return idents


def _extract_concepts(text: str) -> tuple[set[str], set[str], bool]:
    """Trả `(concepts, tokens, has_completion_assertion)` từ văn bản nhận định hoặc mã nguồn."""
    norm = _norm_text(text or "")
    has_completion = any(p in norm for p in _COMPLETION_PHRASES)

    words = [w for w in _WORD_RE.findall(norm) if len(w) >= 2]
    tokens: set[str] = set(words)
    for w in words:
        tokens.update(_split_ident_parts(w))

    concepts: set[str] = set()
    for phrase, concept in _PHRASE_TO_CONCEPT:
        if " " in phrase:
            if re.search(rf"(?<!\w){re.escape(phrase)}(?!\w)", norm):
                concepts.add(concept)
        elif phrase in tokens:
            concepts.add(concept)

    # Thêm từ miền cụ thể (không nằm trong từ điển khái niệm và không phải stopword/meta-word).
    known_phrases = {p for p, _ in _PHRASE_TO_CONCEPT if " " not in p}
    for tok in tokens:
        if len(tok) < 3 or tok in _META_STOPWORDS or tok in known_phrases or tok.isdigit():
            continue
        concepts.add(f"word:{tok}")
    return concepts, tokens, has_completion


def _read_disk_lines_safely(
    root: Path | None,
    rel_file: str | None,
    source: SourcePolicy | None,
) -> list[str] | None:
    if not rel_file or rel_file == EXTERNAL_FILE or root is None:
        return None
    try:
        if source is not None:
            path = source.resolve(rel_file)
            if not path.is_file():
                return None
            raw = source.read(rel_file, path)
        else:
            path = safe_project_path(root, rel_file)
            if path.is_symlink() or not path.is_file():
                return None
            st = path.lstat()
            if st.st_size > MAX_MODEL_SOURCE_BYTES:
                return None
            raw = path.read_bytes()
            if len(raw) > MAX_MODEL_SOURCE_BYTES:
                return None
    except (ApiError, OSError):
        return None
    if b"\x00" in raw:
        return None
    return raw.decode("utf-8", errors="replace").splitlines()


def _is_comment_or_blank(lines: list[str]) -> bool:
    non_empty = [ln.strip() for ln in lines if ln.strip()]
    if not non_empty:
        return True
    return all(ln.startswith(("#", "//", "/*", "*", "--", "<!--")) for ln in non_empty)


def _is_conditional_line(lines: list[str], line_no: int) -> bool:
    if not lines or not (1 <= line_no <= len(lines)):
        return False
    cur = lines[line_no - 1]
    cur_stripped = cur.lstrip()
    if re.match(r"^(?:if|elif|else\s+if|unless|switch|case)\b", cur_stripped):
        return True
    cur_indent = len(cur) - len(cur_stripped)
    for idx in range(line_no - 2, max(-1, line_no - 12), -1):
        prev = lines[idx]
        prev_stripped = prev.lstrip()
        if not prev_stripped or prev_stripped.startswith(("#", "//", "/*", "*")):
            continue
        prev_indent = len(prev) - len(prev_stripped)
        if prev_indent < cur_indent:
            if re.match(r"^(?:if|elif|else|unless|except|catch)\b", prev_stripped):
                return True
            break
    return False


def _is_contradicting_code(snippet: str, claim_text: str) -> bool:
    norm_claim = _norm_text(claim_text)
    if any(neg in norm_claim for neg in ("không ", "chưa ", "lỗi", "fail", "error", "raise", "throw", "abort")):
        return False
    norm_snip = _norm_text(snippet)
    return bool(
        re.search(r"\b(?:raise|throw)\b|\breturn\s+(?:false|none|null)\b|!=|assert_?false|tobefalsy|not_called", norm_snip)
    )


def _citation_result(
    *,
    file: str | None,
    line: int | None,
    end_line: int | None,
    node_id: str | None,
    label: str | None,
    anchor_valid: bool,
    line_exists: bool,
    role: str,
    reason: str,
) -> dict[str, Any]:
    return {
        "file": file,
        "line": line,
        "end_line": end_line,
        "node_id": node_id,
        "label": label,
        "anchor_valid": anchor_valid,
        "line_exists": line_exists,
        "role": role,
        "reason": reason,
    }


def _resolve_citation_anchor(
    conn: sqlite3.Connection,
    *,
    nid: str | None,
    rel: str | None,
    line: int | None,
    end_line: int | None,
    label: str | None,
    root: Path | None,
    source: SourcePolicy | None,
) -> tuple[dict[str, Any], list[str], list[str], bool]:
    """Kiểm tra neo có hợp lệ và qua `SourcePolicy` hay không; trả `(meta, node_texts, snippet_lines, is_test)`."""
    if source is not None and rel is not None and rel != EXTERNAL_FILE and not source.allows(rel):
        return (
            {
                "file": rel,
                "line": line,
                "end_line": end_line,
                "node_id": nid,
                "label": label,
                "anchor_valid": False,
                "line_exists": False,
                "reject_reason": "Nguồn bị loại khỏi ngữ cảnh AI (SourcePolicy).",
            },
            [],
            [],
            False,
        )

    resolved_nid = nid
    resolved_file = rel
    resolved_line = line
    resolved_end = end_line
    anchor_valid = False
    line_exists = False
    node_texts: list[str] = []
    is_test_anchor = False

    if nid:
        row = conn.execute(
            "SELECT n.id_nut, n.nhan, n.ten_day_du, n.chu_ky, n.dong_bat_dau, n.dong_ket_thuc,"
            " n.la_kiem_thu, t.duong_dan_tuong_doi"
            " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE n.id_nut = ? OR n.id_graphify = ? LIMIT 1",
            (nid, nid),
        ).fetchone()
        if row is not None:
            actual_nid, actual_label, qname, sig, ls, le, is_t, actual_file = row
            if source is not None and actual_file and actual_file != EXTERNAL_FILE and not source.allows(str(actual_file)):
                return (
                    {
                        "file": rel,
                        "line": line,
                        "end_line": end_line,
                        "node_id": nid,
                        "label": label,
                        "anchor_valid": False,
                        "line_exists": False,
                        "reject_reason": "Nút thuộc nguồn bị loại khỏi ngữ cảnh AI (SourcePolicy).",
                    },
                    [],
                    [],
                    False,
                )
            if rel is None or actual_file == rel:
                resolved_nid = str(actual_nid)
                resolved_file = str(actual_file) if actual_file else rel
                if resolved_line is None and ls is not None:
                    resolved_line = int(ls)
                if resolved_end is None and le is not None:
                    resolved_end = int(le)
                if label is None:
                    label = str(actual_label)
                is_test_anchor = bool(is_t)
                node_texts.extend(str(x) for x in (actual_label, qname, sig) if x)
                in_range = (
                    (resolved_line is None or ls is None or le is None or int(ls) <= int(resolved_line) <= int(le))
                    and (resolved_end is None or resolved_line is None or int(resolved_end) >= int(resolved_line))
                    and (resolved_end is None or le is None or int(resolved_end) <= int(le))
                )
                anchor_valid = in_range
                line_exists = in_range and resolved_line is not None
    elif rel:
        row = conn.execute(
            "SELECT ma_tep, duong_dan_tuong_doi, la_kiem_thu FROM tep WHERE duong_dan_tuong_doi = ? LIMIT 1",
            (rel,),
        ).fetchone()
        if row is not None:
            resolved_file = str(row[1])
            is_test_anchor = bool(row[2])
            if label is None:
                label = resolved_file
            anchor_valid = True
            line_exists = resolved_line is not None

    disk_lines = _read_disk_lines_safely(root, resolved_file, source) if anchor_valid else None
    snippet_lines: list[str] = []
    if anchor_valid and disk_lines is not None and resolved_line is not None:
        end_bound = resolved_end if resolved_end is not None else resolved_line
        if resolved_line > len(disk_lines) or end_bound > len(disk_lines) or end_bound < resolved_line:
            anchor_valid = False
            line_exists = False
        else:
            line_exists = True
            snippet_lines = disk_lines[resolved_line - 1 : end_bound]
    elif anchor_valid and resolved_file and resolved_line is not None and root is not None:
        try:
            target = safe_project_path(root, resolved_file)
            if target.exists() and not target.is_file():
                anchor_valid = False
                line_exists = False
        except ApiError:
            anchor_valid = False
            line_exists = False

    return (
        {
            "file": resolved_file,
            "line": resolved_line,
            "end_line": resolved_end,
            "node_id": resolved_nid,
            "label": label,
            "anchor_valid": anchor_valid,
            "line_exists": line_exists,
            "disk_lines": disk_lines,
            "reject_reason": "Neo trích dẫn không tồn tại hoặc nằm ngoài phạm vi dòng hợp lệ.",
        },
        node_texts,
        snippet_lines,
        is_test_anchor,
    )


def _collect_graph_anchor_context(
    conn: sqlite3.Connection,
    resolved_file: str | None,
    resolved_line: int | None,
    resolved_end: int | None,
    node_texts: list[str],
    is_test_anchor: bool,
) -> tuple[list[str], bool, bool]:
    edge_texts: list[str] = []
    guarded_by_control = False
    if resolved_file and resolved_line is not None:
        end_bound = resolved_end if resolved_end is not None else resolved_line
        for n_row in conn.execute(
            "SELECT n.nhan, n.ten_day_du, n.chu_ky, n.la_kiem_thu FROM nut n"
            " JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE t.duong_dan_tuong_doi = ? AND n.loai_nut <> 'file'"
            " AND n.dong_bat_dau IS NOT NULL AND n.dong_ket_thuc IS NOT NULL"
            " AND n.dong_bat_dau <= ? AND n.dong_ket_thuc >= ?",
            (resolved_file, end_bound, resolved_line),
        ):
            node_texts.extend(str(x) for x in n_row[:3] if x)
            if n_row[3]:
                is_test_anchor = True
        for e_row in conn.execute(
            "SELECT c.loai_canh, c.nhan_dieu_khien, nd.nhan, nd.ten_day_du, ns.nhan, ns.ten_day_du"
            " FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " JOIN tep ts ON ts.ma_tep = ns.ma_tep"
            " WHERE ts.duong_dan_tuong_doi = ? AND c.dong_bang_chung BETWEEN ? AND ?",
            (resolved_file, resolved_line, end_bound),
        ):
            edge_texts.extend(str(x) for x in (e_row[0], e_row[2], e_row[3], e_row[4], e_row[5]) if x)
            if e_row[1] and str(e_row[1]).lower() in ("if", "branch", "maybe", "switch", "try", "catch"):
                guarded_by_control = True
    return edge_texts, guarded_by_control, is_test_anchor


def _evaluate_citation_role(
    *,
    claim_text: str,
    pinned_role: str | None,
    snippet_lines: list[str],
    node_texts: list[str],
    edge_texts: list[str],
    disk_lines: list[str] | None,
    resolved_line: int | None,
    guarded_by_control: bool,
    is_test_anchor: bool,
) -> tuple[str, str]:
    if pinned_role == "contradicting":
        return "contradicting", "Bằng chứng được đánh dấu phản bác (contradicting) với neo hợp lệ."

    if snippet_lines and _is_comment_or_blank(snippet_lines):
        return "unknown", "Dòng trích dẫn là chú thích hoặc dòng trống, không đủ chứng minh hành vi."

    snippet_text = "\n".join(snippet_lines)
    claim_concepts, _claim_tokens, has_completion = _extract_concepts(claim_text)
    claim_idents = _extract_identifiers(claim_text)
    anchor_corpus = " ".join([snippet_text, *node_texts, *edge_texts])
    anchor_concepts, anchor_tokens, _ = _extract_concepts(anchor_corpus)

    if (
        snippet_text
        and _is_contradicting_code(snippet_text, claim_text)
        and (not claim_concepts or bool(claim_concepts & anchor_concepts))
    ):
        return "contradicting", "Mã nguồn tại neo có nhánh lỗi/từ chối mâu thuẫn với nhận định."

    if not claim_concepts and not claim_idents:
        return "unknown", "Nhận định chưa có thông tin kỹ thuật cụ thể để đối chiếu với neo."

    anchor_corpus_norm = _norm_text(anchor_corpus)
    missing_idents = [
        ident for ident in sorted(claim_idents)
        if ident not in anchor_corpus_norm and not (_split_ident_parts(ident) <= anchor_tokens)
    ]
    if missing_idents:
        return (
            "unknown",
            f"Neo có thật nhưng không chứa ký hiệu được khẳng định ({', '.join(missing_idents[:3])}).",
        )

    if claim_concepts - anchor_concepts:
        return "unknown", "Neo có thật nhưng chưa chứng minh các khái niệm còn thiếu của nhận định."

    conditional_disk = (
        disk_lines is not None
        and resolved_line is not None
        and _is_conditional_line(disk_lines, resolved_line)
    )
    if has_completion and (
        guarded_by_control
        or conditional_disk
        or (is_test_anchor and "retry_callback" in anchor_concepts)
    ):
        return "unknown", "Neo nằm trong nhánh điều kiện hoặc chỉ kiểm gọi lại, chưa đủ chứng minh hoàn tất."

    return "supporting", "Neo tồn tại và bằng chứng tại vị trí khớp trực tiếp với nhận định."


def _verify_single_citation(
    conn: sqlite3.Connection,
    raw_cit: dict[str, Any],
    *,
    claim_text: str,
    root: Path | None,
    source: SourcePolicy | None,
) -> dict[str, Any]:
    raw_nid = raw_cit.get("node_id")
    raw_file = raw_cit.get("file")
    raw_line = raw_cit.get("line")
    raw_end = raw_cit.get("end_line")
    raw_role = raw_cit.get("role")
    label = str(raw_cit.get("label") or "").strip() or None

    nid = str(raw_nid).strip() if isinstance(raw_nid, str) and raw_nid.strip() else None
    rel = (
        str(raw_file).strip().replace("\\", "/").lstrip("/")
        if isinstance(raw_file, str) and raw_file.strip()
        else None
    )
    line = int(raw_line) if isinstance(raw_line, int) and not isinstance(raw_line, bool) and raw_line >= 1 else None
    end_line = int(raw_end) if isinstance(raw_end, int) and not isinstance(raw_end, bool) and raw_end >= 1 else None
    pinned_role = str(raw_role).strip() if isinstance(raw_role, str) and raw_role.strip() in _CLAIM_ROLES else None

    meta, node_texts, snippet_lines, is_test_anchor = _resolve_citation_anchor(
        conn,
        nid=nid,
        rel=rel,
        line=line,
        end_line=end_line,
        label=label,
        root=root,
        source=source,
    )
    if not meta["anchor_valid"]:
        return _citation_result(
            file=meta["file"],
            line=meta["line"],
            end_line=meta["end_line"],
            node_id=meta["node_id"],
            label=meta["label"],
            anchor_valid=False,
            line_exists=False,
            role="unknown",
            reason=str(meta["reject_reason"]),
        )

    edge_texts, guarded_by_control, is_test_anchor = _collect_graph_anchor_context(
        conn,
        meta["file"],
        meta["line"],
        meta["end_line"],
        node_texts,
        is_test_anchor,
    )
    role, reason = _evaluate_citation_role(
        claim_text=claim_text,
        pinned_role=pinned_role,
        snippet_lines=snippet_lines,
        node_texts=node_texts,
        edge_texts=edge_texts,
        disk_lines=meta.get("disk_lines"),
        resolved_line=meta["line"],
        guarded_by_control=guarded_by_control,
        is_test_anchor=is_test_anchor,
    )
    return _citation_result(
        file=meta["file"],
        line=meta["line"],
        end_line=meta["end_line"],
        node_id=meta["node_id"],
        label=meta["label"],
        anchor_valid=True,
        line_exists=bool(meta["line_exists"]),
        role=role,
        reason=reason,
    )


def verify_claim_evidence(
    store: GraphStore,
    claim: dict[str, Any] | str,
    *,
    root: Path | None = None,
    source: SourcePolicy | None = None,
) -> dict[str, Any]:
    """Kiểm chứng một nhận định (`claim_id`, `text`, `citations`) tách biệt `anchor_valid` vs `claim_role` (J03)."""
    if isinstance(claim, str):
        claim_obj: dict[str, Any] = {"claim_id": "claim-1", "text": claim, "citations": []}
    elif isinstance(claim, dict):
        claim_obj = claim
    else:
        raise ValueError("claim phải là dict hoặc chuỗi")

    claim_id = str(claim_obj.get("claim_id") or claim_obj.get("id") or "claim-1").strip() or "claim-1"
    claim_text = str(claim_obj.get("text") or claim_obj.get("claim") or "").strip()
    raw_cits = claim_obj.get("citations")
    if raw_cits is None:
        raw_cits = claim_obj.get("evidence") or []
    if not isinstance(raw_cits, list):
        raise ValueError("citations của claim phải là mảng")

    evaluated: list[dict[str, Any]] = []
    for raw_cit in raw_cits:
        if not isinstance(raw_cit, dict):
            continue
        evaluated.append(
            _verify_single_citation(
                store.conn,
                raw_cit,
                claim_text=claim_text,
                root=root,
                source=source,
            )
        )

    if not evaluated:
        return {
            "claim_id": claim_id,
            "text": claim_text,
            "anchor_valid": False,
            "line_exists": False,
            "claim_role": "unknown",
            "claim_supported": False,
            "question_open": True,
            "reason": "Chưa có trích dẫn/bằng chứng gắn với nhận định.",
            "citations": [],
        }

    all_anchors_valid = all(c["anchor_valid"] for c in evaluated)
    any_line_exists = any(c["line_exists"] for c in evaluated)
    roles = {c["role"] for c in evaluated}

    if "contradicting" in roles:
        claim_role = "contradicting"
        claim_supported = False
        reason = next(c["reason"] for c in evaluated if c["role"] == "contradicting")
    elif all_anchors_valid and "supporting" in roles:
        claim_role = "supporting"
        claim_supported = True
        reason = next(c["reason"] for c in evaluated if c["role"] == "supporting")
    else:
        claim_role = "unknown"
        claim_supported = False
        reason = next((c["reason"] for c in evaluated if c["role"] == "unknown"), "Chưa đủ bằng chứng chứng minh nhận định.")

    return {
        "claim_id": claim_id,
        "text": claim_text,
        "anchor_valid": all_anchors_valid,
        "line_exists": any_line_exists,
        "claim_role": claim_role,
        "claim_supported": claim_supported,
        "question_open": not claim_supported,
        "reason": reason,
        "citations": evaluated,
    }


def verify_claims_evidence(
    store: GraphStore,
    claims: Iterable[dict[str, Any] | str],
    *,
    root: Path | None = None,
    source: SourcePolicy | None = None,
) -> dict[str, Any]:
    """Đánh giá danh sách nhận định và tổng hợp `anchor_valid`, `claim_supported`, `question_open`."""
    evaluated: list[dict[str, Any]] = []
    for idx, raw in enumerate(claims, start=1):
        if isinstance(raw, dict):
            item = dict(raw)
            if not item.get("claim_id") and not item.get("id"):
                item["claim_id"] = f"claim-{idx}"
        else:
            item = {"claim_id": f"claim-{idx}", "text": str(raw), "citations": []}
        evaluated.append(verify_claim_evidence(store, item, root=root, source=source))

    supporting_count = sum(1 for c in evaluated if c["claim_role"] == "supporting")
    contradicting_count = sum(1 for c in evaluated if c["claim_role"] == "contradicting")
    unknown_count = sum(1 for c in evaluated if c["claim_role"] == "unknown")
    all_supported = bool(evaluated) and supporting_count == len(evaluated) and contradicting_count == 0
    return {
        "claims": evaluated,
        "total": len(evaluated),
        "anchor_valid": bool(evaluated) and all(c["anchor_valid"] for c in evaluated),
        "line_exists": any(c["line_exists"] for c in evaluated),
        "claim_supported": all_supported,
        "question_open": not all_supported,
        "supporting_count": supporting_count,
        "contradicting_count": contradicting_count,
        "unknown_count": unknown_count,
    }


def diagram_diff_evidence(
    store: GraphStore,
    *,
    diagram_source: str,
    diagram_format: str = "mermaid",
    source: SourcePolicy | None = None,
    scope_node_ids: Sequence[str] | None = None,
) -> dict[str, Any]:
    """Đối sánh sơ đồ tĩnh (Mermaid/draw.io/Excalidraw/SVG) với đồ thị mã hiện tại (G031 I03)."""
    return diff_diagram_with_graph(
        store,
        source_text=diagram_source,
        diagram_format=diagram_format,
        source=source,
        scope_node_ids=scope_node_ids,
    )


def evidence_for(
    store_or_conn: GraphStore | sqlite3.Connection,
    source_block: str | None = None,
    target_block: str | None = None,
    *,
    claim: dict[str, Any] | str | None = None,
    citations: list[dict[str, Any]] | None = None,
    view: str | None = None,
    diagram_source: str | None = None,
    diagram_format: str = "mermaid",
    scope_node_ids: Sequence[str] | None = None,
    limit: int = 50,
    root: Path | None = None,
    source: SourcePolicy | None = None,
) -> Any:
    """Truy xuất bằng chứng theo hai khối kiến trúc (tương thích ngược), kiểm chứng `claim` (J03), hoặc `view='diagram_diff'` (I03)."""
    if view == "diagram_diff":
        if diagram_source is None:
            raise ValueError("Cần diagram_source khi view='diagram_diff'")
        store = store_or_conn if isinstance(store_or_conn, GraphStore) else GraphStore(store_or_conn)
        return diagram_diff_evidence(
            store,
            diagram_source=diagram_source,
            diagram_format=diagram_format,
            source=source,
            scope_node_ids=scope_node_ids,
        )

    if claim is not None or citations is not None:
        store = store_or_conn if isinstance(store_or_conn, GraphStore) else GraphStore(store_or_conn)
        if isinstance(claim, dict):
            claim_obj = dict(claim)
            if citations is not None and "citations" not in claim_obj:
                claim_obj["citations"] = citations
        elif isinstance(claim, str):
            claim_obj = {"claim_id": "claim-1", "text": claim, "citations": citations or []}
        else:
            claim_obj = {"claim_id": "claim-1", "text": "", "citations": citations or []}
        return verify_claim_evidence(store, claim_obj, root=root, source=source)

    if source_block is None or target_block is None:
        raise ValueError("Cần (source_block, target_block) hoặc claim")
    conn = store_or_conn.conn if isinstance(store_or_conn, GraphStore) else store_or_conn
    edges = evidence_between(conn, source_block, target_block, limit=limit)
    if source is None:
        return edges
    return [se for se in edges if se.file is None or se.file == EXTERNAL_FILE or source.allows(se.file)]
