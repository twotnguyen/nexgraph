"""Trích xuất lược đồ ORM Java / Kotlin: JPA/Hibernate (`@Entity`, `@Table`, `@ManyToOne`) và Android Room (`@Entity`, `@PrimaryKey`, `@ForeignKey`)."""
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

_JVM_TYPE_MAP: dict[str, str] = {
    "long": "bigint",
    "int": "integer",
    "integer": "integer",
    "short": "smallint",
    "byte": "smallint",
    "string": "text",
    "charsequence": "text",
    "boolean": "boolean",
    "bool": "boolean",
    "bigdecimal": "numeric",
    "biginteger": "numeric",
    "double": "double precision",
    "float": "real",
    "uuid": "uuid",
    "instant": "timestamptz",
    "localdatetime": "timestamptz",
    "offsetdatetime": "timestamptz",
    "zoneddatetime": "timestamptz",
    "date": "date",
    "localdate": "date",
    "timestamp": "timestamptz",
    "byte[]": "bytea",
    "bytearray": "bytea",
}

_COLLECTION_PREFIXES = ("List<", "Set<", "Collection<", "MutableList<", "MutableSet<", "Iterable<", "Map<")

_CLASS_HEADER_RE = re.compile(
    r"\b(?:(?:public|private|protected|internal|abstract|final|open|sealed|data)\s+)*"
    r"(?:class|record)\s+(?P<name>[A-Za-z_][A-Za-z0-9_]*)\b"
)
_JAVA_FIELD_RE = re.compile(
    r"^(?:(?:private|protected|public|final|volatile|static)\s+)*"
    r"(?P<type>[A-Za-z_][A-Za-z0-9_<>,.\[\]\s?]*?)\s+(?P<name>[A-Za-z_][A-Za-z0-9_]*)\s*(?:=[^;]*)?;$"
)
_KT_PROP_RE = re.compile(
    r"^(?:(?:private|protected|public|internal|override|open|lateinit)\s+)*"
    r"(?:val|var)\s+(?P<name>[A-Za-z_][A-Za-z0-9_]*)\s*:\s*(?P<type>[A-Za-z_][A-Za-z0-9_<>,.\[\]\s?]*?)(?:\s*=.*)?$"
)


def _line_of(text: str, pos: int) -> int:
    return text.count("\n", 0, max(0, pos)) + 1


def _find_matching(text: str, open_pos: int, open_ch: str, close_ch: str) -> int:
    depth = 0
    i, n = open_pos, len(text)
    in_quote: str | None = None
    escaped = False
    while i < n:
        ch = text[i]
        if escaped:
            escaped = False
            i += 1
            continue
        if in_quote is not None:
            if ch == "\\":
                escaped = True
            elif ch == in_quote:
                in_quote = None
            i += 1
            continue
        if ch in ('"', "'"):
            in_quote = ch
        elif ch == open_ch:
            depth += 1
        elif ch == close_ch:
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def _read_annotations_before(text: str, class_pos: int, search_from: int = 0) -> tuple[int, list[tuple[str, str]]]:
    """Đọc các annotation `@Name(...)` ngay phía trên khai báo class; trả `(start_pos, [(name, args)])`."""
    scan_start = max(search_from, class_pos - 2000)
    window = text[scan_start:class_pos]
    anns: list[tuple[str, str]] = []
    first_pos = class_pos
    i = 0
    while i < len(window):
        ch = window[i]
        if ch in ('"', "'"):
            q = ch
            i += 1
            while i < len(window):
                if window[i] == "\\" and i + 1 < len(window):
                    i += 2
                    continue
                if window[i] == q:
                    i += 1
                    break
                i += 1
            continue
        if ch == ";":
            anns.clear()
            first_pos = class_pos
            i += 1
            continue
        if ch == "@":
            m = re.match(r"@([A-Za-z_][A-Za-z0-9_]*)", window[i:])
            if m:
                if not anns:
                    first_pos = scan_start + i
                name = m.group(1)
                j = i + len(m.group(0))
                while j < len(window) and window[j].isspace():
                    j += 1
                args = ""
                if j < len(window) and window[j] == "(":
                    close_p = _find_matching(window, j, "(", ")")
                    if close_p != -1:
                        args = window[j + 1 : close_p]
                        j = close_p + 1
                anns.append((name, args))
                i = j
                continue
        i += 1
    return first_pos, anns


def _split_top_level(raw: str, sep: str = ",") -> list[str]:
    parts: list[str] = []
    buf: list[str] = []
    paren = bracket = brace = angle = 0
    in_quote: str | None = None
    escaped = False
    for ch in raw:
        if escaped:
            buf.append(ch)
            escaped = False
            continue
        if in_quote is not None:
            buf.append(ch)
            if ch == "\\":
                escaped = True
            elif ch == in_quote:
                in_quote = None
            continue
        if ch in ('"', "'"):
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
        elif ch == "<":
            angle += 1
        elif ch == ">":
            angle = max(0, angle - 1)
        if ch == sep and paren == 0 and bracket == 0 and brace == 0 and angle == 0:
            parts.append("".join(buf).strip())
            buf.clear()
        else:
            buf.append(ch)
    if buf:
        tail = "".join(buf).strip()
        if tail:
            parts.append(tail)
    return parts


def _str_arg(args: str, key: str) -> str | None:
    m = re.search(rf'\b{re.escape(key)}\s*=\s*"([^"\n]*)"', args)
    return m.group(1) if m else None


def _bool_arg(args: str, key: str) -> bool | None:
    m = re.search(rf"\b{re.escape(key)}\s*=\s*(true|false)\b", args, re.IGNORECASE)
    if not m:
        return None
    return m.group(1).lower() == "true"


def _parse_indexes(args: str, table_name: str) -> list[ParsedIndex]:
    out: list[ParsedIndex] = []
    for im in re.finditer(r"(?:@)?Index\s*\(", args):
        close_p = _find_matching(args, im.end() - 1, "(", ")")
        if close_p == -1:
            continue
        ibody = args[im.end() : close_p]
        iname = _str_arg(ibody, "name")
        is_uq = bool(_bool_arg(ibody, "unique"))
        cols: list[str] = []
        col_list = _str_arg(ibody, "columnList")
        if col_list:
            cols = [c.strip().split()[0] for c in col_list.split(",") if c.strip()]
        else:
            vm = re.search(r"\bvalue\s*=\s*(?:\[([^\]]*)\]|\{([^}]*)\})", ibody)
            if vm:
                cols = re.findall(r'"([^"\n]+)"', vm.group(1) or vm.group(2) or "")
            else:
                cols = re.findall(r'"([^"\n]+)"', ibody)
                if iname and iname in cols:
                    cols = [c for c in cols if c != iname]
        if cols:
            out.append(ParsedIndex(name=iname or f"idx_{table_name}_{'_'.join(cols)}", columns=cols, is_unique=is_uq))
    return out


def _parse_room_fks(args: str) -> list[tuple[str, str, str, str]]:
    """Trả `[(child_col, target_entity_cls, parent_col, on_delete_raw)]` từ `foreignKeys = [...]`."""
    out: list[tuple[str, str, str, str]] = []
    for fm in re.finditer(r"(?:@)?ForeignKey\s*\(", args):
        close_p = _find_matching(args, fm.end() - 1, "(", ")")
        if close_p == -1:
            continue
        fbody = args[fm.end() : close_p]
        ent_m = re.search(r"\bentity\s*=\s*([A-Za-z_][A-Za-z0-9_]*)(?:::class(?:\.java)?|\.class)", fbody)
        if not ent_m:
            continue
        p_m = re.search(r"\bparentColumns\s*=\s*(?:\[([^\]]*)\]|\{([^}]*)\})", fbody)
        c_m = re.search(r"\bchildColumns\s*=\s*(?:\[([^\]]*)\]|\{([^}]*)\})", fbody)
        p_cols = re.findall(r'"([^"\n]+)"', (p_m.group(1) or p_m.group(2)) if p_m else "")
        c_cols = re.findall(r'"([^"\n]+)"', (c_m.group(1) or c_m.group(2)) if c_m else "")
        del_m = re.search(r"\bonDelete\s*=\s*(?:ForeignKey\.)?([A-Za-z_]+)", fbody)
        if c_cols and p_cols:
            out.append((c_cols[0], ent_m.group(1), p_cols[0], del_m.group(1) if del_m else ""))
    return out


def _consume_annotations(text: str, start: int = 0) -> tuple[list[tuple[str, str]], int]:
    """Đọc liên tiếp `@Ann(...)` ở đầu chuỗi; trả `(annotations, next_idx)`."""
    anns: list[tuple[str, str]] = []
    idx = start
    while idx < len(text):
        while idx < len(text) and text[idx].isspace():
            idx += 1
        if idx >= len(text) or text[idx] != "@":
            break
        m = re.match(r"@([A-Za-z_][A-Za-z0-9_]*)", text[idx:])
        if not m:
            break
        j = idx + len(m.group(0))
        while j < len(text) and text[j].isspace():
            j += 1
        args = ""
        if j < len(text) and text[j] == "(":
            cp = _find_matching(text, j, "(", ")")
            if cp != -1:
                args = text[j + 1 : cp]
                j = cp + 1
        anns.append((m.group(1), args))
        idx = j
    return anns, idx


def _parse_kotlin_ctor_members(region: str) -> list[tuple[list[tuple[str, str]], str, str, int]]:
    members: list[tuple[list[tuple[str, str]], str, str, int]] = []
    offset = 0
    for chunk in _split_top_level(region, ","):
        pos = region.find(chunk, offset)
        if pos != -1:
            offset = pos + len(chunk)
        stripped = chunk.strip()
        anns, rest_idx = _consume_annotations(stripped)
        km = _KT_PROP_RE.match(stripped[rest_idx:].strip())
        if km:
            members.append((anns, km.group("type").strip(), km.group("name"), max(0, pos)))
    return members


def _parse_body_members(region: str) -> list[tuple[list[tuple[str, str]], str, str, int]]:
    members: list[tuple[list[tuple[str, str]], str, str, int]] = []
    pending_anns: list[tuple[str, str]] = []
    brace_depth = 0
    in_block_comment = False
    line_offset = 0
    lines = region.splitlines(keepends=True)
    i = 0
    while i < len(lines):
        raw_line = lines[i]
        stripped = raw_line.strip()
        cur_off = line_offset
        line_offset += len(raw_line)
        i += 1
        if in_block_comment:
            in_block_comment = "*/" not in stripped
            continue
        if stripped.startswith("/*"):
            in_block_comment = "*/" not in stripped[2:]
            continue
        if not stripped or stripped.startswith("//"):
            continue
        if brace_depth > 0:
            brace_depth = max(0, brace_depth + stripped.count("{") - stripped.count("}"))
            pending_anns.clear()
            continue
        if stripped.startswith("@"):
            ann_buf = stripped
            while ann_buf.count("(") > ann_buf.count(")") and i < len(lines):
                nxt = lines[i]
                line_offset += len(nxt)
                i += 1
                ann_buf += " " + nxt.strip()
            anns, rest_idx = _consume_annotations(ann_buf)
            pending_anns.extend(anns)
            stripped = ann_buf[rest_idx:].strip()
            if not stripped:
                continue
        if "{" in stripped:
            brace_depth = max(0, brace_depth + stripped.count("{") - stripped.count("}"))
            pending_anns.clear()
            continue
        if "(" in stripped and not stripped.startswith(("val ", "var ")) and "=" not in stripped.split("(", 1)[0]:
            pending_anns.clear()
            continue
        matched = _JAVA_FIELD_RE.match(stripped) or _KT_PROP_RE.match(stripped)
        if matched:
            members.append((list(pending_anns), matched.group("type").strip(), matched.group("name"), cur_off))
        pending_anns.clear()
    return members


def _parse_annotations_and_members(
    region: str, *, is_kotlin_ctor: bool
) -> list[tuple[list[tuple[str, str]], str, str, int]]:
    """Tách thành viên (annotation list, type, name, relative_offset)."""
    return _parse_kotlin_ctor_members(region) if is_kotlin_ctor else _parse_body_members(region)


def _map_jvm_type(raw_type: str) -> tuple[str, bool]:
    """Trả `(sql_type, is_nullable_from_kotlin_question_mark)`."""
    nullable = raw_type.endswith("?")
    cleaned = raw_type.rstrip("?").strip()
    if "<" in cleaned:
        cleaned = cleaned.split("<", 1)[0].strip()
    base = cleaned.rsplit(".", 1)[-1]
    mapped = _JVM_TYPE_MAP.get(base.lower())
    return (mapped or base.lower(), nullable)


def _is_room_context(text: str, ann_map: dict[str, str]) -> bool:
    if "androidx.room" in text or "@PrimaryKey" in text or "@ColumnInfo" in text:
        return True
    ent_args = ann_map.get("Entity", "")
    return any(k in ent_args for k in ("tableName", "foreignKeys", "primaryKeys", "indices"))


def _locate_class_regions(text: str, header_end: int) -> tuple[str, int, str, int, int]:
    """Tìm vùng Kotlin primary constructor `(ctor, ctor_base)` và thân class `(body, body_base, end_pos)`."""
    cursor = header_end
    while cursor < len(text) and text[cursor].isspace():
        cursor += 1
    ctor_region, ctor_base = "", cursor
    if cursor < len(text) and text[cursor] == "(":
        close_p = _find_matching(text, cursor, "(", ")")
        if close_p != -1:
            ctor_region, ctor_base, cursor = text[cursor + 1 : close_p], cursor + 1, close_p + 1
    open_b = -1
    for scan in range(cursor, min(len(text), cursor + 400)):
        if text[scan] == "{":
            open_b = scan
            break
        if text[scan] == ";":
            break
    close_b = _find_matching(text, open_b, "{", "}") if open_b != -1 else -1
    body_region = text[open_b + 1 : close_b] if (open_b != -1 and close_b != -1) else ""
    body_base = open_b + 1 if open_b != -1 else cursor
    end_pos = close_b if close_b != -1 else cursor
    return ctor_region, ctor_base, body_region, body_base, end_pos


def _relation_on_delete(mann: dict[str, str]) -> str:
    if "OnDelete" in mann:
        odm = re.search(r"OnDeleteAction\.([A-Za-z_]+)", mann["OnDelete"])
        if odm:
            return odm.group(1)
    rel_args = mann.get("ManyToOne", "") + mann.get("OneToOne", "")
    if "CascadeType.REMOVE" in rel_args or "CascadeType.ALL" in rel_args:
        return "CASCADE"
    return ""


def _add_entity_member(
    table: ParsedTable,
    *,
    is_room: bool,
    room_pks: set[str],
    anns: list[tuple[str, str]],
    mtype: str,
    mname: str,
    lineno: int,
    pending_fks: list[tuple[str, str, str, str | None, str, int]],
) -> None:
    mann = dict(anns)
    if "Transient" in mann or "Ignore" in mann or "OneToMany" in mann or "ManyToMany" in mann:
        return
    if mtype.startswith(_COLLECTION_PREFIXES):
        return
    is_pk = "Id" in mann or "EmbeddedId" in mann or "PrimaryKey" in mann or mname in room_pks
    if "ManyToOne" in mann or "OneToOne" in mann:
        join_args = mann.get("JoinColumn", "")
        col_name = _str_arg(join_args, "name") or f"{camel_to_snake(mname)}_id"
        ref_col = _str_arg(join_args, "referencedColumnName")
        nullable_attr = _bool_arg(join_args, "nullable")
        optional_attr = _bool_arg(mann.get("ManyToOne", "") or mann.get("OneToOne", ""), "optional")
        is_nullable = (
            nullable_attr
            if nullable_attr is not None
            else (optional_attr if optional_attr is not None else (mtype.endswith("?") if is_room else True))
        )
        target_cls = mtype.rstrip("?").rsplit(".", 1)[-1]
        pending_fks.append((table.full_name, col_name, target_cls, ref_col, _relation_on_delete(mann), lineno))
        table.upsert_column(
            ParsedColumn(name=col_name, data_type="bigint", is_pk=is_pk, is_fk=True, is_nullable=False if is_pk else bool(is_nullable))
        )
        return

    col_args = mann.get("ColumnInfo" if is_room else "Column", "")
    col_name = _str_arg(col_args, "name") or (mname if is_room else camel_to_snake(mname))
    is_pk = is_pk or col_name in room_pks
    sql_type, kt_nullable = _map_jvm_type(mtype)
    col_def = _str_arg(col_args, "columnDefinition")
    if col_def:
        sql_type = col_def.split()[0].lower()
    nullable_attr = _bool_arg(col_args, "nullable")
    is_nullable = False if is_pk else (nullable_attr if nullable_attr is not None else (kt_nullable if is_room else kt_nullable or mtype[:1].isupper()))
    has_gen = "GeneratedValue" in mann or bool(_bool_arg(mann.get("PrimaryKey", ""), "autoGenerate"))
    table.upsert_column(
        ParsedColumn(
            name=col_name,
            data_type=sql_type,
            is_pk=is_pk,
            is_fk=False,
            is_unique=bool(_bool_arg(col_args, "unique")),
            is_nullable=is_nullable,
            default_value="generated" if has_gen else None,
            default_origin="db" if has_gen else None,
        )
    )


def extract_jvm_orm(text: str, rel_path: str | None, out: DbSchemaExtraction) -> None:
    """Trích xuất các bảng và khoá ngoại JPA/Hibernate hoặc Android Room (luôn gắn `source='orm'`)."""
    if "@Entity" not in text:
        return

    cls_to_table: dict[str, ParsedTable] = {}
    pending_fks: list[tuple[str, str, str, str | None, str, int]] = []
    prev_end = 0

    for cm in _CLASS_HEADER_RE.finditer(text):
        if cm.start() < prev_end:
            continue
        cls_name = cm.group("name")
        start_pos, cls_anns = _read_annotations_before(text, cm.start(), prev_end)
        ann_map = dict(cls_anns)
        ctor_region, ctor_base, body_region, body_base, end_pos = _locate_class_regions(text, cm.end())
        prev_end = max(prev_end, end_pos + 1)
        if "Entity" not in ann_map:
            continue

        is_room = _is_room_context(text, ann_map)
        ent_args, tbl_args = ann_map.get("Entity", ""), ann_map.get("Table", "")
        schema = "main" if is_room else (_str_arg(tbl_args, "schema") or "public")
        table_name = (
            (_str_arg(ent_args, "tableName") if is_room else None)
            or _str_arg(tbl_args, "name")
            or _str_arg(ent_args, "name")
            or camel_to_snake(cls_name)
        )
        line_start = _line_of(text, start_pos)
        table = ParsedTable(
            schema=schema,
            name=table_name,
            kind="table",
            source="orm",
            file=rel_path,
            line_start=line_start,
            line_end=max(line_start, _line_of(text, end_pos)),
            model_name=cls_name,
        )
        if tbl_args:
            table.indexes.extend(_parse_indexes(tbl_args, table_name))
        if is_room and "indices" in ent_args:
            table.indexes.extend(_parse_indexes(ent_args, table_name))

        room_pks: set[str] = set()
        if is_room and (pkm := re.search(r"\bprimaryKeys\s*=\s*(?:\[([^\]]*)\]|\{([^}]*)\})", ent_args)):
            room_pks = set(re.findall(r'"([^"\n]+)"', pkm.group(1) or pkm.group(2) or ""))

        members: list[tuple[list[tuple[str, str]], str, str, int]] = []
        if ctor_region:
            members.extend((a, t, n, ctor_base + off) for a, t, n, off in _parse_annotations_and_members(ctor_region, is_kotlin_ctor=True))
        if body_region:
            members.extend((a, t, n, body_base + off) for a, t, n, off in _parse_annotations_and_members(body_region, is_kotlin_ctor=False))

        for anns, mtype, mname, abs_off in members:
            _add_entity_member(
                table,
                is_room=is_room,
                room_pks=room_pks,
                anns=anns,
                mtype=mtype,
                mname=mname,
                lineno=_line_of(text, abs_off),
                pending_fks=pending_fks,
            )

        if is_room and "foreignKeys" in ent_args:
            for child_col, target_cls, parent_col, on_del_raw in _parse_room_fks(ent_args):
                col_obj = table.get_column(child_col)
                if col_obj is not None:
                    col_obj.is_fk = True
                else:
                    table.upsert_column(ParsedColumn(name=child_col, data_type="bigint", is_fk=True))
                pending_fks.append((table.full_name, child_col, target_cls, parent_col, on_del_raw, line_start))

        if table.columns:
            out.add_table(table)
            cls_to_table[cls_name] = table

    for src_full, src_col, target_cls, target_col, on_del_raw, lineno in pending_fks:
        target_tbl = (
            cls_to_table.get(target_cls)
            or next((t for t in out.tables.values() if t.model_name == target_cls), None)
            or out.find_table(camel_to_snake(target_cls))
        )
        src_schema = src_full.split(".", 1)[0]
        target_full = (
            target_tbl.full_name
            if target_tbl is not None
            else make_full_name(src_schema, camel_to_snake(target_cls))
        )
        resolved_target_col = target_col or (target_tbl.primary_key_column() if target_tbl is not None else None)
        out.foreign_keys.append(
            ParsedForeignKey(
                source_table=src_full,
                source_column=src_col,
                target_table=target_full,
                target_column=resolved_target_col,
                on_delete=normalize_action(on_del_raw),
                file=rel_path,
                line=lineno,
                source="orm",
            )
        )


def resolve_jvm_foreign_keys(out: DbSchemaExtraction) -> None:
    """Giải quyết lại tên bảng đích cho FK JPA/Room xuyên tệp sau khi đã đọc toàn bộ entity."""
    by_model: dict[str, ParsedTable] = {
        t.model_name: t for t in out.tables.values() if t.model_name
    }
    for fk in out.foreign_keys:
        if fk.source != "orm":
            continue
        if out.find_table(fk.target_table) is not None:
            continue
        raw_tbl = fk.target_table.rsplit(".", 1)[-1]
        matched: ParsedTable | None = None
        for model_name, tbl in by_model.items():
            if camel_to_snake(model_name) == raw_tbl or model_name.lower() == raw_tbl.lower():
                matched = tbl
                break
        if matched is None:
            for tbl in out.tables.values():
                if tbl.name.lower() in (raw_tbl + "s", raw_tbl + "es"):
                    matched = tbl
                    break
        if matched is not None:
            fk.target_table = matched.full_name
            if fk.target_column is None:
                fk.target_column = matched.primary_key_column()
