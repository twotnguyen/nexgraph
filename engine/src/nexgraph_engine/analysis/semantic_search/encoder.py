"""Bộ mã hoá ONNX cục bộ (CPU) cho tìm kiếm ngữ nghĩa: model + tokenizer, batch, giới hạn luồng."""
from __future__ import annotations

import os
import threading
from collections.abc import Sequence
from pathlib import Path
from typing import Protocol

from nexgraph_engine.analysis.semantic_search.catalog import EmbeddingModelDef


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

    def __init__(self, model: EmbeddingModelDef, directory: Path, *, batch_size: int = 16, threads: int | None = None) -> None:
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
        self._lock = threading.Lock()
        self._load_lock = threading.Lock()

    def _load(self) -> None:
        if self._session is not None:
            return
        with self._load_lock:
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

    def encode(self, texts: Sequence[str], *, query: bool = False) -> list[list[float]]:
        if not texts:
            return []
        self._load()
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
            with self._lock:
                outputs = self._session.run([self._output_name], feeds)[0]
            mask = np.asarray([item.attention_mask for item in encoded], dtype=np.float32)[:, :, None]
            pooled = (outputs * mask).sum(axis=1) / np.clip(mask.sum(axis=1), 1e-9, None)
            norms = np.linalg.norm(pooled, axis=1, keepdims=True)
            pooled = pooled / np.clip(norms, 1e-12, None)
            vectors.extend([row.astype(float).tolist() for row in pooled])
        return vectors


_ENCODERS: dict[str, OnnxEncoder] = {}
_ENCODERS_LOCK = threading.Lock()


def get_encoder(model: EmbeddingModelDef, directory: Path) -> OnnxEncoder:
    key = f"{model.id}:{Path(directory).resolve()}"
    with _ENCODERS_LOCK:
        encoder = _ENCODERS.get(key)
        if encoder is None:
            encoder = OnnxEncoder(model, directory)
            _ENCODERS[key] = encoder
        return encoder


def clear_encoder_cache() -> None:
    with _ENCODERS_LOCK:
        _ENCODERS.clear()
