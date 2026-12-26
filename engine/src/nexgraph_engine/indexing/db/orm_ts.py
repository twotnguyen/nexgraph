"""Trích xuất ORM TypeScript/JavaScript: Drizzle, TypeORM, Sequelize/Knex, và Mongoose (`loai='collection'`)."""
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
)

# ── Tiện ích ngoặc cân bằng chung cho TS/JS ───────────────────────────────────────────────────

def _find_matching(text: str, open_pos: int, open_ch: str, close_ch: str) -> int:
    depth = 0
    i, n = open_pos, len(text)
    while i < n:
        ch = text[i]
        if ch in ("'", '"', "`"):
            q = ch
            i += 1
            while i < n:
                if text[i] == "\\" and i + 1 < n:
                    i += 2
                    continue
                if text[i] == q:
                    i += 1
                    break
                i += 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "/":
            nl = text.find("\n", i + 2)
            i = n if nl == -1 else nl + 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            end = text.find("*/", i + 2)
            i = n if end == -1 else end + 2
            continue
        if ch == open_ch:
            depth += 1
        elif ch == close_ch:
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def _split_top_level(body: str, sep: str = ",") -> list[tuple[str, int]]:
    items: list[tuple[str, int]] = []
    start = 0
    depth_p = depth_b = depth_s = 0
    i, n = 0, len(body)
    while i < n:
        ch = body[i]
        if ch in ("'", '"', "`"):
            q = ch
            i += 1
            while i < n:
                if body[i] == "\\" and i + 1 < n:
                    i += 2
                    continue
                if body[i] == q:
                    i += 1
                    break
                i += 1
            continue
        if ch == "(":
            depth_p += 1
        elif ch == ")" and depth_p > 0:
            depth_p -= 1
        elif ch == "{":
            depth_b += 1
        elif ch == "}" and depth_b > 0:
            depth_b -= 1
        elif ch == "[":
            depth_s += 1
        elif ch == "]" and depth_s > 0:
            depth_s -= 1
        elif ch == sep and depth_p == depth_b == depth_s == 0:
            piece = body[start:i].strip()
            if piece:
                items.append((piece, body[:start].count("\n")))
            start = i + 1
        i += 1
    tail = body[start:].strip()
    if tail:
        items.append((tail, body[:start].count("\n")))
    return items


def _line_of(text: str, pos: int) -> int:
    return text.count("\n", 0, pos) + 1


# ── 1. Drizzle ORM ────────────────────────────────────────────────────────────────────────────

_DRIZZLE_SCHEMA_VAR_RE = re.compile(
    r"(?:const|let|var)\s+(?P<var>[A-Za-z_]\w*)\s*=\s*(?:pgSchema|mysqlSchema)\(\s*['\"](?P<schema>[^'\"]+)['\"]\s*\)"
)
_DRIZZLE_TABLE_RE = re.compile(
    r"(?:export\s+)?(?:const|let|var)\s+(?P<var>[A-Za-z_]\w*)\s*=\s*"
    r"(?:(?P<schema_var>[A-Za-z_]\w*)\s*\.\s*table|(?P<fn>pgTable|mysqlTable|sqliteTable))\s*\(\s*"
    r"['\"](?P<name>[^'\"]+)['\"]\s*,\s*\{",
    re.MULTILINE,
)
_DRIZZLE_COL_CALL_RE = re.compile(
    r"^(?P<prop>[A-Za-z_]\w*)\s*:\s*(?P<ctype>[A-Za-z_]\w*)\s*\((?P<args>[^)]*)\)(?P<chain>.*)$",
    re.DOTALL,
)
_DRIZZLE_REF_RE = re.compile(
    r"\.references\(\s*\(\s*\)\s*=>\s*(?P<target_var>[A-Za-z_]\w*)\s*\.\s*(?P<target_prop>[A-Za-z_]\w*)"
    r"(?:\s*,\s*\{(?P<opts>[^}]*)\})?\s*\)",
    re.DOTALL,
)
_DRIZZLE_IDX_RE = re.compile(
    r"(?P<kind>uniqueIndex|index)\(\s*['\"](?P<name>[^'\"]+)['\"]\s*\)\s*\.on\((?P<cols>[^)]+)\)"
)


def _paren_delta(line: str) -> int:
    """Chênh lệch dấu `(` trừ `)` ngoài chuỗi ký tự và chú thích dòng trên một dòng TS/JS."""
    delta = 0
    quote: str | None = None
    escaped = False
    i, n = 0, len(line)
    while i < n:
        ch = line[i]
        if escaped:
            escaped = False
            i += 1
            continue
        if quote is not None:
            if ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
            i += 1
            continue
        if ch == "/" and i + 1 < n and line[i + 1] == "/":
            break
        if ch in ("'", '"', "`"):
            quote = ch
        elif ch == "(":
            delta += 1
        elif ch == ")":
            delta -= 1
        i += 1
    return delta


def _iter_decorated_members(body: str) -> list[tuple[str, str, int]]:
    """Gom cụm decorator (kể cả decorator nhiều dòng `@Column({\n  ...\n})`) cùng dòng khai báo thuộc tính kế tiếp."""
    out: list[tuple[str, str, int]] = []
    dec_buf: list[str] = []
    paren_depth = 0
    in_block_comment = False
    for offset, raw_line in enumerate(body.splitlines()):
        s = raw_line.strip()
        if in_block_comment:
            if "*/" in s:
                in_block_comment = False
            continue
        if s.startswith("/*"):
            if "*/" not in s[2:]:
                in_block_comment = True
            continue
        if not s or s.startswith("//"):
            continue
        if paren_depth > 0:
            dec_buf.append(s)
            paren_depth = max(0, paren_depth + _paren_delta(s))
            continue
        if s.startswith("@"):
            dec_buf.append(s)
            paren_depth = max(0, paren_depth + _paren_delta(s))
            continue
        if dec_buf:
            out.append((" ".join(dec_buf), s, offset))
            dec_buf.clear()
    return out


_DRIZZLE_SPREAD_OBJ_RE = re.compile(
    r"(?:export\s+)?(?:const|let|var)\s+(?P<var>[A-Za-z_]\w*)\s*(?::[^=]+)?=\s*\{",
    re.MULTILINE,
)
_DRIZZLE_PK_FN_RE = re.compile(r"primaryKey\(\s*\{[^}]*columns\s*:\s*\[([^\]]+)\]", re.DOTALL)
_DRIZZLE_FK_FN_RE = re.compile(
    r"foreignKey\(\s*\{[^}]*columns\s*:\s*\[([^\]]+)\][^}]*foreignColumns\s*:\s*\[([^\]]+)\]",
    re.DOTALL,
)


def _collect_drizzle_spread_helpers(text: str) -> dict[str, list[str]]:
    """Thu thập đối tượng cột dùng lại (`const timestamps = { createdAt: timestamp('created_at'), ... }`) để mở rộng `...timestamps`."""
    helpers: dict[str, list[str]] = {}
    for m in _DRIZZLE_SPREAD_OBJ_RE.finditer(text):
        vname = m.group("var")
        open_b = m.end() - 1
        close_b = _find_matching(text, open_b, "{", "}")
        if close_b == -1 or close_b - open_b > 2000:
            continue
        body = text[open_b + 1 : close_b]
        pieces = [p.strip() for p, _ in _split_top_level(body) if _DRIZZLE_COL_CALL_RE.match(p.strip())]
        if pieces:
            helpers[vname] = pieces
    return helpers


_DRIZZLE_IMPORT_RE = re.compile(r"""['"]drizzle-orm(?:/[^'"]*)?['"]""")


def extract_drizzle_ts(text: str, rel_path: str | None, out: DbSchemaExtraction) -> None:
    if not any(k in text for k in ("pgTable", "mysqlTable", "sqliteTable", ".table(")):
        return
    has_drizzle_import = bool(_DRIZZLE_IMPORT_RE.search(text))
    schema_vars = {m.group("var"): m.group("schema") for m in _DRIZZLE_SCHEMA_VAR_RE.finditer(text)}
    spread_helpers = _collect_drizzle_spread_helpers(text)
    var_to_table: dict[str, ParsedTable] = {}
    var_prop_to_col: dict[tuple[str, str], str] = {}
    pending_fks: list[tuple[str, str, str, str, str, str, int]] = []

    for m in _DRIZZLE_TABLE_RE.finditer(text):
        schema_var = m.group("schema_var")
        if schema_var is not None and schema_var not in schema_vars and not has_drizzle_import:
            continue
        var_name = m.group("var")
        schema = schema_vars.get(schema_var or "", "public")
        table_name = m.group("name")
        open_brace = m.end() - 1
        close_brace = _find_matching(text, open_brace, "{", "}")
        if close_brace == -1:
            continue
        call_open = text.rfind("(", m.start(), open_brace)
        call_close = _find_matching(text, call_open, "(", ")") if call_open != -1 else -1
        start_line = _line_of(text, m.start())
        end_line = _line_of(text, call_close if call_close != -1 else close_brace)
        table = ParsedTable(
            schema=schema,
            name=table_name,
            kind="table",
            source="orm",
            file=rel_path,
            line_start=start_line,
            line_end=end_line,
            model_name=var_name,
        )
        body = text[open_brace + 1:close_brace]
        body_start_line = _line_of(text, open_brace + 1)

        def _process_col_piece(
            piece_text: str,
            line_off: int,
            *,
            _var_name: str = var_name,
            _table: ParsedTable = table,
            _body_start_line: int = body_start_line,
        ) -> None:
            cm = _DRIZZLE_COL_CALL_RE.match(piece_text.strip())
            if not cm:
                return
            prop = cm.group("prop")
            ctype = cm.group("ctype").lower()
            args = cm.group("args").strip()
            chain = cm.group("chain") or ""
            col_name_m = re.match(r"['\"]([^'\"]+)['\"]", args)
            col_name = col_name_m.group(1) if col_name_m else prop
            var_prop_to_col[(_var_name, prop)] = col_name
            is_pk = ".primaryKey(" in chain
            is_unique = ".unique(" in chain
            is_not_null = ".notNull(" in chain or is_pk
            def_m = re.search(r"\.default\(([^)]+)\)", chain)
            ref_m = _DRIZZLE_REF_RE.search(chain)
            _table.upsert_column(
                ParsedColumn(
                    name=col_name,
                    data_type=ctype,
                    is_pk=is_pk,
                    is_fk=ref_m is not None,
                    is_unique=is_unique,
                    is_nullable=not is_not_null,
                    default_value=def_m.group(1).strip() if def_m else None,
                )
            )
            if ref_m:
                opts = ref_m.group("opts") or ""
                del_m = re.search(r"onDelete\s*:\s*['\"]([^'\"]+)['\"]", opts)
                upd_m = re.search(r"onUpdate\s*:\s*['\"]([^'\"]+)['\"]", opts)
                pending_fks.append((
                    _table.full_name,
                    col_name,
                    ref_m.group("target_var"),
                    ref_m.group("target_prop"),
                    del_m.group(1) if del_m else "",
                    upd_m.group(1) if upd_m else "",
                    _body_start_line + line_off,
                ))

        for piece, line_off in _split_top_level(body):
            stripped_piece = piece.strip()
            m_spread = re.match(r"^\.\.\.([A-Za-z_]\w*)$", stripped_piece)
            if m_spread and m_spread.group(1) in spread_helpers:
                for sub_piece in spread_helpers[m_spread.group(1)]:
                    _process_col_piece(sub_piece, line_off)
                continue
            _process_col_piece(stripped_piece, line_off)

        # Đối số thứ 3: callback `(t) => ({ ... })` hoặc mảng v0.36+ `(t) => [primaryKey(...), foreignKey(...), index(...)]`
        after = text[close_brace + 1 : call_close] if call_close > close_brace else text[close_brace + 1 : close_brace + 900]
        for idx_m in _DRIZZLE_IDX_RE.finditer(after):
            raw_cols = re.findall(r"\.([A-Za-z_]\w*)", idx_m.group("cols"))
            mapped_cols = [var_prop_to_col.get((var_name, c), c) for c in raw_cols]
            if mapped_cols:
                table.indexes.append(
                    ParsedIndex(
                        name=idx_m.group("name"),
                        columns=mapped_cols,
                        is_unique=idx_m.group("kind") == "uniqueIndex",
                    )
                )
        for pk_m in _DRIZZLE_PK_FN_RE.finditer(after):
            for prop in re.findall(r"\.([A-Za-z_]\w*)", pk_m.group(1)):
                col = table.get_column(var_prop_to_col.get((var_name, prop), prop))
                if col is not None:
                    col.is_pk = True
                    col.is_nullable = False
        for fk_m in _DRIZZLE_FK_FN_RE.finditer(after):
            src_props = re.findall(r"\.([A-Za-z_]\w*)", fk_m.group(1))
            dst_refs = re.findall(r"([A-Za-z_]\w*)\.([A-Za-z_]\w*)", fk_m.group(2))
            for sp, (tv, tp) in zip(src_props, dst_refs, strict=False):
                scol = var_prop_to_col.get((var_name, sp), sp)
                col_obj = table.get_column(scol)
                if col_obj is not None:
                    col_obj.is_fk = True
                pending_fks.append((table.full_name, scol, tv, tp, "", "", end_line))
        out.add_table(table)
        var_to_table[var_name] = table

    for src_full, src_col, t_var, t_prop, on_del, on_upd, lineno in pending_fks:
        target = var_to_table.get(t_var) or out.find_table(t_var)
        target_full = target.full_name if target is not None else make_full_name("public", t_var)
        dst_col = var_prop_to_col.get((t_var, t_prop), t_prop)
        out.foreign_keys.append(
            ParsedForeignKey(
                source_table=src_full,
                source_column=src_col,
                target_table=target_full,
                target_column=dst_col,
                on_delete=normalize_action(on_del),
                on_update=normalize_action(on_upd),
                file=rel_path,
                line=lineno,
                source="orm",
            )
        )


# ── 2. TypeORM ────────────────────────────────────────────────────────────────────────────────

_TYPEORM_ENTITY_RE = re.compile(
    r"@(?P<dec>Entity|ViewEntity)\((?P<args>[^)]*)\)\s*(?:@[A-Za-z_]\w*(?:\([^)]*\))?\s*)*"
    r"(?:export\s+)?class\s+(?P<cls>[A-Za-z_]\w*)[^{]*\{",
    re.MULTILINE | re.DOTALL,
)
_TYPEORM_CLASS_INDEX_RE = re.compile(
    r"@Index\(\s*(?:['\"](?P<name>[^'\"]+)['\"]\s*,\s*)?\[(?P<cols>[^\]]+)\](?:[^)]*unique\s*:\s*(?P<uq>true|false))?"
)


def _extract_typeorm_class_members(
    body: str,
    body_start_line: int,
    table: ParsedTable,
    rel_path: str | None,
    pending_rels: list[tuple[str, str, str, str | None, str, int]],
) -> None:
    for decs, s, offset in _iter_decorated_members(body):
        prop_m = re.match(r"^(?:public|private|protected|readonly|\s)*(?P<prop>[A-Za-z_]\w*)(?P<opt>\??)!?\s*(?::\s*(?P<ts>[^;=]+))?", s)
        if not prop_m:
            continue
        prop = prop_m.group("prop")
        ts_type = (prop_m.group("ts") or "unknown").strip().split("|")[0].strip()
        lineno = body_start_line + offset
        if any(k in decs for k in ("@ManyToOne", "@OneToOne")):
            rel_m = re.search(r"@(?:ManyToOne|OneToOne)\(\s*\(\s*\)\s*=>\s*([A-Za-z_]\w*)", decs)
            if rel_m:
                target_cls = rel_m.group(1)
                join_m = re.search(r"@JoinColumn\(\s*\{([^}]*)\}\s*\)", decs)
                col_name = f"{camel_to_snake(prop)}_id"
                ref_col: str | None = None
                if join_m:
                    nm = re.search(r"name\s*:\s*['\"]([^'\"]+)['\"]", join_m.group(1))
                    rm = re.search(r"referencedColumnName\s*:\s*['\"]([^'\"]+)['\"]", join_m.group(1))
                    if nm:
                        col_name = nm.group(1)
                    if rm:
                        ref_col = rm.group(1)
                del_m = re.search(r"onDelete\s*:\s*['\"]([^'\"]+)['\"]", decs)
                nullable = bool(re.search(r"nullable\s*:\s*true", decs)) or prop_m.group("opt") == "?"
                table.upsert_column(
                    ParsedColumn(
                        name=col_name,
                        data_type="uuid" if "string" in ts_type.lower() else "integer",
                        is_fk=True,
                        is_nullable=nullable,
                    )
                )
                pending_rels.append((table.full_name, col_name, target_cls, ref_col, del_m.group(1) if del_m else "", lineno))
            continue
        if any(k in decs for k in ("@PrimaryGeneratedColumn", "@PrimaryColumn", "@Column", "@CreateDateColumn", "@UpdateDateColumn")):
            is_pk = "@PrimaryGeneratedColumn" in decs or "@PrimaryColumn" in decs
            col_name_m = re.search(r"name\s*:\s*['\"]([^'\"]+)['\"]", decs)
            col_name = col_name_m.group(1) if col_name_m else prop
            type_m = re.search(r"type\s*:\s*['\"]([^'\"]+)['\"]", decs)
            if not type_m:
                prim_m = re.search(r"@PrimaryGeneratedColumn\(\s*['\"]([^'\"]+)['\"]", decs)
                data_type = prim_m.group(1) if prim_m else ("timestamp" if "DateColumn" in decs else ts_type.lower())
            else:
                data_type = type_m.group(1)
            is_unique = bool(re.search(r"unique\s*:\s*true", decs))
            is_nullable = (bool(re.search(r"nullable\s*:\s*true", decs)) or prop_m.group("opt") == "?") and not is_pk
            table.upsert_column(
                ParsedColumn(
                    name=col_name,
                    data_type=data_type or "unknown",
                    is_pk=is_pk,
                    is_unique=is_unique,
                    is_nullable=is_nullable,
                )
            )
            if "@Index(" in decs:
                table.indexes.append(ParsedIndex(name=f"idx_{table.name}_{col_name}", columns=[col_name], is_unique=is_unique))


def extract_typeorm_ts(text: str, rel_path: str | None, out: DbSchemaExtraction) -> None:
    if "@Entity(" not in text and "@ViewEntity(" not in text:
        return
    cls_to_table: dict[str, ParsedTable] = {}
    pending_rels: list[tuple[str, str, str, str | None, str, int]] = []
    for m in _TYPEORM_ENTITY_RE.finditer(text):
        cls_name = m.group("cls")
        args = m.group("args").strip()
        schema = "public"
        table_name = camel_to_snake(cls_name)
        name_m = re.search(r"name\s*:\s*['\"]([^'\"]+)['\"]", args)
        schema_m = re.search(r"schema\s*:\s*['\"]([^'\"]+)['\"]", args)
        plain_m = re.match(r"^['\"]([^'\"]+)['\"]", args)
        if name_m:
            table_name = name_m.group(1)
        elif plain_m:
            table_name = plain_m.group(1)
        if schema_m:
            schema = schema_m.group(1)
        open_b = m.end() - 1
        close_b = _find_matching(text, open_b, "{", "}")
        if close_b == -1:
            continue
        table = ParsedTable(
            schema=schema,
            name=table_name,
            kind="view" if m.group("dec") == "ViewEntity" else "table",
            source="orm",
            file=rel_path,
            line_start=_line_of(text, m.start()),
            line_end=_line_of(text, close_b),
            model_name=cls_name,
        )
        # Class-level @Index decorators
        header_chunk = text[m.start():open_b]
        for idx_m in _TYPEORM_CLASS_INDEX_RE.finditer(header_chunk):
            cols = [c.strip().strip("'\"") for c in idx_m.group("cols").split(",") if c.strip()]
            if cols:
                idx_name = idx_m.group("name") or f"idx_{table_name}_{'_'.join(cols)}"
                table.indexes.append(ParsedIndex(name=idx_name, columns=cols, is_unique=idx_m.group("uq") == "true"))
        _extract_typeorm_class_members(
            text[open_b + 1:close_b], _line_of(text, open_b + 1), table, rel_path, pending_rels
        )
        out.add_table(table)
        cls_to_table[cls_name] = table

    for src_full, src_col, target_cls, ref_col, on_del, lineno in pending_rels:
        target = cls_to_table.get(target_cls) or out.find_table(camel_to_snake(target_cls))
        target_full = target.full_name if target is not None else make_full_name("public", camel_to_snake(target_cls))
        out.foreign_keys.append(
            ParsedForeignKey(
                source_table=src_full,
                source_column=src_col,
                target_table=target_full,
                target_column=ref_col,
                on_delete=normalize_action(on_del),
                file=rel_path,
                line=lineno,
                source="orm",
            )
        )


# ── 3. Sequelize & Knex ───────────────────────────────────────────────────────────────────────

_SEQ_DEFINE_RE = re.compile(
    r"(?:\.define\(\s*['\"](?P<model>[^'\"]+)['\"]\s*,\s*\{|(?P<cls>[A-Za-z_]\w*)\.init\(\s*\{)",
    re.MULTILINE,
)
_KNEX_CREATE_RE = re.compile(
    r"(?:withSchema\(\s*['\"](?P<schema>[^'\"]+)['\"]\s*\)\s*\.\s*)?"
    r"createTable\(\s*['\"](?P<name>[^'\"]+)['\"]\s*,\s*(?:function\s*\(\s*(?P<arg1>[A-Za-z_]\w*)\s*\)|(?:\(?\s*(?P<arg2>[A-Za-z_]\w*)\s*\)?\s*=>))\s*\{",
    re.MULTILINE,
)


def _extract_sequelize_models(text: str, rel_path: str | None, out: DbSchemaExtraction) -> None:
    if ".define(" not in text and ".init(" not in text:
        return
    for m in _SEQ_DEFINE_RE.finditer(text):
        model = m.group("model") or m.group("cls") or ""
        if not model:
            continue
        open_b = m.end() - 1
        close_b = _find_matching(text, open_b, "{", "}")
        if close_b == -1:
            continue
        body = text[open_b + 1:close_b]
        if "DataTypes." not in body and "Sequelize." not in body and "primaryKey" not in body:
            continue
        opts_chunk = text[close_b + 1:close_b + 300]
        tn_m = re.search(r"tableName\s*:\s*['\"]([^'\"]+)['\"]", opts_chunk)
        sc_m = re.search(r"schema\s*:\s*['\"]([^'\"]+)['\"]", opts_chunk)
        table_name = tn_m.group(1) if tn_m else camel_to_snake(model)
        schema = sc_m.group(1) if sc_m else "public"
        table = ParsedTable(
            schema=schema,
            name=table_name,
            kind="table",
            source="orm",
            file=rel_path,
            line_start=_line_of(text, m.start()),
            line_end=_line_of(text, close_b),
            model_name=model,
        )
        body_line = _line_of(text, open_b + 1)
        for piece, line_off in _split_top_level(body):
            pm = re.match(r"^(?P<col>[A-Za-z_]\w*)\s*:\s*(?P<spec>.+)$", piece.strip(), re.DOTALL)
            if not pm:
                continue
            col_name, spec = pm.group("col"), pm.group("spec")
            tm = re.search(r"(?:DataTypes|Sequelize)\.([A-Za-z_]\w*(?:\([^)]*\))?)", spec)
            is_pk = bool(re.search(r"primaryKey\s*:\s*true", spec))
            ref_m = re.search(r"references\s*:\s*\{(?P<rbody>[^}]+)\}", spec, re.DOTALL)
            table.upsert_column(
                ParsedColumn(
                    name=col_name,
                    data_type=tm.group(1).lower() if tm else "unknown",
                    is_pk=is_pk,
                    is_fk=ref_m is not None,
                    is_unique=bool(re.search(r"unique\s*:\s*true", spec)),
                    is_nullable=not (bool(re.search(r"allowNull\s*:\s*false", spec)) or is_pk),
                )
            )
            if ref_m and (rm_m := re.search(r"model\s*:\s*['\"]([^'\"]+)['\"]", ref_m.group("rbody"))):
                rk_m = re.search(r"key\s*:\s*['\"]([^'\"]+)['\"]", ref_m.group("rbody"))
                del_m = re.search(r"onDelete\s*:\s*['\"]([^'\"]+)['\"]", spec)
                out.foreign_keys.append(
                    ParsedForeignKey(
                        source_table=table.full_name,
                        source_column=col_name,
                        target_table=make_full_name(schema, rm_m.group(1)),
                        target_column=rk_m.group(1) if rk_m else None,
                        on_delete=normalize_action(del_m.group(1) if del_m else None),
                        file=rel_path,
                        line=body_line + line_off,
                        source="orm",
                    )
                )
        out.add_table(table)


def _extract_knex_tables(text: str, rel_path: str | None, out: DbSchemaExtraction) -> None:
    if "createTable(" not in text:
        return
    for m in _KNEX_CREATE_RE.finditer(text):
        schema = m.group("schema") or "public"
        table_name = m.group("name")
        arg = m.group("arg1") or m.group("arg2") or "table"
        open_b = m.end() - 1
        close_b = _find_matching(text, open_b, "{", "}")
        if close_b == -1:
            continue
        table = ParsedTable(
            schema=schema,
            name=table_name,
            kind="table",
            source="orm",
            file=rel_path,
            line_start=_line_of(text, m.start()),
            line_end=_line_of(text, close_b),
        )
        body = text[open_b + 1:close_b]
        body_line = _line_of(text, open_b + 1)
        col_re = re.compile(rf"\b{re.escape(arg)}\s*\.\s*(?P<fn>[A-Za-z_]\w*)\(\s*['\"](?P<col>[^'\"]+)['\"][^;]*")
        for cm in col_re.finditer(body):
            fn = cm.group("fn")
            if fn in ("index", "unique", "primary", "foreign", "dropColumn", "timestamps"):
                continue
            col_name, stmt = cm.group("col"), cm.group(0)
            is_pk = fn in ("increments", "bigIncrements") or ".primary(" in stmt
            ref_m = re.search(r"\.references\(\s*['\"]([^'\"]+)['\"]\s*\)(?:\s*\.inTable\(\s*['\"]([^'\"]+)['\"]\s*\))?", stmt)
            table.upsert_column(
                ParsedColumn(
                    name=col_name,
                    data_type="serial" if fn in ("increments", "bigIncrements") else fn.lower(),
                    is_pk=is_pk,
                    is_fk=ref_m is not None,
                    is_unique=".unique(" in stmt,
                    is_nullable=not (".notNullable(" in stmt or is_pk),
                )
            )
            if ref_m:
                ref_target, in_table = ref_m.group(1), ref_m.group(2)
                dst_table, dst_col = (in_table, ref_target) if in_table else (ref_target.rsplit(".", 1) if "." in ref_target else ("", ""))
                if dst_table:
                    del_m = re.search(r"\.onDelete\(\s*['\"]([^'\"]+)['\"]\s*\)", stmt)
                    out.foreign_keys.append(
                        ParsedForeignKey(
                            source_table=table.full_name,
                            source_column=col_name,
                            target_table=make_full_name(schema, dst_table),
                            target_column=dst_col or None,
                            on_delete=normalize_action(del_m.group(1) if del_m else None),
                            file=rel_path,
                            line=body_line + body[:cm.start()].count("\n"),
                            source="orm",
                        )
                    )
        idx_re = re.compile(rf"\b{re.escape(arg)}\s*\.\s*(?P<kind>index|unique)\(\s*\[(?P<cols>[^\]]+)\](?:\s*,\s*['\"](?P<iname>[^'\"]+)['\"])?")
        for im in idx_re.finditer(body):
            cols = [c.strip().strip("'\"") for c in im.group("cols").split(",") if c.strip()]
            if cols:
                iname = im.group("iname") or f"idx_{table_name}_{'_'.join(cols)}"
                table.indexes.append(ParsedIndex(name=iname, columns=cols, is_unique=im.group("kind") == "unique"))
        out.add_table(table)


def extract_sequelize_knex_ts(text: str, rel_path: str | None, out: DbSchemaExtraction) -> None:
    _extract_sequelize_models(text, rel_path, out)
    _extract_knex_tables(text, rel_path, out)


# ── 4. Mongoose (`@Schema()` NestJS & `new Schema(...)`) ──────────────────────────────────────

_MONGOOSE_DECORATOR_RE = re.compile(
    r"@Schema\((?P<args>[^)]*)\)\s*(?:export\s+)?class\s+(?P<cls>[A-Za-z_]\w*)[^{]*\{",
    re.MULTILINE | re.DOTALL,
)
_MONGOOSE_NEW_SCHEMA_RE = re.compile(
    r"(?:const|let|var)\s+(?P<var>[A-Za-z_]\w*)\s*=\s*new\s+(?:mongoose\.)?Schema(?:<[^>]+>)?\s*\(\s*\{",
    re.MULTILINE,
)
_MONGOOSE_MODEL_RE = re.compile(
    r"(?:mongoose\.)?model(?:<[^>]+>)?\(\s*['\"](?P<model>[^'\"]+)['\"]\s*,\s*(?P<var>[A-Za-z_]\w*)(?:\s*,\s*['\"](?P<coll>[^'\"]+)['\"])?"
)


def _ensure_mongo_id(table: ParsedTable) -> None:
    if table.get_column("_id") is None:
        table.columns.insert(
            0,
            ParsedColumn(name="_id", data_type="ObjectId", is_pk=True, is_nullable=False, order=0),
        )
        for i, c in enumerate(table.columns):
            c.order = i


def _extract_mongoose_decorators(
    text: str,
    rel_path: str | None,
    out: DbSchemaExtraction,
    model_to_coll: dict[str, ParsedTable],
    pending_refs: list[tuple[str, str, str, int]],
) -> None:
    for m in _MONGOOSE_DECORATOR_RE.finditer(text):
        cls_name = m.group("cls")
        coll_m = re.search(r"collection\s*:\s*['\"]([^'\"]+)['\"]", m.group("args") or "")
        coll_name = coll_m.group(1) if coll_m else f"{camel_to_snake(cls_name)}s"
        open_b = m.end() - 1
        close_b = _find_matching(text, open_b, "{", "}")
        if close_b == -1:
            continue
        table = ParsedTable(
            schema="mongo",
            name=coll_name,
            kind="collection",
            source="orm",
            file=rel_path,
            line_start=_line_of(text, m.start()),
            line_end=_line_of(text, close_b),
            model_name=cls_name,
        )
        body = text[open_b + 1:close_b]
        body_line = _line_of(text, open_b + 1)
        for decs, s, off in _iter_decorated_members(body):
            if "@Prop(" not in decs:
                continue
            pm = re.match(r"^(?:public|private|protected|readonly|\s)*(?P<prop>[A-Za-z_]\w*)(?P<opt>\??)!?\s*(?::\s*(?P<ts>[^;=]+))?", s)
            if not pm:
                continue
            prop = pm.group("prop")
            ts_type = (pm.group("ts") or "mixed").strip().split("|")[0].strip()
            ref_m = re.search(r"ref\s*:\s*['\"]([^'\"]+)['\"]", decs)
            req = bool(re.search(r"required\s*:\s*true", decs))
            uq = bool(re.search(r"unique\s*:\s*true", decs))
            indexed = bool(re.search(r"index\s*:\s*true", decs))
            table.upsert_column(
                ParsedColumn(
                    name=prop,
                    data_type="ObjectId" if ref_m or "ObjectId" in ts_type else ts_type.lower(),
                    is_pk=(prop == "_id"),
                    is_fk=ref_m is not None,
                    is_unique=uq,
                    is_nullable=not req and prop != "_id",
                )
            )
            if indexed or uq:
                table.indexes.append(ParsedIndex(name=f"idx_{coll_name}_{prop}", columns=[prop], is_unique=uq))
            if ref_m:
                pending_refs.append((table.full_name, prop, ref_m.group(1), body_line + off))
        _ensure_mongo_id(table)
        out.add_table(table)
        model_to_coll[cls_name] = table


def _extract_mongoose_classic(
    text: str,
    rel_path: str | None,
    out: DbSchemaExtraction,
    model_to_coll: dict[str, ParsedTable],
    pending_refs: list[tuple[str, str, str, int]],
) -> None:
    var_to_model: dict[str, tuple[str, str]] = {}
    for mm in _MONGOOSE_MODEL_RE.finditer(text):
        mname = mm.group("model")
        var_to_model[mm.group("var")] = (mname, mm.group("coll") or f"{camel_to_snake(mname)}s")

    for m in _MONGOOSE_NEW_SCHEMA_RE.finditer(text):
        var = m.group("var")
        open_b = m.end() - 1
        close_b = _find_matching(text, open_b, "{", "}")
        if close_b == -1:
            continue
        base = var.removesuffix("Schema")
        model_name, coll_name = var_to_model.get(var, (base, f"{camel_to_snake(base)}s"))
        table = ParsedTable(
            schema="mongo",
            name=coll_name,
            kind="collection",
            source="orm",
            file=rel_path,
            line_start=_line_of(text, m.start()),
            line_end=_line_of(text, close_b),
            model_name=model_name,
        )
        body = text[open_b + 1:close_b]
        body_line = _line_of(text, open_b + 1)
        for piece, line_off in _split_top_level(body):
            pm = re.match(r"^(?P<field>[A-Za-z_]\w*)\s*:\s*(?P<spec>.+)$", piece.strip(), re.DOTALL)
            if not pm:
                continue
            fname, spec = pm.group("field"), pm.group("spec").strip()
            ref_m = re.search(r"ref\s*:\s*['\"]([^'\"]+)['\"]", spec)
            type_m = re.search(r"type\s*:\s*([A-Za-z_][\w.]*)", spec)
            dtype = type_m.group(1).rsplit(".", 1)[-1] if type_m else (spec if re.match(r"^[A-Za-z_]\w*$", spec) else ("ObjectId" if ref_m else "mixed"))
            uq = bool(re.search(r"unique\s*:\s*true", spec))
            table.upsert_column(
                ParsedColumn(
                    name=fname,
                    data_type=dtype,
                    is_pk=(fname == "_id"),
                    is_fk=ref_m is not None,
                    is_unique=uq,
                    is_nullable=not bool(re.search(r"required\s*:\s*true", spec)) and fname != "_id",
                )
            )
            if uq or re.search(r"index\s*:\s*true", spec):
                table.indexes.append(ParsedIndex(name=f"idx_{coll_name}_{fname}", columns=[fname], is_unique=uq))
            if ref_m:
                pending_refs.append((table.full_name, fname, ref_m.group(1), body_line + line_off))
        _ensure_mongo_id(table)
        out.add_table(table)
        model_to_coll[model_name] = table


_MONGOOSE_IMPORT_HINT_RE = re.compile(r"\bmongoose\b|@nestjs/mongoose|\bSchema\.Types\b|\bmongoose\.model\b|\bSchemaFactory\b")


def extract_mongoose_ts(text: str, rel_path: str | None, out: DbSchemaExtraction) -> None:
    if "@Schema(" not in text and "Schema(" not in text:
        return
    if "@Schema(" not in text and not _MONGOOSE_IMPORT_HINT_RE.search(text):
        return
    model_to_coll: dict[str, ParsedTable] = {}
    pending_refs: list[tuple[str, str, str, int]] = []
    _extract_mongoose_decorators(text, rel_path, out, model_to_coll, pending_refs)
    _extract_mongoose_classic(text, rel_path, out, model_to_coll, pending_refs)

    for src_full, src_col, ref_model, lineno in pending_refs:
        target = model_to_coll.get(ref_model) or out.find_table(make_full_name("mongo", f"{camel_to_snake(ref_model)}s"), "mongo")
        target_full = target.full_name if target is not None else make_full_name("mongo", ref_model)
        out.foreign_keys.append(
            ParsedForeignKey(
                source_table=src_full,
                source_column=src_col,
                target_table=target_full,
                target_column="_id",
                on_delete="NO ACTION",
                file=rel_path,
                line=lineno,
                source="orm",
            )
        )


def resolve_ts_foreign_keys(out: DbSchemaExtraction) -> None:
    """Pha 2 xuyên tệp cho Drizzle/TypeORM/Mongoose: nối `target_table` theo `model_name` & biến export sang tên bảng thật."""
    by_model: dict[str, ParsedTable] = {}
    for tbl in out.tables.values():
        if tbl.model_name:
            by_model.setdefault(tbl.model_name.lower(), tbl)
            by_model.setdefault(camel_to_snake(tbl.model_name).lower(), tbl)
            by_model.setdefault(f"{camel_to_snake(tbl.model_name).lower()}s", tbl)
    for fk in out.foreign_keys:
        if fk.source != "orm":
            continue
        if out.find_table(fk.target_table) is not None:
            continue
        _, bare = fk.target_table.split(".", 1) if "." in fk.target_table else ("public", fk.target_table)
        hit = by_model.get(bare.lower()) or by_model.get(camel_to_snake(bare).lower())
        if hit is not None:
            fk.target_table = hit.full_name
            if fk.target_column and hit.get_column(fk.target_column) is None:
                snake_col = camel_to_snake(fk.target_column)
                if hit.get_column(snake_col) is not None:
                    fk.target_column = snake_col
