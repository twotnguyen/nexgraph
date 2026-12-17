"""Trích xuất lược đồ ORM Swift: SwiftData (`@Model`), CoreData (`NSManagedObject` & `.xcdatamodeld` XML) và Vapor Fluent (`Model`)."""
from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from pathlib import Path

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

_SWIFT_TYPE_MAP: dict[str, str] = {
    "string": "text",
    "character": "char(1)",
    "int": "integer",
    "int64": "bigint",
    "int32": "integer",
    "int16": "smallint",
    "int8": "smallint",
    "uint": "integer",
    "uint64": "bigint",
    "uint32": "integer",
    "double": "double precision",
    "float": "real",
    "cgfloat": "double precision",
    "decimal": "numeric",
    "nsdecimalnumber": "numeric",
    "bool": "boolean",
    "date": "timestamptz",
    "nsdate": "timestamptz",
    "data": "bytea",
    "nsdata": "bytea",
    "uuid": "uuid",
    "nsuuid": "uuid",
    "url": "text",
    "nsurl": "text",
}

_COREDATA_XML_TYPE_MAP: dict[str, str] = {
    "string": "text",
    "integer 16": "smallint",
    "integer 32": "integer",
    "integer 64": "bigint",
    "decimal": "numeric",
    "double": "double precision",
    "float": "real",
    "boolean": "boolean",
    "date": "timestamptz",
    "binary data": "bytea",
    "uuid": "uuid",
    "uri": "text",
    "transformable": "jsonb",
}

_SWIFT_NON_ENTITY_TYPES = frozenset(_SWIFT_TYPE_MAP) | frozenset({
    "nsset", "nsorderedset", "nsnumber", "any", "anyobject", "void", "never",
})

_XXE_DANGER_RE = re.compile(r"<!(?:DOCTYPE|ENTITY)\b", re.IGNORECASE)
_CLASS_HEADER_RE = re.compile(
    r"\b(?:(?:public|internal|private|fileprivate|open|final)\s+)*"
    r"class\s+(?P<name>[A-Z][A-Za-z0-9_]*)\b(?:\s*:\s*(?P<bases>[^{;]+))?\s*\{"
)
_FLUENT_SCHEMA_RE = re.compile(r'\bstatic\s+let\s+schema\s*=\s*"([^"\n]+)"')
_PROP_LINE_RE = re.compile(
    r"^(?:(?:public|internal|private|fileprivate|open|weak|unowned)\s+)*"
    r"(?:var|let)\s+(?P<name>[A-Za-z_][A-Za-z0-9_]*)\s*:\s*(?P<type>.+?)(?:\s*=.*)?$"
)
_ATTR_HEAD_RE = re.compile(r"@([A-Za-z_][A-Za-z0-9_]*)")
_FLUENT_KEY_RE = re.compile(r'\bkey\s*:\s*(?:"([^"\n]+)"|\.([A-Za-z_][A-Za-z0-9_]*))')
_DELETE_RULE_RE = re.compile(r"\bdeleteRule\s*:\s*\.([A-Za-z_][A-Za-z0-9_]*)")
_INVERSE_KEYPATH_RE = re.compile(r"\binverse\s*:\s*\\([A-Z][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)")
_COLLECTION_TYPE_RE = re.compile(r"^(?:\[([^\]]+)\]|(?:Array|Set|ContiguousArray)\s*<\s*([^>]+)\s*>)\??$")


def _line_of(text: str, pos: int) -> int:
    return text.count("\n", 0, max(0, pos)) + 1


def _strip_swift_comments(text: str) -> str:
    """Xoá chú thích `//` và `/* ... */` ngoài chuỗi Swift, giữ nguyên số dòng."""
    out: list[str] = []
    i, n = 0, len(text)
    in_dq = False
    escaped = False
    block_depth = 0
    while i < n:
        ch = text[i]
        if block_depth > 0:
            if ch == "/" and i + 1 < n and text[i + 1] == "*":
                out.append("  ")
                block_depth += 1
                i += 2
            elif ch == "*" and i + 1 < n and text[i + 1] == "/":
                out.append("  ")
                block_depth -= 1
                i += 2
            else:
                out.append("\n" if ch == "\n" else " ")
                i += 1
            continue
        if in_dq:
            out.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_dq = False
            i += 1
            continue
        if ch == '"':
            in_dq = True
            out.append(ch)
            i += 1
        elif ch == "/" and i + 1 < n and text[i + 1] == "/":
            while i < n and text[i] != "\n":
                out.append(" ")
                i += 1
        elif ch == "/" and i + 1 < n and text[i + 1] == "*":
            out.append("  ")
            block_depth = 1
            i += 2
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def _find_matching(text: str, open_pos: int, open_ch: str, close_ch: str) -> int:
    depth = 0
    in_dq = False
    escaped = False
    for i in range(open_pos, len(text)):
        ch = text[i]
        if in_dq:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_dq = False
            continue
        if ch == '"':
            in_dq = True
        elif ch == open_ch:
            depth += 1
        elif ch == close_ch:
            depth -= 1
            if depth == 0:
                return i
    return -1


def _consume_swift_attrs(raw: str) -> tuple[list[tuple[str, str]], str]:
    """Tách các `@Attr(...)` ở đầu `raw`; trả `([(name, args)], remainder)`."""
    anns: list[tuple[str, str]] = []
    idx = 0
    n = len(raw)
    while idx < n:
        while idx < n and raw[idx].isspace():
            idx += 1
        if idx >= n or raw[idx] != "@":
            break
        m = _ATTR_HEAD_RE.match(raw, idx)
        if not m:
            break
        name = m.group(1)
        j = m.end()
        while j < n and raw[j].isspace():
            j += 1
        args = ""
        if j < n and raw[j] == "(":
            cp = _find_matching(raw, j, "(", ")")
            if cp != -1:
                args = raw[j + 1 : cp]
                j = cp + 1
        anns.append((name, args))
        idx = j
    return anns, raw[idx:].strip()


def _header_attributes_before(text: str, class_pos: int, search_from: int) -> tuple[int, list[tuple[str, str]]]:
    scan_start = max(search_from, class_pos - 1200)
    window = text[scan_start:class_pos]
    last_sep = max(window.rfind("}"), window.rfind(";"))
    if last_sep != -1:
        scan_start = scan_start + last_sep + 1
        window = text[scan_start:class_pos]

    anns: list[tuple[str, str]] = []
    first_pos = class_pos
    i = 0
    while i < len(window):
        if window[i] == "@":
            m = _ATTR_HEAD_RE.match(window, i)
            if m:
                if not anns:
                    first_pos = scan_start + i
                j = m.end()
                while j < len(window) and window[j].isspace():
                    j += 1
                args = ""
                if j < len(window) and window[j] == "(":
                    cp = _find_matching(window, j, "(", ")")
                    if cp != -1:
                        args = window[j + 1 : cp]
                        j = cp + 1
                anns.append((m.group(1), args))
                i = j
                continue
        i += 1
    return first_pos, anns


def _upsert_swift_table(out: DbSchemaExtraction, table: ParsedTable) -> ParsedTable:
    key = table.full_name.lower()
    existing = out.tables.get(key)
    if existing is None:
        return out.add_table(table)
    if existing.source != "orm":
        return existing
    for col in table.columns:
        existing.upsert_column(col)
    known_idx = {i.name.lower() for i in existing.indexes}
    for idx in table.indexes:
        if idx.name.lower() not in known_idx:
            existing.indexes.append(idx)
            known_idx.add(idx.name.lower())
    if not existing.model_name and table.model_name:
        existing.model_name = table.model_name
    if table.file and table.file.lower().endswith(".swift") and (
        not existing.file or not existing.file.lower().endswith(".swift")
    ):
        existing.file = table.file
        existing.line_start = table.line_start
        existing.line_end = table.line_end
    return existing


def _extract_collection_elem(raw_type: str) -> str | None:
    m = _COLLECTION_TYPE_RE.match(raw_type.strip())
    if not m:
        return None
    elem = (m.group(1) or m.group(2) or "").strip().rstrip("?").rsplit(".", 1)[-1]
    return elem or None


def _map_swift_type(raw_type: str) -> tuple[str, bool, str | None]:
    """Trả `(sql_type, is_nullable, base_type_name)`."""
    cleaned = raw_type.strip()
    is_nullable = cleaned.endswith("?") or cleaned.startswith("Optional<")
    if cleaned.startswith("Optional<") and cleaned.endswith(">"):
        cleaned = cleaned[len("Optional<") : -1].strip()
    cleaned = cleaned.rstrip("?!").strip()
    if "<" in cleaned:
        cleaned = cleaned.split("<", 1)[0].strip()
    base = cleaned.rsplit(".", 1)[-1].strip()
    mapped = _SWIFT_TYPE_MAP.get(base.lower())
    return (mapped or base.lower()), is_nullable, base


def _parse_body_properties(body: str) -> list[tuple[list[tuple[str, str]], str, str, int]]:
    """Tách các thuộc tính lưu trữ trong thân class Swift: `[(attrs, prop_name, type_expr, rel_offset)]`."""
    props: list[tuple[list[tuple[str, str]], str, str, int]] = []
    pending_attrs: list[tuple[str, str]] = []
    brace_depth = 0
    offset = 0
    lines = body.splitlines(keepends=True)
    i = 0
    while i < len(lines):
        raw_line = lines[i]
        cur_off = offset
        offset += len(raw_line)
        i += 1
        stripped = raw_line.strip()
        if not stripped:
            continue

        if brace_depth > 0:
            brace_depth = max(0, brace_depth + stripped.count("{") - stripped.count("}"))
            pending_attrs.clear()
            continue

        if stripped.startswith(("func ", "init", "deinit", "subscript", "class ", "struct ", "enum ", "static ")):
            brace_depth = max(0, stripped.count("{") - stripped.count("}"))
            pending_attrs.clear()
            continue

        inline_attrs, rest = _consume_swift_attrs(stripped)
        if not rest:
            # Multi-line @Attribute(...) or @Relationship(...)
            buf = stripped
            while buf.count("(") > buf.count(")") and i < len(lines):
                nxt = lines[i]
                offset += len(nxt)
                i += 1
                buf += " " + nxt.strip()
            attrs, _ = _consume_swift_attrs(buf)
            pending_attrs.extend(attrs)
            continue

        all_attrs = [*pending_attrs, *inline_attrs]
        pending_attrs.clear()

        if "{" in rest:
            brace_depth = max(0, rest.count("{") - rest.count("}"))
            before_brace = rest.split("{", 1)[0].strip()
            # Computed property (no `=` and not `{ willSet`/`didSet }`) -> bỏ qua
            if "=" not in before_brace and "willSet" not in rest and "didSet" not in rest:
                continue
            rest = before_brace

        pm = _PROP_LINE_RE.match(rest)
        if pm:
            type_expr = pm.group("type").strip()
            props.append((all_attrs, pm.group("name"), type_expr, cur_off))

    return props


def _normalize_swiftdata_rule(raw_rule: str | None) -> str:
    if not raw_rule:
        return "NO ACTION"
    low = raw_rule.strip().lower()
    if low == "cascade":
        return "CASCADE"
    if low == "nullify":
        return "SET NULL"
    if low == "deny":
        return "RESTRICT"
    return "NO ACTION"


def _apply_fluent_property(
    table: ParsedTable,
    attr_map: dict[str, str],
    prop_name: str,
    raw_type: str,
    lineno: int,
    pending_fks: list[tuple[str, str, str, str | None, str, int, str | None]],
) -> None:
    if "Children" in attr_map or "Siblings" in attr_map:
        return
    if "ID" in attr_map:
        km = _FLUENT_KEY_RE.search(attr_map["ID"])
        col_name = (km.group(1) or km.group(2)) if km else "id"
        sql_type, _, _ = _map_swift_type(raw_type)
        table.upsert_column(
            ParsedColumn(
                name=col_name,
                data_type=sql_type,
                is_pk=True,
                is_nullable=False,
                default_value="generated",
                default_origin="db",
            )
        )
        return
    if "Timestamp" in attr_map:
        km = _FLUENT_KEY_RE.search(attr_map["Timestamp"])
        col_name = (km.group(1) or km.group(2)) if km else camel_to_snake(prop_name)
        table.upsert_column(ParsedColumn(name=col_name, data_type="timestamptz", is_nullable=True))
        return
    if "Parent" in attr_map or "OptionalParent" in attr_map:
        p_args = attr_map.get("Parent") if "Parent" in attr_map else attr_map.get("OptionalParent", "")
        km = _FLUENT_KEY_RE.search(p_args or "")
        fk_col = (km.group(1) or km.group(2)) if km else f"{camel_to_snake(prop_name)}_id"
        _, is_null, target_cls = _map_swift_type(raw_type)
        if "OptionalParent" in attr_map:
            is_null = True
        table.upsert_column(ParsedColumn(name=fk_col, data_type="uuid", is_fk=True, is_nullable=is_null))
        if target_cls:
            pending_fks.append((table.full_name, fk_col, target_cls, None, "NO ACTION", lineno, None))
        return
    if "Field" in attr_map or "OptionalField" in attr_map or "Enum" in attr_map or "OptionalEnum" in attr_map:
        f_args = (
            attr_map.get("Field")
            or attr_map.get("OptionalField")
            or attr_map.get("Enum")
            or attr_map.get("OptionalEnum")
            or ""
        )
        km = _FLUENT_KEY_RE.search(f_args)
        col_name = (km.group(1) or km.group(2)) if km else camel_to_snake(prop_name)
        sql_type, is_null, base_type = _map_swift_type(raw_type)
        is_enum = "Enum" in attr_map or "OptionalEnum" in attr_map
        if "OptionalField" in attr_map or "OptionalEnum" in attr_map:
            is_null = True
        table.upsert_column(
            ParsedColumn(
                name=col_name,
                data_type="text" if is_enum else sql_type,
                is_nullable=is_null,
                enum_name=base_type if is_enum else None,
            )
        )


def _apply_swift_entity_property(
    table: ParsedTable,
    cls_name: str,
    attr_map: dict[str, str],
    prop_name: str,
    raw_type: str,
    lineno: int,
    pending_fks: list[tuple[str, str, str, str | None, str, int, str | None]],
    inverse_rules: dict[tuple[str, str], str],
) -> None:
    coll_elem = _extract_collection_elem(raw_type)
    if coll_elem is not None or raw_type.rstrip("?").rsplit(".", 1)[-1] in ("NSSet", "NSOrderedSet"):
        if "Relationship" in attr_map and coll_elem:
            rel_args = attr_map["Relationship"]
            dm = _DELETE_RULE_RE.search(rel_args)
            im = _INVERSE_KEYPATH_RE.search(rel_args)
            if dm and im:
                inverse_rules[(im.group(1), im.group(2))] = _normalize_swiftdata_rule(dm.group(1))
            elif dm:
                inverse_rules[(coll_elem, camel_to_snake(cls_name))] = _normalize_swiftdata_rule(dm.group(1))
        return

    sql_type, is_nullable, base_type = _map_swift_type(raw_type)
    if base_type and base_type.lower() not in _SWIFT_NON_ENTITY_TYPES and base_type[:1].isupper():
        fk_col = f"{camel_to_snake(prop_name)}_id"
        on_del = "NO ACTION"
        if "Relationship" in attr_map:
            dm = _DELETE_RULE_RE.search(attr_map["Relationship"])
            if dm:
                on_del = _normalize_swiftdata_rule(dm.group(1))
        table.upsert_column(ParsedColumn(name=fk_col, data_type="bigint", is_fk=True, is_nullable=is_nullable))
        pending_fks.append((table.full_name, fk_col, base_type, None, on_del, lineno, prop_name))
        return

    col_name = camel_to_snake(prop_name)
    is_unique = False
    if "Attribute" in attr_map:
        a_args = attr_map["Attribute"]
        if ".unique" in a_args:
            is_unique = True
        m_orig = re.search(r'\boriginalName\s*:\s*"([^"\n]+)"', a_args)
        if m_orig:
            col_name = m_orig.group(1)

    is_pk = col_name.lower() == "id"
    if is_pk:
        is_nullable = False
    table.upsert_column(
        ParsedColumn(name=col_name, data_type=sql_type, is_pk=is_pk, is_unique=is_unique, is_nullable=is_nullable)
    )
    if is_unique:
        table.indexes.append(ParsedIndex(name=f"uq_{table.name}_{col_name}", columns=[col_name], is_unique=True))


def _resolve_local_swift_fks(
    out: DbSchemaExtraction,
    rel_path: str | None,
    cls_to_table: dict[str, ParsedTable],
    pending_fks: list[tuple[str, str, str, str | None, str, int, str | None]],
    inverse_rules: dict[tuple[str, str], str],
) -> None:
    for src_full, src_col, target_cls, target_col, on_del, lineno, prop_name in pending_fks:
        src_cls = next((t.model_name for t in out.tables.values() if t.full_name == src_full), None)
        if on_del == "NO ACTION" and src_cls and prop_name:
            on_del = (
                inverse_rules.get((src_cls, prop_name))
                or inverse_rules.get((src_cls, camel_to_snake(prop_name)))
                or "NO ACTION"
            )
        target_tbl = cls_to_table.get(target_cls) or next(
            (t for t in out.tables.values() if t.model_name == target_cls), None
        )
        src_schema = src_full.split(".", 1)[0]
        target_full = (
            target_tbl.full_name
            if target_tbl is not None
            else make_full_name(src_schema, camel_to_snake(target_cls))
        )
        resolved_col = target_col or (target_tbl.primary_key_column() if target_tbl is not None else None)
        out.foreign_keys.append(
            ParsedForeignKey(
                source_table=src_full,
                source_column=src_col,
                target_table=target_full,
                target_column=resolved_col,
                on_delete=normalize_action(on_del),
                file=rel_path,
                line=lineno,
                source="orm",
            )
        )


def _extract_swift_classes(text: str, rel_path: str | None, out: DbSchemaExtraction) -> None:
    if "@Model" not in text and "NSManagedObject" not in text and "Model" not in text:
        return

    clean = _strip_swift_comments(text)
    pending_fks: list[tuple[str, str, str, str | None, str, int, str | None]] = []
    inverse_rules: dict[tuple[str, str], str] = {}
    cls_to_table: dict[str, ParsedTable] = {}
    prev_end = 0

    for cm in _CLASS_HEADER_RE.finditer(clean):
        if cm.start() < prev_end:
            continue
        open_b = cm.end() - 1
        close_b = _find_matching(clean, open_b, "{", "}")
        if close_b == -1:
            continue
        prev_end = close_b + 1

        cls_name = cm.group("name")
        bases = cm.group("bases") or ""
        first_pos, cls_attrs = _header_attributes_before(clean, cm.start(), 0)
        attr_names = {a[0] for a in cls_attrs}
        body = clean[open_b + 1 : close_b]

        is_swiftdata = "Model" in attr_names
        is_coredata = bool(re.search(r"\bNSManagedObject\b", bases)) or "@NSManaged" in body
        is_fluent = bool(re.search(r"\b(?:Fluent\.)?Model\b", bases)) and not is_swiftdata
        if not (is_swiftdata or is_coredata or is_fluent):
            continue

        line_start = _line_of(clean, first_pos)
        line_end = max(line_start, _line_of(clean, close_b))
        schema = "public" if is_fluent else "main"
        m_schema = _FLUENT_SCHEMA_RE.search(body) if is_fluent else None
        tbl_name = m_schema.group(1) if m_schema else camel_to_snake(cls_name)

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

        for attrs, prop_name, raw_type, rel_off in _parse_body_properties(body):
            attr_map = dict(attrs)
            if "Transient" in attr_map:
                continue
            lineno = _line_of(clean, open_b + 1 + rel_off)
            if is_fluent:
                _apply_fluent_property(table, attr_map, prop_name, raw_type, lineno, pending_fks)
            elif not is_coredata or "NSManaged" in attr_map:
                _apply_swift_entity_property(
                    table, cls_name, attr_map, prop_name, raw_type, lineno, pending_fks, inverse_rules
                )

        if table.columns or is_swiftdata or is_fluent or is_coredata:
            cls_to_table[cls_name] = _upsert_swift_table(out, table)

    _resolve_local_swift_fks(out, rel_path, cls_to_table, pending_fks, inverse_rules)


def _index_xml_lines(text: str) -> tuple[dict[str, tuple[int, int]], dict[tuple[str, str], int]]:
    entity_lines: dict[str, tuple[int, int]] = {}
    rel_lines: dict[tuple[str, str], int] = {}
    cur_entity: str | None = None
    cur_start = 1
    for lineno, line in enumerate(text.splitlines(), 1):
        m_ent = re.search(r'<entity\b[^>]*\bname\s*=\s*"([^"]+)"', line)
        if m_ent:
            cur_entity = m_ent.group(1)
            cur_start = lineno
            if "/>" in line or "</entity>" in line:
                entity_lines[cur_entity] = (cur_start, lineno)
                cur_entity = None
            continue
        if cur_entity is not None:
            m_rel = re.search(r'<relationship\b[^>]*\bname\s*=\s*"([^"]+)"', line)
            if m_rel:
                rel_lines[(cur_entity, m_rel.group(1))] = lineno
            if "</entity>" in line:
                entity_lines[cur_entity] = (cur_start, lineno)
                cur_entity = None
    return entity_lines, rel_lines


def extract_coredata_xcdatamodel_xml(text: str, rel_path: str | None, out: DbSchemaExtraction) -> None:
    """Trích xuất lược đồ CoreData từ tệp `.xcdatamodeld/*/contents` (chặn XXE/DTD tuyệt đối, `source='orm'`)."""
    if not text or _XXE_DANGER_RE.search(text):
        return
    try:
        root_elem = ET.fromstring(text)
    except ET.ParseError:
        return
    if root_elem.tag != "model":
        return

    entity_lines, rel_lines = _index_xml_lines(text)
    pending_fks: list[tuple[str, str, str, str, int]] = []
    entity_tables: dict[str, ParsedTable] = {}

    for ent in root_elem.findall("entity"):
        ename = (ent.get("name") or "").strip()
        if not ename:
            continue
        rep_cls = (ent.get("representedClassName") or ename).strip().rsplit(".", 1)[-1]
        tbl_name = camel_to_snake(ename)
        ls, le = entity_lines.get(ename, (1, 1))
        table = ParsedTable(
            schema="main",
            name=tbl_name,
            kind="table",
            source="orm",
            file=rel_path,
            line_start=ls,
            line_end=le,
            model_name=rep_cls,
        )

        for attr in ent.findall("attribute"):
            aname = (attr.get("name") or "").strip()
            if not aname:
                continue
            atype_raw = (attr.get("attributeType") or "String").strip().lower()
            sql_type = _COREDATA_XML_TYPE_MAP.get(atype_raw, "text")
            is_pk = aname.lower() == "id"
            is_nullable = False if is_pk else (attr.get("optional", "YES").upper() != "NO")
            default_val = attr.get("defaultValueString")
            table.upsert_column(
                ParsedColumn(
                    name=camel_to_snake(aname),
                    data_type=sql_type,
                    is_pk=is_pk,
                    is_nullable=is_nullable,
                    default_value=default_val,
                    default_origin="app" if default_val is not None else None,
                )
            )

        for uq_group in ent.findall("./uniquenessConstraints/uniquenessConstraint"):
            uq_cols: list[str] = []
            for c_el in uq_group.findall("constraint"):
                val = (c_el.get("value") or "").strip()
                if not val:
                    continue
                cname = camel_to_snake(val)
                uq_cols.append(cname)
                col_obj = table.get_column(cname)
                if col_obj is not None:
                    col_obj.is_unique = True
            if uq_cols:
                table.indexes.append(
                    ParsedIndex(name=f"uq_{tbl_name}_{'_'.join(uq_cols)}", columns=uq_cols, is_unique=True)
                )

        for fidx in ent.findall("fetchIndex"):
            iname = (fidx.get("name") or "").strip()
            icols = [
                camel_to_snake((el.get("property") or "").strip())
                for el in fidx.findall("fetchIndexElement")
                if (el.get("property") or "").strip()
            ]
            if icols:
                table.indexes.append(
                    ParsedIndex(name=iname or f"idx_{tbl_name}_{'_'.join(icols)}", columns=icols, is_unique=False)
                )

        for rel_el in ent.findall("relationship"):
            rname = (rel_el.get("name") or "").strip()
            dest = (rel_el.get("destinationEntity") or "").strip()
            if not rname or not dest:
                continue
            to_many = (rel_el.get("toMany") or "").upper() == "YES"
            max_count = (rel_el.get("maxCount") or "").strip()
            if to_many or (max_count and max_count != "1"):
                continue
            fk_col = f"{camel_to_snake(rname)}_id"
            is_nullable = (rel_el.get("optional", "YES").upper() != "NO")
            table.upsert_column(ParsedColumn(name=fk_col, data_type="bigint", is_fk=True, is_nullable=is_nullable))
            del_rule = rel_el.get("deletionRule") or ""
            rline = rel_lines.get((ename, rname), ls)
            pending_fks.append((table.full_name, fk_col, dest, del_rule, rline))

        stored = _upsert_swift_table(out, table)
        entity_tables[ename] = stored

    for src_full, fk_col, dest_entity, del_rule, lineno in pending_fks:
        dest_tbl = entity_tables.get(dest_entity)
        target_full = (
            dest_tbl.full_name
            if dest_tbl is not None
            else make_full_name("main", camel_to_snake(dest_entity))
        )
        out.foreign_keys.append(
            ParsedForeignKey(
                source_table=src_full,
                source_column=fk_col,
                target_table=target_full,
                target_column=dest_tbl.primary_key_column() if dest_tbl is not None else None,
                on_delete=normalize_action(del_rule),
                file=rel_path,
                line=lineno,
                source="orm",
            )
        )


def is_coredata_model_contents_path(rel_path: str) -> bool:
    """True nếu `rel_path` là tệp XML `contents` bên trong `.xcdatamodel` hoặc `.xcdatamodeld`."""
    norm = rel_path.replace("\\", "/").strip("/")
    p = Path(norm)
    if p.name != "contents":
        return False
    parent_low = p.parent.name.lower()
    return parent_low.endswith((".xcdatamodel", ".xcdatamodeld"))


def extract_swift_orm(text: str, rel_path: str | None, out: DbSchemaExtraction) -> None:
    """Trích xuất SwiftData, CoreData (`NSManagedObject` & `.xcdatamodeld` XML) và Vapor Fluent (`source='orm'`)."""
    if rel_path and is_coredata_model_contents_path(rel_path):
        extract_coredata_xcdatamodel_xml(text, rel_path, out)
        return
    _extract_swift_classes(text, rel_path, out)


def resolve_swift_foreign_keys(out: DbSchemaExtraction) -> None:
    """Giải quyết khoá ngoại Swift ORM xuyên tệp sau khi đã đọc toàn bộ `.swift` và `.xcdatamodeld`."""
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
            if camel_to_snake(model_name) == raw_tbl or model_name.lower() == raw_tbl.lower():
                matched = tbl
                break
        if matched is not None:
            fk.target_table = matched.full_name
            if fk.target_column is None:
                fk.target_column = matched.primary_key_column()
