"""Trích xuất route HTTP server (Vapor) và lời gọi HTTP client (URLSession, Alamofire) cho Swift."""
from __future__ import annotations

import re
from dataclasses import dataclass

from nexgraph_engine.indexing.routes.canonical import CANON_METHODS, canonicalize_route, join_route_prefix
from nexgraph_engine.indexing.routes.ts_source import CallSite, SourceView, analyze_source, find_calls, strip_comments

_VAPOR_VERBS = frozenset({"get", "post", "put", "patch", "delete", "head", "options"})
_VAPOR_HINT_RE = re.compile(r"\b(?:Vapor|RoutesBuilder|RouteCollection|Application)\b|\.grouped?\s*\(|\buse\s*:")

_TYPE_DECL_RE = re.compile(
    r"\b(?:public\s+|internal\s+|private\s+|fileprivate\s+|open\s+|final\s+)*"
    r"(?:struct|class|actor|extension)\s+([A-Z][A-Za-z0-9_]*)\b"
)
_VAR_INSTANCE_RE = re.compile(
    r"\b(?:let|var)\s+([a-z_][A-Za-z0-9_]*)\s*(?::\s*([A-Z][A-Za-z0-9_]*))?\s*=\s*([A-Z][A-Za-z0-9_]*)\s*\("
)
_GROUP_ASSIGN_RE = re.compile(
    r"\b(?:let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*(?:grouped|group)\s*\("
)
_GROUP_CALL_RE = re.compile(
    r"\b([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*(grouped|group)\s*\("
)
_INLINE_GROUP_ROUTE_RE = re.compile(
    r"\b([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*(?:grouped|group)\s*\(([^)\n]{0,200})\)\s*\.\s*"
    r"(get|post|put|patch|delete|head|options)\b"
)
_ROUTE_CALL_RE = re.compile(
    r"\b([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*(get|post|put|patch|delete|head|options|on)\b"
)
_CLOSURE_PARAM_RE = re.compile(r"^\s*\{\s*([A-Za-z_][A-Za-z0-9_]*)\s+in\b")
_STR_LIT_RE = re.compile(r'^"([^"\n]*)"$')
_PATH_COMP_CONST_RE = re.compile(r'^\.constant\s*\(\s*"([^"\n]*)"\s*\)$')
_PATH_COMP_PARAM_RE = re.compile(r'^\.parameter\s*\(\s*"([^"\n]*)"\s*\)$')
_USE_HANDLER_RE = re.compile(r"^(?:use\s*:\s*)([A-Za-z_][A-Za-z0-9_.]*)$")
_HTTP_METHOD_ENUM_RE = re.compile(r"^\.?(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b", re.IGNORECASE)

# Swift client HTTP patterns
_SWIFT_CONST_STR_RE = re.compile(
    r'''^[ \t]*(?:public[ \t]+|private[ \t]+|internal[ \t]+|fileprivate[ \t]+)?(?:static[ \t]+)?(?:let|var)[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]*(?::[ \t]*String\??)?[ \t]*=[ \t]*"([^"\n]+)"''',
    re.MULTILINE,
)
_URL_VAR_RE = re.compile(
    r"""\b(?:let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*URL\s*\(\s*string\s*:\s*"([^"\n]+)"\s*\)"""
)
_URLREQ_VAR_RE = re.compile(
    r"""\b(?:let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*URLRequest\s*\("""
)
_URLREQ_METHOD_RE = re.compile(
    r"""\b([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*httpMethod\s*=\s*"([A-Za-z]+)" """.rstrip()
)
_URL_INIT_STR_RE = re.compile(r"""URL\s*\(\s*string\s*:\s*"([^"\n]+)"\s*\)!?""")
_URLSESSION_CALL_RE = re.compile(
    r"""\bURLSession\s*(?:\.\s*shared)?\s*\.\s*(data|dataTask|upload|download)\s*\("""
)
_AF_REQUEST_RE = re.compile(
    r"""\b(?:AF|Session\.default)\s*\.\s*request\s*\("""
)
_AF_METHOD_ARG_RE = re.compile(r"""\bmethod\s*:\s*\.(get|post|put|patch|delete|head|options)\b""", re.IGNORECASE)
_SWIFT_INTERP_RE = re.compile(r"\\\(([^)\n]+)\)")


@dataclass(frozen=True)
class SwiftRouteMatch:
    line: int
    method: str
    canon_path: str
    route_key: str
    handler_owner: str | None
    handler_name: str | None
    framework: str
    middlewares: tuple[str, ...] = ()


@dataclass(frozen=True)
class SwiftClientCallMatch:
    line: int
    method: str
    canon_path: str
    route_key: str
    raw_url: str
    library: str


def _extract_paren_args(text: str, open_idx: int, limit: int = 800) -> tuple[list[str], int]:
    """Đọc các đối số top-level từ `(` tại `open_idx`; trả `(args, close_idx)`."""
    args: list[str] = []
    buf: list[str] = []
    depth = 0
    in_dq = False
    escaped = False
    end = min(len(text), open_idx + limit)
    i = open_idx
    while i < end:
        ch = text[i]
        if in_dq:
            buf.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_dq = False
            i += 1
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


def _parse_path_segment(arg: str) -> str | None:
    raw = arg.strip()
    m = _STR_LIT_RE.match(raw)
    if m:
        return m.group(1)
    mc = _PATH_COMP_CONST_RE.match(raw)
    if mc:
        return mc.group(1)
    mp = _PATH_COMP_PARAM_RE.match(raw)
    if mp:
        return f":{mp.group(1)}"
    if raw in (".anything", ".catchall"):
        return "*"
    return None


def _extract_group_subpath(args: list[str]) -> str:
    segs: list[str] = []
    for arg in args:
        seg = _parse_path_segment(arg)
        if seg is not None:
            cleaned = seg.strip("/")
            if cleaned:
                segs.append(cleaned)
    return "/".join(segs)


def _parse_vapor_handler(
    args: list[str],
    current_type: str | None,
    var_types: dict[str, str],
) -> tuple[str | None, str | None]:
    for arg in args:
        m = _USE_HANDLER_RE.match(arg.strip())
        if not m:
            continue
        expr = m.group(1)
        if "." in expr:
            owner_raw, hname = expr.rsplit(".", 1)
            owner_raw = owner_raw.rsplit(".", 1)[-1]
            if owner_raw == "self":
                return current_type, hname
            owner = var_types.get(owner_raw, owner_raw)
            return owner, hname
        return current_type, expr
    return None, None


def _active_prefix(
    recv: str,
    group_vars: list[tuple[int, str, str]],
    closure_scopes: list[tuple[int, str | None, str]],
) -> str:
    for _, vname, pref in reversed(group_vars):
        if vname == recv:
            return pref
    for _, pname, pref in reversed(closure_scopes):
        if pname == recv:
            return pref
    return closure_scopes[-1][2] if closure_scopes else ""


def _record_swift_route(
    out: list[SwiftRouteMatch],
    seen: set[tuple[int, str]],
    lineno: int,
    method: str,
    full_path: str,
    owner: str | None,
    handler: str | None,
) -> None:
    canon = canonicalize_route(method, full_path)
    if canon is None:
        return
    key = (lineno, canon.key)
    if key in seen:
        return
    seen.add(key)
    out.append(SwiftRouteMatch(lineno, canon.method, canon.path, canon.key, owner, handler, "vapor"))


_VAPOR_ROUTE_METHODS = frozenset({"get", "post", "put", "patch", "delete", "head", "options", "on"})
_SWIFT_IDENT_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")


def _vapor_route_calls(
    line: str, base_off: int, clean: str, ast_calls: list[CallSite] | None
) -> list[tuple[int, str, str, list[str], bool]]:
    """(cột tên method, receiver, method, đối số, có closure theo sau) — từ AST; regex là đường lui khi thiếu grammar."""
    if ast_calls is not None:
        return [
            (c.name_start - base_off, c.receiver, c.name.lower(), list(c.args), c.has_block)
            for c in ast_calls
            if c.receiver and _SWIFT_IDENT_RE.fullmatch(c.receiver) and (c.args_open >= 0 or c.has_block)
        ]
    found: list[tuple[int, str, str, list[str], bool]] = []
    for mr in _ROUTE_CALL_RE.finditer(line):
        after_op = base_off + mr.end()
        while after_op < len(clean) and clean[after_op] in " \t":
            after_op += 1
        if after_op < len(clean) and clean[after_op] == "(":
            route_args, close_p = _extract_paren_args(clean, after_op)
            trailing = close_p != -1 and clean[close_p + 1 :].lstrip(" \t").startswith("{")
            found.append((mr.start(2), mr.group(1), mr.group(2).lower(), route_args, trailing))
        elif after_op < len(clean) and clean[after_op] == "{":
            found.append((mr.start(2), mr.group(1), mr.group(2).lower(), [], True))
    return found


def _scan_vapor_route_line(
    line: str,
    lineno: int,
    base_off: int,
    clean: str,
    cur_type: str | None,
    has_vapor_import: bool,
    var_types: dict[str, str],
    brace_depth: int,
    group_vars: list[tuple[int, str, str]],
    closure_scopes: list[tuple[int, str | None, str]],
    out: list[SwiftRouteMatch],
    seen: set[tuple[int, str]],
    ast_calls: list[CallSite] | None = None,
) -> None:
    for mg in _GROUP_ASSIGN_RE.finditer(line):
        vname, recv = mg.group(1), mg.group(2)
        args, _ = _extract_paren_args(clean, base_off + mg.end() - 1)
        sub_pref = _extract_group_subpath(args)
        parent_pref = _active_prefix(recv, group_vars, closure_scopes)
        group_vars.append((brace_depth, vname, join_route_prefix(parent_pref, sub_pref)))

    handled_cols: set[int] = set()

    for mi in _INLINE_GROUP_ROUTE_RE.finditer(line):
        recv, grp_args_raw, op = mi.group(1), mi.group(2), mi.group(3)
        grp_args = [a.strip() for a in grp_args_raw.split(",") if a.strip()]
        base_pref = join_route_prefix(_active_prefix(recv, group_vars, closure_scopes), _extract_group_subpath(grp_args))
        after_op = base_off + mi.end()
        while after_op < len(clean) and clean[after_op] in " \t":
            after_op += 1
        if after_op < len(clean) and clean[after_op] == "(":
            args, _ = _extract_paren_args(clean, after_op)
            owner, handler = _parse_vapor_handler(args, cur_type, var_types)
            _record_swift_route(out, seen, lineno, op.upper(), join_route_prefix(base_pref, _extract_group_subpath(args)), owner, handler)
        elif after_op < len(clean) and clean[after_op] == "{":
            _record_swift_route(out, seen, lineno, op.upper(), base_pref, None, None)
        handled_cols.add(mi.end() - len(op))

    for name_col, recv, op, route_args, has_trailing_closure in _vapor_route_calls(line, base_off, clean, ast_calls):
        if name_col in handled_cols:
            continue
        if recv in ("AF", "URLSession", "Session", "client", "httpClient", "apiClient"):
            continue
        known_recv = (
            recv in ("app", "routes", "router")
            or any(v == recv for _, v, _ in group_vars)
            or any(p == recv for _, p, _ in closure_scopes)
        )

        if op == "on":
            mm = _HTTP_METHOD_ENUM_RE.match(route_args[0].strip()) if route_args else None
            if not mm or mm.group(1).upper() not in CANON_METHODS:
                continue
            method, path_args = mm.group(1).upper(), route_args[1:]
        elif op in _VAPOR_VERBS:
            method, path_args = op.upper(), route_args
        else:
            continue

        has_use = any("use:" in a for a in route_args)
        if not has_vapor_import and not known_recv and not has_use:
            continue
        if any((seg := _parse_path_segment(a)) is not None and seg.startswith(("http://", "https://")) for a in path_args):
            continue
        if not has_use and not has_trailing_closure:
            continue  # route Vapor luôn có handler (`use:` hoặc closure); `req.parameters.get("id")` thì không
        sub_path = _extract_group_subpath(path_args)
        full_path = join_route_prefix(_active_prefix(recv, group_vars, closure_scopes), sub_path)
        owner, handler = _parse_vapor_handler(route_args, cur_type, var_types)
        _record_swift_route(out, seen, lineno, method, full_path, owner, handler)


# Bảng route khai báo tĩnh: `.init(method: .post, paths: ["users", ":id"], closure: users.create, middlewares: [auth])`
# (biến thể `APICollection`/`Route(...)` truyền vào hàm đăng ký `routing(collections:)`).
_ROUTE_TABLE_ENTRY_RE = re.compile(
    r"\bmethod\s*:\s*\.?(get|post|put|patch|delete|head|options|GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s*,\s*"
    r"(?:paths?|path)\s*:\s*\[([^\]]*)\]\s*,\s*(?:closure|use|handler|action)\s*:\s*([A-Za-z_][A-Za-z0-9_.]*)"
    r"(?:\s*,\s*middlewares?\s*:\s*\[([^\]]*)\])?"
)
_TABLE_PATH_ITEM_RE = re.compile(r'"([^"\n]*)"')


def _extract_swift_route_table(view: SourceView, var_types: dict[str, str]) -> list[SwiftRouteMatch]:
    clean = view.clean
    out: list[SwiftRouteMatch] = []
    for m in _ROUTE_TABLE_ENTRY_RE.finditer(clean):
        if view.in_string(m.start()):
            continue
        segments = _TABLE_PATH_ITEM_RE.findall(m.group(2))
        if not segments:
            continue
        canon = canonicalize_route(m.group(1).upper(), "/" + "/".join(s.strip("/") for s in segments))
        if canon is None:
            continue
        handler_expr = m.group(3)
        owner, hname = (handler_expr.rsplit(".", 1) if "." in handler_expr else (None, handler_expr))
        owner_type = var_types.get(owner, owner) if owner else None
        mws = tuple(
            var_types.get(name, name)
            for name in re.findall(r"[A-Za-z_][A-Za-z0-9_]*", m.group(4) or "")
        )
        line = clean.count("\n", 0, m.start()) + 1
        out.append(SwiftRouteMatch(line, canon.method, canon.path, canon.key, owner_type, hname, "vapor", mws))
    return out


def extract_swift_server_routes(rel_path: str, text: str) -> list[SwiftRouteMatch]:
    """Trích các route Vapor HTTP server từ tệp `.swift`."""
    del rel_path
    view = analyze_source(text, "swift")
    clean = view.clean
    table_routes: list[SwiftRouteMatch] = []
    if "method" in clean and ("paths" in clean or "path:" in clean):
        table_routes = _extract_swift_route_table(
            view, {vm.group(1): (vm.group(2) or vm.group(3)) for vm in _VAR_INSTANCE_RE.finditer(clean)}
        )
    if not _VAPOR_HINT_RE.search(clean):
        return table_routes
    builder_routes = _extract_vapor_builder_routes(clean)
    table_keys = {(r.line, r.route_key) for r in table_routes}
    return table_routes + [r for r in builder_routes if (r.line, r.route_key) not in table_keys]


def _extract_vapor_builder_routes(clean: str) -> list[SwiftRouteMatch]:
    """Route khai báo qua API builder của Vapor (`app.get`, `routes.grouped(...)`, `RouteCollection`)."""

    has_vapor_import = "Vapor" in clean or "RoutesBuilder" in clean or "RouteCollection" in clean or "Application" in clean
    lines = clean.splitlines()
    line_offsets: list[int] = []
    pos = 0
    for ln in clean.splitlines(keepends=True):
        line_offsets.append(pos)
        pos += len(ln)

    var_types = {vm.group(1): (vm.group(2) or vm.group(3)) for vm in _VAR_INSTANCE_RE.finditer(clean)}
    found = find_calls(clean, "swift", _VAPOR_ROUTE_METHODS)
    calls_by_line: dict[int, list[CallSite]] | None = None
    if found is not None:
        calls_by_line = {}
        for call in found:
            calls_by_line.setdefault(clean.count("\n", 0, call.name_start) + 1, []).append(call)
    out: list[SwiftRouteMatch] = []
    seen: set[tuple[int, str]] = set()
    type_stack: list[tuple[int, str]] = []
    group_vars: list[tuple[int, str, str]] = []
    closure_scopes: list[tuple[int, str | None, str]] = []
    brace_depth = 0
    pending_type: str | None = None

    for idx, line in enumerate(lines):
        base_off = line_offsets[idx]
        m_type = _TYPE_DECL_RE.search(line)
        if m_type:
            pending_type = m_type.group(1)
        if brace_depth == 0 and re.match(r"^\s*(?:public\s+|internal\s+|private\s+)?func\b", line):
            group_vars = [g for g in group_vars if g[0] == 0]

        _scan_vapor_route_line(
            line,
            idx + 1,
            base_off,
            clean,
            type_stack[-1][1] if type_stack else None,
            has_vapor_import,
            var_types,
            brace_depth,
            group_vars,
            closure_scopes,
            out,
            seen,
            None if calls_by_line is None else calls_by_line.get(idx + 1, []),
        )

        opens, closes = line.count("{"), line.count("}")
        if pending_type is not None and opens > 0:
            type_stack.append((brace_depth + opens, pending_type))
            pending_type = None

        for mgc in _GROUP_CALL_RE.finditer(line):
            args, close_p = _extract_paren_args(clean, base_off + mgc.end() - 1)
            if close_p == -1:
                continue
            tail = clean[close_p + 1 :]
            if tail.lstrip(" \t").startswith("{") and opens > closes:
                m_param = _CLOSURE_PARAM_RE.match(tail)
                base_pref = _active_prefix(mgc.group(1), group_vars, closure_scopes)
                new_depth = max(0, brace_depth + opens - closes)
                closure_scopes.append(
                    (new_depth, m_param.group(1) if m_param else None, join_route_prefix(base_pref, _extract_group_subpath(args)))
                )

        brace_depth = max(0, brace_depth + opens - closes)
        while type_stack and brace_depth < type_stack[-1][0]:
            type_stack.pop()
        while closure_scopes and brace_depth < closure_scopes[-1][0]:
            closure_scopes.pop()
        group_vars = [g for g in group_vars if g[0] <= brace_depth]

    return out


def _fold_swift_string(raw: str, consts: dict[str, str]) -> str:
    def _sub(m: re.Match[str]) -> str:
        ident = m.group(1).strip()
        if ident in consts:
            return consts[ident]
        return "{}"

    return _SWIFT_INTERP_RE.sub(_sub, raw)


def _resolve_swift_url_expr(
    expr: str,
    consts: dict[str, str],
    url_vars: dict[str, str],
) -> str | None:
    raw = expr.strip().rstrip("!").strip()
    m_lit = _STR_LIT_RE.match(raw)
    if m_lit:
        return _fold_swift_string(m_lit.group(1), consts)
    m_url = _URL_INIT_STR_RE.match(raw)
    if m_url:
        return _fold_swift_string(m_url.group(1), consts)
    if raw in url_vars:
        return _fold_swift_string(url_vars[raw], consts)
    if raw in consts:
        return _fold_swift_string(consts[raw], consts)
    return None


def extract_swift_client_calls(rel_path: str, text: str) -> list[SwiftClientCallMatch]:
    """Trích lời gọi HTTP client (`URLSession`, `Alamofire` `AF.request`) từ mã Swift."""
    del rel_path
    clean = strip_comments(text, "swift")
    if "URLSession" not in clean and "AF." not in clean and "Session.default" not in clean:
        return []

    consts: dict[str, str] = {m.group(1): m.group(2) for m in _SWIFT_CONST_STR_RE.finditer(clean)}
    url_vars: dict[str, str] = {m.group(1): m.group(2) for m in _URL_VAR_RE.finditer(clean)}
    req_methods: dict[str, str] = {m.group(1): m.group(2).upper() for m in _URLREQ_METHOD_RE.finditer(clean)}
    req_urls: dict[str, str] = {}
    for m in _URLREQ_VAR_RE.finditer(clean):
        args, _ = _extract_paren_args(clean, m.end() - 1)
        for arg in args:
            if arg.startswith("url:") or arg.startswith("url :"):
                url_expr = arg.split(":", 1)[1].strip()
                resolved = _resolve_swift_url_expr(url_expr, consts, url_vars)
                if resolved:
                    req_urls[m.group(1)] = resolved
                break

    out: list[SwiftClientCallMatch] = []
    seen: set[tuple[int, str]] = set()

    def _record(offset: int, method: str, raw_url: str, library: str) -> None:
        canon = canonicalize_route(method, raw_url)
        if canon is None:
            return
        line = clean.count("\n", 0, offset) + 1
        key = (line, canon.key)
        if key not in seen:
            seen.add(key)
            out.append(SwiftClientCallMatch(line, canon.method, canon.path, canon.key, raw_url, library))

    for m in _URLSESSION_CALL_RE.finditer(clean):
        op = m.group(1)
        args, _ = _extract_paren_args(clean, m.end() - 1)
        if not args:
            continue
        first = args[0].strip()
        if ":" in first and not first.startswith('"'):
            label, val = (p.strip() for p in first.split(":", 1))
        else:
            label, val = "", first

        if label == "for" or (label == "with" and val.rstrip("!") in req_urls):
            req_var = val.rstrip("!")
            raw_url = req_urls.get(req_var)
            if raw_url:
                method = req_methods.get(req_var, "GET")
                _record(m.start(), method, raw_url, "urlsession")
            continue

        raw_url = _resolve_swift_url_expr(val, consts, url_vars)
        if raw_url:
            method = "POST" if op == "upload" else "GET"
            _record(m.start(), method, raw_url, "urlsession")

    for m in _AF_REQUEST_RE.finditer(clean):
        args, _ = _extract_paren_args(clean, m.end() - 1)
        if not args:
            continue
        raw_url = _resolve_swift_url_expr(args[0], consts, url_vars)
        if not raw_url:
            continue
        tail = ", ".join(args[1:])
        m_meth = _AF_METHOD_ARG_RE.search(tail)
        method = m_meth.group(1).upper() if m_meth else "GET"
        _record(m.start(), method, raw_url, "alamofire")

    return out
