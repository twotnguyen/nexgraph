"""NG-PIPE-2 — job lập chỉ mục chạy pipeline vendor rồi nạp `graph.json` vào `graph.db`.

Luồng: chạy `extract → cluster → tree → callflow` (mỗi bước một tiến trình con, xem `runner`),
rồi nạp `graph.json` bằng `graphify_import` của #67 trong bộ nhớ staging của job (job vẫn công bố
nguyên tử như đường cũ: `stage_graph` + `publish_stage`).

Rơi về bộ trích xuất cũ (`legacy`) khi: `NEXGRAPH_PIPELINE=legacy`, hoặc job cần thứ pipeline
code-only chưa làm — thư mục con, nguồn bổ sung, tài liệu/media/cấu hình. Lý do ghi vào kết quả
job (`fallback_reason`) để người dùng biết vì sao đồ thị dựng bằng đường cũ.
"""
from __future__ import annotations

import logging
import os
import re
import shutil
import sqlite3
import tempfile
import time
import uuid
from pathlib import Path

from nexgraph_engine.analysis.export.run import write_pipeline_callflow_html, write_pipeline_graph_html
from nexgraph_engine.analysis.arch.delta import persist_arch_snapshot
from nexgraph_engine.analysis.flows.build import rebuild_flows
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import is_reparse_or_symlink
from nexgraph_engine.core.schema.db import ensure_safe_nexgraph_path
from nexgraph_engine.pipeline.legacy_indexer import ProgressEvent
from nexgraph_engine.pipeline.applied import forget_applied, is_compat_build
from nexgraph_engine.pipeline.mode import GRAPHIFY, LEGACY, pipeline_mode, prefers_legacy_for_auto
from nexgraph_engine.pipeline.rebrand import rebrand_exported
from nexgraph_engine.pipeline.runner import FULL_STEPS, run_pipeline
from nexgraph_engine.indexing.graphify_import import import_graph_json
from nexgraph_engine.indexing.db.builder import build_database_schema
from nexgraph_engine.indexing.index.discovery import is_dart_project

_ERROR_HINT = re.compile(r"AST extraction (?:incomplete|failed)|failed to extract|extract(?:ion)? error", re.I)
_FILE_IN_LINE = re.compile(r"([\w][\w./\\-]*\.[A-Za-z0-9]{1,8})\b")

#: Thư mục NexGraph luôn bỏ khi quét (`index.discovery.SKIP_DIRS`) — vendor code-only không tự bỏ,
#: nên ánh xạ sang `--exclude` (gitignore-style, mẫu không dấu `/` khớp ở mọi cấp). `.nexgraph` là
#: thư mục đầu ra của chính pipeline nên vendor đã bỏ.
logger = logging.getLogger(__name__)

DEFAULT_EXCLUDES = (
    "build", ".dart_tool", "node_modules", "dist", "__pycache__", ".venv", "venv",
    "vendor", "vendored", "third_party", "target", "coverage", "htmlcov", "__snapshots__",
    "Pods", "DerivedData", "storybook-static", "_build", "obj", "zig-out",
    ".next", ".nuxt", ".turbo", ".cache", ".pytest_cache", ".mypy_cache", ".ruff_cache",
)

#: Câu trạng thái tiếng Việt sạch cho từng bước của `FULL_STEPS` (không để lọt log thô của vendor ra UI).
STEP_MESSAGES: tuple[str, ...] = (
    "Đang trích xuất cấu trúc và ký hiệu mã nguồn…",
    "Đang gom cụm cộng đồng và phân tích liên kết…",
    "Đang dựng cây cấu trúc đồ thị…",
    "Đang dựng sơ đồ luồng gọi hàm…",
)


def exclude_args(exclude: list[str] | None = None) -> tuple[str, ...]:
    """Mẫu bỏ qua của NexGraph (mặc định + người dùng chọn) thành tham số `--exclude` của vendor."""
    return tuple(f"--exclude={pattern}" for pattern in (*DEFAULT_EXCLUDES, *(exclude or ())))


def fallback_reason(*, subdir: str | None, sources, include_docs: bool, include_media: bool,
                    include_images: bool, include_config: bool, root: Path | None = None) -> str | None:
    """Lý do đường pipeline không dùng được cho job này (`None` = dùng được).

    Dự án Dart/Flutter (`pubspec.yaml` ở gốc) dùng bộ trích xuất Tree-sitter Dart có sẵn của NexGraph
    vì bộ đọc regex của vendor không trích lời gọi hàm Dart thông thường, không phân loại `widget`/
    `class`/`method` và không đọc `pubspec.yaml` để nối `package:<tên_app>/...`.
    """
    if subdir:
        return "subdir"
    if sources is not None and sources.any():
        return "sources"
    if include_docs:
        return "include_docs"
    if include_media or include_images:
        return "include_media"
    if include_config:
        return "include_config"
    if root is not None and is_dart_project(root):
        return "dart"
    return None


def _relative_paths(line: str, root: Path) -> str:
    """Log vendor đi qua API/MCP (N2-E2-vendor-warn): gốc dự án thành `.`, thư mục nhà thành `~`."""
    for prefix, short in ((str(root), "."), (str(Path(root).resolve()), "."), (str(Path.home()), "~")):
        if prefix and prefix not in (".", "/"):
            line = line.replace(f"file://{prefix}", short).replace(prefix, short)
    return line


def step_timeout() -> float | None:
    """`NEXGRAPH_PIPELINE_TIMEOUT` (giây) cho mỗi bước; 0/không đặt = không giới hạn."""
    raw = os.environ.get("NEXGRAPH_PIPELINE_TIMEOUT")
    if not raw:
        return None
    try:
        value = float(raw)
    except ValueError:
        return None
    return value if value > 0 else None


def _strip_dot_slash(raw: str) -> str:
    rel = raw.replace("\\", "/")
    while rel.startswith("./"):
        rel = rel[2:]
    return rel


def _record_vendor_errors(store, lines: list[str]) -> list[str]:
    """Dòng lỗi vendor nhắc tới tệp có trong chỉ mục → bảng `loi_phan_tich` (không làm hỏng job)."""
    known = {row[0] for row in store.conn.execute("SELECT duong_dan_tuong_doi FROM tep")}
    recorded: list[str] = []
    for line in lines:
        if not _ERROR_HINT.search(line):
            continue
        for raw in _FILE_IN_LINE.findall(line):
            rel = _strip_dot_slash(raw)
            if rel in known:
                store.add_file_error(rel, "extract", line[:300])
                recorded.append(rel)
    if recorded:
        store.commit()
    return sorted(set(recorded))


def capture_arch_snapshot_safely(store, root: Path) -> str | None:
    """Chụp kiến trúc theo commit HEAD cho thẻ "Tua lại kiến trúc" (Lịch sử). Không có Git thì bỏ qua."""
    try:
        persist_arch_snapshot(store, root)
    except sqlite3.Error:
        raise
    except Exception as exc:  # ảnh chụp kiến trúc là phần phụ
        store.conn.rollback()
        return f"Không chụp được kiến trúc cho mốc lịch sử: {exc}"
    return None


def rebuild_flows_safely(store, root: Path) -> str | None:
    """Dựng lại `luong` sau khi nạp graph.json, cùng chính sách lỗi với bộ trích xuất cũ.

    Lỗi SQLite là lỗi thật của chỉ mục nên ném lên; lỗi khác chỉ mất phần luồng (trả câu cảnh báo).
    """
    try:
        rebuild_flows(store, root)
    except sqlite3.Error:
        raise
    except Exception as exc:  # luồng là phần phụ: không làm hỏng cả lần lập chỉ mục
        store.conn.rollback()
        return f"Không dựng được luồng: {exc}"
    return None


def build_database_schema_safely(
    store,
    root: Path,
    *,
    exclude: list[str] | None = None,
    include_globs: list[str] | None = None,
    cancel=None,
) -> str | None:
    """Trích xuất lược đồ CSDL đa nguồn (gồm `.prisma`/`.sql`/ORM/SQLite trên đĩa) trước khi `publish_stage`."""
    try:
        with store.atomic():
            build_database_schema(store, root, exclude=exclude, include_globs=include_globs, cancel=cancel)
    except sqlite3.Error:
        raise
    except Exception as exc:
        return f"Không phân tích được lược đồ CSDL: {exc}"
    return None


def publish_pipeline_artifacts(stage_dir: Path, out_dir: Path) -> None:
    """Công bố nguyên tử các tệp HTML/JSON/manifest/cache từ thư mục staging sang `out_dir` sau `publish_stage` (BUG-06).

    F3: nhóm trang chỉ được công bố khi staging có đủ `graph.json`, `graph.html`, đúng một
    `*-callflow.html` và `GRAPH_TREE.html`. Bộ trang đi qua đúng cơ chế thế hệ + `pages.json` của
    `commit_staged_pages` (một điểm chuyển bộ duy nhất), không thay từng tệp trang. Thiếu tệp hoặc
    lỗi trước khi đổi manifest thì giữ nguyên bộ cũ và ghi mốc stale; manifest/cache không phải trang
    vẫn được cập nhật.
    """
    import tempfile

    from nexgraph_engine.pipeline.pages import (
        PAGES_STATE_DIR,
        _replace_shared,
        commit_staged_pages,
        mark_publish_failed,
        next_seq,
    )

    stage = Path(stage_dir)
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    seq = next_seq(out)
    entries = sorted(stage.iterdir(), key=lambda p: p.name)
    files = [entry for entry in entries if entry.is_file() and not is_reparse_or_symlink(entry)]
    page_names = {"graph.json", "graph.html", "GRAPH_TREE.html"}
    staged_names = {entry.name for entry in files}
    staged_callflows = {name for name in staged_names if name.endswith("-callflow.html")}
    complete = page_names.issubset(staged_names) and len(staged_callflows) == 1
    page_entries = {
        entry.name: entry for entry in files
        if entry.name in page_names or entry.name.endswith("-callflow.html")
    }

    # Tệp/thư mục không phải trang (manifest, cache…) công bố như trước.
    for entry in entries:
        if is_reparse_or_symlink(entry):
            continue
        if entry.is_file() and entry.name in page_entries:
            continue
        dest = out / entry.name
        if is_reparse_or_symlink(dest):
            continue
        if entry.is_file():
            _replace_shared(entry, dest)
        elif entry.is_dir():
            if dest.exists():
                backup = out / f".{entry.name}.old-{uuid.uuid4().hex}"
                _replace_shared(dest, backup)
                try:
                    _replace_shared(entry, dest)
                except OSError:
                    if not dest.exists() and backup.exists():
                        try:
                            _replace_shared(backup, dest)
                        except OSError:
                            logger.warning("Không khôi phục được thư mục cũ %s sau khi swap lỗi", dest, exc_info=True)
                    raise
                shutil.rmtree(backup, ignore_errors=True)
            else:
                _replace_shared(entry, dest)
    if not complete:
        mark_publish_failed(out, seq, "Bộ trang Graphify chưa đầy đủ; giữ bộ hoàn chỉnh gần nhất")
        return
    state_dir = out / PAGES_STATE_DIR
    if is_reparse_or_symlink(state_dir) or (state_dir.exists() and not state_dir.is_dir()):
        mark_publish_failed(out, seq, "Thư mục thế hệ trang không hợp lệ")
        return
    state_dir.mkdir(parents=True, exist_ok=True)
    pages_stage = Path(tempfile.mkdtemp(prefix=".stage-", dir=state_dir))
    try:
        try:
            for name in sorted(page_entries):
                source = page_entries[name]
                dest = pages_stage / name
                try:
                    os.replace(source, dest)
                except OSError:
                    shutil.copy2(source, dest)
                    source.unlink(missing_ok=True)
        except OSError as exc:
            mark_publish_failed(out, seq, f"Không gom được bộ trang Graphify vào staging: {exc}")
            return
        warnings, switched = commit_staged_pages(out, seq, pages_stage, sorted(page_entries))
        for warning in warnings:
            logger.warning("Công bố trang Graphify: %s", warning)
        if not switched:
            logger.info("Bỏ qua bộ trang Graphify cũ hơn bộ đã công bố tại %s", out)
    finally:
        shutil.rmtree(pages_stage, ignore_errors=True)


def run_index_pipeline(store, root: Path, *, exclude: list[str] | None = None,
                       on_event, cancel, out_dir: Path | None = None,
                       stage_out: Path | None = None, force: bool = False,
                       workers: int | None = None, whisper_model: str | None = None,
                       include_globs: list[str] | None = None) -> dict | None:
    """Chạy pipeline + nạp chỉ mục trong `store` (bản staging của job).

    Mọi tệp đầu ra của pipeline (`graph.json`, `graph.html`, `GRAPH_TREE.html`, `*-callflow.html`,
    `manifest.json`) được dựng trong thư mục staging (`stage_out` hoặc thư mục tạm nội bộ) để không bao
    giờ ghi đè trang đang phục vụ khi job bị huỷ/lỗi trước `publish_stage` (BUG-06).

    Trả dict kết quả job, hoặc `None` khi đã huỷ / vendor lỗi — cả hai trường hợp đều đã phát
    sự kiện kết thúc qua `on_event` để `JobManager` không công bố đồ thị dở.
    """
    root = Path(root).resolve()
    out = Path(out_dir).resolve() if out_dir is not None else ensure_safe_nexgraph_path(root)
    out.mkdir(parents=True, exist_ok=True)
    owns_stage = stage_out is None
    if stage_out is None:
        work_out = Path(tempfile.mkdtemp(prefix=".pipeline-stage-", dir=out))
    else:
        work_out = Path(stage_out).resolve()
    work_out.mkdir(parents=True, exist_ok=True)
    started = time.perf_counter()
    mono_start = time.monotonic()
    total = len(FULL_STEPS)
    phase_timings: dict[str, dict[str, object]] = {
        "structure": {"queued_at": mono_start, "started_at": mono_start, "finished_at": None, "status": "running", "waiting": False},
        "resolve": {"queued_at": mono_start, "started_at": None, "finished_at": None, "status": "queued", "waiting": True},
    }

    def progress(done: int, steps_total: int, _message: str) -> None:
        # Chỉ báo số bước kèm câu trạng thái NexGraph tự đặt. Dòng thô của vendor (cảnh báo phiên bản
        # skill, danh sách tệp không có ký hiệu…) ở lại `vendor_warnings`, không thành `message`.
        now_mono = time.monotonic()
        if done >= 2 and phase_timings["resolve"]["started_at"] is None:
            phase_timings["structure"]["finished_at"] = now_mono
            phase_timings["structure"]["status"] = "done"
            phase_timings["resolve"]["started_at"] = now_mono
            phase_timings["resolve"]["status"] = "running"
            phase_timings["resolve"]["waiting"] = False
        step_msg = STEP_MESSAGES[done] if 0 <= done < len(STEP_MESSAGES) else None
        on_event(ProgressEvent("structure" if done < 2 else "resolve", done, steps_total, step_msg))

    try:
        extra = list(exclude_args(exclude))
        if force:
            extra.append("--force")
        if workers is not None and workers >= 1:
            extra.append(f"--max-workers={workers}")
        env_overrides = {"GRAPHIFY_WHISPER_MODEL": whisper_model} if whisper_model else None
        result = run_pipeline(root, work_out, steps=FULL_STEPS, on_progress=progress, cancel=cancel,
                              extra_args=extra, timeout=step_timeout(), env_overrides=env_overrides)
        if result.cancelled:
            now_mono = time.monotonic()
            for entry in phase_timings.values():
                if entry["status"] in ("queued", "running"):
                    entry["status"] = "cancelled"
                    entry["finished_at"] = now_mono
                    entry["waiting"] = False
            on_event(ProgressEvent("cancelled", 0, 0))
            return None
        graph_json = work_out / "graph.json"
        if not result.ok or not graph_json.is_file():
            now_mono = time.monotonic()
            for entry in phase_timings.values():
                if entry["status"] in ("queued", "running"):
                    entry["status"] = "failed"
                    entry["finished_at"] = now_mono
                    entry["waiting"] = False
            on_event(ProgressEvent("error", 0, 0, result.message() or "Pipeline không tạo được graph.json"))
            return None

        now_mono = time.monotonic()
        if phase_timings["structure"]["finished_at"] is None:
            phase_timings["structure"]["finished_at"] = now_mono
            phase_timings["structure"]["status"] = "done"
        if phase_timings["resolve"]["started_at"] is None:
            phase_timings["resolve"]["started_at"] = now_mono
            phase_timings["resolve"]["status"] = "running"
            phase_timings["resolve"]["waiting"] = False
        on_event(ProgressEvent("resolve", total, total, "Đang nạp đồ thị vào chỉ mục"))
        import_kwargs: dict = {"exclude": exclude}
        if include_globs:
            import_kwargs["include_globs"] = include_globs
        report = import_graph_json(store, root, graph_json, **import_kwargs)
        store.set_include_globs(include_globs)
        # Trích xuất lược đồ DB từ đĩa (`.sql`/`.prisma`/ORM/SQLite) cả trên đường Graphify trước khi công bố.
        db_warning = build_database_schema_safely(
            store, root, exclude=exclude, include_globs=include_globs, cancel=cancel,
        )
        # Đường cũ dựng luồng sau bước phân giải; bộ nạp #67 không làm, thiếu thì list_flows/trace_flow rỗng.
        flow_warning = rebuild_flows_safely(store, root)
        snap_warning = capture_arch_snapshot_safely(store, root)
        # Dựng lại graph.html (đủ toàn bộ cộng đồng + legend) và *-callflow.html (cộng đồng thật, tiếng Việt) từ SQLite.
        page_warnings: list[str] = []
        try:
            write_pipeline_graph_html(store, work_out, root.name, lang="vi")
        except Exception as exc:
            page_warnings.append(f"Không dựng lại được graph.html đủ cộng đồng: {exc}")
        try:
            write_pipeline_callflow_html(store, work_out, root.name, lang="vi")
        except Exception as exc:
            page_warnings.append(f"Không dựng lại được trang luồng gọi: {exc}")
        rebrand_exported(work_out)  # ADR 0025: tên hiển thị trong báo cáo/trang HTML, không đổi id/đường dẫn

        if owns_stage:
            # Gọi trực tiếp ngoài JobManager: chỉ công bố ra `out` sau khi mọi bước đã hoàn tất.
            forget_applied(root, out_dir=out)
            publish_pipeline_artifacts(work_out, out)

        vendor_lines = [line for step in result.steps for line in step.tail]
        errors = _record_vendor_errors(store, vendor_lines)
        warnings = [_relative_paths(line, root) for line in
                    (*result.warnings, *page_warnings, *([db_warning] if db_warning else []),
                     *([flow_warning] if flow_warning else []),
                     *([snap_warning] if snap_warning else []), *vendor_lines[-10:])]
        seconds = round(time.perf_counter() - started, 3)
        now_mono = time.monotonic()
        phase_timings["resolve"]["finished_at"] = now_mono
        phase_timings["resolve"]["status"] = "done"
        # Số nút/cạnh nằm trong kết quả job; UI tự dựng câu theo ngôn ngữ đang chọn.
        on_event(ProgressEvent("done", total, total))
        real_files = max(0, report.files - (1 if store.file_record(EXTERNAL_FILE) is not None else 0))
        return {
            "pipeline": GRAPHIFY, "fallback_reason": None,
            "files": real_files, "nodes": report.nodes, "edges": report.edges,
            "communities": report.communities, "tested_by": report.tested_by,
            "seconds": seconds, "import_seconds": report.seconds,
            "files_skipped": 0, "skipped": {}, "workers_effective": workers if (workers and workers >= 1) else 1,
            "fallback_serial": False,
            "parallel_files": 0, "serial_files": 0, "unreadable_paths": [], "unreadable_count": 0,
            "vendor_warnings": warnings[-20:], "vendor_file_errors": errors,
            "phase_timings": phase_timings,
        }
    finally:
        if owns_stage:
            shutil.rmtree(work_out, ignore_errors=True)


def choose_index_pipeline(
    root: Path,
    *,
    subdir: str | None,
    sources,
    include_docs: bool,
    include_media: bool,
    include_images: bool,
    include_config: bool,
    exclude: list[str] | None = None,
    graphify_compat: bool | None = None,
    out_dir: Path | None = None,
) -> tuple[str, str | None, bool]:
    """Chọn đường lập chỉ mục cho job đầy đủ (P1).

    Trả về `(pipeline, fallback_reason, compat_marker)`:
    - `NEXGRAPH_PIPELINE=legacy`: ép đường nhóm (`fallback_reason="env_legacy"`).
    - `NEXGRAPH_PIPELINE=graphify` hoặc `graphify_compat=True` (hoặc giữ mốc compat cũ khi `graphify_compat is None`):
      chạy Graphify nếu không có `fallback_reason`, ngược lại rơi về đường nhóm kèm lý do.
    - Chế độ kết hợp mặc định (`auto`, không bật compat): chọn đường nhóm khi không có ngôn ngữ ngoài
      hoặc tệp `FULL_SUPPORT` (TS/JS/Python/C#/Dart) chiếm đa số (≥ 50%); khi ngôn ngữ ngoài chiếm ưu thế
      (vd: kho Go/Rust có vài script `.py`) → chạy Graphify (trừ khi có `fallback_reason`).
    """
    mode = pipeline_mode()
    if mode == LEGACY:
        return LEGACY, "env_legacy", False

    want_compat = is_compat_build(root, out_dir=out_dir) if graphify_compat is None else bool(graphify_compat)
    fb = fallback_reason(
        subdir=subdir, sources=sources, include_docs=include_docs, include_media=include_media,
        include_images=include_images, include_config=include_config, root=root,
    )
    if mode == GRAPHIFY or want_compat:
        if fb is None:
            return GRAPHIFY, None, bool(want_compat)
        return LEGACY, fb, False

    if prefers_legacy_for_auto(root, exclude=exclude):
        return LEGACY, None, False
    if fb is not None:
        return LEGACY, fb, False
    return GRAPHIFY, None, False


def legacy_result(index_result: dict, reason: str | None) -> dict:
    """Kết quả job của đường nhóm: ghi rõ đường đã chạy và lý do rơi về nếu có (None khi là mặc định P1)."""
    return {**index_result, "pipeline": LEGACY, "fallback_reason": reason}


def current_mode() -> str:
    return pipeline_mode()
