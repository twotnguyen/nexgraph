"""Trích xuất lược đồ ORM Rust (Diesel `table!`/`joinable!`/`Queryable` & SQLx `FromRow`/`query_as!`)."""
from __future__ import annotations

import re

from nexgraph_engine.indexing.db.models import (
    DbSchemaExtraction,
    ParsedColumn,
    ParsedForeignKey,
    ParsedTable,
    camel_to_snake,
    make_full_name,
    split_schema_table,
)

_DIESEL_TYPE_MAP: dict[str, str] = {
    "int2": "smallint",
    "smallint": "smallint",
    "smallserial": "smallint",
    "int4": "integer",
    "integer": "integer",
    "serial": "integer",
    "int8": "bigint",
    "bigint": "bigint",
    "bigserial": "bigint",
    "float4": "real",
    "float": "real",
    "float8": "double precision",
    "double": "double precision",
    "numeric": "numeric",
    "decimal": "numeric",
    "bool": "boolean",
    "varchar": "varchar",
    "text": "text",
    "citext": "citext",
    "bpchar": "char",
    "char": "char",
    "bytea": "bytea",
    "binary": "bytea",
    "timestamp": "timestamptz",
    "timestamptz": "timestamptz",
    "date": "date",
    "time": "time",
    "uuid": "uuid",
    "json": "json",
    "jsonb": "jsonb",
    "inet": "inet",
}

_RUST_TYPE_MAP: dict[str, str] = {
    "i8": "smallint",
    "i16": "smallint",
    "u8": "smallint",
    "u16": "smallint",
    "i32": "integer",
    "u32": "integer",
    "i64": "bigint",
    "u64": "bigint",
    "isize": "bigint",
    "usize": "bigint",
    "f32": "real",
    "f64": "double precision",
    "bool": "boolean",
    "string": "text",
    "str": "text",
    "uuid": "uuid",
    "naive_date": "date",
    "naivedate": "date",
    "naivedatetime": "timestamptz",
    "naive_date_time": "timestamptz",
    "datetime": "timestamptz",
    "naivetime": "time",
    "decimal": "numeric",
    "bigdecimal": "numeric",
    "value": "jsonb",
    "json": "jsonb",
    "vec<u8>": "bytea",
}

_DIESEL_HINT_RE = re.compile(r"\bdiesel\b|\bjoinable!\s*\(|\b(?:Queryable|Selectable|Identifiable|Insertable|AsChangeset)\b")
_SQLX_HINT_RE = re.compile(r"\bsqlx\b|\bFromRow\b")

_DIESEL_TABLE_MACRO_RE = re.compile(r"(?:\bdiesel\s*::\s*)?table!\s*\{")
_DIESEL_TABLE_HDR_RE = re.compile(
    r"^(?:(?:#\[[^\]]*\]\s*)*)(?:([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]+)\)\s*\{"
)
_DIESEL_COL_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)\s*->\s*([A-Za-z0-9_:<>(),\s]+?)\s*,?\s*$")
_DIESEL_JOINABLE_RE = re.compile(
    r"(?:\bdiesel\s*::\s*)?joinable!\s*\(\s*([A-Za-z_][A-Za-z0-9_:]*)\s*->\s*([A-Za-z_][A-Za-z0-9_:]*)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*\)"
)

_STRUCT_DECL_RE = re.compile(
    r"\b(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Z][A-Za-z0-9_]*)(?:\s*<[^>]*>)?\s*\{"
)
_DERIVE_ATTR_RE = re.compile(r"#\[derive\s*\(([^)]*)\)\s*\]")
_DIESEL_TABLE_NAME_ATTR_RE = re.compile(
    r"""#\[(?:diesel\s*\(\s*table_name\s*=\s*|table_name\s*=\s*"?)([A-Za-z_][A-Za-z0-9_:."]*)"?\s*\)?\]"""
)
_SQLX_TABLE_NAME_ATTR_RE = re.compile(r"""#\[sqlx\s*\([^)]*\btable_name\s*=\s*"([^"]+)"[^)]*\)\s*\]""")
_DIESEL_BELONGS_TO_RE = re.compile(
    r"""#\[(?:diesel\s*\(\s*)?belongs_to\s*\(\s*([A-Z][A-Za-z0-9_:]*)(?:\s*,\s*foreign_key\s*=\s*([A-Za-z_][A-Za-z0-9_]*))?"""
)
_SQL_NAME_ATTR_RE = re.compile(r"""#\[sql_name\s*=\s*"([^"]+)"\s*\]""")
_COL_RENAME_ATTR_RE = re.compile(
    r"""#\[(?:sqlx\s*\([^)]*\brename\s*=\s*"([^"]+)"|diesel\s*\([^)]*\bcolumn_name\s*=\s*([A-Za-z_][A-Za-z0-9_]*))"""
)
_FIELD_DECL_RE = re.compile(
    r"^(?:pub(?:\([^)]*\))?\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.+?)\s*,?\s*$"
)
_SQLX_QUERY_AS_RE = re.compile(
    r"""\bsqlx\s*::\s*query_as(?:_unchecked)?!\s*\(\s*([A-Z][A-Za-z0-9_:]*)\s*,\s*(r#*"[\s\S]*?"#*|"[^"\n]*")"""
)
_SQL_TBL_REF_RE = re.compile(
    r"""\b(?:FROM|JOIN|INTO|UPDATE)\s+(?:[A-Za-z_][A-Za-z0-9_]*\.)?["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?""",
    re.IGNORECASE,
)

_DIESEL_DERIVES = frozenset({"Queryable", "QueryableByName", "Selectable", "Insertable", "AsChangeset", "Identifiable"})
_DIESEL_PRIMARY_DERIVES = frozenset({"Queryable", "QueryableByName", "Selectable", "Identifiable"})


def _line_of(text: str, pos: int) -> int:
    return text.count("\n", 0, max(0, pos)) + 1


def _match_raw_string_start(text: str, idx: int, limit: int) -> tuple[int, int] | None:
    if text[idx] != "r" or (idx > 0 and (text[idx - 1].isalnum() or text[idx - 1] == "_")):
        return None
    j = idx + 1
    while j < limit and text[j] == "#":
        j += 1
    if j < limit and text[j] == '"':
        return j - (idx + 1), j + 1
    return None


def _advance_raw_string(text: str, idx: int, hashes: int, limit: int) -> int | None:
    if text[idx] != '"':
        return None
    k = idx + 1
    matched = 0
    while k < limit and text[k] == "#" and matched < hashes:
        matched += 1
        k += 1
    return k if matched == hashes else None


def _strip_rust_comments_preserve_lines(text: str) -> str:
    """Xoá chú thích `//` và `/* ... */` (hỗ trợ comment lồng) ngoài chuỗi Rust, giữ nguyên số dòng."""
    out: list[str] = []
    i, n = 0, len(text)
    in_dq = False
    escaped = False
    raw_hashes: int | None = None
    block_depth = 0
    while i < n:
        ch = text[i]
        if block_depth > 0:
            if text.startswith("/*", i):
                out.append("  ")
                block_depth += 1
                i += 2
            elif text.startswith("*/", i):
                out.append("  ")
                block_depth -= 1
                i += 2
            else:
                out.append("\n" if ch == "\n" else " ")
                i += 1
            continue
        if raw_hashes is not None:
            end_raw = _advance_raw_string(text, i, raw_hashes, n)
            if end_raw is not None:
                out.append(text[i:end_raw])
                raw_hashes = None
                i = end_raw
                continue
            out.append(ch)
            i += 1
            continue
        if in_dq:
            out.append(ch)
            escaped = (not escaped) and ch == "\\"
            if not escaped and ch == '"':
                in_dq = False
            i += 1
            continue
        if ch == "'" and i + 2 < n and (text[i + 2] == "'" or (text[i + 1] == "\\" and i + 3 < n and text[i + 3] == "'")):
            step = 4 if text[i + 1] == "\\" else 3
            out.append(text[i : i + step])
            i += step
            continue
        raw_start = _match_raw_string_start(text, i, n)
        if raw_start is not None:
            raw_hashes, next_i = raw_start
            out.append(text[i:next_i])
            i = next_i
            continue
        if ch == '"':
            in_dq = True
            out.append(ch)
            i += 1
        elif text.startswith("//", i):
            while i < n and text[i] != "\n":
                out.append(" ")
                i += 1
        elif text.startswith("/*", i):
            out.append("  ")
            block_depth = 1
            i += 2
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def _find_matching_brace(text: str, open_pos: int) -> int:
    depth = 0
    i, n = open_pos, len(text)
    in_dq = False
    escaped = False
    raw_hashes: int | None = None
    while i < n:
        ch = text[i]
        if raw_hashes is not None:
            if ch == '"':
                hashes = 0
                j = i + 1
                while j < n and text[j] == "#" and hashes < raw_hashes:
                    hashes += 1
                    j += 1
                if hashes == raw_hashes:
                    raw_hashes = None
                    i = j
                    continue
            i += 1
            continue
        if in_dq:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_dq = False
        elif ch == "r" and (i == 0 or not (text[i - 1].isalnum() or text[i - 1] == "_")):
            j = i + 1
            while j < n and text[j] == "#":
                j += 1
            if j < n and text[j] == '"':
                raw_hashes = j - (i + 1)
                i = j + 1
                continue
        elif ch == '"':
            in_dq = True
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def _pluralize_snake(name: str) -> str:
    short = name.rsplit("::", 1)[-1]
    snake = camel_to_snake(short)
    parts = snake.split("_")
    last = parts[-1]
    if last.endswith(("s", "x", "z", "ch", "sh")):
        parts[-1] = last + "es"
    elif len(last) > 1 and last.endswith("y") and last[-2] not in "aeiou":
        parts[-1] = last[:-1] + "ies"
    else:
        parts[-1] = last + "s"
    return "_".join(parts)


def _unquote_rust_str(raw: str) -> str | None:
    s = raw.strip()
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        return s[1:-1]
    if s.startswith("r"):
        j = 1
        while j < len(s) and s[j] == "#":
            j += 1
        hashes = j - 1
        if j < len(s) and s[j] == '"' and s.endswith('"' + "#" * hashes) and len(s) > j + hashes:
            return s[j + 1 : len(s) - 1 - hashes]
    return None


def _map_diesel_type(raw_type: str) -> tuple[str, bool]:
    """Trả `(sql_type, is_nullable)` từ kiểu Diesel `Nullable<Varchar>`, `Int4`, ..."""
    t = raw_type.strip().rstrip(",")
    nullable = False
    while True:
        m_wrap = re.match(r"^(?:diesel::sql_types::)?(Nullable|Unsigned|Array)\s*<\s*(.+)\s*>$", t)
        if not m_wrap:
            break
        wrapper, inner = m_wrap.group(1), m_wrap.group(2).strip()
        if wrapper == "Nullable":
            nullable = True
            t = inner
        elif wrapper == "Unsigned":
            t = inner
        elif wrapper == "Array":
            base, _ = _map_diesel_type(inner)
            return f"{base}[]", nullable
    leaf = t.rsplit("::", 1)[-1].strip().lower()
    return _DIESEL_TYPE_MAP.get(leaf, leaf), nullable


def _map_rust_type(raw_type: str) -> tuple[str, bool]:
    t = raw_type.strip()
    nullable = False
    m_opt = re.match(r"^(?:std::option::)?Option\s*<\s*(.+)\s*>$", t)
    if m_opt:
        nullable = True
        t = m_opt.group(1).strip()
    t = re.sub(r"^&(?:'[A-Za-z_][A-Za-z0-9_]*\s+)?", "", t).strip()
    low = t.lower()
    if low in _RUST_TYPE_MAP:
        return _RUST_TYPE_MAP[low], nullable
    base_generic = t.split("<", 1)[0].strip().rsplit("::", 1)[-1].lower()
    return _RUST_TYPE_MAP.get(base_generic, base_generic), nullable


def _extract_diesel_tables(clean: str, rel_path: str | None, out: DbSchemaExtraction) -> None:
    has_diesel_hint = bool(_DIESEL_HINT_RE.search(clean))
    for m in _DIESEL_TABLE_MACRO_RE.finditer(clean):
        if "diesel" not in m.group(0) and not has_diesel_hint:
            continue
        open_outer = m.end() - 1
        close_outer = _find_matching_brace(clean, open_outer)
        if close_outer == -1:
            continue
        outer_body = clean[open_outer + 1 : close_outer].strip()
        m_hdr = _DIESEL_TABLE_HDR_RE.match(outer_body)
        if not m_hdr:
            continue
        schema = m_hdr.group(1) or "public"
        tbl_name = m_hdr.group(2)
        m_sql_tbl = _SQL_NAME_ATTR_RE.search(outer_body[: m_hdr.start(2)])
        if m_sql_tbl:
            schema, tbl_name = split_schema_table(m_sql_tbl.group(1), schema)
        pk_cols = {p.strip() for p in m_hdr.group(3).split(",") if p.strip()}

        inner_open_rel = outer_body.find("{", m_hdr.end() - 1)
        inner_close_rel = _find_matching_brace(outer_body, inner_open_rel) if inner_open_rel != -1 else -1
        if inner_open_rel == -1 or inner_close_rel == -1:
            continue
        inner_body = outer_body[inner_open_rel + 1 : inner_close_rel]

        table = ParsedTable(
            schema=schema,
            name=tbl_name,
            kind="table",
            source="orm",
            file=rel_path,
            line_start=_line_of(clean, m.start()),
            line_end=_line_of(clean, close_outer),
        )
        pending_col_name: str | None = None
        for raw_line in inner_body.splitlines():
            stripped = raw_line.strip()
            if not stripped:
                continue
            m_sn = _SQL_NAME_ATTR_RE.search(stripped)
            if m_sn:
                pending_col_name = m_sn.group(1)
                continue
            if stripped.startswith("#["):
                continue
            mc = _DIESEL_COL_RE.match(stripped)
            if not mc:
                pending_col_name = None
                continue
            rust_col, raw_ty = mc.group(1), mc.group(2)
            col_name = pending_col_name or rust_col
            pending_col_name = None
            sql_ty, is_nullable = _map_diesel_type(raw_ty)
            is_pk = rust_col in pk_cols or col_name in pk_cols
            if is_pk:
                is_nullable = False
            is_serial = "serial" in raw_ty.lower()
            table.upsert_column(
                ParsedColumn(
                    name=col_name,
                    data_type=sql_ty,
                    is_pk=is_pk,
                    is_nullable=is_nullable,
                    default_value="generated" if (is_pk or is_serial) else None,
                    default_origin="db" if (is_pk or is_serial) else None,
                )
            )
        if table.columns:
            existing = out.tables.get(table.full_name.lower())
            if existing is not None and existing.model_name and not table.model_name:
                table.model_name = existing.model_name
            out.add_table(table)


def _extract_diesel_joinables(clean: str, rel_path: str | None, out: DbSchemaExtraction) -> None:
    for m in _DIESEL_JOINABLE_RE.finditer(clean):
        src_raw = m.group(1).rsplit("::", 1)[-1]
        dst_raw = m.group(2).rsplit("::", 1)[-1]
        fk_col = m.group(3)
        src_tbl = out.find_table(src_raw)
        dst_tbl = out.find_table(dst_raw)
        src_full = src_tbl.full_name if src_tbl is not None else make_full_name("public", src_raw)
        dst_full = dst_tbl.full_name if dst_tbl is not None else make_full_name("public", dst_raw)
        if src_tbl is not None:
            col_obj = src_tbl.get_column(fk_col)
            if col_obj is not None:
                col_obj.is_fk = True
        out.foreign_keys.append(
            ParsedForeignKey(
                source_table=src_full,
                source_column=fk_col,
                target_table=dst_full,
                target_column=dst_tbl.primary_key_column() if dst_tbl is not None else None,
                file=rel_path,
                line=_line_of(clean, m.start()),
                source="orm",
            )
        )


def _preceding_attributes(lines: list[str], struct_line_idx: int) -> list[str]:
    attrs: list[str] = []
    for idx in range(struct_line_idx - 1, max(-1, struct_line_idx - 15), -1):
        stripped = lines[idx].strip()
        if not stripped:
            continue
        if stripped.startswith("#[") or (attrs and not stripped.endswith((";", "}", "{"))):
            attrs.append(stripped)
        else:
            break
    return list(reversed(attrs))


def _collect_sqlx_query_as_tables(clean: str) -> dict[str, str]:
    """Thu thập ánh xạ `StructName -> sql_table` từ `sqlx::query_as!(StructName, "... FROM tbl ...")`."""
    mapping: dict[str, str] = {}
    for m in _SQLX_QUERY_AS_RE.finditer(clean):
        model = m.group(1).rsplit("::", 1)[-1]
        sql_text = _unquote_rust_str(m.group(2)) or ""
        m_tbl = _SQL_TBL_REF_RE.search(sql_text)
        if m_tbl:
            mapping.setdefault(model, m_tbl.group(1))
    return mapping


def _parse_struct_derives(attr_block: str) -> set[str]:
    derives: set[str] = set()
    for dm in _DERIVE_ATTR_RE.finditer(attr_block):
        for item in dm.group(1).split(","):
            tok = item.strip().rsplit("::", 1)[-1]
            if tok:
                derives.add(tok)
    return derives


def _resolve_struct_table_name(
    struct_name: str,
    attr_block: str,
    is_sqlx_model: bool,
    sqlx_query_tables: dict[str, str],
) -> tuple[str, str]:
    explicit_tbl: str | None = None
    m_dt = _DIESEL_TABLE_NAME_ATTR_RE.search(attr_block)
    m_st = _SQLX_TABLE_NAME_ATTR_RE.search(attr_block)
    if m_dt:
        explicit_tbl = m_dt.group(1).strip('"').rsplit("::", 1)[-1]
    elif m_st:
        explicit_tbl = m_st.group(1)
    elif is_sqlx_model and struct_name in sqlx_query_tables:
        explicit_tbl = sqlx_query_tables[struct_name]
    return split_schema_table(explicit_tbl, "public") if explicit_tbl else ("public", _pluralize_snake(struct_name))


def _populate_struct_columns(table: ParsedTable, body: str) -> None:
    pending_col: str | None = None
    for raw_line in body.splitlines():
        stripped = raw_line.strip()
        if not stripped:
            continue
        m_rn = _COL_RENAME_ATTR_RE.search(stripped)
        if m_rn:
            pending_col = m_rn.group(1) or m_rn.group(2)
            continue
        if stripped.startswith("#["):
            continue
        mf = _FIELD_DECL_RE.match(stripped)
        if not mf:
            pending_col = None
            continue
        fname, ftype = mf.group(1), mf.group(2)
        col_name = pending_col or fname
        pending_col = None
        sql_ty, is_nullable = _map_rust_type(ftype)
        is_pk = col_name == "id"
        if is_pk:
            is_nullable = False
        table.upsert_column(
            ParsedColumn(
                name=col_name,
                data_type=sql_ty,
                is_pk=is_pk,
                is_nullable=is_nullable,
                default_value="generated" if is_pk else None,
                default_origin="db" if is_pk else None,
            )
        )


def _record_diesel_belongs_to(
    attr_block: str,
    schema: str,
    full_name: str,
    existing: ParsedTable | None,
    rel_path: str | None,
    start_line: int,
    out: DbSchemaExtraction,
) -> None:
    for mb in _DIESEL_BELONGS_TO_RE.finditer(attr_block):
        parent_cls = mb.group(1).rsplit("::", 1)[-1]
        fk_col = mb.group(2) or f"{camel_to_snake(parent_cls)}_id"
        if existing is not None:
            col_obj = existing.get_column(fk_col)
            if col_obj is not None:
                col_obj.is_fk = True
        target_tbl = next((t for t in out.tables.values() if t.model_name == parent_cls), None)
        target_full = target_tbl.full_name if target_tbl is not None else make_full_name(schema, _pluralize_snake(parent_cls))
        out.foreign_keys.append(
            ParsedForeignKey(
                source_table=full_name,
                source_column=fk_col,
                target_table=target_full,
                target_column=target_tbl.primary_key_column() if target_tbl is not None else None,
                file=rel_path,
                line=start_line,
                source="orm",
            )
        )


def _extract_rust_structs(clean: str, rel_path: str | None, out: DbSchemaExtraction) -> None:
    lines = clean.splitlines()
    has_sqlx = bool(_SQLX_HINT_RE.search(clean))
    has_diesel = bool(_DIESEL_HINT_RE.search(clean))
    if not has_sqlx and not has_diesel:
        return
    sqlx_query_tables = _collect_sqlx_query_as_tables(clean) if "sqlx" in clean else {}

    for m in _STRUCT_DECL_RE.finditer(clean):
        struct_name = m.group(1)
        open_b = m.end() - 1
        close_b = _find_matching_brace(clean, open_b)
        if close_b == -1:
            continue
        start_line = _line_of(clean, m.start())
        end_line = _line_of(clean, close_b)
        attr_block = "\n".join(_preceding_attributes(lines, start_line - 1))
        derives = _parse_struct_derives(attr_block)

        is_diesel_model = bool(derives & _DIESEL_DERIVES) or "diesel(" in attr_block
        is_sqlx_model = "FromRow" in derives and ("sqlx" in clean or struct_name in sqlx_query_tables)
        if not is_diesel_model and not is_sqlx_model:
            continue

        schema, tbl_name = _resolve_struct_table_name(struct_name, attr_block, is_sqlx_model, sqlx_query_tables)
        full_name = make_full_name(schema, tbl_name)
        existing = out.tables.get(full_name.lower())
        is_primary_diesel = bool(derives & _DIESEL_PRIMARY_DERIVES)

        if existing is not None:
            if existing.model_name is None or is_primary_diesel:
                existing.model_name = struct_name
        else:
            table = ParsedTable(
                schema=schema,
                name=tbl_name,
                kind="table",
                source="orm",
                file=rel_path,
                line_start=start_line,
                line_end=end_line,
                model_name=struct_name,
            )
            _populate_struct_columns(table, clean[open_b + 1 : close_b])
            if table.columns:
                out.add_table(table)
                existing = table

        _record_diesel_belongs_to(attr_block, schema, full_name, existing, rel_path, start_line, out)


def extract_rust_orm(text: str, rel_path: str | None, out: DbSchemaExtraction) -> None:
    """Trích xuất lược đồ Diesel & SQLx từ tệp `.rs` (luôn gắn `source='orm'`)."""
    clean = _strip_rust_comments_preserve_lines(text)
    if "table!" in clean:
        _extract_diesel_tables(clean, rel_path, out)
    if "joinable!" in clean:
        _extract_diesel_joinables(clean, rel_path, out)
    if "struct " in clean:
        _extract_rust_structs(clean, rel_path, out)
    if rel_path is not None:
        for fk in out.foreign_keys:
            if fk.file == rel_path and fk.source == "orm" and fk.target_column is None:
                tgt = out.find_table(fk.target_table)
                if tgt is not None:
                    fk.target_table = tgt.full_name
                    fk.target_column = tgt.primary_key_column()


def resolve_rust_foreign_keys(out: DbSchemaExtraction) -> None:
    """Giải quyết lại tên bảng đích và cột khoá ngoại cho Diesel xuyên tệp."""
    by_model: dict[str, ParsedTable] = {t.model_name: t for t in out.tables.values() if t.model_name}
    deduped: list[ParsedForeignKey] = []
    seen: set[tuple[str, str, str]] = set()
    for fk in out.foreign_keys:
        if fk.source == "orm":
            src_tbl = out.find_table(fk.source_table)
            if src_tbl is not None:
                fk.source_table = src_tbl.full_name
                col = src_tbl.get_column(fk.source_column)
                if col is not None:
                    col.is_fk = True
            existing = out.find_table(fk.target_table)
            if existing is None:
                raw_tbl = fk.target_table.rsplit(".", 1)[-1]
                for model_name, tbl in by_model.items():
                    if _pluralize_snake(model_name) == raw_tbl or camel_to_snake(model_name) == raw_tbl:
                        existing = tbl
                        break
            if existing is not None:
                fk.target_table = existing.full_name
                if fk.target_column is None:
                    fk.target_column = existing.primary_key_column()
        key = (fk.source_table.lower(), fk.source_column.lower(), fk.target_table.lower())
        if key not in seen:
            seen.add(key)
            deduped.append(fk)
    out.foreign_keys = deduped
