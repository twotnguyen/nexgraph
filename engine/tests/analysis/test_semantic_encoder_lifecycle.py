"""H2: encoder ONNX tự trả session khi rảnh và không cắt ngang truy vấn/nhúng đang chạy."""
from __future__ import annotations

import threading
import time
from pathlib import Path

import pytest

from nexgraph_engine.analysis.semantic_search import encoder as enc_mod
from nexgraph_engine.analysis.semantic_search.catalog import DEFAULT_MODEL


class DummyEncoder(enc_mod.OnnxEncoder):
    def _load(self) -> None:
        self._session = object()
        self._tokenizer = object()
        self._input_names = {'input_ids', 'attention_mask'}
        self._output_name = 'last_hidden_state'

    def _encode_locked(self, texts, *, query: bool = False):
        if self._session is None:
            raise RuntimeError('encoder chưa nạp session')
        return [[1.0, 0.0] for _ in texts]


def _wait(predicate, timeout: float = 3.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.01)
    return False


def test_idle_release_closes_session_and_removes_from_cache(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(enc_mod, 'OnnxEncoder', DummyEncoder)
    enc_mod.clear_encoder_cache()
    enc = enc_mod.get_encoder(DEFAULT_MODEL, tmp_path, idle_seconds=0.05)
    assert enc._session is None
    enc.encode(['xin chào'])
    assert enc._session is not None and enc._tokenizer is not None
    assert enc_mod.get_encoder(DEFAULT_MODEL, tmp_path) is enc
    assert _wait(lambda: enc._session is None), 'không giải phóng session sau thời gian rảnh'
    assert enc._tokenizer is None and enc._input_names == set() and enc._output_name == ''
    assert enc_mod.get_encoder(DEFAULT_MODEL, tmp_path) is not enc
    enc_mod.clear_encoder_cache()


def test_inflight_encode_is_not_released_and_defers_idle(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    started = threading.Event()
    release = threading.Event()

    class BlockingEncoder(DummyEncoder):
        def _encode_locked(self, texts, *, query: bool = False):
            count = getattr(self, '_encoded_count', 0)
            self._encoded_count = count + 1
            if count >= 1:
                started.set()
                assert release.wait(3.0)
            return super()._encode_locked(texts, query=query)

    monkeypatch.setattr(enc_mod, 'OnnxEncoder', BlockingEncoder)
    enc_mod.clear_encoder_cache()
    enc = enc_mod.get_encoder(DEFAULT_MODEL, tmp_path, idle_seconds=0.2)
    enc.encode(['lượt một'])
    worker = threading.Thread(target=lambda: enc.encode(['lượt hai']))
    worker.start()
    assert started.wait(1.0)
    time.sleep(0.35)
    assert enc._session is not None, 'đã giải phóng session khi encode còn đang chạy'
    release.set()
    worker.join(3.0)
    assert not worker.is_alive()
    assert _wait(lambda: enc._session is None), 'không giải phóng sau khi encode xong và rảnh'
    enc_mod.clear_encoder_cache()


def test_env_override_and_clear_cache_release(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(enc_mod, 'OnnxEncoder', DummyEncoder)
    monkeypatch.setenv(enc_mod.IDLE_ENV, '0.05')
    enc_mod.clear_encoder_cache()
    enc = enc_mod.get_encoder(DEFAULT_MODEL, tmp_path)
    try:
        assert enc.idle_seconds == pytest.approx(0.05)
        enc.encode(['x'])
        assert enc._session is not None
    finally:
        enc_mod.clear_encoder_cache()
    assert enc._session is None and enc._tokenizer is None


def test_encoder_version_and_clear_cache_preserve_db_provenance(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Giải phóng encoder khi rảnh không làm mất metadata model unfolded / encoder_version trong kho vector."""
    from contextlib import closing
    from nexgraph_engine.analysis.semantic_search.index import (
        get_config,
        open_vectors_db,
        resolve_encoder_version,
        set_config,
        unfolded_model_name,
        vectors_db_path,
        vectors_overview,
    )

    monkeypatch.setattr(enc_mod, 'OnnxEncoder', DummyEncoder)
    enc_mod.clear_encoder_cache()
    enc = enc_mod.get_encoder(DEFAULT_MODEL, tmp_path, idle_seconds=0.05)
    enc.encode(['hello'])
    assert enc._session is not None

    vpath = vectors_db_path(tmp_path / 'data', '11111111-1111-1111-1111-111111111111')
    with closing(open_vectors_db(vpath, create=True)) as conn:
        set_config(conn, 'bat', '1')
        set_config(conn, 'mo_hinh', DEFAULT_MODEL.id)
        set_config(conn, 'mo_hinh_unfolded', unfolded_model_name(DEFAULT_MODEL))
        set_config(conn, 'chieu', str(DEFAULT_MODEL.dim))
        set_config(conn, 'encoder_version', resolve_encoder_version(DEFAULT_MODEL, enc))
        conn.commit()

    enc_mod.clear_encoder_cache()
    assert enc._session is None
    overview = vectors_overview(vpath, DEFAULT_MODEL, tmp_path / 'models')
    assert overview['model']['unfolded_name'] == 'Xenova/multilingual-e5-small'
    assert overview['index']['dim'] == DEFAULT_MODEL.dim
    assert overview['index']['encoder_version'] == resolve_encoder_version(DEFAULT_MODEL)
    with closing(open_vectors_db(vpath)) as conn:
        assert get_config(conn)['chieu'] == str(DEFAULT_MODEL.dim)
