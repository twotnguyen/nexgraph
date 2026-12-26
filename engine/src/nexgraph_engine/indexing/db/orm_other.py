"""Trích xuất ORM C# (EF Core) và Dart (Drift + Flutter `sqflite` inline DDL)."""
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
from nexgraph_engine.indexing.db.sql_ddl import parse_sql_text


def _find_matching_brace(text: str, open_pos: int) -> int:
    depth = 0
    i, n = open_pos, len(text)
    while i < n:
        ch = text[i]
        if ch in ('"', "'"):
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
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def _line_of(text: str, pos: int) -> int:
    return text.count("\n", 0, pos) + 1


# ── 1. C# EF Core ─────────────────────────────────────────────────────────────────────────────

_CS_DBSET_RE = re.compile(r"DbSet<\s*(?P<entity>[A-Za-z_]\w*)\s*>\s+(?P<prop>[A-Za-z_]\w*)")
_CS_CLASS_RE = re.compile(
    r"(?P<attrs>(?:\[[^\]]+\]\s*)*)"
    r"(?:public|internal|private|protected)?\s*(?:sealed|partial|abstract)?\s*class\s+(?P<cls>[A-Za-z_]\w*)[^{]*\{",
    re.MULTILINE,
)
_CS_PROP_RE = re.compile(
    r"(?P<attrs>(?:\[[^\]]+\]\s*)*)"
    r"public\s+(?:virtual\s+|required\s+)?(?P<type>[A-Za-z_][\w.<>?]*)\s+(?P<name>[A-Za-z_]\w*)\s*\{\s*get;"
)
_CS_FLUENT_ENTITY_RE = re.compile(
    r"Entity<\s*(?P<entity>[A-Za-z_]\w*)\s*>\(\s*(?P<var>[A-Za-z_]\w*)\s*=>\s*\{",
    re.MULTILINE,
)
_CS_TYPE_MAP = {
    "int": "integer", "int32": "integer", "long": "bigint", "int64": "bigint",
    "short": "smallint", "guid": "uuid", "string": "text", "bool": "boolean",
    "boolean": "boolean", "decimal": "numeric", "double": "double precision",
    "float": "real", "datetime": "timestamptz", "datetimeoffset": "timestamptz",
    "dateonly": "date", "byte[]": "bytea",
}


def _parse_efcore_properties(
    cls_name: str,
    schema: str,
    body: str,
    open_b: int,
    text: str,
    rel_path: str | None,
    table: ParsedTable,
    dbset_names: dict[str, str],
    out: DbSchemaExtraction,
) -> None:
    for pm in _CS_PROP_RE.finditer(body):
        prop_attrs = pm.group("attrs") or ""
        raw_type = pm.group("type")
        prop_name = pm.group("name")
        if raw_type.startswith(("ICollection<", "List<", "IEnumerable<", "HashSet<", "DbSet<")):
            continue
        nullable = raw_type.endswith("?")
        base_type = raw_type.rstrip("?").rsplit(".", 1)[-1]
        sql_type = _CS_TYPE_MAP.get(base_type.lower())
        if sql_type is None and "[ForeignKey" not in prop_attrs and "[Column" not in prop_attrs:
            continue
        col_m = re.search(r'\[Column\(\s*"([^"]+)"', prop_attrs)
        col_name = col_m.group(1) if col_m else prop_name
        type_m = re.search(r'TypeName\s*=\s*"([^"]+)"', prop_attrs)
        final_type = type_m.group(1) if type_m else (sql_type or base_type.lower())
        is_pk = "[Key]" in prop_attrs or prop_name in ("Id", f"{cls_name}Id")
        is_req = "[Required]" in prop_attrs or is_pk or (not nullable and base_type.lower() != "string")
        is_fk = "[ForeignKey" in prop_attrs
        table.upsert_column(
            ParsedColumn(
                name=col_name,
                data_type=final_type,
                is_pk=is_pk,
                is_fk=is_fk,
                is_nullable=not is_req,
            )
        )
        fk_m = re.search(r'\[ForeignKey\(\s*"([^"]+)"\s*\)\]', prop_attrs)
        if fk_m:
            target_hint = fk_m.group(1)
            out.foreign_keys.append(
                ParsedForeignKey(
                    source_table=table.full_name,
                    source_column=col_name,
                    target_table=make_full_name(schema, dbset_names.get(target_hint, target_hint)),
                    target_column=None,
                    on_delete="NO ACTION",
                    file=rel_path,
                    line=_line_of(text, open_b) + body[:pm.start()].count("\n"),
                    source="orm",
                )
            )


def extract_efcore_cs(
    text: str,
    rel_path: str | None,
    out: DbSchemaExtraction,
    *,
    project_dbsets: dict[str, str] | None = None,
) -> None:
    if not project_dbsets and not any(k in text for k in ("[Table", "DbSet<", "HasForeignKey", "[Key]")):
        return

    dbset_names: dict[str, str] = dict(project_dbsets or {})
    for m in _CS_DBSET_RE.finditer(text):
        dbset_names[m.group("entity")] = m.group("prop")
    cls_to_table: dict[str, ParsedTable] = {}

    for m in _CS_CLASS_RE.finditer(text):
        cls_name = m.group("cls")
        attrs = m.group("attrs") or ""
        table_attr = re.search(r'\[Table\(\s*"([^"]+)"(?:\s*,\s*Schema\s*=\s*"([^"]+)")?\s*\)\]', attrs)
        open_b = m.end() - 1
        close_b = _find_matching_brace(text, open_b)
        if close_b == -1:
            continue
        body = text[open_b + 1:close_b]
        if table_attr is None and cls_name not in dbset_names and "[Key]" not in body:
            continue
        schema = (table_attr.group(2) if table_attr and table_attr.group(2) else None) or "public"
        table_name = (table_attr.group(1) if table_attr else None) or dbset_names.get(cls_name) or cls_name
        table = ParsedTable(
            schema=schema,
            name=table_name,
            kind="table",
            source="orm",
            file=rel_path,
            line_start=_line_of(text, m.start()),
            line_end=_line_of(text, close_b),
            model_name=cls_name,
        )
        for idx_m in re.finditer(r"\[Index\(([^)]+)\)\]", attrs):
            cols = re.findall(r'(?:nameof\(([A-Za-z_]\w*)\)|"([^"]+)")', idx_m.group(1))
            flat_cols = [a or b for a, b in cols if a or b]
            is_uq = bool(re.search(r"IsUnique\s*=\s*true", idx_m.group(1)))
            if flat_cols:
                table.indexes.append(
                    ParsedIndex(name=f"idx_{table_name}_{'_'.join(flat_cols)}", columns=flat_cols, is_unique=is_uq)
                )
        _parse_efcore_properties(cls_name, schema, body, open_b, text, rel_path, table, dbset_names, out)
        if table.columns:
            out.add_table(table)
            cls_to_table[cls_name] = table

    # Fluent API trong OnModelCreating
    for fm in _CS_FLUENT_ENTITY_RE.finditer(text):
        entity = fm.group("entity")
        open_b = fm.end() - 1
        close_b = _find_matching_brace(text, open_b)
        if close_b == -1:
            continue
        fbody = text[open_b + 1:close_b]
        fline = _line_of(text, open_b + 1)
        tbl = cls_to_table.get(entity) or out.find_table(dbset_names.get(entity, entity))
        to_tbl = re.search(r'\.ToTable\(\s*"([^"]+)"(?:\s*,\s*"([^"]+)")?\s*\)', fbody)
        if tbl is None:
            schema = (to_tbl.group(2) if to_tbl and to_tbl.group(2) else None) or "public"
            tname = (to_tbl.group(1) if to_tbl else None) or dbset_names.get(entity, entity)
            tbl = ParsedTable(schema=schema, name=tname, kind="table", source="orm", file=rel_path, line_start=fline, line_end=_line_of(text, close_b), model_name=entity)
            out.add_table(tbl)
            cls_to_table[entity] = tbl
        elif to_tbl:
            old_key = tbl.full_name.lower()
            tbl.name = to_tbl.group(1)
            if to_tbl.group(2):
                tbl.schema = to_tbl.group(2)
            out.tables.pop(old_key, None)
            out.add_table(tbl)

        for hm in re.finditer(
            r"\.HasOne(?:<\s*(?P<target>[A-Za-z_]\w*)\s*>)?\((?P<nav>[^)]*)\)"
            r"[^;]*?\.HasForeignKey\([^)]*?=>\s*[A-Za-z_]\w*\.(?P<fk>[A-Za-z_]\w*)\)"
            r"(?P<tail>[^;]*);",
            fbody,
            re.DOTALL,
        ):
            fk_col = hm.group("fk")
            target_entity = hm.group("target")
            if not target_entity:
                nav_m = re.search(r"=>\s*[A-Za-z_]\w*\.([A-Za-z_]\w*)", hm.group("nav"))
                target_entity = nav_m.group(1) if nav_m else ""
            if not target_entity:
                continue
            target_tbl = cls_to_table.get(target_entity) or out.find_table(dbset_names.get(target_entity, target_entity))
            target_full = target_tbl.full_name if target_tbl is not None else make_full_name(tbl.schema, dbset_names.get(target_entity, target_entity))
            del_m = re.search(r"\.OnDelete\(\s*DeleteBehavior\.([A-Za-z_]+)\s*\)", hm.group("tail"))
            tbl.upsert_column(ParsedColumn(name=fk_col, data_type="unknown", is_fk=True))
            out.foreign_keys.append(
                ParsedForeignKey(
                    source_table=tbl.full_name,
                    source_column=fk_col,
                    target_table=target_full,
                    target_column=None,
                    on_delete=normalize_action(del_m.group(1) if del_m else None),
                    file=rel_path,
                    line=fline + fbody[:hm.start()].count("\n"),
                    source="orm",
                )
            )


def collect_efcore_dbsets(text: str) -> dict[str, str]:
    """Thu thập `DbSet<Entity> PropName` từ tệp DbContext để phục vụ trích xuất EF Core xuyên tệp."""
    if "DbSet<" not in text:
        return {}
    return {m.group("entity"): m.group("prop") for m in _CS_DBSET_RE.finditer(text)}


def resolve_csharp_foreign_keys(out: DbSchemaExtraction) -> None:
    """Pha 2 xuyên tệp cho EF Core: ánh xạ `target_table` theo `model_name` khi `[ForeignKey]` trỏ tên lớp ở tệp khác."""
    by_model: dict[str, ParsedTable] = {}
    for tbl in out.tables.values():
        if tbl.model_name:
            by_model.setdefault(tbl.model_name.lower(), tbl)
    for fk in out.foreign_keys:
        if fk.source != "orm" or out.find_table(fk.target_table) is not None:
            continue
        _, bare = fk.target_table.split(".", 1) if "." in fk.target_table else ("public", fk.target_table)
        hit = by_model.get(bare.lower())
        if hit is not None:
            fk.target_table = hit.full_name


# ── 2. Dart Drift & Flutter `sqflite` inline DDL ──────────────────────────────────────────────

_DRIFT_CLASS_RE = re.compile(r"class\s+(?P<cls>[A-Za-z_]\w*)\s+extends\s+Table\s*\{", re.MULTILINE)
_DRIFT_COL_RE = re.compile(
    r"(?P<ctype>IntColumn|Int64Column|TextColumn|BoolColumn|DateTimeColumn|RealColumn|BlobColumn)\s+"
    r"get\s+(?P<name>[A-Za-z_]\w*)\s*=>\s*(?P<expr>[^;]+);",
    re.DOTALL,
)
_DRIFT_TYPE_MAP = {
    "IntColumn": "integer", "Int64Column": "bigint", "TextColumn": "text",
    "BoolColumn": "boolean", "DateTimeColumn": "datetime", "RealColumn": "real", "BlobColumn": "blob",
}
_SQFLITE_STRING_RE = re.compile(
    r"(?:'''(?P<t1>.*?)'''|\"\"\"(?P<t2>.*?)\"\"\"|'(?P<t3>(?:[^'\\]|\\.)*)'|\"(?P<t4>(?:[^\"\\]|\\.)*)\")",
    re.DOTALL,
)
_SQL_DDL_HINT_RE = re.compile(r"\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?(?:TABLE|INDEX|UNIQUE\s+INDEX|VIEW)\b|\bALTER\s+TABLE\b", re.IGNORECASE)


def extract_dart_db(text: str, rel_path: str | None, out: DbSchemaExtraction) -> None:
    # 2a. Drift (`extends Table`)
    if "extends Table" in text:
        cls_to_table: dict[str, ParsedTable] = {}
        pending_fks: list[tuple[str, str, str, str, str, int]] = []
        for m in _DRIFT_CLASS_RE.finditer(text):
            cls_name = m.group("cls")
            open_b = m.end() - 1
            close_b = _find_matching_brace(text, open_b)
            if close_b == -1:
                continue
            body = text[open_b + 1:close_b]
            body_line = _line_of(text, open_b + 1)
            tname_m = re.search(r"get\s+tableName\s*=>\s*['\"]([^'\"]+)['\"]", body)
            table_name = tname_m.group(1) if tname_m else camel_to_snake(cls_name)
            table = ParsedTable(
                schema="main",
                name=table_name,
                kind="table",
                source="orm",
                file=rel_path,
                line_start=_line_of(text, m.start()),
                line_end=_line_of(text, close_b),
                model_name=cls_name,
            )
            for cm in _DRIFT_COL_RE.finditer(body):
                prop = cm.group("name")
                expr = cm.group("expr")
                named_m = re.search(r"\.named\(\s*['\"]([^'\"]+)['\"]\s*\)", expr)
                col_name = named_m.group(1) if named_m else camel_to_snake(prop)
                is_pk = ".autoIncrement()" in expr
                is_uq = ".unique()" in expr
                is_null = ".nullable()" in expr and not is_pk
                ref_m = re.search(
                    r"\.references\(\s*([A-Za-z_]\w*)\s*,\s*#([A-Za-z_]\w*)(?:[^)]*onDelete\s*:\s*KeyAction\.([A-Za-z_]+))?",
                    expr,
                )
                table.upsert_column(
                    ParsedColumn(
                        name=col_name,
                        data_type=_DRIFT_TYPE_MAP.get(cm.group("ctype"), "unknown"),
                        is_pk=is_pk,
                        is_fk=ref_m is not None,
                        is_unique=is_uq,
                        is_nullable=is_null,
                    )
                )
                if ref_m:
                    pending_fks.append((
                        table.full_name,
                        col_name,
                        ref_m.group(1),
                        camel_to_snake(ref_m.group(2)),
                        ref_m.group(3) or "",
                        body_line + body[:cm.start()].count("\n"),
                    ))
            pk_m = re.search(r"get\s+primaryKey\s*=>\s*\{([^}]+)\}", body)
            if pk_m:
                for pcol in pk_m.group(1).split(","):
                    cname = camel_to_snake(pcol.strip())
                    col = table.get_column(cname)
                    if col is not None:
                        col.is_pk = True
                        col.is_nullable = False
            out.add_table(table)
            cls_to_table[cls_name] = table

        for src_full, src_col, t_cls, t_col, on_del, lineno in pending_fks:
            target = cls_to_table.get(t_cls) or out.find_table(camel_to_snake(t_cls), "main")
            target_full = target.full_name if target is not None else make_full_name("main", camel_to_snake(t_cls))
            out.foreign_keys.append(
                ParsedForeignKey(
                    source_table=src_full,
                    source_column=src_col,
                    target_table=target_full,
                    target_column=t_col,
                    on_delete=normalize_action(on_del),
                    file=rel_path,
                    line=lineno,
                    source="orm",
                )
            )

    # 2b. Flutter `sqflite` inline DDL (`db.execute('''CREATE TABLE ...''')`)
    if _SQL_DDL_HINT_RE.search(text):
        for sm in _SQFLITE_STRING_RE.finditer(text):
            snippet = sm.group("t1") or sm.group("t2") or sm.group("t3") or sm.group("t4") or ""
            if not _SQL_DDL_HINT_RE.search(snippet):
                continue
            snippet_line = _line_of(text, sm.start()) - 1
            parse_sql_text(
                snippet,
                rel_path=rel_path,
                extraction=out,
                source="orm",
                default_schema="main",
                line_offset=snippet_line,
            )
