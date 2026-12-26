"""Vòng phụ thuộc (Tarjan SCC) trên đồ thị có hướng đã lọc: chuỗi cạnh thật, phân loại cạnh & đề xuất điểm cắt."""
from __future__ import annotations

import posixpath
import re
import sqlite3
from collections import deque
from collections.abc import Iterable
from pathlib import Path
from typing import Any, Literal

from nexgraph_engine.analysis.policy import MAX_MODEL_SOURCE_BYTES, SourcePolicy
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_bytes
from nexgraph_engine.core.schema.enums import EdgeType
from nexgraph_engine.core.text.sanitize import escape_display_identifier

MAX_FILES_PER_CYCLE = 50
MAX_SIMPLE_CYCLES_PER_SCC = 20
CycleScope = Literal["file", "module", "symbol"]
DependencyKind = Literal["runtime", "type_only", "deferred", "unknown"]

_RELATION_ALIASES: dict[str, tuple[EdgeType, ...]] = {
    "imports": (EdgeType.IMPORTS,),
    "import": (EdgeType.IMPORTS,),
    "imports_from": (EdgeType.IMPORTS,),
    "re_exports": (EdgeType.IMPORTS,),
    "dynamic_import": (EdgeType.IMPORTS,),
    "calls": (EdgeType.CALLS,),
    "call": (EdgeType.CALLS,),
    "inherits": (EdgeType.INHERITS,),
    "extends": (EdgeType.INHERITS,),
    "implements": (EdgeType.IMPLEMENTS,),
    "references": (EdgeType.REFERENCES,),
    "uses_type": (EdgeType.USES_TYPE,),
    "composes": (EdgeType.COMPOSES,),
    "navigates_to": (EdgeType.NAVIGATES_TO,),
    "depends_on": (EdgeType.DEPENDS_ON,),
    "http_calls": (EdgeType.HTTP_CALLS,),
    "handles": (EdgeType.HANDLES,),
}

_TYPE_ONLY_MARKERS = ("type_only", "import_type", "type_checking", "type-only")
_DEFERRED_MARKERS = ("deferred", "dynamic_import", "lazy_import", "lazy")
_RUNTIME_SUBTYPES = frozenset({"runtime", "value", "part", "export", "ast.direct", "calls.same_file", "calls.same_class"})
_RUNTIME_EDGE_TYPES = frozenset({"CALLS", "INHERITS", "IMPLEMENTS", "COMPOSES", "HTTP_CALLS", "HANDLES"})
_KIND_PRIORITY = {"type_only": 0, "deferred": 1, "unknown": 2, "runtime": 3}
_TS_JS_EXTENSIONS = frozenset({".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"})
_TS_WHOLE_TYPE_IMPORT_RE = re.compile(r"^\s*(?:import|export)\s+type\b")
_TS_BRACE_IMPORT_RE = re.compile(r"^\s*(?:import|export)\s*\{([^}]*)\}\s*from\b", re.DOTALL)
_CYCLE_TEST_DIRS = frozenset({"test", "tests", "__tests__", "spec", "specs", "__mocks__", "fixtures", "__fixtures__"})
_CYCLE_TEST_FILE_RE = re.compile(
    r"(^test[_-].*\.(?:py|ts|tsx|js|jsx|mjs)$|_tests?\.(?:py|go|dart|rb|rs)$|^(?:tests?|spec)\.(?:rs|js|ts)$|\.(?:test|spec)\.[^.]+$|Tests?\.(?:java|cs|kt|php)$)",
    re.IGNORECASE,
)


def _is_test_cycle_file(rel: str | None, is_test_flag: int = 0) -> bool:
    if is_test_flag:
        return True
    if not rel:
        return False
    parts = rel.split("/")
    if any(p.lower() in _CYCLE_TEST_DIRS for p in parts[:-1]):
        return True
    return bool(_CYCLE_TEST_FILE_RE.search(parts[-1]))


def _resolve_relations(relations: Iterable[str] | str | None) -> tuple[str, ...]:
    if relations is None:
        return ("IMPORTS",)
    if isinstance(relations, str):
        raw = [p.strip() for p in relations.split(",") if p.strip()]
        if not raw:
            return ("IMPORTS",)
    else:
        raw = [str(p).strip() for p in relations if str(p).strip()]
        if not raw:
            return ()
    out: list[str] = []
    seen: set[str] = set()
    for tok in raw:
        mapped = _RELATION_ALIASES.get(tok.lower())
        if mapped:
            for et in mapped:
                if et.value not in seen:
                    seen.add(et.value)
                    out.append(et.value)
            continue
        try:
            et = EdgeType(tok.upper())
        except ValueError as exc:
            raise ValueError(f"Loại quan hệ không hợp lệ: {tok}") from exc
        if et.value not in seen:
            seen.add(et.value)
            out.append(et.value)
    return tuple(sorted(out))


def _tarjan_scc(nodes: list[str], succ: dict[str, list[str]]) -> list[list[str]]:
    """Tarjan SCC lặp, tất định theo thứ tự `nodes`."""
    index: dict[str, int] = {}
    low: dict[str, int] = {}
    on_stack: set[str] = set()
    stack: list[str] = []
    result: list[list[str]] = []
    counter = 0
    for root in nodes:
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


def _module_of(rel_path: str) -> str:
    parent = posixpath.dirname(rel_path)
    return parent if parent else rel_path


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


def _read_source_lines(
    source_file: str,
    *,
    root: Path | None,
    source: SourcePolicy | None,
    line_cache: dict[str, list[str] | None] | None,
) -> list[str] | None:
    if line_cache is not None and source_file in line_cache:
        return line_cache[source_file]
    effective_root = root or (source.root if source is not None else None)
    if effective_root is None or not source_file or source_file == EXTERNAL_FILE:
        if line_cache is not None:
            line_cache[source_file] = None
        return None
    if source is not None and not source.allows(source_file):
        if line_cache is not None:
            line_cache[source_file] = None
        return None
    try:
        if source is not None:
            resolved = source.resolve(source_file)
            raw_bytes = source.read(source_file, resolved)
        else:
            _, raw_bytes = read_contained_bytes(Path(effective_root), source_file, max_bytes=MAX_MODEL_SOURCE_BYTES)
        lines = raw_bytes.decode("utf-8-sig", errors="replace").splitlines()
    except (ApiError, FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
        lines = None
    if line_cache is not None:
        line_cache[source_file] = lines
    return lines


def is_type_only_import_line(
    source_file: str | None,
    line: int | None,
    *,
    root: Path | None = None,
    source: SourcePolicy | None = None,
    line_cache: dict[str, list[str] | None] | None = None,
) -> bool:
    """Kiểm tra an toàn trên đĩa xem câu lệnh `IMPORTS` TS/JS (1 hoặc nhiều dòng) có thuần `type` hay không.

    Lưu ý: `import { type Foo, bar } from './b'` có cả giá trị runtime `bar` nên trả `False` (runtime).
    """
    if not source_file or source_file == EXTERNAL_FILE or line is None or line < 1:
        return False
    if posixpath.splitext(source_file)[1].lower() not in _TS_JS_EXTENSIONS:
        return False
    lines = _read_source_lines(source_file, root=root, source=source, line_cache=line_cache)
    if lines is None or line > len(lines):
        return False
    first = lines[line - 1]
    if _TS_WHOLE_TYPE_IMPORT_RE.match(first):
        return True
    # Gom câu lệnh multi-line cho tới khi gặp `from` hoặc `;` (tối đa 24 dòng)
    stmt_lines = [first]
    idx = line
    while idx < len(lines) and len(stmt_lines) < 24:
        joined_so_far = "\n".join(stmt_lines)
        if "}" in joined_so_far and "from" in joined_so_far:
            break
        if ";" in first and "{" not in first:
            break
        stmt_lines.append(lines[idx])
        idx += 1
    stmt = "\n".join(stmt_lines)
    m_brace = _TS_BRACE_IMPORT_RE.match(stmt)
    if not m_brace:
        return False
    inner = re.sub(r"//[^\n]*|/\*[\s\S]*?\*/", " ", m_brace.group(1))
    specs = [s.strip() for s in inner.split(",") if s.strip()]
    return bool(specs) and all(re.match(r"^type\s+", s) is not None for s in specs)


def is_type_only_edge(
    edge_type: str,
    subtype: str | None,
    rationale: str | None,
    *,
    source_file: str | None = None,
    line: int | None = None,
    root: Path | None = None,
    source: SourcePolicy | None = None,
    line_cache: dict[str, list[str] | None] | None = None,
) -> bool:
    """Xác định cạnh phụ thuộc chỉ dùng kiểu (`USES_TYPE`, metadata `type_only`, hoặc dòng nguồn TS/JS `import type`)."""
    if edge_type == "USES_TYPE":
        return True
    sub_low = (subtype or "").strip().lower()
    rat_low = (rationale or "").strip().lower()
    if (
        any(m in sub_low for m in _TYPE_ONLY_MARKERS)
        or "import type" in rat_low
        or "type_checking" in rat_low
        or "type_only" in rat_low
    ):
        return True
    if edge_type == "IMPORTS":
        return is_type_only_import_line(
            source_file,
            line,
            root=root,
            source=source,
            line_cache=line_cache,
        )
    return False


def classify_cycle_edge(
    edge_type: str,
    subtype: str | None,
    confidence: str | None,
    origin: str | None,
    line: int | None,
    rationale: str | None,
    *,
    source_file: str | None = None,
    root: Path | None = None,
    source: SourcePolicy | None = None,
    line_cache: dict[str, list[str] | None] | None = None,
) -> DependencyKind:
    """Phân loại cạnh chu trình theo bằng chứng hiện có; giữ `unknown` khi thiếu bằng chứng."""
    sub_low = (subtype or "").strip().lower()
    rat_low = (rationale or "").strip().lower()

    if is_type_only_edge(
        edge_type,
        subtype,
        rationale,
        source_file=source_file,
        line=line,
        root=root,
        source=source,
        line_cache=line_cache,
    ):
        return "type_only"
    if any(m in sub_low for m in _DEFERRED_MARKERS) or "deferred" in rat_low or "dynamic import" in rat_low or "lazy import" in rat_low:
        return "deferred"
    if line is None or confidence == "AMBIGUOUS" or origin == "llm":
        return "unknown"
    if sub_low in _RUNTIME_SUBTYPES or "runtime" in sub_low:
        return "runtime"
    if edge_type in _RUNTIME_EDGE_TYPES:
        return "runtime"
    if "runtime" in rat_low:
        return "runtime"
    return "unknown"


def _has_table(conn: sqlite3.Connection, name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = ? LIMIT 1",
        (name,),
    ).fetchone()
    return row is not None


def _detect_partial_scan(
    conn: sqlite3.Connection,
    *,
    partial_scan: bool | None,
    source: SourcePolicy | None,
) -> tuple[bool, list[str]]:
    reasons: list[str] = []
    if partial_scan is True:
        reasons.append("partial_scan_requested")
    if _has_table(conn, "lan_lap_chi_muc"):
        row = conn.execute(
            "SELECT loai, trang_thai, thu_muc_con FROM lan_lap_chi_muc ORDER BY ma_lan DESC LIMIT 1"
        ).fetchone()
        if row is not None:
            if row[2]:
                reasons.append("scoped_subdir")
            if str(row[1]) != "hoan_tat":
                reasons.append("incomplete_index_run")
    if _has_table(conn, "loi_phan_tich"):
        rows = conn.execute(
            "SELECT t.duong_dan_tuong_doi, l.loai"
            " FROM loi_phan_tich l JOIN tep t ON t.ma_tep = l.ma_tep"
        ).fetchall()
        has_err = any(
            str(r[0]) != EXTERNAL_FILE and (source is None or source.allows(str(r[0])))
            for r in rows
        )
        if has_err:
            reasons.append("parse_errors")
    if partial_scan is False:
        return False, []
    return bool(reasons), reasons


def _shortest_path_in_scc(
    start: str,
    goal: str,
    adj: dict[str, list[dict[str, Any]]],
) -> list[dict[str, Any]] | None:
    """BFS tìm đường có hướng ngắn nhất `start -> ... -> goal` trong SCC (trả danh sách cạnh)."""
    if start == goal:
        return []
    queue: deque[str] = deque([start])
    prev: dict[str, tuple[str, dict[str, Any]]] = {}
    seen = {start}
    while queue:
        cur = queue.popleft()
        for edge in adj.get(cur, ()):
            nxt = str(edge["target"])
            if nxt in seen:
                continue
            seen.add(nxt)
            prev[nxt] = (cur, edge)
            if nxt == goal:
                chain: list[dict[str, Any]] = []
                at = goal
                while at != start:
                    p, e = prev[at]
                    chain.append(e)
                    at = p
                chain.reverse()
                return chain
            queue.append(nxt)
    return None


def _rotate_cycle(edges: list[dict[str, Any]]) -> tuple[list[str], list[dict[str, Any]]]:
    """Xoay chu trình về nút đầu nhỏ nhất theo thứ tự từ điển (không đổi chiều cạnh)."""
    nodes = [str(e["source"]) for e in edges]
    min_idx = min(range(len(nodes)), key=lambda i: nodes[i])
    rotated = edges[min_idx:] + edges[:min_idx]
    node_chain = [str(e["source"]) for e in rotated] + [str(rotated[0]["source"])]
    return node_chain, rotated


def _extract_simple_cycles(
    members: list[str],
    scc_edges: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Phục dựng các chu trình đơn có hướng thật trong SCC, bảo đảm không ghép theo bảng chữ cái."""
    adj: dict[str, list[dict[str, Any]]] = {m: [] for m in members}
    for e in scc_edges:
        adj[str(e["source"])].append(e)
    for m in adj:
        adj[m].sort(key=lambda e: (_KIND_PRIORITY[e["dependency_kind"]], str(e["target"]), int(e["edge_id"])))

    simple_cycles: list[dict[str, Any]] = []
    seen_sigs: set[tuple[str, ...]] = set()
    for edge in scc_edges:
        if len(simple_cycles) >= MAX_SIMPLE_CYCLES_PER_SCC:
            break
        u = str(edge["source"])
        v = str(edge["target"])
        back = _shortest_path_in_scc(v, u, adj)
        if back is None:
            continue
        raw_cycle = [edge, *back]
        node_chain, edge_chain = _rotate_cycle(raw_cycle)
        sig = tuple(node_chain)
        if sig in seen_sigs:
            continue
        seen_sigs.add(sig)
        kinds = [str(e["dependency_kind"]) for e in edge_chain]
        simple_cycles.append({
            "node_chain": node_chain,
            "edge_chain": edge_chain,
            "length": len(edge_chain),
            "has_type_only": "type_only" in kinds,
            "has_deferred": "deferred" in kinds,
        })
    simple_cycles.sort(key=lambda c: (int(c["length"]), tuple(c["node_chain"])))
    return simple_cycles


def _edge_breaks_scc(members: list[str], scc_edges: list[dict[str, Any]], removed_edge_id: int) -> bool:
    succ: dict[str, set[str]] = {m: set() for m in members}
    for e in scc_edges:
        if int(e["edge_id"]) != removed_edge_id:
            succ[str(e["source"])].add(str(e["target"]))
    ordered_succ = {m: sorted(targets) for m, targets in succ.items()}
    return not any(len(c) >= 2 for c in _tarjan_scc(members, ordered_succ))


def _cut_candidates_for_scc(
    members: list[str],
    scc_edges: list[dict[str, Any]],
    simple_cycles: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    cycle_hits: dict[int, int] = {}
    for cyc in simple_cycles:
        for e in cyc["edge_chain"]:
            eid = int(e["edge_id"])
            cycle_hits[eid] = cycle_hits.get(eid, 0) + 1

    candidates: list[dict[str, Any]] = []
    for e in scc_edges:
        eid = int(e["edge_id"])
        dep_kind = str(e["dependency_kind"])
        breaks_scc = _edge_breaks_scc(members, scc_edges, eid)
        broken_count = cycle_hits.get(eid, 0)
        if dep_kind == "type_only":
            reason = "Cạnh chỉ dùng kiểu (type_only): ẩn hoặc tách kiểu không ảnh hưởng runtime."
        elif dep_kind == "deferred":
            reason = "Cạnh nạp trễ (deferred/dynamic): ưu tiên tách hoặc đảo phụ thuộc."
        elif breaks_scc:
            reason = "Cắt cạnh này phá vỡ toàn bộ thành phần liên thông mạnh."
        elif dep_kind == "unknown":
            reason = "Chưa rõ loại phụ thuộc (giữ unknown); cần mở mã nguồn xác minh trước khi cắt."
        else:
            reason = "Cạnh runtime trực tiếp; cần trích giao diện hoặc đảo chiều phụ thuộc."
        candidates.append({
            **e,
            "breaks_scc": breaks_scc,
            "cycles_broken": broken_count,
            "priority": _KIND_PRIORITY[dep_kind],
            "reason": reason,
        })

    candidates.sort(
        key=lambda c: (
            int(c["priority"]),
            0 if c["breaks_scc"] else 1,
            -int(c["cycles_broken"]),
            str(c["source"]),
            str(c["target"]),
            int(c["edge_id"]),
        )
    )
    return candidates


def _load_filtered_edges(
    conn: sqlite3.Connection,
    *,
    scope: CycleScope,
    edge_types: tuple[str, ...],
    excluded_ids: set[int],
    excluded_pairs: set[tuple[str, str]],
    source: SourcePolicy | None,
    include_tests: bool = False,
) -> list[dict[str, Any]]:
    if not edge_types:
        return []
    marks = ",".join("?" * len(edge_types))
    rows = conn.execute(
        "SELECT c.ma_canh, c.loai_canh, c.loai_con, c.muc_tin_cay, c.nguon_goc,"
        " c.dong_bang_chung, c.cot_bang_chung, c.giai_thich,"
        " ns.id_nut AS src_id, nd.id_nut AS dst_id,"
        " ts.duong_dan_tuong_doi AS src_file, td.duong_dan_tuong_doi AS dst_file,"
        " coalesce(ts.la_kiem_thu, 0) AS src_is_test, coalesce(td.la_kiem_thu, 0) AS dst_is_test"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
        f" WHERE c.loai_canh IN ({marks})"
        " ORDER BY c.ma_canh",
        edge_types,
    ).fetchall()

    out: list[dict[str, Any]] = []
    seen_edge_keys: set[tuple[str, str, int]] = set()
    for r in rows:
        eid = int(r["ma_canh"])
        if eid in excluded_ids:
            continue
        src_file = r["src_file"]
        dst_file = r["dst_file"]
        if src_file == EXTERNAL_FILE or dst_file == EXTERNAL_FILE:
            continue
        if (src_file and "://" in str(src_file)) or (dst_file and "://" in str(dst_file)):
            continue
        if not include_tests and (
            _is_test_cycle_file(str(src_file) if src_file else None, int(r["src_is_test"] or 0))
            or _is_test_cycle_file(str(dst_file) if dst_file else None, int(r["dst_is_test"] or 0))
        ):
            continue
        if source is not None:
            if src_file and not source.allows(str(src_file)):
                continue
            if dst_file and not source.allows(str(dst_file)):
                continue

        if scope == "file":
            if not src_file or not dst_file or src_file == dst_file:
                continue
            u, v = str(src_file), str(dst_file)
        elif scope == "module":
            if not src_file or not dst_file:
                continue
            u, v = _module_of(str(src_file)), _module_of(str(dst_file))
            if u == v:
                continue
        else:
            u, v = str(r["src_id"]), str(r["dst_id"])
            if u == v:
                continue

        if (u, v) in excluded_pairs:
            continue
        key = (u, v, eid)
        if key in seen_edge_keys:
            continue
        seen_edge_keys.add(key)

        ev_file = str(src_file) if src_file else None
        ev_line = int(r["dong_bang_chung"]) if r["dong_bang_chung"] is not None else None
        ev_col = int(r["cot_bang_chung"]) if r["cot_bang_chung"] is not None else None
        etype = str(r["loai_canh"])
        subtype = str(r["loai_con"]) if r["loai_con"] is not None else None
        confidence = str(r["muc_tin_cay"])
        origin = str(r["nguon_goc"])
        rationale = str(r["giai_thich"]) if r["giai_thich"] is not None else None
        # Chưa đọc đĩa trước SCC: chỉ phân loại theo metadata đồ thị, sau Tarjan SCC mới đọc đĩa cho cạnh trong chu trình!
        dep_kind = classify_cycle_edge(
            etype,
            subtype,
            confidence,
            origin,
            ev_line,
            rationale,
            source_file=None,
            root=None,
            source=None,
            line_cache=None,
        )
        missing_reason = (
            None
            if ev_file and ev_line is not None
            else f"Thiếu vị trí file:line bằng chứng cho cạnh {u} → {v} ({etype}, độ tin cậy {confidence})."
        )
        display_file = ev_file
        if source is not None and display_file:
            display_file = escape_display_identifier(display_file)
        out.append({
            "edge_id": eid,
            "source": u,
            "target": v,
            "source_node_id": str(r["src_id"]),
            "target_node_id": str(r["dst_id"]),
            "type": etype,
            "subtype": subtype,
            "dependency_kind": dep_kind,
            "confidence": confidence,
            "origin": origin,
            "file": display_file,
            "_raw_file": ev_file,
            "_rationale": rationale,
            "line": ev_line,
            "col": ev_col,
            "missing_reason": missing_reason,
        })
    return out


def _refine_scc_edges_from_disk(
    scc_edges: list[dict[str, Any]],
    *,
    root: Path | None,
    source: SourcePolicy | None,
    line_cache: dict[str, list[str] | None],
) -> list[dict[str, Any]]:
    effective_root = root or (source.root if source is not None else None)
    refined: list[dict[str, Any]] = []
    for e in scc_edges:
        raw_file = e.get("_raw_file")
        rationale = e.get("_rationale")
        dep_kind = e["dependency_kind"]
        if effective_root is not None and dep_kind != "type_only" and e["type"] == "IMPORTS":
            dep_kind = classify_cycle_edge(
                e["type"],
                e["subtype"],
                e["confidence"],
                e["origin"],
                e["line"],
                rationale,
                source_file=raw_file,
                root=effective_root,
                source=source,
                line_cache=line_cache,
            )
        clean_e = {k: v for k, v in e.items() if not k.startswith("_")}
        clean_e["dependency_kind"] = dep_kind
        refined.append(clean_e)
    return refined


def import_cycles(
    conn: sqlite3.Connection,
    limit: int = 20,
    *,
    scope: CycleScope = "file",
    relations: Iterable[str] | str | None = None,
    exclude_edges: Iterable[Any] | None = None,
    source: SourcePolicy | None = None,
    root: Path | None = None,
    partial_scan: bool | None = None,
    include_details: bool = False,
    include_tests: bool = False,
) -> dict[str, Any]:
    """Phát hiện SCC chu trình trên tập cạnh đã lọc.

    Giữ nguyên hình dạng tối giản `{"cycles": [{"files", "size"}], "total"}` khi gọi với tham số mặc định;
    khi truyền `include_details=True` (hoặc `analyze_cycles`), trả kèm `node_chain`, `edge_chain`,
    `simple_cycles`, `cut_candidates`, `is_partial`/`partial_scan` và `status`/`summary`.
    """
    if scope not in ("file", "module", "symbol"):
        raise ValueError(f"scope phải là file|module|symbol: {scope!r}")
    if limit < 1:
        raise ValueError(f"limit phải >= 1: {limit}")

    edge_types = _resolve_relations(relations)
    excluded_ids, excluded_pairs = _parse_exclusions(exclude_edges)
    filtered_edges = _load_filtered_edges(
        conn,
        scope=scope,
        edge_types=edge_types,
        excluded_ids=excluded_ids,
        excluded_pairs=excluded_pairs,
        source=source,
        include_tests=include_tests,
    )

    nodes_set: set[str] = set()
    succ_sets: dict[str, set[str]] = {}
    for e in filtered_edges:
        u, v = str(e["source"]), str(e["target"])
        nodes_set.add(u)
        nodes_set.add(v)
        succ_sets.setdefault(u, set()).add(v)
        succ_sets.setdefault(v, set())

    ordered_nodes = sorted(nodes_set)
    succ = {n: sorted(succ_sets.get(n, ())) for n in ordered_nodes}
    comps = sorted(
        (sorted(c) for c in _tarjan_scc(ordered_nodes, succ) if len(c) >= 2),
        key=lambda fs: (-len(fs), fs[0]),
    )

    legacy_only = (
        not include_details
        and scope == "file"
        and relations is None
        and exclude_edges is None
        and source is None
        and partial_scan is None
    )
    if legacy_only:
        return {
            "cycles": [{"files": fs[:MAX_FILES_PER_CYCLE], "size": len(fs)} for fs in comps[:limit]],
            "total": len(comps),
        }

    is_partial, partial_reasons = _detect_partial_scan(conn, partial_scan=partial_scan, source=source)
    cycles_out: list[dict[str, Any]] = []
    all_cuts: list[dict[str, Any]] = []
    line_cache: dict[str, list[str] | None] = {}

    for members in comps[:limit]:
        member_set = set(members)
        raw_scc_edges = [
            e for e in filtered_edges
            if e["source"] in member_set and e["target"] in member_set
        ]
        scc_edges = _refine_scc_edges_from_disk(
            raw_scc_edges,
            root=root,
            source=source,
            line_cache=line_cache,
        )
        # Khử cạnh trùng giữa cùng cặp (u, v) theo ưu tiên phân loại rõ nhất, vẫn giữ danh sách gốc nếu cần.
        scc_edges.sort(
            key=lambda e: (
                str(e["source"]),
                str(e["target"]),
                _KIND_PRIORITY[e["dependency_kind"]],
                e["line"] if e["line"] is not None else 10**9,
                int(e["edge_id"]),
            )
        )
        simple_cycles = _extract_simple_cycles(members, scc_edges)
        primary_node_chain = simple_cycles[0]["node_chain"] if simple_cycles else []
        primary_edge_chain = simple_cycles[0]["edge_chain"] if simple_cycles else []
        cut_candidates = _cut_candidates_for_scc(members, scc_edges, simple_cycles)
        all_cuts.extend(cut_candidates[:3])

        cycles_out.append({
            "files": members[:MAX_FILES_PER_CYCLE],
            "members": members[:MAX_FILES_PER_CYCLE],
            "size": len(members),
            "node_chain": primary_node_chain,
            "edge_chain": primary_edge_chain,
            "edges": scc_edges,
            "simple_cycles": simple_cycles,
            "cut_candidates": cut_candidates,
        })

    if comps:
        status = "cycles_detected"
        summary = f"Phát hiện {len(comps)} thành phần liên thông mạnh có chu trình."
    elif is_partial:
        status = "inconclusive_partial_scan"
        summary = (
            "Chưa phát hiện chu trình trong phần đã quét; đồ thị mới quét một phần nên không thể khẳng định không có chu trình."
        )
    else:
        status = "no_cycles_detected"
        summary = "Không phát hiện chu trình phụ thuộc trong phạm vi đã lọc."

    return {
        "cycles": cycles_out,
        "total": len(comps),
        "scope": scope,
        "relations": list(edge_types),
        "is_partial": is_partial,
        "partial_scan": is_partial,
        "partial_reasons": partial_reasons,
        "status": status,
        "summary": summary,
        "cut_candidates": all_cuts,
    }


def analyze_cycles(
    conn: sqlite3.Connection,
    limit: int = 20,
    *,
    scope: CycleScope = "file",
    relations: Iterable[str] | str | None = None,
    exclude_edges: Iterable[Any] | None = None,
    source: SourcePolicy | None = None,
    root: Path | None = None,
    partial_scan: bool | None = None,
    include_tests: bool = False,
) -> dict[str, Any]:
    """Bản đầy đủ B05 của `import_cycles` (kèm chuỗi cạnh thật, phân loại cạnh, điểm cắt và cảnh báo quét một phần)."""
    return import_cycles(
        conn,
        limit=limit,
        scope=scope,
        relations=relations,
        exclude_edges=exclude_edges,
        source=source,
        root=root,
        partial_scan=partial_scan,
        include_details=True,
        include_tests=include_tests,
    )
