"""Điều phối `POST /refresh` và Two-tier Watch Mode (W1.3 — 100% clean-room).

Hai tầng cập nhật cho Watch Mode:
- Pha 1 (Cục bộ — chạy ngay < 0,5 s): phân tích AST tệp đổi + imports + calls + FTS5 + `unresolved_refs`
  + `TESTED_BY`, phân loại `COSMETIC` vs `STRUCTURAL`.
- Pha 2 (Toàn cục — gom hẹn giờ 30 s hoặc khi rảnh): chạy `detect_communities` và `rebuild_flows` cho
  các thay đổi `STRUCTURAL`, tự huỷ sạch khi đổi dự án, gỡ dự án, lập chỉ mục đầy đủ hoặc đóng ứng dụng.
"""
from __future__ import annotations

import logging
import sqlite3
import threading
import time
from collections.abc import Callable
from contextlib import closing, suppress
from pathlib import Path
from typing import Any

from nexgraph_engine.core.schema.db import ensure_safe_nexgraph_path, open_graph_db
from nexgraph_engine.core.tasks import TaskCancelled
from nexgraph_engine.indexing.index.events import EventBus
from nexgraph_engine.indexing.index.extra_sources import is_source_path
from nexgraph_engine.indexing.sources import sources_root
from nexgraph_engine.pipeline.incremental import PhaseClockTracker, PhaseStatus
from nexgraph_engine.pipeline.job_manager import JobManager, UnknownProject
from nexgraph_engine.pipeline.legacy_refresh import refresh_project
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.projects import ProjectRegistry
from nexgraph_engine.storage.store.publication import GraphWriteBusy, graph_writer, is_busy_error

DEFAULT_LOCAL_DEBOUNCE_SECONDS = 0.25
MAX_LOCAL_DEBOUNCE_SECONDS = 1.5
DEFAULT_GLOBAL_DEBOUNCE_SECONDS = 30.0
DEFAULT_MAX_GLOBAL_DELAY_SECONDS = 60.0
logger = logging.getLogger(__name__)


def _candidate_touched_files(store: GraphStore, root: Path) -> list[str]:
    """Lọc nhanh các tệp đã lập chỉ mục bị xoá hoặc đổi `(size, mtime)` trên đĩa (không băm lại)."""
    touched: list[str] = []
    for rel, rec in store.file_records().items():
        if "://" in rel or rel == "<external>" or is_source_path(rel):
            continue
        path = root / rel
        try:
            st = path.stat()
        except OSError:
            touched.append(rel)
            continue
        if st.st_size != rec.size or int(st.st_mtime) != rec.mtime:
            touched.append(rel)
    return sorted(touched)


def _snapshot_node_signatures(conn: sqlite3.Connection, rel_paths: list[str]) -> dict[str, tuple[str, str | None, int | None, int | None]]:
    """Chụp `(loai_nut, chu_ky, dong_bat_dau, dong_ket_thuc)` cho các nút phi-tệp thuộc `rel_paths`."""
    if not rel_paths:
        return {}
    out: dict[str, tuple[str, str | None, int | None, int | None]] = {}
    for start in range(0, len(rel_paths), 400):
        chunk = rel_paths[start:start + 400]
        marks = ",".join("?" for _ in chunk)
        for r in conn.execute(
            "SELECT n.id_nut, n.loai_nut, n.chu_ky, n.dong_bat_dau, n.dong_ket_thuc"
            " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            f" WHERE t.duong_dan_tuong_doi IN ({marks}) AND n.loai_nut != 'file'",
            chunk,
        ):
            out[str(r[0])] = (str(r[1]), r[2], r[3], r[4])
    return out


def _capture_structural_snapshots(conn: sqlite3.Connection, rel_paths: list[str]) -> dict[str, Any] | None:
    if not rel_paths:
        return None
    try:
        from nexgraph_engine.analysis.changes.structural_delta import capture_file_snapshots
    except ImportError:
        return None
    try:
        return capture_file_snapshots(conn, rel_paths)
    except Exception:
        logger.debug("Bỏ qua chụp StructuralDelta trước refresh", exc_info=True)
        return None


def _reconcile_and_diff_after_refresh(
    conn: sqlite3.Connection,
    touched: list[str],
    before_nodes: dict[str, tuple[str, str | None, int | None, int | None]],
    before_snaps: dict[str, Any] | None,
) -> dict[str, Any] | None:
    """Chạy `reconcile_memory_on_refresh` (W2.1) và tính `StructuralDelta` (W2.2) ngay trong khoá `graph_writer`."""
    if not touched:
        return None
    after_nodes = _snapshot_node_signatures(conn, touched)
    deleted_ids = sorted(set(before_nodes) - set(after_nodes))
    changed_ids = sorted(
        nid for nid in (set(before_nodes) & set(after_nodes)) if before_nodes[nid] != after_nodes[nid]
    )
    if changed_ids or deleted_ids:
        with suppress(ImportError):
            from nexgraph_engine.analysis.memory import reconcile_memory_on_refresh

            try:
                reconcile_memory_on_refresh(conn, changed_ids, deleted_ids)
                conn.commit()
            except Exception:
                logger.warning("reconcile_memory_on_refresh lỗi sau refresh", exc_info=True)
    if before_snaps is None:
        return None
    try:
        from nexgraph_engine.analysis.changes.structural_delta import capture_file_snapshots, diff_snapshots

        after_snaps = capture_file_snapshots(conn, touched)
        return diff_snapshots(before_snaps, after_snaps, touched, after_conn=conn).to_dict()
    except ImportError:
        return None
    except Exception:
        logger.debug("Tính StructuralDelta sau refresh thất bại", exc_info=True)
        return None


class NotIndexed(Exception):
    pass


class ProjectLocks:
    """Một khoá cho mỗi project: lập chỉ mục và refresh không bao giờ cùng ghi vào một graph.db."""

    def __init__(self) -> None:
        self._guard = threading.Lock()
        self._locks: dict[str, threading.Lock] = {}

    def get(self, project_id: str) -> threading.Lock:
        with self._guard:
            return self._locks.setdefault(project_id, threading.Lock())


class RefreshService:
    def __init__(
        self,
        registry: ProjectRegistry,
        bus: EventBus,
        jobs: JobManager,
        locks: ProjectLocks,
        *,
        local_debounce_seconds: float = DEFAULT_LOCAL_DEBOUNCE_SECONDS,
        global_debounce_seconds: float = DEFAULT_GLOBAL_DEBOUNCE_SECONDS,
        max_global_delay_seconds: float | None = None,
    ) -> None:
        self._registry, self._bus, self._jobs, self._locks = registry, bus, jobs, locks
        # Móc sau refresh tăng dần: graph chung phải nối lại cạnh liên repo khi nội dung dự án đổi (GFY-04).
        self.on_refresh_done: list[Callable[[str], None]] = []
        self.local_debounce_seconds = max(0.0, local_debounce_seconds)
        self.global_debounce_seconds = max(0.0, global_debounce_seconds)
        self.max_global_delay_seconds = (
            max(self.global_debounce_seconds, float(max_global_delay_seconds))
            if max_global_delay_seconds is not None
            else max(self.global_debounce_seconds * 2.0, DEFAULT_MAX_GLOBAL_DELAY_SECONDS)
            if self.global_debounce_seconds > 0.0
            else 0.0
        )

        self._watch_lock = threading.Lock()
        self._watch_cv = threading.Condition(self._watch_lock)
        self._local_timers: dict[str, threading.Timer] = {}
        self._global_timers: dict[str, threading.Timer] = {}
        self._global_first_scheduled_at: dict[str, float] = {}
        self._global_cancels: dict[str, threading.Event] = {}
        self._last_event_at: dict[str, float] = {}
        self._burst_count: dict[str, int] = {}
        self._active_local: dict[str, int] = {}
        self._running_local = 0
        self._active_global: dict[str, int] = {}
        self._running_global = 0
        self._closed = False
        self._last_structural_delta: dict[str, dict[str, Any]] = {}
        self._phase_clock = PhaseClockTracker()
        self._phase_seq: dict[str, int] = {}
        self._last_phase_key: dict[str, str] = {}
        self._max_observed_local_delay_s: float = 0.0
        self._max_observed_global_delay_s: float = 0.0
        self._jobs.on_index_done.append(lambda pid: self.cancel_watch(pid, wait=False))

    def last_run_phases(self, project_id: str) -> dict[str, dict[str, Any]]:
        """Trả đồng hồ pha đơn điệu gần nhất (`local`, `global`) cho `project_id`."""
        with self._watch_cv:
            key = self._last_phase_key.get(project_id)
        return self._phase_clock.snapshot(key) if key else {}

    def timing_metrics(self) -> dict[str, float]:
        with self._watch_cv:
            return {
                "max_observed_local_delay_s": round(self._max_observed_local_delay_s, 4),
                "max_observed_global_delay_s": round(self._max_observed_global_delay_s, 4),
                "max_global_delay_cap_s": round(self.max_global_delay_seconds, 4),
            }

    def _phase_key(self, project_id: str, *, new_cycle: bool = False) -> str:
        old_key: str | None = None
        with self._watch_cv:
            seq = self._phase_seq.get(project_id, 0)
            if new_cycle or seq == 0:
                if seq > 0:
                    old_key = self._last_phase_key.get(project_id)
                seq += 1
                self._phase_seq[project_id] = seq
            key = f"refresh:{project_id}:{seq}"
            self._last_phase_key[project_id] = key
        if old_key is not None and old_key != key:
            self._phase_clock.forget(old_key)
        return key

    def last_structural_delta(self, project_id: str) -> dict[str, Any] | None:
        """Trả `StructuralDelta` gần nhất của `project_id` sau một lượt refresh có thay đổi."""
        return self._last_structural_delta.get(project_id)

    @staticmethod
    def _skipped(reason: str) -> dict:
        return {"status": "skipped", "reason": reason, "added": 0, "changed": 0, "removed": 0, "seconds": 0.0}

    def recluster(self, project_id: str) -> int:
        """Gom cụm lại trên đồ thị hiện có (mặc định Leiden qua `graspologic-native`, fallback Louvain)."""
        from nexgraph_engine.pipeline.clustering import detect_communities
        from nexgraph_engine.pipeline.job_manager import IndexAlreadyRunning
        if self._registry.get(project_id) is None:
            raise UnknownProject(project_id)
        lock = self._locks.get(project_id)
        if self._jobs.is_active(project_id) or not lock.acquire(blocking=False):
            raise IndexAlreadyRunning(project_id)
        try:
            info = self._registry.get(project_id)
            if info is None:
                raise UnknownProject(project_id)
            with graph_writer(info.graph_db) as db, closing(open_graph_db(db)) as conn:
                store = GraphStore(conn)
                if not store.has_published_graph():
                    raise NotIndexed(project_id)
                count = detect_communities(store)
        except GraphWriteBusy as exc:
            raise IndexAlreadyRunning(project_id) from exc
        finally:
            lock.release()
        self._mark_pages_dirty_and_notify(info, project_id)
        self._bus.publish({"type": "graph_updated", "project_id": project_id})
        return count

    def _mark_pages_dirty_and_notify(self, info, project_id: str) -> None:
        from nexgraph_engine.pipeline.refresh import mark_graph_html_stale, mark_graph_json_stale

        storage_dir = info.graph_db.parent if info.storage == "app_dir" else None
        try:
            out = Path(storage_dir).resolve() if storage_dir is not None else ensure_safe_nexgraph_path(info.path)
            if out.is_dir():
                with suppress(OSError):
                    mark_graph_html_stale(out)
                if (out / "graph.json").is_file():
                    with suppress(OSError):
                        mark_graph_json_stale(out)
        except Exception:
            logger.debug("Không đánh dấu trang cũ sau recluster/Phase 2 cho %s", project_id, exc_info=True)
        for callback in list(self.on_refresh_done):
            try:
                callback(project_id)
            except Exception:
                logger.warning("Hook on_refresh_done lỗi cho dự án %s", project_id, exc_info=True)

    def refresh(self, project_id: str, *, two_tier: bool = False) -> dict:
        """Cập nhật tăng dần cho `project_id`.

        Khi `two_tier=True`: chạy Pha 1 cục bộ ngay (bỏ qua tính lại cộng đồng/luồng toàn cục) và
        hẹn Pha 2 toàn cục sau `global_debounce_seconds` nếu có thay đổi `STRUCTURAL`.
        """
        if self._registry.get(project_id) is None:
            raise UnknownProject(project_id)
        if self._jobs.is_active(project_id):
            return self._skipped("index_running")
        lock = self._locks.get(project_id)
        if not lock.acquire(blocking=False):
            return self._skipped("refresh_running")
        try:
            return self.refresh_now(project_id, run_global=not two_tier, schedule_global=two_tier)
        finally:
            lock.release()

    def _run_store_refresh(
        self,
        info,
        project_id: str,
        phase_key: str,
        *,
        run_global: bool,
        cancel: threading.Event | None,
    ) -> tuple[Any, dict[str, Any] | None, dict[str, Any] | None]:
        with graph_writer(info.graph_db) as live_path, closing(open_graph_db(live_path)) as conn:
            store = GraphStore(conn)
            if not store.has_published_graph():
                self._phase_clock.finish(phase_key, "local", "skipped", reason="not_indexed")
                return None, None, self._skipped("not_indexed")
            store.abort_stale_runs()
            from nexgraph_engine.pipeline.refresh import refresh_action, refresh_pipeline

            storage_dir = info.graph_db.parent if info.storage == "app_dir" else None
            action = refresh_action(store, info.path, out_dir=storage_dir)
            if action == "pipeline_mismatch":
                self._phase_clock.finish(phase_key, "local", "skipped", reason="pipeline_mismatch")
                return None, None, self._skipped("pipeline_mismatch")
            before_files = set(store.file_records())
            touched_candidates = _candidate_touched_files(store, info.path)
            before_nodes = _snapshot_node_signatures(conn, touched_candidates)
            before_snaps = _capture_structural_snapshots(conn, touched_candidates)
            if action == "graphify":
                result = (
                    refresh_pipeline(store, info.path, out_dir=storage_dir, cancel=cancel)
                    if run_global
                    else refresh_pipeline(store, info.path, out_dir=storage_dir, run_global=False, cancel=cancel)
                )
            else:
                tdir = self._registry.app_data_dir / "transcripts" / project_id
                sdir = sources_root(self._registry.app_data_dir, project_id)
                result = (
                    refresh_project(store, info.path, transcript_dir=tdir, sources_dir=sdir, cancel=cancel)
                    if run_global
                    else refresh_project(store, info.path, transcript_dir=tdir, sources_dir=sdir, run_global=False, cancel=cancel)
                )
            newly_added = sorted(
                rel for rel in (set(store.file_records()) - before_files)
                if "://" not in rel and rel != "<external>" and not is_source_path(rel)
            )
            delta_touched = sorted(set(touched_candidates) | set(newly_added))
            if newly_added and before_snaps is None:
                before_snaps = {}
            structural_delta = (
                _reconcile_and_diff_after_refresh(conn, delta_touched, before_nodes, before_snaps)
                if (result.added or result.changed or result.removed)
                else None
            )
            return result, structural_delta, None

    def refresh_now(
        self,
        project_id: str,
        *,
        run_global: bool = True,
        schedule_global: bool = False,
        cancel: threading.Event | None = None,
    ) -> dict:
        """Refresh khi người gọi đã giữ khoá dự án (task của `JobManager.start_task` gắn với dự án này).

        Ghi thẳng vào CSDL thật trong MỘT giao dịch (REV-10): lỗi/kill giữa chừng thì SQLite rollback
        journal/WAL nên đồ thị đã công bố còn nguyên, mà không phải chép cả CSDL sang bản staging hai lần
        (refresh 1 tệp trên graph 295 MB từng vượt 2 s chỉ vì copy).
        """
        info = self._registry.get(project_id)
        if info is None:
            raise UnknownProject(project_id)
        phase_key = self._phase_key(project_id, new_cycle=True)
        self._phase_clock.start(phase_key, "local")
        structural_delta: dict[str, Any] | None = None
        try:
            result, structural_delta, skip_payload = self._run_store_refresh(
                info, project_id, phase_key, run_global=run_global, cancel=cancel,
            )
            if skip_payload is not None:
                return skip_payload
        except TaskCancelled:
            self._phase_clock.finish(phase_key, "local", "cancelled", reason="cancelled")
            raise
        except GraphWriteBusy:
            self._phase_clock.finish(phase_key, "local", "skipped", reason="refresh_running")
            return self._skipped("refresh_running")
        except sqlite3.OperationalError as exc:
            if is_busy_error(exc):  # tiến trình khác đang giữ khoá ghi CSDL
                self._phase_clock.finish(phase_key, "local", "skipped", reason="refresh_running")
                return self._skipped("refresh_running")
            self._phase_clock.finish(phase_key, "local", "failed", reason=f"{type(exc).__name__}: {exc}")
            raise
        except BaseException as exc:
            self._phase_clock.finish(phase_key, "local", "failed", reason=f"{type(exc).__name__}: {exc}")
            raise

        changed_total = result.added + result.changed + result.removed
        local_status: PhaseStatus = (
            "cache_hit"
            if changed_total == 0 and (result.cache_hits > 0 or result.unchanged > 0)
            else "done"
        )
        self._phase_clock.finish(
            phase_key,
            "local",
            local_status,
            files_done=changed_total,
            files_total=changed_total + result.unchanged,
            cache_hits=result.cache_hits,
            reason=result.change_kind.lower(),
        )

        global_scheduled = False
        if result.added or result.changed or result.removed:
            if structural_delta is not None:
                self._last_structural_delta[project_id] = structural_delta
            extra: dict[str, Any] = {"warnings": list(result.warnings)} if result.warnings else {}
            self._bus.publish({"type": "graph_updated", "project_id": project_id, **extra})
            delta_extra = {**extra, "structural_delta": structural_delta} if structural_delta is not None else extra
            self._bus.publish({"type": "changes_updated", "project_id": project_id, **delta_extra})
            if schedule_global and result.change_kind == "STRUCTURAL":
                global_scheduled = self._schedule_global_phase(project_id, phase_key=phase_key)
            elif run_global:
                # Pha đầy đủ đã chạy xong: huỷ mọi hẹn pha toàn cục cũ còn tồn đọng.
                self.cancel_global(project_id, wait=False)
                self._phase_clock.finish(phase_key, "global", "done" if result.change_kind == "STRUCTURAL" else "skipped",
                                         reason="inline_global" if result.change_kind == "STRUCTURAL" else "non_structural")
            for callback in self.on_refresh_done:
                callback(project_id)
        elif run_global:
            self._phase_clock.finish(phase_key, "global", "cache_hit" if local_status == "cache_hit" else "skipped",
                                     cache_hits=result.cache_hits, reason="unchanged")

        payload: dict[str, Any] = {
            "status": "ok",
            "reason": None,
            "added": result.added,
            "changed": result.changed,
            "removed": result.removed,
            "seconds": round(result.seconds, 3),
            "pipeline": result.pipeline,
            "replaced_files": result.replaced_files,
            "change_kind": result.change_kind,
            "cache_hits": result.cache_hits,
            "fts_updated": result.fts_updated,
            "fts_skipped": result.fts_skipped,
            "global_pending": global_scheduled or self.is_global_pending(project_id),
            "phases": self._phase_clock.snapshot(phase_key),
        }
        if structural_delta is not None:
            payload["structural_delta"] = structural_delta
        if result.warnings:
            # Phần phụ phải fallback: không báo "ok" im lặng khi luồng/cụm được giữ lại hoặc dựng lại.
            payload["warnings"] = list(result.warnings)
        return payload

    # --- Two-tier Watch Mode (W1.3, 100% clean-room) -----------------------------------------
    def _adaptive_local_delay(self, project_id: str) -> float:
        """Debounce thích ứng cho Pha 1: tăng nhẹ khi nhiều sự kiện lưu tệp dồn liên tiếp (< 1,5 s)."""
        now = time.monotonic()
        last = self._last_event_at.get(project_id, 0.0)
        if now - last <= max(1.0, self.local_debounce_seconds * 4):
            burst = min(self._burst_count.get(project_id, 0) + 1, 6)
        else:
            burst = 0
        self._last_event_at[project_id] = now
        self._burst_count[project_id] = burst
        if self.local_debounce_seconds <= 0.0:
            return 0.0
        return min(self.local_debounce_seconds * (1.0 + 0.5 * burst), MAX_LOCAL_DEBOUNCE_SECONDS)

    def schedule_watch_refresh(self, project_id: str) -> bool:
        """Nhận sự kiện đổi tệp từ File Watcher: debounce thích ứng rồi chạy Pha 1 (`two_tier=True`)."""
        if self._registry.get(project_id) is None:
            return False
        with self._watch_cv:
            if self._closed:
                return False
            old = self._local_timers.pop(project_id, None)
            if old is not None:
                old.cancel()
            delay = self._adaptive_local_delay(project_id)
            self._max_observed_local_delay_s = max(self._max_observed_local_delay_s, delay)
            timer = threading.Timer(delay, self._fire_local_watch, args=(project_id,))
            timer.daemon = True
            timer.name = f"watch-local-{project_id[:8]}"
            self._local_timers[project_id] = timer
            timer.start()
            return True

    def _fire_local_watch(self, project_id: str) -> None:
        with self._watch_cv:
            if self._closed:
                return
            self._local_timers.pop(project_id, None)
            self._running_local += 1
            self._active_local[project_id] = self._active_local.get(project_id, 0) + 1
        try:
            self.refresh(project_id, two_tier=True)
        except UnknownProject:
            self.cancel_watch(project_id, wait=False)
        except Exception:
            logger.warning("Pha cục bộ watch refresh thất bại (dự án %s)", project_id, exc_info=True)
        finally:
            with self._watch_cv:
                self._running_local -= 1
                remaining = self._active_local.get(project_id, 1) - 1
                if remaining > 0:
                    self._active_local[project_id] = remaining
                else:
                    self._active_local.pop(project_id, None)
                self._watch_cv.notify_all()

    def _schedule_global_phase(self, project_id: str, *, phase_key: str | None = None) -> bool:
        """Hẹn Pha 2 toàn cục (cộng đồng + luồng) sau `global_debounce_seconds`; giữ trần trì hoãn khi burst."""
        with self._watch_cv:
            if self._closed:
                return False
            now = time.monotonic()
            old = self._global_timers.pop(project_id, None)
            if old is not None:
                old.cancel()
            first_at = self._global_first_scheduled_at.setdefault(project_id, now)
            if self.max_global_delay_seconds > 0.0:
                remaining_cap = max(0.0, (first_at + self.max_global_delay_seconds) - now)
                delay = min(self.global_debounce_seconds, remaining_cap)
            else:
                delay = self.global_debounce_seconds
            self._max_observed_global_delay_s = max(
                self._max_observed_global_delay_s,
                (now - first_at) + delay,
            )
            key = phase_key or self._last_phase_key.get(project_id)
            if key:
                self._phase_clock.enqueue(key, "global")
            timer = threading.Timer(delay, self._fire_global_phase, args=(project_id,))
            timer.daemon = True
            timer.name = f"watch-global-{project_id[:8]}"
            self._global_timers[project_id] = timer
            timer.start()
            return True

    def is_global_pending(self, project_id: str) -> bool:
        with self._watch_cv:
            return project_id in self._global_timers

    def pending_global_projects(self) -> set[str]:
        with self._watch_cv:
            return set(self._global_timers)

    def flush_global(self, project_id: str, *, cancel: threading.Event | None = None) -> dict:
        """Chạy ngay Pha 2 toàn cục cho `project_id` (huỷ hẹn chờ hiện tại nếu có)."""
        with self._watch_cv:
            timer = self._global_timers.pop(project_id, None)
            if timer is not None:
                timer.cancel()
            self._global_first_scheduled_at.pop(project_id, None)
            ev = cancel or threading.Event()
            self._global_cancels[project_id] = ev
        try:
            return self._run_global_phase(project_id, cancel=ev)
        finally:
            with self._watch_cv:
                if self._global_cancels.get(project_id) is ev:
                    self._global_cancels.pop(project_id, None)

    def _fire_global_phase(self, project_id: str) -> None:
        with self._watch_cv:
            if self._closed:
                return
            self._global_timers.pop(project_id, None)
            self._global_first_scheduled_at.pop(project_id, None)
            ev = threading.Event()
            self._global_cancels[project_id] = ev
            self._running_global += 1
            self._active_global[project_id] = self._active_global.get(project_id, 0) + 1
        try:
            self._run_global_phase(project_id, cancel=ev)
        finally:
            with self._watch_cv:
                if self._global_cancels.get(project_id) is ev:
                    self._global_cancels.pop(project_id, None)
                self._running_global -= 1
                remaining = self._active_global.get(project_id, 1) - 1
                if remaining > 0:
                    self._active_global[project_id] = remaining
                else:
                    self._active_global.pop(project_id, None)
                self._watch_cv.notify_all()

    def _run_global_phase(self, project_id: str, *, cancel: threading.Event | None = None) -> dict:
        """Pha 2 toàn cục: tính lại cộng đồng (Leiden) và luồng trong 1 giao dịch SQLite có thể huỷ sạch."""
        from nexgraph_engine.pipeline.clustering import detect_communities
        from nexgraph_engine.analysis.flows.build import rebuild_flows

        phase_key = self._phase_key(project_id, new_cycle=False)
        info = self._registry.get(project_id)
        if info is None or not info.graph_db.is_file():
            self._phase_clock.finish(phase_key, "global", "skipped", reason="unknown_project")
            return {"status": "skipped", "reason": "unknown_project", "communities": 0}
        if cancel is not None and cancel.is_set():
            self._phase_clock.finish(phase_key, "global", "cancelled", reason="cancelled")
            return {"status": "cancelled", "reason": "cancelled", "communities": 0,
                    "phases": self._phase_clock.snapshot(phase_key)}
        if self._jobs.is_active(project_id):
            self._phase_clock.finish(phase_key, "global", "skipped", reason="index_running")
            return {"status": "skipped", "reason": "index_running", "communities": 0}
        lock = self._locks.get(project_id)
        if not lock.acquire(blocking=False):
            self._phase_clock.finish(phase_key, "global", "skipped", reason="refresh_running")
            return {"status": "skipped", "reason": "refresh_running", "communities": 0}
        self._phase_clock.start(phase_key, "global")
        started = time.perf_counter()
        warnings: list[str] = []
        communities = 0
        try:
            info = self._registry.get(project_id)
            if info is None or not info.graph_db.is_file():
                self._phase_clock.finish(phase_key, "global", "skipped", reason="unknown_project")
                return {"status": "skipped", "reason": "unknown_project", "communities": 0}
            with graph_writer(info.graph_db) as live_path, closing(open_graph_db(live_path)) as conn:
                store = GraphStore(conn)
                if not store.has_published_graph():
                    self._phase_clock.finish(phase_key, "global", "skipped", reason="not_indexed")
                    return {"status": "skipped", "reason": "not_indexed", "communities": 0}
                with store.atomic():
                    if cancel is not None and cancel.is_set():
                        raise TaskCancelled()
                    try:
                        store.savepoint("global_cum")
                        communities = detect_communities(store)
                        store.release("global_cum")
                    except sqlite3.Error:
                        raise
                    except Exception as exc:
                        store.rollback_to("global_cum")
                        warnings.append(f"detect_communities lỗi ({type(exc).__name__}: {exc})")
                    if cancel is not None and cancel.is_set():
                        raise TaskCancelled()
                    try:
                        store.savepoint("global_luong")
                        rebuild_flows(store, info.path)
                        store.release("global_luong")
                    except sqlite3.Error:
                        raise
                    except Exception as exc:
                        store.rollback_to("global_luong")
                        warnings.append(f"rebuild_flows lỗi ({type(exc).__name__}: {exc})")
                    if cancel is not None and cancel.is_set():
                        raise TaskCancelled()
        except TaskCancelled:
            self._phase_clock.finish(phase_key, "global", "cancelled", reason="cancelled")
            return {
                "status": "cancelled",
                "reason": "cancelled",
                "communities": 0,
                "seconds": round(time.perf_counter() - started, 3),
                "phases": self._phase_clock.snapshot(phase_key),
            }
        except GraphWriteBusy:
            self._phase_clock.finish(phase_key, "global", "skipped", reason="refresh_running")
            return {"status": "skipped", "reason": "refresh_running", "communities": 0}
        except sqlite3.OperationalError as exc:
            if is_busy_error(exc):
                self._phase_clock.finish(phase_key, "global", "skipped", reason="refresh_running")
                return {"status": "skipped", "reason": "refresh_running", "communities": 0}
            self._phase_clock.finish(phase_key, "global", "failed", reason=f"{type(exc).__name__}: {exc}")
            raise
        except BaseException as exc:
            self._phase_clock.finish(phase_key, "global", "failed", reason=f"{type(exc).__name__}: {exc}")
            raise
        finally:
            lock.release()

        self._phase_clock.finish(phase_key, "global", "done")
        if info is not None:
            self._mark_pages_dirty_and_notify(info, project_id)
        extra = {"warnings": warnings} if warnings else {}
        self._bus.publish({"type": "graph_updated", "project_id": project_id, "phase": "global", **extra})
        return {
            "status": "ok",
            "reason": None,
            "communities": communities,
            "seconds": round(time.perf_counter() - started, 3),
            "phases": self._phase_clock.snapshot(phase_key),
            **extra,
        }

    def cancel_global(self, project_id: str, *, wait: bool = False, timeout: float = 5.0) -> None:
        """Huỷ hẹn Pha 2 toàn cục của `project_id`; `wait=True` đợi lượt đang chạy đóng sạch handle CSDL."""
        with self._watch_cv:
            timer = self._global_timers.pop(project_id, None)
            if timer is not None:
                timer.cancel()
            self._global_first_scheduled_at.pop(project_id, None)
            ev = self._global_cancels.get(project_id)
            if ev is not None:
                ev.set()
            key = self._last_phase_key.get(project_id)
            if key:
                self._phase_clock.finish_running_phases(key, "cancelled", reason="cancelled")
            if wait and self._active_global.get(project_id, 0) > 0:
                self._watch_cv.wait_for(lambda: self._active_global.get(project_id, 0) == 0, timeout=timeout)

    def cancel_watch(self, project_id: str, *, wait: bool = False, timeout: float = 5.0) -> None:
        """Huỷ sạch cả Pha 1 cục bộ và Pha 2 toàn cục khi đổi/gỡ dự án."""
        with self._watch_cv:
            local_timer = self._local_timers.pop(project_id, None)
            if local_timer is not None:
                local_timer.cancel()
            global_timer = self._global_timers.pop(project_id, None)
            if global_timer is not None:
                global_timer.cancel()
            self._global_first_scheduled_at.pop(project_id, None)
            ev = self._global_cancels.get(project_id)
            if ev is not None:
                ev.set()
            self._last_event_at.pop(project_id, None)
            self._burst_count.pop(project_id, None)
            key = self._last_phase_key.get(project_id)
            if key:
                self._phase_clock.finish_running_phases(key, "cancelled", reason="cancelled")
            if wait and (self._active_global.get(project_id, 0) > 0 or self._active_local.get(project_id, 0) > 0):
                self._watch_cv.wait_for(
                    lambda: self._active_global.get(project_id, 0) == 0 and self._active_local.get(project_id, 0) == 0,
                    timeout=timeout,
                )

    def shutdown(self, timeout: float = 5.0) -> None:
        """Huỷ mọi hẹn Two-tier Watch Mode đang chờ và đợi lượt Pha 1/Pha 2 đang chạy kết thúc sạch."""
        with self._watch_cv:
            self._closed = True
            timers = [*self._local_timers.values(), *self._global_timers.values()]
            self._local_timers.clear()
            self._global_timers.clear()
            self._global_first_scheduled_at.clear()
            for ev in self._global_cancels.values():
                ev.set()
            self._last_event_at.clear()
            self._burst_count.clear()
            for timer in timers:
                timer.cancel()
            if self._running_global > 0 or self._running_local > 0:
                self._watch_cv.wait_for(
                    lambda: self._running_global == 0 and self._running_local == 0,
                    timeout=timeout,
                )
