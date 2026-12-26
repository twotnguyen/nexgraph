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
from nexgraph_engine.indexing.cross_layer.framework_resolvers import _is_nextjs_project_root
from nexgraph_engine.indexing.graphify_ids import compute_id_graphify
from nexgraph_engine.indexing.routes.canonical import canonicalize_route, is_external_http_url
from nexgraph_engine.indexing.routes.client_http import HttpCallSite, _split_plus_expr, extract_client_http_calls
from nexgraph_engine.indexing.routes.server_http import (
    HttpRouteHandler,
    extract_go_project_routes,
    extract_python_project_routes,
    extract_server_http_routes,
    route_middleware_signature,
)
from nexgraph_engine.indexing.routes.ts_source import strip_comments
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
    """Dọn cạnh HTTP_CALLS và cạnh HANDLES thuộc bộ nối HTTP (giữ nguyên route do framework_resolvers tạo)."""
    store.conn.execute("DELETE FROM canh WHERE loai_canh = 'HTTP_CALLS'")
    store.conn.execute(
        "DELETE FROM canh WHERE loai_canh = 'HANDLES' AND (loai_con IS NULL OR loai_con LIKE 'http.%')"
    )
    store.conn.execute(
        "DELETE FROM nut WHERE loai_nut = 'route' AND ten_day_du LIKE '__route__%'"
        " AND NOT EXISTS (SELECT 1 FROM canh c WHERE c.ma_nut_dich = nut.ma_nut AND c.loai_canh = 'HANDLES')"
    )


def _read_text_safe(root: Path, rel: str) -> str | None:
    try:
        _, text = read_contained_text(root, rel, max_bytes=_MAX_HTTP_FILE_BYTES)
        return text
    except (OSError, ValueError):
        return None


def _balanced_delim_span(text: str, open_idx: int, open_ch: str, close_ch: str, limit: int = 2000) -> tuple[str, int] | None:
    depth = 0
    quote: str | None = None
    escaped = False
    for i in range(open_idx, min(len(text), open_idx + limit)):
        ch = text[i]
        if escaped:
            escaped = False
            continue
        if quote is not None:
            if ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if ch in ("'", '"', "`"):
            quote = ch
        elif ch == open_ch:
            depth += 1
        elif ch == close_ch:
            depth -= 1
            if depth == 0:
                return text[open_idx + 1 : i], i
    return None


_TS_CONST_RE = re.compile(
    r"""^[ \t]*(?:export[ \t]+)?(?:const|let|var)[ \t]+([A-Za-z_$][A-Za-z0-9_$]*)[ \t]*(?::[ \t]*string)?[ \t]*=[ \t]*(['"`])([^'"`\n]+)\2""",
    re.MULTILINE,
)
_FETCH_HEAD_RE = re.compile(r"\bfetch\s*\(")
_AXIOS_REQ_HEAD_RE = re.compile(r"\baxios(?:\s*\.\s*request)?\s*\(\s*\{")
_OBJ_METHOD_RE = re.compile(r"""\bmethod\s*:\s*(['"])([A-Za-z]+)\1""", re.IGNORECASE)
_OBJ_URL_RE = re.compile(r"""\burl\s*:\s*([^,\n\}]+)""")
_TEMPLATE_INTERP_RE = re.compile(r"\$\{([^}]+)\}")


def _fold_simple_ts_url(expr: str, consts: dict[str, str]) -> str | None:
    raw = expr.strip()
    if not raw:
        return None
    parts = _split_plus_expr(raw)
    chunks: list[str] = []
    for part in parts:
        if len(part) >= 2 and part[0] == part[-1] and part[0] in ("'", '"', "`"):
            body = part[1:-1]
            if part[0] == "`" or "${" in body:
                body = _TEMPLATE_INTERP_RE.sub(
                    lambda m: consts.get(m.group(1).strip(), "{}"),
                    body,
                )
            chunks.append(body)
        elif part in consts:
            chunks.append(consts[part])
        elif re.fullmatch(r"[A-Za-z_$][A-Za-z0-9_$.]*", part):
            chunks.append("{}")
        else:
            return None
    folded = "".join(chunks)
    return folded or None


def _split_first_comma_arg(args_body: str) -> tuple[str, str]:
    depth = 0
    quote: str | None = None
    escaped = False
    for i, ch in enumerate(args_body):
        if escaped:
            escaped = False
            continue
        if quote is not None:
            if ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if ch in ("'", '"', "`"):
            quote = ch
        elif ch in ("(", "[", "{"):
            depth += 1
        elif ch in (")", "]", "}"):
            depth = max(0, depth - 1)
        elif ch == "," and depth == 0:
            return args_body[:i].strip(), args_body[i + 1 :].strip()
    return args_body.strip(), ""


def _scan_fetch_calls_refined(
    rel_path: str,
    text: str,
    consts: dict[str, str],
    out: dict[tuple[int, str], HttpCallSite],
) -> None:
    for m in _FETCH_HEAD_RE.finditer(text):
        call_blk = _balanced_delim_span(text, m.end() - 1, "(", ")")
        if call_blk is None:
            continue
        url_expr, opts_expr = _split_first_comma_arg(call_blk[0])
        url = _fold_simple_ts_url(url_expr, consts)
        if not url:
            continue
        m_meth = _OBJ_METHOD_RE.search(opts_expr)
        method = m_meth.group(2).upper() if m_meth else "GET"
        canon = canonicalize_route(method, url)
        if canon is None:
            continue
        line = text.count("\n", 0, m.start()) + 1
        out[(line, canon.path)] = HttpCallSite(
            file=rel_path,
            line=line,
            method=canon.method,
            canon_path=canon.path,
            route_key=canon.key,
            raw_url=url,
            library="fetch",
            is_external=is_external_http_url(url),
        )


def _scan_axios_calls_refined(
    rel_path: str,
    text: str,
    consts: dict[str, str],
    out: dict[tuple[int, str], HttpCallSite],
) -> None:
    for m in _AXIOS_REQ_HEAD_RE.finditer(text):
        obj_blk = _balanced_delim_span(text, m.end() - 1, "{", "}")
        if obj_blk is None:
            continue
        body = obj_blk[0]
        m_url = _OBJ_URL_RE.search(body)
        if not m_url:
            continue
        url = _fold_simple_ts_url(m_url.group(1), consts)
        if not url:
            continue
        m_meth = _OBJ_METHOD_RE.search(body)
        method = m_meth.group(2).upper() if m_meth else "GET"
        canon = canonicalize_route(method, url)
        if canon is None:
            continue
        line = text.count("\n", 0, m.start()) + 1
        out[(line, canon.path)] = HttpCallSite(
            file=rel_path,
            line=line,
            method=canon.method,
            canon_path=canon.path,
            route_key=canon.key,
            raw_url=url,
            library="axios",
            is_external=is_external_http_url(url),
        )


def _extract_ts_client_calls_refined(rel_path: str, text: str) -> list[HttpCallSite]:
    """Bổ sung trích literal `method` cho `fetch(url, { headers: {...}, method: 'POST' })` và `axios({ ... })`."""
    ts_lang = "tsx" if rel_path.endswith((".tsx", ".jsx")) else "typescript"
    clean = strip_comments(text, ts_lang)
    base_calls = extract_client_http_calls(rel_path, text, "typescript")
    consts = {m.group(1): m.group(3) for m in _TS_CONST_RE.finditer(clean)}
    refined_by_line_path: dict[tuple[int, str], HttpCallSite] = {}
    _scan_fetch_calls_refined(rel_path, clean, consts, refined_by_line_path)
    _scan_axios_calls_refined(rel_path, clean, consts, refined_by_line_path)

    merged: list[HttpCallSite] = []
    seen: set[tuple[int, str]] = set()
    for c in base_calls:
        chosen = refined_by_line_path.get((c.line, c.canon_path)) or c
        key = (chosen.line, chosen.route_key)
        if key not in seen:
            seen.add(key)
            merged.append(chosen)
    seen_lp = {(c.line, c.canon_path) for c in merged}
    for key_lp, site in sorted(refined_by_line_path.items()):
        key = (site.line, site.route_key)
        if key not in seen and key_lp not in seen_lp:
            seen.add(key)
            merged.append(site)
    return merged


def _match_server_routes(
    call: HttpCallSite,
    routes_by_key: dict[str, list[str]],
    routes_by_path: dict[str, list[tuple[str, str]]],
    *,
    routes_by_method_segs: dict[str, list[tuple[list[str], str, str]]] | None = None,
    call_service_root: str | None = None,
) -> list[tuple[str, Confidence, float, str]]:
    """Khớp lời gọi client với danh sách `route_node_id` của server trong cùng kho."""
    exact = routes_by_key.get(call.route_key, [])
    if exact:
        if len(exact) > 1:
            score = round(0.9 / len(exact), 4)
            return [(rid, Confidence.AMBIGUOUS, score, "http.client_ambiguous") for rid in exact]
        return [(exact[0], Confidence.EXTRACTED, 0.9, "http.client_exact")]

    # Khớp theo segment tham số cùng method (vd `POST /orders/42` -> `POST /orders/:id`), tuyệt đối không ghép GET vào POST.
    if routes_by_method_segs and call.method != "ANY":
        c_segs = [s for s in call.canon_path.split("/") if s]
        scored_cands: list[tuple[int, str, str]] = []
        for s_segs, rid, svc_root in routes_by_method_segs.get(call.method, ()):
            if len(s_segs) != len(c_segs):
                continue
            if all(ss == cs or ss == "{}" or cs == "{}" for cs, ss in zip(c_segs, s_segs, strict=True)):
                static_matches = sum(1 for cs, ss in zip(c_segs, s_segs, strict=True) if cs == ss and ss != "{}")
                same_svc = 1 if (call_service_root and svc_root == call_service_root) else 0
                scored_cands.append((static_matches * 10 + same_svc, rid, svc_root))
        if scored_cands:
            best_score = max(item[0] for item in scored_cands)
            best_rids = list(dict.fromkeys(item[1] for item in scored_cands if item[0] == best_score))
            if len(best_rids) > 1:
                score = round(0.85 / len(best_rids), 4)
                return [(rid, Confidence.AMBIGUOUS, score, "http.client_ambiguous") for rid in best_rids]
            return [(best_rids[0], Confidence.EXTRACTED, 0.9, "http.client_param_match")]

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


def _strip_dot_slash(path: str) -> str:
    """Bỏ tiền tố `./` an toàn mà không ăn mất dấu chấm của `.github`/`.env`."""
    while path.startswith("./"):
        path = path[2:]
    return path


def _discover_openapi_specs(root: Path, known: set[str]) -> list[tuple[str, str]]:
    """Tệp `openapi*.yml|json` / `swagger*` của dự án (contract-first) dù bộ lập chỉ mục không đưa YAML vào bảng tệp."""
    found: list[tuple[str, str]] = []
    for dirpath, dirnames, filenames in os.walk(root):
        rel_dir = os.path.relpath(dirpath, root).replace(os.sep, "/")
        dirnames[:] = [
            d for d in dirnames
            if d not in _SPEC_SKIP_DIRS and not d.startswith(".") and _strip_dot_slash(f"{rel_dir}/{d}") not in _SPEC_SKIP_DIRS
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
    root: Path, files: list[tuple[str, str, bool]]
) -> tuple[list[HttpRouteHandler], list[HttpCallSite]]:
    """Trích handler server (chỉ tệp production, bỏ `la_kiem_thu=1`) + lời gọi client của mọi tệp."""
    server_handlers: list[HttpRouteHandler] = []
    client_calls: list[HttpCallSite] = []
    go_files: list[tuple[str, str]] = []
    py_files: list[tuple[str, str]] = []
    jvm_files: list[tuple[str, str]] = []
    all_files = [*files, *((rel, lang, False) for rel, lang in _discover_openapi_specs(root, {rel for rel, _, _ in files}))]
    is_nextjs = _is_nextjs_project_root(root, [(r, l) for r, l, _ in files])
    for rel, lang, is_test in all_files:
        text = _read_text_safe(root, rel)
        if not text:
            continue
        if not is_test:
            if lang in ("java", "kotlin"):
                jvm_files.append((rel, text))
            if lang == "go":
                go_files.append((rel, text))  # cần ngữ cảnh toàn dự án (prefix truyền qua hàm đăng ký)
            elif lang == "python":
                py_files.append((rel, text))  # cần ngữ cảnh toàn dự án (`include_router(prefix=...)`)
            else:
                extracted = extract_server_http_routes(rel, text, lang)
                if not is_nextjs:
                    extracted = [h for h in extracted if h.framework != "nextjs"]
                server_handlers.extend(extracted)
        if lang in ("typescript", "javascript"):
            client_calls.extend(_extract_ts_client_calls_refined(rel, text))
        else:
            client_calls.extend(extract_client_http_calls(rel, text, lang))
    if go_files:
        server_handlers.extend(extract_go_project_routes(go_files))
    if py_files:
        server_handlers.extend(extract_python_project_routes(py_files))
    if any(h.framework == "openapi" for h in server_handlers):
        server_handlers = _bind_openapi_operations(server_handlers, jvm_files)
    return server_handlers, client_calls


def _service_scope(rel_path: str) -> str:
    parts = rel_path.split("/")
    if len(parts) >= 2 and parts[0] in ("services", "apps", "packages", "modules"):
        return f"{parts[0]}/{parts[1]}"
    return parts[0] if len(parts) >= 2 else ""


_ROUTE_QNAME_SPLIT_RE = re.compile(r"^__route__([A-Z]+)__(.+)$")


def _preload_existing_server_routes(
    store: GraphStore,
    created_route_ids: set[str],
    routes_by_key: dict[str, list[str]],
    routes_by_path: dict[str, list[tuple[str, str]]],
    routes_by_method_segs: dict[str, list[tuple[list[str], str, str]]],
    server_route_node_by_scope_key: dict[tuple[str, str], str],
    server_handler_count: dict[str, int],
) -> None:
    """Nạp sẵn các nút route server do `framework_resolvers` tạo (vd Next.js `app/**/route.ts`)."""
    for r in store.conn.execute(
        "SELECT DISTINCT n.id_nut, n.ten_day_du, t.duong_dan_tuong_doi"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " JOIN canh c ON c.ma_nut_dich = n.ma_nut AND c.loai_canh = 'HANDLES'"
        " WHERE n.loai_nut = 'route' AND n.ten_day_du LIKE '__route__%'"
    ):
        rid, rkey, rfile = str(r[0]), str(r[1]), str(r[2])
        m_rk = _ROUTE_QNAME_SPLIT_RE.match(rkey)
        if not m_rk:
            continue
        rmeth, rpath = m_rk.group(1), m_rk.group(2)
        scope = _service_scope(rfile)
        created_route_ids.add(rid)
        server_route_node_by_scope_key[(scope, rkey)] = rid
        server_handler_count[rkey] += 1
        if rid not in routes_by_key[rkey]:
            routes_by_key[rkey].append(rid)
        routes_by_path[rpath].append((rmeth, rid))
        routes_by_method_segs[rmeth].append(([s for s in rpath.split("/") if s], rid, scope))


def _link_client_http_calls(
    client_calls: list[HttpCallSite],
    lookup_file,
    routes_by_key: dict[str, list[str]],
    routes_by_path: dict[str, list[tuple[str, str]]],
    routes_by_method_segs: dict[str, list[tuple[list[str], str, str]]],
    server_handler_count: dict[str, int],
    test_files: set[str],
    created_route_ids: set[str],
    new_nodes: list[Node],
    edges_to_add: list[Edge],
) -> None:
    """Nối lời gọi client (`HTTP_CALLS`) tới nút route server (không tạo route giả cho URL ngoài hoặc tệp test)."""
    has_local_server = bool(routes_by_key)
    client_route_by_key: dict[str, str] = {}
    for c in client_calls:
        fid, callables = lookup_file(c.file)
        src_id, ev_line = _enclosing_node(fid, callables, c.line)
        if src_id is None:
            continue
        matches = _match_server_routes(
            c,
            routes_by_key,
            routes_by_path,
            routes_by_method_segs=routes_by_method_segs,
            call_service_root=_service_scope(c.file),
        )
        if matches:
            for rid, conf, score, subtype in matches:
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
        elif not c.is_external and not has_local_server and c.file not in test_files:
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


def link_http_routes_in_store(
    store: GraphStore,
    root: Path,
    rel_paths: Iterable[str] | None = None,
) -> int:
    """Quét client/server HTTP trong `store`, tạo nút `route` chuẩn hoá và nối `HTTP_CALLS` + `HANDLES`."""
    del rel_paths  # luôn đồng bộ toàn đồ thị HTTP của kho (rất nhanh ~vài ms) để không đứt ghép client↔server
    root = Path(root).resolve()
    files = [
        (str(r[0]), str(r[1]), bool(r[2]))
        for r in store.conn.execute(
            "SELECT duong_dan_tuong_doi, ngon_ngu, la_kiem_thu FROM tep ORDER BY duong_dan_tuong_doi"
        )
        if str(r[1]) in _HTTP_SCAN_LANGS and "://" not in str(r[0]) and str(r[0]) != "<external>"
    ]
    if not files:
        return 0
    test_files = {rel for rel, _lang, is_test in files if is_test}

    server_handlers, client_calls = _collect_http_sites(root, files)

    _clear_previous_http_links(store)

    node_cache: dict[str, tuple[str | None, list[tuple[str, str, int, int]]]] = {}

    def _lookup_file(rel: str) -> tuple[str | None, list[tuple[str, str, int, int]]]:
        if rel not in node_cache:
            node_cache[rel] = _file_nodes_by_line(store, rel)
        return node_cache[rel]

    new_nodes: list[Node] = []
    created_route_ids: set[str] = set()
    routes_by_key: dict[str, list[str]] = defaultdict(list)
    routes_by_path: dict[str, list[tuple[str, str]]] = defaultdict(list)
    routes_by_method_segs: dict[str, list[tuple[list[str], str, str]]] = defaultdict(list)
    edges_to_add: list[Edge] = []

    server_route_node_by_scope_key: dict[tuple[str, str], str] = {}
    server_handler_count: dict[str, int] = defaultdict(int)
    _preload_existing_server_routes(
        store,
        created_route_ids,
        routes_by_key,
        routes_by_path,
        routes_by_method_segs,
        server_route_node_by_scope_key,
        server_handler_count,
    )

    if not server_handlers and not client_calls:
        return 0

    # 1. Tạo nút `route` và cạnh `HANDLES` cho các handler server
    need_ctrl_idx = any(h.handler_owner for h in server_handlers)
    ctrl_methods, ctrl_classes = _cross_file_controller_index(store) if need_ctrl_idx else ({}, {})
    declared_mws: dict[str, list[str]] = defaultdict(list)
    for h in server_handlers:
        if h.framework == "nextjs" and (_service_scope(h.file), h.route_key) in server_route_node_by_scope_key:
            continue
        server_handler_count[h.route_key] += 1
        for mw in h.middlewares:
            if mw not in declared_mws[h.route_key]:
                declared_mws[h.route_key].append(mw)

    for h in server_handlers:
        scope = _service_scope(h.file)
        # Nếu `framework_resolvers` đã tạo sẵn `framework.nextjs.route` cho đúng route này thì dùng lại nút đó.
        if h.framework == "nextjs" and (scope, h.route_key) in server_route_node_by_scope_key:
            continue
        src_id, ev_line = _resolve_server_handler_source(h, ctrl_methods, ctrl_classes, _lookup_file)
        if src_id is None:
            continue
        scope_key = (scope, h.route_key)
        if scope_key not in server_route_node_by_scope_key:
            rid = node_id(h.file, h.route_key, NodeKind.ROUTE)
            server_route_node_by_scope_key[scope_key] = rid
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
                routes_by_method_segs[h.method].append(
                    ([s for s in h.canon_path.split("/") if s], rid, scope)
                )
        rid = server_route_node_by_scope_key[scope_key]
        edges_to_add.append(
            Edge(
                source=src_id,
                target=rid,
                type=EdgeType.HANDLES,
                subtype="framework.nextjs.route" if h.framework == "nextjs" else f"http.{h.framework}",
                confidence=Confidence.EXTRACTED,
                confidence_score=1.0,
                origin=Origin.AST,
                line=ev_line,
            )
        )

    _link_client_http_calls(
        client_calls,
        _lookup_file,
        routes_by_key,
        routes_by_path,
        routes_by_method_segs,
        server_handler_count,
        test_files,
        created_route_ids,
        new_nodes,
        edges_to_add,
    )

    if new_nodes:
        store.add_nodes(new_nodes)
    added = store.add_edges(edges_to_add)
    return added
