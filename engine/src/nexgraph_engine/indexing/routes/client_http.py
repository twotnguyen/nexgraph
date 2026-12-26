"""Trích lời gọi HTTP từ mã nguồn client theo allowlist thư viện + 1 lượt gập hằng cùng tệp (W2.6).

Thư viện được phép: `fetch`, `axios`, `requests`, `httpx`, `http`, `dio` (và `this.http` của Angular/Nest).
"""
from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Protocol

from nexgraph_engine.indexing.routes.canonical import canonicalize_route, is_external_http_url, join_route_prefix
from nexgraph_engine.indexing.routes.lang_go import extract_go_client_calls
from nexgraph_engine.indexing.routes.lang_jvm import extract_jvm_client_calls
from nexgraph_engine.indexing.routes.lang_rust import extract_rust_client_calls
from nexgraph_engine.indexing.routes.lang_swift import extract_swift_client_calls
from nexgraph_engine.indexing.routes.ts_source import strip_comments

_CONST_DEF_RE = re.compile(
    r"""^[ \t]*(?:export[ \t]+)?(?:const|let|var|final|static(?:[ \t]+const|[ \t]+final)?)[ \t]+"""
    r"""(?:(?:String|str)[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*(?::[ \t]*string)?[ \t]*=[ \t]*(['"`])([^'"`\n]+)\2""",
    re.MULTILINE,
)
_PY_CONST_DEF_RE = re.compile(
    r"""^[ \t]*([A-Z][A-Z0-9_]{1,60})[ \t]*(?::[ \t]*str)?[ \t]*=[ \t]*(['"])([^'"\n]+)\2""",
    re.MULTILINE,
)

_CLIENT_HTTP_PRECHECK_RE = re.compile(
    r"""\b(?:fetch|axios|requests|httpx|dio|http|httpClient|apiClient|axiosInstance|ky)\b""",
    re.IGNORECASE,
)

# Allowlist lời gọi thư viện HTTP:
# 1) fetch(expr [, { ... method: 'POST' ... }]) — đọc ngoặc cân bằng để hỗ trợ `headers: { ... }` lồng nhau
_FETCH_HEAD_RE = re.compile(r"\bfetch\s*\(")
_METHOD_OPT_RE = re.compile(r"""\bmethod\s*:\s*['"]([A-Za-z]+)['"]""", re.IGNORECASE)

# 2) axios/requests/httpx/http/dio/ky.<method>(expr) — hỗ trợ `this.http.get(...)`, `axios.post<T>(...)`, `Uri.parse(...)`
_CLIENT_METHOD_RE = re.compile(
    r"""\b(?:axios|requests|httpx|dio|http|this\.http|httpClient|apiClient|axiosInstance|ky)\s*\.\s*"""
    r"""(get|post|put|patch|delete|head|options|request)\s*(?:<[^>\n]{1,80}>)?\s*\(\s*""",
    re.IGNORECASE,
)
_CUSTOM_CLIENT_CREATE_RE = re.compile(
    r"""\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(ky|axios)\s*\.\s*create\s*\(\s*\{""",
)
_PREFIX_URL_OPT_RE = re.compile(r"""\b(?:prefixUrl|baseURL|baseUrl)\s*:\s*(['"`])([^'"`\n]+)\1""")
_URI_PARSE_RE = re.compile(r"""^Uri\.parse\s*\(\s*(.+)\s*\)$""")
_URI_HTTP_HOST_RE = re.compile(r"""^Uri\.(https?)\s*\(\s*(.+)\s*\)$""")

# 3) axios({ url: ..., method: ... })
_AXIOS_OBJ_HEAD_RE = re.compile(r"\baxios(?:\s*\.\s*request)?\s*\(\s*\{")
_URL_OPT_RE = re.compile(r"""\burl\s*:\s*([^,\n\}]+)""")

_STR_LIT_RE = re.compile(r"""^(?:[fFrR]?(['"`]))(.*)\1$""")
_TEMPLATE_INTERP_RE = re.compile(r"\$\{([^}]+)\}|\$([A-Za-z_][A-Za-z0-9_]*)")
_PY_FSTRING_INTERP_RE = re.compile(r"\{([^}]+)\}")


@dataclass(frozen=True)
class HttpCallSite:
    file: str
    line: int
    method: str
    canon_path: str
    route_key: str
    raw_url: str
    library: str
    is_external: bool = False


def _collect_constants(text: str, language: str) -> dict[str, str]:
    """1 lượt gập hằng chuỗi cùng tệp (`const API_BASE = '/api/v1'`, `API_BASE = '/api'`)."""
    consts: dict[str, str] = {}
    for m in _CONST_DEF_RE.finditer(text):
        consts[m.group(1)] = m.group(3)
    if language == "python":
        for m in _PY_CONST_DEF_RE.finditer(text):
            consts[m.group(1)] = m.group(3)
    return consts


def _split_plus_expr(raw: str) -> list[str]:
    """Tách biểu thức theo toán tử `+` ngoài dấu ngoặc chuỗi."""
    parts: list[str] = []
    buf: list[str] = []
    quote: str | None = None
    escaped = False
    for ch in raw:
        if escaped:
            buf.append(ch)
            escaped = False
        elif ch == "\\" and quote is not None:
            buf.append(ch)
            escaped = True
        elif quote is not None:
            buf.append(ch)
            if ch == quote:
                quote = None
        elif ch in ("'", '"', "`"):
            quote = ch
            buf.append(ch)
        elif ch == "+":
            parts.append("".join(buf).strip())
            buf = []
        else:
            buf.append(ch)
    if buf:
        parts.append("".join(buf).strip())
    return parts


def _resolve_url_part(part: str, consts: dict[str, str]) -> str | None:
    m_lit = _STR_LIT_RE.match(part)
    if m_lit:
        qchar, body = m_lit.group(1), m_lit.group(2)
        if qchar == "`" or "$" in body:
            return _TEMPLATE_INTERP_RE.sub(
                lambda match: consts.get((match.group(1) or match.group(2) or "").strip(), "{}"),
                body,
            )
        if part[0] in ("f", "F"):
            return _PY_FSTRING_INTERP_RE.sub(
                lambda match: consts.get(match.group(1).strip().split(":", 1)[0], "{}"),
                body,
            )
        return body
    if part in consts:
        return consts[part]
    if re.match(r"^[A-Za-z_][A-Za-z0-9_.\[\]]*$", part):
        return "{}"
    return None


def _split_top_level_commas(raw: str) -> list[str]:
    parts: list[str] = []
    buf: list[str] = []
    depth = 0
    quote: str | None = None
    escaped = False
    for ch in raw:
        if escaped:
            buf.append(ch)
            escaped = False
            continue
        if quote is not None:
            buf.append(ch)
            if ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if ch in ("'", '"', "`"):
            quote = ch
            buf.append(ch)
        elif ch in ("(", "[", "{"):
            depth += 1
            buf.append(ch)
        elif ch in (")", "]", "}"):
            depth = max(0, depth - 1)
            buf.append(ch)
        elif ch == "," and depth == 0:
            parts.append("".join(buf).strip())
            buf = []
        else:
            buf.append(ch)
    if buf:
        parts.append("".join(buf).strip())
    return parts


def _balanced_span(text: str, open_idx: int, open_ch: str, close_ch: str, limit: int = 2000) -> tuple[str, int] | None:
    depth = 0
    quote: str | None = None
    escaped = False
    for i in range(open_idx, min(len(text), open_idx + limit)):
        ch = text[i]
        if escaped:
            escaped = False
            continue
        if quote is not None:
            if ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if ch in ("'", '"', "`"):
            quote = ch
        elif ch == open_ch:
            depth += 1
        elif ch == close_ch:
            depth -= 1
            if depth == 0:
                return text[open_idx + 1 : i], i
    return None


def _fold_url_expr(expr: str, consts: dict[str, str]) -> str | None:
    """Gập biểu thức URL đơn giản (`API_BASE + '/orders/' + id`, `` `${API_BASE}/orders/${id}` ``, `f'{API_BASE}/orders/{id}'`)."""
    raw = expr.strip()
    if not raw:
        return None
    m_uri_host = _URI_HTTP_HOST_RE.match(raw)
    if m_uri_host:
        scheme = m_uri_host.group(1)
        uri_args = _split_top_level_commas(m_uri_host.group(2))
        if len(uri_args) >= 2:
            host = _fold_url_expr(uri_args[0], consts)
            path = _fold_url_expr(uri_args[1], consts)
            if host and path:
                return f"{scheme}://{host}/{path.lstrip('/')}"
        return None
    m_uri = _URI_PARSE_RE.match(raw)
    if m_uri:
        raw = m_uri.group(1).strip()

    out_chunks: list[str] = []
    for part in _split_plus_expr(raw):
        if not part:
            continue
        resolved = _resolve_url_part(part, consts)
        if resolved is None:
            return None
        out_chunks.append(resolved)
    folded = "".join(out_chunks)
    return folded if folded else None


def _extract_first_arg(text: str, start: int) -> str:
    """Đọc đối số đầu tiên từ vị trí ngay sau dấu `(` cho tới `,` hoặc `)` cùng cấp ngoặc."""
    depth = 0
    quote: str | None = None
    escaped = False
    end = start
    limit = min(len(text), start + 300)
    while end < limit:
        ch = text[end]
        if escaped:
            escaped = False
            end += 1
            continue
        if ch == "\\" and quote is not None:
            escaped = True
            end += 1
            continue
        if quote is not None:
            if ch == quote:
                quote = None
            end += 1
            continue
        if ch in ("'", '"', "`"):
            quote = ch
        elif ch in ("(", "[", "{"):
            depth += 1
        elif ch in (")", "]", "}"):
            if depth == 0:
                break
            depth -= 1
        elif ch == "," and depth == 0:
            break
        end += 1
    return text[start:end].strip()


def _line_of(text: str, offset: int) -> int:
    return text.count("\n", 0, offset) + 1


class _ClientCallLike(Protocol):
    @property
    def line(self) -> int: ...
    @property
    def method(self) -> str: ...
    @property
    def canon_path(self) -> str: ...
    @property
    def route_key(self) -> str: ...
    @property
    def raw_url(self) -> str: ...
    @property
    def library(self) -> str: ...


def _collect_lang_client_calls(
    rel_path: str,
    raw_calls: Iterable[_ClientCallLike],
    seen: set[tuple[int, str]],
    calls: list[HttpCallSite],
) -> list[HttpCallSite]:
    for item in raw_calls:
        key = (item.line, item.route_key)
        if key not in seen:
            seen.add(key)
            calls.append(
                HttpCallSite(
                    file=rel_path,
                    line=item.line,
                    method=item.method,
                    canon_path=item.canon_path,
                    route_key=item.route_key,
                    raw_url=item.raw_url,
                    library=item.library,
                    is_external=is_external_http_url(item.raw_url),
                )
            )
    return calls


def _scan_ts_client_calls(scan_text: str, record) -> None:
    """Quét `fetch(url, {...})`, `axios({...})` và các instance từ `ky.create`/`axios.create`."""
    for m in _FETCH_HEAD_RE.finditer(scan_text):
        blk = _balanced_span(scan_text, m.end() - 1, "(", ")")
        if blk is None:
            continue
        args = _split_top_level_commas(blk[0])
        if not args:
            continue
        opts = args[1] if len(args) >= 2 else ""
        m_meth = _METHOD_OPT_RE.search(opts)
        record(m.start(), m_meth.group(1).upper() if m_meth else "GET", args[0], "fetch")
    for m in _AXIOS_OBJ_HEAD_RE.finditer(scan_text):
        blk = _balanced_span(scan_text, m.end() - 1, "{", "}")
        if blk is None:
            continue
        body = blk[0]
        m_url = _URL_OPT_RE.search(body)
        if not m_url:
            continue
        m_meth = _METHOD_OPT_RE.search(body)
        record(m.start(), m_meth.group(1).upper() if m_meth else "GET", m_url.group(1), "axios")

    custom_clients: dict[str, tuple[str, str]] = {}
    for m in _CUSTOM_CLIENT_CREATE_RE.finditer(scan_text):
        blk = _balanced_span(scan_text, m.end() - 1, "{", "}")
        if blk is None:
            continue
        m_pref = _PREFIX_URL_OPT_RE.search(blk[0])
        custom_clients[m.group(1)] = (m.group(2), m_pref.group(2) if m_pref else "")
    if not custom_clients:
        return
    names_pat = "|".join(re.escape(n) for n in sorted(custom_clients, key=len, reverse=True))
    cust_re = re.compile(
        rf"\b({names_pat})\s*\.\s*(get|post|put|patch|delete|head|options)\s*(?:<[^>\n]{{1,80}}>)?\s*\(\s*",
        re.IGNORECASE,
    )
    for m in cust_re.finditer(scan_text):
        lib_name, pref = custom_clients[m.group(1)]
        arg_expr = _extract_first_arg(scan_text, m.end())
        record(m.start(), m.group(2).upper(), arg_expr, lib_name, base_prefix=pref)


def extract_client_http_calls(rel_path: str, text: str, language: str) -> list[HttpCallSite]:
    """Trích các lời gọi HTTP client hợp lệ từ `text` (tất định, không gọi mạng hay LLM)."""
    if language not in ("typescript", "javascript", "python", "dart", "csharp", "java", "kotlin", "go", "swift", "rust"):
        return []
    if language in ("typescript", "javascript", "python", "csharp"):
        if not _CLIENT_HTTP_PRECHECK_RE.search(text):
            return []
        ts_lang = (
            "tsx" if language in ("typescript", "javascript") and rel_path.endswith((".tsx", ".jsx")) else language
        )
        scan_text = strip_comments(text, ts_lang)
    else:
        scan_text = text
    consts = _collect_constants(scan_text, language)
    calls: list[HttpCallSite] = []
    seen: set[tuple[int, str]] = set()

    def _record(offset: int, method: str, expr: str, library: str, *, base_prefix: str = "") -> None:
        url = _fold_url_expr(expr, consts)
        if not url:
            return
        if base_prefix and not url.startswith(("http://", "https://")):
            url = join_route_prefix(base_prefix, url)
        canon = canonicalize_route(method, url)
        if canon is None:
            return
        line = _line_of(scan_text, offset)
        key = (line, canon.key)
        if key in seen:
            return
        seen.add(key)
        calls.append(
            HttpCallSite(
                file=rel_path,
                line=line,
                method=canon.method,
                canon_path=canon.path,
                route_key=canon.key,
                raw_url=url,
                library=library,
                is_external=is_external_http_url(url),
            )
        )

    if language == "go":
        if rel_path.endswith("_test.go"):
            return []  # request `httptest` trong test gọi chính server, không phải client của API
        return _collect_lang_client_calls(rel_path, extract_go_client_calls(text), seen, calls)
    if language == "swift":
        return _collect_lang_client_calls(rel_path, extract_swift_client_calls(rel_path, text), seen, calls)
    if language == "rust":
        return _collect_lang_client_calls(rel_path, extract_rust_client_calls(rel_path, text), seen, calls)

    if language in ("typescript", "javascript"):
        _scan_ts_client_calls(scan_text, _record)

    # 2. axios / requests / httpx / dio / http / ky.<method>(url)
    for m in _CLIENT_METHOD_RE.finditer(scan_text):
        meth_raw = m.group(1).upper()
        arg_expr = _extract_first_arg(scan_text, m.end())
        if meth_raw == "REQUEST":
            m_lit = _STR_LIT_RE.match(arg_expr)
            if m_lit:
                meth_raw = m_lit.group(2).upper()
                comma = scan_text.find(",", m.end() + len(arg_expr))
                if comma != -1:
                    arg_expr = _extract_first_arg(scan_text, comma + 1)
                else:
                    continue
            else:
                meth_raw = "ANY"
        lib = m.group(0).split(".", 1)[0].strip()
        _record(m.start(), meth_raw, arg_expr, lib)

    if language in ("java", "kotlin"):
        _collect_lang_client_calls(rel_path, extract_jvm_client_calls(text, language), seen, calls)

    return calls
