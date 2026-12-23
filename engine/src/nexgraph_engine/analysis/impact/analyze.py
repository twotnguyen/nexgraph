# Weighted reverse/forward impact propagation and 2-hop test discovery adapted from code-review-graph
# (https://github.com/tirth8205/code-review-graph, commit 29d8bd94312a02dc85b2f4e3e6c97ebe7e768fb8,
# MIT License, Copyright (c) 2026 Tirth Kanani; see `engine/third_party/code-review-graph/LICENSE` and `NOTICE`).
# Modified by NexGraph contributors, 2026.

"""Từ vùng đổi tới nút bị đổi, nút bị ảnh hưởng (lan truyền có trọng số), test liên quan và test gap."""
from __future__ import annotations

import logging
import os
import re
import sqlite3
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.changes.model import ChangeSet
from nexgraph_engine.analysis.impact import params
from nexgraph_engine.analysis.policy import SourcePolicy, protected_source
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.indexing.docs.secrets import redact_doc_secrets
from nexgraph_engine.indexing.index.discovery import (
    CONFIG_LANGUAGES,
    DOC_LANGUAGE_BY_EXT,
    DOC_LANGUAGES,
    language_of,
)
from nexgraph_engine.indexing.index.extra_sources import is_source_path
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
# Lan ngược chiều phụ thuộc: người gọi, người import, lớp con... bị ảnh hưởng khi nút đích đổi.
_REVERSE_TYPES = ("CALLS", "INHERITS", "IMPLEMENTS", "IMPORTS", "REFERENCES", "USES_TYPE")
_CHUNK = 400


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
    """(nút xuất phát, nút bị ảnh hưởng, loại cạnh); mỗi nút xuất phát tối đa MAX_FAN_IN cạnh."""
    rows: list[tuple[int, int, str]] = []
    capped = False
    reverse_types = (*_REVERSE_TYPES, "HTTP_CALLS") if include_http else _REVERSE_TYPES
    marks_types = ",".join(f"'{t}'" for t in reverse_types)
    count: dict[int, int] = {}
    for chunk in _chunks(pks):
        marks = ",".join("?" * len(chunk))
        for r in conn.execute(
                f"SELECT ma_nut_dich, ma_nut_nguon, loai_canh FROM canh WHERE ma_nut_dich IN ({marks})"
                f" AND loai_canh IN ({marks_types}) ORDER BY ma_canh", chunk):
            if count.get(r[0], 0) >= params.MAX_FAN_IN:
                capped = True
                continue
            count[r[0]] = count.get(r[0], 0) + 1
            rows.append((r[0], r[1], r[2]))
        for r in conn.execute(
                f"SELECT ma_nut_nguon, ma_nut_dich, 'TESTED_BY' FROM canh WHERE ma_nut_nguon IN ({marks})"
                " AND loai_canh = 'TESTED_BY' ORDER BY ma_canh", chunk):
            if count.get(r[0], 0) >= params.MAX_FAN_IN:
                capped = True
                continue
            count[r[0]] = count.get(r[0], 0) + 1
            rows.append((r[0], r[1], r[2]))
        if include_http:
            # handler --HANDLES--> route: route và caller --HTTP_CALLS--> route đều bị ảnh hưởng khi handler đổi (W2.6)
            for r in conn.execute(
                    f"SELECT ma_nut_nguon, ma_nut_dich, 'HANDLES' FROM canh WHERE ma_nut_nguon IN ({marks})"
                    " AND loai_canh = 'HANDLES' ORDER BY ma_canh", chunk):
                if count.get(r[0], 0) >= params.MAX_FAN_IN:
                    capped = True
                    continue
                count[r[0]] = count.get(r[0], 0) + 1
                rows.append((r[0], r[1], r[2]))
            for r in conn.execute(
                    f"SELECT h.ma_nut_nguon, c.ma_nut_nguon, 'HTTP_CALLS'"
                    f" FROM canh h JOIN canh c ON c.ma_nut_dich = h.ma_nut_dich"
                    f" WHERE h.loai_canh = 'HANDLES' AND c.loai_canh = 'HTTP_CALLS'"
                    f" AND h.ma_nut_nguon IN ({marks}) ORDER BY c.ma_canh", chunk):
                if count.get(r[0], 0) >= params.MAX_FAN_IN:
                    capped = True
                    continue
                count[r[0]] = count.get(r[0], 0) + 1
                rows.append((r[0], r[1], r[2]))
    return rows, capped


def propagate(conn: sqlite3.Connection, seeds: list[str], *, include_http: bool = True) -> tuple[list[Impacted], bool]:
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
    items = [Impacted(by_pk[pk], round(sc, 6), d) for pk, (sc, d) in ordered]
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


def tests_for(conn: sqlite3.Connection, node_id: str) -> list[Node]:
    """Test là đích TESTED_BY của nút, của người gọi nó cách tối đa 2 hop, hoặc (khi chưa có cạnh
    trực tiếp ở mức hàm) của lớp/tệp chứa trực tiếp các nút đó."""
    row = conn.execute("SELECT ma_nut FROM nut WHERE id_nut = ?", (node_id,)).fetchone()
    if row is None:
        return []
    target_pk: int = row[0]
    covered = {target_pk}
    frontier = [target_pk]
    for _ in range(2):
        callers: list[int] = []
        for chunk in _chunks(frontier):
            for r in conn.execute(
                    f"SELECT DISTINCT ma_nut_nguon FROM canh WHERE loai_canh = 'CALLS' AND ma_nut_dich IN"
                    f" ({','.join('?' * len(chunk))}) LIMIT {params.MAX_FAN_IN}", chunk):
                if r[0] not in covered:
                    covered.add(r[0])
                    callers.append(r[0])
        frontier = callers
    test_pks = _direct_tested_by(conn, list(covered))
    type_owners, file_owners = _owners_of(conn, list(covered))
    test_pks |= _import_tested_by(conn, list(type_owners | file_owners))
    if not test_pks and type_owners:
        # Ưu tiên lớp bao ngoài trực tiếp của nút đích (hop 0) trước lớp của caller (hop 1–2).
        direct_type_owners, _ = _owners_of(conn, [target_pk])
        hop0_tests = _type_direct_tested_by(conn, list(direct_type_owners)) if direct_type_owners else set()
        test_pks |= hop0_tests if hop0_tests else _type_direct_tested_by(conn, list(type_owners))
    nodes = _nodes(conn, sorted(test_pks))
    return sorted(nodes, key=lambda n: (n.file or "", n.line_start or 0, n.id))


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
        return Path(raw_label).stem.split(".")[0].strip()
    return raw_label.rsplit(".", 1)[-1].strip()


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
    """Fallback tìm tên ký hiệu trong các tệp `*spec*`/`*test*` đã lập chỉ mục (không suy đoán kết quả chạy)."""
    symbol = _target_symbol(target_node)
    if len(symbol) < 2:
        return []

    pattern = re.compile(rf"(?<!\w){re.escape(symbol)}(?!\w)")
    rows = store.conn.execute(
        "SELECT ma_tep, duong_dan_tuong_doi, ngon_ngu"
        " FROM tep"
        " WHERE duong_dan_tuong_doi <> ?"
        "   AND (la_kiem_thu = 1"
        "        OR lower(duong_dan_tuong_doi) LIKE '%spec%'"
        "        OR lower(duong_dan_tuong_doi) LIKE '%test%')"
        " ORDER BY duong_dan_tuong_doi",
        (EXTERNAL_FILE,),
    ).fetchall()

    hits: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for row in rows:
        rel = str(row["duong_dan_tuong_doi"])
        text = _read_test_file_text(root, rel, source=source, text_reader=text_reader)
        if text is None or not pattern.search(text):
            continue

        file_pk = int(row["ma_tep"])
        lang = str(row["ngon_ngu"])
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
                    and (n.kind == NodeKind.TEST or (n.line_end - n.line_start) <= 50)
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
            if item["id"] in seen_ids:
                continue
            seen_ids.add(item["id"])
            hits.append(item)
            if len(hits) >= limit:
                return hits
    return hits


def tests_for_with_fallback(
    store: GraphStore,
    root: Path,
    node_id: str,
    *,
    source: SourcePolicy | None = None,
    text_reader: Callable[[SourcePolicy, str, Path], str | None] | None = None,
) -> dict[str, Any]:
    """Tra cứu test cho `node_id`: ưu tiên cạnh `TESTED_BY`, fallback tìm chữ trong `*spec*`/`*test*`."""
    target = store.get_node(node_id)
    if target is None:
        raise ApiError(404, "unknown_node", f"Không có nút {node_id}")

    if source is not None:
        target_file = target.id.removesuffix("#directory") if target.kind == NodeKind.DIRECTORY else target.file
        if target_file is not None and not source.allows(target_file, directory=target.kind == NodeKind.DIRECTORY):
            raise protected_source()

    graph_tests = tests_for(store.conn, node_id)
    if source is not None:
        graph_tests = [
            n for n in graph_tests
            if n.file is None or (n.file != EXTERNAL_FILE and source.allows(n.file))
        ]
    if graph_tests:
        symbol = _target_symbol(target)
        pattern = re.compile(rf"(?<!\w){re.escape(symbol)}(?!\w)") if len(symbol) >= 2 else None
        items: list[dict[str, Any]] = []
        for n in graph_tests:
            item = _node_json(n)
            if (
                pattern is not None
                and (n.kind == NodeKind.FILE or n.line_start == 1)
                and n.file
                and n.file != EXTERNAL_FILE
            ):
                text = _read_test_file_text(root, n.file, source=source, text_reader=text_reader)
                if text is not None:
                    match_line = _find_match_line_in_text(text, pattern)
                    if match_line is not None:
                        item["match_line"] = match_line
            items.append(item)
        return {"node_id": node_id, "tests": items, "source": "graph"}

    text_tests = _search_spec_test_files(
        store, root, target, source=source, text_reader=text_reader
    )
    if text_tests:
        return {"node_id": node_id, "tests": text_tests, "source": "text_search"}

    return {"node_id": node_id, "tests": [], "source": "none"}


def analyze(conn: sqlite3.Connection, changes: ChangeSet, *, include_http: bool = True) -> ImpactReport:
    changed = map_to_nodes(conn, changes)
    truncated = len(changed) >= params.MAX_CHANGED_NODES
    # Nút tệp làm hạt giống khi có ký hiệu bị đổi hoặc tệp bị xoá (xoá tệp không ký hiệu vẫn ảnh hưởng người import).
    touched_files = {n.file for n in changed} | {f.path for f in changes.files if f.status == "D"}
    file_seeds = [f"{p}#file" for p in sorted(f for f in touched_files if f)]
    seeds = [n.id for n in changed] + file_seeds
    propagated, cut = propagate(conn, seeds, include_http=include_http) if seeds else ([], False)
    truncated |= cut
    impacted = [i for i in propagated if not i.node.is_test]
    if len(impacted) > params.MAX_IMPACTED:
        impacted, truncated = impacted[:params.MAX_IMPACTED], True
    tests: dict[str, Node] = {}
    for n in changed:
        for t in tests_for(conn, n.id):
            tests[t.id] = t
    # Với nút bị ảnh hưởng trong phạm vi ≤ 2 hop (IMPORTS tệp, INHERITS/IMPLEMENTS, CALLS), chỉ tra
    # TESTED_BY trực tiếp trên chính nút đó để tránh lan vượt quá 2 hop.
    imp_ids = [i.node.id for i in impacted if i.hops <= 2]
    if imp_ids:
        imp_pks: list[int] = []
        for chunk in _chunks(imp_ids):
            marks = ",".join("?" * len(chunk))
            for r in conn.execute(f"SELECT ma_nut FROM nut WHERE id_nut IN ({marks})", chunk):
                imp_pks.append(r[0])
        imp_test_pks = _direct_tested_by(conn, imp_pks)
        for t in _nodes(conn, sorted(imp_test_pks)):
            tests[t.id] = t
    gaps = [n for n in changed if n.kind in (NodeKind.METHOD, NodeKind.FUNCTION) and not n.is_test
            and not tests_for(conn, n.id)]
    return ImpactReport(changed, impacted, sorted(tests.values(), key=lambda n: (n.file or "", n.line_start or 0, n.id)),
                        gaps, truncated)
