"""Phân tích DDL SQL đa phương ngữ (PostgreSQL/SQLite/MySQL) với lazy `tree_sitter_sql` + fallback tokenizer."""
from __future__ import annotations

import logging
import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text
from nexgraph_engine.indexing.db.models import (
    DbSchemaExtraction,
    DbSourceKind,
    ParsedColumn,
    ParsedEnum,
    ParsedForeignKey,
    ParsedIndex,
    ParsedTable,
    clip_description,
    make_full_name,
    normalize_action,
    split_schema_table,
    strip_ident,
)

logger = logging.getLogger(__name__)

_IDENT = r'(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][\w$]*)'
_QUAL_IDENT = rf"{_IDENT}(?:\s*\.\s*{_IDENT})?"

_CREATE_TABLE_RE = re.compile(
    rf"^\s*CREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:TEMP(?:ORARY)?|UNLOGGED\s+)?TABLE\s+"
    rf"(?:IF\s+NOT\s+EXISTS\s+)?(?P<name>{_QUAL_IDENT})\s*\(",
    re.IGNORECASE,
)
_ALTER_TABLE_RE = re.compile(
    rf"^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?P<name>{_QUAL_IDENT})\s+(?P<body>.+)$",
    re.IGNORECASE | re.DOTALL,
)
_CREATE_INDEX_RE = re.compile(
    rf"^\s*CREATE\s+(?P<unique>UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?"
    rf"(?:(?P<idx_name>{_IDENT})\s+)?ON\s+(?:ONLY\s+)?(?P<table>{_QUAL_IDENT})\s*"
    rf"(?:USING\s+\w+\s*)?\((?P<cols>[^)]+)\)",
    re.IGNORECASE | re.DOTALL,
)
_DROP_TABLE_RE = re.compile(
    r"^\s*DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?P<names>.+?)\s*(?:CASCADE|RESTRICT)?\s*$",
    re.IGNORECASE | re.DOTALL,
)
_DOWN_SQL_RE = re.compile(r"(?:\.down\.sql|(?:^|/)down\.sql|(?:^|/)rollback[^/]*\.sql)$", re.IGNORECASE)
_CREATE_VIEW_RE = re.compile(
    rf"^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(?:MATERIALIZED\s+)?VIEW\s+"
    rf"(?:IF\s+NOT\s+EXISTS\s+)?(?P<name>{_QUAL_IDENT})\s*(?:\((?P<cols>[^)]+)\))?\s+AS\s+(?P<query>.+)$",
    re.IGNORECASE | re.DOTALL,
)
_COMMENT_TABLE_RE = re.compile(
    rf"^\s*COMMENT\s+ON\s+TABLE\s+(?P<name>{_QUAL_IDENT})\s+IS\s+'(?P<desc>(?:[^']|'')*)'",
    re.IGNORECASE | re.DOTALL,
)

_COMMENT_COLUMN_RE = re.compile(
    rf"^\s*COMMENT\s+ON\s+COLUMN\s+(?P<name>{_IDENT}(?:\s*\.\s*{_IDENT}){{1,2}})\s+IS\s+'(?P<desc>(?:[^']|'')*)'",
    re.IGNORECASE | re.DOTALL,
)
# Kiểu liệt kê PostgreSQL (đúng dạng migration Prisma sinh ra): `CREATE TYPE "public"."OrderStatus" AS ENUM ('a', 'b');`
_CREATE_ENUM_RE = re.compile(
    rf"^\s*CREATE\s+TYPE\s+(?P<name>{_QUAL_IDENT})\s+AS\s+ENUM\s*\((?P<vals>.*)\)\s*$",
    re.IGNORECASE | re.DOTALL,
)
_ALTER_TYPE_RE = re.compile(rf"^\s*ALTER\s+TYPE\s+(?P<name>{_QUAL_IDENT})\s+(?P<body>.+)$", re.IGNORECASE | re.DOTALL)
_DROP_TYPE_RE = re.compile(r"^\s*DROP\s+TYPE\s+(?:IF\s+EXISTS\s+)?(?P<names>.+?)\s*(?:CASCADE|RESTRICT)?\s*$",
                           re.IGNORECASE | re.DOTALL)
_SQL_STRING_RE = re.compile(r"'((?:[^']|'')*)'")

_TABLE_CONSTRAINT_START_RE = re.compile(
    r"^\s*(?:CONSTRAINT\s+" + _IDENT + r"\s+)?(?:PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|EXCLUDE|LIKE|INDEX|KEY)\b",
    re.IGNORECASE,
)
_CONSTRAINT_NAME_RE = re.compile(rf"^\s*CONSTRAINT\s+(?P<cname>{_IDENT})\s+", re.IGNORECASE)
_PK_CLAUSE_RE = re.compile(r"PRIMARY\s+KEY\s*\((?P<cols>[^)]+)\)", re.IGNORECASE)
_UNIQUE_CLAUSE_RE = re.compile(r"UNIQUE\s*(?:NULLS\s+(?:NOT\s+)?DISTINCT\s*)?\((?P<cols>[^)]+)\)", re.IGNORECASE)
_TABLE_FK_RE = re.compile(
    rf"FOREIGN\s+KEY\s*\((?P<src>[^)]+)\)\s*REFERENCES\s+(?P<target>{_QUAL_IDENT})\s*"
    rf"(?:\((?P<dst>[^)]+)\))?(?P<tail>.*)$",
    re.IGNORECASE | re.DOTALL,
)
_INLINE_REF_RE = re.compile(
    rf"\bREFERENCES\s+(?P<target>{_QUAL_IDENT})\s*(?:\((?P<dst>{_IDENT})\))?(?P<tail>.*)$",
    re.IGNORECASE | re.DOTALL,
)
_ON_DELETE_RE = re.compile(
    r"\bON\s+DELETE\s+(CASCADE|RESTRICT|SET\s+NULL|SET\s+DEFAULT|NO\s+ACTION)\b", re.IGNORECASE
)
_ON_UPDATE_RE = re.compile(
    r"\bON\s+UPDATE\s+(CASCADE|RESTRICT|SET\s+NULL|SET\s+DEFAULT|NO\s+ACTION)\b", re.IGNORECASE
)
_DEFAULT_RE = re.compile(
    r"\bDEFAULT\s+((?:'(?:[^']|'')*')|(?:\([^)]*\))|(?:[^\s,]+(?:\([^)]*\))?))",
    re.IGNORECASE,
)
_MULTIWORD_TYPES = (
    "timestamp without time zone",
    "timestamp with time zone",
    "time without time zone",
    "time with time zone",
    "character varying",
    "double precision",
    "bit varying",
    "unsigned int",
    "unsigned bigint",
    "unsigned smallint",
    "unsigned tinyint",
    "tinyint unsigned",
    "smallint unsigned",
    "int unsigned",
    "bigint unsigned",
)
_COL_STOP_KEYWORDS = frozenset({
    "not", "null", "primary", "unique", "references", "default", "check", "constraint",
    "generated", "collate", "comment", "auto_increment", "autoincrement", "identity",
    "on", "deferrable", "initially", "stored", "virtual", "using", "with",
})
_NATURAL_TOKEN_RE = re.compile(r"(\d+)")


@dataclass(frozen=True)
class _SqlStatement:
    text: str
    start_line: int
    end_line: int


@lru_cache(maxsize=1)
def _sql_parser():
    """Lazy-import `tree_sitter_sql`; trả None nếu DLL bị hệ điều hành chặn (Windows Smart App Control)."""
    try:
        from tree_sitter import Language, Parser
        import tree_sitter_sql

        return Parser(Language(tree_sitter_sql.language()))
    except (ImportError, OSError) as exc:
        logger.debug("Không nạp được tree_sitter_sql, chuyển sang DDL parser dự phòng: %s", exc)
        return None


def _natural_key(rel_path: str) -> tuple:
    parts = rel_path.lower().split("/")
    out: list[tuple[int, str | int]] = []
    for part in parts:
        for tok in _NATURAL_TOKEN_RE.split(part):
            if not tok:
                continue
            out.append((0, int(tok)) if tok.isdigit() else (1, tok))
    return tuple(out)


def sort_sql_files(rel_paths: Iterable[str]) -> list[str]:
    """Sắp xếp tệp SQL/migration tất định theo thứ tự tự nhiên (vd: `001` < `002` < `010`)."""
    return sorted(rel_paths, key=_natural_key)


def _strip_sql_comments(sql: str) -> str:
    """Loại bỏ chú thích `--` và `/* ... */` nhưng giữ nguyên số dòng (thay nội dung bằng khoảng trắng)."""
    out: list[str] = []
    i, n = 0, len(sql)
    while i < n:
        ch = sql[i]
        if ch in ("'", '"', "`"):
            q = ch
            out.append(ch)
            i += 1
            while i < n:
                out.append(sql[i])
                if sql[i] == q:
                    if i + 1 < n and sql[i + 1] == q:
                        i += 1
                        out.append(sql[i])
                    else:
                        i += 1
                        break
                elif sql[i] == "\\" and q == "'" and i + 1 < n:
                    i += 1
                    out.append(sql[i])
                i += 1
            continue
        if ch == "$" and i + 1 < n:
            m = re.match(r"\$[A-Za-z_0-9]*\$", sql[i:])
            if m:
                tag = m.group(0)
                end = sql.find(tag, i + len(tag))
                stop = n if end == -1 else end + len(tag)
                out.append(sql[i:stop])
                i = stop
                continue
        if ch == "-" and i + 1 < n and sql[i + 1] == "-":
            while i < n and sql[i] != "\n":
                out.append(" ")
                i += 1
            continue
        if ch == "/" and i + 1 < n and sql[i + 1] == "*":
            out.append("  ")
            i += 2
            while i < n:
                if sql[i] == "*" and i + 1 < n and sql[i + 1] == "/":
                    out.append("  ")
                    i += 2
                    break
                out.append("\n" if sql[i] == "\n" else " ")
                i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _split_sql_statements_fallback(sql: str) -> list[_SqlStatement]:
    """Tách câu lệnh SQL theo dấu `;` ở mức ngoặc 0 (tôn trọng chuỗi, dollar-quote và giữ đúng số dòng)."""
    cleaned = _strip_sql_comments(sql)
    stmts: list[_SqlStatement] = []
    start = 0
    line = 1
    stmt_start_line: int | None = None
    depth = 0
    i, n = 0, len(cleaned)
    while i < n:
        ch = cleaned[i]
        if stmt_start_line is None and not ch.isspace() and ch != ";":
            stmt_start_line = line
        if ch == "\n":
            line += 1
            i += 1
            continue
        if ch in ("'", '"', "`"):
            q = ch
            i += 1
            while i < n:
                if cleaned[i] == "\n":
                    line += 1
                if cleaned[i] == q:
                    if i + 1 < n and cleaned[i + 1] == q:
                        i += 2
                        continue
                    i += 1
                    break
                if cleaned[i] == "\\" and q == "'" and i + 1 < n:
                    if cleaned[i + 1] == "\n":
                        line += 1
                    i += 2
                    continue
                i += 1
            continue
        if ch == "$":
            m = re.match(r"\$[A-Za-z_0-9]*\$", cleaned[i:])
            if m:
                tag = m.group(0)
                end = cleaned.find(tag, i + len(tag))
                stop = n if end == -1 else end + len(tag)
                line += cleaned[i:stop].count("\n")
                i = stop
                continue
        if ch == "(":
            depth += 1
        elif ch == ")" and depth > 0:
            depth -= 1
        elif ch == ";" and depth == 0:
            body = cleaned[start:i].strip()
            if body and stmt_start_line is not None:
                stmts.append(_SqlStatement(body, stmt_start_line, line))
            start = i + 1
            stmt_start_line = None
        i += 1
    tail = cleaned[start:].strip()
    if tail and stmt_start_line is not None:
        stmts.append(_SqlStatement(tail, stmt_start_line, line))
    return stmts


def _split_sql_statements(sql: str) -> list[_SqlStatement]:
    """Dùng `tree_sitter_sql` nếu có và cây sạch; ngược lại rơi về fallback tokenizer."""
    parser = _sql_parser()
    if parser is not None:
        try:
            raw_bytes = sql.encode("utf-8", errors="replace")
            tree = parser.parse(raw_bytes)
            if not tree.root_node.has_error:
                out: list[_SqlStatement] = []
                for child in tree.root_node.children:
                    if child.type == "statement":
                        text = _strip_sql_comments(
                            raw_bytes[child.start_byte:child.end_byte].decode("utf-8", errors="replace")
                        ).strip()
                        if text:
                            out.append(_SqlStatement(text, child.start_point[0] + 1, child.end_point[0] + 1))
                if out:
                    return out
        except Exception:  # noqa: BLE001 — cú pháp mở rộng của Postgres/MySQL có thể làm parser lỗi
            pass
    return _split_sql_statements_fallback(sql)


def _extract_balanced_parens(text: str, open_pos: int) -> tuple[str, int] | None:
    """Trích nội dung bên trong cặp `(...)` bắt đầu tại `open_pos`; trả `(body, close_pos)`."""
    depth = 0
    i, n = open_pos, len(text)
    while i < n:
        ch = text[i]
        if ch in ("'", '"', "`"):
            q = ch
            i += 1
            while i < n:
                if text[i] == q:
                    if i + 1 < n and text[i + 1] == q:
                        i += 2
                        continue
                    break
                if text[i] == "\\" and q == "'":
                    i += 1
                i += 1
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return text[open_pos + 1:i], i
        i += 1
    return None


def _split_top_level_commas(body: str) -> list[tuple[str, int]]:
    """Tách danh sách phân tách bởi `,` ở mức ngoặc 0; trả `(item_text, line_offset)`."""
    items: list[tuple[str, int]] = []
    start = 0
    depth = 0
    line_off = 0
    item_line_off: int | None = None
    i, n = 0, len(body)
    while i < n:
        ch = body[i]
        if item_line_off is None and not ch.isspace():
            item_line_off = line_off
        if ch == "\n":
            line_off += 1
            i += 1
            continue
        if ch in ("'", '"', "`"):
            q = ch
            i += 1
            while i < n:
                if body[i] == "\n":
                    line_off += 1
                if body[i] == q:
                    if i + 1 < n and body[i + 1] == q:
                        i += 2
                        continue
                    i += 1
                    break
                if body[i] == "\\" and q == "'" and i + 1 < n:
                    i += 2
                    continue
                i += 1
            continue
        if ch == "(":
            depth += 1
        elif ch == ")" and depth > 0:
            depth -= 1
        elif ch == "," and depth == 0:
            piece = body[start:i].strip()
            if piece:
                items.append((piece, item_line_off or 0))
            start = i + 1
            item_line_off = None
        i += 1
    tail = body[start:].strip()
    if tail:
        items.append((tail, item_line_off or 0))
    return items


def _parse_ident_list(raw: str) -> list[str]:
    cols: list[str] = []
    for piece, _ in _split_top_level_commas(raw):
        token = re.split(r"\s+", piece.strip(), maxsplit=1)[0]
        token = strip_ident(token.split("(")[0].strip())
        if token and token.upper() not in ("ASC", "DESC", "NULLS", "FIRST", "LAST"):
            cols.append(token)
    return cols


def _consume_sql_type(rest: str) -> tuple[str, str]:
    """Tách kiểu dữ liệu SQL ở đầu chuỗi `rest`, trả `(type_str, remaining)`."""
    s = rest.lstrip()
    low = s.lower()
    for multi in _MULTIWORD_TYPES:
        if low.startswith(multi) and (len(low) == len(multi) or not (low[len(multi)].isalnum() or low[len(multi)] == "_")):
            end = len(multi)
            if end < len(s) and s[end:end + 1] == "(":
                bal = _extract_balanced_parens(s, end)
                if bal is not None:
                    end = bal[1] + 1
            while s[end:end + 2] == "[]":
                end += 2
            return re.sub(r"\s+", " ", s[:end].strip()), s[end:]

    m = re.match(rf"^({_QUAL_IDENT})", s)
    if not m:
        return "unknown", s
    end = m.end()
    after = s[end:].lstrip()
    ws_gap = len(s[end:]) - len(after)
    if after.startswith("("):
        bal = _extract_balanced_parens(s, end + ws_gap)
        if bal is not None:
            end = bal[1] + 1
    while s[end:].startswith("[]"):
        end += 2
    raw_type = re.sub(r"\s+", " ", s[:end].strip())
    if raw_type.lower() in _COL_STOP_KEYWORDS:
        return "unknown", s
    return raw_type, s[end:]


_SQL_COL_TYPES_AFTER_KEY = frozenset({
    "text", "varchar", "char", "character", "nvarchar", "nchar", "citext", "clob",
    "int", "integer", "bigint", "smallint", "tinyint", "mediumint", "serial", "bigserial", "smallserial",
    "numeric", "decimal", "real", "float", "double", "money",
    "bool", "boolean", "uuid", "guid", "blob", "bytea", "binary", "varbinary",
    "json", "jsonb", "xml", "date", "time", "timestamp", "timestamptz", "datetime", "interval",
})
_UNQUOTED_KEY_COL_RE = re.compile(r"^\s*key\s+([A-Za-z_][A-Za-z0-9_]*)\b", re.IGNORECASE)


def _is_unquoted_key_column(item: str) -> bool:
    """Cho phép cột không ngoặc tên `key` khi theo sau trực tiếp bởi kiểu dữ liệu SQL (vd `key TEXT PRIMARY KEY`)."""
    m = _UNQUOTED_KEY_COL_RE.match(item)
    return bool(m and m.group(1).lower() in _SQL_COL_TYPES_AFTER_KEY)


def _parse_column_def(
    item: str,
    table: ParsedTable,
    *,
    rel_path: str | None,
    line: int,
    source: DbSourceKind,
    default_schema: str,
) -> tuple[ParsedColumn | None, ParsedForeignKey | None]:
    m_name = re.match(rf"^(?P<col>{_IDENT})\s+(?P<rest>.+)$", item.strip(), re.DOTALL)
    if not m_name:
        return None, None
    raw_col = m_name.group("col").strip()
    is_quoted_col = len(raw_col) >= 2 and (
        (raw_col[0] == '"' and raw_col[-1] == '"')
        or (raw_col[0] == "`" and raw_col[-1] == "`")
        or (raw_col[0] == "[" and raw_col[-1] == "]")
    )
    if (
        not is_quoted_col
        and raw_col.lower() in ("constraint", "primary", "foreign", "unique", "check", "exclude", "index", "key")
        and not _is_unquoted_key_column(item)
    ):
        return None, None
    col_name = strip_ident(raw_col)
    data_type, tail = _consume_sql_type(m_name.group("rest"))
    upper_tail = tail.upper()
    is_pk = bool(re.search(r"\bPRIMARY\s+KEY\b", upper_tail))
    is_unique = bool(re.search(r"\bUNIQUE\b", upper_tail))
    is_not_null = bool(re.search(r"\bNOT\s+NULL\b", upper_tail)) or is_pk
    default_m = _DEFAULT_RE.search(tail)
    default_val = default_m.group(1).strip() if default_m else None

    fk: ParsedForeignKey | None = None
    ref_m = _INLINE_REF_RE.search(tail)
    if ref_m:
        t_schema, t_name = split_schema_table(ref_m.group("target"), default_schema)
        ref_tail = ref_m.group("tail") or ""
        del_m = _ON_DELETE_RE.search(ref_tail)
        upd_m = _ON_UPDATE_RE.search(ref_tail)
        cname_m = _CONSTRAINT_NAME_RE.search(tail)
        fk = ParsedForeignKey(
            source_table=table.full_name,
            source_column=col_name,
            target_table=make_full_name(t_schema, t_name),
            target_column=strip_ident(ref_m.group("dst")) if ref_m.group("dst") else None,
            constraint_name=strip_ident(cname_m.group("cname")) if cname_m else None,
            on_delete=normalize_action(del_m.group(1) if del_m else None),
            on_update=normalize_action(upd_m.group(1) if upd_m else None),
            file=rel_path,
            line=line,
            source=source,
        )

    col = ParsedColumn(
        name=col_name,
        data_type=data_type or "unknown",
        is_pk=is_pk,
        is_fk=fk is not None,
        is_unique=is_unique,
        is_nullable=not is_not_null,
        default_value=default_val,
    )
    return col, fk


def _apply_table_constraint(
    item: str,
    table: ParsedTable,
    *,
    rel_path: str | None,
    line: int,
    source: DbSourceKind,
    default_schema: str,
) -> list[ParsedForeignKey]:
    cname_m = _CONSTRAINT_NAME_RE.match(item)
    cname = strip_ident(cname_m.group("cname")) if cname_m else None
    body = item[cname_m.end():].strip() if cname_m else item.strip()

    fk_m = _TABLE_FK_RE.match(body)
    if fk_m:
        src_cols = _parse_ident_list(fk_m.group("src"))
        dst_cols = _parse_ident_list(fk_m.group("dst")) if fk_m.group("dst") else []
        t_schema, t_name = split_schema_table(fk_m.group("target"), default_schema)
        tail = fk_m.group("tail") or ""
        del_m = _ON_DELETE_RE.search(tail)
        upd_m = _ON_UPDATE_RE.search(tail)
        fks: list[ParsedForeignKey] = []
        for idx, src_col in enumerate(src_cols):
            col = table.get_column(src_col)
            if col is not None:
                col.is_fk = True
            dst_col = dst_cols[idx] if idx < len(dst_cols) else (dst_cols[0] if dst_cols else None)
            fks.append(
                ParsedForeignKey(
                    source_table=table.full_name,
                    source_column=src_col,
                    target_table=make_full_name(t_schema, t_name),
                    target_column=dst_col,
                    constraint_name=cname,
                    on_delete=normalize_action(del_m.group(1) if del_m else None),
                    on_update=normalize_action(upd_m.group(1) if upd_m else None),
                    file=rel_path,
                    line=line,
                    source=source,
                )
            )
        return fks

    pk_m = _PK_CLAUSE_RE.match(body)
    if pk_m:
        for col_name in _parse_ident_list(pk_m.group("cols")):
            col = table.get_column(col_name)
            if col is not None:
                col.is_pk = True
                col.is_nullable = False
        return []

    uq_m = _UNIQUE_CLAUSE_RE.match(body)
    if uq_m:
        cols = _parse_ident_list(uq_m.group("cols"))
        if len(cols) == 1:
            col = table.get_column(cols[0])
            if col is not None:
                col.is_unique = True
        if cols:
            idx_name = cname or f"uq_{table.name}_{'_'.join(cols)}"
            if not any(i.name == idx_name for i in table.indexes):
                table.indexes.append(ParsedIndex(name=idx_name, columns=cols, is_unique=True))
    return []


def _handle_create_table(
    stmt: _SqlStatement,
    extraction: DbSchemaExtraction,
    *,
    rel_path: str | None,
    source: DbSourceKind,
    default_schema: str,
) -> None:
    m = _CREATE_TABLE_RE.match(stmt.text)
    if not m:
        return
    open_pos = m.end() - 1
    bal = _extract_balanced_parens(stmt.text, open_pos)
    if bal is None:
        return
    body, _ = bal
    schema, name = split_schema_table(m.group("name"), default_schema)
    key = make_full_name(schema, name).lower()
    table = extraction.tables.get(key)
    if table is None:
        table = ParsedTable(
            schema=schema,
            name=name,
            kind="table",
            source=source,
            file=rel_path,
            line_start=stmt.start_line,
            line_end=stmt.end_line,
        )
        extraction.tables[key] = table
    else:
        table.file = table.file or rel_path
        table.line_start = table.line_start or stmt.start_line
        table.line_end = stmt.end_line

    body_line_start = stmt.start_line + stmt.text[:open_pos + 1].count("\n")
    pending_constraints: list[tuple[str, int]] = []
    for item, off in _split_top_level_commas(body):
        item_line = body_line_start + off
        if _TABLE_CONSTRAINT_START_RE.match(item) and not _is_unquoted_key_column(item):
            pending_constraints.append((item, item_line))
            continue
        col, fk = _parse_column_def(
            item, table, rel_path=rel_path, line=item_line, source=source, default_schema=schema
        )
        if col is not None:
            table.upsert_column(col)
        if fk is not None:
            extraction.foreign_keys.append(fk)

    for item, item_line in pending_constraints:
        extraction.foreign_keys.extend(
            _apply_table_constraint(
                item, table, rel_path=rel_path, line=item_line, source=source, default_schema=schema
            )
        )


def _handle_drop_table(stmt: _SqlStatement, extraction: DbSchemaExtraction, *, default_schema: str) -> None:
    m = _DROP_TABLE_RE.match(stmt.text)
    if not m:
        return
    for part, _ in _split_top_level_commas(m.group("names")):
        raw = part.strip()
        if not raw:
            continue
        schema, name = split_schema_table(raw, default_schema)
        key = make_full_name(schema, name).lower()
        tbl = extraction.tables.pop(key, None)
        if tbl is None:
            found = extraction.find_table(name, default_schema)
            if found is not None:
                key = found.full_name.lower()
                extraction.tables.pop(key, None)
        extraction.foreign_keys = [
            fk for fk in extraction.foreign_keys
            if fk.source_table.lower() != key and fk.target_table.lower() != key
        ]


def _apply_alter_rename_table(
    table: ParsedTable,
    new_raw: str,
    extraction: DbSchemaExtraction,
) -> None:
    old_key = table.full_name.lower()
    new_schema, new_name = split_schema_table(new_raw, table.schema)
    extraction.tables.pop(old_key, None)
    table.schema = new_schema
    table.name = new_name
    extraction.add_table(table)
    for fk in extraction.foreign_keys:
        if fk.source_table.lower() == old_key:
            fk.source_table = table.full_name
        if fk.target_table.lower() == old_key:
            fk.target_table = table.full_name


def _apply_alter_rename_column(
    table: ParsedTable,
    old_raw: str,
    new_raw: str,
    extraction: DbSchemaExtraction,
) -> None:
    old_c = strip_ident(old_raw)
    new_c = strip_ident(new_raw)
    col_obj = table.get_column(old_c)
    if col_obj is not None:
        col_obj.name = new_c
    for idx_obj in table.indexes:
        idx_obj.columns = [new_c if c.lower() == old_c.lower() else c for c in idx_obj.columns]
    tbl_low = table.full_name.lower()
    for fk in extraction.foreign_keys:
        if fk.source_table.lower() == tbl_low and fk.source_column.lower() == old_c.lower():
            fk.source_column = new_c
        if fk.target_table.lower() == tbl_low and (fk.target_column or "").lower() == old_c.lower():
            fk.target_column = new_c


def _apply_alter_column_op(table: ParsedTable, col_raw: str, op_raw: str) -> None:
    col = table.get_column(strip_ident(col_raw))
    if col is None:
        return
    op = op_raw.strip()
    if re.match(r"SET\s+NOT\s+NULL\b", op, re.IGNORECASE):
        col.is_nullable = False
    elif re.match(r"DROP\s+NOT\s+NULL\b", op, re.IGNORECASE):
        col.is_nullable = True
    elif re.match(r"(?:SET\s+DATA\s+)?TYPE\s+", op, re.IGNORECASE):
        type_part = re.sub(r"^(?:SET\s+DATA\s+)?TYPE\s+", "", op, flags=re.IGNORECASE)
        new_type, _ = _consume_sql_type(type_part)
        if new_type != "unknown":
            col.data_type = new_type


def _handle_alter_table(
    stmt: _SqlStatement,
    extraction: DbSchemaExtraction,
    *,
    rel_path: str | None,
    source: DbSourceKind,
    default_schema: str,
) -> bool:
    m = _ALTER_TABLE_RE.match(stmt.text)
    if not m:
        return True
    schema, name = split_schema_table(m.group("name"), default_schema)
    table = extraction.find_table(make_full_name(schema, name), default_schema)
    if table is None:
        return False
    body = m.group("body")
    body_start_line = stmt.start_line + stmt.text[:m.start("body")].count("\n")
    for action, off in _split_top_level_commas(body):
        action_line = body_start_line + off
        ren_tbl = re.match(rf"^\s*RENAME\s+TO\s+(?P<new>{_QUAL_IDENT})\s*$", action, re.IGNORECASE)
        if ren_tbl:
            _apply_alter_rename_table(table, ren_tbl.group("new"), extraction)
            continue
        ren_col = re.match(
            rf"^\s*RENAME\s+(?:COLUMN\s+)?(?P<old>{_IDENT})\s+TO\s+(?P<new>{_IDENT})\s*$",
            action,
            re.IGNORECASE,
        )
        if ren_col:
            _apply_alter_rename_column(table, ren_col.group("old"), ren_col.group("new"), extraction)
            continue
        add_constraint = re.match(
            r"^\s*ADD\s+(?P<rest>(?:CONSTRAINT\s+" + _IDENT + r"\s+)?(?:PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE)\b.+)$",
            action,
            re.IGNORECASE | re.DOTALL,
        )
        if add_constraint:
            extraction.foreign_keys.extend(
                _apply_table_constraint(
                    add_constraint.group("rest"),
                    table,
                    rel_path=rel_path,
                    line=action_line,
                    source=source,
                    default_schema=table.schema,
                )
            )
            continue
        add_col = re.match(
            r"^\s*ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?P<coldef>.+)$",
            action,
            re.IGNORECASE | re.DOTALL,
        )
        if add_col:
            col, col_fk = _parse_column_def(
                add_col.group("coldef"),
                table,
                rel_path=rel_path,
                line=action_line,
                source=source,
                default_schema=table.schema,
            )
            if col is not None:
                table.upsert_column(col)
            if col_fk is not None:
                extraction.foreign_keys.append(col_fk)
            continue
        drop_col = re.match(rf"^\s*DROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?(?P<col>{_IDENT})", action, re.IGNORECASE)
        if drop_col:
            target_col = strip_ident(drop_col.group("col")).lower()
            table.columns = [c for c in table.columns if c.name.lower() != target_col]
            continue
        alter_col = re.match(
            rf"^\s*ALTER\s+(?:COLUMN\s+)?(?P<col>{_IDENT})\s+(?P<op>.+)$", action, re.IGNORECASE | re.DOTALL
        )
        if alter_col:
            _apply_alter_column_op(table, alter_col.group("col"), alter_col.group("op"))
    return True


def _handle_create_index(stmt: _SqlStatement, extraction: DbSchemaExtraction, *, default_schema: str) -> None:
    m = _CREATE_INDEX_RE.match(stmt.text)
    if not m:
        return
    schema, name = split_schema_table(m.group("table"), default_schema)
    table = extraction.find_table(make_full_name(schema, name), default_schema)
    if table is None:
        return
    cols = _parse_ident_list(m.group("cols"))
    if not cols:
        return
    is_unique = bool(m.group("unique"))
    idx_name = strip_ident(m.group("idx_name")) if m.group("idx_name") else f"idx_{table.name}_{'_'.join(cols)}"
    if is_unique and len(cols) == 1:
        col = table.get_column(cols[0])
        if col is not None:
            col.is_unique = True
    if not any(existing.name == idx_name for existing in table.indexes):
        table.indexes.append(ParsedIndex(name=idx_name, columns=cols, is_unique=is_unique))


def _extract_view_columns(cols_raw: str | None, query: str) -> list[ParsedColumn]:
    if cols_raw:
        return [ParsedColumn(name=c, data_type="unknown", is_nullable=True, order=i) for i, c in enumerate(_parse_ident_list(cols_raw))]
    m_sel = re.match(r"^\s*SELECT\s+(?:DISTINCT\s+)?(?P<proj>.+?)\s+FROM\b", query, re.IGNORECASE | re.DOTALL)
    if not m_sel:
        return []
    cols: list[ParsedColumn] = []
    for piece, _ in _split_top_level_commas(m_sel.group("proj")):
        p = piece.strip()
        if p == "*" or p.endswith(".*"):
            continue
        alias_m = re.search(rf"\bAS\s+({_IDENT})\s*$", p, re.IGNORECASE)
        if alias_m:
            cname = strip_ident(alias_m.group(1))
        else:
            last_part = p.rsplit(".", 1)[-1].strip()
            ident_m = re.match(rf"^({_IDENT})$", last_part)
            cname = strip_ident(ident_m.group(1)) if ident_m else ""
        if cname and not any(c.name.lower() == cname.lower() for c in cols):
            cols.append(ParsedColumn(name=cname, data_type="unknown", is_nullable=True, order=len(cols)))
    return cols


def _handle_create_view(
    stmt: _SqlStatement,
    extraction: DbSchemaExtraction,
    *,
    rel_path: str | None,
    source: DbSourceKind,
    default_schema: str,
) -> None:
    m = _CREATE_VIEW_RE.match(stmt.text)
    if not m:
        return
    schema, name = split_schema_table(m.group("name"), default_schema)
    cols = _extract_view_columns(m.group("cols"), m.group("query"))
    table = ParsedTable(
        schema=schema,
        name=name,
        kind="view",
        source=source,
        file=rel_path,
        line_start=stmt.start_line,
        line_end=stmt.end_line,
        columns=cols,
    )
    extraction.add_table(table)


def _handle_comment_table(stmt: _SqlStatement, extraction: DbSchemaExtraction, *, default_schema: str) -> None:
    m = _COMMENT_TABLE_RE.match(stmt.text)
    if not m:
        return
    schema, name = split_schema_table(m.group("name"), default_schema)
    table = extraction.find_table(make_full_name(schema, name), default_schema)
    if table is not None:
        table.description = clip_description(m.group("desc").replace("''", "'"))


def _enum_values(raw: str) -> list[str]:
    out: list[str] = []
    for m in _SQL_STRING_RE.finditer(raw):
        value = m.group(1).replace("''", "'")
        if value not in out:
            out.append(value)
    return out


def _find_enum(extraction: DbSchemaExtraction, raw_name: str, default_schema: str) -> ParsedEnum | None:
    schema, name = split_schema_table(raw_name, default_schema)
    return extraction.enums.get(make_full_name(schema, name).lower())


def _handle_create_enum(stmt: _SqlStatement, extraction: DbSchemaExtraction, *, rel_path: str | None, default_schema: str) -> None:
    m = _CREATE_ENUM_RE.match(stmt.text)
    if not m:
        return
    schema, name = split_schema_table(m.group("name"), default_schema)
    extraction.add_enum(
        ParsedEnum(schema=schema, name=name, values=_enum_values(m.group("vals")), source="sql", file=rel_path, line=stmt.start_line)
    )


def _handle_alter_type(stmt: _SqlStatement, extraction: DbSchemaExtraction, *, default_schema: str) -> None:
    """`ADD VALUE [IF NOT EXISTS] 'x' [BEFORE|AFTER 'y']`, `RENAME VALUE 'a' TO 'b'`, `RENAME TO "Moi"` (cách Prisma đổi enum)."""
    m = _ALTER_TYPE_RE.match(stmt.text)
    if not m:
        return
    enum = _find_enum(extraction, m.group("name"), default_schema)
    if enum is None:
        return
    body = m.group("body").strip()
    add = re.match(r"ADD\s+VALUE\s+(?:IF\s+NOT\s+EXISTS\s+)?'((?:[^']|'')*)'\s*(?:(?P<pos>BEFORE|AFTER)\s+'(?P<ref>(?:[^']|'')*)')?",
                   body, re.IGNORECASE)
    if add:
        value = add.group(1).replace("''", "'")
        if value in enum.values:
            return
        ref = (add.group("ref") or "").replace("''", "'")
        if add.group("pos") and ref in enum.values:
            at = enum.values.index(ref) + (1 if add.group("pos").upper() == "AFTER" else 0)
            enum.values.insert(at, value)
        else:
            enum.values.append(value)
        return
    ren_val = re.match(r"RENAME\s+VALUE\s+'((?:[^']|'')*)'\s+TO\s+'((?:[^']|'')*)'", body, re.IGNORECASE)
    if ren_val:
        old, new = (g.replace("''", "'") for g in ren_val.groups())
        enum.values = [new if v == old else v for v in enum.values]
        return
    ren = re.match(rf"RENAME\s+TO\s+(?P<new>{_IDENT})", body, re.IGNORECASE)
    if ren:
        old_key = enum.full_name.lower()
        new_name = strip_ident(ren.group("new"))
        extraction.enums.pop(old_key, None)
        for table in extraction.tables.values():
            for col in table.columns:
                ref = _enum_ref(col.data_type, default_schema)
                if ref is not None and make_full_name(*ref[:2]).lower() == old_key:
                    col.data_type = f'"{enum.schema}"."{new_name}"' + ("[]" if ref[2] else "")
        enum.name = new_name
        extraction.add_enum(enum)


def _handle_drop_type(stmt: _SqlStatement, extraction: DbSchemaExtraction, *, default_schema: str) -> None:
    m = _DROP_TYPE_RE.match(stmt.text)
    if not m:
        return
    for part in _split_top_level_commas(m.group("names")):
        enum = _find_enum(extraction, part[0], default_schema)
        if enum is not None:
            extraction.enums.pop(enum.full_name.lower(), None)


def _enum_ref(data_type: str, default_schema: str) -> tuple[str, str, bool] | None:
    raw = (data_type or "").strip()
    is_array = raw.endswith("[]")
    raw = raw.removesuffix("[]").strip()
    if not raw or not re.fullmatch(_QUAL_IDENT, raw):
        return None
    schema, name = split_schema_table(raw, default_schema)
    return schema, name, is_array


def _handle_comment_column(stmt: _SqlStatement, extraction: DbSchemaExtraction, *, default_schema: str) -> None:
    m = _COMMENT_COLUMN_RE.match(stmt.text)
    if not m:
        return
    raw = m.group("name")
    table_part, _, col_part = raw.rpartition(".")
    schema, name = split_schema_table(table_part, default_schema)
    table = extraction.find_table(make_full_name(schema, name), default_schema)
    if table is None:
        return
    col = table.get_column(strip_ident(col_part))
    if col is not None:
        col.description = clip_description(m.group("desc").replace("''", "'"))


def normalize_enum_columns(extraction: DbSchemaExtraction, *, default_schema: str = "public") -> None:
    """Cột có kiểu là một enum đã biết: kiểu hiển thị gọn (`OrderStatus`, không còn `"public"."OrderStatus"`) và gắn `enum_name`."""
    if not extraction.enums:
        return
    for table in extraction.tables.values():
        for col in table.columns:
            ref = _enum_ref(col.data_type, default_schema)
            if ref is None:
                continue
            enum = extraction.enums.get(make_full_name(ref[0], ref[1]).lower())
            if enum is None:
                continue
            col.enum_name = enum.name
            col.data_type = enum.name + ("[]" if ref[2] else "")


def _dispatch_extra(stmt: _SqlStatement, head: str, extraction: DbSchemaExtraction, *, rel_path: str | None, default_schema: str) -> None:
    """Các câu lệnh ngoài bảng/chỉ mục/view: enum, mô tả bảng/cột."""
    if "COMMENT" in head:
        if _COMMENT_TABLE_RE.match(stmt.text):
            _handle_comment_table(stmt, extraction, default_schema=default_schema)
        elif _COMMENT_COLUMN_RE.match(stmt.text):
            _handle_comment_column(stmt, extraction, default_schema=default_schema)
    elif "TYPE" in head:
        if "CREATE" in head and _CREATE_ENUM_RE.match(stmt.text):
            _handle_create_enum(stmt, extraction, rel_path=rel_path, default_schema=default_schema)
        elif "ALTER" in head and _ALTER_TYPE_RE.match(stmt.text):
            _handle_alter_type(stmt, extraction, default_schema=default_schema)
        elif "DROP" in head and _DROP_TYPE_RE.match(stmt.text):
            _handle_drop_type(stmt, extraction, default_schema=default_schema)


def parse_sql_text(
    sql: str,
    *,
    rel_path: str | None = None,
    extraction: DbSchemaExtraction | None = None,
    source: DbSourceKind = "sql",
    default_schema: str = "public",
    line_offset: int = 0,
) -> DbSchemaExtraction:
    """Phân tích một văn bản SQL DDL và cộng dồn kết quả vào `extraction`."""
    target = extraction if extraction is not None else DbSchemaExtraction()
    deferred_alters: list[_SqlStatement] = []
    for raw_stmt in _split_sql_statements(sql):
        stmt = _SqlStatement(raw_stmt.text, raw_stmt.start_line + line_offset, raw_stmt.end_line + line_offset)
        head = stmt.text[:80].upper()
        if "CREATE" in head and "TABLE" in head and _CREATE_TABLE_RE.match(stmt.text):
            _handle_create_table(stmt, target, rel_path=rel_path, source=source, default_schema=default_schema)
        elif "DROP" in head and "TABLE" in head and _DROP_TABLE_RE.match(stmt.text):
            _handle_drop_table(stmt, target, default_schema=default_schema)
        elif "ALTER" in head and "TABLE" in head and _ALTER_TABLE_RE.match(stmt.text):
            if not _handle_alter_table(stmt, target, rel_path=rel_path, source=source, default_schema=default_schema):
                deferred_alters.append(stmt)
        elif "CREATE" in head and "INDEX" in head and _CREATE_INDEX_RE.match(stmt.text):
            _handle_create_index(stmt, target, default_schema=default_schema)
        elif "CREATE" in head and "VIEW" in head and _CREATE_VIEW_RE.match(stmt.text):
            _handle_create_view(stmt, target, rel_path=rel_path, source=source, default_schema=default_schema)
        else:
            _dispatch_extra(stmt, head, target, rel_path=rel_path, default_schema=default_schema)
    for stmt in deferred_alters:
        _handle_alter_table(stmt, target, rel_path=rel_path, source=source, default_schema=default_schema)
    normalize_enum_columns(target, default_schema=default_schema)
    return target


def extract_sql_files(
    root: Path,
    rel_paths: Sequence[str],
    *,
    max_file_bytes: int = 2_000_000,
    default_schema: str = "public",
) -> DbSchemaExtraction:
    """Đọc tập tệp `.sql` theo thứ tự migration tất định (`CREATE TABLE` → `ALTER TABLE` → `CREATE INDEX` → `CREATE VIEW`)."""
    extraction = DbSchemaExtraction()
    ordered = [rel for rel in sort_sql_files(rel_paths) if not _DOWN_SQL_RE.search(rel)]
    # Đọc nội dung tệp an toàn qua `core/paths.py` (chặn symlink & quá cỡ).
    loaded: list[tuple[str, list[_SqlStatement]]] = []
    for rel in ordered:
        try:
            _, text = read_contained_text(root, rel, max_bytes=max_file_bytes)
        except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
            continue
        loaded.append((rel, _split_sql_statements(text)))

    # Pha 1: chạy tuần tự theo thứ tự tệp để migration áp đúng trình tự (CREATE → ALTER → INDEX → VIEW).
    deferred_alters: list[tuple[str, _SqlStatement]] = []
    for rel, stmts in loaded:
        for stmt in stmts:
            head = stmt.text[:80].upper()
            if "CREATE" in head and "TABLE" in head and _CREATE_TABLE_RE.match(stmt.text):
                _handle_create_table(stmt, extraction, rel_path=rel, source="sql", default_schema=default_schema)
            elif "DROP" in head and "TABLE" in head and _DROP_TABLE_RE.match(stmt.text):
                _handle_drop_table(stmt, extraction, default_schema=default_schema)
            elif "ALTER" in head and "TABLE" in head and _ALTER_TABLE_RE.match(stmt.text):
                if not _handle_alter_table(stmt, extraction, rel_path=rel, source="sql", default_schema=default_schema):
                    deferred_alters.append((rel, stmt))
            elif "CREATE" in head and "INDEX" in head and _CREATE_INDEX_RE.match(stmt.text):
                _handle_create_index(stmt, extraction, default_schema=default_schema)
            elif "CREATE" in head and "VIEW" in head and _CREATE_VIEW_RE.match(stmt.text):
                _handle_create_view(stmt, extraction, rel_path=rel, source="sql", default_schema=default_schema)
            else:
                _dispatch_extra(stmt, head, extraction, rel_path=rel, default_schema=default_schema)

    # Pha 2: áp lại các ALTER/INDEX từng chạy trước bảng đích (khi tệp không đánh số thứ tự rõ ràng).
    for rel, stmt in deferred_alters:
        _handle_alter_table(stmt, extraction, rel_path=rel, source="sql", default_schema=default_schema)
    for _rel, stmts in loaded:
        for stmt in stmts:
            head = stmt.text[:80].upper()
            if "CREATE" in head and "INDEX" in head and _CREATE_INDEX_RE.match(stmt.text):
                _handle_create_index(stmt, extraction, default_schema=default_schema)
    normalize_enum_columns(extraction, default_schema=default_schema)
    return extraction
