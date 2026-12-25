"""H06: Ghi chú neo dòng bền vững (`ghi_chu_neo` trong `app.db` v8), rebind theo `content_digest` và truy hồi an toàn."""
from __future__ import annotations

import hashlib
import re
import sqlite3
import unicodedata
from collections.abc import Callable
from contextlib import closing
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.policy import SourcePolicy, safe_project_path
from nexgraph_engine.core.schema.db import open_app_db
from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore

MAX_LINE_PREVIEW = 200


def line_content_digest(line_text: str) -> str:
    """Băm SHA-256 chuẩn hoá khoảng trắng hai đầu dòng để neo sống qua đổi dòng/rebuild."""
    return hashlib.sha256(line_text.strip().encode("utf-8")).hexdigest()


def _raw_line_digest(line_text: str) -> str:
    return hashlib.sha256(line_text.encode("utf-8")).hexdigest()


def _words(text: str) -> list[str]:
    return re.findall(r"\w+", unicodedata.normalize("NFKC", text).casefold())


def _read_project_lines(root: Path | None, rel_path: str) -> list[str] | None:
    if root is None:
        return None
    safe = safe_project_path(Path(root), rel_path)
    if safe is None or safe.is_symlink() or not safe.is_file():
        return None
    try:
        return safe.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return None


def _node_at_line(graph_conn: sqlite3.Connection | None, rel_path: str, line: int) -> str | None:
    if graph_conn is None:
        return None
    rows = graph_conn.execute(
        "SELECT n.id_nut, n.loai_nut, n.dong_bat_dau, n.dong_ket_thuc"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.duong_dan_tuong_doi = ?",
        (rel_path,),
    ).fetchall()
    best_symbol: tuple[int, str] | None = None
    file_node_id: str | None = None
    for r in rows:
        nid = str(r[0])
        kind = str(r[1])
        start = r[2]
        end = r[3]
        if kind == "file":
            file_node_id = nid
            continue
        if start is None:
            continue
        eff_end = int(end) if end is not None else int(start)
        if int(start) <= line <= eff_end:
            span = eff_end - int(start)
            if best_symbol is None or span < best_symbol[0]:
                best_symbol = (span, nid)
    if best_symbol is not None:
        return best_symbol[1]
    return file_node_id


def compute_line_digest_for_file(root: Path | None, rel_path: str, line: int) -> str | None:
    lines = _read_project_lines(root, rel_path)
    if lines is None or line < 1 or line > len(lines):
        return None
    return line_content_digest(lines[line - 1])


def rebind_annotations(
    app_conn: sqlite3.Connection,
    graph_conn: sqlite3.Connection | None,
    project_id: str,
    root: Path | None,
    *,
    rel_path: str | None = None,
    annotation_id: str | None = None,
) -> dict[str, Any]:
    """Đối chiếu lại ghi chú neo sau khi rebuild `graph.db` hoặc sửa mã nguồn.

    - Khớp đúng 1 dòng (`bound`): cập nhật `line` + `node_id` mới.
    - Khớp >= 2 dòng (`ambiguous`): giữ nguyên `line`/`node_id` cũ, trả `candidates` để người dùng chọn (không tự đoán).
    - Không khớp dòng nào hoặc mất tệp (`unbound`): giữ nguyên `line`/`node_id` cũ, `candidates = []`.
    """
    prefs = AppPrefsStore(app_conn)
    if annotation_id is not None:
        one = prefs.get_annotation(project_id, annotation_id)
        items = [one] if one is not None else []
    else:
        items = prefs.list_annotations(project_id, rel_path=rel_path)

    lines_cache: dict[str, list[str] | None] = {}
    out: list[dict[str, Any]] = []
    updated_count = 0

    for item in items:
        rp = item["rel_path"]
        if rp not in lines_cache:
            lines_cache[rp] = _read_project_lines(root, rp)
        lines = lines_cache[rp]
        digest = item["content_digest"]

        candidates: list[dict[str, Any]] = []
        if lines is not None:
            for idx, raw_line in enumerate(lines, start=1):
                if line_content_digest(raw_line) == digest or _raw_line_digest(raw_line) == digest:
                    candidates.append({
                        "line": idx,
                        "node_id": _node_at_line(graph_conn, rp, idx),
                        "preview": raw_line.strip()[:MAX_LINE_PREVIEW],
                    })

        if len(candidates) == 1:
            cand = candidates[0]
            new_line = int(cand["line"])
            new_node = cand["node_id"]
            new_status = "bound"
        elif len(candidates) > 1:
            new_line = int(item["line"])
            new_node = item["node_id"]
            new_status = "ambiguous"
        else:
            new_line = int(item["line"])
            new_node = item["node_id"]
            new_status = "unbound"

        changed = (
            new_line != item["line"]
            or new_node != item["node_id"]
            or new_status != item["rebind_status"]
        )
        if changed:
            saved = prefs.update_annotation_rebind(
                project_id,
                item["id"],
                line=new_line,
                node_id=new_node,
                rebind_status=new_status,
            )
            if saved is not None:
                item = saved
                updated_count += 1
        enriched = dict(item)
        enriched["candidates"] = candidates
        out.append(enriched)

    return {"annotations": out, "updated": updated_count}


def manual_rebind_annotation(
    app_conn: sqlite3.Connection,
    graph_conn: sqlite3.Connection | None,
    project_id: str,
    root: Path | None,
    annotation_id: str,
    *,
    line: int,
    node_id: str | None = None,
) -> dict[str, Any] | None:
    """Người dùng tự chọn lại dòng đích cho ghi chú `ambiguous` hoặc `unbound`."""
    prefs = AppPrefsStore(app_conn)
    existing = prefs.get_annotation(project_id, annotation_id)
    if existing is None:
        return None
    if line < 1:
        raise ValueError("line phải >= 1")
    lines = _read_project_lines(root, existing["rel_path"])
    new_digest: str | None = None
    if lines is not None:
        if line > len(lines):
            raise ValueError(f"Dòng {line} vượt quá số dòng của {existing['rel_path']}")
        new_digest = line_content_digest(lines[line - 1])
    resolved_node = node_id if node_id is not None else _node_at_line(graph_conn, existing["rel_path"], line)
    updated = prefs.update_annotation_rebind(
        project_id,
        annotation_id,
        line=line,
        node_id=resolved_node,
        rebind_status="bound",
        content_digest=new_digest,
    )
    if updated is not None:
        updated = dict(updated)
        updated["candidates"] = []
    return updated


def recall_annotations(
    graph_conn: sqlite3.Connection,
    *,
    data_dir: Path | None,
    project_id: str | None,
    query: str | None = None,
    wanted_nodes: set[str] | None = None,
    rel_path: str | None = None,
    limit: int = 50,
    source: SourcePolicy | None = None,
    allows: Callable[[str], bool] | None = None,
) -> list[dict[str, Any]]:
    """Truy hồi ghi chú neo cho `recall(scope='annotations')`.

    Bảo mật cứng: CHỈ trả bản `shared = 1` và luôn lọc qua `SourcePolicy` + `allows`.
    Không bao giờ trả ghi chú riêng tư (`shared = 0`) hoặc tự tạo `app.db` mới khi chưa tồn tại.
    """
    pid = project_id
    if pid is None:
        row = graph_conn.execute("SELECT ma_du_an FROM du_an LIMIT 1").fetchone()
        pid = str(row[0]) if row and row[0] else None
    if not pid or data_dir is None:
        return []
    app_db_path = Path(data_dir) / "app.db"
    if not app_db_path.is_file():
        return []

    with closing(open_app_db(app_db_path, read_only=True)) as app_conn:
        items = AppPrefsStore(app_conn).list_annotations(pid, rel_path=rel_path, shared_only=True)

    wanted = wanted_nodes or set()
    wanted_files: set[str] = set()
    if wanted:
        for r in graph_conn.execute(
            "SELECT DISTINCT t.duong_dan_tuong_doi FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE n.id_nut IN (" + ",".join("?" for _ in wanted) + ")",
            tuple(sorted(wanted)),
        ):
            if r[0]:
                wanted_files.add(str(r[0]))

    terms = _words(query or "")
    hits: list[tuple[int, int, str, dict[str, Any]]] = []
    for item in items:
        if not item.get("shared", False):
            continue
        rp = str(item["rel_path"])
        if source is not None and not source.allows(rp):
            continue
        nid = item.get("node_id")
        if nid and allows is not None and not allows(str(nid)):
            continue
        if wanted and not ((nid and nid in wanted) or rp in wanted_files):
            continue
        haystack = " ".join(_words(f"{item['body']} {rp} {nid or ''}"))
        score = sum(t in haystack for t in terms)
        if terms and not score:
            continue
        hits.append((score, int(item.get("updated_at") or 0), str(item["id"]), item))

    hits.sort(key=lambda h: (-h[0], -h[1], h[2]))
    clamped = max(1, min(limit, 200))
    return [it for _, _, _, it in hits[:clamped]]
