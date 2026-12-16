"""Xuất DOCX: gói zip hợp lệ, XML phân tích được, chữ từ mã nguồn được thoát, mô tả người dùng được ưu tiên."""
from __future__ import annotations

import io
import zipfile
from xml.etree import ElementTree

from nexgraph_engine.analysis.db.dictionary import apply_annotations
from nexgraph_engine.analysis.export.db_docs import render_db_markdown
from nexgraph_engine.analysis.export.db_docx import render_db_docx


def _column(name, **kw):
    return {
        "id": f"db:public.Order.{name}", "name": name, "data_type": "text", "is_pk": False, "is_fk": False, "is_unique": False,
        "is_nullable": True, "default_value": None, "default_origin": None, "order": 0, "description": None, "enum": None, **kw,
    }


def _schema():
    return {
        "status": "ready", "schemas": ["public"], "relations": [],
        "enums": [{"id": "enum:public.OrderStatus", "schema": "public", "name": "OrderStatus", "values": ["pending", "paid"], "file": None, "line": None}],
        "stats": {"tables": 1, "views": 0, "columns": 2, "foreign_keys": 0},
        "tables": [{
            "id": "db:public.Order", "schema": "public", "name": "Order", "full_name": "public.Order", "kind": "table", "source": "sql",
            "file": "db/schema.sql", "line_start": 1, "description": "Đơn hàng <chính> & phụ", "indexes": [],
            "columns": [
                _column("status", data_type="OrderStatus", enum="OrderStatus", description="từ mã"),
                _column("note\x07", description="a </w:t> b"),
            ],
        }],
    }


def _document_text(data: bytes) -> str:
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        assert zf.testzip() is None
        for name in ("[Content_Types].xml", "_rels/.rels", "word/_rels/document.xml.rels", "word/styles.xml", "word/document.xml"):
            ElementTree.fromstring(zf.read(name))
        root = ElementTree.fromstring(zf.read("word/document.xml"))
    return "\n".join(node.text or "" for node in root.iter("{http://schemas.openxmlformats.org/wordprocessingml/2006/main}t"))


def test_docx_contains_schema_enums_and_diagnostics():
    diags = [{"severity": "warning", "title": "Thiếu chỉ mục", "detail": "Cột `status` chưa có chỉ mục"}]
    text = _document_text(render_db_docx(_schema(), diags, "shop"))
    assert "Đơn hàng <chính> & phụ" in text
    assert "Giá trị: pending, paid" in text
    assert "Thiếu chỉ mục" in text and "Cột status chưa có chỉ mục" in text


def test_docx_escapes_markup_and_drops_control_characters():
    text = _document_text(render_db_docx(_schema(), [], "shop"))
    assert "a </w:t> b" in text
    assert "\x07" not in text


def test_docx_is_deterministic():
    assert render_db_docx(_schema(), [], "shop") == render_db_docx(_schema(), [], "shop")


def test_empty_schema_still_opens():
    text = _document_text(render_db_docx({"tables": [], "relations": []}, [], "shop", lang="en"))
    assert "No database tables were detected." in text


def test_user_annotation_overrides_source_description():
    notes = [
        {"kind": "column_desc", "key": "public.Order.status", "value": "Trạng thái xử lý"},
        {"kind": "dfd_label", "key": "public.Order", "value": "không liên quan"},
    ]
    merged = apply_annotations(_schema(), notes)
    markdown = render_db_markdown(merged, "shop")
    assert "Trạng thái xử lý" in markdown and "từ mã" not in markdown
    assert "Đơn hàng" in markdown and "không liên quan" not in markdown
    assert "pending, paid" in markdown
