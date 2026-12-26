"""Xây dựng góc nhìn Màn hình & Giao diện (Storyboard, Component Tree, State, User Journeys, Design Tokens).

- Chỉ phụ thuộc `core.*`, `storage.*` và nội bộ `analysis.screens.*`, tuyệt đối không tạo vòng phụ thuộc.
- Mọi tệp, nút, cạnh và bảng DB đều lọc qua `keep_file` (`SourcePolicy`) và đọc an toàn qua `read_contained_text`.
"""
from __future__ import annotations

import json
import posixpath
import re
from collections import Counter, defaultdict, deque
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.screens.design_tokens import extract_design_tokens
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import (
    FileTooLargeError,
    UnsafeProjectPathError,
    read_contained_text,
    resolve_contained_path,
)
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.core.text.sanitize import escape_display_identifier
from nexgraph_engine.storage.store.graph_store import GraphStore

_MAX_FILE_BYTES = 1_000_000
_MAX_EVIDENCE = 12
_MAX_JOURNEYS = 50
_MAX_UI_HOPS = 2
_MAX_SERVER_HOPS = 3
MAX_TREE_DEPTH = 64
_NEXT_CONFIG_NAMES = frozenset({"next.config.js", "next.config.mjs", "next.config.ts", "next.config.cjs"})

_UI_LANGS = frozenset({"typescript", "javascript", "vue", "svelte", "astro", "dart", "kotlin", "java", "swift", "blade", "erb"})
_UI_EXTS = frozenset({".tsx", ".jsx", ".vue", ".svelte", ".astro", ".dart", ".kt", ".kts", ".swift", ".erb"})
_UI_TEMPLATE_SUFFIXES = (".blade.php", ".html.erb", ".erb", ".twig", ".ejs", ".hbs", ".njk")
_STATE_UI_EXTS = frozenset({".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".astro", ".dart", ".kt", ".kts", ".swift"})
_NON_UI_EXTS = frozenset({
    ".rs", ".py", ".pyi", ".go", ".c", ".h", ".cpp", ".cc", ".cxx", ".hpp",
    ".r", ".pas", ".pp", ".sol", ".php", ".rb", ".sh", ".bash", ".ps1", ".sql",
    ".cs", ".lua", ".scala", ".zig", ".ex", ".exs", ".erl", ".jl", ".tf",
})

_PARAM_COLON_RE = re.compile(r":([A-Za-z_][A-Za-z0-9_]*)")
_PARAM_BRACKET_RE = re.compile(r"\[(?:\.\.\.)?([A-Za-z_][A-Za-z0-9_]*)\]")
_PARAM_BRACE_RE = re.compile(r"\{([A-Za-z_][A-Za-z0-9_]*)(?::[^}]*)?\}")
_PARAM_ANGLE_RE = re.compile(r"<(?:[A-Za-z_]+:)?([A-Za-z_][A-Za-z0-9_]*)>")

_SIG_ROUTE_RE = re.compile(r"\b(?:route|path)\s*=\s*([^\s;,)]+)")
_SIG_FW_RE = re.compile(r"\bframework\s*=\s*([^;\n)]+)")

# Router extraction patterns (safe, deterministic)
_REACT_ROUTE_ATTR_RE = re.compile(
    r"""<Route\b[^>]*\bpath\s*=\s*['"]([^'"]+)['"][^>]*\b(?:element\s*=\s*\{<\s*([A-Z][A-Za-z0-9_]*)|component\s*=\s*\{\s*([A-Z][A-Za-z0-9_]*)\s*\})""",
    re.DOTALL,
)
_REACT_ROUTE_ATTR_REV_RE = re.compile(
    r"""<Route\b[^>]*\b(?:element\s*=\s*\{<\s*([A-Z][A-Za-z0-9_]*)|component\s*=\s*\{\s*([A-Z][A-Za-z0-9_]*)\s*\})[^>]*\bpath\s*=\s*['"]([^'"]+)['"]""",
    re.DOTALL,
)
_REACT_ROUTE_OBJ_RE = re.compile(
    r"""\{\s*path\s*:\s*['"]([^'"]+)['"][^}]{0,240}?(?:element\s*:\s*<\s*([A-Z][A-Za-z0-9_]*)|component\s*:\s*([A-Z][A-Za-z0-9_]*))""",
    re.DOTALL,
)
_VUE_ROUTE_OBJ_RE = re.compile(
    r"""\{\s*path\s*:\s*['"]([^'"]+)['"][^}]{0,260}?component\s*:\s*(?:\(\)\s*=>\s*import\(\s*['"]([^'"]+)['"]\s*\)|([A-Z][A-Za-z0-9_]*))""",
    re.DOTALL,
)
_FLUTTER_GOROUTE_PATH_RE = re.compile(
    r"""GoRoute\s*\([^)]*?\bpath\s*:\s*['"]([^'"]+)['"][\s\S]{0,260}?(?:builder|pageBuilder)\s*:\s*\([^)]*\)\s*(?:=>|\{[\s\S]{0,80}?return)\s*(?:const\s+)?([A-Z][A-Za-z0-9_]*)\s*\(""",
)
_FLUTTER_MAT_ROUTE_RE = re.compile(
    r"""['"](/[^'"]*)['"]\s*:\s*\([^)]*\)\s*(?:=>|\{[\s\S]{0,80}?return)\s*(?:const\s+)?([A-Z][A-Za-z0-9_]*)\s*\(""",
)
_FLUTTER_GETPAGE_RE = re.compile(
    r"""GetPage\s*\([^)]*?\bname\s*:\s*['"]([^'"]+)['"][\s\S]{0,200}?\bpage\s*:\s*\(\s*\)\s*(?:=>|\{[\s\S]{0,60}?return)\s*(?:const\s+)?([A-Z][A-Za-z0-9_]*)\s*\(""",
)
_COMPOSE_ROUTE_RE = re.compile(
    r"""composable\s*\(\s*['"]([^'"]+)['"]\s*\)\s*\{[^}]{0,200}?\b([A-Z][A-Za-z0-9_]*)\s*\(""",
)
_NEXT_APP_PAGE_RE = re.compile(r"(?:^|/)app(?P<subpath>(?:/[^/]+)*)/page\.(?:[cm]?[jt]sx?)$")
_NEXT_PAGES_RE = re.compile(r"(?:^|/)pages(?P<subpath>(?:/[^/]+)+)\.(?:[cm]?[jt]sx?)$")
_SVELTE_PAGE_RE = re.compile(r"(?:^|/)(?:src/)?routes(?P<subpath>(?:/[^/]+)*)/\+page\.svelte$")
_SOLID_ROUTE_PAGE_RE = re.compile(r"(?:^|/)(?:src/)?routes(?P<subpath>(?:/[^/]+)+)\.(?:[jt]sx)$")
_ASTRO_PAGE_RE = re.compile(r"(?:^|/)(?:src/)?pages(?P<subpath>(?:/[^/]+)+)\.astro$")

_SKIP_WIDGET_NAMES = frozenset({
    "Routes", "Route", "Switch", "BrowserRouter", "Router", "Link", "NavLink", "Outlet",
    "Navigate", "Redirect", "StrictMode", "ErrorBoundary", "Portal", "Show", "For", "Match",
    "Fragment", "Suspense", "SuspenseList", "Provider", "BlocProvider", "BlocBuilder", "BlocListener",
    "MultiBlocProvider", "ChangeNotifierProvider", "Consumer", "Scaffold", "Container",
    "Column", "Row", "Text", "Center", "Padding", "SizedBox", "SafeArea", "MaterialApp",
    "CustomTransitionPage", "MaterialPage", "Widget", "BuildContext", "React", "View",
})
_NON_COMPONENT_SUFFIX_RE = re.compile(
    r"(?:Service|Repository|Repo|(?<!View)Controller|Slice|Store|Bloc|Cubit|Provider|ViewModel|Dto|DTO|Guard|Middleware|Pipe|Helper|Utils|Api|Client|Props)$"
)
_TS_TYPE_DECL_RE = re.compile(r"^\s*(?:export\s+)?(?:interface|type)\s+[A-Za-z_$]")

# Tránh nhận nhầm tham số generic TS (`useState<User>()`, `Array<Card>()`, `React.FC<Props>`) thành thẻ JSX.
_JSX_TAG_RE = re.compile(r"(?<![A-Za-z0-9_$.])<([A-Z][A-Za-z0-9_]*)[\s/>]")
_DART_CTOR_RE = re.compile(r"\b([A-Z][A-Za-z0-9_]*)\s*\(")

# State detection patterns
_REDUX_SLICE_HEAD_RE = re.compile(
    r"""(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*createSlice\s*\(\s*\{""",
)
_ZUSTAND_STORE_RE = re.compile(
    r"""(?:export\s+)?(?:const|let|var)\s+(use[A-Z][A-Za-z0-9_$]*|[A-Za-z_$][A-Za-z0-9_$]*Store)\s*=\s*create(?:Store)?(?:<[^>]*>)?\s*\(""",
)
_SOLID_STORE_RE = re.compile(
    r"""export\s+(?:const|let|var)\s+(?:\[\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:,\s*[^\]]*)?\]|([A-Za-z_$][A-Za-z0-9_$]*))\s*=\s*create(?:Store|Signal)(?:<[^>]*>)?\s*\(""",
)
_REACT_CONTEXT_RE = re.compile(
    r"""(?:export\s+)?(?:const|let|var)\s+([A-Z][A-Za-z0-9_$]*Context)\s*=\s*(?:React\.)?createContext""",
)
_PINIA_STORE_RE = re.compile(
    r"""(?:export\s+)?(?:const|let|var)\s+(use[A-Za-z0-9_$]*)\s*=\s*defineStore\s*\(\s*['"]([^'"]+)['"]""",
)
_BLOC_CLASS_RE = re.compile(
    r"""\bclass\s+([A-Z][A-Za-z0-9_]*)\s+extends\s+(Bloc|Cubit|ChangeNotifier|StateNotifier|Notifier|AsyncNotifier|GetxController)\b""",
)
_ANDROID_VM_RE = re.compile(
    r"""\bclass\s+([A-Z][A-Za-z0-9_]*)\s*(?:\([^)]*\))?\s*:\s*(?:Android)?ViewModel\s*\(""",
)
_SWIFT_OBS_RE = re.compile(
    r"""(?:@Observable\s+(?:final\s+)?class\s+([A-Z][A-Za-z0-9_]*)|class\s+([A-Z][A-Za-z0-9_]*)\s*:\s*[^{]*\bObservableObject\b)""",
)
_SVELTE_STORE_RE = re.compile(
    r"""(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:writable|readable|derived)(?:<[^>]*>)?\s*\(""",
)
_SVELTE_RUNE_EXPORT_RE = re.compile(
    r"""export\s+(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:\$state|\$derived)(?:<[^>]*>)?\s*\(""",
)
_SVELTE_LOCAL_STATE_RE = re.compile(
    r"""\blet\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:\$state|\$derived)\s*(?:<[^>]*>)?\s*\(""",
)
_JS_COMMENT_RE = re.compile(
    r"""(?P<str>'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`)|(?P<block>/\*[\s\S]*?\*/)|(?P<line>//[^\n]*)"""
)
_WORD_IDENT_RE = re.compile(r"\b[A-Za-z_$][A-Za-z0-9_$]*\b")
_VUE_IMPORT_RE = re.compile(r"""(?:from\s+['"]vue-router['"]|require\s*\(\s*['"]vue-router['"]\s*\))""")
_SOLID_IMPORT_RE = re.compile(
    r"""(?:from\s+['"](?:solid-js(?:/[^'"]+)?|@solidjs/[^'"]+)['"]|require\s*\(\s*['"](?:solid-js(?:/[^'"]+)?|@solidjs/[^'"]+)['"]\s*\))"""
)


def _strip_js_comments_preserve_lines(text: str) -> str:
    def _repl(m: re.Match[str]) -> str:
        if m.group("str") is not None:
            return m.group(0)
        if m.group("block") is not None:
            return "\n" * m.group(0).count("\n")
        return ""
    return _JS_COMMENT_RE.sub(_repl, text)


def _is_ui_file(rel: str, lang: str) -> bool:
    low = rel.lower()
    if low.endswith(_UI_TEMPLATE_SUFFIXES):
        return True
    ext = posixpath.splitext(low)[1]
    if ext in _NON_UI_EXTS:
        return False
    return lang in _UI_LANGS or ext in _UI_EXTS


def _is_state_scannable_file(rel: str, lang: str) -> bool:
    ext = posixpath.splitext(rel)[1].lower()
    if ext in _NON_UI_EXTS:
        return False
    return ext in _STATE_UI_EXTS or lang in _UI_LANGS


def _ui_lang_family(rel: str, lang: str) -> str:
    ext = posixpath.splitext(rel)[1].lower()
    if ext == ".dart" or lang == "dart":
        return "dart"
    if ext in (".kt", ".kts") or lang in ("kotlin", "java"):
        return "jvm"
    if ext == ".swift" or lang == "swift":
        return "swift"
    return "web"

# Hàm vòng đời của Notifier/Bloc/ViewModel: không phải hành động người dùng kích hoạt.
_STATE_LIFECYCLE_METHODS = frozenset({"build", "dispose", "initState", "didChangeDependencies", "onInit", "onReady", "onClose", "close"})

_STATE_READ_LINE_RE = re.compile(
    r"\b(?:useSelector|useAppSelector|useContext|BlocBuilder|BlocConsumer|context\.watch|ref\.watch|Obx|collectAsState|storeToRefs|@ObservedObject|@StateObject|@EnvironmentObject|\$derived)\b"
)
_STATE_WRITE_LINE_RE = re.compile(
    r"\b(?:dispatch|emit|setState|notifyListeners|useDispatch|context\.read|ref\.read)\b|\.add\s*\(|(?:\.update|\.set|\.value\s*=)"
)
_TRIGGER_ATTR_RE = re.compile(
    r"""\b(onClick|onChange|onSubmit|onPress|onPressed|onTap|@click|@submit|on:[a-zA-Z]+(?:\|[a-zA-Z]+)*|onclick|onsubmit|onchange)\s*[:=]\s*\{?\s*(?:\(\)\s*=>\s*)?([A-Za-z_$][A-Za-z0-9_$.]*)"""
)


class _FileTextReader:
    """Đọc tệp nguồn an toàn trong `root`, tuân thủ tuyệt đối `keep_file`."""

    def __init__(self, root: Path, keep_file: Callable[[str], bool] | None) -> None:
        self._root = Path(root)
        self._keep_file = keep_file
        self._cache: dict[str, str | None] = {}

    def text(self, rel_path: str | None) -> str | None:
        if not rel_path or rel_path == EXTERNAL_FILE:
            return None
        if self._keep_file is not None and not self._keep_file(rel_path):
            return None
        if rel_path not in self._cache:
            try:
                _, content = read_contained_text(self._root, rel_path, max_bytes=_MAX_FILE_BYTES)
                self._cache[rel_path] = content
            except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
                self._cache[rel_path] = None
        return self._cache[rel_path]

    def lines(self, rel_path: str | None) -> list[str] | None:
        raw = self.text(rel_path)
        return raw.splitlines() if raw is not None else None


@dataclass
class _NodeRow:
    pk: int
    id: str
    kind: str
    label: str
    qname: str
    line_start: int
    line_end: int
    origin: str
    sig: str | None
    doc: str | None
    file: str
    lang: str


@dataclass
class _GraphContext:
    allowed_files: dict[int, str]
    file_langs: dict[str, str]
    test_files: set[str]
    nodes_by_pk: dict[int, _NodeRow]
    nodes_by_id: dict[str, _NodeRow]
    nodes_by_file: dict[str, list[_NodeRow]]
    file_node_pks: dict[str, int]
    calls_out: dict[int, list[int]]
    composes_out: dict[int, list[tuple[int, int | None, str | None]]]
    contains_out: dict[int, list[int]]
    http_calls_out: dict[int, list[tuple[int, int | None, str | None]]]
    navigates_out: dict[int, list[tuple[int, int | None, str | None]]]
    handles_by_route: dict[int, list[tuple[int, int | None, str | None]]]
    refs_out: dict[int, list[tuple[int, int | None, str | None]]]
    uses_type_out: dict[int, list[tuple[int, int | None, str | None]]]
    imports_of_file: dict[str, set[str]]
    file_imports_out: dict[str, set[str]]


def _load_allowed_files_meta(
    store: GraphStore,
    keep_file: Callable[[str], bool] | None,
) -> tuple[dict[int, str], dict[str, str], set[str]]:
    allowed_files: dict[int, str] = {}
    file_langs: dict[str, str] = {}
    test_files: set[str] = set()
    for r in store.conn.execute(
        "SELECT ma_tep, duong_dan_tuong_doi, ngon_ngu, la_kiem_thu FROM tep ORDER BY duong_dan_tuong_doi"
    ):
        rel = str(r["duong_dan_tuong_doi"])
        if rel == EXTERNAL_FILE or "://" in rel or (keep_file is not None and not keep_file(rel)):
            continue
        fid = int(r["ma_tep"])
        allowed_files[fid] = rel
        file_langs[rel] = str(r["ngon_ngu"])
        if int(r["la_kiem_thu"]):
            test_files.add(rel)
    return allowed_files, file_langs, test_files


def _load_allowed_nodes(
    store: GraphStore,
    allowed_files: dict[int, str],
    file_langs: dict[str, str],
) -> tuple[dict[int, _NodeRow], dict[str, _NodeRow], dict[str, list[_NodeRow]], dict[str, int]]:
    nodes_by_pk: dict[int, _NodeRow] = {}
    nodes_by_id: dict[str, _NodeRow] = {}
    nodes_by_file: dict[str, list[_NodeRow]] = defaultdict(list)
    file_node_pks: dict[str, int] = {}
    for r in store.conn.execute(
        "SELECT ma_nut, id_nut, loai_nut, nhan, ten_day_du, dong_bat_dau, dong_ket_thuc,"
        " la_kiem_thu, nguon_goc, chu_ky, tai_lieu, ma_tep FROM nut ORDER BY ma_tep, dong_bat_dau, id_nut"
    ):
        ma_tep = r["ma_tep"]
        if ma_tep is None:
            continue
        rel = allowed_files.get(int(ma_tep))
        if rel is None:
            continue
        kind = str(r["loai_nut"])
        if int(r["la_kiem_thu"]) and kind != NodeKind.FILE.value:
            continue
        pk = int(r["ma_nut"])
        row = _NodeRow(
            pk=pk,
            id=str(r["id_nut"]),
            kind=kind,
            label=str(r["nhan"]),
            qname=str(r["ten_day_du"]),
            line_start=int(r["dong_bat_dau"] or 1),
            line_end=int(r["dong_ket_thuc"] or r["dong_bat_dau"] or 1),
            origin=str(r["nguon_goc"]),
            sig=r["chu_ky"],
            doc=r["tai_lieu"],
            file=rel,
            lang=file_langs.get(rel, ""),
        )
        nodes_by_pk[pk] = row
        nodes_by_id[row.id] = row
        nodes_by_file[rel].append(row)
        if kind == NodeKind.FILE.value:
            file_node_pks[rel] = pk
    return nodes_by_pk, nodes_by_id, nodes_by_file, file_node_pks


def _load_graph_context(store: GraphStore, keep_file: Callable[[str], bool] | None) -> _GraphContext:
    allowed_files, file_langs, test_files = _load_allowed_files_meta(store, keep_file)
    nodes_by_pk, nodes_by_id, nodes_by_file, file_node_pks = _load_allowed_nodes(
        store, allowed_files, file_langs
    )

    calls_out: dict[int, list[int]] = defaultdict(list)
    composes_out: dict[int, list[tuple[int, int | None, str | None]]] = defaultdict(list)
    contains_out: dict[int, list[int]] = defaultdict(list)
    http_calls_out: dict[int, list[tuple[int, int | None, str | None]]] = defaultdict(list)
    navigates_out: dict[int, list[tuple[int, int | None, str | None]]] = defaultdict(list)
    handles_by_route: dict[int, list[tuple[int, int | None, str | None]]] = defaultdict(list)
    refs_out: dict[int, list[tuple[int, int | None, str | None]]] = defaultdict(list)
    uses_type_out: dict[int, list[tuple[int, int | None, str | None]]] = defaultdict(list)
    file_imports_out: dict[str, set[str]] = defaultdict(set)

    edge_buckets: dict[str, dict[int, list[tuple[int, int | None, str | None]]]] = {
        EdgeType.COMPOSES.value: composes_out,
        EdgeType.HTTP_CALLS.value: http_calls_out,
        EdgeType.NAVIGATES_TO.value: navigates_out,
        EdgeType.REFERENCES.value: refs_out,
        EdgeType.USES_TYPE.value: uses_type_out,
    }

    for r in store.conn.execute(
        "SELECT ma_nut_nguon, ma_nut_dich, loai_canh, loai_con, dong_bang_chung FROM canh ORDER BY ma_canh"
    ):
        sp = int(r["ma_nut_nguon"])
        dp = int(r["ma_nut_dich"])
        if sp not in nodes_by_pk or dp not in nodes_by_pk:
            continue
        etype = str(r["loai_canh"])
        sub = r["loai_con"]
        ev_line = int(r["dong_bang_chung"]) if r["dong_bang_chung"] is not None else None
        if etype == EdgeType.CALLS.value:
            calls_out[sp].append(dp)
        elif etype == EdgeType.IMPORTS.value:
            src_f = nodes_by_pk[sp].file
            dst_f = nodes_by_pk[dp].file
            if src_f != dst_f:
                file_imports_out[src_f].add(dst_f)
        elif etype in (EdgeType.CONTAINS.value, EdgeType.DEFINES.value):
            contains_out[sp].append(dp)
        elif etype == EdgeType.HANDLES.value:
            handles_by_route[dp].append((sp, ev_line, sub))
        elif etype in edge_buckets:
            edge_buckets[etype][sp].append((dp, ev_line, sub))

    imports_of_file: dict[str, set[str]] = defaultdict(set)
    for r in store.conn.execute(
        "SELECT t.ma_tep, r.ten_tham_chieu FROM tham_chieu_chua_phan_giai r"
        " JOIN nut n ON n.ma_nut = r.ma_nut_nguon JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE r.loai_tham_chieu = 'IMPORTS'"
    ):
        rel_val = allowed_files.get(int(r["ma_tep"]))
        if rel_val is not None:
            imports_of_file[rel_val].add(str(r["ten_tham_chieu"]).lower())

    return _GraphContext(
        allowed_files=allowed_files,
        file_langs=file_langs,
        test_files=test_files,
        nodes_by_pk=nodes_by_pk,
        nodes_by_id=nodes_by_id,
        nodes_by_file=nodes_by_file,
        file_node_pks=file_node_pks,
        calls_out=calls_out,
        composes_out=composes_out,
        contains_out=contains_out,
        http_calls_out=http_calls_out,
        navigates_out=navigates_out,
        handles_by_route=handles_by_route,
        refs_out=refs_out,
        uses_type_out=uses_type_out,
        imports_of_file=imports_of_file,
        file_imports_out=file_imports_out,
    )


def _line_of_offset(text: str, offset: int) -> int:
    return text.count("\n", 0, max(0, offset)) + 1


def _clean_name(raw: str) -> str:
    return raw.removesuffix("()").rsplit(".", 1)[-1].strip()


def _extract_route_params(route_path: str | None) -> list[str]:
    if not route_path:
        return []
    params: list[str] = []
    for pat in (_PARAM_COLON_RE, _PARAM_BRACKET_RE, _PARAM_BRACE_RE, _PARAM_ANGLE_RE):
        for m in pat.finditer(route_path):
            name = m.group(1)
            if name and name not in params:
                params.append(name)
    return params


def _parse_route_node_identity(label: str, qname: str) -> tuple[str, str]:
    if qname.startswith("__route__"):
        rest = qname[len("__route__"):]
        meth, sep, rpath = rest.partition("__")
        if sep and meth and rpath:
            return meth.upper(), rpath
    if qname.startswith("__fw_route__NEXT_PAGE__"):
        return "PAGE", qname[len("__fw_route__NEXT_PAGE__"):] or "/"
    if qname.startswith("__fw_route__FLUTTER__"):
        return "ROUTE", qname[len("__fw_route__FLUTTER__"):] or "/"
    parts = (label or "").strip().split(None, 1)
    if len(parts) == 2:
        return parts[0].upper(), parts[1]
    return "ANY", (label or "/").strip() or "/"


def _next_page_route(rel: str) -> str | None:
    m_app = _NEXT_APP_PAGE_RE.search(rel)
    if m_app:
        raw_segs = [
            s for s in m_app.group("subpath").split("/")
            if s and not (s.startswith("(") and s.endswith(")"))
        ]
        return "/" + "/".join(raw_segs)
    m_pages = _NEXT_PAGES_RE.search(rel)
    if m_pages:
        sub = m_pages.group("subpath")
        if sub.startswith("/api/") or posixpath.basename(sub).startswith("_"):
            return None
        segs = [s for s in sub.split("/") if s]
        if segs and segs[-1] == "index":
            segs = segs[:-1]
        return "/" + "/".join(segs)
    return None


def _balanced_brace_body(text: str, open_index: int, limit: int = 3000) -> str | None:
    depth = 0
    start = open_index + 1
    for i in range(start, min(len(text), start + limit)):
        ch = text[i]
        if ch == "{":
            depth += 1
        elif ch == "}":
            if depth == 0:
                return text[start:i]
            depth -= 1
    return None


_FW_SLUG_LABELS: dict[str, str] = {
    "react_router": "React Router",
    "nextjs": "Next.js",
    "vue_router": "Vue Router",
    "vue": "Vue",
    "svelte": "Svelte",
    "sveltekit": "SvelteKit",
    "flutter": "Flutter",
    "go_router": "Flutter (go_router)",
    "getx": "Flutter (GetX)",
    "compose": "Jetpack Compose",
    "android": "Android",
    "swiftui": "SwiftUI",
    "react": "React",
}


def _parse_doc_meta(doc: str | None) -> dict[str, Any]:
    if not doc or not doc.lstrip().startswith("{"):
        return {}
    try:
        parsed = json.loads(doc)
        return parsed if isinstance(parsed, dict) else {}
    except ValueError:
        return {}


def _is_nextjs_project(
    root: Path,
    ctx: _GraphContext,
    keep_file: Callable[[str], bool] | None,
) -> bool:
    if any(posixpath.basename(rel) in _NEXT_CONFIG_NAMES for rel in ctx.file_langs):
        return True
    for cfg in sorted(_NEXT_CONFIG_NAMES):
        if keep_file is not None and not keep_file(cfg):
            continue
        try:
            resolve_contained_path(root, cfg, must_be_file=True)
            return True
        except (FileNotFoundError, UnsafeProjectPathError, OSError):
            continue
    pkg_rels = [rel for rel in sorted(ctx.file_langs) if posixpath.basename(rel) == "package.json"]
    if "package.json" not in pkg_rels:
        pkg_rels.insert(0, "package.json")
    for rel in pkg_rels:
        if keep_file is not None and not keep_file(rel):
            continue
        try:
            _, text = read_contained_text(root, rel, max_bytes=262_144)
            data = json.loads(text)
        except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError, ValueError):
            continue
        if isinstance(data, dict):
            for sec in ("dependencies", "devDependencies", "peerDependencies"):
                deps = data.get(sec)
                if isinstance(deps, dict) and "next" in deps:
                    return True
    return any(
        imp == "next" or imp.startswith("next/")
        for imps in ctx.imports_of_file.values()
        for imp in imps
    )


def _has_solid_project(
    root: Path,
    ctx: _GraphContext,
    keep_file: Callable[[str], bool] | None,
) -> bool:
    for imps in ctx.imports_of_file.values():
        if any(imp == "solid-js" or imp.startswith(("solid-js/", "@solidjs/")) for imp in imps):
            return True
    pkg_rels = [rel for rel in sorted(ctx.file_langs) if posixpath.basename(rel) == "package.json"]
    if "package.json" not in pkg_rels:
        pkg_rels.insert(0, "package.json")
    for rel in pkg_rels[:12]:
        if keep_file is not None and not keep_file(rel):
            continue
        try:
            _, text = read_contained_text(root, rel, max_bytes=262_144)
            data = json.loads(text)
        except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError, ValueError):
            continue
        if isinstance(data, dict):
            for sec in ("dependencies", "devDependencies", "peerDependencies"):
                deps = data.get(sec)
                if isinstance(deps, dict) and any(k in deps for k in ("solid-js", "@solidjs/router", "@solidjs/start")):
                    return True
    return False


def _infer_ui_framework(
    rel: str,
    lang: str,
    ctx: _GraphContext,
    reader: _FileTextReader,
    sig: str | None = None,
    doc: str | None = None,
    *,
    has_nextjs: bool = False,
) -> str:
    if sig:
        fw_m = _SIG_FW_RE.search(sig)
        if fw_m:
            raw_fw = fw_m.group(1).strip()
            return _FW_SLUG_LABELS.get(raw_fw.lower(), raw_fw)
    doc_fw = _parse_doc_meta(doc).get("framework")
    if isinstance(doc_fw, str) and doc_fw.strip():
        return _FW_SLUG_LABELS.get(doc_fw.strip().lower(), doc_fw.strip())
    low_rel = rel.lower()
    imps_set = ctx.imports_of_file.get(rel, set())
    imps = " ".join(imps_set)
    text = reader.text(rel) or ""
    clean_text = _strip_js_comments_preserve_lines(text) if low_rel.endswith((".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs")) else text
    if low_rel.endswith(".astro"):
        return "Astro"
    if low_rel.endswith(".vue") or "vue-router" in imps_set or _VUE_IMPORT_RE.search(clean_text):
        return "Vue Router" if ("vue-router" in imps_set or _VUE_IMPORT_RE.search(clean_text)) else "Vue"
    if low_rel.endswith(".svelte") or "@sveltejs/kit" in imps or "$app/navigation" in clean_text:
        return "SvelteKit" if ("@sveltejs/kit" in imps or "$app/" in clean_text or "+page.svelte" in low_rel) else "Svelte"
    if (
        "@solidjs/start" in imps
        or "@solidjs/router" in imps
        or "solid-js" in imps
        or _SOLID_IMPORT_RE.search(clean_text)
    ):
        if "@solidjs/start" in imps or "@solidjs/start" in clean_text:
            return "SolidStart"
        if "@solidjs/router" in imps or "@solidjs/router" in clean_text:
            return "Solid Router"
        return "SolidJS"
    if (
        (has_nextjs and (_NEXT_APP_PAGE_RE.search(rel) or _NEXT_PAGES_RE.search(rel)))
        or "next/navigation" in imps
        or "next/router" in imps
    ):
        return "Next.js"
    if "react-router" in imps or "react-router" in clean_text or "<Route" in clean_text or "createBrowserRouter" in clean_text:
        return "React Router"
    if lang == "dart" or low_rel.endswith(".dart"):
        if "go_router" in imps or "GoRoute" in text:
            return "Flutter (go_router)"
        if "get" in imps_set or "GetPage" in text or "GetxController" in text:
            return "Flutter (GetX)"
        return "Flutter"
    if lang in ("kotlin", "java") or low_rel.endswith((".kt", ".kts")):
        return "Jetpack Compose" if ("@Composable" in text or "NavHost" in text) else "Android"
    if lang == "swift" or low_rel.endswith(".swift"):
        return "SwiftUI"
    if low_rel.endswith((".tsx", ".jsx")) or "react" in imps:
        return "React"
    return lang.title() if lang else "UI"


def _scan_js_router(rel: str, text: str, by_name: dict[str, tuple[str, str]]) -> None:
    clean = _strip_js_comments_preserve_lines(text)
    is_solid = bool(_SOLID_IMPORT_RE.search(clean))
    is_vue = rel.lower().endswith(".vue") or bool(_VUE_IMPORT_RE.search(clean))
    default_fw = "Solid Router" if is_solid else "React Router"

    for pat in (_REACT_ROUTE_ATTR_RE, _REACT_ROUTE_OBJ_RE):
        for m in pat.finditer(clean):
            comp = m.group(2) or m.group(3)
            if comp and comp not in _SKIP_WIDGET_NAMES and not _NON_COMPONENT_SUFFIX_RE.search(comp):
                by_name.setdefault(comp, (m.group(1), default_fw))
    for m in _REACT_ROUTE_ATTR_REV_RE.finditer(clean):
        comp = m.group(1) or m.group(2)
        rpath = m.group(3)
        if comp and comp not in _SKIP_WIDGET_NAMES and not _NON_COMPONENT_SUFFIX_RE.search(comp):
            by_name.setdefault(comp, (rpath, default_fw))
    if is_vue:
        for m in _VUE_ROUTE_OBJ_RE.finditer(clean):
            rpath, imp_path, comp = m.group(1), m.group(2), m.group(3)
            if imp_path:
                stem = posixpath.splitext(posixpath.basename(imp_path))[0]
                if stem not in _SKIP_WIDGET_NAMES:
                    by_name.setdefault(stem, (rpath, "Vue Router"))
            if comp and comp not in _SKIP_WIDGET_NAMES and not _NON_COMPONENT_SUFFIX_RE.search(comp):
                by_name.setdefault(comp, (rpath, "Vue Router"))


def _scan_dart_router(text: str, by_name: dict[str, tuple[str, str]]) -> None:
    for pat, fw in (
        (_FLUTTER_GOROUTE_PATH_RE, "Flutter (go_router)"),
        (_FLUTTER_MAT_ROUTE_RE, "Flutter"),
        (_FLUTTER_GETPAGE_RE, "Flutter (GetX)"),
    ):
        for m in pat.finditer(text):
            if m.group(2) not in _SKIP_WIDGET_NAMES:
                by_name.setdefault(m.group(2), (m.group(1), fw))


def _file_route_from_subpath(sub: str) -> str:
    segs = [s for s in sub.split("/") if s and not (s.startswith("(") and s.endswith(")"))]
    if segs and segs[-1].lower() == "index":
        segs.pop()
    return "/" + "/".join(segs)


def _collect_router_mappings(
    ctx: _GraphContext,
    reader: _FileTextReader,
    *,
    has_nextjs: bool = False,
    has_solid: bool = False,
) -> tuple[dict[str, tuple[str, str]], dict[str, tuple[str, str]]]:
    """Quét cấu hình router tĩnh trong các tệp UI cho phép -> `(by_name, by_file)` ánh xạ tới `(route_path, framework)`."""
    by_name: dict[str, tuple[str, str]] = {}
    by_file: dict[str, tuple[str, str]] = {}

    for rel, lang in sorted(ctx.file_langs.items()):
        if rel in ctx.test_files or not _is_ui_file(rel, lang):
            continue
        if has_nextjs:
            next_path = _next_page_route(rel)
            if next_path is not None:
                by_file.setdefault(rel, (next_path, "Next.js"))
        m_svelte = _SVELTE_PAGE_RE.search(rel)
        if m_svelte:
            sub_s = m_svelte.group("subpath") or ""
            segs_s = [s for s in sub_s.split("/") if s and not (s.startswith("(") and s.endswith(")"))]
            by_file.setdefault(rel, ("/" + "/".join(segs_s), "SvelteKit"))
        m_astro = _ASTRO_PAGE_RE.search(rel)
        if m_astro:
            by_file.setdefault(rel, (_file_route_from_subpath(m_astro.group("subpath") or ""), "Astro"))
        if has_solid:
            m_solid = _SOLID_ROUTE_PAGE_RE.search(rel)
            if m_solid:
                by_file.setdefault(rel, (_file_route_from_subpath(m_solid.group("subpath") or ""), "SolidStart"))

        text = reader.text(rel)
        if not text:
            continue
        if lang in ("typescript", "javascript", "vue"):
            _scan_js_router(rel, text, by_name)
        elif lang == "dart":
            _scan_dart_router(text, by_name)
        elif lang in ("kotlin", "java"):
            for m in _COMPOSE_ROUTE_RE.finditer(text):
                if m.group(2) not in _SKIP_WIDGET_NAMES:
                    by_name.setdefault(m.group(2), (m.group(1), "Jetpack Compose"))

    return by_name, by_file


def _companion_state_nodes(ctx: _GraphContext, screen_node: _NodeRow) -> list[_NodeRow]:
    """Tìm các lớp State đi kèm (vd Flutter `_FooState` cho `StatefulWidget` `Foo`) và phương thức bên trong."""
    sname = _clean_name(screen_node.label)
    state_names = {f"_{sname}State", f"{sname}State"}
    file_nodes = ctx.nodes_by_file.get(screen_node.file, ())
    companions: list[_NodeRow] = []
    for n in file_nodes:
        if n.pk == screen_node.pk or n.kind == NodeKind.FILE.value:
            continue
        cname = _clean_name(n.label)
        if cname in state_names or (n.sig and f"State<{sname}>" in n.sig):
            companions.append(n)
    if not companions:
        return []
    extra: list[_NodeRow] = list(companions)
    for comp in companions:
        for n in file_nodes:
            if n.pk != comp.pk and n.kind != NodeKind.FILE.value and comp.line_start <= n.line_start <= comp.line_end:
                extra.append(n)
    return extra


def _reachable_ui_nodes(ctx: _GraphContext, root_node: _NodeRow) -> set[int]:
    """Gom các nút thuộc màn hình + lớp `_State` đi kèm + widget/hook/service con 1-2 bước (tuân thủ `keep_file`)."""
    visited: set[int] = {root_node.pk}
    for comp in _companion_state_nodes(ctx, root_node):
        visited.add(comp.pk)
    # Gồm các phương thức/hàm nằm trong vùng dòng của màn hình hoặc file node nếu màn hình là component chính của tệp
    for peer in ctx.nodes_by_file.get(root_node.file, ()):
        if peer.pk == root_node.pk:
            continue
        if peer.kind == NodeKind.FILE.value:
            # Chỉ gắn file node nếu file chỉ có tối đa 1 screen/widget chính để tránh gom nhầm màn hình khác
            ui_peers = [n for n in ctx.nodes_by_file[root_node.file] if n.kind in (NodeKind.SCREEN.value, NodeKind.WIDGET.value)]
            if len(ui_peers) <= 1:
                visited.add(peer.pk)
        elif root_node.line_start <= peer.line_start <= root_node.line_end:
            visited.add(peer.pk)

    queue: deque[tuple[int, int]] = deque([(pk, 0) for pk in visited])
    while queue:
        cur_pk, depth = queue.popleft()
        if depth >= _MAX_UI_HOPS:
            continue
        nxt_pks = (
            list(ctx.calls_out.get(cur_pk, ()))
            + [dp for dp, _, _ in ctx.composes_out.get(cur_pk, ())]
            + [dp for dp, _, _ in ctx.refs_out.get(cur_pk, ())]
            + list(ctx.contains_out.get(cur_pk, ()))
        )
        for nxt in nxt_pks:
            if nxt not in visited and nxt in ctx.nodes_by_pk:
                visited.add(nxt)
                queue.append((nxt, depth + 1))
    return visited


def _apis_for_reachable_nodes(ctx: _GraphContext, node_pks: set[int]) -> list[dict[str, Any]]:
    seen_routes: dict[str, dict[str, Any]] = {}
    for pk in sorted(node_pks):
        for route_pk, ev_line, _sub in ctx.http_calls_out.get(pk, ()):
            route_node = ctx.nodes_by_pk.get(route_pk)
            if route_node is None or route_node.kind != NodeKind.ROUTE.value:
                continue
            if route_node.id in seen_routes:
                continue
            method, rpath = _parse_route_node_identity(route_node.label, route_node.qname)
            caller = ctx.nodes_by_pk[pk]
            seen_routes[route_node.id] = {
                "id": route_node.id,
                "method": method,
                "path": rpath,
                "label": f"{method} {rpath}",
                "file": caller.file,
                "line": ev_line or caller.line_start,
            }
    return sorted(seen_routes.values(), key=lambda a: (a["method"], a["path"], a["id"]))


def _parse_screen_route_from_node(
    node: _NodeRow,
    ctx: _GraphContext,
    by_name: dict[str, tuple[str, str]],
    by_file: dict[str, tuple[str, str]],
) -> tuple[str | None, str | None]:
    doc_meta = _parse_doc_meta(node.doc)
    doc_fw = doc_meta.get("framework")
    fw_from_doc = _FW_SLUG_LABELS.get(doc_fw.strip().lower(), doc_fw.strip()) if isinstance(doc_fw, str) and doc_fw.strip() else None
    sig = (node.sig or "").strip()
    route_m = _SIG_ROUTE_RE.search(sig)
    if route_m:
        return route_m.group(1).strip("'\""), fw_from_doc
    if sig.startswith("/"):
        return sig.split()[0], fw_from_doc
    doc_route = doc_meta.get("route_path")
    if isinstance(doc_route, str) and doc_route.strip():
        return doc_route.strip(), fw_from_doc
    if node.qname.startswith("/"):
        return node.qname, fw_from_doc
    if "__screen__" in node.qname:
        for part in node.qname.split("__"):
            if part.startswith("/"):
                return part, None
    prefixed_m = re.match(r"^(?:screen|route):(/[^\s]+)", node.qname)
    if prefixed_m:
        return prefixed_m.group(1), None
    # Check HANDLES to fw_route
    for cand_pk in [node.pk, ctx.file_node_pks.get(node.file, -1)]:
        if cand_pk < 0:
            continue
        for route_pk, route_node in ctx.nodes_by_pk.items():
            if route_node.kind == NodeKind.ROUTE.value and (
                route_node.qname.startswith(("__fw_route__NEXT_PAGE__", "__fw_route__FLUTTER__"))
            ):
                for h_pk, _, _ in ctx.handles_by_route.get(route_pk, ()):
                    if h_pk == cand_pk or (h_pk in ctx.nodes_by_pk and ctx.nodes_by_pk[h_pk].file == node.file):
                        _, rpath = _parse_route_node_identity(route_node.label, route_node.qname)
                        return rpath, ("Next.js" if "NEXT_PAGE" in route_node.qname else "Flutter")
    clean = _clean_name(node.label)
    if clean in by_name:
        return by_name[clean]
    if node.file in by_file:
        return by_file[node.file]
    return None, None


def _is_non_screen_symbol(node: _NodeRow, reader: _FileTextReader) -> bool:
    clean = _clean_name(node.label)
    if clean in _SKIP_WIDGET_NAMES or _NON_COMPONENT_SUFFIX_RE.search(clean):
        return True
    if node.kind == NodeKind.TYPE.value:
        return True
    if node.sig and _TS_TYPE_DECL_RE.match(node.sig):
        return True
    lines = reader.lines(node.file)
    return bool(lines and 1 <= node.line_start <= len(lines) and _TS_TYPE_DECL_RE.match(lines[node.line_start - 1]))


def _collect_screen_nodes(
    ctx: _GraphContext,
    reader: _FileTextReader,
    by_name: dict[str, tuple[str, str]],
    by_file: dict[str, tuple[str, str]],
    *,
    has_nextjs: bool = False,
) -> list[tuple[_NodeRow, str | None, str, str]]:
    """Trả danh sách `(node, route_path, framework, confidence)` cho các màn hình hợp lệ."""
    selected: list[tuple[_NodeRow, str | None, str, str]] = []
    seen_file_name: set[tuple[str, str]] = set()
    seen_files: set[str] = set()

    for node in ctx.nodes_by_pk.values():
        if node.kind != NodeKind.SCREEN.value or node.file in ctx.test_files:
            continue
        if not _is_ui_file(node.file, node.lang):
            continue
        if _is_non_screen_symbol(node, reader):
            continue
        route_path, fw_hint = _parse_screen_route_from_node(node, ctx, by_name, by_file)
        framework = fw_hint or _infer_ui_framework(
            node.file, node.lang, ctx, reader, node.sig, node.doc, has_nextjs=has_nextjs
        )
        conf = "EXTRACTED" if node.origin == "ast" or route_path is not None else "INFERRED"
        selected.append((node, route_path, framework, conf))
        seen_file_name.add((node.file, _clean_name(node.label)))
        seen_files.add(node.file)

    # Fallback cho Next.js / SvelteKit / SolidStart / Astro / Flutter GoRoute / React Router / Vue Router
    for node in ctx.nodes_by_pk.values():
        if node.file in ctx.test_files or not _is_ui_file(node.file, node.lang):
            continue
        if node.kind not in (NodeKind.WIDGET.value, NodeKind.CLASS.value, NodeKind.FUNCTION.value):
            continue
        if _is_non_screen_symbol(node, reader):
            continue
        clean = _clean_name(node.label)
        if (node.file, clean) in seen_file_name:
            continue
        route_info = by_name.get(clean) or (by_file.get(node.file) if clean[:1].isupper() or clean == "default" else None)
        if route_info is None:
            continue
        rpath, fw = route_info
        selected.append((node, rpath, fw, "INFERRED"))
        seen_file_name.add((node.file, clean))
        seen_files.add(node.file)

    # Fallback cấp tệp cho các trang file-based (Astro `.astro`, SvelteKit `+page.svelte`) khi chưa có symbol hàm/lớp
    for rel, (rpath, fw) in sorted(by_file.items()):
        if rel in seen_files or rel in ctx.test_files:
            continue
        file_pk = ctx.file_node_pks.get(rel)
        if file_pk is not None and file_pk in ctx.nodes_by_pk:
            fnode = ctx.nodes_by_pk[file_pk]
            selected.append((fnode, rpath, fw, "INFERRED"))
            seen_files.add(rel)

    selected.sort(key=lambda item: (item[0].file, item[0].line_start, item[0].id))
    return selected


# ── State Store Detection (shared internal helper for list_screens & state_management) ──────

@dataclass
class _StateStoreInfo:
    id: str
    name: str
    library: str
    kind: str
    file: str
    line: int
    actions: list[str] = field(default_factory=list)
    node_pk: int | None = None
    confidence: str = "EXTRACTED"
    # Tên khác mà nơi dùng tham chiếu tới store (Riverpod: biến provider `fooNotifierProvider`).
    aliases: list[str] = field(default_factory=list)


def _riverpod_aliases(name: str, text: str) -> list[str]:
    """Biến provider bọc một Notifier Riverpod: khai báo tay (`final x = NotifierProvider<Name, S>(Name.new)`)
    và tên sinh mã `@riverpod` (`nameProvider`, viết thường chữ đầu)."""
    esc = re.escape(name)
    pattern = re.compile(
        rf"\bfinal\s+([a-z_$][A-Za-z0-9_$]*)\s*=\s*[A-Za-z]*Provider(?:\.[A-Za-z]+)*\s*(?:<\s*{esc}\b|\(\s*{esc}\.new\b)"
    )
    aliases = [m.group(1) for m in pattern.finditer(text)]
    generated = name[:1].lower() + name[1:] + "Provider"
    if generated not in aliases:
        aliases.append(generated)
    return aliases


def _detect_web_state_stores(
    rel: str,
    ext: str,
    text: str,
    node_by_name: dict[str, _NodeRow],
    add_store: Callable[[_StateStoreInfo], None],
) -> None:
    if "createSlice" in text:
        for m in _REDUX_SLICE_HEAD_RE.finditer(text):
            var_name = m.group(1)
            body = _balanced_brace_body(text, m.end() - 1) or ""
            name_m = re.search(r"""name\s*:\s*['"]([^'"]+)['"]""", body)
            sname = name_m.group(1) if name_m else var_name
            actions = re.findall(r"\b([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*\(|\([^)]*\)\s*\{)", body)
            n = node_by_name.get(var_name)
            add_store(_StateStoreInfo(
                id=n.id if n else f"state:{rel}:{var_name}",
                name=var_name if var_name != sname else sname,
                library="Redux Toolkit",
                kind="slice",
                file=rel,
                line=_line_of_offset(text, m.start()),
                actions=sorted(set(actions) - {"reducers", "extraReducers"}),
                node_pk=n.pk if n else None,
            ))

    if _SOLID_IMPORT_RE.search(text) and ("createStore" in text or "createSignal" in text):
        for m in _SOLID_STORE_RE.finditer(text):
            sname = m.group(1) or m.group(2)
            if not sname:
                continue
            n = node_by_name.get(sname)
            add_store(_StateStoreInfo(
                id=n.id if n else f"state:{rel}:{sname}",
                name=sname,
                library="SolidJS",
                kind="store",
                file=rel,
                line=_line_of_offset(text, m.start()),
                node_pk=n.pk if n else None,
            ))
    elif "zustand" in text or "create(" in text or "create<" in text or "createStore" in text:
        for m in _ZUSTAND_STORE_RE.finditer(text):
            sname = m.group(1)
            n = node_by_name.get(sname)
            add_store(_StateStoreInfo(
                id=n.id if n else f"state:{rel}:{sname}",
                name=sname,
                library="Zustand",
                kind="store",
                file=rel,
                line=_line_of_offset(text, m.start()),
                node_pk=n.pk if n else None,
            ))

    if "createContext" in text:
        for m in _REACT_CONTEXT_RE.finditer(text):
            sname = m.group(1)
            n = node_by_name.get(sname)
            add_store(_StateStoreInfo(
                id=n.id if n else f"state:{rel}:{sname}",
                name=sname,
                library="React Context",
                kind="context",
                file=rel,
                line=_line_of_offset(text, m.start()),
                node_pk=n.pk if n else None,
            ))

    if "defineStore" in text:
        for m in _PINIA_STORE_RE.finditer(text):
            sname = m.group(1)
            n = node_by_name.get(sname)
            add_store(_StateStoreInfo(
                id=n.id if n else f"state:{rel}:{sname}",
                name=sname,
                library="Pinia",
                kind="store",
                file=rel,
                line=_line_of_offset(text, m.start()),
                node_pk=n.pk if n else None,
            ))

    if ext in (".svelte", ".ts", ".js") and "svelte/store" in text:
        for m in _SVELTE_STORE_RE.finditer(text):
            sname = m.group(1)
            n = node_by_name.get(sname)
            add_store(_StateStoreInfo(
                id=n.id if n else f"state:{rel}:{sname}",
                name=sname,
                library="Svelte Store",
                kind="store",
                file=rel,
                line=_line_of_offset(text, m.start()),
                node_pk=n.pk if n else None,
            ))
    elif rel.endswith((".svelte.ts", ".svelte.js")) and ("$state" in text or "$derived" in text):
        for m in _SVELTE_RUNE_EXPORT_RE.finditer(text):
            sname = m.group(1)
            n = node_by_name.get(sname)
            add_store(_StateStoreInfo(
                id=n.id if n else f"state:{rel}:{sname}",
                name=sname,
                library="Svelte Store",
                kind="store",
                file=rel,
                line=_line_of_offset(text, m.start()),
                node_pk=n.pk if n else None,
            ))


def _detect_native_state_stores(
    rel: str,
    ext: str,
    lang: str,
    text: str,
    file_nodes: Sequence[_NodeRow],
    node_by_name: dict[str, _NodeRow],
    add_store: Callable[[_StateStoreInfo], None],
) -> None:
    if ext == ".dart" or lang == "dart":
        for m in _BLOC_CLASS_RE.finditer(text):
            sname, base = m.group(1), m.group(2)
            lib = "Flutter BLoC" if base in ("Bloc", "Cubit") else ("Riverpod" if "Notifier" in base and base != "ChangeNotifier" else ("GetX" if base == "GetxController" else "Provider"))
            kind = base.lower()
            n = node_by_name.get(sname)
            methods = [
                _clean_name(fn.label)
                for fn in file_nodes
                if fn.kind == NodeKind.METHOD.value and n is not None and n.line_start <= fn.line_start <= n.line_end
                and _clean_name(fn.label) != sname
                and _clean_name(fn.label) not in _STATE_LIFECYCLE_METHODS
            ]
            add_store(_StateStoreInfo(
                id=n.id if n else f"state:{rel}:{sname}",
                name=sname,
                library=lib,
                kind=kind,
                file=rel,
                line=_line_of_offset(text, m.start()),
                actions=sorted(set(methods)),
                node_pk=n.pk if n else None,
                aliases=_riverpod_aliases(sname, text) if lib == "Riverpod" else [],
            ))

    if ext in (".kt", ".kts") or lang in ("kotlin", "java"):
        for m in _ANDROID_VM_RE.finditer(text):
            sname = m.group(1)
            n = node_by_name.get(sname)
            add_store(_StateStoreInfo(
                id=n.id if n else f"state:{rel}:{sname}",
                name=sname,
                library="Android ViewModel",
                kind="viewmodel",
                file=rel,
                line=_line_of_offset(text, m.start()),
                node_pk=n.pk if n else None,
            ))

    if ext == ".swift" or lang == "swift":
        for m in _SWIFT_OBS_RE.finditer(text):
            sname = m.group(1) or m.group(2)
            n = node_by_name.get(sname)
            add_store(_StateStoreInfo(
                id=n.id if n else f"state:{rel}:{sname}",
                name=sname,
                library="SwiftUI Observable",
                kind="observable",
                file=rel,
                line=_line_of_offset(text, m.start()),
                node_pk=n.pk if n else None,
            ))


def _detect_state_stores(ctx: _GraphContext, reader: _FileTextReader) -> list[_StateStoreInfo]:
    stores: list[_StateStoreInfo] = []
    seen_keys: set[tuple[str, str]] = set()

    def add_store(info: _StateStoreInfo) -> None:
        key = (info.file, info.name)
        if key in seen_keys:
            return
        seen_keys.add(key)
        stores.append(info)

    for rel, lang in sorted(ctx.file_langs.items()):
        if rel in ctx.test_files or not _is_state_scannable_file(rel, lang):
            continue
        raw_text = reader.text(rel)
        if not raw_text:
            continue
        ext = posixpath.splitext(rel)[1].lower()
        is_web = ext in (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".astro")
        text = _strip_js_comments_preserve_lines(raw_text) if is_web else raw_text
        file_nodes = ctx.nodes_by_file.get(rel, ())
        node_by_name = {_clean_name(n.label): n for n in file_nodes if n.kind != NodeKind.FILE.value}

        if is_web:
            _detect_web_state_stores(rel, ext, text, node_by_name, add_store)
        else:
            _detect_native_state_stores(rel, ext, lang, text, file_nodes, node_by_name, add_store)

    stores.sort(key=lambda s: (s.file, s.line, s.name))
    return stores


def _screen_state_text_and_pks(
    ctx: _GraphContext,
    screen_node: _NodeRow,
    reader: _FileTextReader,
) -> tuple[str, set[int]]:
    """Gom mã nguồn vùng màn hình + lớp `_State` đi kèm + phần import đầu tệp và tập PK liên quan."""
    pks: set[int] = {screen_node.pk}
    file_pk = ctx.file_node_pks.get(screen_node.file)
    if file_pk is not None:
        pks.add(file_pk)
    spans: list[tuple[int, int]] = [(screen_node.line_start, screen_node.line_end)]
    for comp in _companion_state_nodes(ctx, screen_node):
        pks.add(comp.pk)
        spans.append((comp.line_start, comp.line_end))
    for peer in ctx.nodes_by_file.get(screen_node.file, ()):
        if screen_node.line_start <= peer.line_start <= screen_node.line_end:
            pks.add(peer.pk)

    text = reader.text(screen_node.file)
    if not text:
        return "", pks
    lines = text.splitlines()
    chunks: list[str] = []
    # Bao gồm phần import đầu tệp (tối đa 40 dòng) cho custom hook / store import
    head_end = min(len(lines), 40)
    if head_end > 0:
        chunks.append("\n".join(lines[:head_end]))
    for ls, le in spans:
        s_idx = max(1, ls)
        e_idx = min(len(lines), max(le, s_idx))
        if e_idx >= s_idx:
            chunks.append("\n".join(lines[s_idx - 1 : e_idx]))
    return "\n".join(chunks), pks


def _state_refs_for_screen(
    screen_node: _NodeRow,
    stores: list[_StateStoreInfo],
    ctx: _GraphContext,
    reader: _FileTextReader,
) -> list[dict[str, Any]]:
    snippet, local_pks = _screen_state_text_and_pks(ctx, screen_node, reader)
    # Mở rộng 1 bước CALLS/REFERENCES từ màn hình, file node và companion `_State`
    edge_target_pks: set[int] = set()
    for pk in local_pks:
        edge_target_pks.update(ctx.calls_out.get(pk, ()))
        edge_target_pks.update(dp for dp, _, _ in ctx.refs_out.get(pk, ()))
        edge_target_pks.update(dp for dp, _, _ in ctx.uses_type_out.get(pk, ()))
    imported_files = ctx.file_imports_out.get(screen_node.file, set())
    unresolved_imps = ctx.imports_of_file.get(screen_node.file, set())

    found: list[dict[str, Any]] = []
    seen: set[str] = set()

    for st in stores:
        tokens = [st.name]
        if st.kind == "slice" and st.name.endswith("Slice"):
            tokens.append(st.name[:-5])
        st_stem = posixpath.splitext(posixpath.basename(st.file))[0].lower()
        edge_hit = (
            (st.node_pk is not None and st.node_pk in edge_target_pks)
            or st.file in imported_files
            or any(ctx.nodes_by_pk[tpk].file == st.file for tpk in edge_target_pks if tpk in ctx.nodes_by_pk)
            or any(st_stem and (st_stem in imp or st.name.lower() in imp) for imp in unresolved_imps)
        )
        text_hit = bool(snippet) and any(
            re.search(rf"(?<![A-Za-z0-9_])\$?{re.escape(tok)}\b", snippet) for tok in tokens
        )
        if not (edge_hit or text_hit):
            continue
        if st.id in seen:
            continue
        seen.add(st.id)
        is_read = bool(_STATE_READ_LINE_RE.search(snippet))
        is_write = bool(_STATE_WRITE_LINE_RE.search(snippet))
        access = "read_write" if (is_read and is_write) else ("write" if is_write else "read")
        found.append({
            "id": st.id,
            "name": st.name,
            "kind": st.kind,
            "library": st.library,
            "access": access,
            "file": st.file,
            "line": st.line,
        })

    # Fallback: Redux/Context usage even if slice name is referenced via selector `s.<slice>`
    if not found and "useSelector" in snippet:
        for st in stores:
            short = st.name[:-5].lower() if st.name.lower().endswith("slice") else st.name.lower()
            if re.search(rf"\.\b{re.escape(short)}\b", snippet, re.IGNORECASE):
                seen.add(st.id)
                found.append({
                    "id": st.id,
                    "name": st.name,
                    "kind": st.kind,
                    "library": st.library,
                    "access": "read",
                    "file": st.file,
                    "line": st.line,
                })
    return found


_LIST_SCREEN_SECTIONS = frozenset({"props", "state", "events", "navigation", "design_tokens", "all"})


def _parse_screen_sections(sections: list[str] | str | None) -> set[str]:
    if sections is None:
        return set()
    items = [sections] if isinstance(sections, str) else list(sections)
    parsed = {part.strip().lower() for it in items for part in str(it).split(",") if part.strip()}
    if "all" in parsed:
        return {"props", "state", "events", "navigation", "design_tokens"}
    return parsed & _LIST_SCREEN_SECTIONS


_SVELTE_IF_OPEN_RE = re.compile(r"\{#if\s+([^}]+)\}")
_SVELTE_ELSE_IF_RE = re.compile(r"\{:else\s+if\s+([^}]+)\}")
_SVELTE_IF_CLOSE_RE = re.compile(r"\{/if\}")
_SVELTE_ON_EVENT_RE = re.compile(
    r"""\bon:([a-zA-Z0-9_]+)(?:\|[a-zA-Z0-9_]+)*\s*=\s*\{([^}]+)\}"""
)
_SVELTE5_ON_EVENT_RE = re.compile(
    r"""\bon(click|submit|change|input|keydown|keyup|focus|blur|pointerdown|tap|press)\s*=\s*\{([^}]+)\}""",
    re.IGNORECASE,
)
_JSX_EVENT_RE = re.compile(
    r"""\b(on[A-Z][A-Za-z0-9_]*)\s*=\s*\{([^}]+)\}"""
)
_VUE_EVENT_RE = re.compile(
    r"""(?:@|v-on:)([a-zA-Z0-9_.-]+)\s*=\s*(['"])([^'"]+)\2"""
)
_DART_EVENT_RE = re.compile(
    r"""\b(onPressed|onTap|onChanged|onSubmitted|onLongPress)\s*:\s*([^,\n]+)""",
)
_JSX_COND_RE = re.compile(r"""\{\s*([A-Za-z_$][A-Za-z0-9_$.! ]{1,80}?)\s*(?:&&|\?)""")
_VUE_VIF_RE = re.compile(r"""\bv-(?:if|else-if)\s*=\s*(['"])([^'"]+)\1""")
_HANDLER_CALL_NAME_RE = re.compile(r"""(?:\([^)]*\)\s*=>\s*)?(?:this\.)?([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:\(|$)""")

_DYN_NAV_EXPR_RE = re.compile(
    r"""\b(?:navigate|goto|router\.(?:push|replace)|history\.(?:push|replace)|\$?router\.(?:push|replace)|context\.(?:go|push)|navController\.navigate)\s*\(\s*([^)\n,;]+)"""
)
_DYN_LINK_EXPR_RE = re.compile(r"""<(?:Link|NavLink|Navigate|a)\b[^>]*?\b(?:to|href)\s*=\s*\{\s*([^}\n]+)\s*\}""")
_STATIC_LITERAL_RE = re.compile(r"""^(['"])([^'"`]*)\1$""")
_NUM_LIT_RE = re.compile(r"""^[+-]?\d+$""")


def _resolve_handler_and_api(
    handler_name: str | None,
    file_rel: str,
    ctx: _GraphContext,
) -> tuple[str | None, str | None]:
    if not handler_name:
        return None, None
    h_node = next(
        (
            n for n in ctx.nodes_by_file.get(file_rel, ())
            if n.kind in (NodeKind.FUNCTION.value, NodeKind.METHOD.value) and _clean_name(n.label) == handler_name
        ),
        None,
    )
    if h_node is None:
        return None, None
    api_id: str | None = None
    visited: set[int] = {h_node.pk}
    queue: deque[tuple[int, int]] = deque([(h_node.pk, 0)])
    while queue and api_id is None:
        cur, depth = queue.popleft()
        for rpk, _, _ in ctx.http_calls_out.get(cur, ()):
            rn = ctx.nodes_by_pk.get(rpk)
            if rn is not None and rn.kind == NodeKind.ROUTE.value:
                api_id = rn.id
                break
        if depth >= _MAX_UI_HOPS:
            continue
        for nxt in ctx.calls_out.get(cur, ()):
            if nxt not in visited and nxt in ctx.nodes_by_pk:
                visited.add(nxt)
                queue.append((nxt, depth + 1))
    return h_node.id, api_id


def _extract_handler_ident(raw_expr: str) -> str | None:
    cleaned = raw_expr.strip()
    m = _HANDLER_CALL_NAME_RE.search(cleaned)
    if not m:
        return None
    name = m.group(1)
    return None if name in ("true", "false", "null", "undefined") else name


def _extract_svelte_events_and_conds(
    rel: str,
    lines: list[str],
    start_line: int,
    end_line: int,
    ctx: _GraphContext,
) -> tuple[list[dict[str, Any]], list[str]]:
    events: list[dict[str, Any]] = []
    conds: list[str] = []
    cond_stack: list[str] = []
    in_script = False
    in_style = False
    for lineno in range(max(1, start_line), min(len(lines), end_line) + 1):
        line_text = lines[lineno - 1]
        low = line_text.lower()
        if "<script" in low:
            in_script = True
        if "<style" in low:
            in_style = True
        is_markup = not in_script and not in_style
        if "</script>" in low:
            in_script = False
        if "</style>" in low:
            in_style = False
        if not is_markup:
            continue

        for m_if in _SVELTE_IF_OPEN_RE.finditer(line_text):
            c = escape_display_identifier(m_if.group(1).strip())
            cond_stack.append(c)
            if c not in conds:
                conds.append(c)
        for m_elif in _SVELTE_ELSE_IF_RE.finditer(line_text):
            c = escape_display_identifier(m_elif.group(1).strip())
            if cond_stack:
                cond_stack[-1] = c
            else:
                cond_stack.append(c)
            if c not in conds:
                conds.append(c)
        if _SVELTE_IF_CLOSE_RE.search(line_text) and cond_stack:
            cond_stack.pop()

        current_cond = cond_stack[-1] if cond_stack else None
        for m_ev in _SVELTE_ON_EVENT_RE.finditer(line_text):
            ev_type = escape_display_identifier(m_ev.group(1))
            hname = _extract_handler_ident(m_ev.group(2))
            hid, aid = _resolve_handler_and_api(hname, rel, ctx)
            events.append({
                "name": escape_display_identifier(f"on:{ev_type}"),
                "event_type": ev_type,
                "handler": escape_display_identifier(hname) if hname else None,
                "handler_node_id": hid,
                "api_call_id": aid,
                "file": rel,
                "line": lineno,
                "conditional": current_cond,
                "scope_kind": "svelte_markup",
            })
        for m_ev5 in _SVELTE5_ON_EVENT_RE.finditer(line_text):
            ev_type = escape_display_identifier(m_ev5.group(1).lower())
            hname = _extract_handler_ident(m_ev5.group(2))
            hid, aid = _resolve_handler_and_api(hname, rel, ctx)
            events.append({
                "name": escape_display_identifier(f"on{ev_type}"),
                "event_type": ev_type,
                "handler": escape_display_identifier(hname) if hname else None,
                "handler_node_id": hid,
                "api_call_id": aid,
                "file": rel,
                "line": lineno,
                "conditional": current_cond,
                "scope_kind": "svelte_markup",
            })
    return events, conds


def _extract_component_events_and_conds(
    node: _NodeRow,
    ctx: _GraphContext,
    reader: _FileTextReader,
) -> tuple[list[dict[str, Any]], list[str]]:
    lines = reader.lines(node.file)
    if not lines:
        return [], []
    ext = posixpath.splitext(node.file)[1].lower()
    ls = max(1, node.line_start)
    le = min(len(lines), max(ls, node.line_end))
    if ext == ".svelte":
        return _extract_svelte_events_and_conds(node.file, lines, 1, len(lines), ctx)

    events: list[dict[str, Any]] = []
    conds: list[str] = []
    scope = "jsx" if ext in (".tsx", ".jsx", ".ts", ".js") else ("template" if ext == ".vue" else "dart")
    for lineno in range(ls, le + 1):
        line_text = lines[lineno - 1]
        if scope == "jsx":
            for mc in _JSX_COND_RE.finditer(line_text):
                c = escape_display_identifier(mc.group(1).strip())
                if c not in conds:
                    conds.append(c)
            for me in _JSX_EVENT_RE.finditer(line_text):
                raw_name = me.group(1)
                ev_type = raw_name[2:].lower()
                hname = _extract_handler_ident(me.group(2))
                hid, aid = _resolve_handler_and_api(hname, node.file, ctx)
                events.append({
                    "name": escape_display_identifier(raw_name),
                    "event_type": escape_display_identifier(ev_type),
                    "handler": escape_display_identifier(hname) if hname else None,
                    "handler_node_id": hid,
                    "api_call_id": aid,
                    "file": node.file,
                    "line": lineno,
                    "conditional": None,
                    "scope_kind": "jsx",
                })
        elif scope == "template":
            for mc in _VUE_VIF_RE.finditer(line_text):
                c = escape_display_identifier(mc.group(2).strip())
                if c not in conds:
                    conds.append(c)
            for me in _VUE_EVENT_RE.finditer(line_text):
                ev_type = me.group(1).split(".")[0]
                hname = _extract_handler_ident(me.group(3))
                hid, aid = _resolve_handler_and_api(hname, node.file, ctx)
                events.append({
                    "name": escape_display_identifier(f"@{me.group(1)}"),
                    "event_type": escape_display_identifier(ev_type),
                    "handler": escape_display_identifier(hname) if hname else None,
                    "handler_node_id": hid,
                    "api_call_id": aid,
                    "file": node.file,
                    "line": lineno,
                    "conditional": None,
                    "scope_kind": "template",
                })
        elif scope == "dart":
            for me in _DART_EVENT_RE.finditer(line_text):
                raw_name = me.group(1)
                ev_type = raw_name[2:].lower()
                hname = _extract_handler_ident(me.group(2))
                hid, aid = _resolve_handler_and_api(hname, node.file, ctx)
                events.append({
                    "name": escape_display_identifier(raw_name),
                    "event_type": escape_display_identifier(ev_type),
                    "handler": escape_display_identifier(hname) if hname else None,
                    "handler_node_id": hid,
                    "api_call_id": aid,
                    "file": node.file,
                    "line": lineno,
                    "conditional": None,
                    "scope_kind": "dart",
                })
    return events, conds


def _extract_unresolved_nav_for_screen(
    node: _NodeRow,
    reader: _FileTextReader,
    resolved_targets: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    meta = _parse_doc_meta(node.doc)
    out: list[dict[str, Any]] = []
    seen: set[tuple[str, str, int | None]] = set()
    raw_stored = meta.get("unresolved_navigation")
    if isinstance(raw_stored, list):
        for item in raw_stored:
            if not isinstance(item, dict):
                continue
            expr = escape_display_identifier(str(item.get("expression") or ""))
            reason = str(item.get("reason") or "unresolved")
            line = item.get("line") if isinstance(item.get("line"), int) else None
            k = (expr, reason, line)
            if expr and k not in seen:
                seen.add(k)
                out.append({
                    "expression": expr,
                    "reason": reason,
                    "file": item.get("file") or node.file,
                    "line": line,
                })
    if out:
        return out

    lines = reader.lines(node.file)
    if not lines:
        return out
    ls = 1 if node.file.endswith((".svelte", ".vue")) else max(1, node.line_start)
    le = len(lines) if node.file.endswith((".svelte", ".vue")) else min(len(lines), max(ls, node.line_end))
    resolved_routes = {str(t.get("route_path")) for t in resolved_targets if t.get("route_path")}
    for lineno in range(ls, le + 1):
        line_text = lines[lineno - 1]
        for pat in (_DYN_NAV_EXPR_RE, _DYN_LINK_EXPR_RE):
            for m in pat.finditer(line_text):
                expr = m.group(1).strip()
                if not expr or _NUM_LIT_RE.match(expr):
                    continue
                m_str = _STATIC_LITERAL_RE.match(expr)
                if m_str:
                    val = m_str.group(2).strip()
                    if val and val not in resolved_routes and val.startswith("/"):
                        k = (escape_display_identifier(val), "unresolved", lineno)
                        if k not in seen:
                            seen.add(k)
                            out.append({
                                "expression": k[0],
                                "reason": "unresolved",
                                "file": node.file,
                                "line": lineno,
                            })
                    continue
                if expr.startswith("{") and ("name:" in expr or "path:" in expr):
                    continue
                k = (escape_display_identifier(expr[:160]), "dynamic_target", lineno)
                if k not in seen:
                    seen.add(k)
                    out.append({
                        "expression": k[0],
                        "reason": "dynamic_target",
                        "file": node.file,
                        "line": lineno,
                    })
    return out


def _collect_screen_nav_edges(
    ctx: _GraphContext,
    selected: list[tuple[_NodeRow, str | None, str, str]],
    *,
    include_dynamic_flags: bool,
) -> tuple[list[dict[str, Any]], dict[str, list[dict[str, Any]]]]:
    screen_by_pk: dict[int, _NodeRow] = {item[0].pk: item[0] for item in selected}
    screen_by_file_main: dict[str, _NodeRow] = {}
    for node, _, _, _ in selected:
        screen_by_file_main.setdefault(node.file, node)

    def resolve_screen_owner(pk: int) -> _NodeRow | None:
        if pk in screen_by_pk:
            return screen_by_pk[pk]
        node = ctx.nodes_by_pk.get(pk)
        if node is None:
            return None
        for cand in selected:
            s_node = cand[0]
            if s_node.file == node.file and s_node.line_start <= node.line_start <= s_node.line_end:
                return s_node
        return screen_by_file_main.get(node.file)

    nav_edges_list: list[dict[str, Any]] = []
    nav_targets_by_screen: dict[str, list[dict[str, Any]]] = defaultdict(list)
    seen_nav: set[tuple[str, str, int | None]] = set()
    seen_nav_targets: set[tuple[str, str]] = set()
    route_by_screen_id: dict[str, str | None] = {item[0].id: item[1] for item in selected}

    for src_pk, targets in ctx.navigates_out.items():
        src_screen = resolve_screen_owner(src_pk)
        if src_screen is None:
            continue
        src_node = ctx.nodes_by_pk[src_pk]
        for dst_pk, ev_line, sub in targets:
            dst_screen = resolve_screen_owner(dst_pk)
            if dst_screen is None or dst_screen.id == src_screen.id:
                continue
            key = (src_screen.id, dst_screen.id, ev_line)
            if key in seen_nav:
                continue
            seen_nav.add(key)
            edge_lbl = escape_display_identifier((sub or "NAVIGATES_TO").strip())
            edge_entry: dict[str, Any] = {
                "id": f"nav:{len(nav_edges_list)}",
                "source": src_screen.id,
                "target": dst_screen.id,
                "label": edge_lbl,
                "file": src_node.file,
                "line": ev_line or src_node.line_start,
            }
            if include_dynamic_flags:
                edge_entry["dynamic"] = bool(sub and sub.endswith(".dynamic"))
                edge_entry["unresolved"] = False
            nav_edges_list.append(edge_entry)
            target_pair = (src_screen.id, dst_screen.id)
            if target_pair not in seen_nav_targets:
                seen_nav_targets.add(target_pair)
                nav_targets_by_screen[src_screen.id].append({
                    "id": dst_screen.id,
                    "name": escape_display_identifier(_clean_name(dst_screen.label)),
                    "route_path": route_by_screen_id.get(dst_screen.id),
                    "file": dst_screen.file,
                    "line": dst_screen.line_start,
                })

    return nav_edges_list, nav_targets_by_screen


def list_screens(
    store: GraphStore,
    root: Path,
    *,
    keep_file: Callable[[str], bool] | None = None,
    lang: str = "vi",
    sections: list[str] | str | None = None,
    include_events: bool = False,
) -> dict[str, Any]:
    """Liệt kê các màn hình UI, route path, params, navigation edges, APIs gọi và state tham chiếu."""
    del lang
    req_sections = _parse_screen_sections(sections)
    want_props = bool(req_sections & {"props", "state", "navigation"})
    want_events = include_events or ("events" in req_sections)
    ctx = _load_graph_context(store, keep_file)
    reader = _FileTextReader(root, keep_file)
    has_nextjs = _is_nextjs_project(root, ctx, keep_file)
    has_solid = _has_solid_project(root, ctx, keep_file)
    by_name, by_file = _collect_router_mappings(ctx, reader, has_nextjs=has_nextjs, has_solid=has_solid)
    selected = _collect_screen_nodes(ctx, reader, by_name, by_file, has_nextjs=has_nextjs)
    stores = _detect_state_stores(ctx, reader)

    nav_edges_list, nav_targets_by_screen = _collect_screen_nav_edges(
        ctx, selected, include_dynamic_flags=(want_props or want_events)
    )

    screens_out: list[dict[str, Any]] = []
    apis_linked_ids: set[str] = set()
    frameworks_set: set[str] = set()
    routes_count = 0

    for node, route_path, framework, conf in selected:
        reachable = _reachable_ui_nodes(ctx, node)
        apis_called = _apis_for_reachable_nodes(ctx, reachable)
        for api in apis_called:
            apis_linked_ids.add(api["id"])
        state_used = _state_refs_for_screen(node, stores, ctx, reader)
        if route_path:
            routes_count += 1
        if framework:
            frameworks_set.add(framework)
        nav_targets = nav_targets_by_screen.get(node.id, [])
        screen_entry: dict[str, Any] = {
            "id": node.id,
            "name": escape_display_identifier(_clean_name(node.label)),
            "route_path": route_path,
            "params": _extract_route_params(route_path),
            "framework": framework,
            "file": node.file,
            "line": node.line_start,
            "apis_called": apis_called,
            "state_used": state_used,
            "navigates_to": nav_targets,
            "confidence": conf,
        }
        if want_props:
            props_detail = _extract_component_props_detail(node, reader)
            screen_entry["props"] = [p["name"] for p in props_detail]
            screen_entry["props_detail"] = props_detail
            screen_entry["unresolved_navigation"] = _extract_unresolved_nav_for_screen(
                node, reader, nav_targets
            )
            if not want_events:
                _, conds = _extract_component_events_and_conds(node, ctx, reader)
                screen_entry["render_conditions"] = conds
        if want_events:
            events, conds = _extract_component_events_and_conds(node, ctx, reader)
            screen_entry["events"] = events
            screen_entry["render_conditions"] = conds
        screens_out.append(screen_entry)

    evidence = [
        {"file": s["file"], "line": s["line"], "label": s["name"]}
        for s in screens_out[:_MAX_EVIDENCE]
        if s["file"]
    ]
    result: dict[str, Any] = {
        "screens": screens_out,
        "edges": nav_edges_list,
        "stats": {
            "total_screens": len(screens_out),
            "routes_count": routes_count,
            "nav_edges": len(nav_edges_list),
            "frameworks": sorted(frameworks_set),
            "apis_linked": len(apis_linked_ids),
        },
        "confidence": "EXTRACTED" if any(s["confidence"] == "EXTRACTED" for s in screens_out) else "INFERRED",
        "evidence": evidence,
    }
    if "design_tokens" in req_sections:
        result["design_tokens"] = extract_design_tokens(store, root, keep_file=keep_file)
    return result


# ── Component Tree & Treemap ──────────────────────────────────────────────────────────────────

def _looks_like_ui_component(node: _NodeRow, ctx: _GraphContext, reader: _FileTextReader) -> bool:
    if node.kind in (NodeKind.WIDGET.value, NodeKind.SCREEN.value):
        return True
    if node.file in ctx.test_files:
        return False
    if node.pk in ctx.composes_out:
        return True
    ext = posixpath.splitext(node.file)[1].lower()
    if ext not in _UI_EXTS:
        return False
    name = _clean_name(node.label)
    if name in _SKIP_WIDGET_NAMES or _NON_COMPONENT_SUFFIX_RE.search(name):
        return False
    if ext in (".vue", ".svelte"):
        return node.kind in (NodeKind.CLASS.value, NodeKind.FUNCTION.value, NodeKind.MODULE.value, NodeKind.FILE.value)
    if not name[:1].isupper() or node.kind not in (NodeKind.FUNCTION.value, NodeKind.CLASS.value):
        return False
    lines = reader.lines(node.file)
    if not lines:
        return False
    snippet = "\n".join(lines[max(0, node.line_start - 1) : min(len(lines), node.line_end)])
    if ext in (".tsx", ".jsx"):
        return bool(re.search(r"return\s*(?:\(\s*)?<[A-Za-z]", snippet))
    if ext in (".kt", ".kts"):
        ctx_win = "\n".join(lines[max(0, node.line_start - 3) : min(len(lines), node.line_end)])
        return "@Composable" in ctx_win
    if ext == ".swift":
        return ": View" in snippet or "var body:" in snippet
    return False


def _add_prop_detail(
    props: list[dict[str, Any]],
    raw_name: str,
    *,
    prop_type: str | None = None,
    required: bool = True,
    default_value: str | None = None,
    source_file: str,
    line: int | None = None,
) -> None:
    clean = raw_name.strip().lstrip("?")
    if not clean or clean in ("key", "super", "this", "children", "context"):
        return
    if any(p["name"] == clean for p in props):
        return
    props.append({
        "name": escape_display_identifier(clean),
        "type": escape_display_identifier(prop_type.strip()) if prop_type and prop_type.strip() else None,
        "required": required,
        "default_value": escape_display_identifier(default_value.strip()) if default_value and default_value.strip() else None,
        "source_file": source_file,
        "line": line,
    })


def _extract_svelte_props_detail(lines: list[str], rel: str, props: list[dict[str, Any]]) -> None:
    full_text = "\n".join(lines)
    # Svelte 4: `export let title: string = 'Hi';`
    for idx, line_text in enumerate(lines, 1):
        m_let = re.match(
            r"""^\s*export\s+let\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::\s*([^=;\n]+))?(?:=\s*([^;\n]+))?""",
            line_text,
        )
        if m_let:
            default_val = m_let.group(3)
            _add_prop_detail(
                props,
                m_let.group(1),
                prop_type=m_let.group(2),
                required=default_val is None,
                default_value=default_val,
                source_file=rel,
                line=idx,
            )
    # Svelte 5: `let { count = 0, title }: Props = $props();`
    m_rune = re.search(
        r"""\blet\s*\{([^}]+)\}\s*(?::\s*([A-Za-z_$][A-Za-z0-9_$]*))?\s*=\s*\$props\s*\(\s*\)""",
        full_text,
    )
    if m_rune:
        rune_line = _line_of_offset(full_text, m_rune.start())
        type_map: dict[str, tuple[str | None, bool]] = {}
        if m_rune.group(2):
            m_iface = re.search(
                rf"(?:interface|type)\s+{re.escape(m_rune.group(2))}\s*(?:=\s*)?\{{([^}}]+)\}}",
                full_text,
            )
            if m_iface:
                for pm in re.finditer(r"\b([A-Za-z_][A-Za-z0-9_]*)(\?)?\s*:\s*([^;\n,}]+)", m_iface.group(1)):
                    type_map[pm.group(1)] = (pm.group(3).strip(), pm.group(2) is None)
        for part in m_rune.group(1).split(","):
            tok = part.strip()
            if not tok or tok.startswith("..."):
                continue
            lhs, _, default_val = tok.partition("=")
            pname = lhs.strip().split(":", 1)[0].strip()
            if re.fullmatch(r"[A-Za-z_$][A-Za-z0-9_$]*", pname):
                ptype, req = type_map.get(pname, (None, default_val == ""))
                _add_prop_detail(
                    props,
                    pname,
                    prop_type=ptype,
                    required=req and not default_val,
                    default_value=default_val or None,
                    source_file=rel,
                    line=rune_line,
                )


def _extract_ts_props_detail(
    header: str,
    lines: list[str],
    rel: str,
    start_line: int,
    props: list[dict[str, Any]],
) -> None:
    m_dest = re.search(r"\(\s*\{([^}]+)\}(?:\s*:\s*([A-Z][A-Za-z0-9_]*))?", header)
    full_text = "\n".join(lines)
    type_map: dict[str, tuple[str | None, bool]] = {}
    iface_name = m_dest.group(2) if (m_dest and m_dest.group(2)) else None
    if not iface_name:
        m_typed = re.search(r"\(\s*[A-Za-z_$][A-Za-z0-9_$]*\s*:\s*([A-Z][A-Za-z0-9_]*)\s*\)", header)
        if m_typed:
            iface_name = m_typed.group(1)
    if iface_name:
        m_iface = re.search(
            rf"(?:interface|type)\s+{re.escape(iface_name)}\s*(?:=\s*)?\{{([^}}]+)\}}",
            full_text,
        )
        if m_iface:
            iface_line = _line_of_offset(full_text, m_iface.start())
            for pm in re.finditer(r"\b([A-Za-z_][A-Za-z0-9_]*)(\?)?\s*:\s*([^;\n,}]+)", m_iface.group(1)):
                type_map[pm.group(1)] = (pm.group(3).strip(), pm.group(2) is None)
                if not m_dest:
                    _add_prop_detail(
                        props,
                        pm.group(1),
                        prop_type=pm.group(3).strip(),
                        required=pm.group(2) is None,
                        source_file=rel,
                        line=iface_line,
                    )
    if m_dest:
        for part in m_dest.group(1).split(","):
            lhs, _, default_val = part.strip().partition("=")
            tok = lhs.strip().split(":", 1)[0].strip()
            if re.fullmatch(r"[A-Za-z_$][A-Za-z0-9_$]*", tok):
                ptype, req = type_map.get(tok, (None, not default_val))
                _add_prop_detail(
                    props,
                    tok,
                    prop_type=ptype,
                    required=req and not default_val,
                    default_value=default_val or None,
                    source_file=rel,
                    line=start_line,
                )


def _extract_component_props_detail(node: _NodeRow, reader: _FileTextReader) -> list[dict[str, Any]]:
    lines = reader.lines(node.file)
    if not lines:
        return []
    ext = posixpath.splitext(node.file)[1].lower()
    start_idx = max(0, node.line_start - 1)
    header = " ".join(lines[start_idx : min(len(lines), start_idx + 8)])
    body = "\n".join(lines[start_idx : min(len(lines), node.line_end)])
    props: list[dict[str, Any]] = []

    if ext == ".svelte":
        _extract_svelte_props_detail(lines, node.file, props)
    elif ext == ".vue":
        m_gen = re.search(r"defineProps\s*<\s*\{([^}]+)\}\s*>", body)
        if m_gen:
            for pname, opt, ptype in re.findall(r"\b([A-Za-z_][A-Za-z0-9_]*)(\?)?\s*:\s*([^;\n,}]+)", m_gen.group(1)):
                _add_prop_detail(
                    props, pname, prop_type=ptype, required=not opt, source_file=node.file, line=node.line_start
                )
        m_arr = re.search(r"defineProps\s*\(\s*\[([^\]]+)\]", body)
        if m_arr:
            for pname in re.findall(r"['\"]([A-Za-z_][A-Za-z0-9_]*)['\"]", m_arr.group(1)):
                _add_prop_detail(props, pname, source_file=node.file, line=node.line_start)
    elif ext in (".tsx", ".jsx", ".ts", ".js"):
        _extract_ts_props_detail(header, lines, node.file, node.line_start, props)
    elif ext == ".dart":
        for m_this in re.finditer(r"\bthis\.([A-Za-z_][A-Za-z0-9_]*)", header):
            _add_prop_detail(props, m_this.group(1), source_file=node.file, line=node.line_start)
        for m_field in re.finditer(r"\bfinal\s+([A-Za-z0-9_<>?, ]+?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*;", body):
            ftype = m_field.group(1).strip()
            _add_prop_detail(
                props,
                m_field.group(2),
                prop_type=ftype,
                required=not ftype.endswith("?"),
                source_file=node.file,
                line=node.line_start,
            )
    elif ext in (".kt", ".kts", ".swift"):
        m_params = re.search(r"\(([^)]+)\)", header)
        if m_params:
            for p_part in m_params.group(1).split(","):
                if ":" not in p_part:
                    continue
                lhs, rhs = p_part.split(":", 1)
                pname = lhs.strip().split()[-1]
                ptype, _, dval = rhs.partition("=")
                if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", pname):
                    _add_prop_detail(
                        props,
                        pname,
                        prop_type=ptype.strip(),
                        required=not dval,
                        default_value=dval or None,
                        source_file=node.file,
                        line=node.line_start,
                    )
        if ext == ".swift":
            for m_sw in re.finditer(
                r"(?:@(?:Binding|State|ObservedObject)\s+)?(?:let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^\n=]+)",
                body,
            ):
                if m_sw.group(1) != "body":
                    _add_prop_detail(
                        props, m_sw.group(1), prop_type=m_sw.group(2).strip(), source_file=node.file, line=node.line_start
                    )

    return props[:25]


def _extract_component_props(node: _NodeRow, reader: _FileTextReader) -> list[str]:
    return [p["name"] for p in _extract_component_props_detail(node, reader)]


def _component_display_name(node: _NodeRow) -> str:
    if node.kind == NodeKind.FILE.value and node.file.endswith((".vue", ".svelte")):
        return posixpath.splitext(posixpath.basename(node.file))[0]
    return _clean_name(node.label)


def _collect_ui_components(
    ctx: _GraphContext,
    reader: _FileTextReader,
) -> tuple[dict[int, _NodeRow], dict[int, int]]:
    sfc_has_component = {
        n.file
        for n in ctx.nodes_by_pk.values()
        if n.file.endswith((".vue", ".svelte"))
        and n.kind in (NodeKind.SCREEN.value, NodeKind.WIDGET.value, NodeKind.CLASS.value)
    }
    raw_components: dict[int, _NodeRow] = {}
    for pk, node in ctx.nodes_by_pk.items():
        if node.kind == NodeKind.FILE.value and (
            not node.file.endswith((".vue", ".svelte")) or node.file in sfc_has_component
        ):
            continue
        if _looks_like_ui_component(node, ctx, reader):
            raw_components[pk] = node

    for src_pk, targets in ctx.composes_out.items():
        if src_pk not in raw_components:
            continue
        for dst_pk, _, _ in targets:
            dst_node = ctx.nodes_by_pk.get(dst_pk)
            if dst_node and dst_node.file not in ctx.test_files and dst_node.kind != NodeKind.FILE.value:
                raw_components.setdefault(dst_pk, dst_node)

    kind_rank = {
        NodeKind.SCREEN.value: 0,
        NodeKind.WIDGET.value: 1,
        NodeKind.CLASS.value: 2,
        NodeKind.FUNCTION.value: 3,
        NodeKind.MODULE.value: 4,
        NodeKind.FILE.value: 5,
    }
    best_by_key: dict[tuple[str, str], _NodeRow] = {}
    for node in raw_components.values():
        key = (node.file, _component_display_name(node))
        prev = best_by_key.get(key)
        if prev is None or (kind_rank.get(node.kind, 9), node.pk) < (kind_rank.get(prev.kind, 9), prev.pk):
            best_by_key[key] = node

    canonical_pk = {
        pk: best_by_key[(node.file, _component_display_name(node))].pk
        for pk, node in raw_components.items()
    }
    return {n.pk: n for n in best_by_key.values()}, canonical_pk


def _infer_source_composition(
    components: dict[int, _NodeRow],
    comp_by_name: dict[str, list[int]],
    reader: _FileTextReader,
    link_fn: Callable[[int, int], None],
) -> None:
    for p_pk, p_node in components.items():
        lines = reader.lines(p_node.file)
        if not lines:
            continue
        snippet = "\n".join(lines[max(0, p_node.line_start - 1) : min(len(lines), p_node.line_end)])
        if p_node.file.endswith((".tsx", ".jsx", ".vue", ".svelte")):
            child_names = _JSX_TAG_RE.findall(snippet)
        elif p_node.file.endswith((".dart", ".kt", ".kts", ".swift")):
            child_names = _DART_CTOR_RE.findall(snippet)
        else:
            continue
        p_name = _clean_name(p_node.label)
        for cname in dict.fromkeys(child_names):
            if cname == p_name or cname in _SKIP_WIDGET_NAMES:
                continue
            cands = comp_by_name.get(cname, [])
            if len(cands) == 1:
                link_fn(p_pk, cands[0])
            elif len(cands) > 1:
                same_dir = [c for c in cands if posixpath.dirname(components[c].file) == posixpath.dirname(p_node.file)]
                if len(same_dir) == 1:
                    link_fn(p_pk, same_dir[0])


def _assign_primary_parents(
    components: dict[int, _NodeRow],
    parents_of: dict[int, list[int]],
) -> tuple[list[int], dict[int, int | None], dict[int, list[int]]]:
    primary_parent: dict[int, int | None] = {}
    children_of: dict[int, list[int]] = defaultdict(list)

    def creates_cycle(child_pk: int, cand_parent_pk: int) -> bool:
        cur: int | None = cand_parent_pk
        seen: set[int] = {child_pk}
        while cur is not None:
            if cur in seen:
                return True
            seen.add(cur)
            cur = primary_parent.get(cur)
        return False

    ordered_pks = sorted(
        components,
        key=lambda pk: (0 if components[pk].kind == NodeKind.SCREEN.value else 1, components[pk].file, components[pk].line_start, components[pk].id),
    )
    for pk in ordered_pks:
        cands = sorted(
            parents_of.get(pk, ()),
            key=lambda p: (0 if components[p].kind == NodeKind.SCREEN.value else 1, components[p].file, components[p].line_start, components[p].id),
        )
        chosen = next((p for p in cands if not creates_cycle(pk, p)), None)
        primary_parent[pk] = chosen
        if chosen is not None:
            children_of[chosen].append(pk)
    return ordered_pks, primary_parent, children_of


def component_tree(
    store: GraphStore,
    root: Path,
    *,
    keep_file: Callable[[str], bool] | None = None,
    lang: str = "vi",
    include_events: bool = False,
) -> dict[str, Any]:
    """Dựng cây Component / Widget phân cấp kèm props, usages_count và kích thước LOC."""
    del lang
    ctx = _load_graph_context(store, keep_file)
    reader = _FileTextReader(root, keep_file)
    has_nextjs = _is_nextjs_project(root, ctx, keep_file)
    components, canonical_pk = _collect_ui_components(ctx, reader)

    comp_by_name: dict[str, list[int]] = defaultdict(list)
    for pk, node in components.items():
        comp_by_name[_component_display_name(node)].append(pk)

    parents_of: dict[int, list[int]] = defaultdict(list)
    usages_count: Counter[int] = Counter()

    def link_parent_child(raw_p_pk: int, raw_c_pk: int) -> None:
        p_pk = canonical_pk.get(raw_p_pk, raw_p_pk)
        c_pk = canonical_pk.get(raw_c_pk, raw_c_pk)
        if p_pk != c_pk and p_pk in components and c_pk in components and p_pk not in parents_of[c_pk]:
            parents_of[c_pk].append(p_pk)
            usages_count[c_pk] += 1

    for src_pk, targets in ctx.composes_out.items():
        for dst_pk, _, _ in targets:
            link_parent_child(src_pk, dst_pk)
    for src_pk, child_pks in ctx.contains_out.items():
        if src_pk in canonical_pk:
            for child_pk in child_pks:
                link_parent_child(src_pk, child_pk)
    _infer_source_composition(components, comp_by_name, reader, link_parent_child)

    ordered_pks, primary_parent, children_of = _assign_primary_parents(components, parents_of)

    flat_by_pk: dict[int, dict[str, Any]] = {}
    frameworks: set[str] = set()
    for pk in ordered_pks:
        node = components[pk]
        lines = reader.lines(node.file)
        loc = max(1, len(lines)) if (node.kind == NodeKind.FILE.value and lines is not None) else max(1, node.line_end - node.line_start + 1)
        fw = _infer_ui_framework(node.file, node.lang, ctx, reader, node.sig, node.doc, has_nextjs=has_nextjs)
        if fw:
            frameworks.add(fw)
        p_pk = primary_parent[pk]
        props_detail = _extract_component_props_detail(node, reader)
        entry_comp: dict[str, Any] = {
            "id": node.id,
            "name": escape_display_identifier(_component_display_name(node)),
            "kind": node.kind,
            "framework": fw,
            "props": [p["name"] for p in props_detail],
            "usages_count": int(usages_count.get(pk, 0)),
            "loc": loc,
            "self_loc": loc,
            "file": node.file,
            "line": node.line_start,
            "parent_id": components[p_pk].id if p_pk is not None else None,
        }
        if include_events:
            evs, conds = _extract_component_events_and_conds(node, ctx, reader)
            entry_comp["props_detail"] = props_detail
            entry_comp["events"] = evs
            entry_comp["render_conditions"] = conds
        flat_by_pk[pk] = entry_comp

    max_depth = 0
    roots: list[dict[str, Any]] = []
    stack: list[tuple[int, int, list[dict[str, Any]]]] = [
        (pk, 1, roots) for pk in reversed(ordered_pks) if primary_parent[pk] is None
    ]
    while stack:
        cur_pk, depth, target_list = stack.pop()
        max_depth = max(max_depth, depth)
        item = dict(flat_by_pk[cur_pk])
        child_list: list[dict[str, Any]] = []
        item["children"] = child_list
        target_list.append(item)
        if depth < MAX_TREE_DEPTH:
            for ch in reversed(children_of.get(cur_pk, ())):
                stack.append((ch, depth + 1, child_list))
    flat_items = [flat_by_pk[pk] for pk in ordered_pks]
    evidence = [{"file": it["file"], "line": it["line"], "label": it["name"]} for it in flat_items[:_MAX_EVIDENCE]]
    return {
        "roots": roots,
        "flat_items": flat_items,
        "stats": {
            "total_components": len(flat_items),
            "total_loc": sum(it["loc"] for it in flat_items),
            "max_depth": max_depth,
            "frameworks": sorted(frameworks),
        },
        "confidence": "EXTRACTED" if flat_items else "INFERRED",
        "evidence": evidence,
    }


# ── State Management & Event Flows ───────────────────────────────────────────────────────────

def _enclosing_at(file_nodes: list[_NodeRow], lineno: int) -> tuple[_NodeRow | None, _NodeRow | None]:
    sym: _NodeRow | None = None
    scr: _NodeRow | None = None
    for n in file_nodes:
        if n.line_start <= lineno <= n.line_end:
            if n.kind in (NodeKind.SCREEN.value, NodeKind.WIDGET.value, NodeKind.CLASS.value):
                scr = n
            if sym is None or (n.line_end - n.line_start) < (sym.line_end - sym.line_start):
                sym = n
    # Ánh xạ lớp Flutter companion `_FooState` về widget/screen `Foo` cùng tệp nếu có
    if scr is not None:
        sname = _clean_name(scr.label)
        if sname.endswith("State"):
            base_name = sname[1:-5] if sname.startswith("_") else sname[:-5]
            companion_widget = next(
                (
                    n for n in file_nodes
                    if n.kind in (NodeKind.SCREEN.value, NodeKind.WIDGET.value) and _clean_name(n.label) == base_name
                ),
                None,
            )
            if companion_widget is not None:
                scr = companion_widget
    if scr is None:
        scr = next((n for n in file_nodes if n.kind in (NodeKind.SCREEN.value, NodeKind.WIDGET.value)), None)
    return sym, scr


def _scan_file_for_store(
    rel: str,
    lines: list[str],
    st: _StateStoreInfo,
    short_slice: str,
    action_tokens: set[str],
    ctx: _GraphContext,
    readers: list[dict[str, Any]],
    writers: list[dict[str, Any]],
    events: list[dict[str, Any]],
    seen_r: set[tuple[str, str]],
    seen_w: set[tuple[str, str, str]],
) -> None:
    full_text = "\n".join(lines)
    name_re = re.compile(r"\b(?:" + "|".join(re.escape(t) for t in (st.name, *st.aliases)) + r")\b")
    mentions_store = bool(name_re.search(full_text))
    if not mentions_store and st.kind == "slice":
        mentions_store = bool(re.search(rf"\.\b{re.escape(short_slice)}\b", full_text)) or any(
            re.search(rf"\b{re.escape(act)}\s*\(", full_text) for act in action_tokens
        )
    if not mentions_store:
        return

    file_nodes = [n for n in ctx.nodes_by_file.get(rel, ()) if n.kind != NodeKind.FILE.value and n.line_start >= 1]
    for idx, line_text in enumerate(lines, 1):
        has_store_tok = bool(
            name_re.search(line_text)
            or (st.kind == "slice" and re.search(rf"\.\b{re.escape(short_slice)}\b", line_text))
        )
        is_action_call = any(re.search(rf"\b{re.escape(act)}\s*\(", line_text) for act in action_tokens)
        if st.library == "Riverpod" and not has_store_tok:
            # Riverpod chỉ ghi qua `ref.read(xProvider.notifier).m(...)`: tên action trơ trọi (save/reset…) dễ trùng hàm khác.
            is_action_call = False
        if not (has_store_tok or is_action_call):
            continue

        sym, scr = _enclosing_at(file_nodes, idx)
        actor_name = _clean_name(sym.label) if sym else posixpath.splitext(posixpath.basename(rel))[0]
        actor_id = sym.id if sym else f"file:{rel}"
        screen_name = _clean_name(scr.label) if scr else actor_name
        if actor_name in _STATE_LIFECYCLE_METHODS and screen_name != actor_name:
            # `build`/`initState` không nói được ai ghi; dùng màn hình/widget chứa nó.
            actor_name = screen_name
            actor_id = scr.id if scr else actor_id

        is_read_line = bool(_STATE_READ_LINE_RE.search(line_text) or (has_store_tok and not _STATE_WRITE_LINE_RE.search(line_text) and not is_action_call))
        if is_read_line and (rel, actor_name) not in seen_r:
            seen_r.add((rel, actor_name))
            readers.append({"id": actor_id, "name": actor_name, "screen_name": screen_name, "file": rel, "line": idx})

        if _STATE_WRITE_LINE_RE.search(line_text) or is_action_call:
            act_name = next((act for act in sorted(action_tokens) if re.search(rf"\b{re.escape(act)}\s*\(", line_text)), "dispatch")
            if (rel, actor_name, act_name) not in seen_w:
                seen_w.add((rel, actor_name, act_name))
                writers.append({"id": actor_id, "name": actor_name, "action": act_name, "file": rel, "line": idx})
                trig_label = "onClick" if rel.endswith((".tsx", ".jsx", ".vue")) else ("onPressed" if rel.endswith(".dart") else "action")
                for tm in _TRIGGER_ATTR_RE.finditer(full_text):
                    if tm.group(2).endswith(actor_name) or tm.group(2) == act_name:
                        trig_label = tm.group(1)
                        break
                events.append({
                    "trigger_label": trig_label,
                    "screen_name": screen_name,
                    "handler_name": actor_name,
                    "state_name": st.name,
                    "api_label": _find_nearby_api_label(ctx, sym or scr),
                    "file": rel,
                    "line": idx,
                })


@dataclass
class _StateScanIndex:
    """Chỉ mục dựng một lần cho `state_management()` — tránh vòng lặp O(S×F×L) & O(S×N)."""
    files_by_family_token: dict[str, dict[str, list[str]]]
    lines_by_file: dict[str, list[str]]
    clean_text_by_file: dict[str, str]
    incoming_refs_by_dst_pk: dict[int, list[tuple[int, int | None, str | None]]]
    incoming_refs_by_dst_file: dict[str, list[tuple[int, int | None, str | None]]]
    incoming_calls_by_dst_pk: dict[int, list[int]]
    incoming_calls_by_dst_file: dict[str, list[int]]
    importers_by_target_file: dict[str, set[str]]
    ui_files_by_family: dict[str, list[str]]


def _build_state_scan_index(ctx: _GraphContext, reader: _FileTextReader) -> _StateScanIndex:
    files_by_family_token: dict[str, dict[str, list[str]]] = defaultdict(lambda: defaultdict(list))
    lines_by_file: dict[str, list[str]] = {}
    clean_text_by_file: dict[str, str] = {}
    ui_files_by_family: dict[str, list[str]] = defaultdict(list)

    for rel, lang in sorted(ctx.file_langs.items()):
        if rel in ctx.test_files or not _is_state_scannable_file(rel, lang):
            continue
        fam = _ui_lang_family(rel, lang)
        ui_files_by_family[fam].append(rel)
        raw_text = reader.text(rel)
        if not raw_text:
            continue
        clean = _strip_js_comments_preserve_lines(raw_text) if fam == "web" else raw_text
        clean_text_by_file[rel] = clean
        lines_by_file[rel] = clean.splitlines()
        tokens = set(_WORD_IDENT_RE.findall(clean))
        tok_map = files_by_family_token[fam]
        for tok in tokens:
            tok_map[tok].append(rel)

    incoming_refs_by_dst_pk: dict[int, list[tuple[int, int | None, str | None]]] = defaultdict(list)
    incoming_refs_by_dst_file: dict[str, list[tuple[int, int | None, str | None]]] = defaultdict(list)
    incoming_calls_by_dst_pk: dict[int, list[int]] = defaultdict(list)
    incoming_calls_by_dst_file: dict[str, list[int]] = defaultdict(list)

    for spk, node in ctx.nodes_by_pk.items():
        if node.file in ctx.test_files or not _is_state_scannable_file(node.file, node.lang):
            continue
        for dp, ev_line, sub in [*ctx.refs_out.get(spk, ()), *ctx.uses_type_out.get(spk, ())]:
            dst = ctx.nodes_by_pk.get(dp)
            if dst is None:
                continue
            incoming_refs_by_dst_pk[dp].append((spk, ev_line, sub))
            incoming_refs_by_dst_file[dst.file].append((spk, ev_line, sub))
        for dp in ctx.calls_out.get(spk, ()):
            dst = ctx.nodes_by_pk.get(dp)
            if dst is None:
                continue
            incoming_calls_by_dst_pk[dp].append(spk)
            incoming_calls_by_dst_file[dst.file].append(spk)

    importers_by_target_file: dict[str, set[str]] = defaultdict(set)
    for src_rel, targets in ctx.file_imports_out.items():
        if src_rel in ctx.test_files or not _is_state_scannable_file(src_rel, ctx.file_langs.get(src_rel, "")):
            continue
        for dst_rel in targets:
            importers_by_target_file[dst_rel].add(src_rel)

    return _StateScanIndex(
        files_by_family_token=files_by_family_token,
        lines_by_file=lines_by_file,
        clean_text_by_file=clean_text_by_file,
        incoming_refs_by_dst_pk=incoming_refs_by_dst_pk,
        incoming_refs_by_dst_file=incoming_refs_by_dst_file,
        incoming_calls_by_dst_pk=incoming_calls_by_dst_pk,
        incoming_calls_by_dst_file=incoming_calls_by_dst_file,
        importers_by_target_file=importers_by_target_file,
        ui_files_by_family=ui_files_by_family,
    )


def _actor_for_node(node: _NodeRow, ctx: _GraphContext) -> tuple[str, str, int]:
    if node.kind == NodeKind.FILE.value:
        main_ui = next(
            (n for n in ctx.nodes_by_file.get(node.file, ()) if n.kind in (NodeKind.SCREEN.value, NodeKind.WIDGET.value)),
            None,
        )
        if main_ui is not None:
            return _clean_name(main_ui.label), main_ui.id, main_ui.line_start
        return posixpath.splitext(posixpath.basename(node.file))[0], node.id, node.line_start
    return _clean_name(node.label), node.id, node.line_start


def _add_edge_based_readers_writers(
    st: _StateStoreInfo,
    ctx: _GraphContext,
    scan_idx: _StateScanIndex,
    readers: list[dict[str, Any]],
    writers: list[dict[str, Any]],
    seen_r: set[tuple[str, str]],
    seen_w: set[tuple[str, str, str]],
) -> None:
    st_fam = _ui_lang_family(st.file, ctx.file_langs.get(st.file, ""))
    st_stem = posixpath.splitext(posixpath.basename(st.file))[0].lower()

    # 1. Cạnh CALLS / REFERENCES / USES_TYPE trỏ tới store hoặc tệp chứa store (tra cứu O(1) theo đích)
    ref_hits: list[tuple[int, int | None, str | None]] = list(scan_idx.incoming_refs_by_dst_file.get(st.file, ()))
    if st.node_pk is not None:
        ref_hits.extend(scan_idx.incoming_refs_by_dst_pk.get(st.node_pk, ()))
    for spk, ev_line, sub in ref_hits:
        node = ctx.nodes_by_pk.get(spk)
        if node is None or node.file == st.file or _ui_lang_family(node.file, node.lang) != st_fam:
            continue
        aname, actor_id, actor_line = _actor_for_node(node, ctx)
        sub_low = (sub or "").lower()
        if "write" in sub_low or "dispatch" in sub_low or "emit" in sub_low:
            if (node.file, aname, "dispatch") not in seen_w:
                seen_w.add((node.file, aname, "dispatch"))
                writers.append({"id": actor_id, "name": aname, "action": "dispatch", "file": node.file, "line": ev_line or actor_line})
        elif (node.file, aname) not in seen_r:
            seen_r.add((node.file, aname))
            readers.append({"id": actor_id, "name": aname, "screen_name": aname, "file": node.file, "line": ev_line or actor_line})

    call_hits: list[int] = list(scan_idx.incoming_calls_by_dst_file.get(st.file, ()))
    if st.node_pk is not None:
        call_hits.extend(scan_idx.incoming_calls_by_dst_pk.get(st.node_pk, ()))
    for spk in call_hits:
        node = ctx.nodes_by_pk.get(spk)
        if node is None or node.file == st.file or _ui_lang_family(node.file, node.lang) != st_fam:
            continue
        aname, actor_id, actor_line = _actor_for_node(node, ctx)
        if (node.file, aname) not in seen_r:
            seen_r.add((node.file, aname))
            readers.append({"id": actor_id, "name": aname, "screen_name": aname, "file": node.file, "line": actor_line})

    # 2. Import cấp tệp (IMPORTS hoặc unresolved IMPORTS) trong cùng họ ngôn ngữ UI
    candidate_importers: set[str] = set(scan_idx.importers_by_target_file.get(st.file, ()))
    for rel in scan_idx.ui_files_by_family.get(st_fam, ()):
        if rel == st.file or rel in candidate_importers:
            continue
        if any(
            st_stem and (st_stem in imp or st.name.lower() in imp)
            for imp in ctx.imports_of_file.get(rel, ())
        ):
            candidate_importers.add(rel)

    for rel in sorted(candidate_importers):
        if rel == st.file or _ui_lang_family(rel, ctx.file_langs.get(rel, "")) != st_fam:
            continue
        main_ui = next(
            (n for n in ctx.nodes_by_file.get(rel, ()) if n.kind in (NodeKind.SCREEN.value, NodeKind.WIDGET.value)),
            None,
        )
        aname = _clean_name(main_ui.label) if main_ui else posixpath.splitext(posixpath.basename(rel))[0]
        actor_id = main_ui.id if main_ui else f"file:{rel}"
        actor_line = main_ui.line_start if main_ui else 1
        if (rel, aname) not in seen_r:
            seen_r.add((rel, aname))
            readers.append({"id": actor_id, "name": aname, "screen_name": aname, "file": rel, "line": actor_line})


def _scan_store_readers_writers(
    st: _StateStoreInfo,
    ctx: _GraphContext,
    scan_idx: _StateScanIndex,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    readers: list[dict[str, Any]] = []
    writers: list[dict[str, Any]] = []
    events: list[dict[str, Any]] = []
    seen_r: set[tuple[str, str]] = set()
    seen_w: set[tuple[str, str, str]] = set()

    short_slice = st.name[:-5] if st.kind == "slice" and st.name.endswith("Slice") else st.name
    action_tokens = {a for a in st.actions if a not in _STATE_LIFECYCLE_METHODS}
    st_fam = _ui_lang_family(st.file, ctx.file_langs.get(st.file, ""))
    tok_map = scan_idx.files_by_family_token.get(st_fam, {})

    lookup_tokens: set[str] = {st.name, *st.aliases}
    if st.kind == "slice":
        lookup_tokens.add(short_slice)
        lookup_tokens |= action_tokens
    elif st.library != "Riverpod":
        lookup_tokens |= action_tokens

    candidate_files: set[str] = set()
    for tok in lookup_tokens:
        candidate_files.update(tok_map.get(tok, ()))
    candidate_files.discard(st.file)

    for rel in sorted(candidate_files):
        lines = scan_idx.lines_by_file.get(rel)
        if lines:
            _scan_file_for_store(rel, lines, st, short_slice, action_tokens, ctx, readers, writers, events, seen_r, seen_w)

    _add_edge_based_readers_writers(st, ctx, scan_idx, readers, writers, seen_r, seen_w)
    return readers, writers, events


def _find_nearby_api_label(ctx: _GraphContext, node: _NodeRow | None) -> str | None:
    if node is None:
        return None
    visited: set[int] = {node.pk}
    queue: deque[tuple[int, int]] = deque([(node.pk, 0)])
    while queue:
        cur, depth = queue.popleft()
        for rpk, _, _ in ctx.http_calls_out.get(cur, ()):
            rn = ctx.nodes_by_pk.get(rpk)
            if rn is not None and rn.kind == NodeKind.ROUTE.value:
                m, p = _parse_route_node_identity(rn.label, rn.qname)
                return f"{m} {p}"
        if depth >= _MAX_UI_HOPS:
            continue
        for nxt in ctx.calls_out.get(cur, ()):
            if nxt not in visited and nxt in ctx.nodes_by_pk:
                visited.add(nxt)
                queue.append((nxt, depth + 1))
    return None


def state_management(
    store: GraphStore,
    root: Path,
    *,
    keep_file: Callable[[str], bool] | None = None,
    lang: str = "vi",
) -> dict[str, Any]:
    """Phát hiện Redux/Zustand/SolidJS/Context/Pinia/BLoC/Riverpod/GetX/ViewModel/Observable, readers/writers và chuỗi sự kiện."""
    del lang
    ctx = _load_graph_context(store, keep_file)
    reader = _FileTextReader(root, keep_file)
    detected = _detect_state_stores(ctx, reader)
    scan_idx = _build_state_scan_index(ctx, reader) if detected else None

    stores_out: list[dict[str, Any]] = []
    event_flows: list[dict[str, Any]] = []
    total_readers = 0
    total_writers = 0

    for st in detected:
        assert scan_idx is not None
        readers, writers, raw_events = _scan_store_readers_writers(st, ctx, scan_idx)
        total_readers += len(readers)
        total_writers += len(writers)
        rerender_target = readers[0]["screen_name"] if readers else None
        for ev in raw_events:
            event_flows.append({
                "id": f"ev:{len(event_flows)}",
                "trigger_label": ev["trigger_label"],
                "screen_name": ev["screen_name"],
                "handler_name": ev["handler_name"],
                "state_name": ev["state_name"],
                "api_label": ev["api_label"],
                "rerender_target": rerender_target,
                "file": ev["file"],
                "line": ev["line"],
            })
        stores_out.append({
            "id": st.id,
            "name": st.name,
            "library": st.library,
            "kind": st.kind,
            "file": st.file,
            "line": st.line,
            "actions": st.actions,
            "readers": [{k: v for k, v in r.items() if k != "screen_name"} for r in readers],
            "writers": writers,
            "confidence": st.confidence,
        })

    evidence = [
        {"file": s["file"], "line": s["line"], "label": f"{s['name']} ({s['library']})"}
        for s in stores_out[:_MAX_EVIDENCE]
    ]
    return {
        "stores": stores_out,
        "event_flows": event_flows,
        "stats": {
            "total_stores": len(stores_out),
            "total_readers": total_readers,
            "total_writers": total_writers,
            "total_event_flows": len(event_flows),
        },
        "confidence": "EXTRACTED" if stores_out else "INFERRED",
        "evidence": evidence,
    }


# ── User Journeys (Screen -> API -> Handler -> DB Table) ─────────────────────────────────────

def _allowed_db_tables(store: GraphStore, keep_file: Callable[[str], bool] | None) -> dict[int, tuple[str, str | None, int | None]]:
    """Ánh xạ `nut.ma_nut -> (ten_bang, file, line)` cho các bảng DB được phép (truy vấn SQL trực tiếp)."""
    tables: dict[int, tuple[str, str | None, int | None]] = {}
    for r in store.conn.execute(
        "SELECT b.ma_nut, b.ten_bang, b.ten_day_du, b.dong_bat_dau, t.duong_dan_tuong_doi AS file"
        " FROM db_bang b LEFT JOIN tep t ON t.ma_tep = b.ma_tep"
    ):
        if r["ma_nut"] is None:
            continue
        f = r["file"]
        if f is not None and (f == EXTERNAL_FILE or (keep_file is not None and not keep_file(str(f)))):
            continue
        tables[int(r["ma_nut"])] = (str(r["ten_bang"]), str(f) if f else None, int(r["dong_bat_dau"]) if r["dong_bat_dau"] else None)

    for r in store.conn.execute(
        "SELECT n.ma_nut, n.nhan, n.dong_bat_dau, t.duong_dan_tuong_doi AS file"
        " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep WHERE n.loai_nut = ?",
        (NodeKind.TABLE.value,),
    ):
        pk = int(r["ma_nut"])
        if pk in tables:
            continue
        f = r["file"]
        if f is not None and (f == EXTERNAL_FILE or (keep_file is not None and not keep_file(str(f)))):
            continue
        tables[pk] = (str(r["nhan"]), str(f) if f else None, int(r["dong_bat_dau"]) if r["dong_bat_dau"] else None)
    return tables


def _handler_tables(
    ctx: _GraphContext,
    handler_pk: int,
    tables_by_pk: dict[int, tuple[str, str | None, int | None]],
) -> list[tuple[str, str | None, int | None, str]]:
    visited: set[int] = {handler_pk}
    queue: deque[tuple[int, int]] = deque([(handler_pk, 0)])
    while queue:
        cur, depth = queue.popleft()
        if depth >= _MAX_SERVER_HOPS:
            continue
        for nxt in ctx.calls_out.get(cur, ()):
            if nxt not in visited and nxt in ctx.nodes_by_pk:
                visited.add(nxt)
                queue.append((nxt, depth + 1))

    found: dict[str, tuple[str, str | None, int | None, str]] = {}
    for pk in sorted(visited):
        for dst_pk, ev_line, sub in ctx.refs_out.get(pk, ()):
            if dst_pk not in tables_by_pk or sub not in ("reads_table", "writes_table", "migrates_table"):
                continue
            tname, tfile, tline = tables_by_pk[dst_pk]
            src_node = ctx.nodes_by_pk[pk]
            found.setdefault(tname, (tname, tfile or src_node.file, tline or ev_line, str(sub)))
    return sorted(found.values(), key=lambda x: x[0])


def _journey_steps_from_route(
    ctx: _GraphContext,
    route_node: _NodeRow,
    call_file: str,
    call_line: int | None,
    tables_by_pk: dict[int, tuple[str, str | None, int | None]],
    locale: str,
) -> tuple[list[dict[str, Any]], list[str]]:
    method, rpath = _parse_route_node_identity(route_node.label, route_node.qname)
    steps: list[dict[str, Any]] = [{
        "kind": "api",
        "label": f"{method} {rpath}",
        "detail": f"Gọi API {method} {rpath}" if locale == "vi" else f"Call {method} {rpath}",
        "file": call_file,
        "line": call_line,
        "target_tab": "api",
    }]
    tables_touched: list[str] = []
    handlers = ctx.handles_by_route.get(route_node.pk, ())
    if handlers:
        h_pk, h_line, _ = handlers[0]
        h_node = ctx.nodes_by_pk.get(h_pk)
        if h_node is not None:
            h_name = _clean_name(h_node.label)
            steps.append({
                "kind": "handler",
                "label": h_name,
                "detail": f"Xử lý tại {h_name}" if locale == "vi" else f"Handled by {h_name}",
                "file": h_node.file,
                "line": h_line or h_node.line_start,
                "target_tab": "flows",
            })
            for tname, tfile, tline, sub in _handler_tables(ctx, h_pk, tables_by_pk):
                tables_touched.append(tname)
                op_txt = "Ghi" if sub == "writes_table" else ("Di trú" if sub == "migrates_table" else "Đọc")
                op_en = "Write" if sub == "writes_table" else ("Migrate" if sub == "migrates_table" else "Read")
                steps.append({
                    "kind": "db",
                    "label": tname,
                    "detail": f"{op_txt} bảng {tname}" if locale == "vi" else f"{op_en} table {tname}",
                    "file": tfile,
                    "line": tline,
                    "target_tab": "database",
                })
    return steps, tables_touched


def _build_nav_adjacency(
    ctx: _GraphContext,
    selected: list[tuple[_NodeRow, str | None, str, str]],
) -> dict[str, list[tuple[_NodeRow, int | None]]]:
    screen_by_pk = {item[0].pk: item[0] for item in selected}
    screen_by_file_main: dict[str, _NodeRow] = {}
    for item in selected:
        screen_by_file_main.setdefault(item[0].file, item[0])

    def resolve_owner(pk: int) -> _NodeRow | None:
        if pk in screen_by_pk:
            return screen_by_pk[pk]
        node = ctx.nodes_by_pk.get(pk)
        if node is None:
            return None
        for cand in selected:
            if cand[0].file == node.file and cand[0].line_start <= node.line_start <= cand[0].line_end:
                return cand[0]
        return screen_by_file_main.get(node.file)

    nav_adj: dict[str, list[tuple[_NodeRow, int | None]]] = defaultdict(list)
    for src_pk, targets in ctx.navigates_out.items():
        s_scr = resolve_owner(src_pk)
        if s_scr is None:
            continue
        for dst_pk, ev_line, _ in targets:
            d_scr = resolve_owner(dst_pk)
            if d_scr is not None and d_scr.id != s_scr.id:
                nav_adj[s_scr.id].append((d_scr, ev_line))
    return nav_adj


def _screen_route_calls(ctx: _GraphContext, screen_node: _NodeRow) -> list[tuple[_NodeRow, int | None, str]]:
    reachable = _reachable_ui_nodes(ctx, screen_node)
    return [
        (ctx.nodes_by_pk[rpk], ev_line or ctx.nodes_by_pk[pk].line_start, ctx.nodes_by_pk[pk].file)
        for pk in sorted(reachable)
        for rpk, ev_line, _ in ctx.http_calls_out.get(pk, ())
        if rpk in ctx.nodes_by_pk and ctx.nodes_by_pk[rpk].kind == NodeKind.ROUTE.value
    ]


def user_journeys(
    store: GraphStore,
    root: Path,
    *,
    keep_file: Callable[[str], bool] | None = None,
    lang: str = "vi",
) -> dict[str, Any]:
    """Dựng các hành trình người dùng end-to-end (`Screen -> Navigate -> API -> Handler -> DB Table`)."""
    locale = "en" if lang == "en" else "vi"
    ctx = _load_graph_context(store, keep_file)
    reader = _FileTextReader(root, keep_file)
    has_nextjs = _is_nextjs_project(root, ctx, keep_file)
    by_name, by_file = _collect_router_mappings(ctx, reader, has_nextjs=has_nextjs)
    selected = _collect_screen_nodes(ctx, reader, by_name, by_file, has_nextjs=has_nextjs)
    tables_by_pk = _allowed_db_tables(store, keep_file)
    route_by_screen = {item[0].id: item[1] for item in selected}
    nav_adj = _build_nav_adjacency(ctx, selected)

    journeys: list[dict[str, Any]] = []
    screens_covered: set[str] = set()
    apis_covered: set[str] = set()
    tables_covered: set[str] = set()
    seen_sigs: set[tuple[str, ...]] = set()

    def record_journey(
        name: str,
        entry_screen: str,
        raw_steps: list[dict[str, Any]],
        tbls: list[str],
        conf: str,
        screen_ids: tuple[str, ...],
        route_id: str | None,
    ) -> None:
        sig_key = tuple(f"{st['kind']}:{st['label']}" for st in raw_steps)
        if sig_key in seen_sigs or len(journeys) >= _MAX_JOURNEYS:
            return
        seen_sigs.add(sig_key)
        screens_covered.update(screen_ids)
        if route_id is not None:
            apis_covered.add(route_id)
        tables_covered.update(tbls)
        journeys.append({
            "id": f"journey:{len(journeys)}",
            "name": name,
            "entry_screen": entry_screen,
            "steps": [{**st, "order": idx} for idx, st in enumerate(raw_steps, 1)],
            "tables_touched": tbls,
            "confidence": conf,
        })

    for s_node, s_route, _fw, s_conf in selected:
        s_name = _clean_name(s_node.label)
        base_step = {
            "kind": "screen",
            "label": s_name,
            "detail": s_route or s_node.file,
            "file": s_node.file,
            "line": s_node.line_start,
            "target_tab": "screens",
        }
        direct_calls = _screen_route_calls(ctx, s_node)
        for rn, ev_line, call_file in direct_calls:
            api_steps, tbls = _journey_steps_from_route(ctx, rn, call_file, ev_line, tables_by_pk, locale)
            conf = "EXTRACTED" if (s_conf == "EXTRACTED" and tbls) else s_conf
            record_journey(f"{s_name} → {api_steps[0]['label']}", s_name, [base_step, *api_steps], tbls, conf, (s_node.id,), rn.id)

        for target_scr, nav_line in nav_adj.get(s_node.id, ()):
            t_name = _clean_name(target_scr.label)
            nav_step = {
                "kind": "navigate",
                "label": t_name,
                "detail": route_by_screen.get(target_scr.id) or target_scr.file,
                "file": s_node.file,
                "line": nav_line or s_node.line_start,
                "target_tab": "screens",
            }
            t_calls = _screen_route_calls(ctx, target_scr)
            if t_calls:
                for rn, ev_line, call_file in t_calls:
                    api_steps, tbls = _journey_steps_from_route(ctx, rn, call_file, ev_line, tables_by_pk, locale)
                    record_journey(
                        f"{s_name} → {t_name} → {api_steps[0]['label']}",
                        s_name,
                        [base_step, nav_step, *api_steps],
                        tbls,
                        "EXTRACTED" if tbls else "INFERRED",
                        (s_node.id, target_scr.id),
                        rn.id,
                    )
            elif not direct_calls:
                record_journey(f"{s_name} → {t_name}", s_name, [base_step, nav_step], [], "INFERRED", (s_node.id, target_scr.id), None)

    journeys.sort(key=lambda j: (-len(j["tables_touched"]), -len(j["steps"]), j["name"]))
    for idx, j in enumerate(journeys):
        j["id"] = f"journey:{idx}"

    evidence = [
        {"file": j["steps"][0]["file"], "line": j["steps"][0]["line"], "label": j["name"]}
        for j in journeys[:_MAX_EVIDENCE]
        if j["steps"] and j["steps"][0]["file"]
    ]
    return {
        "journeys": journeys,
        "stats": {
            "total_journeys": len(journeys),
            "screens_covered": len(screens_covered),
            "apis_covered": len(apis_covered),
            "tables_covered": len(tables_covered),
        },
        "confidence": "EXTRACTED" if any(j["confidence"] == "EXTRACTED" for j in journeys) else "INFERRED",
        "evidence": evidence,
    }
