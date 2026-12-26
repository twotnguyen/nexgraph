"""Bộ phân giải tĩnh mở rộng cho 5 framework lớn (W4.4, 0 USD, clean-room, tất định):

1. NestJS: `@Module({ imports, controllers, providers, exports })`, `@UseGuards`/`@UsePipes`/`@UseInterceptors`.
2. FastAPI: `Depends(dep_fn)`, `include_router(router_var, ...)`.
3. Express: chuỗi middleware `(app|router).(get|post|put|delete|patch|use)(path, mw1, mw2, handler)`.
4. Next.js App Router: `app/**/route.{ts,tsx,js,jsx}` (`GET`/`POST`...), `app/**/page.{ts,tsx,js,jsx}`, `'use server'`.
5. Flutter: `GoRoute(path, builder)`, `MaterialApp(routes: {...})`, `Provider`/`BlocProvider`/`ChangeNotifierProvider`/`Riverpod`.
"""
from __future__ import annotations

import logging
import re
from collections import defaultdict
from collections.abc import Iterable
from pathlib import Path

from nexgraph_engine.core.ids import node_id
from nexgraph_engine.core.paths import read_contained_text
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.indexing.cross_layer.jvm_resolver import resolve_jvm_patterns
from nexgraph_engine.indexing.cross_layer.php_resolver import resolve_php_patterns
from nexgraph_engine.indexing.cross_layer.ruby_resolver import resolve_ruby_patterns
from nexgraph_engine.indexing.cross_layer.swift_resolver import resolve_swift_patterns
from nexgraph_engine.indexing.cross_layer.ui_navigation_resolver import resolve_ui_navigation
from nexgraph_engine.indexing.graphify_ids import compute_id_graphify
from nexgraph_engine.indexing.routes.canonical import canonicalize_route
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, Node

logger = logging.getLogger(__name__)

_SCAN_LANGS = frozenset({
    "typescript",
    "javascript",
    "python",
    "dart",
    "vue",
    "kotlin",
    "java",
    "swift",
    "php",
    "ruby",
})
_MAX_FILE_BYTES = 2 * 1024 * 1024

# --- NestJS ---
_NEST_MODULE_HEAD_RE = re.compile(r"@Module\s*\(\s*\{")
_NEST_MODULE_LIST_RE = re.compile(
    r"\b(?:imports|controllers|providers|exports)\s*:\s*\[(?P<items>[\s\S]*?)\]",
    re.MULTILINE,
)
_NEST_PIPELINE_RE = re.compile(
    r"@(?P<dec>UseGuards|UsePipes|UseInterceptors|UseFilters)\s*\((?P<args>[^)]*)\)",
)
_IDENT_RE = re.compile(r"\b([A-Z][A-Za-z0-9_]*)\b")

# --- FastAPI ---
_FASTAPI_DEPENDS_RE = re.compile(r"\bDepends\s*\(\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\)")
_FASTAPI_INCLUDE_ROUTER_RE = re.compile(
    r"\b(?:app|router)\s*\.\s*include_router\s*\(\s*([A-Za-z_][A-Za-z0-9_.]*)"
)

# --- Express ---
_EXPRESS_ROUTE_CHAIN_RE = re.compile(
    r"\b(?:app|router)\s*\.\s*(?P<method>get|post|put|delete|patch|all|use)\s*\((?P<args>[^;\n]{1,400})\)",
    re.IGNORECASE,
)
_ARG_IDENT_RE = re.compile(r"^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)?$")

# --- Next.js App Router ---
_NEXT_ROUTE_FILE_RE = re.compile(r"(?:^|/)app(?P<subpath>(?:/[^/]+)*)/route\.(?:[cm]?[jt]sx?)$")
_NEXT_PAGE_FILE_RE = re.compile(r"(?:^|/)app(?P<subpath>(?:/[^/]+)*)/(?:page|layout)\.(?:[cm]?[jt]sx?)$")
_NEXT_HTTP_EXPORT_RE = re.compile(
    r"\bexport\s+(?:async\s+)?(?:function|const|let)\s+(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\b"
)
_NEXT_DEFAULT_EXPORT_RE = re.compile(
    r"\bexport\s+default\s+(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)?"
)
_USE_SERVER_RE = re.compile(r"""^[ \t]*['"]use server['"][ \t]*;?""", re.MULTILINE)
_NEXT_SERVER_ACTION_RE = re.compile(
    r"\bexport\s+async\s+function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\("
)

# --- Flutter ---
_FLUTTER_GOROUTE_RE = re.compile(r"\bGoRoute\s*\(")
_FLUTTER_ROUTE_PATH_RE = re.compile(r"""path\s*:\s*['"]([^'"]+)['"]""")
_FLUTTER_BUILDER_WIDGET_RE = re.compile(
    r"\b(?:builder|pageBuilder)\s*:\s*\([^)]*\)\s*(?:=>|\{[\s\S]{0,120}?return)\s*(?:const\s+)?([A-Z][A-Za-z0-9_]*)\s*\("
)
_FLUTTER_MAT_ROUTES_RE = re.compile(
    r"""['"](/[^'"]*)['"]\s*:\s*\([^)]*\)\s*(?:=>|\{[\s\S]{0,80}?return)\s*(?:const\s+)?([A-Z][A-Za-z0-9_]*)\s*\("""
)
_FLUTTER_PROVIDER_RE = re.compile(
    r"\b(?:BlocProvider|ChangeNotifierProvider|Provider|StateNotifierProvider|FutureProvider|StreamProvider)"
    r"(?:<\s*([A-Z][A-Za-z0-9_]*)[^>]*>)?\s*(?:\.[A-Za-z0-9_]+)?\s*\(",
    re.MULTILINE,
)


def _balanced_paren_body(text: str, open_index: int, limit: int = 600) -> str | None:
    """Thân trong cặp ngoặc khớp bắt đầu tại open_index (vị trí '('), tối đa limit ký tự; None nếu không cân bằng trong hạn."""
    depth = 0
    start = open_index + 1
    for i in range(start, min(len(text), start + limit)):
        ch = text[i]
        if ch == "(":
            depth += 1
        elif ch == ")":
            if depth == 0:
                return text[start:i]
            depth -= 1
    return None
_FLUTTER_CREATE_TARGET_RE = re.compile(
    r"\b(?:create|value|builder)\s*:\s*(?:\([^)]*\)\s*=>\s*)?(?:const\s+)?([A-Z][A-Za-z0-9_]*)\s*\("
)
_FLUTTER_SKIP_TYPES = frozenset({
    "BuildContext", "Widget", "Key", "MaterialPage", "CustomTransitionPage",
    "NoTransitionPage", "Scaffold", "Container", "Center", "Column", "Row",
    "Text", "SizedBox", "Padding", "SafeArea", "Navigator",
})


def _read_text_safe(root: Path, rel: str) -> str | None:
    try:
        _, text = read_contained_text(root, rel, max_bytes=_MAX_FILE_BYTES)
        return text
    except (OSError, ValueError):
        return None


def _line_of_offset(text: str, offset: int) -> int:
    return text.count("\n", 0, max(0, offset)) + 1


def _load_symbol_index(store: GraphStore) -> tuple[
    dict[str, tuple[str | None, list[tuple[str, str, str, int, int]]]],
    dict[str, list[tuple[str, str, str]]],
]:
    """Tải bảng tra cứu nhanh nút theo tệp và theo tên ký hiệu đơn (sắp tất định theo `id_nut`)."""
    by_file: dict[str, tuple[str | None, list[tuple[str, str, str, int, int]]]] = {}
    file_ids: dict[str, str] = {}
    file_syms: dict[str, list[tuple[str, str, str, int, int]]] = defaultdict(list)
    by_name: dict[str, list[tuple[str, str, str]]] = defaultdict(list)

    rows = store.conn.execute(
        "SELECT n.id_nut, n.loai_nut, n.nhan, n.dong_bat_dau, n.dong_ket_thuc, t.duong_dan_tuong_doi"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.duong_dan_tuong_doi NOT LIKE '%://%' AND t.duong_dan_tuong_doi != '<external>'"
        " ORDER BY n.id_nut"
    ).fetchall()

    for r in rows:
        nid, kind, raw_label, start, end, rel = str(r[0]), str(r[1]), str(r[2]), r[3], r[4], str(r[5])
        clean = raw_label.removesuffix("()")
        if kind == NodeKind.FILE.value:
            file_ids[rel] = nid
            continue
        if start is not None and end is not None:
            file_syms[rel].append((nid, kind, clean, int(start), int(end)))
        if kind in (NodeKind.CLASS.value, NodeKind.TYPE.value, NodeKind.FUNCTION.value, NodeKind.METHOD.value, NodeKind.VARIABLE.value):
            by_name[clean].append((nid, rel, kind))

    for rel in set(file_ids) | set(file_syms):
        syms = file_syms.get(rel, [])
        syms.sort(key=lambda item: (item[4] - item[3], item[3], item[0]))
        by_file[rel] = (file_ids.get(rel), syms)

    return by_file, by_name


def _enclosing_symbol(
    file_entry: tuple[str | None, list[tuple[str, str, str, int, int]]],
    line: int,
    *,
    preferred_kinds: tuple[str, ...] = (NodeKind.FUNCTION.value, NodeKind.METHOD.value, NodeKind.CLASS.value),
    preferred_name: str | None = None,
) -> tuple[str | None, int]:
    fid, syms = file_entry
    if preferred_name:
        for nid, _kind, clean, start, end in syms:
            if clean == preferred_name:
                return nid, min(max(line, start), end)
    for nid, kind, _clean, start, end in syms:
        if kind in preferred_kinds and start <= line <= end:
            return nid, line
    # Cho decorator ngay phía trên class/method/function (tối đa 8 dòng trước)
    best: tuple[int, str, int] | None = None
    for nid, kind, _clean, start, _end in syms:
        if kind in preferred_kinds and 0 <= start - line <= 8:
            cand = (start - line, nid, start)
            if best is None or cand[0] < best[0]:
                best = cand
    if best is not None:
        return best[1], best[2]
    if fid is not None:
        return fid, max(1, line)
    return None, max(1, line)


def _resolve_target(
    name: str,
    rel: str,
    by_name: dict[str, list[tuple[str, str, str]]],
    *,
    prefer_kinds: tuple[str, ...] | None = None,
) -> str | None:
    short = name.rsplit(".", 1)[-1].strip()
    if not short:
        return None
    cands = by_name.get(short, [])
    if not cands:
        return None
    if prefer_kinds:
        filtered = [c for c in cands if c[2] in prefer_kinds]
        if filtered:
            cands = filtered
    # Ưu tiên cùng tệp hoặc cùng thư mục, nếu vẫn duy nhất thì chọn
    same_file = [c for c in cands if c[1] == rel]
    if len(same_file) == 1:
        return same_file[0][0]
    if len(cands) == 1:
        return cands[0][0]
    parent = rel.rpartition("/")[0]
    same_dir = [c for c in cands if c[1].rpartition("/")[0] == parent]
    if len(same_dir) == 1:
        return same_dir[0][0]
    return None


def _next_route_path(subpath: str) -> str:
    """Chuyển subpath Next.js App Router (`/users/[id]/(group)/[[...slug]]`) thành đường dẫn chuẩn."""
    parts: list[str] = []
    for seg in subpath.split("/"):
        if not seg:
            continue
        # Route group `(marketing)` không xuất hiện trong URL
        if seg.startswith("(") and seg.endswith(")"):
            continue
        if seg.startswith("[") and seg.endswith("]"):
            parts.append("{}")
        else:
            parts.append(seg)
    return "/" + "/".join(parts)


def _clear_previous_framework_links(store: GraphStore) -> None:
    store.conn.execute("DELETE FROM canh WHERE loai_con LIKE 'framework.%'")
    store.conn.execute("DELETE FROM nut WHERE loai_nut = 'route' AND ten_day_du LIKE '__fw_route__%'")


def _balanced_brace_body(text: str, open_idx: int, limit: int = 8000) -> tuple[str, int] | None:
    """Đọc nội dung bên trong `{ ... }` cân bằng (bỏ qua chuỗi & chú thích), tránh cắt cụt tại `}` lồng nhau."""
    depth = 0
    quote: str | None = None
    escaped = False
    n = min(len(text), open_idx + limit)
    i = open_idx
    while i < n:
        ch = text[i]
        if escaped:
            escaped = False
            i += 1
            continue
        if quote is not None:
            if ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
            i += 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "/":
            nl = text.find("\n", i + 2)
            i = n if nl == -1 else nl + 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            end = text.find("*/", i + 2)
            i = n if end == -1 else end + 2
            continue
        if ch in ("'", '"', "`"):
            quote = ch
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return text[open_idx + 1 : i], i
        i += 1
    return None


def _is_nextjs_project_root(root: Path, files: list[tuple[str, str]]) -> bool:
    """Xác định kho có phải dự án Next.js thật không (tránh SolidJS/SvelteKit/Astro tạo route Next.js giả)."""
    for cfg in ("next.config.js", "next.config.mjs", "next.config.ts", "next.config.cjs"):
        if (root / cfg).is_file():
            return True
    saw_pkg_json = False
    pkg_candidates: list[Path] = [root / "package.json"]
    for sub in ("apps", "packages", "web", "frontend"):
        d = root / sub
        if d.is_dir() and not d.is_symlink():
            if (d / "package.json").is_file():
                pkg_candidates.append(d / "package.json")
            try:
                for child in sorted(d.iterdir()):
                    if child.is_dir() and not child.is_symlink() and (child / "package.json").is_file():
                        pkg_candidates.append(child / "package.json")
            except OSError:
                pass
    import json as _json

    for pkg_path in pkg_candidates:
        if not pkg_path.is_file() or pkg_path.is_symlink():
            continue
        saw_pkg_json = True
        try:
            data = _json.loads(pkg_path.read_text(encoding="utf-8", errors="replace"))
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict):
            continue
        for sec in ("dependencies", "devDependencies", "peerDependencies"):
            deps = data.get(sec)
            if isinstance(deps, dict) and "next" in deps:
                return True
    # Nếu có `package.json` nhưng hoàn toàn không khai báo `"next"` (vd SolidJS/Astro/Vite SPA) -> không phải Next.js.
    if saw_pkg_json:
        return False
    # Fixture tối giản không có `package.json`: cho phép khi có tệp cấu trúc Next.js App Router.
    return any(_NEXT_ROUTE_FILE_RE.search(rel) or _NEXT_PAGE_FILE_RE.search(rel) for rel, _ in files)


def _extract_nestjs(
    rel: str,
    text: str,
    file_entry: tuple[str | None, list[tuple[str, str, str, int, int]]],
    by_name: dict[str, list[tuple[str, str, str]]],
    edges: list[Edge],
) -> None:
    if "@Module" in text:
        for m in _NEST_MODULE_HEAD_RE.finditer(text):
            blk = _balanced_brace_body(text, m.end() - 1)
            if blk is None:
                continue
            body, close_idx = blk
            mod_line = _line_of_offset(text, close_idx + 1)
            src_id, ev_line = _enclosing_symbol(
                file_entry, mod_line, preferred_kinds=(NodeKind.CLASS.value,)
            )
            if src_id is None:
                continue
            for lm in _NEST_MODULE_LIST_RE.finditer(body):
                for ident in _IDENT_RE.findall(lm.group("items")):
                    target_id = _resolve_target(ident, rel, by_name, prefer_kinds=(NodeKind.CLASS.value,))
                    if target_id and target_id != src_id:
                        edges.append(
                            Edge(
                                source=src_id,
                                target=target_id,
                                type=EdgeType.REFERENCES,
                                subtype="framework.nestjs.module",
                                confidence=Confidence.EXTRACTED,
                                confidence_score=0.95,
                                origin=Origin.RESOLVER,
                                line=ev_line,
                            )
                        )

    for m in _NEST_PIPELINE_RE.finditer(text):
        line = _line_of_offset(text, m.start())
        src_id, ev_line = _enclosing_symbol(
            file_entry,
            line,
            preferred_kinds=(NodeKind.METHOD.value, NodeKind.FUNCTION.value, NodeKind.CLASS.value),
        )
        if src_id is None:
            continue
        for ident in _IDENT_RE.findall(m.group("args")):
            target_id = _resolve_target(ident, rel, by_name, prefer_kinds=(NodeKind.CLASS.value, NodeKind.FUNCTION.value))
            if target_id and target_id != src_id:
                edges.append(
                    Edge(
                        source=src_id,
                        target=target_id,
                        type=EdgeType.USES_TYPE,
                        subtype=f"framework.nestjs.{m.group('dec').lower()}",
                        confidence=Confidence.EXTRACTED,
                        confidence_score=0.9,
                        origin=Origin.RESOLVER,
                        line=ev_line,
                    )
                )


def _extract_fastapi(
    rel: str,
    text: str,
    file_entry: tuple[str | None, list[tuple[str, str, str, int, int]]],
    by_name: dict[str, list[tuple[str, str, str]]],
    edges: list[Edge],
) -> None:
    if "Depends" in text:
        for m in _FASTAPI_DEPENDS_RE.finditer(text):
            line = _line_of_offset(text, m.start())
            src_id, ev_line = _enclosing_symbol(file_entry, line)
            if src_id is None:
                continue
            target_id = _resolve_target(
                m.group(1), rel, by_name, prefer_kinds=(NodeKind.FUNCTION.value, NodeKind.CLASS.value, NodeKind.METHOD.value)
            )
            if target_id and target_id != src_id:
                edges.append(
                    Edge(
                        source=src_id,
                        target=target_id,
                        type=EdgeType.CALLS,
                        subtype="framework.fastapi.depends",
                        confidence=Confidence.EXTRACTED,
                        confidence_score=0.95,
                        origin=Origin.RESOLVER,
                        line=ev_line,
                    )
                )

    if "include_router" in text:
        for m in _FASTAPI_INCLUDE_ROUTER_RE.finditer(text):
            line = _line_of_offset(text, m.start())
            src_id, ev_line = _enclosing_symbol(file_entry, line)
            if src_id is None:
                continue
            target_id = _resolve_target(m.group(1), rel, by_name)
            if target_id and target_id != src_id:
                edges.append(
                    Edge(
                        source=src_id,
                        target=target_id,
                        type=EdgeType.REFERENCES,
                        subtype="framework.fastapi.include_router",
                        confidence=Confidence.INFERRED,
                        confidence_score=0.85,
                        origin=Origin.RESOLVER,
                        line=ev_line,
                    )
                )


def _extract_express(
    rel: str,
    text: str,
    file_entry: tuple[str | None, list[tuple[str, str, str, int, int]]],
    by_name: dict[str, list[tuple[str, str, str]]],
    edges: list[Edge],
) -> None:
    for m in _EXPRESS_ROUTE_CHAIN_RE.finditer(text):
        raw_args = m.group("args")
        parts = [p.strip() for p in raw_args.split(",") if p.strip()]
        if len(parts) < 2:
            continue
        # Bỏ đối số đầu tiên nếu là đường dẫn chuỗi
        handler_parts = parts[1:] if parts[0].startswith(("'", '"', "`", "/")) else parts
        resolved_chain: list[str] = []
        for p in handler_parts:
            if not _ARG_IDENT_RE.match(p):
                continue
            tid = _resolve_target(
                p, rel, by_name, prefer_kinds=(NodeKind.FUNCTION.value, NodeKind.METHOD.value, NodeKind.VARIABLE.value)
            )
            if tid:
                resolved_chain.append(tid)
        if not resolved_chain:
            continue
        line = _line_of_offset(text, m.start())
        src_id, ev_line = _enclosing_symbol(file_entry, line)
        if src_id is not None:
            for tid in resolved_chain:
                if tid != src_id:
                    edges.append(
                        Edge(
                            source=src_id,
                            target=tid,
                            type=EdgeType.CALLS,
                            subtype="framework.express.middleware",
                            confidence=Confidence.EXTRACTED,
                            confidence_score=0.9,
                            origin=Origin.RESOLVER,
                            line=ev_line,
                        )
                    )
        # Nối chuỗi middleware: mw1 -> mw2 -> handler (chỉ khi src của middleware nằm trong tệp)
        for prev_id, next_id in zip(resolved_chain, resolved_chain[1:], strict=False):
            if prev_id != next_id:
                prev_row = next((s for s in file_entry[1] if s[0] == prev_id), None)
                if prev_row is not None:
                    edges.append(
                        Edge(
                            source=prev_id,
                            target=next_id,
                            type=EdgeType.CALLS,
                            subtype="framework.express.chain",
                            confidence=Confidence.INFERRED,
                            confidence_score=0.85,
                            origin=Origin.RESOLVER,
                            line=prev_row[3],
                        )
                    )


def _extract_nextjs(
    rel: str,
    text: str,
    file_entry: tuple[str | None, list[tuple[str, str, str, int, int]]],
    new_nodes: list[Node],
    created_routes: set[str],
    edges: list[Edge],
) -> None:
    fid = file_entry[0]
    if fid is None:
        return

    route_match = _NEXT_ROUTE_FILE_RE.search(rel)
    if route_match:
        raw_next_path = _next_route_path(route_match.group("subpath"))
        for hm in _NEXT_HTTP_EXPORT_RE.finditer(text):
            method = hm.group(1).upper()
            line = _line_of_offset(text, hm.start())
            src_id, ev_line = _enclosing_symbol(file_entry, line, preferred_name=method)
            if src_id is None:
                continue
            cr = canonicalize_route(method, raw_next_path)
            canon = cr.path if cr is not None else raw_next_path
            rkey = cr.key if cr is not None else f"__fw_route__NEXT_ROUTE__{method}__{canon}"
            rid = node_id(rel, rkey, NodeKind.ROUTE)
            if rid not in created_routes:
                created_routes.add(rid)
                new_nodes.append(
                    Node(
                        id=rid,
                        kind=NodeKind.ROUTE,
                        label=f"{method} {canon}"[:255],
                        qualified_name=rkey,
                        file=rel,
                        line_start=max(1, line),
                        line_end=max(1, line),
                        origin=Origin.AST,
                        id_graphify=compute_id_graphify(rel, rkey, NodeKind.ROUTE),
                    )
                )
                edges.append(Edge(source=fid, target=rid, type=EdgeType.DEFINES, origin=Origin.AST))
            edges.append(
                Edge(
                    source=src_id,
                    target=rid,
                    type=EdgeType.HANDLES,
                    subtype="framework.nextjs.route",
                    confidence=Confidence.EXTRACTED,
                    confidence_score=1.0,
                    origin=Origin.AST,
                    line=ev_line,
                )
            )

    page_match = _NEXT_PAGE_FILE_RE.search(rel)
    if page_match:
        canon = _next_route_path(page_match.group("subpath"))
        dm = _NEXT_DEFAULT_EXPORT_RE.search(text)
        line = _line_of_offset(text, dm.start()) if dm else 1
        fn_name = dm.group(1) if dm and dm.group(1) else None
        src_id, ev_line = _enclosing_symbol(file_entry, line, preferred_name=fn_name)
        if src_id is not None:
            rkey = f"__fw_route__NEXT_PAGE__{canon}"
            rid = node_id(rel, rkey, NodeKind.ROUTE)
            if rid not in created_routes:
                created_routes.add(rid)
                new_nodes.append(
                    Node(
                        id=rid,
                        kind=NodeKind.ROUTE,
                        label=f"PAGE {canon}"[:255],
                        qualified_name=rkey,
                        file=rel,
                        line_start=max(1, line),
                        line_end=max(1, line),
                        origin=Origin.AST,
                        id_graphify=compute_id_graphify(rel, rkey, NodeKind.ROUTE),
                    )
                )
                edges.append(Edge(source=fid, target=rid, type=EdgeType.DEFINES, origin=Origin.AST))
            edges.append(
                Edge(
                    source=src_id,
                    target=rid,
                    type=EdgeType.HANDLES,
                    subtype="framework.nextjs.page",
                    confidence=Confidence.EXTRACTED,
                    confidence_score=1.0,
                    origin=Origin.AST,
                    line=ev_line,
                )
            )

    if _USE_SERVER_RE.search(text):
        for am in _NEXT_SERVER_ACTION_RE.finditer(text):
            action_name = am.group(1)
            line = _line_of_offset(text, am.start())
            src_id, ev_line = _enclosing_symbol(file_entry, line, preferred_name=action_name)
            if src_id is None:
                continue
            rkey = f"__fw_route__NEXT_ACTION__{rel}::{action_name}"
            rid = node_id(rel, rkey, NodeKind.ROUTE)
            if rid not in created_routes:
                created_routes.add(rid)
                new_nodes.append(
                    Node(
                        id=rid,
                        kind=NodeKind.ROUTE,
                        label=f"ACTION {action_name}"[:255],
                        qualified_name=rkey,
                        file=rel,
                        line_start=max(1, line),
                        line_end=max(1, line),
                        origin=Origin.AST,
                        id_graphify=compute_id_graphify(rel, rkey, NodeKind.ROUTE),
                    )
                )
                edges.append(Edge(source=fid, target=rid, type=EdgeType.DEFINES, origin=Origin.AST))
            edges.append(
                Edge(
                    source=src_id,
                    target=rid,
                    type=EdgeType.HANDLES,
                    subtype="framework.nextjs.server_action",
                    confidence=Confidence.EXTRACTED,
                    confidence_score=0.95,
                    origin=Origin.AST,
                    line=ev_line,
                )
            )


def _extract_flutter(
    rel: str,
    text: str,
    file_entry: tuple[str | None, list[tuple[str, str, str, int, int]]],
    by_name: dict[str, list[tuple[str, str, str]]],
    new_nodes: list[Node],
    created_routes: set[str],
    edges: list[Edge],
) -> None:
    fid = file_entry[0]
    if fid is None:
        return

    # 1. GoRouter / GoRoute
    if "GoRoute" in text:
        for m in _FLUTTER_GOROUTE_RE.finditer(text):
            body = _balanced_paren_body(text, m.end() - 1)
            if body is None:
                continue
            pm = _FLUTTER_ROUTE_PATH_RE.search(body)
            wm = _FLUTTER_BUILDER_WIDGET_RE.search(body)
            if not wm:
                continue
            widget_name = wm.group(1)
            if widget_name in _FLUTTER_SKIP_TYPES:
                continue
            line = _line_of_offset(text, m.start())
            src_id, ev_line = _enclosing_symbol(file_entry, line)
            target_id = _resolve_target(widget_name, rel, by_name, prefer_kinds=(NodeKind.CLASS.value,))
            if src_id and target_id and target_id != src_id:
                edges.append(
                    Edge(
                        source=src_id,
                        target=target_id,
                        type=EdgeType.REFERENCES,
                        subtype="framework.flutter.goroute",
                        confidence=Confidence.EXTRACTED,
                        confidence_score=0.95,
                        origin=Origin.RESOLVER,
                        line=ev_line,
                    )
                )
            if pm:
                rpath = pm.group(1)
                rkey = f"__fw_route__FLUTTER__{rpath}"
                rid = node_id(rel, rkey, NodeKind.ROUTE)
                if rid not in created_routes:
                    created_routes.add(rid)
                    new_nodes.append(
                        Node(
                            id=rid,
                            kind=NodeKind.ROUTE,
                            label=f"ROUTE {rpath}"[:255],
                            qualified_name=rkey,
                            file=rel,
                            line_start=max(1, line),
                            line_end=max(1, line),
                            origin=Origin.AST,
                            id_graphify=compute_id_graphify(rel, rkey, NodeKind.ROUTE),
                        )
                    )
                    edges.append(Edge(source=fid, target=rid, type=EdgeType.DEFINES, origin=Origin.AST))
                if target_id:
                    t_row = store_line = 1
                    del t_row
                    edges.append(
                        Edge(
                            source=src_id or fid,
                            target=rid,
                            type=EdgeType.HANDLES,
                            subtype="framework.flutter.goroute",
                            confidence=Confidence.EXTRACTED,
                            confidence_score=0.95,
                            origin=Origin.RESOLVER,
                            line=ev_line if src_id else store_line,
                        )
                    )

    # 2. MaterialApp routes map
    if "routes" in text:
        for m in _FLUTTER_MAT_ROUTES_RE.finditer(text):
            widget_name = m.group(2)
            if widget_name in _FLUTTER_SKIP_TYPES:
                continue
            line = _line_of_offset(text, m.start())
            src_id, ev_line = _enclosing_symbol(file_entry, line)
            target_id = _resolve_target(widget_name, rel, by_name, prefer_kinds=(NodeKind.CLASS.value,))
            if src_id and target_id and target_id != src_id:
                edges.append(
                    Edge(
                        source=src_id,
                        target=target_id,
                        type=EdgeType.REFERENCES,
                        subtype="framework.flutter.material_route",
                        confidence=Confidence.EXTRACTED,
                        confidence_score=0.9,
                        origin=Origin.RESOLVER,
                        line=ev_line,
                    )
                )

    _extract_flutter_providers(rel, text, file_entry, by_name, edges)


def _extract_flutter_providers(
    rel: str,
    text: str,
    file_entry: tuple[str | None, list[tuple[str, str, str, int, int]]],
    by_name: dict[str, list[tuple[str, str, str]]],
    edges: list[Edge],
) -> None:
    """Provider/BlocProvider/Riverpod: nối symbol chứa tới type được tạo/cung cấp."""
    if "Provider" not in text:
        return
    for m in _FLUTTER_PROVIDER_RE.finditer(text):
        body = _balanced_paren_body(text, m.end() - 1, limit=300)
        if body is None:
            continue
        line = _line_of_offset(text, m.start())
        src_id, ev_line = _enclosing_symbol(file_entry, line)
        if src_id is None:
            continue
        candidates: list[str] = []
        if m.group(1):
            candidates.append(m.group(1))
        for cm in _FLUTTER_CREATE_TARGET_RE.finditer(body):
            candidates.append(cm.group(1))
        seen: set[str] = set()
        for cname in candidates:
            if cname in _FLUTTER_SKIP_TYPES or cname in seen:
                continue
            seen.add(cname)
            target_id = _resolve_target(cname, rel, by_name, prefer_kinds=(NodeKind.CLASS.value,))
            if target_id and target_id != src_id:
                edges.append(
                    Edge(
                        source=src_id,
                        target=target_id,
                        type=EdgeType.REFERENCES,
                        subtype="framework.flutter.provider",
                        confidence=Confidence.INFERRED,
                        confidence_score=0.9,
                        origin=Origin.RESOLVER,
                        line=ev_line,
                    )
                )


def link_framework_patterns(
    store: GraphStore,
    root: Path,
    rel_paths: Iterable[str] | None = None,
) -> int:
    """Quét và liên kết mẫu kiến trúc cho NestJS, FastAPI, Express, Next.js và Flutter (tất định)."""
    del rel_paths  # đồng bộ toàn kho nhanh trong vài ms để khớp 100% giữa full index và refresh
    root = Path(root).resolve()
    files = [
        (str(r[0]), str(r[1]))
        for r in store.conn.execute("SELECT duong_dan_tuong_doi, ngon_ngu FROM tep ORDER BY duong_dan_tuong_doi")
        if str(r[1]) in _SCAN_LANGS and "://" not in str(r[0]) and str(r[0]) != "<external>"
    ]
    _clear_previous_framework_links(store)
    added_edges = 0
    if files:
        by_file, by_name = _load_symbol_index(store)
        existing_route_ids = {
            str(r[0]) for r in store.conn.execute("SELECT id_nut FROM nut WHERE loai_nut = 'route'")
        }
        new_nodes: list[Node] = []
        edges: list[Edge] = []

        is_nextjs_repo = _is_nextjs_project_root(root, files)
        for rel, lang in files:
            text = _read_text_safe(root, rel)
            if not text:
                continue
            file_entry = by_file.get(rel, (None, []))
            if lang in ("typescript", "javascript"):
                _extract_nestjs(rel, text, file_entry, by_name, edges)
                _extract_express(rel, text, file_entry, by_name, edges)
                if is_nextjs_repo and "solid-js" not in text and "@solidjs/" not in text:
                    _extract_nextjs(rel, text, file_entry, new_nodes, existing_route_ids, edges)
            elif lang == "python":
                _extract_fastapi(rel, text, file_entry, by_name, edges)
            elif lang == "dart":
                _extract_flutter(rel, text, file_entry, by_name, new_nodes, existing_route_ids, edges)

        if new_nodes:
            store.add_nodes(new_nodes)
        if edges:
            # Khử trùng lặp tất định theo khóa (source, target, type, subtype, line)
            deduped: list[Edge] = []
            seen_keys: set[tuple[str, str, str, str | None, int | None]] = set()
            for e in edges:
                key = (e.source, e.target, e.type.value, e.subtype, e.line)
                if key in seen_keys:
                    continue
                seen_keys.add(key)
                deduped.append(e)
            store.add_edges(deduped)
            added_edges = len(deduped)

    ui_edges = resolve_ui_navigation(store, root)
    jvm_edges = resolve_jvm_patterns(store, root)
    php_edges = resolve_php_patterns(store, root)
    swift_edges = resolve_swift_patterns(store, root)
    ruby_edges = resolve_ruby_patterns(store, root)
    return added_edges + ui_edges + jvm_edges + php_edges + swift_edges + ruby_edges
