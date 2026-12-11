"""Trích xuất lược đồ Prisma (`.prisma`) hỗ trợ đa tệp, đa schema (`@@schema`), `@@map`, `@relation`, `@@index`."""
from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass, field
from pathlib import Path

from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text
from nexgraph_engine.indexing.db.models import (
    DbSchemaExtraction,
    ParsedColumn,
    ParsedForeignKey,
    ParsedIndex,
    ParsedTable,
    make_full_name,
    normalize_action,
)

_PRISMA_SCALARS = frozenset({
    "String", "Boolean", "Int", "BigInt", "Float", "Decimal", "DateTime", "Json", "Bytes",
})
_BLOCK_HEADER_RE = re.compile(r"^\s*(?P<kind>model|view|enum|datasource)\s+(?P<name>[A-Za-z_]\w*)\s*\{")
_FIELD_RE = re.compile(
    r"^\s*(?P<name>[A-Za-z_]\w*)\s+(?P<type>[A-Za-z_]\w*)(?P<mod>\[\]|\?)?(?P<attrs>.*)$"
)
_MAP_ATTR_RE = re.compile(r'@map\(\s*"([^"]+)"\s*\)')
_DB_TYPE_RE = re.compile(r"@db\.([A-Za-z_]\w*(?:\([^)]*\))?)")
_DEFAULT_ATTR_RE = re.compile(r"@default\((.+)\)")
_RELATION_ATTR_RE = re.compile(r"@relation\((?P<body>.*)\)")
_FIELDS_LIST_RE = re.compile(r"fields\s*:\s*\[([^\]]+)\]")
_REFS_LIST_RE = re.compile(r"references\s*:\s*\[([^\]]+)\]")
_ON_DELETE_RE = re.compile(r"onDelete\s*:\s*([A-Za-z_]+)")
_ON_UPDATE_RE = re.compile(r"onUpdate\s*:\s*([A-Za-z_]+)")
_REL_NAME_RE = re.compile(r'^\s*(?:name\s*:\s*)?"([^"]+)"')
_MODEL_MAP_RE = re.compile(r'@@map\(\s*"([^"]+)"\s*\)')
_MODEL_SCHEMA_RE = re.compile(r'@@schema\(\s*"([^"]+)"\s*\)')
_MODEL_ID_RE = re.compile(r"@@id\(\s*\[([^\]]+)\]")
_MODEL_UNIQUE_RE = re.compile(r"@@unique\(\s*\[([^\]]+)\](?:[^)]*map\s*:\s*\"([^\"]+)\")?")
_MODEL_INDEX_RE = re.compile(r"@@index\(\s*\[([^\]]+)\](?:[^)]*map\s*:\s*\"([^\"]+)\")?")


@dataclass
class _PrismaRelationSpec:
    model_name: str
    target_model: str
    fields: list[str]
    references: list[str]
    constraint_name: str | None
    on_delete: str
    on_update: str
    file: str | None
    line: int


@dataclass
class _PrismaModelDraft:
    model_name: str
    table_name: str
    schema: str
    kind: str  # 'table' | 'view'
    file: str | None
    line_start: int
    line_end: int
    field_to_col: dict[str, str] = field(default_factory=dict)
    columns: list[ParsedColumn] = field(default_factory=list)
    indexes: list[ParsedIndex] = field(default_factory=list)
    composite_pk: list[str] = field(default_factory=list)
    composite_uniques: list[tuple[list[str], str | None]] = field(default_factory=list)
    relations: list[_PrismaRelationSpec] = field(default_factory=list)


def _strip_line_comment(line: str) -> str:
    in_str = False
    i = 0
    while i < len(line):
        ch = line[i]
        if ch == '"' and (i == 0 or line[i - 1] != "\\"):
            in_str = not in_str
        elif not in_str and ch == "/" and i + 1 < len(line) and line[i + 1] == "/":
            return line[:i]
        i += 1
    return line


def _extract_balanced_call(text: str, marker: str) -> str | None:
    pos = text.find(marker)
    if pos == -1:
        return None
    open_pos = pos + len(marker) - 1
    depth = 0
    in_str = False
    for idx in range(open_pos, len(text)):
        ch = text[idx]
        if ch == '"' and (idx == 0 or text[idx - 1] != "\\"):
            in_str = not in_str
        elif not in_str:
            if ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
                if depth == 0:
                    return text[open_pos + 1:idx]
    return None


def _parse_id_list(raw: str) -> list[str]:
    out: list[str] = []
    for part in raw.split(","):
        cleaned = part.strip().split("(")[0].strip().strip('"')
        if cleaned:
            out.append(cleaned)
    return out


def _parse_prisma_blocks(text: str, rel_path: str | None) -> tuple[set[str], list[_PrismaModelDraft]]:
    enums: set[str] = set()
    drafts: list[_PrismaModelDraft] = []
    lines = text.splitlines()
    idx = 0
    while idx < len(lines):
        raw_line = _strip_line_comment(lines[idx])
        m = _BLOCK_HEADER_RE.match(raw_line)
        if not m:
            idx += 1
            continue
        block_kind = m.group("kind")
        block_name = m.group("name")
        start_line = idx + 1
        depth = raw_line.count("{") - raw_line.count("}")
        body_lines: list[tuple[int, str]] = []
        idx += 1
        while idx < len(lines) and depth > 0:
            cleaned = _strip_line_comment(lines[idx])
            depth += cleaned.count("{") - cleaned.count("}")
            if depth > 0:
                body_lines.append((idx + 1, cleaned))
            idx += 1
        end_line = idx
        if block_kind == "enum":
            enums.add(block_name)
        elif block_kind in ("model", "view"):
            drafts.append(
                _parse_model_body(
                    block_name,
                    "view" if block_kind == "view" else "table",
                    body_lines,
                    rel_path=rel_path,
                    line_start=start_line,
                    line_end=end_line,
                )
            )
    return enums, drafts


def _parse_model_body(
    model_name: str,
    kind: str,
    body_lines: list[tuple[int, str]],
    *,
    rel_path: str | None,
    line_start: int,
    line_end: int,
) -> _PrismaModelDraft:
    draft = _PrismaModelDraft(
        model_name=model_name,
        table_name=model_name,
        schema="public",
        kind=kind,
        file=rel_path,
        line_start=line_start,
        line_end=line_end,
    )
    for lineno, line in body_lines:
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.startswith("@@"):
            _apply_model_attribute(stripped, draft)
            continue
        m_field = _FIELD_RE.match(stripped)
        if not m_field:
            continue
        fname = m_field.group("name")
        ftype = m_field.group("type")
        fmod = m_field.group("mod") or ""
        attrs = m_field.group("attrs") or ""
        rel_body = _extract_balanced_call(attrs, "@relation(")
        if rel_body is not None:
            fields_m = _FIELDS_LIST_RE.search(rel_body)
            refs_m = _REFS_LIST_RE.search(rel_body)
            if fields_m and refs_m:
                del_m = _ON_DELETE_RE.search(rel_body)
                upd_m = _ON_UPDATE_RE.search(rel_body)
                name_m = _REL_NAME_RE.match(rel_body)
                draft.relations.append(
                    _PrismaRelationSpec(
                        model_name=model_name,
                        target_model=ftype,
                        fields=_parse_id_list(fields_m.group(1)),
                        references=_parse_id_list(refs_m.group(1)),
                        constraint_name=name_m.group(1) if name_m else None,
                        on_delete=normalize_action(del_m.group(1) if del_m else None),
                        on_update=normalize_action(upd_m.group(1) if upd_m else None),
                        file=rel_path,
                        line=lineno,
                    )
                )
            continue
        # Bỏ qua trường quan hệ ngược (kiểu không phải scalar và mảng quan hệ không có @db.*).
        if ftype not in _PRISMA_SCALARS and fmod == "[]" and "@db." not in attrs:
            continue
        map_m = _MAP_ATTR_RE.search(attrs)
        col_name = map_m.group(1) if map_m else fname
        db_m = _DB_TYPE_RE.search(attrs)
        if db_m:
            data_type = db_m.group(1).lower()
        else:
            data_type = f"{ftype.lower()}[]" if fmod == "[]" else ftype.lower()
        default_val = _extract_balanced_call(attrs, "@default(")
        is_pk = bool(re.search(r"@id\b", attrs))
        is_unique = bool(re.search(r"@unique\b", attrs))
        is_nullable = fmod == "?" and not is_pk
        draft.field_to_col[fname] = col_name
        draft.columns.append(
            ParsedColumn(
                name=col_name,
                data_type=data_type,
                is_pk=is_pk,
                is_unique=is_unique,
                is_nullable=is_nullable,
                default_value=default_val,
                order=len(draft.columns),
            )
        )
    return draft


def _apply_model_attribute(attr: str, draft: _PrismaModelDraft) -> None:
    m_map = _MODEL_MAP_RE.search(attr)
    if m_map:
        draft.table_name = m_map.group(1)
        return
    m_schema = _MODEL_SCHEMA_RE.search(attr)
    if m_schema:
        draft.schema = m_schema.group(1)
        return
    m_id = _MODEL_ID_RE.search(attr)
    if m_id:
        draft.composite_pk = _parse_id_list(m_id.group(1))
        return
    m_uq = _MODEL_UNIQUE_RE.search(attr)
    if m_uq:
        draft.composite_uniques.append((_parse_id_list(m_uq.group(1)), m_uq.group(2)))
        return
    m_idx = _MODEL_INDEX_RE.search(attr)
    if m_idx:
        cols = _parse_id_list(m_idx.group(1))
        if cols:
            idx_name = m_idx.group(2) or f"idx_{draft.table_name}_{'_'.join(cols)}"
            draft.indexes.append(ParsedIndex(name=idx_name, columns=cols, is_unique=False))


def _finalize_prisma_drafts(enums: set[str], drafts: list[_PrismaModelDraft]) -> DbSchemaExtraction:
    extraction = DbSchemaExtraction()
    model_names = {d.model_name for d in drafts}
    by_model: dict[str, tuple[_PrismaModelDraft, ParsedTable]] = {}

    for draft in drafts:
        # Loại bỏ các trường quan hệ 1-1 không có `@relation(...)` trỏ tới model khác.
        kept_cols: list[ParsedColumn] = []
        for col in draft.columns:
            base_type = col.data_type.rstrip("[]")
            if base_type in {m.lower() for m in model_names} and base_type not in {e.lower() for e in enums}:
                continue
            col.order = len(kept_cols)
            kept_cols.append(col)

        table = ParsedTable(
            schema=draft.schema,
            name=draft.table_name,
            kind="view" if draft.kind == "view" else "table",
            source="prisma",
            file=draft.file,
            line_start=draft.line_start,
            line_end=draft.line_end,
            model_name=draft.model_name,
            columns=kept_cols,
        )
        for pk_field in draft.composite_pk:
            pk_col = table.get_column(draft.field_to_col.get(pk_field, pk_field))
            if pk_col is not None:
                pk_col.is_pk = True
                pk_col.is_nullable = False
        for uq_fields, uq_name in draft.composite_uniques:
            mapped = [draft.field_to_col.get(f, f) for f in uq_fields]
            if len(mapped) == 1:
                uq_col = table.get_column(mapped[0])
                if uq_col is not None:
                    uq_col.is_unique = True
            if mapped:
                table.indexes.append(
                    ParsedIndex(name=uq_name or f"uq_{table.name}_{'_'.join(mapped)}", columns=mapped, is_unique=True)
                )
        for idx in draft.indexes:
            mapped = [draft.field_to_col.get(f, f) for f in idx.columns]
            table.indexes.append(ParsedIndex(name=idx.name, columns=mapped, is_unique=idx.is_unique))
        extraction.add_table(table)
        by_model[draft.model_name] = (draft, table)

    for draft, table in by_model.values():
        for rel in draft.relations:
            target_pair = by_model.get(rel.target_model)
            if target_pair is None:
                continue
            target_draft, target_table = target_pair
            for pos, src_field in enumerate(rel.fields):
                src_col_name = draft.field_to_col.get(src_field, src_field)
                dst_field = rel.references[pos] if pos < len(rel.references) else rel.references[0]
                dst_col_name = target_draft.field_to_col.get(dst_field, dst_field)
                src_col = table.get_column(src_col_name)
                if src_col is not None:
                    src_col.is_fk = True
                extraction.foreign_keys.append(
                    ParsedForeignKey(
                        source_table=make_full_name(table.schema, table.name),
                        source_column=src_col_name,
                        target_table=make_full_name(target_table.schema, target_table.name),
                        target_column=dst_col_name,
                        constraint_name=rel.constraint_name,
                        on_delete=normalize_action(rel.on_delete),
                        on_update=normalize_action(rel.on_update),
                        file=rel.file,
                        line=rel.line,
                        source="prisma",
                    )
                )
    return extraction


def parse_prisma_texts(files: Sequence[tuple[str | None, str]]) -> DbSchemaExtraction:
    """Phân tích một hoặc nhiều nội dung `.prisma` gộp chung ngữ cảnh model/enum."""
    enums: set[str] = set()
    drafts: list[_PrismaModelDraft] = []
    for rel_path, text in files:
        file_enums, file_drafts = _parse_prisma_blocks(text, rel_path)
        enums.update(file_enums)
        drafts.extend(file_drafts)
    return _finalize_prisma_drafts(enums, drafts)


def extract_prisma_files(
    root: Path,
    rel_paths: Sequence[str],
    *,
    max_file_bytes: int = 2_000_000,
) -> DbSchemaExtraction:
    loaded: list[tuple[str | None, str]] = []
    for rel in sorted(rel_paths):
        try:
            _, text = read_contained_text(root, rel, max_bytes=max_file_bytes)
        except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
            continue
        loaded.append((rel, text))
    return parse_prisma_texts(loaded)
