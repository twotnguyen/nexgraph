"""Hàm `work(ctx)` của job `semantic` cho `JobManager.start_task`.

Job giữ khoá dự án (start_task), nhưng CHỈ giữ khoá ghi `graph_writer` ngắn hạn lúc lập kế hoạch / áp cache
và lúc ghi từng khối (vài ms), tuyệt đối không giữ khoá ghi trong khi chờ mạng LLM (BUG-04/ENG-08).
Mỗi khối được kiểm rồi ghi trong một transaction cùng dòng cache, sau khi đã xem cờ huỷ: huỷ giữa chừng
chỉ mất các khối chưa ghi, không có khối ghi dở.
"""
from __future__ import annotations

import threading
import time
from collections.abc import Callable
from contextlib import ExitStack, closing, contextmanager
from dataclasses import dataclass, field, replace
from typing import Any

from nexgraph_engine.adapters.graphify.llm import _LLM_JSON_MAX_BYTES

from nexgraph_engine.core.tasks import TaskCancelled, TaskContext
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.analysis.semantic import cache, ingest
from nexgraph_engine.analysis.semantic.chunks import Chunk, CodeSemanticMode, Sources, plan
from nexgraph_engine.analysis.semantic.transport import ChunkError, DirectTransport, LlmQueue
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.publication import GraphWriteBusy, graph_writer

# Tổng thời gian chờ main trả lời cả lượt đường A, tính từ lúc offer; test hạ xuống nhỏ.
LLM_QUEUE_TIMEOUT_SECONDS = 1800
# Thời gian chờ tối đa khi xin lại khoá ghi giữa các khối (nhường luồng ngắn như `memory.remember`).
WRITER_BUSY_TIMEOUT_SECONDS = 30.0
WRITER_BUSY_POLL_SECONDS = 0.05
DIRECT_CANCEL_POLL_SECONDS = 0.05


@dataclass
class Request:
    target: str
    budget: int
    prs: list[dict] = field(default_factory=list)
    no_cache: bool = False  # chạy lại: vẫn ghi cache mới nhưng không đọc cache cũ
    code_semantic_mode: CodeSemanticMode = "off"
    code_semantic_consent: bool = False


def estimate(chunks: list[Chunk], store: GraphStore, *, no_cache: bool = False) -> dict:
    todo = [c for c in chunks if no_cache or cache.get(store.conn, c.key) is None]
    return {"files": sorted({f for c in chunks for f in c.files}), "chunks": len(chunks),
            "cached_chunks": len(chunks) - len(todo), "input_tokens": sum(c.input_tokens for c in todo),
            "output_tokens": sum(c.output_tokens for c in todo)}


def _apply(
    store: GraphStore,
    req: Request,
    chunk: Chunk,
    value,
    result: dict,
    *,
    replace_fragment: bool = True,
) -> None:
    """Ghi kết quả đã kiểm của một khối (caller giữ transaction)."""
    if req.target in ("docs", "deep", "images", "code_semantic"):
        nodes, edges = ingest.write_fragment(store, chunk.files, value, replace=replace_fragment)
        result["nodes_added"] += nodes
        result["edges_added"] += edges
    elif req.target == "labels":
        result["labels"].update({str(k): v for k, v in ingest.write_labels(store, chunk.meta, value).items()})
    elif req.target == "pr_triage":
        result["triage"] = value  # không ghi graph: W7 đọc từ result của job


def _parse(req: Request, chunk: Chunk, text: str):
    """Mọi lỗi khi đọc kết quả (kể cả JSON lồng quá sâu → RecursionError, MemoryError) chỉ làm hỏng khối này."""
    if len(text) > _LLM_JSON_MAX_BYTES:
        raise ChunkError("Kết quả của model quá lớn")
    try:
        if req.target == "labels":
            return ingest.parse_labels(text, list(chunk.meta))
        if req.target == "pr_triage":
            return ingest.parse_triage(text, chunk.meta["numbers"])
        return ingest.parse_fragment(text)
    except ChunkError:
        raise
    except (Exception, RecursionError, MemoryError) as exc:  # noqa: BLE001 — đầu ra của model là dữ liệu không tin cậy
        raise ChunkError(f"Không đọc được kết quả của model ({type(exc).__name__})") from None


@contextmanager
def _acquire_writer(graph_db, cancel: threading.Event):
    """Mượn khoá ghi `graph_writer` ngắn hạn; thử lại nếu khoá đang bận ngắn và dừng ngay khi bị huỷ."""
    deadline = time.monotonic() + WRITER_BUSY_TIMEOUT_SECONDS
    while True:
        if cancel.is_set():
            raise TaskCancelled
        with ExitStack() as stack:
            try:
                db = stack.enter_context(graph_writer(graph_db))
            except GraphWriteBusy:
                if cancel.is_set():
                    raise TaskCancelled from None
                if time.monotonic() >= deadline:
                    raise
                time.sleep(WRITER_BUSY_POLL_SECONDS)
                continue
            yield db
            return


def _complete(transport: DirectTransport, chunk: Chunk, cancel: threading.Event) -> tuple[str, int, int]:
    """Gọi model trong luồng riêng, xem cờ huỷ liên tục: huỷ thì bỏ kết quả, không chờ hết timeout HTTP."""
    if cancel.is_set():
        raise TaskCancelled
    box: dict = {}

    def call() -> None:
        try:
            box["ok"] = transport.complete(chunk)
        except BaseException as exc:  # noqa: BLE001 — chuyển lỗi về luồng job
            box["err"] = exc

    thread = threading.Thread(target=call, daemon=True, name=f"semantic-{chunk.id}")
    thread.start()
    while thread.is_alive():
        thread.join(DIRECT_CANCEL_POLL_SECONDS)
        if cancel.is_set():
            raise TaskCancelled
    if cancel.is_set():
        raise TaskCancelled
    if "err" in box:
        raise box["err"]
    return box["ok"]


class _Runner:
    def __init__(self, *, graph_db: Any, src: Sources, req: Request,
                 transport: DirectTransport | LlmQueue, on_written: Callable[[], None],
                 load_prs: Callable[[], list[dict]] | None, ctx: TaskContext) -> None:
        self.graph_db = graph_db
        self.src = src
        self.req = req
        self.transport = transport
        self.on_written = on_written
        self.load_prs = load_prs
        self.ctx = ctx
        self.stats: dict[str, int] = {
            "total": 0, "cached": 0, "sent": 0, "done": 0, "failed": 0, "skipped_budget": 0,
        }
        self.usage: dict[str, int] = {"input_tokens": 0, "output_tokens": 0}
        self.errors: list[dict[str, Any]] = []
        self.result: dict[str, Any] = {
            "target": req.target, "nodes_added": 0, "edges_added": 0, "labels": {}, "triage": None,
            "merged": 0, "errors": self.errors, "usage": self.usage, "chunks": self.stats,
        }
        self.total = 0
        self.done = 0
        self._cleared_slice_parents: set[str] = set()
        self._sent_files: set[str] = set()

    def _should_replace(self, chunk: Chunk) -> bool:
        parent = chunk.meta.get("slice_parent")
        if not isinstance(parent, str) or int(chunk.meta.get("slice_total") or 1) <= 1:
            return True
        if parent in self._cleared_slice_parents:
            return False
        self._cleared_slice_parents.add(parent)
        return True

    def _plan_and_apply_cache(self) -> list[Chunk] | None:
        # Bước 1: mượn khoá ghi ngắn hạn để lập kế hoạch khối và áp các khối đã có trong cache, rồi thả khoá ngay.
        with _acquire_writer(self.graph_db, self.ctx.cancel) as db, closing(open_graph_db(db)) as conn:
            store = GraphStore(conn)
            if self.req.target == "dedup":
                with conn:
                    self.result["merged"] = ingest.dedup_concepts(store, self.src.root)
                if self.result["merged"]:
                    self.on_written()
                return None
            chunks = plan(
                self.req.target,
                store,
                self.src,
                self.req.prs,
                code_semantic_mode=self.req.code_semantic_mode,
                code_semantic_consent=self.req.code_semantic_consent,
            )
            self.total = len(chunks)
            self.stats["total"] = self.total
            todo: list[Chunk] = []
            spent = 0
            for chunk in chunks:
                if self.ctx.cancel.is_set():
                    raise TaskCancelled
                hit = None if self.req.no_cache else cache.get(conn, chunk.key)
                if hit is not None:
                    with conn:
                        _apply(store, self.req, chunk, hit, self.result, replace_fragment=self._should_replace(chunk))
                    self.stats["cached"] += 1
                elif spent + chunk.input_tokens + chunk.output_tokens > self.req.budget:
                    self.stats["skipped_budget"] += 1
                else:
                    spent += chunk.input_tokens + chunk.output_tokens
                    todo.append(chunk)
        return todo

    def _commit_chunk(self, chunk: Chunk, value: Any) -> None:
        # Bước 3: chỉ mở lại khoá ghi trong vài ms để ghi kết quả + cache của đúng khối này.
        if self.ctx.cancel.is_set():
            raise TaskCancelled
        with _acquire_writer(self.graph_db, self.ctx.cancel) as db, closing(open_graph_db(db)) as conn:
            if self.ctx.cancel.is_set():
                raise TaskCancelled
            store = GraphStore(conn)
            with conn:  # một transaction: kết quả + dòng cache
                _apply(store, self.req, chunk, value, self.result, replace_fragment=self._should_replace(chunk))
                cache.put(conn, chunk.key, value)

    def _handle(self, chunk: Chunk, text: str | None, error: str | None) -> None:
        try:
            if error is not None:
                raise ChunkError(error[:500])
            value = _parse(self.req, chunk, text or "")
            self._commit_chunk(chunk, value)
            self.stats["done"] += 1
        except ChunkError as exc:
            self.stats["failed"] += 1
            self.errors.append({"chunk_id": chunk.id, "files": chunk.files, "message": str(exc)})
        self.done += 1
        self.ctx.progress(self.done, self.total, "Đang phân tích bằng AI")

    def _run_queue(self, transport: LlmQueue, todo: list[Chunk]) -> None:
        transport.offer(todo)
        self.stats["sent"] = len(todo)
        remaining = {c.id: c for c in todo}
        deadline = time.monotonic() + LLM_QUEUE_TIMEOUT_SECONDS
        if remaining:
            self.ctx.set_state("waiting_llm")
        while remaining:
            if self.ctx.cancel.is_set():
                raise TaskCancelled
            if time.monotonic() >= deadline:
                for chunk in remaining.values():
                    self._handle(chunk, None, f"Hết thời gian chờ trả lời từ ứng dụng (timeout "
                                              f"{LLM_QUEUE_TIMEOUT_SECONDS:g} giây)")
                remaining.clear()
                continue
            answer = transport.wait(0.1)
            if answer is not None and answer[0] in remaining:
                self._handle(remaining.pop(answer[0]), answer[1], answer[2])
        self.ctx.set_state("running")

    def _run_direct(self, transport: DirectTransport, todo: list[Chunk]) -> None:
        for chunk in todo:
            if self.ctx.cancel.is_set():
                raise TaskCancelled
            self.stats["sent"] += 1
            try:
                text, used_in, used_out = _complete(transport, chunk, self.ctx.cancel)
            except ChunkError as exc:
                self._handle(chunk, None, str(exc))
                continue
            self.usage["input_tokens"] += used_in
            self.usage["output_tokens"] += used_out
            self._sent_files.update(chunk.files)
            self._handle(chunk, text, None)

    def run(self) -> dict[str, Any]:
        try:
            if self.load_prs is not None:  # trong `try`: `gh` lỗi vẫn phải đóng hàng đợi LLM ở `finally` (REV-19)
                self.req = replace(self.req, prs=self.load_prs())
            todo = self._plan_and_apply_cache()
            if todo is None:
                return self.result
            self.done = self.stats["cached"]
            self.ctx.progress(self.done, self.total, "Đang phân tích bằng AI")
            # Bước 2: chờ LLM (đường A hoặc đường B) KHÔNG giữ khoá `graph_writer`.
            if isinstance(self.transport, LlmQueue):
                self._run_queue(self.transport, todo)
            else:
                self._run_direct(self.transport, todo)
        finally:
            if isinstance(self.transport, LlmQueue):
                self.transport.close()
            elif (
                isinstance(self.transport, DirectTransport)
                and self.transport.cost_ledger_path is not None
                and not self.transport.auto_record_cost
                and (self.usage["input_tokens"] > 0 or self.usage["output_tokens"] > 0)
            ):
                self.transport.record_usage(
                    self.usage["input_tokens"],
                    self.usage["output_tokens"],
                    target=self.req.target,
                    files=len(self._sent_files),
                )
            if self.result["nodes_added"] or self.result["edges_added"] or self.result["labels"]:
                self.on_written()
        return self.result


def make_work(*, graph_db, src: Sources, req: Request, transport: DirectTransport | LlmQueue,
              on_written: Callable[[], None],
              load_prs: Callable[[], list[dict]] | None = None) -> Callable[[TaskContext], dict]:
    """`load_prs`: lấy hàng PR trong job (gọi `gh` có thể chậm), để request trả 202 ngay."""
    def work(ctx: TaskContext) -> dict:
        return _Runner(graph_db=graph_db, src=src, req=req, transport=transport,
                       on_written=on_written, load_prs=load_prs, ctx=ctx).run()

    return work
