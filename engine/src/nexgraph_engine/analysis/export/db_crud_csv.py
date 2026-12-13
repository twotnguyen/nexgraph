"""Xuất Ma trận CRUD ra CSV (mở thẳng bằng Excel/Google Sheets để dán vào báo cáo).

Một dòng mỗi hàng của ma trận (tệp, khối hoặc hàm), mỗi bảng có dữ liệu truy cập là một cột; ô ghi các chữ cái thao tác
(`C`, `R`, `U`, `D`, `W`), để trống khi hàng không chạm bảng đó; thêm `~` sau chữ cái khi liên kết chỉ khớp theo tên
(chắc chắn thấp, cùng dấu với màn hình). Bảng không có mã nào truy cập thì không có cột, vì cột
trống toàn bộ chỉ làm loãng ma trận. Có BOM UTF-8 để Excel đọc đúng tiếng Việt.
"""
from __future__ import annotations

import csv
import io
from pathlib import Path
from typing import Any, Literal

from nexgraph_engine.analysis.db.crud_matrix import WEAK_SCORE
from nexgraph_engine.analysis.export.db_html import _slugify

_HEAD: dict[str, dict[str, str]] = {
    "vi": {"row": "Hàng", "file": "Tệp", "block": "Khối kiến trúc"},
    "en": {"row": "Row", "file": "File", "block": "Architecture block"},
}


def _cell_text(cell: dict[str, Any] | None) -> str:
    if cell is None:
        return ""
    # Cùng dấu `~` với màn hình: ô chỉ khớp theo tên không được xuất ra như thể đã chắc chắn.
    weak = cell.get("score", 1.0) < WEAK_SCORE
    return "".join(cell["ops"]) + ("~" if weak else "")


def _safe(text: str) -> str:
    """Chặn "CSV injection": ô bắt đầu bằng `=`, `+`, `-`, `@` hoặc tab bị Excel coi là công thức."""
    return "'" + text if text[:1] in ("=", "+", "-", "@", "\t", "\r") else text


def render_crud_csv(matrix: dict[str, Any], *, lang: Literal["vi", "en"] = "vi") -> str:
    head = _HEAD[lang]
    tables = [t for t in matrix["tables"] if t.get("covered")]
    out = io.StringIO()
    writer = csv.writer(out, lineterminator="\r\n")
    writer.writerow([head["row"], head["file"], head["block"], *(_safe(t["full_name"]) for t in tables)])
    for row in matrix["rows"]:
        writer.writerow(
            [
                _safe(row["label"]),
                _safe(row["file"] or ""),
                _safe(row["block"] or ""),
                *(_cell_text(row["cells"].get(t["id"])) for t in tables),
            ]
        )
    return "﻿" + out.getvalue()


def export_crud_csv(
    matrix: dict[str, Any],
    project_name: str,
    *,
    out_dir: Path | None = None,
    lang: Literal["vi", "en"] = "vi",
) -> dict[str, Any]:
    """Cùng hình dạng kết quả với `export_db_schema` để giao diện dùng chung một luồng thông báo."""
    content = render_crud_csv(matrix, lang=lang)
    written: list[str] = []
    if out_dir is not None:
        out_path = Path(out_dir) / f"{_slugify(project_name)}-crud-matrix.csv"
        # `newline=""`: giữ nguyên CRLF do `csv` sinh, không để Python đổi thêm lần nữa trên Windows.
        with out_path.open("w", encoding="utf-8", newline="") as fh:
            fh.write(content)
        written.append(str(out_path))
    return {
        "path": written[0] if written else "",
        "format": "csv",
        "theme": "light",
        "bytes": len(content.encode("utf-8")),
        "tables": sum(1 for t in matrix["tables"] if t.get("covered")),
        "files": written,
        "content": content,
    }
