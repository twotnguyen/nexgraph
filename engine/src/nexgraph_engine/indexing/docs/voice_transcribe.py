"""Chuyển lời giọng nói cục bộ cho composer (`G051` / `K09`): chỉ dùng faster-whisper (MIT) local-first.

Tách biệt hoàn toàn khỏi pipeline lập chỉ mục (`media.py` / `graph.db`) và tầng `analysis.*`.
Không tự tải model khi transcribe, không gọi cloud ASR hay `/api/experimental/voice/session`,
không dùng Parakeet (`CC BY 4.0`), luôn xoá tệp âm thanh tạm trong `finally`, và không ghi log bản nháp.
"""
from __future__ import annotations

import hmac
import hashlib
import inspect
import logging
import os
import re
import stat
import sys
import tempfile
import threading
from collections import OrderedDict
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from importlib.util import find_spec
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlparse

from nexgraph_engine.core.ids import is_valid_sha256
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, resolve_contained_path

logger = logging.getLogger(__name__)

ALLOWED_VOICE_LICENSE = "MIT"
DEFAULT_VOICE_MODEL = "small"
DEFAULT_COMPUTE_TYPE = "int8"
SUPPORTED_WHISPER_MODELS: tuple[str, ...] = ("tiny", "base", "small", "medium", "large-v3")
MAX_VOICE_AUDIO_BYTES = 25 * 1024 * 1024  # 25 MiB

WHISPER_MODEL_ENV = "GRAPHIFY_WHISPER_MODEL"
WHISPER_MODELS_DIR_ENV = "NEXGRAPH_WHISPER_MODELS_DIR"
WHISPER_DIR_ENV = "NEXGRAPH_WHISPER_DIR"
WHISPER_REQUIRED_FILES = ("model.bin", "config.json", "tokenizer.json")
WHISPER_VOCAB_FILES = ("vocabulary.txt", "vocabulary.json")

ALLOWED_MODEL_DOWNLOAD_HOSTS = frozenset({
    "huggingface.co",
    "cdn-lfs.huggingface.co",
    "cdn-lfs-us-1.huggingface.co",
    "cdn-lfs-eu-1.huggingface.co",
    "hf.co",
})
ALLOWED_AUDIO_MIME_TYPES = frozenset({
    "audio/wav",
    "audio/x-wav",
    "audio/wave",
    "audio/webm",
    "audio/ogg",
    "application/ogg",
})
_FORBIDDEN_MODEL_KEYWORDS = (
    "parakeet",
    "experimental/voice/session",
)
_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")
_SAFE_LANG_RE = re.compile(r"^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})?$")
_URL_SCHEME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*://")


class VoiceTranscribeError(Exception):
    """Lỗi nghiệp vụ chuyển lời giọng nói cục bộ."""

    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


class VoiceDeferredUnavailableError(VoiceTranscribeError):
    """Hoãn có điều kiện khi thiếu runtime `faster-whisper` hoặc thiếu model cục bộ."""

    def __init__(self, reason_code: Literal["runtime_unavailable", "model_missing"], message: str) -> None:
        super().__init__(503, "deferred_unavailable", message)
        self.reason_code = reason_code


class VoiceCancelledError(VoiceTranscribeError):
    """Phiên thu/giải mã đã bị huỷ sạch sẽ."""

    def __init__(self, capture_id: str) -> None:
        super().__init__(200, "cancelled", f"Đã huỷ phiên chuyển lời {capture_id}")
        self.capture_id = capture_id


class InvalidAudioError(VoiceTranscribeError):
    """Tệp/buffer âm thanh rỗng, sai magic bytes, sai MIME hoặc vượt ngưỡng dung lượng."""


class UnsafeVoicePathError(VoiceTranscribeError):
    """Đường dẫn âm thanh/model không hợp lệ, symlink hoặc thoát biên cho phép."""


class InvalidVoiceModelError(VoiceTranscribeError):
    """Model hoặc URL tải model bị cấm (Parakeet, cloud ASR, URL không tin cậy)."""


@dataclass(frozen=True)
class WhisperStatus:
    """Trạng thái sẵn sàng của Whisper cục bộ (MIT, INT8)."""

    available: bool
    state: Literal["ready", "model_missing", "runtime_unavailable"]
    deferred_unavailable: bool
    runtime_available: bool
    model_id: str
    model_ready: bool
    model_path: str | None
    model_size_bytes: int
    license: str = ALLOWED_VOICE_LICENSE
    compute_type: str = DEFAULT_COMPUTE_TYPE
    local_only: bool = True
    reason: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "available": self.available,
            "state": self.state,
            "deferred_unavailable": self.deferred_unavailable,
            "runtime_available": self.runtime_available,
            "model_id": self.model_id,
            "model_ready": self.model_ready,
            "model_path": self.model_path,
            "model_size_bytes": self.model_size_bytes,
            "license": self.license,
            "compute_type": self.compute_type,
            "local_only": self.local_only,
            "reason": self.reason,
        }


@dataclass(frozen=True)
class VoiceTranscriptionOutput:
    """Kết quả chuyển lời giọng nói cục bộ, khớp hợp đồng `VoiceTranscribeResult`."""

    capture_id: str
    project_id: str
    session_id: str | None
    status: Literal["draft_ready", "cancelled"]
    transcript: str
    language: str | None
    model_id: str
    duration_ms: int | None
    local_only: Literal[True] = True
    temp_file_cleaned: Literal[True] = True
    auto_sent: Literal[False] = False
    logged_draft: Literal[False] = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "capture_id": self.capture_id,
            "project_id": self.project_id,
            "session_id": self.session_id,
            "status": self.status,
            "transcript": self.transcript,
            "language": self.language,
            "model_id": self.model_id,
            "duration_ms": self.duration_ms,
            "local_only": self.local_only,
            "temp_file_cleaned": self.temp_file_cleaned,
            "auto_sent": self.auto_sent,
            "logged_draft": self.logged_draft,
        }


def validate_safe_identifier(value: str, *, field_name: str) -> str:
    cleaned = value.strip()
    if not cleaned or not _SAFE_ID_RE.fullmatch(cleaned) or ".." in cleaned:
        raise VoiceTranscribeError(400, "bad_param", f"Tham số {field_name} không hợp lệ")
    return cleaned


def validate_language_code(language: str | None) -> str | None:
    if language is None:
        return None
    cleaned = language.strip()
    if not cleaned:
        return None
    if not _SAFE_LANG_RE.fullmatch(cleaned):
        raise VoiceTranscribeError(400, "bad_param", "Mã ngôn ngữ không hợp lệ")
    return cleaned


def validate_model_id(model_id: str | None) -> str:
    raw = (model_id or "").strip() or (os.environ.get(WHISPER_MODEL_ENV) or "").strip() or DEFAULT_VOICE_MODEL
    lowered = raw.lower()
    if any(kw in lowered for kw in _FORBIDDEN_MODEL_KEYWORDS):
        raise InvalidVoiceModelError(400, "forbidden_model", "Từ chối model hoặc endpoint giọng nói bị cấm")
    if _URL_SCHEME_RE.match(raw) or "://" in raw:
        raise InvalidVoiceModelError(400, "forbidden_model", "Không cho phép nạp model từ URL từ xa")
    if "\x00" in raw or "/" in raw or "\\" in raw or ".." in raw:
        raise InvalidVoiceModelError(400, "bad_param", "Tên model Whisper không hợp lệ")
    if raw not in SUPPORTED_WHISPER_MODELS:
        supported = ", ".join(SUPPORTED_WHISPER_MODELS)
        raise InvalidVoiceModelError(400, "bad_param", f"Model Whisper không được hỗ trợ: {raw!r} (hỗ trợ: {supported})")
    return raw


def validate_model_download_url(
    raw_url: str,
    *,
    allowed_hosts: frozenset[str] = ALLOWED_MODEL_DOWNLOAD_HOSTS,
) -> str:
    """Kiểm URL tải model thủ công: chỉ nhận HTTPS thuộc danh sách host tin cậy, chặn Parakeet/cloud ASR."""
    cleaned = (raw_url or "").strip()
    lowered = cleaned.lower()
    if not cleaned or any(ch.isspace() for ch in cleaned):
        raise InvalidVoiceModelError(400, "bad_url", "URL tải model Whisper không hợp lệ")
    if any(kw in lowered for kw in _FORBIDDEN_MODEL_KEYWORDS):
        raise InvalidVoiceModelError(400, "forbidden_model", "Từ chối URL model Parakeet/experimental bị cấm")
    parsed = urlparse(cleaned)
    if parsed.scheme.lower() != "https" or parsed.username or parsed.password or not parsed.hostname:
        raise InvalidVoiceModelError(400, "bad_url", "Chỉ cho phép tải model Whisper qua HTTPS tin cậy")
    host = parsed.hostname.lower().rstrip(".")
    allowed = any(host == item or host.endswith(f".{item}") for item in allowed_hosts)
    if not allowed:
        raise InvalidVoiceModelError(400, "bad_url", f"Tên miền tải model không nằm trong allowlist: {host}")
    return cleaned


def verify_file_sha256(path: Path, expected_sha256: str) -> bool:
    """Kiểm tra SHA-256 của tệp model cục bộ bằng `O_NOFOLLOW` và so sánh constant-time."""
    expected = (expected_sha256 or "").strip().lower()
    if not is_valid_sha256(expected):
        raise ValueError("Mã kiểm SHA-256 không hợp lệ")
    try:
        st = path.lstat()
    except OSError:
        return False
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        return False
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        return False
    digest = hashlib.sha256()
    with os.fdopen(fd, "rb") as stream:
        st_open = os.fstat(stream.fileno())
        if not stat.S_ISREG(st_open.st_mode):
            return False
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return hmac.compare_digest(digest.hexdigest().lower(), expected)


def detect_audio_format(data: bytes, *, max_bytes: int = MAX_VOICE_AUDIO_BYTES) -> str:
    """Xác thực kích thước và magic bytes của âm thanh (WAV / WebM EBML / OggS)."""
    if not data:
        raise InvalidAudioError(400, "empty_audio", "Dữ liệu âm thanh rỗng")
    if len(data) > max_bytes:
        raise InvalidAudioError(413, "audio_too_large", f"Tệp âm thanh vượt giới hạn {max_bytes} byte")
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        return "wav"
    if len(data) >= 4 and data[:4] == b"\x1a\x45\xdf\xa3":
        return "webm"
    if len(data) >= 4 and data[:4] == b"OggS":
        return "ogg"
    raise InvalidAudioError(400, "unsupported_audio_format", "Định dạng âm thanh không hợp lệ (chỉ hỗ trợ WAV, WebM, Ogg)")


def validate_mime_type(mime_type: str | None) -> str | None:
    if mime_type is None:
        return None
    base = mime_type.split(";", 1)[0].strip().lower()
    if not base:
        return None
    if base not in ALLOWED_AUDIO_MIME_TYPES:
        raise InvalidAudioError(400, "unsupported_audio_format", f"MIME âm thanh không được hỗ trợ: {base}")
    return base


def _read_magic_head(path: Path, *, max_bytes: int) -> bytes:
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags)
    except OSError as exc:
        raise UnsafeVoicePathError(403, "unsafe_path", "Không mở được tệp âm thanh tạm an toàn") from exc
    with os.fdopen(fd, "rb") as stream:
        st = os.fstat(stream.fileno())
        if not stat.S_ISREG(st.st_mode):
            raise UnsafeVoicePathError(403, "unsafe_path", "Đường dẫn âm thanh không phải tệp thường")
        if st.st_size == 0:
            raise InvalidAudioError(400, "empty_audio", "Tệp âm thanh rỗng")
        if st.st_size > max_bytes:
            raise InvalidAudioError(413, "audio_too_large", f"Tệp âm thanh vượt giới hạn {max_bytes} byte")
        return stream.read(16)


def validate_temp_audio_path(
    audio_path: str | Path,
    *,
    allowed_roots: Sequence[Path],
    max_bytes: int = MAX_VOICE_AUDIO_BYTES,
) -> Path:
    """Xác thực đường dẫn tệp âm thanh tạm nằm trong `allowed_roots`, chặn symlink và path traversal."""
    raw_str = str(audio_path)
    if not raw_str or "\x00" in raw_str or raw_str[:2] in ("\\\\", "//") or _URL_SCHEME_RE.match(raw_str):
        raise UnsafeVoicePathError(400, "unsafe_path", "Đường dẫn âm thanh không hợp lệ")
    raw = Path(raw_str)
    if ".." in raw.parts:
        raise UnsafeVoicePathError(400, "unsafe_path", "Từ chối đường dẫn chứa '..'")

    for root in allowed_roots:
        try:
            canonical_root = Path(root).resolve()
        except OSError:
            continue
        try:
            resolved = resolve_contained_path(canonical_root, raw, max_bytes=max_bytes, must_be_file=True)
            return resolved
        except FileTooLargeError as exc:
            raise InvalidAudioError(413, "audio_too_large", str(exc)) from exc
        except FileNotFoundError:
            continue
        except UnsafeProjectPathError:
            continue
    raise UnsafeVoicePathError(403, "unsafe_path", "Tệp âm thanh nằm ngoài thư mục tạm được phép hoặc không tồn tại")


def _default_model_dirs() -> list[Path]:
    dirs: list[Path] = []
    raw = (os.environ.get(WHISPER_MODELS_DIR_ENV) or "").strip()
    if raw:
        dirs.append(Path(raw))
    for env_key in ("NEXGRAPH_USER_DATA_DIR", "NEXGRAPH_DATA_DIR"):
        raw = (os.environ.get(env_key) or "").strip()
        if raw:
            base = Path(raw)
            dirs.append(base / "models" / "whisper")
            dirs.append(base / "models")
    raw = (os.environ.get(WHISPER_DIR_ENV) or "").strip()
    if raw:
        dirs.append(Path(raw))
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        dirs.append(Path(meipass) / "resources" / "models" / "whisper")
        dirs.append(Path(meipass) / "models" / "whisper")
    pkg_root = Path(__file__).resolve().parents[3]
    dirs.append(pkg_root / "resources" / "models" / "whisper")
    dirs.append(pkg_root.parent / "resources" / "models" / "whisper")
    dirs.append(pkg_root.parent.parent / "apps" / "desktop" / "build-resources" / "whisper")
    return dirs


def _has_complete_whisper_model(model_dir: Path) -> bool:
    try:
        if model_dir.is_symlink() or not model_dir.is_dir():
            return False
        for name in WHISPER_REQUIRED_FILES:
            p = model_dir / name
            if p.is_symlink() or not p.is_file() or p.stat().st_size == 0:
                return False
        return any(
            not (model_dir / name).is_symlink()
            and (model_dir / name).is_file()
            and (model_dir / name).stat().st_size > 0
            for name in WHISPER_VOCAB_FILES
        )
    except OSError:
        return False


def _dir_size_bytes(model_dir: Path) -> int:
    total = 0
    try:
        for entry in model_dir.iterdir():
            if entry.is_symlink() or not entry.is_file():
                continue
            total += entry.stat().st_size
    except OSError:
        return 0
    return total


MAX_LOADED_MODELS = 2


def _has_symlink_component(path: Path) -> bool:
    cur = path
    seen: set[Path] = set()
    while cur not in seen:
        seen.add(cur)
        try:
            if cur.is_symlink():
                return True
        except OSError:
            return True
        if cur.parent == cur:
            break
        cur = cur.parent
    return False


def _validate_explicit_model_path(
    raw_path: str | Path,
    *,
    allowed_roots: Sequence[Path] | None = None,
) -> Path:
    raw_str = str(raw_path).strip()
    lowered = raw_str.lower()
    if not raw_str or "\x00" in raw_str or raw_str[:2] in ("\\\\", "//") or _URL_SCHEME_RE.match(raw_str):
        raise UnsafeVoicePathError(400, "unsafe_path", "Đường dẫn model Whisper không hợp lệ")
    if any(kw in lowered for kw in _FORBIDDEN_MODEL_KEYWORDS):
        raise InvalidVoiceModelError(400, "forbidden_model", "Từ chối model bị cấm")
    p = Path(raw_str)
    if ".." in p.parts:
        raise UnsafeVoicePathError(400, "unsafe_path", "Từ chối đường dẫn model chứa '..'")
    if _has_symlink_component(p):
        raise UnsafeVoicePathError(400, "unsafe_path", "Từ chối thư mục model hoặc thư mục cha là symlink")
    try:
        resolved = p.resolve()
    except OSError as exc:
        raise UnsafeVoicePathError(400, "unsafe_path", "Không kiểm tra được đường dẫn model") from exc
    if allowed_roots is not None:
        contained = False
        for root in allowed_roots:
            try:
                if _has_symlink_component(root) or not root.exists():
                    continue
                if resolved.is_relative_to(root.resolve()):
                    contained = True
                    break
            except (OSError, ValueError):
                continue
        if not contained:
            raise UnsafeVoicePathError(400, "unsafe_path", "Đường dẫn model nằm ngoài thư mục model được phép")
    return resolved


class WhisperModelManager:
    """Quản lý runtime & model `faster-whisper` (MIT) cục bộ, không tự tải khi transcribe."""

    def __init__(
        self,
        *,
        model_dirs: Sequence[Path] | None = None,
        runtime_loader: Callable[[], Any] | None = None,
        has_runtime_fn: Callable[[], bool] | None = None,
        temp_dir: Path | None = None,
    ) -> None:
        self._explicit_model_dirs = model_dirs is not None
        self.model_dirs = tuple(Path(d) for d in model_dirs) if model_dirs is not None else ()
        self._runtime_loader = runtime_loader
        self._has_runtime_fn = has_runtime_fn
        self.temp_dir = Path(temp_dir) if temp_dir is not None else None
        self._model_lock = threading.Lock()
        self._loaded_models: OrderedDict[tuple[str, str], Any] = OrderedDict()

    def has_runtime(self) -> bool:
        if self._has_runtime_fn is not None:
            return bool(self._has_runtime_fn())
        if self._runtime_loader is not None:
            return True
        return find_spec("faster_whisper") is not None

    def _get_whisper_cls(self) -> Any:
        if self._runtime_loader is not None:
            return self._runtime_loader()
        try:
            from faster_whisper import WhisperModel
        except ImportError as exc:
            raise VoiceDeferredUnavailableError(
                "runtime_unavailable",
                "Chưa cài runtime faster-whisper (MIT) trên máy; chuyển sang nhập phím.",
            ) from exc
        return WhisperModel

    def find_local_model(
        self,
        model_id: str | None = None,
        *,
        explicit_model_path: str | Path | None = None,
    ) -> Path | None:
        safe_model = validate_model_id(model_id)
        search_dirs: list[Path] = list(self.model_dirs) if self._explicit_model_dirs else _default_model_dirs()
        if explicit_model_path is not None and str(explicit_model_path).strip():
            cand = _validate_explicit_model_path(explicit_model_path, allowed_roots=search_dirs)
            return cand if _has_complete_whisper_model(cand) else None
        candidate_names = (
            safe_model,
            f"faster-whisper-{safe_model}",
            f"whisper-{safe_model}-int8",
            f"{safe_model}-int8",
        )
        seen: set[Path] = set()
        for base in search_dirs:
            try:
                if base.is_symlink() or not base.is_dir():
                    continue
                resolved_base = base.resolve()
            except OSError:
                continue
            if resolved_base in seen:
                continue
            seen.add(resolved_base)
            for name in candidate_names:
                cand = resolved_base / name
                if _has_complete_whisper_model(cand):
                    return cand.resolve()
        return None

    def verify_model_hashes(self, model_dir: Path, expected_hashes: Mapping[str, str]) -> bool:
        if not expected_hashes:
            return False
        for filename, expected_sha in expected_hashes.items():
            if "/" in filename or "\\" in filename or ".." in filename:
                return False
            if not verify_file_sha256(model_dir / filename, expected_sha):
                return False
        return True

    def status(
        self,
        model_id: str | None = None,
        *,
        explicit_model_path: str | Path | None = None,
    ) -> WhisperStatus:
        safe_model = validate_model_id(model_id)
        runtime_ok = self.has_runtime()
        local_dir = self.find_local_model(safe_model, explicit_model_path=explicit_model_path)
        model_ok = local_dir is not None
        size_bytes = _dir_size_bytes(local_dir) if local_dir is not None else 0

        if not runtime_ok:
            return WhisperStatus(
                available=False,
                state="runtime_unavailable",
                deferred_unavailable=True,
                runtime_available=False,
                model_id=safe_model,
                model_ready=model_ok,
                model_path=str(local_dir) if local_dir else None,
                model_size_bytes=size_bytes,
                reason="Thiếu runtime faster-whisper (MIT); giữ nhập phím bình thường.",
            )
        if not model_ok:
            return WhisperStatus(
                available=False,
                state="model_missing",
                deferred_unavailable=True,
                runtime_available=True,
                model_id=safe_model,
                model_ready=False,
                model_path=None,
                model_size_bytes=0,
                reason=f"Chưa có model Whisper '{safe_model}' INT8 cục bộ.",
            )
        return WhisperStatus(
            available=True,
            state="ready",
            deferred_unavailable=False,
            runtime_available=True,
            model_id=safe_model,
            model_ready=True,
            model_path=str(local_dir),
            model_size_bytes=size_bytes,
            reason=None,
        )

    def load_model(
        self,
        model_id: str | None = None,
        *,
        explicit_model_path: str | Path | None = None,
    ) -> Any:
        safe_model = validate_model_id(model_id)
        if not self.has_runtime():
            raise VoiceDeferredUnavailableError(
                "runtime_unavailable",
                "Chưa cài runtime faster-whisper (MIT) trên máy; chuyển sang nhập phím.",
            )
        local_dir = self.find_local_model(safe_model, explicit_model_path=explicit_model_path)
        if local_dir is None:
            raise VoiceDeferredUnavailableError(
                "model_missing",
                f"Chưa có model Whisper '{safe_model}' INT8 cục bộ; không tự tải khi chuyển lời.",
            )
        cache_key = (str(local_dir), DEFAULT_COMPUTE_TYPE)
        if self._runtime_loader is None:
            with self._model_lock:
                cached = self._loaded_models.get(cache_key)
                if cached is not None:
                    self._loaded_models.move_to_end(cache_key)
                    return cached
        whisper_cls = self._get_whisper_cls()
        kwargs: dict[str, Any] = {"device": "cpu", "compute_type": DEFAULT_COMPUTE_TYPE}
        try:
            sig = inspect.signature(whisper_cls)
            if "local_files_only" in sig.parameters or any(
                p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
            ):
                kwargs["local_files_only"] = True
        except (TypeError, ValueError):
            pass
        instance = whisper_cls(str(local_dir), **kwargs)
        if self._runtime_loader is None:
            with self._model_lock:
                self._loaded_models[cache_key] = instance
                self._loaded_models.move_to_end(cache_key)
                while len(self._loaded_models) > MAX_LOADED_MODELS:
                    self._loaded_models.popitem(last=False)
        return instance

    def transcribe_file(
        self,
        audio_path: Path,
        *,
        model_id: str | None = None,
        explicit_model_path: str | Path | None = None,
        language: str | None = None,
        cancel: threading.Event | None = None,
        capture_id: str = "",
    ) -> tuple[str, str | None]:
        if cancel is not None and cancel.is_set():
            raise VoiceCancelledError(capture_id)
        model = self.load_model(model_id, explicit_model_path=explicit_model_path)
        if cancel is not None and cancel.is_set():
            raise VoiceCancelledError(capture_id)

        transcribe_kwargs: dict[str, Any] = {"beam_size": 5}
        if language is not None:
            transcribe_kwargs["language"] = language
        segments, info = model.transcribe(str(audio_path), **transcribe_kwargs)
        parts: list[str] = []
        for seg in segments:
            if cancel is not None and cancel.is_set():
                raise VoiceCancelledError(capture_id)
            text = str(getattr(seg, "text", "") or "").strip()
            if text:
                parts.append(text)
        if cancel is not None and cancel.is_set():
            raise VoiceCancelledError(capture_id)
        detected = getattr(info, "language", None) or language
        return " ".join(parts), str(detected) if detected else None


class VoiceCancelRegistry:
    """Sổ huỷ có giới hạn kích thước cho các phiên giải mã giọng nói đang chạy."""

    def __init__(self, *, max_history: int = 256) -> None:
        self._lock = threading.Lock()
        self._active: dict[str, threading.Event] = {}
        self._cancelled: OrderedDict[str, None] = OrderedDict()
        self._max_history = max(16, max_history)

    def register(self, capture_id: str) -> threading.Event:
        with self._lock:
            ev = threading.Event()
            if capture_id in self._cancelled:
                ev.set()
            self._active[capture_id] = ev
            return ev

    def cancel(self, capture_id: str) -> bool:
        with self._lock:
            self._cancelled[capture_id] = None
            self._cancelled.move_to_end(capture_id)
            while len(self._cancelled) > self._max_history:
                self._cancelled.popitem(last=False)
            ev = self._active.get(capture_id)
            if ev is not None:
                ev.set()
                return True
            return False

    def finish(self, capture_id: str) -> None:
        with self._lock:
            self._active.pop(capture_id, None)


def _create_secure_temp_audio(data: bytes, ext: str, temp_dir: Path | None) -> Path:
    target_dir = Path(temp_dir) if temp_dir is not None else Path(tempfile.gettempdir())
    target_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
        mode="wb",
        prefix="nexgraph-voice-",
        suffix=f".{ext}",
        dir=target_dir,
        delete=False,
    ) as fh:
        fh.write(data)
        fh.flush()
        tmp_path = Path(fh.name)
    if os.name != "nt":
        os.chmod(tmp_path, 0o600)
    return tmp_path


def transcribe_audio_bytes(
    data: bytes,
    *,
    capture_id: str,
    project_id: str,
    manager: WhisperModelManager,
    session_id: str | None = None,
    model_id: str | None = None,
    explicit_model_path: str | Path | None = None,
    language: str | None = None,
    mime_type: str | None = None,
    duration_ms: int | None = None,
    cancel: threading.Event | None = None,
    temp_dir: Path | None = None,
) -> VoiceTranscriptionOutput:
    """Giải mã buffer âm thanh qua tệp tạm `0o600`, luôn `unlink` trong `finally`, không ghi log draft."""
    safe_capture = validate_safe_identifier(capture_id, field_name="capture_id")
    safe_project = validate_safe_identifier(project_id, field_name="project_id")
    safe_session = validate_safe_identifier(session_id, field_name="session_id") if session_id else None
    safe_lang = validate_language_code(language)
    safe_model = validate_model_id(model_id)
    validate_mime_type(mime_type)
    ext = detect_audio_format(data)

    tmp_path = _create_secure_temp_audio(data, ext, temp_dir or manager.temp_dir)
    try:
        logger.debug("Bắt đầu chuyển lời cục bộ capture=%s model=%s", safe_capture, safe_model)
        transcript, detected_lang = manager.transcribe_file(
            tmp_path,
            model_id=safe_model,
            explicit_model_path=explicit_model_path,
            language=safe_lang,
            cancel=cancel,
            capture_id=safe_capture,
        )
        return VoiceTranscriptionOutput(
            capture_id=safe_capture,
            project_id=safe_project,
            session_id=safe_session,
            status="draft_ready",
            transcript=transcript,
            language=detected_lang,
            model_id=safe_model,
            duration_ms=duration_ms,
        )
    finally:
        tmp_path.unlink(missing_ok=True)


def transcribe_staged_audio_file(
    audio_path: str | Path,
    *,
    allowed_roots: Sequence[Path],
    capture_id: str,
    project_id: str,
    manager: WhisperModelManager,
    session_id: str | None = None,
    model_id: str | None = None,
    explicit_model_path: str | Path | None = None,
    language: str | None = None,
    mime_type: str | None = None,
    duration_ms: int | None = None,
    cancel: threading.Event | None = None,
) -> VoiceTranscriptionOutput:
    """Giải mã tệp âm thanh tạm đã được kiểm biên trong `allowed_roots`, luôn `unlink` trong `finally`."""
    safe_capture = validate_safe_identifier(capture_id, field_name="capture_id")
    safe_project = validate_safe_identifier(project_id, field_name="project_id")
    safe_session = validate_safe_identifier(session_id, field_name="session_id") if session_id else None
    safe_lang = validate_language_code(language)
    safe_model = validate_model_id(model_id)
    validate_mime_type(mime_type)
    resolved = validate_temp_audio_path(audio_path, allowed_roots=allowed_roots)
    try:
        head = _read_magic_head(resolved, max_bytes=MAX_VOICE_AUDIO_BYTES)
        detect_audio_format(head)
        logger.debug("Bắt đầu chuyển lời tệp tạm cục bộ capture=%s model=%s", safe_capture, safe_model)
        transcript, detected_lang = manager.transcribe_file(
            resolved,
            model_id=safe_model,
            explicit_model_path=explicit_model_path,
            language=safe_lang,
            cancel=cancel,
            capture_id=safe_capture,
        )
        return VoiceTranscriptionOutput(
            capture_id=safe_capture,
            project_id=safe_project,
            session_id=safe_session,
            status="draft_ready",
            transcript=transcript,
            language=detected_lang,
            model_id=safe_model,
            duration_ms=duration_ms,
        )
    finally:
        resolved.unlink(missing_ok=True)
