"""Trích xuất route HTTP server (Spring MVC/Boot, Ktor) và client (Retrofit, Ktor Client) cho Java & Kotlin."""
from __future__ import annotations

import re
from dataclasses import dataclass

from nexgraph_engine.indexing.routes.canonical import CANON_METHODS, canonicalize_route, join_route_prefix

# --- Spring MVC / Boot ---
_SPRING_CLASS_RE = re.compile(r"\b(?:class|interface|object)\s+([A-Za-z_][A-Za-z0-9_]*)\b")
_SPRING_REQ_MAP_RE = re.compile(r"@RequestMapping\b(?:\s*\(([^)]*)\))?")
_SPRING_SHORT_MAP_RE = re.compile(
    r"@(Get|Post|Put|Patch|Delete)Mapping\b(?:\s*\(([^)]*)\))?"
)
_SPRING_METHOD_ATTR_RE = re.compile(r"\bmethod\s*=\s*(?:\{([^}]*)\}|\[([^\]]*)\]|([A-Za-z0-9_.]+))")
_SPRING_PATH_ATTR_RE = re.compile(
    r"""\b(?:value|path)\s*=\s*(?:\{([^}]*)\}|\[([^\]]*)\]|"([^"\n]*)")"""
)
_SPRING_REQ_METHOD_TOKEN_RE = re.compile(r"(?:RequestMethod\.)?(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b")
_QUOTED_STR_RE = re.compile(r'"([^"\n]*)"')

_KT_FUN_DEF_RE = re.compile(
    r"""^\s*(?:(?:public|private|protected|internal|override|open|suspend|inline|operator|tailrec|actual|expect)\s+)*"""
    r"""fun\s+(?:<[^>]+>\s+)?(?:[A-Za-z_][A-Za-z0-9_.]*\.)?([A-Za-z_][A-Za-z0-9_]*)\s*\("""
)
_JAVA_METHOD_DEF_RE = re.compile(
    r"""^\s*(?:(?:public|private|protected|static|final|synchronized|abstract|default|native)\s+)*"""
    r"""(?:<[^>\n]+>\s+)?(?:[A-Za-z_][A-Za-z0-9_<>,.\[\]\s?]*?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\("""
)
_JAVA_NON_METHOD_KEYWORDS = frozenset({"if", "for", "while", "switch", "catch", "return", "new", "throw", "class", "interface"})

# --- Ktor Server ---
_KTOR_IMPORT_OR_API_RE = re.compile(r"\bio\.ktor\.server\b|\brouting\s*\{|\bfun\s+(?:[A-Za-z0-9_.]+\.)?Rout(?:e|ing)\.")
_KTOR_ROUTING_OPEN_RE = re.compile(r"\brouting\s*\{")
_KTOR_ROUTE_OPEN_RE = re.compile(r"""\broute\s*\(\s*(?:path\s*=\s*)?"([^"\n]*)"\s*\)\s*\{""")
_KTOR_FUN_ROUTE_EXT_RE = re.compile(r"\bfun\s+(?:[A-Za-z0-9_.]+\.)?Rout(?:e|ing)\.([A-Za-z_][A-Za-z0-9_]*)\s*\(")
_KTOR_HTTP_CALL_RE = re.compile(
    r"""\b(get|post|put|patch|delete|head|options)\s*(?:\(\s*(?:path\s*=\s*)?"([^"\n]*)"\s*\))?\s*\{"""
)

# --- Retrofit & Ktor Client ---
_RETROFIT_ANN_RE = re.compile(
    r"""@(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s*\(\s*(?:value\s*=\s*)?"([^"\n]+)"\s*\)"""
)
_KTOR_CLIENT_CALL_RE = re.compile(
    r"""\b(?:client|httpClient|apiClient|ktorClient)\s*\.\s*(get|post|put|patch|delete|head|options)\s*\(\s*([^,\)\n]+)"""
)
_KTOR_CLIENT_HINT_RE = re.compile(r"\bio\.ktor\.client\b|\bHttpClient\b")
_KT_CONST_STR_RE = re.compile(
    r"""^\s*(?:(?:public|private|internal|const|final|static)\s+)*(?:val|var|String)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*String\??)?\s*=\s*"([^"\n]+)" """,
    re.MULTILINE | re.VERBOSE,
)


@dataclass(frozen=True)
class JvmRouteMatch:
    line: int
    method: str
    canon_path: str
    route_key: str
    handler_name: str | None
    framework: str


@dataclass(frozen=True)
class JvmClientCallMatch:
    line: int
    method: str
    canon_path: str
    route_key: str
    raw_url: str
    library: str


def _extract_spring_paths(args: str | None) -> list[str]:
    if not args or not args.strip():
        return [""]
    m_attr = _SPRING_PATH_ATTR_RE.search(args)
    if m_attr:
        raw_block = m_attr.group(1) or m_attr.group(2)
        if raw_block is not None:
            found = _QUOTED_STR_RE.findall(raw_block)
            return found if found else [""]
        return [m_attr.group(3) or ""]
    # Bỏ qua phần `method = ...`, chỉ lấy literal đầu tiên hoặc mảng `{...}` / `[...]` ở đầu
    cleaned = _SPRING_METHOD_ATTR_RE.sub("", args).strip()
    if not cleaned:
        return [""]
    found = _QUOTED_STR_RE.findall(cleaned)
    return found if found else [""]


def _extract_spring_methods(args: str | None) -> list[str]:
    if not args:
        return ["ANY"]
    m_meth = _SPRING_METHOD_ATTR_RE.search(args)
    if not m_meth:
        return ["ANY"]
    raw_block = m_meth.group(1) or m_meth.group(2) or m_meth.group(3) or ""
    methods = [m.upper() for m in _SPRING_REQ_METHOD_TOKEN_RE.findall(raw_block) if m.upper() in CANON_METHODS]
    return methods if methods else ["ANY"]


def _next_jvm_handler(lines: list[str], start_idx: int, language: str) -> tuple[str | None, int]:
    """Tìm tên hàm/phương thức Java hoặc Kotlin đứng ngay sau annotation."""
    paren_depth = 0
    in_block_comment = False
    for offset in range(0, min(14, len(lines) - start_idx)):
        idx = start_idx + offset
        raw = lines[idx]
        stripped = raw.strip()
        if not stripped:
            continue
        if in_block_comment:
            if "*/" in stripped:
                in_block_comment = False
            continue
        if stripped.startswith("/*"):
            if "*/" not in stripped[2:]:
                in_block_comment = True
            continue
        if stripped.startswith("//"):
            continue
        if offset == 0 or paren_depth > 0 or stripped.startswith("@"):
            paren_depth += stripped.count("(") - stripped.count(")")
            paren_depth = max(0, paren_depth)
            if offset > 0 and paren_depth == 0 and not stripped.startswith("@") and not stripped.endswith(")"):
                pass
            else:
                continue
        if language == "kotlin":
            m_kt = _KT_FUN_DEF_RE.match(raw)
            if m_kt:
                return m_kt.group(1), idx + 1
        m_java = _JAVA_METHOD_DEF_RE.match(raw)
        if m_java:
            name = m_java.group(1)
            if name not in _JAVA_NON_METHOD_KEYWORDS:
                return name, idx + 1
        if _SPRING_CLASS_RE.search(raw):
            break
    return None, start_idx + 1


def _annotation_precedes_class(lines: list[str], start_idx: int) -> bool:
    for offset in range(1, min(6, len(lines) - start_idx)):
        stripped = lines[start_idx + offset].strip()
        if not stripped or stripped.startswith(("@", "//", "/*", "*")):
            continue
        return bool(_SPRING_CLASS_RE.search(stripped))
    return False


def _inside_string_literal(line: str, pos: int) -> bool:
    """`True` khi vị trí `pos` nằm trong chuỗi `"..."` chưa đóng (bỏ qua `\\"` đã escape)."""
    in_str = False
    i = 0
    while i < pos:
        ch = line[i]
        if ch == "\\" and in_str:
            i += 2
            continue
        if ch == '"':
            in_str = not in_str
        i += 1
    return in_str


def _extract_spring_routes(text: str, language: str) -> list[JvmRouteMatch]:
    if "Mapping" not in text and "@RestController" not in text and "@Controller" not in text:
        return []
    lines = text.splitlines()
    out: list[JvmRouteMatch] = []
    class_stack: list[tuple[int, list[str]]] = []
    pending_class_prefixes: list[str] | None = None
    brace_depth = 0

    for idx, line in enumerate(lines):
        stripped = line.strip()
        if stripped.startswith(("//", "/*", "*")):
            brace_depth += line.count("{") - line.count("}")
            while class_stack and brace_depth < class_stack[-1][0]:
                class_stack.pop()
            continue

        # Phát hiện @RequestMapping cấp class hoặc cấp method
        m_req = _SPRING_REQ_MAP_RE.search(line)
        if m_req and _inside_string_literal(line, m_req.start()):
            m_req = None
        if m_req:
            args = m_req.group(1)
            paths = _extract_spring_paths(args)
            if _annotation_precedes_class(lines, idx):
                pending_class_prefixes = paths
            else:
                prefixes = class_stack[-1][1] if class_stack else [""]
                methods = _extract_spring_methods(args)
                hname, hline = _next_jvm_handler(lines, idx, language)
                for pref in prefixes:
                    for sub in paths:
                        full = join_route_prefix(pref, sub)
                        for meth in methods:
                            canon = canonicalize_route(meth, full)
                            if canon:
                                out.append(JvmRouteMatch(hline, canon.method, canon.path, canon.key, hname, "spring"))

        for m_short in _SPRING_SHORT_MAP_RE.finditer(line):
            if _inside_string_literal(line, m_short.start()):
                continue
            meth = m_short.group(1).upper()
            paths = _extract_spring_paths(m_short.group(2))
            prefixes = class_stack[-1][1] if class_stack else [""]
            hname, hline = _next_jvm_handler(lines, idx, language)
            for pref in prefixes:
                for sub in paths:
                    full = join_route_prefix(pref, sub)
                    canon = canonicalize_route(meth, full)
                    if canon:
                        out.append(JvmRouteMatch(hline, canon.method, canon.path, canon.key, hname, "spring"))

        if _SPRING_CLASS_RE.search(line):
            open_braces = line.count("{")
            target_depth = brace_depth + (1 if open_braces > 0 else 0)
            class_stack.append((target_depth, pending_class_prefixes or [""]))
            pending_class_prefixes = None

        brace_depth += line.count("{") - line.count("}")
        while class_stack and brace_depth < class_stack[-1][0]:
            class_stack.pop()

    return out


def _extract_ktor_server_routes(text: str) -> list[JvmRouteMatch]:
    if not _KTOR_IMPORT_OR_API_RE.search(text):
        return []
    lines = text.splitlines()
    out: list[JvmRouteMatch] = []
    # Ngăn xếp (brace_depth, current_prefix, is_ktor_scope, handler_name)
    scope_stack: list[tuple[int, str, bool, str | None]] = []
    brace_depth = 0
    in_block_comment = False

    for idx, line in enumerate(lines):
        stripped = line.strip()
        if in_block_comment:
            if "*/" in stripped:
                in_block_comment = False
            continue
        if stripped.startswith("/*"):
            if "*/" not in stripped[2:]:
                in_block_comment = True
            continue
        if stripped.startswith("//"):
            continue

        cur_prefix = scope_stack[-1][1] if scope_stack else ""
        in_ktor = any(s[2] for s in scope_stack)
        cur_handler = next((s[3] for s in reversed(scope_stack) if s[3]), None)

        m_fun_ext = _KTOR_FUN_ROUTE_EXT_RE.search(line)
        m_routing = _KTOR_ROUTING_OPEN_RE.search(line)
        m_route = _KTOR_ROUTE_OPEN_RE.search(line)
        m_http = _KTOR_HTTP_CALL_RE.search(line)

        if m_http and (in_ktor or m_routing is not None or m_route is not None):
            meth = m_http.group(1).upper()
            sub = m_http.group(2) or ""
            full = join_route_prefix(cur_prefix, sub)
            canon = canonicalize_route(meth, full)
            if canon:
                out.append(JvmRouteMatch(idx + 1, canon.method, canon.path, canon.key, cur_handler, "ktor"))

        opens = line.count("{")
        closes = line.count("}")
        new_depth = brace_depth + opens - closes

        if m_route and opens > closes:
            sub = m_route.group(1) or ""
            scope_stack.append((brace_depth + opens, join_route_prefix(cur_prefix, sub), True, cur_handler))
        elif m_routing and opens > closes:
            scope_stack.append((brace_depth + opens, cur_prefix, True, cur_handler))
        elif m_fun_ext and opens > closes:
            scope_stack.append((brace_depth + opens, cur_prefix, True, m_fun_ext.group(1)))

        brace_depth = new_depth
        while scope_stack and brace_depth < scope_stack[-1][0]:
            scope_stack.pop()

    return out


def extract_jvm_server_routes(text: str, language: str) -> list[JvmRouteMatch]:
    """Trích route Spring MVC/Boot (Java/Kotlin) và Ktor (Kotlin)."""
    if language not in ("java", "kotlin"):
        return []
    routes = _extract_spring_routes(text, language)
    if language == "kotlin":
        routes.extend(_extract_ktor_server_routes(text))
    return routes


def extract_jvm_client_calls(text: str, language: str) -> list[JvmClientCallMatch]:
    """Trích lời gọi Retrofit (`@GET`/`@POST`...) và Ktor Client (`client.get(...)`) cho Java/Kotlin."""
    if language not in ("java", "kotlin"):
        return []
    out: list[JvmClientCallMatch] = []
    seen: set[tuple[int, str]] = set()

    consts: dict[str, str] = {m.group(1): m.group(2) for m in _KT_CONST_STR_RE.finditer(text)}

    # 1. Retrofit interface annotations (@GET("orders/{id}"), @POST("/api/orders"))
    is_spring = "@RestController" in text or "@Controller" in text
    if not is_spring and ("retrofit" in text.lower() or "interface " in text):
        for m in _RETROFIT_ANN_RE.finditer(text):
            meth = m.group(1).upper()
            raw = m.group(2).strip()
            path = raw if raw.startswith(("/", "http://", "https://")) else f"/{raw}"
            canon = canonicalize_route(meth, path)
            if canon is None:
                continue
            line = text.count("\n", 0, m.start()) + 1
            key = (line, canon.key)
            if key not in seen:
                seen.add(key)
                out.append(JvmClientCallMatch(line, canon.method, canon.path, canon.key, raw, "retrofit"))

    # 2. Ktor client (`client.get("/api/...")`, `httpClient.post(...)`)
    has_ktor_client = bool(_KTOR_CLIENT_HINT_RE.search(text))
    for m in _KTOR_CLIENT_CALL_RE.finditer(text):
        meth = m.group(1).upper()
        arg = m.group(2).strip()
        if not (arg.startswith('"') and arg.endswith('"')):
            continue
        raw = arg[1:-1]
        # Gập hằng/interpolation `$id` hoặc `${API_BASE}/...`
        folded = re.sub(
            r"\$\{([^}]+)\}|\$([A-Za-z_][A-Za-z0-9_]*)",
            lambda mm: consts.get((mm.group(1) or mm.group(2) or "").strip(), "{}"),
            raw,
        )
        if not has_ktor_client and not folded.startswith(("/", "http://", "https://")):
            continue
        canon = canonicalize_route(meth, folded)
        if canon is None:
            continue
        line = text.count("\n", 0, m.start()) + 1
        key = (line, canon.key)
        if key not in seen:
            seen.add(key)
            out.append(JvmClientCallMatch(line, canon.method, canon.path, canon.key, raw, "ktor_client"))

    return out
