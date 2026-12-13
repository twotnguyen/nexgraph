"""Gợi ý chuẩn hoá (dạng chuẩn 1NF) cho chẩn đoán Schema: mức `info`, chỉ để học và rà soát thiết kế.

Hai luật, đều là heuristic trên tên và kiểu cột (không có dữ liệu thật để kiểm), nên chỉ ở mức `info` và nói rõ "dấu hiệu":

- `repeating_columns`: nhiều cột cùng tên gốc kèm số thứ tự (`phone1`, `phone2`), dấu hiệu nhóm lặp.
- `non_atomic_column`: cột kiểu JSON, mảng hay tập (`jsonb`, `text[]`, `simple-array`, `SET(...)`), dấu hiệu giá trị chứa nhiều phần tử.

Hai luật này là bài học thiết kế chứ không phải lỗi của dự án, nên **không tính vào điểm CSDL và số vấn đề của advisor**
(`NORMALIZATION_RULES` để `advisor/signals.py` loại ra).
"""
from __future__ import annotations

import re
from collections.abc import Iterable
from typing import Any

from nexgraph_engine.storage.store.db_store import DbTableRecord, table_contract_id

NORMALIZATION_RULES = frozenset({"repeating_columns", "non_atomic_column"})

# Tên gốc (chữ, có thể có `_` ở giữa, dài từ 3 ký tự) + số 1-2 chữ số, có thể ngăn bằng `_`. `sha256`, `utf8mb4` không khớp:
# số quá dài hoặc không đứng cuối.
_NUMBERED = re.compile(r"^([A-Za-z][A-Za-z_]{1,}[A-Za-z])_?(\d{1,2})$")
_NON_ATOMIC_TYPE = re.compile(r"\b(?:json|jsonb|simple-json|simple-array|hstore|array|set)\b|\[\]", re.IGNORECASE)


def _repeating_groups(table: DbTableRecord) -> list[tuple[str, list[str]]]:
    """Nhóm cột cùng tên gốc, có ít nhất hai số thứ tự khác nhau; trả (tên gốc, các cột theo thứ tự số)."""
    groups: dict[str, dict[int, str]] = {}
    for column in table.columns:
        match = _NUMBERED.match(column.name)
        if match is None:
            continue
        base = match.group(1).lower()
        groups.setdefault(base, {}).setdefault(int(match.group(2)), column.name)
    out: list[tuple[str, list[str]]] = []
    for base, by_number in groups.items():
        if len(by_number) >= 2:
            out.append((base, [by_number[n] for n in sorted(by_number)]))
    return sorted(out)


def _non_atomic_columns(table: DbTableRecord) -> list[tuple[str, str]]:
    return [(c.name, c.data_type) for c in table.columns if _NON_ATOMIC_TYPE.search(c.data_type or "")]


def normalization_hints(tables: Iterable[DbTableRecord]) -> list[dict[str, Any]]:
    """Chẩn đoán `info` cho các bảng thật (bỏ view và collection: tài liệu lồng nhau là thiết kế bình thường của chúng)."""
    out: list[dict[str, Any]] = []
    for table in tables:
        if table.kind != "table":
            continue
        table_id = table_contract_id(table.full_name)
        for base, names in _repeating_groups(table):
            listed = ", ".join(f"`{name}`" for name in names)
            out.append({
                "id": f"diag:repeating_columns:{table.full_name}.{base}",
                "severity": "info",
                "rule": "repeating_columns",
                "title": f"Bảng {table.full_name} có nhóm cột lặp «{base}»",
                "detail": (
                    f"Các cột {listed} cùng tên gốc `{base}` và chỉ khác số thứ tự: dấu hiệu nhóm lặp (chưa đạt dạng chuẩn 1NF). "
                    "Nếu số phần tử có thể tăng, cân nhắc tách thành bảng riêng nối 1-N. Đây là gợi ý theo tên cột, không phải lỗi."
                ),
                "table_id": table_id,
                "column_name": names[0],
                "file": table.file,
                "line": table.line_start,
            })
        flagged = _non_atomic_columns(table)
        if flagged:
            listed = ", ".join(f"`{name}` ({dtype})" for name, dtype in flagged)
            out.append({
                "id": f"diag:non_atomic_column:{table.full_name}",
                "severity": "info",
                "rule": "non_atomic_column",
                "title": f"Bảng {table.full_name} có {len(flagged)} cột chứa nhiều giá trị (JSON hoặc mảng)",
                "detail": (
                    f"Cột {listed} có thể chứa nhiều phần tử trong một ô (chưa đạt dạng chuẩn 1NF). "
                    "Dữ liệu cần lọc, nối hoặc ràng buộc theo từng phần tử thường nên tách thành bảng riêng; dữ liệu chỉ lưu và đọc nguyên khối thì "
                    "giữ nguyên cũng hợp lý. Đây là gợi ý theo kiểu cột, không phải lỗi."
                ),
                "table_id": table_id,
                "column_name": flagged[0][0],
                "file": table.file,
                "line": table.line_start,
            })
    return out
