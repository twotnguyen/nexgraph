"""Trích xuất route HTTP server cho PHP / Laravel (`routes/*.php`, controller & resource routes)."""
from __future__ import annotations

import re
from dataclasses import dataclass

from nexgraph_engine.indexing.routes.canonical import canonicalize_route, join_route_prefix
from nexgraph_engine.indexing.routes.ts_source import CallSite, find_calls, strip_comments

_HTTP_VERBS = frozenset({"get", "post", "put", "patch", "delete", "options", "any"})
_RESOURCE_VERBS = frozenset({"resource", "apiresource"})

_STR_LIT_RE = re.compile(r"""^(['"])(.*)\1$""", re.DOTALL)
_CLASS_CONST_RE = re.compile(r"^([A-Za-z_\\][A-Za-z0-9_\\]*)::class$")
_CTRL_ACTION_PAIR_RE = re.compile(
    r"""^\[\s*([A-Za-z_\\][A-Za-z0-9_\\]*)::class\s*,\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\2\s*\]$"""
)
_CTRL_AT_ACTION_RE = re.compile(
    r"""^(['"])([A-Za-z_\\][A-Za-z0-9_\\]*)@([A-Za-z_][A-Za-z0-9_]*)\1$"""
)
_GROUP_PREFIX_ATTR_RE = re.compile(r"""['"]prefix['"]\s*=>\s*(['"])([^'"]*)\1""")
_GROUP_CTRL_ATTR_RE = re.compile(r"""['"]controller['"]\s*=>\s*([A-Za-z_\\][A-Za-z0-9_\\]*)::class""")
_CHAIN_PREFIX_RE = re.compile(r"""(?:Route\s*::|->)\s*prefix\s*\(\s*(['"])([^'"]*)\1\s*\)""")
_CHAIN_CTRL_RE = re.compile(r"""(?:Route\s*::|->)\s*controller\s*\(\s*([A-Za-z_\\][A-Za-z0-9_\\]*)::class\s*\)""")
_ONLY_RE = re.compile(r"""->\s*only\s*\(\s*\[([^\]]*)\]\s*\)""")
_EXCEPT_RE = re.compile(r"""->\s*except\s*\(\s*\[([^\]]*)\]\s*\)""")

_RESOURCE_ACTIONS: tuple[tuple[str, str, str], ...] = (
    ("index", "GET", ""),
    ("create", "GET", "create"),
    ("store", "POST", ""),
    ("show", "GET", "{id}"),
    ("edit", "GET", "{id}/edit"),
    ("update", "PUT", "{id}"),
    ("update", "PATCH", "{id}"),
    ("destroy", "DELETE", "{id}"),
)
_API_RESOURCE_EXCLUDED = frozenset({"create", "edit"})


@dataclass(frozen=True)
class PhpRouteMatch:
    line: int
    method: str
    canon_path: str
    route_key: str
    handler_owner: str | None
    handler_name: str | None
    framework: str


@dataclass(frozen=True)
class _GroupScope:
    close_depth: int
    prefix: str
    controller: str | None


def _short_php_class(raw: str) -> str:
    return raw.strip().rsplit("\\", 1)[-1]


def _unquote(expr: str) -> str | None:
    m = _STR_LIT_RE.match(expr.strip())
    return m.group(2) if m else None


def _extract_paren_args(text: str, open_idx: int, limit: int = 1200) -> tuple[list[str], int]:
    """Đọc các đối số top-level từ `(` tại `open_idx`; trả `(args, close_idx)`."""
    args: list[str] = []
    buf: list[str] = []
    depth = 0
    in_quote: str | None = None
    escaped = False
    end = min(len(text), open_idx + limit)
    i = open_idx
    while i < end:
        ch = text[i]
        if in_quote is not None:
            buf.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == in_quote:
                in_quote = None
            i += 1
            continue
        if ch in ("'", '"'):
            in_quote = ch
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


def _parse_handler(expr: str, default_controller: str | None) -> tuple[str | None, str | None]:
    raw = expr.strip()
    m_pair = _CTRL_ACTION_PAIR_RE.match(raw)
    if m_pair:
        return _short_php_class(m_pair.group(1)), m_pair.group(3)
    m_at = _CTRL_AT_ACTION_RE.match(raw)
    if m_at:
        return _short_php_class(m_at.group(2)), m_at.group(3)
    m_cls = _CLASS_CONST_RE.match(raw)
    if m_cls:
        return _short_php_class(m_cls.group(1)), "__invoke"
    lit = _unquote(raw)
    if lit and default_controller and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", lit):
        return default_controller, lit
    return None, None


def _resource_path(prefix: str, raw_name: str) -> str:
    """Chuyển tên resource (`users` hoặc `photos.comments`) thành base path `/users` hoặc `/photos/{id}/comments`."""
    cleaned = raw_name.strip().strip("/")
    if not cleaned:
        return prefix or "/"
    segs = [s.strip() for s in cleaned.split(".") if s.strip()]
    if len(segs) == 1:
        return join_route_prefix(prefix, segs[0])
    parts: list[str] = []
    for idx, seg in enumerate(segs):
        parts.append(seg)
        if idx < len(segs) - 1:
            parts.append("{parent}")
    return join_route_prefix(prefix, "/".join(parts))


_PHP_CLASS_NAME_RE = re.compile(r"[A-Za-z_\\][A-Za-z0-9_\\]*")
_RESOURCE_OPTION_RE = re.compile(r"""['"](only|except)['"]\s*=>\s*\[([^\]]*)\]""")


def _options_as_chain(options_expr: str) -> str:
    """`['except' => ['create']]` → `->except(['create'])` để dùng chung bộ lọc action."""
    return "".join(f"->{m.group(1)}([{m.group(2)}])" for m in _RESOURCE_OPTION_RE.finditer(options_expr))


def _filter_resource_actions(tail: str, *, is_api: bool) -> list[tuple[str, str, str]]:
    actions = [a for a in _RESOURCE_ACTIONS if not (is_api and a[0] in _API_RESOURCE_EXCLUDED)]
    m_only = _ONLY_RE.search(tail)
    if m_only:
        allowed = set(re.findall(r"['\"]([A-Za-z_]+)['\"]", m_only.group(1)))
        actions = [a for a in actions if a[0] in allowed]
    m_exc = _EXCEPT_RE.search(tail)
    if m_exc:
        excluded = set(re.findall(r"['\"]([A-Za-z_]+)['\"]", m_exc.group(1)))
        actions = [a for a in actions if a[0] not in excluded]
    return actions


def _record_php_route(
    out: list[PhpRouteMatch],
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
    out.append(PhpRouteMatch(lineno, canon.method, canon.path, canon.key, owner, handler, "laravel"))


_GROUP_HEADER_RE = re.compile(r"\bRoute\s*::[\s\S]*?\bgroup\s*\(")


def _split_php_statements(clean: str) -> list[tuple[int, str, int, int]]:
    """Tách văn bản PHP đã bỏ comment theo ranh giới `;` / `{` / `}`, hỗ trợ `Route::...->group(function () { ... });`."""
    stmts: list[tuple[int, str, int, int]] = []
    depth = 0
    in_quote: str | None = None
    escaped = False
    paren_depth = 0
    group_paren_stack: list[tuple[int, int]] = []
    stmt_start = 0
    depth_at_start = 0
    i, n = 0, len(clean)
    while i < n:
        ch = clean[i]
        if in_quote is not None:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == in_quote:
                in_quote = None
            i += 1
            continue
        if ch in ("'", '"'):
            in_quote = ch
        elif ch == "(":
            paren_depth += 1
        elif ch == ")":
            paren_depth = max(0, paren_depth - 1)
        elif ch == "{":
            chunk = clean[stmt_start : i + 1]
            if paren_depth == 0:
                depth += 1
                stmts.append((stmt_start, chunk, depth_at_start, depth))
                stmt_start = i + 1
                depth_at_start = depth
            elif _GROUP_HEADER_RE.search(chunk):
                depth += 1
                group_paren_stack.append((depth, paren_depth))
                stmts.append((stmt_start, chunk, depth_at_start, depth))
                stmt_start = i + 1
                depth_at_start = depth
                paren_depth = 0
            else:
                depth += 1
        elif ch == "}":
            if group_paren_stack and depth == group_paren_stack[-1][0]:
                _, saved_paren = group_paren_stack.pop()
                chunk = clean[stmt_start : i + 1]
                depth = max(0, depth - 1)
                if chunk.strip():
                    stmts.append((stmt_start, chunk, depth_at_start, depth))
                stmt_start = i + 1
                depth_at_start = depth
                paren_depth = saved_paren
            elif paren_depth == 0:
                chunk = clean[stmt_start : i + 1]
                depth = max(0, depth - 1)
                if chunk.strip():
                    stmts.append((stmt_start, chunk, depth_at_start, depth))
                stmt_start = i + 1
                depth_at_start = depth
            else:
                depth = max(0, depth - 1)
        elif ch == ";" and paren_depth == 0:
            chunk = clean[stmt_start : i + 1]
            if chunk.strip():
                stmts.append((stmt_start, chunk, depth_at_start, depth))
            stmt_start = i + 1
            depth_at_start = depth
        i += 1
    if stmt_start < n and clean[stmt_start:].strip():
        stmts.append((stmt_start, clean[stmt_start:], depth_at_start, depth))
    return stmts


def _extract_group_delta(stmt: str, cur_prefix: str, cur_ctrl: str | None) -> tuple[str, str | None] | None:
    """Nếu câu lệnh mở một `Route::...->group(function () {` hoặc `Route::group([...], function () {`, trả `(new_prefix, new_ctrl)`."""
    if not stmt.rstrip().endswith("{"):
        return None
    if "Route" not in stmt or "group" not in stmt:
        return None
    prefix = cur_prefix
    ctrl = cur_ctrl
    for mp in _CHAIN_PREFIX_RE.finditer(stmt):
        prefix = join_route_prefix(prefix, mp.group(2))
    m_arr_pref = _GROUP_PREFIX_ATTR_RE.search(stmt)
    if m_arr_pref:
        prefix = join_route_prefix(prefix, m_arr_pref.group(2))
    for mc in _CHAIN_CTRL_RE.finditer(stmt):
        ctrl = _short_php_class(mc.group(1))
    m_arr_ctrl = _GROUP_CTRL_ATTR_RE.search(stmt)
    if m_arr_ctrl:
        ctrl = _short_php_class(m_arr_ctrl.group(1))
    return prefix, ctrl


_ROUTE_CALL_RE = re.compile(
    r"""(?:Route\s*::|->)\s*(get|post|put|patch|delete|options|any|match|view|resource|apiResource)\s*\(""",
    re.IGNORECASE,
)


_ROUTE_METHOD_NAMES = frozenset({
    "get", "post", "put", "patch", "delete", "options", "any", "match", "view", "resource", "apiResource",
    "GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "ANY", "Match", "View", "Resource", "apiresource",
})


def _route_calls_in_statement(
    stmt: str, stmt_off: int, ast_calls: list[CallSite] | None
) -> list[tuple[str, list[str], int, int]]:
    """(op, đối số, vị trí lời gọi, vị trí `)` đóng) — từ AST Tree-sitter; regex chỉ là đường lui."""
    if ast_calls is not None:
        stmt_end = stmt_off + len(stmt)
        return [
            (c.name.lower(), list(c.args), c.start - stmt_off, c.end - stmt_off - 1)
            for c in ast_calls
            if stmt_off <= c.start < stmt_end
            and c.receiver
            and ("Route" in c.receiver or c.receiver.startswith("$"))
        ]
    out: list[tuple[str, list[str], int, int]] = []
    for rm in _ROUTE_CALL_RE.finditer(stmt):
        args, close_idx = _extract_paren_args(stmt, rm.end() - 1)
        out.append((rm.group(1).lower(), args, rm.start(), close_idx))
    return out


def _process_route_statement(
    stmt: str,
    stmt_off: int,
    clean: str,
    base_prefix: str,
    base_ctrl: str | None,
    out: list[PhpRouteMatch],
    seen: set[tuple[int, str]],
    ast_calls: list[CallSite] | None = None,
) -> None:
    local_prefix = base_prefix
    for mp in _CHAIN_PREFIX_RE.finditer(stmt):
        local_prefix = join_route_prefix(local_prefix, mp.group(2))
    local_ctrl = base_ctrl
    for mc in _CHAIN_CTRL_RE.finditer(stmt):
        local_ctrl = _short_php_class(mc.group(1))

    for op, args, call_start, close_idx in _route_calls_in_statement(stmt, stmt_off, ast_calls):
        if not args or close_idx == -1:
            continue
        lineno = clean.count("\n", 0, stmt_off + call_start) + 1
        tail = stmt[close_idx + 1 :]

        if op in _HTTP_VERBS:
            sub = _unquote(args[0])
            if sub is None:
                continue
            owner, handler = _parse_handler(args[1], local_ctrl) if len(args) >= 2 else (None, None)
            method = "ANY" if op == "any" else op.upper()
            _record_php_route(out, seen, lineno, method, join_route_prefix(local_prefix, sub), owner, handler)
        elif op == "match" and len(args) >= 2:
            sub = _unquote(args[1])
            if sub is None:
                continue
            methods = re.findall(r"['\"]([A-Za-z]+)['\"]", args[0]) or ["ANY"]
            owner, handler = _parse_handler(args[2], local_ctrl) if len(args) >= 3 else (None, None)
            full_path = join_route_prefix(local_prefix, sub)
            for meth in methods:
                _record_php_route(out, seen, lineno, meth.upper(), full_path, owner, handler)
        elif op == "view":
            sub = _unquote(args[0])
            if sub is not None:
                _record_php_route(out, seen, lineno, "GET", join_route_prefix(local_prefix, sub), None, None)
        elif op in _RESOURCE_VERBS and len(args) >= 2:
            res_name = _unquote(args[0])
            owner, _ = _parse_handler(args[1], local_ctrl)
            if owner is None:
                # Laravel ≤ 7: tên controller là chuỗi (`'ArticleController'` / `'Api\\ArticleController'`).
                lit = _unquote(args[1])
                if lit and _PHP_CLASS_NAME_RE.fullmatch(lit):
                    owner = _short_php_class(lit)
            if res_name is None or owner is None:
                continue
            base = _resource_path(local_prefix, res_name)
            # Tuỳ chọn mảng ở tham số thứ 3 (`['only' => [...]]`) tương đương chuỗi `->only([...])`.
            options = _options_as_chain(args[2]) if len(args) >= 3 else ""
            for action, meth, suffix in _filter_resource_actions(options + tail, is_api=(op == "apiresource")):
                full = join_route_prefix(base, suffix) if suffix else base
                _record_php_route(out, seen, lineno, meth, full, owner, action)


def extract_php_server_routes(rel_path: str, text: str) -> list[PhpRouteMatch]:
    """Trích các route Laravel HTTP từ tệp `.php` (hỗ trợ prefix/controller group, resource & apiResource)."""
    if "Route" not in text:
        return []
    # Laravel nạp `routes/api.php` dưới prefix `api` (RouteServiceProvider / bootstrap/app.php mặc định).
    norm = rel_path.replace("\\", "/")
    file_prefix = "/api" if norm == "routes/api.php" or norm.endswith("/routes/api.php") else ""
    clean = strip_comments(text, "php")
    ast_calls = find_calls(clean, "php", _ROUTE_METHOD_NAMES)
    out: list[PhpRouteMatch] = []
    seen: set[tuple[int, str]] = set()
    scopes: list[_GroupScope] = []

    for stmt_off, stmt, _depth_before, depth_after in _split_php_statements(clean):
        cur_prefix = scopes[-1].prefix if scopes else file_prefix
        cur_ctrl = scopes[-1].controller if scopes else None

        grp = _extract_group_delta(stmt, cur_prefix, cur_ctrl)
        if grp is not None:
            scopes.append(_GroupScope(close_depth=depth_after, prefix=grp[0], controller=grp[1]))
            continue

        if "Route" in stmt:
            _process_route_statement(stmt, stmt_off, clean, cur_prefix, cur_ctrl, out, seen, ast_calls)

        while scopes and depth_after < scopes[-1].close_depth:
            scopes.pop()

    return out
