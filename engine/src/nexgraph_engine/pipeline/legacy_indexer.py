"""Lập chỉ mục hai giai đoạn: đọc cấu trúc rồi phân giải tham chiếu."""
from __future__ import annotations

import logging
import os
import sqlite3
import threading
import time
from collections.abc import Callable, Sequence
from concurrent.futures import ProcessPoolExecutor, wait
from concurrent.futures.process import BrokenProcessPool
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from nexgraph_engine.indexing.docs.secrets import redact_doc_secrets

from nexgraph_engine.pipeline.clustering import detect_communities
from nexgraph_engine.indexing.cross_layer import (
    enrich_di_bindings,
    link_config_and_orm,
    link_framework_patterns,
    link_http_routes_in_store,
)
from nexgraph_engine.indexing.dart.extractor import FileExtraction, extract_dart
from nexgraph_engine.core.ids import REPOSITORY_ID, directory_node_id, file_node_id
from nexgraph_engine.indexing.docs import media
from nexgraph_engine.indexing.docs.extract import extract_document
from nexgraph_engine.indexing.docs.text import doc_text
from nexgraph_engine.indexing.index.extra_sources import ExtraSources, ingest_sources
from nexgraph_engine.indexing.graphify_ids import compute_id_graphify
from nexgraph_engine.indexing.index.discovery import (
    DOC_LANGUAGES,
    DiscoveredFile,
    discover,
    is_batch_language,
    normalize_include_globs,
    sha256_file,
)
from nexgraph_engine.indexing.index.tested_by import derive_tested_by
from nexgraph_engine.indexing.db.builder import build_database_schema
from nexgraph_engine.analysis.arch.delta import persist_arch_snapshot
from nexgraph_engine.analysis.flows.build import rebuild_flows
from nexgraph_engine.indexing.index.generic import extract_generic
from nexgraph_engine.indexing.index.batch_calls import batch_cross_file_calls
from nexgraph_engine.indexing.index.call_order import apply_call_order_to_store
from nexgraph_engine.indexing.index.generic import reset_cache_root
from nexgraph_engine.indexing.index.resolver import _package_name, resolve_references
from nexgraph_engine.indexing.index.source_state import RACY_SECONDS, ZERO_SHA, _git_head, compute_resolution_inputs_digest
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node, RunState, UnresolvedRef

logger = logging.getLogger(__name__)


COMMIT_EVERY = 100
EXTRACTION_BATCH_SIZE = 16
WORKER_PROGRESS_TIMEOUT_SECONDS = 20  # hạn nền cho một lô nhỏ (giữ nguyên hành vi cũ)
BATCH_DEADLINE_SECONDS_PER_MB = 60   # cộng thêm theo khối lượng: 60 s mỗi MB CẦN PARSE của lô
# Trần hạn lô. Không có trần thì lô chứa tệp lớn đòi 27–105 phút (review-53: lô 104,8 MB của
# codebase-memory-mcp → 6.290 s) — đúng ca watchdog sinh ra để chặn thì index đứng im, người dùng chỉ
# thấy "đang phân tích" không nhúc nhích. 300 s = 5 × FILE_EXTRACT_TIMEOUT_SECONDS: đủ cho một lô 5 MB
# byte thật sự phải parse (đo PERF-L: ~20–25 ms/KB ⇒ 60 s/MB là biên rộng ~2,4×), vượt mức đó thì chờ
# thêm không còn ích gì bằng đưa các tệp nghi treo sang đường từng-tệp có hạn riêng.
MAX_BATCH_DEADLINE_SECONDS = 300
# Ngôn ngữ chỉ băm để lấy FileRec rồi trả nút tệp, KHÔNG parse nội dung (extract_file). Byte của chúng
# không được cộng vào hạn lô parser (review-64 I1: PNG 6,7 MB kéo lô 15 tệp mã từ 20 s lên 300 s).
# `media` không có ở đây vì luôn chạy đơn luồng (`index_workers`) nên không đi qua hạn lô.
HASH_ONLY_LANGUAGES = frozenset({"image"})
FILE_EXTRACT_TIMEOUT_SECONDS = 60  # fallback tuần tự: quá hạn một tệp thì bỏ qua tệp đó
IS_WINDOWS = os.name == "nt"


@dataclass(frozen=True)
class ProgressEvent:
    state: Literal["structure", "resolve", "done", "cancelled", "error"]
    files_done: int
    files_total: int
    message: str | None = None


@dataclass(frozen=True)
class RunResult:
    run_id: int
    state: RunState
    nodes: int
    edges: int
    unresolved: int
    seconds: float
    files_skipped: int = 0  # tệp sinh tự động bị discovery bỏ (bundle/dense) — PERF-L mục 3
    workers_effective: int = 1  # số worker thật sự xử lý phần lớn tệp (PERF-L mục 4)
    fallback_serial: bool = False  # đã rơi về 1 worker dù chạy được song song
    # Số tệp theo từng đường — `workers_effective` một mình là số thô (review-53 Minor 2). `parallel_files`
    # là tệp đọc qua lô song song; `serial_files` là tệp phải đọc từng-tệp VÌ lô quá hạn/pool hỏng khi
    # đáng lẽ chạy song song (workers == 1 thì cả lần chạy là tuần tự theo thiết kế nên để 0).
    parallel_files: int = 0
    serial_files: int = 0


# E10 mục 2 (A3b-P3): chỉ báo "song song gián đoạn" khi phần đọc từng-tệp đáng kể — 16/5.644 tệp (0,3 %)
# chạy tuần tự ở cuối không đáng làm người dùng tưởng cả bảng 8 worker đã hỏng. Log/telemetry luôn ghi đủ.
SERIAL_FALLBACK_NOTICE_MIN_FILES = 200
SERIAL_FALLBACK_NOTICE_MIN_RATIO = 0.05


def serial_fallback_is_noticeable(serial_files: int, total: int, *, pool_broken: bool = False) -> bool:
    """Phần đọc từng-tệp có đáng hiện banner cho người dùng không.

    `pool_broken`: không tạo/gửi được pool song song (lỗi hệ thống lặp lại) — mọi tệp còn lại phải đi
    đường từng-tệp nên luôn báo, kể cả dự án nhỏ. Không đổi cơ chế chống treo của #53: chỉ ngưỡng báo.
    """
    if serial_files <= 0:
        return False
    if pool_broken:
        return True
    return serial_files > SERIAL_FALLBACK_NOTICE_MIN_FILES or serial_files > total * SERIAL_FALLBACK_NOTICE_MIN_RATIO


def index_workers(n_files: int, include_media: bool, requested: int | None = None) -> int:
    # Media/ít tệp luôn chạy đơn luồng: override không được trả sớm bỏ qua điều kiện này.
    if n_files < 200 or include_media:
        return 1
    if requested:  # số tiến trình người dùng chọn trong Tuỳ chọn index (W2)
        return requested
    override = os.environ.get("NEXGRAPH_INDEX_WORKERS")
    if override:
        try:
            val = int(override)
            if val >= 1:
                return val
        except ValueError:
            pass
    # Windows spawn có thể trì hoãn cả lô đầu đến hết timeout; đọc ngay trong tiến trình engine mặc định.
    if IS_WINDOWS:
        return 1
    cpus = os.cpu_count() or 1
    if cpus <= 2:
        return 1
    return min(cpus - 1, 8)


def _extract_one(root: Path, f: DiscoveredFile, transcript_dir: Path | None) -> ExtractedFile:
    return extract_file(root, f, transcript_dir=transcript_dir, cancel=None)


def batch_timeout_seconds(batch: Sequence[DiscoveredFile]) -> float:
    """Hạn chờ một lô trích xuất, theo khối lượng CẦN PARSE của lô, có trần (PERF-L mục 2, review-53 I1).

    Hạn cố định 20 s đúng cho lô 16 tệp nhỏ (~150 KB, xong trong 1–2 s) nhưng quá ngắn khi lô chứa một tệp
    lớn: `apps/daemon/src/server.ts` 846 KB một mình ~21 s, nên cả lô vượt hạn oan. Nền 20 s giữ nguyên hành
    vi với lô nhỏ; cộng 60 s mỗi MB để lô 1 MB có hạn ~60 s (open-design không còn kích hoạt nhầm).

    Chỉ cộng byte tệp thật sự phải parse. Tệp `oversized` và ảnh (`HASH_ONLY_LANGUAGES`) chỉ được băm rồi
    trả về nút tệp, không parse — cộng byte của chúng chỉ làm hạn dài vô ích (lô 104,8 MB của
    codebase-memory-mcp: hạn 105 phút cho 0,4 MB thật; lô 15 tệp mã + 1 PNG 6,7 MB: 300 s thay vì 20 s —
    review-64 I1). Trần `MAX_BATCH_DEADLINE_SECONDS` chặn nốt phần đuôi: chờ quá 300 s không còn ích gì
    bằng đưa tệp nghi treo sang đường từng-tệp.
    """
    parsed_mb = sum(f.size for f in batch
                    if not f.oversized and f.language not in HASH_ONLY_LANGUAGES) / 1_000_000
    return max(WORKER_PROGRESS_TIMEOUT_SECONDS,
               min(BATCH_DEADLINE_SECONDS_PER_MB * parsed_mb, MAX_BATCH_DEADLINE_SECONDS))


def _extract_batch(root: Path, files: list[DiscoveredFile], transcript_dir: Path | None) -> list[ExtractedFile]:
    return [_extract_one(root, f, transcript_dir) for f in files]


def extraction_batches(files: Sequence[DiscoveredFile]) -> list[list[int]]:
    """Chia lô theo LPT (Longest Processing Time first), cân theo byte (PERF-L mục 4).

    Lô theo thứ tự đường dẫn từng đặt `apps/daemon/src/server.ts` (846 KB, ~21 s) ở lô thứ 45: nó vừa là
    đường tới hạn của cả lần index vừa là lô dễ vượt hạn watchdog nhất. Ở đây tệp lớn nhất đứng đầu lô 0
    rồi chia **vòng tròn** sang các lô khác, nên lô đầu nặng nhất chỉ chứa 1 tệp lớn thay vì dồn cả 16 tệp
    lớn vào một lô (dồn lô làm một worker chạy lâu hơn hẳn phần còn lại — đo trên nexgraph: chậm thêm 5,5 s).
    """
    if not files:
        return []
    order = sorted(range(len(files)), key=lambda i: files[i].size, reverse=True)
    count = (len(order) + EXTRACTION_BATCH_SIZE - 1) // EXTRACTION_BATCH_SIZE
    batches: list[list[int]] = [[] for _ in range(count)]
    for position, index in enumerate(order):
        batches[position % count].append(index)  # chia vòng tròn: mỗi lô nhận tệp lớn thứ k×count + lô
    return batches


def _kill_pool(executor: ProcessPoolExecutor) -> None:
    """Dừng tiến trình con đang treo rồi đóng executor (Python 3.12 chưa có terminate_workers())."""
    for process in list((executor._processes or {}).values()):
        with suppress(OSError):
            process.terminate()
    executor.shutdown(wait=False, cancel_futures=True)



@dataclass(frozen=True)
class ExtractedFile:
    """Kết quả đọc và trích xuất một tệp; `nodes[0]` luôn là nút tệp."""
    rec: FileRec
    nodes: list[Node]
    edges: list[Edge]
    refs: list[UnresolvedRef]
    bindings: dict[str, dict[str, str]]
    errors: list[tuple[str, str]]


def extract_file(root: Path, f: DiscoveredFile, *, transcript_dir: Path | None = None,
                 cancel: threading.Event | None = None,
                 whisper_model: str | None = None,
                 god_nodes: Sequence[str] | None = None) -> ExtractedFile:
    """Đọc và trích xuất một tệp (dùng chung cho lập chỉ mục đầy đủ và cập nhật tăng dần). Không ghi CSDL."""
    path = f.location(root)
    try:
        sha = sha256_file(path)
        # Media/ảnh chỉ cần mã băm (đã đọc theo luồng); không nạp tệp tới 500 MB vào RAM (ảnh: E10).
        source = None if f.oversized or f.language in ("media", "image") else path.read_bytes()
        read_error = None
    except OSError as exc:
        sha, source, read_error = "0" * 64, None, f"Không đọc được tệp: {exc}"
    # Băm ngay sau lần ghi (cùng giây) thì chưa chắc là bản cuối: ghi mtime 0 để lần sau băm lại (như git).
    rec = FileRec(f.rel_path, f.language, f.size, f.mtime if time.time() - f.mtime >= RACY_SECONDS else 0, sha, f.is_test)
    file_node = Node(id=file_node_id(f.rel_path), kind=NodeKind.FILE, label=f.rel_path.rsplit("/", 1)[-1],
                     qualified_name=f.rel_path, file=f.rel_path, is_test=f.is_test,
                     id_graphify=compute_id_graphify(f.rel_path, f.rel_path, NodeKind.FILE))
    if f.oversized:
        return ExtractedFile(rec, [file_node], [], [], {}, [("oversized", f"{f.size} byte vượt giới hạn")])
    if read_error or (source is None and f.language not in ("media", "image")):
        return ExtractedFile(rec, [file_node], [], [], {}, [("read", read_error or "Không đọc được tệp")])
    if f.language in ("image", "prisma"):  # ảnh chỉ có nút tệp (W9); `.prisma` do `indexing.db` trích bảng & cột
        return ExtractedFile(rec, [file_node], [], [], {}, [])
    try:
        if f.language in DOC_LANGUAGES:
            if f.language == "media":
                if transcript_dir is None or not media.has_whisper():
                    return ExtractedFile(rec, [file_node], [], [], {}, [("extract", media.MISSING_WHISPER)])
                text = media.transcript_for(
                    path, sha, transcript_dir, cancel=cancel,
                    whisper_model=whisper_model, god_nodes=god_nodes,
                )
            elif f.language == "google_workspace":
                if transcript_dir is None:
                    return ExtractedFile(rec, [file_node], [], [], {}, [("extract", "Thiếu thư mục lưu nội dung đã xuất")])
                text = media.google_text(path, sha, transcript_dir)
            else:
                text = doc_text(path, f.language)
            # Che secret ngay khi vào đồ thị: tiêu đề/mục chép vào nhãn nút, và cùng chữ này được gửi LLM (GFY-08).
            fallback = f"Bản chép lời {Path(f.rel_path).stem}" if f.language == "media" else None
            x: FileExtraction = extract_document(f.rel_path, redact_doc_secrets(text), file_id=file_node.id,
                                                 fallback_label=fallback)
        elif f.language == "dart":
            assert source is not None
            x = extract_dart(f.rel_path, source, is_test=f.is_test)
        else:
            x = extract_generic(root, f.rel_path, f.language, is_test=f.is_test)
    except Exception as exc:  # lỗi trích xuất một tệp không được dừng cả job
        logger.warning("Không trích xuất được %s", f.rel_path, exc_info=True)
        return ExtractedFile(rec, [file_node], [], [], {}, [("extract", f"{type(exc).__name__}: {exc}")])
    return ExtractedFile(rec, [file_node, *x.nodes], list(x.edges), list(x.refs), dict(x.bindings), list(x.errors))


class Indexer:
    def __init__(self, store: GraphStore, root: Path, *, on_progress: Callable[[ProgressEvent], None],
                 cancel: threading.Event, subdir: str | None = None, exclude: list[str] | None = None,
                 include_docs: bool = False, include_media: bool = False, transcript_dir: Path | None = None,
                 include_config: bool = False, workers: int | None = None, force: bool = False,
                 sources_dir: Path | None = None, sources: ExtraSources | None = None,
                 include_images: bool = False, whisper_model: str | None = None,
                 include_globs: list[str] | None = None) -> None:
        self.store, self.root, self.on_progress, self.cancel = store, Path(root), on_progress, cancel
        self.sources = sources
        self.subdir, self.exclude = subdir, exclude or []
        self.include_globs = normalize_include_globs(include_globs)
        self.include_docs, self.include_media, self.transcript_dir = include_docs, include_media, transcript_dir
        self.include_config, self.workers, self.force = include_config, workers, force
        self.include_images = include_images
        self.whisper_model = whisper_model
        self.sources_dir = sources_dir
        self._file_errors: list[tuple[str, str, str]] = []  # (tệp, loại, chi tiết) để báo cho người dùng
        self._skip_stats: dict[str, int] = {}  # tệp bị discovery bỏ, theo lý do (bundle/dense)
        self._workers_effective = 1
        self._fallback_serial = False
        self._parallel_files = 0
        self._serial_files = 0
        self._unreadable: list[str] = []  # (A1 F6) thư mục/tệp không đọc được khi quét

    @property
    def unreadable_paths(self) -> list[str]:
        """Đường dẫn tương đối của thư mục/tệp không đọc được khi quét, không trùng, theo thứ tự gặp."""
        return list(dict.fromkeys(self._unreadable))

    def _run_cross_layer_linkers(self, store: GraphStore) -> None:
        for linker_name, linker_fn in (
            ("framework", lambda: link_framework_patterns(store, self.root)),
            ("http_routes", lambda: link_http_routes_in_store(store, self.root)),
            ("config_orm", lambda: link_config_and_orm(store, self.root)),
            ("channels", lambda: _link_cross_service_channels_in_store(store, self.root)),
        ):
            try:
                linker_fn()
                store.commit()
            except sqlite3.Error:
                raise
            except Exception as exc:
                store.conn.rollback()
                logger.warning("Liên kết xuyên tầng (%s) gặp lỗi: %s", linker_name, exc, exc_info=True)

    def _resolve_phase(self, run_id: int, files: list[DiscoveredFile], total: int) -> bool:
        """Pha 2 (phân giải tham chiếu, CSDL, liên kết xuyên tầng, luồng, cụm); trả `False` nếu đã bị hủy."""
        store = self.store
        steps: tuple[Callable[[], Any], ...] = (
            lambda: add_batch_calls(
                store,
                self.root,
                [(f.rel_path, f.language) for f in files if is_batch_language(f.language) and not f.oversized],
                cancel=self.cancel,
            ),
            self._run_di_and_refs,
            self._run_call_order_step,
            lambda: derive_tested_by(store),
            lambda: self._run_db_schema_step(run_id, total),
            lambda: self._run_cross_layer_linkers(store),
            lambda: self._run_optional_resolve_step(total, lambda: rebuild_flows(store, self.root), "Không dựng được luồng"),
            lambda: self._run_optional_resolve_step(total, lambda: detect_communities(store), "Không phát hiện được cụm"),
            lambda: self._run_optional_resolve_step(total, lambda: persist_arch_snapshot(store, self.root), "Không chụp được kiến trúc"),
        )
        for step in steps:
            if self.cancel.is_set():
                return False
            step()
        return not self.cancel.is_set()

    def _run_di_and_refs(self) -> None:
        with suppress(Exception):
            enrich_di_bindings(self.store, self.root)
        if self.cancel.is_set():
            return
        pubspec = self.root / "pubspec.yaml"
        name = _package_name(pubspec.read_text(encoding="utf-8", errors="replace") if pubspec.is_file() else None)
        resolve_references(self.store, package_name=name)

    def _run_call_order_step(self) -> None:
        try:
            apply_call_order_to_store(self.store, self.root)
            self.store.commit()
        except sqlite3.Error:
            raise
        except Exception as exc:
            self.store.conn.rollback()
            logger.warning("Phân tích thứ tự thực thi CALLS gặp lỗi: %s", exc, exc_info=True)

    def _run_db_schema_step(self, run_id: int, total: int) -> None:
        try:
            build_database_schema(
                self.store,
                self.root,
                run_id=run_id,
                subdir=self.subdir,
                exclude=self.exclude,
                include_globs=self.include_globs or None,
                postgres_dsn=self.sources.postgres_dsn if self.sources is not None else None,
                cancel=self.cancel,
            )
            self.store.commit()
        except sqlite3.Error:
            raise
        except Exception as exc:
            self.store.conn.rollback()
            self.on_progress(ProgressEvent("resolve", total, total, f"Không phân tích được lược đồ CSDL: {exc}"))

    def _run_optional_resolve_step(self, total: int, fn: Callable[[], Any], err_prefix: str) -> None:
        try:
            fn()
        except sqlite3.Error:
            raise
        except Exception as exc:
            self.store.conn.rollback()
            self.on_progress(ProgressEvent("resolve", total, total, f"{err_prefix}: {exc}"))

    def run(self) -> RunResult:
        t0 = time.time()
        store = self.store
        run_id = store.begin_run(commit_sha=_git_head(self.root), subdir=self.subdir, exclude=self.exclude,
                                 include_docs=self.include_docs, include_media=self.include_media,
                                 include_config=self.include_config, include_images=self.include_images)
        total = 0
        try:
            resolution_digest = compute_resolution_inputs_digest(self.root)
            files = list(discover(self.root, subdir=self.subdir, exclude=self.exclude,
                                  include_docs=self.include_docs, include_media=self.include_media,
                                  include_config=self.include_config, sources_dir=self.sources_dir,
                                  unreadable=self._unreadable,
                                  skip_stats=self._skip_stats, include_images=self.include_images,
                                  include_globs=self.include_globs or None))
            store.set_include_globs(self.include_globs)
            if self.force:
                reset_cache_root()
            total = len(files)
            store.set_run_state(run_id, "cau_truc", files_done=0, files_total=total)
            store.clear_graph()
            self.on_progress(ProgressEvent("structure", 0, total))
            if not self._structure(run_id, files):
                return self._finish(run_id, "huy", t0, ProgressEvent("cancelled", 0, total))
            if self._should_abort_all_failed(total):
                # Không đọc được tệp nào: công bố đồ thị rỗng là nói dối người dùng, phải báo lỗi.
                message = self._failure_message() or f"Không đọc được tệp nào trong {total} tệp"
                store.conn.rollback()
                store.set_run_state(run_id, "loi", error=message)
                store.commit()
                self.on_progress(ProgressEvent("error", 0, 0, message))
                return self._result(run_id, "loi", t0)
            if self.sources is not None and self.sources.any():
                self.on_progress(ProgressEvent("structure", total, total, "Đang đọc nguồn bổ sung"))
                ingest_sources(store, run_id, self.root, self.sources, subdir=self.subdir, exclude=self.exclude,
                               cancel=self.cancel)
            store.set_run_state(run_id, "phan_giai", files_done=total)
            self.on_progress(ProgressEvent("resolve", total, total))
            if not self._resolve_phase(run_id, files, total):
                return self._finish(run_id, "huy", t0, ProgressEvent("cancelled", total, total))
            store.snapshot_baseline()
            store.set_run_state(run_id, "hoan_tat", files_done=total, resolution_inputs_digest=resolution_digest)
            self.on_progress(ProgressEvent("done", total, total, self._failure_message()))
            return self._result(run_id, "hoan_tat", t0)
        except Exception as exc:  # không để job làm sập engine; ghi lỗi vào lần lập chỉ mục
            if self.cancel.is_set():
                return self._finish(run_id, "huy", t0, ProgressEvent("cancelled", 0, total))
            store.conn.rollback()
            store.set_run_state(run_id, "loi", error=f"{type(exc).__name__}: {exc}")
            self.on_progress(ProgressEvent("error", 0, 0, str(exc)))
            return self._result(run_id, "loi", t0)

    def _should_abort_all_failed(self, total: int) -> bool:
        """Chỉ huỷ job khi toàn bộ tệp lỗi VÀ không có nút tệp nào hoặc mọi tệp đều lỗi đọc đĩa (`read`).

        Khi nút `file` đã được tạo nhưng grammar AST bị chính sách HĐH chặn (vd dự án thuần Dart trên
        Windows bị chặn `tree_sitter_dart`), vẫn công bố đồ thị mức tệp kèm `loi_phan_tich` để người dùng
        mở được Workspace (Zero Dead-End).
        """
        if not total:
            return False
        failed_files = {rel for rel, _k, _d in self._file_errors}
        if len(failed_files) < total:
            return False
        file_nodes = self.store.stats()["nodes_by_kind"].get(NodeKind.FILE.value, 0)
        if file_nodes == 0:
            return True
        read_failed_files = {rel for rel, kind, _d in self._file_errors if kind == "read"}
        return len(read_failed_files) >= total

    def _failure_message(self) -> str | None:
        """Câu cảnh báo cho người dùng khi một phần tệp không đọc/trích xuất được hoặc bị bỏ qua khi quét."""
        parts: list[str] = []
        if self._file_errors:
            files = list(dict.fromkeys(rel for rel, _k, _d in self._file_errors))
            first_rel, _kind, detail = self._file_errors[0]
            parts.append(f"{len(files)} tệp không đọc được hoặc lỗi trích xuất (ví dụ {first_rel}: {detail})")
        unreadable = self.unreadable_paths
        if unreadable:
            parts.append(f"{len(unreadable)} mục không đọc được khi quét (ví dụ {unreadable[0]})")
        return "; ".join(parts) or None

    # ------------------------------------------------------------------------------------------------
    def _finish(self, run_id: int, state: RunState, t0: float, event: ProgressEvent) -> RunResult:
        self.store.commit()
        self.store.set_run_state(run_id, state)
        self.on_progress(event)
        return self._result(run_id, state, t0)

    def _result(self, run_id: int, state: RunState, t0: float) -> RunResult:
        s = self.store.stats()
        return RunResult(run_id, state, sum(s["nodes_by_kind"].values()), sum(s["edges_by_type"].values()),
                         s["unresolved"], time.time() - t0, sum(self._skip_stats.values()),
                         self._workers_effective, self._fallback_serial,
                         self._parallel_files, self._serial_files)

    def skipped_files(self) -> dict[str, int]:
        """Số tệp discovery đã bỏ theo lý do (`bundle`, `dense`) — vào kết quả job (PERF-L mục 3)."""
        return dict(self._skip_stats)

    def _drain_completed_futures(
        self,
        futures: dict[int, Any],
        batches: list[list[int]],
        files: list[DiscoveredFile],
        consume: Callable[[DiscoveredFile, ExtractedFile], None],
    ) -> tuple[bool, int]:
        """Nhặt kết quả các lô đã xong trong pool vừa bỏ; trả `(cancelled, drained_file_count)`."""
        drained = 0
        for b in list(futures):
            finished = futures[b]
            if not finished.done() or finished.cancelled():
                continue
            try:
                extracted_batch = finished.result()
            except (BrokenProcessPool, OSError, RuntimeError):
                continue  # pool hỏng: lô này không có kết quả, gửi lại vòng sau
            for k, extracted in enumerate(extracted_batch):
                if self.cancel.is_set():
                    return True, drained
                consume(files[batches[b][k]], extracted)
            del futures[b]
            drained += len(batches[b])
        return False, drained

    def _run_pool_epoch(
        self,
        executor: ProcessPoolExecutor,
        pending: list[int],
        batches: list[list[int]],
        files: list[DiscoveredFile],
        workers: int,
        consume: Callable[[DiscoveredFile, ExtractedFile], None],
        consumed_ref: Callable[[], int],
        total: int,
        suspects: list[int],
    ) -> tuple[bool, int, bool, bool, int, dict[int, Any]]:
        """Chạy một vòng đời pool: trả `(cancelled, batch_files, crashed, submit_failed, abandoned, futures)`."""
        futures: dict[int, Any] = {}
        started: dict[int, float] = {}
        crashed = submit_failed = False
        abandoned = batch_files = 0
        while (pending or futures) and not self.cancel.is_set():
            try:
                while pending and len(futures) < workers:
                    b = pending.pop(0)
                    try:
                        futures[b] = executor.submit(
                            _extract_batch, self.root, [files[i] for i in batches[b]], self.transcript_dir
                        )
                    except (BrokenProcessPool, OSError, RuntimeError):
                        pending.insert(0, b)
                        raise
                    started[b] = time.monotonic()
            except (BrokenProcessPool, OSError, RuntimeError):
                submit_failed = True
                break
            wait(list(futures.values()), timeout=0.2)
            for b in list(futures):
                future = futures[b]
                if future.done():
                    try:
                        extracted_batch = future.result()
                    except (BrokenProcessPool, OSError, RuntimeError):
                        if self.cancel.is_set():
                            return True, batch_files, crashed, submit_failed, abandoned, futures
                        self.on_progress(ProgressEvent(
                            "structure", consumed_ref(), total,
                            "Không dùng được tiến trình trích xuất; đang làm lại pool cho phần còn lại."))
                        suspects.extend(batches[b])
                        del futures[b]
                        crashed = True
                        break
                    for k, extracted in enumerate(extracted_batch):
                        if self.cancel.is_set():
                            return True, batch_files, crashed, submit_failed, abandoned, futures
                        consume(files[batches[b][k]], extracted)
                    del futures[b]
                    batch_files += len(batches[b])
                elif time.monotonic() - started[b] >= batch_timeout_seconds([files[i] for i in batches[b]]):
                    suspects.extend(batches[b])
                    del futures[b]
                    abandoned += 1
            if crashed or submit_failed or abandoned >= workers:
                break
        return False, batch_files, crashed, submit_failed, abandoned, futures

    def _run_parallel_batches(
        self,
        files: list[DiscoveredFile],
        batches: list[list[int]],
        workers: int,
        consume: Callable[[DiscoveredFile, ExtractedFile], None],
        consumed_ref: Callable[[], int],
        total: int,
    ) -> tuple[bool, list[int], list[int], int, bool]:
        """Chạy pool song song; trả `(cancelled, pending, suspects, batch_files, gave_up)`."""
        pending = list(range(len(batches)))
        suspects: list[int] = []
        pool_failures = 0
        gave_up = False
        batch_files = 0
        if workers <= 1:
            return False, pending, suspects, batch_files, gave_up

        while pending and not self.cancel.is_set():
            pool_executor: ProcessPoolExecutor | None = None
            try:
                pool_executor = ProcessPoolExecutor(max_workers=workers)
            except (BrokenProcessPool, OSError, RuntimeError):
                logger.warning("Bộ trích xuất song song gián đoạn; thử lại rồi đọc từng tệp", exc_info=True)
                if pool_executor is not None:
                    _kill_pool(pool_executor)
                pool_failures += 1
                if pool_failures >= 2:
                    gave_up = True
                    break
                continue

            crashed = submit_failed = False
            abandoned = 0
            futures: dict[int, Any] = {}
            try:
                cancelled, added_files, crashed, submit_failed, abandoned, futures = self._run_pool_epoch(
                    pool_executor, pending, batches, files, workers, consume, consumed_ref, total, suspects
                )
                batch_files += added_files
                if cancelled:
                    return True, pending, suspects, batch_files, gave_up
                if not submit_failed:
                    pool_failures = 0
            finally:
                if crashed or submit_failed or abandoned:
                    _kill_pool(pool_executor)
                else:
                    pool_executor.shutdown(wait=False, cancel_futures=True)

            if crashed or submit_failed or abandoned:
                cancelled, drained = self._drain_completed_futures(futures, batches, files, consume)
                batch_files += drained
                if cancelled:
                    return True, pending, suspects, batch_files, gave_up
                pending = sorted(futures) + pending
                futures.clear()
            if submit_failed:
                pool_failures += 1
                if pool_failures >= 2:
                    gave_up = True
                    break

        if gave_up and pending:
            for b in list(pending):
                suspects.extend(batches[b])
                pending.remove(b)
        return False, pending, suspects, batch_files, gave_up

    def _extract_in_isolated_worker(
        self,
        pool: ProcessPoolExecutor,
        f: DiscoveredFile,
        consumed_ref: Callable[[], int],
        total: int,
    ) -> tuple[str, ExtractedFile | None]:
        """Chạy 1 tệp trong tiến trình con riêng; trả `('ok', x) | ('fallback', None) | ('timeout', None) | ('cancelled', None)`."""
        try:
            future = pool.submit(_extract_one, self.root, f, self.transcript_dir)
        except (BrokenProcessPool, OSError, RuntimeError):
            _kill_pool(pool)
            self.on_progress(ProgressEvent(
                "structure", consumed_ref(), total,
                "Không dùng được tiến trình trích xuất; đang đọc trong tiến trình chính."))
            return "fallback", None
        deadline = time.monotonic() + FILE_EXTRACT_TIMEOUT_SECONDS
        while not future.done() and not self.cancel.is_set() and time.monotonic() < deadline:
            wait((future,), timeout=0.1)
        if future.done():
            try:
                return "ok", future.result()
            except (BrokenProcessPool, OSError, RuntimeError):
                _kill_pool(pool)
                self.on_progress(ProgressEvent(
                    "structure", consumed_ref(), total,
                    "Không dùng được tiến trình trích xuất; đang đọc trong tiến trình chính."))
                return "fallback", None
        _kill_pool(pool)
        if self.cancel.is_set():
            return "cancelled", None
        return "timeout", None

    def _run_serial_files(
        self,
        run_id: int,
        files: list[DiscoveredFile],
        todo: list[int],
        workers: int,
        consume: Callable[[DiscoveredFile, ExtractedFile], None],
        consumed_box: list[int],
        total: int,
    ) -> tuple[bool, int]:
        """Đọc từng tệp còn lại (cô lập bằng tiến trình con khi workers > 1); trả `(cancelled, serial_files)`."""
        serial_executor: ProcessPoolExecutor | None = None
        isolated = workers > 1
        serial_files = 0
        try:
            for i in todo:
                if self.cancel.is_set():
                    return True, serial_files
                f = files[i]
                x: ExtractedFile | None = None
                if isolated and serial_executor is None:
                    try:
                        serial_executor = ProcessPoolExecutor(max_workers=1)
                    except (BrokenProcessPool, OSError):
                        isolated = False
                        self.on_progress(ProgressEvent(
                            "structure", consumed_box[0], total,
                            "Không tạo được tiến trình trích xuất; đang đọc trong tiến trình chính."))
                if serial_executor is not None:
                    status, x = self._extract_in_isolated_worker(serial_executor, f, lambda: consumed_box[0], total)
                    if status == "cancelled":
                        serial_executor = None
                        return True, serial_files
                    if status == "fallback":
                        serial_executor, isolated = None, False
                    elif status == "timeout":
                        serial_executor = None
                        now = time.time()
                        mtime = f.mtime if abs(now - f.mtime) >= RACY_SECONDS else 0
                        rec = FileRec(f.rel_path, f.language, f.size, mtime, ZERO_SHA, f.is_test)
                        detail = f"trích xuất quá {FILE_EXTRACT_TIMEOUT_SECONDS:g} giây"
                        self.store.add_file(run_id, rec)
                        self.store.add_file_error(f.rel_path, "extract", detail)
                        self._file_errors.append((f.rel_path, "extract", detail))
                        consumed_box[0] += 1
                        self.on_progress(ProgressEvent(
                            "structure", consumed_box[0], total,
                            f"Bỏ qua {f.rel_path}: {detail}"))
                        continue
                if x is None:
                    god_nodes = media.top_god_node_labels(self.store, limit=10) if f.language == "media" else None
                    x = extract_file(
                        self.root, f, transcript_dir=self.transcript_dir, cancel=self.cancel,
                        whisper_model=self.whisper_model, god_nodes=god_nodes,
                    )
                if workers > 1:
                    serial_files += 1
                consume(f, x)
                if workers <= 1 and not self.cancel.is_set():
                    # Nhường GIL ngắn giữa từng tệp khi chạy nội tiến trình (Windows) để HTTP/SSE/cancel không bị đói CPU;
                    # dùng cancel.wait để thức dậy tức thì khi bị huỷ và không phụ thuộc monkeypatch `time`.
                    self.cancel.wait(0.005)
        finally:
            if serial_executor is not None:
                serial_executor.shutdown(wait=False, cancel_futures=True)
        return False, serial_files

    def _structure(self, run_id: int, files: list[DiscoveredFile]) -> bool:
        store, root = self.store, self.root
        total = len(files)
        store.add_nodes([Node(id=REPOSITORY_ID, kind=NodeKind.REPOSITORY, label=root.name or "project",
                              qualified_name=".",
                              id_graphify=compute_id_graphify(None, root.name or "project", NodeKind.REPOSITORY))])
        dirs: set[str] = set()
        contains: list[tuple[str, str]] = []
        batch_count = (total + EXTRACTION_BATCH_SIZE - 1) // EXTRACTION_BATCH_SIZE
        workers = min(index_workers(total, self.include_media, self.workers), batch_count)
        if IS_WINDOWS:
            workers = min(workers, 61)  # giới hạn ProcessPoolExecutor trên Windows

        consumed_box = [0]

        def _consume(f: DiscoveredFile, x: ExtractedFile) -> None:
            store.add_file(run_id, x.rec)
            store.add_nodes(x.nodes)
            store.add_edges(x.edges)
            store.add_unresolved(x.refs)
            if x.bindings:
                store.add_bindings(x.bindings)
            for kind, detail in x.errors:
                store.add_file_error(f.rel_path, kind, detail)
                if kind in ("read", "extract"):
                    self._file_errors.append((f.rel_path, kind, detail))

            parent = f.rel_path.rpartition("/")[0]
            contains.append((directory_node_id(parent) if parent else REPOSITORY_ID, file_node_id(f.rel_path)))
            while parent and parent not in dirs:
                dirs.add(parent)
                grand = parent.rpartition("/")[0]
                store.add_nodes([Node(id=directory_node_id(parent), kind=NodeKind.DIRECTORY,
                                      label=parent.rsplit("/", 1)[-1], qualified_name=parent,
                                      id_graphify=compute_id_graphify(None, parent, NodeKind.DIRECTORY))])
                contains.append((directory_node_id(grand) if grand else REPOSITORY_ID, directory_node_id(parent)))
                parent = grand
            consumed_box[0] += 1
            if consumed_box[0] % COMMIT_EVERY == 0:
                store.commit()
            self.on_progress(ProgressEvent("structure", consumed_box[0], total))

        # Khi có tệp media, lập chỉ mục mã nguồn trước để mồi từ vựng `god_nodes` cho Whisper (CH-15).
        if self.include_media:
            files = sorted(files, key=lambda item: (item.language == "media", item.rel_path))
        batches = extraction_batches(files)  # LPT: tệp lớn nhất trước (PERF-L mục 4)
        cancelled, pending, suspects, batch_files, gave_up = self._run_parallel_batches(
            files, batches, workers, _consume, lambda: consumed_box[0], total
        )
        if cancelled:
            return False

        remaining = [i for b in pending for i in batches[b]]
        todo = suspects + remaining
        if workers > 1 and todo and not self.cancel.is_set():
            noticeable = serial_fallback_is_noticeable(len(todo), total, pool_broken=gave_up)
            logger.log(logging.WARNING if noticeable else logging.INFO,
                       "Đọc từng-tệp %d/%d tệp sau sự cố trích xuất song song (workers=%d, pool hỏng=%s,"
                       " báo người dùng=%s)", len(todo), total, workers, gave_up, noticeable)
            if noticeable:
                self.on_progress(ProgressEvent("structure", consumed_box[0], total,
                                               "Bộ trích xuất song song gián đoạn. Đang đọc tiếp các tệp còn lại."))

        cancelled, serial_files = self._run_serial_files(run_id, files, todo, workers, _consume, consumed_box, total)
        if cancelled:
            return False

        self._workers_effective = workers if workers > 1 and batch_files >= serial_files else 1
        self._fallback_serial = workers > 1 and (bool(suspects) or serial_files > 0)
        self._parallel_files, self._serial_files = batch_files, serial_files

        store.add_edges(Edge(source=a, target=b, type=EdgeType.CONTAINS) for a, b in contains)
        store.commit()
        return True


_BATCH_FAMILY = {"c": "cpp", "objc": "cpp"}  # header .h nhận diện là c nhưng thuộc cùng chương trình C++


def add_batch_calls(store: GraphStore, root: Path, files: list[tuple[str, str]],
                    cancel: threading.Event | None = None) -> list[Edge]:
    """Thêm cạnh CALLS liên tệp của ngôn ngữ mức chung; lỗi ở bước này không làm hỏng lần index.

    Mỗi ngôn ngữ một lô: gộp chung thì cùng tên (Util.helper của Java và Kotlin) thành mơ hồ và graphify bỏ qua.
    """
    groups: dict[str, list[str]] = {}
    for rel, language in files:
        groups.setdefault(_BATCH_FAMILY.get(language, language), []).append(rel)
    groups = {lang: rels for lang, rels in groups.items() if len(rels) >= 2}
    added: list[Edge] = []
    if not groups:
        return added
    nodes = list(store.all_nodes())
    for rels in groups.values():
        if cancel is not None and cancel.is_set():
            break
        try:
            added += store.insert_edges(batch_cross_file_calls(root, rels, nodes))
        except Exception:  # noqa: BLE001 — graphify có thể ném lỗi trên cú pháp lạ; cạnh từng tệp vẫn còn
            logger.warning("Bỏ lô lời gọi liên tệp của %s", rels[0].rsplit("/", 1)[0] if rels else "?", exc_info=True)
            continue
    return added


def _link_cross_service_channels_in_store(store: GraphStore, root: Path) -> int:
    """Chuyển các kênh giao tiếp IPC/GraphQL/gRPC/Queue/WebSocket đã khớp thành cạnh `CALLS` trong `canh`."""
    from nexgraph_engine.indexing.cross_layer.channel_linker import extract_cross_service_channels

    data = extract_cross_service_channels(store, root)
    edges: list[Edge] = []
    seen: set[tuple[str, str, int, str]] = set()
    for ch in data.get("channels") or ():
        ctype = str(ch.get("channel_type") or "channel")
        subtype = f"channel.{ctype}"[:50]
        senders = ch.get("senders") or ()
        receivers = ch.get("receivers") or ()
        for s in senders:
            src_id = s.get("symbol_id") or (file_node_id(s["file"]) if s.get("file") else None)
            if not src_id or store.get_node(src_id) is None:
                continue
            line = max(1, int(s.get("line") or 1))
            for r in receivers:
                dst_id = r.get("symbol_id") or (file_node_id(r["file"]) if r.get("file") else None)
                if not dst_id or dst_id == src_id or store.get_node(dst_id) is None:
                    continue
                key = (src_id, dst_id, line, subtype)
                if key in seen:
                    continue
                seen.add(key)
                edges.append(
                    Edge(
                        source=src_id,
                        target=dst_id,
                        type=EdgeType.CALLS,
                        subtype=subtype,
                        origin=Origin.RESOLVER,
                        confidence=Confidence.EXTRACTED,
                        confidence_score=0.9,
                        line=line,
                        col=0,
                    )
                )
    return len(store.insert_edges(edges)) if edges else 0
