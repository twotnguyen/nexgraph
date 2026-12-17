"""Trích xuất route HTTP server (Axum, Actix-web) và lời gọi HTTP client (`reqwest`) cho Rust."""
from __future__ import annotations

import re
from dataclasses import dataclass

from nexgraph_engine.indexing.routes.canonical import CANON_METHODS, canonicalize_route, join_route_prefix

_RUST_CONST_STR_RE = re.compile(
    r"""^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const|static)\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*&?(?:static\s+)?str\s*=\s*(r#*"[^"]*"#*|"[^"\n]*")""",
    re.MULTILINE,
)
_RUST_LET_STR_RE = re.compile(
    r"""\blet\s+(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*&str)?\s*=\s*(r#*"[^"]*"#*|"[^"\n]*")\s*;"""
)

# --- Axum ---
_AXUM_HINT_RE = re.compile(r"\baxum\b|\bRouter\s*::\s*(?:new|default)\s*\(")
_AXUM_VERB_RE = re.compile(
    r"""(?:^|\.|::)\s*(get|post|put|patch|delete|head|options|any)\s*\("""
)
_ROUTER_INIT_RE = re.compile(r"\bRouter\s*::\s*(?:new|default)\s*\(\s*\)")
_FN_ROUTER_RE = re.compile(
    r"\b(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*->\s*[^{;\n]*\bRouter\b"
)
_LET_BINDING_RE = re.compile(
    r"\blet\s+(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=;{]+)?=\s*"
)

# --- Actix-web ---
_ACTIX_HINT_RE = re.compile(r"\bactix_web\b|\bweb\s*::\s*(?:scope|resource|get|post|put|patch|delete|head|options|route|to)\b|#\[(?:actix_web::)?(?:get|post|put|patch|delete|head|options|route)\s*\(")
_ACTIX_ATTR_RE = re.compile(
    r"""^\s*#\[(?:actix_web\s*::\s*)?(get|post|put|patch|delete|head|options|route)\s*\(([^\]]*)\)\s*\]"""
)
_ACTIX_METHOD_ATTR_RE = re.compile(r"""\bmethod\s*=\s*"([A-Za-z]+)" """)
_RUST_FN_DEF_RE = re.compile(
    r"""^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<|\()"""
)
_WEB_SCOPE_OR_RES_RE = re.compile(
    r"\b(?:actix_web\s*::\s*)?web\s*::\s*(scope|resource)\s*\("
)
_ACTIX_ROUTE_CALL_RE = re.compile(r"\.\s*route\s*\(")
_ACTIX_SERVICE_CALL_RE = re.compile(r"\.\s*service\s*\(")
_ACTIX_WEB_VERB_RE = re.compile(
    r"\bweb\s*::\s*(get|post|put|patch|delete|head|options|to)\s*\("
)
_ACTIX_WEB_METHOD_RE = re.compile(
    r"\bweb\s*::\s*method\s*\(\s*(?:(?:actix_web\s*::\s*http\s*::\s*|http\s*::\s*)?Method\s*::\s*)?([A-Za-z]+)\s*\)"
)
_ACTIX_TO_CALL_RE = re.compile(r"\.\s*to\s*\(\s*([A-Za-z_][A-Za-z0-9_:]*)\s*\)")

# --- Reqwest client ---
_REQWEST_FREE_GET_RE = re.compile(r"\breqwest\s*::\s*get\s*\(")
_REQWEST_CLIENT_METHOD_RE = re.compile(
    r"\b([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*(get|post|put|patch|delete|head|request)\s*\("
)
_RUST_METHOD_ENUM_RE = re.compile(r"^(?:reqwest\s*::\s*)?Method\s*::\s*([A-Z]+)$")
_FORMAT_MACRO_RE = re.compile(r"^(?:std\s*::\s*)?(format|concat)\s*!\s*\((.*)\)$", re.DOTALL)
_FORMAT_PLACEHOLDER_RE = re.compile(r"\{([A-Za-z0-9_:?#.+-]*)\}")
_RUST_IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_RUST_PATH_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_:]*$")


@dataclass(frozen=True)
class RustRouteMatch:
    line: int
    method: str
    canon_path: str
    route_key: str
    handler_owner: str | None
    handler_name: str | None
    framework: str


@dataclass(frozen=True)
class RustClientCallMatch:
    line: int
    method: str
    canon_path: str
    route_key: str
    raw_url: str
    library: str


@dataclass(frozen=True)
class _RawRoute:
    line: int
    method: str
    path: str
    handler_owner: str | None
    handler_name: str | None
    framework: str


def _match_raw_string_start(text: str, idx: int, limit: int) -> tuple[int, int] | None:
    if text[idx] != "r" or (idx > 0 and (text[idx - 1].isalnum() or text[idx - 1] == "_")):
        return None
    j = idx + 1
    while j < limit and text[j] == "#":
        j += 1
    if j < limit and text[j] == '"':
        return j - (idx + 1), j + 1
    return None


def _advance_raw_string(text: str, idx: int, hashes: int, limit: int) -> int | None:
    if text[idx] != '"':
        return None
    k = idx + 1
    matched = 0
    while k < limit and text[k] == "#" and matched < hashes:
        matched += 1
        k += 1
    return k if matched == hashes else None


def _strip_rust_comments_preserve_lines(text: str) -> str:
    """Xoá chú thích `//` và `/* ... */` (hỗ trợ comment lồng của Rust) ngoài chuỗi, giữ nguyên số dòng."""
    out: list[str] = []
    i, n = 0, len(text)
    in_dq = False
    escaped = False
    raw_hashes: int | None = None
    block_depth = 0
    while i < n:
        ch = text[i]
        if block_depth > 0:
            if text.startswith("/*", i):
                out.append("  ")
                block_depth += 1
                i += 2
            elif text.startswith("*/", i):
                out.append("  ")
                block_depth -= 1
                i += 2
            else:
                out.append("\n" if ch == "\n" else " ")
                i += 1
            continue
        if raw_hashes is not None:
            end_raw = _advance_raw_string(text, i, raw_hashes, n)
            if end_raw is not None:
                out.append(text[i:end_raw])
                raw_hashes = None
                i = end_raw
                continue
            out.append(ch)
            i += 1
            continue
        if in_dq:
            out.append(ch)
            escaped = (not escaped) and ch == "\\"
            if not escaped and ch == '"':
                in_dq = False
            i += 1
            continue
        if ch == "'" and i + 2 < n and (text[i + 2] == "'" or (text[i + 1] == "\\" and i + 3 < n and text[i + 3] == "'")):
            step = 4 if text[i + 1] == "\\" else 3
            out.append(text[i : i + step])
            i += step
            continue
        raw_start = _match_raw_string_start(text, i, n)
        if raw_start is not None:
            raw_hashes, next_i = raw_start
            out.append(text[i:next_i])
            i = next_i
            continue
        if ch == '"':
            in_dq = True
            out.append(ch)
            i += 1
        elif text.startswith("//", i):
            while i < n and text[i] != "\n":
                out.append(" ")
                i += 1
        elif text.startswith("/*", i):
            out.append("  ")
            block_depth = 1
            i += 2
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def _unquote_rust_str(raw: str) -> str | None:
    s = raw.strip()
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        return s[1:-1]
    if s.startswith("r"):
        j = 1
        while j < len(s) and s[j] == "#":
            j += 1
        hashes = j - 1
        if j < len(s) and s[j] == '"' and s.endswith('"' + "#" * hashes) and len(s) > j + hashes:
            return s[j + 1 : len(s) - 1 - hashes]
    return None


def _extract_paren_args(text: str, open_idx: int, limit: int = 4000) -> tuple[list[str], int]:
    """Đọc các đối số top-level từ `(` tại `open_idx`; trả `(args, close_idx)`."""
    if open_idx < 0 or open_idx >= len(text) or text[open_idx] != "(":
        return [], -1
    args: list[str] = []
    buf: list[str] = []
    depth = 0
    in_dq = False
    escaped = False
    raw_hashes: int | None = None
    end = min(len(text), open_idx + limit)
    i = open_idx
    while i < end:
        ch = text[i]
        if raw_hashes is not None:
            end_raw = _advance_raw_string(text, i, raw_hashes, end)
            if end_raw is not None:
                buf.append(text[i:end_raw])
                raw_hashes = None
                i = end_raw
                continue
            buf.append(ch)
            i += 1
            continue
        if in_dq:
            buf.append(ch)
            escaped = (not escaped) and ch == "\\"
            if not escaped and ch == '"':
                in_dq = False
            i += 1
            continue
        raw_start = _match_raw_string_start(text, i, end)
        if raw_start is not None:
            raw_hashes, next_i = raw_start
            buf.append(text[i:next_i])
            i = next_i
            continue
        if ch == '"':
            in_dq = True
            buf.append(ch)
        elif ch in "([{":
            if depth > 0:
                buf.append(ch)
            depth += 1
        elif ch in ")]}":
            depth -= 1
            if depth == 0:
                tail = "".join(buf).strip()
                if tail:
                    args.append(tail)
                return args, i
            buf.append(ch)
        elif ch == "," and depth == 1:
            args.append("".join(buf).strip())
            buf.clear()
        elif depth >= 1:
            buf.append(ch)
        i += 1
    return args, -1


def _find_matching_brace(text: str, open_idx: int) -> int:
    depth = 0
    i, n = open_idx, len(text)
    in_dq = False
    escaped = False
    raw_hashes: int | None = None
    while i < n:
        ch = text[i]
        if raw_hashes is not None:
            if ch == '"':
                hashes = 0
                j = i + 1
                while j < n and text[j] == "#" and hashes < raw_hashes:
                    hashes += 1
                    j += 1
                if hashes == raw_hashes:
                    raw_hashes = None
                    i = j
                    continue
            i += 1
            continue
        if in_dq:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_dq = False
        elif ch == "r" and (i == 0 or not (text[i - 1].isalnum() or text[i - 1] == "_")):
            j = i + 1
            while j < n and text[j] == "#":
                j += 1
            if j < n and text[j] == '"':
                raw_hashes = j - (i + 1)
                i = j + 1
                continue
        elif ch == '"':
            in_dq = True
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def _line_of(text: str, offset: int) -> int:
    return text.count("\n", 0, max(0, offset)) + 1


def _parse_rust_handler(expr: str) -> tuple[str | None, str | None]:
    raw = expr.strip()
    if not raw or raw.startswith(("|", "move ", "async ")):
        return None, None
    # Bỏ qua lời gọi builder bọc ngoài như `handler(...)` chỉ khi không phải đường dẫn hàm
    if _RUST_PATH_RE.match(raw):
        parts = raw.split("::")
        leaf = parts[-1]
        if len(parts) >= 2 and parts[-2][:1].isupper():
            return parts[-2], leaf
        return None, leaf
    return None, None


def _read_method_chain(clean: str, start_idx: int) -> tuple[list[tuple[str, int, list[str], int]], int]:
    """Đọc chuỗi `.method(args)...` bắt đầu tại `start_idx`; trả `(calls, end_idx)`."""
    calls: list[tuple[str, int, list[str], int]] = []
    pos = start_idx
    n = len(clean)
    while pos < n:
        while pos < n and clean[pos].isspace():
            pos += 1
        if pos >= n or clean[pos] != ".":
            break
        pos += 1
        while pos < n and clean[pos].isspace():
            pos += 1
        m_name = re.match(r"([A-Za-z_][A-Za-z0-9_]*)", clean[pos:])
        if not m_name:
            break
        mname = m_name.group(1)
        call_off = pos
        pos += m_name.end()
        # Hỗ trợ turbofish `.<T>(...)` hiếm gặp
        while pos < n and clean[pos].isspace():
            pos += 1
        if pos < n and clean[pos] == "(":
            args, close_p = _extract_paren_args(clean, pos)
            if close_p == -1:
                break
            calls.append((mname, call_off, args, pos))
            pos = close_p + 1
        else:
            break
    return calls, pos


def _parse_axum_method_router(expr: str, base_line: int) -> list[tuple[str, str | None, str | None]]:
    out: list[tuple[str, str | None, str | None]] = []
    for m in _AXUM_VERB_RE.finditer(expr):
        verb = m.group(1).upper()
        method = "ANY" if verb == "ANY" else verb
        open_p = m.end() - 1
        args, _ = _extract_paren_args(expr, open_p)
        owner, hname = _parse_rust_handler(args[0]) if args else (None, None)
        out.append((method, owner, hname))
    return out


def _collect_axum_routes_from_expr(
    clean: str,
    expr_start: int,
    var_routes: dict[str, list[_RawRoute]],
    fn_routes: dict[str, list[_RawRoute]],
    consumed_vars: set[str],
    consumed_fns: set[str],
    consumed_spans: list[tuple[int, int]],
) -> tuple[list[_RawRoute], int]:
    """Phân tích biểu thức chuỗi `Router::new()...`; trả `(routes, end_offset)`."""
    m_init = _ROUTER_INIT_RE.match(clean, expr_start)
    if not m_init:
        return [], expr_start
    calls, end_pos = _read_method_chain(clean, m_init.end())
    consumed_spans.append((m_init.start(), end_pos))
    routes: list[_RawRoute] = []

    for mname, call_off, args, open_p in calls:
        line = _line_of(clean, call_off)
        if mname == "route" and len(args) >= 2:
            sub = _unquote_rust_str(args[0])
            if sub is None:
                continue
            for method, owner, hname in _parse_axum_method_router(args[1], line):
                routes.append(_RawRoute(line, method, sub, owner, hname, "axum"))
        elif mname == "nest" and len(args) >= 2:
            prefix = _unquote_rust_str(args[0])
            if prefix is None:
                continue
            inner_expr = args[1].strip()
            inner_routes: list[_RawRoute] = []
            # Tìm vị trí thật của đối số thứ 2 trong `clean` để ghi nhận `consumed_spans` chính xác
            first_comma = clean.find(",", open_p + 1)
            if first_comma != -1 and _ROUTER_INIT_RE.search(inner_expr):
                rel_off = clean.find("Router", first_comma)
                if rel_off != -1 and rel_off < end_pos:
                    inner_routes, _ = _collect_axum_routes_from_expr(
                        clean, rel_off, var_routes, fn_routes, consumed_vars, consumed_fns, consumed_spans
                    )
            if not inner_routes:
                if _RUST_IDENT_RE.match(inner_expr) and inner_expr in var_routes:
                    consumed_vars.add(inner_expr)
                    inner_routes = var_routes[inner_expr]
                else:
                    m_call = re.fullmatch(r"([A-Za-z_][A-Za-z0-9_:]*)\s*\([^()]*\)", inner_expr)
                    if m_call:
                        fn_leaf = m_call.group(1).rsplit("::", 1)[-1]
                        if fn_leaf in fn_routes:
                            consumed_fns.add(fn_leaf)
                            inner_routes = fn_routes[fn_leaf]
            for r in inner_routes:
                routes.append(
                    _RawRoute(r.line, r.method, join_route_prefix(prefix, r.path), r.handler_owner, r.handler_name, "axum")
                )
    return routes, end_pos


def _inside_any_span(pos: int, spans: list[tuple[int, int]]) -> bool:
    return any(s <= pos < e for s, e in spans)


def _extract_axum_routes(clean: str) -> list[_RawRoute]:
    if not _AXUM_HINT_RE.search(clean):
        return []

    var_routes: dict[str, list[_RawRoute]] = {}
    fn_routes: dict[str, list[_RawRoute]] = {}
    consumed_vars: set[str] = set()
    consumed_fns: set[str] = set()
    consumed_spans: list[tuple[int, int]] = []

    # 1. Thu thập hàm trả về `Router` (theo thứ tự xuất hiện trước khi gộp `.nest`)
    fn_ranges: list[tuple[str, int, int]] = []
    for m_fn in _FN_ROUTER_RE.finditer(clean):
        brace_open = clean.find("{", m_fn.end() - 1)
        if brace_open == -1:
            continue
        brace_close = _find_matching_brace(clean, brace_open)
        if brace_close == -1:
            continue
        fn_ranges.append((m_fn.group(1), brace_open, brace_close))

    # Các binding `let v = Router::new()...`
    for m_let in _LET_BINDING_RE.finditer(clean):
        if _inside_any_span(m_let.start(), consumed_spans):
            continue
        pos = m_let.end()
        if _ROUTER_INIT_RE.match(clean, pos):
            routes, _ = _collect_axum_routes_from_expr(
                clean, pos, var_routes, fn_routes, consumed_vars, consumed_fns, consumed_spans
            )
            if routes:
                var_routes[m_let.group(1)] = routes

    # Thân các hàm `-> Router`
    for fn_name, b_start, b_end in fn_ranges:
        collected: list[_RawRoute] = []
        for m_init in _ROUTER_INIT_RE.finditer(clean, b_start, b_end):
            if _inside_any_span(m_init.start(), consumed_spans):
                continue
            routes, _ = _collect_axum_routes_from_expr(
                clean, m_init.start(), var_routes, fn_routes, consumed_vars, consumed_fns, consumed_spans
            )
            collected.extend(routes)
        if collected:
            fn_routes[fn_name] = collected

    out: list[_RawRoute] = []
    for vname, routes in var_routes.items():
        if vname not in consumed_vars:
            out.extend(routes)
    for fname, routes in fn_routes.items():
        if fname not in consumed_fns:
            out.extend(routes)
    for m_init in _ROUTER_INIT_RE.finditer(clean):
        if _inside_any_span(m_init.start(), consumed_spans):
            continue
        routes, _ = _collect_axum_routes_from_expr(
            clean, m_init.start(), var_routes, fn_routes, consumed_vars, consumed_fns, consumed_spans
        )
        out.extend(routes)
    return out


def _next_rust_fn(lines: list[str], start_idx: int) -> tuple[str | None, int]:
    for offset in range(1, min(10, len(lines) - start_idx)):
        raw = lines[start_idx + offset]
        stripped = raw.strip()
        if not stripped or stripped.startswith("#["):
            continue
        m = _RUST_FN_DEF_RE.match(raw)
        if m:
            return m.group(1), start_idx + offset + 1
        break
    return None, start_idx + 1


def _parse_actix_route_builder(expr: str) -> list[tuple[str, str | None, str | None]]:
    """Phân tích `web::get().to(handler)` hoặc `web::method(Method::PATCH).to(handler)`."""
    methods: list[str] = []
    for mv in _ACTIX_WEB_VERB_RE.finditer(expr):
        v = mv.group(1).upper()
        methods.append("ANY" if v == "TO" else v)
    for mm in _ACTIX_WEB_METHOD_RE.finditer(expr):
        cand = mm.group(1).upper()
        if cand in CANON_METHODS:
            methods.append(cand)
    if not methods:
        return []
    m_to = _ACTIX_TO_CALL_RE.search(expr)
    owner, hname = _parse_rust_handler(m_to.group(1)) if m_to else (None, None)
    return [(meth, owner, hname) for meth in methods]


def _extract_actix_builder_routes(
    clean: str,
    start_idx: int,
    prefix: str,
    attr_by_fn: dict[str, list[_RawRoute]],
    scoped_attr_fns: set[str],
    consumed_spans: list[tuple[int, int]],
    out: list[_RawRoute],
) -> None:
    """Phân tích đệ quy `web::scope(...)` / `web::resource(...)` / `.route(...)` / `.service(...)`."""
    m_head = _WEB_SCOPE_OR_RES_RE.match(clean, start_idx)
    if m_head:
        kind = m_head.group(1)
        open_p = m_head.end() - 1
        args, close_p = _extract_paren_args(clean, open_p)
        if close_p == -1:
            return
        sub = _unquote_rust_str(args[0]) if args else None
        cur_pref = join_route_prefix(prefix, sub) if sub is not None else prefix
        calls, end_pos = _read_method_chain(clean, close_p + 1)
        consumed_spans.append((m_head.start(), end_pos))

        for mname, call_off, c_args, c_open_p in calls:
            line = _line_of(clean, call_off)
            if mname == "route":
                if kind == "resource" and len(c_args) >= 1:
                    for meth, owner, hname in _parse_actix_route_builder(c_args[0]):
                        out.append(_RawRoute(line, meth, cur_pref, owner, hname, "actix"))
                elif len(c_args) >= 2:
                    r_sub = _unquote_rust_str(c_args[0])
                    if r_sub is not None:
                        full = join_route_prefix(cur_pref, r_sub)
                        for meth, owner, hname in _parse_actix_route_builder(c_args[1]):
                            out.append(_RawRoute(line, meth, full, owner, hname, "actix"))
            elif mname == "service" and c_args:
                arg0 = c_args[0].strip()
                if _WEB_SCOPE_OR_RES_RE.search(arg0):
                    rel_off = clean.find("web", c_open_p)
                    if rel_off != -1 and rel_off < end_pos:
                        _extract_actix_builder_routes(
                            clean, rel_off, cur_pref, attr_by_fn, scoped_attr_fns, consumed_spans, out
                        )
                elif _RUST_PATH_RE.match(arg0):
                    fn_leaf = arg0.rsplit("::", 1)[-1]
                    if fn_leaf in attr_by_fn and cur_pref not in ("", "/"):
                        scoped_attr_fns.add(fn_leaf)
                        for r in attr_by_fn[fn_leaf]:
                            out.append(
                                _RawRoute(r.line, r.method, join_route_prefix(cur_pref, r.path), r.handler_owner, r.handler_name, "actix")
                            )


def _extract_actix_routes(clean: str) -> list[_RawRoute]:
    if not _ACTIX_HINT_RE.search(clean):
        return []

    lines = clean.splitlines()
    attr_routes: list[_RawRoute] = []
    attr_by_fn: dict[str, list[_RawRoute]] = {}

    # 1. Macro thuộc tính `#[get("/users/{id}")]`
    for idx, line in enumerate(lines):
        m_attr = _ACTIX_ATTR_RE.match(line)
        if not m_attr:
            continue
        verb = m_attr.group(1).upper()
        arg_body = m_attr.group(2)
        m_path = re.search(r"""(r#*"[^"]*"#*|"[^"\n]*")""", arg_body)
        if not m_path:
            continue
        sub = _unquote_rust_str(m_path.group(1))
        if sub is None:
            continue
        if verb == "ROUTE":
            meths = [mm.upper() for mm in _ACTIX_METHOD_ATTR_RE.findall(arg_body) if mm.upper() in CANON_METHODS]
            if not meths:
                meths = ["ANY"]
        else:
            meths = [verb]
        hname, hline = _next_rust_fn(lines, idx)
        for meth in meths:
            raw = _RawRoute(hline, meth, sub, None, hname, "actix")
            attr_routes.append(raw)
            if hname:
                attr_by_fn.setdefault(hname, []).append(raw)

    # 2. `web::scope(...)` và `web::resource(...)`
    builder_routes: list[_RawRoute] = []
    scoped_attr_fns: set[str] = set()
    consumed_spans: list[tuple[int, int]] = []
    for m_sr in _WEB_SCOPE_OR_RES_RE.finditer(clean):
        if _inside_any_span(m_sr.start(), consumed_spans):
            continue
        _extract_actix_builder_routes(
            clean, m_sr.start(), "", attr_by_fn, scoped_attr_fns, consumed_spans, builder_routes
        )

    # 3. `.route("/path", web::get().to(handler))` ngoài scope/resource
    for mr in _ACTIX_ROUTE_CALL_RE.finditer(clean):
        if _inside_any_span(mr.start(), consumed_spans):
            continue
        args, _ = _extract_paren_args(clean, mr.end() - 1)
        if len(args) < 2:
            continue
        sub = _unquote_rust_str(args[0])
        if sub is None:
            continue
        rline = _line_of(clean, mr.start())
        for meth, owner, hname in _parse_actix_route_builder(args[1]):
            builder_routes.append(_RawRoute(rline, meth, sub, owner, hname, "actix"))

    out = [r for r in attr_routes if not (r.handler_name and r.handler_name in scoped_attr_fns)]
    out.extend(builder_routes)
    return out


def extract_rust_server_routes(rel_path: str, text: str) -> list[RustRouteMatch]:
    """Trích các route server Axum & Actix-web từ tệp `.rs`."""
    del rel_path
    clean = _strip_rust_comments_preserve_lines(text)
    raw_routes: list[_RawRoute] = []
    raw_routes.extend(_extract_axum_routes(clean))
    raw_routes.extend(_extract_actix_routes(clean))

    out: list[RustRouteMatch] = []
    seen: set[tuple[int, str]] = set()
    for r in raw_routes:
        canon = canonicalize_route(r.method, r.path)
        if canon is None:
            continue
        key = (r.line, canon.key)
        if key in seen:
            continue
        seen.add(key)
        out.append(RustRouteMatch(r.line, canon.method, canon.path, canon.key, r.handler_owner, r.handler_name, r.framework))
    return out


def _collect_rust_consts(clean: str) -> dict[str, str]:
    consts: dict[str, str] = {}
    for rx in (_RUST_CONST_STR_RE, _RUST_LET_STR_RE):
        for m in rx.finditer(clean):
            val = _unquote_rust_str(m.group(2))
            if val is not None:
                consts[m.group(1)] = val
    return consts


def _fold_rust_url_expr(expr: str, consts: dict[str, str]) -> str | None:
    raw = expr.strip()
    if not raw:
        return None
    lit = _unquote_rust_str(raw)
    if lit is not None:
        return lit
    if raw in consts:
        return consts[raw]
    m_fmt = _FORMAT_MACRO_RE.match(raw)
    if m_fmt:
        kind = m_fmt.group(1)
        open_p = raw.find("(")
        args, _ = _extract_paren_args(raw, open_p)
        if not args:
            return None
        if kind == "concat":
            parts: list[str] = []
            for a in args:
                al = _unquote_rust_str(a) or consts.get(a.strip())
                if al is None:
                    return None
                parts.append(al)
            return "".join(parts) or None
        fmt = _unquote_rust_str(args[0])
        if fmt is None:
            return None
        pos_args = iter(args[1:])

        def _sub(match: re.Match[str]) -> str:
            spec = match.group(1).split(":", 1)[0].strip()
            if spec and _RUST_IDENT_RE.match(spec) and spec in consts:
                return consts[spec]
            if not spec:
                nxt = next(pos_args, "").strip()
                if nxt in consts:
                    return consts[nxt]
                nlit = _unquote_rust_str(nxt)
                if nlit is not None:
                    return nlit
            return "{}"

        return _FORMAT_PLACEHOLDER_RE.sub(_sub, fmt)
    return None


def extract_rust_client_calls(rel_path: str, text: str) -> list[RustClientCallMatch]:
    """Trích lời gọi HTTP client (`reqwest`) từ mã Rust."""
    del rel_path
    clean = _strip_rust_comments_preserve_lines(text)
    if "reqwest" not in clean:
        return []

    consts = _collect_rust_consts(clean)
    out: list[RustClientCallMatch] = []
    seen: set[tuple[int, str]] = set()

    def _record(offset: int, method: str, url_expr: str) -> None:
        raw_url = _fold_rust_url_expr(url_expr, consts)
        if not raw_url:
            return
        canon = canonicalize_route(method, raw_url)
        if canon is None:
            return
        line = _line_of(clean, offset)
        key = (line, canon.key)
        if key not in seen:
            seen.add(key)
            out.append(RustClientCallMatch(line, canon.method, canon.path, canon.key, raw_url, "reqwest"))

    for m in _REQWEST_FREE_GET_RE.finditer(clean):
        args, _ = _extract_paren_args(clean, m.end() - 1)
        if args:
            _record(m.start(), "GET", args[0])

    for m in _REQWEST_CLIENT_METHOD_RE.finditer(clean):
        recv, op = m.group(1), m.group(2).lower()
        if recv == "web":
            continue
        args, _ = _extract_paren_args(clean, m.end() - 1)
        if not args:
            continue
        if op == "request":
            if len(args) < 2:
                continue
            mm = _RUST_METHOD_ENUM_RE.match(args[0].strip())
            if not mm or mm.group(1) not in CANON_METHODS:
                continue
            _record(m.start(), mm.group(1), args[1])
        else:
            _record(m.start(), op.upper(), args[0])

    return out
