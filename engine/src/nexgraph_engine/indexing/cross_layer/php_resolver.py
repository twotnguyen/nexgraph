"""Bộ phân giải xuyên tầng cho PHP / Laravel & Blade (M5c, 0 USD, tất định):

1. Blade views (`*.blade.php` dưới `resources/views/` hoặc các thư mục view) -> `NodeKind.SCREEN` / `NodeKind.WIDGET`.
2. Controller `return view('users.index', ...)` / `View::make(...)` / `response()->view(...)` / `Route::view(...)`
   -> `EdgeType.NAVIGATES_TO` (`framework.laravel.view`).
3. Blade `@extends(...)`, `@include(...)` / `@includeIf(...)` / `@includeWhen(...)` / `@each(...)`, `<x-...>`
   -> `EdgeType.COMPOSES` (`framework.blade.extends` / `include` / `component`), và `<a href="...">` -> `NAVIGATES_TO`.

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
from nexgraph_engine.core.paths import read_contained_text
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.indexing.graphify_ids import compute_id_graphify
from nexgraph_engine.indexing.routes.canonical import canonicalize_path
from nexgraph_engine.indexing.routes.lang_php import extract_php_server_routes
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, Node

_PHP_LANGS = frozenset({"php", "blade"})
_MAX_FILE_BYTES = 2 * 1024 * 1024
_WIDGET_DIR_NAMES = frozenset({"layouts", "layout", "partials", "partial", "components", "component", "includes", "fragments"})

_PHP_FN_HDR_RE = re.compile(
    r"^\s*(?:(?:public|protected|private|static|final|abstract)\s+)*function\s+([A-Za-z_][A-Za-z0-9_]*)\s*\("
)
_CTRL_VIEW_RE = re.compile(
    r"(?:\bview\s*\(|\bView\s*::\s*make\s*\(|->\s*view\s*\()\s*['\"]([A-Za-z0-9_./\-]+)['\"]"
)
_ROUTE_VIEW_RE = re.compile(
    r"\bRoute\s*::\s*view\s*\(\s*['\"]([^'\"]+)['\"]\s*,\s*['\"]([A-Za-z0-9_./\-]+)['\"]"
)
_BLADE_EXTENDS_RE = re.compile(r"@extends\s*\(\s*['\"]([A-Za-z0-9_./\-]+)['\"]")
_BLADE_INCLUDE_RE = re.compile(
    r"@include(?:If)?\s*\(\s*['\"]([A-Za-z0-9_./\-]+)['\"]"
    r"|@include(?:When|Unless)\s*\([^,\n]+,\s*['\"]([A-Za-z0-9_./\-]+)['\"]"
    r"|@each\s*\(\s*['\"]([A-Za-z0-9_./\-]+)['\"]"
)
_BLADE_COMPONENT_RE = re.compile(r"<x-([a-z0-9_.\-]+)(?=[\s/>])")
_BLADE_HREF_RE = re.compile(r"""\bhref\s*=\s*['"](/[^'"\s{#?]+)['"]""")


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
    try:
        _, text = read_contained_text(root, clean, max_bytes=_MAX_FILE_BYTES)
        return text
    except (OSError, ValueError):
        return None


def _line_of(text: str, offset: int) -> int:
    return text.count("\n", 0, max(0, offset)) + 1


def _clamp(line: int, start: int | None, end: int | None) -> int:
    safe = max(1, line)
    if start is not None and end is not None:
        return min(max(safe, start), end)
    return safe


def _blade_view_name(rel_path: str) -> str:
    low = rel_path.lower()
    if "/views/" in low:
        idx = low.index("/views/") + len("/views/")
        sub = rel_path[idx:]
    elif low.startswith("views/"):
        sub = rel_path[len("views/") :]
    else:
        sub = rel_path
    if sub.lower().endswith(".blade.php"):
        sub = sub[: -len(".blade.php")]
    elif sub.lower().endswith(".php"):
        sub = sub[: -len(".php")]
    return sub.strip("/").replace("/", ".")


def _normalize_view_ref(raw: str) -> str:
    return raw.strip().strip("/").replace("/", ".")


def _is_widget_blade_path(rel_path: str) -> bool:
    parts = [p.lower() for p in rel_path.split("/")]
    if any(p in _WIDGET_DIR_NAMES for p in parts[:-1]):
        return True
    return parts[-1].startswith("_")


def _php_func_ranges(text: str) -> list[tuple[str, int, int]]:
    ranges: list[tuple[str, int, int]] = []
    cur_name: str | None = None
    cur_start = 0
    depth = 0
    pending_name: str | None = None
    pending_start = 0
    for idx, line in enumerate(text.splitlines(), 1):
        if cur_name is None:
            m = _PHP_FN_HDR_RE.match(line)
            if m:
                pending_name = m.group(1)
                pending_start = idx
                if "{" in line:
                    cur_name = pending_name
                    cur_start = pending_start
                    pending_name = None
                    depth = max(0, line.count("{") - line.count("}"))
                    if depth == 0:
                        ranges.append((cur_name, cur_start, idx))
                        cur_name = None
                continue
            if pending_name is not None and "{" in line:
                cur_name = pending_name
                cur_start = pending_start
                pending_name = None
                depth = max(0, line.count("{") - line.count("}"))
                if depth == 0:
                    ranges.append((cur_name, cur_start, idx))
                    cur_name = None
                continue
        else:
            depth += line.count("{") - line.count("}")
            if depth <= 0:
                ranges.append((cur_name, cur_start, idx))
                cur_name = None
                depth = 0
    return ranges


def _clear_previous_php_links(store: GraphStore) -> None:
    store.conn.execute(
        "DELETE FROM canh WHERE loai_con LIKE 'framework.php.%'"
        " OR loai_con LIKE 'framework.laravel.%'"
        " OR loai_con LIKE 'framework.blade.%'"
    )


class _PhpIndex:
    def __init__(self, store: GraphStore) -> None:
        self.file_ids: dict[str, str] = {}
        self.existing_ids: set[str] = set()
        self.node_spans: dict[str, tuple[int | None, int | None]] = {}
        self.syms_by_file: dict[str, list[_Sym]] = defaultdict(list)
        self.route_path_by_handler_id: dict[str, str] = {}

        rows = store.conn.execute(
            "SELECT n.id_nut, n.loai_nut, n.nhan, n.dong_bat_dau, n.dong_ket_thuc, t.duong_dan_tuong_doi"
            " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
            " ORDER BY n.id_nut"
        ).fetchall()
        for r in rows:
            nid = str(r[0])
            kind = str(r[1])
            label = str(r[2])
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
            self.syms_by_file[rel].append(_Sym(nid=nid, kind=kind, name=clean, start=ls, end=le, rel=rel))

        for rel in self.syms_by_file:
            self.syms_by_file[rel].sort(key=lambda sym: (sym.end - sym.start, sym.start, sym.nid))

        handle_rows = store.conn.execute(
            "SELECT ns.id_nut, nt.ten_day_du FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " JOIN nut nt ON nt.ma_nut = c.ma_nut_dich"
            " WHERE c.loai_canh = 'HANDLES' AND nt.loai_nut = 'route'"
            " ORDER BY c.ma_canh"
        ).fetchall()
        for hr in handle_rows:
            hid, rkey = str(hr[0]), str(hr[1])
            if rkey.startswith("__route__"):
                rest = rkey[len("__route__") :]
                _meth, sep, rpath = rest.partition("__")
                if sep and rpath:
                    self.route_path_by_handler_id.setdefault(hid, rpath)

    def enclosing_source(
        self,
        rel: str,
        line: int,
        func_ranges: list[tuple[str, int, int]],
    ) -> tuple[str | None, int]:
        syms = self.syms_by_file.get(rel, [])
        for sym in syms:
            if sym.kind in (NodeKind.METHOD.value, NodeKind.FUNCTION.value) and sym.start <= line <= sym.end:
                return sym.nid, line
        for fname, f_start, f_end in func_ranges:
            if f_start <= line <= f_end:
                for sym in syms:
                    if (
                        sym.kind in (NodeKind.METHOD.value, NodeKind.FUNCTION.value)
                        and sym.name == fname
                        and f_start <= sym.start <= f_end
                    ):
                        return sym.nid, _clamp(line, sym.start, sym.end)
        for sym in syms:
            if sym.kind == NodeKind.CLASS.value and sym.start <= line <= sym.end:
                return sym.nid, line
        fid = self.file_ids.get(rel)
        return (fid, max(1, line)) if fid is not None else (None, max(1, line))


def _select_php_files(
    store: GraphStore,
    files_by_lang: Mapping[str, Iterable[str]] | Iterable[str] | None,
) -> list[tuple[str, str]]:
    tep_rows = [
        (str(r[0]), str(r[1]))
        for r in store.conn.execute("SELECT duong_dan_tuong_doi, ngon_ngu FROM tep ORDER BY duong_dan_tuong_doi")
        if (str(r[1]) in _PHP_LANGS or str(r[0]).lower().endswith(".blade.php"))
        and "://" not in str(r[0])
        and str(r[0]) != "<external>"
    ]
    if isinstance(files_by_lang, Mapping):
        allow = {
            norm
            for lang, paths in files_by_lang.items()
            if lang in _PHP_LANGS
            for p in paths
            if (norm := _normalize_rel(str(p)))
        }
        return [(rel, lang) for rel, lang in tep_rows if rel in allow]
    if files_by_lang is not None:
        allow_set = {_normalize_rel(str(p)) for p in files_by_lang}
        return [(rel, lang) for rel, lang in tep_rows if rel in allow_set]
    return tep_rows


def _fallback_php_action_routes(php_texts: dict[str, str]) -> dict[tuple[str, str], str]:
    routes_map: dict[tuple[str, str], str] = {}
    for rel, text in sorted(php_texts.items()):
        if rel.lower().endswith(".blade.php"):
            continue
        if "Route::" not in text and "routes/" not in rel.lower():
            continue
        for h in extract_php_server_routes(rel, text):
            if h.handler_owner and h.handler_name and h.canon_path:
                owner_leaf = h.handler_owner.rsplit("\\", 1)[-1].lower()
                routes_map.setdefault((owner_leaf, h.handler_name), h.canon_path)
    return routes_map


def _collect_blade_references(
    idx: _PhpIndex,
    php_texts: dict[str, str],
) -> tuple[set[str], set[str], dict[str, str]]:
    """Thu thập view được controller render, view được include/extend, và `view_name -> route_path`."""
    rendered_views: set[str] = set()
    included_views: set[str] = set()
    view_routes: dict[str, str] = {}
    fallback_routes = {} if idx.route_path_by_handler_id else _fallback_php_action_routes(php_texts)

    for rel, text in sorted(php_texts.items()):
        if rel.lower().endswith(".blade.php"):
            for m in _BLADE_EXTENDS_RE.finditer(text):
                included_views.add(_normalize_view_ref(m.group(1)))
            for m in _BLADE_INCLUDE_RE.finditer(text):
                raw_v = m.group(1) or m.group(2) or m.group(3)
                if raw_v:
                    included_views.add(_normalize_view_ref(raw_v))
            continue

        func_ranges = _php_func_ranges(text)
        cls_leaf = Path(rel).stem.lower()
        for m in _ROUTE_VIEW_RE.finditer(text):
            vname = _normalize_view_ref(m.group(2))
            rendered_views.add(vname)
            rpath = canonicalize_path(m.group(1))
            if rpath:
                view_routes.setdefault(vname, rpath)
        for m in _CTRL_VIEW_RE.finditer(text):
            vname = _normalize_view_ref(m.group(1))
            rendered_views.add(vname)
            lineno = _line_of(text, m.start())
            src_id, _ = idx.enclosing_source(rel, lineno, func_ranges)
            rpath = idx.route_path_by_handler_id.get(src_id) if src_id else None
            if rpath is None and fallback_routes:
                enc_fn = next((fn for fn, fs, fe in func_ranges if fs <= lineno <= fe), None)
                if enc_fn:
                    rpath = fallback_routes.get((cls_leaf, enc_fn))
            if rpath:
                view_routes.setdefault(vname, rpath)

    return rendered_views, included_views, view_routes


def _register_blade_nodes(
    idx: _PhpIndex,
    blade_texts: dict[str, str],
    rendered_views: set[str],
    included_views: set[str],
    view_routes: dict[str, str],
    new_nodes: list[Node],
    edges: list[Edge],
) -> tuple[dict[str, tuple[str, NodeKind, int]], dict[str, str]]:
    """Tạo nút `SCREEN`/`WIDGET` cho mọi tệp `.blade.php`; trả `(view_nodes, route_to_screen_id)`."""
    view_nodes: dict[str, tuple[str, NodeKind, int]] = {}
    route_to_screen: dict[str, str] = {}

    for rel in sorted(blade_texts):
        fid = idx.file_ids.get(rel)
        if fid is None:
            continue
        text = blade_texts[rel]
        line_count = max(1, text.count("\n") + 1)
        view_name = _blade_view_name(rel)
        if not view_name:
            continue
        is_widget_dir = _is_widget_blade_path(rel)
        if is_widget_dir or (view_name in included_views and view_name not in rendered_views):
            kind = NodeKind.WIDGET
        else:
            kind = NodeKind.SCREEN

        nid = node_id(rel, view_name, kind)
        rpath = view_routes.get(view_name)
        idx.node_spans[nid] = (1, line_count)
        view_nodes[view_name] = (nid, kind, line_count)
        if kind == NodeKind.SCREEN and rpath:
            route_to_screen.setdefault(rpath, nid)

        if nid not in idx.existing_ids:
            idx.existing_ids.add(nid)
            meta: dict[str, str] = {"framework": "Laravel Blade", "view": view_name}
            if rpath:
                meta["route_path"] = rpath
            display_label = view_name.replace(".", "/")
            new_nodes.append(
                Node(
                    id=nid,
                    kind=kind,
                    label=display_label[:255],
                    qualified_name=view_name[:1024],
                    file=rel,
                    line_start=1,
                    line_end=line_count,
                    origin=Origin.RESOLVER,
                    signature=rpath[:2000] if rpath else None,
                    doc=json.dumps(meta, ensure_ascii=False, sort_keys=True),
                    id_graphify=compute_id_graphify(rel, view_name, kind),
                )
            )
            edges.append(Edge(source=fid, target=nid, type=EdgeType.DEFINES, origin=Origin.RESOLVER))

    return view_nodes, route_to_screen


def _emit_deduped_php_edges(store: GraphStore, idx: _PhpIndex, edges: list[Edge]) -> int:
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


def _emit_controller_view_edges(
    idx: _PhpIndex,
    texts: dict[str, str],
    view_nodes: dict[str, tuple[str, NodeKind, int]],
    edges: list[Edge],
) -> None:
    for rel, text in sorted(texts.items()):
        if rel.lower().endswith(".blade.php"):
            continue
        func_ranges = _php_func_ranges(text)
        for m in _CTRL_VIEW_RE.finditer(text):
            tgt = view_nodes.get(_normalize_view_ref(m.group(1)))
            if tgt is None:
                continue
            src_id, ev_line = idx.enclosing_source(rel, _line_of(text, m.start()), func_ranges)
            if src_id:
                edges.append(
                    Edge(
                        source=src_id,
                        target=tgt[0],
                        type=EdgeType.NAVIGATES_TO,
                        subtype="framework.laravel.view",
                        confidence=Confidence.EXTRACTED,
                        confidence_score=0.95,
                        origin=Origin.RESOLVER,
                        line=ev_line,
                    )
                )
        for m in _ROUTE_VIEW_RE.finditer(text):
            tgt = view_nodes.get(_normalize_view_ref(m.group(2)))
            fid = idx.file_ids.get(rel)
            if tgt is not None and fid:
                edges.append(
                    Edge(
                        source=fid,
                        target=tgt[0],
                        type=EdgeType.NAVIGATES_TO,
                        subtype="framework.laravel.route_view",
                        confidence=Confidence.EXTRACTED,
                        confidence_score=0.95,
                        origin=Origin.RESOLVER,
                        line=_line_of(text, m.start()),
                    )
                )


def _match_route_to_screen(rpath: str, route_to_screen: dict[str, str]) -> str | None:
    tgt = route_to_screen.get(rpath)
    if tgt is not None:
        return tgt
    segs = [s for s in rpath.split("/") if s]
    if segs and segs[-1].isdigit():
        return route_to_screen.get("/" + "/".join([*segs[:-1], "{}"]))
    return None


def _emit_blade_template_edges(
    blade_texts: dict[str, str],
    view_nodes: dict[str, tuple[str, NodeKind, int]],
    route_to_screen: dict[str, str],
    edges: list[Edge],
) -> None:
    for rel, text in sorted(blade_texts.items()):
        src_entry = view_nodes.get(_blade_view_name(rel))
        if src_entry is None:
            continue
        src_id, _, max_line = src_entry

        for m in _BLADE_EXTENDS_RE.finditer(text):
            tgt = view_nodes.get(_normalize_view_ref(m.group(1)))
            if tgt is not None:
                edges.append(
                    Edge(
                        source=src_id,
                        target=tgt[0],
                        type=EdgeType.COMPOSES,
                        subtype="framework.blade.extends",
                        confidence=Confidence.EXTRACTED,
                        confidence_score=1.0,
                        origin=Origin.RESOLVER,
                        line=_clamp(_line_of(text, m.start()), 1, max_line),
                    )
                )

        for m in _BLADE_INCLUDE_RE.finditer(text):
            raw_v = m.group(1) or m.group(2) or m.group(3)
            tgt = view_nodes.get(_normalize_view_ref(raw_v)) if raw_v else None
            if tgt is not None:
                edges.append(
                    Edge(
                        source=src_id,
                        target=tgt[0],
                        type=EdgeType.COMPOSES,
                        subtype="framework.blade.include",
                        confidence=Confidence.EXTRACTED,
                        confidence_score=1.0,
                        origin=Origin.RESOLVER,
                        line=_clamp(_line_of(text, m.start()), 1, max_line),
                    )
                )

        for m in _BLADE_COMPONENT_RE.finditer(text):
            comp_name = m.group(1).strip(".")
            tgt = view_nodes.get(f"components.{comp_name}") or view_nodes.get(comp_name)
            if tgt is not None:
                edges.append(
                    Edge(
                        source=src_id,
                        target=tgt[0],
                        type=EdgeType.COMPOSES,
                        subtype="framework.blade.component",
                        confidence=Confidence.EXTRACTED,
                        confidence_score=0.95,
                        origin=Origin.RESOLVER,
                        line=_clamp(_line_of(text, m.start()), 1, max_line),
                    )
                )

        for m in _BLADE_HREF_RE.finditer(text):
            rpath = canonicalize_path(m.group(1))
            tgt_screen = _match_route_to_screen(rpath, route_to_screen) if rpath else None
            if tgt_screen and tgt_screen != src_id:
                edges.append(
                    Edge(
                        source=src_id,
                        target=tgt_screen,
                        type=EdgeType.NAVIGATES_TO,
                        subtype="framework.blade.link",
                        confidence=Confidence.INFERRED,
                        confidence_score=0.85,
                        origin=Origin.RESOLVER,
                        line=_clamp(_line_of(text, m.start()), 1, max_line),
                    )
                )


def resolve_php_patterns(
    store: GraphStore,
    root: Path,
    files_by_lang: Mapping[str, Iterable[str]] | Iterable[str] | None = None,
) -> int:
    """Quét tệp PHP/Blade trong `store` để tạo nút SCREEN/WIDGET và cạnh NAVIGATES_TO/COMPOSES."""
    _clear_previous_php_links(store)
    root_resolved = Path(root).resolve()
    files = _select_php_files(store, files_by_lang)
    if not files:
        return 0

    texts = {rel: txt for rel, _lang in files if (txt := _read_text_safe(root_resolved, rel))}
    blade_texts = {rel: txt for rel, txt in texts.items() if rel.lower().endswith(".blade.php")}
    if not blade_texts:
        return 0

    idx = _PhpIndex(store)
    rendered_views, included_views, view_routes = _collect_blade_references(idx, texts)
    new_nodes: list[Node] = []
    edges: list[Edge] = []
    view_nodes, route_to_screen = _register_blade_nodes(
        idx, blade_texts, rendered_views, included_views, view_routes, new_nodes, edges
    )

    _emit_controller_view_edges(idx, texts, view_nodes, edges)
    _emit_blade_template_edges(blade_texts, view_nodes, route_to_screen, edges)

    if new_nodes:
        store.add_nodes(new_nodes)
    return _emit_deduped_php_edges(store, idx, edges) if edges else 0
