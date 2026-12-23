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

from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.indexing.index.events import EventBus
from nexgraph_engine.indexing.sources import sources_root
from nexgraph_engine.pipeline.job_manager import JobManager, UnknownProject
from nexgraph_engine.pipeline.legacy_refresh import refresh_project
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.projects import ProjectRegistry
from nexgraph_engine.storage.store.publication import GraphWriteBusy, graph_writer, is_busy_error

DEFAULT_LOCAL_DEBOUNCE_SECONDS = 0.25
MAX_LOCAL_DEBOUNCE_SECONDS = 1.5
DEFAULT_GLOBAL_DEBOUNCE_SECONDS = 30.0
logger = logging.getLogger(__name__)


def _candidate_touched_files(store: GraphStore, root: Path) -> list[str]:
    """Lọc nhanh các tệp đã lập chỉ mục bị xoá hoặc đổi `(size, mtime)` trên đĩa (không băm lại)."""
    touched: list[str] = []
    for rel, rec in store.file_records().items():
        if "://" in rel or rel == "<external>":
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
    ) -> None:
        self._registry, self._bus, self._jobs, self._locks = registry, bus, jobs, locks
        # Móc sau refresh tăng dần: graph chung phải nối lại cạnh liên repo khi nội dung dự án đổi (GFY-04).
        self.on_refresh_done: list[Callable[[str], None]] = []
        self.local_debounce_seconds = max(0.0, local_debounce_seconds)
        self.global_debounce_seconds = max(0.0, global_debounce_seconds)

        self._watch_lock = threading.Lock()
        self._watch_cv = threading.Condition(self._watch_lock)
        self._local_timers: dict[str, threading.Timer] = {}
        self._global_timers: dict[str, threading.Timer] = {}
        self._last_event_at: dict[str, float] = {}
        self._burst_count: dict[str, int] = {}
        self._active_global: dict[str, int] = {}
        self._running_global = 0
        self._closed = False
        self._last_structural_delta: dict[str, dict[str, Any]] = {}
        self._jobs.on_index_done.append(lambda pid: self.cancel_watch(pid, wait=False))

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
        self._bus.publish({"type": "graph_updated", "project_id": project_id})
        return count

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
        structural_delta: dict[str, Any] | None = None
        try:
            with graph_writer(info.graph_db) as live_path, closing(open_graph_db(live_path)) as conn:
                store = GraphStore(conn)
                if not store.has_published_graph():
                    return self._skipped("not_indexed")
                # Lần refresh trước bị kill để lại dòng 'cho' (dữ liệu đã rollback khi mở CSDL).
                store.abort_stale_runs()
                from nexgraph_engine.pipeline.refresh import refresh_action, refresh_pipeline

                storage_dir = info.graph_db.parent if info.storage == "app_dir" else None
                action = refresh_action(store, info.path, out_dir=storage_dir)
                if action == "pipeline_mismatch":
                    return self._skipped("pipeline_mismatch")
                touched_candidates = _candidate_touched_files(store, info.path)
                before_nodes = _snapshot_node_signatures(conn, touched_candidates)
                before_snaps = _capture_structural_snapshots(conn, touched_candidates)
                if action == "graphify":
                    # W1.3: cập nhật tăng dần trực tiếp vào SQLite, không đọc/ghi graph.json và lazy graph.html.
                    if run_global:
                        result = refresh_pipeline(store, info.path, out_dir=storage_dir, cancel=cancel)
                    else:
                        result = refresh_pipeline(store, info.path, out_dir=storage_dir, run_global=False, cancel=cancel)
                else:
                    if run_global:
                        result = refresh_project(
                            store, info.path,
                            transcript_dir=self._registry.app_data_dir / "transcripts" / project_id,
                            sources_dir=sources_root(self._registry.app_data_dir, project_id),
                            cancel=cancel,
                        )
                    else:
                        result = refresh_project(
                            store, info.path,
                            transcript_dir=self._registry.app_data_dir / "transcripts" / project_id,
                            sources_dir=sources_root(self._registry.app_data_dir, project_id),
                            run_global=False,
                            cancel=cancel,
                        )
                if result.added or result.changed or result.removed:
                    structural_delta = _reconcile_and_diff_after_refresh(
                        conn, touched_candidates, before_nodes, before_snaps,
                    )
        except GraphWriteBusy:
            return self._skipped("refresh_running")
        except sqlite3.OperationalError as exc:
            if is_busy_error(exc):  # tiến trình khác đang giữ khoá ghi CSDL
                return self._skipped("refresh_running")
            raise

        global_scheduled = False
        if result.added or result.changed or result.removed:
            if structural_delta is not None:
                self._last_structural_delta[project_id] = structural_delta
            extra: dict[str, Any] = {"warnings": list(result.warnings)} if result.warnings else {}
            self._bus.publish({"type": "graph_updated", "project_id": project_id, **extra})
            delta_extra = {**extra, "structural_delta": structural_delta} if structural_delta is not None else extra
            self._bus.publish({"type": "changes_updated", "project_id": project_id, **delta_extra})
            if schedule_global and result.change_kind == "STRUCTURAL":
                global_scheduled = self._schedule_global_phase(project_id)
            elif run_global:
                # Pha đầy đủ đã chạy xong: huỷ mọi hẹn pha toàn cục cũ còn tồn đọng.
                self.cancel_global(project_id, wait=False)
            for callback in self.on_refresh_done:
                callback(project_id)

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
            "global_pending": global_scheduled or self.is_global_pending(project_id),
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
        try:
            self.refresh(project_id, two_tier=True)
        except UnknownProject:
            self.cancel_watch(project_id, wait=False)
        except Exception:
            logger.warning("Pha cục bộ watch refresh thất bại (dự án %s)", project_id, exc_info=True)

    def _schedule_global_phase(self, project_id: str) -> bool:
        """Hẹn Pha 2 toàn cục (cộng đồng + luồng) sau `global_debounce_seconds`; lời gọi mới dời hẹn cũ."""
        with self._watch_cv:
            if self._closed:
                return False
            old = self._global_timers.pop(project_id, None)
            if old is not None:
                old.cancel()
            timer = threading.Timer(self.global_debounce_seconds, self._fire_global_phase, args=(project_id,))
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

    def flush_global(self, project_id: str) -> dict:
        """Chạy ngay Pha 2 toàn cục cho `project_id` (huỷ hẹn chờ hiện tại nếu có)."""
        with self._watch_cv:
            timer = self._global_timers.pop(project_id, None)
            if timer is not None:
                timer.cancel()
        return self._run_global_phase(project_id)

    def _fire_global_phase(self, project_id: str) -> None:
        with self._watch_cv:
            if self._closed:
                return
            self._global_timers.pop(project_id, None)
            self._running_global += 1
            self._active_global[project_id] = self._active_global.get(project_id, 0) + 1
        try:
            self._run_global_phase(project_id)
        finally:
            with self._watch_cv:
                self._running_global -= 1
                remaining = self._active_global.get(project_id, 1) - 1
                if remaining > 0:
                    self._active_global[project_id] = remaining
                else:
                    self._active_global.pop(project_id, None)
                self._watch_cv.notify_all()

    def _run_global_phase(self, project_id: str) -> dict:
        """Pha 2 toàn cục: tính lại cộng đồng (Leiden) và luồng trên đồ thị đã cập nhật cục bộ."""
        from nexgraph_engine.pipeline.clustering import detect_communities
        from nexgraph_engine.analysis.flows.build import rebuild_flows

        info = self._registry.get(project_id)
        if info is None or not info.graph_db.is_file():
            return {"status": "skipped", "reason": "unknown_project", "communities": 0}
        if self._jobs.is_active(project_id):
            return {"status": "skipped", "reason": "index_running", "communities": 0}
        lock = self._locks.get(project_id)
        if not lock.acquire(blocking=False):
            return {"status": "skipped", "reason": "refresh_running", "communities": 0}
        started = time.perf_counter()
        warnings: list[str] = []
        communities = 0
        try:
            info = self._registry.get(project_id)
            if info is None or not info.graph_db.is_file():
                return {"status": "skipped", "reason": "unknown_project", "communities": 0}
            with graph_writer(info.graph_db) as live_path, closing(open_graph_db(live_path)) as conn:
                store = GraphStore(conn)
                if not store.has_published_graph():
                    return {"status": "skipped", "reason": "not_indexed", "communities": 0}
                try:
                    communities = detect_communities(store)
                except sqlite3.Error:
                    raise
                except Exception as exc:
                    store.conn.rollback()
                    warnings.append(f"detect_communities lỗi ({type(exc).__name__}: {exc})")
                try:
                    rebuild_flows(store, info.path)
                except sqlite3.Error:
                    raise
                except Exception as exc:
                    store.conn.rollback()
                    warnings.append(f"rebuild_flows lỗi ({type(exc).__name__}: {exc})")
        except GraphWriteBusy:
            return {"status": "skipped", "reason": "refresh_running", "communities": 0}
        except sqlite3.OperationalError as exc:
            if is_busy_error(exc):
                return {"status": "skipped", "reason": "refresh_running", "communities": 0}
            raise
        finally:
            lock.release()

        extra = {"warnings": warnings} if warnings else {}
        self._bus.publish({"type": "graph_updated", "project_id": project_id, "phase": "global", **extra})
        return {
            "status": "ok",
            "reason": None,
            "communities": communities,
            "seconds": round(time.perf_counter() - started, 3),
            **extra,
        }

    def cancel_global(self, project_id: str, *, wait: bool = False, timeout: float = 5.0) -> None:
        """Huỷ hẹn Pha 2 toàn cục của `project_id`; `wait=True` đợi lượt đang chạy đóng sạch handle CSDL."""
        with self._watch_cv:
            timer = self._global_timers.pop(project_id, None)
            if timer is not None:
                timer.cancel()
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
            self._last_event_at.pop(project_id, None)
            self._burst_count.pop(project_id, None)
            if wait and self._active_global.get(project_id, 0) > 0:
                self._watch_cv.wait_for(lambda: self._active_global.get(project_id, 0) == 0, timeout=timeout)

    def shutdown(self, timeout: float = 5.0) -> None:
        """Huỷ mọi hẹn Two-tier Watch Mode đang chờ và đợi lượt Pha 2 đang chạy kết thúc sạch."""
        with self._watch_cv:
            self._closed = True
            timers = [*self._local_timers.values(), *self._global_timers.values()]
            self._local_timers.clear()
            self._global_timers.clear()
            self._last_event_at.clear()
            self._burst_count.clear()
            for timer in timers:
                timer.cancel()
            if self._running_global > 0:
                self._watch_cv.wait_for(lambda: self._running_global == 0, timeout=timeout)
