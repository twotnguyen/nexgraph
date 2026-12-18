"""Liên kết tĩnh HTTP client (`HTTP_CALLS`) ↔ server (`HANDLES`) qua nút `route` chuẩn hoá (W2.6 & 2C).

- Trong cùng kho: nếu có handler server cho `route_key = __route__<METHOD>__<canon_path>`, cả `HANDLES`
  lẫn `HTTP_CALLS` cùng nối vào MỘT nút `route` chuẩn hoá (để `flows` và `impact` duyệt thẳng
  `caller --HTTP_CALLS--> route <--HANDLES-- handler`).
- Kho chỉ có client (Frontend riêng): tạo nút `route` mang đúng `ten_day_du = __route__<METHOD>__<canon_path>`
  để `global_graph/link.py::link_http_routes()` khớp xuyên kho với Backend.
- Nếu nhiều handler server cùng phục vụ cùng một `route_key`, các cạnh `HTTP_CALLS` gắn `AMBIGUOUS`.
"""
from __future__ import annotations

import logging
import os
import re
from collections import defaultdict
from collections.abc import Iterable
from dataclasses import replace
from pathlib import Path

from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.paths import read_contained_text
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.indexing.graphify_ids import compute_id_graphify
from nexgraph_engine.indexing.routes.client_http import HttpCallSite, extract_client_http_calls
from nexgraph_engine.indexing.routes.server_http import (
    HttpRouteHandler,
    route_middleware_signature,
    extract_go_project_routes,
    extract_server_http_routes,
)
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, Node

logger = logging.getLogger(__name__)

_HTTP_SCAN_LANGS = frozenset({
    "typescript", "javascript", "python", "dart", "csharp", "java", "kotlin", "go", "php", "swift", "ruby", "rust", "yaml", "json",
})
_MAX_HTTP_FILE_BYTES = 2 * 1024 * 1024


def _file_nodes_by_line(store: GraphStore, rel_path: str) -> tuple[str | None, list[tuple[str, str, int, int]]]:
    """Trả `(file_node_id, [(id_nut, label, line_start, line_end)])` sắp theo khoảng hẹp nhất trước."""
    rows = store.conn.execute(
        "SELECT n.id_nut, n.loai_nut, n.nhan, n.dong_bat_dau, n.dong_ket_thuc"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.duong_dan_tuong_doi = ?",
        (rel_path,),
    ).fetchall()
    fid: str | None = None
    callables: list[tuple[str, str, int, int]] = []
    for r in rows:
        nid, kind, label, start, end = str(r[0]), str(r[1]), str(r[2]), r[3], r[4]
        if kind == NodeKind.FILE.value:
            fid = nid
        elif kind in (NodeKind.FUNCTION.value, NodeKind.METHOD.value) and start is not None and end is not None:
            callables.append((nid, label.removesuffix("()"), int(start), int(end)))
    callables.sort(key=lambda item: (item[3] - item[2], item[2]))
    return fid, callables


def _cross_file_controller_index(
    store: GraphStore,
) -> tuple[dict[tuple[str, str], tuple[str, int]], dict[str, tuple[str, int]]]:
    """Lập chỉ mục `(ClassName, methodName) -> (node_id, line_start)` và `ClassName -> (node_id, line_start)`."""
    by_method: dict[tuple[str, str], tuple[str, int]] = {}
    by_class: dict[str, tuple[str, int]] = {}
    rows = store.conn.execute(
        "SELECT id_nut, loai_nut, nhan, ten_day_du, dong_bat_dau"
        " FROM nut WHERE loai_nut IN ('class', 'method', 'function')"
        " ORDER BY id_nut"
    ).fetchall()
    for r in rows:
        nid, kind, label, qname, start = str(r[0]), str(r[1]), str(r[2]), str(r[3]), int(r[4] or 1)
        clean_lbl = label.removesuffix("()")
        if kind == NodeKind.CLASS.value:
            by_class.setdefault(clean_lbl, (nid, max(1, start)))
            if "." in qname:
                by_class.setdefault(qname, (nid, max(1, start)))
        elif kind == NodeKind.METHOD.value and "." in qname:
            full_owner = qname.rsplit(".", 1)[0]
            owner = full_owner.rsplit(".", 1)[-1]
            by_method.setdefault((full_owner, clean_lbl), (nid, max(1, start)))
            by_method.setdefault((owner, clean_lbl), (nid, max(1, start)))
    return by_method, by_class


def _enclosing_node(
    fid: str | None,
    callables: list[tuple[str, str, int, int]],
    line: int,
    *,
    preferred_name: str | None = None,
) -> tuple[str | None, int]:
    """Chọn nút bao hàm dòng `line` (trả `(node_id, evidence_line_in_range)` thoả RB22)."""
    if preferred_name:
        for nid, label, start, end in callables:
            if label == preferred_name:
                clamped = min(max(line, start), end)
                return nid, clamped
    for nid, _label, start, end in callables:
        if start <= line <= end:
            return nid, line
    if fid is not None:
        return fid, max(1, line)
    return None, max(1, line)


def _clear_previous_http_links(store: GraphStore) -> None:
    """Dọn cạnh HTTP_CALLS/HANDLES cũ (trên toàn kho hoặc trước khi dựng lại toàn phần) và nút route mồ côi."""
    store.conn.execute("DELETE FROM canh WHERE loai_canh IN ('HTTP_CALLS', 'HANDLES')")
    store.conn.execute(
        "DELETE FROM nut WHERE loai_nut = 'route' AND ten_day_du LIKE '__route__%'"
    )


def _read_text_safe(root: Path, rel: str) -> str | None:
    try:
        _, text = read_contained_text(root, rel, max_bytes=_MAX_HTTP_FILE_BYTES)
        return text
    except (OSError, ValueError):
        return None


def _match_server_routes(
    call: HttpCallSite,
    routes_by_key: dict[str, list[str]],
    routes_by_path: dict[str, list[tuple[str, str]]],
) -> list[tuple[str, Confidence, float, str]]:
    """Khớp lời gọi client với danh sách `route_node_id` của server trong cùng kho."""
    exact = routes_by_key.get(call.route_key, [])
    if exact:
        if len(exact) > 1:
            score = round(0.9 / len(exact), 4)
            return [(rid, Confidence.AMBIGUOUS, score, "http.client_ambiguous") for rid in exact]
        return [(exact[0], Confidence.EXTRACTED, 0.9, "http.client_exact")]

    # Khớp theo `ANY` method hoặc path trùng khác method khi client dùng method `ANY`
    any_key = f"__route__ANY__{call.canon_path}"
    if call.method == "ANY":
        cands = [rid for _m, rid in routes_by_path.get(call.canon_path, [])]
    else:
        cands = routes_by_key.get(any_key, [])
    if not cands:
        return []
    if len(cands) > 1:
        score = round(0.7 / len(cands), 4)
        return [(rid, Confidence.AMBIGUOUS, score, "http.client_ambiguous") for rid in cands]
    return [(cands[0], Confidence.INFERRED, 0.7, "http.client_method_any")]


def _resolve_server_handler_source(
    h: HttpRouteHandler,
    ctrl_methods: dict[tuple[str, str], tuple[str, int]],
    ctrl_classes: dict[str, tuple[str, int]],
    lookup_file,
) -> tuple[str | None, int]:
    if h.handler_owner:
        dotted_owner = h.handler_owner.replace("::", ".")
        short_owner = dotted_owner.rsplit(".", 1)[-1]
        hit = (
            (ctrl_methods.get((dotted_owner, h.handler_name)) if h.handler_name else None)
            or (ctrl_methods.get((short_owner, h.handler_name)) if h.handler_name else None)
            or ctrl_classes.get(dotted_owner)
            or ctrl_classes.get(short_owner)
        )
        if hit is not None:
            return hit
    fid, callables = lookup_file(h.file)
    return _enclosing_node(fid, callables, h.line, preferred_name=h.handler_name)


_OPENAPI_SPEC_NAME_RE = re.compile(r"(?:^|[-_.])(openapi|swagger)(?:[-_.][\w.-]*)?\.(ya?ml|json)$", re.IGNORECASE)
_SPEC_SKIP_DIRS = frozenset({
    "node_modules", ".git", "target", "build", "dist", "out", ".gradle", ".idea", "vendor", ".venv", "venv",
    "__pycache__", ".nexgraph", "test", "tests", "src/test",
})
_MAX_SPEC_FILES = 20
_JVM_IMPL_METHOD_RE = re.compile(
    r"@Override\s+(?:@[\w.]+(?:\([^)]*\))?\s+)*(?:public\s+|override\s+fun\s+)[\w<>\[\], ?.]*?\b([a-z]\w*)\s*\(",
)
_JVM_CLASS_RE = re.compile(r"\bclass\s+(\w+)[^{]*\bimplements\s+([\w\s,<>.]+?)\s*\{|\bclass\s+(\w+)[^{]*:\s*([\w\s,<>.()]+?)\s*\{")


def _discover_openapi_specs(root: Path, known: set[str]) -> list[tuple[str, str]]:
    """Tệp `openapi*.yml|json` / `swagger*` của dự án (contract-first) dù bộ lập chỉ mục không đưa YAML vào bảng tệp."""
    found: list[tuple[str, str]] = []
    for dirpath, dirnames, filenames in os.walk(root):
        rel_dir = os.path.relpath(dirpath, root).replace(os.sep, "/")
        dirnames[:] = [
            d for d in dirnames
            if d not in _SPEC_SKIP_DIRS and not d.startswith(".") and f"{rel_dir}/{d}".lstrip("./") not in _SPEC_SKIP_DIRS
        ]
        for name in filenames:
            m = _OPENAPI_SPEC_NAME_RE.search(name)
            if not m:
                continue
            rel = name if rel_dir == "." else f"{rel_dir}/{name}"
            if rel in known:
                continue
            found.append((rel, "json" if m.group(2).lower() == "json" else "yaml"))
            if len(found) >= _MAX_SPEC_FILES:
                return found
    return found


def _bind_openapi_operations(
    handlers: list[HttpRouteHandler], jvm_files: list[tuple[str, str]]
) -> list[HttpRouteHandler]:
    """Nối `operationId` của spec tới method cài đặt (`@Override` trong lớp `implements XxxApi`) để HANDLES trỏ về mã."""
    impl: dict[str, tuple[str, int, str]] = {}
    for rel, text in jvm_files:
        if "@Override" not in text:
            continue
        classes = [
            (m.start(), m.group(1) or m.group(3), m.group(2) or m.group(4) or "")
            for m in _JVM_CLASS_RE.finditer(text)
        ]
        for mm in _JVM_IMPL_METHOD_RE.finditer(text):
            owner = next((c for c in reversed(classes) if c[0] < mm.start()), None)
            if owner is None or "Api" not in owner[2]:
                continue
            name = mm.group(1)
            line = text.count("\n", 0, mm.start(1)) + 1
            impl.setdefault(name, (rel, line, owner[1]))
    if not impl:
        return handlers
    out: list[HttpRouteHandler] = []
    for h in handlers:
        target = impl.get(h.handler_name or "") if h.framework == "openapi" else None
        out.append(replace(h, file=target[0], line=target[1], handler_owner=target[2]) if target else h)
    return out


def _collect_http_sites(
    root: Path, files: list[tuple[str, str]]
) -> tuple[list[HttpRouteHandler], list[HttpCallSite]]:
    """Trích handler server + lời gọi client của mọi tệp; route Go được phân giải trên toàn dự án."""
    server_handlers: list[HttpRouteHandler] = []
    client_calls: list[HttpCallSite] = []
    go_files: list[tuple[str, str]] = []
    jvm_files: list[tuple[str, str]] = []
    files = [*files, *_discover_openapi_specs(root, {rel for rel, _ in files})]
    for rel, lang in files:
        text = _read_text_safe(root, rel)
        if not text:
            continue
        if lang in ("java", "kotlin"):
            jvm_files.append((rel, text))
        if lang == "go":
            go_files.append((rel, text))  # cần ngữ cảnh toàn dự án (prefix truyền qua hàm đăng ký)
        else:
            server_handlers.extend(extract_server_http_routes(rel, text, lang))
        client_calls.extend(extract_client_http_calls(rel, text, lang))
    if go_files:
        server_handlers.extend(extract_go_project_routes(go_files))
    if any(h.framework == "openapi" for h in server_handlers):
        server_handlers = _bind_openapi_operations(server_handlers, jvm_files)
    return server_handlers, client_calls


def link_http_routes_in_store(
    store: GraphStore,
    root: Path,
    rel_paths: Iterable[str] | None = None,
) -> int:
    """Quét client/server HTTP trong `store`, tạo nút `route` chuẩn hoá và nối `HTTP_CALLS` + `HANDLES`."""
    del rel_paths  # luôn đồng bộ toàn đồ thị HTTP của kho (rất nhanh ~vài ms) để không đứt ghép client↔server
    root = Path(root).resolve()
    files = [
        (str(r[0]), str(r[1]))
        for r in store.conn.execute("SELECT duong_dan_tuong_doi, ngon_ngu FROM tep ORDER BY duong_dan_tuong_doi")
        if str(r[1]) in _HTTP_SCAN_LANGS and "://" not in str(r[0]) and str(r[0]) != "<external>"
    ]
    if not files:
        return 0

    server_handlers, client_calls = _collect_http_sites(root, files)

    _clear_previous_http_links(store)
    if not server_handlers and not client_calls:
        return 0

    node_cache: dict[str, tuple[str | None, list[tuple[str, str, int, int]]]] = {}

    def _lookup_file(rel: str) -> tuple[str | None, list[tuple[str, str, int, int]]]:
        if rel not in node_cache:
            node_cache[rel] = _file_nodes_by_line(store, rel)
        return node_cache[rel]

    new_nodes: list[Node] = []
    created_route_ids: set[str] = set()
    routes_by_key: dict[str, list[str]] = defaultdict(list)
    routes_by_path: dict[str, list[tuple[str, str]]] = defaultdict(list)
    edges_to_add: list[Edge] = []

    # 1. Tạo nút `route` và cạnh `HANDLES` cho các handler server
    need_ctrl_idx = any(h.handler_owner for h in server_handlers)
    ctrl_methods, ctrl_classes = _cross_file_controller_index(store) if need_ctrl_idx else ({}, {})
    server_route_node_by_key: dict[str, str] = {}
    server_handler_count: dict[str, int] = defaultdict(int)
    declared_mws: dict[str, list[str]] = defaultdict(list)
    for h in server_handlers:
        server_handler_count[h.route_key] += 1
        for mw in h.middlewares:
            if mw not in declared_mws[h.route_key]:
                declared_mws[h.route_key].append(mw)

    for h in server_handlers:
        src_id, ev_line = _resolve_server_handler_source(h, ctrl_methods, ctrl_classes, _lookup_file)
        if src_id is None:
            continue
        if h.route_key not in server_route_node_by_key:
            rid = node_id(h.file, h.route_key, NodeKind.ROUTE)
            server_route_node_by_key[h.route_key] = rid
            if rid not in created_route_ids:
                created_route_ids.add(rid)
                new_nodes.append(
                    Node(
                        id=rid,
                        kind=NodeKind.ROUTE,
                        label=f"{h.method} {h.canon_path}"[:255],
                        qualified_name=h.route_key,
                        file=h.file,
                        line_start=max(1, h.line),
                        line_end=max(1, h.line),
                        origin=Origin.AST,
                        signature=route_middleware_signature(declared_mws.get(h.route_key, [])),
                        id_graphify=compute_id_graphify(h.file, h.route_key, NodeKind.ROUTE),
                    )
                )
                edges_to_add.append(
                    Edge(source=file_node_id(h.file), target=rid, type=EdgeType.DEFINES, origin=Origin.AST)
                )
                routes_by_key[h.route_key].append(rid)
                routes_by_path[h.canon_path].append((h.method, rid))
        rid = server_route_node_by_key[h.route_key]
        edges_to_add.append(
            Edge(
                source=src_id,
                target=rid,
                type=EdgeType.HANDLES,
                subtype=f"http.{h.framework}",
                confidence=Confidence.EXTRACTED,
                confidence_score=1.0,
                origin=Origin.AST,
                line=ev_line,
            )
        )

    # 2. Nối lời gọi client (`HTTP_CALLS`) tới nút route của server (hoặc nút route client-owned cho Global Graph)
    client_route_by_key: dict[str, str] = {}
    for c in client_calls:
        fid, callables = _lookup_file(c.file)
        src_id, ev_line = _enclosing_node(fid, callables, c.line)
        if src_id is None:
            continue
        matches = _match_server_routes(c, routes_by_key, routes_by_path)
        if matches:
            for rid, conf, score, subtype in matches:
                # Nếu nhiều handler server cùng khai báo một route_key, hạ tin cậy xuống AMBIGUOUS.
                if server_handler_count.get(c.route_key, 0) > 1:
                    conf = Confidence.AMBIGUOUS
                    score = round(min(score, 0.9 / server_handler_count[c.route_key]), 4)
                    subtype = "http.client_ambiguous"
                edges_to_add.append(
                    Edge(
                        source=src_id,
                        target=rid,
                        type=EdgeType.HTTP_CALLS,
                        subtype=subtype,
                        confidence=conf,
                        confidence_score=score,
                        origin=Origin.RESOLVER,
                        line=ev_line,
                    )
                )
        else:
            client_rid = client_route_by_key.get(c.route_key)
            if client_rid is None:
                client_rid = node_id(c.file, c.route_key, NodeKind.ROUTE)
                client_route_by_key[c.route_key] = client_rid
                if client_rid not in created_route_ids:
                    created_route_ids.add(client_rid)
                    new_nodes.append(
                        Node(
                            id=client_rid,
                            kind=NodeKind.ROUTE,
                            label=f"{c.method} {c.canon_path}"[:255],
                            qualified_name=c.route_key,
                            file=c.file,
                            line_start=max(1, c.line),
                            line_end=max(1, c.line),
                            origin=Origin.AST,
                            id_graphify=compute_id_graphify(c.file, c.route_key, NodeKind.ROUTE),
                        )
                    )
                    edges_to_add.append(
                        Edge(source=file_node_id(c.file), target=client_rid, type=EdgeType.DEFINES, origin=Origin.AST)
                    )
            edges_to_add.append(
                Edge(
                    source=src_id,
                    target=client_rid,
                    type=EdgeType.HTTP_CALLS,
                    subtype=f"http.{c.library}",
                    confidence=Confidence.EXTRACTED,
                    confidence_score=0.9,
                    origin=Origin.AST,
                    line=ev_line,
                )
            )

    if new_nodes:
        store.add_nodes(new_nodes)
    added = store.add_edges(edges_to_add)
    return added
