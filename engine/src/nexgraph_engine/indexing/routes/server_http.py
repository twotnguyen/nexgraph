"""Trích các route server HTTP từ mã nguồn backend và OpenAPI (W2.6, 0 USD, tất định).

Hỗ trợ: NestJS (`@Controller` + `@Get`/`@Post`...), Express/Fastify/Hono (`app.get`, `router.post`),
FastAPI/Flask (`@app.get`, `@router.post`, `@app.route`), Go (`router.GET`, `http.HandleFunc`),
ASP.NET Core (`[Route]` + `[HttpGet]`), Spring (`@RequestMapping` + `@GetMapping`), và OpenAPI YAML/JSON.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass

from nexgraph_engine.indexing.routes.canonical import CANON_METHODS, canonicalize_route, join_route_prefix
from nexgraph_engine.indexing.routes.lang_go import extract_go_server_routes, resolve_go_project_routes
from nexgraph_engine.indexing.routes.lang_jvm import extract_jvm_server_routes
from nexgraph_engine.indexing.routes.lang_php import extract_php_server_routes
from nexgraph_engine.indexing.routes.lang_ruby import extract_ruby_server_routes
from nexgraph_engine.indexing.routes.lang_rust import extract_rust_server_routes
from nexgraph_engine.indexing.routes.lang_swift import extract_swift_server_routes

_NEST_CONTROLLER_RE = re.compile(r"""@Controller\s*\(\s*(?:['"`]([^'"`]*)['"`])?\s*\)""")
_NEST_ROUTE_RE = re.compile(
    r"""@(Get|Post|Put|Patch|Delete|Head|Options|All)\s*\(\s*(?:['"`]([^'"`]*)['"`])?\s*\)"""
)
_TS_METHOD_DEF_RE = re.compile(r"""^\s*(?:public\s+|private\s+|protected\s+)?(?:async\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(""")

_EXPRESS_RE = re.compile(
    r"""\b(?:app|router|server|fastify|api)\s*\.\s*(get|post|put|patch|delete|head|options|all)\s*\(\s*(['"`])([^'"`\n]+)\2""",
    re.IGNORECASE,
)

_PY_ROUTER_PREFIX_RE = re.compile(r"""(?:APIRouter|Blueprint)\s*\([^)]*?\b(?:prefix|url_prefix)\s*=\s*(['"])([^'"\n]+)\1""")
_PY_FASTAPI_RE = re.compile(
    r"""@(?!(?:mock|patch)\.)[A-Za-z_][A-Za-z0-9_]*\s*\.\s*(get|post|put|patch|delete|head|options)\s*\(\s*(['"])([^'"\n]*)\2""",
    re.IGNORECASE,
)
_PY_FLASK_ROUTE_RE = re.compile(
    r"""@[A-Za-z_][A-Za-z0-9_]*\s*\.\s*route\s*\(\s*(['"])([^'"\n]+)\1([^)\n]*)\)"""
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


def _extract_ts_js_routes(rel_path: str, text: str) -> list[HttpRouteHandler]:
    lines = text.splitlines()
    out: list[HttpRouteHandler] = []
    controller_prefix = ""
    for idx, line in enumerate(lines):
        m_ctrl = _NEST_CONTROLLER_RE.search(line)
        if m_ctrl:
            controller_prefix = m_ctrl.group(1) or ""
            continue
        m_nest = _NEST_ROUTE_RE.search(line)
        if m_nest:
            method = m_nest.group(1).upper()
            sub = m_nest.group(2) or ""
            full = join_route_prefix(controller_prefix, sub)
            canon = canonicalize_route(method, full)
            if canon:
                hname, hline = _next_def_name(lines, idx, _TS_METHOD_DEF_RE)
                out.append(HttpRouteHandler(rel_path, hline, canon.method, canon.path, canon.key, hname, "nestjs"))
            continue
        for m_exp in _EXPRESS_RE.finditer(line):
            canon = canonicalize_route(m_exp.group(1).upper(), m_exp.group(3))
            if canon:
                out.append(HttpRouteHandler(rel_path, idx + 1, canon.method, canon.path, canon.key, None, "express"))
    return out


def _extract_python_routes(rel_path: str, text: str) -> list[HttpRouteHandler]:
    lines = text.splitlines()
    out: list[HttpRouteHandler] = []
    m_pref = _PY_ROUTER_PREFIX_RE.search(text)
    prefix = m_pref.group(2) if m_pref else ""
    for idx, line in enumerate(lines):
        m_fast = _PY_FASTAPI_RE.search(line)
        if m_fast:
            full = join_route_prefix(prefix, m_fast.group(3))
            canon = canonicalize_route(m_fast.group(1).upper(), full)
            if canon:
                hname, hline = _next_def_name(lines, idx, _PY_DEF_RE)
                out.append(HttpRouteHandler(rel_path, hline, canon.method, canon.path, canon.key, hname, "fastapi"))
            continue
        m_flask = _PY_FLASK_ROUTE_RE.search(line)
        if m_flask:
            full = join_route_prefix(prefix, m_flask.group(2))
            m_meths = _PY_METHODS_ARG_RE.search(m_flask.group(3) or "")
            methods = re.findall(r"['\"]([A-Za-z]+)['\"]", m_meths.group(1)) if m_meths else ["GET"]
            hname, hline = _next_def_name(lines, idx, _PY_DEF_RE)
            for meth in methods:
                canon = canonicalize_route(meth.upper(), full)
                if canon:
                    out.append(HttpRouteHandler(rel_path, hline, canon.method, canon.path, canon.key, hname, "flask"))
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
        HttpRouteHandler(rel_path, m.line, m.method, m.canon_path, m.route_key, m.handler_name, m.framework)
        for m in extract_go_server_routes(text)
    ]


def _extract_csharp_routes(rel_path: str, text: str) -> list[HttpRouteHandler]:
    lines = text.splitlines()
    out: list[HttpRouteHandler] = []
    cls_match = _CS_CLASS_RE.search(text)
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
            if cls_match is None or idx < text.count("\n", 0, cls_match.start()) + 2:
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
            in_paths = stripped.startswith("paths:")
            in_servers = stripped.startswith("servers:")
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
        if indent <= 2 and stripped.startswith("/") and stripped.endswith(":"):
            cur_path = stripped[:-1].strip().strip("'\"")
            cur_op_idx = None
        elif cur_path and indent <= 4 and ":" in stripped:
            cand = stripped.split(":", 1)[0].strip().upper()
            cur_op_idx = None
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
