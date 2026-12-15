"""Ma trận CRUD: hàm/lớp/tệp nào đọc hay ghi bảng nào, với chữ cái C/R/U/D và dòng bằng chứng.

Nguồn là các cạnh `REFERENCES` do `indexing/db/code_links.py` tạo (`reads_table` / `writes_table`). Engine chỉ lưu "đọc" hay
"ghi", nên chữ cái C/U/D được tính **lúc truy vấn** từ chính dòng bằng chứng, bằng đúng bảng tên thao tác của bộ quét
(`classify_write_ops`): không đổi schema SQLite v9 và không thêm công cụ MCP.

Quy ước:
- Ô "đọc" là `R`. Ô "ghi" là `C`/`U`/`D` khi dòng mã nói rõ thao tác; không nhận ra thì ghi `W` (ghi chung) thay vì đoán.
- Ma trận phản ánh đúng mã, không đoán ý định: xoá mềm bằng `updateMany` là `U`, không phải `D`.
- Cạnh `migrates_table` (DDL) và `orm_model` (khai báo model) không phải thao tác dữ liệu nên không vào ma trận.
- Mã kiểm thử bị bỏ qua (chỉ đếm ở `stats.test_refs_skipped`): ma trận nói về mã chạy thật.
- Tệp bị `SourcePolicy` chặn không vào hàng nào; bảng bị chặn không vào cột nào (lọc ngay từ `_filter_snapshot`).
- Đọc tệp để lấy dòng bằng chứng đi qua `read_contained_text` (chặn symlink và đường dẫn ra ngoài gốc dự án).
- Hàng có thể gộp theo `function` (từng hàm/lớp), `file` (mặc định, như bài tập CRUD matrix kinh điển) hoặc `block` (khối kiến trúc);
  gộp bằng cách hợp các thao tác của mọi hàm trong nhóm. Chỉ có một chỗ gộp này (dùng chung cho giao diện và xuất CSV).
"""
from __future__ import annotations

import re
from collections.abc import Callable
from pathlib import Path
from typing import Any, Literal

from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text
from nexgraph_engine.indexing.db.code_links import classify_write_ops_for_table
from nexgraph_engine.storage.store.db_store import DbStore
from nexgraph_engine.storage.store.graph_store import GraphStore

from .service import _filter_snapshot

MAX_ROWS = 3000
MAX_REFS_PER_CELL = 12
_MAX_FILE_BYTES = 1_000_000
_OP_ORDER = "CRUDW"
# Dưới ngưỡng này, liên kết chỉ khớp theo tên (không neo vào ORM/SQL) nên chắc chắn thấp: màn hình và CSV đều đánh dấu `~`.
WEAK_SCORE = 0.8
CrudGroup = Literal["file", "block", "function"]


class _LineReader:
    """Đọc từng tệp một lần; tệp không đọc được (symlink, quá lớn, đã xoá) trả `None` để ô ghi rơi về `W`."""

    def __init__(self, root: Path) -> None:
        self._root = root
        self._cache: dict[str, list[str] | None] = {}

    def line(self, rel_path: str | None, lineno: int | None) -> str | None:
        if not rel_path or not lineno or lineno < 1:
            return None
        if rel_path not in self._cache:
            try:
                _, text = read_contained_text(self._root, rel_path, max_bytes=_MAX_FILE_BYTES)
                self._cache[rel_path] = text.splitlines()
            except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
                self._cache[rel_path] = None
        lines = self._cache[rel_path]
        if lines is None or lineno > len(lines):
            return None
        line = lines[lineno - 1]
        if lineno > 1 and line.lstrip().startswith("."):
            # Chỉ nối receiver cuối dòng trước để không lấy cả thao tác khác trên dòng đó.
            receiver = re.search(r"([A-Za-z_$][\w$]*)\s*$", lines[lineno - 2])
            if receiver:
                return receiver[1] + line
        return line


def _empty(tables: list[dict[str, Any]], stats: dict[str, int], group: CrudGroup) -> dict[str, Any]:
    return {"status": "empty", "group": group, "tables": tables, "rows": [], "truncated": False, "stats": stats}


def _merge_cell(into: dict[str, Any], cell: dict[str, Any]) -> None:
    for op in cell["ops"]:
        if op not in into["ops"]:
            into["ops"].append(op)
    if cell["confidence"] != "EXTRACTED":
        into["confidence"] = cell["confidence"]
    into["score"] = min(into["score"], cell["score"])
    into["ref_count"] += cell["ref_count"]
    room = MAX_REFS_PER_CELL - len(into["refs"])
    if room > 0:
        into["refs"].extend(cell["refs"][:room])


def _group_rows(rows: list[dict[str, Any]], group: CrudGroup) -> list[dict[str, Any]]:
    """Gộp hàng cấp hàm thành hàng theo tệp hoặc khối kiến trúc (hợp thao tác, nối dòng bằng chứng)."""
    if group == "function":
        for row in rows:
            row["members"] = 1
        return sorted(rows, key=lambda r: (r["file"] or "", r["line"] or 0, r["label"], r["id"]))
    buckets: dict[str, dict[str, Any]] = {}
    for row in rows:
        if group == "file":
            key = row["file"] or ""
            head = {"id": f"file:{key}", "kind": "file", "label": key, "file": key or None, "block": row["block"]}
        else:
            key = row["block"] or ""
            head = {"id": f"block:{key}", "kind": "block", "label": key, "file": None, "block": row["block"]}
        bucket = buckets.get(head["id"])
        if bucket is None:
            bucket = buckets[head["id"]] = {**head, "line": None, "members": 0, "cells": {}}
        bucket["members"] += 1
        if bucket["block"] is None and row["block"] is not None:
            bucket["block"] = row["block"]
        for table_id, cell in row["cells"].items():
            existing = bucket["cells"].get(table_id)
            if existing is None:
                bucket["cells"][table_id] = {**cell, "ops": list(cell["ops"]), "refs": list(cell["refs"])}
            else:
                _merge_cell(existing, cell)
    return sorted(buckets.values(), key=lambda r: (r["label"] == "", r["label"], r["id"]))


def get_crud_matrix(
    store: GraphStore,
    root: Path,
    *,
    keep_file: Callable[[str], bool] | None = None,
    group: CrudGroup = "file",
) -> dict[str, Any]:
    """Trả `DbCrudMatrix`: hàng = tệp/khối/hàm truy cập dữ liệu (theo `group`), cột = bảng, ô = các thao tác kèm `tệp:dòng`."""
    snap = DbStore(store.conn).load_snapshot()
    allowed, _ = _filter_snapshot(snap, keep_file)
    by_node = {t.node_id: t for t in allowed if t.node_id}
    tables = [
        {
            "id": f"db:{t.full_name}",
            "label": t.name,
            "full_name": t.full_name,
            "schema": t.schema,
            "kind": t.kind,
            "covered": False,
        }
        for t in allowed
    ]
    stats = {
        "tables": len(tables),
        "tables_covered": 0,
        "rows": 0,
        "cells": 0,
        "reads": 0,
        "writes": 0,
        "unclassified_writes": 0,
        "test_refs_skipped": 0,
    }
    if not by_node:
        return _empty(tables, stats, group)

    edges = store.conn.execute(
        "SELECT ns.id_nut AS src, ns.loai_nut AS src_kind, ns.nhan AS label, ns.dong_bat_dau AS src_line,"
        "       ns.la_kiem_thu AS is_test, k.ten AS block, t.duong_dan_tuong_doi AS file,"
        "       nd.id_nut AS dst, c.loai_con AS subtype, c.dong_bang_chung AS line,"
        "       c.muc_tin_cay AS confidence, c.diem_tin_cay AS score"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep t ON t.ma_tep = ns.ma_tep"
        " LEFT JOIN khoi_kien_truc k ON k.ma_khoi = ns.ma_khoi"
        " WHERE c.loai_canh = 'REFERENCES' AND c.loai_con IN ('reads_table', 'writes_table')"
        " ORDER BY t.duong_dan_tuong_doi, ns.dong_bat_dau, ns.nhan, ns.id_nut, c.dong_bang_chung, nd.id_nut"
    ).fetchall()

    reader = _LineReader(root)
    rows: dict[str, dict[str, Any]] = {}
    for e in edges:
        table = by_node.get(e["dst"])
        if table is None:
            continue
        rel_file = e["file"]
        if keep_file is not None and rel_file is not None and not keep_file(rel_file):
            continue
        if bool(e["is_test"]):
            stats["test_refs_skipped"] += 1
            continue

        if e["subtype"] == "reads_table":
            ops: tuple[str, ...] = ("R",)
            stats["reads"] += 1
        else:
            ops = classify_write_ops_for_table(
                reader.line(rel_file, e["line"]) or "", table.name, edge_score=float(e["score"]),
            ) or ("W",)
            stats["writes"] += 1
            if ops == ("W",):
                stats["unclassified_writes"] += 1

        row = rows.get(e["src"])
        if row is None:
            row = rows[e["src"]] = {
                "id": e["src"],
                "kind": e["src_kind"],
                "label": e["label"],
                "file": rel_file,
                "line": e["src_line"],
                "block": e["block"],
                "cells": {},
            }
        table_id = f"db:{table.full_name}"
        cell = row["cells"].setdefault(
            table_id,
            {"ops": [], "confidence": e["confidence"], "score": float(e["score"]), "ref_count": 0, "refs": []},
        )
        for op in ops:
            if op not in cell["ops"]:
                cell["ops"].append(op)
        if e["confidence"] != "EXTRACTED":
            cell["confidence"] = e["confidence"]
        cell["score"] = min(cell["score"], float(e["score"]))
        cell["ref_count"] += 1
        if len(cell["refs"]) < MAX_REFS_PER_CELL:
            cell["refs"].append({"file": rel_file, "line": e["line"], "op": "".join(ops)})

    if not rows:
        return _empty(tables, stats, group)

    for row in rows.values():
        for cell in row["cells"].values():
            cell["ops"].sort(key=_OP_ORDER.index)
    ordered = _group_rows(list(rows.values()), group)
    truncated = len(ordered) > MAX_ROWS
    ordered = ordered[:MAX_ROWS]
    for row in ordered:
        for cell in row["cells"].values():
            cell["ops"].sort(key=_OP_ORDER.index)
            cell["score"] = round(cell["score"], 2)
    covered = {tid for r in ordered for tid in r["cells"]}
    for entry in tables:
        entry["covered"] = entry["id"] in covered
    stats["tables_covered"] = len(covered)
    stats["rows"] = len(ordered)
    stats["cells"] = sum(len(r["cells"]) for r in ordered)
    return {"status": "ready", "group": group, "tables": tables, "rows": ordered, "truncated": truncated, "stats": stats}
