"""Trích xuất lược đồ ORM PHP (Eloquent Model) & di trú Laravel (`Schema::create`/`Schema::table` + `Blueprint`)."""
from __future__ import annotations

import re

from nexgraph_engine.indexing.db.models import (
    DbSchemaExtraction,
    ParsedColumn,
    ParsedForeignKey,
    ParsedIndex,
    ParsedTable,
    camel_to_snake,
    make_full_name,
    normalize_action,
    split_schema_table,
)

_ELOQUENT_CLASS_RE = re.compile(
    r"\bclass\s+(?P<name>[A-Z][A-Za-z0-9_]*)\s+extends\s+(?:[A-Za-z0-9_\\]+\\)*"
    r"(?P<base>Model|Authenticatable|Pivot)\b"
)
_CUSTOM_ELOQUENT_CLASS_RE = re.compile(
    r"\bclass\s+(?P<name>[A-Z][A-Za-z0-9_]*)\s+extends\s+(?:[A-Za-z0-9_\\]+\\)*(?P<base>[A-Z][A-Za-z0-9_]*)\b"
)
_PROP_TABLE_RE = re.compile(r"\bprotected\s+\$table\s*=\s*['\"]([^'\"]+)['\"]")
_PROP_PK_RE = re.compile(r"\bprotected\s+\$primaryKey\s*=\s*(null|['\"]([^'\"]+)['\"])")
_PROP_KEY_TYPE_RE = re.compile(r"\bprotected\s+\$keyType\s*=\s*['\"]([^'\"]+)['\"]")
_PROP_FILLABLE_RE = re.compile(r"\bprotected\s+\$fillable\s*=\s*\[([^\]]*)\]", re.DOTALL)
_PROP_CASTS_RE = re.compile(
    r"\b(?:protected\s+\$casts\s*=\s*|function\s+casts\s*\([^)]*\)\s*(?::\s*array\s*)?\{[\s\S]{0,80}?return\s+)\[([^\]]*)\]",
    re.DOTALL,
)
_SOFT_DELETES_RE = re.compile(r"\buse\s+(?:[A-Za-z0-9_\\]+\\)*SoftDeletes\b")

_BELONGS_TO_RE = re.compile(
    r"\$this\s*->\s*belongsTo\s*\(\s*([A-Za-z_\\][A-Za-z0-9_\\]*)::class"
    r"(?:\s*,\s*['\"]([^'\"]+)['\"])?(?:\s*,\s*['\"]([^'\"]+)['\"])?"
)
_HAS_MANY_ONE_RE = re.compile(
    r"\$this\s*->\s*(?:hasMany|hasOne)\s*\(\s*([A-Za-z_\\][A-Za-z0-9_\\]*)::class"
    r"(?:\s*,\s*['\"]([^'\"]+)['\"])?(?:\s*,\s*['\"]([^'\"]+)['\"])?"
)

_SCHEMA_CALL_RE = re.compile(
    r"\bSchema\s*::(?:\s*connection\s*\([^)]*\)\s*->\s*)?(create|table)\s*\(\s*['\"]([^'\"]+)['\"]\s*,\s*function\s*\(\s*(?:Blueprint\s+)?(\$[A-Za-z_][A-Za-z0-9_]*)"
)

_BLUEPRINT_TYPE_MAP: dict[str, str] = {
    "id": "bigint",
    "bigincrements": "bigint",
    "increments": "integer",
    "mediumincrements": "integer",
    "smallincrements": "smallint",
    "tinyincrements": "smallint",
    "foreignid": "bigint",
    "foreignidfor": "bigint",
    "foreignuuid": "uuid",
    "foreignulid": "varchar(26)",
    "uuid": "uuid",
    "ulid": "varchar(26)",
    "string": "varchar",
    "char": "char",
    "text": "text",
    "mediumtext": "text",
    "longtext": "text",
    "tinytext": "text",
    "integer": "integer",
    "int": "integer",
    "unsignedinteger": "integer",
    "biginteger": "bigint",
    "unsignedbiginteger": "bigint",
    "smallinteger": "smallint",
    "unsignedsmallinteger": "smallint",
    "tinyinteger": "smallint",
    "unsignedtinyinteger": "smallint",
    "mediuminteger": "integer",
    "boolean": "boolean",
    "decimal": "numeric",
    "float": "real",
    "double": "double precision",
    "date": "date",
    "datetime": "timestamptz",
    "datetimetz": "timestamptz",
    "timestamp": "timestamptz",
    "timestamptz": "timestamptz",
    "time": "time",
    "timetz": "time",
    "year": "smallint",
    "json": "json",
    "jsonb": "jsonb",
    "binary": "bytea",
    "enum": "text",
    "set": "text",
    "ipaddress": "inet",
    "macaddress": "macaddr",
}

_CAST_TYPE_MAP: dict[str, str] = {
    "bool": "boolean",
    "boolean": "boolean",
    "int": "integer",
    "integer": "integer",
    "float": "double precision",
    "double": "double precision",
    "real": "real",
    "decimal": "numeric",
    "string": "text",
    "array": "jsonb",
    "json": "jsonb",
    "object": "jsonb",
    "collection": "jsonb",
    "date": "date",
    "datetime": "timestamptz",
    "immutable_date": "date",
    "immutable_datetime": "timestamptz",
    "timestamp": "timestamptz",
}

_AUTOGEN_METHODS = frozenset({"id", "bigincrements", "increments", "mediumincrements", "smallincrements", "tinyincrements"})


def _line_of(text: str, pos: int) -> int:
    return text.count("\n", 0, max(0, pos)) + 1


def _strip_php_comments(text: str) -> str:
    out: list[str] = []
    i, n = 0, len(text)
    in_quote: str | None = None
    escaped = False
    while i < n:
        ch = text[i]
        if in_quote is not None:
            out.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == in_quote:
                in_quote = None
            i += 1
            continue
        if ch in ("'", '"'):
            in_quote = ch
            out.append(ch)
            i += 1
        elif (ch == "/" and i + 1 < n and text[i + 1] == "/") or ch == "#":
            while i < n and text[i] != "\n":
                out.append(" ")
                i += 1
        elif ch == "/" and i + 1 < n and text[i + 1] == "*":
            out.append("  ")
            i += 2
            while i < n:
                if text[i] == "*" and i + 1 < n and text[i + 1] == "/":
                    out.append("  ")
                    i += 2
                    break
                out.append("\n" if text[i] == "\n" else " ")
                i += 1
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def _find_matching_brace(text: str, open_pos: int) -> int:
    depth = 0
    in_quote: str | None = None
    escaped = False
    for i in range(open_pos, len(text)):
        ch = text[i]
        if in_quote is not None:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == in_quote:
                in_quote = None
            continue
        if ch in ("'", '"'):
            in_quote = ch
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return i
    return -1


def _pluralize_snake(name: str) -> str:
    snake = camel_to_snake(name)
    parts = snake.split("_")
    last = parts[-1]
    if last.endswith(("s", "x", "z", "ch", "sh")):
        parts[-1] = last + "es"
    elif len(last) > 1 and last.endswith("y") and last[-2] not in "aeiou":
        parts[-1] = last[:-1] + "ies"
    else:
        parts[-1] = last + "s"
    return "_".join(parts)


def _short_cls(raw: str) -> str:
    return raw.strip().rsplit("\\", 1)[-1]


def _map_cast_type(raw: str) -> str:
    low = raw.strip().lower().split(":", 1)[0]
    return _CAST_TYPE_MAP.get(low, "text")


def _parse_eloquent_casts(body: str) -> dict[str, str]:
    casts: dict[str, str] = {}
    m = _PROP_CASTS_RE.search(body)
    if not m:
        return casts
    for entry in re.finditer(r"['\"]([A-Za-z_][A-Za-z0-9_]*)['\"]\s*=>\s*['\"]([^'\"]+)['\"]", m.group(1)):
        casts[entry.group(1)] = _map_cast_type(entry.group(2))
    return casts


def _extract_eloquent_models(clean: str, rel_path: str | None, out: DbSchemaExtraction) -> list[tuple[str, str, str, str | None, int]]:
    """Trích xuất các model Eloquent (`source='orm'`), trả danh sách pending `hasMany`/`hasOne` FKs."""
    pending_inverse_fks: list[tuple[str, str, str, str | None, int]] = []
    matches = list(_ELOQUENT_CLASS_RE.finditer(clean))
    if not matches and ("$fillable" in clean or "belongsTo(" in clean or "hasMany(" in clean):
        matches = list(_CUSTOM_ELOQUENT_CLASS_RE.finditer(clean))

    for cm in matches:
        cls_name = cm.group("name")
        open_b = clean.find("{", cm.end())
        if open_b == -1:
            continue
        close_b = _find_matching_brace(clean, open_b)
        if close_b == -1:
            continue
        body = clean[open_b + 1 : close_b]
        ls = _line_of(clean, cm.start())
        le = max(ls, _line_of(clean, close_b))

        m_tbl = _PROP_TABLE_RE.search(body)
        if m_tbl:
            schema, tbl_name = split_schema_table(m_tbl.group(1), "public")
        else:
            schema, tbl_name = "public", _pluralize_snake(cls_name)

        table = ParsedTable(
            schema=schema,
            name=tbl_name,
            kind="table",
            source="orm",
            file=rel_path,
            line_start=ls,
            line_end=le,
            model_name=cls_name,
        )

        m_pk = _PROP_PK_RE.search(body)
        pk_name: str | None = "id"
        if m_pk:
            pk_name = None if m_pk.group(1) == "null" else m_pk.group(2)
        m_kt = _PROP_KEY_TYPE_RE.search(body)
        pk_type = "varchar" if (m_kt and m_kt.group(1).lower() == "string") else "bigint"

        if pk_name:
            table.upsert_column(
                ParsedColumn(
                    name=pk_name,
                    data_type=pk_type,
                    is_pk=True,
                    is_nullable=False,
                    default_value="generated" if pk_type == "bigint" else None,
                    default_origin="db" if pk_type == "bigint" else None,
                )
            )

        casts = _parse_eloquent_casts(body)
        m_fill = _PROP_FILLABLE_RE.search(body)
        if m_fill:
            for col in re.findall(r"['\"]([A-Za-z_][A-Za-z0-9_]*)['\"]", m_fill.group(1)):
                table.upsert_column(
                    ParsedColumn(
                        name=col,
                        data_type=casts.get(col, "text"),
                        is_nullable=True,
                    )
                )
        for col, ctype in casts.items():
            if table.get_column(col) is None:
                table.upsert_column(ParsedColumn(name=col, data_type=ctype, is_nullable=True))

        if _SOFT_DELETES_RE.search(body):
            table.upsert_column(ParsedColumn(name="deleted_at", data_type="timestamptz", is_nullable=True))

        for bm in _BELONGS_TO_RE.finditer(body):
            target_cls = _short_cls(bm.group(1))
            fk_col = bm.group(2) or f"{camel_to_snake(target_cls)}_id"
            owner_key = bm.group(3)
            lineno = _line_of(clean, open_b + 1 + bm.start())
            existing = table.get_column(fk_col)
            if existing is not None:
                existing.is_fk = True
            else:
                table.upsert_column(ParsedColumn(name=fk_col, data_type="bigint", is_fk=True, is_nullable=True))
            out.foreign_keys.append(
                ParsedForeignKey(
                    source_table=table.full_name,
                    source_column=fk_col,
                    target_table=make_full_name(schema, _pluralize_snake(target_cls)),
                    target_column=owner_key,
                    file=rel_path,
                    line=lineno,
                    source="orm",
                )
            )

        for hm in _HAS_MANY_ONE_RE.finditer(body):
            child_cls = _short_cls(hm.group(1))
            fk_col = hm.group(2) or f"{camel_to_snake(cls_name)}_id"
            local_key = hm.group(3) or pk_name
            lineno = _line_of(clean, open_b + 1 + hm.start())
            pending_inverse_fks.append((child_cls, fk_col, table.full_name, local_key, lineno))

        key = table.full_name.lower()
        existing_tbl = out.tables.get(key)
        if existing_tbl is not None and existing_tbl.source == "sql":
            if not existing_tbl.model_name:
                existing_tbl.model_name = cls_name
            for col in table.columns:
                if col.is_fk and (ex_col := existing_tbl.get_column(col.name)) is not None:
                    ex_col.is_fk = True
        else:
            out.add_table(table)
    return pending_inverse_fks


def _split_php_top_statements(body: str) -> list[tuple[int, str]]:
    """Tách thân hàm Blueprint thành từng câu lệnh kết thúc bằng `;` kèm offset bắt đầu."""
    out: list[tuple[int, str]] = []
    in_quote: str | None = None
    escaped = False
    paren = bracket = brace = 0
    start = 0
    for i, ch in enumerate(body):
        if in_quote is not None:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == in_quote:
                in_quote = None
            continue
        if ch in ("'", '"'):
            in_quote = ch
        elif ch == "(":
            paren += 1
        elif ch == ")":
            paren = max(0, paren - 1)
        elif ch == "[":
            bracket += 1
        elif ch == "]":
            bracket = max(0, bracket - 1)
        elif ch == "{":
            brace += 1
        elif ch == "}":
            brace = max(0, brace - 1)
        elif ch == ";" and paren == 0 and bracket == 0 and brace == 0:
            chunk = body[start:i].strip()
            if chunk:
                out.append((start, chunk))
            start = i + 1
    return out


def _blueprint_data_type(method: str, args_str: str) -> str:
    low = method.lower()
    if low == "string":
        m_len = re.search(r",\s*(\d+)", args_str)
        return f"varchar({m_len.group(1)})" if m_len else "varchar"
    if low == "decimal":
        m_dims = re.search(r",\s*(\d+)\s*,\s*(\d+)", args_str)
        return f"numeric({m_dims.group(1)},{m_dims.group(2)})" if m_dims else "numeric"
    return _BLUEPRINT_TYPE_MAP.get(low, low)


def _infer_constrained_table(col_name: str, explicit_arg: str | None) -> str:
    if explicit_arg:
        return explicit_arg
    base = col_name[:-3] if col_name.endswith("_id") and len(col_name) > 3 else col_name
    return _pluralize_snake(base)


def _parse_blueprint_modifiers(chain_tail: str) -> tuple[bool, bool, bool, str | None, bool, str | None, str | None]:
    """Trả `(is_nullable, is_unique, is_pk, default_val, has_index, on_del, on_upd)`."""
    is_nullable = bool(re.search(r"->\s*nullable\s*\(\s*(?:true\s*)?\)", chain_tail, re.IGNORECASE))
    is_unique = bool(re.search(r"->\s*unique\s*\(", chain_tail))
    is_pk = bool(re.search(r"->\s*primary\s*\(", chain_tail))
    has_index = bool(re.search(r"->\s*index\s*\(", chain_tail))

    default_val: str | None = None
    m_def = re.search(r"->\s*default\s*\(\s*([^)]+?)\s*\)", chain_tail)
    if m_def:
        default_val = m_def.group(1).strip().strip("'\"")

    on_del: str | None = None
    if re.search(r"->\s*cascadeOnDelete\s*\(", chain_tail):
        on_del = "CASCADE"
    elif re.search(r"->\s*nullOnDelete\s*\(", chain_tail):
        on_del = "SET NULL"
    elif re.search(r"->\s*restrictOnDelete\s*\(", chain_tail):
        on_del = "RESTRICT"
    else:
        m_od = re.search(r"->\s*onDelete\s*\(\s*['\"]([^'\"]+)['\"]\s*\)", chain_tail)
        if m_od:
            on_del = normalize_action(m_od.group(1))

    on_upd: str | None = None
    if re.search(r"->\s*cascadeOnUpdate\s*\(", chain_tail):
        on_upd = "CASCADE"
    else:
        m_ou = re.search(r"->\s*onUpdate\s*\(\s*['\"]([^'\"]+)['\"]\s*\)", chain_tail)
        if m_ou:
            on_upd = normalize_action(m_ou.group(1))

    return is_nullable, is_unique, is_pk, default_val, has_index, on_del, on_upd


def _extract_first_call_bounds(stmt: str, open_p: int) -> int:
    depth = 0
    in_q: str | None = None
    escaped = False
    for i in range(open_p, len(stmt)):
        ch = stmt[i]
        if in_q is not None:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == in_q:
                in_q = None
            continue
        if ch in ("'", '"'):
            in_q = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return i
    return -1


def _apply_blueprint_index_or_pk(table: ParsedTable, low: str, args_str: str) -> None:
    cols = re.findall(r"['\"]([A-Za-z_][A-Za-z0-9_]*)['\"]", args_str.split("]", 1)[0])
    if low == "primary":
        for cname in cols:
            c = table.get_column(cname)
            if c is not None:
                c.is_pk = True
                c.is_nullable = False
        return
    if cols:
        m_idx_name = re.search(r",\s*['\"]([A-Za-z_][A-Za-z0-9_]*)['\"]\s*$", args_str)
        idx_name = m_idx_name.group(1) if m_idx_name else f"idx_{table.name}_{'_'.join(cols)}"
        table.indexes.append(ParsedIndex(name=idx_name, columns=cols, is_unique=(low == "unique")))


def _apply_blueprint_foreign(
    table: ParsedTable,
    args_str: str,
    tail: str,
    lineno: int,
    rel_path: str | None,
    out: DbSchemaExtraction,
) -> None:
    m_src = re.search(r"['\"]([A-Za-z_][A-Za-z0-9_]*)['\"]", args_str)
    m_ref = re.search(r"->\s*references\s*\(\s*['\"]([A-Za-z_][A-Za-z0-9_]*)['\"]\s*\)", tail)
    m_on = re.search(r"->\s*on\s*\(\s*['\"]([A-Za-z_][A-Za-z0-9_.]*)['\"]\s*\)", tail)
    if not (m_src and m_on):
        return
    src_col = m_src.group(1)
    col_obj = table.get_column(src_col)
    if col_obj is not None:
        col_obj.is_fk = True
    _, _, _, _, _, on_del, on_upd = _parse_blueprint_modifiers(tail)
    _, tgt_tbl = split_schema_table(m_on.group(1), table.schema)
    out.foreign_keys.append(
        ParsedForeignKey(
            source_table=table.full_name,
            source_column=src_col,
            target_table=make_full_name(table.schema, tgt_tbl),
            target_column=m_ref.group(1) if m_ref else None,
            on_delete=normalize_action(on_del),
            on_update=normalize_action(on_upd),
            file=rel_path,
            line=lineno,
            source="sql",
        )
    )


def _extract_blueprint_col_name(low: str, args_str: str) -> tuple[str | None, str | None]:
    if low == "foreignidfor":
        m_cls = re.search(r"([A-Za-z_\\][A-Za-z0-9_\\]*)::class", args_str)
        m_explicit = re.search(r",\s*['\"]([A-Za-z_][A-Za-z0-9_]*)['\"]", args_str)
        if m_cls:
            short = _short_cls(m_cls.group(1))
            return (m_explicit.group(1) if m_explicit else f"{camel_to_snake(short)}_id"), _pluralize_snake(short)
        return None, None
    m_col = re.match(r"\s*['\"]([A-Za-z_][A-Za-z0-9_]*)['\"]", args_str)
    if m_col:
        return m_col.group(1), None
    return ("id", None) if low == "id" else (None, None)


def _apply_blueprint_statement(
    table: ParsedTable,
    stmt: str,
    var_name: str,
    lineno: int,
    rel_path: str | None,
    out: DbSchemaExtraction,
) -> None:
    prefix_re = re.match(rf"^{re.escape(var_name)}\s*->\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(", stmt)
    if not prefix_re:
        return
    method = prefix_re.group(1)
    low = method.lower()
    close_p = _extract_first_call_bounds(stmt, prefix_re.end() - 1)
    if close_p == -1:
        return
    args_str = stmt[prefix_re.end() : close_p]
    tail = stmt[close_p + 1 :]

    if low in ("timestamps", "timestampstz", "nullabletimestamps"):
        table.upsert_column(ParsedColumn(name="created_at", data_type="timestamptz", is_nullable=True))
        table.upsert_column(ParsedColumn(name="updated_at", data_type="timestamptz", is_nullable=True))
        return
    if low in ("softdeletes", "softdeletestz"):
        table.upsert_column(ParsedColumn(name="deleted_at", data_type="timestamptz", is_nullable=True))
        return
    if low == "remembertoken":
        table.upsert_column(ParsedColumn(name="remember_token", data_type="varchar(100)", is_nullable=True))
        return
    if low in ("index", "unique", "primary"):
        _apply_blueprint_index_or_pk(table, low, args_str)
        return
    if low == "foreign":
        _apply_blueprint_foreign(table, args_str, tail, lineno, rel_path, out)
        return
    if low in ("dropcolumn", "dropforeign", "dropindex", "dropunique", "renamecolumn"):
        return

    col_name, inferred_target_from_cls = _extract_blueprint_col_name(low, args_str)
    if not col_name:
        return

    is_nullable, is_unique, is_pk, default_val, has_index, on_del, on_upd = _parse_blueprint_modifiers(tail)
    if low in _AUTOGEN_METHODS:
        is_pk = True
        is_nullable = False
        default_val = default_val or "generated"
    if is_pk:
        is_nullable = False

    m_const = re.search(r"->\s*constrained\s*\(\s*(?:['\"]([^'\"]+)['\"])?\s*(?:,\s*['\"]([^'\"]+)['\"])?\s*\)", tail)
    is_fk = bool(m_const or low in ("foreignid", "foreignidfor", "foreignuuid", "foreignulid"))

    table.upsert_column(
        ParsedColumn(
            name=col_name,
            data_type=_blueprint_data_type(method, args_str),
            is_pk=is_pk,
            is_fk=is_fk,
            is_unique=is_unique,
            is_nullable=is_nullable,
            default_value=default_val,
            default_origin="db" if default_val is not None else None,
        )
    )
    if has_index:
        table.indexes.append(ParsedIndex(name=f"idx_{table.name}_{col_name}", columns=[col_name], is_unique=is_unique))

    if m_const:
        tgt_tbl = _infer_constrained_table(col_name, m_const.group(1) or inferred_target_from_cls)
        _, clean_tgt = split_schema_table(tgt_tbl, table.schema)
        out.foreign_keys.append(
            ParsedForeignKey(
                source_table=table.full_name,
                source_column=col_name,
                target_table=make_full_name(table.schema, clean_tgt),
                target_column=m_const.group(2) or "id",
                on_delete=normalize_action(on_del),
                on_update=normalize_action(on_upd),
                file=rel_path,
                line=lineno,
                source="sql",
            )
        )


_PHP_DOWN_METHOD_RE = re.compile(r"\bfunction\s+down\s*\([^)]*\)\s*(?::\s*[^{]+)?\{", re.IGNORECASE)


def _strip_php_down_methods(clean: str) -> str:
    """Xoá thân hàm `down()` trong migration Laravel để không làm sống lại bảng/cột đã xoá."""
    spans: list[tuple[int, int]] = []
    for m in _PHP_DOWN_METHOD_RE.finditer(clean):
        open_b = m.end() - 1
        close_b = _find_matching_brace(clean, open_b)
        if close_b != -1:
            spans.append((m.start(), close_b + 1))
    if not spans:
        return clean
    chars = list(clean)
    for start, end in spans:
        for i in range(start, end):
            if chars[i] != "\n":
                chars[i] = " "
    return "".join(chars)


def _extract_laravel_migrations(clean: str, rel_path: str | None, out: DbSchemaExtraction) -> None:
    """Trích xuất `Schema::create` / `Schema::table` với `Blueprint` (`source='sql'`)."""
    if "Schema" not in clean:
        return
    clean = _strip_php_down_methods(clean)
    for sm in _SCHEMA_CALL_RE.finditer(clean):
        raw_table, var_name = sm.group(2), sm.group(3)
        open_b = clean.find("{", sm.end())
        if open_b == -1:
            continue
        close_b = _find_matching_brace(clean, open_b)
        if close_b == -1:
            continue
        body = clean[open_b + 1 : close_b]
        ls = _line_of(clean, sm.start())
        le = max(ls, _line_of(clean, close_b))

        schema, tbl_name = split_schema_table(raw_table, "public")
        existing = out.tables.get(make_full_name(schema, tbl_name).lower())
        if existing is not None and existing.source == "sql":
            table = existing
        else:
            table = ParsedTable(
                schema=schema,
                name=tbl_name,
                kind="table",
                source="sql",
                file=rel_path,
                line_start=ls,
                line_end=le,
                model_name=existing.model_name if existing is not None else None,
            )
            out.add_table(table)

        for rel_off, stmt in _split_php_top_statements(body):
            lineno = _line_of(clean, open_b + 1 + rel_off)
            _apply_blueprint_statement(table, stmt, var_name, lineno, rel_path, out)


def extract_php_orm(text: str, rel_path: str | None, out: DbSchemaExtraction) -> None:
    """Trích xuất Eloquent Model (`source='orm'`) và Laravel migration (`source='sql'`) từ `.php`."""
    clean = _strip_php_comments(text)
    if "Schema" in clean:
        _extract_laravel_migrations(clean, rel_path, out)
    pending_inverse = _extract_eloquent_models(clean, rel_path, out)
    for child_cls, fk_col, parent_full, local_key, lineno in pending_inverse:
        child_tbl = next((t for t in out.tables.values() if t.model_name == child_cls), None)
        if child_tbl is None:
            continue
        existing_fk = any(
            fk.source_table.lower() == child_tbl.full_name.lower()
            and fk.source_column.lower() == fk_col.lower()
            and fk.target_table.lower() == parent_full.lower()
            for fk in out.foreign_keys
        )
        if not existing_fk and child_tbl.get_column(fk_col) is not None:
            col_obj = child_tbl.get_column(fk_col)
            if col_obj is not None:
                col_obj.is_fk = True
            out.foreign_keys.append(
                ParsedForeignKey(
                    source_table=child_tbl.full_name,
                    source_column=fk_col,
                    target_table=parent_full,
                    target_column=local_key,
                    file=rel_path,
                    line=lineno,
                    source="orm",
                )
            )


def resolve_php_foreign_keys(out: DbSchemaExtraction) -> None:
    """Giải quyết lại tên bảng đích cho FK Eloquent/migration xuyên tệp sau khi đã đọc toàn bộ tệp PHP."""
    by_model: dict[str, ParsedTable] = {t.model_name: t for t in out.tables.values() if t.model_name}
    for fk in out.foreign_keys:
        if fk.source not in ("orm", "sql"):
            continue
        existing = out.find_table(fk.target_table)
        if existing is not None:
            if fk.target_column is None:
                fk.target_column = existing.primary_key_column()
            continue
        raw_tbl = fk.target_table.rsplit(".", 1)[-1]
        matched: ParsedTable | None = None
        for model_name, tbl in by_model.items():
            if _pluralize_snake(model_name) == raw_tbl or camel_to_snake(model_name) == raw_tbl:
                matched = tbl
                break
        if matched is not None:
            fk.target_table = matched.full_name
            if fk.target_column is None:
                fk.target_column = matched.primary_key_column()
