"""Kiểm thử M5 `G051` (`K09`): chuyển lời giọng nói local-first (`faster-whisper` MIT), dọn tệp tạm & bảo mật."""
from __future__ import annotations

import base64
import hashlib
import logging
import sys
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.testclient import TestClient

from nexgraph_engine.analysis.query.model_view import MODEL_AUDIENCE_HEADER
from nexgraph_engine.indexing.docs import voice_transcribe as vt
from nexgraph_engine.interfaces.api import routes_voice
from nexgraph_engine.interfaces.api.errors import ApiError, error_response

_WAV_SAMPLE = b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00"
_WEBM_SAMPLE = b"\x1a\x45\xdf\xa3\x9f\x42\x86\x81\x01\x42\xf7\x81\x01\x42\xf2\x81"
_OGG_SAMPLE = b"OggS\x00\x02\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00"


def _write_whisper_model(directory: Path) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "model.bin").write_bytes(b"ct2-int8-small-weights")
    (directory / "config.json").write_text('{"model_type": "whisper"}', encoding="utf-8")
    (directory / "tokenizer.json").write_text('{"tokenizer": "ok"}', encoding="utf-8")
    (directory / "vocabulary.txt").write_text("xin\nchao\n", encoding="utf-8")
    return directory


def _build_voice_app(*, manager: vt.WhisperModelManager | None = None, temp_dir: Path | None = None) -> FastAPI:
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    if manager is not None:
        app.state.voice_manager = manager
    if temp_dir is not None:
        app.state.voice_temp_dir = temp_dir

    @app.exception_handler(ApiError)
    async def _api_error(_: Request, exc: ApiError):
        return error_response(exc.status, exc.code, exc.message)

    @app.exception_handler(RequestValidationError)
    async def _validation(_: Request, exc: RequestValidationError):
        first = exc.errors()[0] if exc.errors() else {}
        where = ".".join(str(p) for p in first.get("loc", ())[1:]) or "request"
        return error_response(400, "bad_param", f"Tham số không hợp lệ ({where}): {first.get('msg', '')}")

    app.include_router(routes_voice.router)
    return app


def test_detect_audio_format_magic_bytes_and_rejects_garbage_or_oversized():
    assert vt.detect_audio_format(_WAV_SAMPLE) == "wav"
    assert vt.detect_audio_format(_WEBM_SAMPLE) == "webm"
    assert vt.detect_audio_format(_OGG_SAMPLE) == "ogg"

    with pytest.raises(vt.InvalidAudioError) as exc_empty:
        vt.detect_audio_format(b"")
    assert exc_empty.value.code == "empty_audio"

    for garbage in (
        b"MZ\x90\x00\x03\x00\x00\x00",
        b"<html>not audio</html>",
        b"RIFF\x00\x00\x00\x00AVI ",
        b"RIFF\x00\x00",
        b"\x00\x01\x02\x03",
    ):
        with pytest.raises(vt.InvalidAudioError) as exc_bad:
            vt.detect_audio_format(garbage)
        assert exc_bad.value.code == "unsupported_audio_format"

    with pytest.raises(vt.InvalidAudioError) as exc_big:
        vt.detect_audio_format(_WAV_SAMPLE, max_bytes=16)
    assert exc_big.value.status == 413 and exc_big.value.code == "audio_too_large"


def test_rejects_parakeet_experimental_voice_session_and_untrusted_urls():
    for bad_model in (
        "parakeet",
        "nvidia/parakeet-tdt-0.6b-v2",
        "Parakeet-RNNT",
        "/api/experimental/voice/session",
        "https://api.openai.com/v1/audio/transcriptions",
        "../evil-model",
    ):
        with pytest.raises(vt.InvalidVoiceModelError):
            vt.validate_model_id(bad_model)

    for bad_url in (
        "http://huggingface.co/Systran/faster-whisper-small/resolve/main/model.bin",
        "https://user:pass@huggingface.co/Systran/faster-whisper-small/resolve/main/model.bin",
        "https://api.openai.com/v1/audio/transcriptions",
        "https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2/resolve/main/model.nemo",
        "https://huggingface.co/api/experimental/voice/session",
        "file:///etc/passwd",
    ):
        with pytest.raises(vt.InvalidVoiceModelError):
            vt.validate_model_download_url(bad_url)

    ok_url = "https://huggingface.co/Systran/faster-whisper-small/resolve/main/model.bin"
    assert vt.validate_model_download_url(ok_url) == ok_url


def test_verify_file_sha256_and_symlink_rejection(tmp_path: Path):
    target = tmp_path / "model.bin"
    payload = b"whisper-int8-binary"
    target.write_bytes(payload)
    good_sha = hashlib.sha256(payload).hexdigest()
    assert vt.verify_file_sha256(target, good_sha) is True
    assert vt.verify_file_sha256(target, "0" * 64) is False

    # Chặn traversal & path ngoài vùng cho phép
    allowed_dir = tmp_path / "voice_tmp"
    allowed_dir.mkdir()
    outside = tmp_path / "secret.wav"
    outside.write_bytes(_WAV_SAMPLE)

    for bad_path in (str(outside), "../secret.wav", "\\\\server\\share\\x.wav", "https://evil/a.wav", "a\x00b.wav"):
        with pytest.raises(vt.UnsafeVoicePathError):
            vt.validate_temp_audio_path(bad_path, allowed_roots=[allowed_dir])

    # Chặn symlink trên tệp âm thanh (thử thật nếu OS cho phép + kiểm giả lập)
    link_path = allowed_dir / "link.wav"
    try:
        link_path.symlink_to(outside)
    except OSError:
        pass
    else:
        with pytest.raises(vt.UnsafeVoicePathError):
            vt.validate_temp_audio_path(link_path, allowed_roots=[allowed_dir])
        assert vt.verify_file_sha256(link_path, good_sha) is False


def test_temp_file_cleaned_in_finally_on_success_error_and_cancel(tmp_path: Path, caplog):
    model_dir = _write_whisper_model(tmp_path / "models" / "small")
    voice_tmp = tmp_path / "voice_tmp"
    voice_tmp.mkdir()

    seen_paths: list[Path] = []
    loaded_kwargs: list[dict[str, object]] = []
    secret_draft = "mở hàm xác nhận thanh toán secretDraftToken123"

    class FakeModel:
        def __init__(self, path: str, *, device: str, compute_type: str, local_files_only: bool = False) -> None:
            loaded_kwargs.append({
                "path": path,
                "device": device,
                "compute_type": compute_type,
                "local_files_only": local_files_only,
            })

        def transcribe(self, audio_path: str, beam_size: int = 5, language: str | None = None):
            p = Path(audio_path)
            seen_paths.append(p)
            assert p.is_file()
            return iter([SimpleNamespace(text=secret_draft)]), SimpleNamespace(language=language or "vi")

    manager = vt.WhisperModelManager(
        model_dirs=[tmp_path / "models"],
        runtime_loader=lambda: FakeModel,
        temp_dir=voice_tmp,
    )

    caplog.set_level(logging.DEBUG)
    out = vt.transcribe_audio_bytes(
        _WAV_SAMPLE,
        capture_id="cap-ok-1",
        project_id="proj-1",
        session_id="sess-1",
        manager=manager,
        model_id="small",
        language="vi",
        duration_ms=420,
    )
    assert out.status == "draft_ready"
    assert out.transcript == secret_draft
    assert out.local_only is True
    assert out.temp_file_cleaned is True
    assert out.auto_sent is False
    assert out.logged_draft is False
    assert Path(str(loaded_kwargs[0]["path"])) == model_dir.resolve()
    assert loaded_kwargs[0]["compute_type"] == "int8"
    assert loaded_kwargs[0]["local_files_only"] is True
    assert len(seen_paths) == 1 and not seen_paths[0].exists()
    assert list(voice_tmp.iterdir()) == []
    assert "secretDraftToken123" not in caplog.text
    assert "xác nhận thanh toán" not in caplog.text

    # Ca lỗi giữa chừng: vẫn xoá 100% file tạm trong finally
    seen_paths.clear()

    class FailingModel:
        def __init__(self, path: str, **kwargs) -> None:
            pass

        def transcribe(self, audio_path: str, **kwargs):
            p = Path(audio_path)
            seen_paths.append(p)
            assert p.is_file()
            raise RuntimeError("ctranslate2 decode failure")

    failing_manager = vt.WhisperModelManager(
        model_dirs=[tmp_path / "models"],
        runtime_loader=lambda: FailingModel,
        temp_dir=voice_tmp,
    )
    with pytest.raises(RuntimeError, match="decode failure"):
        vt.transcribe_audio_bytes(
            _WEBM_SAMPLE,
            capture_id="cap-err-1",
            project_id="proj-1",
            manager=failing_manager,
        )
    assert len(seen_paths) == 1 and not seen_paths[0].exists()
    assert list(voice_tmp.iterdir()) == []

    # Ca huỷ giữa dòng generator: ném VoiceCancelledError và vẫn xoá 100% file tạm
    seen_paths.clear()
    cancel_ev = threading.Event()

    class CancellableModel:
        def __init__(self, path: str, **kwargs) -> None:
            pass

        def transcribe(self, audio_path: str, **kwargs):
            p = Path(audio_path)
            seen_paths.append(p)
            assert p.is_file()

            def _gen():
                yield SimpleNamespace(text="mở hàm")
                cancel_ev.set()
                yield SimpleNamespace(text="không được phép xuất hiện")

            return _gen(), SimpleNamespace(language="vi")

    cancel_manager = vt.WhisperModelManager(
        model_dirs=[tmp_path / "models"],
        runtime_loader=lambda: CancellableModel,
        temp_dir=voice_tmp,
    )
    with pytest.raises(vt.VoiceCancelledError):
        vt.transcribe_audio_bytes(
            _OGG_SAMPLE,
            capture_id="cap-cancel-1",
            project_id="proj-1",
            manager=cancel_manager,
            cancel=cancel_ev,
        )
    assert len(seen_paths) == 1 and not seen_paths[0].exists()
    assert list(voice_tmp.iterdir()) == []
    assert "không được phép xuất hiện" not in caplog.text


def test_routes_voice_status_and_deferred_unavailable_when_runtime_or_model_missing(tmp_path: Path):
    # Thiếu runtime faster-whisper
    no_runtime = vt.WhisperModelManager(
        model_dirs=[tmp_path / "empty_models"],
        has_runtime_fn=lambda: False,
        temp_dir=tmp_path / "vtmp",
    )
    client_no_rt = TestClient(_build_voice_app(manager=no_runtime, temp_dir=tmp_path / "vtmp"))
    r_status = client_no_rt.get("/v1/voice/status?model=small")
    assert r_status.status_code == 200
    body_status = r_status.json()
    assert body_status["available"] is False
    assert body_status["state"] == "runtime_unavailable"
    assert body_status["deferred_unavailable"] is True
    assert body_status["license"] == "MIT"
    assert body_status["local_only"] is True

    r_tr = client_no_rt.post(
        "/v1/voice/transcribe",
        json={
            "project_id": "proj-1",
            "capture_id": "cap-defer-1",
            "model_id": "small",
            "audio_base64": base64.b64encode(_WAV_SAMPLE).decode("ascii"),
        },
    )
    assert r_tr.status_code == 503
    tr_json = r_tr.json()
    assert tr_json["error"]["code"] == "deferred_unavailable"
    assert tr_json["state"] == "deferred_unavailable"
    assert tr_json["detail_state"] == "runtime_unavailable"
    assert tr_json["deferred_unavailable"] is True
    assert tr_json["local_only"] is True
    assert tr_json["temp_file_cleaned"] is True
    assert tr_json["auto_sent"] is False
    assert tr_json["logged_draft"] is False
    assert not (tmp_path / "vtmp").exists() or list((tmp_path / "vtmp").iterdir()) == []

    # Có runtime giả nhưng thiếu model cục bộ -> model_missing, không tự tải
    no_model = vt.WhisperModelManager(
        model_dirs=[tmp_path / "empty_models"],
        runtime_loader=lambda: object(),
        has_runtime_fn=lambda: True,
        temp_dir=tmp_path / "vtmp2",
    )
    client_no_model = TestClient(_build_voice_app(manager=no_model, temp_dir=tmp_path / "vtmp2"))
    r_status2 = client_no_model.get("/v1/voice/status?model=small")
    assert r_status2.status_code == 200
    assert r_status2.json()["state"] == "model_missing"
    assert r_status2.json()["deferred_unavailable"] is True

    r_tr2 = client_no_model.post(
        "/v1/voice/transcribe",
        json={
            "project_id": "proj-1",
            "capture_id": "cap-defer-2",
            "model_id": "small",
            "audio_base64": base64.b64encode(_WEBM_SAMPLE).decode("ascii"),
        },
    )
    assert r_tr2.status_code == 503
    assert r_tr2.json()["detail_state"] == "model_missing"
    assert r_tr2.json()["temp_file_cleaned"] is True
    assert list((tmp_path / "vtmp2").iterdir()) == []


def test_routes_voice_blocks_model_audience_rejects_bad_inputs_and_supports_cancel(tmp_path: Path, caplog):
    _write_whisper_model(tmp_path / "models" / "small")
    voice_tmp = tmp_path / "voice_tmp"
    voice_tmp.mkdir()

    class MockModel:
        def __init__(self, path: str, **kwargs) -> None:
            pass

        def transcribe(self, audio_path: str, **kwargs):
            return iter([SimpleNamespace(text="mở hàm confirmPayment privateDraft99")]), SimpleNamespace(language="vi")

    manager = vt.WhisperModelManager(
        model_dirs=[tmp_path / "models"],
        runtime_loader=lambda: MockModel,
        temp_dir=voice_tmp,
    )
    app = _build_voice_app(manager=manager, temp_dir=voice_tmp)
    client = TestClient(app)

    # Chặn X-NexGraph-Audience: model trên mọi route giọng nói
    model_headers = {MODEL_AUDIENCE_HEADER: "model"}
    assert client.get("/v1/voice/status", headers=model_headers).status_code == 403
    assert client.post(
        "/v1/voice/transcribe",
        headers=model_headers,
        json={"project_id": "p1", "audio_base64": base64.b64encode(_WAV_SAMPLE).decode("ascii")},
    ).status_code == 403
    assert client.post("/v1/voice/transcribe/cap-1/cancel", headers=model_headers).status_code == 403

    # Từ chối Parakeet / tệp rác / path traversal
    assert client.get("/v1/voice/status?model=parakeet").status_code == 400
    assert client.post(
        "/v1/voice/transcribe",
        json={
            "project_id": "p1",
            "model_id": "parakeet",
            "audio_base64": base64.b64encode(_WAV_SAMPLE).decode("ascii"),
        },
    ).status_code == 400
    assert client.post(
        "/v1/voice/transcribe",
        json={
            "project_id": "p1",
            "audio_base64": base64.b64encode(b"NOT_AUDIO_DATA").decode("ascii"),
        },
    ).status_code == 400
    assert client.post(
        "/v1/voice/transcribe",
        json={
            "project_id": "p1",
            "audio_path": str(tmp_path / "outside.wav"),
        },
    ).status_code in (400, 403)

    # Chuyển lời qua staged audio_path hợp lệ: tự xoá tệp tạm và không ghi log nháp
    staged = voice_tmp / "capture-1.wav"
    staged.write_bytes(_WAV_SAMPLE)
    caplog.set_level(logging.DEBUG)
    ok_resp = client.post(
        "/v1/voice/transcribe",
        json={
            "project_id": "proj-1",
            "session_id": "sess-1",
            "capture_id": "cap-staged-1",
            "model_id": "small",
            "mime_type": "audio/wav",
            "audio_path": str(staged),
        },
    )
    assert ok_resp.status_code == 200, ok_resp.text
    payload = ok_resp.json()
    assert payload == {
        "capture_id": "cap-staged-1",
        "project_id": "proj-1",
        "session_id": "sess-1",
        "status": "draft_ready",
        "transcript": "mở hàm confirmPayment privateDraft99",
        "language": "vi",
        "model_id": "small",
        "duration_ms": None,
        "local_only": True,
        "temp_file_cleaned": True,
        "auto_sent": False,
        "logged_draft": False,
    }
    assert not staged.exists()
    assert "privateDraft99" not in caplog.text
    assert "confirmPayment" not in caplog.text

    # Huỷ trước khi transcribe chạy -> trả status=cancelled và vẫn xoá tệp tạm
    cancel_resp = client.post("/v1/voice/transcribe/cap-pre-cancel/cancel")
    assert cancel_resp.status_code == 200
    assert cancel_resp.json()["cancelled"] is True

    staged_cancel = voice_tmp / "capture-cancel.webm"
    staged_cancel.write_bytes(_WEBM_SAMPLE)
    cancelled_tr = client.post(
        "/v1/voice/transcribe",
        json={
            "project_id": "proj-1",
            "capture_id": "cap-pre-cancel",
            "mime_type": "audio/webm;codecs=opus",
            "audio_path": str(staged_cancel),
        },
    )
    assert cancelled_tr.status_code == 200
    c_body = cancelled_tr.json()
    assert c_body["status"] == "cancelled"
    assert c_body["transcript"] == ""
    assert c_body["temp_file_cleaned"] is True
    assert c_body["auto_sent"] is False
    assert c_body["logged_draft"] is False
    assert not staged_cancel.exists()


def test_voice_transcribe_module_is_isolated_from_media_analysis_and_sqlite():
    import ast

    src = Path(vt.__file__).read_text(encoding="utf-8")
    tree = ast.parse(src)
    imported: list[str] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported.extend(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            imported.append(node.module)

    for mod in imported:
        assert "analysis" not in mod, f"Forbidden analysis import: {mod}"
        assert "media" not in mod, f"Forbidden media import: {mod}"
        assert "sqlite3" not in mod, f"Forbidden sqlite3 import: {mod}"
        assert "graphify" not in mod, f"Forbidden graphify import: {mod}"
        assert "pipeline" not in mod, f"Forbidden pipeline import: {mod}"
        assert "interfaces" not in mod, f"Forbidden interfaces import: {mod}"
    assert "nexgraph_engine.indexing.docs.media" not in sys.modules or (
        "nexgraph_engine.indexing.docs.media" not in vt.__dict__
    )
