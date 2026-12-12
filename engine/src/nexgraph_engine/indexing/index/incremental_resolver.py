"""Phân giải lại tham chiếu chưa nối trong cập nhật tăng dần (W1.3).

Ghi các lời gọi chưa nối được vào `tham_chieu_chua_phan_giai` (`trang_thai='that_bai'`) và dùng
đúng chỉ mục biểu thức đuôi tên `idx_tc_duoi_ten` (`graph.sql:207`) để nhanh chóng đánh thức và
nối lại cạnh khi tệp định nghĩa mới xuất hiện, được sửa hoặc đổi tên.
"""
from __future__ import annotations

import logging
import re
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path

from nexgraph_engine.adapters.graphify.extract import _get_extractor, _safe_extract_with_xaml_root
from nexgraph_engine.core.schema.enums import EdgeType
from nexgraph_engine.indexing.index.resolver import resolve_references
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, UnresolvedRef

logger = logging.getLogger(__name__)

_TAIL_EXPR = "substr(ten_tham_chieu, length(rtrim(ten_tham_chieu, replace(ten_tham_chieu, '.', ''))) + 1)"
_LINE_RE = re.compile(r"L(\d+)")


@dataclass(frozen=True)
class RebindReport:
    """Kết quả một lượt nối lại tham chiếu chưa phân giải qua `idx_tc_duoi_ten`."""

    requeued: int
    resolved: int
    remaining: int


def _normalize_tail(name: str) -> str:
    cleaned = name.strip().removesuffix("()")
    if "." in cleaned:
        cleaned = cleaned.rsplit(".", 1)[-1]
    return cleaned


def _expand_tails(names: Iterable[str]) -> set[str]:
    tails: set[str] = set()
    for raw in names:
        t = _normalize_tail(raw)
        if not t:
            continue
        tails.add(t)
        # Tham chiếu Dart `mixin:X` / `on:X` không có dấu chấm nên đuôi khớp nguyên tiền tố.
        tails.add(f"mixin:{t}")
        tails.add(f"on:{t}")
    return tails


def find_matching_failed_refs(store: GraphStore, symbol_names: Iterable[str]) -> list[tuple[int, UnresolvedRef]]:
    """Tra các tham chiếu thất bại (`trang_thai='that_bai'`) khớp đuôi tên qua chỉ mục `idx_tc_duoi_ten`."""
    tails = sorted(_expand_tails(symbol_names))
    if not tails:
        return []
    out: list[tuple[int, UnresolvedRef]] = []
    for start in range(0, len(tails), 400):
        chunk = tails[start:start + 400]
        marks = ",".join("?" for _ in chunk)
        rows = store.conn.execute(
            "SELECT t.ma_tc, n.id_nut, t.ten_tham_chieu, t.loai_tham_chieu, t.dong, t.cot"
            " FROM tham_chieu_chua_phan_giai t"
            " JOIN nut n ON n.ma_nut = t.ma_nut_nguon"
            f" WHERE t.trang_thai = 'that_bai' AND {_TAIL_EXPR} IN ({marks})"
            " ORDER BY t.ma_tc",
            chunk,
        ).fetchall()
        for r in rows:
            out.append((
                int(r[0]),
                UnresolvedRef(
                    source=str(r[1]),
                    name=str(r[2]),
                    type=EdgeType(str(r[3])),
                    line=int(r[4]),
                    col=int(r[5]),
                ),
            ))
    return out


def record_unresolved_calls(
    store: GraphStore,
    refs: Iterable[UnresolvedRef],
    *,
    mark_failed: bool = True,
) -> int:
    """Ghi danh sách tham chiếu chưa nối vào `tham_chieu_chua_phan_giai` (bỏ qua nguồn không tồn tại)."""
    status = "that_bai" if mark_failed else "cho"
    inserted = 0
    for ref in refs:
        if not ref.name or ref.line < 1 or ref.col < 0:
            continue
        try:
            src_pk = store.pk_of(ref.source)
        except KeyError:
            continue
        cur = store.conn.execute(
            "INSERT INTO tham_chieu_chua_phan_giai"
            " (ma_nut_nguon, ten_tham_chieu, loai_tham_chieu, dong, cot, trang_thai)"
            " VALUES (?, ?, ?, ?, ?, ?)"
            " ON CONFLICT (ma_nut_nguon, ten_tham_chieu, loai_tham_chieu, dong, cot) DO NOTHING",
            (src_pk, ref.name[:500], ref.type.value, ref.line, ref.col, status),
        )
        inserted += cur.rowcount
    return inserted


def rebind_unresolved_refs(
    store: GraphStore,
    *,
    changed_symbols: Iterable[str],
    removed_symbols: Iterable[str] = (),
    imports_added: bool = False,
    package_name: str | None = None,
    created_out: list[Edge] | None = None,
) -> RebindReport:
    """Đánh thức các tham chiếu thất bại khớp đuôi tên qua `idx_tc_duoi_ten` và phân giải lại thành cạnh."""
    tails = _expand_tails((*changed_symbols, *removed_symbols))
    requeued = 0
    if tails or imports_added:
        requeued = store.requeue_failed_refs(tails=tails, imports=imports_added)
    if requeued == 0 and not store.pending_refs():
        return RebindReport(requeued=0, resolved=0, remaining=0)
    created, remaining = resolve_references(store, package_name=package_name, created_out=created_out)
    return RebindReport(requeued=requeued, resolved=created, remaining=remaining)


def _line_from_loc(loc: object) -> int | None:
    if not isinstance(loc, str):
        return None
    m = _LINE_RE.match(loc.strip())
    return int(m.group(1)) if m else None


def extract_unresolved_calls_for_files(
    store: GraphStore,
    root: Path,
    rel_paths: Iterable[str],
) -> list[UnresolvedRef]:
    """Trích các lời gọi chưa có cạnh `CALLS` ở cùng dòng của các tệp vừa cập nhật trên đường pipeline.

    Cho phép đường cập nhật SQLite trực tiếp lưu lời gọi chưa nối vào `tham_chieu_chua_phan_giai`
    để tự nối lại sau này khi tệp định nghĩa xuất hiện.
    """
    root = Path(root).resolve()
    refs: list[UnresolvedRef] = []
    for rel in sorted(set(rel_paths)):
        path = root / rel
        if not path.is_file() or path.is_symlink():
            continue
        try:
            extractor = _get_extractor(path)
        except (ImportError, OSError):
            continue
        if extractor is None:
            continue
        try:
            per_file = _safe_extract_with_xaml_root(extractor, path, root)
        except Exception:
            logger.debug("Không lấy được raw_calls cho %s", rel, exc_info=True)
            continue
        raw_calls = per_file.get("raw_calls") or []
        if not raw_calls:
            continue

        # Bản đồ nút đã có trong SQLite của tệp hiện tại (kèm khoảng dòng và các dòng đã có cạnh CALLS)
        rows = store.conn.execute(
            "SELECT n.ma_nut, n.id_nut, n.dong_bat_dau, n.dong_ket_thuc"
            " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE t.duong_dan_tuong_doi = ?",
            (rel,),
        ).fetchall()
        if not rows:
            continue
        file_id = next((str(r[1]) for r in rows if str(r[1]).endswith("#file")), None)
        by_gid_suffix: list[tuple[str, str, int | None, int | None]] = [
            (str(r[1]).rpartition("#")[0], str(r[1]), r[2], r[3]) for r in rows if not str(r[1]).endswith("#file")
        ]
        by_gid_suffix.sort(key=lambda item: len(item[0]), reverse=True)
        existing_call_lines = {
            (str(r[0]), int(r[1]))
            for r in store.conn.execute(
                "SELECT ns.id_nut, c.dong_bang_chung"
                " FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN tep t ON t.ma_tep = ns.ma_tep"
                " WHERE t.duong_dan_tuong_doi = ? AND c.loai_canh = 'CALLS' AND c.dong_bang_chung IS NOT NULL",
                (rel,),
            )
        }

        for rc in raw_calls:
            callee = (rc.get("callee") or "").strip()
            line = _line_from_loc(rc.get("source_location"))
            if not callee or not line:
                continue
            caller_nid = str(rc.get("caller_nid") or "")
            matched_id: str | None = None
            for gid, nid, start, end in by_gid_suffix:
                if (caller_nid == gid or caller_nid.endswith("_" + gid)) and (
                    start is None or end is None or (start <= line <= end)
                ):
                    matched_id = nid
                    break
            if matched_id is None:
                # Dự phòng theo khoảng dòng chứa lời gọi
                for _gid, nid, start, end in by_gid_suffix:
                    if start is not None and end is not None and start <= line <= end:
                        matched_id = nid
                        break
            src_id = matched_id or file_id
            if src_id is None or (src_id, line) in existing_call_lines:
                continue
            recv = (rc.get("receiver") or "").strip()
            if recv in ("self", "this"):
                ref_name = f"this.{callee}"
            elif recv:
                ref_name = f"{recv}.{callee}"
            else:
                ref_name = callee
            refs.append(UnresolvedRef(source=src_id, name=ref_name, type=EdgeType.CALLS, line=line, col=0))
    return refs
