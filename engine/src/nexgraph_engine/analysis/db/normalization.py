"""Gợi ý chuẩn hoá (1NF, 2NF, 3NF) cho chẩn đoán Schema: mức `info`, chỉ để học và rà soát thiết kế.

Bốn luật, đều là heuristic trên tên và kiểu cột (không có dữ liệu thật để kiểm), nên chỉ ở mức `info` và nói rõ "dấu hiệu":

- `repeating_columns` (1NF): nhiều cột cùng tên gốc kèm số thứ tự (`phone1`, `phone2`), dấu hiệu nhóm lặp.
- `non_atomic_column` (1NF): cột kiểu JSON, mảng hay tập (`jsonb`, `text[]`, `simple-array`, `SET(...)`), dấu hiệu giá trị chứa nhiều phần tử.
- `partial_dependency` (2NF) và `transitive_dependency` (3NF): bảng chép lại thuộc tính của bảng mà nó trỏ tới bằng khoá ngoại
  (`orders.customer_name` khi có `orders.customer_id` -> `customers` và `customers.name`). Phụ thuộc hàm không đọc được từ lược đồ,
  nên luật chỉ báo khi có **đủ hai bằng chứng**: tên cột bắt đầu bằng gốc của khoá ngoại (`customer_`) **và** phần còn lại trùng tên
  một cột của bảng đích. Khoá ngoại nằm trong khoá chính ghép thì là phụ thuộc riêng phần (2NF), còn lại là bắc cầu (3NF).
  Không báo khi chỉ giống tên mà không có khoá ngoại, cũng không bàn tới bảng tính toán, ảnh chụp hay bảng lịch sử có chủ đích:
  lời giải thích nói thẳng đây có thể là bản sao chụp cố ý (giá tại thời điểm đặt hàng).

Bảng nằm trong schema do nền tảng quản lý (`auth`, `storage` của Supabase, `information_schema`...) bị bỏ qua: người dùng không sửa được cấu trúc đó.

Các luật này là bài học thiết kế chứ không phải lỗi của dự án, nên **không tính vào điểm CSDL và số vấn đề của advisor**
(`NORMALIZATION_RULES` để `advisor/signals.py` loại ra).
"""
from __future__ import annotations

import re
from collections.abc import Iterable
from typing import Any

from nexgraph_engine.storage.store.db_store import DbForeignKeyRecord, DbTableRecord, table_contract_id

NORMALIZATION_RULES = frozenset({"repeating_columns", "non_atomic_column", "partial_dependency", "transitive_dependency"})

# Schema do nền tảng quản lý. Tên không thể nhầm với schema của người dùng thì bỏ qua thẳng...
_PLATFORM_SCHEMAS = frozenset({"information_schema", "pgbouncer"})
_PLATFORM_SCHEMA_PREFIXES = ("supabase_", "pgsodium", "graphql", "pg_", "_realtime", "_analytics")
# ...còn tên chung chung (`auth`, `storage`) chỉ tính khi có các bảng đặc trưng của nền tảng: (bảng bắt buộc, một trong các bảng này).
_PLATFORM_SIGNATURES: dict[str, tuple[frozenset[str], frozenset[str]]] = {
    "auth": (
        frozenset({"users"}),
        frozenset({"sessions", "refresh_tokens", "identities", "audit_log_entries", "mfa_factors", "instances"}),
    ),
    "storage": (frozenset({"buckets", "objects"}), frozenset()),
    "realtime": (frozenset({"subscription"}), frozenset()),
    "vault": (frozenset({"secrets"}), frozenset()),
}
# Cột chung (kiểm toán) không cho biết thuộc tính nào được chép lại.
_GENERIC_ATTRIBUTES = frozenset({"id", "createdat", "updatedat", "deletedat", "createdby", "updatedby"})
_FK_STEM = re.compile(r"^(?P<stem>[A-Za-z][A-Za-z0-9_]*?)(?:_id|_ID|Id|ID)$")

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


def platform_managed_schemas(tables: Iterable[DbTableRecord]) -> frozenset[str]:
    """Schema do nền tảng quản lý (Supabase, PostgreSQL) có trong lược đồ; người dùng không sửa được cấu trúc của chúng."""
    names_by_schema: dict[str, set[str]] = {}
    for table in tables:
        names_by_schema.setdefault(table.schema, set()).add(table.name.lower())
    found: set[str] = set()
    for schema, names in names_by_schema.items():
        low = schema.lower()
        if low in _PLATFORM_SCHEMAS or low.startswith(_PLATFORM_SCHEMA_PREFIXES):
            found.add(schema)
            continue
        signature = _PLATFORM_SIGNATURES.get(low)
        if signature is not None and signature[0] <= names and (not signature[1] or signature[1] & names):
            found.add(schema)
    return frozenset(found)


def _squash(name: str) -> str:
    return re.sub(r"[^a-z0-9]", "", name.lower())


def _copied_attribute(column: str, stem: str) -> str | None:
    """Phần thuộc tính của `column` nếu nó bắt đầu bằng gốc `stem` ở một ranh giới từ (`customer_name`, `customerName`), không thì None.

    Ranh giới từ loại `username` khỏi gốc `user`: đó không phải "user" + "name".
    """
    low, head = column.lower(), stem.lower()
    if low.startswith(head + "_") and len(column) > len(head) + 1:
        rest = column[len(head) + 1 :]
    elif low.startswith(head) and len(column) > len(head) and column[len(head)].isupper():
        rest = column[len(head) :]
    else:
        return None
    return _squash(rest) or None


def _duplicated_attribute_hints(
    tables: dict[str, DbTableRecord], foreign_keys: Iterable[DbForeignKeyRecord], skip_schemas: frozenset[str]
) -> list[dict[str, Any]]:
    """2NF/3NF: bảng chép lại thuộc tính của bảng đích khoá ngoại (cần cả gốc khoá ngoại ở tên cột lẫn cột trùng tên ở bảng đích)."""
    out: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for fk in foreign_keys:
        source, target = tables.get(fk.source_table), tables.get(fk.target_table)
        if source is None or target is None or source.kind != "table" or target.kind != "table" or source.schema in skip_schemas:
            continue
        if (source.full_name, fk.source_column) in seen:
            continue
        seen.add((source.full_name, fk.source_column))
        stem_match = _FK_STEM.match(fk.source_column)
        if stem_match is None:
            continue
        stem = stem_match.group("stem")
        target_columns = {
            squashed: c.name
            for c in target.columns
            if not c.is_pk and (squashed := _squash(c.name)) not in _GENERIC_ATTRIBUTES
        }
        copies: list[tuple[str, str]] = []  # (cột ở bảng nguồn, cột ở bảng đích)
        for column in source.columns:
            if column.is_pk or column.is_fk or column.name == fk.source_column:
                continue
            attribute = _copied_attribute(column.name, stem)
            if attribute is not None and attribute in target_columns:
                copies.append((column.name, target_columns[attribute]))
        if not copies:
            continue
        key_columns = [c.name for c in source.columns if c.is_pk]
        partial = len(key_columns) >= 2 and fk.source_column in key_columns
        rule = "partial_dependency" if partial else "transitive_dependency"
        listed = ", ".join(f"`{mine}` (như `{target.full_name}.{theirs}`)" for mine, theirs in copies)
        if partial:
            why = (
                f"`{fk.source_column}` là một phần của khoá chính ghép ({', '.join(f'`{k}`' for k in key_columns)}), nên các cột này chỉ phụ thuộc "
                "một phần khoá (chưa đạt dạng chuẩn 2NF)."
            )
        else:
            why = (
                f"Giá trị của chúng được suy ra từ `{target.full_name}` qua `{fk.source_column}`, tức phụ thuộc bắc cầu vào khoá chính "
                "(chưa đạt dạng chuẩn 3NF)."
            )
        out.append({
            "id": f"diag:{rule}:{source.full_name}.{fk.source_column}",
            "severity": "info",
            "rule": rule,
            "title": f"Bảng {source.full_name} có vẻ chép {len(copies)} thuộc tính của {target.full_name}",
            "detail": (
                f"Cột {listed} trùng tên với cột của bảng mà `{fk.source_column}` trỏ tới. {why} "
                "Nếu chúng là bản sao chụp có chủ đích (ví dụ giá hay tên tại thời điểm đặt hàng) thì giữ nguyên là hợp lý; nếu không, "
                "cân nhắc bỏ chúng và lấy qua khoá ngoại để một thông tin chỉ nằm ở một nơi. Đây là gợi ý theo tên cột, không phải lỗi."
            ),
            "table_id": table_contract_id(source.full_name),
            "column_name": copies[0][0],
            "file": fk.file or source.file,
            "line": fk.line or source.line_start,
        })
    return out


def normalization_hints(
    tables: Iterable[DbTableRecord], foreign_keys: Iterable[DbForeignKeyRecord] = ()
) -> list[dict[str, Any]]:
    """Chẩn đoán `info` cho các bảng thật (bỏ view và collection: tài liệu lồng nhau là thiết kế bình thường của chúng).

    Bảng trong schema do nền tảng quản lý bị bỏ qua. `foreign_keys` cần cho các luật 2NF/3NF; thiếu thì chỉ có hai luật 1NF.
    """
    tables = list(tables)
    skip = platform_managed_schemas(tables)
    out: list[dict[str, Any]] = []
    for table in tables:
        if table.kind != "table" or table.schema in skip:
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
    out.extend(_duplicated_attribute_hints({t.full_name: t for t in tables}, foreign_keys, skip))
    return out
