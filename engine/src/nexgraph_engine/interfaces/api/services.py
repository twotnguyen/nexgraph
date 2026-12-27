import sqlite3
import tempfile
import threading
from contextlib import closing, suppress
from pathlib import Path

from nexgraph_engine.core.schema.db import connect_sqlite, validate_db_path
from nexgraph_engine.analysis.semantic_search.service import SemanticSearchService
from nexgraph_engine.indexing.index.events import EventBus
from nexgraph_engine.indexing.index.pipeline_state import built_with_legacy
from nexgraph_engine.pipeline.job_manager import JobManager
from nexgraph_engine.pipeline.pages import PageRebuilder
from nexgraph_engine.pipeline.refresh_service import ProjectLocks, RefreshService
from nexgraph_engine.storage.store.projects import ProjectRegistry


class Services:
    def __init__(self, data_dir: Path | None) -> None:
        # Không có data_dir (test, chạy thử): thư mục tạm thuộc về Services, xoá khi tắt hoặc khi bị thu gom
        # nếu app bị bỏ mà lifespan không chạy (MIN-tmp-leak).
        self._owned_dir: tempfile.TemporaryDirectory[str] | None
        if data_dir is not None:
            self._owned_dir = None
            self.data_dir = Path(data_dir)
        else:
            self._owned_dir = tempfile.TemporaryDirectory(prefix="nexgraph-data-", ignore_cleanup_errors=True)
            self.data_dir = Path(self._owned_dir.name)
        self.registry = ProjectRegistry(self.data_dir)
        self.bus = EventBus()
        self.locks = ProjectLocks()
        self.jobs = JobManager(self.registry, self.bus, locks=self.locks)
        self.refresh = RefreshService(self.registry, self.bus, self.jobs, self.locks)
        self.pages = PageRebuilder(self.registry)
        self.semantic = SemanticSearchService(self.registry, self.data_dir)
        self.jobs.on_index_start.append(lambda pid: self.pages.cancel(pid, wait=False))
        self.jobs.on_index_done.append(self.pages.cancel)
        self.jobs.on_index_done.append(self._schedule_stale_pages_after_index)
        self.jobs.on_index_done.append(self._relink_if_member)
        self.jobs.on_index_done.append(self._schedule_semantic_search)
        self.refresh.on_refresh_done.append(self._schedule_legacy_pages)
        self.refresh.on_refresh_done.append(self._relink_if_member)
        self.refresh.on_refresh_done.append(self._schedule_semantic_search)
        self.llm_queues: dict = {}  # job_id → LlmQueue của job semantic đường A (W9)
        self._relink_lock = threading.Lock()  # gộp hai yêu cầu relink trùng thời điểm

    def _schedule_stale_pages_after_index(self, project_id: str) -> None:
        """F3: job Graphify công bố thiếu trang → dựng lại bộ hoàn chỉnh từ SQLite ở nền."""
        info = self.registry.get(project_id)
        if info is None or built_with_legacy(info.path, out_dir=info.graph_db.parent if info.storage == "app_dir" else None):
            return
        from nexgraph_engine.pipeline.refresh import is_graph_json_stale

        out = info.graph_db.parent if info.storage == "app_dir" else info.path / ".nexgraph"
        if is_graph_json_stale(out):
            self.pages.schedule(project_id)

    def _schedule_legacy_pages(self, project_id: str) -> None:
        info = self.registry.get(project_id)
        if info is None:
            return
        storage_dir = info.graph_db.parent if info.storage == "app_dir" else None
        from nexgraph_engine.pipeline.refresh import is_graph_json_stale

        out = storage_dir if storage_dir is not None else info.path / ".nexgraph"
        if built_with_legacy(info.path, out_dir=storage_dir) or is_graph_json_stale(out):
            self.pages.schedule(project_id)

    def _schedule_semantic_search(self, project_id: str) -> None:
        """Nhúng tăng dần ở nền sau index/refresh nếu dự án đã bật tìm kiếm ngữ nghĩa và có model."""
        self.semantic.schedule_after_graph_change(project_id)

    @staticmethod
    def _checkpoint_wal(db_path: Path) -> None:
        if not db_path.is_file():
            return
        try:
            validate_db_path(db_path)
            with closing(connect_sqlite(f"{db_path.resolve().as_uri()}?mode=rw", uri=True)) as conn:
                conn.execute("PRAGMA busy_timeout = 200")
                conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        except (OSError, sqlite3.Error, ValueError):
            pass

    def _checkpoint_databases(self) -> None:
        """Cắt sạch WAL của app.db, global.db và graph.db các dự án đã mở khi tắt engine (ENG-09)."""
        paths: list[Path] = []
        with suppress(OSError, sqlite3.Error, ValueError):
            paths.extend(info.graph_db for info in self.registry.list_projects())
        paths.append(self.data_dir / "global.db")
        paths.append(self.data_dir / "app.db")
        seen: set[Path] = set()
        for db_path in paths:
            if db_path in seen:
                continue
            seen.add(db_path)
            self._checkpoint_wal(db_path)

    def shutdown(self) -> None:
        """Tắt engine: đóng kênh SSE, huỷ/join job nền, hẹn dựng trang, đóng hàng đợi LLM và checkpoint WAL."""
        self.bus.close()
        self.pages.shutdown()
        self.jobs.shutdown()
        self.semantic.shutdown()
        for llm_queue in list(self.llm_queues.values()):
            llm_queue.close()
        self.llm_queues.clear()
        self._checkpoint_databases()
        if self._owned_dir is not None:
            self._owned_dir.cleanup()

    # --- graph chung (W8) ---------------------------------------------------------------------------
    def relink_global(self) -> str:
        """Job tính lại cạnh liên repo; không khoá dự án nào vì chỉ đọc CSDL của chúng.

        Watcher bắn refresh liên tục nên nếu đã có job `global_link` đang **chờ** thì dùng lại
        (GFY-04). Job đang **chạy** có thể đã đọc CSDL trước lần refresh vừa xong, nên vẫn xếp thêm
        đúng một job; các lời gọi sau đó gộp vào job mới đang chờ ấy.
        """
        from nexgraph_engine.analysis.global_graph.link import relink
        with self._relink_lock:
            existing = self.jobs.active_task("global_link", states=("queued",))
            if existing is not None:
                return existing
            return self.jobs.start_task(None, "global_link", lambda ctx: relink(self.data_dir, self.registry))

    def _relink_if_member(self, project_id: str) -> None:
        from nexgraph_engine.analysis.global_graph.store import GlobalStore
        if any(pid == project_id for pid, _ in GlobalStore(self.data_dir).members(read_only=True)):
            self.relink_global()

    def leave_global(self, project_id: str) -> None:
        from nexgraph_engine.core.errors import ApiError
        from nexgraph_engine.analysis.global_graph.store import GlobalStore
        store = GlobalStore(self.data_dir)
        try:
            if store.path.is_file() and store.remove(project_id):
                self.relink_global()
        except ApiError:  # global.db của phiên bản mới hơn: không chặn việc gỡ dự án
            pass
