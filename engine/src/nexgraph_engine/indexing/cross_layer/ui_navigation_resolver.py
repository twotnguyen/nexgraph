"""Bộ phân giải UI & điều hướng tĩnh đa framework (M3-A, 0 USD, tất định).

Hỗ trợ 6 họ framework UI/Mobile:
1. React Router (`<Route>`, `createBrowserRouter`, `useNavigate`/`navigate`, `<Link to>`)
2. Next.js (App Router `app/**/page.*`, Pages Router `pages/**/*`, `<Link href>`, `router.push`)
3. Vue Router & Vue SFC (`createRouter`, `routes`, `<router-link>`, `router.push`, `<template>`)
4. Flutter (`go_router` `GoRoute`/`context.go`, `Navigator.push`/`pushNamed`, `MaterialApp`, `GetX`)
5. Android Navigation / Compose (`NavHost`/`composable`, `navController.navigate`, XML `<fragment>`/`<action>`)
6. SwiftUI (`NavigationStack`/`NavigationLink`/`.navigationDestination`)

Mọi nút `screen`/`widget` và cạnh `NAVIGATES_TO`/`COMPOSES` đều bảo toàn RB10, RB11, RB12, RB16, RB22.
"""
from __future__ import annotations

import json
import posixpath
import re
import sqlite3
from collections import defaultdict
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path

from nexgraph_engine.core.ids import node_id
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.indexing.graphify_ids import compute_id_graphify
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, Node

_UI_SCAN_LANGS = frozenset({
    "typescript",
    "javascript",
    "vue",
    "dart",
    "kotlin",
    "java",
    "swift",
    "xml",
})
_MAX_FILE_BYTES = 2 * 1024 * 1024
_SKIP_DIR_NAMES = frozenset({".git", ".nexgraph", "node_modules", "build", "dist", ".dart_tool", ".next"})

# --- React / Next.js patterns ---
_JS_IMPORT_RE = re.compile(
    r"""import\s+(?:type\s+)?(?:\{([^}]+)\}|([A-Za-z_$][A-Za-z0-9_$]*))\s+from\s+['"]([^'"]+)['"]"""
)
_JS_LAZY_IMPORT_RE = re.compile(
    r"""(?:const|let|var)\s+([A-Z][A-Za-z0-9_$]*)\s*=\s*(?:React\.)?lazy\s*\(\s*\(\)\s*=>\s*import\s*\(\s*['"]([^'"]+)['"]"""
)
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

# --- Flutter patterns ---
_DART_CLASS_RE = re.compile(r"\bclass\s+([A-Z][A-Za-z0-9_]*)\b")
_FLUTTER_GOROUTE_RE = re.compile(r"\bGoRoute\s*\(")
_FLUTTER_SHELLROUTE_RE = re.compile(r"\bShellRoute\s*\(")
_FLUTTER_PATH_PROP_RE = re.compile(r"""\bpath\s*:\s*(['"])([^'"]+)\1""")
_FLUTTER_NAME_PROP_RE = re.compile(r"""\bname\s*:\s*(['"])([^'"]+)\1""")
_FLUTTER_BUILDER_TARGET_RE = re.compile(
    r"\b(?:builder|pageBuilder)\s*:\s*\([^)]*\)\s*(?:=>|\{[\s\S]{0,400}?return)\s*([\s\S]{0,300}?)(?:,|\n\s*\)|;|$)"
)
_FLUTTER_WIDGET_INST_RE = re.compile(r"\b(?:const\s+|new\s+)?([A-Z][A-Za-z0-9_]*)\s*\(")
_FLUTTER_MAT_ROUTE_ENTRY_RE = re.compile(
    r"""(['"]/[^'"]*['"])\s*:\s*\([^)]*\)\s*(?:=>|\{[\s\S]{0,160}?return)\s*(?:const\s+)?([A-Z][A-Za-z0-9_]*)\s*\("""
)
_FLUTTER_GETPAGE_RE = re.compile(r"\bGetPage\s*\(")
_FLUTTER_GET_PAGE_ARG_RE = re.compile(
    r"\bpage\s*:\s*(?:\(\)\s*(?:=>|\{[\s\S]{0,120}?return)\s*(?:const\s+)?([A-Z][A-Za-z0-9_]*)\s*\(|([A-Z][A-Za-z0-9_]*)\.new\b)"
)
_FLUTTER_GO_CALL_RE = re.compile(
    r"""\b(?:context|GoRouter\.of\([^)]*\))\s*\.\s*(go|push|replace|goNamed|pushNamed)\s*\(\s*(['"])([^'"]+)\2"""
)
_FLUTTER_NAV_PUSH_RE = re.compile(
    r"\bNavigator\s*(?:\.\s*of\s*\([^)]*\))?\s*\.\s*(push|pushReplacement|pushAndRemoveUntil)\s*\("
)
_FLUTTER_NAV_NAMED_RE = re.compile(
    r"""\bNavigator\s*(?:\.\s*of\s*\([^)]*\))?\s*\.\s*(?:pushNamed|pushReplacementNamed|pushNamedAndRemoveUntil|popAndPushNamed)\s*\([^,]+,\s*(['"])([^'"]+)\1"""
)
_FLUTTER_GET_TO_RE = re.compile(
    r"\bGet\s*\.\s*(?:to|off|offAll)\s*\(\s*\(\)\s*=>\s*(?:const\s+)?([A-Z][A-Za-z0-9_]*)\s*\("
)
_FLUTTER_GET_NAMED_RE = re.compile(
    r"""\bGet\s*\.\s*(?:toNamed|offNamed|offAllNamed)\s*\(\s*(['"])([^'"]+)\1"""
)
_FLUTTER_SKIP_WIDGETS = frozenset({
    "BuildContext", "Widget", "Key", "MaterialPage", "CustomTransitionPage", "NoTransitionPage",
    "MaterialPageRoute", "CupertinoPageRoute", "PageRouteBuilder", "GoRoute", "ShellRoute",
    "GoRouter", "GetPage", "Scaffold", "Container", "Center", "Column", "Row", "Stack",
    "Text", "SizedBox", "Padding", "SafeArea", "Navigator", "Icon", "IconButton", "ElevatedButton",
    "TextButton", "AppBar", "ListView", "GridView", "Card", "Expanded", "Flexible", "Align",
    "Tween", "Offset", "CurvedAnimation", "SlideTransition", "Curves", "GlobalKey", "NavigatorState",
    "MaterialApp", "CupertinoApp", "GetMaterialApp", "State", "StatelessWidget", "StatefulWidget",
})

# --- Android Compose / Navigation XML patterns ---
_COMPOSE_FUN_RE = re.compile(r"@Composable\s+(?:[a-z]+\s+)*fun\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(")
_ANDROID_NAVHOST_RE = re.compile(r"\bNavHost\s*\(")
_ANDROID_COMPOSABLE_ROUTE_RE = re.compile(
    r"""\bcomposable\s*(?:<\s*([A-Z][A-Za-z0-9_]*)\s*>|\(\s*(?:route\s*=\s*)?(['"])([^'"]+)\2[^)]*\))\s*\{"""
)
_ANDROID_NAVIGATE_CALL_RE = re.compile(
    r"""\b(?:navController\s*\.\s*)?navigate\s*\(\s*(['"])([^'"]+)\1"""
)
_ANDROID_INTENT_RE = re.compile(
    r"\bIntent\s*\([^,]+,\s*([A-Z][A-Za-z0-9_]*)(?:::class\.java|\.class)\s*\)"
)
_ANDROID_CALL_RE = re.compile(r"\b([A-Z][A-Za-z0-9_]*)\s*\(")
_ANDROID_SKIP_CALLS = frozenset({
    "NavHost", "Column", "Row", "Box", "Surface", "Scaffold", "Text", "Button", "Icon",
    "IconButton", "Image", "Spacer", "LazyColumn", "LazyRow", "Card", "TopAppBar",
    "rememberNavController", "Modifier", "Intent", "Log", "Toast",
})
_XML_DEST_TAG_RE = re.compile(
    r"<(fragment|dialog|activity)\b([\s\S]*?)(?:/>|>([\s\S]*?)</\1>)",
    re.IGNORECASE,
)
_XML_ATTR_ID_RE = re.compile(r"""\bandroid:id\s*=\s*['"]@\+?id/([^'"]+)['"]""")
_XML_ATTR_NAME_RE = re.compile(r"""\bandroid:name\s*=\s*['"]([^'"]+)['"]""")
_XML_ACTION_DEST_RE = re.compile(r"""\bapp:destination\s*=\s*['"]@\+?id/([^'"]+)['"]""")

# --- SwiftUI patterns ---
_SWIFT_VIEW_STRUCT_RE = re.compile(
    r"\b(?:public\s+|internal\s+|private\s+)?struct\s+([A-Z][A-Za-z0-9_]*)\s*:\s*[^{]*\bView\b[^{]*\{"
)
_SWIFT_NAV_LINK_TRAILING_RE = re.compile(r"\bNavigationLink\b[^{;\n]*\{")
_SWIFT_NAV_LINK_DEST_RE = re.compile(
    r"\bNavigationLink\s*\([^)]*\bdestination\s*:\s*([A-Z][A-Za-z0-9_]*)\s*\("
)
_SWIFT_NAV_DEST_MOD_RE = re.compile(
    r"\.\s*(?:navigationDestination|sheet|fullScreenCover|popover)\s*\([^{]*\)\s*\{"
)
_SWIFT_VIEW_CALL_RE = re.compile(r"\b([A-Z][A-Za-z0-9_]*)\s*\(")
_SWIFT_SKIP_VIEWS = frozenset({
    "NavigationStack", "NavigationView", "NavigationSplitView", "NavigationLink",
    "VStack", "HStack", "ZStack", "List", "Form", "Section", "Group", "ScrollView",
    "Text", "Image", "Button", "Label", "Spacer", "Divider", "EmptyView", "Color",
    "ForEach", "GeometryReader", "TabView", "Alert", "Sheet", "View", "AnyView",
    "String", "Int", "Double", "Bool", "Date", "UUID", "URL",
})


@dataclass(frozen=True)
class _Sym:
    nid: str
    kind: str
    name: str
    start: int
    end: int
    rel: str


@dataclass
class _ScreenDecl:
    rel: str
    name: str
    qname: str
    route_path: str | None
    route_name: str | None
    framework: str
    line_start: int
    line_end: int
    backing_nid: str | None = None


@dataclass
class _WidgetDecl:
    rel: str
    name: str
    qname: str
    framework: str
    line_start: int
    line_end: int
    existing_nid: str | None = None


@dataclass(frozen=True)
class _NavIntent:
    src_rel: str
    line: int
    src_hint: str | None
    target_route: str | None
    target_route_name: str | None
    target_screen_name: str | None
    subtype: str
    framework: str
    confidence: Confidence
    score: float


@dataclass(frozen=True)
class _CompIntent:
    src_rel: str
    line: int
    src_hint: str | None
    target_name: str
    subtype: str
    framework: str
    target_is_screen: bool = False


def _normalize_rel(raw: str) -> str | None:
    rel = raw.replace("\\", "/").strip()
    if not rel or rel.startswith("/") or "://" in rel or rel == "<external>":
        return None
    parts = rel.split("/")
    if any(p in ("", ".", "..") for p in parts):
        return None
    return rel


def _read_text_safe(root: Path, rel: str) -> str | None:
    clean = _normalize_rel(rel)
    if clean is None:
        return None
    candidate = root / clean
    try:
        if candidate.is_symlink():
            return None
        resolved = candidate.resolve()
        if not resolved.is_relative_to(root):
            return None
        if not resolved.is_file() or resolved.stat().st_size > _MAX_FILE_BYTES:
            return None
        return resolved.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None


def _line_of(text: str, offset: int) -> int:
    return text.count("\n", 0, max(0, offset)) + 1


def _normalize_route(raw: str) -> str:
    path = raw.strip().split("?", 1)[0].split("#", 1)[0].strip()
    if not path:
        return "/"
    if not path.startswith("/"):
        path = "/" + path
    parts: list[str] = []
    for seg in path.split("/"):
        if not seg:
            continue
        if (
            (seg.startswith(":") and len(seg) > 1)
            or (seg.startswith("[") and seg.endswith("]"))
            or (seg.startswith("{") and seg.endswith("}"))
            or "${" in seg
            or seg.startswith("$")
        ):
            parts.append("{}")
        else:
            parts.append(seg)
    return "/" + "/".join(parts)


def _join_routes(parent: str, child: str) -> str:
    p = parent.strip()
    c = child.strip()
    if not c:
        return p if p.startswith("/") else "/" + p
    if c.startswith("/"):
        return c
    base = p.rstrip("/")
    return f"{base}/{c}" if base else f"/{c}"


def _balanced_block(text: str, open_idx: int, open_ch: str, close_ch: str, limit: int = 8000) -> tuple[str, int] | None:
    """Trích nội dung bên trong cặp ngoặc khớp, bỏ qua chuỗi trích dẫn đơn giản."""
    depth = 0
    in_quote: str | None = None
    escaped = False
    end_limit = min(len(text), open_idx + limit)
    for i in range(open_idx, end_limit):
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
        elif ch == open_ch:
            depth += 1
        elif ch == close_ch:
            depth -= 1
            if depth == 0:
                return text[open_idx + 1 : i], i
    return None


def _split_top_level_items(body: str) -> list[tuple[str, int]]:
    """Tách các mục `{ ... }` cấp cao nhất trong mảng `routes` kèm offset bắt đầu."""
    items: list[tuple[str, int]] = []
    i = 0
    n = len(body)
    in_quote: str | None = None
    escaped = False
    while i < n:
        ch = body[i]
        if escaped:
            escaped = False
            i += 1
            continue
        if in_quote is not None:
            if ch == "\\":
                escaped = True
            elif ch == in_quote:
                in_quote = None
            i += 1
            continue
        if ch in ("'", '"', "`"):
            in_quote = ch
        elif ch == "{":
            blk = _balanced_block(body, i, "{", "}", limit=8000)
            if blk is None:
                break
            items.append((blk[0], i))
            i = blk[1] + 1
            continue
        i += 1
    return items


class _SymbolIndex:
    def __init__(self, store: GraphStore) -> None:
        self.file_ids: dict[str, str] = {}
        self.file_syms: dict[str, list[_Sym]] = {}
        self.by_name: dict[str, list[_Sym]] = defaultdict(list)
        self.ast_widgets: dict[tuple[str, str], _Sym] = {}
        self.all_files: set[str] = set()

        rows = store.conn.execute(
            "SELECT n.id_nut, n.loai_nut, n.nhan, n.dong_bat_dau, n.dong_ket_thuc, t.duong_dan_tuong_doi"
            " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE t.duong_dan_tuong_doi NOT LIKE '%://%' AND t.duong_dan_tuong_doi != '<external>'"
            " ORDER BY n.id_nut"
        ).fetchall()

        temp_syms: dict[str, list[_Sym]] = defaultdict(list)
        for r in rows:
            nid, kind, raw_label, start, end, rel = (
                str(r[0]),
                str(r[1]),
                str(r[2]),
                r[3],
                r[4],
                str(r[5]),
            )
            self.all_files.add(rel)
            if kind == NodeKind.FILE.value:
                self.file_ids[rel] = nid
                continue
            clean = raw_label.removesuffix("()")
            s = int(start) if start is not None else 1
            e = int(end) if end is not None else s
            sym = _Sym(nid=nid, kind=kind, name=clean, start=max(1, s), end=max(1, e), rel=rel)
            temp_syms[rel].append(sym)
            if kind == NodeKind.WIDGET.value:
                self.ast_widgets[(rel, clean)] = sym
            if kind in (
                NodeKind.CLASS.value,
                NodeKind.WIDGET.value,
                NodeKind.FUNCTION.value,
                NodeKind.METHOD.value,
                NodeKind.TYPE.value,
            ):
                self.by_name[clean].append(sym)

        for rel in set(self.file_ids) | set(temp_syms):
            syms = temp_syms.get(rel, [])
            syms.sort(key=lambda item: (item.end - item.start, item.start, item.nid))
            self.file_syms[rel] = syms

    def resolve_symbol(
        self,
        name: str,
        from_rel: str,
        *,
        imports: dict[str, str] | None = None,
        prefer_kinds: tuple[str, ...] | None = None,
    ) -> _Sym | None:
        short = name.rsplit(".", 1)[-1].strip()
        if not short:
            return None
        cands = self.by_name.get(short, [])
        if not cands:
            return None
        if prefer_kinds:
            filtered = [c for c in cands if c.kind in prefer_kinds]
            if filtered:
                cands = filtered
        same_file = [c for c in cands if c.rel == from_rel]
        if same_file:
            return same_file[0]
        if imports and short in imports:
            imp_target = imports[short]
            matched_imp = [c for c in cands if c.rel == imp_target]
            if matched_imp:
                return matched_imp[0]
        if len(cands) == 1:
            return cands[0]
        parent = from_rel.rpartition("/")[0]
        same_dir = [c for c in cands if c.rel.rpartition("/")[0] == parent]
        if len(same_dir) == 1:
            return same_dir[0]
        return sorted(cands, key=lambda c: (c.rel, c.start, c.nid))[0]

    def enclosing_at(self, rel: str, line: int) -> _Sym | None:
        for sym in self.file_syms.get(rel, []):
            if sym.start <= line <= sym.end and sym.kind in (
                NodeKind.WIDGET.value,
                NodeKind.FUNCTION.value,
                NodeKind.METHOD.value,
                NodeKind.CLASS.value,
                NodeKind.TYPE.value,
            ):
                return sym
        return None


class _UiCollector:
    def __init__(self, sym_index: _SymbolIndex, files: list[tuple[str, str]], texts: dict[str, str]) -> None:
        self.sym_index = sym_index
        self.files = files
        self.texts = texts
        self.line_counts: dict[str, int] = {
            rel: max(1, text.count("\n") + 1) for rel, text in texts.items()
        }
        self.js_imports: dict[str, dict[str, str]] = {}
        self.screens: dict[tuple[str, str], _ScreenDecl] = {}
        self.widgets: dict[tuple[str, str], _WidgetDecl] = {}
        self.route_to_screen: dict[str, tuple[str, str]] = {}
        self.route_name_to_screen: dict[str, tuple[str, str]] = {}
        self.screen_by_name: dict[str, list[tuple[str, str]]] = defaultdict(list)
        self.nav_intents: list[_NavIntent] = []
        self.comp_intents: list[_CompIntent] = []

    def register_screen(
        self,
        *,
        rel: str,
        name: str,
        route_path: str | None,
        route_name: str | None,
        framework: str,
        line_start: int,
        line_end: int,
        backing_nid: str | None = None,
    ) -> tuple[str, str]:
        clean_name = (name.strip() or "Screen")[:255]
        max_line = self.line_counts.get(rel, max(1, line_end))
        ls = max(1, min(line_start, max_line))
        le = max(ls, min(line_end, max_line))
        key = (rel, clean_name)
        existing = self.screens.get(key)
        if existing is None:
            self.screens[key] = _ScreenDecl(
                rel=rel,
                name=clean_name,
                qname=clean_name,
                route_path=route_path,
                route_name=route_name,
                framework=framework,
                line_start=ls,
                line_end=le,
                backing_nid=backing_nid,
            )
            self.screen_by_name[clean_name].append(key)
        else:
            if route_path and not existing.route_path:
                existing.route_path = route_path
            if route_name and not existing.route_name:
                existing.route_name = route_name
            if backing_nid and not existing.backing_nid:
                existing.backing_nid = backing_nid
            existing.line_start = min(existing.line_start, ls)
            existing.line_end = max(existing.line_end, le)
        if route_path:
            self.route_to_screen.setdefault(_normalize_route(route_path), key)
        if route_name:
            self.route_name_to_screen.setdefault(route_name.strip(), key)
        return key

    def register_widget(
        self,
        *,
        rel: str,
        name: str,
        framework: str,
        line_start: int,
        line_end: int,
        existing_nid: str | None = None,
    ) -> tuple[str, str]:
        clean = (name.strip() or "Widget")[:255]
        max_line = self.line_counts.get(rel, max(1, line_end))
        ls = max(1, min(line_start, max_line))
        le = max(ls, min(line_end, max_line))
        key = (rel, clean)
        if key not in self.widgets:
            self.widgets[key] = _WidgetDecl(
                rel=rel,
                name=clean,
                qname=clean,
                framework=framework,
                line_start=ls,
                line_end=le,
                existing_nid=existing_nid,
            )
        return key

    def _resolve_js_import_path(self, from_rel: str, spec: str) -> str | None:
        if not spec.startswith("."):
            return None
        base_dir = posixpath.dirname(from_rel)
        joined = posixpath.normpath(posixpath.join(base_dir, spec))
        candidates = [
            joined,
            *(f"{joined}{ext}" for ext in (".tsx", ".ts", ".jsx", ".js", ".vue", ".mts", ".mjs")),
            *(f"{joined}/index{ext}" for ext in (".tsx", ".ts", ".jsx", ".js")),
        ]
        for cand in candidates:
            if cand in self.sym_index.all_files:
                return cand
        return None

    def index_js_imports(self, rel: str, text: str) -> dict[str, str]:
        if rel in self.js_imports:
            return self.js_imports[rel]
        mapping: dict[str, str] = {}
        for m in _JS_IMPORT_RE.finditer(text):
            target = self._resolve_js_import_path(rel, m.group(3))
            if not target:
                continue
            if m.group(1):
                for part in m.group(1).split(","):
                    ident = part.strip().split(" as ")[-1].strip()
                    if ident:
                        mapping[ident] = target
            elif m.group(2):
                mapping[m.group(2)] = target
        for m in _JS_LAZY_IMPORT_RE.finditer(text):
            target = self._resolve_js_import_path(rel, m.group(2))
            if target:
                mapping[m.group(1)] = target
        self.js_imports[rel] = mapping
        return mapping

    def resolve_screen_target(self, name: str, from_rel: str) -> tuple[str, int, int, str | None]:
        """Tìm `(rel, line_start, line_end, backing_nid)` cho màn hình tên `name`."""
        imports = self.js_imports.get(from_rel, {})
        sym = self.sym_index.resolve_symbol(name, from_rel, imports=imports)
        if sym is not None:
            return sym.rel, sym.start, sym.end, sym.nid
        imp_rel = imports.get(name)
        if imp_rel and imp_rel in self.line_counts:
            return imp_rel, 1, self.line_counts[imp_rel], None
        return from_rel, 1, 1, None


def _extract_jsx_screen_names(expr: str) -> list[str]:
    names = [m.group(1) for m in _JSX_TAG_RE.finditer(expr) if m.group(1) not in _REACT_SKIP_COMPONENTS]
    if names:
        return names
    return [m.group(1) for m in _JSX_TAG_RE.finditer(expr)]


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


def _is_nextjs_repo(texts: dict[str, str]) -> bool:
    for rel, txt in texts.items():
        if _NEXT_APP_PAGE_RE.search(rel):
            return True
        if "next/link" in txt or "next/navigation" in txt or "next/router" in txt:
            return True
    return False


def _extract_react_jsx_routes(collector: _UiCollector, rel: str, text: str) -> None:
    if "<Route" not in text:
        return
    sym_idx = collector.sym_index
    for offset, attrs, _self_closing in _iter_jsx_route_tags(text):
        line = _line_of(text, offset)
        pm = re.search(r"""\bpath\s*=\s*(['"`])([^'"`]+)\1""", attrs)
        if not pm:
            continue
        rpath = pm.group(2)
        comp_names: list[str] = []
        em = re.search(r"\belement\s*=\s*\{([\s\S]*?)\}", attrs)
        if em:
            comp_names = _extract_jsx_screen_names(em.group(1))
        if not comp_names:
            cm = re.search(r"\bComponent\s*=\s*\{([A-Z][A-Za-z0-9_]*)\}", attrs)
            if cm:
                comp_names = [cm.group(1)]
        if not comp_names:
            continue
        target_name = comp_names[-1]
        t_rel, ls, le, b_nid = collector.resolve_screen_target(target_name, rel)
        collector.register_screen(
            rel=t_rel,
            name=target_name,
            route_path=rpath,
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
    for m in _JSX_TAG_RE.finditer(text):
        tag = m.group(1)
        if tag in _REACT_SKIP_COMPONENTS:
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


def _extract_react_and_next(
    collector: _UiCollector,
    rel: str,
    text: str,
    *,
    is_nextjs_project: bool,
) -> None:
    collector.index_js_imports(rel, text)
    sym_idx = collector.sym_index

    allow_pages = is_nextjs_project or rel.startswith("pages/")
    next_route = _extract_nextjs_page_route(rel, allow_pages_router=allow_pages)
    is_next_file = next_route is not None or "next/link" in text or "next/navigation" in text or "next/router" in text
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
    _extract_react_jsx_widgets(collector, rel, text, fw="nextjs" if is_next_file else "react_router")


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


def _pick_flutter_widget(expr: str) -> str | None:
    for m in _FLUTTER_WIDGET_INST_RE.finditer(expr):
        cand = m.group(1)
        if cand not in _FLUTTER_SKIP_WIDGETS:
            return cand
    return None


def _flutter_enclosing_class(text: str, offset: int, sym_idx: _SymbolIndex, rel: str) -> str | None:
    line = _line_of(text, offset)
    enc = sym_idx.enclosing_at(rel, line)
    if enc is not None:
        return enc.name.split(".", 1)[0]
    best: str | None = None
    for cm in _DART_CLASS_RE.finditer(text):
        if cm.start() <= offset:
            best = cm.group(1)
        else:
            break
    return best


def _extract_flutter_routes(collector: _UiCollector, rel: str, text: str) -> None:
    sym_idx = collector.sym_index
    if "GoRoute" in text:
        for m in _FLUTTER_GOROUTE_RE.finditer(text):
            blk = _balanced_block(text, m.end() - 1, "(", ")", limit=4000)
            if blk is None:
                continue
            body = blk[0]
            routes_pos = body.find("routes:")
            head = body[:routes_pos] if routes_pos != -1 else body
            pm = _FLUTTER_PATH_PROP_RE.search(head)
            nm = _FLUTTER_NAME_PROP_RE.search(head)
            bm = _FLUTTER_BUILDER_TARGET_RE.search(head)
            widget_name = _pick_flutter_widget(bm.group(1)) if bm else None
            if not widget_name:
                cm = re.search(r"\bchild\s*:\s*(?:const\s+)?([A-Z][A-Za-z0-9_]*)\s*\(", head)
                if cm and cm.group(1) not in _FLUTTER_SKIP_WIDGETS:
                    widget_name = cm.group(1)
            if not widget_name:
                continue
            t_rel, ls, le, b_nid = collector.resolve_screen_target(widget_name, rel)
            collector.register_screen(
                rel=t_rel,
                name=widget_name,
                route_path=pm.group(2) if pm else None,
                route_name=nm.group(2) if nm else None,
                framework="flutter",
                line_start=ls,
                line_end=le,
                backing_nid=b_nid,
            )
            collector.comp_intents.append(
                _CompIntent(
                    src_rel=rel,
                    line=_line_of(text, m.start()),
                    src_hint=_flutter_enclosing_class(text, m.start(), sym_idx, rel),
                    target_name=widget_name,
                    subtype="ui.flutter.goroute",
                    framework="flutter",
                    target_is_screen=True,
                )
            )

    if ":" in text and ("=>" in text or "return" in text):
        for m in _FLUTTER_MAT_ROUTE_ENTRY_RE.finditer(text):
            widget_name = m.group(2)
            if widget_name in _FLUTTER_SKIP_WIDGETS:
                continue
            t_rel, ls, le, b_nid = collector.resolve_screen_target(widget_name, rel)
            collector.register_screen(
                rel=t_rel,
                name=widget_name,
                route_path=m.group(1).strip("'\""),
                route_name=None,
                framework="flutter",
                line_start=ls,
                line_end=le,
                backing_nid=b_nid,
            )

    if "GetPage" in text:
        for m in _FLUTTER_GETPAGE_RE.finditer(text):
            blk = _balanced_block(text, m.end() - 1, "(", ")", limit=2000)
            if blk is None:
                continue
            nm = _FLUTTER_NAME_PROP_RE.search(blk[0])
            pm = _FLUTTER_GET_PAGE_ARG_RE.search(blk[0])
            if not nm or not pm:
                continue
            widget_name = pm.group(1) or pm.group(2)
            if not widget_name or widget_name in _FLUTTER_SKIP_WIDGETS:
                continue
            t_rel, ls, le, b_nid = collector.resolve_screen_target(widget_name, rel)
            collector.register_screen(
                rel=t_rel,
                name=widget_name,
                route_path=nm.group(2),
                route_name=None,
                framework="flutter",
                line_start=ls,
                line_end=le,
                backing_nid=b_nid,
            )


def _extract_flutter_nav_calls(collector: _UiCollector, rel: str, text: str) -> None:
    sym_idx = collector.sym_index
    for m in _FLUTTER_GO_CALL_RE.finditer(text):
        method, target = m.group(1), m.group(3)
        is_named = method.endswith("Named")
        collector.nav_intents.append(
            _NavIntent(
                src_rel=rel,
                line=_line_of(text, m.start()),
                src_hint=_flutter_enclosing_class(text, m.start(), sym_idx, rel),
                target_route=None if is_named else target,
                target_route_name=target if is_named else None,
                target_screen_name=None,
                subtype="ui.flutter.goroute",
                framework="flutter",
                confidence=Confidence.EXTRACTED,
                score=0.95,
            )
        )

    for m in _FLUTTER_NAV_PUSH_RE.finditer(text):
        blk = _balanced_block(text, m.end() - 1, "(", ")", limit=1500)
        if blk is None:
            continue
        target_widget = _pick_flutter_widget(blk[0])
        if not target_widget:
            continue
        t_rel, ls, le, b_nid = collector.resolve_screen_target(target_widget, rel)
        collector.register_screen(
            rel=t_rel,
            name=target_widget,
            route_path=None,
            route_name=None,
            framework="flutter",
            line_start=ls,
            line_end=le,
            backing_nid=b_nid,
        )
        collector.nav_intents.append(
            _NavIntent(
                src_rel=rel,
                line=_line_of(text, m.start()),
                src_hint=_flutter_enclosing_class(text, m.start(), sym_idx, rel),
                target_route=None,
                target_route_name=None,
                target_screen_name=target_widget,
                subtype="ui.flutter.navigator",
                framework="flutter",
                confidence=Confidence.EXTRACTED,
                score=0.95,
            )
        )

    for m in _FLUTTER_NAV_NAMED_RE.finditer(text):
        collector.nav_intents.append(
            _NavIntent(
                src_rel=rel,
                line=_line_of(text, m.start()),
                src_hint=_flutter_enclosing_class(text, m.start(), sym_idx, rel),
                target_route=m.group(2),
                target_route_name=None,
                target_screen_name=None,
                subtype="ui.flutter.navigator",
                framework="flutter",
                confidence=Confidence.EXTRACTED,
                score=0.9,
            )
        )

    for m in _FLUTTER_GET_TO_RE.finditer(text):
        target_widget = m.group(1)
        if target_widget in _FLUTTER_SKIP_WIDGETS:
            continue
        t_rel, ls, le, b_nid = collector.resolve_screen_target(target_widget, rel)
        collector.register_screen(
            rel=t_rel,
            name=target_widget,
            route_path=None,
            route_name=None,
            framework="flutter",
            line_start=ls,
            line_end=le,
            backing_nid=b_nid,
        )
        collector.nav_intents.append(
            _NavIntent(
                src_rel=rel,
                line=_line_of(text, m.start()),
                src_hint=_flutter_enclosing_class(text, m.start(), sym_idx, rel),
                target_route=None,
                target_route_name=None,
                target_screen_name=target_widget,
                subtype="ui.flutter.getx",
                framework="flutter",
                confidence=Confidence.EXTRACTED,
                score=0.95,
            )
        )

    for m in _FLUTTER_GET_NAMED_RE.finditer(text):
        collector.nav_intents.append(
            _NavIntent(
                src_rel=rel,
                line=_line_of(text, m.start()),
                src_hint=_flutter_enclosing_class(text, m.start(), sym_idx, rel),
                target_route=m.group(2),
                target_route_name=None,
                target_screen_name=None,
                subtype="ui.flutter.getx",
                framework="flutter",
                confidence=Confidence.EXTRACTED,
                score=0.9,
            )
        )


def _extract_flutter_widgets(collector: _UiCollector, rel: str, text: str) -> None:
    sym_idx = collector.sym_index
    for m in _FLUTTER_WIDGET_INST_RE.finditer(text):
        wname = m.group(1)
        if wname in _FLUTTER_SKIP_WIDGETS:
            continue
        sym = sym_idx.resolve_symbol(wname, rel, prefer_kinds=(NodeKind.WIDGET.value, NodeKind.CLASS.value))
        if sym is None or sym.kind != NodeKind.WIDGET.value:
            continue
        src_hint = _flutter_enclosing_class(text, m.start(), sym_idx, rel)
        if src_hint == wname:
            continue
        collector.register_widget(
            rel=sym.rel,
            name=wname,
            framework="flutter",
            line_start=sym.start,
            line_end=sym.end,
            existing_nid=sym.nid,
        )
        collector.comp_intents.append(
            _CompIntent(
                src_rel=rel,
                line=_line_of(text, m.start()),
                src_hint=src_hint,
                target_name=wname,
                subtype="ui.flutter.composes",
                framework="flutter",
                target_is_screen=False,
            )
        )


def _extract_flutter_ui(collector: _UiCollector, rel: str, text: str) -> None:
    _extract_flutter_routes(collector, rel, text)
    _extract_flutter_nav_calls(collector, rel, text)
    _extract_flutter_widgets(collector, rel, text)


def _find_first_brace_after(text: str, start: int, limit: int = 400) -> int | None:
    end = min(len(text), start + limit)
    for i in range(start, end):
        if text[i] == "{":
            return i
    return None


def _extract_android_code(
    collector: _UiCollector,
    rel: str,
    text: str,
    composable_names: set[str],
) -> None:
    sym_idx = collector.sym_index

    # Xác định khoảng thân của từng @Composable fun trong tệp
    composable_spans: list[tuple[str, int, int]] = []
    for m in _COMPOSE_FUN_RE.finditer(text):
        fname = m.group(1)
        brace_idx = _find_first_brace_after(text, m.end() - 1, limit=500)
        ls = _line_of(text, m.start())
        if brace_idx is not None:
            blk = _balanced_block(text, brace_idx, "{", "}", limit=8000)
            le = _line_of(text, blk[1]) if blk is not None else ls
        else:
            le = ls
        composable_spans.append((fname, ls, le))

    def _enclosing_compose(line: int) -> str | None:
        for fname, ls, le in composable_spans:
            if ls <= line <= le:
                return fname
        enc = sym_idx.enclosing_at(rel, line)
        return enc.name if enc else None

    # 1. NavHost { composable("route") { Screen() } }
    if "NavHost" in text or "composable" in text:
        for m in _ANDROID_COMPOSABLE_ROUTE_RE.finditer(text):
            route_type = m.group(1)
            rpath = m.group(3) or route_type
            blk = _balanced_block(text, m.end() - 1, "{", "}", limit=3000)
            if blk is None:
                continue
            body = blk[0]
            target_screen: str | None = None
            for cm in _ANDROID_CALL_RE.finditer(body):
                cand = cm.group(1)
                if cand not in _ANDROID_SKIP_CALLS:
                    target_screen = cand
                    break
            if not target_screen and route_type:
                target_screen = route_type
            if not target_screen:
                continue
            t_rel, ls, le, b_nid = collector.resolve_screen_target(target_screen, rel)
            collector.register_screen(
                rel=t_rel,
                name=target_screen,
                route_path=rpath,
                route_name=None,
                framework="android",
                line_start=ls,
                line_end=le,
                backing_nid=b_nid,
            )
            line = _line_of(text, m.start())
            collector.comp_intents.append(
                _CompIntent(
                    src_rel=rel,
                    line=line,
                    src_hint=_enclosing_compose(line),
                    target_name=target_screen,
                    subtype="ui.android.navhost",
                    framework="android",
                    target_is_screen=True,
                )
            )

    # 2. navController.navigate("...")
    for m in _ANDROID_NAVIGATE_CALL_RE.finditer(text):
        line = _line_of(text, m.start())
        collector.nav_intents.append(
            _NavIntent(
                src_rel=rel,
                line=line,
                src_hint=_enclosing_compose(line),
                target_route=m.group(2),
                target_route_name=None,
                target_screen_name=None,
                subtype="ui.android.navigate",
                framework="android",
                confidence=Confidence.EXTRACTED,
                score=0.95,
            )
        )

    # 3. Classic Intent(this, DetailActivity::class.java)
    for m in _ANDROID_INTENT_RE.finditer(text):
        target_act = m.group(1)
        t_rel, ls, le, b_nid = collector.resolve_screen_target(target_act, rel)
        collector.register_screen(
            rel=t_rel,
            name=target_act,
            route_path=None,
            route_name=None,
            framework="android",
            line_start=ls,
            line_end=le,
            backing_nid=b_nid,
        )
        line = _line_of(text, m.start())
        collector.nav_intents.append(
            _NavIntent(
                src_rel=rel,
                line=line,
                src_hint=_enclosing_compose(line),
                target_route=None,
                target_route_name=None,
                target_screen_name=target_act,
                subtype="ui.android.intent",
                framework="android",
                confidence=Confidence.EXTRACTED,
                score=0.9,
            )
        )

    # 4. Compose widget composition
    for fname, ls, le in composable_spans:
        body_lines = text.splitlines()[ls - 1 : le]
        body_text = "\n".join(body_lines)
        for cm in _ANDROID_CALL_RE.finditer(body_text):
            callee = cm.group(1)
            if callee == fname or callee in _ANDROID_SKIP_CALLS or callee not in composable_names:
                continue
            sym = sym_idx.resolve_symbol(callee, rel)
            if sym is None:
                continue
            collector.register_widget(
                rel=sym.rel,
                name=callee,
                framework="android",
                line_start=sym.start,
                line_end=sym.end,
            )
            call_line = ls + _line_of(body_text, cm.start()) - 1
            collector.comp_intents.append(
                _CompIntent(
                    src_rel=rel,
                    line=call_line,
                    src_hint=fname,
                    target_name=callee,
                    subtype="ui.android.composes",
                    framework="android",
                    target_is_screen=False,
                )
            )


def _extract_android_nav_xml(collector: _UiCollector, xml_rel: str, text: str) -> None:
    if "<navigation" not in text and "app:destination" not in text:
        return
    sym_idx = collector.sym_index
    id_to_screen: dict[str, tuple[str, str]] = {}
    actions: list[tuple[str, str, int]] = []  # (src_frag_id, dest_frag_id, line)
    xml_in_tep = xml_rel in sym_idx.file_ids

    for m in _XML_DEST_TAG_RE.finditer(text):
        attrs = m.group(2)
        inner = m.group(3) or ""
        id_m = _XML_ATTR_ID_RE.search(attrs)
        name_m = _XML_ATTR_NAME_RE.search(attrs)
        if not id_m:
            continue
        frag_id = id_m.group(1)
        fq_name = name_m.group(1) if name_m else frag_id
        short_name = fq_name.rsplit(".", 1)[-1]
        tag_line = _line_of(text, m.start())

        sym = sym_idx.resolve_symbol(short_name, xml_rel)
        if sym is not None:
            key = collector.register_screen(
                rel=sym.rel,
                name=short_name,
                route_path=f"@{frag_id}",
                route_name=frag_id,
                framework="android",
                line_start=sym.start,
                line_end=sym.end,
                backing_nid=sym.nid,
            )
        elif xml_in_tep:
            key = collector.register_screen(
                rel=xml_rel,
                name=short_name,
                route_path=f"@{frag_id}",
                route_name=frag_id,
                framework="android",
                line_start=tag_line,
                line_end=tag_line,
            )
        else:
            continue
        id_to_screen[frag_id] = key

        for am in _XML_ACTION_DEST_RE.finditer(inner):
            dest_id = am.group(1)
            actions.append((frag_id, dest_id, _line_of(text, m.start() + am.start())))

    for src_fid, dest_fid, line in actions:
        src_key = id_to_screen.get(src_fid)
        dest_key = id_to_screen.get(dest_fid)
        if src_key and dest_key:
            src_decl = collector.screens[src_key]
            collector.nav_intents.append(
                _NavIntent(
                    src_rel=src_decl.rel,
                    line=src_decl.line_start if src_decl.rel != xml_rel else line,
                    src_hint=src_decl.name,
                    target_route=None,
                    target_route_name=dest_fid,
                    target_screen_name=collector.screens[dest_key].name,
                    subtype="ui.android.nav_xml",
                    framework="android",
                    confidence=Confidence.EXTRACTED,
                    score=0.95,
                )
            )


def _collect_swiftui_nav_targets(vname: str, ls: int, body: str) -> list[tuple[str, int, str]]:
    nav_targets: list[tuple[str, int, str]] = []
    for pat, subtype in (
        (_SWIFT_NAV_LINK_TRAILING_RE, "ui.swiftui.navigation_link"),
        (_SWIFT_NAV_DEST_MOD_RE, "ui.swiftui.destination"),
    ):
        for nm in pat.finditer(body):
            blk = _balanced_block(body, nm.end() - 1, "{", "}", limit=2000)
            if blk is None:
                continue
            for cm in _SWIFT_VIEW_CALL_RE.finditer(blk[0]):
                cand = cm.group(1)
                if cand not in _SWIFT_SKIP_VIEWS and cand != vname:
                    nav_targets.append((cand, ls + _line_of(body, nm.start()) - 1, subtype))
                    break
    for nm in _SWIFT_NAV_LINK_DEST_RE.finditer(body):
        cand = nm.group(1)
        if cand not in _SWIFT_SKIP_VIEWS and cand != vname:
            nav_targets.append((cand, ls + _line_of(body, nm.start()) - 1, "ui.swiftui.navigation_link"))
    return nav_targets


def _extract_swiftui(
    collector: _UiCollector,
    rel: str,
    text: str,
    swift_views: set[str],
) -> None:
    sym_idx = collector.sym_index
    view_spans: list[tuple[str, int, int, str]] = []
    for m in _SWIFT_VIEW_STRUCT_RE.finditer(text):
        vname = m.group(1)
        blk = _balanced_block(text, m.end() - 1, "{", "}", limit=8000)
        ls = _line_of(text, m.start())
        le = _line_of(text, blk[1]) if blk is not None else ls
        body = blk[0] if blk is not None else ""
        view_spans.append((vname, ls, le, body))
        if "NavigationStack" in body or "NavigationView" in body or "NavigationSplitView" in body or vname.endswith("Screen"):
            sym = sym_idx.resolve_symbol(vname, rel)
            collector.register_screen(
                rel=rel,
                name=vname,
                route_path=None,
                route_name=None,
                framework="swiftui",
                line_start=sym.start if sym else ls,
                line_end=sym.end if sym else le,
                backing_nid=sym.nid if sym else None,
            )

    for vname, ls, le, body in view_spans:
        if not body:
            continue
        nav_targets = _collect_swiftui_nav_targets(vname, ls, body)
        if nav_targets:
            src_sym = sym_idx.resolve_symbol(vname, rel)
            collector.register_screen(
                rel=rel,
                name=vname,
                route_path=None,
                route_name=None,
                framework="swiftui",
                line_start=src_sym.start if src_sym else ls,
                line_end=src_sym.end if src_sym else le,
                backing_nid=src_sym.nid if src_sym else None,
            )
        nav_target_names = {t[0] for t in nav_targets}
        for target_view, line, subtype in nav_targets:
            t_rel, tls, tle, b_nid = collector.resolve_screen_target(target_view, rel)
            collector.register_screen(
                rel=t_rel,
                name=target_view,
                route_path=None,
                route_name=None,
                framework="swiftui",
                line_start=tls,
                line_end=tle,
                backing_nid=b_nid,
            )
            collector.nav_intents.append(
                _NavIntent(
                    src_rel=rel,
                    line=line,
                    src_hint=vname,
                    target_route=None,
                    target_route_name=None,
                    target_screen_name=target_view,
                    subtype=subtype,
                    framework="swiftui",
                    confidence=Confidence.EXTRACTED,
                    score=0.95,
                )
            )

        for cm in _SWIFT_VIEW_CALL_RE.finditer(body):
            cand = cm.group(1)
            if cand == vname or cand in _SWIFT_SKIP_VIEWS or cand in nav_target_names or cand not in swift_views:
                continue
            sym = sym_idx.resolve_symbol(cand, rel)
            if sym is None:
                continue
            collector.register_widget(
                rel=sym.rel,
                name=cand,
                framework="swiftui",
                line_start=sym.start,
                line_end=sym.end,
            )
            collector.comp_intents.append(
                _CompIntent(
                    src_rel=rel,
                    line=ls + _line_of(body, cm.start()) - 1,
                    src_hint=vname,
                    target_name=cand,
                    subtype="ui.swiftui.composes",
                    framework="swiftui",
                    target_is_screen=False,
                )
            )


def _match_route(target_route: str, route_to_screen: dict[str, tuple[str, str]]) -> tuple[tuple[str, str] | None, Confidence]:
    norm = _normalize_route(target_route)
    if norm in route_to_screen:
        return route_to_screen[norm], Confidence.EXTRACTED
    # Khớp segment literal với segment tham số `{}` (vd `/tours/42` <-> `/tours/{}`)
    t_parts = [p for p in norm.split("/") if p]
    for pattern, key in sorted(route_to_screen.items()):
        p_parts = [p for p in pattern.split("/") if p]
        if len(p_parts) != len(t_parts):
            continue
        if all(pp == tp or pp == "{}" or tp == "{}" for pp, tp in zip(p_parts, t_parts, strict=True)):
            return key, Confidence.INFERRED
    return None, Confidence.INFERRED


def _build_screen_node(decl: _ScreenDecl, sid: str) -> Node:
    meta = {"framework": decl.framework, "screen": decl.name}
    if decl.route_path is not None:
        meta["route_path"] = decl.route_path
    if decl.route_name is not None:
        meta["route_name"] = decl.route_name
    return Node(
        id=sid,
        kind=NodeKind.SCREEN,
        label=decl.name[:255],
        qualified_name=decl.qname[:1024],
        file=decl.rel,
        line_start=decl.line_start,
        line_end=decl.line_end,
        origin=Origin.RESOLVER,
        signature=decl.route_path[:2000] if decl.route_path else None,
        doc=json.dumps(meta, ensure_ascii=False, sort_keys=True),
        id_graphify=compute_id_graphify(decl.rel, decl.qname, NodeKind.SCREEN),
    )


def _anchor_source(
    collector: _UiCollector,
    screen_ids: dict[tuple[str, str], str],
    widget_ids: dict[tuple[str, str], str],
    rel: str,
    line: int,
    hint: str | None,
) -> tuple[str | None, int]:
    if hint and (rel, hint) in screen_ids:
        sdecl = collector.screens[(rel, hint)]
        return screen_ids[(rel, hint)], min(max(line, sdecl.line_start), sdecl.line_end)
    if hint and (rel, hint) in widget_ids:
        wdecl = collector.widgets.get((rel, hint))
        if wdecl is not None:
            return widget_ids[(rel, hint)], min(max(line, wdecl.line_start), wdecl.line_end)
    enc = collector.sym_index.enclosing_at(rel, line)
    if enc is not None:
        if (rel, enc.name) in screen_ids:
            sdecl = collector.screens[(rel, enc.name)]
            return screen_ids[(rel, enc.name)], min(max(line, sdecl.line_start), sdecl.line_end)
        owner = enc.name.split(".", 1)[0]
        if (rel, owner) in screen_ids:
            sdecl = collector.screens[(rel, owner)]
            return screen_ids[(rel, owner)], min(max(line, sdecl.line_start), sdecl.line_end)
    containing = [
        (key, sdecl)
        for key, sdecl in collector.screens.items()
        if key[0] == rel and sdecl.line_start <= line <= sdecl.line_end and key in screen_ids
    ]
    if containing:
        key, sdecl = min(containing, key=lambda item: (item[1].line_end - item[1].line_start, item[1].line_start))
        return screen_ids[key], line
    if enc is not None:
        return enc.nid, min(max(line, enc.start), enc.end)
    fid = collector.sym_index.file_ids.get(rel)
    return (fid, max(1, line)) if fid is not None else (None, max(1, line))


def _resolve_nav_target(
    collector: _UiCollector,
    nav: _NavIntent,
    existing_ids: set[str],
    screen_ids: dict[tuple[str, str], str],
    new_nodes: list[Node],
    edges: list[Edge],
) -> tuple[str | None, Confidence]:
    target_key: tuple[str, str] | None = None
    conf = nav.confidence
    if nav.target_route_name and nav.target_route_name in collector.route_name_to_screen:
        target_key = collector.route_name_to_screen[nav.target_route_name]
    elif nav.target_route:
        target_key, matched_conf = _match_route(nav.target_route, collector.route_to_screen)
        if target_key is not None:
            conf = matched_conf
    if target_key is None and nav.target_screen_name:
        cands = collector.screen_by_name.get(nav.target_screen_name, [])
        if cands:
            target_key = cands[0]
    if target_key is None:
        inferred_name = nav.target_screen_name or nav.target_route_name or _normalize_route(nav.target_route or "/")
        if inferred_name and nav.src_rel in collector.sym_index.file_ids:
            target_key = collector.register_screen(
                rel=nav.src_rel,
                name=inferred_name,
                route_path=nav.target_route,
                route_name=nav.target_route_name,
                framework=nav.framework,
                line_start=nav.line,
                line_end=nav.line,
            )
            fid = collector.sym_index.file_ids[nav.src_rel]
            sdecl = collector.screens[target_key]
            sid = node_id(nav.src_rel, sdecl.qname, NodeKind.SCREEN)
            screen_ids[target_key] = sid
            if sid not in existing_ids:
                existing_ids.add(sid)
                new_nodes.append(_build_screen_node(sdecl, sid))
                edges.append(Edge(source=fid, target=sid, type=EdgeType.DEFINES, origin=Origin.RESOLVER))
            conf = Confidence.INFERRED
    return (screen_ids.get(target_key) if target_key else None), conf


def _emit_declared_nodes(
    collector: _UiCollector,
    existing_ids: set[str],
    new_nodes: list[Node],
    edges: list[Edge],
) -> tuple[dict[tuple[str, str], str], dict[tuple[str, str], str]]:
    screen_ids: dict[tuple[str, str], str] = {}
    widget_ids: dict[tuple[str, str], str] = {}

    for key, decl in sorted(collector.screens.items()):
        fid = collector.sym_index.file_ids.get(decl.rel)
        if fid is None:
            continue
        sid = node_id(decl.rel, decl.qname, NodeKind.SCREEN)
        screen_ids[key] = sid
        if sid not in existing_ids:
            existing_ids.add(sid)
            new_nodes.append(_build_screen_node(decl, sid))
            edges.append(Edge(source=fid, target=sid, type=EdgeType.DEFINES, origin=Origin.RESOLVER))
        if decl.backing_nid and decl.backing_nid != sid and decl.backing_nid in existing_ids:
            edges.append(
                Edge(
                    source=sid,
                    target=decl.backing_nid,
                    type=EdgeType.COMPOSES,
                    subtype=f"ui.{decl.framework}.backing",
                    confidence=Confidence.EXTRACTED,
                    confidence_score=0.95,
                    origin=Origin.RESOLVER,
                    line=decl.line_start,
                )
            )

    for key, wdecl in sorted(collector.widgets.items()):
        ast_w = collector.sym_index.ast_widgets.get(key)
        if ast_w is not None:
            widget_ids[key] = ast_w.nid
            continue
        fid = collector.sym_index.file_ids.get(wdecl.rel)
        if fid is None:
            continue
        wid = node_id(wdecl.rel, wdecl.qname, NodeKind.WIDGET)
        widget_ids[key] = wid
        if wid not in existing_ids:
            existing_ids.add(wid)
            meta = {"framework": wdecl.framework, "widget": wdecl.name}
            new_nodes.append(
                Node(
                    id=wid,
                    kind=NodeKind.WIDGET,
                    label=wdecl.name[:255],
                    qualified_name=wdecl.qname[:1024],
                    file=wdecl.rel,
                    line_start=wdecl.line_start,
                    line_end=wdecl.line_end,
                    origin=Origin.RESOLVER,
                    doc=json.dumps(meta, ensure_ascii=False, sort_keys=True),
                    id_graphify=compute_id_graphify(wdecl.rel, wdecl.qname, NodeKind.WIDGET),
                )
            )
            edges.append(Edge(source=fid, target=wid, type=EdgeType.DEFINES, origin=Origin.RESOLVER))

    return screen_ids, widget_ids


def _resolve_comp_target(
    collector: _UiCollector,
    comp: _CompIntent,
    screen_ids: dict[tuple[str, str], str],
    widget_ids: dict[tuple[str, str], str],
) -> str | None:
    if comp.target_is_screen:
        cands = collector.screen_by_name.get(comp.target_name, [])
        if cands:
            return screen_ids.get(cands[0])
    chosen: str | None = None
    for key, wid in widget_ids.items():
        if key[1] == comp.target_name:
            chosen = wid
            if key[0] == comp.src_rel:
                return wid
    return chosen


def _emit_to_store(store: GraphStore, collector: _UiCollector) -> int:
    existing_ids = {str(r[0]) for r in store.conn.execute("SELECT id_nut FROM nut")}
    new_nodes: list[Node] = []
    edges: list[Edge] = []
    screen_ids, widget_ids = _emit_declared_nodes(collector, existing_ids, new_nodes, edges)

    for nav in collector.nav_intents:
        src_id, ev_line = _anchor_source(collector, screen_ids, widget_ids, nav.src_rel, nav.line, nav.src_hint)
        if src_id is None:
            continue
        nav_target_id, conf = _resolve_nav_target(collector, nav, existing_ids, screen_ids, new_nodes, edges)
        if nav_target_id and nav_target_id != src_id:
            edges.append(
                Edge(
                    source=src_id,
                    target=nav_target_id,
                    type=EdgeType.NAVIGATES_TO,
                    subtype=nav.subtype[:50],
                    confidence=conf,
                    confidence_score=nav.score if conf == Confidence.EXTRACTED else min(nav.score, 0.8),
                    origin=Origin.RESOLVER,
                    line=ev_line,
                )
            )

    for comp in collector.comp_intents:
        src_id, ev_line = _anchor_source(collector, screen_ids, widget_ids, comp.src_rel, comp.line, comp.src_hint)
        if src_id is None:
            continue
        comp_target_id = _resolve_comp_target(collector, comp, screen_ids, widget_ids)
        if comp_target_id and comp_target_id != src_id:
            edges.append(
                Edge(
                    source=src_id,
                    target=comp_target_id,
                    type=EdgeType.COMPOSES,
                    subtype=comp.subtype[:50],
                    confidence=Confidence.EXTRACTED,
                    confidence_score=0.9,
                    origin=Origin.RESOLVER,
                    line=ev_line,
                )
            )

    if new_nodes:
        store.add_nodes(new_nodes)

    deduped: list[Edge] = []
    seen: set[tuple[str, str, str, int | None, int | None]] = set()
    for e in edges:
        k = (e.source, e.target, e.type.value, e.line, e.col)
        if k not in seen:
            seen.add(k)
            deduped.append(e)
    return store.add_edges(deduped) if deduped else 0


def _collect_target_files(
    store: GraphStore,
    files_by_lang: Mapping[str, Iterable[str]] | Iterable[str] | None,
) -> list[tuple[str, str]]:
    tep_rows = {
        str(r[0]): str(r[1])
        for r in store.conn.execute("SELECT duong_dan_tuong_doi, ngon_ngu FROM tep ORDER BY duong_dan_tuong_doi")
        if "://" not in str(r[0]) and str(r[0]) != "<external>"
    }
    if isinstance(files_by_lang, Mapping):
        selected: dict[str, str] = {}
        for lang, paths in files_by_lang.items():
            if lang not in _UI_SCAN_LANGS:
                continue
            for p in paths:
                norm = _normalize_rel(str(p))
                if norm and norm in tep_rows:
                    selected[norm] = lang
        return sorted(selected.items())
    if files_by_lang is not None:
        allow = {_normalize_rel(str(p)) for p in files_by_lang}
        return sorted((rel, lang) for rel, lang in tep_rows.items() if rel in allow and lang in _UI_SCAN_LANGS)
    return sorted((rel, lang) for rel, lang in tep_rows.items() if lang in _UI_SCAN_LANGS)


def _discover_android_nav_xml_on_disk(root: Path) -> list[str]:
    """Tìm các tệp `**/res/navigation/*.xml` an toàn trong `root` (bỏ symlink và thư mục build)."""
    found: list[str] = []
    try:
        for nav_dir in root.rglob("navigation"):
            if nav_dir.is_symlink() or not nav_dir.is_dir():
                continue
            if nav_dir.parent.name != "res":
                continue
            rel_parts = nav_dir.relative_to(root).parts
            if any(p in _SKIP_DIR_NAMES for p in rel_parts):
                continue
            for xml_file in sorted(nav_dir.glob("*.xml")):
                if xml_file.is_symlink() or not xml_file.is_file():
                    continue
                resolved = xml_file.resolve()
                if not resolved.is_relative_to(root):
                    continue
                found.append(xml_file.relative_to(root).as_posix())
    except OSError:
        return []
    return sorted(set(found))


def _load_texts(root: Path, files: list[tuple[str, str]]) -> dict[str, str]:
    texts: dict[str, str] = {}
    for rel, _lang in files:
        txt = _read_text_safe(root, rel)
        if txt:
            texts[rel] = txt
    return texts


def _dispatch_extractors(
    collector: _UiCollector,
    files: list[tuple[str, str]],
    texts: dict[str, str],
) -> None:
    is_nextjs_project = _is_nextjs_repo(texts)
    composable_names: set[str] = set()
    swift_views: set[str] = set()
    for rel, lang in files:
        txt = texts.get(rel, "")
        if lang == "kotlin":
            composable_names.update(m.group(1) for m in _COMPOSE_FUN_RE.finditer(txt))
        elif lang == "swift":
            swift_views.update(m.group(1) for m in _SWIFT_VIEW_STRUCT_RE.finditer(txt))

    for rel, lang in files:
        src_txt = texts.get(rel)
        if not src_txt:
            continue
        if lang in ("typescript", "javascript"):
            _extract_react_and_next(collector, rel, src_txt, is_nextjs_project=is_nextjs_project)
            if "vue-router" in src_txt or "createRouter" in src_txt or "VueRouter" in src_txt:
                _extract_vue_router_and_sfc(collector, rel, src_txt, is_sfc=False)
        elif lang == "vue":
            _extract_vue_router_and_sfc(collector, rel, src_txt, is_sfc=True)
        elif lang == "dart":
            _extract_flutter_ui(collector, rel, src_txt)
        elif lang in ("kotlin", "java"):
            _extract_android_code(collector, rel, src_txt, composable_names)
        elif lang == "xml":
            _extract_android_nav_xml(collector, rel, src_txt)
        elif lang == "swift":
            _extract_swiftui(collector, rel, src_txt, swift_views)


def resolve_ui_navigation(
    store_or_conn: GraphStore | sqlite3.Connection,
    root: Path,
    files_by_lang: Mapping[str, Iterable[str]] | Iterable[str] | None = None,
) -> int:
    """Quét và liên kết màn hình (`screen`), widget (`widget`), điều hướng (`NAVIGATES_TO`) và cấu thành (`COMPOSES`)."""
    store = store_or_conn if isinstance(store_or_conn, GraphStore) else GraphStore(store_or_conn)
    # Dọn dữ liệu UI resolver cũ TRƯỚC khi nạp _SymbolIndex để chạy lặp idempotent 100%
    store.conn.execute("DELETE FROM canh WHERE loai_con LIKE 'ui.%'")
    store.conn.execute("DELETE FROM nut WHERE nguon_goc = 'resolver' AND loai_nut IN ('screen', 'widget')")

    root_resolved = Path(root).resolve()
    files = _collect_target_files(store, files_by_lang)
    if not files:
        return 0

    texts = _load_texts(root_resolved, files)
    if not texts:
        return 0

    extra_nav_xml: dict[str, str] = {}
    if any(lang in ("kotlin", "java") for _, lang in files):
        seen_rels = {rel for rel, _ in files}
        for xrel in _discover_android_nav_xml_on_disk(root_resolved):
            if xrel not in seen_rels:
                xtxt = _read_text_safe(root_resolved, xrel)
                if xtxt:
                    extra_nav_xml[xrel] = xtxt

    sym_index = _SymbolIndex(store)
    collector = _UiCollector(sym_index, files, texts)
    _dispatch_extractors(collector, files, texts)

    for xrel, xtxt in sorted(extra_nav_xml.items()):
        _extract_android_nav_xml(collector, xrel, xtxt)

    return _emit_to_store(store, collector)
