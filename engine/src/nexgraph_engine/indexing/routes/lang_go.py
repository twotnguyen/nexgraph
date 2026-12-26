"""Trích xuất route HTTP server (Gin, Echo, Chi, net/http Go 1.22) và HTTP client cho Go."""
from __future__ import annotations

import re
from dataclasses import dataclass

from nexgraph_engine.indexing.routes.canonical import CANON_METHODS, canonicalize_route, join_route_prefix
from nexgraph_engine.indexing.routes.ts_source import CallSite, count_braces_outside_strings, find_calls, strip_comments

_GIN_HINT_RE = re.compile(r'"github\.com/gin-gonic/gin(?:/[^"]*)?"|\*?\bgin\.(?:Engine|RouterGroup|Context)\b')
_ECHO_HINT_RE = re.compile(r'"github\.com/labstack/echo(?:/[^"]*)?"|\*?\becho\.(?:Echo|Group|Context)\b')
_CHI_HINT_RE = re.compile(r'"github\.com/go-chi/chi(?:/[^"]*)?"|\bchi\.(?:Router|NewRouter)\b')
_FIBER_HINT_RE = re.compile(r'"github\.com/gofiber/fiber(?:/[^"]*)?"|\*?\bfiber\.(?:App|Ctx|Router)\b')

_GO_CONST_SINGLE_RE = re.compile(
    r"""^[ \t]*(?:const|var)?[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t]*(?:string[ \t]*)?(?::=|=)[ \t]*(?:"([^"\n]*)"|`([^`]*)`)""",
    re.MULTILINE,
)
_GO_CONST_BLOCK_RE = re.compile(r"\b(?:const|var)\s*\(([^)]*)\)", re.DOTALL)
_GO_CONST_ITEM_RE = re.compile(
    r"""^[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t]*(?:string[ \t]*)?=[ \t]*(?:"([^"\n]*)"|`([^`]*)`)""",
    re.MULTILINE,
)

_GROUP_ASSIGN_RE = re.compile(
    r"""\b([A-Za-z_][A-Za-z0-9_]*)\s*:?=\s*([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*Group\s*\(\s*(?:"([^"\n]*)"|`([^`]*)`)"""
)
_CHI_ROUTE_RE = re.compile(
    r"""\b([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*Route\s*\(\s*(?:"([^"\n]*)"|`([^`]*)`)\s*,"""
)
_INLINE_GROUP_CALL_RE = re.compile(
    r"""\b([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*Group\s*\(\s*(?:"([^"\n]*)"|`([^`]*)`)[^)]*\)\s*\.\s*"""
    r"""(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|Any)\s*\("""
)
_CHI_WITH_CALL_RE = re.compile(
    r"""\b([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*With\s*\([^)]*\)\s*\.\s*"""
    r"""(Get|Post|Put|Patch|Delete|Head|Options)\s*\("""
)
_CHI_METHOD_RE = re.compile(
    r"""\b([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*(Method|MethodFunc)\s*\("""
)
_NETHTTP_HANDLE_RE = re.compile(
    r"""\b([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*(HandleFunc|Handle)\s*\("""
)
_ROUTER_METHOD_RE = re.compile(
    r"""\b([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*"""
    r"""(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|Any|All|Get|Post|Put|Patch|Delete|Head|Options)\s*\("""
)

_HTTP_CLIENT_CALL_RE = re.compile(
    r"""\bhttp\s*\.\s*(Get|Post|PostForm|Head|NewRequestWithContext|NewRequest)\s*\("""
)
_FMT_SPRINTF_RE = re.compile(r"""^fmt\s*\.\s*Sprintf\s*\((.*)\)$""", re.DOTALL)
_SPRINTF_VERB_RE = re.compile(r"%[-+# 0]*\d*(?:\.\d+)?[svdqxXfg]")
_IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_DOTTED_IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_.]*$")
_STR_LIT_RE = re.compile(r"""^(?:"([^"\n]*)"|`([^`]*)`)$""", re.DOTALL)

_GO_HTTP_METHODS = {
    "http.MethodGet": "GET",
    "http.MethodPost": "POST",
    "http.MethodPut": "PUT",
    "http.MethodPatch": "PATCH",
    "http.MethodDelete": "DELETE",
    "http.MethodHead": "HEAD",
    "http.MethodOptions": "OPTIONS",
}


@dataclass(frozen=True)
class GoRouteMatch:
    line: int
    method: str
    canon_path: str
    route_key: str
    handler_name: str | None
    framework: str
    middlewares: tuple[str, ...] = ()


# Prefix giữ chỗ cho tham số router của hàm đăng ký (`func XRegister(r *gin.RouterGroup)`).
_PARAM_MARK = "__nx_router_param__"
_PARAM_PREFIX = "/" + _PARAM_MARK

_FUNC_DECL_RE = re.compile(r"^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])?\s*\(([^)]*)\)")
_ROUTER_PARAM_RE = re.compile(
    r"\b([A-Za-z_][A-Za-z0-9_]*)\s+(?:\*\s*gin\s*\.\s*(?:RouterGroup|Engine)|gin\s*\.\s*IRouter(?:s)?|"
    r"\*\s*echo\s*\.\s*(?:Group|Echo)|chi\s*\.\s*Router|\*\s*chi\s*\.\s*Mux|\*\s*mux\s*\.\s*Router|"
    r"\*\s*fiber\s*\.\s*App|fiber\s*\.\s*Router)\b"
)
_ENGINE_ASSIGN_RE = re.compile(
    r"\b([A-Za-z_][A-Za-z0-9_]*)\s*:?=\s*(?:gin\s*\.\s*(?:Default|New)|echo\s*\.\s*New|chi\s*\.\s*NewRouter|mux\s*\.\s*NewRouter|fiber\s*\.\s*New)\s*\("
)
_USE_CALL_RE = re.compile(r"\b([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*Use\s*\(")
_MW_NAME_RE = re.compile(r"^\s*&?([A-Za-z_][A-Za-z0-9_.]*)")
_PACKAGE_RE = re.compile(r"^[ \t]*package[ \t]+([A-Za-z_][A-Za-z0-9_]*)", re.MULTILINE)
_REGISTER_CALL_RE = re.compile(
    r"(?<![\w.])(?:([a-z_][A-Za-z0-9_]*)\s*\.\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)"
    r"(?:\s*\.\s*Group\s*\(\s*(?:\"([^\"\n]*)\"|`([^`]*)`)[^()]*\))?\s*\)"
)
_NOT_REGISTER_CALLEES = frozenset({
    "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "Any", "Get", "Post", "Put", "Patch", "Delete",
    "Group", "Use", "Route", "Mount", "Handle", "HandleFunc", "With", "Run", "ListenAndServe", "Static", "len",
    "append", "make", "new", "panic", "print", "println",
})


@dataclass(frozen=True)
class GoDeferredRoute:
    """Route khai báo qua tham số router của một hàm; prefix thật chỉ biết khi gặp nơi gọi hàm đó."""

    func: str
    line: int
    method: str
    sub_path: str
    handler_name: str | None
    framework: str
    middlewares: tuple[str, ...] = ()


@dataclass(frozen=True)
class GoRegisterCall:
    """Lời gọi `pkg.Fn(group.Group("/x"))`; `prefix` bắt đầu bằng `_PARAM_PREFIX` khi tương đối với tham số router của `caller`."""

    caller: str | None
    prefix: str
    qualifier: str | None
    callee: str
    middlewares: tuple[str, ...] = ()


@dataclass
class GoFileScan:
    package: str
    routes: list[GoRouteMatch]
    deferred: list[GoDeferredRoute]
    calls: list[GoRegisterCall]


@dataclass(frozen=True)
class GoClientCallMatch:
    line: int
    method: str
    canon_path: str
    route_key: str
    raw_url: str
    library: str


def _detect_go_web_framework(clean_text: str) -> str:
    if _GIN_HINT_RE.search(clean_text):
        return "gin"
    if _ECHO_HINT_RE.search(clean_text):
        return "echo"
    if _FIBER_HINT_RE.search(clean_text):
        return "fiber"
    if _CHI_HINT_RE.search(clean_text):
        return "chi"
    return "go_http"


def _unquote_go_string(expr: str, consts: dict[str, str] | None = None) -> str | None:
    raw = expr.strip()
    m = _STR_LIT_RE.match(raw)
    if m:
        return m.group(1) if m.group(1) is not None else m.group(2)
    if consts and raw in consts:
        return consts[raw]
    return None


def _collect_go_consts(clean_text: str) -> dict[str, str]:
    consts: dict[str, str] = {}
    for m in _GO_CONST_SINGLE_RE.finditer(clean_text):
        val = m.group(2) if m.group(2) is not None else m.group(3)
        if val is not None:
            consts[m.group(1)] = val
    for bm in _GO_CONST_BLOCK_RE.finditer(clean_text):
        for im in _GO_CONST_ITEM_RE.finditer(bm.group(1)):
            val = im.group(2) if im.group(2) is not None else im.group(3)
            if val is not None:
                consts[im.group(1)] = val
    return consts


def _extract_call_args(text: str, open_paren_idx: int, limit: int = 800) -> list[str]:
    """Đọc các đối số top-level từ vị trí `(` cho tới `)` khớp."""
    args: list[str] = []
    buf: list[str] = []
    depth = 0
    in_dq = False
    in_raw = False
    escaped = False
    end = min(len(text), open_paren_idx + limit)
    i = open_paren_idx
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
        if in_raw:
            buf.append(ch)
            if ch == "`":
                in_raw = False
            i += 1
            continue
        if ch == '"':
            in_dq = True
            buf.append(ch)
        elif ch == "`":
            in_raw = True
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
                break
            buf.append(ch)
        elif ch == "," and depth == 1:
            args.append("".join(buf).strip())
            buf.clear()
        elif depth >= 1:
            buf.append(ch)
        i += 1
    return args


def _extract_handler_name(args: list[str], start_idx: int, framework: str) -> str | None:
    if start_idx >= len(args):
        return None
    cand = args[start_idx] if framework == "echo" else args[-1]
    cand = cand.strip()
    m_hf = re.fullmatch(r"http\s*\.\s*HandlerFunc\s*\(\s*([^)]+)\s*\)", cand)
    if m_hf:
        cand = m_hf.group(1).strip()
    elif not cand.startswith("func"):
        m_call = re.fullmatch(r"([A-Za-z_][A-Za-z0-9_.]*)\s*\([^()]*\)", cand)
        if m_call:
            cand = m_call.group(1).strip()
    if not _DOTTED_IDENT_RE.match(cand):
        return None
    leaf = cand.rsplit(".", 1)[-1]
    return leaf if _IDENT_RE.match(leaf) else None


def _parse_nethttp_pattern(raw_pattern: str) -> tuple[str, str] | None:
    text = raw_pattern.strip()
    if not text:
        return None
    method = "ANY"
    path_part = text
    parts = text.split(None, 1)
    if len(parts) == 2 and parts[0].upper() in CANON_METHODS and parts[0].upper() != "ANY":
        method = parts[0].upper()
        path_part = parts[1].strip()
    if not path_part.startswith("/") and "/" in path_part:
        path_part = path_part[path_part.index("/") :]
    return method, path_part


def _active_group_prefix(
    recv: str,
    group_vars: list[tuple[int, str, str]],
    chi_stack: list[tuple[int, str]],
) -> str:
    gv_depth: int | None = None
    gv_pref = ""
    for depth, var_name, pref in reversed(group_vars):
        if var_name == recv:
            gv_depth = depth
            gv_pref = pref
            break
    if chi_stack and (gv_depth is None or chi_stack[-1][0] > gv_depth):
        return chi_stack[-1][1]
    return gv_pref


def _middleware_names(args: list[str]) -> tuple[str, ...]:
    """`users.AuthMiddleware(true)`, `cors.New(cfg)`, `logger` → tên ngắn của middleware."""
    names: list[str] = []
    for arg in args:
        m = _MW_NAME_RE.match(arg)
        if not m:
            continue
        parts = m.group(1).split(".")
        name = parts[-1]
        if name in ("New", "Default", "Handler", "HandlerFunc") and len(parts) >= 2:
            name = f"{parts[-2]}.{name}"
        if name and name not in names:
            names.append(name)
    return tuple(names)


def _route_level_mws(args: list[str], framework: str) -> tuple[str, ...]:
    """Gin: `GET(path, mw..., handler)`; Echo: `GET(path, handler, mw...)`."""
    return _middleware_names(args[2:] if framework == "echo" else args[1:-1])


def _record_route(
    out: list[GoRouteMatch],
    seen: set[tuple[int, str]],
    lineno: int,
    method: str,
    full_path: str,
    handler_name: str | None,
    framework: str,
    deferred: list[GoDeferredRoute] | None = None,
    cur_func: str | None = None,
    middlewares: tuple[str, ...] = (),
) -> None:
    if full_path == _PARAM_PREFIX or full_path.startswith(_PARAM_PREFIX + "/"):
        if deferred is not None and cur_func is not None:
            sub = full_path[len(_PARAM_PREFIX):] or "/"
            deferred.append(GoDeferredRoute(cur_func, lineno, method.upper(), sub, handler_name, framework, middlewares))
        return
    canon = canonicalize_route(method, full_path)
    if canon is None:
        return
    key = (lineno, canon.key)
    if key in seen:
        return
    seen.add(key)
    out.append(GoRouteMatch(lineno, canon.method, canon.path, canon.key, handler_name, framework, middlewares))


def _collect_register_calls(
    line: str,
    cur_func: str | None,
    chi_stack: list[tuple[int, str]],
    group_vars: list[tuple[int, str, str]],
    calls: list[GoRegisterCall],
    mw_by_var: dict[str, tuple[str, ...]] | None = None,
) -> None:
    """Ghi nhận `pkg.Fn(router)` / `Fn(group.Group("/x"))`: truyền router (kèm prefix) sang hàm đăng ký khác."""
    for mc in _REGISTER_CALL_RE.finditer(line):
        qualifier, callee, recv = mc.group(1), mc.group(2), mc.group(3)
        if callee in _NOT_REGISTER_CALLEES or qualifier in ("http", "fmt", "log", "errors", "strings"):
            continue
        if not any(var == recv for _, var, _ in group_vars):
            continue
        sub_grp = mc.group(4) if mc.group(4) is not None else (mc.group(5) or "")
        base = _active_group_prefix(recv, group_vars, chi_stack)
        prefix = join_route_prefix(base, sub_grp) if sub_grp else (base or "/")
        mws = (mw_by_var or {}).get(recv, ())
        calls.append(GoRegisterCall(cur_func, prefix, qualifier, callee, mws))


def _scan_go_route_line(
    line: str,
    lineno: int,
    base_off: int,
    clean: str,
    consts: dict[str, str],
    default_fw: str,
    brace_depth: int,
    chi_stack: list[tuple[int, str]],
    group_vars: list[tuple[int, str, str]],
    out: list[GoRouteMatch],
    seen: set[tuple[int, str]],
    deferred: list[GoDeferredRoute] | None = None,
    calls: list[GoRegisterCall] | None = None,
    cur_func: str | None = None,
    mw_by_var: dict[str, tuple[str, ...]] | None = None,
    ast_calls: list[CallSite] | None = None,
) -> None:
    cur_chi = chi_stack[-1][1] if chi_stack else ""
    mws = mw_by_var if mw_by_var is not None else {}
    for me in _ENGINE_ASSIGN_RE.finditer(line):
        group_vars.append((brace_depth, me.group(1), ""))
        mws[me.group(1)] = ()
    for mg in _GROUP_ASSIGN_RE.finditer(line):
        var_name, parent_var = mg.group(1), mg.group(2)
        sub_path = mg.group(3) if mg.group(3) is not None else (mg.group(4) or "")
        parent_pref = _active_group_prefix(parent_var, group_vars, chi_stack)
        group_vars.append((brace_depth, var_name, join_route_prefix(parent_pref, sub_path)))
        # Gin/Echo: nhóm con chép middleware của nhóm cha lúc tạo, cộng middleware truyền thêm vào Group(...)
        open_idx = base_off + mg.start() + mg.group(0).index("(", mg.group(0).index("Group"))
        mws[var_name] = mws.get(parent_var, ()) + _middleware_names(_extract_call_args(clean, open_idx)[1:])
    for mu in _USE_CALL_RE.finditer(line):
        recv = mu.group(1)
        if any(var == recv for _, var, _ in group_vars):
            current = mws.get(recv, ())
            added = _middleware_names(_extract_call_args(clean, base_off + mu.end() - 1))
            mws[recv] = current + tuple(n for n in added if n not in current)

    handled_cols: set[int] = set()

    for mi in _INLINE_GROUP_CALL_RE.finditer(line):
        recv = mi.group(1)
        sub_grp = mi.group(2) if mi.group(2) is not None else (mi.group(3) or "")
        op = mi.group(4)
        args = _extract_call_args(clean, base_off + mi.end() - 1)
        sub_route = _unquote_go_string(args[0], consts) if args else None
        if sub_route is not None:
            base_pref = _active_group_prefix(recv, group_vars, chi_stack)
            full = join_route_prefix(join_route_prefix(base_pref, sub_grp), sub_route)
            method = "ANY" if op == "Any" else op.upper()
            _record_route(
                out, seen, lineno, method, full, _extract_handler_name(args, 1, default_fw), default_fw,
                deferred, cur_func, mws.get(recv, ()) + _route_level_mws(args, default_fw),
            )
        handled_cols.add(mi.end() - 1)

    for mw in _CHI_WITH_CALL_RE.finditer(line):
        op = mw.group(2)
        args = _extract_call_args(clean, base_off + mw.end() - 1)
        sub_route = _unquote_go_string(args[0], consts) if len(args) >= 2 else None
        if sub_route is not None and (
            _extract_handler_name(args, 1, "chi") is not None or args[1].strip().startswith("func")
        ):
            full = join_route_prefix(cur_chi, sub_route)
            with_open = base_off + mw.start() + mw.group(0).index("(", mw.group(0).index("With"))
            with_mws = _middleware_names(_extract_call_args(clean, with_open))
            _record_route(
                out, seen, lineno, op.upper(), full, _extract_handler_name(args, 1, "chi"), "chi",
                deferred, cur_func, with_mws,
            )
        handled_cols.add(mw.end() - 1)

    for mm in _CHI_METHOD_RE.finditer(line):
        args = _extract_call_args(clean, base_off + mm.end() - 1)
        if len(args) >= 2:
            meth = _unquote_go_string(args[0], consts) or _GO_HTTP_METHODS.get(args[0].strip())
            sub_route = _unquote_go_string(args[1], consts)
            if meth and sub_route is not None:
                full = join_route_prefix(cur_chi, sub_route)
                _record_route(out, seen, lineno, meth.upper(), full, _extract_handler_name(args, 2, "chi"), "chi", deferred, cur_func)

    for mn in _NETHTTP_HANDLE_RE.finditer(line):
        args = _extract_call_args(clean, base_off + mn.end() - 1)
        raw_pat = _unquote_go_string(args[0], consts) if args else None
        parsed = _parse_nethttp_pattern(raw_pat) if raw_pat is not None else None
        if parsed is not None:
            method, sub_route = parsed
            _record_route(out, seen, lineno, method, sub_route, _extract_handler_name(args, 1, "go_http"), "go_http", deferred, cur_func)

    for paren_col, recv, op, args in _router_method_calls(line, base_off, clean, ast_calls):
        if paren_col in handled_cols:
            continue
        is_chi_title = op in ("Get", "Post", "Put", "Patch", "Delete", "Head", "Options", "All")
        if is_chi_title and recv == "http":
            continue
        if is_chi_title and (len(args) < 2 or args[1].strip() == "nil" or _unquote_go_string(args[1]) is not None):
            continue
        sub_route = _unquote_go_string(args[0], consts) if args else None
        if sub_route is None:
            continue
        fw = default_fw if default_fw == "fiber" else ("chi" if is_chi_title else default_fw)
        method = "ANY" if op in ("Any", "All") else op.upper()
        pref = _active_group_prefix(recv, group_vars, chi_stack)
        full = join_route_prefix(pref, sub_route)
        route_mws = mws.get(recv, ()) + (_route_level_mws(args, fw) if fw not in ("chi", "fiber") else ())
        _record_route(out, seen, lineno, method, full, _extract_handler_name(args, 1, fw), fw, deferred, cur_func, route_mws)

    if calls is not None:
        _collect_register_calls(line, cur_func, chi_stack, group_vars, calls, mws)


_ROUTER_VERBS = frozenset({
    "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "Any", "All",
    "Get", "Post", "Put", "Patch", "Delete", "Head", "Options",
})
_IDENT_ONLY_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")


def _router_method_calls(
    line: str, base_off: int, clean: str, ast_calls: list[CallSite] | None
) -> list[tuple[int, str, str, list[str]]]:
    """`recv.GET(args)` trên một dòng: lấy từ AST Tree-sitter; regex chỉ là đường lui khi thiếu grammar."""
    if ast_calls is not None:
        return [
            (c.args_open - base_off, c.receiver, c.name, list(c.args))
            for c in ast_calls
            if c.name in _ROUTER_VERBS and c.receiver and _IDENT_ONLY_RE.fullmatch(c.receiver) and c.args_open >= 0
        ]
    return [
        (mr.end() - 1, mr.group(1), mr.group(2), _extract_call_args(clean, base_off + mr.end() - 1))
        for mr in _ROUTER_METHOD_RE.finditer(line)
    ]


def scan_go_file(text: str) -> GoFileScan:
    """Quét một tệp Go: route tuyệt đối, route tạm hoãn theo tham số router, và lời gọi hàm đăng ký."""
    clean = strip_comments(text, "go")
    m_pkg = _PACKAGE_RE.search(clean)
    package = m_pkg.group(1) if m_pkg else ""
    deferred: list[GoDeferredRoute] = []
    calls: list[GoRegisterCall] = []
    cur_func: str | None = None
    mw_by_var: dict[str, tuple[str, ...]] = {}
    found = find_calls(clean, "go", _ROUTER_VERBS)
    calls_by_line: dict[int, list[CallSite]] | None = None
    if found is not None:
        calls_by_line = {}
        for call in found:
            calls_by_line.setdefault(call.line, []).append(call)
    consts = _collect_go_consts(clean)
    default_fw = _detect_go_web_framework(clean)

    lines = clean.splitlines()
    line_offsets: list[int] = []
    pos = 0
    for ln in clean.splitlines(keepends=True):
        line_offsets.append(pos)
        pos += len(ln)

    out: list[GoRouteMatch] = []
    seen: set[tuple[int, str]] = set()
    chi_stack: list[tuple[int, str]] = []
    group_vars: list[tuple[int, str, str]] = []
    brace_depth = 0

    for idx, line in enumerate(lines):
        if brace_depth == 0 and re.match(r"^\s*func\b", line):
            group_vars = [g for g in group_vars if g[0] == 0]
            m_func = _FUNC_DECL_RE.match(line)
            cur_func = m_func.group(1) if m_func else None
            if m_func:
                for mp in _ROUTER_PARAM_RE.finditer(m_func.group(2)):
                    group_vars.append((1, mp.group(1), _PARAM_PREFIX))
                    mw_by_var[mp.group(1)] = ()

        _scan_go_route_line(
            line,
            idx + 1,
            line_offsets[idx],
            clean,
            consts,
            default_fw,
            brace_depth,
            chi_stack,
            group_vars,
            out,
            seen,
            deferred,
            calls,
            cur_func,
            mw_by_var,
            None if calls_by_line is None else calls_by_line.get(idx + 1, []),
        )

        opens, closes = count_braces_outside_strings(line)
        new_depth = max(0, brace_depth + opens - closes)
        m_route = _CHI_ROUTE_RE.search(line)
        if m_route and opens > closes:
            sub = m_route.group(2) if m_route.group(2) is not None else (m_route.group(3) or "")
            base_chi = _active_group_prefix(m_route.group(1), group_vars, chi_stack)
            chi_stack.append((new_depth, join_route_prefix(base_chi, sub)))

        brace_depth = new_depth
        while chi_stack and brace_depth < chi_stack[-1][0]:
            chi_stack.pop()
        group_vars = [g for g in group_vars if g[0] <= brace_depth]

    return GoFileScan(package=package, routes=out, deferred=deferred, calls=calls)


def extract_go_server_routes(text: str) -> list[GoRouteMatch]:
    """Trích các route HTTP server từ một tệp Go (Gin, Echo, Chi, `net/http` Go 1.22)."""
    return [m for _, m in resolve_go_project_routes([("", text)])]


_MAX_PREFIXES_PER_FUNC = 16


def _merge_mws(first: tuple[str, ...], second: tuple[str, ...]) -> tuple[str, ...]:
    return first + tuple(n for n in second if n not in first)


def resolve_go_project_routes(files: list[tuple[str, str]]) -> list[tuple[str, GoRouteMatch]]:
    """Trích route Go toàn dự án, ghép prefix router truyền qua tham số hàm giữa các tệp/package.

    Ví dụ `articles.ArticlesRegister(v1.Group("/articles"))` với `v1 := r.Group("/api")` làm các route
    khai báo trong `func ArticlesRegister(router *gin.RouterGroup)` có prefix `/api/articles`.
    Route tạm hoãn không tìm được nơi gọi được giữ như khai báo (hành vi cũ).
    """
    scans: list[tuple[str, GoFileScan]] = [
        (rel, scan_go_file(text)) for rel, text in files if not rel.endswith("_test.go")
    ]
    # Ngữ cảnh router của mỗi hàm đăng ký: (prefix, middleware đã gắn trước khi truyền router vào hàm).
    contexts: dict[tuple[str, str], set[tuple[str, tuple[str, ...]]]] = {}
    relative_calls: list[tuple[tuple[str, str], str, tuple[str, ...], tuple[str, str]]] = []
    for _, sc in scans:
        for call in sc.calls:
            target = (call.qualifier or sc.package, call.callee)
            if call.prefix == _PARAM_PREFIX or call.prefix.startswith(_PARAM_PREFIX + "/"):
                if call.caller:
                    rest = call.prefix[len(_PARAM_PREFIX):]
                    relative_calls.append(((sc.package, call.caller), rest, call.middlewares, target))
            else:
                contexts.setdefault(target, set()).add((call.prefix, call.middlewares))

    for _ in range(8):  # chuỗi đăng ký lồng nhau hiếm khi sâu hơn vài tầng
        changed = False
        for caller, rest, call_mws, target in relative_calls:
            for base, base_mws in list(contexts.get(caller, ())):
                ctx = (join_route_prefix(base, rest), _merge_mws(base_mws, call_mws))
                bucket = contexts.setdefault(target, set())
                if ctx not in bucket and len(bucket) < _MAX_PREFIXES_PER_FUNC:
                    bucket.add(ctx)
                    changed = True
        if not changed:
            break

    out: list[tuple[str, GoRouteMatch]] = []
    for rel, sc in scans:
        seen: set[tuple[int, str]] = set()
        for m in sc.routes:
            seen.add((m.line, m.route_key))
            out.append((rel, m))
        for d in sc.deferred:
            ctxs = sorted(contexts.get((sc.package, d.func), ())) or [("", ())]
            for base, base_mws in ctxs:
                canon = canonicalize_route(d.method, join_route_prefix(base, d.sub_path))
                if canon is None or (d.line, canon.key) in seen:
                    continue
                seen.add((d.line, canon.key))
                match = GoRouteMatch(
                    d.line, canon.method, canon.path, canon.key, d.handler_name, d.framework,
                    _merge_mws(base_mws, d.middlewares),
                )
                out.append((rel, match))
    return out


def _split_plus(raw: str) -> list[str]:
    parts: list[str] = []
    buf: list[str] = []
    in_dq = False
    in_raw = False
    escaped = False
    depth = 0
    for ch in raw:
        if in_dq:
            buf.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_dq = False
        elif in_raw:
            buf.append(ch)
            if ch == "`":
                in_raw = False
        elif ch == '"':
            in_dq = True
            buf.append(ch)
        elif ch == "`":
            in_raw = True
            buf.append(ch)
        elif ch in "([{":
            depth += 1
            buf.append(ch)
        elif ch in ")]}":
            depth = max(0, depth - 1)
            buf.append(ch)
        elif ch == "+" and depth == 0:
            parts.append("".join(buf).strip())
            buf.clear()
        else:
            buf.append(ch)
    if buf:
        parts.append("".join(buf).strip())
    return parts


def _split_top_commas(raw: str) -> list[str]:
    parts: list[str] = []
    buf: list[str] = []
    in_dq = False
    in_raw = False
    escaped = False
    depth = 0
    for ch in raw:
        if in_dq:
            buf.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_dq = False
        elif in_raw:
            buf.append(ch)
            if ch == "`":
                in_raw = False
        elif ch == '"':
            in_dq = True
            buf.append(ch)
        elif ch == "`":
            in_raw = True
            buf.append(ch)
        elif ch in "([{":
            depth += 1
            buf.append(ch)
        elif ch in ")]}":
            depth = max(0, depth - 1)
            buf.append(ch)
        elif ch == "," and depth == 0:
            parts.append("".join(buf).strip())
            buf.clear()
        else:
            buf.append(ch)
    if buf:
        parts.append("".join(buf).strip())
    return parts


def _fold_sprintf(inner: str, consts: dict[str, str]) -> str | None:
    args = _split_top_commas(inner)
    if not args:
        return None
    fmt = _unquote_go_string(args[0])
    if fmt is None:
        return None
    rest = iter(args[1:])

    def _sub(_match: re.Match[str]) -> str:
        arg = next(rest, "").strip()
        lit = _unquote_go_string(arg, consts)
        return lit if lit is not None else "{}"

    return _SPRINTF_VERB_RE.sub(_sub, fmt)


def _fold_go_url_expr(expr: str, consts: dict[str, str]) -> str | None:
    raw = expr.strip()
    if not raw:
        return None
    chunks: list[str] = []
    for part in _split_plus(raw):
        if not part:
            continue
        m_sp = _FMT_SPRINTF_RE.match(part)
        if m_sp:
            folded_sp = _fold_sprintf(m_sp.group(1), consts)
            if folded_sp is None:
                return None
            chunks.append(folded_sp)
            continue
        lit = _unquote_go_string(part, consts)
        if lit is not None:
            chunks.append(lit)
            continue
        if _DOTTED_IDENT_RE.match(part):
            chunks.append("{}")
            continue
        return None
    out = "".join(chunks)
    return out if out else None


def _parse_go_method(expr: str) -> str | None:
    raw = expr.strip()
    if raw in _GO_HTTP_METHODS:
        return _GO_HTTP_METHODS[raw]
    lit = _unquote_go_string(raw)
    if lit and lit.upper() in CANON_METHODS:
        return lit.upper()
    return None


def extract_go_client_calls(text: str) -> list[GoClientCallMatch]:
    """Trích lời gọi `net/http` client từ mã Go (`http.Get`, `http.Post`, `http.NewRequest`, ...)."""
    clean = strip_comments(text, "go")
    consts = _collect_go_consts(clean)
    out: list[GoClientCallMatch] = []
    seen: set[tuple[int, str]] = set()

    for m in _HTTP_CLIENT_CALL_RE.finditer(clean):
        op = m.group(1)
        args = _extract_call_args(clean, m.end() - 1)
        method: str | None
        url_expr: str | None
        if op in ("Get", "Post", "Head"):
            method, url_expr = op.upper(), args[0] if args else None
        elif op == "PostForm":
            method, url_expr = "POST", args[0] if args else None
        elif op == "NewRequest" and len(args) >= 2:
            method, url_expr = _parse_go_method(args[0]), args[1]
        elif op == "NewRequestWithContext" and len(args) >= 3:
            method, url_expr = _parse_go_method(args[1]), args[2]
        else:
            continue

        if not method or not url_expr:
            continue
        raw_url = _fold_go_url_expr(url_expr, consts)
        if not raw_url:
            continue
        canon = canonicalize_route(method, raw_url)
        if canon is None:
            continue
        line = clean.count("\n", 0, m.start()) + 1
        key = (line, canon.key)
        if key not in seen:
            seen.add(key)
            out.append(GoClientCallMatch(line, canon.method, canon.path, canon.key, raw_url, "net/http"))
    return out
