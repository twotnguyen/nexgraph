"""Thứ tự đọc topo 2 chiều (execution/build) trên đồ thị SQLite hiện hữu.

Thuật toán: Tarjan SCC lặp (không đệ quy — tránh recursion limit trên đồ thị lớn),
ngưng tụ SCC thành DAG rồi sắp xếp topo theo kiểu Kahn. Mọi điểm không tất định đều
được phá vỡ theo khóa `(label, id)` đã sắp xếp nên đầu ra ổn định theo từng byte.

Chiều cạnh phụ thuộc: cạnh `u -> v` nghĩa là `u` phụ thuộc `v` (import/gọi/kế thừa).
`execution` đi từ gốc/entry xuống lá theo chiều cạnh (u trước v); `build` là bản đảo
ngược của `execution` (lá/nền tảng trước, gốc sau). `depth` là lớp topo trong DAG đã
ngưng tụ theo chiều execution (gốc = 0), không đổi theo chiều hiển thị.
"""
from __future__ import annotations

import heapq
import posixpath
from collections import Counter
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import Any, Literal

from nexgraph_engine.analysis.arch.cycles import is_type_only_edge
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.core.ids import EXTERNAL_FILE, file_node_id
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.indexing.index.discovery import is_test_path
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Node

TopoOrder = Literal["execution", "build"]
TopoScope = Literal["file", "module", "symbol"]
TopoGoal = Literal["learn", "debug", "modify"]

# Loại nút ký hiệu (fallback của scope=file và scope=symbol tường minh).
_SYMBOL_KINDS = frozenset({
    NodeKind.CLASS, NodeKind.MIXIN, NodeKind.ENUM, NodeKind.EXTENSION, NodeKind.FUNCTION,
    NodeKind.METHOD, NodeKind.TEST, NodeKind.WIDGET, NodeKind.SCREEN, NodeKind.ROUTE,
    NodeKind.TYPE, NodeKind.VARIABLE, NodeKind.TABLE, NodeKind.RESOURCE, NodeKind.CONFIG_KEY,
})
# Cạnh phụ thuộc dùng để sắp xếp: import/gọi/kế thừa/cài đặt/phụ thuộc khai báo.
# Không dùng CONTAINS/DEFINES (cấu trúc chứa-xuống-ký-hiệu làm nhiễu thứ tự đọc).
_DEPENDENCY_TYPES = ("IMPORTS", "CALLS", "INHERITS", "IMPLEMENTS", "DEPENDS_ON")


def _key(node: Node) -> tuple[str, str]:
    return (node.label, node.id)


def _tarjan_scc(order: list[str], succ: dict[str, list[str]]) -> list[list[str]]:
    """SCC bằng thuật toán Tarjan lặp; `order` quyết định thứ tự duyệt tất định."""
    index: dict[str, int] = {}
    low: dict[str, int] = {}
    on_stack: set[str] = set()
    stack: list[str] = []
    result: list[list[str]] = []
    counter = 0
    for root in order:
        if root in index:
            continue
        work: list[tuple[str, int]] = [(root, 0)]
        while work:
            node, i = work[-1]
            descending = False
            neighbors = succ.get(node, [])
            if i == 0:
                index[node] = low[node] = counter
                counter += 1
                stack.append(node)
                on_stack.add(node)
            while i < len(neighbors):
                nxt = neighbors[i]
                i += 1
                if nxt not in index:
                    work[-1] = (node, i)
                    work.append((nxt, 0))
                    descending = True
                    break
                if nxt in on_stack:
                    low[node] = min(low[node], index[nxt])
            if descending:
                continue
            if low[node] == index[node]:
                comp: list[str] = []
                while True:
                    member = stack.pop()
                    on_stack.discard(member)
                    comp.append(member)
                    if member == node:
                        break
                result.append(comp)
            work.pop()
            if work:
                parent = work[-1][0]
                low[parent] = min(low[parent], low[node])
    return result


def _is_allowed_file(
    rel: str | None,
    source: SourcePolicy | None,
    keep_file: Callable[[str], bool] | None,
) -> bool:
    if rel == EXTERNAL_FILE:
        return False
    if rel is None:
        return True
    if source is not None and not source.allows(rel):
        return False
    return keep_file is None or keep_file(rel)


def _is_readme_path(rel: str | None) -> bool:
    if not rel:
        return False
    base = posixpath.basename(rel).lower()
    return base == "readme" or base.startswith("readme.")


def _is_doc_path(rel: str | None) -> bool:
    if not rel:
        return False
    if _is_readme_path(rel):
        return True
    low = rel.lower()
    parts = low.split("/")
    if any(p in ("doc", "docs", "guide", "guides", "adr", "adrs") for p in parts[:-1]):
        return True
    return posixpath.splitext(parts[-1])[1] in (".md", ".markdown", ".rst")


def _module_bucket(rel: str) -> str:
    parent = posixpath.dirname(rel)
    return parent if parent else rel


def _module_candidates(
    store: GraphStore,
    include_tests: bool,
    source: SourcePolicy | None,
    keep_file: Callable[[str], bool] | None,
) -> tuple[dict[str, Node], dict[str, str]]:
    """Dựng các nút cấp module từ nút `module`/`package` hoặc gộp từ tệp hợp lệ; trả `(by_id, file_to_mod)`."""
    explicit_mods = [
        n for n in store.all_nodes({NodeKind.MODULE, NodeKind.PACKAGE})
        if _is_allowed_file(n.file, source, keep_file)
        and (include_tests or (not n.is_test and not (n.file and is_test_path(n.file))))
    ]
    file_nodes = [
        n for n in store.all_nodes({NodeKind.FILE})
        if _is_allowed_file(n.file, source, keep_file)
        and (include_tests or (not n.is_test and not (n.file and is_test_path(n.file))))
    ]
    by_id: dict[str, Node] = {}
    file_to_mod: dict[str, str] = {}
    if not file_nodes and explicit_mods:
        by_id = {n.id: n for n in explicit_mods}
        file_to_mod = {n.file: n.id for n in explicit_mods if n.file}
        return by_id, file_to_mod

    source_files: list[str] = []
    if file_nodes:
        source_files = sorted({n.file for n in file_nodes if n.file})
    else:
        sym_nodes = [
            n for n in store.all_nodes(set(_SYMBOL_KINDS))
            if _is_allowed_file(n.file, source, keep_file)
            and (include_tests or (not n.is_test and not (n.file and is_test_path(n.file))))
        ]
        source_files = sorted({n.file for n in sym_nodes if n.file})

    for rel in source_files:
        mod_name = _module_bucket(rel)
        mod_id = f"mod:{mod_name}"
        file_to_mod[rel] = mod_id
        if mod_id not in by_id:
            by_id[mod_id] = Node(
                id=mod_id,
                kind=NodeKind.MODULE,
                label=mod_name,
                qualified_name=mod_name,
                file=mod_name if "/" not in rel else None,
            )
    return by_id, file_to_mod


def _candidate_nodes(
    store: GraphStore,
    scope: TopoScope,
    include_tests: bool,
    source: SourcePolicy | None,
    *,
    keep_file: Callable[[str], bool] | None = None,
    goal: TopoGoal | None = None,
) -> dict[str, Node]:
    if scope == "module":
        by_id, _ = _module_candidates(store, include_tests, source, keep_file)
        return by_id
    if scope == "file":
        nodes = list(store.all_nodes({NodeKind.FILE}))
        if not nodes:
            nodes = list(store.all_nodes(set(_SYMBOL_KINDS)))
    else:
        kinds = set(_SYMBOL_KINDS)
        if goal == "learn":
            kinds.add(NodeKind.DOCUMENT)
        nodes = list(store.all_nodes(kinds))
        if goal == "learn":
            doc_files = {n.file for n in nodes if n.kind == NodeKind.DOCUMENT and n.file}
            for fnode in store.all_nodes({NodeKind.FILE}):
                if fnode.file and fnode.file not in doc_files and _is_doc_path(fnode.file):
                    nodes.append(fnode)
    nodes = [n for n in nodes if _is_allowed_file(n.file, source, keep_file)]
    if not include_tests:
        nodes = [n for n in nodes if not n.is_test and not (n.file and is_test_path(n.file))]
    return {n.id: n for n in nodes}


def _filter_by_flow(
    store: GraphStore,
    by_id: dict[str, Node],
    flow_id: int,
    scope: TopoScope,
    source: SourcePolicy | None,
    keep_file: Callable[[str], bool] | None,
) -> tuple[dict[str, Node], dict[str, int]]:
    rows = store.conn.execute(
        "SELECT b.thu_tu, n.id_nut, t.duong_dan_tuong_doi AS file,"
        " tg.duong_dan_tuong_doi AS caller_file"
        " FROM buoc_luong b"
        " JOIN nut n ON n.ma_nut = b.ma_nut"
        " LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        " LEFT JOIN nut ng ON ng.ma_nut = b.ma_nut_goi"
        " LEFT JOIN tep tg ON tg.ma_tep = ng.ma_tep"
        " WHERE b.ma_luong = ?"
        " ORDER BY b.thu_tu ASC",
        (flow_id,),
    ).fetchall()
    if not rows:
        return {}, {}
    for r in rows:
        if not _is_allowed_file(r["file"], source, keep_file) or not _is_allowed_file(
            r["caller_file"], source, keep_file
        ):
            return {}, {}
    has_file_nodes = scope == "file" and any(n.kind == NodeKind.FILE for n in by_id.values())
    step_pos: dict[str, int] = {}
    for r in rows:
        thu_tu = int(r["thu_tu"])
        candidate = file_node_id(str(r["file"])) if (has_file_nodes and r["file"]) else str(r["id_nut"])
        if candidate in by_id and candidate not in step_pos:
            step_pos[candidate] = thu_tu
    filtered = {nid: by_id[nid] for nid in step_pos}
    return filtered, step_pos


def _collect_entry_signals(
    conn: Any,
    source: SourcePolicy | None,
    keep_file: Callable[[str], bool] | None,
) -> tuple[set[str], set[str]]:
    entry_ids: set[str] = set()
    entry_files: set[str] = set()
    queries = (
        "SELECT n.id_nut, t.duong_dan_tuong_doi FROM luong l"
        " JOIN nut n ON n.ma_nut = l.ma_nut_vao LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE l.loai_vao IN ('main', 'route', 'cli', 'event')",
        "SELECT n.id_nut, t.duong_dan_tuong_doi FROM canh c"
        " JOIN nut n ON n.ma_nut = c.ma_nut_nguon LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE c.loai_canh = 'HANDLES'",
    )
    for sql in queries:
        for nid, fpath in conn.execute(sql):
            if _is_allowed_file(fpath, source, keep_file):
                entry_ids.add(str(nid))
                if fpath:
                    entry_files.add(str(fpath))

    for nid, fpath, kind, label in conn.execute(
        "SELECT n.id_nut, t.duong_dan_tuong_doi, n.loai_nut, n.nhan FROM nut n"
        " LEFT JOIN tep t ON t.ma_tep = n.ma_tep WHERE n.la_kiem_thu = 0"
    ):
        if not _is_allowed_file(fpath, source, keep_file):
            continue
        bare = str(label).removesuffix("()")
        if kind in (NodeKind.ROUTE.value, NodeKind.SCREEN.value) or bare in ("main", "__main__", "bootstrap"):
            entry_ids.add(str(nid))
            if fpath:
                entry_files.add(str(fpath))
    return entry_ids, entry_files


def _collect_error_signals(
    conn: Any,
    source: SourcePolicy | None,
    keep_file: Callable[[str], bool] | None,
) -> tuple[dict[str, str], Counter[str], Counter[str]]:
    error_by_file: dict[str, str] = {}
    err_priority = {"parse_unusable": 4, "parse_partial": 3, "read": 2, "extract": 2, "oversized": 1}
    for fpath, loai in conn.execute(
        "SELECT t.duong_dan_tuong_doi, l.loai FROM loi_phan_tich l JOIN tep t ON t.ma_tep = l.ma_tep"
    ):
        if not _is_allowed_file(fpath, source, keep_file) or not fpath:
            continue
        prev = error_by_file.get(str(fpath))
        if prev is None or err_priority.get(str(loai), 0) > err_priority.get(prev, 0):
            error_by_file[str(fpath)] = str(loai)

    unresolved_by_node: Counter[str] = Counter()
    unresolved_by_file: Counter[str] = Counter()
    for nid, fpath in conn.execute(
        "SELECT n.id_nut, t.duong_dan_tuong_doi FROM tham_chieu_chua_phan_giai r"
        " JOIN nut n ON n.ma_nut = r.ma_nut_nguon LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE r.trang_thai = 'that_bai'"
    ):
        if not _is_allowed_file(fpath, source, keep_file):
            continue
        unresolved_by_node[str(nid)] += 1
        if fpath:
            unresolved_by_file[str(fpath)] += 1
    return error_by_file, unresolved_by_node, unresolved_by_file


def _collect_goal_signals(
    store: GraphStore,
    source: SourcePolicy | None,
    keep_file: Callable[[str], bool] | None,
) -> dict[str, Any]:
    conn = store.conn
    entry_ids, entry_files = _collect_entry_signals(conn, source, keep_file)
    error_by_file, unresolved_by_node, unresolved_by_file = _collect_error_signals(conn, source, keep_file)

    in_callers_by_node: Counter[str] = Counter()
    in_callers_by_file: Counter[str] = Counter()
    for _src_id, src_file, dst_id, dst_file in conn.execute(
        "SELECT DISTINCT ns.id_nut, ts.duong_dan_tuong_doi, nd.id_nut, td.duong_dan_tuong_doi"
        " FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
        " WHERE c.loai_canh IN ('CALLS', 'IMPORTS', 'HTTP_CALLS', 'HANDLES')"
        "   AND ns.ma_nut <> nd.ma_nut AND ns.la_kiem_thu = 0"
    ):
        if not _is_allowed_file(src_file, source, keep_file) or not _is_allowed_file(dst_file, source, keep_file):
            continue
        in_callers_by_node[str(dst_id)] += 1
        if dst_file and src_file != dst_file:
            in_callers_by_file[str(dst_file)] += 1

    tested_by_node: Counter[str] = Counter()
    tested_by_file: Counter[str] = Counter()
    for src_id, src_file, dst_file in conn.execute(
        "SELECT DISTINCT ns.id_nut, ts.duong_dan_tuong_doi, td.duong_dan_tuong_doi"
        " FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
        " WHERE c.loai_canh = 'TESTED_BY'"
    ):
        if not _is_allowed_file(src_file, source, keep_file) or not _is_allowed_file(dst_file, source, keep_file):
            continue
        tested_by_node[str(src_id)] += 1
        if src_file:
            tested_by_file[str(src_file)] += 1

    return {
        "entry_ids": entry_ids,
        "entry_files": entry_files,
        "error_by_file": error_by_file,
        "unresolved_by_node": unresolved_by_node,
        "unresolved_by_file": unresolved_by_file,
        "in_callers_by_node": in_callers_by_node,
        "in_callers_by_file": in_callers_by_file,
        "tested_by_node": tested_by_node,
        "tested_by_file": tested_by_file,
    }


def _score_node_for_goal(
    node: Node,
    *,
    goal: TopoGoal | None,
    depth: int,
    signals: dict[str, Any],
    flow_step: int | None,
) -> tuple[float, str, str]:
    is_file_node = node.kind == NodeKind.FILE
    f_rel = node.file
    in_callers = (
        signals["in_callers_by_file"].get(f_rel, 0)
        if is_file_node and f_rel
        else signals["in_callers_by_node"].get(node.id, 0)
    )
    tested = (
        signals["tested_by_file"].get(f_rel, 0)
        if is_file_node and f_rel
        else signals["tested_by_node"].get(node.id, 0)
    )
    unresolved = (
        signals["unresolved_by_file"].get(f_rel, 0)
        if is_file_node and f_rel
        else signals["unresolved_by_node"].get(node.id, 0)
    )
    err_kind = signals["error_by_file"].get(f_rel) if f_rel else None
    is_entry = (
        node.id in signals["entry_ids"]
        or (is_file_node and f_rel in signals["entry_files"])
        or node.kind in (NodeKind.ROUTE, NodeKind.SCREEN)
    )

    if goal is None:
        score = max(0.0, 100.0 - float(flow_step if flow_step is not None else depth))
        step_kind = "entry" if is_entry else "flow_step"
        rationale = f"Flow step #{flow_step + 1}" if flow_step is not None else f"Topological depth {depth}"
        return score, rationale, step_kind

    if goal == "learn":
        if node.kind == NodeKind.DOCUMENT or _is_doc_path(f_rel):
            if _is_readme_path(f_rel):
                return 100.0, "README / project documentation entry", "doc"
            return 75.0, "Documentation module", "doc"
        bare = node.label.removesuffix("()").strip()
        short_name = bare.rsplit(".", 1)[-1].rsplit("::", 1)[-1]
        is_recognized_entry = (
            node.kind in (NodeKind.ROUTE, NodeKind.SCREEN)
            or short_name in ("main", "__main__", "bootstrap")
        )
        if is_file_node:
            base_name = posixpath.basename(f_rel or node.label)
            is_private = base_name.startswith("_") and base_name not in ("__init__.py", "__main__.py")
        else:
            is_private = not is_recognized_entry and bool(short_name) and short_name.startswith("_")
        if is_private:
            priv_score = max(0.5, 2.0 + min(in_callers * 0.2, 2.0) - min(depth * 0.2, 1.5))
            return round(priv_score, 2), f"Private/dunder helper (depth={depth})", "dependency"
        if is_entry:
            return 65.0 + (5.0 if depth == 0 else 0.0), "Verified entry point (route/main/flow)", "entry"
        if depth == 0:
            return 45.0, "Top-level execution root (depth=0)", "root"
        depth_bonus = float(max(0, 12 - depth * 2))
        return round(15.0 + depth_bonus + min(in_callers * 1.5, 10.0), 2), f"Supporting symbol (depth={depth})", "dependency"

    if goal == "debug":
        score = 0.0
        reasons: list[str] = []
        if err_kind is not None:
            err_pts = {"parse_unusable": 80.0, "parse_partial": 65.0}.get(err_kind, 50.0)
            score += err_pts
            reasons.append(f"diagnostic {err_kind} error")
        if unresolved > 0:
            score += 40.0 + min(unresolved * 5.0, 25.0)
            reasons.append(f"{unresolved} unresolved ref(s)")
        if in_callers > 0:
            score += min(in_callers * 6.0, 36.0)
            reasons.append(f"hotspot ({in_callers} caller(s))")
        if tested == 0 and (reasons or is_entry):
            score += 6.0
        step_kind = "diagnostic" if (err_kind or unresolved) else ("hotspot" if in_callers > 0 else "dependency")
        rationale = "; ".join(reasons) if reasons else "Execution dependency"
        return round(score, 2), rationale, step_kind

    # goal == "modify"
    score = 0.0
    if in_callers > 0:
        score += min(in_callers * 8.0, 40.0) + 10.0
    if tested > 0:
        score += 45.0 + min(tested * 4.0, 20.0)
    if in_callers > 0 and tested > 0:
        rationale = f"{in_callers} caller(s) and {tested} TESTED_BY link(s)"
        step_kind = "covered_hub"
    elif in_callers > 0:
        rationale = f"{in_callers} caller(s); no TESTED_BY link"
        step_kind = "caller_hub"
    elif tested > 0:
        rationale = f"{tested} TESTED_BY link(s); no direct callers"
        step_kind = "tested"
    else:
        rationale = "Leaf or isolated symbol"
        step_kind = "leaf"
    return round(score, 2), rationale, step_kind


def _resolve_relations(relations: Iterable[str] | str | None) -> tuple[str, ...]:
    if relations is None:
        return _DEPENDENCY_TYPES
    if isinstance(relations, str):
        raw = [p.strip() for p in relations.split(",") if p.strip()]
        if not raw:
            return _DEPENDENCY_TYPES
    else:
        raw = [str(p).strip() for p in relations if str(p).strip()]
        if not raw:
            return ()
    out: list[str] = []
    seen: set[str] = set()
    for tok in raw:
        try:
            et = EdgeType(tok.upper())
        except ValueError as exc:
            raise ValueError(f"Loại quan hệ không hợp lệ: {tok}") from exc
        if et.value not in seen:
            seen.add(et.value)
            out.append(et.value)
    return tuple(out)


def _parse_exclusions(exclude_edges: Iterable[Any] | None) -> tuple[set[int], set[tuple[str, str]]]:
    excluded_ids: set[int] = set()
    excluded_pairs: set[tuple[str, str]] = set()
    if exclude_edges is None:
        return excluded_ids, excluded_pairs
    for item in exclude_edges:
        if isinstance(item, int) and not isinstance(item, bool):
            excluded_ids.add(item)
        elif isinstance(item, (tuple, list)) and len(item) >= 2:
            excluded_pairs.add((str(item[0]), str(item[1])))
        elif isinstance(item, dict):
            raw_id = item.get("edge_id") if item.get("edge_id") is not None else item.get("id")
            if isinstance(raw_id, int) and not isinstance(raw_id, bool):
                excluded_ids.add(raw_id)
            src = item.get("source")
            dst = item.get("target")
            if isinstance(src, str) and isinstance(dst, str):
                excluded_pairs.add((src, dst))
    return excluded_ids, excluded_pairs


def _is_type_only_edge(
    etype: str,
    subtype: str | None,
    rationale: str | None,
    *,
    source_file: str | None = None,
    line: int | None = None,
    root: Path | None = None,
    source: SourcePolicy | None = None,
    line_cache: dict[str, list[str] | None] | None = None,
) -> bool:
    return is_type_only_edge(
        etype,
        subtype,
        rationale,
        source_file=source_file,
        line=line,
        root=root,
        source=source,
        line_cache=line_cache,
    )


def _dependency_edges(
    store: GraphStore,
    by_id: dict[str, Node],
    *,
    edge_types: tuple[str, ...] = _DEPENDENCY_TYPES,
    exclude_type_only: bool = False,
    exclude_edges: Iterable[Any] | None = None,
    file_to_bucket: dict[str, str] | None = None,
    source: SourcePolicy | None = None,
    root: Path | None = None,
) -> dict[str, set[str]]:
    succ_sets: dict[str, set[str]] = {nid: set() for nid in by_id}
    if not by_id or not edge_types:
        return succ_sets
    excluded_ids, excluded_pairs = _parse_exclusions(exclude_edges)
    effective_root = root or (source.root if source is not None else None)
    line_cache: dict[str, list[str] | None] = {}
    marks = ",".join("?" * len(edge_types))
    for eid, src, dst, src_file, dst_file, etype, subtype, rationale, ev_line in store.conn.execute(
        "SELECT c.ma_canh, ns.id_nut, nd.id_nut, ts.duong_dan_tuong_doi, td.duong_dan_tuong_doi,"
        " c.loai_canh, c.loai_con, c.giai_thich, c.dong_bang_chung"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
        f" WHERE c.loai_canh IN ({marks})",
        edge_types,
    ):
        if int(eid) in excluded_ids:
            continue
        if exclude_type_only and _is_type_only_edge(
            str(etype),
            subtype,
            rationale,
            source_file=str(src_file) if src_file else None,
            line=int(ev_line) if ev_line is not None else None,
            root=effective_root,
            source=source,
            line_cache=line_cache,
        ):
            continue
        s_raw, d_raw = str(src), str(dst)
        if (s_raw, d_raw) in excluded_pairs:
            continue
        if src_file and dst_file and (str(src_file), str(dst_file)) in excluded_pairs:
            continue
        s_key = s_raw if s_raw in by_id else (file_to_bucket.get(str(src_file), "") if file_to_bucket and src_file else "")
        d_key = d_raw if d_raw in by_id else (file_to_bucket.get(str(dst_file), "") if file_to_bucket and dst_file else "")
        if not s_key or not d_key or (s_key, d_key) in excluded_pairs:
            continue
        # Vòng tự tham chiếu một nút không tạo SCC chu trình (size>=2) theo hợp đồng.
        if s_key in by_id and d_key in by_id and s_key != d_key:
            succ_sets[s_key].add(d_key)
    return succ_sets


def _execution_sequence(by_id: dict[str, Node], succ_sets: dict[str, set[str]]):
    """Ngưng tụ SCC + Kahn: trả (dãy nút chiều execution, depth theo nút, comp theo nút, thành viên theo comp)."""
    succ = {nid: sorted(targets, key=lambda t: _key(by_id[t])) for nid, targets in succ_sets.items()}
    node_order = sorted(by_id, key=lambda nid: _key(by_id[nid]))
    comp_members: list[list[str]] = []
    comp_of: dict[str, int] = {}
    for members in _tarjan_scc(node_order, succ):
        ordered = sorted(members, key=lambda nid: _key(by_id[nid]))
        for nid in ordered:
            comp_of[nid] = len(comp_members)
        comp_members.append(ordered)
    comp_key = [_key(by_id[members[0]]) for members in comp_members]

    dag_succ: list[set[int]] = [set() for _ in comp_members]
    indegree = [0] * len(comp_members)
    for src, targets in succ_sets.items():
        cs = comp_of[src]
        for dst in targets:
            cd = comp_of[dst]
            if cd != cs and cd not in dag_succ[cs]:
                dag_succ[cs].add(cd)
                indegree[cd] += 1

    depth_comp = [0] * len(comp_members)
    ready: list[tuple[tuple[str, str], int]] = [
        (comp_key[i], i) for i in range(len(comp_members)) if indegree[i] == 0
    ]
    heapq.heapify(ready)
    depth_by_node: dict[str, int] = {}
    flat: list[str] = []
    while ready:
        _, cur = heapq.heappop(ready)
        flat.extend(comp_members[cur])
        for nid in comp_members[cur]:
            depth_by_node[nid] = depth_comp[cur]
        for nxt in sorted(dag_succ[cur], key=lambda c: comp_key[c]):
            depth_comp[nxt] = max(depth_comp[nxt], depth_comp[cur] + 1)
            indegree[nxt] -= 1
            if indegree[nxt] == 0:
                heapq.heappush(ready, (comp_key[nxt], nxt))
    return flat, depth_by_node, comp_of, comp_members


def topo_json(
    store: GraphStore,
    *,
    order: TopoOrder = "execution",
    direction: TopoOrder | None = None,
    limit: int = 200,
    scope: TopoScope = "file",
    include_tests: bool = False,
    source: SourcePolicy | None = None,
    root: Path | None = None,
    goal: TopoGoal | None = None,
    flow_id: int | None = None,
    keep_file: Callable[[str], bool] | None = None,
    exclude_type_only: bool = False,
    exclude_edges: Iterable[Any] | None = None,
    relations: Iterable[str] | str | None = None,
) -> dict[str, Any]:
    """Thứ tự đọc tất định: `{order, direction, scope, items, total, truncated, scc_count, sccs}`.

    `scope="file"` chỉ lấy nút tệp (`loai_nut='file'`); không có nút tệp nào thì tự
    động rơi về nút ký hiệu. `scope="module"` gom theo module/thư mục nhưng vẫn giữ nút cô lập.
    `direction` (nếu truyền) là bí danh tường minh của `order` (`execution` | `build`).
    """
    effective_order = direction if direction is not None else order
    if effective_order not in ("execution", "build"):
        raise ValueError(f"order phải là execution|build: {effective_order!r}")
    if order not in ("execution", "build"):
        raise ValueError(f"order phải là execution|build: {order!r}")
    if scope not in ("file", "module", "symbol"):
        raise ValueError(f"scope phải là file|module|symbol: {scope!r}")
    if limit < 1:
        raise ValueError(f"limit phải >= 1: {limit}")
    if goal is not None and goal not in ("learn", "debug", "modify"):
        raise ValueError(f"goal phải là learn|debug|modify: {goal!r}")
    if flow_id is not None and flow_id < 1:
        raise ValueError(f"flow_id phải >= 1: {flow_id}")

    edge_types = _resolve_relations(relations)
    file_to_bucket: dict[str, str] | None = None
    if scope == "module":
        by_id, file_to_bucket = _module_candidates(store, include_tests, source, keep_file)
    else:
        by_id = _candidate_nodes(
            store,
            scope,
            include_tests,
            source,
            keep_file=keep_file,
            goal=goal,
        )
    flow_step_pos: dict[str, int] = {}
    if flow_id is not None:
        by_id, flow_step_pos = _filter_by_flow(store, by_id, flow_id, scope, source, keep_file)

    flat, depth_by_node, comp_of, comp_members = _execution_sequence(
        by_id,
        _dependency_edges(
            store,
            by_id,
            edge_types=edge_types,
            exclude_type_only=exclude_type_only,
            exclude_edges=exclude_edges,
            file_to_bucket=file_to_bucket,
            source=source,
            root=root,
        ),
    )
    sequence = flat if effective_order == "execution" else flat[::-1]
    existing_order = {nid: idx for idx, nid in enumerate(sequence)}

    cyclic_keys = {
        nid: tuple(comp_members[comp_of[nid]])
        for nid in by_id if len(comp_members[comp_of[nid]]) >= 2
    }
    scc_ids: dict[tuple[str, ...], int] = {}
    for nid in sequence:
        key = cyclic_keys.get(nid)
        if key is not None and key not in scc_ids:
            scc_ids[key] = len(scc_ids)
    sccs_meta = [
        {
            "scc_id": sid,
            "nodes": list(key),
            "size": len(key),
            "depth": depth_by_node[key[0]],
        }
        for key, sid in sorted(scc_ids.items(), key=lambda kv: kv[1])
    ]

    if goal is None and flow_id is None:
        items = []
        for nid in sequence[:limit]:
            key = cyclic_keys.get(nid)
            node = by_id[nid]
            items.append({
                "id": nid, "label": node.label, "kind": node.kind.value, "file": node.file,
                "depth": depth_by_node[nid], "in_cycle": key is not None,
                "scc_id": scc_ids.get(key) if key is not None else None,
            })
        total = len(by_id)
        return {
            "order": effective_order,
            "direction": effective_order,
            "scope": scope,
            "items": items,
            "total": total,
            "truncated": total > limit,
            "scc_count": len(sccs_meta),
            "sccs": sccs_meta,
        }

    signals = _collect_goal_signals(store, source, keep_file)
    scored: dict[str, tuple[float, str, str]] = {
        nid: _score_node_for_goal(
            by_id[nid],
            goal=goal,
            depth=depth_by_node[nid],
            signals=signals,
            flow_step=flow_step_pos.get(nid),
        )
        for nid in by_id
    }
    ranked_ids = sorted(
        by_id,
        key=lambda nid: (
            -scored[nid][0],
            existing_order[nid],
            by_id[nid].file or "",
            nid,
        ),
    )

    items = []
    for nid in ranked_ids[:limit]:
        key = cyclic_keys.get(nid)
        node = by_id[nid]
        score_val, rationale, step_kind = scored[nid]
        items.append({
            "id": nid,
            "label": node.label,
            "kind": node.kind.value,
            "file": node.file,
            "depth": depth_by_node[nid],
            "in_cycle": key is not None,
            "scc_id": scc_ids.get(key) if key is not None else None,
            "score": score_val,
            "rationale": rationale,
            "line": node.line_start,
            "step_kind": step_kind,
        })
    total = len(by_id)
    return {
        "order": effective_order,
        "direction": effective_order,
        "scope": scope,
        "goal": goal,
        "flow_id": flow_id,
        "items": items,
        "total": total,
        "truncated": total > limit,
        "scc_count": len(sccs_meta),
        "sccs": sccs_meta,
    }
