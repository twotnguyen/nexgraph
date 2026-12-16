"""Mô hình trung gian (IR) cho bộ trích xuất lược đồ cơ sở dữ liệu đa nguồn."""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Literal

ReferentialAction = Literal["CASCADE", "RESTRICT", "SET NULL", "NO ACTION", "SET DEFAULT"]
DbTableKind = Literal["table", "view", "collection"]
DbSourceKind = Literal["sql", "prisma", "orm", "sqlite", "postgres"]

SOURCE_PRECEDENCE: dict[str, int] = {
    "sql": 0,
    "prisma": 1,
    "orm": 2,
    "sqlite": 3,
    "postgres": 4,
}

_ACTION_MAP: dict[str, ReferentialAction] = {
    "cascade": "CASCADE",
    "restrict": "RESTRICT",
    "protect": "RESTRICT",
    "setnull": "SET NULL",
    "set_null": "SET NULL",
    "set null": "SET NULL",
    "noaction": "NO ACTION",
    "no_action": "NO ACTION",
    "no action": "NO ACTION",
    "donothing": "NO ACTION",
    "do_nothing": "NO ACTION",
    "do nothing": "NO ACTION",
    "clientnoaction": "NO ACTION",
    "clientcascade": "CASCADE",
    "clientsetnull": "SET NULL",
    "setdefault": "SET DEFAULT",
    "set_default": "SET DEFAULT",
    "set default": "SET DEFAULT",
}


def normalize_action(raw: str | None) -> ReferentialAction:
    """Chuẩn hoá hành vi tham chiếu (`ON DELETE` / `ON UPDATE`) về 5 giá trị SQL chuẩn."""
    if not raw:
        return "NO ACTION"
    cleaned = raw.strip().strip("'\"")
    if "." in cleaned:
        cleaned = cleaned.rsplit(".", 1)[-1]
    collapsed = re.sub(r"\s+", " ", cleaned).strip().lower()
    if collapsed in _ACTION_MAP:
        return _ACTION_MAP[collapsed]
    compact = re.sub(r"[\s_-]+", "", collapsed)
    return _ACTION_MAP.get(compact, "NO ACTION")


def strip_ident(raw: str) -> str:
    """Bỏ dấu nháy định danh SQL (`\"`, `` ` ``, `[...]`)."""
    s = raw.strip()
    if len(s) >= 2 and ((s[0] == '"' and s[-1] == '"') or (s[0] == "`" and s[-1] == "`") or (s[0] == "[" and s[-1] == "]")):
        return s[1:-1].strip()
    return s


def split_schema_table(raw: str, default_schema: str = "public") -> tuple[str, str]:
    """Tách `schema.table` (bỏ nháy từng phần), trả `(schema, table)`."""
    cleaned = raw.strip()
    parts: list[str] = []
    buf: list[str] = []
    quote: str | None = None
    for ch in cleaned:
        if quote:
            buf.append(ch)
            if (quote == "[" and ch == "]") or (quote != "[" and ch == quote):
                quote = None
        elif ch in ('"', "`", "["):
            quote = ch
            buf.append(ch)
        elif ch == ".":
            parts.append(strip_ident("".join(buf)))
            buf.clear()
        else:
            buf.append(ch)
    if buf:
        parts.append(strip_ident("".join(buf)))
    parts = [p for p in parts if p]
    if len(parts) >= 2:
        return parts[-2], parts[-1]
    return default_schema, (parts[0] if parts else strip_ident(cleaned))


def make_full_name(schema: str, table: str) -> str:
    return f"{schema}.{table}"


def camel_to_snake(name: str) -> str:
    s1 = re.sub(r"(.)([A-Z][a-z]+)", r"\1_\2", name)
    return re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", s1).lower()


@dataclass
class ParsedColumn:
    name: str
    data_type: str = "unknown"
    is_pk: bool = False
    is_fk: bool = False
    is_unique: bool = False
    is_nullable: bool = True
    default_value: str | None = None
    order: int = 0
    description: str | None = None  # mô tả từ mã nguồn (Prisma `///`, SQL `COMMENT ON COLUMN`)
    enum_name: str | None = None  # tên enum đã chuẩn hoá khi cột có kiểu liệt kê
    default_origin: DefaultOrigin | None = None  # 'db' = CSDL tự điền, 'app' = ORM sinh lúc ghi (`cuid()`, `@updatedAt`)


DefaultOrigin = Literal["db", "app"]
MAX_DESCRIPTION_LEN = 2000


def clip_description(raw: str | None) -> str | None:
    """Chuẩn hoá mô tả: gộp khoảng trắng, bỏ rỗng, cắt ở `MAX_DESCRIPTION_LEN` ký tự (khớp CHECK của `db_cot.mo_ta`)."""
    if raw is None:
        return None
    text = re.sub(r"[ \t]+", " ", raw).strip()
    if not text:
        return None
    return text if len(text) <= MAX_DESCRIPTION_LEN else text[: MAX_DESCRIPTION_LEN - 1].rstrip() + "…"


@dataclass
class ParsedEnum:
    schema: str
    name: str
    values: list[str] = field(default_factory=list)
    source: DbSourceKind = "prisma"
    file: str | None = None
    line: int | None = None
    model_name: str | None = None  # tên khai báo trong ORM (Prisma) khi khác tên trong CSDL (`@@map`)

    @property
    def full_name(self) -> str:
        return make_full_name(self.schema, self.name)


@dataclass
class ParsedIndex:
    name: str
    columns: list[str] = field(default_factory=list)
    is_unique: bool = False


@dataclass
class ParsedConflict:
    source: DbSourceKind
    file: str | None
    line: int | None
    detail: str


@dataclass
class ParsedTable:
    schema: str
    name: str
    kind: DbTableKind = "table"
    source: DbSourceKind = "sql"
    file: str | None = None
    line_start: int | None = None
    line_end: int | None = None
    description: str | None = None
    model_name: str | None = None  # Tên class/model ORM gốc (phục vụ nối DB↔Code)
    columns: list[ParsedColumn] = field(default_factory=list)
    indexes: list[ParsedIndex] = field(default_factory=list)
    conflicts: list[ParsedConflict] = field(default_factory=list)

    @property
    def full_name(self) -> str:
        return make_full_name(self.schema, self.name)

    def get_column(self, col_name: str) -> ParsedColumn | None:
        low = col_name.lower()
        for col in self.columns:
            if col.name.lower() == low:
                return col
        return None

    def upsert_column(self, col: ParsedColumn) -> ParsedColumn:
        existing = self.get_column(col.name)
        if existing is not None:
            if col.data_type and col.data_type != "unknown":
                existing.data_type = col.data_type
            existing.is_pk = existing.is_pk or col.is_pk
            existing.is_fk = existing.is_fk or col.is_fk
            existing.is_unique = existing.is_unique or col.is_unique
            if not col.is_nullable:
                existing.is_nullable = False
            if col.default_value is not None:
                existing.default_value = col.default_value
                existing.default_origin = col.default_origin
            if col.description and not existing.description:
                existing.description = col.description
            if col.enum_name and not existing.enum_name:
                existing.enum_name = col.enum_name
            return existing
        col.order = len(self.columns)
        self.columns.append(col)
        return col

    def primary_key_column(self) -> str | None:
        for col in self.columns:
            if col.is_pk:
                return col.name
        return self.columns[0].name if self.columns else None


@dataclass
class ParsedForeignKey:
    source_table: str  # full_name hoặc tên ngắn trước khi chuẩn hoá
    source_column: str
    target_table: str  # full_name hoặc tên ngắn
    target_column: str | None  # None = nối vào PK của bảng đích
    constraint_name: str | None = None
    on_delete: ReferentialAction = "NO ACTION"
    on_update: ReferentialAction = "NO ACTION"
    file: str | None = None
    line: int | None = None
    source: DbSourceKind = "sql"


@dataclass
class DbSchemaExtraction:
    tables: dict[str, ParsedTable] = field(default_factory=dict)  # key: full_name.lower()
    foreign_keys: list[ParsedForeignKey] = field(default_factory=list)
    enums: dict[str, ParsedEnum] = field(default_factory=dict)  # key: full_name.lower()

    def add_enum(self, enum: ParsedEnum) -> ParsedEnum:
        self.enums[enum.full_name.lower()] = enum
        return enum

    def add_table(self, table: ParsedTable) -> ParsedTable:
        key = table.full_name.lower()
        self.tables[key] = table
        return table

    def find_table(self, name_or_full: str, default_schema: str = "public") -> ParsedTable | None:
        low = name_or_full.strip().lower()
        if low in self.tables:
            return self.tables[low]
        schema, tbl = split_schema_table(name_or_full, default_schema)
        full_key = make_full_name(schema, tbl).lower()
        if full_key in self.tables:
            return self.tables[full_key]
        for t in self.tables.values():
            if t.name.lower() == tbl.lower():
                return t
        return None
