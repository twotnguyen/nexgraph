"""Kiểm thử xuất báo cáo tổng hợp HTML offline & DOCX OOXML (`analysis/report/bundle_export.py`)."""
from __future__ import annotations

import io
import re
import zipfile
from pathlib import Path
from xml.etree import ElementTree

from nexgraph_engine.analysis.report.bundle_export import (
    build_report_bundle_docx,
    build_report_bundle_html,
)


def _write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def _sample_pins() -> list[dict]:
    return [
        {
            "id": 1,
            "view_id": "overview",
            "title": "Tổng quan <script>alert(1)</script> & Kiến trúc",
            "kind": "summary",
            "data": {
                "summary": "Hệ thống xử lý đơn hàng đa tầng.",
                "pattern": "Layered",
                "notes": "<img src=x onerror=alert(2)>",
            },
            "created_at": 1700000000000,
        },
        {
            "id": 2,
            "view_id": "stack",
            "title": "Chỉ số Tech Stack",
            "kind": "metrics",
            "data": {
                "metrics": [
                    {"label": "Dependencies", "value": 14},
                    {"label": "Frameworks", "value": "FastAPI"},
                ]
            },
            "created_at": 1700000001000,
        },
        {
            "id": 3,
            "view_id": "api",
            "title": "Danh mục API",
            "kind": "table",
            "data": {
                "columns": ["Method", "Path", "Handler"],
                "rows": [
                    ["POST", "/orders", "create_order"],
                    ["GET", "/orders/{id}", "get_order"],
                ],
            },
            "created_at": 1700000002000,
        },
        {
            "id": 4,
            "view_id": "c4",
            "title": "Sơ đồ Container C4",
            "kind": "diagram",
            "data": {
                "mermaid": "graph TD\n  Web --> API\n  API --> DB",
            },
            "created_at": 1700000003000,
        },
        {
            "id": 5,
            "view_id": "infra",
            "title": "Bằng chứng cấu hình",
            "kind": "evidence",
            "data": {
                "items": [
                    {"file": "Dockerfile", "line": 1, "label": "FROM python:3.12"},
                    {"file": "src/app.py\x07", "line": 5, "label": "app = FastAPI() </w:t>"},
                ]
            },
            "created_at": 1700000004000,
        },
    ]


def test_bundle_html_is_offline_csp_strict_and_xss_safe(tmp_path: Path, index_project) -> None:
    root = tmp_path / "bundle_shop"
    _write(root, "db/schema.sql", "CREATE TABLE orders (id integer PRIMARY KEY);\n")
    _write(root, "src/app.py", "def run():\n    return 1\n")
    store, _, _ = index_project(root)

    pins = _sample_pins()
    html_out = build_report_bundle_html(
        store,
        root,
        pins=pins,
        title="Báo cáo <Shop> & \"XSS\"",
        lang="vi",
    )

    assert "<!DOCTYPE html>" in html_out
    assert (
        '<meta http-equiv="Content-Security-Policy" '
        'content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:;">'
    ) in html_out
    assert "@media print" in html_out

    # Zero external CDN / http(s) references and zero unescaped script/onerror tags
    assert not re.search(r"https?://", html_out, re.IGNORECASE)
    assert "<script" not in html_out.lower()
    assert "<img" not in html_out.lower()
    assert "&lt;script&gt;alert(1)&lt;/script&gt;" in html_out
    assert "&lt;Shop&gt;" in html_out

    # Project stats and all pinned sections are rendered
    assert "Danh mục API" in html_out
    assert "/orders/{id}" in html_out
    assert "Sơ đồ Container C4" in html_out
    assert "Dockerfile:1" in html_out


def test_bundle_docx_is_valid_deterministic_xml_with_pins_and_escaping(
    tmp_path: Path, index_project
) -> None:
    root = tmp_path / "bundle_docx_shop"
    _write(root, "db/schema.sql", "CREATE TABLE users (id integer PRIMARY KEY);\n")
    _write(root, "src/main.py", "def main():\n    return 0\n")
    store, _, _ = index_project(root)

    pins = _sample_pins()
    docx_bytes_1 = build_report_bundle_docx(
        store,
        root,
        pins=pins,
        title="Project Report & <Audit>",
        lang="en",
    )
    docx_bytes_2 = build_report_bundle_docx(
        store,
        root,
        pins=pins,
        title="Project Report & <Audit>",
        lang="en",
    )

    assert docx_bytes_1 == docx_bytes_2

    with zipfile.ZipFile(io.BytesIO(docx_bytes_1)) as zf:
        assert zf.testzip() is None
        names = set(zf.namelist())
        assert {
            "[Content_Types].xml",
            "_rels/.rels",
            "word/_rels/document.xml.rels",
            "word/styles.xml",
            "word/document.xml",
        }.issubset(names)
        for name in (
            "[Content_Types].xml",
            "_rels/.rels",
            "word/_rels/document.xml.rels",
            "word/styles.xml",
            "word/document.xml",
        ):
            ElementTree.fromstring(zf.read(name))

        doc_root = ElementTree.fromstring(zf.read("word/document.xml"))

    extracted = "\n".join(
        node.text or ""
        for node in doc_root.iter("{http://schemas.openxmlformats.org/wordprocessingml/2006/main}t")
    )
    assert "Project Report & <Audit>" in extracted
    assert "Danh mục API" in extracted
    assert "/orders/{id}" in extracted
    assert "app = FastAPI() </w:t>" in extracted
    assert "\x07" not in extracted


def test_bundle_export_accepts_optional_overview_and_empty_pins(
    tmp_path: Path, index_project
) -> None:
    root = tmp_path / "empty_pins"
    _write(root, "src/a.py", "X = 1\n")
    store, _, _ = index_project(root)

    overview = {
        "identity": {"project_type": "library", "frameworks": ["CustomFW"]},
        "metrics": {"files": 1, "loc": 1, "functions": 0, "routes": 0, "tables": 0, "health_score": 95},
    }
    html_out = build_report_bundle_html(store, root, pins=[], lang="en", overview=overview)
    docx_bytes = build_report_bundle_docx(store, root, pins=[], lang="en", overview=overview)

    assert "CustomFW" in html_out
    assert "No pinned items" in html_out or "0" in html_out
    with zipfile.ZipFile(io.BytesIO(docx_bytes)) as zf:
        assert zf.testzip() is None
        ElementTree.fromstring(zf.read("word/document.xml"))
