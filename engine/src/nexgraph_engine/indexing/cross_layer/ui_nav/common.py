"""Kiểu dữ liệu, chỉ mục ký hiệu và bộ gom chung cho bộ phân giải UI/điều hướng.

Tách từ `ui_navigation_resolver.py`; xem docstring ở đó cho tổng quan.
"""
from __future__ import annotations

import posixpath
import re
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path
from nexgraph_engine.core.schema.enums import Confidence, NodeKind
from nexgraph_engine.indexing.index.discovery import is_test_path
from nexgraph_engine.storage.store.graph_store import GraphStore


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
_LANG_FAMILY_BY_EXT: dict[str, str] = {
    ".ts": "web", ".tsx": "web", ".mts": "web", ".cts": "web",
    ".js": "web", ".jsx": "web", ".mjs": "web", ".cjs": "web",
    ".vue": "web", ".svelte": "web", ".astro": "web",
    ".dart": "dart",
    ".kt": "jvm", ".kts": "jvm", ".java": "jvm", ".xml": "jvm",
    ".swift": "swift",
}
_NON_UI_LANGS = frozenset({
    "rust", "r", "pascal", "solidity", "c", "cpp", "go", "python", "ruby", "php", "csharp", "sql", "prisma", "shell",
})
_MAX_FILE_BYTES = 2 * 1024 * 1024
_SKIP_DIR_NAMES = frozenset({".git", ".nexgraph", "node_modules", "build", "dist", ".dart_tool", ".next"})

_JS_IMPORT_RE = re.compile(
    r"""import\s+(?:type\s+)?(?:([A-Za-z_$][A-Za-z0-9_$]*)\s*,\s*\{([^}]+)\}|\{([^}]+)\}|([A-Za-z_$][A-Za-z0-9_$]*))\s+from\s+['"]([^'"]+)['"]"""
)
_JS_LAZY_IMPORT_RE = re.compile(
    r"""(?:const|let|var)\s+([A-Z][A-Za-z0-9_$]*)\s*=\s*(?:React\.)?lazy\s*\(\s*\(\)\s*=>\s*import\s*\(\s*['"]([^'"]+)['"]"""
)


def _lang_family(rel: str) -> str | None:
    ext = posixpath.splitext(rel)[1].lower()
    return _LANG_FAMILY_BY_EXT.get(ext)


def _looks_like_props_type(name: str, kind: str) -> bool:
    if kind == NodeKind.TYPE.value:
        return True
    return name == "Props" or (name.endswith("Props") and kind in (NodeKind.CLASS.value, NodeKind.TYPE.value))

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
            "SELECT n.id_nut, n.loai_nut, n.nhan, n.dong_bat_dau, n.dong_ket_thuc, t.duong_dan_tuong_doi, t.ngon_ngu"
            " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE t.la_kiem_thu = 0 AND n.la_kiem_thu = 0"
            "   AND t.duong_dan_tuong_doi NOT LIKE '%://%' AND t.duong_dan_tuong_doi != '<external>'"
            " ORDER BY n.id_nut"
        ).fetchall()

        temp_syms: dict[str, list[_Sym]] = defaultdict(list)
        for r in rows:
            nid, kind, raw_label, start, end, rel, lang = (
                str(r[0]),
                str(r[1]),
                str(r[2]),
                r[3],
                r[4],
                str(r[5]),
                str(r[6]).lower(),
            )
            if is_test_path(rel) or lang in _NON_UI_LANGS:
                continue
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
            ) and not _looks_like_props_type(clean, kind):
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
        from_fam = _lang_family(from_rel)
        if from_fam is not None:
            same_fam = [c for c in cands if _lang_family(c.rel) == from_fam]
            if not same_fam:
                return None
            cands = same_fam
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
        bases: list[str] = []
        if spec.startswith("."):
            base_dir = posixpath.dirname(from_rel)
            bases.append(posixpath.normpath(posixpath.join(base_dir, spec)))
        elif spec.startswith(("@/", "~/")):
            tail = spec[2:]
            bases.extend([f"src/{tail}", tail])
            # Monorepo: `apps/web/src/...` hoặc `packages/ui/src/...`
            parts = from_rel.split("/")
            if len(parts) >= 2 and parts[0] in ("apps", "packages", "services"):
                bases.extend([f"{parts[0]}/{parts[1]}/src/{tail}", f"{parts[0]}/{parts[1]}/{tail}"])
        else:
            return None
        for joined in bases:
            candidates = [
                joined,
                *(f"{joined}{ext}" for ext in (".tsx", ".ts", ".jsx", ".js", ".vue", ".svelte", ".mts", ".mjs")),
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
            target = self._resolve_js_import_path(rel, m.group(5))
            if not target:
                continue
            if m.group(1):
                mapping[m.group(1)] = target
            named_block = m.group(2) or m.group(3)
            if named_block:
                for part in named_block.split(","):
                    cleaned = part.strip()
                    if cleaned.startswith("type "):
                        continue
                    ident = cleaned.split(" as ")[-1].strip()
                    if ident:
                        mapping[ident] = target
            if m.group(4):
                mapping[m.group(4)] = target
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
