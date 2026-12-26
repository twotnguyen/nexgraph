"""Bộ phân giải xuyên tầng cho Java & Kotlin (M5a, 0 USD, tất định):

1. Android Activity / Fragment screens (`NodeKind.SCREEN`), layout (`R.layout.*`, `*Binding.inflate`),
   navigation (`Intent`, `findNavController().navigate`, `FragmentTransaction.replace/add`, Compose typed routes).
2. Spring DI (`@RestController`/`@Service`/`@Repository` constructor & `@Autowired` field injection + typed calls),
   Spring Data Repository (`JpaRepository`/`CrudRepository`) & Room `@Dao` entity bindings.

Mọi nút và cạnh đều bảo toàn RB10, RB11, RB12, RB22 và đọc tệp an toàn chống symlink / path traversal.
"""
from __future__ import annotations

import json
import re
from collections import defaultdict
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path

from nexgraph_engine.core.ids import node_id
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.indexing.graphify_ids import compute_id_graphify
from nexgraph_engine.indexing.index.discovery import is_test_path
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, Node

_JVM_LANGS = frozenset({"java", "kotlin"})
_MAX_FILE_BYTES = 2 * 1024 * 1024

_ANDROID_SCREEN_BASES = (
    "AppCompatActivity",
    "ComponentActivity",
    "FragmentActivity",
    "ListActivity",
    "Activity",
    "BottomSheetDialogFragment",
    "DialogFragment",
    "PreferenceFragmentCompat",
    "ListFragment",
    "Fragment",
)
_ANDROID_SCREEN_RE = re.compile(
    r"\b(?:public\s+|private\s+|protected\s+|internal\s+|open\s+|abstract\s+|final\s+)*"
    r"class\s+([A-Z][A-Za-z0-9_]*)\b[^{;]{0,240}?(?:\bextends\b|:)\s*"
    r"(?:[A-Za-z0-9_.]*\.)?(" + "|".join(_ANDROID_SCREEN_BASES) + r")\b"
)
_ANDROID_INTENT_RE = re.compile(
    r"\bIntent\s*\([^,]+,\s*([A-Z][A-Za-z0-9_]*)(?:::class(?:\.java)?|\.class)\s*\)"
)
_ANDROID_NAV_STR_RE = re.compile(
    r"""\b(?:findNavController\s*\(\s*\)|navController)\s*\.\s*navigate\s*\(\s*(['"])([^'"\n]+)\1"""
)
_ANDROID_NAV_TYPED_RE = re.compile(
    r"\b(?:findNavController\s*\(\s*\)|navController)\s*\.\s*navigate\s*\(\s*([A-Z][A-Za-z0-9_]*)\s*(?:\(|\))"
)
_ANDROID_FRAG_TX_RE = re.compile(
    r"\.\s*(?:replace|add)\s*\([^,\n]+,\s*(?:new\s+)?([A-Z][A-Za-z0-9_]*)\s*\("
)
_ANDROID_LAYOUT_RE = re.compile(r"\bR\.layout\.([A-Za-z_][A-Za-z0-9_]*)\b")
_COMPOSE_TYPED_ROUTE_RE = re.compile(
    r"\bcomposable\s*<\s*([A-Z][A-Za-z0-9_]*)\s*>\s*\{"
)

_SPRING_STEREOTYPE_RE = re.compile(r"@(?:RestController|Controller|Service|Repository|Component|Configuration)\b")
_SPRING_CLASS_RE = re.compile(
    r"\b(?:public\s+|private\s+|protected\s+|internal\s+|open\s+|abstract\s+|final\s+)*"
    r"(?:class|interface)\s+([A-Z][A-Za-z0-9_]*)\b"
)
_JAVA_FIELD_DEP_RE = re.compile(
    r"(?:@Autowired\s+|@Inject\s+)?(?:private|protected|public)?\s*(?:final\s+)?"
    r"([A-Z][A-Za-z0-9_]*)\s+([a-z_][A-Za-z0-9_]*)\s*;"
)
_JAVA_PARAM_DEP_RE = re.compile(r"\b([A-Z][A-Za-z0-9_]*)\s+([a-z_][A-Za-z0-9_]*)\b")
_KT_PROP_DEP_RE = re.compile(
    r"\b(?:val|var)\s+([a-z_][A-Za-z0-9_]*)\s*:\s*([A-Z][A-Za-z0-9_]*)"
)
_SPRING_REPO_RE = re.compile(
    r"\binterface\s+([A-Z][A-Za-z0-9_]*)\s*(?:extends|:)\s*(?:[A-Za-z0-9_.]*\.)?"
    r"(?:JpaRepository|CrudRepository|ListCrudRepository|PagingAndSortingRepository|ReactiveCrudRepository)"
    r"\s*<\s*([A-Z][A-Za-z0-9_]*)\s*,"
)
_ROOM_DAO_PARAM_RE = re.compile(r"@(?:Insert|Update|Delete)\b[\s\S]{0,160}?\(([^)\n]{1,180})\)")
_METHOD_CALL_ON_VAR_RE = re.compile(r"\b([a-z_][A-Za-z0-9_]*)\s*\.\s*([a-z_][A-Za-z0-9_]*)\s*\(")

_SKIP_TYPES = frozenset({
    "String", "Long", "Integer", "Int", "Boolean", "Double", "Float", "Unit", "Void",
    "List", "Set", "Map", "Collection", "Optional", "ResponseEntity", "Intent", "Bundle",
    "NavController", "NavHostController", "Context", "View", "LayoutInflater", "ViewGroup",
})


@dataclass(frozen=True)
class _Sym:
    nid: str
    kind: str
    name: str
    qname: str
    start: int
    end: int
    rel: str
    doc: str | None = None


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
    try:
        _, text = read_contained_text(root, clean, max_bytes=_MAX_FILE_BYTES)
        return text
    except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
        return None


def _line_of(text: str, offset: int) -> int:
    return text.count("\n", 0, max(0, offset)) + 1


def _find_matching_brace(text: str, open_pos: int, limit: int = 20000) -> int:
    depth = 0
    in_quote: str | None = None
    escaped = False
    end_limit = min(len(text), open_pos + limit)
    for i in range(open_pos, end_limit):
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
        if ch in ('"', "'"):
            in_quote = ch
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return i
    return -1


def _class_span(text: str, header_start: int, header_end: int) -> tuple[int, int]:
    """Ước lượng khoảng dòng `[line_start, line_end]` của khai báo class/interface."""
    ls = _line_of(text, header_start)
    max_lines = max(1, text.count("\n") + 1)
    cursor = header_end
    while cursor < len(text) and cursor < header_end + 300:
        ch = text[cursor]
        if ch == "{":
            close_b = _find_matching_brace(text, cursor)
            if close_b != -1:
                le = min(max_lines, _line_of(text, close_b))
                return max(1, ls), max(ls, le)
            break
        if ch in ("\n", ";") and "{" not in text[cursor : min(len(text), cursor + 80)]:
            # Kotlin class không có body `{}` (ví dụ `class DetailActivity : AppCompatActivity()`)
            return max(1, ls), max(1, ls)
        cursor += 1
    return max(1, ls), max(1, ls)


def _clamp(line: int, start: int | None, end: int | None) -> int:
    safe = max(1, line)
    if start is not None and end is not None:
        return min(max(safe, start), end)
    return safe


def _clear_previous_jvm_links(store: GraphStore) -> None:
    store.conn.execute(
        "DELETE FROM canh WHERE loai_con LIKE 'framework.jvm.%'"
        " OR loai_con LIKE 'framework.spring.%'"
        " OR loai_con LIKE 'framework.android.%'"
    )


class _JvmIndex:
    def __init__(self, store: GraphStore) -> None:
        self.file_ids: dict[str, str] = {}
        self.existing_ids: set[str] = set()
        self.node_spans: dict[str, tuple[int | None, int | None]] = {}
        self.syms_by_file: dict[str, list[_Sym]] = defaultdict(list)
        self.classes_by_name: dict[str, list[_Sym]] = defaultdict(list)
        self.methods_by_owner_and_name: dict[tuple[str, str], list[_Sym]] = defaultdict(list)
        self.screens_by_key: dict[tuple[str, str], str] = {}
        self.screens_by_name: dict[str, list[str]] = defaultdict(list)
        self.screens_by_route: dict[str, str] = {}
        self.screen_spans: dict[str, tuple[int, int]] = {}
        self.layout_files: dict[str, str] = {}  # stem (e.g. activity_main) -> rel_path

        rows = store.conn.execute(
            "SELECT n.id_nut, n.loai_nut, n.nhan, n.ten_day_du, n.dong_bat_dau, n.dong_ket_thuc,"
            "       n.tai_lieu, t.duong_dan_tuong_doi"
            " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
            " ORDER BY n.id_nut"
        ).fetchall()

        for r in rows:
            nid = str(r[0])
            kind = str(r[1])
            label = str(r[2])
            qname = str(r[3])
            s = int(r[4]) if r[4] is not None else None
            e = int(r[5]) if r[5] is not None else s
            doc = r[6]
            rel = str(r[7]) if r[7] is not None else ""
            self.existing_ids.add(nid)
            self.node_spans[nid] = (s, e)
            if not rel or "://" in rel or rel == "<external>":
                continue
            if kind == NodeKind.FILE.value:
                self.file_ids[rel] = nid
                if rel.endswith(".xml") and "/layout/" in rel:
                    stem = rel.rsplit("/", 1)[-1].removesuffix(".xml")
                    self.layout_files.setdefault(stem, rel)
                continue
            clean = label.removesuffix("()")
            ls = max(1, s or 1)
            le = max(ls, e or ls)
            sym = _Sym(nid=nid, kind=kind, name=clean, qname=qname, start=ls, end=le, rel=rel, doc=doc)
            self.syms_by_file[rel].append(sym)
            if kind == NodeKind.CLASS.value:
                self.classes_by_name[clean].append(sym)
            elif kind == NodeKind.METHOD.value and "." in qname:
                owner = qname.rsplit(".", 1)[0].rsplit(".", 1)[-1]
                self.methods_by_owner_and_name[(owner, clean)].append(sym)
            elif kind == NodeKind.SCREEN.value:
                self.screens_by_key[(rel, clean)] = nid
                self.screens_by_name[clean].append(nid)
                self.screen_spans[nid] = (ls, le)
                if doc and doc.lstrip().startswith("{"):
                    try:
                        meta = json.loads(doc)
                        rp = meta.get("route_path")
                        if isinstance(rp, str) and rp:
                            self.screens_by_route.setdefault(rp.lstrip("/"), nid)
                            self.screens_by_route.setdefault(rp, nid)
                    except ValueError:
                        pass

        for rel in self.syms_by_file:
            self.syms_by_file[rel].sort(key=lambda sym: (sym.end - sym.start, sym.start, sym.nid))

    def resolve_class(self, name: str, from_rel: str) -> _Sym | None:
        cands = self.classes_by_name.get(name, [])
        if not cands:
            return None
        same_file = [c for c in cands if c.rel == from_rel]
        if same_file:
            return same_file[0]
        if len(cands) == 1:
            return cands[0]
        parent = from_rel.rpartition("/")[0]
        same_dir = [c for c in cands if c.rel.rpartition("/")[0] == parent]
        if len(same_dir) == 1:
            return same_dir[0]
        return cands[0]

    def enclosing_symbol(self, rel: str, line: int, *, prefer_method: bool = True) -> _Sym | None:
        kinds = (
            (NodeKind.METHOD.value, NodeKind.FUNCTION.value, NodeKind.CLASS.value)
            if prefer_method
            else (NodeKind.CLASS.value, NodeKind.METHOD.value, NodeKind.FUNCTION.value)
        )
        for sym in self.syms_by_file.get(rel, ()):
            if sym.kind in kinds and sym.start <= line <= sym.end:
                return sym
        # Cho phép annotation/header ngay sát phía trên ký hiệu
        for sym in self.syms_by_file.get(rel, ()):
            if sym.kind in kinds and 0 <= sym.start - line <= 4:
                return sym
        return None


def _ensure_screen(
    idx: _JvmIndex,
    rel: str,
    name: str,
    line_start: int,
    line_end: int,
    framework: str,
    new_nodes: list[Node],
    edges: list[Edge],
    *,
    route_path: str | None = None,
) -> str | None:
    fid = idx.file_ids.get(rel)
    if fid is None:
        return None
    existing = idx.screens_by_key.get((rel, name))
    if existing is not None:
        return existing
    sid = node_id(rel, name, NodeKind.SCREEN)
    idx.screens_by_key[(rel, name)] = sid
    idx.screens_by_name[name].append(sid)
    idx.screen_spans[sid] = (line_start, line_end)
    idx.node_spans[sid] = (line_start, line_end)
    if route_path:
        idx.screens_by_route.setdefault(route_path.lstrip("/"), sid)
        idx.screens_by_route.setdefault(route_path, sid)
    if sid not in idx.existing_ids:
        idx.existing_ids.add(sid)
        meta: dict[str, str] = {"framework": framework, "screen": name}
        if route_path:
            meta["route_path"] = route_path
        new_nodes.append(
            Node(
                id=sid,
                kind=NodeKind.SCREEN,
                label=name[:255],
                qualified_name=name[:1024],
                file=rel,
                line_start=line_start,
                line_end=line_end,
                origin=Origin.RESOLVER,
                signature=route_path[:2000] if route_path else None,
                doc=json.dumps(meta, ensure_ascii=False, sort_keys=True),
                id_graphify=compute_id_graphify(rel, name, NodeKind.SCREEN),
            )
        )
        edges.append(Edge(source=fid, target=sid, type=EdgeType.DEFINES, origin=Origin.RESOLVER))
        backing = idx.resolve_class(name, rel)
        if backing is not None and backing.rel == rel and backing.nid != sid:
            edges.append(
                Edge(
                    source=sid,
                    target=backing.nid,
                    type=EdgeType.COMPOSES,
                    subtype="framework.android.backing",
                    confidence=Confidence.EXTRACTED,
                    confidence_score=0.95,
                    origin=Origin.RESOLVER,
                    line=line_start,
                )
            )
    return sid


def _anchor_android_source(
    idx: _JvmIndex,
    rel: str,
    line: int,
    screen_spans_in_file: list[tuple[str, int, int]],
) -> tuple[str | None, int]:
    for sid, ls, le in screen_spans_in_file:
        if ls <= line <= le:
            return sid, _clamp(line, ls, le)
    sym = idx.enclosing_symbol(rel, line, prefer_method=True)
    if sym is not None:
        return sym.nid, _clamp(line, sym.start, sym.end)
    fid = idx.file_ids.get(rel)
    return (fid, max(1, line)) if fid is not None else (None, max(1, line))


def _resolve_android_file(
    idx: _JvmIndex,
    rel: str,
    text: str,
    new_nodes: list[Node],
    edges: list[Edge],
    file_screen_spans: dict[str, list[tuple[str, int, int]]],
) -> None:
    spans: list[tuple[str, int, int]] = []
    for m in _ANDROID_SCREEN_RE.finditer(text):
        cls_name = m.group(1)
        ls, le = _class_span(text, m.start(), m.end())
        sid = _ensure_screen(idx, rel, cls_name, ls, le, "android", new_nodes, edges)
        if sid is not None:
            spans.append((sid, ls, le))

    for m in _COMPOSE_TYPED_ROUTE_RE.finditer(text):
        route_cls = m.group(1)
        ls = _line_of(text, m.start())
        close_b = _find_matching_brace(text, m.end() - 1, limit=3000)
        le = max(ls, _line_of(text, close_b)) if close_b != -1 else ls
        # Lấy tên @Composable screen được gọi bên trong nếu có
        inner = text[m.end() : close_b] if close_b != -1 else ""
        cm = re.search(r"\b([A-Z][A-Za-z0-9_]*)\s*\(", inner)
        screen_name = cm.group(1) if cm and cm.group(1) not in _SKIP_TYPES else route_cls
        backing = idx.resolve_class(screen_name, rel)
        t_rel = backing.rel if backing else rel
        t_ls = backing.start if backing else ls
        t_le = backing.end if backing else le
        sid = _ensure_screen(idx, t_rel, screen_name, t_ls, t_le, "compose", new_nodes, edges, route_path=route_cls)
        if sid is not None and t_rel == rel:
            spans.append((sid, t_ls, t_le))

    if spans:
        file_screen_spans[rel] = spans


def _resolve_android_links(
    idx: _JvmIndex,
    rel: str,
    text: str,
    file_screen_spans: dict[str, list[tuple[str, int, int]]],
    edges: list[Edge],
) -> None:
    local_spans = file_screen_spans.get(rel, [])

    # 1. Layout references (`R.layout.activity_main`)
    for m in _ANDROID_LAYOUT_RE.finditer(text):
        layout_stem = m.group(1)
        layout_rel = idx.layout_files.get(layout_stem)
        if not layout_rel:
            continue
        target_fid = idx.file_ids.get(layout_rel)
        if not target_fid:
            continue
        line = _line_of(text, m.start())
        src_id, ev_line = _anchor_android_source(idx, rel, line, local_spans)
        if src_id and src_id != target_fid:
            edges.append(
                Edge(
                    source=src_id,
                    target=target_fid,
                    type=EdgeType.REFERENCES,
                    subtype="framework.android.layout",
                    confidence=Confidence.EXTRACTED,
                    confidence_score=0.95,
                    origin=Origin.RESOLVER,
                    line=ev_line,
                )
            )

    # 2. Intent(this, TargetActivity::class.java)
    for m in _ANDROID_INTENT_RE.finditer(text):
        target_cls = m.group(1)
        target_sids = idx.screens_by_name.get(target_cls, [])
        if not target_sids:
            continue
        line = _line_of(text, m.start())
        src_id, ev_line = _anchor_android_source(idx, rel, line, local_spans)
        if src_id and src_id != target_sids[0]:
            edges.append(
                Edge(
                    source=src_id,
                    target=target_sids[0],
                    type=EdgeType.NAVIGATES_TO,
                    subtype="framework.android.intent",
                    confidence=Confidence.EXTRACTED,
                    confidence_score=0.95,
                    origin=Origin.RESOLVER,
                    line=ev_line,
                )
            )

    # 3. findNavController().navigate("route") / navigate(RouteObj(...))
    for m in _ANDROID_NAV_STR_RE.finditer(text):
        raw_route = m.group(2).strip()
        target_sid = idx.screens_by_route.get(raw_route.lstrip("/")) or idx.screens_by_route.get(raw_route)
        if not target_sid:
            continue
        line = _line_of(text, m.start())
        src_id, ev_line = _anchor_android_source(idx, rel, line, local_spans)
        if src_id and src_id != target_sid:
            edges.append(
                Edge(
                    source=src_id,
                    target=target_sid,
                    type=EdgeType.NAVIGATES_TO,
                    subtype="framework.android.nav_controller",
                    confidence=Confidence.EXTRACTED,
                    confidence_score=0.95,
                    origin=Origin.RESOLVER,
                    line=ev_line,
                )
            )

    for m in _ANDROID_NAV_TYPED_RE.finditer(text):
        route_cls = m.group(1)
        by_name = idx.screens_by_name.get(route_cls)
        target_sid = idx.screens_by_route.get(route_cls) or (by_name[0] if by_name else None)
        if not target_sid:
            continue
        line = _line_of(text, m.start())
        src_id, ev_line = _anchor_android_source(idx, rel, line, local_spans)
        if src_id and src_id != target_sid:
            edges.append(
                Edge(
                    source=src_id,
                    target=target_sid,
                    type=EdgeType.NAVIGATES_TO,
                    subtype="framework.android.compose_typed",
                    confidence=Confidence.EXTRACTED,
                    confidence_score=0.9,
                    origin=Origin.RESOLVER,
                    line=ev_line,
                )
            )

    # 4. FragmentTransaction .replace(id, TargetFragment()) / .add(id, TargetFragment())
    for m in _ANDROID_FRAG_TX_RE.finditer(text):
        frag_cls = m.group(1)
        target_sids = idx.screens_by_name.get(frag_cls, [])
        if not target_sids:
            continue
        line = _line_of(text, m.start())
        src_id, ev_line = _anchor_android_source(idx, rel, line, local_spans)
        if src_id and src_id != target_sids[0]:
            edges.append(
                Edge(
                    source=src_id,
                    target=target_sids[0],
                    type=EdgeType.NAVIGATES_TO,
                    subtype="framework.android.fragment_tx",
                    confidence=Confidence.EXTRACTED,
                    confidence_score=0.9,
                    origin=Origin.RESOLVER,
                    line=ev_line,
                )
            )


def _extract_class_deps(text: str, rel: str, idx: _JvmIndex) -> list[tuple[str, str, str, int, int, int]]:
    """Trả `[(cls_name, var_name, dep_type, dep_line, span_start, span_end)]` cho lớp trong tệp."""
    deps: list[tuple[str, str, str, int, int, int]] = []
    for cm in _SPRING_CLASS_RE.finditer(text):
        cls_name = cm.group(1)
        ls, le = _class_span(text, cm.start(), cm.end())
        # Vùng đầu class (constructor Kotlin + thân class)
        cls_start = cm.end()
        lines = text.splitlines()
        cls_block = "\n".join(lines[ls - 1 : le])

        # 1. Kotlin constructor `(private val orderService: OrderService)` hoặc body `val`/`var`
        for pm in _KT_PROP_DEP_RE.finditer(cls_block):
            var_name, dep_type = pm.group(1), pm.group(2)
            if dep_type not in _SKIP_TYPES and dep_type in idx.classes_by_name:
                dline = ls + _line_of(cls_block, pm.start()) - 1
                deps.append((cls_name, var_name, dep_type, dline, ls, le))

        # 2. Java fields `private final OrderService orderService;`
        for fm in _JAVA_FIELD_DEP_RE.finditer(cls_block):
            dep_type, var_name = fm.group(1), fm.group(2)
            if dep_type not in _SKIP_TYPES and dep_type in idx.classes_by_name:
                dline = ls + _line_of(cls_block, fm.start()) - 1
                deps.append((cls_name, var_name, dep_type, dline, ls, le))

        # 3. Java constructor params `public OrderController(OrderService orderService)`
        ctor_m = re.search(rf"\b{re.escape(cls_name)}\s*\(([^)]+)\)", cls_block)
        if ctor_m:
            for pm in _JAVA_PARAM_DEP_RE.finditer(ctor_m.group(1)):
                dep_type, var_name = pm.group(1), pm.group(2)
                if dep_type not in _SKIP_TYPES and dep_type in idx.classes_by_name:
                    dline = ls + _line_of(cls_block, ctor_m.start()) - 1
                    deps.append((cls_name, var_name, dep_type, dline, ls, le))
        del cls_start
    return deps


def _resolve_spring_repos_and_daos(idx: _JvmIndex, rel: str, text: str, edges: list[Edge]) -> None:
    for rm in _SPRING_REPO_RE.finditer(text):
        repo_cls, entity_cls = rm.group(1), rm.group(2)
        repo_sym = idx.resolve_class(repo_cls, rel)
        ent_sym = idx.resolve_class(entity_cls, rel)
        if repo_sym and ent_sym and repo_sym.nid != ent_sym.nid:
            line = _line_of(text, rm.start())
            edges.append(
                Edge(
                    source=repo_sym.nid,
                    target=ent_sym.nid,
                    type=EdgeType.USES_TYPE,
                    subtype="framework.spring.repository",
                    confidence=Confidence.EXTRACTED,
                    confidence_score=0.95,
                    origin=Origin.RESOLVER,
                    line=_clamp(line, repo_sym.start, repo_sym.end),
                )
            )

    if "@Dao" not in text:
        return
    dao_cls_m = _SPRING_CLASS_RE.search(text)
    dao_sym = idx.resolve_class(dao_cls_m.group(1), rel) if dao_cls_m else None
    if dao_sym is None:
        return
    for dm in _ROOM_DAO_PARAM_RE.finditer(text):
        for tok in re.findall(r"\b([A-Z][A-Za-z0-9_]*)\b", dm.group(1)):
            if tok in _SKIP_TYPES:
                continue
            ent_sym = idx.resolve_class(tok, rel)
            if ent_sym is not None and ent_sym.nid != dao_sym.nid:
                line = _line_of(text, dm.start())
                edges.append(
                    Edge(
                        source=dao_sym.nid,
                        target=ent_sym.nid,
                        type=EdgeType.USES_TYPE,
                        subtype="framework.android.dao",
                        confidence=Confidence.EXTRACTED,
                        confidence_score=0.95,
                        origin=Origin.RESOLVER,
                        line=_clamp(line, dao_sym.start, dao_sym.end),
                    )
                )
                break


def _resolve_di_calls(
    idx: _JvmIndex,
    rel: str,
    fid: str,
    text: str,
    var_types_by_class: dict[str, dict[str, str]],
    edges: list[Edge],
) -> None:
    for lineno, line_text in enumerate(text.splitlines(), 1):
        stripped = line_text.strip()
        if not stripped or stripped.startswith(("//", "/*", "*")):
            continue
        for cm in _METHOD_CALL_ON_VAR_RE.finditer(line_text):
            var_name, meth_name = cm.group(1), cm.group(2)
            enc = idx.enclosing_symbol(rel, lineno, prefer_method=True)
            dep_type: str | None = None
            if enc is not None:
                owner_name = enc.qname.split(".", 1)[0]
                dep_type = var_types_by_class.get(owner_name, {}).get(var_name)
            if dep_type is None:
                cands = {vt[var_name] for vt in var_types_by_class.values() if var_name in vt}
                if len(cands) == 1:
                    dep_type = next(iter(cands))
            target_methods = idx.methods_by_owner_and_name.get((dep_type, meth_name), []) if dep_type else []
            if not target_methods:
                continue
            target_m = target_methods[0]
            src_id = enc.nid if enc is not None else fid
            ev_line = _clamp(lineno, enc.start, enc.end) if enc is not None else lineno
            if src_id != target_m.nid:
                edges.append(
                    Edge(
                        source=src_id,
                        target=target_m.nid,
                        type=EdgeType.CALLS,
                        subtype="framework.jvm.di_call",
                        confidence=Confidence.INFERRED,
                        confidence_score=0.85,
                        origin=Origin.RESOLVER,
                        line=ev_line,
                    )
                )


def _resolve_spring_and_dao_links(
    idx: _JvmIndex,
    rel: str,
    text: str,
    edges: list[Edge],
) -> None:
    fid = idx.file_ids.get(rel)
    if fid is None:
        return
    _resolve_spring_repos_and_daos(idx, rel, text, edges)
    deps = _extract_class_deps(text, rel, idx)
    if not deps:
        return

    is_spring_file = bool(_SPRING_STEREOTYPE_RE.search(text))
    var_types_by_class: dict[str, dict[str, str]] = defaultdict(dict)
    for cls_name, var_name, dep_type, dline, _ls, _le in deps:
        var_types_by_class[cls_name][var_name] = dep_type
        cls_sym = idx.resolve_class(cls_name, rel)
        dep_sym = idx.resolve_class(dep_type, rel)
        src_id = cls_sym.nid if cls_sym is not None else fid
        s_start, s_end = (cls_sym.start, cls_sym.end) if cls_sym is not None else (None, None)
        if dep_sym is not None and src_id != dep_sym.nid:
            edges.append(
                Edge(
                    source=src_id,
                    target=dep_sym.nid,
                    type=EdgeType.REFERENCES,
                    subtype="framework.spring.di" if is_spring_file else "framework.jvm.di",
                    confidence=Confidence.EXTRACTED if is_spring_file else Confidence.INFERRED,
                    confidence_score=0.9 if is_spring_file else 0.85,
                    origin=Origin.RESOLVER,
                    line=_clamp(dline, s_start, s_end),
                )
            )

    _resolve_di_calls(idx, rel, fid, text, var_types_by_class, edges)


def _select_jvm_files(
    store: GraphStore,
    files_by_lang: Mapping[str, Iterable[str]] | Iterable[str] | None,
) -> list[tuple[str, str]]:
    tep_rows = [
        (str(r[0]), str(r[1]))
        for r in store.conn.execute(
            "SELECT duong_dan_tuong_doi, ngon_ngu FROM tep WHERE la_kiem_thu = 0 ORDER BY duong_dan_tuong_doi"
        )
        if str(r[1]) in _JVM_LANGS
        and "://" not in str(r[0])
        and str(r[0]) != "<external>"
        and not is_test_path(str(r[0]))
    ]
    if isinstance(files_by_lang, Mapping):
        allow = {
            norm
            for lang, paths in files_by_lang.items()
            if lang in _JVM_LANGS
            for p in paths
            if (norm := _normalize_rel(str(p)))
        }
        return [(rel, lang) for rel, lang in tep_rows if rel in allow]
    if files_by_lang is not None:
        allow_set = {_normalize_rel(str(p)) for p in files_by_lang}
        return [(rel, lang) for rel, lang in tep_rows if rel in allow_set]
    return tep_rows


def _emit_deduped_jvm_edges(store: GraphStore, idx: _JvmIndex, edges: list[Edge]) -> int:
    deduped: list[Edge] = []
    seen_keys: set[tuple[str, str, str, int | None, int | None]] = set()
    for e in edges:
        if e.source == e.target:
            continue
        s_span = idx.node_spans.get(e.source)
        ev_line = _clamp(e.line, s_span[0], s_span[1]) if (e.line is not None and s_span is not None) else e.line
        fixed = (
            Edge(
                source=e.source,
                target=e.target,
                type=e.type,
                subtype=e.subtype,
                confidence=e.confidence,
                confidence_score=e.confidence_score,
                origin=e.origin,
                line=ev_line,
                col=e.col,
            )
            if ev_line != e.line
            else e
        )
        key = (fixed.source, fixed.target, fixed.type.value, fixed.line, fixed.col)
        if key not in seen_keys:
            seen_keys.add(key)
            deduped.append(fixed)
    return store.add_edges(deduped) if deduped else 0


def resolve_jvm_patterns(
    store: GraphStore,
    root: Path,
    files_by_lang: Mapping[str, Iterable[str]] | Iterable[str] | None = None,
) -> int:
    """Quét tệp Java/Kotlin trong `store` để tạo màn hình Android, điều hướng, Spring DI và DAO/Repo links."""
    _clear_previous_jvm_links(store)
    root_resolved = Path(root).resolve()
    files = _select_jvm_files(store, files_by_lang)
    if not files:
        return 0

    texts = {rel: txt for rel, _lang in files if (txt := _read_text_safe(root_resolved, rel))}
    if not texts:
        return 0

    idx = _JvmIndex(store)
    new_nodes: list[Node] = []
    edges: list[Edge] = []
    file_screen_spans: dict[str, list[tuple[str, int, int]]] = {}

    for rel, txt in texts.items():
        _resolve_android_file(idx, rel, txt, new_nodes, edges, file_screen_spans)

    for rel, txt in texts.items():
        _resolve_android_links(idx, rel, txt, file_screen_spans, edges)
        _resolve_spring_and_dao_links(idx, rel, txt, edges)

    if new_nodes:
        store.add_nodes(new_nodes)
    return _emit_deduped_jvm_edges(store, idx, edges) if edges else 0
