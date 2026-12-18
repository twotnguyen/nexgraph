"""Điều phối tìm kiếm ngữ nghĩa theo dự án: tải model (on-demand), bật/tắt, nhúng nền, trạng thái."""
from __future__ import annotations

import logging
import threading
from collections.abc import Callable
from contextlib import closing
from pathlib import Path

from nexgraph_engine.analysis.semantic_search.catalog import (
    DEFAULT_MODEL,
    EmbeddingModelDef,
    model_dir_for,
    model_status,
    models_root,
)
from nexgraph_engine.analysis.semantic_search.download import DownloadCancelled, DownloadError, download_model
from nexgraph_engine.analysis.semantic_search.encoder import Encoder, clear_encoder_cache, get_encoder
from nexgraph_engine.analysis.semantic_search.index import (
    embed_project,
    is_enabled,
    open_vectors_db,
    set_config,
    vectors_db_path,
    vectors_overview,
)
from nexgraph_engine.indexing.sources import sources_root
from nexgraph_engine.storage.store.projects import ProjectRegistry

logger = logging.getLogger(__name__)


def _idle_download() -> dict:
    return {"state": "idle", "file": None, "received": 0, "total": DEFAULT_MODEL.size_bytes, "percent": 0.0, "error": None}


class SemanticSearchService:
    def __init__(
        self,
        registry: ProjectRegistry,
        data_dir: Path,
        *,
        encoder_factory: Callable[[EmbeddingModelDef, Path], Encoder] | None = None,
    ) -> None:
        self.registry = registry
        self.data_dir = Path(data_dir)
        self._encoder_factory = encoder_factory or get_encoder
        self._index_threads: dict[str, threading.Thread] = {}
        self._index_cancel: dict[str, threading.Event] = {}
        self._index_lock = threading.Lock()
        self._download_thread: threading.Thread | None = None
        self._download_cancel: threading.Event | None = None
        self._download_state: dict = _idle_download()
        self._download_lock = threading.Lock()

    # --- trạng thái ---------------------------------------------------------------------------------
    def _models_root(self) -> Path:
        return models_root(self.data_dir)

    def _vectors_path(self, project_id: str) -> Path:
        return vectors_db_path(self.data_dir, project_id)

    def _project(self, project_id: str):
        info = self.registry.get(project_id)
        if info is None:
            raise KeyError(project_id)
        return info

    def download_status(self) -> dict:
        with self._download_lock:
            return dict(self._download_state)

    def status(self, project_id: str) -> dict:
        self._project(project_id)
        overview = vectors_overview(self._vectors_path(project_id), DEFAULT_MODEL, self._models_root())
        overview["download"] = self.download_status()
        overview["available"] = bool(overview["enabled"] and overview["model"]["installed"] and overview["index"]["embedded"] > 0)
        return overview

    # --- bật/tắt ------------------------------------------------------------------------------------
    def configure(self, project_id: str, enabled: bool, weight: float | None = None) -> dict:
        self._project(project_id)
        path = self._vectors_path(project_id)
        with closing(open_vectors_db(path, create=True)) as conn:
            set_config(conn, "bat", "1" if enabled else "0")
            set_config(conn, "mo_hinh", DEFAULT_MODEL.id)
            if weight is not None:
                if not 0.05 <= float(weight) <= 10.0:
                    raise ValueError("Trọng số tìm kiếm ngữ nghĩa phải trong khoảng 0.05–10")
                set_config(conn, "trong_so", str(float(weight)))
            elif conn.execute("SELECT 1 FROM cau_hinh WHERE khoa = 'trong_so'").fetchone() is None:
                set_config(conn, "trong_so", "1.0")
            conn.commit()
        if enabled:
            self._maybe_start(project_id)
        else:
            self.cancel_index(project_id)
        return self.status(project_id)

    # --- nhúng nền ----------------------------------------------------------------------------------
    def _running(self, project_id: str) -> bool:
        with self._index_lock:
            thread = self._index_threads.get(project_id)
            return thread is not None and thread.is_alive()

    def start_index(self, project_id: str, *, force: bool = False) -> dict:
        self._project(project_id)
        path = self._vectors_path(project_id)
        if not path.is_file():
            raise ValueError("Tìm kiếm ngữ nghĩa chưa bật cho dự án này. Hãy bật trong Cài đặt dự án.")
        with closing(open_vectors_db(path)) as conn:
            if not is_enabled(conn):
                raise ValueError("Tìm kiếm ngữ nghĩa đang tắt cho dự án này. Hãy bật trong Cài đặt dự án.")
        model_dir = model_dir_for(DEFAULT_MODEL, self._models_root())
        if model_status(DEFAULT_MODEL, self._models_root())["installed"] is not True:
            raise ValueError("Chưa tải model tìm kiếm ngữ nghĩa. Hãy tải model trước.")
        if self._running(project_id) and not force:
            return self.status(project_id)
        if force:
            self.cancel_index(project_id)
        cancel = threading.Event()
        with self._index_lock:
            self._index_cancel[project_id] = cancel

        def work() -> None:
            info = self.registry.get(project_id)
            if info is None:
                return
            try:
                encoder = self._encoder_factory(DEFAULT_MODEL, model_dir)
                embed_project(
                    info.graph_db,
                    info.path,
                    self._vectors_path(project_id),
                    encoder,
                    DEFAULT_MODEL,
                    cancel=cancel,
                    transcripts_dir=self.data_dir / "transcripts" / project_id,
                    sources_dir=sources_root(self.data_dir, project_id),
                )
            except Exception:
                logger.exception("Nhúng tìm kiếm ngữ nghĩa thất bại (dự án %s)", project_id)
            finally:
                with self._index_lock:
                    if self._index_threads.get(project_id) is threading.current_thread():
                        self._index_threads.pop(project_id, None)
                    if self._index_cancel.get(project_id) is cancel:
                        self._index_cancel.pop(project_id, None)

        thread = threading.Thread(target=work, name=f"semantic-embed-{project_id[:8]}", daemon=True)
        with self._index_lock:
            self._index_threads[project_id] = thread
        thread.start()
        return self.status(project_id)

    def cancel_index(self, project_id: str) -> None:
        with self._index_lock:
            cancel = self._index_cancel.get(project_id)
        if cancel is not None:
            cancel.set()

    def _maybe_start(self, project_id: str) -> None:
        path = self._vectors_path(project_id)
        if not path.is_file():
            return
        try:
            with closing(open_vectors_db(path)) as conn:
                enabled = conn.execute("SELECT gia_tri FROM cau_hinh WHERE khoa = 'bat'").fetchone()
            if not enabled or str(enabled[0]) != "1":
                return
            if not model_status(DEFAULT_MODEL, self._models_root())["installed"]:
                return
            self.start_index(project_id)
        except Exception:
            logger.debug("Không khởi động nhúng ngữ nghĩa cho %s", project_id, exc_info=True)

    def schedule_after_graph_change(self, project_id: str) -> None:
        """Gọi sau khi index/refresh xong: chỉ nhúng lại khi dự án đã bật và có model."""
        self._maybe_start(project_id)

    # --- tải model ----------------------------------------------------------------------------------
    def start_download(self) -> dict:
        root = self._models_root()
        if model_status(DEFAULT_MODEL, root)["installed"]:
            with self._download_lock:
                self._download_state = {"state": "done", "file": None, "received": DEFAULT_MODEL.size_bytes,
                                       "total": DEFAULT_MODEL.size_bytes, "percent": 100.0, "error": None}
                return dict(self._download_state)
        with self._download_lock:
            thread = self._download_thread
            if thread is not None and thread.is_alive():
                return dict(self._download_state)
            cancel = threading.Event()
            self._download_cancel = cancel
            self._download_state = _idle_download() | {"state": "downloading"}

        def on_progress(event: dict) -> None:
            with self._download_lock:
                self._download_state = {
                    "state": original_state(event), "file": event.get("file"), "received": int(event.get("received", 0)),
                    "total": int(event.get("total", DEFAULT_MODEL.size_bytes)), "percent": float(event.get("percent", 0.0)),
                    "error": None,
                }

        def work() -> None:
            try:
                download_model(DEFAULT_MODEL, root, on_progress=on_progress, cancel=cancel)
            except DownloadCancelled:
                with self._download_lock:
                    self._download_state = self._download_state | {"state": "cancelled", "error": None}
            except (DownloadError, OSError, ValueError) as exc:
                with self._download_lock:
                    self._download_state = self._download_state | {"state": "error", "error": str(exc)}
            except Exception as exc:  # pragma: no cover - lỗi bất ngờ vẫn phải báo UI
                with self._download_lock:
                    self._download_state = self._download_state | {"state": "error", "error": str(exc)}
            else:
                with self._download_lock:
                    self._download_state = {"state": "done", "file": None, "received": DEFAULT_MODEL.size_bytes,
                                           "total": DEFAULT_MODEL.size_bytes, "percent": 100.0, "error": None}
                for info in self.registry.list_projects():
                    self.schedule_after_graph_change(info.project_id)
            finally:
                with self._download_lock:
                    if self._download_thread is threading.current_thread():
                        self._download_thread = None
                        self._download_cancel = None

        thread = threading.Thread(target=work, name="semantic-model-download", daemon=True)
        with self._download_lock:
            self._download_thread = thread
        thread.start()
        return self.download_status()

    def cancel_download(self) -> dict:
        with self._download_lock:
            cancel = self._download_cancel
        if cancel is not None:
            cancel.set()
        return self.download_status()

    def shutdown(self) -> None:
        with self._index_lock:
            cancels = list(self._index_cancel.values())
            threads = list(self._index_threads.values())
        for cancel in cancels:
            cancel.set()
        with self._download_lock:
            if self._download_cancel is not None:
                self._download_cancel.set()
            download = self._download_thread
        for thread in threads:
            thread.join(timeout=3.0)
        if download is not None:
            download.join(timeout=3.0)
        # Trả session ONNX/vector về HĐH khi engine tắt, kể cả khi vừa có truy vấn ngay trước đó.
        clear_encoder_cache()


def original_state(event: dict) -> str:
    state = str(event.get("state") or "downloading")
    return "downloading" if state == "downloading" else "done"
