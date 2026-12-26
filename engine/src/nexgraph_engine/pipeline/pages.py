"""Dựng trang Sơ đồ (`graph.html`, `*-callflow.html`, `GRAPH_TREE.html`, `graph.json`) từ SQLite cho đường nhóm (P2 & P3).

- Sau lập chỉ mục đầy đủ đường nhóm: dựng một lần ngay sau khi công bố staging.
- Sau `refresh` 1 tệp: KHÔNG chặn request refresh; xếp vào `PageRebuilder` chạy nền sau độ trễ
  debounce (`DEFAULT_PAGE_DEBOUNCE_SECONDS`), mở CSDL ở chế độ chỉ đọc để không tranh khoá ghi
  và không phá ngưỡng refresh tầng L (< 2 s).

F3 — giữ bộ hoàn chỉnh gần nhất:
- Bộ mới được dựng trọn trong thư mục staging; chỉ khi đủ bốn tệp mới được công bố.
- Mỗi bộ là một thế hệ trong `<out>/.pages/<gen>/`; `pages.json` là con trỏ nguyên tử mà desktop
  đọc trước, nên người đọc luôn thấy một bộ trọn vẹn (không trộn A/B) kể cả khi công bố bị gián đoạn.
- Tệp ở cấp `<out>/graph.json`, `graph.html`… được cập nhật sau cùng bằng hard link/copy để tương
  thích đường dẫn cũ; lỗi ở bước này không làm mất bộ mới (con trỏ đã trỏ tới thế hệ đầy đủ).
- Dựng lỗi khi đã có bộ A: giữ nguyên con trỏ A và ghi mốc `.pages.stale` để UI cảnh báo dữ liệu cũ.
"""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import sys
import tempfile
import threading
import time
import uuid
from contextlib import closing, suppress
from pathlib import Path
from typing import Literal

from nexgraph_engine.analysis.export import run as export_run
from nexgraph_engine.core.paths import is_reparse_or_symlink
from nexgraph_engine.core.schema.db import ensure_safe_nexgraph_path, open_graph_db
from nexgraph_engine.indexing.index.pipeline_state import built_with_legacy
from nexgraph_engine.pipeline.rebrand import rebrand_exported
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.projects import ProjectRegistry

DEFAULT_PAGE_DEBOUNCE_SECONDS = 1.5
PAGES_STATE_DIR = ".pages"
PAGES_MANIFEST = "pages.json"
PAGES_STALE_MARKER = ".pages.stale"
logger = logging.getLogger(__name__)

_EXPORT_LOCK = threading.Lock()
_EXPORT_SEQ: dict[Path, int] = {}

_FILE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$")
_GENERATION = re.compile(r"^[0-9a-f]{32}$")

# Windows từ chối `os.replace` đè lên tệp đang được mở không kèm FILE_SHARE_DELETE (WinError 5/32).
# Người đọc chỉ giữ tệp trong chốc lát nên thử lại có giới hạn; trên POSIX PermissionError là lỗi thật.
_RETRY_REPLACE = sys.platform == "win32"
_REPLACE_TIMEOUT_SECONDS = 2.0


def _replace_shared(src: Path, dest: Path) -> None:
    deadline = time.monotonic() + _REPLACE_TIMEOUT_SECONDS
    delay = 0.002
    while True:
        try:
            os.replace(src, dest)
            return
        except PermissionError:
            if not _RETRY_REPLACE or time.monotonic() >= deadline:
                raise
        time.sleep(delay)
        delay = min(delay * 2, 0.05)


def _seq_key(out: Path) -> Path:
    try:
        return Path(out).resolve()
    except OSError:
        return Path(out)


def next_seq(out: Path) -> int:
    key = _seq_key(out)
    with _EXPORT_LOCK:
        seq = _EXPORT_SEQ.get(key, 0) + 1
        _EXPORT_SEQ[key] = seq
        return seq


def _read_manifest(out: Path) -> dict | None:
    try:
        data = json.loads((out / PAGES_MANIFEST).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or data.get("version") != 1:
        return None
    generation = data.get("generation")
    files = data.get("files")
    if not isinstance(generation, str) or not _GENERATION.match(generation):
        return None
    if not isinstance(files, list) or not all(isinstance(name, str) and _FILE_NAME.match(name) for name in files):
        return None
    if not (out / PAGES_STATE_DIR / generation).is_dir():
        return None
    return data


def _write_manifest(out: Path, generation: str, files: list[str], *, stale: bool) -> None:
    payload = {"version": 1, "generation": generation, "files": files, "stale": stale}
    tmp = out / f".{PAGES_MANIFEST}.{uuid.uuid4().hex}.tmp"
    try:
        tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        _replace_shared(tmp, out / PAGES_MANIFEST)
    finally:
        tmp.unlink(missing_ok=True)


def mark_pages_stale(out_dir: Path, reason: str) -> None:
    """Ghi mốc cảnh báo bộ trang đang hiển thị là bộ cũ (dựng lại thất bại)."""
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    marker = out / PAGES_STALE_MARKER
    if is_reparse_or_symlink(marker):
        return
    try:
        marker.write_text(f"{reason.strip()[:2000]}\n", encoding="utf-8")
    except OSError:
        logger.debug("Không ghi được mốc trang cũ tại %s", out, exc_info=True)


def clear_pages_stale(out_dir: Path) -> None:
    marker = Path(out_dir) / PAGES_STALE_MARKER
    if is_reparse_or_symlink(marker):
        return
    try:
        marker.unlink(missing_ok=True)
    except OSError:
        logger.debug("Không xoá được mốc trang cũ tại %s", out_dir, exc_info=True)


def _one_file(src: Path, dest: Path) -> None:
    tmp = dest.with_name(f".{dest.name}.{uuid.uuid4().hex}.tmp")
    try:
        try:
            os.link(src, tmp)
        except OSError:
            shutil.copy2(src, tmp)
        _replace_shared(tmp, dest)
    finally:
        tmp.unlink(missing_ok=True)


def _publish_top_level(out: Path, generation_dir: Path, names: list[str]) -> tuple[bool, str | None]:
    """Cập nhật tệp tương thích cấp `<out>/`; trả (đã cập nhật graph.json chưa, lỗi nếu có).

    Con trỏ đọc của ứng dụng là `pages.json`; các tệp cấp ngoài chỉ để tương thích trình đọc cũ.
    Lỗi giữa chừng không được xóa mốc stale của bản sao JSON (MCP đọc bản sao này).
    """
    json_written = "graph.json" not in names
    try:
        for name in sorted(names):
            _one_file(generation_dir / name, out / name)
            if name == "graph.json":
                json_written = True
        staged_callflows = {name for name in names if name.endswith("-callflow.html")}
        if staged_callflows:
            for stale in out.glob("*-callflow.html"):
                if stale.name not in staged_callflows and not stale.is_symlink():
                    stale.unlink(missing_ok=True)
        if "GRAPH_TREE.html" not in names:
            stale_tree = out / "GRAPH_TREE.html"
            if not stale_tree.is_symlink():
                stale_tree.unlink(missing_ok=True)
        return json_written, None
    except OSError as exc:
        logger.warning("Không cập nhật được tệp trang cấp ngoài tại %s: %s", out, exc)
        return json_written, f"Không cập nhật được tệp trang cấp ngoài: {exc}"


def _cleanup_generations(state_dir: Path, keep: str, *, keep_extra: int = 2) -> None:
    """Dọn thế hệ cũ SAU khi chuyển bộ mới; giữ thêm thế hệ trước cho người đọc đang mở manifest cũ."""
    entries = [(p.stat().st_mtime, p) for p in state_dir.iterdir() if p.is_dir() and not p.is_symlink()]
    entries.sort(key=lambda item: item[0], reverse=True)
    keep_names = {keep, *(p.name for _, p in entries[: keep_extra + 1])}
    for _, entry in entries:
        if entry.name in keep_names or entry.name.startswith(".stage-"):
            continue
        shutil.rmtree(entry, ignore_errors=True)


def _discard_partial_top_level(out: Path) -> None:
    """F3: chưa có bộ hoàn chỉnh (không manifest, không đủ bốn tệp) thì không để trang sót lại hiển thị."""
    if _read_manifest(out) is not None:
        return
    names = [p.name for p in out.iterdir() if p.is_file() and not p.is_symlink()]
    pages = {name for name in names if name in ("graph.json", "graph.html", "GRAPH_TREE.html")}
    callflows = [name for name in names if name.endswith("-callflow.html")]
    if len(pages) == 3 and len(callflows) == 1:
        return  # bộ cũ đầy đủ (bản trước khi có manifest): giữ làm bộ A
    for name in (*pages, *callflows):
        with suppress(OSError):
            (out / name).unlink(missing_ok=True)


def export_project_pages(
    store: GraphStore,
    root: Path,
    project_name: str,
    *,
    storage: str = "in_project",
    out_dir: Path | None = None,
    lang: str = "vi",
    id_mode: Literal["nexgraph", "graphify"] = "nexgraph",
) -> list[str]:
    """Dựng bộ trang hoàn chỉnh trong staging rồi công bố nguyên tử theo thế hệ (BUG-06, F3)."""
    if storage != "in_project":
        if out_dir is None:
            return []
        out = Path(out_dir)
    else:
        out = Path(out_dir) if out_dir is not None else ensure_safe_nexgraph_path(root)
    out.mkdir(parents=True, exist_ok=True)
    seq = next_seq(out)
    state_dir = out / PAGES_STATE_DIR
    if is_reparse_or_symlink(state_dir) or (state_dir.exists() and not state_dir.is_dir()):
        return mark_publish_failed(out, seq, "Thư mục thế hệ trang không hợp lệ")
    state_dir.mkdir(parents=True, exist_ok=True)
    stage_dir = Path(tempfile.mkdtemp(prefix=".stage-", dir=state_dir))
    try:
        try:
            warnings = export_run.write_pipeline_pages(store, stage_dir, project_name, lang=lang, id_mode=id_mode)
        except export_run.PagesIncompleteError as exc:
            return mark_publish_failed(out, seq, str(exc))
        except Exception as exc:  # lỗi bất ngờ vẫn phải giữ bộ cũ
            return mark_publish_failed(out, seq, f"Không dựng được bộ trang: {exc}")
        rebrand_exported(stage_dir)
        names = sorted(p.name for p in stage_dir.iterdir() if p.is_file() and not p.is_symlink())
        required = {"graph.json", "graph.html", "GRAPH_TREE.html"}
        callflows = [name for name in names if name.endswith("-callflow.html")]
        if not required.issubset(names) or len(callflows) != 1:
            missing = ", ".join(sorted(required - set(names))) or "trang luồng gọi"
            return mark_publish_failed(out, seq, f"Bộ trang thiếu {missing}")
        publish_warnings, switched = commit_staged_pages(out, seq, stage_dir, names)
        return [*warnings, *publish_warnings] if switched or publish_warnings else []
    finally:
        shutil.rmtree(stage_dir, ignore_errors=True)


def mark_publish_failed(out: Path, seq: int, reason: str) -> list[str]:
    from nexgraph_engine.pipeline.refresh import mark_graph_json_stale

    key = _seq_key(out)
    with _EXPORT_LOCK:
        if seq != _EXPORT_SEQ.get(key):
            return []
        mark_pages_stale(out, reason)
        with suppress(OSError):
            mark_graph_json_stale(out)
        _discard_partial_top_level(out)
        return [reason]


def commit_staged_pages(out: Path, seq: int, stage: Path, names: list[str]) -> tuple[list[str], bool]:
    """Giữ cùng khóa từ lúc chuyển manifest đến khi cập nhật xong bản sao và marker cho MCP."""
    from nexgraph_engine.pipeline.refresh import clear_graph_json_stale, mark_graph_json_stale

    state_dir = out / PAGES_STATE_DIR
    generation = uuid.uuid4().hex
    generation_dir = state_dir / generation
    key = _seq_key(out)
    with _EXPORT_LOCK:
        if seq != _EXPORT_SEQ.get(key):
            return [], False
        try:
            # Cả hai đường dựng đều tạo staging ngay trong .pages, cùng hệ thống tệp.
            os.replace(stage, generation_dir)
            mark_graph_json_stale(out)
            _write_manifest(out, generation, names, stale=False)
        except OSError as exc:
            shutil.rmtree(generation_dir, ignore_errors=True)
            failure = f"Không công bố được bộ trang: {exc}"
        else:
            clear_pages_stale(out)
            json_written, error = _publish_top_level(out, generation_dir, names)
            if json_written:
                clear_graph_json_stale(out)
            with suppress(OSError):
                _cleanup_generations(state_dir, keep=generation)
            return [error] if error else [], True
    return mark_publish_failed(out, seq, failure), False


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
            from nexgraph_engine.pipeline.refresh import is_graph_json_stale

            legacy = built_with_legacy(info.path, out_dir=storage_dir)
            out = storage_dir if storage_dir is not None else ensure_safe_nexgraph_path(info.path)
            if not legacy and not is_graph_json_stale(out):
                return
            with closing(open_graph_db(info.graph_db, read_only=True)) as conn:
                store = GraphStore(conn)
                if not store.has_published_graph():
                    return
                warnings = export_project_pages(
                    store, info.path, info.name, storage=info.storage, out_dir=storage_dir,
                    id_mode="nexgraph" if legacy else "graphify",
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
