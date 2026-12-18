"""Bộ mã hoá ONNX cục bộ (CPU) cho tìm kiếm ngữ nghĩa: model + tokenizer, batch, giới hạn luồng."""
from __future__ import annotations

import gc
import os
import sys
import threading
import time
from collections.abc import Sequence
from pathlib import Path
from typing import Protocol

from nexgraph_engine.analysis.semantic_search.catalog import EmbeddingModelDef


DEFAULT_IDLE_SECONDS = 60.0
IDLE_ENV = "NEXGRAPH_SEMANTIC_ENCODER_IDLE_SECONDS"


def _configured_idle_seconds() -> float:
    raw = os.environ.get(IDLE_ENV)
    if raw is not None:
        try:
            value = float(raw)
        except ValueError:
            value = 0.0
        if value > 0:
            return value
    return DEFAULT_IDLE_SECONDS


def _release_process_memory() -> None:
    """Trả bộ nhớ malloc còn giữ sau khi bỏ session ONNX (best-effort, đa nền tảng)."""
    gc.collect()
    try:
        import ctypes
        if sys.platform == "darwin":
            ctypes.CDLL("/usr/lib/libSystem.B.dylib").malloc_zone_pressure_relief(None, 0)
        elif sys.platform.startswith("linux"):
            ctypes.CDLL(None).malloc_trim(0)
    except Exception:  # pragma: no cover - tối ưu bộ nhớ không được làm hỏng truy vấn
        pass


class Encoder(Protocol):
    model_id: str
    dim: int

    def encode(self, texts: Sequence[str], *, query: bool = False) -> list[list[float]]: ...


def _normalise(vector: list[float]) -> list[float]:
    norm = sum(value * value for value in vector) ** 0.5
    if norm <= 0:
        return vector
    return [value / norm for value in vector]


class OnnxEncoder:
    """E5-small ONNX INT8: CLS không dùng — mean pooling theo attention mask rồi chuẩn hoá L2."""

    def __init__(self, model: EmbeddingModelDef, directory: Path, *, batch_size: int = 16, threads: int | None = None,
                 idle_seconds: float | None = None) -> None:
        self.model = model
        self.model_id = model.id
        self.dim = model.dim
        self.directory = Path(directory)
        self.batch_size = max(1, batch_size)
        self.threads = max(1, threads if threads is not None else min(4, os.cpu_count() or 1))
        self._session = None
        self._tokenizer = None
        self._input_names: set[str] = set()
        self._output_name = ""
        self.idle_seconds = max(0.01, _configured_idle_seconds() if idle_seconds is None else float(idle_seconds))
        self._lock = threading.RLock()
        self._active = 0
        self._last_used = 0.0
        self._idle_timer: threading.Timer | None = None

    def _load(self) -> None:
        if self._session is not None:
            return
        try:
            import onnxruntime as ort
            from tokenizers import Tokenizer
        except ImportError as exc:  # pragma: no cover - phụ thuộc được đóng gói sẵn
            raise RuntimeError("Thiếu onnxruntime/tokenizers để chạy tìm kiếm ngữ nghĩa cục bộ") from exc
        tokenizer = Tokenizer.from_file(str(self.directory / "tokenizer.json"))
        tokenizer.enable_truncation(max_length=self.model.max_tokens)
        tokenizer.enable_padding(pad_id=1, pad_token="<pad>")
        options = ort.SessionOptions()
        options.intra_op_num_threads = self.threads
        options.inter_op_num_threads = 1
        options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        # Giảm bộ nhớ thường trú của ONNX CPU (arena riêng có thể ngốn hàng trăm MB cho batch 16).
        options.enable_cpu_mem_arena = False
        options.enable_mem_pattern = False
        session = ort.InferenceSession(str(self.directory / "model.onnx"), sess_options=options, providers=["CPUExecutionProvider"])
        self._session = session
        self._tokenizer = tokenizer
        self._input_names = {item.name for item in session.get_inputs()}
        self._output_name = session.get_outputs()[0].name

    def _schedule_idle_locked(self) -> None:
        if self._idle_timer is not None:
            self._idle_timer.cancel()
        timer = threading.Timer(self.idle_seconds, self._on_idle)
        timer.daemon = True
        timer.name = f"encoder-idle-{self.model_id}"
        self._idle_timer = timer
        timer.start()

    def _on_idle(self) -> None:
        with self._lock:
            if self._idle_timer is not threading.current_thread():
                return
            self._idle_timer = None
            if self._active > 0 or time.monotonic() - self._last_used < self.idle_seconds:
                self._schedule_idle_locked()
                return
            had_session = self._session is not None
            self._session = None
            self._tokenizer = None
            self._input_names = set()
            self._output_name = ""
        _forget_encoder(self)
        if had_session:
            _release_process_memory()

    def close(self) -> None:
        with self._lock:
            if self._idle_timer is not None:
                self._idle_timer.cancel()
                self._idle_timer = None
            had_session = self._session is not None
            self._session = None
            self._tokenizer = None
            self._input_names = set()
            self._output_name = ""
        if had_session:
            _release_process_memory()

    def encode(self, texts: Sequence[str], *, query: bool = False) -> list[list[float]]:
        if not texts:
            return []
        with self._lock:
            self._active += 1
            if self._idle_timer is not None:
                self._idle_timer.cancel()
                self._idle_timer = None
            try:
                self._load()
                return self._encode_locked(texts, query=query)
            finally:
                self._active -= 1
                self._last_used = time.monotonic()
                if self._active == 0:
                    self._schedule_idle_locked()

    def _encode_locked(self, texts: Sequence[str], *, query: bool = False) -> list[list[float]]:
        assert self._tokenizer is not None and self._session is not None
        prefix = self.model.query_prefix if query else self.model.passage_prefix
        prepared = [text if text.startswith(("query: ", "passage: ")) else f"{prefix}{text}" for text in texts]
        import numpy as np

        vectors: list[list[float]] = []
        for start in range(0, len(prepared), self.batch_size):
            batch = prepared[start:start + self.batch_size]
            encoded = self._tokenizer.encode_batch(batch)
            feeds: dict[str, object] = {
                "input_ids": np.asarray([item.ids for item in encoded], dtype=np.int64),
                "attention_mask": np.asarray([item.attention_mask for item in encoded], dtype=np.int64),
            }
            if "token_type_ids" in self._input_names:
                feeds["token_type_ids"] = np.asarray([item.type_ids for item in encoded], dtype=np.int64)
            feeds = {key: value for key, value in feeds.items() if key in self._input_names}
            outputs = self._session.run([self._output_name], feeds)[0]
            mask = np.asarray([item.attention_mask for item in encoded], dtype=np.float32)[:, :, None]
            pooled = (outputs * mask).sum(axis=1) / np.clip(mask.sum(axis=1), 1e-9, None)
            norms = np.linalg.norm(pooled, axis=1, keepdims=True)
            pooled = pooled / np.clip(norms, 1e-12, None)
            vectors.extend([row.astype(float).tolist() for row in pooled])
        return vectors


_ENCODERS: dict[str, OnnxEncoder] = {}
_ENCODERS_LOCK = threading.Lock()


def _forget_encoder(encoder: OnnxEncoder) -> None:
    with _ENCODERS_LOCK:
        for key, value in list(_ENCODERS.items()):
            if value is encoder:
                del _ENCODERS[key]
                break


def get_encoder(model: EmbeddingModelDef, directory: Path, *, idle_seconds: float | None = None) -> OnnxEncoder:
    key = f"{model.id}:{Path(directory).resolve()}"
    with _ENCODERS_LOCK:
        encoder = _ENCODERS.get(key)
        if encoder is None:
            encoder = OnnxEncoder(model, directory, idle_seconds=idle_seconds)
            _ENCODERS[key] = encoder
        elif idle_seconds is not None:
            encoder.idle_seconds = max(0.01, float(idle_seconds))
        return encoder


def clear_encoder_cache() -> None:
    with _ENCODERS_LOCK:
        encoders = list(_ENCODERS.values())
        _ENCODERS.clear()
    for encoder in encoders:
        encoder.close()
