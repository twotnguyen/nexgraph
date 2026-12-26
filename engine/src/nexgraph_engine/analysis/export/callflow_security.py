"""Chống Stored XSS cho trang HTML callflow ở lớp NexGraph — không sửa mã vendor (H-05, ADR 0026).

Bản vendor `graphify/callflow_html.py` khởi tạo Mermaid với `securityLevel: 'loose'` + `htmlLabels: true`
(ở cả `mermaidConfig` lẫn chỉ thị `%%{init: ...}%%`), chỉ escape một lần trong `<div class="mermaid">`
(bị trình duyệt giải mã ngược thành thẻ HTML sống), chèn tên mục chưa escape vào chú thích HTML, và
không đặt thẻ CSP `<meta>`. Lớp này hậu xử lý toàn bộ HTML callflow sau khi sinh (idempotent).
"""
from __future__ import annotations

import base64
import hashlib
import json
import re
from html import escape as html_escape

MERMAID_SCRIPT_URL = "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js"
LOCAL_MERMAID_SCRIPT_SRC = "/_libs/mermaid-11.min.js"

_EXTERNAL_MERMAID_SRC_RE = re.compile(
    r"""\bsrc\s*=\s*(["'])https?://(?:cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com)/[^"']*mermaid[^"']*\1""",
    re.I,
)
_SCRIPT_INTEGRITY_CORS_RE = re.compile(r"""\s+\b(?:integrity|crossorigin)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)""", re.I)

_HTML_COMMENT_OR_RAW_TAG = re.compile(
    r"<!--([\s\S]*?)-->|<script\b[^>]*>[\s\S]*?</script>|<style\b[^>]*>[\s\S]*?</style>",
    re.I,
)
_MERMAID_DIV = re.compile(
    r'(<div\b[^>]*\bclass\s*=\s*(?:"[^"]*\bmermaid\b[^"]*"|\'[^\']*\bmermaid\b[^\']*\')[^>]*>)([\s\S]*?)(</div>)',
    re.I,
)
_MERMAID_INIT = re.compile(r"%%\{\s*init\s*:\s*(\{[\s\S]*?\})\s*\}%%")
_MERMAID_SMALL_TAG = re.compile(r"</?small\s*>", re.I)
_DISALLOWED_MERMAID_TAG = re.compile(r"<(?!/?br\s*/?>)([a-zA-Z!/][^>]*)>", re.I)
_SCRIPT_BLOCK = re.compile(r"(<script\b([^>]*)>)([\s\S]*?)(</script>)", re.I)
_SCRIPT_SRC_ATTR = re.compile(r"\bsrc\s*=", re.I)
_COMMENT_OR_HEAD_CLOSE = re.compile(r"<!--[\s\S]*?(?:-->|$)|(</head>)", re.I)
_DARK_SCROLLBAR_STYLE = (
    '<style id="nx-callflow-scrollbar">'
    ":root{color-scheme:dark;}"
    "html,body,.mermaid,pre{scrollbar-width:thin;scrollbar-color:rgba(148,163,184,0.35) transparent;}"
    "::-webkit-scrollbar{width:8px;height:8px;}"
    "::-webkit-scrollbar-track{background:transparent;}"
    "::-webkit-scrollbar-thumb{background:rgba(148,163,184,0.3);border-radius:999px;}"
    "::-webkit-scrollbar-thumb:hover{background:rgba(148,163,184,0.5);}"
    "</style>"
)

_SECURITY_LEVEL_RE = re.compile(r"""(["']?)securityLevel\1\s*:\s*(["'])[^"']*\2""")
_HTML_LABELS_TRUE_RE = re.compile(r"""(["']?)htmlLabels\1\s*:\s*true\b""")
_HAS_SECURITY_LEVEL_RE = re.compile(r"""(["']?)securityLevel\1\s*:""")
_HAS_HTML_LABELS_RE = re.compile(r"""(["']?)htmlLabels\1\s*:""")
_HAS_MAX_EDGES_RE = re.compile(r"""(["']?)maxEdges\1\s*:""")
_HAS_MAX_TEXT_SIZE_RE = re.compile(r"""(["']?)maxTextSize\1\s*:""")
_HAS_DETERMINISTIC_IDS_RE = re.compile(r"""(["']?)deterministicIds\1\s*:""")
_FLOWCHART_OBJ_RE = re.compile(r"""(["']?)flowchart\1\s*:\s*\{""")
_MERMAID_CONFIG_OBJ_RE = re.compile(
    r"(mermaid\.initialize\s*\(\s*\{|(?:const|let|var)\s+mermaidConfig\s*=\s*\{)"
)
_MERMAID_EMPTY_INIT_RE = re.compile(r"mermaid\.initialize\s*\(\s*\)")

MAX_CALLFLOW_MERMAID_EDGES = 500
MAX_CALLFLOW_MERMAID_SOURCE_LENGTH = 50_000

_COMMENT_OR_CSP_META = re.compile(
    r"""<!--[\s\S]*?(?:-->|$)|(\r?\n?[ \t]*<meta\b[^>]*\bhttp-equiv\s*=\s*(?:"content-security-policy"|'content-security-policy'|content-security-policy)[^>]*>)""",
    re.I,
)
_COMMENT_OR_HEAD = re.compile(r"<!--[\s\S]*?(?:-->|$)|(<head(?:\s[^>]*)?>)", re.I)
_DOCTYPE_RE = re.compile(r"^\s*<!doctype\b[^>]*>", re.I)


def _sanitize_html_comments(html: str) -> str:
    """Escape `<` và `>` trong chú thích HTML ngoài `<script>`/`<style>` (chặn raw `<img`/`<script>` và bẫy `<!-- <head> -->`)."""
    def _clean(match: re.Match[str]) -> str:
        body = match.group(1)
        if body is None:
            return match.group(0)
        return "<!--" + body.replace("<", "&lt;").replace(">", "&gt;") + "-->"

    return _HTML_COMMENT_OR_RAW_TAG.sub(_clean, html)


def _harden_mermaid_init_directive(match: re.Match[str]) -> str:
    raw = match.group(1)
    try:
        cfg = json.loads(raw)
    except ValueError:
        patched = re.sub(r'("htmlLabels"\s*:\s*)true\b', r"\1false", raw)
        patched = re.sub(r'("securityLevel"\s*:\s*)"[^"]*"', r'\1"strict"', patched)
        return f"%%{{init: {patched}}}%%"
    if not isinstance(cfg, dict):
        return match.group(0)
    cfg["securityLevel"] = "strict"
    cfg["htmlLabels"] = False
    cfg["deterministicIds"] = False
    raw_edges = cfg.get("maxEdges")
    cfg["maxEdges"] = min(raw_edges, MAX_CALLFLOW_MERMAID_EDGES) if isinstance(raw_edges, int) and raw_edges > 0 else MAX_CALLFLOW_MERMAID_EDGES
    raw_text = cfg.get("maxTextSize")
    cfg["maxTextSize"] = min(raw_text, MAX_CALLFLOW_MERMAID_SOURCE_LENGTH) if isinstance(raw_text, int) and raw_text > 0 else MAX_CALLFLOW_MERMAID_SOURCE_LENGTH
    flowchart = cfg.get("flowchart")
    if not isinstance(flowchart, dict):
        flowchart = {}
        cfg["flowchart"] = flowchart
    flowchart["htmlLabels"] = False
    return f"%%{{init: {json.dumps(cfg, ensure_ascii=False)}}}%%"


def _harden_mermaid_block(match: re.Match[str]) -> str:
    opening, body, closing = match.group(1), match.group(2), match.group(3)
    body = _MERMAID_INIT.sub(_harden_mermaid_init_directive, body)
    # Khi htmlLabels=false (H-05), Mermaid v11 giữ nguyên `<small>...</small>` thành chữ đen thô trong SVG;
    # gỡ thẻ `<small>` vô hại này (giữ `<br/>` ngắt dòng mà Mermaid vẫn hỗ trợ ở chế độ plain-text).
    body = _MERMAID_SMALL_TAG.sub("", body)
    # Trình duyệt giải mã `&lt;` → `<` trong `<div class="mermaid">` trước khi Mermaid đọc textContent:
    # thoát lần hai để nhãn nút chứa `<img ...>` / `</script><script>` không bao giờ trở lại thành thẻ HTML sống.
    body = body.replace("&lt;", "&amp;lt;").replace("&gt;", "&amp;gt;")
    body = _DISALLOWED_MERMAID_TAG.sub(lambda m: f"&amp;lt;{m.group(1)}&amp;gt;", body)
    return f"{opening}{body}{closing}"


def _harden_mermaid_script_body(body: str) -> str:
    body = _SECURITY_LEVEL_RE.sub("securityLevel: 'strict'", body)
    body = _HTML_LABELS_TRUE_RE.sub("htmlLabels: false", body)

    if _MERMAID_EMPTY_INIT_RE.search(body):
        body = _MERMAID_EMPTY_INIT_RE.sub(
            "mermaid.initialize({ securityLevel: 'strict', htmlLabels: false, "
            f"maxEdges: {MAX_CALLFLOW_MERMAID_EDGES}, maxTextSize: {MAX_CALLFLOW_MERMAID_SOURCE_LENGTH}, "
            "deterministicIds: false, flowchart: { htmlLabels: false } })",
            body,
            count=1,
        )
        return body

    if not _HAS_SECURITY_LEVEL_RE.search(body):
        body = _MERMAID_CONFIG_OBJ_RE.sub(r"\1 securityLevel: 'strict',", body, count=1)

    if not _HAS_MAX_EDGES_RE.search(body):
        body = _MERMAID_CONFIG_OBJ_RE.sub(rf"\1 maxEdges: {MAX_CALLFLOW_MERMAID_EDGES},", body, count=1)

    if not _HAS_MAX_TEXT_SIZE_RE.search(body):
        body = _MERMAID_CONFIG_OBJ_RE.sub(rf"\1 maxTextSize: {MAX_CALLFLOW_MERMAID_SOURCE_LENGTH},", body, count=1)

    if not _HAS_DETERMINISTIC_IDS_RE.search(body):
        body = _MERMAID_CONFIG_OBJ_RE.sub(r"\1 deterministicIds: false,", body, count=1)

    if not _HAS_HTML_LABELS_RE.search(body):
        if _FLOWCHART_OBJ_RE.search(body):
            body = _FLOWCHART_OBJ_RE.sub(r"\g<0> htmlLabels: false,", body, count=1)
        else:
            body = _MERMAID_CONFIG_OBJ_RE.sub(r"\1 htmlLabels: false, flowchart: { htmlLabels: false },", body, count=1)
    return body


def _script_sha256_token(body: str) -> str:
    normalized = body.replace("\r\n", "\n").replace("\r", "\n")
    digest = base64.b64encode(hashlib.sha256(normalized.encode("utf-8")).digest()).decode("ascii")
    return f"'sha256-{digest}'"


def build_callflow_csp(script_hashes: list[str]) -> str:
    """Chính sách CSP chặt cho trang callflow độc lập: không `'unsafe-inline'`, không CDN ngoài, chặn event handler inline."""
    script_sources = ["'self'", *script_hashes]
    return "; ".join([
        "default-src 'none'",
        f"script-src {' '.join(script_sources)}",
        "script-src-attr 'none'",
        "style-src 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self' data:",
        "connect-src 'none'",
        "frame-src 'none'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
    ])


def _strip_existing_csp_meta(html: str) -> str:
    return _COMMENT_OR_CSP_META.sub(lambda m: "" if m.group(1) is not None else m.group(0), html)


def _inject_csp_meta(html: str, csp: str) -> str:
    """Chèn `<meta http-equiv="Content-Security-Policy">` ngay sau `<head>` THẬT, bỏ qua chú thích HTML."""
    safe_attr = html_escape(csp, quote=False).replace('"', "&quot;")
    meta = f'<meta http-equiv="Content-Security-Policy" content="{safe_attr}">'
    cleaned = _strip_existing_csp_meta(html)
    for match in _COMMENT_OR_HEAD.finditer(cleaned):
        if match.group(1) is not None:
            return f"{cleaned[:match.end()]}\n{meta}{cleaned[match.end():]}"
    doctype = _DOCTYPE_RE.match(cleaned)
    if doctype is not None:
        return f"{cleaned[:doctype.end()]}\n{meta}{cleaned[doctype.end():]}"
    return f"{meta}\n{cleaned}"


def _inject_dark_scrollbar_style(html: str) -> str:
    """Bổ sung `color-scheme: dark` và thanh cuộn tối cho trang callflow (idempotent, bỏ qua chú thích HTML)."""
    if 'id="nx-callflow-scrollbar"' in html:
        return html
    for match in _COMMENT_OR_HEAD_CLOSE.finditer(html):
        if match.group(1) is not None:
            return f"{html[:match.start()]}{_DARK_SCROLLBAR_STYLE}\n{html[match.start():]}"
    return html


def harden_callflow_html(html: str, *, local_script_src: str = LOCAL_MERMAID_SCRIPT_SRC) -> str:
    """Làm cứng HTML callflow chống Stored XSS và loại bỏ mọi thẻ CDN ngoài (idempotent)."""
    html = _sanitize_html_comments(html)
    html = _MERMAID_DIV.sub(_harden_mermaid_block, html)

    hashes: list[str] = []

    def _patch_script(match: re.Match[str]) -> str:
        opening, attrs, body, closing = match.group(1), match.group(2), match.group(3), match.group(4)
        if _SCRIPT_SRC_ATTR.search(attrs):
            if _EXTERNAL_MERMAID_SRC_RE.search(attrs):
                new_attrs = _EXTERNAL_MERMAID_SRC_RE.sub(
                    lambda m: f'src={m.group(1)}{local_script_src}{m.group(1)}',
                    attrs,
                )
                new_attrs = _SCRIPT_INTEGRITY_CORS_RE.sub("", new_attrs)
                return f"<script{new_attrs}>{body}{closing}"
            return match.group(0)
        if "mermaid.initialize" not in body:
            # Không bao giờ cấp hash CSP cho khối <script> lạ không phải mã khởi tạo Mermaid của trang.
            return match.group(0)
        patched = _harden_mermaid_script_body(body)
        token = _script_sha256_token(patched)
        if token not in hashes:
            hashes.append(token)
        return f"{opening}{patched}{closing}"

    html = _SCRIPT_BLOCK.sub(_patch_script, html)
    html = _inject_dark_scrollbar_style(html)
    return _inject_csp_meta(html, build_callflow_csp(hashes))
