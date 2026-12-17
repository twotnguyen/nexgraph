"""Trích xuất lược đồ ORM Go (GORM): struct, `gorm.Model`, thẻ `gorm:"..."`, `TableName()` và khoá ngoại."""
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

_GO_TYPE_MAP: dict[str, str] = {
    "int": "integer",
    "int32": "integer",
    "uint": "integer",
    "uint32": "integer",
    "int64": "bigint",
    "uint64": "bigint",
    "int8": "smallint",
    "int16": "smallint",
    "uint8": "smallint",
    "uint16": "smallint",
    "float32": "real",
    "float64": "double precision",
    "bool": "boolean",
    "string": "text",
    "[]byte": "bytea",
    "time.time": "timestamptz",
    "gorm.deletedat": "timestamptz",
    "uuid.uuid": "uuid",
    "decimal.decimal": "numeric",
    "datatypes.json": "jsonb",
    "datatypes.date": "date",
    "json.rawmessage": "jsonb",
    "sql.nullstring": "text",
    "sql.nullint64": "bigint",
    "sql.nullint32": "integer",
    "sql.nullint16": "smallint",
    "sql.nullbool": "boolean",
    "sql.nullfloat64": "double precision",
    "sql.nulltime": "timestamptz",
}

_STRUCT_HEADER_RE = re.compile(r"\b(?P<name>[A-Z][A-Za-z0-9_]*)\s+struct\s*\{")
_TABLE_NAME_FN_RE = re.compile(
    r"\bfunc\s*\(\s*(?:[A-Za-z_][A-Za-z0-9_]*\s+)?\*?(?P<cls>[A-Z][A-Za-z0-9_]*)\s*\)\s*"
    r"TableName\s*\(\s*\)\s*string\s*\{(?P<body>[^}]*)\}",
    re.DOTALL,
)
_RETURN_STR_RE = re.compile(r"""\breturn\s+(?:"([^"\n]+)"|`([^`]+)`)""")
_FIELD_LINE_RE = re.compile(
    r"^(?P<name>[A-Z][A-Za-z0-9_]*)\s+(?P<type>(?:\[\])?\*?[A-Za-z_][A-Za-z0-9_.\[\]]*)"
    r"(?:\s+`(?P<tag>[^`]*)`)?\s*$"
)
_EMBED_LINE_RE = re.compile(r"^\*?(?P<type>[A-Za-z_][A-Za-z0-9_.]*)(?:\s+`(?P<tag>[^`]*)`)?\s*$")
_GORM_TAG_RE = re.compile(r'gorm:"([^"]*)"')


def _line_of(text: str, pos: int) -> int:
    return text.count("\n", 0, max(0, pos)) + 1


def _strip_comments_preserve_lines(text: str) -> str:
    out: list[str] = []
    i, n = 0, len(text)
    in_dq = False
    in_raw = False
    escaped = False
    while i < n:
        ch = text[i]
        if in_dq:
            out.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_dq = False
            i += 1
        elif in_raw:
            out.append(ch)
            if ch == "`":
                in_raw = False
            i += 1
        elif ch == '"':
            in_dq = True
            out.append(ch)
            i += 1
        elif ch == "`":
            in_raw = True
            out.append(ch)
            i += 1
        elif ch == "/" and i + 1 < n and text[i + 1] == "/":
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
    i, n = open_pos, len(text)
    in_dq = False
    in_raw = False
    escaped = False
    while i < n:
        ch = text[i]
        if in_dq:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_dq = False
        elif in_raw:
            if ch == "`":
                in_raw = False
        elif ch == '"':
            in_dq = True
        elif ch == "`":
            in_raw = True
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return i
        i += 1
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


def _collect_table_name_overrides(clean_text: str) -> dict[str, str]:
    overrides: dict[str, str] = {}
    for m in _TABLE_NAME_FN_RE.finditer(clean_text):
        ret = _RETURN_STR_RE.search(m.group("body"))
        if ret:
            tbl_name = ret.group(1) if ret.group(1) is not None else ret.group(2)
            if tbl_name:
                overrides[m.group("cls")] = tbl_name.strip()
    return overrides


def _parse_gorm_tag(tag_text: str) -> dict[str, str]:
    if not tag_text:
        return {}
    m = _GORM_TAG_RE.search(tag_text)
    if not m:
        return {}
    directives: dict[str, str] = {}
    for part in m.group(1).split(";"):
        piece = part.strip()
        if not piece:
            continue
        if ":" in piece:
            k, v = piece.split(":", 1)
            directives[k.strip().lower()] = v.strip()
        else:
            directives[piece.lower()] = "true"
    return directives


def _parse_constraint_actions(constraint_val: str) -> tuple[str, str]:
    on_del = ""
    on_upd = ""
    for item in constraint_val.split(","):
        tok = item.strip()
        if ":" not in tok:
            continue
        kind, action = tok.split(":", 1)
        k_low = kind.strip().lower()
        if k_low == "ondelete":
            on_del = action.strip()
        elif k_low == "onupdate":
            on_upd = action.strip()
    return on_del, on_upd


def _add_gorm_model_columns(table: ParsedTable) -> None:
    table.upsert_column(
        ParsedColumn(
            name="id",
            data_type="bigint",
            is_pk=True,
            is_fk=False,
            is_nullable=False,
            default_value="generated",
            default_origin="db",
        )
    )
    for ts_col in ("created_at", "updated_at", "deleted_at"):
        table.upsert_column(ParsedColumn(name=ts_col, data_type="timestamptz", is_nullable=True))


def _resolve_sql_type(raw_type: str, tags: dict[str, str]) -> str:
    explicit = tags.get("type")
    if explicit:
        return explicit.split()[0].lower()
    cleaned = raw_type.lstrip("*").lower()
    size = tags.get("size")
    if size and cleaned == "string" and size.isdigit():
        return f"varchar({size})"
    return _GO_TYPE_MAP.get(cleaned, cleaned.rsplit(".", 1)[-1])


def _is_association_struct(raw_type: str, tags: dict[str, str]) -> bool:
    if raw_type.startswith("[]"):
        return False
    cleaned = raw_type.lstrip("*")
    if cleaned.lower() in _GO_TYPE_MAP or cleaned == "gorm.Model":
        return False
    if "type" in tags or "embedded" in tags:
        return False
    if any(k in tags for k in ("foreignkey", "references", "constraint")):
        return True
    leaf = cleaned.rsplit(".", 1)[-1]
    return bool(leaf[:1].isupper())


def _record_index_tags(
    tags: dict[str, str],
    col_name: str,
    table_name: str,
    index_groups: dict[str, tuple[list[str], bool]],
) -> None:
    for key, is_uq in (("uniqueindex", True), ("unique_index", True), ("index", False)):
        if key not in tags:
            continue
        raw_val = tags[key]
        idx_name = (
            f"idx_{table_name}_{col_name}"
            if raw_val == "true" or not raw_val
            else raw_val.split(",", 1)[0].strip()
        )
        cols, prior_uq = index_groups.get(idx_name, ([], is_uq))
        if col_name not in cols:
            cols.append(col_name)
        index_groups[idx_name] = (cols, prior_uq or is_uq)


def _process_gorm_struct(
    cls_name: str,
    body: str,
    line_start: int,
    line_end: int,
    raw_override: str | None,
    rel_path: str | None,
) -> tuple[
    ParsedTable | None,
    dict[str, str],
    list[tuple[str, str, str, str | None, str, str, int]],
    list[tuple[str, str, str, str | None, str, str, int]],
]:
    if raw_override:
        schema, tbl_name = split_schema_table(raw_override, "public")
    else:
        schema, tbl_name = "public", _pluralize_snake(cls_name)

    table = ParsedTable(
        schema=schema,
        name=tbl_name,
        kind="table",
        source="orm",
        file=rel_path,
        line_start=line_start,
        line_end=line_end,
        model_name=cls_name,
    )

    is_gorm = raw_override is not None
    field_to_col: dict[str, str] = {}
    index_groups: dict[str, tuple[list[str], bool]] = {}
    pending_belongs_to: list[tuple[str, str, str, str | None, str, str, int]] = []
    pending_has_many: list[tuple[str, str, str, str | None, str, str, int]] = []

    nested_depth = 0
    for idx, raw_line in enumerate(body.splitlines()):
        stripped = raw_line.strip()
        if not stripped:
            continue
        if nested_depth > 0 or "{" in stripped:
            nested_depth = max(0, nested_depth + stripped.count("{") - stripped.count("}"))
            continue
        lineno = line_start + idx + 1

        fm = _FIELD_LINE_RE.match(stripped)
        if fm is None:
            em = _EMBED_LINE_RE.match(stripped)
            if em and em.group("type") == "gorm.Model":
                is_gorm = True
                _add_gorm_model_columns(table)
                field_to_col["ID"] = "id"
            continue

        fname, ftype, tag_raw = fm.group("name"), fm.group("type"), fm.group("tag") or ""
        tags = _parse_gorm_tag(tag_raw)
        if tags:
            is_gorm = True
        if "-" in tags or "-:all" in tags or "-:migration" in tags:
            continue

        if ftype.startswith("[]") and ftype != "[]byte":
            if "foreignkey" in tags and "many2many" not in tags:
                target_cls = ftype[2:].lstrip("*").rsplit(".", 1)[-1]
                on_del, on_upd = _parse_constraint_actions(tags.get("constraint", ""))
                pending_has_many.append(
                    (
                        target_cls,
                        tags["foreignkey"],
                        table.full_name,
                        tags.get("references"),
                        on_del,
                        on_upd,
                        lineno,
                    )
                )
            continue

        if _is_association_struct(ftype, tags):
            target_cls = ftype.lstrip("*").rsplit(".", 1)[-1]
            fk_hint = tags.get("foreignkey")
            fk_col = field_to_col.get(fk_hint, camel_to_snake(fk_hint)) if fk_hint else f"{camel_to_snake(fname)}_id"
            on_del, on_upd = _parse_constraint_actions(tags.get("constraint", ""))
            pending_belongs_to.append(
                (table.full_name, fk_col, target_cls, tags.get("references"), on_del, on_upd, lineno)
            )
            existing_col = table.get_column(fk_col)
            if existing_col is not None:
                existing_col.is_fk = True
            else:
                table.upsert_column(ParsedColumn(name=fk_col, data_type="bigint", is_fk=True))
            continue

        col_name = tags.get("column") or camel_to_snake(fname)
        field_to_col[fname] = col_name
        is_pk = "primarykey" in tags or "primary_key" in tags
        is_uq = "unique" in tags or "uniqueindex" in tags or "unique_index" in tags
        is_nullable = not (is_pk or "not null" in tags)
        default_val: str | None = tags.get("default")
        default_origin: str | None = "db" if default_val is not None else None
        if default_val is None and ("autocreatetime" in tags or "autoupdatetime" in tags):
            default_val = "now()"
            default_origin = "app"

        table.upsert_column(
            ParsedColumn(
                name=col_name,
                data_type=_resolve_sql_type(ftype, tags),
                is_pk=is_pk,
                is_fk=False,
                is_unique=is_uq,
                is_nullable=is_nullable,
                default_value=default_val,
                default_origin="app" if default_origin == "app" else ("db" if default_origin == "db" else None),
            )
        )
        _record_index_tags(tags, col_name, tbl_name, index_groups)

    if not is_gorm or not table.columns:
        return None, field_to_col, [], []

    if not any(c.is_pk for c in table.columns):
        id_col = table.get_column("id")
        if id_col is not None:
            id_col.is_pk = True
            id_col.is_nullable = False

    for idx_name, (cols, is_uq) in index_groups.items():
        table.indexes.append(ParsedIndex(name=idx_name, columns=cols, is_unique=is_uq))

    return table, field_to_col, pending_belongs_to, pending_has_many


def _resolve_target_column(ref_hint: str | None, target_tbl: ParsedTable | None, target_fields: dict[str, str]) -> str | None:
    if ref_hint:
        if ref_hint in target_fields:
            return target_fields[ref_hint]
        return camel_to_snake(ref_hint)
    return target_tbl.primary_key_column() if target_tbl is not None else None


def extract_go_orm(text: str, rel_path: str | None, out: DbSchemaExtraction) -> None:
    """Trích xuất các bảng và khoá ngoại GORM từ tệp `.go` (luôn gắn `source='orm'`)."""
    clean = _strip_comments_preserve_lines(text)
    if "struct" not in clean:
        return

    overrides = _collect_table_name_overrides(clean)
    cls_to_table: dict[str, ParsedTable] = {}
    cls_to_fields: dict[str, dict[str, str]] = {}
    belongs_to_fks: list[tuple[str, str, str, str | None, str, str, int]] = []
    has_many_fks: list[tuple[str, str, str, str | None, str, str, int]] = []

    for m in _STRUCT_HEADER_RE.finditer(clean):
        cls_name = m.group("name")
        open_b = m.end() - 1
        close_b = _find_matching_brace(clean, open_b)
        if close_b == -1:
            continue
        body = clean[open_b + 1 : close_b]
        tbl, fields, b_fks, h_fks = _process_gorm_struct(
            cls_name,
            body,
            _line_of(clean, m.start()),
            _line_of(clean, close_b),
            overrides.get(cls_name),
            rel_path,
        )
        if tbl is None:
            continue
        out.add_table(tbl)
        cls_to_table[cls_name] = tbl
        cls_to_fields[cls_name] = fields
        belongs_to_fks.extend(b_fks)
        has_many_fks.extend(h_fks)

    seen_fk_keys: set[tuple[str, str, str]] = set()
    for src_full, src_col, target_cls, ref_hint, on_del, on_upd, lineno in belongs_to_fks:
        target_tbl = (
            cls_to_table.get(target_cls)
            or next((t for t in out.tables.values() if t.model_name == target_cls), None)
            or out.find_table(_pluralize_snake(target_cls))
        )
        src_schema = src_full.split(".", 1)[0]
        target_full = target_tbl.full_name if target_tbl is not None else make_full_name(src_schema, _pluralize_snake(target_cls))
        target_col = _resolve_target_column(ref_hint, target_tbl, cls_to_fields.get(target_cls, {}))
        fk_key = (src_full.lower(), src_col.lower(), target_full.lower())
        if fk_key in seen_fk_keys:
            continue
        seen_fk_keys.add(fk_key)
        out.foreign_keys.append(
            ParsedForeignKey(
                source_table=src_full,
                source_column=src_col,
                target_table=target_full,
                target_column=target_col,
                on_delete=normalize_action(on_del),
                on_update=normalize_action(on_upd),
                file=rel_path,
                line=lineno,
                source="orm",
            )
        )

    for child_cls, fk_hint, parent_full, ref_hint, on_del, on_upd, lineno in has_many_fks:
        child_tbl = cls_to_table.get(child_cls) or next((t for t in out.tables.values() if t.model_name == child_cls), None)
        if child_tbl is None:
            continue
        child_fields = cls_to_fields.get(child_cls, {})
        fk_col = child_fields.get(fk_hint, camel_to_snake(fk_hint))
        col_obj = child_tbl.get_column(fk_col)
        if col_obj is None:
            continue
        col_obj.is_fk = True
        parent_tbl = out.find_table(parent_full)
        parent_cls = parent_tbl.model_name if parent_tbl else ""
        target_col = _resolve_target_column(ref_hint, parent_tbl, cls_to_fields.get(parent_cls or "", {}))
        fk_key = (child_tbl.full_name.lower(), fk_col.lower(), parent_full.lower())
        if fk_key in seen_fk_keys:
            continue
        seen_fk_keys.add(fk_key)
        out.foreign_keys.append(
            ParsedForeignKey(
                source_table=child_tbl.full_name,
                source_column=fk_col,
                target_table=parent_full,
                target_column=target_col,
                on_delete=normalize_action(on_del),
                on_update=normalize_action(on_upd),
                file=rel_path,
                line=lineno,
                source="orm",
            )
        )


def resolve_go_foreign_keys(out: DbSchemaExtraction) -> None:
    """Giải quyết lại tên bảng đích cho FK GORM xuyên tệp sau khi đã đọc toàn bộ struct."""
    by_model: dict[str, ParsedTable] = {t.model_name: t for t in out.tables.values() if t.model_name}
    for fk in out.foreign_keys:
        if fk.source != "orm":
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
