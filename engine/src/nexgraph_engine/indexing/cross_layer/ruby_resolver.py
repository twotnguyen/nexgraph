"""Bộ phân giải xuyên tầng cho Ruby / Rails & ERB (M5e, 0 USD, tất định):

1. ERB views (`*.html.erb`, `*.erb` dưới `app/views/` hoặc `views/`) -> `NodeKind.SCREEN` / `NodeKind.WIDGET`
   (tự đảm bảo hàng `tep` & nút `file` hợp lệ theo RB11).
2. Controller `render :index` / `render 'orders/show'` / quy ước ngầm định controller#action
   và `redirect_to` -> `EdgeType.NAVIGATES_TO` (`framework.rails.render`, `framework.rails.redirect`).
3. ERB `<%= render 'form' %>` / `<%= render partial: '...' %>` -> `EdgeType.COMPOSES` (`framework.erb.render`),
   và `<%= link_to ..., orders_path %>` / `<a href="...">` -> `EdgeType.NAVIGATES_TO` (`framework.erb.link`).

Mọi nút và cạnh đều bảo toàn RB10, RB11, RB12, RB22 và đọc tệp an toàn chống symlink / path traversal.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
from collections import defaultdict
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path

from nexgraph_engine.core.ids import REPOSITORY_ID, file_node_id, node_id
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text, resolve_contained_path
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.indexing.graphify_ids import compute_id_graphify
from nexgraph_engine.indexing.index.discovery import ALWAYS_SKIP_DIRS, SKIP_DIRS, is_test_path
from nexgraph_engine.indexing.routes.canonical import canonicalize_path
from nexgraph_engine.indexing.routes.lang_ruby import extract_ruby_server_routes
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node

_RUBY_LANGS = frozenset({"ruby", "erb"})
_MAX_FILE_BYTES = 2 * 1024 * 1024
_WIDGET_DIR_NAMES = frozenset({"layouts", "layout", "partials", "partial", "shared", "components", "component"})

_RUBY_DEF_RE = re.compile(r"^\s*def\s+(?:self\.)?([A-Za-z_][A-Za-z0-9_?!]*)")
_RUBY_BLOCK_KW_RE = re.compile(r"^\s*(?:class|module|def|begin|case|while|until|for)\b")
_RUBY_COND_OPEN_RE = re.compile(r"^\s*(?:if|unless)\b")
_RUBY_DO_RE = re.compile(r"(?:\s|\))do(?:\s*\|[^|]*\|)?\s*(?:#.*)?$")
_RUBY_END_RE = re.compile(r"^\s*end\b")

_CTRL_RENDER_RE = re.compile(
    r"""\brender\s*(?:\(\s*)?(?:(?:partial|template|action)\s*:\s*)?(?::([A-Za-z_][A-Za-z0-9_]*)|['"]([A-Za-z0-9_./\-]+)['"])"""
)
_CTRL_RENDER_PARTIAL_RE = re.compile(r"""\brender\s*(?:\(\s*)?partial\s*:""")
_CTRL_REDIRECT_RE = re.compile(
    r"""\bredirect_to\s*(?:\(\s*)?(?:['"](/[^'"\s]+)['"]|([a-z_][A-Za-z0-9_]*)_(?:path|url)\b|@([a-z_][A-Za-z0-9_]*))"""
)
_ERB_RENDER_STR_RE = re.compile(
    r"""<%\s*=?\s*render\s*(?:\(\s*)?(?:partial\s*:\s*)?['"]([A-Za-z0-9_./\-]+)['"]"""
)
_ERB_RENDER_IVAR_RE = re.compile(
    r"""<%\s*=?\s*render\s*(?:\(\s*)?@([a-z_][A-Za-z0-9_]*)\b"""
)
_ERB_LINK_TO_RE = re.compile(
    r"""\blink_to\b[^%\n]*?(?:,\s*|\(\s*)(?:['"](/[^'"\s#?]+)['"]|([a-z_][A-Za-z0-9_]*)_(?:path|url)\b)"""
)
_ERB_HREF_RE = re.compile(r"""\bhref\s*=\s*['"](/[^'"\s{#?]+)['"]""")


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


def _is_erb_path(rel_path: str) -> bool:
    low = rel_path.lower()
    return low.endswith((".html.erb", ".erb"))


def _erb_view_name(rel_path: str) -> str:
    low = rel_path.lower()
    if "/views/" in low:
        idx = low.index("/views/") + len("/views/")
        sub = rel_path[idx:]
    elif low.startswith("views/"):
        sub = rel_path[len("views/") :]
    else:
        sub = rel_path
    for suf in (".html.erb", ".erb"):
        if sub.lower().endswith(suf):
            sub = sub[: -len(suf)]
            break
    return sub.strip("/")


def _is_widget_erb_path(rel_path: str) -> bool:
    parts = [p.lower() for p in rel_path.split("/")]
    if any(p in _WIDGET_DIR_NAMES for p in parts[:-1]):
        return True
    return parts[-1].startswith("_")


def _pluralize(word: str) -> str:
    low = word.lower()
    if low.endswith(("s", "x", "z", "ch", "sh")):
        return word + "es"
    if len(word) > 1 and low.endswith("y") and low[-2] not in "aeiou":
        return word[:-1] + "ies"
    return word + "s"


def _singularize(word: str) -> str:
    low = word.lower()
    if low.endswith("ies") and len(word) > 4:
        return word[:-3] + "y"
    if low.endswith(("sses", "xes", "ches", "shes", "uses")) and len(word) > 4:
        return word[:-2]
    if low.endswith("s") and not low.endswith(("ss", "us", "is")) and len(word) > 2:
        return word[:-1]
    return word


def _controller_view_prefix(rel_path: str) -> str | None:
    low = rel_path.lower()
    if "/controllers/" in low:
        sub = rel_path[low.index("/controllers/") + len("/controllers/") :]
    elif low.startswith("controllers/"):
        sub = rel_path[len("controllers/") :]
    else:
        return None
    if sub.lower().endswith("_controller.rb"):
        return sub[: -len("_controller.rb")].strip("/")
    return None


def _helper_to_route_path(helper_prefix: str) -> str | None:
    name = helper_prefix.strip()
    if not name:
        return None
    if name in ("root", "home"):
        return "/"
    if name.startswith("new_"):
        res = name[len("new_") :]
        return canonicalize_path(f"/{_pluralize(res)}/new")
    if name.startswith("edit_"):
        res = name[len("edit_") :]
        return canonicalize_path(f"/{_pluralize(res)}/{{}}/edit")
    if name.endswith("s"):
        return canonicalize_path(f"/{name}")
    return canonicalize_path(f"/{_pluralize(name)}/{{}}")


def _ruby_func_ranges(text: str) -> list[tuple[str, int, int]]:
    ranges: list[tuple[str, int, int]] = []
    stack: list[tuple[str, str | None, int]] = []
    for idx, line in enumerate(text.splitlines(), 1):
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if _RUBY_END_RE.match(line):
            if stack:
                kind, fname, f_start = stack.pop()
                if kind == "def" and fname is not None:
                    ranges.append((fname, f_start, idx))
            continue
        m_def = _RUBY_DEF_RE.match(line)
        if m_def:
            stack.append(("def", m_def.group(1), idx))
            continue
        if _RUBY_DO_RE.search(line) or _RUBY_BLOCK_KW_RE.match(line) or _RUBY_COND_OPEN_RE.match(line):
            stack.append(("other", None, idx))
    return ranges


def _clear_previous_ruby_links(store: GraphStore) -> None:
    store.conn.execute(
        "DELETE FROM canh WHERE loai_con LIKE 'framework.ruby.%'"
        " OR loai_con LIKE 'framework.rails.%'"
        " OR loai_con LIKE 'framework.erb.%'"
    )


def _discover_erb_on_disk(root: Path) -> list[str]:
    """Quét an toàn các tệp `*.erb` / `*.html.erb` dưới `app/views` hoặc `views` (chặn symlink)."""
    found: list[str] = []
    for base_rel in ("app/views", "views"):
        base_dir = root / base_rel
        try:
            if not base_dir.is_dir() or base_dir.is_symlink():
                continue
            resolved_base = base_dir.resolve()
            if not resolved_base.is_relative_to(root):
                continue
        except OSError:
            continue

        def _walk(cur: Path, rel_dir: str) -> None:
            canonical_cur = cur.resolve()
            try:
                entries = sorted(os.scandir(cur), key=lambda e: e.name)
            except OSError:
                return
            for entry in entries:
                if entry.is_symlink() or "\\" in entry.name or entry.name.startswith("."):
                    continue
                rel = f"{rel_dir}/{entry.name}"
                try:
                    is_dir = entry.is_dir(follow_symlinks=False)
                    is_file = not is_dir and entry.is_file(follow_symlinks=False)
                    resolved_entry = Path(entry.path).resolve()
                except OSError:
                    continue
                if not resolved_entry.is_relative_to(root):
                    continue
                if is_dir and resolved_entry != canonical_cur / entry.name:
                    continue
                if is_dir:
                    if entry.name not in ALWAYS_SKIP_DIRS and entry.name not in SKIP_DIRS:
                        _walk(Path(entry.path), rel)
                elif is_file and _is_erb_path(rel):
                    found.append(rel)

        _walk(base_dir, base_rel)
    return sorted(set(found))


def _ensure_erb_backing_file(store: GraphStore, root: Path, rel_path: str, run_id: int | None) -> bool:
    """Đảm bảo tệp ERB trên đĩa có hàng `tep` & nút `file` (RB11)."""
    if store.file_record(rel_path) is not None:
        return True
    if run_id is None:
        row = store.conn.execute("SELECT max(ma_lan) FROM lan_lap_chi_muc").fetchone()
        run_id = int(row[0]) if row and row[0] is not None else None
    if run_id is None:
        return False
    try:
        resolved = resolve_contained_path(root, rel_path, max_bytes=_MAX_FILE_BYTES, must_be_file=True)
        raw = resolved.read_bytes()
        st = resolved.stat()
    except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
        return False
    rec = FileRec(
        rel_path=rel_path,
        language="erb",
        size=st.st_size,
        mtime=int(st.st_mtime),
        sha256=hashlib.sha256(raw).hexdigest(),
        is_test=is_test_path(rel_path),
    )
    store.add_file(run_id, rec)
    fid = file_node_id(rel_path)
    if store.get_node(fid) is None:
        store.add_nodes(
            [
                Node(
                    id=fid,
                    kind=NodeKind.FILE,
                    label=rel_path.rsplit("/", 1)[-1],
                    qualified_name=rel_path,
                    file=rel_path,
                    is_test=rec.is_test,
                    id_graphify=compute_id_graphify(rel_path, rel_path, NodeKind.FILE),
                )
            ]
        )
        if store.get_node(REPOSITORY_ID) is not None:
            store.insert_edges([Edge(source=REPOSITORY_ID, target=fid, type=EdgeType.CONTAINS)])
    return True


class _RubyIndex:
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


def _select_ruby_and_erb_files(
    store: GraphStore,
    root: Path,
    files_by_lang: Mapping[str, Iterable[str]] | Iterable[str] | None,
) -> tuple[list[str], list[str]]:
    tep_rb = [
        str(r[0])
        for r in store.conn.execute("SELECT duong_dan_tuong_doi, ngon_ngu FROM tep ORDER BY duong_dan_tuong_doi")
        if str(r[1]) == "ruby" and "://" not in str(r[0]) and str(r[0]) != "<external>"
    ]
    tep_erb = [
        str(r[0])
        for r in store.conn.execute("SELECT duong_dan_tuong_doi, ngon_ngu FROM tep ORDER BY duong_dan_tuong_doi")
        if (str(r[1]) == "erb" or _is_erb_path(str(r[0])))
        and "://" not in str(r[0])
        and str(r[0]) != "<external>"
    ]

    if isinstance(files_by_lang, Mapping):
        allow = {
            norm
            for lang, paths in files_by_lang.items()
            if lang in _RUBY_LANGS
            for p in paths
            if (norm := _normalize_rel(str(p)))
        }
        rb_files = [r for r in tep_rb if r in allow]
        erb_files = sorted({r for r in allow if _is_erb_path(r)} | {r for r in tep_erb if r in allow})
        return rb_files, erb_files

    if files_by_lang is not None:
        allow_set = {norm for p in files_by_lang if (norm := _normalize_rel(str(p)))}
        rb_files = [r for r in tep_rb if r in allow_set]
        erb_files = sorted({r for r in allow_set if _is_erb_path(r)} | {r for r in tep_erb if r in allow_set})
        return rb_files, erb_files

    disk_erb = _discover_erb_on_disk(root)
    return tep_rb, sorted(set(tep_erb) | set(disk_erb))


def _resolve_ctrl_render_target(raw_ref: str, ctrl_prefix: str | None, *, is_partial: bool) -> list[str]:
    cleaned = raw_ref.strip().strip("/")
    cands: list[str] = []
    if "/" in cleaned:
        parent, base = cleaned.rsplit("/", 1)
        if is_partial and not base.startswith("_"):
            cands.append(f"{parent}/_{base}")
        cands.append(cleaned)
        if not base.startswith("_"):
            cands.append(f"{parent}/_{base}")
    elif ctrl_prefix:
        if is_partial and not cleaned.startswith("_"):
            cands.append(f"{ctrl_prefix}/_{cleaned}")
        cands.append(f"{ctrl_prefix}/{cleaned}")
        if not cleaned.startswith("_"):
            cands.append(f"{ctrl_prefix}/_{cleaned}")
    else:
        cands.append(cleaned)
    return cands


def _norm_rails_ctrl_key(name: str) -> str:
    cleaned = name.strip().replace("::", "/")
    if cleaned.lower().endswith("controller"):
        cleaned = cleaned[: -len("controller")]
    return re.sub(r"[^a-z0-9/]", "", cleaned.lower())


def _fallback_ruby_action_routes(rb_texts: dict[str, str]) -> dict[tuple[str, str], str]:
    routes_map: dict[tuple[str, str], str] = {}
    for rel, text in sorted(rb_texts.items()):
        if "routes" not in rel.lower() and "routes.draw" not in text:
            continue
        for h in extract_ruby_server_routes(rel, text):
            if h.handler_owner and h.handler_name and h.canon_path:
                routes_map.setdefault((_norm_rails_ctrl_key(h.handler_owner), h.handler_name), h.canon_path)
    return routes_map


def _collect_erb_references(
    idx: _RubyIndex,
    rb_texts: dict[str, str],
    erb_views_known: set[str],
) -> tuple[set[str], dict[str, str]]:
    """Thu thập view được controller render và ánh xạ `view_name -> route_path`."""
    rendered_views: set[str] = set()
    view_routes: dict[str, str] = {}
    fallback_routes = {} if idx.route_path_by_handler_id else _fallback_ruby_action_routes(rb_texts)

    for rel, text in sorted(rb_texts.items()):
        ctrl_prefix = _controller_view_prefix(rel)
        if ctrl_prefix is None:
            continue
        ctrl_key = _norm_rails_ctrl_key(ctrl_prefix)
        func_ranges = _ruby_func_ranges(text)

        # Explicit render calls
        for m in _CTRL_RENDER_RE.finditer(text):
            raw_v = m.group(1) or m.group(2)
            if not raw_v:
                continue
            is_partial = bool(_CTRL_RENDER_PARTIAL_RE.match(m.group(0)))
            cands = _resolve_ctrl_render_target(raw_v, ctrl_prefix, is_partial=is_partial)
            matched = next((c for c in cands if c in erb_views_known), cands[0])
            rendered_views.add(matched)
            lineno = _line_of(text, m.start())
            src_id, _ = idx.enclosing_source(rel, lineno, func_ranges)
            rpath = idx.route_path_by_handler_id.get(src_id) if src_id else None
            if rpath is None and fallback_routes:
                enc_fn = next((fn for fn, fs, fe in func_ranges if fs <= lineno <= fe), None)
                if enc_fn:
                    rpath = fallback_routes.get((ctrl_key, enc_fn))
            if rpath:
                view_routes.setdefault(matched, rpath)

        # Implicit Rails convention: OrdersController#index -> orders/index
        for fname, f_start, _f_end in func_ranges:
            cand_view = f"{ctrl_prefix}/{fname}"
            if cand_view not in erb_views_known:
                continue
            rendered_views.add(cand_view)
            src_id, _ = idx.enclosing_source(rel, f_start, func_ranges)
            rpath = idx.route_path_by_handler_id.get(src_id) if src_id else None
            if rpath is None and fallback_routes:
                rpath = fallback_routes.get((ctrl_key, fname))
            if rpath:
                view_routes.setdefault(cand_view, rpath)

    return rendered_views, view_routes


def _register_erb_nodes(
    idx: _RubyIndex,
    erb_texts: dict[str, str],
    rendered_views: set[str],
    view_routes: dict[str, str],
    new_nodes: list[Node],
    edges: list[Edge],
) -> tuple[dict[str, tuple[str, NodeKind, int]], dict[str, str]]:
    view_nodes: dict[str, tuple[str, NodeKind, int]] = {}
    route_to_screen: dict[str, str] = {}

    for rel in sorted(erb_texts):
        fid = idx.file_ids.get(rel)
        if fid is None:
            continue
        text = erb_texts[rel]
        line_count = max(1, text.count("\n") + 1)
        view_name = _erb_view_name(rel)
        if not view_name:
            continue
        kind = NodeKind.WIDGET if _is_widget_erb_path(rel) else NodeKind.SCREEN
        if kind == NodeKind.SCREEN and view_name not in rendered_views and view_name.rsplit("/", 1)[-1].startswith("_"):
            kind = NodeKind.WIDGET

        nid = node_id(rel, view_name, kind)
        rpath = view_routes.get(view_name)
        idx.node_spans[nid] = (1, line_count)
        view_nodes[view_name] = (nid, kind, line_count)
        if kind == NodeKind.SCREEN and rpath:
            route_to_screen.setdefault(rpath, nid)

        if nid not in idx.existing_ids:
            idx.existing_ids.add(nid)
            meta: dict[str, str] = {"framework": "Rails ERB", "view": view_name}
            if rpath:
                meta["route_path"] = rpath
            new_nodes.append(
                Node(
                    id=nid,
                    kind=kind,
                    label=view_name[:255],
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


def _match_route_to_screen(rpath: str, route_to_screen: dict[str, str]) -> str | None:
    tgt = route_to_screen.get(rpath)
    if tgt is not None:
        return tgt
    segs = [s for s in rpath.split("/") if s]
    if segs and segs[-1].isdigit():
        return route_to_screen.get("/" + "/".join([*segs[:-1], "{}"]))
    return None


def _mark_enclosing_func(
    lineno: int,
    func_ranges: list[tuple[str, int, int]],
    explicit_funcs: set[str],
) -> None:
    for fn, fs, fe in func_ranges:
        if fs <= lineno <= fe:
            explicit_funcs.add(fn)
            return


def _emit_controller_renders(
    idx: _RubyIndex,
    rel: str,
    text: str,
    ctrl_prefix: str,
    func_ranges: list[tuple[str, int, int]],
    view_nodes: dict[str, tuple[str, NodeKind, int]],
    explicit_funcs: set[str],
    edges: list[Edge],
) -> None:
    for m in _CTRL_RENDER_RE.finditer(text):
        raw_v = m.group(1) or m.group(2)
        if not raw_v:
            continue
        is_partial = bool(_CTRL_RENDER_PARTIAL_RE.match(m.group(0)))
        cands = _resolve_ctrl_render_target(raw_v, ctrl_prefix, is_partial=is_partial)
        tgt = next((view_nodes[c] for c in cands if c in view_nodes), None)
        if tgt is None:
            continue
        lineno = _line_of(text, m.start())
        _mark_enclosing_func(lineno, func_ranges, explicit_funcs)
        src_id, ev_line = idx.enclosing_source(rel, lineno, func_ranges)
        if src_id:
            edges.append(
                Edge(
                    source=src_id,
                    target=tgt[0],
                    type=EdgeType.NAVIGATES_TO,
                    subtype="framework.rails.render",
                    confidence=Confidence.EXTRACTED,
                    confidence_score=0.95,
                    origin=Origin.RESOLVER,
                    line=ev_line,
                )
            )


def _emit_controller_redirects(
    idx: _RubyIndex,
    rel: str,
    text: str,
    func_ranges: list[tuple[str, int, int]],
    route_to_screen: dict[str, str],
    explicit_funcs: set[str],
    edges: list[Edge],
) -> None:
    for m in _CTRL_REDIRECT_RE.finditer(text):
        raw_path, helper, ivar = m.group(1), m.group(2), m.group(3)
        rpath: str | None = None
        if raw_path:
            rpath = canonicalize_path(raw_path)
        elif helper:
            rpath = _helper_to_route_path(helper)
        elif ivar:
            rpath = canonicalize_path(f"/{_pluralize(ivar)}/{{}}")
        tgt_screen = _match_route_to_screen(rpath, route_to_screen) if rpath else None
        if not tgt_screen:
            continue
        lineno = _line_of(text, m.start())
        _mark_enclosing_func(lineno, func_ranges, explicit_funcs)
        src_id, ev_line = idx.enclosing_source(rel, lineno, func_ranges)
        if src_id:
            edges.append(
                Edge(
                    source=src_id,
                    target=tgt_screen,
                    type=EdgeType.NAVIGATES_TO,
                    subtype="framework.rails.redirect",
                    confidence=Confidence.INFERRED,
                    confidence_score=0.85,
                    origin=Origin.RESOLVER,
                    line=ev_line,
                )
            )


def _emit_controller_erb_edges(
    idx: _RubyIndex,
    rb_texts: dict[str, str],
    view_nodes: dict[str, tuple[str, NodeKind, int]],
    route_to_screen: dict[str, str],
    edges: list[Edge],
) -> None:
    for rel, text in sorted(rb_texts.items()):
        ctrl_prefix = _controller_view_prefix(rel)
        if ctrl_prefix is None:
            continue
        func_ranges = _ruby_func_ranges(text)
        explicit_funcs: set[str] = set()

        _emit_controller_renders(idx, rel, text, ctrl_prefix, func_ranges, view_nodes, explicit_funcs, edges)
        _emit_controller_redirects(idx, rel, text, func_ranges, route_to_screen, explicit_funcs, edges)

        # Implicit controller#action -> app/views/<ctrl>/<action>.html.erb
        for fname, f_start, _f_end in func_ranges:
            if fname in explicit_funcs:
                continue
            tgt = view_nodes.get(f"{ctrl_prefix}/{fname}")
            if tgt is None:
                continue
            src_id, ev_line = idx.enclosing_source(rel, f_start, func_ranges)
            if src_id:
                edges.append(
                    Edge(
                        source=src_id,
                        target=tgt[0],
                        type=EdgeType.NAVIGATES_TO,
                        subtype="framework.rails.render",
                        confidence=Confidence.INFERRED,
                        confidence_score=0.85,
                        origin=Origin.RESOLVER,
                        line=ev_line,
                    )
                )


def _resolve_erb_partial(
    raw_ref: str,
    cur_view: str,
    view_nodes: dict[str, tuple[str, NodeKind, int]],
) -> tuple[str, NodeKind, int] | None:
    cleaned = raw_ref.strip().strip("/")
    cands: list[str] = []
    if "/" in cleaned:
        parent, base = cleaned.rsplit("/", 1)
        if not base.startswith("_"):
            cands.append(f"{parent}/_{base}")
        cands.append(cleaned)
    else:
        cur_dir = cur_view.rsplit("/", 1)[0] if "/" in cur_view else ""
        if cur_dir:
            if not cleaned.startswith("_"):
                cands.append(f"{cur_dir}/_{cleaned}")
            cands.append(f"{cur_dir}/{cleaned}")
        if not cleaned.startswith("_"):
            cands.append(f"_{cleaned}")
        cands.append(cleaned)
    return next((view_nodes[c] for c in cands if c in view_nodes), None)


def _emit_erb_template_edges(
    erb_texts: dict[str, str],
    view_nodes: dict[str, tuple[str, NodeKind, int]],
    route_to_screen: dict[str, str],
    edges: list[Edge],
) -> None:
    for rel, text in sorted(erb_texts.items()):
        cur_view = _erb_view_name(rel)
        src_entry = view_nodes.get(cur_view)
        if src_entry is None:
            continue
        src_id, _, max_line = src_entry

        for m in _ERB_RENDER_STR_RE.finditer(text):
            tgt = _resolve_erb_partial(m.group(1), cur_view, view_nodes)
            if tgt is not None:
                edges.append(
                    Edge(
                        source=src_id,
                        target=tgt[0],
                        type=EdgeType.COMPOSES,
                        subtype="framework.erb.render",
                        confidence=Confidence.EXTRACTED,
                        confidence_score=1.0,
                        origin=Origin.RESOLVER,
                        line=_clamp(_line_of(text, m.start()), 1, max_line),
                    )
                )

        for m in _ERB_RENDER_IVAR_RE.finditer(text):
            ivar = m.group(1)
            sing = _singularize(ivar)
            plur = _pluralize(sing)
            tgt = view_nodes.get(f"{plur}/_{sing}") or view_nodes.get(f"shared/_{sing}")
            if tgt is not None:
                edges.append(
                    Edge(
                        source=src_id,
                        target=tgt[0],
                        type=EdgeType.COMPOSES,
                        subtype="framework.erb.render",
                        confidence=Confidence.INFERRED,
                        confidence_score=0.85,
                        origin=Origin.RESOLVER,
                        line=_clamp(_line_of(text, m.start()), 1, max_line),
                    )
                )

        for m in _ERB_LINK_TO_RE.finditer(text):
            rpath = canonicalize_path(m.group(1)) if m.group(1) else _helper_to_route_path(m.group(2) or "")
            tgt_screen = _match_route_to_screen(rpath, route_to_screen) if rpath else None
            if tgt_screen and tgt_screen != src_id:
                edges.append(
                    Edge(
                        source=src_id,
                        target=tgt_screen,
                        type=EdgeType.NAVIGATES_TO,
                        subtype="framework.erb.link",
                        confidence=Confidence.INFERRED,
                        confidence_score=0.85,
                        origin=Origin.RESOLVER,
                        line=_clamp(_line_of(text, m.start()), 1, max_line),
                    )
                )

        for m in _ERB_HREF_RE.finditer(text):
            rpath = canonicalize_path(m.group(1))
            tgt_screen = _match_route_to_screen(rpath, route_to_screen) if rpath else None
            if tgt_screen and tgt_screen != src_id:
                edges.append(
                    Edge(
                        source=src_id,
                        target=tgt_screen,
                        type=EdgeType.NAVIGATES_TO,
                        subtype="framework.erb.link",
                        confidence=Confidence.INFERRED,
                        confidence_score=0.85,
                        origin=Origin.RESOLVER,
                        line=_clamp(_line_of(text, m.start()), 1, max_line),
                    )
                )


def _emit_deduped_ruby_edges(store: GraphStore, idx: _RubyIndex, edges: list[Edge]) -> int:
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


def resolve_ruby_patterns(
    store: GraphStore,
    root: Path,
    files_by_lang: Mapping[str, Iterable[str]] | Iterable[str] | None = None,
) -> int:
    """Quét tệp Ruby/ERB để tạo nút SCREEN/WIDGET và cạnh NAVIGATES_TO/COMPOSES."""
    _clear_previous_ruby_links(store)
    root_resolved = Path(root).resolve()
    rb_files, erb_files = _select_ruby_and_erb_files(store, root_resolved, files_by_lang)
    if not erb_files:
        return 0

    erb_texts: dict[str, str] = {}
    for rel in erb_files:
        txt = _read_text_safe(root_resolved, rel)
        if txt and _ensure_erb_backing_file(store, root_resolved, rel, None):
            erb_texts[rel] = txt
    if not erb_texts:
        return 0

    rb_texts = {rel: txt for rel in rb_files if (txt := _read_text_safe(root_resolved, rel))}

    idx = _RubyIndex(store)
    erb_views_known = {_erb_view_name(rel) for rel in erb_texts if _erb_view_name(rel)}
    rendered_views, view_routes = _collect_erb_references(idx, rb_texts, erb_views_known)
    new_nodes: list[Node] = []
    edges: list[Edge] = []
    view_nodes, route_to_screen = _register_erb_nodes(
        idx, erb_texts, rendered_views, view_routes, new_nodes, edges
    )

    _emit_controller_erb_edges(idx, rb_texts, view_nodes, route_to_screen, edges)
    _emit_erb_template_edges(erb_texts, view_nodes, route_to_screen, edges)

    if new_nodes:
        store.add_nodes(new_nodes)
    return _emit_deduped_ruby_edges(store, idx, edges) if edges else 0
