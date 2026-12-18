"""Tải model embedding theo yêu cầu người dùng: HTTPS tin cậy, kiểm SHA-256, ghi nguyên tử, huỷ được."""
from __future__ import annotations

import hashlib
import threading
import urllib.error
import urllib.request
import uuid
from collections.abc import Callable
from contextlib import suppress
from pathlib import Path
from urllib.parse import urljoin, urlparse

from nexgraph_engine.analysis.semantic_search.catalog import (
    ALLOWED_DOWNLOAD_HOSTS,
    EmbeddingModelDef,
    ModelFile,
    missing_or_bad_files,
    model_dir_for,
)

CHUNK_BYTES = 64 * 1024


class DownloadError(RuntimeError):
    """Tải model thất bại (mạng, nguồn không tin cậy, sai hash…)."""


class DownloadCancelled(RuntimeError):
    """Người dùng huỷ lúc đang tải."""


def validate_download_url(raw: str, allowed_hosts: frozenset[str] = ALLOWED_DOWNLOAD_HOSTS, *, allow_http: bool = False) -> str:
    parsed = urlparse(raw)
    schemes = {"https", "http"} if allow_http else {"https"}
    if parsed.scheme not in schemes or parsed.username or parsed.password or not parsed.hostname:
        raise DownloadError("URL tải model không hợp lệ hoặc không dùng HTTPS an toàn.")
    host = parsed.hostname.lower()
    if not any(host == allowed or host.endswith(f".{allowed}") for allowed in allowed_hosts):
        raise DownloadError(f"Tên miền tải model không nằm trong danh sách tin cậy: {host}")
    return raw


def _opener_for(allowed_hosts: frozenset[str], allow_http: bool) -> urllib.request.OpenerDirector:
    class _Redirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            target = urljoin(req.full_url, newurl)
            validate_download_url(target, allowed_hosts, allow_http=allow_http)
            return super().redirect_request(req, fp, code, msg, headers, target)

    return urllib.request.build_opener(_Redirect)


def _single(model: EmbeddingModelDef, item: ModelFile) -> EmbeddingModelDef:
    return EmbeddingModelDef(
        model.id, model.ten, model.license, model.license_url, model.source_url, model.revision,
        model.dim, model.max_tokens, model.query_prefix, model.passage_prefix, (item,)
    )


def _download_one(
    url: str,
    temp_path: Path,
    *,
    expected_bytes: int,
    expected_sha256: str,
    opener: urllib.request.OpenerDirector,
    cancel: threading.Event | None,
    on_chunk: Callable[[int], None],
) -> None:
    request = urllib.request.Request(url, headers={"User-Agent": "NexGraph/1.0"})
    try:
        response = opener.open(request, timeout=60)
    except (urllib.error.URLError, OSError) as exc:
        raise DownloadError(f"Không kết nối được tới nguồn tải model: {exc}") from exc
    digest = hashlib.sha256()
    received = 0
    try:
        with response, temp_path.open("wb") as out:
            while True:
                if cancel is not None and cancel.is_set():
                    raise DownloadCancelled("Đã huỷ tải model")
                chunk = response.read(CHUNK_BYTES)
                if not chunk:
                    break
                received += len(chunk)
                if received > expected_bytes:
                    raise DownloadError("Tệp tải lớn hơn kích thước ghim — đã huỷ.")
                digest.update(chunk)
                out.write(chunk)
                on_chunk(len(chunk))
    except DownloadCancelled:
        raise
    except (OSError, urllib.error.URLError) as exc:
        raise DownloadError(f"Lỗi khi tải model: {exc}") from exc
    if received != expected_bytes:
        raise DownloadError(f"Tệp tải sai kích thước (kỳ vọng {expected_bytes} byte, nhận {received}).")
    if digest.hexdigest() != expected_sha256.lower():
        raise DownloadError("Sai SHA-256 của tệp model — đã xoá tệp tải.")


def download_model(
    model: EmbeddingModelDef,
    root: Path,
    *,
    on_progress: Callable[[dict], None] | None = None,
    cancel: threading.Event | None = None,
    allowed_hosts: frozenset[str] = ALLOWED_DOWNLOAD_HOSTS,
    allow_http: bool = False,
) -> Path:
    """Tải đủ bộ tệp model vào `<root>/<model.id>`; tệp đã đúng hash được bỏ qua; sai hash thì xoá và ném lỗi."""
    directory = model_dir_for(model, root)
    directory.mkdir(parents=True, exist_ok=True)
    total = model.size_bytes
    done_before = 0
    report = on_progress or (lambda _event: None)
    opener = _opener_for(allowed_hosts, allow_http)
    for item in model.files:
        if not item.name or Path(item.name).name != item.name or item.name in (".", ".."):
            raise DownloadError(f"Tên tệp model không hợp lệ: {item.name!r}")
        target = directory / item.name
        if not missing_or_bad_files(_single(model, item), directory):
            done_before += item.bytes
            report({"state": "downloading", "file": item.name, "received": done_before, "total": total,
                    "percent": round(done_before * 100 / total, 1)})
            continue
        with suppress(FileNotFoundError):
            target.unlink()
        validate_download_url(item.url, allowed_hosts, allow_http=allow_http)
        temp = directory / f".{item.name}.part-{uuid.uuid4().hex}"
        current = [0]

        def progress(chunk: int, *, current_ref: list[int] = current, file_name: str = item.name,
                     base: int = done_before, total_bytes: int = total,
                     report_fn: Callable[[dict], None] = report) -> None:
            current_ref[0] += chunk
            report_fn({"state": "downloading", "file": file_name, "received": base + current_ref[0],
                       "total": total_bytes, "percent": round((base + current_ref[0]) * 100 / total_bytes, 1)})

        report({"state": "downloading", "file": item.name, "received": done_before, "total": total,
                "percent": round(done_before * 100 / total, 1)})
        try:
            _download_one(item.url, temp, expected_bytes=item.bytes, expected_sha256=item.sha256,
                          opener=opener, cancel=cancel, on_chunk=progress)
            temp.replace(target)
        except BaseException:
            with suppress(FileNotFoundError):
                temp.unlink()
            raise
        done_before += item.bytes
    report({"state": "done", "file": None, "received": total, "total": total, "percent": 100.0})
    return directory
