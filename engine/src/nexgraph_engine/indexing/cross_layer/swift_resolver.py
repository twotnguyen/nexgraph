"""Bộ phân giải xuyên tầng cho Swift (M5d, 0 USD, tất định):

1. SwiftUI (`NavigationStack`, `NavigationLink`, `.navigationDestination`, `.sheet`, `.fullScreenCover`, `.popover`)
   -> `NodeKind.SCREEN`, `NodeKind.WIDGET`, `NAVIGATES_TO`, `COMPOSES`.
2. UIKit (`UIViewController` subclasses, `performSegue(withIdentifier:)`, `pushViewController`, `present`)
   -> `NodeKind.SCREEN`, `NAVIGATES_TO`, `COMPOSES`.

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
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.indexing.graphify_ids import compute_id_graphify
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, Node

_SWIFT_LANGS = frozenset({"swift"})
_MAX_FILE_BYTES = 2 * 1024 * 1024

# --- SwiftUI ---
_SWIFTUI_VIEW_RE = re.compile(
    r"\b(?:public\s+|internal\s+|private\s+|fileprivate\s+)?struct\s+([A-Z][A-Za-z0-9_]*)\s*:\s*[^{;]*\bView\b[^{;]*\{"
)
_SWIFTUI_NAV_LINK_TRAILING_RE = re.compile(r"\bNavigationLink\b[^{;\n]*\{")
_SWIFTUI_NAV_LINK_DEST_RE = re.compile(
    r"\bNavigationLink\s*\([^)]*\bdestination\s*:\s*([A-Z][A-Za-z0-9_]*)\s*\("
)
_SWIFTUI_DEST_MOD_RE = re.compile(
    r"\.\s*(navigationDestination|sheet|fullScreenCover|popover)\s*\([^{]*\)\s*\{"
)
_SWIFTUI_VIEW_CALL_RE = re.compile(r"\b([A-Z][A-Za-z0-9_]*)\s*\(")
_SWIFTUI_SKIP_VIEWS = frozenset({
    "NavigationStack", "NavigationView", "NavigationSplitView", "NavigationLink",
    "VStack", "HStack", "ZStack", "LazyVStack", "LazyHStack", "LazyVGrid", "LazyHGrid",
    "List", "Form", "Section", "Group", "ScrollView", "TabView", "GeometryReader",
    "Text", "Image", "Button", "Label", "Spacer", "Divider", "EmptyView", "Color",
    "ForEach", "Alert", "Sheet", "View", "AnyView", "ProgressView", "Toggle", "Picker",
    "TextField", "SecureField", "AsyncImage", "Menu", "ToolbarItem",
    "String", "Int", "Double", "Float", "Bool", "Date", "UUID", "URL", "Data",
})

# --- UIKit ---
_UIKIT_VC_BASES = (
    "UIViewController",
    "UITableViewController",
    "UICollectionViewController",
    "UITabBarController",
    "UINavigationController",
    "UIPageViewController",
    "UISplitViewController",
    "UIHostingController",
)
_UIKIT_CLASS_RE = re.compile(
    r"\b(?:public\s+|internal\s+|private\s+|fileprivate\s+|open\s+|final\s+)*"
    r"class\s+([A-Z][A-Za-z0-9_]*)\s*:\s*[^{;]*\b(" + "|".join(_UIKIT_VC_BASES) + r")\b[^{;]*\{"
)
_UIKIT_PERFORM_SEGUE_RE = re.compile(
    r'\bperformSegue\s*\(\s*withIdentifier\s*:\s*"([^"\n]+)"'
)
_UIKIT_PUSH_VC_RE = re.compile(
    r"\bpushViewController\s*\(\s*([^\s,)\n]+(?:\s*\([^)\n]*\))?)"
)
_UIKIT_PRESENT_VC_RE = re.compile(
    r"\bpresent\s*\(\s*([^\s,)\n]+(?:\s*\([^)\n]*\))?)\s*,\s*animated\s*:"
)
_UIKIT_PREPARE_SEGUE_RE = re.compile(
    r'\boverride\s+func\s+prepare\s*\(\s*for\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*UIStoryboardSegue'
)
_UIKIT_SEGUE_ID_CHECK_RE = re.compile(
    r'(?:\.identifier\s*==\s*|case\s+)"([^"\n]+)"'
)
_UIKIT_DEST_CAST_RE = re.compile(
    r"\.destination\s+as[?!]\s+([A-Z][A-Za-z0-9_]*)"
)
_UIKIT_VAR_CTOR_RE = re.compile(
    r"\b(?:let|var)\s+([a-z_][A-Za-z0-9_]*)\s*(?::\s*([A-Z][A-Za-z0-9_]*))?\s*=\s*([A-Z][A-Za-z0-9_]*)\s*\("
)
_UIKIT_VAR_CAST_RE = re.compile(
    r"\b(?:let|var)\s+([a-z_][A-Za-z0-9_]*)\s*=\s*[^\n]*?\bas[?!]\s+([A-Z][A-Za-z0-9_]*)"
)
_UIKIT_SKIP_VCS = frozenset({"UIAlertController", "UIActivityViewController", "UINavigationController"})


@dataclass(frozen=True)
class _Sym:
    nid: str
    kind: str
    name: str
    start: int
    end: int
    rel: str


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


def _clamp(line: int, start: int | None, end: int | None) -> int:
    safe = max(1, line)
    if start is not None and end is not None:
        return min(max(safe, start), end)
    return safe


def _balanced_block(text: str, open_idx: int, limit: int = 12000) -> tuple[str, int] | None:
    depth = 0
    in_dq = False
    escaped = False
    end_limit = min(len(text), open_idx + limit)
    for i in range(open_idx, end_limit):
        ch = text[i]
        if in_dq:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_dq = False
            continue
        if ch == '"':
            in_dq = True
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return text[open_idx + 1 : i], i
    return None


def _clear_previous_swift_links(store: GraphStore) -> None:
    store.conn.execute(
        "DELETE FROM canh WHERE loai_con LIKE 'framework.swift.%'"
        " OR loai_con LIKE 'framework.swiftui.%'"
        " OR loai_con LIKE 'framework.uikit.%'"
    )


class _SwiftIndex:
    def __init__(self, store: GraphStore) -> None:
        self.file_ids: dict[str, str] = {}
        self.existing_ids: set[str] = set()
        self.node_spans: dict[str, tuple[int | None, int | None]] = {}
        self.syms_by_file: dict[str, list[_Sym]] = defaultdict(list)
        self.types_by_name: dict[str, list[_Sym]] = defaultdict(list)
        self.screens_by_key: dict[tuple[str, str], str] = {}
        self.screens_by_name: dict[str, list[str]] = defaultdict(list)
        self.widgets_by_key: dict[tuple[str, str], str] = {}
        self.existing_edge_keys: set[tuple[str, str, str, int | None]] = set()

        rows = store.conn.execute(
            "SELECT n.id_nut, n.loai_nut, n.nhan, n.dong_bat_dau, n.dong_ket_thuc, t.duong_dan_tuong_doi"
            " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
            " ORDER BY n.id_nut"
        ).fetchall()
        for r in rows:
            nid, kind, label = str(r[0]), str(r[1]), str(r[2])
            s = int(r[3]) if r[3] is not None else None
            e = int(r[4]) if r[4] is not None else s
            rel = str(r[5]) if r[5] is not None else ""
            self.existing_ids.add(nid)
            self.node_spans[nid] = (s, e)
            if not rel or "://" in rel or rel == "<external>":
                continue
            if kind == NodeKind.FILE.value:
                self.file_ids[rel] = nid
                continue
            clean = label.removesuffix("()")
            ls = max(1, s or 1)
            le = max(ls, e or ls)
            sym = _Sym(nid=nid, kind=kind, name=clean, start=ls, end=le, rel=rel)
            self.syms_by_file[rel].append(sym)
            if kind in (NodeKind.CLASS.value, NodeKind.TYPE.value, NodeKind.WIDGET.value, NodeKind.SCREEN.value):
                self.types_by_name[clean].append(sym)
            if kind == NodeKind.SCREEN.value:
                self.screens_by_key[(rel, clean)] = nid
                self.screens_by_name[clean].append(nid)
            elif kind == NodeKind.WIDGET.value:
                self.widgets_by_key[(rel, clean)] = nid

        for rel in self.syms_by_file:
            self.syms_by_file[rel].sort(key=lambda sym: (sym.end - sym.start, sym.start, sym.nid))

        edge_rows = store.conn.execute(
            "SELECT ns.id_nut, nd.id_nut, c.loai_canh, c.dong_bang_chung"
            " FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " WHERE c.loai_canh IN ('NAVIGATES_TO', 'COMPOSES')"
        ).fetchall()
        for er in edge_rows:
            self.existing_edge_keys.add(
                (str(er[0]), str(er[1]), str(er[2]), int(er[3]) if er[3] is not None else None)
            )

    def resolve_type(self, name: str, from_rel: str) -> _Sym | None:
        cands = [
            c
            for c in self.types_by_name.get(name, ())
            if c.kind in (NodeKind.CLASS.value, NodeKind.TYPE.value)
        ]
        if not cands:
            return None
        same_file = [c for c in cands if c.rel == from_rel]
        if same_file:
            return same_file[0]
        if len(cands) == 1:
            return cands[0]
        parent = from_rel.rpartition("/")[0]
        same_dir = [c for c in cands if c.rel.rpartition("/")[0] == parent]
        return same_dir[0] if len(same_dir) == 1 else cands[0]


def _ensure_screen(
    idx: _SwiftIndex,
    rel: str,
    name: str,
    line_start: int,
    line_end: int,
    max_line: int,
    framework: str,
    new_nodes: list[Node],
    edges: list[Edge],
) -> str | None:
    fid = idx.file_ids.get(rel)
    if fid is None:
        return None
    ls = max(1, min(line_start, max_line))
    le = max(ls, min(line_end, max_line))
    existing = idx.screens_by_key.get((rel, name))
    if existing is not None:
        return existing
    sid = node_id(rel, name, NodeKind.SCREEN)
    idx.screens_by_key[(rel, name)] = sid
    idx.screens_by_name[name].append(sid)
    idx.node_spans[sid] = (ls, le)
    if sid not in idx.existing_ids:
        idx.existing_ids.add(sid)
        meta = {"framework": framework, "screen": name}
        new_nodes.append(
            Node(
                id=sid,
                kind=NodeKind.SCREEN,
                label=name[:255],
                qualified_name=name[:1024],
                file=rel,
                line_start=ls,
                line_end=le,
                origin=Origin.RESOLVER,
                doc=json.dumps(meta, ensure_ascii=False, sort_keys=True),
                id_graphify=compute_id_graphify(rel, name, NodeKind.SCREEN),
            )
        )
        edges.append(Edge(source=fid, target=sid, type=EdgeType.DEFINES, origin=Origin.RESOLVER))
        backing = idx.resolve_type(name, rel)
        if backing is not None and backing.rel == rel and backing.nid != sid:
            edges.append(
                Edge(
                    source=sid,
                    target=backing.nid,
                    type=EdgeType.COMPOSES,
                    subtype=f"framework.{framework}.backing",
                    confidence=Confidence.EXTRACTED,
                    confidence_score=0.95,
                    origin=Origin.RESOLVER,
                    line=ls,
                )
            )
    return sid


def _ensure_widget(
    idx: _SwiftIndex,
    rel: str,
    name: str,
    line_start: int,
    line_end: int,
    max_line: int,
    new_nodes: list[Node],
    edges: list[Edge],
) -> str | None:
    fid = idx.file_ids.get(rel)
    if fid is None:
        return None
    existing = idx.widgets_by_key.get((rel, name))
    if existing is not None:
        return existing
    ls = max(1, min(line_start, max_line))
    le = max(ls, min(line_end, max_line))
    wid = node_id(rel, name, NodeKind.WIDGET)
    idx.widgets_by_key[(rel, name)] = wid
    idx.node_spans[wid] = (ls, le)
    if wid not in idx.existing_ids:
        idx.existing_ids.add(wid)
        meta = {"framework": "swiftui", "widget": name}
        new_nodes.append(
            Node(
                id=wid,
                kind=NodeKind.WIDGET,
                label=name[:255],
                qualified_name=name[:1024],
                file=rel,
                line_start=ls,
                line_end=le,
                origin=Origin.RESOLVER,
                doc=json.dumps(meta, ensure_ascii=False, sort_keys=True),
                id_graphify=compute_id_graphify(rel, name, NodeKind.WIDGET),
            )
        )
        edges.append(Edge(source=fid, target=wid, type=EdgeType.DEFINES, origin=Origin.RESOLVER))
    return wid


def _collect_swiftui_nav_targets(vname: str, ls: int, body: str) -> list[tuple[str, int, str]]:
    targets: list[tuple[str, int, str]] = []
    for nm in _SWIFTUI_NAV_LINK_TRAILING_RE.finditer(body):
        blk = _balanced_block(body, nm.end() - 1, limit=2000)
        if blk is None:
            continue
        for cm in _SWIFTUI_VIEW_CALL_RE.finditer(blk[0]):
            cand = cm.group(1)
            if cand not in _SWIFTUI_SKIP_VIEWS and cand != vname:
                targets.append((cand, ls + _line_of(body, nm.start()) - 1, "framework.swiftui.navigation_link"))
                break
    for nm in _SWIFTUI_NAV_LINK_DEST_RE.finditer(body):
        cand = nm.group(1)
        if cand not in _SWIFTUI_SKIP_VIEWS and cand != vname:
            targets.append((cand, ls + _line_of(body, nm.start()) - 1, "framework.swiftui.navigation_link"))
    for nm in _SWIFTUI_DEST_MOD_RE.finditer(body):
        mod_name = nm.group(1)
        subtype = (
            "framework.swiftui.navigation_destination"
            if mod_name == "navigationDestination"
            else ("framework.swiftui.sheet" if mod_name in ("sheet", "popover") else "framework.swiftui.cover")
        )
        blk = _balanced_block(body, nm.end() - 1, limit=2000)
        if blk is None:
            continue
        for cm in _SWIFTUI_VIEW_CALL_RE.finditer(blk[0]):
            cand = cm.group(1)
            if cand not in _SWIFTUI_SKIP_VIEWS and cand != vname:
                targets.append((cand, ls + _line_of(body, nm.start()) - 1, subtype))
                break
    return targets


def _extract_swiftui_screens_and_widgets(
    idx: _SwiftIndex,
    texts: dict[str, str],
    line_counts: dict[str, int],
    new_nodes: list[Node],
    edges: list[Edge],
) -> tuple[dict[str, tuple[str, int, int, str]], dict[tuple[str, str], str]]:
    """Thu thập `View` structs, đảm bảo nút SCREEN/WIDGET và trả `(swiftui_views_by_name, view_spans)`."""
    views_by_name: dict[str, tuple[str, int, int, str]] = {}
    view_spans_by_file: dict[str, list[tuple[str, int, int, str]]] = defaultdict(list)

    for rel, text in sorted(texts.items()):
        max_line = line_counts[rel]
        for m in _SWIFTUI_VIEW_RE.finditer(text):
            vname = m.group(1)
            blk = _balanced_block(text, m.end() - 1, limit=12000)
            ls = _line_of(text, m.start())
            le = _line_of(text, blk[1]) if blk is not None else ls
            ls = max(1, min(ls, max_line))
            le = max(ls, min(le, max_line))
            body = blk[0] if blk is not None else ""
            view_spans_by_file[rel].append((vname, ls, le, body))
            views_by_name.setdefault(vname, (rel, ls, le, body))

    # Đảm bảo các màn hình SwiftUI (navigation container / destination / sheet) có nút SCREEN
    nav_records: list[tuple[str, str, int, int, list[tuple[str, int, str]], str]] = []
    dest_names: set[str] = set()
    for rel, spans in sorted(view_spans_by_file.items()):
        for vname, ls, le, body in spans:
            navs = _collect_swiftui_nav_targets(vname, ls, body)
            for tgt_name, _, _ in navs:
                dest_names.add(tgt_name)
            is_screen = (
                bool(navs)
                or any(k in body for k in ("NavigationStack", "NavigationView", "NavigationSplitView", "TabView"))
                or vname.endswith("Screen")
            )
            nav_records.append((rel, vname, ls, le, navs, body))
            if is_screen:
                _ensure_screen(idx, rel, vname, ls, le, line_counts[rel], "swiftui", new_nodes, edges)

    for tgt_name in sorted(dest_names):
        if tgt_name in views_by_name:
            t_rel, tls, tle, _ = views_by_name[tgt_name]
            _ensure_screen(idx, t_rel, tgt_name, tls, tle, line_counts[t_rel], "swiftui", new_nodes, edges)

    # Emit NAVIGATES_TO & COMPOSES
    for rel, vname, ls, le, navs, body in nav_records:
        src_sid = idx.screens_by_key.get((rel, vname))
        nav_target_names = {t[0] for t in navs}
        if src_sid:
            for tgt_name, line, subtype in navs:
                tgt_cands = idx.screens_by_name.get(tgt_name, [])
                if not tgt_cands:
                    tgt_sid = _ensure_screen(idx, rel, tgt_name, line, line, line_counts[rel], "swiftui", new_nodes, edges)
                else:
                    tgt_sid = tgt_cands[0]
                if tgt_sid and tgt_sid != src_sid:
                    edges.append(
                        Edge(
                            source=src_sid,
                            target=tgt_sid,
                            type=EdgeType.NAVIGATES_TO,
                            subtype=subtype,
                            confidence=Confidence.EXTRACTED,
                            confidence_score=0.95,
                            origin=Origin.RESOLVER,
                            line=_clamp(line, ls, le),
                        )
                    )

        src_id = src_sid or idx.widgets_by_key.get((rel, vname))
        if not src_id:
            continue
        for cm in _SWIFTUI_VIEW_CALL_RE.finditer(body):
            cand = cm.group(1)
            if cand == vname or cand in _SWIFTUI_SKIP_VIEWS or cand in nav_target_names:
                continue
            if cand not in views_by_name:
                continue
            w_rel, wls, wle, _ = views_by_name[cand]
            wid = idx.screens_by_key.get((w_rel, cand)) or _ensure_widget(
                idx, w_rel, cand, wls, wle, line_counts[w_rel], new_nodes, edges
            )
            if wid and wid != src_id:
                call_line = ls + _line_of(body, cm.start()) - 1
                edges.append(
                    Edge(
                        source=src_id,
                        target=wid,
                        type=EdgeType.COMPOSES,
                        subtype="framework.swiftui.composes",
                        confidence=Confidence.EXTRACTED,
                        confidence_score=0.9,
                        origin=Origin.RESOLVER,
                        line=_clamp(call_line, ls, le),
                    )
                )

    return views_by_name, dict(idx.screens_by_key)


def _extract_prepare_segue_map(body: str) -> dict[str, str]:
    mapping: dict[str, str] = {}
    for pm in _UIKIT_PREPARE_SEGUE_RE.finditer(body):
        open_b = body.find("{", pm.end())
        if open_b == -1:
            continue
        blk = _balanced_block(body, open_b, limit=4000)
        if blk is None:
            continue
        pbody = blk[0]
        # Ghép từng kiểm tra `.identifier == "..."` hoặc `case "...":` với cast `.destination as? TargetVC` gần nhất sau đó
        id_matches = list(_UIKIT_SEGUE_ID_CHECK_RE.finditer(pbody))
        for i, im in enumerate(id_matches):
            seg_id = im.group(1)
            next_start = id_matches[i + 1].start() if i + 1 < len(id_matches) else len(pbody)
            segment = pbody[im.end() : next_start]
            dm = _UIKIT_DEST_CAST_RE.search(segment)
            if dm:
                mapping[seg_id] = dm.group(1)
    return mapping


def _resolve_vc_expr(expr: str, var_types: dict[str, str]) -> str | None:
    raw = expr.strip()
    m_ctor = re.match(r"([A-Z][A-Za-z0-9_]*)\s*\(", raw)
    if m_ctor:
        return m_ctor.group(1)
    m_ident = re.match(r"([a-z_][A-Za-z0-9_]*)$", raw)
    if m_ident:
        return var_types.get(m_ident.group(1))
    return None


def _resolve_uikit_target_screen(
    idx: _SwiftIndex,
    rel: str,
    target_name: str,
    line: int,
    line_counts: dict[str, int],
    new_nodes: list[Node],
    edges: list[Edge],
) -> str | None:
    cands = idx.screens_by_name.get(target_name, [])
    if cands:
        return cands[0]
    sym = idx.resolve_type(target_name, rel)
    if sym is not None:
        return _ensure_screen(
            idx, sym.rel, target_name, sym.start, sym.end, line_counts.get(sym.rel, sym.end), "uikit", new_nodes, edges
        )
    return _ensure_screen(idx, rel, target_name, line, line, line_counts[rel], "uikit", new_nodes, edges)


def _emit_uikit_vc_navs(
    idx: _SwiftIndex,
    rel: str,
    ls: int,
    le: int,
    body: str,
    src_sid: str,
    global_segues: dict[str, str],
    line_counts: dict[str, int],
    new_nodes: list[Node],
    edges: list[Edge],
) -> None:
    var_types: dict[str, str] = {}
    for vm in _UIKIT_VAR_CTOR_RE.finditer(body):
        var_types[vm.group(1)] = vm.group(2) or vm.group(3)
    for vm in _UIKIT_VAR_CAST_RE.finditer(body):
        var_types[vm.group(1)] = vm.group(2)
    segue_map = _extract_prepare_segue_map(body)

    for sm in _UIKIT_PERFORM_SEGUE_RE.finditer(body):
        seg_id = sm.group(1)
        line = _clamp(ls + _line_of(body, sm.start()) - 1, ls, le)
        target_vc = segue_map.get(seg_id) or global_segues.get(seg_id)
        if not target_vc:
            stem = re.sub(r"^(?:Show|Present|Open|GoTo)", "", seg_id)
            if stem:
                target_vc = next(
                    (c for c in (stem, f"{stem}ViewController", f"{stem}VC") if c in idx.screens_by_name),
                    None,
                )
        if not target_vc:
            continue
        tgt_sid = _resolve_uikit_target_screen(idx, rel, target_vc, line, line_counts, new_nodes, edges)
        if tgt_sid and tgt_sid != src_sid:
            edges.append(
                Edge(
                    source=src_sid,
                    target=tgt_sid,
                    type=EdgeType.NAVIGATES_TO,
                    subtype="framework.uikit.segue",
                    confidence=Confidence.EXTRACTED,
                    confidence_score=0.95,
                    origin=Origin.RESOLVER,
                    line=line,
                )
            )

    for pat, subtype in (
        (_UIKIT_PUSH_VC_RE, "framework.uikit.push"),
        (_UIKIT_PRESENT_VC_RE, "framework.uikit.present"),
    ):
        for nm in pat.finditer(body):
            target_vc = _resolve_vc_expr(nm.group(1), var_types)
            if not target_vc or target_vc in _UIKIT_SKIP_VCS:
                continue
            line = _clamp(ls + _line_of(body, nm.start()) - 1, ls, le)
            tgt_sid = _resolve_uikit_target_screen(idx, rel, target_vc, line, line_counts, new_nodes, edges)
            if tgt_sid and tgt_sid != src_sid:
                edges.append(
                    Edge(
                        source=src_sid,
                        target=tgt_sid,
                        type=EdgeType.NAVIGATES_TO,
                        subtype=subtype,
                        confidence=Confidence.EXTRACTED,
                        confidence_score=0.95,
                        origin=Origin.RESOLVER,
                        line=line,
                    )
                )


def _extract_uikit_screens(
    idx: _SwiftIndex,
    texts: dict[str, str],
    line_counts: dict[str, int],
    new_nodes: list[Node],
    edges: list[Edge],
) -> None:
    vc_entries: list[tuple[str, int, int, str, str]] = []
    global_segues: dict[str, str] = {}

    for rel, text in sorted(texts.items()):
        max_line = line_counts[rel]
        for m in _UIKIT_CLASS_RE.finditer(text):
            vc_name = m.group(1)
            blk = _balanced_block(text, m.end() - 1, limit=20000)
            ls = _line_of(text, m.start())
            le = _line_of(text, blk[1]) if blk is not None else ls
            ls = max(1, min(ls, max_line))
            le = max(ls, min(le, max_line))
            body = blk[0] if blk is not None else ""
            sid = _ensure_screen(idx, rel, vc_name, ls, le, max_line, "uikit", new_nodes, edges)
            if sid is None:
                continue
            global_segues.update(_extract_prepare_segue_map(body))
            vc_entries.append((rel, ls, le, body, sid))

    for rel, ls, le, body, src_sid in vc_entries:
        if body:
            _emit_uikit_vc_navs(idx, rel, ls, le, body, src_sid, global_segues, line_counts, new_nodes, edges)


def _select_swift_files(
    store: GraphStore,
    files_by_lang: Mapping[str, Iterable[str]] | Iterable[str] | None,
) -> list[tuple[str, str]]:
    tep_rows = [
        (str(r[0]), str(r[1]))
        for r in store.conn.execute("SELECT duong_dan_tuong_doi, ngon_ngu FROM tep ORDER BY duong_dan_tuong_doi")
        if str(r[1]) in _SWIFT_LANGS and "://" not in str(r[0]) and str(r[0]) != "<external>"
    ]
    if isinstance(files_by_lang, Mapping):
        allow = {
            norm
            for lang, paths in files_by_lang.items()
            if lang in _SWIFT_LANGS
            for p in paths
            if (norm := _normalize_rel(str(p)))
        }
        return [(rel, lang) for rel, lang in tep_rows if rel in allow]
    if files_by_lang is not None:
        allow_set = {_normalize_rel(str(p)) for p in files_by_lang}
        return [(rel, lang) for rel, lang in tep_rows if rel in allow_set]
    return tep_rows


def _emit_deduped_swift_edges(store: GraphStore, idx: _SwiftIndex, edges: list[Edge]) -> int:
    deduped: list[Edge] = []
    seen_keys: set[tuple[str, str, str, int | None, int | None]] = set()
    for e in edges:
        if e.source == e.target:
            continue
        s_span = idx.node_spans.get(e.source)
        ev_line = _clamp(e.line, s_span[0], s_span[1]) if (e.line is not None and s_span is not None) else e.line
        if (e.source, e.target, e.type.value, ev_line) in idx.existing_edge_keys:
            continue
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


def resolve_swift_patterns(
    store: GraphStore,
    root: Path,
    files_by_lang: Mapping[str, Iterable[str]] | Iterable[str] | None = None,
) -> int:
    """Quét tệp Swift trong `store` để tạo màn hình SwiftUI/UIKit (`SCREEN`/`WIDGET`) và cạnh `NAVIGATES_TO`/`COMPOSES`."""
    _clear_previous_swift_links(store)
    root_resolved = Path(root).resolve()
    files = _select_swift_files(store, files_by_lang)
    if not files:
        return 0

    texts = {rel: txt for rel, _lang in files if (txt := _read_text_safe(root_resolved, rel))}
    if not texts:
        return 0
    line_counts = {rel: max(1, txt.count("\n") + 1) for rel, txt in texts.items()}

    idx = _SwiftIndex(store)
    new_nodes: list[Node] = []
    edges: list[Edge] = []

    _extract_swiftui_screens_and_widgets(idx, texts, line_counts, new_nodes, edges)
    _extract_uikit_screens(idx, texts, line_counts, new_nodes, edges)

    if new_nodes:
        store.add_nodes(new_nodes)
    return _emit_deduped_swift_edges(store, idx, edges) if edges else 0
