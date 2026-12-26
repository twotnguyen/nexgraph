"""Trích xuất lược đồ ORM Ruby (ActiveRecord) & lược đồ Rails (`db/schema.rb`, migrations)."""
from __future__ import annotations

import re

from nexgraph_engine.indexing.db.models import (
    DbSchemaExtraction,
    ParsedColumn,
    ParsedForeignKey,
    ParsedIndex,
    ParsedTable,
    ReferentialAction,
    camel_to_snake,
    make_full_name,
    normalize_action,
    split_schema_table,
)

_AR_CLASS_RE = re.compile(
    r"^\s*class\s+(?P<name>[A-Z][A-Za-z0-9_:]*)\s*<\s*(?P<base>[A-Z][A-Za-z0-9_:]*)\b"
)
_AR_BASES = frozenset({"ApplicationRecord", "ActiveRecord::Base"})
_ABSTRACT_RE = re.compile(r"\bself\.abstract_class\s*=\s*true\b")
_TABLE_NAME_RE = re.compile(r"""\bself\.table_name\s*=\s*['"]([^'"]+)['"]""")
_PRIMARY_KEY_RE = re.compile(r"""\bself\.primary_key\s*=\s*['"]([^'"]+)['"]""")
_ATTR_RE = re.compile(r"""^\s*attribute\s+:([A-Za-z_][A-Za-z0-9_]*)(?:\s*,\s*:([A-Za-z_][A-Za-z0-9_]*))?""")
_ENUM_NEW_RE = re.compile(r"""^\s*enum\s+:([A-Za-z_][A-Za-z0-9_]*)\b""")
_ENUM_OLD_RE = re.compile(r"""^\s*enum\s+([A-Za-z_][A-Za-z0-9_]*)\s*:""")
_BELONGS_TO_RE = re.compile(
    r"""^\s*belongs_to\s+:([A-Za-z_][A-Za-z0-9_]*)(.*)$"""
)
_HAS_MANY_ONE_RE = re.compile(
    r"""^\s*(has_many|has_one)\s+:([A-Za-z_][A-Za-z0-9_]*)(.*)$"""
)

_OPT_CLASS_NAME_RE = re.compile(r"""\bclass_name\s*:\s*['"]([A-Za-z0-9_:]+)['"]""")
_OPT_FOREIGN_KEY_RE = re.compile(r"""\bforeign_key\s*:\s*(?:['"]([A-Za-z_][A-Za-z0-9_]*)['"]|:([A-Za-z_][A-Za-z0-9_]*))""")
_OPT_PRIMARY_KEY_RE = re.compile(r"""\bprimary_key\s*:\s*(?:['"]([A-Za-z_][A-Za-z0-9_]*)['"]|:([A-Za-z_][A-Za-z0-9_]*))""")
_OPT_OPTIONAL_RE = re.compile(r"""\boptional\s*:\s*(true|false)\b""")
_OPT_DEPENDENT_RE = re.compile(r"""\bdependent\s*:\s*:([A-Za-z_]+)""")

_CREATE_TABLE_RE = re.compile(
    r"""^\s*create_table\s+(?:['"]([^'"]+)['"]|:([A-Za-z_][A-Za-z0-9_]*))(.*)\bdo\s*\|\s*([A-Za-z_][A-Za-z0-9_]*)\s*\|"""
)
_ADD_FK_RE = re.compile(
    r"""^\s*add_foreign_key\s+(?:['"]([^'"]+)['"]|:([A-Za-z_][A-Za-z0-9_]*))\s*,\s*(?:['"]([^'"]+)['"]|:([A-Za-z_][A-Za-z0-9_]*))(.*)$"""
)
_ADD_INDEX_RE = re.compile(
    r"""^\s*add_index\s+(?:['"]([^'"]+)['"]|:([A-Za-z_][A-Za-z0-9_]*))\s*,\s*(?:\[([^\]]+)\]|['"]([^'"]+)['"]|:([A-Za-z_][A-Za-z0-9_]*))(.*)$"""
)

_BLOCK_OPEN_KW_RE = re.compile(r"^\s*(?:class|module|def|begin|case|while|until|for)\b")
_COND_OPEN_RE = re.compile(r"^\s*(?:if|unless)\b")
_DO_END_RE = re.compile(r"(?:\s|\))do(?:\s*\|[^|]*\|)?\s*$")
_END_LINE_RE = re.compile(r"^\s*end\b")

_RUBY_TYPE_MAP: dict[str, str] = {
    "string": "varchar",
    "text": "text",
    "integer": "integer",
    "int": "integer",
    "bigint": "bigint",
    "primary_key": "bigint",
    "float": "real",
    "decimal": "numeric",
    "numeric": "numeric",
    "boolean": "boolean",
    "date": "date",
    "datetime": "timestamptz",
    "timestamp": "timestamptz",
    "time": "time",
    "binary": "bytea",
    "json": "json",
    "jsonb": "jsonb",
    "uuid": "uuid",
    "inet": "inet",
    "citext": "citext",
    "hstore": "hstore",
}


def _strip_ruby_comments(text: str) -> str:
    """Xoá `#` và `=begin ... =end` ngoài chuỗi, giữ nguyên số dòng."""
    out: list[str] = []
    in_pod = False
    for raw_line in text.splitlines():
        stripped = raw_line.lstrip()
        if in_pod:
            if raw_line.startswith("=end"):
                in_pod = False
            out.append("")
            continue
        if raw_line.startswith("=begin"):
            in_pod = True
            out.append("")
            continue
        if stripped.startswith("#"):
            out.append("")
            continue
        buf: list[str] = []
        in_quote: str | None = None
        escaped = False
        for ch in raw_line:
            if in_quote is not None:
                buf.append(ch)
                if escaped:
                    escaped = False
                elif ch == "\\":
                    escaped = True
                elif ch == in_quote:
                    in_quote = None
            elif ch in ("'", '"'):
                in_quote = ch
                buf.append(ch)
            elif ch == "#":
                break
            else:
                buf.append(ch)
        out.append("".join(buf))
    return "\n".join(out)


def _singularize(word: str) -> str:
    low = word.lower()
    if low.endswith("ies") and len(word) > 4:
        return word[:-3] + "y"
    if low.endswith(("sses", "xes", "ches", "shes", "uses")) and len(word) > 4:
        return word[:-2]
    if low.endswith("s") and not low.endswith(("ss", "us", "is")) and len(word) > 2:
        return word[:-1]
    return word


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


def _camelize(snake: str) -> str:
    return "".join(part[:1].upper() + part[1:] for part in snake.split("_") if part)


def _normalize_ruby_action(raw: str | None) -> ReferentialAction:
    if not raw:
        return "NO ACTION"
    low = raw.strip().lower().lstrip(":")
    if low == "nullify":
        return "SET NULL"
    return normalize_action(low)


def _opens_block(line: str) -> bool:
    if _DO_END_RE.search(line):
        return True
    if _BLOCK_OPEN_KW_RE.match(line) or _COND_OPEN_RE.match(line):
        return not _END_LINE_RE.search(line)
    return False


def _parse_schema_col_opts(tail: str) -> tuple[bool, str | None, bool, str | None]:
    """Trả `(is_nullable, default_val, has_unique_idx, index_name)`."""
    m_null = re.search(r"\bnull\s*:\s*(true|false)\b", tail)
    is_nullable = not (m_null and m_null.group(1) == "false")
    default_val: str | None = None
    m_def = re.search(r"""\bdefault\s*:\s*(?:['"]([^'"]*)['"]|(-?\d+(?:\.\d+)?|true|false|nil)\b)""", tail)
    if m_def:
        raw_def = m_def.group(1) if m_def.group(1) is not None else m_def.group(2)
        if raw_def != "nil":
            default_val = raw_def
    is_unique = bool(re.search(r"\bunique\s*:\s*true\b", tail))
    m_iname = re.search(r"""\bname\s*:\s*['"]([^'"]+)['"]""", tail)
    return is_nullable, default_val, is_unique, (m_iname.group(1) if m_iname else None)


def _schema_column_type(kind: str, tail: str) -> str:
    low = kind.lower()
    if low == "string":
        m_lim = re.search(r"\blimit\s*:\s*(\d+)", tail)
        return f"varchar({m_lim.group(1)})" if m_lim else "varchar"
    if low == "decimal":
        m_prec = re.search(r"\bprecision\s*:\s*(\d+)", tail)
        m_scale = re.search(r"\bscale\s*:\s*(\d+)", tail)
        if m_prec and m_scale:
            return f"numeric({m_prec.group(1)},{m_scale.group(1)})"
        return "numeric"
    return _RUBY_TYPE_MAP.get(low, low)


def _upsert_sql_fk(out: DbSchemaExtraction, new_fk: ParsedForeignKey) -> None:
    for idx, existing in enumerate(out.foreign_keys):
        if (
            existing.source == "sql"
            and existing.source_table.lower() == new_fk.source_table.lower()
            and existing.source_column.lower() == new_fk.source_column.lower()
            and existing.target_table.lower() == new_fk.target_table.lower()
        ):
            on_del = new_fk.on_delete if new_fk.on_delete != "NO ACTION" else existing.on_delete
            on_upd = new_fk.on_update if new_fk.on_update != "NO ACTION" else existing.on_update
            cname = new_fk.constraint_name or existing.constraint_name
            out.foreign_keys[idx] = ParsedForeignKey(
                source_table=existing.source_table,
                source_column=existing.source_column,
                target_table=existing.target_table,
                target_column=new_fk.target_column or existing.target_column,
                constraint_name=cname,
                on_delete=on_del,
                on_update=on_upd,
                file=new_fk.file or existing.file,
                line=new_fk.line or existing.line,
                source="sql",
            )
            return
    out.foreign_keys.append(new_fk)


def _apply_schema_table_line(
    table: ParsedTable,
    var: str,
    line: str,
    lineno: int,
    rel_path: str | None,
    out: DbSchemaExtraction,
) -> None:
    m_call = re.match(rf"^\s*{re.escape(var)}\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)\b(.*)$", line)
    if not m_call:
        return
    method, tail = m_call.group(1).lower(), m_call.group(2)

    if method == "timestamps":
        is_nullable, _, _, _ = _parse_schema_col_opts(tail)
        table.upsert_column(ParsedColumn(name="created_at", data_type="timestamptz", is_nullable=is_nullable))
        table.upsert_column(ParsedColumn(name="updated_at", data_type="timestamptz", is_nullable=is_nullable))
        return

    if method == "index":
        m_arr = re.search(r"\[([^\]]+)\]", tail)
        if m_arr:
            cols = re.findall(r"""['"]([A-Za-z_][A-Za-z0-9_]*)['"]|:([A-Za-z_][A-Za-z0-9_]*)""", m_arr.group(1))
            col_list = [a or b for a, b in cols if a or b]
        else:
            m_one = re.match(r"""^\s*(?:['"]([A-Za-z_][A-Za-z0-9_]*)['"]|:([A-Za-z_][A-Za-z0-9_]*))""", tail)
            col_list = [m_one.group(1) or m_one.group(2)] if m_one else []
        if col_list:
            _, _, is_uniq, idx_name = _parse_schema_col_opts(tail)
            table.indexes.append(
                ParsedIndex(
                    name=idx_name or f"idx_{table.name}_{'_'.join(col_list)}",
                    columns=col_list,
                    is_unique=is_uniq,
                )
            )
        return

    if method in ("references", "belongs_to"):
        m_ref = re.match(r"""^\s*(?:['"]([A-Za-z_][A-Za-z0-9_]*)['"]|:([A-Za-z_][A-Za-z0-9_]*))(.*)$""", tail)
        if not m_ref:
            return
        ref_name = m_ref.group(1) or m_ref.group(2)
        opts = m_ref.group(3)
        fk_col = f"{ref_name}_id"
        is_nullable, default_val, is_uniq, idx_name = _parse_schema_col_opts(opts)
        m_type = re.search(r"\btype\s*:\s*:([A-Za-z_]+)", opts)
        col_type = _RUBY_TYPE_MAP.get((m_type.group(1) if m_type else "bigint").lower(), "bigint")
        has_fk = bool(re.search(r"\bforeign_key\s*:\s*(?:true\b|\{)", opts))
        table.upsert_column(
            ParsedColumn(
                name=fk_col,
                data_type=col_type,
                is_fk=has_fk,
                is_unique=is_uniq,
                is_nullable=is_nullable,
                default_value=default_val,
                default_origin="db" if default_val is not None else None,
            )
        )
        if not re.search(r"\bindex\s*:\s*false\b", opts):
            table.indexes.append(
                ParsedIndex(name=idx_name or f"idx_{table.name}_{fk_col}", columns=[fk_col], is_unique=is_uniq)
            )
        if has_fk:
            m_to = re.search(r"""\bto_table\s*:\s*(?:['"]([^'"]+)['"]|:([A-Za-z_][A-Za-z0-9_]*))""", opts)
            tgt_raw = (m_to.group(1) or m_to.group(2)) if m_to else _pluralize_snake(ref_name)
            _, tgt_name = split_schema_table(tgt_raw, table.schema)
            m_od = re.search(r"\bon_delete\s*:\s*:([A-Za-z_]+)", opts)
            _upsert_sql_fk(
                out,
                ParsedForeignKey(
                    source_table=table.full_name,
                    source_column=fk_col,
                    target_table=make_full_name(table.schema, tgt_name),
                    target_column="id",
                    on_delete=_normalize_ruby_action(m_od.group(1) if m_od else None),
                    file=rel_path,
                    line=lineno,
                    source="sql",
                ),
            )
        return

    m_col = re.match(r"""^\s*(?:['"]([A-Za-z_][A-Za-z0-9_]*)['"]|:([A-Za-z_][A-Za-z0-9_]*))(.*)$""", tail)
    if not m_col:
        return
    col_name = m_col.group(1) or m_col.group(2)
    opts = m_col.group(3)
    is_nullable, default_val, is_uniq, idx_name = _parse_schema_col_opts(opts)
    table.upsert_column(
        ParsedColumn(
            name=col_name,
            data_type=_schema_column_type(method, opts),
            is_unique=is_uniq,
            is_nullable=is_nullable,
            default_value=default_val,
            default_origin="db" if default_val is not None else None,
        )
    )
    if re.search(r"\bindex\s*:\s*(?:true\b|\{)", opts):
        table.indexes.append(
            ParsedIndex(name=idx_name or f"idx_{table.name}_{col_name}", columns=[col_name], is_unique=is_uniq)
        )


def _open_schema_create_table(
    m_ct: re.Match[str],
    lineno: int,
    rel_path: str | None,
    out: DbSchemaExtraction,
) -> tuple[ParsedTable, str]:
    raw_name = m_ct.group(1) or m_ct.group(2)
    opts = m_ct.group(3)
    cur_var = m_ct.group(4)
    schema, tbl_name = split_schema_table(raw_name, "public")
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
            line_start=lineno,
            line_end=lineno,
            model_name=existing.model_name if existing is not None else None,
        )
        out.add_table(table)
    if not re.search(r"\bid\s*:\s*false\b", opts):
        m_pk = re.search(r"""\bprimary_key\s*:\s*(?:['"]([^'"]+)['"]|:([A-Za-z_][A-Za-z0-9_]*))""", opts)
        pk_col = (m_pk.group(1) or m_pk.group(2)) if m_pk else "id"
        m_id_type = re.search(r"\bid\s*:\s*:([A-Za-z_]+)", opts)
        pk_type = _RUBY_TYPE_MAP.get((m_id_type.group(1) if m_id_type else "bigint").lower(), "bigint")
        table.upsert_column(
            ParsedColumn(
                name=pk_col,
                data_type=pk_type,
                is_pk=True,
                is_nullable=False,
                default_value="generated",
                default_origin="db",
            )
        )
    return table, cur_var


def _apply_schema_add_fk(
    m_fk: re.Match[str],
    lineno: int,
    rel_path: str | None,
    out: DbSchemaExtraction,
) -> None:
    src_raw = m_fk.group(1) or m_fk.group(2)
    tgt_raw = m_fk.group(3) or m_fk.group(4)
    opts = m_fk.group(5)
    src_schema, src_name = split_schema_table(src_raw, "public")
    tgt_schema, tgt_name = split_schema_table(tgt_raw, src_schema)
    m_col = re.search(r"""\bcolumn\s*:\s*(?:['"]([^'"]+)['"]|:([A-Za-z_][A-Za-z0-9_]*))""", opts)
    src_col = (m_col.group(1) or m_col.group(2)) if m_col else f"{_singularize(tgt_name)}_id"
    m_pk = re.search(r"""\bprimary_key\s*:\s*(?:['"]([^'"]+)['"]|:([A-Za-z_][A-Za-z0-9_]*))""", opts)
    tgt_col = (m_pk.group(1) or m_pk.group(2)) if m_pk else "id"
    m_od = re.search(r"\bon_delete\s*:\s*:([A-Za-z_]+)", opts)
    m_ou = re.search(r"\bon_update\s*:\s*:([A-Za-z_]+)", opts)
    m_cname = re.search(r"""\bname\s*:\s*['"]([^'"]+)['"]""", opts)

    src_tbl_obj = out.find_table(make_full_name(src_schema, src_name))
    if src_tbl_obj is not None:
        c = src_tbl_obj.get_column(src_col)
        if c is not None:
            c.is_fk = True

    _upsert_sql_fk(
        out,
        ParsedForeignKey(
            source_table=make_full_name(src_schema, src_name),
            source_column=src_col,
            target_table=make_full_name(tgt_schema, tgt_name),
            target_column=tgt_col,
            constraint_name=m_cname.group(1) if m_cname else None,
            on_delete=_normalize_ruby_action(m_od.group(1) if m_od else None),
            on_update=_normalize_ruby_action(m_ou.group(1) if m_ou else None),
            file=rel_path,
            line=lineno,
            source="sql",
        ),
    )


def _extract_schema_rb(lines: list[str], rel_path: str | None, out: DbSchemaExtraction) -> None:
    """Trích xuất `create_table`, `add_foreign_key`, `add_index` từ `db/schema.rb` / migration (`source='sql'`)."""
    block_stack: list[str] = []
    cur_table: ParsedTable | None = None
    cur_var: str = "t"
    cur_table_depth: int = -1
    down_depth: int = -1

    for lineno, line in enumerate(lines, 1):
        stripped = line.strip()
        if not stripped:
            continue

        if _END_LINE_RE.match(line):
            if block_stack:
                if len(block_stack) == down_depth:
                    down_depth = -1
                if len(block_stack) == cur_table_depth and cur_table is not None:
                    cur_table.line_end = max(cur_table.line_start or lineno, lineno)
                    cur_table = None
                    cur_table_depth = -1
                block_stack.pop()
            continue

        if down_depth != -1:
            if _opens_block(line):
                block_stack.append("down_inner")
            continue

        if re.match(r"^\s*def\s+(?:self\.)?down\b", line):
            block_stack.append("down")
            down_depth = len(block_stack)
            continue

        m_ct = _CREATE_TABLE_RE.match(line)
        if m_ct:
            cur_table, cur_var = _open_schema_create_table(m_ct, lineno, rel_path, out)
            block_stack.append("create_table")
            cur_table_depth = len(block_stack)
            continue

        if cur_table is not None and len(block_stack) == cur_table_depth:
            _apply_schema_table_line(cur_table, cur_var, line, lineno, rel_path, out)
            if _opens_block(line):
                block_stack.append("inner")
            continue

        m_fk = _ADD_FK_RE.match(line)
        if m_fk:
            _apply_schema_add_fk(m_fk, lineno, rel_path, out)
            continue

        m_idx = _ADD_INDEX_RE.match(line)
        if m_idx:
            tbl_raw = m_idx.group(1) or m_idx.group(2)
            cols_raw = m_idx.group(3)
            single_col = m_idx.group(4) or m_idx.group(5)
            opts = m_idx.group(6)
            if cols_raw:
                cols = [
                    a or b
                    for a, b in re.findall(r"""['"]([A-Za-z_][A-Za-z0-9_]*)['"]|:([A-Za-z_][A-Za-z0-9_]*)""", cols_raw)
                    if a or b
                ]
            else:
                cols = [single_col] if single_col else []
            tbl_obj = out.find_table(tbl_raw)
            if tbl_obj is not None and cols:
                _, _, is_uniq, idx_name = _parse_schema_col_opts(opts)
                tbl_obj.indexes.append(
                    ParsedIndex(
                        name=idx_name or f"idx_{tbl_obj.name}_{'_'.join(cols)}",
                        columns=cols,
                        is_unique=is_uniq,
                    )
                )
            continue

        if _opens_block(line):
            block_stack.append("other")


def _collect_ar_class_blocks(lines: list[str]) -> list[tuple[str, int, int, list[tuple[int, str]]]]:
    """Thu thập `(class_name, line_start, line_end, [(lineno, line), ...])` cho ActiveRecord models."""
    blocks: list[tuple[str, int, int, list[tuple[int, str]]]] = []
    stack: list[tuple[str, int | None]] = []
    active: list[tuple[str, int, list[tuple[int, str]]]] = []

    for lineno, line in enumerate(lines, 1):
        stripped = line.strip()
        if not stripped:
            continue
        if _END_LINE_RE.match(line):
            if stack:
                kind, idx_active = stack.pop()
                if kind == "ar_class" and idx_active is not None:
                    cname, ls, body_lines = active[idx_active]
                    blocks.append((cname, ls, max(ls, lineno), body_lines))
            continue

        m_cls = _AR_CLASS_RE.match(line)
        if m_cls and m_cls.group("base") in _AR_BASES:
            short_cls = m_cls.group("name").rsplit("::", 1)[-1]
            idx_a = len(active)
            active.append((short_cls, lineno, []))
            stack.append(("ar_class", idx_a))
            continue

        if active and stack:
            for kind, stack_idx in reversed(stack):
                if kind == "ar_class" and stack_idx is not None:
                    active[stack_idx][2].append((lineno, line))
                    break

        if _opens_block(line):
            stack.append(("other", None))

    return blocks


def _extract_ar_models(
    lines: list[str],
    rel_path: str | None,
    out: DbSchemaExtraction,
) -> list[tuple[str, str, str, str | None, int, str]]:
    """Trích xuất ActiveRecord models (`source='orm'`); trả pending `has_many`/`has_one` FKs."""
    pending_inverse: list[tuple[str, str, str, str | None, int, str]] = []
    for cls_name, ls, le, body_lines in _collect_ar_class_blocks(lines):
        body_text = "\n".join(line for _, line in body_lines)
        if _ABSTRACT_RE.search(body_text):
            continue

        m_tbl = _TABLE_NAME_RE.search(body_text)
        if m_tbl:
            schema, tbl_name = split_schema_table(m_tbl.group(1), "public")
        else:
            schema, tbl_name = "public", _pluralize_snake(cls_name)

        m_pk = _PRIMARY_KEY_RE.search(body_text)
        pk_name = m_pk.group(1) if m_pk else "id"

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
        table.upsert_column(
            ParsedColumn(
                name=pk_name,
                data_type="bigint",
                is_pk=True,
                is_nullable=False,
                default_value="generated",
                default_origin="db",
            )
        )

        for lineno, line in body_lines:
            m_attr = _ATTR_RE.match(line)
            if m_attr:
                attr_name = m_attr.group(1)
                attr_type = _RUBY_TYPE_MAP.get((m_attr.group(2) or "text").lower(), "text")
                table.upsert_column(ParsedColumn(name=attr_name, data_type=attr_type, is_nullable=True))
                continue

            m_en = _ENUM_NEW_RE.match(line) or _ENUM_OLD_RE.match(line)
            if m_en:
                table.upsert_column(ParsedColumn(name=m_en.group(1), data_type="integer", is_nullable=True))
                continue

            m_bt = _BELONGS_TO_RE.match(line)
            if m_bt:
                assoc, opts = m_bt.group(1), m_bt.group(2)
                m_cn = _OPT_CLASS_NAME_RE.search(opts)
                target_cls = (m_cn.group(1).rsplit("::", 1)[-1]) if m_cn else _camelize(assoc)
                m_fk = _OPT_FOREIGN_KEY_RE.search(opts)
                fk_col = (m_fk.group(1) or m_fk.group(2)) if m_fk else f"{assoc}_id"
                m_pk_opt = _OPT_PRIMARY_KEY_RE.search(opts)
                target_pk = (m_pk_opt.group(1) or m_pk_opt.group(2)) if m_pk_opt else None
                m_opt = _OPT_OPTIONAL_RE.search(opts)
                is_nullable = bool(m_opt and m_opt.group(1) == "true")

                existing_col = table.get_column(fk_col)
                if existing_col is not None:
                    existing_col.is_fk = True
                else:
                    table.upsert_column(
                        ParsedColumn(name=fk_col, data_type="bigint", is_fk=True, is_nullable=is_nullable)
                    )
                out.foreign_keys.append(
                    ParsedForeignKey(
                        source_table=table.full_name,
                        source_column=fk_col,
                        target_table=make_full_name(schema, _pluralize_snake(target_cls)),
                        target_column=target_pk,
                        file=rel_path,
                        line=lineno,
                        source="orm",
                    )
                )
                continue

            m_hm = _HAS_MANY_ONE_RE.match(line)
            if m_hm:
                assoc, opts = m_hm.group(2), m_hm.group(3)
                m_cn = _OPT_CLASS_NAME_RE.search(opts)
                child_cls = (m_cn.group(1).rsplit("::", 1)[-1]) if m_cn else _camelize(_singularize(assoc))
                m_fk = _OPT_FOREIGN_KEY_RE.search(opts)
                fk_col = (m_fk.group(1) or m_fk.group(2)) if m_fk else f"{camel_to_snake(cls_name)}_id"
                m_pk_opt = _OPT_PRIMARY_KEY_RE.search(opts)
                local_key = (m_pk_opt.group(1) or m_pk_opt.group(2)) if m_pk_opt else pk_name
                m_dep = _OPT_DEPENDENT_RE.search(opts)
                dep_val = m_dep.group(1) if m_dep else ""
                on_del = "CASCADE" if dep_val in ("destroy", "delete_all") else ("SET NULL" if dep_val == "nullify" else "NO ACTION")
                pending_inverse.append((child_cls, fk_col, table.full_name, local_key, lineno, on_del))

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

    return pending_inverse


def extract_ruby_orm(text: str, rel_path: str | None, out: DbSchemaExtraction) -> None:
    """Trích xuất `db/schema.rb` / migration (`source='sql'`) và ActiveRecord models (`source='orm'`)."""
    clean = _strip_ruby_comments(text)
    lines = clean.splitlines()
    if "create_table" in clean or "add_foreign_key" in clean or "add_index" in clean:
        _extract_schema_rb(lines, rel_path, out)
    pending_inverse = _extract_ar_models(lines, rel_path, out)
    for child_cls, fk_col, parent_full, local_key, lineno, on_del in pending_inverse:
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
                    on_delete=normalize_action(on_del),
                    file=rel_path,
                    line=lineno,
                    source="orm",
                )
            )


def resolve_ruby_foreign_keys(out: DbSchemaExtraction) -> None:
    """Giải quyết lại tên bảng đích cho FK ActiveRecord xuyên tệp (kể cả `self.table_name`)."""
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
