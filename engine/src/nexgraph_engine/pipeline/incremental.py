"""Hỗ trợ cập nhật tăng dần clean-room & đồng hồ pha đơn điệu cho pipeline (G009 · A06).

Bao gồm:
1. `PhaseClockTracker`: đồng hồ `time.monotonic()` thống nhất theo `(job_id, phase)` phân biệt
   `queued`, `running`, `cache_hit`, `skipped`, `cancelled`, `failed`, `done`.
2. `file-row-digests`: hàm băm hàng nút/cạnh/tham chiếu theo tệp để tránh ghi lại tệp không đổi.
3. `derived-writeback`: đồng bộ `nut_fts` chỉ trên các hàng nút bị chạm thay vì rebuild toàn bảng.
4. `subgraph-extract`: mở rộng 1-hop quanh tệp barrel re-export.
5. Làm mới importer không đổi khi `__init__.py` Python đổi export (`graphify #6119`).
6. Trích xuất lại các tệp cùng package Go khi khai báo đổi (`graphify #6123`).
"""
from __future__ import annotations

import hashlib
import json
import posixpath
import re
import sqlite3
import threading
import time
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.core.text.keywords import search_keywords
from nexgraph_engine.storage.store.models import Edge, Node, UnresolvedRef

PhaseStatus = Literal["queued", "running", "cache_hit", "skipped", "cancelled", "failed", "done"]
TERMINAL_PHASE_STATUSES = frozenset({"cache_hit", "skipped", "cancelled", "failed", "done"})

BARREL_BASENAMES = frozenset({
    "index.ts",
    "index.tsx",
    "index.js",
    "index.jsx",
    "index.mjs",
    "index.cjs",
    "exports.ts",
    "exports.js",
    "__init__.py",
    "mod.rs",
    "lib.rs",
})
_REEXPORT_SRC_RE = re.compile(
    r"(?m)^\s*(?:export\s+(?:\*|\{[^}]*\})\s+from\s+['\"][^'\"]+['\"]|part\s+['\"][^'\"]+['\"]|export\s+['\"][^'\"]+['\"])"
)
_GO_PACKAGE_RE = re.compile(r"(?m)^\s*package\s+([A-Za-z_][A-Za-z0-9_]*)\b")
_GO_COMMENT_BLOCK_RE = re.compile(r"/\*.*?\*/", re.S)
_GO_LINE_COMMENT_RE = re.compile(r"//[^\n]*")


@dataclass
class PhaseTiming:
    job_id: str
    phase: str
    status: PhaseStatus
    queued_at: float
    started_at: float | None = None
    finished_at: float | None = None
    duration_ms: float | None = None
    reason: str | None = None
    files_done: int = 0
    files_total: int = 0
    cache_hits: int = 0

    @property
    def waiting(self) -> bool:
        return self.status == "queued" and self.started_at is None

    def to_dict(self) -> dict[str, Any]:
        return {
            "job_id": self.job_id,
            "phase": self.phase,
            "status": self.status,
            "queued_at": self.queued_at,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "duration_ms": self.duration_ms,
            "waiting": self.waiting,
            "reason": self.reason,
            "files_done": self.files_done,
            "files_total": self.files_total,
            "cache_hits": self.cache_hits,
        }


class PhaseClockTracker:
    """Theo dõi thời điểm `queued` / `started` / `finished` theo `(job_id, phase)` bằng `time.monotonic()`."""

    def __init__(self, clock=time.monotonic) -> None:
        self._clock = clock
        self._lock = threading.Lock()
        self._phases: dict[str, dict[str, PhaseTiming]] = {}

    def enqueue(
        self,
        job_id: str,
        phase: str,
        *,
        files_total: int = 0,
        reason: str | None = None,
    ) -> PhaseTiming:
        now = float(self._clock())
        with self._lock:
            job_phases = self._phases.setdefault(job_id, {})
            existing = job_phases.get(phase)
            if existing is not None and existing.status == "queued":
                if files_total:
                    existing.files_total = files_total
                if reason is not None:
                    existing.reason = reason
                return PhaseTiming(**vars(existing))
            rec = PhaseTiming(
                job_id=job_id,
                phase=phase,
                status="queued",
                queued_at=now,
                started_at=None,
                finished_at=None,
                duration_ms=None,
                reason=reason,
                files_done=0,
                files_total=max(0, files_total),
                cache_hits=0,
            )
            job_phases[phase] = rec
            return PhaseTiming(**vars(rec))

    def start(
        self,
        job_id: str,
        phase: str,
        *,
        files_done: int = 0,
        files_total: int = 0,
        reason: str | None = None,
    ) -> PhaseTiming:
        now = float(self._clock())
        with self._lock:
            job_phases = self._phases.setdefault(job_id, {})
            rec = job_phases.get(phase)
            if rec is None:
                rec = PhaseTiming(
                    job_id=job_id,
                    phase=phase,
                    status="running",
                    queued_at=now,
                    started_at=now,
                    files_done=max(0, files_done),
                    files_total=max(0, files_total),
                    reason=reason,
                )
                job_phases[phase] = rec
            else:
                if rec.started_at is None:
                    rec.started_at = now
                rec.status = "running"
                rec.finished_at = None
                rec.duration_ms = None
                rec.files_done = max(0, files_done)
                if files_total:
                    rec.files_total = max(0, files_total)
                if reason is not None:
                    rec.reason = reason
            return PhaseTiming(**vars(rec))

    def finish(
        self,
        job_id: str,
        phase: str,
        status: PhaseStatus,
        *,
        files_done: int | None = None,
        files_total: int | None = None,
        cache_hits: int | None = None,
        reason: str | None = None,
    ) -> PhaseTiming:
        now = float(self._clock())
        with self._lock:
            job_phases = self._phases.setdefault(job_id, {})
            rec = job_phases.get(phase)
            if rec is None:
                started_at = now if status == "done" else None
                rec = PhaseTiming(
                    job_id=job_id,
                    phase=phase,
                    status=status,
                    queued_at=now,
                    started_at=started_at,
                    finished_at=now,
                    duration_ms=0.0 if started_at is not None else None,
                    reason=reason,
                    files_done=max(0, files_done or 0),
                    files_total=max(0, files_total or 0),
                    cache_hits=max(0, cache_hits or 0),
                )
                job_phases[phase] = rec
            else:
                rec.status = status
                rec.finished_at = now
                if rec.started_at is not None:
                    rec.duration_ms = round(max(0.0, (now - rec.started_at) * 1000.0), 3)
                else:
                    rec.duration_ms = None
                if files_done is not None:
                    rec.files_done = max(0, files_done)
                if files_total is not None:
                    rec.files_total = max(0, files_total)
                if cache_hits is not None:
                    rec.cache_hits = max(0, cache_hits)
                if reason is not None:
                    rec.reason = reason
            return PhaseTiming(**vars(rec))

    def finish_running_phases(
        self,
        job_id: str,
        status: PhaseStatus,
        *,
        except_phase: str | None = None,
        reason: str | None = None,
    ) -> None:
        now = float(self._clock())
        with self._lock:
            job_phases = self._phases.get(job_id)
            if not job_phases:
                return
            for phase_name, rec in job_phases.items():
                if except_phase is not None and phase_name == except_phase:
                    continue
                if rec.status in ("queued", "running"):
                    rec.status = status
                    rec.finished_at = now
                    if rec.started_at is not None:
                        rec.duration_ms = round(max(0.0, (now - rec.started_at) * 1000.0), 3)
                    if reason is not None and rec.reason is None:
                        rec.reason = reason

    def snapshot(self, job_id: str) -> dict[str, dict[str, Any]]:
        with self._lock:
            job_phases = self._phases.get(job_id) or {}
            return {phase: rec.to_dict() for phase, rec in job_phases.items()}

    def forget(self, job_id: str) -> None:
        with self._lock:
            self._phases.pop(job_id, None)


# --- file-row-digests & derived-writeback (clean-room) ---------------------------------------

@dataclass(frozen=True)
class FileRowDigest:
    """Băm hàng nút/cạnh/tham chiếu và trường FTS theo từng tệp để bỏ qua ghi thừa khi không đổi."""

    rel_path: str
    nodes_digest: str
    edges_digest: str
    refs_digest: str
    fts_digest: str
    combined_digest: str


def _sha256_json(payload: object) -> str:
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def _ref_digest_name(edge_type: str, raw_name: str | None) -> str:
    """Chuẩn hoá tên đích của tham chiếu để phát hiện thêm/đổi lời gọi trên cùng dòng."""
    if edge_type == "IMPORTS" or not raw_name:
        return ""
    tail = raw_name.strip().removesuffix("()")
    if "::" in tail:
        tail = tail.rsplit("::", 1)[-1]
    if "." in tail:
        tail = tail.rsplit(".", 1)[-1]
    return tail.removesuffix("()")


def compute_file_row_digest(
    rel_path: str,
    nodes: Iterable[Node],
    edges: Iterable[Edge] = (),
    refs: Iterable[UnresolvedRef] = (),
) -> FileRowDigest:
    node_rows = sorted(
        (
            n.id,
            n.kind.value,
            n.label,
            n.qualified_name,
            n.line_start,
            n.line_end,
            int(n.is_test),
            n.signature or "",
            n.doc or "",
        )
        for n in nodes
    )
    fts_rows = sorted(
        (
            n.id,
            n.label[:255],
            n.qualified_name[:1024],
            (n.signature or "")[:2000],
            n.doc or "",
        )
        for n in nodes
        if n.kind != NodeKind.REPOSITORY
    )
    edge_rows = sorted(
        (e.source, e.target, e.type.value, e.subtype or "", e.line, e.col)
        for e in edges
    )
    ref_rows = sorted(
        (r.source, r.type.value, r.line, r.col, _ref_digest_name(r.type.value, r.name))
        for r in refs
    )
    n_dig = _sha256_json(node_rows)
    e_dig = _sha256_json(edge_rows)
    r_dig = _sha256_json(ref_rows)
    f_dig = _sha256_json(fts_rows)
    combined = _sha256_json((n_dig, e_dig, r_dig))
    return FileRowDigest(
        rel_path=rel_path,
        nodes_digest=n_dig,
        edges_digest=e_dig,
        refs_digest=r_dig,
        fts_digest=f_dig,
        combined_digest=combined,
    )


def snapshot_db_row_digests(conn: sqlite3.Connection, rel_paths: Iterable[str]) -> dict[str, FileRowDigest]:
    """Đọc hàng nút/cạnh/tham chiếu hiện tại trong SQLite cho `rel_paths` để so `file-row-digests`."""
    paths = sorted(set(rel_paths))
    out: dict[str, FileRowDigest] = {}
    for rel in paths:
        node_rows = sorted(
            (
                str(r[0]),
                str(r[1]),
                str(r[2]),
                str(r[3]),
                r[4],
                r[5],
                int(r[6]),
                str(r[7] or ""),
                str(r[8] or ""),
            )
            for r in conn.execute(
                "SELECT n.id_nut, n.loai_nut, n.nhan, n.ten_day_du, n.dong_bat_dau, n.dong_ket_thuc,"
                " n.la_kiem_thu, n.chu_ky, n.tai_lieu"
                " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
                " WHERE t.duong_dan_tuong_doi = ?",
                (rel,),
            )
        )
        fts_rows = sorted(
            (
                row[0],
                row[2][:255],
                row[3][:1024],
                row[7][:2000],
                row[8],
            )
            for row in node_rows
            if row[1] != NodeKind.REPOSITORY.value
        )
        edge_rows = sorted(
            (str(r[0]), str(r[1]), str(r[2]), str(r[3] or ""), r[4], r[5])
            for r in conn.execute(
                "SELECT ns.id_nut, nd.id_nut, c.loai_canh, c.loai_con, c.dong_bang_chung, c.cot_bang_chung"
                " FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                " JOIN tep t ON t.ma_tep = ns.ma_tep"
                " WHERE t.duong_dan_tuong_doi = ? AND c.nguon_goc = 'ast'",
                (rel,),
            )
        )
        unresolved_sites = [
            (str(r[0]), str(r[1]), r[2], r[3], _ref_digest_name(str(r[1]), str(r[4] or "")))
            for r in conn.execute(
                "SELECT n.id_nut, tc.loai_tham_chieu, tc.dong, tc.cot, tc.ten_tham_chieu"
                " FROM tham_chieu_chua_phan_giai tc"
                " JOIN nut n ON n.ma_nut = tc.ma_nut_nguon"
                " JOIN tep t ON t.ma_tep = n.ma_tep"
                " WHERE t.duong_dan_tuong_doi = ?",
                (rel,),
            )
        ]
        resolved_sites = [
            (str(r[0]), str(r[1]), r[2], r[3], _ref_digest_name(str(r[1]), str(r[4] or "")))
            for r in conn.execute(
                "SELECT ns.id_nut, c.loai_canh, c.dong_bang_chung, c.cot_bang_chung, nd.nhan"
                " FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                " JOIN tep t ON t.ma_tep = ns.ma_tep"
                " WHERE t.duong_dan_tuong_doi = ? AND c.nguon_goc = 'resolver'"
                " AND c.loai_canh IN ('CALLS', 'IMPORTS', 'INHERITS', 'IMPLEMENTS', 'REFERENCES', 'USES_TYPE')",
                (rel,),
            )
        ]
        ref_rows = sorted([*unresolved_sites, *resolved_sites])
        n_dig = _sha256_json(node_rows)
        e_dig = _sha256_json(edge_rows)
        r_dig = _sha256_json(ref_rows)
        f_dig = _sha256_json(fts_rows)
        out[rel] = FileRowDigest(
            rel_path=rel,
            nodes_digest=n_dig,
            edges_digest=e_dig,
            refs_digest=r_dig,
            fts_digest=f_dig,
            combined_digest=_sha256_json((n_dig, e_dig, r_dig)),
        )
    return out


def snapshot_fts_fields_for_file(conn: sqlite3.Connection, rel_path: str) -> dict[str, tuple[str, str, str | None, str | None]]:
    """Chụp các trường FTS hiện tại theo `id_nut` cho một tệp để tránh ghi lại `nut_fts` không đổi."""
    return {
        str(r[0]): (str(r[1]), str(r[2]), r[3], r[4])
        for r in conn.execute(
            "SELECT n.id_nut, n.nhan, n.ten_day_du, n.chu_ky, n.tai_lieu"
            " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE t.duong_dan_tuong_doi = ? AND n.loai_nut <> 'repository'",
            (rel_path,),
        )
    }


def apply_selective_fts_writeback(
    conn: sqlite3.Connection,
    before_fields: dict[str, tuple[str, str, str | None, str | None]],
    nodes: Iterable[Node],
    node_pks: dict[str, int],
) -> dict[str, int]:
    """`derived-writeback`: chỉ rebuild `nut_fts` trên các dòng nút mới hoặc thật sự đổi nội dung FTS."""
    updated = 0
    skipped = 0
    for n in nodes:
        if n.kind == NodeKind.REPOSITORY:
            continue
        pk = node_pks.get(n.id)
        if pk is None:
            continue
        sig = (n.signature or None) and n.signature[:2000]
        new_tuple = (n.label[:255] or "?", n.qualified_name[:1024] or "?", sig, n.doc)
        if before_fields.get(n.id) == new_tuple:
            skipped += 1
            continue
        conn.execute("DELETE FROM nut_fts WHERE rowid = ?", (pk,))
        conn.execute(
            "INSERT INTO nut_fts (rowid, nhan, ten_day_du, chu_ky, tai_lieu, tu_khoa) VALUES (?, ?, ?, ?, ?, ?)",
            (
                pk,
                n.label[:255],
                n.qualified_name[:1024],
                sig,
                n.doc,
                search_keywords(n.label[:255], n.qualified_name[:1024]),
            ),
        )
        updated += 1
    return {"updated": updated, "skipped_unchanged": skipped}


def replace_file_selective_fts(
    store,
    run_id: int,
    rec,
    nodes: list[Node],
    edges: list[Edge],
    refs: list[UnresolvedRef],
    bindings: dict[str, dict[str, str]],
    errors: list[tuple[str, str]],
) -> dict[str, int]:
    """Cập nhật tệp tại chỗ kèm `derived-writeback`: chỉ rebuild `nut_fts` cho hàng nút bị chạm/đổi."""
    from nexgraph_engine.core.ids import is_valid_sha256

    if not is_valid_sha256(rec.sha256):
        raise ValueError(f"Mã băm sha256 không hợp lệ cho tệp {rec.rel_path!r}")
    c = store.conn
    before_fts = snapshot_fts_fields_for_file(c, rec.rel_path)
    c.execute(
        "UPDATE tep SET ngon_ngu = ?, kich_thuoc = ?, mtime = ?, ma_bam = ?, la_kiem_thu = ?, ma_lan = ?"
        " WHERE duong_dan_tuong_doi = ?",
        (rec.language, rec.size, rec.mtime, rec.sha256, int(rec.is_test), run_id, rec.rel_path),
    )
    file_pk = store._file(rec.rel_path)
    old = store.node_ids_of_file(rec.rel_path)
    old_pks = list(old.values())
    for start in range(0, len(old_pks), 400):
        chunk = old_pks[start:start + 400]
        marks = ",".join("?" * len(chunk))
        c.execute(f"DELETE FROM canh WHERE ma_nut_nguon IN ({marks})", chunk)
        c.execute(f"DELETE FROM tham_chieu_chua_phan_giai WHERE ma_nut_nguon IN ({marks})", chunk)
        c.execute(f"DELETE FROM kieu_bien WHERE ma_nut IN ({marks})", chunk)
    c.execute("DELETE FROM loi_phan_tich WHERE ma_tep = ?", (file_pk,))

    new_ids = {n.id for n in nodes}
    gone = [pk for nid, pk in old.items() if nid not in new_ids]
    for start in range(0, len(gone), 400):
        chunk = gone[start:start + 400]
        c.execute(f"DELETE FROM nut WHERE ma_nut IN ({','.join('?' * len(chunk))})", chunk)
    for nid in old:
        if nid not in new_ids:
            store._node_pk.pop(nid, None)

    retained_pks: dict[str, int] = {}
    new_nodes: list[Node] = []
    for n in nodes:
        pk = old.get(n.id)
        if pk is None:
            new_nodes.append(n)
            continue
        v = store._node_values(n)
        c.execute(
            "UPDATE nut SET loai_nut = ?, nhan = ?, ten_day_du = ?, dong_bat_dau = ?, dong_ket_thuc = ?,"
            " la_kiem_thu = ?, nguon_goc = ?, chu_ky = ?, tai_lieu = ?, ma_tep = ?, id_graphify = ?"
            " WHERE ma_nut = ?",
            (*v[1:], pk),
        )
        retained_pks[n.id] = pk

    if new_nodes:
        store.add_nodes(new_nodes)

    fts_stats = apply_selective_fts_writeback(
        c,
        before_fts,
        [n for n in nodes if n.id in retained_pks],
        retained_pks,
    )
    fts_stats["updated"] += sum(1 for n in new_nodes if n.kind != NodeKind.REPOSITORY)
    store.add_edges(edges)
    store.add_unresolved(refs)
    store.add_bindings(bindings)
    for kind, detail in errors:
        store.add_file_error(rec.rel_path, kind, detail)
    return fts_stats


# --- subgraph-extract (1-hop barrel), __init__.py Python & Go package -------------------------

def _is_barrel_file(conn: sqlite3.Connection, rel_path: str, root: Path | None = None) -> bool:
    base = posixpath.basename(rel_path)
    if base in BARREL_BASENAMES:
        return True
    row = conn.execute(
        "SELECT 1 FROM canh c JOIN nut n ON n.ma_nut = c.ma_nut_nguon JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.duong_dan_tuong_doi = ? AND c.loai_canh = 'IMPORTS' AND c.loai_con IN ('export', 'part')"
        " LIMIT 1",
        (rel_path,),
    ).fetchone()
    if row is not None:
        return True
    if root is not None:
        path = root / rel_path
        try:
            if path.is_file() and not path.is_symlink() and path.stat().st_size <= 256 * 1024:
                text = path.read_text(encoding="utf-8", errors="replace")
                if _REEXPORT_SRC_RE.search(text):
                    return True
        except OSError:
            pass
    return False


def expand_1hop_barrel_dependents(
    conn: sqlite3.Connection,
    changed_files: Iterable[str],
    disk_files: Iterable[str],
    *,
    root: Path | None = None,
) -> set[str]:
    """`subgraph-extract` 1-hop: khi tệp barrel/re-export đổi, kéo các importer & target 1-hop."""
    changed = {p for p in changed_files if p}
    disk_set = set(disk_files)
    barrels = [p for p in changed if _is_barrel_file(conn, p, root=root)]
    if not barrels:
        return set()
    out: set[str] = set()
    for start in range(0, len(barrels), 400):
        chunk = barrels[start:start + 400]
        marks = ",".join("?" for _ in chunk)
        # 1-hop incoming importers of the barrel
        for r in conn.execute(
            "SELECT DISTINCT ts.duong_dan_tuong_doi FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " JOIN tep ts ON ts.ma_tep = ns.ma_tep"
            " JOIN tep td ON td.ma_tep = nd.ma_tep"
            f" WHERE c.loai_canh = 'IMPORTS' AND td.duong_dan_tuong_doi IN ({marks})",
            chunk,
        ):
            out.add(str(r[0]))
        # 1-hop outgoing targets of the barrel (including re-exports & part targets)
        for r in conn.execute(
            "SELECT DISTINCT td.duong_dan_tuong_doi FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " JOIN tep ts ON ts.ma_tep = ns.ma_tep"
            " JOIN tep td ON td.ma_tep = nd.ma_tep"
            " WHERE c.loai_canh = 'IMPORTS'"
            f" AND ts.duong_dan_tuong_doi IN ({marks})",
            chunk,
        ):
            out.add(str(r[0]))
    return (out & disk_set) - changed


def python_init_importer_dependents(
    conn: sqlite3.Connection,
    root: Path,
    changed_files: Iterable[str],
    disk_files: Iterable[str],
) -> set[str]:
    """Graphify #6119: khi `__init__.py` Python đổi export, làm mới các tệp Python import package đó."""
    changed = {p for p in changed_files if p}
    disk_set = set(disk_files)
    inits = [p for p in changed if p == "__init__.py" or p.endswith("/__init__.py")]
    if not inits:
        return set()

    pkg_patterns: list[re.Pattern[str]] = []
    pkg_prefixes: list[str] = []
    for init_rel in inits:
        pkg_dir = init_rel[:-len("/__init__.py")] if "/" in init_rel else ""
        if not pkg_dir:
            continue
        pkg_prefixes.append(pkg_dir + "/")
        dotted = pkg_dir.replace("/", ".")
        pkg_leaf = pkg_dir.rsplit("/", 1)[-1]
        candidates = {dotted, pkg_leaf}
        if "." in dotted:
            # hỗ trợ `src/mypkg/__init__.py` được import dưới dạng `mypkg`
            parts = dotted.split(".")
            for i in range(1, len(parts)):
                candidates.add(".".join(parts[i:]))
        escaped = "|".join(re.escape(c) for c in sorted(candidates, key=len, reverse=True))
        pkg_patterns.append(re.compile(rf"(?m)^\s*(?:from\s+\.*(?:{escaped})(?:\.|\s+import)|import\s+(?:{escaped})\b)"))

    out: set[str] = set()
    # 1) Importers already linked via IMPORTS edge to `__init__.py` or sibling modules in package
    for start in range(0, len(inits), 400):
        chunk = inits[start:start + 400]
        marks = ",".join("?" for _ in chunk)
        for r in conn.execute(
            "SELECT DISTINCT ts.duong_dan_tuong_doi FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " JOIN tep ts ON ts.ma_tep = ns.ma_tep"
            " JOIN tep td ON td.ma_tep = nd.ma_tep"
            f" WHERE c.loai_canh = 'IMPORTS' AND td.duong_dan_tuong_doi IN ({marks})",
            chunk,
        ):
            out.add(str(r[0]))

    # 2) Any indexed Python file importing the package name (or sibling `from . import ...`) in source
    rel_import_re = re.compile(r"(?m)^\s*from\s+\.\s+import\b")
    if pkg_patterns or pkg_prefixes:
        for rel in sorted(disk_set - changed - out):
            if not rel.endswith((".py", ".pyi")):
                continue
            path = root / rel
            try:
                if not path.is_file() or path.is_symlink() or path.stat().st_size > 512 * 1024:
                    continue
                text = path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            if any(pat.search(text) for pat in pkg_patterns) or (
                any(rel.startswith(prefix) and "/" not in rel[len(prefix):] for prefix in pkg_prefixes)
                and rel_import_re.search(text)
            ):
                out.add(rel)
    return (out & disk_set) - changed


def _go_package_name(path: Path) -> str | None:
    try:
        if not path.is_file() or path.is_symlink():
            return None
        with path.open("rb") as fh:
            head = fh.read(16 * 1024).decode("utf-8", errors="replace")
    except OSError:
        return None
    stripped = _GO_COMMENT_BLOCK_RE.sub("", head)
    stripped = _GO_LINE_COMMENT_RE.sub("", stripped)
    m = _GO_PACKAGE_RE.search(stripped)
    return m.group(1) if m else None


def go_same_package_dependents(
    root: Path,
    changed_files: Iterable[str],
    disk_files: Iterable[str],
) -> set[str]:
    """Graphify #6123: khi tệp `.go` đổi khai báo, trích xuất lại các tệp `.go` cùng package trong thư mục."""
    changed = {p for p in changed_files if p}
    disk_set = set(disk_files)
    go_changed = [p for p in changed if p.endswith(".go")]
    if not go_changed:
        return set()

    by_dir: dict[str, list[str]] = {}
    for rel in disk_set:
        if rel.endswith(".go") and rel not in changed:
            d = posixpath.dirname(rel)
            by_dir.setdefault(d, []).append(rel)

    out: set[str] = set()
    for rel in go_changed:
        d = posixpath.dirname(rel)
        siblings = by_dir.get(d)
        if not siblings:
            continue
        pkg = _go_package_name(root / rel)
        for sib in siblings:
            if pkg is None:
                # Tệp đã bị xoá: kéo mọi tệp `.go` còn lại trong cùng thư mục để nối lại.
                out.add(sib)
            else:
                sib_pkg = _go_package_name(root / sib)
                if sib_pkg == pkg:
                    out.add(sib)
    return out
