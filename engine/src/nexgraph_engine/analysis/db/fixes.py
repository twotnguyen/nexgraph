"""Gợi ý cách sửa một dòng cho các chẩn đoán lược đồ (`DbDiagnostic.fix`).

Đoạn gợi ý chỉ để người dùng **sao chép**, NexGraph không chạy nó. Tên bảng và cột lấy từ mã nguồn nên là dữ liệu không tin cậy:
tên có ký tự điều khiển (xuống dòng...) hoặc không viết được an toàn ở cú pháp đích thì không sinh gợi ý.
"""
from __future__ import annotations

import re
from typing import Any

from nexgraph_engine.storage.store.db_store import DbTableRecord

_PLAIN_SQL_IDENT_RE = re.compile(r"[a-z_][a-z0-9_]*")
_PRISMA_IDENT_RE = re.compile(r"[A-Za-z][A-Za-z0-9_]*")
_PRISMA_MIGRATION_RE = re.compile(r"(^|/)prisma/(.*/)?migrations/")


def _dialect(table: DbTableRecord) -> str | None:
    """'prisma' khi bảng do Prisma quản lý (kể cả khi đọc từ migration Prisma sinh ra: không nên sửa migration đã chạy)."""
    if table.source == "prisma" or _PRISMA_MIGRATION_RE.search((table.file or "").replace("\\", "/")):
        return "prisma"
    if table.source in ("sql", "postgres", "sqlite"):
        return table.source
    return None


def _sql_ident(name: str) -> str | None:
    if not name or any(ord(ch) < 32 or ord(ch) == 127 for ch in name):
        return None
    if _PLAIN_SQL_IDENT_RE.fullmatch(name):
        return name
    return '"' + name.replace('"', '""') + '"'


def _sql_table(table: DbTableRecord) -> str | None:
    name = _sql_ident(table.name)
    if name is None or table.source == "sqlite":
        return name
    schema = _sql_ident(table.schema)
    return f"{schema}.{name}" if schema else None


def missing_fk_index_fix(table: DbTableRecord, column: str) -> dict[str, Any] | None:
    dialect = _dialect(table)
    if dialect == "prisma":
        return {"kind": "prisma", "snippet": f"@@index([{column}])"} if _PRISMA_IDENT_RE.fullmatch(column) else None
    if dialect is None:
        return None
    target, col = _sql_table(table), _sql_ident(column)
    index = _sql_ident(f"idx_{table.name}_{column}")
    if target is None or col is None or index is None:
        return None
    return {"kind": "sql", "snippet": f"CREATE INDEX {index} ON {target} ({col});"}


def missing_primary_key_fix(table: DbTableRecord) -> dict[str, Any] | None:
    dialect = _dialect(table)
    has_id = next((c.name for c in table.columns if c.name.lower() == "id"), None)
    if dialect == "prisma":
        snippet = "@id  // thêm vào trường id đang có" if has_id else "id String @id @default(cuid())"
        return {"kind": "prisma", "snippet": snippet}
    # SQLite không thêm được khoá chính bằng ALTER TABLE; nguồn ORM thì không biết cú pháp đích.
    if dialect not in ("sql", "postgres"):
        return None
    target = _sql_table(table)
    if target is None:
        return None
    if has_id:
        return {"kind": "sql", "snippet": f"ALTER TABLE {target} ADD PRIMARY KEY ({_sql_ident(has_id)});"}
    return {"kind": "sql", "snippet": f"ALTER TABLE {target} ADD COLUMN id BIGSERIAL PRIMARY KEY;"}
