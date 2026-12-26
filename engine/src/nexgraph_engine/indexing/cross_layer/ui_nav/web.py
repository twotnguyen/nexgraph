"""React Router, Next.js và Vue Router/SFC.

Tách từ `ui_navigation_resolver.py`; xem docstring ở đó cho tổng quan.
"""
from __future__ import annotations

import json
import posixpath
import re
from pathlib import Path
from nexgraph_engine.core.schema.enums import Confidence
from nexgraph_engine.indexing.cross_layer.ui_nav.common import _CompIntent, _NavIntent, _UiCollector, _balanced_block, _join_routes, _line_of, _split_top_level_items


# --- React / Next.js patterns ---
_REACT_COMPONENT_DEF_RE = re.compile(
    r"""(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\s+([A-Z][A-Za-z0-9_$]*)\s*\(|(?:const|let)\s+([A-Z][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:React\.)?(?:memo|forwardRef)?\s*\()"""
)
_CREATE_ROUTER_RE = re.compile(
    r"\b(?:createBrowserRouter|createHashRouter|createMemoryRouter|useRoutes)\s*\(\s*\["
)
_JSX_ROUTE_OPEN_RE = re.compile(r"<Route\b([^>]*?)(/?)>", re.DOTALL)
_JSX_LINK_TO_RE = re.compile(
    r"""<(?:Link|NavLink|Navigate)\b[^>]*?\bto\s*=\s*(?:\{\s*)?(['"`])([^'"`]+)\1"""
)
_JSX_LINK_HREF_RE = re.compile(
    r"""<Link\b[^>]*?\bhref\s*=\s*(?:\{\s*)?(['"`])([^'"`]+)\1"""
)
_NAVIGATE_CALL_RE = re.compile(
    r"""\bnavigate\s*\(\s*(['"`])([^'"`]+)\1"""
)
_ROUTER_PUSH_RE = re.compile(
    r"""\b(?:router|history)\s*\.\s*(?:push|replace)\s*\(\s*(['"`])([^'"`]+)\1"""
)
_NEXT_REDIRECT_RE = re.compile(
    r"""\bredirect\s*\(\s*(['"`])([^'"`]+)\1"""
)
_JSX_TAG_RE = re.compile(r"<([A-Z][A-Za-z0-9_]*)\b(?:\s|/|>)")

_NEXT_APP_PAGE_RE = re.compile(r"(?:^|/)(?:src/)?app(?P<subpath>(?:/[^/]+)*)/page\.(?:[cm]?[jt]sx?)$")
_NEXT_PAGES_FILE_RE = re.compile(r"^(?:src/)?pages/(?P<subpath>.+)\.(?:[cm]?[jt]sx?)$")
_NEXT_DEFAULT_FN_RE = re.compile(
    r"\bexport\s+default\s+(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)"
)
_NEXT_DEFAULT_IDENT_RE = re.compile(r"\bexport\s+default\s+([A-Z][A-Za-z0-9_$]*)\s*;?")

_REACT_SKIP_COMPONENTS = frozenset({
    "Fragment",
    "Suspense",
    "StrictMode",
    "ErrorBoundary",
    "Outlet",
    "Routes",
    "Route",
    "Link",
    "NavLink",
    "Navigate",
    "RouterProvider",
    "BrowserRouter",
    "HashRouter",
    "MemoryRouter",
    "Provider",
    "QueryClientProvider",
    "HelmetProvider",
    "Toaster",
    "AuthGuard",
    "RoleGuard",
    "ProtectedRoute",
    "PrivateRoute",
})

# --- Vue Router & Vue SFC patterns ---
_VUE_CREATE_ROUTER_RE = re.compile(r"\b(?:createRouter|new\s+VueRouter)\s*\(\s*\{")
_VUE_ROUTES_PROP_RE = re.compile(r"\broutes\s*:\s*\[")
_VUE_DYNAMIC_IMPORT_RE = re.compile(r"""import\s*\(\s*['"]([^'"]+\.vue)['"]\s*\)""")
_VUE_TEMPLATE_BLOCK_RE = re.compile(r"<template\b[^>]*>([\s\S]*?)</template>", re.IGNORECASE)
_VUE_SCRIPT_BLOCK_RE = re.compile(r"<script\b[^>]*>([\s\S]*?)</script>", re.IGNORECASE)
_VUE_DEFINE_OPTIONS_NAME_RE = re.compile(
    r"""\bdefineOptions\s*\(\s*\{[^}]*?\bname\s*:\s*['"]([A-Za-z_][A-Za-z0-9_-]*)['"]"""
)
_VUE_EXPORT_DEFAULT_NAME_RE = re.compile(
    r"""\bexport\s+default\s+(?:defineComponent\s*\(\s*)?\{\s*(?:[^{};]*?\b)?name\s*:\s*['"]([A-Za-z_][A-Za-z0-9_-]*)['"]"""
)
_VUE_ROUTER_LINK_RE = re.compile(
    r"""<(?:router-link|RouterLink)\b[^>]*?\bto\s*=\s*(?:"([^"]+)"|'([^']+)')"""
)
_VUE_ROUTER_LINK_OBJ_RE = re.compile(
    r"""<(?:router-link|RouterLink)\b[^>]*?:to\s*=\s*"\{([^}]+)\}" """.rstrip()
)
_VUE_ROUTER_CALL_STR_RE = re.compile(
    r"""\b(?:\$?router)\s*\.\s*(?:push|replace)\s*\(\s*(['"`])([^'"`]+)\1"""
)
_VUE_ROUTER_CALL_OBJ_RE = re.compile(
    r"""\b(?:\$?router)\s*\.\s*(?:push|replace)\s*\(\s*\{([^}]+)\}"""
)
_VUE_TAG_RE = re.compile(r"<([A-Za-z][A-Za-z0-9_-]*)\b(?:\s|/|>)")
_VUE_BUILTIN_TAGS = frozenset({
    "template", "script", "style", "slot", "component", "transition", "transition-group",
    "keep-alive", "teleport", "suspense", "router-link", "router-view", "RouterLink", "RouterView",
    "div", "span", "p", "a", "ul", "ol", "li", "h1", "h2", "h3", "h4", "h5", "h6",
    "section", "article", "header", "footer", "nav", "main", "aside", "form", "input",
    "button", "label", "select", "option", "textarea", "table", "thead", "tbody", "tr",
    "th", "td", "img", "svg", "path", "circle", "rect", "br", "hr", "strong", "em", "i", "b",
})


_TS_TYPE_DECL_LINE_RE = re.compile(r"^\s*(?:export\s+)?(?:declare\s+)?(?:interface|type)\s+[A-Za-z_$]")
_GENERIC_PREV_CHARS = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_$.)]")


def _is_ts_generic_angle(text: str, lt_pos: int, match_end: int) -> bool:
    """True nếu `<Ident` là tham số kiểu TS (`useState<User>`, `React.FC<Props>`, `Array<Item>`) thay vì thẻ JSX."""
    # Kiểm tra ký tự có nghĩa ngay trước `<` (bỏ khoảng trắng ngang)
    j = lt_pos - 1
    while j >= 0 and text[j] in (" ", "\t"):
        j -= 1
    if j >= 0 and text[j] in _GENERIC_PREV_CHARS:
        # Cho phép `return <Comp />`, `case X: <Comp />`, `=> <Comp />`
        word_end = j + 1
        word_start = word_end
        while word_start > 0 and (text[word_start - 1].isalnum() or text[word_start - 1] in ("_", "$")):
            word_start -= 1
        prev_word = text[word_start:word_end]
        if prev_word not in ("return", "yield", "await", "else", "in", "of", "typeof"):
            return True
    # Nếu dòng là khai báo `interface`/`type` thì mọi `<Foo>` là generic
    line_start = text.rfind("\n", 0, lt_pos) + 1
    if _TS_TYPE_DECL_LINE_RE.match(text[line_start:lt_pos]):
        return True
    # Kiểm tra đóng `>` đi ngay sau tên kiểu và kế tiếp là `(` (vd `useState<User>()`) hoặc `,`/`=`/`|`/`&`
    tail = text[match_end - 1 : match_end + 80]
    if tail.startswith(">"):
        after_gt = tail[1:].lstrip(" \t")
        if after_gt.startswith(("(", ",", ";", "|", "&", ")", "]", "}", "=>")):
            return True
    return False


def _iter_real_jsx_tags(text: str):
    """Duyệt các thẻ JSX PascalCase thực sự, bỏ qua TS generic `<Type>` và dòng khai báo `interface`/`type`."""
    for m in _JSX_TAG_RE.finditer(text):
        if _is_ts_generic_angle(text, m.start(), m.end()):
            continue
        yield m


def _extract_jsx_screen_names(expr: str) -> list[str]:
    """Lấy tên component màn hình từ JSX `element={<Comp />}`; KHÔNG fallback về `<Navigate>`/`<Outlet>`."""
    return [
        m.group(1)
        for m in _iter_real_jsx_tags(expr)
        if m.group(1) not in _REACT_SKIP_COMPONENTS and not m.group(1).endswith("Props") and m.group(1) != "Props"
    ]


def _parse_js_router_array(
    collector: _UiCollector,
    rel: str,
    text: str,
    arr_body: str,
    arr_offset: int,
    parent_path: str,
    src_hint: str | None,
) -> None:
    for obj_body, rel_off in _split_top_level_items(arr_body):
        abs_off = arr_offset + rel_off
        line = _line_of(text, abs_off)
        pm = re.search(r"""\bpath\s*:\s*(['"`])([^'"`]+)\1""", obj_body)
        is_index = bool(re.search(r"\bindex\s*:\s*true\b", obj_body))
        raw_path = pm.group(2) if pm else ("" if is_index else None)
        full_path = _join_routes(parent_path, raw_path) if raw_path is not None else parent_path

        # Tách phần trước `children:` để tránh hút component của route con
        children_match = re.search(r"\bchildren\s*:\s*\[", obj_body)
        head = obj_body[: children_match.start()] if children_match else obj_body

        comp_names: list[str] = []
        em = re.search(r"\belement\s*:\s*(.+?)(?:,\s*[a-zA-Z_]+\s*:|$)", head, re.DOTALL)
        if em:
            comp_names = _extract_jsx_screen_names(em.group(1))
        if not comp_names:
            cm = re.search(r"\bComponent\s*:\s*([A-Z][A-Za-z0-9_]*)", head)
            if cm:
                comp_names = [cm.group(1)]

        if raw_path is not None and comp_names:
            # Ưu tiên component cuối (nếu được bọc trong AuthGuard/Layout) là screen chính
            target_name = comp_names[-1]
            t_rel, ls, le, b_nid = collector.resolve_screen_target(target_name, rel)
            collector.register_screen(
                rel=t_rel,
                name=target_name,
                route_path=full_path,
                route_name=None,
                framework="react_router",
                line_start=ls,
                line_end=le,
                backing_nid=b_nid,
            )
            collector.comp_intents.append(
                _CompIntent(
                    src_rel=rel,
                    line=line,
                    src_hint=src_hint,
                    target_name=target_name,
                    subtype="ui.react_router.route",
                    framework="react_router",
                    target_is_screen=True,
                )
            )

        if children_match:
            c_blk = _balanced_block(obj_body, children_match.end() - 1, "[", "]", limit=8000)
            if c_blk is not None:
                _parse_js_router_array(
                    collector,
                    rel,
                    text,
                    c_blk[0],
                    abs_off + children_match.end(),
                    full_path,
                    src_hint,
                )


def _iter_jsx_route_tags(text: str) -> list[tuple[int, str, bool]]:
    """Trích từng thẻ `<Route ...>` (kể cả chứa `{<Comp />}`), trả `(offset, attrs_body, self_closing)`."""
    out: list[tuple[int, str, bool]] = []
    pos = 0
    n = len(text)
    while True:
        idx = text.find("<Route", pos)
        if idx == -1:
            break
        after = idx + 6
        if after < n and text[after] not in (" ", "\t", "\r", "\n", ">", "/"):
            pos = after
            continue
        brace_depth = 0
        in_quote: str | None = None
        escaped = False
        end_idx = -1
        for i in range(after, min(n, after + 4000)):
            ch = text[i]
            if escaped:
                escaped = False
                continue
            if in_quote is not None:
                if ch == "\\":
                    escaped = True
                elif ch == in_quote:
                    in_quote = None
                continue
            if ch in ("'", '"', "`"):
                in_quote = ch
            elif ch == "{":
                brace_depth += 1
            elif ch == "}":
                brace_depth = max(0, brace_depth - 1)
            elif ch == ">" and brace_depth == 0:
                end_idx = i
                break
        if end_idx == -1:
            pos = after
            continue
        raw_attrs = text[after:end_idx]
        self_closing = raw_attrs.rstrip().endswith("/")
        if self_closing:
            raw_attrs = raw_attrs.rstrip()[:-1]
        out.append((idx, raw_attrs, self_closing))
        pos = end_idx + 1
    return out


def _extract_nextjs_page_route(rel: str, *, allow_pages_router: bool) -> str | None:
    app_m = _NEXT_APP_PAGE_RE.search(rel)
    if app_m:
        sub = app_m.group("subpath") or ""
        parts: list[str] = []
        for seg in sub.split("/"):
            if not seg or (seg.startswith("(") and seg.endswith(")")):
                continue
            parts.append("{}" if (seg.startswith("[") and seg.endswith("]")) else seg)
        return "/" + "/".join(parts)

    if not allow_pages_router:
        return None
    pages_m = _NEXT_PAGES_FILE_RE.search(rel)
    if pages_m:
        sub = pages_m.group("subpath")
        if sub.startswith("api/") or sub == "api":
            return None
        leaf = sub.rsplit("/", 1)[-1]
        if leaf in ("_app", "_document", "_error", "404", "500"):
            return None
        segs = [s for s in sub.split("/") if s]
        if segs and segs[-1] == "index":
            segs = segs[:-1]
        norm_segs = ["{}" if (s.startswith("[") and s.endswith("]")) else s for s in segs]
        return "/" + "/".join(norm_segs)
    return None


def _has_next_dep_in_package_json(root: Path) -> bool | None:
    """Trả True nếu tìm thấy dep `next`, False nếu có `package.json` nhưng không có `next`, None nếu không có `package.json`."""
    pkg_paths: list[Path] = [root / "package.json"]
    for sub in ("apps", "packages", "web", "frontend"):
        d = root / sub
        if not d.is_dir() or d.is_symlink():
            continue
        if (d / "package.json").is_file():
            pkg_paths.append(d / "package.json")
        try:
            for child in sorted(d.iterdir()):
                if child.is_dir() and not child.is_symlink() and (child / "package.json").is_file():
                    pkg_paths.append(child / "package.json")
        except OSError:
            pass
    saw_pkg = False
    for pkg_path in pkg_paths:
        if not pkg_path.is_file() or pkg_path.is_symlink():
            continue
        saw_pkg = True
        try:
            data = json.loads(pkg_path.read_text(encoding="utf-8", errors="replace"))
        except (OSError, ValueError):
            continue
        if isinstance(data, dict) and any(
            isinstance(data.get(sec), dict) and "next" in data[sec]
            for sec in ("dependencies", "devDependencies", "peerDependencies")
        ):
            return True
    return False if saw_pkg else None


def _is_nextjs_repo(texts: dict[str, str], *, root: Path | None = None) -> bool:
    if root is not None:
        if any((root / cfg).is_file() for cfg in ("next.config.js", "next.config.mjs", "next.config.ts", "next.config.cjs")):
            return True
        pkg_res = _has_next_dep_in_package_json(root)
        if pkg_res is not None:
            return pkg_res
    for rel, txt in texts.items():
        if "solid-js" in txt or "@solidjs/" in txt:
            continue
        if _NEXT_APP_PAGE_RE.search(rel) or any(m in txt for m in ("next/link", "next/navigation", "next/router")):
            return True
    return False


_JSX_ROUTE_EVENT_RE = re.compile(r"</Route\s*>|<Route(?=[\s>/])")


def _extract_react_jsx_routes(collector: _UiCollector, rel: str, text: str) -> None:
    if "<Route" not in text:
        return
    sym_idx = collector.sym_index
    tags_by_offset = {off: (attrs, self_closing) for off, attrs, self_closing in _iter_jsx_route_tags(text)}
    path_stack: list[str] = []
    for ev in _JSX_ROUTE_EVENT_RE.finditer(text):
        if ev.group(0).startswith("</"):
            if path_stack:
                path_stack.pop()
            continue
        offset = ev.start()
        tag_info = tags_by_offset.get(offset)
        if tag_info is None:
            continue
        attrs, self_closing = tag_info
        line = _line_of(text, offset)
        pm = re.search(r"""\bpath\s*=\s*(['"`])([^'"`]+)\1""", attrs)
        is_index = bool(re.search(r"\bindex(?:\s*=\s*\{?\s*true\s*\}?)?(?:\s|/|$)", attrs))
        parent_path = path_stack[-1] if path_stack else ""
        if pm:
            full_path = _join_routes(parent_path, pm.group(2))
        elif is_index and parent_path:
            full_path = parent_path
        else:
            full_path = ""
        if not self_closing:
            path_stack.append(full_path or parent_path)
        if not full_path:
            continue
        comp_names: list[str] = []
        em = re.search(r"\belement\s*=\s*\{([\s\S]*?)\}", attrs)
        if em:
            comp_names = _extract_jsx_screen_names(em.group(1))
        if not comp_names:
            cm = re.search(r"\bComponent\s*=\s*\{([A-Z][A-Za-z0-9_]*)\}", attrs)
            if cm and cm.group(1) not in _REACT_SKIP_COMPONENTS:
                comp_names = [cm.group(1)]
        if not comp_names:
            continue
        target_name = comp_names[-1]
        t_rel, ls, le, b_nid = collector.resolve_screen_target(target_name, rel)
        collector.register_screen(
            rel=t_rel,
            name=target_name,
            route_path=full_path,
            route_name=None,
            framework="react_router",
            line_start=ls,
            line_end=le,
            backing_nid=b_nid,
        )
        enc = sym_idx.enclosing_at(rel, line)
        collector.comp_intents.append(
            _CompIntent(
                src_rel=rel,
                line=line,
                src_hint=enc.name if enc else None,
                target_name=target_name,
                subtype="ui.react_router.route",
                framework="react_router",
                target_is_screen=True,
            )
        )


def _extract_react_nav_calls(
    collector: _UiCollector,
    rel: str,
    text: str,
    *,
    is_next_file: bool,
) -> None:
    sym_idx = collector.sym_index
    fw_push = "nextjs" if is_next_file else "react_router"
    specs = (
        (_JSX_LINK_TO_RE, 2, "ui.react_router.link", "react_router", 0.95),
        (_JSX_LINK_HREF_RE, 2, "ui.nextjs.link", "nextjs", 0.95),
        (_NAVIGATE_CALL_RE, 2, "ui.react_router.navigate", "react_router", 0.9),
        (_ROUTER_PUSH_RE, 2, f"ui.{fw_push}.push", fw_push, 0.9),
        (_NEXT_REDIRECT_RE, 2, "ui.nextjs.redirect", "nextjs", 0.9),
    )
    for pat, group_idx, subtype, fw, score in specs:
        for m in pat.finditer(text):
            target = m.group(group_idx)
            if fw == "nextjs" and target.startswith(("http://", "https://", "mailto:", "#")):
                continue
            line = _line_of(text, m.start())
            enc = sym_idx.enclosing_at(rel, line)
            collector.nav_intents.append(
                _NavIntent(
                    src_rel=rel,
                    line=line,
                    src_hint=enc.name if enc else None,
                    target_route=target,
                    target_route_name=None,
                    target_screen_name=None,
                    subtype=subtype,
                    framework=fw,
                    confidence=Confidence.EXTRACTED,
                    score=score,
                )
            )


def _extract_react_jsx_widgets(
    collector: _UiCollector,
    rel: str,
    text: str,
    *,
    fw: str,
) -> None:
    if not rel.endswith((".tsx", ".jsx")):
        return
    sym_idx = collector.sym_index
    imports = collector.js_imports.get(rel, {})
    route_lines = {_line_of(text, off) for off, _, _ in _iter_jsx_route_tags(text)}
    for m in _iter_real_jsx_tags(text):
        tag = m.group(1)
        if tag in _REACT_SKIP_COMPONENTS or tag == "Props" or tag.endswith("Props"):
            continue
        line = _line_of(text, m.start())
        if line in route_lines:
            continue
        resolved = sym_idx.resolve_symbol(tag, rel, imports=imports)
        if resolved is None and tag not in imports:
            continue
        enc = sym_idx.enclosing_at(rel, line)
        if enc and enc.name == tag:
            continue
        w_rel = resolved.rel if resolved else imports[tag]
        ls = resolved.start if resolved else 1
        le = resolved.end if resolved else collector.line_counts.get(w_rel, 1)
        collector.register_widget(rel=w_rel, name=tag, framework=fw, line_start=ls, line_end=le)
        collector.comp_intents.append(
            _CompIntent(
                src_rel=rel,
                line=line,
                src_hint=enc.name if enc else None,
                target_name=tag,
                subtype=f"ui.{fw}.composes",
                framework=fw,
                target_is_screen=False,
            )
        )


_REACT_ROUTER_HINT_RE = re.compile(r"\breact-router(?:-dom)?\b|\bcreateBrowserRouter\b|\bcreateHashRouter\b|\buseNavigate\b|<Routes\b|<Route\b")


def _extract_react_and_next(
    collector: _UiCollector,
    rel: str,
    text: str,
    *,
    is_nextjs_project: bool,
) -> None:
    collector.index_js_imports(rel, text)
    sym_idx = collector.sym_index

    next_route = _extract_nextjs_page_route(rel, allow_pages_router=is_nextjs_project) if is_nextjs_project else None
    is_next_file = next_route is not None or (
        is_nextjs_project and ("next/link" in text or "next/navigation" in text or "next/router" in text)
    )
    if next_route is not None:
        dm = _NEXT_DEFAULT_FN_RE.search(text) or _NEXT_DEFAULT_IDENT_RE.search(text)
        page_name = dm.group(1) if dm and dm.group(1) else rel.rsplit("/", 2)[-2].capitalize() + "Page"
        sym = sym_idx.resolve_symbol(page_name, rel)
        ls = sym.start if sym else (_line_of(text, dm.start()) if dm else 1)
        le = sym.end if sym else collector.line_counts.get(rel, ls)
        collector.register_screen(
            rel=rel,
            name=page_name,
            route_path=next_route,
            route_name=None,
            framework="nextjs",
            line_start=ls,
            line_end=le,
            backing_nid=sym.nid if sym else None,
        )

    for m in _CREATE_ROUTER_RE.finditer(text):
        blk = _balanced_block(text, m.end() - 1, "[", "]", limit=16000)
        if blk is None:
            continue
        enc = sym_idx.enclosing_at(rel, _line_of(text, m.start()))
        _parse_js_router_array(
            collector,
            rel,
            text,
            blk[0],
            m.end(),
            "",
            enc.name if enc else None,
        )

    _extract_react_jsx_routes(collector, rel, text)
    _extract_react_nav_calls(collector, rel, text, is_next_file=is_next_file)
    widget_fw = "nextjs" if is_next_file else ("react_router" if _REACT_ROUTER_HINT_RE.search(text) else "react")
    _extract_react_jsx_widgets(collector, rel, text, fw=widget_fw)


def _kebab_to_pascal(tag: str) -> str:
    if "-" not in tag:
        return tag[:1].upper() + tag[1:] if tag else tag
    return "".join(part.capitalize() for part in tag.split("-") if part)


def _vue_component_name(rel: str, text: str) -> str:
    for sm in _VUE_SCRIPT_BLOCK_RE.finditer(text):
        body = sm.group(1)
        nm = _VUE_DEFINE_OPTIONS_NAME_RE.search(body) or _VUE_EXPORT_DEFAULT_NAME_RE.search(body)
        if nm:
            return nm.group(1)
    stem = posixpath.basename(rel).rsplit(".", 1)[0]
    return _kebab_to_pascal(stem)


def _parse_vue_routes_array(
    collector: _UiCollector,
    rel: str,
    text: str,
    arr_body: str,
    arr_offset: int,
    parent_path: str,
    src_hint: str | None,
) -> None:
    imports = collector.js_imports.get(rel, {})
    for obj_body, rel_off in _split_top_level_items(arr_body):
        abs_off = arr_offset + rel_off
        line = _line_of(text, abs_off)
        pm = re.search(r"""\bpath\s*:\s*(['"`])([^'"`]+)\1""", obj_body)
        nm = re.search(r"""\bname\s*:\s*(['"`])([^'"`]+)\1""", obj_body)
        raw_path = pm.group(2) if pm else None
        route_name = nm.group(2) if nm else None
        full_path = _join_routes(parent_path, raw_path) if raw_path is not None else parent_path

        children_match = re.search(r"\bchildren\s*:\s*\[", obj_body)
        head = obj_body[: children_match.start()] if children_match else obj_body

        comp_name: str | None = None
        t_rel = rel
        ls = line
        le = line
        backing_nid: str | None = None

        dyn_m = _VUE_DYNAMIC_IMPORT_RE.search(head)
        if dyn_m:
            resolved_rel = collector._resolve_js_import_path(rel, dyn_m.group(1))
            if resolved_rel and resolved_rel in collector.texts:
                t_rel = resolved_rel
                comp_name = _vue_component_name(resolved_rel, collector.texts[resolved_rel])
                ls, le = 1, collector.line_counts.get(resolved_rel, 1)
        if comp_name is None:
            cm = re.search(r"\bcomponent\s*:\s*([A-Z][A-Za-z0-9_]*)", head)
            if cm:
                comp_name = cm.group(1)
                if comp_name in imports and imports[comp_name] in collector.texts:
                    t_rel = imports[comp_name]
                    ls, le = 1, collector.line_counts.get(t_rel, 1)
                else:
                    t_rel, ls, le, backing_nid = collector.resolve_screen_target(comp_name, rel)

        if raw_path is not None and comp_name:
            collector.register_screen(
                rel=t_rel,
                name=comp_name,
                route_path=full_path,
                route_name=route_name,
                framework="vue_router",
                line_start=ls,
                line_end=le,
                backing_nid=backing_nid,
            )
            collector.comp_intents.append(
                _CompIntent(
                    src_rel=rel,
                    line=line,
                    src_hint=src_hint,
                    target_name=comp_name,
                    subtype="ui.vue_router.route",
                    framework="vue_router",
                    target_is_screen=True,
                )
            )

        if children_match:
            c_blk = _balanced_block(obj_body, children_match.end() - 1, "[", "]", limit=8000)
            if c_blk is not None:
                _parse_vue_routes_array(
                    collector,
                    rel,
                    text,
                    c_blk[0],
                    abs_off + children_match.end(),
                    full_path,
                    src_hint,
                )


def _extract_vue_router_and_sfc(collector: _UiCollector, rel: str, text: str, *, is_sfc: bool) -> None:
    collector.index_js_imports(rel, text)
    sym_idx = collector.sym_index
    imports = collector.js_imports.get(rel, {})
    sfc_name = _vue_component_name(rel, text) if is_sfc else None

    # 1. `createRouter({ routes: [...] })`
    for m in _VUE_CREATE_ROUTER_RE.finditer(text):
        blk = _balanced_block(text, m.end() - 1, "{", "}", limit=16000)
        if blk is None:
            continue
        rm = _VUE_ROUTES_PROP_RE.search(blk[0])
        if rm:
            arr_blk = _balanced_block(blk[0], rm.end() - 1, "[", "]", limit=16000)
            if arr_blk is not None:
                enc = sym_idx.enclosing_at(rel, _line_of(text, m.start()))
                _parse_vue_routes_array(
                    collector,
                    rel,
                    text,
                    arr_blk[0],
                    m.end() + rm.end(),
                    "",
                    sfc_name or (enc.name if enc else None),
                )

    # 2. Vue SFC `<template>` navigation & component composition
    if is_sfc:
        for tm in _VUE_TEMPLATE_BLOCK_RE.finditer(text):
            tpl = tm.group(1)
            tpl_off = tm.start(1)
            for lm in _VUE_ROUTER_LINK_RE.finditer(tpl):
                to_val = lm.group(1) or lm.group(2)
                if to_val and not to_val.startswith(("http://", "https://")):
                    collector.nav_intents.append(
                        _NavIntent(
                            src_rel=rel,
                            line=_line_of(text, tpl_off + lm.start()),
                            src_hint=sfc_name,
                            target_route=to_val,
                            target_route_name=None,
                            target_screen_name=None,
                            subtype="ui.vue_router.link",
                            framework="vue_router",
                            confidence=Confidence.EXTRACTED,
                            score=0.95,
                        )
                    )
            for om in _VUE_ROUTER_LINK_OBJ_RE.finditer(tpl):
                obj = om.group(1)
                nm = re.search(r"""\bname\s*:\s*['"]([^'"]+)['"]""", obj)
                pm = re.search(r"""\bpath\s*:\s*['"]([^'"]+)['"]""", obj)
                if nm or pm:
                    collector.nav_intents.append(
                        _NavIntent(
                            src_rel=rel,
                            line=_line_of(text, tpl_off + om.start()),
                            src_hint=sfc_name,
                            target_route=pm.group(1) if pm else None,
                            target_route_name=nm.group(1) if nm else None,
                            target_screen_name=None,
                            subtype="ui.vue_router.link",
                            framework="vue_router",
                            confidence=Confidence.EXTRACTED,
                            score=0.95,
                        )
                    )
            for tag_m in _VUE_TAG_RE.finditer(tpl):
                raw_tag = tag_m.group(1)
                if raw_tag in _VUE_BUILTIN_TAGS or raw_tag.lower() in _VUE_BUILTIN_TAGS:
                    continue
                pascal = _kebab_to_pascal(raw_tag)
                if pascal == sfc_name:
                    continue
                w_rel = imports.get(pascal) or imports.get(raw_tag)
                sym = sym_idx.resolve_symbol(pascal, rel, imports=imports)
                if w_rel is None:
                    w_rel = sym.rel if sym else None
                if w_rel is None:
                    continue
                if sym is not None and sym.rel == w_rel:
                    w_ls, w_le = sym.start, sym.end
                else:
                    w_ls, w_le = 1, collector.line_counts.get(w_rel, 1)
                collector.register_widget(
                    rel=w_rel,
                    name=pascal,
                    framework="vue_router",
                    line_start=w_ls,
                    line_end=w_le,
                )
                collector.comp_intents.append(
                    _CompIntent(
                        src_rel=rel,
                        line=_line_of(text, tpl_off + tag_m.start()),
                        src_hint=sfc_name,
                        target_name=pascal,
                        subtype="ui.vue.template_component",
                        framework="vue_router",
                        target_is_screen=False,
                    )
                )

    # 3. `router.push(...)` / `$router.push(...)`
    for m in _VUE_ROUTER_CALL_STR_RE.finditer(text):
        line = _line_of(text, m.start())
        enc = sym_idx.enclosing_at(rel, line)
        collector.nav_intents.append(
            _NavIntent(
                src_rel=rel,
                line=line,
                src_hint=sfc_name or (enc.name if enc else None),
                target_route=m.group(2),
                target_route_name=None,
                target_screen_name=None,
                subtype="ui.vue_router.push",
                framework="vue_router",
                confidence=Confidence.EXTRACTED,
                score=0.9,
            )
        )
    for m in _VUE_ROUTER_CALL_OBJ_RE.finditer(text):
        obj = m.group(1)
        nm = re.search(r"""\bname\s*:\s*(['"])([^'"]+)\1""", obj)
        pm = re.search(r"""\bpath\s*:\s*(['"])([^'"]+)\1""", obj)
        if not nm and not pm:
            continue
        line = _line_of(text, m.start())
        enc = sym_idx.enclosing_at(rel, line)
        collector.nav_intents.append(
            _NavIntent(
                src_rel=rel,
                line=line,
                src_hint=sfc_name or (enc.name if enc else None),
                target_route=pm.group(2) if pm else None,
                target_route_name=nm.group(2) if nm else None,
                target_screen_name=None,
                subtype="ui.vue_router.push",
                framework="vue_router",
                confidence=Confidence.EXTRACTED,
                score=0.9,
            )
        )
