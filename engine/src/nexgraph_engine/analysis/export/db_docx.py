"""Xuất tài liệu cơ sở dữ liệu ra Word (.docx), dựng OOXML bằng `zipfile` của thư viện chuẩn (không thêm phụ thuộc).

Nội dung: tiêu đề, Lược đồ quan hệ, Từ điển dữ liệu (kèm mô tả đã gộp và giá trị enum), Thống kê, Chẩn đoán. Mọi chữ lấy từ
mã nguồn hoặc người dùng nhập nên đều đi qua `_text` (bỏ ký tự XML cấm, thoát `& < >`). Tệp ra tất định: cùng dữ liệu cho cùng byte.
"""
from __future__ import annotations

import io
import re
import zipfile
from pathlib import Path
from typing import Any, Literal
from xml.sax.saxutils import escape

from nexgraph_engine.analysis.db.dictionary import build_data_dictionary
from nexgraph_engine.analysis.export.db_html import _slugify

_LABELS: dict[str, dict[str, str]] = {
    "vi": {
        "title": "Tài liệu cơ sở dữ liệu", "relational": "Lược đồ quan hệ",
        "relational_hint": "Khoá chính in đậm, khoá ngoại có dấu #.", "dictionary": "Từ điển dữ liệu",
        "statistics": "Thống kê", "diagnostics": "Chẩn đoán", "no_tables": "Không có bảng cơ sở dữ liệu nào được phát hiện.",
        "no_diagnostics": "Không có chẩn đoán nào.", "column": "Cột", "type": "Kiểu", "null": "NULL", "key": "Khoá",
        "default": "Mặc định", "references": "Tham chiếu", "description": "Mô tả", "values": "Giá trị: ",
        "yes": "Có", "no": "Không", "tables": "Bảng", "views": "View", "columns": "Cột", "foreign_keys": "Khoá ngoại",
        "enums": "Enum", "metric": "Chỉ số", "count": "Số lượng", "severity": "Mức", "issue": "Vấn đề", "detail": "Chi tiết",
        "error": "Lỗi", "warning": "Cảnh báo", "info": "Gợi ý",
    },
    "en": {
        "title": "Database documentation", "relational": "Relational schema",
        "relational_hint": "Primary keys are bold, foreign keys are prefixed with #.", "dictionary": "Data dictionary",
        "statistics": "Statistics", "diagnostics": "Diagnostics", "no_tables": "No database tables were detected.",
        "no_diagnostics": "No diagnostics.", "column": "Column", "type": "Type", "null": "NULL", "key": "Key",
        "default": "Default", "references": "References", "description": "Description", "values": "Values: ",
        "yes": "Yes", "no": "No", "tables": "Tables", "views": "Views", "columns": "Columns", "foreign_keys": "Foreign keys",
        "enums": "Enums", "metric": "Metric", "count": "Count", "severity": "Severity", "issue": "Issue", "detail": "Detail",
        "error": "Error", "warning": "Warning", "info": "Hint",
    },
}

_XML_FORBIDDEN_RE = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")
_W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'

_CONTENT_TYPES = (
    _DECL + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    '<Default Extension="xml" ContentType="application/xml"/>'
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
    "</Types>"
)
_ROOT_RELS = (
    _DECL + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    "</Relationships>"
)
_DOC_RELS = (
    _DECL + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    "</Relationships>"
)


def _style(style_id: str, name: str, size: int, *, bold: bool, outline: int | None = None) -> str:
    para = '<w:pPr><w:keepNext/><w:spacing w:before="240" w:after="120"/>'
    para += f'<w:outlineLvl w:val="{outline}"/></w:pPr>' if outline is not None else "</w:pPr>"
    run = f'<w:rPr>{"<w:b/>" if bold else ""}<w:sz w:val="{size}"/></w:rPr>'
    return f'<w:style w:type="paragraph" w:styleId="{style_id}"><w:name w:val="{name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/>{para}{run}</w:style>'


_STYLES = (
    _DECL + f"<w:styles {_W}>"
    '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="20"/></w:rPr></w:rPrDefault></w:docDefaults>'
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>'
    + _style("Title", "Title", 36, bold=True)
    + _style("Heading1", "heading 1", 28, bold=True, outline=0)
    + _style("Heading2", "heading 2", 24, bold=True, outline=1)
    + '<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:tblPr><w:tblBorders>'
    + "".join(f'<w:{side} w:val="single" w:sz="4" w:color="BFBFBF"/>' for side in ("top", "left", "bottom", "right", "insideH", "insideV"))
    + "</w:tblBorders></w:tblPr></w:style></w:styles>"
)


def _text(value: Any) -> str:
    return escape(_XML_FORBIDDEN_RE.sub("", " ".join(str(value).split())))


def _run(value: Any, *, bold: bool = False) -> str:
    props = "<w:rPr><w:b/></w:rPr>" if bold else ""
    return f'<w:r>{props}<w:t xml:space="preserve">{_text(value)}</w:t></w:r>'


def _para(value: Any, style: str | None = None) -> str:
    props = f'<w:pPr><w:pStyle w:val="{style}"/></w:pPr>' if style else ""
    return f"<w:p>{props}{_run(value)}</w:p>"


def _table(headers: list[str], rows: list[list[Any]]) -> str:
    def cell(value: Any, *, header: bool) -> str:
        shade = '<w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/></w:tcPr>' if header else ""
        return f"<w:tc>{shade}<w:p>{_run(value, bold=header)}</w:p></w:tc>"

    out = ['<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="5000" w:type="pct"/></w:tblPr><w:tblGrid>']
    out.append("<w:gridCol/>" * len(headers))
    out.append('</w:tblGrid><w:tr><w:trPr><w:tblHeader/></w:trPr>' + "".join(cell(h, header=True) for h in headers) + "</w:tr>")
    for row in rows:
        out.append("<w:tr>" + "".join(cell(v, header=False) for v in row) + "</w:tr>")
    out.append("</w:tbl><w:p/>")
    return "".join(out)


def _relational(entry: dict[str, Any]) -> str:
    runs = [_run(f"{entry['name']}(", bold=False)]
    for i, column in enumerate(entry["columns"]):
        if i:
            runs.append(_run(", "))
        name = f"#{column['name']}" if column["is_fk"] else column["name"]
        runs.append(_run(name, bold=column["is_pk"]))
    runs.append(_run(")"))
    return "<w:p>" + "".join(runs) + "</w:p>"


def _dictionary_section(entry: dict[str, Any], t: dict[str, str]) -> str:
    out = [_para(entry["full_name"], "Heading2")]
    if entry["description"]:
        out.append(_para(entry["description"]))
    with_description = any(c["description"] or c["enum_values"] for c in entry["columns"])
    headers = [t[k] for k in ("column", "type", "null", "key", "default", "references")]
    if with_description:
        headers.append(t["description"])
    rows = []
    for column in entry["columns"]:
        ref = column["references"]
        row = [
            column["name"], column["data_type"], t["yes"] if column["nullable"] else t["no"], column["key"],
            column["default"] or "", f"{ref['table']}.{ref['column']} ({ref['on_delete']})" if ref else "",
        ]
        if with_description:
            values = t["values"] + ", ".join(column["enum_values"]) if column["enum_values"] else ""
            row.append(". ".join(x for x in (column["description"] or "", values) if x))
        rows.append(row)
    out.append(_table(headers, rows))
    return "".join(out)


def render_db_docx(
    schema: dict[str, Any], diagnostics: list[dict[str, Any]], project_name: str, *, lang: Literal["vi", "en"] = "vi"
) -> bytes:
    t = _LABELS["en" if lang == "en" else "vi"]
    dictionary = build_data_dictionary(schema)
    body = [_para(f"{t['title']}: {project_name}", "Title")]
    if not dictionary["tables"]:
        body.append(_para(t["no_tables"]))
    else:
        body += [_para(t["relational"], "Heading1"), _para(t["relational_hint"])]
        body += [_relational(e) for e in dictionary["tables"]]
        body.append(_para(t["dictionary"], "Heading1"))
        body += [_dictionary_section(e, t) for e in dictionary["tables"]]
        stats = schema.get("stats") or {}
        rows = [[t[k], stats.get(k, 0)] for k in ("tables", "views", "columns", "foreign_keys")]
        rows.append([t["enums"], len(schema.get("enums") or ())])
        body += [_para(t["statistics"], "Heading1"), _table([t["metric"], t["count"]], rows)]
        body.append(_para(t["diagnostics"], "Heading1"))
        if diagnostics:
            body.append(_table(
                [t["severity"], t["issue"], t["detail"]],
                [[t.get(d["severity"], d["severity"]), d["title"], d["detail"].replace("`", "")] for d in diagnostics],
            ))
        else:
            body.append(_para(t["no_diagnostics"]))
    document = (
        _DECL + f"<w:document {_W}><w:body>" + "".join(body)
        + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/></w:sectPr>'
        + "</w:body></w:document>"
    )
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, content in (
            ("[Content_Types].xml", _CONTENT_TYPES), ("_rels/.rels", _ROOT_RELS), ("word/_rels/document.xml.rels", _DOC_RELS),
            ("word/styles.xml", _STYLES), ("word/document.xml", document),
        ):
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.create_system = 0
            zf.writestr(info, content.encode("utf-8"))
    return buf.getvalue()


def export_db_docx(
    schema: dict[str, Any],
    diagnostics: list[dict[str, Any]],
    project_name: str,
    *,
    out_dir: Path,
    lang: Literal["vi", "en"] = "vi",
) -> dict[str, Any]:
    """Cùng hình dạng kết quả với `export_db_schema`; `content` rỗng vì .docx là tệp nhị phân."""
    data = render_db_docx(schema, diagnostics, project_name, lang=lang)
    out_path = Path(out_dir) / f"{_slugify(project_name)}-db-schema.docx"
    out_path.write_bytes(data)
    return {
        "path": str(out_path), "format": "docx", "theme": "light", "bytes": len(data),
        "tables": len(schema.get("tables") or ()), "files": [str(out_path)], "content": "",
    }
