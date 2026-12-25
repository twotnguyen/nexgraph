"""Bộ nhớ làm việc (đánh giá câu trả lời → Bài học) và Memory neo vào node, đều trong bảng `ky_uc` (graph v7).

Bài học không chép thuật toán: các dòng `danh_gia` được đổi thành "memory doc" rồi đưa thẳng vào
`graphify.reflect.aggregate_lessons` (half-life 30 ngày, cần 2 lần xác nhận). Ghi luôn qua `writer()`,
tức khoá `graph_writer` mà index giữ suốt lúc dựng bản tạm và công bố, nên không bao giờ ghi vào bản sắp bị đè.
"""
from __future__ import annotations

import json
import re
import sqlite3
import subprocess
import unicodedata
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from contextlib import closing, contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from nexgraph_engine.adapters.graphify.serve import aggregate_lessons

from nexgraph_engine.analysis.memory.annotations import recall_annotations
from nexgraph_engine.analysis.memory.bitemporal import (
    DateFilter,
    build_bitemporal_clauses,
    build_dnf_sql,
    coerce_epoch,
)
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.schema.db import open_app_db, open_graph_db
from nexgraph_engine.core.subprocesses import run_captured, safe_git_cmd, safe_git_env
from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.publication import GraphWriteBusy, graph_writer

KINDS = ("lesson", "decision", "incident", "owner")
OUTCOMES = {"huu_ich": "useful", "ngo_cut": "dead_end", "da_sua": "corrected"}
SOURCES = ("nguoi_dung", "tro_ly", "mcp")
STATUSES = ("hieu_luc", "can_ra_lai", "het_hieu_luc")
MAX_TEXT = 4000
MAX_ANSWER = 20_000
MAX_NODES = 50


class MemoryBusy(RuntimeError):
    """Dự án đang được lập chỉ mục hoặc cập nhật: ghi lúc này sẽ bị bản mới đè mất."""


@contextmanager
def writer(graph_db: Path) -> Iterator[sqlite3.Connection]:
    """Kết nối ghi riêng dưới khoá ghi của dự án; commit khi thân chạy xong, khoá bận thì ném MemoryBusy.
    Không bao giờ tạo CSDL mới: chưa có graph đã công bố thì ném ValueError."""
    if not graph_db.is_file():
        raise ValueError("Dự án chưa được lập chỉ mục xong")
    try:
        with graph_writer(graph_db) as path, closing(open_graph_db(path)) as conn:
            if not GraphStore(conn).has_published_graph():
                raise ValueError("Dự án chưa được lập chỉ mục xong")
            yield conn
            conn.commit()
    except GraphWriteBusy as exc:
        raise MemoryBusy("Dự án đang được lập chỉ mục hoặc cập nhật, thử lại sau khi xong") from exc


def normalize(text: str) -> str:
    """Khoá gộp trùng: NFKC, casefold, gộp khoảng trắng, bỏ dấu câu cuối câu. Giữ ký hiệu ở giữa (`> 0`, `-1`, `C++`)."""
    return " ".join(unicodedata.normalize("NFKC", text).casefold().split()).rstrip(".!?…;,: ")


def _words(text: str) -> list[str]:
    """Từ để tìm theo `query` (khác khoá gộp trùng: ở đây bỏ hết dấu câu)."""
    return re.findall(r"\w+", unicodedata.normalize("NFKC", text).casefold())


def _clean(text: str) -> str:
    """Bỏ ký tự điều khiển (loại Cc) trừ xuống dòng và tab."""
    return "".join(ch for ch in text if ch in "\n\t" or unicodedata.category(ch) != "Cc")


def _allows_node(source: SourcePolicy, conn: sqlite3.Connection | None, node_id: str) -> bool:
    if conn is not None:
        row = conn.execute(
            "SELECT n.loai_nut, n.ten_day_du, t.duong_dan_tuong_doi FROM nut n"
            " LEFT JOIN tep t ON t.ma_tep = n.ma_tep WHERE n.id_nut = ?",
            (node_id,),
        ).fetchone()
        if row is not None:
            kind, qname, rel_path = row[0], row[1], row[2]
            if kind == "directory":
                return source.allows(qname or node_id.removesuffix("#directory"), directory=True)
            if rel_path:
                return True if rel_path == EXTERNAL_FILE else source.allows(rel_path)
            return True
    if node_id.endswith("#directory"):
        return source.allows(node_id.removesuffix("#directory"), directory=True)
    path, sep, _ = node_id.partition("::")  # đường dẫn có thể chứa '#' (docs/C#.md::Intro#document)
    return source.allows(path if sep else node_id.rsplit("#", 1)[0])


def source_filter(source: SourcePolicy, conn: sqlite3.Connection | None = None) -> Callable[[str], bool]:
    """Node có được đưa cho AI không: tra bảng `nut`/`tep` cho cả id Graphify và legacy (rơi về tách id khi nút đã mất)."""
    cache: dict[str, bool] = {}

    def allows(node_id: str) -> bool:
        hit = cache.get(node_id)
        if hit is not None:
            return hit
        ok = _allows_node(source, conn, node_id)
        cache[node_id] = ok
        return ok

    return allows


def _now(now: datetime | None) -> int:
    return int((now or datetime.now(UTC)).timestamp())


def _git_head(root: Path | None) -> str | None:
    if root is None or not (Path(root) / ".git").exists():
        return None
    try:
        proc = run_captured(
            safe_git_cmd("rev-parse", "--verify", "HEAD"),
            cwd=Path(root),
            env=safe_git_env(),
            timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    sha = proc.stdout.decode("utf-8", "replace").strip()
    return sha if 40 <= len(sha) <= 64 else None


def _normalize_commit(sha: str | None) -> str | None:
    if not sha:
        return None
    cleaned = sha.strip()
    return cleaned if 40 <= len(cleaned) <= 64 else None


def _ky_uc_has_valid_at(conn: sqlite3.Connection) -> bool:
    return any(r[1] == "valid_at" for r in conn.execute("PRAGMA table_info(ky_uc)"))


def _row_to_item(row: sqlite3.Row, alive: dict[str, str] | None = None) -> dict:
    cols = set(row.keys())
    nodes = json.loads(row["node_ids_json"])
    status = row["trang_thai"] if "trang_thai" in cols and row["trang_thai"] else "hieu_luc"
    valid_at_val = row["valid_at"] if "valid_at" in cols else None
    item: dict = {
        "id": row["id"],
        "kind": row["loai"],
        "text": row["noi_dung"],
        "node_ids": nodes,
        "outcome": row["ket_qua"],
        "created_at": row["tao_luc"],
        "source": row["nguon"],
        "valid_at": valid_at_val,
        "valid_at_unknown": valid_at_val is None,
        "valid_from_commit": row["valid_from_commit"] if "valid_from_commit" in cols else None,
        "invalid_at": row["invalid_at"] if "invalid_at" in cols else None,
        "expired_at": row["expired_at"] if "expired_at" in cols else None,
        "superseded_by": row["superseded_by"] if "superseded_by" in cols else None,
        "trang_thai": status,
        "needs_review": status == "can_ra_lai",
    }
    if row["loai"] == "danh_gia":
        body = _rating_body(row["noi_dung"])
        item.update(
            text=str(body.get("question", "")),
            question=body.get("question"),
            answer=body.get("answer"),
            correction=body.get("correction"),
        )
    if alive is not None:
        item["missing_node_ids"] = [n for n in nodes if n not in alive]
    return item


def _existing(conn: sqlite3.Connection, ids: list[str]) -> dict[str, str]:
    """id → nhãn của các node còn trong graph."""
    return {r[0]: r[1] for r in conn.execute(
        "SELECT id_nut, nhan FROM nut WHERE id_nut IN (SELECT value FROM json_each(?))", (json.dumps(ids),))}


def _nodes(conn: sqlite3.Connection, node_ids: list[str],
           allows: Callable[[str], bool] | None = None) -> list[str]:
    if len(node_ids) > MAX_NODES:
        raise ValueError(f"Tối đa {MAX_NODES} nút")
    nodes = sorted(set(node_ids))
    # SEC-05: kiểm chính sách nguồn TRƯỚC khi tra sự tồn tại để tránh lộ oracle nút bị loại trừ.
    if allows is not None:
        for nid in nodes:
            if not allows(nid):
                raise protected_source()
    missing = [n for n in nodes if n not in _existing(conn, nodes)]
    if missing:
        raise ValueError(f"Không có nút {missing[0]}")
    return nodes


def _text(text: str, limit: int = MAX_TEXT) -> str:
    text = _clean(text).strip()
    if not text:
        raise ValueError("Nội dung trống")
    if len(text) > limit:
        raise ValueError(f"Nội dung dài quá {limit} ký tự")
    return text


def remember(conn: sqlite3.Connection, kind: str, text: str, node_ids: list[str], source: str,
             now: datetime | None = None, allows: Callable[[str], bool] | None = None, *,
             root: Path | None = None, valid_from_commit: str | None = None,
             supersedes_id: int | None = None,
             valid_at: int | float | datetime | str | None = None,
             invalid_at: int | float | datetime | str | None = None) -> dict:
    """Thêm Lesson/Decision/Incident/Owner (hỗ trợ hai trục thời gian W2.1 / G030 H07).
    Trùng bản đang hiệu lực (cùng loại, chữ chuẩn hoá, tập node) và không có `supersedes_id` thì trả bản cũ.
    `allows` (cho AI/MCP): từ chối bằng `protected_source` nếu bất kỳ nút nào thuộc nguồn bị loại khỏi AI."""
    if kind not in KINDS:
        raise ValueError(f"kind phải là một trong {', '.join(KINDS)}")
    if source not in SOURCES:
        raise ValueError(f"Nguồn không hợp lệ: {source}")
    text, nodes = _text(text), _nodes(conn, node_ids, allows=allows)
    ts = _now(now)
    valid_at_ts = coerce_epoch(valid_at)
    invalid_at_ts = coerce_epoch(invalid_at)
    commit = _normalize_commit(valid_from_commit) or _git_head(root)
    has_valid_at = _ky_uc_has_valid_at(conn)

    if supersedes_id is not None:
        old_row = conn.execute(
            "SELECT id, node_ids_json FROM ky_uc WHERE id = ?", (supersedes_id,)
        ).fetchone()
        if old_row is None:
            raise ValueError(f"Không có ký ức {supersedes_id}")
        if allows is not None:
            for nid in json.loads(old_row["node_ids_json"]):
                if not allows(nid):
                    raise protected_source()
    else:
        key = normalize(text)
        extra_col = ", valid_at" if has_valid_at else ""
        for row in conn.execute(
            f"SELECT id, noi_dung, node_ids_json, valid_from_commit, trang_thai, superseded_by{extra_col}"
            " FROM ky_uc WHERE loai = ? AND trang_thai <> 'het_hieu_luc'",
            (kind,),
        ):
            if normalize(row["noi_dung"]) == key and sorted(json.loads(row["node_ids_json"])) == nodes:
                existing_valid_at = row["valid_at"] if has_valid_at else None
                return {
                    "id": row["id"],
                    "created": False,
                    "node_ids": nodes,
                    "valid_at": existing_valid_at,
                    "valid_at_unknown": existing_valid_at is None,
                    "valid_from_commit": row["valid_from_commit"],
                    "trang_thai": row["trang_thai"],
                    "superseded_by": row["superseded_by"],
                }

    if has_valid_at:
        cur = conn.execute(
            "INSERT INTO ky_uc (loai, noi_dung, node_ids_json, tao_luc, nguon,"
            " valid_from_commit, valid_at, invalid_at, trang_thai)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'hieu_luc')",
            (kind, text, json.dumps(nodes, ensure_ascii=False), ts, source, commit, valid_at_ts, invalid_at_ts),
        )
    else:
        cur = conn.execute(
            "INSERT INTO ky_uc (loai, noi_dung, node_ids_json, tao_luc, nguon,"
            " valid_from_commit, invalid_at, trang_thai)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, 'hieu_luc')",
            (kind, text, json.dumps(nodes, ensure_ascii=False), ts, source, commit, invalid_at_ts),
        )
    new_id = cur.lastrowid
    if supersedes_id is not None and new_id is not None:
        superseded_invalid = valid_at_ts if valid_at_ts is not None else ts
        conn.execute(
            "UPDATE ky_uc SET trang_thai = 'het_hieu_luc',"
            " invalid_at = COALESCE(invalid_at, ?), expired_at = COALESCE(expired_at, ?),"
            " superseded_by = ? WHERE id = ?",
            (superseded_invalid, ts, new_id, supersedes_id),
        )
    return {
        "id": new_id,
        "created": True,
        "node_ids": nodes,
        "valid_at": valid_at_ts,
        "valid_at_unknown": valid_at_ts is None,
        "valid_from_commit": commit,
        "invalid_at": invalid_at_ts,
        "trang_thai": "hieu_luc",
        "superseded_by": None,
    }


def update_memory(
    conn: sqlite3.Connection,
    memory_id: int,
    *,
    text: str | None = None,
    trang_thai: str | None = None,
    confirm: bool = False,
    root: Path | None = None,
    valid_from_commit: str | None = None,
    valid_at: int | float | datetime | str | None = None,
    invalid_at: int | float | datetime | str | None = None,
    now: datetime | None = None,
    allows: Callable[[str], bool] | None = None,
) -> dict:
    """Cập nhật nội dung hoặc xác nhận lại trạng thái hiệu lực của một ký ức (`PATCH /memory/{id}`)."""
    has_valid_at = _ky_uc_has_valid_at(conn)
    extra_col = ", valid_at" if has_valid_at else ""
    row = conn.execute(
        "SELECT id, loai, noi_dung, node_ids_json, ket_qua, tao_luc, nguon,"
        f" valid_from_commit, invalid_at, expired_at, superseded_by, trang_thai{extra_col}"
        " FROM ky_uc WHERE id = ?",
        (memory_id,),
    ).fetchone()
    if row is None:
        raise KeyError(memory_id)
    nodes = json.loads(row["node_ids_json"])
    if allows is not None:
        for nid in nodes:
            if not allows(nid):
                raise protected_source()
    new_text = _text(text) if text is not None else row["noi_dung"]
    new_status = row["trang_thai"]
    new_invalid = row["invalid_at"]
    new_expired = row["expired_at"]
    new_commit = row["valid_from_commit"]
    new_valid_at = row["valid_at"] if has_valid_at else None
    if valid_at is not None:
        new_valid_at = coerce_epoch(valid_at)
    if invalid_at is not None:
        new_invalid = coerce_epoch(invalid_at)
    ts = _now(now)

    if confirm:
        new_status = "hieu_luc"
        new_invalid = None
        new_expired = None
        refreshed = _normalize_commit(valid_from_commit) or _git_head(root)
        if refreshed is not None:
            new_commit = refreshed
    elif trang_thai is not None:
        if trang_thai not in STATUSES:
            raise ValueError(f"trang_thai phải là một trong {', '.join(STATUSES)}")
        new_status = trang_thai
        if trang_thai == "hieu_luc":
            new_invalid = None
            new_expired = None
            refreshed = _normalize_commit(valid_from_commit) or _git_head(root)
            if refreshed is not None:
                new_commit = refreshed
        elif trang_thai == "can_ra_lai":
            new_invalid = new_invalid or ts
        elif trang_thai == "het_hieu_luc":
            new_invalid = new_invalid or ts
            new_expired = new_expired or ts

    if has_valid_at:
        conn.execute(
            "UPDATE ky_uc SET noi_dung = ?, trang_thai = ?, valid_from_commit = ?, valid_at = ?,"
            " invalid_at = ?, expired_at = ? WHERE id = ?",
            (new_text, new_status, new_commit, new_valid_at, new_invalid, new_expired, memory_id),
        )
    else:
        conn.execute(
            "UPDATE ky_uc SET noi_dung = ?, trang_thai = ?, valid_from_commit = ?, invalid_at = ?, expired_at = ?"
            " WHERE id = ?",
            (new_text, new_status, new_commit, new_invalid, new_expired, memory_id),
        )
    updated = conn.execute(
        "SELECT id, loai, noi_dung, node_ids_json, ket_qua, tao_luc, nguon,"
        f" valid_from_commit, invalid_at, expired_at, superseded_by, trang_thai{extra_col}"
        " FROM ky_uc WHERE id = ?",
        (memory_id,),
    ).fetchone()
    alive = _existing(conn, nodes)
    return _row_to_item(updated, alive)


def soft_delete_memory(
    conn: sqlite3.Connection,
    memory_id: int,
    *,
    now: datetime | None = None,
    allows: Callable[[str], bool] | None = None,
) -> dict:
    """Xoá mềm ký ức (chuyển `trang_thai = 'het_hieu_luc'`, giữ lịch sử hai trục thời gian)."""
    row = conn.execute(
        "SELECT id, node_ids_json, invalid_at, expired_at FROM ky_uc WHERE id = ?",
        (memory_id,),
    ).fetchone()
    if row is None:
        raise KeyError(memory_id)
    if allows is not None:
        for nid in json.loads(row["node_ids_json"]):
            if not allows(nid):
                raise protected_source()
    ts = _now(now)
    inv = row["invalid_at"] if row["invalid_at"] is not None else ts
    exp = row["expired_at"] if row["expired_at"] is not None else ts
    conn.execute(
        "UPDATE ky_uc SET trang_thai = 'het_hieu_luc', invalid_at = ?, expired_at = ? WHERE id = ?",
        (inv, exp, memory_id),
    )
    return {"deleted": True, "id": memory_id, "trang_thai": "het_hieu_luc", "invalid_at": inv, "expired_at": exp}


def reconcile_memory_on_refresh(
    conn: sqlite3.Connection,
    changed_ids: Iterable[str],
    deleted_ids: Iterable[str],
    *,
    now: datetime | None = None,
) -> int:
    """Đối chiếu ký ức sau khi mã nguồn thay đổi (W2.1):
    - Nút neo nằm trong `changed_ids` -> chuyển `can_ra_lai` (`needs_review = True`).
    - Toàn bộ nút neo đều đã bị xoá (`deleted_ids`) -> chuyển `het_hieu_luc` + ghi `invalid_at`, `expired_at`.
    - Một phần nút neo bị xoá -> chuyển `can_ra_lai` + ghi `invalid_at`.
    Trả số bản ghi đã cập nhật.
    """
    changed = {nid for nid in changed_ids if nid}
    deleted = {nid for nid in deleted_ids if nid}
    if not changed and not deleted:
        return 0
    ts = _now(now)
    updated = 0
    rows = conn.execute(
        "SELECT id, node_ids_json, trang_thai, invalid_at, expired_at FROM ky_uc"
        " WHERE loai <> 'danh_gia' AND trang_thai IN ('hieu_luc', 'can_ra_lai')"
    ).fetchall()
    for row in rows:
        nodes = json.loads(row["node_ids_json"])
        if not nodes:
            continue
        node_set = set(nodes)
        hit_deleted = node_set & deleted
        hit_changed = node_set & changed
        if not hit_deleted and not hit_changed:
            continue
        if hit_deleted and node_set <= deleted:
            new_status = "het_hieu_luc"
            inv = row["invalid_at"] if row["invalid_at"] is not None else ts
            exp = row["expired_at"] if row["expired_at"] is not None else ts
        else:
            new_status = "can_ra_lai"
            inv = row["invalid_at"] if row["invalid_at"] is not None else ts
            exp = row["expired_at"]
        if new_status != row["trang_thai"] or inv != row["invalid_at"] or exp != row["expired_at"]:
            conn.execute(
                "UPDATE ky_uc SET trang_thai = ?, invalid_at = ?, expired_at = ? WHERE id = ?",
                (new_status, inv, exp, row["id"]),
            )
            updated += 1
    return updated


def rate(conn: sqlite3.Connection, question: str, answer: str, outcome: str, node_ids: list[str],
         correction: str | None = None, source: str = "nguoi_dung", now: datetime | None = None) -> dict:
    """Lưu một lần đánh giá câu trả lời (`save-result`): `noi_dung` = JSON {question, answer, correction?}."""
    if outcome not in OUTCOMES:
        raise ValueError(f"outcome phải là một trong {', '.join(OUTCOMES)}")
    if source not in SOURCES:
        raise ValueError(f"Nguồn không hợp lệ: {source}")
    body = {"question": _text(_clean(question).strip()[:MAX_TEXT]), "answer": _clean(answer).strip()[:MAX_ANSWER]}
    if outcome == "da_sua":
        body["correction"] = _text(correction or "")
    nodes = _nodes(conn, node_ids)
    cur = conn.execute(
        "INSERT INTO ky_uc (loai, noi_dung, node_ids_json, ket_qua, tao_luc, nguon) VALUES ('danh_gia', ?, ?, ?, ?, ?)",
        (json.dumps(body, ensure_ascii=False), json.dumps(nodes, ensure_ascii=False), outcome, _now(now), source))
    return {"id": cur.lastrowid, "node_ids": nodes}


def _rating_body(noi_dung: str) -> dict:
    try:
        body = json.loads(noi_dung)
    except ValueError:
        body = None
    return body if isinstance(body, dict) else {"question": noi_dung}


def _combine_allows(
    conn: sqlite3.Connection,
    allows: Callable[[str], bool] | None,
    source: SourcePolicy | None,
) -> Callable[[str], bool] | None:
    if source is None:
        return allows
    sf = source_filter(source, conn)
    if allows is None:
        return sf
    return lambda nid: bool(allows(nid) and sf(nid))


def _node_hashes_and_communities(
    conn: sqlite3.Connection,
    node_ids: list[str],
    allows: Callable[[str], bool] | None = None,
) -> tuple[dict[str, str], dict[str, str], dict[str, str]]:
    """Tra `node -> file_hash`, `node -> community_label` và `node -> rel_path` chỉ cho nút được phép."""
    if not node_ids:
        return {}, {}, {}
    allowed_ids = [nid for nid in node_ids if allows is None or allows(nid)]
    if not allowed_ids:
        return {}, {}, {}
    hashes: dict[str, str] = {}
    communities: dict[str, str] = {}
    files: dict[str, str] = {}
    rows = conn.execute(
        "SELECT n.id_nut, t.ma_bam, t.duong_dan_tuong_doi, n.loai_nut, COALESCE(nc.ten, k.ten) AS comm_label"
        " FROM nut n"
        " LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        " LEFT JOIN khoi_kien_truc k ON k.ma_khoi = n.ma_khoi"
        " LEFT JOIN nhan_cum nc ON nc.cum_id = CAST(n.ma_khoi AS TEXT)"
        " WHERE n.id_nut IN (SELECT value FROM json_each(?))",
        (json.dumps(allowed_ids),),
    ).fetchall()
    for r in rows:
        nid = str(r[0])
        if r[1] and r[3] in ("document", "file"):
            hashes[nid] = str(r[1])
        if r[2]:
            files[nid] = str(r[2])
        if r[4]:
            communities[nid] = str(r[4])
    return hashes, communities, files


def lessons(
    conn: sqlite3.Connection,
    now: datetime | None = None,
    allows: Callable[[str], bool] | None = None,
    *,
    source: SourcePolicy | None = None,
) -> dict:
    """Bài học từ mọi đánh giá, tất định với `now` cho trước. Node không còn trong graph bị bỏ (như vendor).

    H08:
    - Lọc bỏ nguồn bị loại trừ (`SourcePolicy`/`allows`) **trước** khi tính tần suất và cộng đồng.
    - Khử trùng đánh giá lặp / bản sao tài liệu cùng `content_hash` hoặc ADR nhập muộn để không nhân đôi trọng số.
    - Bảo toàn `by_community`, bằng chứng hai phía tranh chấp (`evidence`) và `independent_sources` theo hash.
    """
    effective_allows = _combine_allows(conn, allows, source)
    raw_rows: list[tuple[str, dict[str, Any], list[str], int]] = []
    candidate_nodes: set[str] = set()
    for ket_qua, noi_dung, nodes_raw, ts in conn.execute(
        "SELECT ket_qua, noi_dung, node_ids_json, tao_luc FROM ky_uc WHERE loai = 'danh_gia' ORDER BY tao_luc, id"
    ):
        parsed_nodes = json.loads(nodes_raw)
        if effective_allows and not all(effective_allows(n) for n in parsed_nodes):
            continue
        body = _rating_body(noi_dung)
        raw_rows.append((ket_qua, body, parsed_nodes, int(ts)))
        candidate_nodes.update(parsed_nodes)

    sorted_candidates = sorted(candidate_nodes)
    labels = _existing(conn, sorted_candidates) if sorted_candidates else {}
    node_hashes, node_community, node_files = _node_hashes_and_communities(conn, sorted_candidates, effective_allows)

    docs: list[dict[str, Any]] = []
    seen_dedupe_keys: set[tuple[str, str, str, tuple[str, ...]]] = set()
    independent_keys: set[str] = set()
    for ket_qua, body, parsed_nodes, ts in raw_rows:
        question = str(body.get("question", ""))
        correction = str(body.get("correction") or "")
        canonical_targets = tuple(
            sorted(
                f"hash:{node_hashes[n]}" if n in node_hashes else n
                for n in parsed_nodes
                if n in labels
            )
        )
        dedupe_key = (
            ket_qua,
            normalize(question),
            normalize(correction),
            canonical_targets or tuple(sorted(parsed_nodes)),
        )
        if dedupe_key in seen_dedupe_keys:
            continue
        seen_dedupe_keys.add(dedupe_key)

        for n in parsed_nodes:
            if n not in labels:
                continue
            if n in node_hashes:
                independent_keys.add(f"hash:{node_hashes[n]}")
            elif n in node_files:
                independent_keys.add(f"file:{node_files[n]}")
            else:
                independent_keys.add(f"node:{n}")

        docs.append({
            "date": datetime.fromtimestamp(ts, UTC).isoformat(),
            "outcome": OUTCOMES[ket_qua],
            "question": question,
            "correction": correction,
            "source_nodes": parsed_nodes,
        })

    agg = aggregate_lessons(
        docs,
        node_community=node_community or None,
        now=now,
        known_nodes=set(labels),
    )
    raw_prov = agg.pop("_node_provenance", {}) or {}
    evidence: dict[str, list[dict[str, str]]] = {}
    for nid, events in raw_prov.items():
        if effective_allows and not effective_allows(nid):
            continue
        ordered = sorted(events, key=lambda e: (e[0], e[1]), reverse=True)
        evidence[nid] = [
            {"date": str(d), "question": str(q), "outcome": str(o)}
            for d, q, o in ordered
        ]
    return {
        **agg,
        "labels": labels,
        "evidence": evidence,
        "independent_sources": len(independent_keys),
    }


def _lesson_of(agg: dict, node_id: str) -> dict | None:
    for status in ("preferred", "tentative", "contested"):
        for entry in agg[status]:
            if entry["node"] == node_id:
                return {"status": status, **entry}
    return None


_RECALL_SCOPES = (None, "memory", "investigation", "annotations", "lessons", "all")


def _ref_allowed(
    ref: dict[str, Any],
    source: SourcePolicy | None,
    allows: Callable[[str], bool] | None,
) -> bool:
    rel_file = ref.get("file")
    if isinstance(rel_file, str) and rel_file.strip() and rel_file != EXTERNAL_FILE:
        cleaned = rel_file.strip().replace("\\", "/").lstrip("/")
        if source is not None and not source.allows(cleaned):
            return False
    node_id = ref.get("node_id")
    if isinstance(node_id, str) and node_id.strip() and allows is not None and not allows(node_id.strip()):
        return False
    anchor = ref.get("anchor")
    if isinstance(anchor, str) and anchor.strip():
        cand = anchor.split(":", 1)[0].split("#", 1)[0].strip().replace("\\", "/").lstrip("/")
        if cand and ("/" in cand or "." in cand) and source is not None and not source.allows(cand):
            return False
    elif isinstance(anchor, dict):
        if not _ref_allowed(anchor, source, allows):
            return False
    return True


def _filter_snapshot_refs(
    snap: Any,
    source: SourcePolicy | None,
    allows: Callable[[str], bool] | None,
) -> Any:
    if not isinstance(snap, dict):
        return snap
    out = dict(snap)
    if isinstance(out.get("anchors"), list):
        out["anchors"] = [a for a in out["anchors"] if isinstance(a, dict) and _ref_allowed(a, source, allows)]
    if isinstance(out.get("evidence"), list):
        out["evidence"] = [e for e in out["evidence"] if isinstance(e, dict) and _ref_allowed(e, source, allows)]
    if isinstance(out.get("claims"), list):
        filtered_claims: list[dict[str, Any]] = []
        for c in out["claims"]:
            if not isinstance(c, dict):
                continue
            raw_cits = c.get("citations") or []
            kept_cits = [ct for ct in raw_cits if isinstance(ct, dict) and _ref_allowed(ct, source, allows)]
            if raw_cits and not kept_cits:
                continue
            c_copy = dict(c)
            c_copy["citations"] = kept_cits
            filtered_claims.append(c_copy)
        out["claims"] = filtered_claims
    return out


def _filter_investigation(
    inv: dict[str, Any],
    source: SourcePolicy | None,
    allows: Callable[[str], bool] | None,
) -> tuple[dict[str, Any] | None, set[str]]:
    raw_anchors = list(inv.get("anchors") or [])
    raw_evidence = list(inv.get("evidence") or [])
    raw_claims = list(inv.get("claims") or [])
    had_refs = (
        len(raw_anchors)
        + len(raw_evidence)
        + sum(len(c.get("citations") or []) for c in raw_claims if isinstance(c, dict))
    ) > 0

    kept_anchors = [a for a in raw_anchors if isinstance(a, dict) and _ref_allowed(a, source, allows)]
    kept_evidence = [e for e in raw_evidence if isinstance(e, dict) and _ref_allowed(e, source, allows)]
    kept_claims: list[dict[str, Any]] = []
    for c in raw_claims:
        if not isinstance(c, dict):
            continue
        raw_cits = c.get("citations") or []
        kept_cits = [ct for ct in raw_cits if isinstance(ct, dict) and _ref_allowed(ct, source, allows)]
        if raw_cits and not kept_cits:
            continue
        c_copy = dict(c)
        c_copy["citations"] = kept_cits
        kept_claims.append(c_copy)

    kept_refs = (
        len(kept_anchors)
        + len(kept_evidence)
        + sum(len(c.get("citations") or []) for c in kept_claims)
    ) > 0
    if had_refs and not kept_refs:
        return None, set()

    kept_revisions: list[dict[str, Any]] = []
    for rev in inv.get("revisions") or []:
        if not isinstance(rev, dict):
            continue
        rev_copy = dict(rev)
        rev_copy["old"] = _filter_snapshot_refs(rev.get("old"), source, allows)
        rev_copy["new"] = _filter_snapshot_refs(rev.get("new"), source, allows)
        kept_revisions.append(rev_copy)

    node_refs: set[str] = set()
    for item in [*kept_anchors, *kept_evidence]:
        nid = item.get("node_id")
        if isinstance(nid, str) and nid.strip():
            node_refs.add(nid.strip())
    for c in kept_claims:
        for ct in c.get("citations") or []:
            nid = ct.get("node_id")
            if isinstance(nid, str) and nid.strip():
                node_refs.add(nid.strip())

    filtered = dict(inv)
    filtered["anchors"] = kept_anchors
    filtered["evidence"] = kept_evidence
    filtered["claims"] = kept_claims
    filtered["revisions"] = kept_revisions
    return filtered, node_refs


def _recall_investigations(
    conn: sqlite3.Connection,
    *,
    data_dir: Path | None,
    project_id: str | None,
    query: str | None,
    wanted_set: set[str],
    limit: int,
    source: SourcePolicy | None,
    allows: Callable[[str], bool] | None,
    include_private: bool,
) -> list[dict[str, Any]]:
    pid = project_id
    if pid is None:
        row = conn.execute("SELECT ma_du_an FROM du_an LIMIT 1").fetchone()
        pid = str(row[0]) if row and row[0] else None
    if not pid or data_dir is None:
        return []
    app_db_path = Path(data_dir) / "app.db"
    if not app_db_path.is_file():
        return []

    with closing(open_app_db(app_db_path, read_only=True)) as app_conn:
        raw_items = AppPrefsStore(app_conn).list_investigations(pid)

    allow_private = include_private and source is None and allows is None
    terms = _words(query or "")
    hits: list[tuple[int, int, str, dict[str, Any]]] = []
    for inv in raw_items:
        if not inv.get("shared", True) and not allow_private:
            continue
        filtered, node_refs = _filter_investigation(inv, source, allows)
        if filtered is None:
            continue
        if wanted_set and not (wanted_set & node_refs):
            continue
        text_parts: list[str] = [
            str(filtered.get("title") or ""),
            str(filtered.get("question") or ""),
            str(filtered.get("hypothesis") or ""),
            str(filtered.get("notes") or ""),
        ]
        for c in filtered.get("claims") or []:
            text_parts.append(str(c.get("text") or ""))
        for e in filtered.get("evidence") or []:
            text_parts.append(str(e.get("summary") or ""))
        haystack = " ".join(_words(" ".join(text_parts)))
        score = sum(t in haystack for t in terms)
        if terms and not score:
            continue
        hits.append((score, int(filtered.get("updated_at") or 0), str(filtered.get("id") or ""), filtered))

    hits.sort(key=lambda h: (-h[0], -h[1], h[2]))
    return [item for _, _, _, item in hits[:max(1, min(limit, 200))]]


def _filter_lessons_payload(
    agg: dict[str, Any],
    *,
    wanted_set: set[str],
    terms: list[str],
) -> dict[str, Any]:
    if not wanted_set and not terms:
        return agg

    def _matches_node(nid: str, label: str) -> bool:
        if wanted_set and nid not in wanted_set:
            return False
        if terms:
            hay = " ".join(_words(f"{nid} {label}"))
            return any(t in hay for t in terms)
        return True

    labels = {
        nid: lbl for nid, lbl in (agg.get("labels") or {}).items()
        if _matches_node(nid, lbl)
    }
    kept_nodes = set(labels)
    out = dict(agg)
    out["labels"] = labels
    for key in ("preferred", "tentative", "contested"):
        out[key] = [e for e in (agg.get(key) or []) if e.get("node") in kept_nodes]
    out["dead_ends"] = [
        d for d in (agg.get("dead_ends") or [])
        if (not wanted_set or (set(d.get("nodes") or ()) & wanted_set))
        and (not terms or any(t in " ".join(_words(str(d.get("question") or ""))) for t in terms))
    ]
    out["corrections"] = [
        c for c in (agg.get("corrections") or [])
        if not terms or any(t in " ".join(_words(f"{c.get('question', '')} {c.get('correction', '')}")) for t in terms)
    ]
    out["evidence"] = {nid: ev for nid, ev in (agg.get("evidence") or {}).items() if nid in kept_nodes}
    return out


def recall(conn: sqlite3.Connection, *, query: str | None = None, node_id: str | None = None,
           node_ids: Iterable[str] | None = None, limit: int = 20,
           now: datetime | None = None, allows: Callable[[str], bool] | None = None,
           include_history: bool = False,
           scope: str | None = None,
           data_dir: Path | None = None,
           project_id: str | None = None,
           source: SourcePolicy | None = None,
           include_private: bool = False,
           as_of: int | float | datetime | str | None = None,
           known_at: int | float | datetime | str | None = None,
           filters: Sequence[Sequence[DateFilter | Mapping[str, Any]]] | None = None,
           list_all: bool = False) -> dict:
    """Ký ức theo node, từ khoá và hai trục thời gian nửa mở `[valid_at, invalid_at)` × `[known_at, expired_at)`.

    Hỗ trợ `scope`: `None`/`"memory"`, `"investigation"`, `"annotations"` (chỉ `shared=1`), `"lessons"`, `"all"`.
    Mặc định khi không truyền `as_of`/`known_at` chỉ trả bản `hieu_luc` + `can_ra_lai`; `include_history=True` trả cả lịch sử.
    `allows`/`source` (cho AI): node/tệp bị loại thì báo `protected_source`; lọc mọi mục có nguồn bị loại."""
    if scope not in _RECALL_SCOPES:
        raise ValueError(f"scope không hợp lệ: {scope!r}")

    wanted_nodes = [n for n in (node_ids or ()) if n]
    if node_id and node_id not in wanted_nodes:
        wanted_nodes.insert(0, node_id)

    effective_allows = _combine_allows(conn, allows, source)

    if effective_allows:
        for nid in wanted_nodes:
            if not effective_allows(nid):
                raise protected_source()

    wanted_set = set(wanted_nodes)
    has_mem_filter = bool((query and query.strip()) or wanted_nodes)
    has_temporal = as_of is not None or known_at is not None or bool(filters)
    if scope is None and not (has_mem_filter or has_temporal or include_history or list_all):
        raise ValueError("Cần query hoặc node_id")

    clamped_limit = max(1, min(limit, 200))
    memories: list[dict] = []
    alive: dict[str, str] = {}
    if scope in (None, "memory") or (scope == "all" and (has_mem_filter or has_temporal or include_history or list_all)):
        terms = _words(query or "")
        hits: list[tuple[int, dict]] = []
        bt_sql, bt_params = build_bitemporal_clauses(
            as_of=as_of,
            known_at=known_at,
            include_history=include_history,
        )
        dnf_sql, dnf_params = build_dnf_sql(filters)
        clauses = [c for c in (bt_sql, dnf_sql) if c]
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        sql_params = {**bt_params, **dnf_params}
        extra_col = ", valid_at" if _ky_uc_has_valid_at(conn) else ""
        for row in conn.execute(
            "SELECT id, loai, noi_dung, node_ids_json, ket_qua, tao_luc, nguon,"
            f" valid_from_commit, invalid_at, expired_at, superseded_by, trang_thai{extra_col}"
            f" FROM ky_uc{where} ORDER BY tao_luc DESC, id DESC",
            sql_params,
        ):
            nodes = json.loads(row["node_ids_json"])
            if (wanted_set and not (wanted_set & set(nodes))) or (
                effective_allows and not all(effective_allows(n) for n in nodes)
            ):
                continue
            item = _row_to_item(row)
            haystack = " ".join(
                _words(" ".join(str(v) for v in (item["text"], item.get("answer"), item.get("correction"), *nodes) if v))
            )
            score = sum(t in haystack for t in terms)
            if terms and not score:
                continue
            hits.append((score, item))
        hits.sort(key=lambda h: -h[0])  # sort ổn định: cùng điểm thì giữ thứ tự mới trước
        memories = [item for _, item in hits[:clamped_limit]]
        alive = _existing(conn, sorted({n for m in memories for n in m["node_ids"]} | wanted_set))
        for m in memories:
            m["missing_node_ids"] = [n for n in m["node_ids"] if n not in alive]
    elif wanted_set:
        alive = _existing(conn, sorted(wanted_set))

    out: dict = {"memories": memories}
    if node_id:
        out.update(
            node_id=node_id,
            node_exists=node_id in alive,
            lesson=_lesson_of(lessons(conn, now, effective_allows), node_id),
        )

    if scope is not None:
        out["scope"] = scope

    total_extra = 0
    if scope in ("investigation", "all"):
        investigations = _recall_investigations(
            conn,
            data_dir=data_dir,
            project_id=project_id,
            query=query,
            wanted_set=wanted_set,
            limit=clamped_limit,
            source=source,
            allows=effective_allows,
            include_private=include_private,
        )
        out["investigations"] = investigations
        total_extra += len(investigations)

    if scope in ("annotations", "all"):
        annotations = recall_annotations(
            conn,
            data_dir=data_dir,
            project_id=project_id,
            query=query,
            wanted_nodes=wanted_set,
            limit=clamped_limit,
            source=source,
            allows=effective_allows,
        )
        out["annotations"] = annotations
        total_extra += len(annotations)

    if scope in ("lessons", "all"):
        raw_lessons = lessons(conn, now=now, allows=effective_allows, source=source)
        filtered_lessons = _filter_lessons_payload(raw_lessons, wanted_set=wanted_set, terms=_words(query or ""))
        out["lessons"] = filtered_lessons
        total_extra += len(filtered_lessons.get("preferred") or []) + len(filtered_lessons.get("tentative") or []) + len(filtered_lessons.get("contested") or [])

    if scope in ("investigation", "annotations", "lessons"):
        out["total"] = total_extra
    elif scope == "all":
        out["total"] = total_extra + len(memories)

    return out
