"""Dựng trang Sơ đồ (`graph.html`, `*-callflow.html`, `GRAPH_TREE.html`, `graph.json`) từ SQLite cho đường nhóm (P2 & P3).

- Sau lập chỉ mục đầy đủ đường nhóm: dựng một lần ngay sau khi công bố staging.
- Sau `refresh` 1 tệp: KHÔNG chặn request refresh; xếp vào `PageRebuilder` chạy nền sau độ trễ
  debounce (`DEFAULT_PAGE_DEBOUNCE_SECONDS`), mở CSDL ở chế độ chỉ đọc để không tranh khoá ghi
  và không phá ngưỡng refresh tầng L (< 2 s).
"""
from __future__ import annotations

import logging
import os
import shutil
import tempfile
import threading
from contextlib import closing
from pathlib import Path

from nexgraph_engine.analysis.export import run as export_run
from nexgraph_engine.core.schema.db import ensure_safe_nexgraph_path, open_graph_db
from nexgraph_engine.indexing.index.pipeline_state import built_with_legacy
from nexgraph_engine.pipeline.rebrand import rebrand_exported
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.projects import ProjectRegistry

DEFAULT_PAGE_DEBOUNCE_SECONDS = 1.5
logger = logging.getLogger(__name__)


def export_project_pages(
    store: GraphStore,
    root: Path,
    project_name: str,
    *,
    storage: str = "in_project",
    out_dir: Path | None = None,
    lang: str = "vi",
) -> list[str]:
    """Dựng bộ trang HTML + `graph.json` vào thư mục staging, rebrand ADR 0025 rồi `os.replace` nguyên tử (BUG-06)."""
    if storage != "in_project":
        if out_dir is None:
            return []
        out = Path(out_dir)
    else:
        out = Path(out_dir) if out_dir is not None else ensure_safe_nexgraph_path(root)
    out.mkdir(parents=True, exist_ok=True)
    stage_dir = Path(tempfile.mkdtemp(prefix=".pages-stage-", dir=out))
    try:
        warnings = export_run.write_pipeline_pages(store, stage_dir, project_name, lang=lang)
        staged_files = [p for p in sorted(stage_dir.iterdir()) if p.is_file() and not p.is_symlink()]
        if staged_files:
            rebrand_exported(stage_dir)
            staged_names = {p.name for p in staged_files}
            staged_callflows = {name for name in staged_names if name.endswith("-callflow.html")}
            for staged in staged_files:
                os.replace(staged, out / staged.name)
            if staged_callflows:
                for stale in out.glob("*-callflow.html"):
                    if stale.name not in staged_callflows and not stale.is_symlink():
                        stale.unlink(missing_ok=True)
            if "GRAPH_TREE.html" not in staged_names:
                stale_tree = out / "GRAPH_TREE.html"
                if not stale_tree.is_symlink():
                    stale_tree.unlink(missing_ok=True)
        return warnings
    finally:
        shutil.rmtree(stage_dir, ignore_errors=True)


class PageRebuilder:
    """Xếp lịch rebuild trang HTML/`graph.json` theo dự án với debounce (gộp nhiều refresh liên tiếp)."""

    def __init__(
        self,
        registry: ProjectRegistry,
        *,
        debounce_seconds: float = DEFAULT_PAGE_DEBOUNCE_SECONDS,
    ) -> None:
        self._registry = registry
        self.debounce_seconds = debounce_seconds
        self._lock = threading.Lock()
        self._cv = threading.Condition(self._lock)
        self._timers: dict[str, threading.Timer] = {}
        self._active: dict[str, int] = {}
        self._running = 0
        self._closed = False

    def schedule(self, project_id: str) -> None:
        """Hẹn dựng lại trang sau `debounce_seconds`; lời gọi mới cùng dự án thay hẹn cũ."""
        with self._lock:
            if self._closed:
                return
            old = self._timers.pop(project_id, None)
            if old is not None:
                old.cancel()
            timer = threading.Timer(max(0.0, self.debounce_seconds), self._fire, args=(project_id,))
            timer.daemon = True
            timer.name = f"pages-{project_id[:8]}"
            self._timers[project_id] = timer
            timer.start()

    def cancel(self, project_id: str, *, wait: bool = False, timeout: float = 5.0) -> None:
        """Huỷ hẹn đang chờ của dự án; `wait=True` đợi thêm lượt rebuild đang chạy dở đóng hết handle CSDL (WinError 32)."""
        with self._cv:
            timer = self._timers.pop(project_id, None)
            if timer is not None:
                timer.cancel()
            if wait and self._active.get(project_id, 0) > 0:
                self._cv.wait_for(lambda: self._active.get(project_id, 0) == 0, timeout=timeout)

    def shutdown(self, timeout: float = 5.0) -> None:
        """Huỷ mọi hẹn chờ và đợi tối đa `timeout` giây cho lượt rebuild đang chạy dở kết thúc sạch."""
        with self._cv:
            self._closed = True
            timers = list(self._timers.values())
            self._timers.clear()
            for timer in timers:
                timer.cancel()
            if self._running > 0:
                self._cv.wait_for(lambda: self._running == 0, timeout=timeout)

    def _fire(self, project_id: str) -> None:
        with self._cv:
            if self._closed:
                return
            self._timers.pop(project_id, None)
            self._running += 1
            self._active[project_id] = self._active.get(project_id, 0) + 1
        try:
            info = self._registry.get(project_id)
            if info is None or not info.graph_db.is_file():
                return
            storage_dir = info.graph_db.parent if info.storage == "app_dir" else None
            if not built_with_legacy(info.path, out_dir=storage_dir):
                return
            with closing(open_graph_db(info.graph_db, read_only=True)) as conn:
                store = GraphStore(conn)
                if not store.has_published_graph():
                    return
                warnings = export_project_pages(
                    store, info.path, info.name, storage=info.storage, out_dir=storage_dir,
                )
                if warnings:
                    logger.warning("Cảnh báo dựng lại trang nền cho %s: %s", project_id, "; ".join(warnings))
        except Exception:
            logger.warning("Dựng lại trang nền thất bại (dự án %s)", project_id, exc_info=True)
        finally:
            with self._cv:
                self._running -= 1
                remaining = self._active.get(project_id, 1) - 1
                if remaining > 0:
                    self._active[project_id] = remaining
                else:
                    self._active.pop(project_id, None)
                self._cv.notify_all()
