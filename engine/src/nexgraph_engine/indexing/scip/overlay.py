"""Overlay SCIP lên đồ thị đã dựng: nâng nút định nghĩa và thêm cạnh CALLS chính xác theo vị trí.

Map role → cạnh (quyết định của slice này): occurrence có bit `Definition` (0x1
theo `SymbolRole` trong scip.proto) thì là định nghĩa — nâng nút tại vị trí đó;
mọi occurrence còn lại có symbol là tham chiếu — nối caller (nút bao chứa vị trí
tham chiếu) tới target (nút tại vị trí định nghĩa của symbol) bằng cạnh CALLS
`loai_con='scip'`, `EXTRACTED`/1.0. Không phân biệt import/read/write vì hợp
đồng của slice yêu cầu mọi tham chiếu thành CALLS.

Bảng `nut` không có cột độ tin cậy/`loai_con` (chỉ `canh` có), nên "nâng nút"
dùng đường update an toàn hiện hữu duy nhất của `GraphStore.update_node_span`
(giữ nguyên kind/khoảng dòng/chữ ký, đặt nguồn gốc về `ast`) thay vì sửa SQL thô;
nút không nâng được (chưa có khoảng dòng, không tìm thấy) bị đếm vào `skipped`.
"""
from __future__ import annotations

import logging
import sqlite3
from pathlib import Path
from typing import Protocol, TypedDict

from nexgraph_engine.core.schema.enums import Confidence, EdgeType, Origin
from nexgraph_engine.indexing.scip.proto_reader import DEFINITION_ROLE, iter_documents
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge

logger = logging.getLogger(__name__)


class _SourcePolicyLike(Protocol):
    """Chính sách nguồn theo duck typing để tầng indexing không import ngược lên analysis."""

    def allows(self, name: str, *, directory: bool = False) -> bool: ...


class ScipOverlayStats(TypedDict):
    documents: int
    occurrences: int
    edges_upserted: int
    nodes_upgraded: int
    skipped: int


# (id_nut, loai_nut, dong_bat_dau, dong_ket_thuc)
_LocNode = tuple[str, str, int | None, int | None]


def _resolve_scip_path(root: Path, scip_path: str | Path | None) -> Path | None:
    if scip_path is not None:
        return Path(scip_path)
    if root.is_file():
        return root
    candidate = root / "index.scip"
    return candidate if candidate.is_file() else None


def _allowed(policy: _SourcePolicyLike | None, rel_path: str) -> bool:
    return policy is None or policy.allows(rel_path)


def _file_locations(
    store: GraphStore, cache: dict[str, tuple[str | None, list[_LocNode]]], rel_path: str,
) -> tuple[str | None, list[_LocNode]]:
    """Định vị nút theo tệp:dòng, cùng cơ chế truy vấn với cross_layer/http_linker."""
    if rel_path in cache:
        return cache[rel_path]
    rows = store.conn.execute(
        "SELECT n.id_nut, n.loai_nut, n.dong_bat_dau, n.dong_ket_thuc"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep WHERE t.duong_dan_tuong_doi = ?",
        (rel_path,),
    ).fetchall()
    file_id: str | None = None
    nodes: list[_LocNode] = []
    for row in rows:
        nid, kind = str(row[0]), str(row[1])
        start = int(row[2]) if row[2] is not None else None
        end = int(row[3]) if row[3] is not None else None
        if kind == "file":
            file_id = nid
        elif start is not None and end is not None:
            nodes.append((nid, kind, start, end))
    result = (file_id, nodes)
    cache[rel_path] = result
    return result


def _span_key(node: _LocNode) -> tuple[int, int]:
    start = int(node[2] or 0)
    end = int(node[3] or 0)
    return (end - start, -start)


def _node_at_definition(
    store: GraphStore, cache: dict[str, tuple[str | None, list[_LocNode]]], rel_path: str, line: int,
) -> str | None:
    """Nút bắt đầu đúng tại dòng định nghĩa; không có thì nút bao chứa hẹp nhất."""
    _file_id, nodes = _file_locations(store, cache, rel_path)
    exact = [n for n in nodes if n[2] == line]
    if exact:
        return min(exact, key=_span_key)[0]
    return _enclosing_node(store, cache, rel_path, line)


def _enclosing_node(
    store: GraphStore, cache: dict[str, tuple[str | None, list[_LocNode]]], rel_path: str, line: int,
) -> str | None:
    file_id, nodes = _file_locations(store, cache, rel_path)
    containing = [n for n in nodes if n[2] is not None and n[3] is not None and n[2] <= line <= n[3]]
    if containing:
        return min(containing, key=_span_key)[0]
    return file_id


def _upgrade_definition(
    store: GraphStore,
    cache: dict[str, tuple[str | None, list[_LocNode]]],
    rel_path: str,
    line: int,
    upgraded_ids: set[str],
) -> str:
    """Trả 'new' (vừa nâng), 'seen' (đã nâng trước đó) hoặc 'failed' (bỏ qua, đếm skipped)."""
    node_id = _node_at_definition(store, cache, rel_path, line)
    if node_id is None:
        return "failed"
    if node_id in upgraded_ids:
        return "seen"
    node = store.get_node(node_id)
    if node is None or node.line_end is None:
        return "failed"
    try:
        new_id = store.update_node_span(
            node.id, kind=node.kind, line_end=node.line_end, signature=node.signature, origin=Origin.AST,
        )
    except (KeyError, ValueError, sqlite3.Error):
        logger.warning("Không nâng được nút định nghĩa SCIP %s (%s:%d)", node_id, rel_path, line, exc_info=True)
        return "failed"
    upgraded_ids.add(new_id)
    cache.pop(rel_path, None)  # id_nut có thể đã đổi hậu tố kind: định vị lại từ CSDL
    return "new"


def apply_scip_overlay(
    store: GraphStore,
    root: Path,
    source_policy: _SourcePolicyLike | None = None,
    max_edges: int = 200_000,
    *,
    scip_path: str | Path | None = None,
) -> ScipOverlayStats:
    """Áp overlay của một tệp `index.scip` lên `store` và trả thống kê.

    `root` là gốc dự án (hoặc chính tệp `.scip`); `scip_path` chỉ định rõ tệp
    khi gốc chứa nhiều ứng viên. Thiếu tệp thì trả thống kê bằng không, không
    ném lỗi. Lần duyệt đầu lập bản đồ symbol → vị trí định nghĩa, lần hai xử lý
    (cả hai đều stream nên không nạp toàn bộ index vào RAM).
    """
    stats: ScipOverlayStats = {
        "documents": 0, "occurrences": 0, "edges_upserted": 0, "nodes_upgraded": 0, "skipped": 0,
    }
    path = _resolve_scip_path(Path(root), scip_path)
    if path is None:
        return stats

    definitions: dict[str, tuple[str, int]] = {}
    for doc in iter_documents(path):
        stats["documents"] += 1
        if not _allowed(source_policy, doc.relative_path):
            continue
        for occ in doc.occurrences:
            if occ.symbol and occ.roles & DEFINITION_ROLE and occ.range:
                definitions.setdefault(occ.symbol, (doc.relative_path, occ.range[0] + 1))

    cache: dict[str, tuple[str | None, list[_LocNode]]] = {}
    upgraded_ids: set[str] = set()
    seen_edges: set[tuple[str, str, str, int]] = set()
    cap = max(0, max_edges)

    for doc in iter_documents(path):
        if not _allowed(source_policy, doc.relative_path):
            stats["skipped"] += len(doc.occurrences)
            continue
        for occ in doc.occurrences:
            stats["occurrences"] += 1
            _apply_occurrence(store, cache, doc.relative_path, occ.symbol, occ.range, occ.roles,
                              definitions, upgraded_ids, seen_edges, cap, stats)
    store.commit()
    return stats


def _apply_occurrence(  # noqa: PLR0913 - helper cục bộ gom các đối tượng tích lũy của một lần overlay
    store: GraphStore,
    cache: dict[str, tuple[str | None, list[_LocNode]]],
    rel_path: str,
    symbol: str,
    occ_range: tuple[int, ...],
    roles: int,
    definitions: dict[str, tuple[str, int]],
    upgraded_ids: set[str],
    seen_edges: set[tuple[str, str, str, int]],
    cap: int,
    stats: ScipOverlayStats,
) -> None:
    if not occ_range or occ_range[0] < 0:
        stats["skipped"] += 1
        return
    line = occ_range[0] + 1  # SCIP đánh số dòng từ 0; đồ thị dùng số dòng từ 1
    if roles & DEFINITION_ROLE:
        outcome = _upgrade_definition(store, cache, rel_path, line, upgraded_ids)
        if outcome == "new":
            stats["nodes_upgraded"] += 1
        elif outcome == "failed":
            stats["skipped"] += 1
        return
    _apply_reference(store, cache, rel_path, symbol, occ_range, line, definitions, seen_edges, cap, stats)



def _apply_reference(
    store: GraphStore,
    cache: dict[str, tuple[str | None, list[_LocNode]]],
    rel_path: str,
    symbol: str,
    occ_range: tuple[int, ...],
    line: int,
    definitions: dict[str, tuple[str, int]],
    seen_edges: set[tuple[str, str, str, int]],
    cap: int,
    stats: ScipOverlayStats,
) -> None:
    target_loc = definitions.get(symbol) if symbol else None
    if target_loc is None:
        stats["skipped"] += 1
        return
    target_id = _node_at_definition(store, cache, target_loc[0], target_loc[1])
    caller_id = _enclosing_node(store, cache, rel_path, line)
    if target_id is None or caller_id is None or target_id == caller_id:
        stats["skipped"] += 1
        return
    key = (caller_id, target_id, rel_path, line)
    if key in seen_edges or stats["edges_upserted"] >= cap:
        stats["skipped"] += 1
        return
    seen_edges.add(key)
    col = occ_range[1] if len(occ_range) > 1 and occ_range[1] >= 0 else None
    edge = Edge(
        source=caller_id, target=target_id, type=EdgeType.CALLS, subtype="scip",
        confidence=Confidence.EXTRACTED, confidence_score=1.0, origin=Origin.AST, line=line, col=col,
    )
    if store.insert_edges([edge]):
        stats["edges_upserted"] += 1
    else:
        stats["skipped"] += 1
