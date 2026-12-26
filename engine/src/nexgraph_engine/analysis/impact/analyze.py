# Weighted reverse/forward impact propagation and 2-hop test discovery adapted from code-review-graph
# (https://github.com/tirth8205/code-review-graph, commit 29d8bd94312a02dc85b2f4e3e6c97ebe7e768fb8,
# MIT License, Copyright (c) 2026 Tirth Kanani; see `engine/third_party/code-review-graph/LICENSE` and `NOTICE`).
# Modified by NexGraph contributors, 2026.

"""Từ vùng đổi tới nút bị đổi, nút bị ảnh hưởng (lan truyền có trọng số), test liên quan và test gap."""
from __future__ import annotations

import json
import logging
import os
import re
import sqlite3
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, overload

from nexgraph_engine.analysis.changes.model import ChangeSet
from nexgraph_engine.analysis.changes.structural_delta import FileSnapshot, resolve_historical_cursor
from nexgraph_engine.analysis.impact import params
from nexgraph_engine.analysis.policy import SourcePolicy, protected_source
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.indexing.docs.secrets import redact_doc_secrets
from nexgraph_engine.indexing.index.discovery import (
    ALWAYS_SKIP_DIRS,
    CONFIG_LANGUAGES,
    DOC_LANGUAGE_BY_EXT,
    DOC_LANGUAGES,
    SKIP_DIRS,
    is_test_path,
    language_of,
)
from nexgraph_engine.indexing.index.extra_sources import is_source_path
from nexgraph_engine.indexing.index.tested_by import is_csharp_test_signature, is_js_ts_arrow_test_snippet
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.json_v1 import node_json as _node_json_base
from nexgraph_engine.storage.store.models import Node

logger = logging.getLogger(__name__)
_CONFIG_LANGUAGES = CONFIG_LANGUAGES | {"terraform"}
_BINARY_PROBE = 8192
_MAX_TEST_FILE_BYTES = 2 * 1024 * 1024
_TEST_HEADER_RE = re.compile(
    r"^\s*(?:it|test|describe|context|suite|spec)\s*(?:\.\s*(?:only|skip|each))?\s*\("
    r"|^\s*(?:async\s+)?def\s+test_",
    re.IGNORECASE,
)

_SYMBOL_EXCLUDED = ("file", "directory", "repository")
# Lan ngược chiều phụ thuộc: người gọi, người import, lớp con, thành phần giao diện... bị ảnh hưởng khi nút đích đổi.
_REVERSE_TYPES = (
    "CALLS", "INHERITS", "IMPLEMENTS", "IMPORTS", "REFERENCES", "USES_TYPE",
    "COMPOSES", "NAVIGATES_TO",
)
_GENERIC_BARREL_STEMS = frozenset({
    "index", "__init__", "main", "mod", "lib", "app", "types", "utils", "helpers", "constants",
})
_CHUNK = 400

_TYPE_EXPANDABLE_KINDS = ("class", "type", "mixin", "enum", "extension", "widget")
_EXPANDED_MEMBER_KINDS = ("method", "function", *_TYPE_EXPANDABLE_KINDS)
_COMMON_TEST_DIR_NAMES = frozenset({"test", "tests", "__tests__", "integration_test", "spec", "specs"})
_TEST_PATTERN_HINT_RE = re.compile(r"(?:^|[/*._-])(?:tests?|specs?|__tests__|integration_test)(?:[/*._-]|$)", re.IGNORECASE)
_EVIDENCE_RANK = {"direct": 3, "via_caller": 2, "import_only": 1, "text_match": 0}
_EVIDENCE_CONFIDENCE = {
    "direct": "strong",
    "via_caller": "indirect",
    "import_only": "candidate",
    "text_match": "candidate",
}
_NEW_CTOR_RE_TEMPLATE = r"\bnew\s+{sym}\s*(?:<[^>]*>)?\s*\("


@dataclass(frozen=True)
class Impacted:
    node: Node
    score: float
    hops: int


@dataclass(frozen=True)
class ImpactReport:
    changed_nodes: list[Node] = field(default_factory=list)
    impacted: list[Impacted] = field(default_factory=list)
    tests: list[Node] = field(default_factory=list)
    test_gaps: list[Node] = field(default_factory=list)
    truncated: bool = False
    test_paths: list[dict[str, Any]] = field(default_factory=list)
    test_status: str = "no_linked_tests"
    test_coverage: dict[str, Any] = field(default_factory=dict)


def _chunks(items: list, size: int = _CHUNK):
    for i in range(0, len(items), size):
        yield items[i:i + size]


def _nodes(conn: sqlite3.Connection, pks: list[int]) -> list[Node]:
    return GraphStore(conn).nodes_by_pk(pks)


def map_to_nodes(conn: sqlite3.Connection, changes: ChangeSet) -> list[Node]:
    """Nút ký hiệu của tệp đổi có khoảng dòng giao với một đoạn đổi (cả tệp khi xoá hoặc không có đoạn)."""
    pks: list[int] = []
    excluded = ",".join(f"'{k}'" for k in _SYMBOL_EXCLUDED)
    for f in changes.files:
        rows = conn.execute(
            "SELECT n.ma_nut, n.dong_bat_dau, n.dong_ket_thuc FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            f" WHERE t.duong_dan_tuong_doi = ? AND n.loai_nut NOT IN ({excluded})"
            " ORDER BY n.dong_bat_dau, n.ma_nut", (f.path,)).fetchall()
        for r in rows:
            if f.status == "D" or f.ranges is None:
                pks.append(r["ma_nut"])
                continue
            start = r["dong_bat_dau"]
            if start is None:
                continue
            end = r["dong_ket_thuc"] if r["dong_ket_thuc"] is not None else start
            if any(start <= b and end >= a for a, b in f.ranges):
                pks.append(r["ma_nut"])
    return _nodes(conn, pks[:params.MAX_CHANGED_NODES])


def _neighbors(conn: sqlite3.Connection, pks: list[int], *, include_http: bool = True) -> tuple[list[tuple[int, int, str]], bool]:
    """(nút xuất phát, nút bị ảnh hưởng, loại cạnh); ưu tiên caller sản xuất trước khi áp trần MAX_FAN_IN."""
    rows: list[tuple[int, int, str]] = []
    capped = False
    reverse_types = (*_REVERSE_TYPES, "HTTP_CALLS") if include_http else _REVERSE_TYPES
    marks_types = ",".join(f"'{t}'" for t in reverse_types)
    prod_count: dict[int, int] = {}
    test_count: dict[int, int] = {}
    for chunk in _chunks(pks):
        marks = ",".join("?" * len(chunk))
        for r in conn.execute(
                f"SELECT c.ma_nut_dich, c.ma_nut_nguon, c.loai_canh, s.la_kiem_thu, s.loai_nut"
                f" FROM canh c JOIN nut s ON s.ma_nut = c.ma_nut_nguon"
                f" WHERE c.ma_nut_dich IN ({marks}) AND c.loai_canh IN ({marks_types})"
                f" ORDER BY s.la_kiem_thu ASC, c.ma_canh ASC", chunk):
            src_pk = int(r[0])
            is_t = bool(r[3]) or str(r[4]) == "test"
            bucket = test_count if is_t else prod_count
            if bucket.get(src_pk, 0) >= params.MAX_FAN_IN:
                capped = True
                continue
            bucket[src_pk] = bucket.get(src_pk, 0) + 1
            rows.append((src_pk, int(r[1]), str(r[2])))
        for r in conn.execute(
                f"SELECT ma_nut_nguon, ma_nut_dich, 'TESTED_BY' FROM canh WHERE ma_nut_nguon IN ({marks})"
                " AND loai_canh = 'TESTED_BY' ORDER BY ma_canh", chunk):
            src_pk = int(r[0])
            if test_count.get(src_pk, 0) >= params.MAX_FAN_IN:
                capped = True
                continue
            test_count[src_pk] = test_count.get(src_pk, 0) + 1
            rows.append((src_pk, int(r[1]), str(r[2])))
        if include_http:
            # handler --HANDLES--> route: route và caller --HTTP_CALLS--> route đều bị ảnh hưởng khi handler đổi (W2.6)
            for r in conn.execute(
                    f"SELECT ma_nut_nguon, ma_nut_dich, 'HANDLES' FROM canh WHERE ma_nut_nguon IN ({marks})"
                    " AND loai_canh = 'HANDLES' ORDER BY ma_canh", chunk):
                src_pk = int(r[0])
                if prod_count.get(src_pk, 0) >= params.MAX_FAN_IN:
                    capped = True
                    continue
                prod_count[src_pk] = prod_count.get(src_pk, 0) + 1
                rows.append((src_pk, int(r[1]), str(r[2])))
            for r in conn.execute(
                    f"SELECT h.ma_nut_nguon, c.ma_nut_nguon, 'HTTP_CALLS', s.la_kiem_thu, s.loai_nut"
                    f" FROM canh h JOIN canh c ON c.ma_nut_dich = h.ma_nut_dich"
                    f" JOIN nut s ON s.ma_nut = c.ma_nut_nguon"
                    f" WHERE h.loai_canh = 'HANDLES' AND c.loai_canh = 'HTTP_CALLS'"
                    f" AND h.ma_nut_nguon IN ({marks})"
                    f" ORDER BY s.la_kiem_thu ASC, c.ma_canh ASC", chunk):
                src_pk = int(r[0])
                is_t = bool(r[3]) or str(r[4]) == "test"
                bucket = test_count if is_t else prod_count
                if bucket.get(src_pk, 0) >= params.MAX_FAN_IN:
                    capped = True
                    continue
                bucket[src_pk] = bucket.get(src_pk, 0) + 1
                rows.append((src_pk, int(r[1]), str(r[2])))
    return rows, capped


def propagate(
    conn: sqlite3.Connection,
    seeds: list[str],
    *,
    include_http: bool = True,
    source: SourcePolicy | None = None,
) -> tuple[list[Impacted], bool]:
    """Điểm của đường dài d = (tích trọng số các cạnh) × DECAY^(d-1); nút giữ điểm lớn nhất. Trả (kết quả, bị cắt)."""
    seed_pks: dict[int, str] = {}
    for chunk in _chunks(list(seeds)):
        for r in conn.execute(f"SELECT ma_nut, id_nut FROM nut WHERE id_nut IN ({','.join('?' * len(chunk))})", chunk):
            seed_pks[r[0]] = r[1]
    best: dict[int, tuple[float, int]] = {}
    frontier: dict[int, float] = {pk: 1.0 for pk in seed_pks}
    truncated = False
    for depth in range(1, params.MAX_DEPTH + 1):
        if not frontier:
            break
        rows, capped = _neighbors(conn, list(frontier), include_http=include_http)
        truncated |= capped
        nxt: dict[int, float] = {}
        for at, other, type_ in rows:
            if other in seed_pks:
                continue
            score = frontier[at] * params.WEIGHTS[type_] * (params.DECAY if depth > 1 else 1.0)
            if score < params.MIN_SCORE:
                continue
            cur = best.get(other)
            if cur is None or score > cur[0] + 1e-12 or (abs(score - cur[0]) <= 1e-12 and depth < cur[1]):
                best[other] = (score, depth)
            if score > nxt.get(other, 0.0):
                nxt[other] = score
        # chỉ mở rộng tiếp từ đường tốt nhất của nút (đường kém hơn không thể cho điểm cao hơn)
        frontier = {pk: sc for pk, sc in nxt.items() if best[pk] == (sc, depth)}
    ordered = sorted(best.items(), key=lambda kv: (-kv[1][0], kv[1][1], kv[0]))
    pks = [pk for pk, _ in ordered]
    by_pk = dict(zip(pks, _nodes(conn, pks), strict=True)) if pks else {}
    items = [
        Impacted(by_pk[pk], round(sc, 6), d)
        for pk, (sc, d) in ordered
        if _node_allowed_by_source(by_pk[pk], source)
    ]
    items.sort(key=lambda i: (-i.score, i.hops, i.node.id))
    return items, truncated


_OWNER_KINDS = "('class', 'mixin', 'enum', 'extension', 'widget', 'file')"


def _direct_tested_by(conn: sqlite3.Connection, pks: list[int]) -> set[int]:
    out: set[int] = set()
    for chunk in _chunks(pks):
        marks = ",".join("?" * len(chunk))
        for r in conn.execute(
                f"SELECT ma_nut_dich FROM canh WHERE loai_canh = 'TESTED_BY' AND ma_nut_nguon IN ({marks})",
                chunk):
            out.add(r[0])
    return out


def _owners_of(conn: sqlite3.Connection, pks: list[int]) -> tuple[set[int], set[int]]:
    """Leo tối đa 2 bậc CONTAINS/DEFINES (method -> class -> file), tách chủ sở hữu kiểu và chủ sở hữu tệp."""
    type_owners: set[int] = set()
    file_owners: set[int] = set()
    frontier = list(pks)
    for _ in range(2):
        next_owners: list[int] = []
        for chunk in _chunks(frontier):
            marks = ",".join("?" * len(chunk))
            for r in conn.execute(
                    f"SELECT DISTINCT c.ma_nut_nguon, p.loai_nut FROM canh c JOIN nut p ON p.ma_nut = c.ma_nut_nguon"
                    f" WHERE c.loai_canh IN ('CONTAINS', 'DEFINES') AND c.ma_nut_dich IN ({marks})"
                    f" AND p.loai_nut IN {_OWNER_KINDS}", chunk):
                pk, kind = r[0], r[1]
                bucket = file_owners if kind == "file" else type_owners
                if pk not in bucket:
                    bucket.add(pk)
                    next_owners.append(pk)
        if not next_owners:
            break
        frontier = next_owners
    return type_owners, file_owners


def _import_tested_by(conn: sqlite3.Connection, owner_pks: list[int]) -> set[int]:
    out: set[int] = set()
    for chunk in _chunks(owner_pks):
        marks = ",".join("?" * len(chunk))
        for r in conn.execute(
                f"SELECT ma_nut_dich FROM canh WHERE loai_canh = 'TESTED_BY'"
                f" AND loai_con IN ('import', 'tested_by.import_fallback')"
                f" AND ma_nut_nguon IN ({marks})", chunk):
            out.add(r[0])
    return out


def _type_direct_tested_by(conn: sqlite3.Connection, type_pks: list[int]) -> set[int]:
    """`TESTED_BY (direct)` gắn trên lớp/mixin/extension/widget — loại trừ test đã có `TESTED_BY (direct)`
    tới một phương thức cụ thể của chính kiểu đó để không che lấp phương thức anh em chưa được test."""
    out: set[int] = set()
    for chunk in _chunks(type_pks):
        marks = ",".join("?" * len(chunk))
        for r in conn.execute(
                f"SELECT c.ma_nut_dich FROM canh c"
                f" WHERE c.loai_canh = 'TESTED_BY' AND c.loai_con IN ('direct', 'tested_by.direct')"
                f" AND c.ma_nut_nguon IN ({marks})"
                " AND NOT EXISTS ("
                "   SELECT 1 FROM canh m JOIN canh td ON td.ma_nut_nguon = m.ma_nut_dich"
                "   WHERE m.ma_nut_nguon = c.ma_nut_nguon AND m.loai_canh IN ('CONTAINS', 'DEFINES')"
                "     AND td.loai_canh = 'TESTED_BY' AND td.loai_con IN ('direct', 'tested_by.direct')"
                "     AND td.ma_nut_dich = c.ma_nut_dich)", chunk):
            out.add(r[0])
    return out


def _is_test_node(node: Node) -> bool:
    return (
        node.is_test
        or node.kind == NodeKind.TEST
        or ((node.language == "csharp" or (node.file or "").lower().endswith(".cs")) and is_csharp_test_signature(node.signature))
    )


def _is_test_pk_row(kind: str, is_test_flag: int, file_path: str | None, signature: str | None) -> bool:
    return (
        bool(is_test_flag)
        or kind == "test"
        or ((file_path or "").lower().endswith(".cs") and is_csharp_test_signature(signature))
    )


def _expand_type_members(
    conn: sqlite3.Connection,
    seed_pks: list[int],
    *,
    max_depth: int = 2,
) -> tuple[set[int], dict[int, tuple[int, str]]]:
    """Mở rộng có giới hạn từ `class`/`type` sang method/function qua `DEFINES`/`CONTAINS`.

    Tuyệt đối KHÔNG mở rộng từ nút `file`, `directory`, `repository` (graphify #6183).
    Trả về `(member_pks, parent_edge_by_child)` với `parent_edge_by_child[child] = (parent, relation)`.
    """
    if not seed_pks:
        return set(), {}
    type_marks = ",".join(f"'{k}'" for k in _TYPE_EXPANDABLE_KINDS)
    member_marks = ",".join(f"'{k}'" for k in _EXPANDED_MEMBER_KINDS)
    expandable: list[int] = []
    for chunk in _chunks(seed_pks):
        marks = ",".join("?" * len(chunk))
        for r in conn.execute(
            f"SELECT ma_nut FROM nut WHERE ma_nut IN ({marks}) AND loai_nut IN ({type_marks})",
            chunk,
        ):
            expandable.append(int(r[0]))
    if not expandable:
        return set(), {}

    members: set[int] = set()
    parent_edge: dict[int, tuple[int, str]] = {}
    visited = set(expandable)
    frontier = expandable
    for _ in range(max_depth):
        if not frontier:
            break
        nxt: list[int] = []
        for chunk in _chunks(frontier):
            marks = ",".join("?" * len(chunk))
            for r in conn.execute(
                "SELECT c.ma_nut_nguon, c.ma_nut_dich, c.loai_canh, d.loai_nut"
                " FROM canh c JOIN nut d ON d.ma_nut = c.ma_nut_dich"
                f" WHERE c.loai_canh IN ('DEFINES', 'CONTAINS') AND c.ma_nut_nguon IN ({marks})"
                f" AND d.loai_nut IN ({member_marks}) ORDER BY c.ma_canh",
                chunk,
            ):
                src_pk, dst_pk, rel = int(r[0]), int(r[1]), str(r[2])
                if dst_pk in visited:
                    continue
                visited.add(dst_pk)
                members.add(dst_pk)
                parent_edge[dst_pk] = (src_pk, rel)
                if r[3] in _TYPE_EXPANDABLE_KINDS:
                    nxt.append(dst_pk)
        frontier = nxt
    return members, parent_edge


def _scan_unindexed_disk_tests(
    root: Path,
    indexed_files: set[str],
    *,
    source: SourcePolicy | None = None,
    max_entries: int = 5000,
) -> tuple[list[str], list[str]]:
    """Quét nhẹ trên đĩa xem có thư mục/tệp test nào chưa nằm trong chỉ mục `tep` hay không."""
    unindexed_dirs: set[str] = set()
    unindexed_files: list[str] = []
    root = Path(root)
    if not root.is_dir():
        return [], []
    stack: list[tuple[Path, str]] = [(root, "")]
    visited_entries = 0
    while stack and visited_entries < max_entries:
        cur_dir, rel_dir = stack.pop()
        try:
            entries = sorted(os.scandir(cur_dir), key=lambda e: e.name)
        except OSError:
            continue
        for entry in entries:
            visited_entries += 1
            if visited_entries > max_entries:
                break
            if entry.is_symlink() or "\\" in entry.name:
                continue
            name = entry.name
            rel = f"{rel_dir}/{name}" if rel_dir else name
            if source is not None and not source.allows(rel, directory=entry.is_dir(follow_symlinks=False)):
                continue
            try:
                is_dir = entry.is_dir(follow_symlinks=False)
                is_file = not is_dir and entry.is_file(follow_symlinks=False)
            except OSError:
                continue
            if is_dir:
                if name in ALWAYS_SKIP_DIRS or name in SKIP_DIRS or name.startswith("."):
                    continue
                stack.append((Path(entry.path), rel))
            elif is_file and is_test_path(rel) and rel not in indexed_files:
                # Chỉ tính tệp mã kiểm thử thật (bỏ qua `.gitignore`, `README.md`, `package.json`, fixture JSON/YAML...).
                lang = language_of(rel)
                if lang is None or lang in DOC_LANGUAGES or lang in _CONFIG_LANGUAGES:
                    continue
                unindexed_files.append(rel)
                top_dir = rel.split("/", 1)[0] if "/" in rel else "."
                parts_lower = [p.lower() for p in rel.split("/")[:-1]]
                test_dir = next(
                    ("/".join(rel.split("/")[:i + 1]) for i, p in enumerate(parts_lower) if p in _COMMON_TEST_DIR_NAMES),
                    top_dir,
                )
                unindexed_dirs.add(test_dir)
                if len(unindexed_files) >= 20:
                    return sorted(unindexed_dirs), unindexed_files
    return sorted(unindexed_dirs), unindexed_files


def _node_allowed_by_source(node: Node, source: SourcePolicy | None) -> bool:
    if source is None:
        return True
    file = node.id.removesuffix("#directory") if node.kind == NodeKind.DIRECTORY else node.file
    if file is None or file == EXTERNAL_FILE:
        return True
    return source.allows(file, directory=node.kind == NodeKind.DIRECTORY)


def _node_id_allowed_by_source(
    store: GraphStore,
    node_id: str,
    source: SourcePolicy | None,
) -> bool:
    if source is None:
        return True
    node = store.get_node(node_id)
    if node is not None:
        return _node_allowed_by_source(node, source)
    if "::" in node_id:
        return source.allows(node_id.split("::", 1)[0])
    if node_id.endswith("#file"):
        return source.allows(node_id[:-5])
    if node_id.endswith("#directory"):
        return source.allows(node_id[:-10], directory=True)
    return True


def _filter_scope_traversed(
    conn: sqlite3.Connection,
    scope_traversed: dict[str, Any] | None,
    source: SourcePolicy | None,
) -> dict[str, Any]:
    if not scope_traversed:
        return {}
    out = dict(scope_traversed)
    if source is None:
        return out
    raw_ids = out.get("covered_node_ids")
    if isinstance(raw_ids, list):
        store = GraphStore(conn)
        allowed_ids = [
            nid for nid in raw_ids
            if isinstance(nid, str) and _node_id_allowed_by_source(store, nid, source)
        ]
        out["covered_node_ids"] = allowed_ids
        out["covered_nodes_count"] = len(allowed_ids)
    return out


def assess_test_coverage(
    conn: sqlite3.Connection,
    *,
    root: Path | None = None,
    source: SourcePolicy | None = None,
    scope_traversed: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Phân biệt rõ 'không tìm thấy test liên kết' (`sufficient`) với 'chỉ mục test chưa đủ độ phủ' (`insufficient_test_index`)."""
    file_rows = conn.execute(
        "SELECT duong_dan_tuong_doi, la_kiem_thu FROM tep WHERE duong_dan_tuong_doi <> ?",
        (EXTERNAL_FILE,),
    ).fetchall()
    indexed_files: set[str] = set()
    indexed_test_files = 0
    for r in file_rows:
        rel = str(r[0])
        if source is not None and not source.allows(rel):
            continue
        indexed_files.add(rel)
        if int(r[1]) == 1:
            indexed_test_files += 1

    test_node_rows = conn.execute(
        "SELECT n.loai_nut, n.la_kiem_thu, n.chu_ky, t.duong_dan_tuong_doi"
        " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
    ).fetchall()
    indexed_test_nodes = 0
    for r in test_node_rows:
        fpath = str(r[3]) if r[3] is not None else None
        if fpath and source is not None and fpath != EXTERNAL_FILE and not source.allows(fpath):
            continue
        if _is_test_pk_row(str(r[0]), int(r[1]), fpath, r[2]):
            indexed_test_nodes += 1

    run_row = conn.execute(
        "SELECT thu_muc_con, mau_bo_qua FROM lan_lap_chi_muc"
        " WHERE loai = 'day_du' AND trang_thai IN ('cho', 'cau_truc', 'phan_giai', 'hoan_tat')"
        " ORDER BY ma_lan DESC LIMIT 1"
    ).fetchone()
    scoped_subdir: str | None = str(run_row[0]) if run_row and run_row[0] else None
    excluded_test_patterns: list[str] = []
    if run_row and run_row[1]:
        try:
            raw_excl = json.loads(run_row[1])
            if isinstance(raw_excl, list):
                excluded_test_patterns = [
                    str(p) for p in raw_excl if isinstance(p, str) and _TEST_PATTERN_HINT_RE.search(p)
                ]
        except (ValueError, TypeError):
            pass

    failed_test_files: list[str] = []
    for r in conn.execute(
        "SELECT DISTINCT t.duong_dan_tuong_doi FROM loi_phan_tich l"
        " JOIN tep t ON t.ma_tep = l.ma_tep"
        " WHERE t.la_kiem_thu = 1 AND l.loai IN ('parse_unusable', 'read', 'extract', 'oversized')"
    ):
        rel = str(r[0])
        if source is None or source.allows(rel):
            failed_test_files.append(rel)

    unindexed_test_dirs: list[str] = []
    unindexed_test_files: list[str] = []
    if root is not None:
        unindexed_test_dirs, unindexed_test_files = _scan_unindexed_disk_tests(
            Path(root), indexed_files, source=source
        )

    reason: str | None = None
    if unindexed_test_files or unindexed_test_dirs:
        reason = "unindexed_test_dirs"
    elif excluded_test_patterns:
        reason = "excluded_test_patterns"
    elif indexed_test_files == 0 and indexed_test_nodes == 0:
        reason = "scoped_subdir_excludes_tests" if scoped_subdir else "no_test_files_indexed"
    elif failed_test_files:
        reason = "test_parse_errors"
    elif scoped_subdir and indexed_test_files == 0:
        reason = "scoped_subdir_excludes_tests"

    status = "insufficient_test_index" if reason is not None else "sufficient"
    filtered_scope = _filter_scope_traversed(conn, scope_traversed, source)
    return {
        "status": status,
        "reason": reason,
        "indexed_test_files": indexed_test_files,
        "indexed_test_nodes": indexed_test_nodes,
        "scoped_subdir": scoped_subdir,
        "excluded_test_patterns": excluded_test_patterns,
        "failed_test_files": sorted(failed_test_files),
        "unindexed_test_dirs": unindexed_test_dirs,
        "unindexed_test_files": unindexed_test_files,
        "scope_traversed": filtered_scope,
    }


def _edge_step(
    from_id: str,
    to_id: str,
    relation: str,
    *,
    subtype: str | None = None,
    line: int | None = None,
) -> dict[str, Any]:
    return {
        "from": from_id,
        "to": to_id,
        "relation": relation,
        "subtype": subtype,
        "line": line,
    }


def _consolidate_test_paths(
    raw_paths: list[dict[str, Any]],
    node_by_id: dict[str, Node],
    *,
    include_node_fields: bool = True,
) -> list[dict[str, Any]]:
    grouped: dict[str, list[dict[str, Any]]] = {}
    for p in raw_paths:
        tid = p["test_id"]
        grouped.setdefault(tid, []).append(p)

    consolidated: list[dict[str, Any]] = []
    for tid, candidates in grouped.items():
        node = node_by_id.get(tid)
        if node is None:
            continue
        sorted_cands = sorted(
            candidates,
            key=lambda c: (
                -_EVIDENCE_RANK.get(c["evidence_type"], 0),
                int(c.get("hops", 99)),
                tuple(c.get("node_chain") or ()),
            ),
        )
        primary = sorted_cands[0]
        seen_sec: set[tuple[str, tuple[str, ...]]] = {
            (primary["evidence_type"], tuple(primary.get("node_chain") or ()))
        }
        secondary: list[dict[str, Any]] = []
        for cand in sorted_cands[1:]:
            key = (cand["evidence_type"], tuple(cand.get("node_chain") or ()))
            if key in seen_sec:
                continue
            seen_sec.add(key)
            secondary.append({
                "evidence_type": cand["evidence_type"],
                "confidence": cand["confidence"],
                "via_caller": cand.get("via_caller"),
                "edge_chain": cand.get("edge_chain", []),
                "node_chain": cand.get("node_chain", []),
                "hops": cand.get("hops", 1),
            })

        base_item = _node_json(node) if include_node_fields else {"id": node.id}
        consolidated.append({
            **base_item,
            "test_id": tid,
            "evidence_type": primary["evidence_type"],
            "confidence": primary["confidence"],
            "via_caller": primary.get("via_caller"),
            "edge_chain": primary.get("edge_chain", []),
            "node_chain": primary.get("node_chain", []),
            "hops": primary.get("hops", 1),
            "secondary_paths": secondary,
        })

    consolidated.sort(
        key=lambda item: (
            -_EVIDENCE_RANK.get(item["evidence_type"], 0),
            item.get("file") or "",
            item.get("line_start") or 0,
            item["test_id"],
        )
    )
    return consolidated


def _walk_reverse_non_test_callers(
    conn: sqlite3.Connection,
    direct_seed_pks: set[int],
    *,
    include_http: bool,
) -> tuple[set[int], dict[int, int], dict[int, tuple[int, str, str | None, int | None]]]:
    covered = set(direct_seed_pks)
    caller_hop: dict[int, int] = {pk: 0 for pk in direct_seed_pks}
    caller_next_edge: dict[int, tuple[int, str, str | None, int | None]] = {}
    frontier = sorted(direct_seed_pks)
    call_rels = ("CALLS", "HTTP_CALLS") if include_http else ("CALLS",)
    rel_marks = ",".join(f"'{r}'" for r in call_rels)

    for hop in range(1, 3):
        callers: list[int] = []
        for chunk in _chunks(frontier):
            marks = ",".join("?" * len(chunk))
            for r in conn.execute(
                f"SELECT c.ma_nut_nguon, c.ma_nut_dich, c.loai_canh, c.loai_con, c.dong_bang_chung,"
                f" s.loai_nut, s.la_kiem_thu, s.chu_ky, t.duong_dan_tuong_doi"
                f" FROM canh c JOIN nut s ON s.ma_nut = c.ma_nut_nguon"
                f" LEFT JOIN tep t ON t.ma_tep = s.ma_tep"
                f" WHERE c.loai_canh IN ({rel_marks}) AND c.ma_nut_dich IN ({marks})"
                f" ORDER BY s.la_kiem_thu ASC, c.ma_canh ASC LIMIT {params.MAX_FAN_IN}",
                chunk,
            ):
                src_pk, dst_pk = int(r[0]), int(r[1])
                if _is_test_pk_row(str(r[5]), int(r[6]), r[8], r[7]):
                    continue
                if src_pk not in covered:
                    covered.add(src_pk)
                    caller_hop[src_pk] = hop
                    caller_next_edge[src_pk] = (dst_pk, str(r[2]), r[3], r[4])
                    callers.append(src_pk)
            if include_http:
                # handler --HANDLES--> route <--HTTP_CALLS-- client: đi ngược 2 cạnh từ handler tới client gọi API.
                for r in conn.execute(
                    f"SELECT c.ma_nut_nguon, h.ma_nut_nguon, 'HTTP_CALLS', c.loai_con, c.dong_bang_chung,"
                    f" s.loai_nut, s.la_kiem_thu, s.chu_ky, t.duong_dan_tuong_doi"
                    f" FROM canh h JOIN canh c ON c.ma_nut_dich = h.ma_nut_dich"
                    f" JOIN nut s ON s.ma_nut = c.ma_nut_nguon"
                    f" LEFT JOIN tep t ON t.ma_tep = s.ma_tep"
                    f" WHERE h.loai_canh = 'HANDLES' AND c.loai_canh = 'HTTP_CALLS'"
                    f" AND h.ma_nut_nguon IN ({marks})"
                    f" ORDER BY s.la_kiem_thu ASC, c.ma_canh ASC LIMIT {params.MAX_FAN_IN}",
                    chunk,
                ):
                    src_pk, dst_pk = int(r[0]), int(r[1])
                    if _is_test_pk_row(str(r[5]), int(r[6]), r[8], r[7]):
                        continue
                    if src_pk not in covered:
                        covered.add(src_pk)
                        caller_hop[src_pk] = hop
                        caller_next_edge[src_pk] = (dst_pk, str(r[2]), r[3], r[4])
                        callers.append(src_pk)
        frontier = callers
    return covered, caller_hop, caller_next_edge


def _query_raw_test_calls_and_imports(
    conn: sqlite3.Connection,
    covered: set[int],
    import_targets: list[int],
) -> tuple[list[tuple[int, int, str, str | None, int | None]], list[tuple[int, int, str, str | None, int | None]], set[int]]:
    raw_calls: list[tuple[int, int, str, str | None, int | None]] = []
    raw_imports: list[tuple[int, int, str, str | None, int | None]] = []
    extra_pks: set[int] = set()
    for chunk in _chunks(sorted(covered)):
        marks = ",".join("?" * len(chunk))
        for r in conn.execute(
            "SELECT c.ma_nut_nguon, c.ma_nut_dich, c.loai_canh, c.loai_con, c.dong_bang_chung,"
            " s.loai_nut, s.la_kiem_thu, s.chu_ky, t.duong_dan_tuong_doi"
            " FROM canh c JOIN nut s ON s.ma_nut = c.ma_nut_nguon"
            " LEFT JOIN tep t ON t.ma_tep = s.ma_tep"
            " WHERE (c.loai_canh = 'CALLS' OR (c.loai_canh = 'REFERENCES' AND c.loai_con = 'instantiates'))"
            f" AND c.ma_nut_dich IN ({marks}) ORDER BY c.ma_canh",
            chunk,
        ):
            if _is_test_pk_row(str(r[5]), int(r[6]), r[8], r[7]):
                raw_calls.append((int(r[0]), int(r[1]), str(r[2]), r[3], r[4]))
                extra_pks.add(int(r[0]))
    for chunk in _chunks(import_targets):
        marks = ",".join("?" * len(chunk))
        for r in conn.execute(
            "SELECT c.ma_nut_nguon, c.ma_nut_dich, c.loai_canh, c.loai_con, c.dong_bang_chung,"
            " s.loai_nut, s.la_kiem_thu, s.chu_ky, t.duong_dan_tuong_doi"
            " FROM canh c JOIN nut s ON s.ma_nut = c.ma_nut_nguon"
            " JOIN nut d ON d.ma_nut = c.ma_nut_dich"
            " LEFT JOIN tep t ON t.ma_tep = s.ma_tep"
            f" WHERE c.loai_canh = 'IMPORTS' AND c.ma_nut_dich IN ({marks})"
            " AND NOT EXISTS ("
            "   SELECT 1 FROM canh cc JOIN nut cs ON cs.ma_nut = cc.ma_nut_nguon"
            "   JOIN nut cd ON cd.ma_nut = cc.ma_nut_dich"
            "   WHERE cc.loai_canh = 'CALLS' AND cs.ma_tep = s.ma_tep AND cd.ma_tep = d.ma_tep)"
            " ORDER BY c.ma_canh",
            chunk,
        ):
            if _is_test_pk_row(str(r[5]), int(r[6]), r[8], r[7]):
                raw_imports.append((int(r[0]), int(r[1]), str(r[2]), r[3], r[4]))
                extra_pks.add(int(r[0]))
    return raw_calls, raw_imports, extra_pks


def _build_chain_to_seed(
    from_pk: int,
    target_pk: int,
    pk_to_node: dict[int, Node],
    caller_hop: dict[int, int],
    caller_next_edge: dict[int, tuple[int, str, str | None, int | None]],
    member_parent_edge: dict[int, tuple[int, str]],
) -> tuple[list[dict[str, Any]], list[str], str | None]:
    steps: list[dict[str, Any]] = []
    nodes_seq: list[str] = [pk_to_node[from_pk].id]
    via_caller_id: str | None = pk_to_node[from_pk].id if caller_hop.get(from_pk, 0) > 0 else None
    cur = from_pk
    guard = 0
    while cur in caller_next_edge and guard < 6:
        guard += 1
        nxt_pk, rel, sub, line = caller_next_edge[cur]
        steps.append(_edge_step(pk_to_node[cur].id, pk_to_node[nxt_pk].id, rel, subtype=sub, line=line))
        nodes_seq.append(pk_to_node[nxt_pk].id)
        cur = nxt_pk
    down_chain: list[tuple[int, int, str]] = []
    m_cur = cur
    m_guard = 0
    while m_cur in member_parent_edge and m_cur != target_pk and m_guard < 4:
        m_guard += 1
        p_pk, m_rel = member_parent_edge[m_cur]
        down_chain.append((p_pk, m_cur, m_rel))
        m_cur = p_pk
    for p_pk, c_pk, m_rel in down_chain:
        steps.append(_edge_step(pk_to_node[p_pk].id, pk_to_node[c_pk].id, m_rel))
        if pk_to_node[p_pk].id not in nodes_seq:
            nodes_seq.append(pk_to_node[p_pk].id)
    return steps, nodes_seq, via_caller_id


def _append_db_tested_by_paths(
    conn: sqlite3.Connection,
    covered: set[int],
    pk_to_node: dict[int, Node],
    target_pk: int,
    caller_hop: dict[int, int],
    caller_next_edge: dict[int, tuple[int, str, str | None, int | None]],
    member_parent_edge: dict[int, tuple[int, str]],
    raw_paths: list[dict[str, Any]],
) -> None:
    for chunk in _chunks(sorted(covered)):
        marks = ",".join("?" * len(chunk))
        for r in conn.execute(
            "SELECT ma_nut_nguon, ma_nut_dich, loai_con, dong_bang_chung FROM canh"
            f" WHERE loai_canh = 'TESTED_BY' AND ma_nut_nguon IN ({marks}) ORDER BY ma_canh",
            chunk,
        ):
            src_pk, test_pk, sub, line = int(r[0]), int(r[1]), r[2], r[3]
            if src_pk not in pk_to_node or test_pk not in pk_to_node:
                continue
            test_node = pk_to_node[test_pk]
            is_imp = sub in ("import", "tested_by.import_fallback")
            tail_steps, tail_nodes, via_caller = _build_chain_to_seed(
                src_pk, target_pk, pk_to_node, caller_hop, caller_next_edge, member_parent_edge
            )
            ev_type = "import_only" if is_imp else ("via_caller" if caller_hop.get(src_pk, 0) > 0 else "direct")
            via = via_caller if ev_type == "via_caller" else None
            first_step = _edge_step(test_node.id, pk_to_node[src_pk].id, "IMPORTS" if is_imp else "TESTED_BY", subtype=sub, line=line)
            edge_chain = [first_step, *tail_steps]
            raw_paths.append({
                "test_id": test_node.id,
                "evidence_type": ev_type,
                "confidence": _EVIDENCE_CONFIDENCE[ev_type],
                "via_caller": via,
                "edge_chain": edge_chain,
                "node_chain": [test_node.id, *tail_nodes],
                "hops": len(edge_chain),
            })


def _append_type_owner_paths(
    conn: sqlite3.Connection,
    owner_set: set[int],
    eligible_tests: set[int],
    kind_tag: str,
    target_node: Node,
    target_pk: int,
    covered: set[int],
    pk_to_node: dict[int, Node],
    caller_hop: dict[int, int],
    caller_next_edge: dict[int, tuple[int, str, str | None, int | None]],
    member_parent_edge: dict[int, tuple[int, str]],
    raw_paths: list[dict[str, Any]],
) -> None:
    if not owner_set or not eligible_tests:
        return
    for chunk in _chunks(sorted(owner_set)):
        marks = ",".join("?" * len(chunk))
        for r in conn.execute(
            "SELECT ma_nut_nguon, ma_nut_dich, loai_con, dong_bang_chung FROM canh"
            f" WHERE loai_canh = 'TESTED_BY' AND loai_con IN ('direct', 'tested_by.direct')"
            f" AND ma_nut_nguon IN ({marks}) ORDER BY ma_canh",
            chunk,
        ):
            owner_pk, test_pk, sub, line = int(r[0]), int(r[1]), r[2], r[3]
            if test_pk not in eligible_tests or owner_pk not in pk_to_node or test_pk not in pk_to_node:
                continue
            test_node = pk_to_node[test_pk]
            if kind_tag == "hop0_type":
                ev_type, via = "direct", None
                edge_chain = [
                    _edge_step(test_node.id, pk_to_node[owner_pk].id, "TESTED_BY", subtype=sub, line=line),
                    _edge_step(pk_to_node[owner_pk].id, target_node.id, "DEFINES"),
                ]
                node_chain = [test_node.id, pk_to_node[owner_pk].id, target_node.id]
            else:
                owner_callers = [cpk for cpk in covered if caller_hop.get(cpk, 0) > 0 and owner_pk in _owners_of(conn, [cpk])[0]]
                ev_type = "via_caller"
                if owner_callers:
                    cpk = sorted(owner_callers, key=lambda k: (caller_hop[k], k))[0]
                    tail_steps, tail_nodes, via = _build_chain_to_seed(
                        cpk, target_pk, pk_to_node, caller_hop, caller_next_edge, member_parent_edge
                    )
                    edge_chain = [
                        _edge_step(test_node.id, pk_to_node[owner_pk].id, "TESTED_BY", subtype=sub, line=line),
                        _edge_step(pk_to_node[owner_pk].id, pk_to_node[cpk].id, "DEFINES"),
                        *tail_steps,
                    ]
                    node_chain = [test_node.id, pk_to_node[owner_pk].id, *tail_nodes]
                else:
                    via = pk_to_node[owner_pk].id
                    edge_chain = [_edge_step(test_node.id, pk_to_node[owner_pk].id, "TESTED_BY", subtype=sub, line=line)]
                    node_chain = [test_node.id, pk_to_node[owner_pk].id, target_node.id]
            raw_paths.append({
                "test_id": test_node.id,
                "evidence_type": ev_type,
                "confidence": _EVIDENCE_CONFIDENCE[ev_type],
                "via_caller": via,
                "edge_chain": edge_chain,
                "node_chain": node_chain,
                "hops": len(edge_chain),
            })


def _append_owner_import_paths(
    conn: sqlite3.Connection,
    owner_import_pks: list[int],
    raw_import_rows: list[tuple[int, int, str, str | None, int | None]],
    target_node: Node,
    pk_to_node: dict[int, Node],
    raw_paths: list[dict[str, Any]],
) -> None:
    for chunk in _chunks(owner_import_pks):
        marks = ",".join("?" * len(chunk))
        for r in conn.execute(
            "SELECT ma_nut_nguon, ma_nut_dich, loai_con, dong_bang_chung FROM canh"
            f" WHERE loai_canh = 'TESTED_BY' AND loai_con IN ('import', 'tested_by.import_fallback')"
            f" AND ma_nut_nguon IN ({marks}) ORDER BY ma_canh",
            chunk,
        ):
            src_pk, test_pk, sub, line = int(r[0]), int(r[1]), r[2], r[3]
            if src_pk not in pk_to_node or test_pk not in pk_to_node:
                continue
            test_node = pk_to_node[test_pk]
            edge_chain = [_edge_step(test_node.id, pk_to_node[src_pk].id, "IMPORTS", subtype=sub, line=line)]
            node_chain = [test_node.id, pk_to_node[src_pk].id]
            if pk_to_node[src_pk].id != target_node.id:
                node_chain.append(target_node.id)
            raw_paths.append({
                "test_id": test_node.id, "evidence_type": "import_only", "confidence": _EVIDENCE_CONFIDENCE["import_only"],
                "via_caller": None, "edge_chain": edge_chain, "node_chain": node_chain, "hops": len(edge_chain),
            })
    for test_pk, dst_pk, rel, sub, line in raw_import_rows:
        if test_pk not in pk_to_node or dst_pk not in pk_to_node:
            continue
        test_node = pk_to_node[test_pk]
        edge_chain = [_edge_step(test_node.id, pk_to_node[dst_pk].id, rel, subtype=sub, line=line)]
        node_chain = [test_node.id, pk_to_node[dst_pk].id]
        if pk_to_node[dst_pk].id != target_node.id:
            node_chain.append(target_node.id)
        raw_paths.append({
            "test_id": test_node.id, "evidence_type": "import_only", "confidence": _EVIDENCE_CONFIDENCE["import_only"],
            "via_caller": None, "edge_chain": edge_chain, "node_chain": node_chain, "hops": len(edge_chain),
        })


def _collect_evidence_paths_for_node(
    conn: sqlite3.Connection,
    target_pk: int,
    *,
    include_http: bool = False,
    source: SourcePolicy | None = None,
) -> tuple[list[dict[str, Any]], dict[str, Node], dict[str, Any]]:
    """Thu thập toàn bộ đường dẫn bằng chứng (`direct`, `via_caller`, `import_only`) cho một nút hạt giống."""
    target_list = _nodes(conn, [target_pk])
    if not target_list:
        return [], {}, {"seed_id": None, "expanded_from_type": False, "caller_hops": 2, "covered_nodes_count": 0, "covered_node_ids": []}
    target_node = target_list[0]

    expanded_members, member_parent_edge = _expand_type_members(conn, [target_pk], max_depth=2)
    direct_seed_pks = {target_pk} | expanded_members
    covered, caller_hop, caller_next_edge = _walk_reverse_non_test_callers(conn, direct_seed_pks, include_http=include_http)

    type_owners, file_owners = _owners_of(conn, list(covered))
    direct_type_owners, direct_file_owners = _owners_of(conn, [target_pk])
    direct_test_pks = _direct_tested_by(conn, list(covered))
    import_test_pks = _import_tested_by(conn, list(covered | type_owners | file_owners))
    hop0_type_tests = _type_direct_tested_by(conn, list(direct_type_owners)) if direct_type_owners else set()
    caller_type_tests = _type_direct_tested_by(conn, list(type_owners - direct_type_owners)) if (type_owners - direct_type_owners) else set()

    import_targets = sorted(direct_seed_pks | direct_type_owners | direct_file_owners)
    raw_direct_call_rows, raw_import_rows, extra_pks = _query_raw_test_calls_and_imports(conn, covered, import_targets)
    all_needed_pks = set(covered) | type_owners | file_owners | direct_test_pks | import_test_pks | hop0_type_tests | caller_type_tests | extra_pks

    pk_list = sorted(all_needed_pks)
    pk_to_node = dict(zip(pk_list, _nodes(conn, pk_list), strict=True)) if pk_list else {}
    node_by_id = {n.id: n for n in pk_to_node.values()}

    raw_paths: list[dict[str, Any]] = []
    _append_db_tested_by_paths(conn, covered, pk_to_node, target_pk, caller_hop, caller_next_edge, member_parent_edge, raw_paths)

    for test_pk, dst_pk, rel, sub, line in raw_direct_call_rows:
        if test_pk not in pk_to_node or dst_pk not in pk_to_node:
            continue
        test_node = pk_to_node[test_pk]
        tail_steps, tail_nodes, via_caller = _build_chain_to_seed(
            dst_pk, target_pk, pk_to_node, caller_hop, caller_next_edge, member_parent_edge
        )
        ev_type = "via_caller" if caller_hop.get(dst_pk, 0) > 0 else "direct"
        edge_chain = [_edge_step(test_node.id, pk_to_node[dst_pk].id, rel, subtype=sub, line=line), *tail_steps]
        raw_paths.append({
            "test_id": test_node.id, "evidence_type": ev_type, "confidence": _EVIDENCE_CONFIDENCE[ev_type],
            "via_caller": via_caller if ev_type == "via_caller" else None,
            "edge_chain": edge_chain, "node_chain": [test_node.id, *tail_nodes], "hops": len(edge_chain),
        })

    _append_type_owner_paths(conn, direct_type_owners, hop0_type_tests, "hop0_type", target_node, target_pk, covered, pk_to_node, caller_hop, caller_next_edge, member_parent_edge, raw_paths)
    _append_type_owner_paths(conn, type_owners - direct_type_owners, caller_type_tests, "caller_type", target_node, target_pk, covered, pk_to_node, caller_hop, caller_next_edge, member_parent_edge, raw_paths)
    _append_owner_import_paths(conn, sorted(type_owners | file_owners), raw_import_rows, target_node, pk_to_node, raw_paths)

    if source is not None:
        raw_paths = [
            p for p in raw_paths
            if (
                ((tn := node_by_id.get(p["test_id"])) is None or _node_allowed_by_source(tn, source))
                and (
                    not p.get("via_caller")
                    or (vn := node_by_id.get(str(p["via_caller"]))) is None
                    or _node_allowed_by_source(vn, source)
                )
                and all(
                    (mn := node_by_id.get(nid)) is None or _node_allowed_by_source(mn, source)
                    for nid in (p.get("node_chain") or ())
                )
                and all(
                    ((fn := node_by_id.get(str(e.get("from", "")))) is None or _node_allowed_by_source(fn, source))
                    and ((dn := node_by_id.get(str(e.get("to", "")))) is None or _node_allowed_by_source(dn, source))
                    for e in (p.get("edge_chain") or ())
                )
            )
        ]

    covered_ids = sorted(
        pk_to_node[pk].id
        for pk in covered
        if pk in pk_to_node and _node_allowed_by_source(pk_to_node[pk], source)
    )
    scope_traversed = {
        "seed_id": target_node.id,
        "expanded_from_type": bool(expanded_members),
        "caller_hops": 2,
        "covered_nodes_count": len(covered_ids),
        "covered_node_ids": covered_ids,
    }
    return raw_paths, node_by_id, scope_traversed


def _filter_path_by_source(item: dict[str, Any], source: SourcePolicy | None) -> dict[str, Any] | None:
    if source is None:
        return item
    file_path = item.get("file")
    if file_path and file_path != EXTERNAL_FILE and not source.allows(str(file_path)):
        return None
    return item


@overload
def tests_for(
    conn: sqlite3.Connection,
    node_id: str,
    *,
    include_paths: Literal[False] = False,
    include_http: bool = False,
    root: Path | None = None,
    source: SourcePolicy | None = None,
) -> list[Node]: ...


@overload
def tests_for(
    conn: sqlite3.Connection,
    node_id: str,
    *,
    include_paths: Literal[True],
    include_http: bool = False,
    root: Path | None = None,
    source: SourcePolicy | None = None,
) -> dict[str, Any]: ...


def tests_for(
    conn: sqlite3.Connection,
    node_id: str,
    *,
    include_paths: bool = False,
    include_http: bool = False,
    root: Path | None = None,
    source: SourcePolicy | None = None,
) -> list[Node] | dict[str, Any]:
    """Test là đích TESTED_BY của nút (và method con khi hạt giống là class/type, không mở rộng từ file),
    của người gọi nó cách tối đa 2 hop, hoặc của lớp/tệp chứa trực tiếp các nút đó.

    Khi `include_paths=True`, trả về dict kèm phân loại bằng chứng (`direct`/`via_caller`/`import_only`),
    `edge_chain`, `secondary_paths`, và trạng thái độ phủ chỉ mục (`linked_tests` / `no_linked_tests` /
    `insufficient_test_index`).
    """
    row = conn.execute("SELECT ma_nut FROM nut WHERE id_nut = ?", (node_id,)).fetchone()
    if row is None:
        if not include_paths:
            return []
        cov = assess_test_coverage(conn, root=root, source=source, scope_traversed={"seed_id": node_id, "covered_nodes_count": 0, "covered_node_ids": []})
        status = "insufficient_test_index" if cov["status"] == "insufficient_test_index" else "no_linked_tests"
        return {
            "node_id": node_id,
            "status": status,
            "tests": [],
            "coverage": cov,
            "should_run_full_suite": cov["status"] == "insufficient_test_index",
            "should_run_full_reason": cov["reason"],
        }

    target_pk: int = int(row[0])
    raw_paths, node_by_id, scope_traversed = _collect_evidence_paths_for_node(
        conn, target_pk, include_http=include_http, source=source,
    )
    consolidated = _consolidate_test_paths(raw_paths, node_by_id)

    if not include_paths:
        nodes = [
            node_by_id[item["test_id"]]
            for item in consolidated
            if item["test_id"] in node_by_id and _node_allowed_by_source(node_by_id[item["test_id"]], source)
        ]
        return sorted(nodes, key=lambda n: (n.file or "", n.line_start or 0, n.id))

    cov = assess_test_coverage(conn, root=root, source=source, scope_traversed=scope_traversed)
    if consolidated:
        status = "linked_tests"
    elif cov["status"] == "insufficient_test_index":
        status = "insufficient_test_index"
    else:
        status = "no_linked_tests"

    only_import = bool(consolidated) and all(item["evidence_type"] == "import_only" for item in consolidated)
    should_run_full = cov["status"] == "insufficient_test_index" or not consolidated or only_import
    full_reason = (
        cov["reason"]
        if cov["status"] == "insufficient_test_index"
        else ("only_import_candidates" if only_import else ("no_linked_tests" if not consolidated else None))
    )
    return {
        "node_id": node_id,
        "status": status,
        "tests": consolidated,
        "coverage": cov,
        "should_run_full_suite": should_run_full,
        "should_run_full_reason": full_reason,
    }


def _node_json(n: Node) -> dict[str, Any]:
    return {**_node_json_base(n), "community_id": None, "community_label": None}


def _should_redact_source(name: str) -> bool:
    language = language_of(name)
    doc_lang = DOC_LANGUAGE_BY_EXT.get(os.path.splitext(name)[1].lower())
    return (
        language is None
        or language in DOC_LANGUAGES
        or language in _CONFIG_LANGUAGES
        or doc_lang is not None
    )


def _read_source_text_redacted(source: SourcePolicy, rel: str, path: Path) -> str | None:
    data = source.read(rel, path)
    if b"\0" in data[:_BINARY_PROBE]:
        return None
    text = data.decode("utf-8", errors="replace")
    if _should_redact_source(rel):
        text = redact_doc_secrets(text)
    return text


def _read_test_file_text(
    root: Path,
    rel: str,
    *,
    source: SourcePolicy | None,
    text_reader: Callable[[SourcePolicy, str, Path], str | None] | None = None,
) -> str | None:
    if is_source_path(rel) or "://" in rel:
        return None
    text: str | None
    if source is not None:
        if not source.allows(rel):
            return None
        reader = text_reader or _read_source_text_redacted
        try:
            resolved = source.resolve(rel)
            text = reader(source, rel, resolved)
        except ApiError as exc:
            if exc.code != "protected_source":
                logger.warning("Không đọc được tệp test %s qua SourcePolicy: %s", rel, exc.message)
            return None
        except OSError as exc:
            logger.warning("Lỗi I/O khi đọc tệp test %s: %s", rel, exc)
            return None
    else:
        try:
            _, text = read_contained_text(root, rel, max_bytes=_MAX_TEST_FILE_BYTES)
        except FileNotFoundError:
            logger.debug("Tệp test đã lập chỉ mục không còn trên đĩa: %s", rel)
            return None
        except (UnsafeProjectPathError, FileTooLargeError, OSError) as exc:
            logger.warning("Không đọc được tệp test %s: %s", rel, exc)
            return None
    if text is None:
        return None
    if text.startswith("\ufeff"):
        text = text[1:]
    return text


def _target_symbol(target_node: Node) -> str:
    raw_label = (target_node.label or "").removesuffix("()").strip()
    if target_node.kind == NodeKind.FILE:
        stem = Path(raw_label).stem.split(".")[0].strip()
        if stem.lower() in _GENERIC_BARREL_STEMS:
            return ""
        return stem
    return raw_label.rsplit(".", 1)[-1].strip()


def _symbol_token_pattern(symbol: str) -> re.Pattern[str]:
    return re.compile(rf"(?<![\w-]){re.escape(symbol)}(?![\w-])")


def _find_match_line_in_text(text: str, pattern: re.Pattern[str]) -> int | None:
    fallback_line: int | None = None
    for lineno, line_text in enumerate(text.splitlines(), 1):
        if not pattern.search(line_text):
            continue
        if _TEST_HEADER_RE.match(line_text):
            return lineno
        if fallback_line is None:
            fallback_line = lineno
    return fallback_line


def _search_spec_test_files(
    store: GraphStore,
    root: Path,
    target_node: Node,
    *,
    source: SourcePolicy | None,
    text_reader: Callable[[SourcePolicy, str, Path], str | None] | None = None,
    limit: int = 20,
) -> list[dict[str, Any]]:
    """Fallback tìm tên ký hiệu trong các tệp `*spec*`/`*test*` (hoặc C# có attribute test) đã lập chỉ mục."""
    symbol = _target_symbol(target_node)
    if len(symbol) < 2:
        return []

    pattern = _symbol_token_pattern(symbol)
    ctor_pattern = re.compile(_NEW_CTOR_RE_TEMPLATE.format(sym=re.escape(symbol)))
    rows = store.conn.execute(
        "SELECT ma_tep, duong_dan_tuong_doi, ngon_ngu"
        " FROM tep"
        " WHERE duong_dan_tuong_doi <> ?"
        "   AND (la_kiem_thu = 1"
        "        OR lower(duong_dan_tuong_doi) LIKE '%spec%'"
        "        OR lower(duong_dan_tuong_doi) LIKE '%test%'"
        "        OR ngon_ngu = 'csharp')"
        " ORDER BY duong_dan_tuong_doi",
        (EXTERNAL_FILE,),
    ).fetchall()

    hits: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for row in rows:
        rel = str(row["duong_dan_tuong_doi"])
        lang = str(row["ngon_ngu"])
        text = _read_test_file_text(root, rel, source=source, text_reader=text_reader)
        if text is None or not pattern.search(text):
            continue
        # Với tệp C# không mang tên *test*/*spec*, chỉ lấy nếu thật sự có attribute test xUnit/MSTest/NUnit.
        if lang == "csharp" and not is_test_path(rel) and "spec" not in rel.lower() and "test" not in rel.lower() and not is_csharp_test_signature(text):
            continue

        file_pk = int(row["ma_tep"])
        has_arrow_cb = lang in ("typescript", "javascript") and is_js_ts_arrow_test_snippet(text)
        has_ctor = bool(ctor_pattern.search(text))
        symbol_nodes = store.nodes_by_pk([
            int(r[0])
            for r in store.conn.execute(
                "SELECT ma_nut FROM nut"
                " WHERE ma_tep = ? AND loai_nut IN ('test', 'function', 'method')"
                "   AND dong_bat_dau IS NOT NULL AND dong_ket_thuc IS NOT NULL"
                " ORDER BY (dong_ket_thuc - dong_bat_dau) ASC, dong_bat_dau ASC",
                (file_pk,),
            ).fetchall()
        ])

        for lineno, line_text in enumerate(text.splitlines(), 1):
            if not pattern.search(line_text):
                continue
            enclosing = next(
                (
                    n for n in symbol_nodes
                    if n.line_start is not None and n.line_end is not None
                    and n.line_start <= lineno <= n.line_end
                    and (n.kind == NodeKind.TEST or _is_test_node(n) or (n.line_end - n.line_start) <= 50)
                ),
                None,
            )
            if enclosing is not None:
                item = _node_json(enclosing)
                if enclosing.line_start != lineno or enclosing.line_start == 1:
                    item["match_line"] = lineno
            else:
                item = {
                    "id": f"{rel}::L{lineno}#test",
                    "kind": NodeKind.TEST.value,
                    "label": f"{Path(rel).name}:{lineno}",
                    "qualified_name": f"{rel}:{lineno}",
                    "language": lang,
                    "file": rel,
                    "line_start": lineno,
                    "line_end": lineno,
                    "is_test": True,
                    "origin": "resolver",
                    "signature": line_text.strip()[:200] or None,
                    "community": None,
                    "community_id": None,
                    "community_label": None,
                }
            if has_arrow_cb:
                item["arrow_callback"] = True
            if has_ctor:
                item["constructor_call"] = True
            if item["id"] in seen_ids:
                continue
            seen_ids.add(item["id"])
            hits.append(item)
            if len(hits) >= limit:
                return hits
    return hits


def _filter_chain_for_source(
    chain: list[dict[str, Any]],
    node_chain: list[str],
    store: GraphStore,
    source: SourcePolicy | None,
) -> tuple[list[dict[str, Any]], list[str]]:
    if source is None:
        return chain, node_chain
    def allowed_nid(nid: str) -> bool:
        n = store.get_node(nid)
        if n is None or not n.file or n.file == EXTERNAL_FILE:
            return True
        return source.allows(n.file)

    kept_chain = [
        e for e in chain if allowed_nid(str(e.get("from", ""))) and allowed_nid(str(e.get("to", "")))
    ]
    kept_nodes = [nid for nid in node_chain if allowed_nid(nid)]
    return kept_chain, kept_nodes


def _tests_for_plain_dict(
    store: GraphStore,
    root: Path,
    node_id: str,
    target: Node,
    *,
    source: SourcePolicy | None,
    text_reader: Callable[[SourcePolicy, str, Path], str | None] | None,
) -> dict[str, Any]:
    graph_tests = tests_for(store.conn, node_id, source=source)
    if source is not None:
        graph_tests = [
            n for n in graph_tests
            if n.file is None or (n.file != EXTERNAL_FILE and source.allows(n.file))
        ]
    if graph_tests:
        symbol = _target_symbol(target)
        pattern = _symbol_token_pattern(symbol) if len(symbol) >= 2 else None
        items: list[dict[str, Any]] = []
        for n in graph_tests:
            item = _node_json(n)
            if pattern is not None and (n.kind == NodeKind.FILE or n.line_start == 1) and n.file and n.file != EXTERNAL_FILE:
                text = _read_test_file_text(root, n.file, source=source, text_reader=text_reader)
                if text is not None:
                    match_line = _find_match_line_in_text(text, pattern)
                    if match_line is not None:
                        item["match_line"] = match_line
            items.append(item)
        return {"node_id": node_id, "tests": items, "source": "graph"}

    text_tests = _search_spec_test_files(store, root, target, source=source, text_reader=text_reader)
    if text_tests:
        return {"node_id": node_id, "tests": text_tests, "source": "text_search"}
    return {"node_id": node_id, "tests": [], "source": "none"}


def _tests_for_paths_dict(
    store: GraphStore,
    root: Path,
    node_id: str,
    target: Node,
    *,
    source: SourcePolicy | None,
    text_reader: Callable[[SourcePolicy, str, Path], str | None] | None,
) -> dict[str, Any]:
    path_res = tests_for(store.conn, node_id, include_paths=True, root=root, source=source)
    graph_items: list[dict[str, Any]] = []
    symbol = _target_symbol(target)
    pattern = _symbol_token_pattern(symbol) if len(symbol) >= 2 else None

    for raw_item in path_res["tests"]:
        if _filter_path_by_source(raw_item, source) is None:
            continue
        item = dict(raw_item)
        item["edge_chain"], item["node_chain"] = _filter_chain_for_source(
            list(item.get("edge_chain") or []), list(item.get("node_chain") or []), store, source
        )
        if item.get("via_caller") and source is not None:
            vc = store.get_node(str(item["via_caller"]))
            if vc is not None and vc.file and vc.file != EXTERNAL_FILE and not source.allows(vc.file):
                item["via_caller"] = None
        if item.get("secondary_paths") and source is not None:
            clean_sec: list[dict[str, Any]] = []
            for sec in item["secondary_paths"]:
                if sec.get("via_caller") and not _node_id_allowed_by_source(store, str(sec["via_caller"]), source):
                    continue
                sec_copy = dict(sec)
                sec_copy["edge_chain"], sec_copy["node_chain"] = _filter_chain_for_source(
                    list(sec.get("edge_chain") or []), list(sec.get("node_chain") or []), store, source
                )
                clean_sec.append(sec_copy)
            item["secondary_paths"] = clean_sec
        if pattern is not None and (item.get("kind") == NodeKind.FILE.value or item.get("line_start") == 1) and item.get("file") and item["file"] != EXTERNAL_FILE:
            text = _read_test_file_text(root, str(item["file"]), source=source, text_reader=text_reader)
            if text is not None:
                match_line = _find_match_line_in_text(text, pattern)
                if match_line is not None:
                    item["match_line"] = match_line
        graph_items.append(item)

    cov = assess_test_coverage(store.conn, root=root, source=source, scope_traversed=path_res["coverage"].get("scope_traversed"))
    if graph_items:
        only_import = all(it.get("evidence_type") == "import_only" for it in graph_items)
        return {
            "node_id": node_id, "source": "graph", "status": "linked_tests", "tests": graph_items, "coverage": cov,
            "should_run_full_suite": cov["status"] == "insufficient_test_index" or only_import,
            "should_run_full_reason": cov["reason"] if cov["status"] == "insufficient_test_index" else ("only_import_candidates" if only_import else None),
        }

    text_tests = _search_spec_test_files(store, root, target, source=source, text_reader=text_reader)
    if text_tests:
        enriched_text = [
            {
                **t, "test_id": t["id"], "evidence_type": "text_match", "confidence": _EVIDENCE_CONFIDENCE["text_match"],
                "via_caller": None, "edge_chain": [_edge_step(t["id"], node_id, "TEXT_MATCH", line=t.get("match_line") or t.get("line_start"))],
                "node_chain": [t["id"], node_id], "hops": 1, "secondary_paths": [],
            }
            for t in text_tests
        ]
        return {
            "node_id": node_id, "source": "text_search", "status": "linked_tests", "tests": enriched_text, "coverage": cov,
            "should_run_full_suite": True, "should_run_full_reason": "text_fallback_only",
        }

    status = "insufficient_test_index" if cov["status"] == "insufficient_test_index" else "no_linked_tests"
    return {
        "node_id": node_id, "source": "none", "status": status, "tests": [], "coverage": cov,
        "should_run_full_suite": True, "should_run_full_reason": cov["reason"] or "no_linked_tests",
    }


def tests_for_with_fallback(
    store: GraphStore,
    root: Path,
    node_id: str,
    *,
    source: SourcePolicy | None = None,
    text_reader: Callable[[SourcePolicy, str, Path], str | None] | None = None,
    include_paths: bool = False,
) -> dict[str, Any]:
    """Tra cứu test cho `node_id`: ưu tiên cạnh `TESTED_BY`, fallback tìm chữ trong `*spec*`/`*test*`.

    Khi `include_paths=False`, giữ nguyên cấu trúc `{"node_id", "tests", "source"}` tương thích ngược.
    Khi `include_paths=True`, bổ sung phân loại bằng chứng (`direct`/`via_caller`/`import_only`/`text_match`),
    `edge_chain`, `secondary_paths`, `status` (`linked_tests` | `no_linked_tests` | `insufficient_test_index`),
    và `coverage`.
    """
    target = store.get_node(node_id)
    if target is None:
        raise ApiError(404, "unknown_node", f"Không có nút {node_id}")

    if source is not None:
        target_file = target.id.removesuffix("#directory") if target.kind == NodeKind.DIRECTORY else target.file
        if target_file is not None and not source.allows(target_file, directory=target.kind == NodeKind.DIRECTORY):
            raise protected_source()

    if not include_paths:
        return _tests_for_plain_dict(store, root, node_id, target, source=source, text_reader=text_reader)
    return _tests_for_paths_dict(store, root, node_id, target, source=source, text_reader=text_reader)


def _collect_prop_direct_paths(
    conn: sqlite3.Connection,
    tpk_list: list[int],
    direct_target_pks: set[int],
    raw_paths: list[dict[str, Any]],
) -> None:
    for chunk in _chunks(tpk_list):
        marks = ",".join("?" * len(chunk))
        for r in conn.execute(
            "SELECT c.ma_nut_nguon, c.ma_nut_dich, c.loai_canh, c.loai_con, c.dong_bang_chung,"
            " s.id_nut, d.id_nut"
            " FROM canh c JOIN nut s ON s.ma_nut = c.ma_nut_nguon JOIN nut d ON d.ma_nut = c.ma_nut_dich"
            f" WHERE c.ma_nut_nguon IN ({marks})"
            " AND (c.loai_canh = 'CALLS'"
            "      OR (c.loai_canh = 'REFERENCES' AND c.loai_con = 'instantiates')"
            "      OR (c.loai_canh = 'IMPORTS' AND NOT EXISTS ("
            "          SELECT 1 FROM canh cc JOIN nut cs ON cs.ma_nut = cc.ma_nut_nguon"
            "          JOIN nut cd ON cd.ma_nut = cc.ma_nut_dich"
            "          WHERE cc.loai_canh = 'CALLS' AND cs.ma_tep = s.ma_tep AND cd.ma_tep = d.ma_tep)))",
            chunk,
        ):
            if int(r[1]) not in direct_target_pks:
                continue
            tid, did, rel, sub, line = str(r[5]), str(r[6]), str(r[2]), r[3], r[4]
            ev_type = "import_only" if rel == "IMPORTS" else "direct"
            raw_paths.append({
                "test_id": tid, "evidence_type": ev_type, "confidence": _EVIDENCE_CONFIDENCE[ev_type],
                "via_caller": None, "edge_chain": [_edge_step(tid, did, rel, subtype=sub, line=line)],
                "node_chain": [tid, did], "hops": 1,
            })
        for r in conn.execute(
            "SELECT c.ma_nut_nguon, c.ma_nut_dich, c.loai_con, c.dong_bang_chung, s.id_nut, d.id_nut"
            " FROM canh c JOIN nut s ON s.ma_nut = c.ma_nut_nguon JOIN nut d ON d.ma_nut = c.ma_nut_dich"
            f" WHERE c.loai_canh = 'TESTED_BY' AND c.ma_nut_dich IN ({marks})",
            chunk,
        ):
            if int(r[0]) not in direct_target_pks:
                continue
            sub, line, sid, tid = r[2], r[3], str(r[4]), str(r[5])
            is_imp = sub in ("import", "tested_by.import_fallback")
            ev_type = "import_only" if is_imp else "direct"
            raw_paths.append({
                "test_id": tid, "evidence_type": ev_type, "confidence": _EVIDENCE_CONFIDENCE[ev_type],
                "via_caller": None,
                "edge_chain": [_edge_step(tid, sid, "IMPORTS" if is_imp else "TESTED_BY", subtype=sub, line=line)],
                "node_chain": [tid, sid], "hops": 1,
            })


def _collect_prop_via_caller_paths(
    conn: sqlite3.Connection,
    tpk_set: set[int],
    propagated: list[Impacted],
    node_by_id: dict[str, Node],
    raw_paths: list[dict[str, Any]],
) -> None:
    imp_non_test = {i.node.id: i for i in propagated if not _is_test_node(i.node) and i.hops <= 2}
    if not imp_non_test:
        return
    imp_pk_by_id: dict[str, int] = {}
    for chunk in _chunks(list(imp_non_test)):
        marks = ",".join("?" * len(chunk))
        for r in conn.execute(f"SELECT id_nut, ma_nut FROM nut WHERE id_nut IN ({marks})", chunk):
            imp_pk_by_id[str(r[0])] = int(r[1])
    for imp_id, imp in imp_non_test.items():
        node_by_id[imp_id] = imp.node
    imp_pks = sorted(imp_pk_by_id.values())
    imp_pk_set = set(imp_pks)
    for chunk in _chunks(imp_pks):
        marks = ",".join("?" * len(chunk))
        for r in conn.execute(
            "SELECT c.ma_nut_nguon, c.ma_nut_dich, c.loai_canh, c.loai_con, c.dong_bang_chung, s.id_nut, d.id_nut"
            " FROM canh c JOIN nut s ON s.ma_nut = c.ma_nut_nguon JOIN nut d ON d.ma_nut = c.ma_nut_dich"
            f" WHERE c.loai_canh = 'TESTED_BY' AND c.ma_nut_nguon IN ({marks})",
            chunk,
        ):
            src_pk, dst_pk, sub, line, cid, tid = int(r[0]), int(r[1]), r[3], r[4], str(r[5]), str(r[6])
            if dst_pk not in tpk_set or src_pk not in imp_pk_set:
                continue
            is_imp = sub in ("import", "tested_by.import_fallback")
            ev_type = "import_only" if is_imp else "via_caller"
            raw_paths.append({
                "test_id": tid, "evidence_type": ev_type, "confidence": _EVIDENCE_CONFIDENCE[ev_type],
                "via_caller": None if is_imp else cid,
                "edge_chain": [_edge_step(tid, cid, "IMPORTS" if is_imp else "TESTED_BY", subtype=sub, line=line)],
                "node_chain": [tid, cid], "hops": 1 + imp_non_test[cid].hops,
            })


def _collect_propagated_test_paths(
    conn: sqlite3.Connection,
    seeds: list[str],
    propagated: list[Impacted],
    *,
    include_http: bool = True,
) -> tuple[list[dict[str, Any]], dict[str, Node]]:
    """Ghi nhận phân loại đường dẫn test (`direct`, `via_caller`, `import_only`)
    từ `propagated` TRƯỚC khi `analyze()` lọc bỏ các nút test khỏi `impacted`."""
    _ = include_http
    test_items = [i for i in propagated if _is_test_node(i.node)]
    if not test_items:
        return [], {}

    seed_pks: set[int] = set()
    for chunk in _chunks(list(seeds)):
        marks = ",".join("?" * len(chunk))
        for r in conn.execute(f"SELECT ma_nut FROM nut WHERE id_nut IN ({marks})", chunk):
            seed_pks.add(int(r[0]))
    seed_nodes = _nodes(conn, sorted(seed_pks)) if seed_pks else []
    non_file_seed_pks = [
        pk for pk, n in zip(sorted(seed_pks), seed_nodes, strict=True) if n.kind != NodeKind.FILE
    ] if seed_nodes else []
    expanded_members, _ = _expand_type_members(conn, non_file_seed_pks, max_depth=2)
    direct_target_pks = seed_pks | expanded_members

    node_by_id: dict[str, Node] = {n.id: n for n in seed_nodes}
    for i in test_items:
        node_by_id[i.node.id] = i.node
    test_pks: dict[str, int] = {}
    for chunk in _chunks([i.node.id for i in test_items]):
        marks = ",".join("?" * len(chunk))
        for r in conn.execute(f"SELECT id_nut, ma_nut FROM nut WHERE id_nut IN ({marks})", chunk):
            test_pks[str(r[0])] = int(r[1])

    tpk_list = sorted(test_pks.values())
    if not tpk_list:
        return [], node_by_id

    raw_paths: list[dict[str, Any]] = []
    _collect_prop_direct_paths(conn, tpk_list, direct_target_pks, raw_paths)
    _collect_prop_via_caller_paths(conn, set(tpk_list), propagated, node_by_id, raw_paths)
    return raw_paths, node_by_id


def analyze(
    conn: sqlite3.Connection,
    changes: ChangeSet,
    *,
    include_http: bool = True,
    root: Path | None = None,
    source: SourcePolicy | None = None,
) -> ImpactReport:
    raw_changed = map_to_nodes(conn, changes)
    truncated = len(raw_changed) >= params.MAX_CHANGED_NODES
    changed = [n for n in raw_changed if _node_allowed_by_source(n, source)]
    # Nút tệp làm hạt giống khi có ký hiệu bị đổi hoặc tệp bị xoá (xoá tệp không ký hiệu vẫn ảnh hưởng người import).
    touched_files = {n.file for n in changed} | {
        f.path for f in changes.files
        if f.status == "D" and (source is None or source.allows(f.path))
    }
    file_seeds = [f"{p}#file" for p in sorted(f for f in touched_files if f)]
    seeds = [n.id for n in changed] + file_seeds
    propagated, cut = propagate(conn, seeds, include_http=include_http, source=source) if seeds else ([], False)
    truncated |= cut

    # Ghi nhận phân loại đường dẫn test TRƯỚC khi lọc bỏ các nút test khỏi `impacted`!
    prop_raw_paths, prop_nodes = _collect_propagated_test_paths(
        conn, seeds, propagated, include_http=include_http
    )

    impacted = [i for i in propagated if not _is_test_node(i.node)]
    if len(impacted) > params.MAX_IMPACTED:
        impacted, truncated = impacted[:params.MAX_IMPACTED], True

    all_raw_paths: list[dict[str, Any]] = list(prop_raw_paths)
    all_nodes: dict[str, Node] = {
        nid: n for nid, n in prop_nodes.items() if _node_allowed_by_source(n, source)
    }

    for n in changed:
        row = conn.execute("SELECT ma_nut FROM nut WHERE id_nut = ?", (n.id,)).fetchone()
        if row is None:
            continue
        n_paths, n_nodes, _ = _collect_evidence_paths_for_node(
            conn, int(row[0]), include_http=include_http, source=source,
        )
        all_raw_paths.extend(n_paths)
        for nid, nd in n_nodes.items():
            if _node_allowed_by_source(nd, source):
                all_nodes[nid] = nd

    # Với nút bị ảnh hưởng trong phạm vi ≤ 2 hop (IMPORTS tệp, INHERITS/IMPLEMENTS, CALLS), chỉ tra
    # TESTED_BY trực tiếp trên chính nút đó để tránh lan vượt quá 2 hop.
    imp_ids = [i.node.id for i in impacted if i.hops <= 2]
    imp_by_id = {i.node.id: i for i in impacted if i.hops <= 2}
    if imp_ids:
        imp_pks: list[int] = []
        for chunk in _chunks(imp_ids):
            marks = ",".join("?" * len(chunk))
            for r in conn.execute(f"SELECT ma_nut FROM nut WHERE id_nut IN ({marks})", chunk):
                imp_pks.append(int(r[0]))
        imp_test_pks = _direct_tested_by(conn, imp_pks)
        for t in _nodes(conn, sorted(imp_test_pks)):
            if _node_allowed_by_source(t, source):
                all_nodes[t.id] = t
        for chunk in _chunks(imp_pks):
            marks = ",".join("?" * len(chunk))
            for r in conn.execute(
                "SELECT c.ma_nut_nguon, c.ma_nut_dich, c.loai_con, c.dong_bang_chung, s.id_nut, d.id_nut"
                " FROM canh c JOIN nut s ON s.ma_nut = c.ma_nut_nguon JOIN nut d ON d.ma_nut = c.ma_nut_dich"
                f" WHERE c.loai_canh = 'TESTED_BY' AND c.ma_nut_nguon IN ({marks})",
                chunk,
            ):
                sub, line, cid, tid = r[2], r[3], str(r[4]), str(r[5])
                if tid not in all_nodes:
                    continue
                is_imp = sub in ("import", "tested_by.import_fallback")
                ev_type = "import_only" if is_imp else "via_caller"
                imp_obj = imp_by_id.get(cid)
                all_raw_paths.append({
                    "test_id": tid,
                    "evidence_type": ev_type,
                    "confidence": _EVIDENCE_CONFIDENCE[ev_type],
                    "via_caller": None if is_imp else cid,
                    "edge_chain": [_edge_step(tid, cid, "IMPORTS" if is_imp else "TESTED_BY", subtype=sub, line=line)],
                    "node_chain": [tid, cid],
                    "hops": 1 + (imp_obj.hops if imp_obj is not None else 1),
                })

    filtered_raw_paths = [
        p for p in all_raw_paths
        if p.get("test_id") in all_nodes and _node_allowed_by_source(all_nodes[p["test_id"]], source)
    ]
    consolidated_paths = _consolidate_test_paths(filtered_raw_paths, all_nodes)
    tests_list = sorted(
        [all_nodes[item["test_id"]] for item in consolidated_paths if item["test_id"] in all_nodes],
        key=lambda n: (n.file or "", n.line_start or 0, n.id),
    )
    gaps = [
        n for n in changed
        if n.kind in (NodeKind.METHOD, NodeKind.FUNCTION)
        and not _is_test_node(n)
        and not tests_for(conn, n.id, include_http=include_http, source=source)
    ]
    coverage = assess_test_coverage(conn, root=root, source=source)
    if tests_list:
        test_status = "linked_tests"
    elif coverage["status"] == "insufficient_test_index":
        test_status = "insufficient_test_index"
    else:
        test_status = "no_linked_tests"

    return ImpactReport(
        changed_nodes=changed,
        impacted=impacted,
        tests=tests_list,
        test_gaps=gaps,
        truncated=truncated,
        test_paths=consolidated_paths,
        test_status=test_status,
        test_coverage=coverage,
    )


def _parse_anchor(
    anchor: str | dict[str, Any] | None,
    diff_scope: str | dict[str, Any] | None,
    node_id: str | None,
) -> tuple[str | None, str | None, int | None, Literal["left", "right"], str | None, str | None, dict[str, Any]]:
    scope_dict: dict[str, Any] = {}
    if isinstance(diff_scope, dict):
        scope_dict = dict(diff_scope)
    elif isinstance(diff_scope, str) and diff_scope.strip():
        raw_scope = diff_scope.strip()
        if raw_scope.startswith("commit:"):
            scope_dict["ref"] = raw_scope.split(":", 1)[1]
        elif raw_scope.startswith("hunk:"):
            parts = raw_scope.split(":", 1)[1].split("-", 1)
            if parts[0].isdigit():
                scope_dict["hunk_start"] = int(parts[0])
            if len(parts) > 1 and parts[1].isdigit():
                scope_dict["hunk_end"] = int(parts[1])
        else:
            scope_dict["mode"] = raw_scope

    side: Literal["left", "right"] = "left" if scope_dict.get("side") == "left" else "right"
    ref: str | None = scope_dict.get("ref")
    base_ref: str | None = scope_dict.get("base_ref")
    file_path: str | None = scope_dict.get("file")
    line: int | None = None
    resolved_node_id: str | None = node_id

    if isinstance(anchor, dict):
        resolved_node_id = anchor.get("node_id") or resolved_node_id
        file_path = anchor.get("file") or file_path
        if isinstance(anchor.get("line"), int) and anchor["line"] >= 1:
            line = anchor["line"]
        if anchor.get("side") in ("left", "right"):
            side = anchor["side"]
        ref = anchor.get("ref") or ref
        base_ref = anchor.get("base_ref") or base_ref
    elif isinstance(anchor, str) and anchor.strip():
        raw = anchor.strip()
        if "::" in raw or raw.endswith("#file") or raw.endswith("#directory") or raw.endswith("#repository"):
            resolved_node_id = raw
        else:
            m = re.match(r"^(.+?):(\d+)(?::(left|right))?$", raw)
            if m:
                file_path = m.group(1)
                line = int(m.group(2))
                if m.group(3) in ("left", "right"):
                    side = m.group(3)  # type: ignore[assignment]
            else:
                m_hash = re.match(r"^(.+?)#L?(\d+)$", raw)
                if m_hash:
                    file_path = m_hash.group(1)
                    line = int(m_hash.group(2))
                else:
                    resolved_node_id = raw

    return resolved_node_id, file_path, line, side, ref, base_ref, scope_dict


def impact_for_anchor(
    store: GraphStore,
    *,
    anchor: str | dict[str, Any] | None = None,
    diff_scope: str | dict[str, Any] | None = None,
    node_id: str | None = None,
    include_http: bool = True,
    incompatible_calls: bool = False,
    root: Path | None = None,
    db_path: Path | None = None,
    base_snapshot: FileSnapshot | dict[str, FileSnapshot] | None = None,
    source: SourcePolicy | None = None,
) -> dict[str, Any]:
    """Helper cho `M2.2-int` (`get_impact(anchor, diff_scope)`): ánh xạ con trỏ `(file, ref, side, line)`
    hoặc `node_id` sang symbol, vùng ảnh hưởng và danh sách test có phân loại bằng chứng.

    Khi `side == 'left'` mà thiếu snapshot `base`, trả `missing_base_snapshot=True` kèm cảnh báo và
    tuyệt đối không tự thay bằng working tree.
    """
    from nexgraph_engine.analysis.impact.signature import incompatible_calls_for_pks

    target_node_id, file_path, line, side, ref, base_ref, scope_dict = _parse_anchor(
        anchor, diff_scope, node_id
    )

    cursor_res = None
    if file_path is not None and line is not None:
        cursor_res = resolve_historical_cursor(
            store.conn,
            file=file_path,
            line=line,
            side=side,
            ref=ref,
            base_ref=base_ref,
            root=root,
            db_path=db_path,
            base_snapshot=base_snapshot,
            source=source,
        )
        if cursor_res.missing_base_snapshot:
            return {
                "node": None,
                "cursor": {"file": cursor_res.file, "ref": cursor_res.ref, "side": cursor_res.side, "line": cursor_res.line},
                "diff_scope": scope_dict,
                "symbol": None,
                "impacted": [],
                "tests": [],
                "test_status": "insufficient_test_index",
                "coverage": assess_test_coverage(store.conn, root=root, source=source),
                "missing_base_snapshot": True,
                "warning": cursor_res.warning,
                "allow_live_fallback_option": True,
                "truncated": False,
            }
        if cursor_res.symbol is not None and target_node_id is None:
            target_node_id = cursor_res.symbol.node_id

    if not target_node_id:
        raise ApiError(400, "bad_param", "Cần node_id hoặc anchor (file:line) hợp lệ")

    node = store.get_node(target_node_id)
    if source is not None and node is not None and node.file and node.file != EXTERNAL_FILE and not source.allows(node.file):
        raise protected_source()

    if node is not None:
        impacted_raw, truncated = propagate(store.conn, [node.id], include_http=include_http)
        impacted_filtered = [
            i for i in impacted_raw
            if not _is_test_node(i.node) and (
                source is None or not i.node.file or i.node.file == EXTERNAL_FILE or source.allows(i.node.file)
            )
        ]
        t_res = (
            tests_for_with_fallback(store, root, node.id, source=source, include_paths=True)
            if root is not None
            else tests_for(store.conn, node.id, include_paths=True, source=source)
        )
        payload: dict[str, Any] = {
            "node": _node_json(node),
            "symbol": cursor_res.to_dict()["symbol"] if cursor_res and cursor_res.symbol else _node_json(node),
            "cursor": (
                {"file": cursor_res.file, "ref": cursor_res.ref, "side": cursor_res.side, "line": cursor_res.line}
                if cursor_res is not None
                else {"file": node.file, "ref": ref, "side": side, "line": node.line_start}
            ),
            "diff_scope": scope_dict,
            "impacted": [
                {"node": _node_json(i.node), "score": i.score, "hops": i.hops}
                for i in impacted_filtered
            ],
            "tests": t_res["tests"],
            "test_status": t_res["status"],
            "coverage": t_res["coverage"],
            "missing_base_snapshot": False,
            "warning": cursor_res.warning if cursor_res else None,
            "truncated": truncated,
        }
        if incompatible_calls:
            payload["incompatible_calls"] = incompatible_calls_for_pks(
                store, [store.pk_of(node.id)], root=root, source=source
            )
        return payload

    # Nút lịch sử (ví dụ đã xoá ở working tree & đã refresh graph.db) nhưng còn trong snapshot `base`!
    if cursor_res is not None and cursor_res.symbol is not None:
        sym = cursor_res.symbol
        impacted_items: list[dict[str, Any]] = []
        raw_paths: list[dict[str, Any]] = []
        node_by_id: dict[str, Node] = {}
        for caller in cursor_res.incoming_callers:
            if source is not None and caller.caller_file and not source.allows(caller.caller_file):
                continue
            c_node = store.get_node(caller.caller_id)
            if c_node is not None and _is_test_node(c_node):
                node_by_id[c_node.id] = c_node
                raw_paths.append({
                    "test_id": c_node.id,
                    "evidence_type": "direct",
                    "confidence": _EVIDENCE_CONFIDENCE["direct"],
                    "via_caller": None,
                    "edge_chain": [_edge_step(c_node.id, sym.node_id, "CALLS", line=caller.line)],
                    "node_chain": [c_node.id, sym.node_id],
                    "hops": 1,
                })
                continue
            if c_node is not None:
                impacted_items.append({"node": _node_json(c_node), "score": 1.0, "hops": 1})
                c_tests = tests_for(store.conn, c_node.id, include_paths=True, root=root, source=source)
                for ct in c_tests["tests"]:
                    if _filter_path_by_source(ct, source) is None:
                        continue
                    ct_node = store.get_node(ct["test_id"])
                    if ct_node is not None:
                        node_by_id[ct_node.id] = ct_node
                    ev_type = "import_only" if ct["evidence_type"] == "import_only" else "via_caller"
                    raw_paths.append({
                        "test_id": ct["test_id"],
                        "evidence_type": ev_type,
                        "confidence": _EVIDENCE_CONFIDENCE[ev_type],
                        "via_caller": None if ev_type == "import_only" else c_node.id,
                        "edge_chain": [
                            *ct.get("edge_chain", []),
                            _edge_step(c_node.id, sym.node_id, "CALLS", line=caller.line),
                        ],
                        "node_chain": [*ct.get("node_chain", []), sym.node_id],
                        "hops": int(ct.get("hops", 1)) + 1,
                    })
        consolidated = _consolidate_test_paths(raw_paths, node_by_id)
        cov = assess_test_coverage(store.conn, root=root, source=source)
        status = (
            "linked_tests" if consolidated
            else ("insufficient_test_index" if cov["status"] == "insufficient_test_index" else "no_linked_tests")
        )
        return {
            "node": None,
            "symbol": cursor_res.to_dict()["symbol"],
            "cursor": {"file": cursor_res.file, "ref": cursor_res.ref, "side": cursor_res.side, "line": cursor_res.line},
            "diff_scope": scope_dict,
            "impacted": impacted_items,
            "tests": consolidated,
            "test_status": status,
            "coverage": cov,
            "missing_base_snapshot": False,
            "warning": cursor_res.warning,
            "truncated": False,
        }

    raise ApiError(404, "unknown_node", f"Không có nút {target_node_id}")
