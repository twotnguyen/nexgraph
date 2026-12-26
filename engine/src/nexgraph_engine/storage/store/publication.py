"""Dựng đồ thị mới riêng và xuất bản vào đúng CSDL đang dùng."""
from __future__ import annotations

import errno
import hashlib
import json
import sqlite3
import sys
import time
from collections.abc import Iterable, Iterator
from contextlib import closing, contextmanager, suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from nexgraph_engine.core.paths import is_reparse_or_symlink
from nexgraph_engine.core.schema.db import (
    UnsafeDatabasePathError,
    connect_sqlite,
    open_graph_db,
    validate_db_path,
)
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.storage.store.models import Edge, Node, UnresolvedRef


ChangeKind = Literal["UNCHANGED", "COSMETIC", "STRUCTURAL"]

# Ngưỡng cổng fail-closed bảo vệ khỏi mất ký hiệu bất thường khi bộ trích xuất lỗi im lặng (W1.3).
SYMBOL_LOSS_THRESHOLD = 0.80
SYMBOL_LOSS_MIN_PRIOR = 5
SYMBOL_LOSS_MIN_SIZE_RATIO = 0.35


@dataclass(frozen=True)
class FileStructureSnapshot:
    """Dấu vân tay cấu trúc của một tệp (bỏ qua vị trí dòng/cột để phân biệt COSMETIC vs STRUCTURAL)."""

    rel_path: str
    symbols: frozenset[tuple[str, str, str, str | None]]
    edges: frozenset[tuple[str, str, str]]
    refs: frozenset[tuple[str, str, str]]
    fingerprint: str

    @property
    def symbol_count(self) -> int:
        return len(self.symbols)


@dataclass(frozen=True)
class SymbolLossDecision:
    """Kết quả kiểm tra cổng fail-closed chống mất ký hiệu bất thường."""

    blocked: bool
    prior_symbols: int
    new_symbols: int
    loss_ratio: float
    reason: str | None = None


def _compute_structure_fingerprint(
    symbols: frozenset[tuple[str, str, str, str | None]],
    edges: frozenset[tuple[str, str, str]],
    refs: frozenset[tuple[str, str, str]],
) -> str:
    payload = {
        "symbols": sorted(symbols, key=lambda item: (item[0], item[1], item[2], item[3] or "")),
        "edges": sorted(edges),
        "refs": sorted(refs),
    }
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def snapshot_file_structure(conn: sqlite3.Connection, rel_path: str) -> FileStructureSnapshot:
    """Chụp dấu vân tay cấu trúc hiện tại của một tệp trong SQLite (không gồm số dòng/cột)."""
    symbols = frozenset(
        (str(r[0]), str(r[1]), str(r[2]), r[3])
        for r in conn.execute(
            "SELECT n.id_nut, n.loai_nut, n.ten_day_du, n.chu_ky"
            " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE t.duong_dan_tuong_doi = ? AND n.loai_nut != 'file'",
            (rel_path,),
        )
    )
    edges = frozenset(
        (str(r[0]), str(r[1]), str(r[2]))
        for r in conn.execute(
            "SELECT ns.id_nut, nd.id_nut, c.loai_canh"
            " FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " JOIN tep t ON t.ma_tep = ns.ma_tep"
            " WHERE t.duong_dan_tuong_doi = ?",
            (rel_path,),
        )
    )
    refs = frozenset(
        (str(r[0]), str(r[1]), str(r[2]))
        for r in conn.execute(
            "SELECT n.id_nut, tc.ten_tham_chieu, tc.loai_tham_chieu"
            " FROM tham_chieu_chua_phan_giai tc"
            " JOIN nut n ON n.ma_nut = tc.ma_nut_nguon"
            " JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE t.duong_dan_tuong_doi = ?",
            (rel_path,),
        )
    )
    return FileStructureSnapshot(
        rel_path=rel_path,
        symbols=symbols,
        edges=edges,
        refs=refs,
        fingerprint=_compute_structure_fingerprint(symbols, edges, refs),
    )


def fingerprint_extracted_file(
    rel_path: str,
    nodes: Iterable[Node],
    edges: Iterable[Edge] = (),
    refs: Iterable[UnresolvedRef] = (),
) -> FileStructureSnapshot:
    """Dựng dấu vân tay cấu trúc từ kết quả trích xuất của một tệp (không phụ thuộc số dòng/cột)."""
    symbols = frozenset(
        (n.id, n.kind.value, n.qualified_name, n.signature)
        for n in nodes
        if n.kind != NodeKind.FILE
    )
    edge_set = frozenset((e.source, e.target, e.type.value) for e in edges)
    ref_set = frozenset((r.source, r.name, r.type.value) for r in refs)
    return FileStructureSnapshot(
        rel_path=rel_path,
        symbols=symbols,
        edges=edge_set,
        refs=ref_set,
        fingerprint=_compute_structure_fingerprint(symbols, edge_set, ref_set),
    )


def classify_structural_change(
    before: FileStructureSnapshot,
    after: FileStructureSnapshot,
    *,
    content_changed: bool = True,
) -> ChangeKind:
    """Phân loại thay đổi tệp: `UNCHANGED` / `COSMETIC` (chỉ comment/khoảng trắng) / `STRUCTURAL`."""
    if not content_changed:
        return "UNCHANGED"
    if before.fingerprint == after.fingerprint:
        return "COSMETIC"
    return "STRUCTURAL"


def check_symbol_loss_gate(
    prior_symbols: int,
    new_symbols: int,
    *,
    has_parse_error: bool = False,
    prior_bytes: int | None = None,
    new_bytes: int | None = None,
    threshold: float = SYMBOL_LOSS_THRESHOLD,
    min_prior_symbols: int = SYMBOL_LOSS_MIN_PRIOR,
) -> SymbolLossDecision:
    """Cổng fail-closed (W1.3): chặn ghi đè khi tệp mất > 80% ký hiệu mà không có lỗi cú pháp.

    Nếu kích thước tệp giảm mạnh (`new_bytes < prior_bytes * 0.35`), coi là người dùng chủ động xoá
    mã nguồn nên không chặn. Ngược lại, mất > `threshold` ký hiệu khi không báo lỗi cú pháp là dấu
    hiệu bộ trích xuất gặp sự cố -> giữ nguyên snapshot cũ và ghi cảnh báo.
    """
    if prior_symbols <= 0:
        return SymbolLossDecision(False, prior_symbols, new_symbols, 0.0)
    loss_ratio = max(0.0, (prior_symbols - new_symbols) / prior_symbols)
    if prior_symbols < min_prior_symbols or has_parse_error:
        return SymbolLossDecision(False, prior_symbols, new_symbols, round(loss_ratio, 4))
    if loss_ratio <= threshold:
        return SymbolLossDecision(False, prior_symbols, new_symbols, round(loss_ratio, 4))
    if (
        prior_bytes is not None
        and new_bytes is not None
        and prior_bytes > 0
        and new_bytes < prior_bytes * SYMBOL_LOSS_MIN_SIZE_RATIO
    ):
        return SymbolLossDecision(False, prior_symbols, new_symbols, round(loss_ratio, 4))
    reason = (
        f"Cổng chống mất ký hiệu (fail-closed): mất {loss_ratio * 100:.0f}% ký hiệu "
        f"({prior_symbols} -> {new_symbols}) mà không có lỗi cú pháp; giữ snapshot cũ."
    )
    return SymbolLossDecision(True, prior_symbols, new_symbols, round(loss_ratio, 4), reason)


class GraphWriteBusy(RuntimeError):
    """Một tiến trình khác đang ghi đồ thị."""


def is_busy_error(exc: BaseException) -> bool:
    """SQLite báo bận (khoá ghi) — khác lỗi thật như đầy đĩa hay CSDL hỏng."""
    if not isinstance(exc, sqlite3.OperationalError):
        return False
    text = str(exc).lower()
    return "locked" in text or "busy" in text


@contextmanager
def graph_writer(path: Path) -> Iterator[Path]:
    """Khóa ghi dùng chung giữa app và lệnh refresh; đóng tệp sẽ nhả khóa."""
    validate_db_path(path)
    path = path.resolve()
    lock_path = path.with_name(f".{path.name}.writer-lock")
    if is_reparse_or_symlink(lock_path):
        raise UnsafeDatabasePathError(f"Từ chối tệp khoá symlink/junction không an toàn: {lock_path}")
    with lock_path.open("a+b") as handle:
        try:
            if sys.platform == "win32":
                import msvcrt

                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            if exc.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                raise
            raise GraphWriteBusy("Đồ thị đang được cập nhật bởi tiến trình khác") from exc
        yield path


def backup_graph(source: sqlite3.Connection, target: sqlite3.Connection, *, timeout: float = 30) -> None:
    """Chép và commit một snapshot bằng SQLite, giữ độc giả WAL đang mở."""
    deadline = time.monotonic() + timeout

    def check(status: int, _remaining: int, _total: int) -> None:
        if status != sqlite3.SQLITE_DONE and time.monotonic() >= deadline:
            raise sqlite3.OperationalError("Quá thời gian sao chép CSDL đồ thị")

    # Caller sở hữu kết nối đích. Để callback giới hạn thời gian chờ SQLite.
    target.execute("PRAGMA busy_timeout = 0")
    source.backup(target, pages=256, progress=check, sleep=0.05)


WAL_SIZE_LIMIT = 64 * 1024 * 1024  # WAL còn lại sau checkpoint (F7); đủ cho lô ghi bình thường


def publish_stage(stage: sqlite3.Connection, live_path: Path, *, timeout: float = 30) -> None:
    """Xuất bản bản staging đè lên CSDL thật; lỗi giữa chừng để nguyên bản đã công bố.

    Publish ghi toàn bộ staging vào WAL của bản thật nên đỉnh đĩa ~2× CSDL (F7 của review PR #41):
    đặt `journal_size_limit` rồi cắt WAL ngay sau khi xong. Refresh tăng dần không đi qua đây nữa
    (một giao dịch trên CSDL thật), nên rủi ro này chỉ còn ở lập chỉ mục đầy đủ.
    """
    validate_db_path(live_path)
    with closing(connect_sqlite(f"{live_path.as_uri()}?mode=rw", uri=True)) as live:
        live.execute(f"PRAGMA journal_size_limit = {WAL_SIZE_LIMIT}")
        backup_graph(stage, live, timeout=timeout)
        with suppress(sqlite3.OperationalError):
            live.execute("PRAGMA wal_checkpoint(TRUNCATE)")  # còn độc giả đang mở: checkpoint sau sẽ cắt


@contextmanager
def stage_graph(path: Path) -> Iterator[tuple[Path, sqlite3.Connection]]:
    """Tạo bản làm việc tách biệt, giữ khóa ghi và đóng graph hiện tại sau khi chép."""
    with graph_writer(path) as live_path:
        stage_path = live_path.with_name(f".{live_path.name}.index-stage")
        scratch = (stage_path, *(stage_path.with_name(stage_path.name + suffix)
                                 for suffix in ("-wal", "-shm", "-journal")))
        for file in scratch:
            if is_reparse_or_symlink(file):
                raise UnsafeDatabasePathError(f"Từ chối tệp staging symlink/junction không an toàn: {file}")
            file.unlink(missing_ok=True)  # dọn phần còn lại nếu engine trước bị dừng
        try:
            validate_db_path(live_path)
            with closing(connect_sqlite(f"{live_path.as_uri()}?mode=ro", uri=True)) as live, closing(connect_sqlite(stage_path)) as copy:
                backup_graph(live, copy)
            # Chỉ nâng cấp schema trên bản tạm để lỗi vẫn giữ nguyên bản đã công bố.
            with closing(open_graph_db(stage_path)) as stage:
                yield live_path, stage
        finally:
            for file in scratch:
                with suppress(OSError):
                    # Lần sau dọn lại dưới khóa. Không đổi kết quả sau khi đã xuất bản.
                    file.unlink(missing_ok=True)
