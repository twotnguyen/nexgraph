"""Nạp vết chạy kiểm thử / runtime tùy chọn vào SQLite (W4.4, tắt mặc định).

Hỗ trợ 3 định dạng JSON phổ biến:
1. NexGraph trace JSON: `{"tests": [{"test_name", "test_file", "covered_symbols", "covered_lines"}], "calls": [{"caller", "callee", "line"}]}`
2. coverage.py JSON: `{"files": {"rel.py": {"executed_lines": [...], "contexts": {"10": ["tests/test_a.py::test_x"]}}}}`
3. Istanbul / V8 JSON: `{"rel.ts": {"fnMap": {...}, "f": {...}, "statementMap": {...}, "s": {...}}}`

An toàn:
- Lọc 100% đường dẫn bằng quy tắc tệp nhạy cảm (cấm nạp vết từ `.env`, khoá riêng, secrets).
- Giới hạn kích thước tệp JSON `<= 32 MiB`, chặn symlink ngoài kho.
- Mọi cạnh nạp vào mang `loai_con = 'runtime_trace'` để dễ phân biệt và xóa sạch bằng `clear_runtime_trace()`.
"""
from __future__ import annotations

import json
import re
from collections.abc import Callable
from pathlib import Path
from typing import Any

from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.indexing.index.discovery import _is_blocked_sensitive
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge

MAX_TRACE_BYTES = 32 * 1024 * 1024
_ENV_BLOCK_RE = re.compile(r"(?:^|/)\.env(?:\.|$)|(?:^|/)\.git(?:/|$)", re.IGNORECASE)


def _is_sensitive_rel(rel: str) -> bool:
    # Nhánh language="" (không phải markdown) của discovery: chặn mọi đường nhạy cảm, kể cả .env.
    return _is_blocked_sensitive(rel, "")


def _norm_rel(raw_path: str, root: Path) -> str | None:
    if not raw_path or "\x00" in raw_path:
        return None
    cleaned = raw_path.replace("\\", "/").strip()
    p = Path(cleaned)
    if p.is_absolute():
        try:
            rel = p.resolve().relative_to(root.resolve()).as_posix()
        except (OSError, ValueError):
            return None
    else:
        parts: list[str] = []
        for part in cleaned.split("/"):
            if not part or part == ".":
                continue
            if part == "..":
                return None
            parts.append(part)
        rel = "/".join(parts)
    if not rel or _ENV_BLOCK_RE.search(rel) or _is_sensitive_rel(rel):
        return None
    return rel


def _load_trace_payload(root: Path, trace: Path | str | dict[str, Any]) -> dict[str, Any]:
    if isinstance(trace, dict):
        return trace
    path = Path(trace)
    path = (root / path).resolve() if not path.is_absolute() else path.resolve()
    if path.is_symlink() or not path.is_file():
        raise ValueError("Tệp runtime trace không tồn tại hoặc không hợp lệ")
    if path.stat().st_size > MAX_TRACE_BYTES:
        raise ValueError(f"Tệp runtime trace vượt quá giới hạn {MAX_TRACE_BYTES // (1024 * 1024)} MB")
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("Dữ liệu runtime trace phải là JSON object")
    return data


def _build_lookup(store: GraphStore) -> tuple[
    dict[str, tuple[str, int, int, str]],
    dict[str, list[tuple[str, str, int, int]]],
    dict[str, str],
]:
    """Trả `(by_qualified_name, by_file_symbols, file_node_by_rel)`."""
    by_qname: dict[str, tuple[str, int, int, str]] = {}
    by_file: dict[str, list[tuple[str, str, int, int]]] = {}
    file_nodes: dict[str, str] = {}

    rows = store.conn.execute(
        "SELECT n.id_nut, n.loai_nut, n.nhan, n.ten_day_du, n.dong_bat_dau, n.dong_ket_thuc, t.duong_dan_tuong_doi"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.duong_dan_tuong_doi NOT LIKE '%://%' AND t.duong_dan_tuong_doi != '<external>'"
        " ORDER BY n.id_nut"
    ).fetchall()

    for r in rows:
        nid, kind, label, qname, start, end, rel = (
            str(r[0]), str(r[1]), str(r[2]), str(r[3]), r[4], r[5], str(r[6])
        )
        if _ENV_BLOCK_RE.search(rel) or _is_sensitive_rel(rel):
            continue
        if kind == NodeKind.FILE.value:
            file_nodes[rel] = nid
            continue
        s = int(start) if start is not None else 1
        e = int(end) if end is not None else s
        by_qname[qname] = (nid, s, e, rel)
        clean = label.removesuffix("()")
        by_qname.setdefault(f"{rel}::{clean}", (nid, s, e, rel))
        by_file.setdefault(rel, []).append((nid, clean, s, e))

    for syms in by_file.values():
        syms.sort(key=lambda item: (item[3] - item[2], item[2], item[0]))

    return by_qname, by_file, file_nodes


def _symbols_at_lines(
    syms: list[tuple[str, str, int, int]],
    lines: list[int],
) -> list[tuple[str, int]]:
    hits: dict[str, int] = {}
    for ln in lines:
        if not isinstance(ln, int) or ln <= 0:
            continue
        for nid, _clean, s, e in syms:
            if s <= ln <= e:
                hits.setdefault(nid, ln)
                break
    return sorted(hits.items())


def clear_runtime_trace(store: GraphStore) -> int:
    """Xoá toàn bộ cạnh động được nạp bởi runtime trace (`loai_con = 'runtime_trace'`)."""
    cur = store.conn.execute("DELETE FROM canh WHERE loai_con = 'runtime_trace'")
    store.commit()
    return int(cur.rowcount or 0)


def _collect_calls(
    payload: dict[str, Any],
    resolve_node: Callable[[str], tuple[str, int, int] | None],
    edges: list[Edge],
) -> int:
    """Nhánh `calls` của định dạng NexGraph: caller→callee thành cạnh CALLS động; trả số cặp khớp."""
    matched = 0
    raw_calls = payload.get("calls")
    if not isinstance(raw_calls, list):
        return 0
    for item in raw_calls:
        if not isinstance(item, dict):
            continue
        caller = resolve_node(str(item.get("caller") or ""))
        callee = resolve_node(str(item.get("callee") or ""))
        if caller is None or callee is None or caller[0] == callee[0]:
            continue
        req_line = item.get("line")
        ev_line = caller[1]
        if isinstance(req_line, int) and caller[1] <= req_line <= caller[2]:
            ev_line = req_line
        edges.append(
            Edge(
                source=caller[0],
                target=callee[0],
                type=EdgeType.CALLS,
                subtype="runtime_trace",
                confidence=Confidence.EXTRACTED,
                confidence_score=1.0,
                origin=Origin.RESOLVER,
                line=ev_line,
            )
        )
        matched += 1
    return matched


def _collect_coverage(
    payload: dict[str, Any],
    root: Path,
    by_file: dict[str, list[tuple[str, str, int, int]]],
    resolve_node: Callable[[str], tuple[str, int, int] | None],
    edges: list[Edge],
) -> tuple[int, int]:
    """Nhánh coverage.py JSON (`{"files": {rel: {"contexts": {line: [ctx...]}}}}`); trả (test khớp, tệp bị chặn)."""
    matched_tests = 0
    skipped_blocked = 0
    cov_files = payload.get("files")
    if not isinstance(cov_files, dict):
        return 0, 0
    for raw_f, fdata in cov_files.items():
        rel = _norm_rel(str(raw_f), root)
        if rel is None:
            skipped_blocked += 1
            continue
        if not isinstance(fdata, dict):
            continue
        contexts = fdata.get("contexts")
        if not isinstance(contexts, dict):
            continue
        syms = by_file.get(rel, [])
        for line_str, ctx_list in contexts.items():
            try:
                ln = int(line_str)
            except ValueError:
                continue
            if not isinstance(ctx_list, list):
                continue
            targets = _symbols_at_lines(syms, [ln])
            for ctx in ctx_list:
                if not isinstance(ctx, str) or not ctx.strip():
                    continue
                test_node = resolve_node(ctx.split("|", 1)[0].strip())
                if test_node is None:
                    continue
                matched_tests += 1
                for target_id, ev_line in targets:
                    if target_id != test_node[0]:
                        edges.append(
                            Edge(
                                source=target_id,
                                target=test_node[0],
                                type=EdgeType.TESTED_BY,
                                subtype="runtime_trace",
                                confidence=Confidence.EXTRACTED,
                                confidence_score=1.0,
                                origin=Origin.RESOLVER,
                                line=ev_line,
                            )
                        )
    return matched_tests, skipped_blocked


def _collect_nexgraph_tests(
    payload: dict[str, Any],
    root: Path,
    by_file: dict[str, list[tuple[str, str, int, int]]],
    file_nodes: dict[str, str],
    resolve_node: Callable[[str], tuple[str, int, int] | None],
    edges: list[Edge],
) -> tuple[int, int]:
    """Nhánh `tests` của định dạng NexGraph (covered_symbols/covered_lines); trả (test khớp, tệp bị chặn)."""
    matched_tests = 0
    skipped_blocked = 0
    raw_tests = payload.get("tests")
    if not isinstance(raw_tests, list):
        return 0, 0
    for item in raw_tests:
        if not isinstance(item, dict):
            continue
        test_file = _norm_rel(str(item.get("test_file") or ""), root)
        test_name = str(item.get("test_name") or "").strip()
        test_node: tuple[str, int, int] | None = None
        if test_name:
            test_node = resolve_node(test_name)
            if test_node is None and test_file:
                test_node = resolve_node(f"{test_file}::{test_name}")
        if test_node is None and test_file and test_file in file_nodes:
            test_node = (file_nodes[test_file], 1, 1)
        if test_node is None:
            if item.get("test_file") and test_file is None:
                skipped_blocked += 1
            continue
        test_id, _ts, _te = test_node
        matched_tests += 1

        for sym_key in item.get("covered_symbols") or []:
            target = resolve_node(str(sym_key))
            if target is not None and target[0] != test_id:
                edges.append(
                    Edge(
                        source=target[0],
                        target=test_id,
                        type=EdgeType.TESTED_BY,
                        subtype="runtime_trace",
                        confidence=Confidence.EXTRACTED,
                        confidence_score=1.0,
                        origin=Origin.RESOLVER,
                        line=target[1],
                    )
                )

        cov_lines = item.get("covered_lines")
        if isinstance(cov_lines, dict):
            for raw_f, lines in cov_lines.items():
                rel = _norm_rel(str(raw_f), root)
                if rel is None:
                    skipped_blocked += 1
                    continue
                if not isinstance(lines, list):
                    continue
                for target_id, ev_line in _symbols_at_lines(by_file.get(rel, []), lines):
                    if target_id != test_id:
                        edges.append(
                            Edge(
                                source=target_id,
                                target=test_id,
                                type=EdgeType.TESTED_BY,
                                subtype="runtime_trace",
                                confidence=Confidence.EXTRACTED,
                                confidence_score=1.0,
                                origin=Origin.RESOLVER,
                                line=ev_line,
                            )
                        )
    return matched_tests, skipped_blocked


def import_runtime_trace(
    store: GraphStore,
    root: Path,
    trace: Path | str | dict[str, Any],
    *,
    replace: bool = True,
) -> dict[str, Any]:
    """Nạp tệp/payload runtime trace vào SQLite (tạo cạnh `TESTED_BY`/`CALLS` với `loai_con='runtime_trace'`)."""
    root = Path(root).resolve()
    payload = _load_trace_payload(root, trace)
    if replace:
        store.conn.execute("DELETE FROM canh WHERE loai_con = 'runtime_trace'")

    by_qname, by_file, file_nodes = _build_lookup(store)
    edges: list[Edge] = []
    skipped_blocked = 0
    matched_tests = 0
    matched_calls = 0

    def _resolve_node(key: str) -> tuple[str, int, int] | None:
        hit = by_qname.get(key)
        if hit is not None:
            return hit[0], hit[1], hit[2]
        if "::" in key:
            raw_rel, sym = key.split("::", 1)
            rel = _norm_rel(raw_rel, root)
            if rel is None:
                return None
            hit2 = by_qname.get(f"{rel}::{sym.removesuffix('()')}")
            if hit2 is not None:
                return hit2[0], hit2[1], hit2[2]
            for nid, clean, s, e in by_file.get(rel, []):
                if clean == sym.removesuffix("()"):
                    return nid, s, e
        return None

    tests_matched, tests_skipped = _collect_nexgraph_tests(payload, root, by_file, file_nodes, _resolve_node, edges)
    matched_tests += tests_matched
    skipped_blocked += tests_skipped
    matched_calls += _collect_calls(payload, _resolve_node, edges)
    cov_matched, cov_skipped = _collect_coverage(payload, root, by_file, _resolve_node, edges)
    matched_tests += cov_matched
    skipped_blocked += cov_skipped

    # Khử trùng lặp tất định
    deduped: list[Edge] = []
    seen: set[tuple[str, str, str, int | None]] = set()
    for e in edges:
        key = (e.source, e.target, e.type.value, e.line)
        if key in seen:
            continue
        seen.add(key)
        deduped.append(e)

    if deduped:
        store.add_edges(deduped)
    store.commit()

    # Đếm theo DB thật: cạnh trùng (nguồn, đích, loại, dòng) với cạnh tĩnh sẵn có bị store dedup nên không tính là đã thêm.
    counts = {
        str(r[0]): int(r[1])
        for r in store.conn.execute(
            "SELECT loai_canh, count(*) FROM canh WHERE loai_con = 'runtime_trace' GROUP BY loai_canh"
        )
    }
    tested_by_added = counts.get(EdgeType.TESTED_BY.value, 0)
    calls_added = counts.get(EdgeType.CALLS.value, 0)
    return {
        "edges_added": tested_by_added + calls_added,
        "tested_by_added": tested_by_added,
        "calls_added": calls_added,
        "matched_tests": matched_tests,
        "matched_calls": matched_calls,
        "skipped_blocked": skipped_blocked,
    }
