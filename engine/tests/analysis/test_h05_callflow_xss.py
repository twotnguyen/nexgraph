"""Kiểm thử bảo mật H-05: chống Stored XSS trong trang HTML callflow (lớp nhóm, không sửa vendor)."""
from __future__ import annotations

import base64
import hashlib
import html as html_mod
import re
from html.parser import HTMLParser
from pathlib import Path

import pytest

from nexgraph_engine.analysis.bridge.to_nx import Scope
from nexgraph_engine.analysis.export.run import (
    export_graph,
    write_pipeline_callflow_html,
    write_pipeline_pages,
)
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.pipeline.rebrand import rebrand_exported
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node

XSS_IMG = "<img src=x onerror=alert(1)>"
XSS_SCRIPT = "</script><script>alert(1)</script>"


class _CallflowDomInspector(HTMLParser):
    """Phân tích HTML đầu ra như trình duyệt thật để kiểm thẻ, thuộc tính sự kiện, CSP và khối Mermaid."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.in_head = False
        self.in_script = False
        self.mermaid_depth = 0
        self.head_csp_values: list[str] = []
        self.img_tags: list[dict[str, str | None]] = []
        self.event_attrs: list[tuple[str, str, str | None]] = []
        self.scripts: list[tuple[dict[str, str | None], str]] = []
        self._script_attrs: dict[str, str | None] = {}
        self._script_buf: list[str] = []
        self.mermaid_texts: list[str] = []
        self._mermaid_buf: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        attr_map = {k.lower(): v for k, v in attrs}
        for k, v in attrs:
            if k.lower().startswith("on"):
                self.event_attrs.append((t, k.lower(), v))
        if t == "head":
            self.in_head = True
        elif t == "meta" and self.in_head:
            if (attr_map.get("http-equiv") or "").lower() == "content-security-policy":
                self.head_csp_values.append(attr_map.get("content") or "")
        elif t == "img":
            self.img_tags.append(attr_map)
        elif t == "script":
            self.in_script = True
            self._script_attrs = attr_map
            self._script_buf = []
        elif t == "div":
            classes = (attr_map.get("class") or "").split()
            if self.mermaid_depth > 0:
                self.mermaid_depth += 1
            elif "mermaid" in classes:
                self.mermaid_depth = 1
                self._mermaid_buf = []

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t == "head":
            self.in_head = False
        elif t == "script" and self.in_script:
            self.scripts.append((self._script_attrs, "".join(self._script_buf)))
            self.in_script = False
        elif t == "div" and self.mermaid_depth > 0:
            self.mermaid_depth -= 1
            if self.mermaid_depth == 0:
                self.mermaid_texts.append("".join(self._mermaid_buf))

    def handle_data(self, data: str) -> None:
        if self.in_script:
            self._script_buf.append(data)
        if self.mermaid_depth > 0:
            self._mermaid_buf.append(data)


def _make_xss_store(tmp_path: Path) -> GraphStore:
    conn = open_graph_db(tmp_path / "graph.db")
    store = GraphStore(conn)
    store.init_project("xss_demo", False)
    run_id = store.begin_run()
    with store.atomic():
        store.add_file(run_id, FileRec("a.py", "python", 50, 1, "a" * 64))
        store.add_file(run_id, FileRec("b.py", "python", 50, 1, "b" * 64))
        store.conn.executemany(
            "INSERT INTO khoi_kien_truc (ma_khoi, ten, do_gan_ket) VALUES (?, ?, ?)",
            [(0, f"Core {XSS_IMG}", 0.5), (1, f"Api {XSS_SCRIPT}", 0.6)],
        )
        store.add_nodes([
            Node(
                id="a_xss#function", kind=NodeKind.FUNCTION, label=f"fn_{XSS_IMG}",
                qualified_name=f"a.py::fn_{XSS_IMG}", language="python",
                file="a.py", line_start=1, line_end=5,
            ),
            Node(
                id="b_xss#function", kind=NodeKind.FUNCTION, label=f"fn_{XSS_SCRIPT}",
                qualified_name=f"b.py::fn_{XSS_SCRIPT}", language="python",
                file="b.py", line_start=1, line_end=5,
            ),
        ])
        store.conn.execute("UPDATE nut SET ma_khoi = 0 WHERE id_nut = 'a_xss#function'")
        store.conn.execute("UPDATE nut SET ma_khoi = 1 WHERE id_nut = 'b_xss#function'")
        store.add_edges([
            Edge(source="a_xss#function", target="b_xss#function", type=EdgeType.CALLS, line=2),
        ])
    return store


def _assert_callflow_hardened(html_text: str) -> None:
    lower = html_text.lower()
    # 1. Cấu hình Mermaid phải là strict + htmlLabels: false + giới hạn biên, không còn loose hay htmlLabels: true.
    assert "securitylevel: 'strict'" in lower or '"securitylevel": "strict"' in lower
    assert "'loose'" not in lower and '"loose"' not in lower
    assert "htmllabels: false" in lower or '"htmllabels": false' in lower
    assert "htmllabels: true" not in lower and '"htmllabels": true' not in lower
    assert "maxedges: 500" in lower or '"maxedges": 500' in lower
    assert "maxtextsize: 50000" in lower or '"maxtextsize": 50000' in lower

    # 2. Raw HTML không chứa thẻ <img hay </script><script>.
    assert "<img" not in lower
    assert "</script><script>" not in lower

    # 3. Phân tích DOM như trình duyệt thật.
    dom = _CallflowDomInspector()
    dom.feed(html_text)
    assert dom.img_tags == [], f"Tồn tại thẻ <img> sống: {dom.img_tags}"
    assert dom.event_attrs == [], f"Tồn tại thuộc tính sự kiện inline: {dom.event_attrs}"

    # 4. Có <meta http-equiv="Content-Security-Policy"> chặt chẽ trong <head>.
    assert len(dom.head_csp_values) == 1, f"Cần đúng 1 CSP meta trong <head>, nhận: {dom.head_csp_values}"
    csp = dom.head_csp_values[0]
    assert "default-src 'none'" in csp
    assert "script-src-attr 'none'" in csp
    script_src = next((part.strip() for part in csp.split(";") if part.strip().startswith("script-src ")), "")
    assert "'unsafe-inline'" not in script_src, f"script-src không được bật unsafe-inline: {script_src}"

    # 5. Chỉ có script Mermaid hợp lệ; mã băm SHA-256 trong CSP khớp đúng nội dung script inline.
    inline_scripts = [body for attrs, body in dom.scripts if "src" not in attrs]
    assert len(inline_scripts) == 1
    assert "alert(1)" not in inline_scripts[0]
    normalized = inline_scripts[0].replace("\r\n", "\n").replace("\r", "\n")
    expected_hash = "'sha256-" + base64.b64encode(hashlib.sha256(normalized.encode("utf-8")).digest()).decode("ascii") + "'"
    assert expected_hash in script_src, f"CSP thiếu hash {expected_hash}: {script_src}"

    # 6. Văn bản trong <div class="mermaid"> sau khi trình duyệt giải mã HTML entity vẫn không có thẻ HTML độc.
    assert dom.mermaid_texts, "Không thấy sơ đồ Mermaid nào trong callflow HTML"
    for text in dom.mermaid_texts:
        tl = text.lower()
        assert "<img" not in tl, f"Khối Mermaid giải mã ra <img: {text}"
        assert "<script" not in tl and "</script>" not in tl, f"Khối Mermaid giải mã ra <script>: {text}"


@pytest.mark.parametrize("lang", ["vi", "en"])
def test_export_callflow_bridge_neutralizes_xss_payloads(tmp_path: Path, lang: str):
    """Đường xuất bridge (`export_graph` format `callflow_html`): vô hiệu hoá XSS trên cả tiếng Việt và tiếng Anh."""
    store = _make_xss_store(tmp_path)
    try:
        out_dir = tmp_path / f"export-{lang}"
        out_dir.mkdir()
        result = export_graph(store, "callflow_html", Scope(), out_dir, f"demo {XSS_IMG}", lang=lang)
        html_text = Path(result.files[0]).read_text(encoding="utf-8")
        _assert_callflow_hardened(html_text)
    finally:
        store.conn.close()


def test_pipeline_legacy_and_graphify_callflow_pages_neutralize_xss(tmp_path: Path):
    """Cả đường nhóm (`write_pipeline_pages`) lẫn đường Graphify (`write_pipeline_callflow_html` & `rebrand_exported`)."""
    store = _make_xss_store(tmp_path)
    try:
        # 1. Đường pipeline nhóm: write_pipeline_pages
        legacy_out = tmp_path / "legacy_out"
        warnings = write_pipeline_pages(store, legacy_out, f"proj {XSS_IMG}", lang="vi")
        assert warnings == []
        legacy_callflow = next(legacy_out.glob("*-callflow.html"))
        _assert_callflow_hardened(legacy_callflow.read_text(encoding="utf-8"))

        # 2. Đường rebuild của pipeline Graphify: write_pipeline_callflow_html
        gfy_out = tmp_path / "gfy_out"
        gfy_out.mkdir()
        gfy_callflow = write_pipeline_callflow_html(store, gfy_out, f"proj {XSS_SCRIPT}", lang="vi")
        assert gfy_callflow is not None and gfy_callflow.is_file()
        _assert_callflow_hardened(gfy_callflow.read_text(encoding="utf-8"))

        # 3. Nhánh phòng vệ `rebrand_exported` khi tệp callflow do vendor sinh trực tiếp chưa qua bridge.
        raw_out = tmp_path / "raw_vendor_out"
        raw_out.mkdir()
        from nexgraph_engine.adapters.graphify.analysis import write_callflow_html
        from nexgraph_engine.analysis.bridge.to_nx import build_nx, write_graph_json

        bg = build_nx(store, Scope())
        gjson = raw_out / "graph.json"
        write_graph_json(bg, gjson, project_name=f"proj {XSS_IMG}")
        raw_html = raw_out / "raw-callflow.html"
        write_callflow_html(None, graph=gjson, output=raw_html, lang="en")
        rebrand_exported(raw_out)
        _assert_callflow_hardened(raw_html.read_text(encoding="utf-8"))
    finally:
        store.conn.close()


def test_harden_callflow_handles_comment_head_trap_and_undeclared_mermaid_options():
    """Tránh bẫy `<!-- <head> -->`, xử lý `mermaid.initialize(...)` chưa khai báo `htmlLabels`/`securityLevel`, và idempotent."""
    from nexgraph_engine.analysis.export.callflow_security import harden_callflow_html

    tricky = (
        "<!DOCTYPE html>\n"
        "<!-- <head> fake trap -->\n"
        "<html>\n"
        "<head>\n"
        "<title>Demo</title>\n"
        '<script src="https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js"></script>\n'
        "</head>\n"
        "<body>\n"
        '<div class="mermaid">\n'
        '%%{init: {"theme": "dark", "flowchart": {"htmlLabels": true}}}%%\n'
        'flowchart LR\n'
        '  a("&lt;img src=x onerror=alert(1)&gt;")\n'
        "</div>\n"
        "<script>\n"
        "(function () {\n"
        "  mermaid.initialize({ startOnLoad: true });\n"
        "})();\n"
        "</script>\n"
        "</body>\n"
        "</html>\n"
    )
    once = harden_callflow_html(tricky)
    twice = harden_callflow_html(once)
    assert once == twice, "harden_callflow_html phải idempotent"

    _assert_callflow_hardened(once)
    # Kiểm tra chắc chắn CSP nằm sau thẻ <head> thật, không bị nuốt vào chú thích giả.
    head_pos = once.lower().index("<head>")
    csp_pos = once.lower().index('http-equiv="content-security-policy"')
    assert csp_pos > head_pos
    assert html_mod.unescape(re.search(r'<div class="mermaid">(.*?)</div>', once, re.S).group(1)).lower().find("<img") == -1


def test_harden_callflow_double_quoted_loose_and_never_whitelists_injected_script():
    """Đổi cả `securityLevel: "loose"` (nháy kép), chèn `htmlLabels: false` vào `flowchart` sẵn có, và không cấp hash CSP cho `<script>` lạ."""
    from nexgraph_engine.analysis.export.callflow_security import harden_callflow_html

    sample = (
        "<!DOCTYPE html><html><head><title>x</title></head><body>"
        "<script>alert(1)</script>"
        "<script>(function(){ mermaid.initialize({ securityLevel: \"loose\", flowchart: { useMaxWidth: true } }); })();</script>"
        "</body></html>"
    )
    out = harden_callflow_html(sample)
    assert "securityLevel: 'strict'" in out
    assert '"loose"' not in out and "'loose'" not in out
    assert "htmlLabels: false" in out
    evil_hash = "'sha256-" + base64.b64encode(hashlib.sha256(b"alert(1)").digest()).decode("ascii") + "'"
    assert evil_hash not in out

