"""Xuất tài liệu Markdown cho thẻ Cơ sở dữ liệu: Lược đồ quan hệ + Từ điển dữ liệu (dán thẳng vào báo cáo, đồ án).

Dùng chung `build_conceptual_model` (nhận diện bảng trung gian) và `build_data_dictionary` (khoá, tham chiếu) với giao diện
để hai nơi không lệch nhau. Chỉ đọc hợp đồng `DbSchemaGraph` đã lọc `SourcePolicy`, không đọc thêm tệp nào.
"""
from __future__ import annotations

from typing import Any, Literal

from nexgraph_engine.analysis.db.conceptual import build_conceptual_model
from nexgraph_engine.analysis.db.dictionary import build_data_dictionary

_DEFAULT_SCHEMAS = frozenset({"public", "main", "default", "dbo"})

_TEXT: dict[str, dict[str, str]] = {
    "vi": {
        "title": "Tài liệu cơ sở dữ liệu",
        "relational": "Lược đồ quan hệ",
        "relational_hint": "Khoá chính in đậm, khoá ngoại có dấu `#`.",
        "dictionary": "Từ điển dữ liệu",
        "junction": "bảng trung gian, suy ra từ cấu trúc",
        "no_tables": "Không có bảng cơ sở dữ liệu nào được phát hiện.",
        "column": "Cột",
        "type": "Kiểu",
        "null": "NULL",
        "key": "Khoá",
        "default": "Mặc định",
        "references": "Tham chiếu",
        "yes": "Có",
        "no": "Không",
        "indexes": "Chỉ mục",
        "unique": "duy nhất",
        "referenced_by": "Được tham chiếu bởi",
        "source": "Nguồn",
        "description": "Mô tả",
        "values": "Giá trị cho phép",
    },
    "en": {
        "title": "Database documentation",
        "relational": "Relational schema",
        "relational_hint": "Primary keys are bold, foreign keys are prefixed with `#`.",
        "dictionary": "Data dictionary",
        "junction": "junction table, inferred from structure",
        "no_tables": "No database tables were detected.",
        "column": "Column",
        "type": "Type",
        "null": "NULL",
        "key": "Key",
        "default": "Default",
        "references": "References",
        "yes": "Yes",
        "no": "No",
        "indexes": "Indexes",
        "unique": "unique",
        "referenced_by": "Referenced by",
        "source": "Source",
        "description": "Description",
        "values": "Allowed values",
    },
}


def _escape(text: str) -> str:
    """Thoát ký tự làm vỡ bảng/định dạng Markdown; xuống dòng thành khoảng trắng để mỗi ô nằm trên một dòng."""
    flat = " ".join(str(text).split())
    for ch in ("\\", "*", "|", "`", "<", ">"):
        flat = flat.replace(ch, "\\" + ch)
    return flat


def _heading_name(entry: dict[str, Any]) -> str:
    return entry["name"] if entry["schema"] in _DEFAULT_SCHEMAS else entry["full_name"]


def _relational_line(entry: dict[str, Any], is_junction: bool, t: dict[str, str]) -> str:
    parts = []
    for column in entry["columns"]:
        name = _escape(column["name"])
        if column["is_fk"]:
            name = f"#{name}"
        parts.append(f"**{name}**" if column["is_pk"] else name)
    line = f"- {_escape(_heading_name(entry))}({', '.join(parts)})"
    return f"{line}  ← {t['junction']}" if is_junction else line


def _table_section(entry: dict[str, Any], t: dict[str, str]) -> list[str]:
    lines = [f"### {_escape(_heading_name(entry))}", ""]
    if entry["description"]:
        lines += [f"> {_escape(entry['description'])}", ""]
    if entry["source_file"]:
        where = entry["source_file"] + (f":{entry['line_start']}" if entry["line_start"] else "")
        lines += [f"*{t['source']}: `{where}`*", ""]
    # Hai cột sau chỉ xuất hiện khi bảng có dữ liệu cho chúng, để bảng không có mô tả hay enum vẫn gọn.
    with_values = any(c.get("enum_values") for c in entry["columns"])
    with_description = any(c.get("description") for c in entry["columns"])
    headers = [t[k] for k in ("column", "type", "null", "key", "default", "references")]
    headers += [t["values"]] if with_values else []
    headers += [t["description"]] if with_description else []
    lines += ["| " + " | ".join(headers) + " |", "|" + " --- |" * len(headers)]
    for column in entry["columns"]:
        ref = column["references"]
        ref_text = f"{ref['table']}.{ref['column']} ({ref['on_delete']})" if ref else ""
        cells = [
            column["name"],
            column["data_type"],
            t["yes"] if column["nullable"] else t["no"],
            column["key"],
            column["default"] or "",
            ref_text,
        ]
        if with_values:
            cells.append(", ".join(column.get("enum_values") or ()))
        if with_description:
            cells.append(column.get("description") or "")
        lines.append("| " + " | ".join(_escape(c) for c in cells) + " |")
    lines.append("")
    if entry["indexes"]:
        lines += [f"**{t['indexes']}**", ""]
        for index in entry["indexes"]:
            tag = f" ({t['unique']})" if index["is_unique"] else ""
            lines.append(f"- {_escape(index['name'])}: {_escape(', '.join(index['columns']))}{tag}")
        lines.append("")
    if entry["referenced_by"]:
        refs = ", ".join(f"{r['table']}.{r['column']}" for r in entry["referenced_by"])
        lines += [f"**{t['referenced_by']}:** {_escape(refs)}", ""]
    return lines


def render_db_markdown(schema: dict[str, Any], project_name: str, *, lang: Literal["vi", "en"] = "vi") -> str:
    """Tài liệu Markdown: tiêu đề, Lược đồ quan hệ (một dòng mỗi bảng) rồi Từ điển dữ liệu (một bảng cột mỗi bảng)."""
    t = _TEXT["en" if lang == "en" else "vi"]
    dictionary = build_data_dictionary(schema)
    junction_ids = {j["table"] for j in build_conceptual_model(schema)["junctions"]}

    lines = [f"# {t['title']}: {_escape(project_name)}", ""]
    if not dictionary["tables"]:
        return "\n".join([*lines, t["no_tables"], ""])

    lines += [f"## {t['relational']}", "", t["relational_hint"], ""]
    lines += [_relational_line(e, e["id"] in junction_ids, t) for e in dictionary["tables"]]
    lines += ["", f"## {t['dictionary']}", ""]
    for entry in dictionary["tables"]:
        lines += _table_section(entry, t)
    return "\n".join(lines).rstrip("\n") + "\n"
