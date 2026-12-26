"""Trích các route server HTTP từ mã nguồn backend và OpenAPI (W2.6, 0 USD, tất định).

Hỗ trợ: NestJS (`@Controller` + `@Get`/`@Post`...), Express/Fastify/Hono (`app.get`, `router.post`),
FastAPI/Flask (`@app.get`, `@router.post`, `@app.route`), Go (`router.GET`, `http.HandleFunc`),
ASP.NET Core (`[Route]` + `[HttpGet]`), Spring (`@RequestMapping` + `@GetMapping`), và OpenAPI YAML/JSON.
"""
from __future__ import annotations

import json
import re
from collections.abc import Callable
from dataclasses import dataclass

from nexgraph_engine.indexing.routes.canonical import CANON_METHODS, canonicalize_route, join_route_prefix
from nexgraph_engine.indexing.routes.lang_go import extract_go_server_routes, resolve_go_project_routes
from nexgraph_engine.indexing.routes.lang_jvm import extract_jvm_server_routes
from nexgraph_engine.indexing.routes.lang_php import extract_php_server_routes
from nexgraph_engine.indexing.routes.lang_ruby import extract_ruby_server_routes
from nexgraph_engine.indexing.routes.lang_rust import extract_rust_server_routes
from nexgraph_engine.indexing.routes.lang_swift import extract_swift_server_routes
from nexgraph_engine.indexing.routes.ts_source import count_braces_outside_strings, strip_comments

_NEST_CONTROLLER_RE = re.compile(
    r"""@Controller\s*\(\s*(?:['"`]([^'"`]*)['"`]|\{[^}]*?\bpath\s*:\s*['"`]([^'"`]*)['"`][^}]*\})?\s*\)"""
)
_NEST_ROUTE_RE = re.compile(
    r"""@(Get|Post|Put|Patch|Delete|Head|Options|All)\s*\(\s*(?:['"`]([^'"`]*)['"`])?\s*\)"""
)
_TS_CLASS_DECL_RE = re.compile(r"^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+[A-Za-z_$]")
_TS_METHOD_DEF_RE = re.compile(r"""^\s*(?:public\s+|private\s+|protected\s+)?(?:async\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(""")

_TS_ROUTE_PRECHECK_RE = re.compile(
    r"""(?:\.(?:get|post|put|patch|delete|head|options|all|route)\s*\(|@(?:Controller|Get|Post|Put|Patch|Delete|Head|Options|All)\b|\b(?:Hono|Elysia|createServer|Bun\s*\.\s*serve)\b)""",
    re.IGNORECASE,
)
_NEW_HONO_EXPR_RE = re.compile(r"""\bnew\s+(?:Hono|Elysia)\s*(?:<[^;()]*>)?\s*\(\s*\)""")
_PY_ROUTE_PRECHECK_RE = re.compile(
    r"""(?:@(?!(?:mock|patch)\.)(?:self\.)?[A-Za-z_][A-Za-z0-9_]*\s*\.\s*(?:get|post|put|patch|delete|head|options|route)\b|\badd_api_route\b|\baiohttp\b|\bweb\s*\.\s*(?:Application|RouteTableDef|get|post|put|patch|delete)\b|\.\s*add_(?:get|post|put|patch|delete|head|options|route)\b)""",
    re.IGNORECASE,
)
_CS_ROUTE_PRECHECK_RE = re.compile(r"""\[(?:Http(?:Get|Post|Put|Patch|Delete|Head|Options)|Route)\b""")

_ROUTER_DECL_RE = re.compile(
    r"""\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*"""
    r"""(?:express\s*\(\s*\)|(?:express\s*\.\s*)?Router\s*\(|new\s+(?:Hono|Elysia)\s*(?:<[^>]*>)?\s*\(|fastify\s*\()"""
)
_EXPRESS_USE_MOUNT_RE = re.compile(
    r"""\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\.\s*(?:use|route)\s*\(\s*(['"`])([^'"`\n]+)\2\s*,\s*([A-Za-z_$][A-Za-z0-9_$]*)"""
)
_EXPRESS_ROUTE_CHAIN_RE = re.compile(
    r"""\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\.\s*route\s*\(\s*(['"`])([^'"`\n]+)\2\s*\)((?:\s*\.\s*(?:get|post|put|patch|delete|head|options|all)\s*\([^;]*\))+)""",
    re.IGNORECASE | re.DOTALL,
)
_EXPRESS_CHAIN_VERB_RE = re.compile(r"""\.\s*(get|post|put|patch|delete|head|options|all)\s*\(""", re.IGNORECASE)
_EXPRESS_BASE_NAMES = frozenset({"app", "router", "server", "fastify", "hono"})
_EXPRESS_GENERIC_CALL_RE = re.compile(
    r"""\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\.\s*(get|post|put|patch|delete|head|options|all)\s*\(\s*(['"`])([^'"`\n]+)\3""",
    re.IGNORECASE,
)
_HONO_CHAIN_METHOD_RE = re.compile(
    r"""\.\s*(get|post|put|patch|delete|head|options|all)\s*\(\s*(['"`])([^'"`\n]+)\2""",
    re.IGNORECASE,
)
_NEXT_API_ROUTE_FILE_RE = re.compile(r"(?:^|/)(?:src/)?app(?P<subpath>(?:/[^/]+)*)/route\.(?:[cm]?[jt]sx?)$")
_NEXT_PAGES_API_FILE_RE = re.compile(r"(?:^|/)(?:src/)?pages/api(?P<subpath>(?:/[^/]+)*)\.(?:[cm]?[jt]sx?)$")
_NEXT_EXPORT_HANDLER_RE = re.compile(
    r"""^\s*export\s+(?:async\s+)?(?:function|const|let|var)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b"""
)
_HTTP_CREATE_SERVER_HINT_RE = re.compile(r"\b(?:http\s*\.\s*createServer|createServer\s*\(|Bun\s*\.\s*serve\s*\()")
_NODE_URL_PATH_COND_RE = re.compile(
    r"""\b(?:req\.url|url\.pathname|pathname)\s*(?:===|==|\.\s*startsWith\s*\()\s*(['"`])(/[^'"`\n]+)\1"""
)
_NODE_METHOD_COND_RE = re.compile(r"""\breq\.method\s*(?:===|==)\s*(['"`])(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\1""", re.IGNORECASE)
_BUN_SERVE_ROUTE_ENTRY_RE = re.compile(r"""^\s*(['"`])(/[^'"`\n]+)\1\s*:\s*(?:\{|async\s|\(|[A-Za-z_$])""")

_PY_ROUTER_ASSIGN_RE = re.compile(
    r"""^[ \t]*(?:self\.)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*(?::[^=\n]+)?=[ \t]*(?:APIRouter|Blueprint)[ \t]*\(([^)\n]*(?:\n[^)\n]*){0,4})\)""",
    re.MULTILINE,
)
_PY_PREFIX_ARG_RE = re.compile(r"""\b(?:prefix|url_prefix)\s*=\s*(['"])([^'"\n]+)\1""")
_PY_FASTAPI_RE = re.compile(
    r"""@(?!(?:mock|patch)\.)((?:self\.)?[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*(get|post|put|patch|delete|head|options)\s*\(\s*(['"])([^'"\n]*)\3""",
    re.IGNORECASE,
)
_PY_ADD_API_ROUTE_RE = re.compile(
    r"""\b((?:self\.)?[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*add_api_route\s*\(\s*(['"])([^'"\n]+)\2\s*,\s*([A-Za-z_][A-Za-z0-9_.]*)([^)]*)\)""",
    re.DOTALL,
)
_PY_FLASK_ROUTE_RE = re.compile(
    r"""@((?:self\.)?[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*route\s*\(\s*(['"])([^'"\n]+)\2([^)]*)\)""",
    re.DOTALL,
)
_PY_INCLUDE_ROUTER_RE = re.compile(
    r"""\b(?:(?:self\.)?[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*(?:include_router|register_blueprint)\s*\(\s*([A-Za-z_][A-Za-z0-9_.]*)([^)]*)\)""",
    re.DOTALL,
)
_PY_AIOHTTP_HINT_RE = re.compile(r"\baiohttp\b|\bweb\s*\.\s*(?:Application|RouteTableDef|get|post|put|patch|delete)\b")
_PY_AIOHTTP_WEB_RE = re.compile(
    r"""\bweb\s*\.\s*(get|post|put|patch|delete|head|options)\s*\(\s*(['"])([^'"\n]+)\2\s*,\s*([A-Za-z_][A-Za-z0-9_.]*)"""
)
_PY_AIOHTTP_ADD_RE = re.compile(
    r"""\.\s*add_(get|post|put|patch|delete|head|options)\s*\(\s*(['"])([^'"\n]+)\2\s*,\s*([A-Za-z_][A-Za-z0-9_.]*)"""
)
_PY_AIOHTTP_ADD_ROUTE_RE = re.compile(
    r"""\.\s*add_route\s*\(\s*(['"])([A-Za-z*]+)\1\s*,\s*(['"])([^'"\n]+)\3\s*,\s*([A-Za-z_][A-Za-z0-9_.]*)"""
)
_PY_METHODS_ARG_RE = re.compile(r"""methods\s*=\s*[\[\(]([^\]\)]+)[\]\)]""")
_PY_DEF_RE = re.compile(r"""^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(""")

_CS_ROUTE_ATTR_RE = re.compile(r"""\[Route\s*\(\s*"([^"]*)"\s*\)\]""")
_CS_HTTP_ATTR_RE = re.compile(
    r"""\[Http(Get|Post|Put|Patch|Delete|Head|Options)(?:\s*\(\s*"([^"]*)"\s*\))?\s*\]"""
)
_CS_CLASS_RE = re.compile(r"""\bclass\s+([A-Za-z_][A-Za-z0-9_]*)""")
_CS_METHOD_RE = re.compile(
    r"""^\s*(?:public|private|protected|internal)\s+(?:static\s+)?(?:async\s+)?[A-Za-z0-9_<>,\.\[\]\?\s]+\s+([A-Za-z_][A-Za-z0-9_]*)\s*\("""
)


ROUTE_MIDDLEWARE_PREFIX = "middleware: "


def route_middleware_signature(middlewares: list[str] | tuple[str, ...]) -> str | None:
    """Mã hoá middleware khai báo vào `chu_ky` của nút route: `middleware: A, B`."""
    return ROUTE_MIDDLEWARE_PREFIX + ", ".join(middlewares) if middlewares else None


def parse_route_middleware_signature(signature: str | None) -> list[str]:
    if not signature or not signature.startswith(ROUTE_MIDDLEWARE_PREFIX):
        return []
    return [m.strip() for m in signature[len(ROUTE_MIDDLEWARE_PREFIX):].split(",") if m.strip()]


@dataclass(frozen=True)
class HttpRouteHandler:
    file: str
    line: int
    method: str
    canon_path: str
    route_key: str
    handler_name: str | None
    framework: str
    handler_owner: str | None = None
    middlewares: tuple[str, ...] = ()  # middleware gắn lúc khai báo route (Gin `Use`, Vapor `grouped`, ...)


def _next_def_name(lines: list[str], start_idx: int, pattern: re.Pattern[str], window: int = 8) -> tuple[str | None, int]:
    for offset in range(1, min(window + 1, len(lines) - start_idx)):
        line_text = lines[start_idx + offset]
        stripped = line_text.strip()
        if not stripped or stripped.startswith(("@", "[", "//", "#", "*")):
            continue
        m = pattern.match(line_text)
        if m:
            return m.group(1), start_idx + offset + 1
        break
    return None, start_idx + 1


def _next_api_subpath(subpath: str) -> str:
    parts: list[str] = []
    for seg in subpath.split("/"):
        if not seg or (seg.startswith("(") and seg.endswith(")")):
            continue
        if seg.startswith("[") and seg.endswith("]"):
            parts.append("{}")
        else:
            parts.append(seg)
    return "/" + "/".join(parts) if parts else "/"


def _extract_ts_next_routes(
    rel_path: str,
    clean: str,
    lines: list[str],
    add: Callable[[int, str, str, str | None, str], None],
) -> None:
    m_next_app = _NEXT_API_ROUTE_FILE_RE.search(rel_path)
    if m_next_app:
        raw_next_path = _next_api_subpath(m_next_app.group("subpath") or "")
        for idx, line in enumerate(lines):
            mh = _NEXT_EXPORT_HANDLER_RE.match(line)
            if mh:
                meth = mh.group(1).upper()
                add(idx + 1, meth, raw_next_path, meth, "nextjs")
        return
    m_next_pages = _NEXT_PAGES_API_FILE_RE.search(rel_path)
    if m_next_pages and "export default" in clean:
        sub = m_next_pages.group("subpath") or ""
        if sub.endswith("/index"):
            sub = sub[:-6]
        raw_next_path = "/api" + (_next_api_subpath(sub) if sub else "")
        for idx, line in enumerate(lines):
            if "export default" in line:
                m_fn = re.search(r"export\s+default\s+(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)", line)
                add(idx + 1, "ANY", raw_next_path, m_fn.group(1) if m_fn else None, "nextjs")
                break


def _collect_ts_router_vars(clean: str) -> tuple[set[str], set[str], dict[str, str]]:
    router_vars: set[str] = set(_EXPRESS_BASE_NAMES)
    hono_vars: set[str] = set()
    for m_decl in _ROUTER_DECL_RE.finditer(clean):
        vname = m_decl.group(1)
        router_vars.add(vname)
        if "Hono" in m_decl.group(0):
            hono_vars.add(vname)
    mount_prefixes: dict[str, str] = {}
    for m_use in _EXPRESS_USE_MOUNT_RE.finditer(clean):
        target_var = m_use.group(4)
        if target_var in router_vars:
            mount_prefixes[target_var] = m_use.group(3)
    return router_vars, hono_vars, mount_prefixes


def _extract_ts_node_bun_routes(
    clean: str,
    lines: list[str],
    add: Callable[[int, str, str, str | None, str], None],
) -> None:
    if not _HTTP_CREATE_SERVER_HINT_RE.search(clean):
        return
    has_bun = "Bun.serve" in clean
    for idx, line in enumerate(lines):
        m_url = _NODE_URL_PATH_COND_RE.search(line)
        if m_url:
            m_m = _NODE_METHOD_COND_RE.search(line)
            meth = m_m.group(2).upper() if m_m else "ANY"
            add(idx + 1, meth, m_url.group(2), None, "node_http")
        elif has_bun:
            m_bun = _BUN_SERVE_ROUTE_ENTRY_RE.match(line)
            if m_bun:
                add(idx + 1, "ANY", m_bun.group(2), None, "bun")


def _close_paren_offset(text: str, open_idx: int, limit: int = 4000) -> int:
    """Tìm vị trí dấu `)` khớp với `(` tại `open_idx`, bỏ qua chuỗi trích dẫn."""
    if open_idx < 0 or open_idx >= len(text) or text[open_idx] != "(":
        return open_idx
    depth = 0
    quote: str | None = None
    escaped = False
    end = min(len(text), open_idx + limit)
    for i in range(open_idx, end):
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
        if ch in ("'", '"'):
            quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return i
    return open_idx


def _extract_ts_line_routes(
    lines: list[str],
    router_vars: set[str],
    hono_vars: set[str],
    mount_prefixes: dict[str, str],
    add: Callable[[int, str, str, str | None, str], None],
) -> None:
    controller_prefix: str | None = None
    controller_class_depth: int | None = None
    brace_depth = 0
    in_hono_chain = False
    hono_chain_depth = 0
    hono_chain_prefix = ""

    for idx, line in enumerate(lines):
        opens, closes = count_braces_outside_strings(line)
        new_depth = max(0, brace_depth + opens - closes)

        m_ctrl = _NEST_CONTROLLER_RE.search(line)
        if m_ctrl:
            controller_prefix = m_ctrl.group(1) if m_ctrl.group(1) is not None else (m_ctrl.group(2) or "")
            controller_class_depth = None
            brace_depth = new_depth
            continue
        if controller_prefix is not None and controller_class_depth is None and opens > closes and (
            _TS_CLASS_DECL_RE.match(line) or brace_depth == 0
        ):
            controller_class_depth = new_depth

        m_nest = _NEST_ROUTE_RE.search(line)
        if m_nest:
            method = m_nest.group(1).upper()
            full = join_route_prefix(controller_prefix or "", m_nest.group(2) or "")
            hname, hline = _next_def_name(lines, idx, _TS_METHOD_DEF_RE)
            add(hline, "ANY" if method == "ALL" else method, full, hname, "nestjs")
            brace_depth = new_depth
            if controller_class_depth is not None and brace_depth < controller_class_depth:
                controller_prefix = None
                controller_class_depth = None
            continue

        matched_router_call = False
        m_new_hono = _NEW_HONO_EXPR_RE.search(line)
        if m_new_hono:
            in_hono_chain = True
            hono_chain_depth = brace_depth
            hono_chain_prefix = ""
            for mc in _HONO_CHAIN_METHOD_RE.finditer(line[m_new_hono.end():]):
                cm = mc.group(1).upper()
                add(idx + 1, "ANY" if cm == "ALL" else cm, mc.group(3), None, "hono")
                matched_router_call = True

        for m_exp in _EXPRESS_GENERIC_CALL_RE.finditer(line):
            rvar, raw_meth, rpath = m_exp.group(1), m_exp.group(2).upper(), m_exp.group(4)
            if rvar not in router_vars:
                continue
            matched_router_call = True
            fw = "hono" if rvar in hono_vars or rvar == "hono" else "express"
            pref = mount_prefixes.get(rvar, "")
            add(idx + 1, "ANY" if raw_meth == "ALL" else raw_meth, join_route_prefix(pref, rpath), None, fw)
            if fw == "hono":
                in_hono_chain = True
                hono_chain_depth = brace_depth
                hono_chain_prefix = pref
                for mc in _HONO_CHAIN_METHOD_RE.finditer(line[m_exp.end():]):
                    cm = mc.group(1).upper()
                    add(idx + 1, "ANY" if cm == "ALL" else cm, join_route_prefix(pref, mc.group(3)), None, "hono")

        if not matched_router_call and in_hono_chain:
            stripped = line.strip()
            if brace_depth == hono_chain_depth and stripped.startswith((".", ").")):
                for mc in _HONO_CHAIN_METHOD_RE.finditer(line):
                    cm = mc.group(1).upper()
                    add(idx + 1, "ANY" if cm == "ALL" else cm, join_route_prefix(hono_chain_prefix, mc.group(3)), None, "hono")
            elif new_depth < hono_chain_depth or (
                brace_depth == hono_chain_depth
                and new_depth == hono_chain_depth
                and stripped
                and not stripped.startswith((".", ")", "}", ","))
                and not m_new_hono
            ):
                in_hono_chain = False

        brace_depth = new_depth
        if controller_class_depth is not None and brace_depth < controller_class_depth:
            controller_prefix = None
            controller_class_depth = None


def _extract_ts_js_routes(rel_path: str, text: str) -> list[HttpRouteHandler]:
    is_next_route = bool(_NEXT_API_ROUTE_FILE_RE.search(rel_path) or _NEXT_PAGES_API_FILE_RE.search(rel_path))
    if not is_next_route and not _TS_ROUTE_PRECHECK_RE.search(text):
        return []
    ts_lang = "tsx" if rel_path.endswith((".tsx", ".jsx")) else ("javascript" if rel_path.endswith((".js", ".mjs", ".cjs")) else "typescript")
    clean = strip_comments(text, ts_lang)
    lines = clean.splitlines()
    out: list[HttpRouteHandler] = []
    seen: set[tuple[int, str]] = set()

    def _add(line_no: int, method: str, raw_path: str, hname: str | None, fw: str) -> None:
        canon = canonicalize_route(method, raw_path)
        if canon is None:
            return
        key = (line_no, canon.key)
        if key not in seen:
            seen.add(key)
            out.append(HttpRouteHandler(rel_path, line_no, canon.method, canon.path, canon.key, hname, fw))

    _extract_ts_next_routes(rel_path, clean, lines, _add)
    router_vars, hono_vars, mount_prefixes = _collect_ts_router_vars(clean)

    for m_rc in _EXPRESS_ROUTE_CHAIN_RE.finditer(clean):
        rvar, rpath, chain = m_rc.group(1), m_rc.group(3), m_rc.group(4)
        if rvar not in router_vars:
            continue
        base_line = clean.count("\n", 0, m_rc.start()) + 1
        full = join_route_prefix(mount_prefixes.get(rvar, ""), rpath)
        for mv in _EXPRESS_CHAIN_VERB_RE.finditer(chain):
            verb = mv.group(1).upper()
            _add(base_line + chain.count("\n", 0, mv.start()), "ANY" if verb == "ALL" else verb, full, None, "express")

    _extract_ts_line_routes(lines, router_vars, hono_vars, mount_prefixes, _add)
    _extract_ts_node_bun_routes(clean, lines, _add)
    return out


def _extract_py_aiohttp_routes(
    clean: str,
    add: Callable[[int, str, str, str | None, str], None],
) -> None:
    if not _PY_AIOHTTP_HINT_RE.search(clean):
        return
    for pat in (_PY_AIOHTTP_WEB_RE, _PY_AIOHTTP_ADD_RE):
        for m_aio in pat.finditer(clean):
            lineno = clean.count("\n", 0, m_aio.start()) + 1
            add(lineno, m_aio.group(1).upper(), m_aio.group(3), m_aio.group(4).rsplit(".", 1)[-1], "aiohttp")
    for m_ar in _PY_AIOHTTP_ADD_ROUTE_RE.finditer(clean):
        lineno = clean.count("\n", 0, m_ar.start()) + 1
        meth = "ANY" if m_ar.group(2) == "*" else m_ar.group(2).upper()
        add(lineno, meth, m_ar.group(4), m_ar.group(5).rsplit(".", 1)[-1], "aiohttp")


def _extract_python_routes(
    rel_path: str,
    text: str,
    *,
    extra_router_prefixes: dict[str, tuple[str, ...]] | None = None,
) -> list[HttpRouteHandler]:
    if not _PY_ROUTE_PRECHECK_RE.search(text):
        return []
    clean = strip_comments(text, "python")
    lines = clean.splitlines()
    out: list[HttpRouteHandler] = []
    seen: set[tuple[int, str]] = set()

    def _add(line_no: int, method: str, full: str, hname: str | None, fw: str) -> None:
        canon = canonicalize_route(method, full)
        if canon is None:
            return
        key = (line_no, canon.key)
        if key not in seen:
            seen.add(key)
            out.append(HttpRouteHandler(rel_path, line_no, canon.method, canon.path, canon.key, hname, fw))

    router_prefixes: dict[str, str] = {}
    for m_r in _PY_ROUTER_ASSIGN_RE.finditer(clean):
        m_p = _PY_PREFIX_ARG_RE.search(m_r.group(2))
        if m_p:
            router_prefixes[m_r.group(1)] = m_p.group(2)

    def _prefixes_for(raw_var: str) -> list[str]:
        base_var = raw_var.removeprefix("self.")
        local_pref = router_prefixes.get(base_var, "")
        mounts = (extra_router_prefixes or {}).get(base_var, ())
        return [join_route_prefix(m, local_pref) for m in mounts] if mounts else [local_pref]

    for m_fast in _PY_FASTAPI_RE.finditer(clean):
        open_p = clean.find("(", m_fast.start())
        close_p = _close_paren_offset(clean, open_p)
        end_idx = clean.count("\n", 0, max(close_p, m_fast.end()))
        hname, hline = _next_def_name(lines, end_idx, _PY_DEF_RE)
        if hname is None:
            start_idx = clean.count("\n", 0, m_fast.start())
            hname, hline = _next_def_name(lines, start_idx, _PY_DEF_RE)
        for pref in _prefixes_for(m_fast.group(1)):
            _add(hline, m_fast.group(2).upper(), join_route_prefix(pref, m_fast.group(4)), hname, "fastapi")

    for m_flask in _PY_FLASK_ROUTE_RE.finditer(clean):
        idx = clean.count("\n", 0, m_flask.start())
        end_idx = clean.count("\n", 0, m_flask.end())
        m_meths = _PY_METHODS_ARG_RE.search(m_flask.group(4) or "")
        methods = re.findall(r"['\"]([A-Za-z]+)['\"]", m_meths.group(1)) if m_meths else ["GET"]
        hname, hline = _next_def_name(lines, end_idx, _PY_DEF_RE)
        if hname is None:
            hname, hline = _next_def_name(lines, idx, _PY_DEF_RE)
        for pref in _prefixes_for(m_flask.group(1)):
            full = join_route_prefix(pref, m_flask.group(3))
            for meth in methods:
                _add(hline, meth.upper(), full, hname, "flask")

    for m_add in _PY_ADD_API_ROUTE_RE.finditer(clean):
        rvar, sub_path, handler_expr, tail = m_add.group(1), m_add.group(3), m_add.group(4), m_add.group(5) or ""
        lineno = clean.count("\n", 0, m_add.start()) + 1
        m_meths = _PY_METHODS_ARG_RE.search(tail)
        methods = re.findall(r"['\"]([A-Za-z]+)['\"]", m_meths.group(1)) if m_meths else ["GET"]
        hname = handler_expr.rsplit(".", 1)[-1]
        for pref in _prefixes_for(rvar):
            full = join_route_prefix(pref, sub_path)
            for meth in methods:
                _add(lineno, meth.upper(), full, hname, "fastapi")

    _extract_py_aiohttp_routes(clean, _add)
    return out


_PY_FROM_IMPORT_RE = re.compile(r"^[ \t]*from[ \t]+([A-Za-z0-9_.]+)[ \t]+import[ \t]+(.+)$", re.MULTILINE)


def extract_python_project_routes(files: list[tuple[str, str]]) -> list[HttpRouteHandler]:
    """Trích route Python toàn dự án, ghép `app.include_router(sub_router, prefix='/api')` xuyên tệp."""
    # Tìm các lời gọi `include_router(target, prefix=...)` cùng ánh xạ import trong từng tệp.
    # Ánh xạ `(module_stem, orig_var)` hoặc `var_name` -> set[prefix]
    by_mod_var: dict[tuple[str, str], list[str]] = {}
    by_var: dict[str, list[str]] = {}

    for _rel, text in files:
        if "include_router" not in text and "register_blueprint" not in text:
            continue
        clean = strip_comments(text, "python")
        imported_from: dict[str, tuple[str, str]] = {}  # local_name -> (mod_leaf, orig_name)
        for mf in _PY_FROM_IMPORT_RE.finditer(clean):
            mod = mf.group(1).strip(".")
            mod_leaf = mod.rsplit(".", 1)[-1]
            for item in mf.group(2).split(","):
                item = item.strip().strip("()")
                if not item or item == "*":
                    continue
                if " as " in item:
                    orig, local = [p.strip() for p in item.split(" as ", 1)]
                else:
                    orig = local = item
                imported_from[local] = (mod_leaf, orig)

        for mi in _PY_INCLUDE_ROUTER_RE.finditer(clean):
            target_expr = mi.group(1).strip()
            m_pref = _PY_PREFIX_ARG_RE.search(mi.group(2) or "")
            if not m_pref:
                continue
            pref = m_pref.group(2)
            if "." in target_expr:
                mod_leaf, var_name = target_expr.rsplit(".", 1)
                mod_leaf = mod_leaf.rsplit(".", 1)[-1]
                bucket = by_mod_var.setdefault((mod_leaf, var_name), [])
                if pref not in bucket:
                    bucket.append(pref)
            elif target_expr in imported_from:
                mod_leaf, orig = imported_from[target_expr]
                bucket = by_mod_var.setdefault((mod_leaf, orig), [])
                if pref not in bucket:
                    bucket.append(pref)
            else:
                bucket = by_var.setdefault(target_expr, [])
                if pref not in bucket:
                    bucket.append(pref)

    out: list[HttpRouteHandler] = []
    for rel, text in files:
        stem = rel.rsplit("/", 1)[-1].rsplit(".", 1)[0]
        extra: dict[str, tuple[str, ...]] = {}
        for var_name, prefs in by_var.items():
            extra[var_name] = tuple(prefs)
        for (mod_leaf, var_name), prefs in by_mod_var.items():
            if mod_leaf == stem:
                extra[var_name] = tuple(prefs)
        out.extend(_extract_python_routes(rel, text, extra_router_prefixes=extra or None))
    return out


def extract_go_project_routes(files: list[tuple[str, str]]) -> list[HttpRouteHandler]:
    """Route Go toàn dự án: ghép prefix `Group(...)` truyền qua hàm đăng ký ở tệp/package khác."""
    return [
        HttpRouteHandler(
            rel, m.line, m.method, m.canon_path, m.route_key, m.handler_name, m.framework,
            middlewares=m.middlewares,
        )
        for rel, m in resolve_go_project_routes(files)
    ]


def _extract_go_routes(rel_path: str, text: str) -> list[HttpRouteHandler]:
    return [
        HttpRouteHandler(
            rel_path, m.line, m.method, m.canon_path, m.route_key, m.handler_name, m.framework,
            middlewares=m.middlewares,
        )
        for m in extract_go_server_routes(text)
    ]


def _extract_csharp_routes(rel_path: str, text: str) -> list[HttpRouteHandler]:
    if not _CS_ROUTE_PRECHECK_RE.search(text):
        return []
    clean = strip_comments(text, "csharp")
    lines = clean.splitlines()
    out: list[HttpRouteHandler] = []
    cls_match = _CS_CLASS_RE.search(clean)
    ctrl_slug = ""
    if cls_match:
        cname = cls_match.group(1)
        ctrl_slug = cname[:-10].lower() if cname.endswith("Controller") else cname.lower()
    prefix = ""
    for idx, line in enumerate(lines):
        m_route = _CS_ROUTE_ATTR_RE.search(line)
        if m_route:
            raw_prefix = m_route.group(1).replace("[controller]", ctrl_slug)
            # Chỉ coi là prefix cấp class nếu đứng trước khai báo class
            if cls_match is None or idx < clean.count("\n", 0, cls_match.start()) + 2:
                prefix = raw_prefix
                continue
        m_http = _CS_HTTP_ATTR_RE.search(line)
        if m_http:
            sub = (m_http.group(2) or "").replace("[controller]", ctrl_slug)
            full = join_route_prefix(prefix, sub)
            canon = canonicalize_route(m_http.group(1).upper(), full)
            if canon:
                hname, hline = _next_def_name(lines, idx, _CS_METHOD_RE)
                out.append(HttpRouteHandler(rel_path, hline, canon.method, canon.path, canon.key, hname, "aspnet"))
    return out


def _extract_spring_routes(rel_path: str, text: str, language: str = "java") -> list[HttpRouteHandler]:
    return [
        HttpRouteHandler(rel_path, m.line, m.method, m.canon_path, m.route_key, m.handler_name, m.framework)
        for m in extract_jvm_server_routes(text, language)
    ]


def _extract_php_routes(rel_path: str, text: str) -> list[HttpRouteHandler]:
    return [
        HttpRouteHandler(
            rel_path,
            m.line,
            m.method,
            m.canon_path,
            m.route_key,
            m.handler_name,
            m.framework,
            handler_owner=m.handler_owner,
        )
        for m in extract_php_server_routes(rel_path, text)
    ]


def _extract_swift_routes(rel_path: str, text: str) -> list[HttpRouteHandler]:
    return [
        HttpRouteHandler(
            rel_path,
            m.line,
            m.method,
            m.canon_path,
            m.route_key,
            m.handler_name,
            m.framework,
            handler_owner=m.handler_owner,
            middlewares=m.middlewares,
        )
        for m in extract_swift_server_routes(rel_path, text)
    ]


def _extract_ruby_routes(rel_path: str, text: str) -> list[HttpRouteHandler]:
    return [
        HttpRouteHandler(
            rel_path,
            m.line,
            m.method,
            m.canon_path,
            m.route_key,
            m.handler_name,
            m.framework,
            handler_owner=m.handler_owner,
        )
        for m in extract_ruby_server_routes(rel_path, text)
    ]


def _extract_rust_routes(rel_path: str, text: str) -> list[HttpRouteHandler]:
    return [
        HttpRouteHandler(
            rel_path,
            m.line,
            m.method,
            m.canon_path,
            m.route_key,
            m.handler_name,
            m.framework,
            handler_owner=m.handler_owner,
        )
        for m in extract_rust_server_routes(rel_path, text)
    ]


_OPENAPI_SERVER_URL_RE = re.compile(r"""^\s*-?\s*url\s*:\s*['"]?([^'"\s#]+)""")


def _openapi_base_path(url: str | None) -> str:
    """Phần path của `servers[0].url` (`http://host:9966/petclinic/api` → `/petclinic/api`); biến `{x}` bị bỏ."""
    if not url:
        return ""
    path = url.split("://", 1)[1] if "://" in url else url
    if "://" in url:
        path = path[path.find("/"):] if "/" in path else ""
    path = path.split("?", 1)[0].rstrip("/")
    if not path.startswith("/") or "{" in path:
        return ""
    return path


def _extract_openapi_routes(rel_path: str, text: str, language: str) -> list[HttpRouteHandler]:
    if "openapi" not in text.lower() and "swagger" not in text.lower():
        return []
    if language == "json":
        return _openapi_json_routes(rel_path, text)
    return _openapi_yaml_routes(rel_path, text)


def _openapi_json_routes(rel_path: str, text: str) -> list[HttpRouteHandler]:
    out: list[HttpRouteHandler] = []
    try:
        doc = json.loads(text)
    except ValueError:
        return []
    paths = doc.get("paths") if isinstance(doc, dict) else None
    if not isinstance(paths, dict):
        return []
    servers = doc.get("servers") if isinstance(doc, dict) else None
    first = servers[0] if isinstance(servers, list) and servers and isinstance(servers[0], dict) else {}
    base = _openapi_base_path(str(first.get("url") or "")) or str(doc.get("basePath") or "").rstrip("/")
    for raw_path, ops in paths.items():
        if not isinstance(ops, dict):
            continue
        for method, meta in ops.items():
            m_up = str(method).upper()
            if m_up not in CANON_METHODS:
                continue
            canon = canonicalize_route(m_up, join_route_prefix(base, str(raw_path)))
            if canon:
                op_id = str(meta.get("operationId")) if isinstance(meta, dict) and meta.get("operationId") else None
                out.append(HttpRouteHandler(rel_path, 1, canon.method, canon.path, canon.key, op_id, "openapi"))
    return out


def _openapi_yaml_routes(rel_path: str, text: str) -> list[HttpRouteHandler]:
    out: list[HttpRouteHandler] = []
    # YAML OpenAPI gọn nhẹ không cần phụ thuộc ngoài: `paths` → method → `operationId`, cộng base path của `servers`.
    lines = text.splitlines()
    base = ""
    in_paths = in_servers = False
    path_indent: int | None = None
    cur_path: str | None = None
    pending: list[tuple[int, str, str, str]] = []  # (dòng, method, path, route_key) chờ operationId
    op_ids: dict[int, str] = {}
    cur_op_idx: int | None = None
    for idx, line in enumerate(lines):
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(line) - len(line.lstrip(" "))
        if indent == 0:
            if stripped.startswith("basePath:") and not base:
                bp = stripped.split(":", 1)[1].strip().strip("'\"")
                if bp.startswith("/"):
                    base = bp.rstrip("/")
            in_paths = stripped.startswith("paths:")
            in_servers = stripped.startswith("servers:")
            path_indent = None
            cur_path = None
            cur_op_idx = None
            continue
        if in_servers and not base:
            m_url = _OPENAPI_SERVER_URL_RE.match(line)
            if m_url:
                base = _openapi_base_path(m_url.group(1))
            continue
        if not in_paths:
            continue
        unquoted_key = stripped[:-1].strip().strip("'\"") if stripped.endswith(":") else ""
        if unquoted_key.startswith("/") and (path_indent is None or indent <= path_indent):
            path_indent = indent
            cur_path = unquoted_key
            cur_op_idx = None
        elif cur_path and path_indent is not None and indent > path_indent and ":" in stripped:
            cand = stripped.split(":", 1)[0].strip().strip("'\"").upper()
            if cand in CANON_METHODS:
                pending.append((idx + 1, cand, cur_path, ""))
                cur_op_idx = len(pending) - 1
            elif cur_op_idx is not None and stripped.startswith("operationId:"):
                op_ids[cur_op_idx] = stripped.split(":", 1)[1].strip().strip("'\"")
    for i, (lineno, method, raw_path, _) in enumerate(pending):
        canon = canonicalize_route(method, join_route_prefix(base, raw_path))
        if canon:
            out.append(HttpRouteHandler(rel_path, lineno, canon.method, canon.path, canon.key, op_ids.get(i), "openapi"))
    return out


def extract_server_http_routes(rel_path: str, text: str, language: str) -> list[HttpRouteHandler]:
    """Trích các route server HTTP và tên handler tương ứng từ `text`."""
    if language in ("typescript", "javascript"):
        return _extract_ts_js_routes(rel_path, text)
    if language == "python":
        return _extract_python_routes(rel_path, text)
    if language == "go":
        return _extract_go_routes(rel_path, text)
    if language == "csharp":
        return _extract_csharp_routes(rel_path, text)
    if language in ("java", "kotlin"):
        return _extract_spring_routes(rel_path, text, language)
    if language == "php":
        return _extract_php_routes(rel_path, text)
    if language == "swift":
        return _extract_swift_routes(rel_path, text)
    if language == "ruby":
        return _extract_ruby_routes(rel_path, text)
    if language == "rust":
        return _extract_rust_routes(rel_path, text)
    if language in ("yaml", "json"):
        return _extract_openapi_routes(rel_path, text, language)
    return []
