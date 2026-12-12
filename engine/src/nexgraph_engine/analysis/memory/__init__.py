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
from collections.abc import Callable, Iterable, Iterator
from contextlib import closing, contextmanager
from datetime import UTC, datetime
from pathlib import Path

from nexgraph_engine.adapters.graphify.serve import aggregate_lessons

from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.subprocesses import run_captured, safe_git_cmd, safe_git_env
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


def _row_to_item(row: sqlite3.Row, alive: dict[str, str] | None = None) -> dict:
    cols = set(row.keys())
    nodes = json.loads(row["node_ids_json"])
    status = row["trang_thai"] if "trang_thai" in cols and row["trang_thai"] else "hieu_luc"
    item: dict = {
        "id": row["id"],
        "kind": row["loai"],
        "text": row["noi_dung"],
        "node_ids": nodes,
        "outcome": row["ket_qua"],
        "created_at": row["tao_luc"],
        "source": row["nguon"],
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
             supersedes_id: int | None = None) -> dict:
    """Thêm Lesson/Decision/Incident/Owner (hỗ trợ hai trục thời gian W2.1).
    Trùng bản đang hiệu lực (cùng loại, chữ chuẩn hoá, tập node) và không có `supersedes_id` thì trả bản cũ.
    `allows` (cho AI/MCP): từ chối bằng `protected_source` nếu bất kỳ nút nào thuộc nguồn bị loại khỏi AI."""
    if kind not in KINDS:
        raise ValueError(f"kind phải là một trong {', '.join(KINDS)}")
    if source not in SOURCES:
        raise ValueError(f"Nguồn không hợp lệ: {source}")
    text, nodes = _text(text), _nodes(conn, node_ids, allows=allows)
    ts = _now(now)
    commit = _normalize_commit(valid_from_commit) or _git_head(root)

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
        for row in conn.execute(
            "SELECT id, noi_dung, node_ids_json, valid_from_commit, trang_thai, superseded_by"
            " FROM ky_uc WHERE loai = ? AND trang_thai <> 'het_hieu_luc'",
            (kind,),
        ):
            if normalize(row["noi_dung"]) == key and sorted(json.loads(row["node_ids_json"])) == nodes:
                return {
                    "id": row["id"],
                    "created": False,
                    "node_ids": nodes,
                    "valid_from_commit": row["valid_from_commit"],
                    "trang_thai": row["trang_thai"],
                    "superseded_by": row["superseded_by"],
                }

    cur = conn.execute(
        "INSERT INTO ky_uc (loai, noi_dung, node_ids_json, tao_luc, nguon, valid_from_commit, trang_thai)"
        " VALUES (?, ?, ?, ?, ?, ?, 'hieu_luc')",
        (kind, text, json.dumps(nodes, ensure_ascii=False), ts, source, commit),
    )
    new_id = cur.lastrowid
    if supersedes_id is not None and new_id is not None:
        conn.execute(
            "UPDATE ky_uc SET trang_thai = 'het_hieu_luc',"
            " invalid_at = COALESCE(invalid_at, ?), expired_at = COALESCE(expired_at, ?),"
            " superseded_by = ? WHERE id = ?",
            (ts, ts, new_id, supersedes_id),
        )
    return {
        "id": new_id,
        "created": True,
        "node_ids": nodes,
        "valid_from_commit": commit,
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
    now: datetime | None = None,
    allows: Callable[[str], bool] | None = None,
) -> dict:
    """Cập nhật nội dung hoặc xác nhận lại trạng thái hiệu lực của một ký ức (`PATCH /memory/{id}`)."""
    row = conn.execute(
        "SELECT id, loai, noi_dung, node_ids_json, ket_qua, tao_luc, nguon,"
        " valid_from_commit, invalid_at, expired_at, superseded_by, trang_thai"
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

    conn.execute(
        "UPDATE ky_uc SET noi_dung = ?, trang_thai = ?, valid_from_commit = ?, invalid_at = ?, expired_at = ?"
        " WHERE id = ?",
        (new_text, new_status, new_commit, new_invalid, new_expired, memory_id),
    )
    updated = conn.execute(
        "SELECT id, loai, noi_dung, node_ids_json, ket_qua, tao_luc, nguon,"
        " valid_from_commit, invalid_at, expired_at, superseded_by, trang_thai"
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


def lessons(conn: sqlite3.Connection, now: datetime | None = None, allows: Callable[[str], bool] | None = None) -> dict:
    """Bài học từ mọi đánh giá, tất định với `now` cho trước. Node không còn trong graph bị bỏ (như vendor).
    `allows` (cho AI): bỏ cả đánh giá nào có node bị loại khỏi ngữ cảnh AI, để câu hỏi/cách sửa không lộ."""
    docs = []
    for ket_qua, noi_dung, nodes, ts in conn.execute(
            "SELECT ket_qua, noi_dung, node_ids_json, tao_luc FROM ky_uc WHERE loai = 'danh_gia' ORDER BY tao_luc, id"):
        if allows and not all(allows(n) for n in json.loads(nodes)):
            continue
        body = _rating_body(noi_dung)
        docs.append({"date": datetime.fromtimestamp(ts, UTC).isoformat(), "outcome": OUTCOMES[ket_qua],
                     "question": str(body.get("question", "")), "correction": str(body.get("correction") or ""),
                     "source_nodes": json.loads(nodes)})
    labels = _existing(conn, sorted({n for d in docs for n in d["source_nodes"]}))
    agg = aggregate_lessons(docs, now=now, known_nodes=set(labels))
    agg.pop("_node_provenance", None)
    agg.pop("by_community", None)  # shortcut: chưa nhóm theo cộng đồng, thêm khi giao diện cần
    return {**agg, "labels": labels}


def _lesson_of(agg: dict, node_id: str) -> dict | None:
    for status in ("preferred", "tentative", "contested"):
        for entry in agg[status]:
            if entry["node"] == node_id:
                return {"status": status, **entry}
    return None


def recall(conn: sqlite3.Connection, *, query: str | None = None, node_id: str | None = None,
           node_ids: Iterable[str] | None = None, limit: int = 20,
           now: datetime | None = None, allows: Callable[[str], bool] | None = None,
           include_history: bool = False) -> dict:
    """Ký ức theo node và/hoặc theo từ khoá, mới trước. Node đã mất khỏi graph vẫn giữ, báo ở `missing_node_ids`.
    Mặc định chỉ trả bản `hieu_luc` + `can_ra_lai`; `include_history=True` trả cả chuỗi `het_hieu_luc`.
    `allows` (cho AI): node bị loại thì báo protected_source; bỏ mọi ký ức có node bị loại."""
    wanted_nodes = [n for n in (node_ids or ()) if n]
    if node_id and node_id not in wanted_nodes:
        wanted_nodes.insert(0, node_id)
    if not (query and query.strip()) and not wanted_nodes:
        raise ValueError("Cần query hoặc node_id")
    if allows:
        for nid in wanted_nodes:
            if not allows(nid):
                raise protected_source()
    wanted_set = set(wanted_nodes)
    terms = _words(query or "")
    hits: list[tuple[int, dict]] = []
    where = "" if include_history else " WHERE trang_thai <> 'het_hieu_luc'"
    for row in conn.execute(
        "SELECT id, loai, noi_dung, node_ids_json, ket_qua, tao_luc, nguon,"
        " valid_from_commit, invalid_at, expired_at, superseded_by, trang_thai"
        f" FROM ky_uc{where} ORDER BY tao_luc DESC, id DESC"
    ):
        nodes = json.loads(row["node_ids_json"])
        if (wanted_set and not (wanted_set & set(nodes))) or (allows and not all(allows(n) for n in nodes)):
            continue
        item = _row_to_item(row)
        haystack = " ".join(_words(" ".join(str(v) for v in (item["text"], item.get("answer"), item.get("correction"), *nodes) if v)))
        score = sum(t in haystack for t in terms)
        if terms and not score:
            continue
        hits.append((score, item))
    hits.sort(key=lambda h: -h[0])  # sort ổn định: cùng điểm thì giữ thứ tự mới trước
    memories = [item for _, item in hits[:max(1, min(limit, 200))]]
    alive = _existing(conn, sorted({n for m in memories for n in m["node_ids"]} | wanted_set))
    for m in memories:
        m["missing_node_ids"] = [n for n in m["node_ids"] if n not in alive]
    out: dict = {"memories": memories}
    if node_id:
        out.update(node_id=node_id, node_exists=node_id in alive, lesson=_lesson_of(lessons(conn, now, allows), node_id))
    return out
