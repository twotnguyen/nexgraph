"""API HTTP cho nhận diện giọng nói local-first (`G051` / `K09`, chỉ `faster-whisper` MIT).

Không chạm `media.py` hay `graph.db`, chặn `X-NexGraph-Audience: model`, hỗ trợ hoãn sạch sẽ
(`deferred_unavailable`) khi thiếu runtime/model, luôn xoá tệp tạm và không ghi log bản nháp.
"""
from __future__ import annotations

import base64
import binascii
import logging
import tempfile
import uuid
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from nexgraph_engine.analysis.query.model_view import MODEL_AUDIENCE_HEADER
from nexgraph_engine.analysis.query.source_policy import protected_source
from nexgraph_engine.indexing.docs.voice_transcribe import (
    DEFAULT_VOICE_MODEL,
    VoiceCancelledError,
    VoiceCancelRegistry,
    VoiceDeferredUnavailableError,
    VoiceTranscribeError,
    VoiceTranscriptionOutput,
    WhisperModelManager,
    transcribe_audio_bytes,
    transcribe_staged_audio_file,
    validate_model_id,
    validate_safe_identifier,
)
from nexgraph_engine.interfaces.api.errors import ApiError

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/v1/voice")


class VoiceTranscribeBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    project_id: str = Field(min_length=1, max_length=128)
    capture_id: str | None = Field(default=None, max_length=128)
    session_id: str | None = Field(default=None, max_length=128)
    model_id: str | None = Field(default=None, max_length=128)
    model_path: str | None = Field(default=None, max_length=1024)
    language: str | None = Field(default=None, max_length=32)
    mime_type: str | None = Field(default=None, max_length=128)
    duration_ms: int | None = Field(default=None, ge=0, le=3_600_000)
    audio_base64: str | None = Field(default=None, max_length=36_000_000)
    audio_path: str | None = Field(default=None, max_length=2048)


def _for_model(request: Request) -> bool:
    return request.headers.get(MODEL_AUDIENCE_HEADER) == "model"


def _get_manager(request: Request) -> WhisperModelManager:
    manager = getattr(request.app.state, "voice_manager", None)
    if isinstance(manager, WhisperModelManager):
        return manager
    if manager is not None:
        return manager
    created = WhisperModelManager()
    request.app.state.voice_manager = created
    return created


def _get_cancel_registry(request: Request) -> VoiceCancelRegistry:
    reg = getattr(request.app.state, "voice_cancellations", None)
    if isinstance(reg, VoiceCancelRegistry):
        return reg
    created = VoiceCancelRegistry()
    request.app.state.voice_cancellations = created
    return created


def _allowed_audio_roots(request: Request) -> list[Path]:
    explicit_many = getattr(request.app.state, "voice_temp_dirs", None)
    if explicit_many:
        return [Path(p) for p in explicit_many]
    explicit_one = getattr(request.app.state, "voice_temp_dir", None)
    if explicit_one:
        return [Path(explicit_one)]
    roots = [Path(tempfile.gettempdir())]
    services = getattr(request.app.state, "services", None)
    if services is not None and getattr(services, "data_dir", None) is not None:
        roots.append(Path(services.data_dir))
    return roots


@router.get("/status")
def voice_status(
    request: Request,
    model: str | None = Query(None, max_length=128),
    model_id: str | None = Query(None, max_length=128),
    model_path: str | None = Query(None, max_length=1024),
) -> dict[str, Any]:
    """Kiểm tra mức sẵn sàng của faster-whisper (MIT) và model INT8 cục bộ."""
    if _for_model(request):
        raise protected_source()
    manager = _get_manager(request)
    selected = model if model is not None else model_id
    try:
        return manager.status(selected, explicit_model_path=model_path).to_dict()
    except VoiceTranscribeError as exc:
        raise ApiError(exc.status, exc.code, exc.message) from exc


@router.post("/transcribe")
def voice_transcribe(body: VoiceTranscribeBody, request: Request) -> Any:
    """Chuyển lời giọng nói 100% cục bộ cho `@composer.draft`, không tự gửi và không ghi log nháp."""
    if _for_model(request):
        raise protected_source()

    has_b64 = body.audio_base64 is not None
    has_path = body.audio_path is not None
    if has_b64 == has_path:
        raise ApiError(400, "bad_param", "Cần truyền đúng một trong hai trường audio_base64 hoặc audio_path")

    try:
        safe_project = validate_safe_identifier(body.project_id, field_name="project_id")
        raw_capture = body.capture_id if body.capture_id is not None else str(uuid.uuid4())
        safe_capture = validate_safe_identifier(raw_capture, field_name="capture_id")
        safe_session = (
            validate_safe_identifier(body.session_id, field_name="session_id")
            if body.session_id is not None
            else None
        )
        safe_model = validate_model_id(body.model_id or DEFAULT_VOICE_MODEL)
    except VoiceTranscribeError as exc:
        raise ApiError(exc.status, exc.code, exc.message) from exc

    manager = _get_manager(request)
    registry = _get_cancel_registry(request)
    cancel_ev = registry.register(safe_capture)
    try:
        if has_b64:
            try:
                raw_bytes = base64.b64decode((body.audio_base64 or "").strip(), validate=True)
            except (binascii.Error, ValueError) as exc:
                raise ApiError(400, "bad_audio", "Dữ liệu audio_base64 không hợp lệ") from exc
            output = transcribe_audio_bytes(
                raw_bytes,
                capture_id=safe_capture,
                project_id=safe_project,
                session_id=safe_session,
                manager=manager,
                model_id=safe_model,
                explicit_model_path=body.model_path,
                language=body.language,
                mime_type=body.mime_type,
                duration_ms=body.duration_ms,
                cancel=cancel_ev,
            )
            return output.to_dict()

        assert body.audio_path is not None
        output = transcribe_staged_audio_file(
            body.audio_path,
            allowed_roots=_allowed_audio_roots(request),
            capture_id=safe_capture,
            project_id=safe_project,
            session_id=safe_session,
            manager=manager,
            model_id=safe_model,
            explicit_model_path=body.model_path,
            language=body.language,
            mime_type=body.mime_type,
            duration_ms=body.duration_ms,
            cancel=cancel_ev,
        )
        return output.to_dict()
    except VoiceCancelledError:
        logger.debug("Huỷ chuyển lời cục bộ capture=%s", safe_capture)
        cancelled_out = VoiceTranscriptionOutput(
            capture_id=safe_capture,
            project_id=safe_project,
            session_id=safe_session,
            status="cancelled",
            transcript="",
            language=body.language,
            model_id=safe_model,
            duration_ms=body.duration_ms,
        )
        return cancelled_out.to_dict()
    except VoiceDeferredUnavailableError as exc:
        logger.debug("Hoãn giọng nói do thiếu năng lực cục bộ capture=%s reason=%s", safe_capture, exc.reason_code)
        return JSONResponse(
            status_code=503,
            content={
                "error": {"code": "deferred_unavailable", "message": exc.message},
                "state": "deferred_unavailable",
                "detail_state": exc.reason_code,
                "status": "error",
                "deferred_unavailable": True,
                "capture_id": safe_capture,
                "project_id": safe_project,
                "session_id": safe_session,
                "transcript": "",
                "model_id": safe_model,
                "duration_ms": body.duration_ms,
                "local_only": True,
                "temp_file_cleaned": True,
                "auto_sent": False,
                "logged_draft": False,
                "reason": exc.message,
            },
        )
    except VoiceTranscribeError as exc:
        raise ApiError(exc.status, exc.code, exc.message) from exc
    finally:
        registry.finish(safe_capture)


@router.post("/transcribe/{capture_id}/cancel")
def cancel_voice_transcribe(capture_id: str, request: Request) -> dict[str, Any]:
    """Huỷ phiên chuyển lời đang chạy và đánh dấu dọn tài nguyên."""
    if _for_model(request):
        raise protected_source()
    try:
        safe_capture = validate_safe_identifier(capture_id, field_name="capture_id")
    except VoiceTranscribeError as exc:
        raise ApiError(exc.status, exc.code, exc.message) from exc
    registry = _get_cancel_registry(request)
    registry.cancel(safe_capture)
    return {
        "capture_id": safe_capture,
        "cancelled": True,
        "status": "cancelled",
        "local_only": True,
        "temp_file_cleaned": True,
        "auto_sent": False,
        "logged_draft": False,
    }
