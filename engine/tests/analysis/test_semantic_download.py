"""H2 · Tải model embedding: server giả, sai hash, huỷ, redirect/host tin cậy, idempotent."""
from __future__ import annotations

import hashlib
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from nexgraph_engine.analysis.semantic_search.catalog import EmbeddingModelDef, ModelFile
from nexgraph_engine.analysis.semantic_search.download import (
    DownloadCancelled,
    DownloadError,
    download_model,
    validate_download_url,
)


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


@contextmanager
def _server(routes: dict[str, tuple[int, bytes, dict[str, str]]]) -> Iterator[tuple[str, list[str]]]:
    requests: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            requests.append(self.path)
            status, body, headers = routes.get(self.path, (404, b"not found", {}))
            self.send_response(status)
            for key, value in headers.items():
                self.send_header(key, value)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args) -> None:  # im lặng
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}", requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def _model(base: str, files: list[tuple[str, str, bytes]]) -> EmbeddingModelDef:
    items = tuple(
        ModelFile(name, _sha(data), len(data), f"{base}{path}")
        for name, path, data in files
    )
    return EmbeddingModelDef("fake-e5", "Fake E5", "MIT", "https://example.invalid/license",
                             "https://example.invalid/model", "rev", 4, 32, "query: ", "passage: ", items)


def test_download_ok_idempotent_and_progress(tmp_path: Path) -> None:
    blob = b"hello model weights" * 100
    with _server({"/a.bin": (200, blob, {})}) as (base, requests):
        model = _model(base, [("model.bin", "/a.bin", blob)])
        progress: list[dict] = []
        root = tmp_path / "models"
        directory = download_model(model, root, on_progress=progress.append,
                                   allowed_hosts=frozenset({"127.0.0.1"}), allow_http=True)
        assert (directory / "model.bin").read_bytes() == blob
        assert progress and progress[-1]["state"] == "done" and progress[-1]["percent"] == 100.0
        assert requests == ["/a.bin"]
        # Chạy lại: không gọi mạng nữa.
        again = download_model(model, root, allowed_hosts=frozenset({"127.0.0.1"}), allow_http=True)
        assert again == directory and requests == ["/a.bin"]


def test_download_wrong_hash_deletes_file(tmp_path: Path) -> None:
    good = b"expected model bytes"
    evil = b"tampered model bytes"
    with _server({"/a.bin": (200, evil, {})}) as (base, _requests):
        model = _model(base, [("model.bin", "/a.bin", good)])
        root = tmp_path / "models"
        with pytest.raises(DownloadError, match="SHA-256"):
            download_model(model, root, allowed_hosts=frozenset({"127.0.0.1"}), allow_http=True)
    directory = root / "fake-e5"
    assert not (directory / "model.bin").exists()
    assert not list(directory.glob("*.part-*"))


def test_download_cancel_cleans_temp(tmp_path: Path) -> None:
    blob = b"x" * (256 * 1024)
    with _server({"/big.bin": (200, blob, {})}) as (base, _requests):
        model = _model(base, [("model.bin", "/big.bin", blob)])
        cancel = threading.Event()
        cancel.set()
        with pytest.raises(DownloadCancelled):
            download_model(model, tmp_path / "models", cancel=cancel,
                           allowed_hosts=frozenset({"127.0.0.1"}), allow_http=True)
    directory = tmp_path / "models" / "fake-e5"
    assert not (directory / "model.bin").exists()
    assert not list(directory.glob("*.part-*"))


def test_download_rejects_untrusted_urls_and_redirect(tmp_path: Path) -> None:
    for url in ("file:///etc/passwd", "http://evil.invalid/a", "https://evil.invalid/a"):
        with pytest.raises(DownloadError):
            validate_download_url(url, frozenset({"127.0.0.1"}), allow_http=url.startswith("http://"))
    assert validate_download_url("https://huggingface.co/a", frozenset({"huggingface.co"})) == "https://huggingface.co/a"
    with _server({"/redirect": (302, b"", {"Location": "http://evil.invalid/model.bin"})}) as (base, _requests):
        model = _model(base, [("model.bin", "/redirect", b"x")])
        with pytest.raises(DownloadError, match="tin cậy|không hợp lệ"):
            download_model(model, tmp_path / "models", allowed_hosts=frozenset({"127.0.0.1"}), allow_http=True)
    assert not (tmp_path / "models" / "fake-e5" / "model.bin").exists()


def test_download_rejects_oversize_and_unsafe_name(tmp_path: Path) -> None:
    blob = b"0123456789"
    with _server({"/a.bin": (200, blob, {})}) as (base, _requests):
        model = _model(base, [("model.bin", "/a.bin", blob)])
        model = EmbeddingModelDef(model.id, model.ten, model.license, model.license_url, model.source_url,
                                  model.revision, model.dim, model.max_tokens, model.query_prefix,
                                  model.passage_prefix, (ModelFile("model.bin", model.files[0].sha256, 4, model.files[0].url),))
        with pytest.raises(DownloadError, match="lớn hơn kích thước ghim"):
            download_model(model, tmp_path / "models", allowed_hosts=frozenset({"127.0.0.1"}), allow_http=True)
    with _server({"/a.bin": (200, blob, {})}) as (base, _requests):
        bad = _model(base, [("../escape.bin", "/a.bin", blob)])
        with pytest.raises(DownloadError, match="Tên tệp model"):
            download_model(bad, tmp_path / "models2", allowed_hosts=frozenset({"127.0.0.1"}), allow_http=True)
    assert not (tmp_path / "escape.bin").exists()
