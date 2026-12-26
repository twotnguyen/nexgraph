import inspect
import os
import tempfile
from pathlib import Path
from typing import Any, Literal

import anyio
from fastapi import APIRouter, Request
from pydantic import BaseModel, Field

from nexgraph_engine.analysis.bridge.to_nx import Scope
from nexgraph_engine.analysis.export.offline_formats import (
    OFFLINE_EXPORT_FORMATS,
    OfflineExportFormat,
    QualityGateBlockedError,
    preview_offline_export,
    run_offline_export,
)
from nexgraph_engine.analysis.export.quality_gate import QualityLayoutOptions, review_diagram
from nexgraph_engine.analysis.export.run import (
    ExportCancelledError,
    ExportFormat,
    export_graph,
    push_graph,
    validate_push_uri,
)
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, open_store

router = APIRouter(prefix="/v1/projects/{project_id}")


class ScopeBody(BaseModel):
    kind: Literal["all", "community", "node"] = "all"
    value: str | None = None


class ExportBody(BaseModel):
    format: ExportFormat
    scope: ScopeBody = ScopeBody()
    out_dir: str
    lang: Literal["vi", "en"] = "en"  # HTML callflow + chuỗi do engine sinh (mặc định giữ hành vi cũ)
    id_mode: Literal["nexgraph", "graphify"] = "nexgraph"
    quality_gate: bool = False
    enforce_policy: bool = False


class PushBody(BaseModel):
    target: Literal["neo4j", "falkordb"]
    uri: str
    user: str | None = None
    password: str | None = None
    scope: ScopeBody = ScopeBody()


class DiagramReviewBody(BaseModel):
    scope: ScopeBody = ScopeBody()
    lang: Literal["vi", "en"] = "vi"
    density: Literal["compact", "normal", "spacious"] = "normal"
    direction: Literal["TD", "LR"] = "TD"
    font_size: int = Field(default=13, ge=10, le=20)
    label_limit: int = Field(default=36, ge=4, le=120)
    target_width: int | None = Field(default=None, ge=200, le=10000)
    target_height: int | None = Field(default=None, ge=160, le=10000)
    measure_geometry: bool = True
    include_notes: bool = True
    expected_revision: str | None = None
    svg_text: str | None = None
    boxes: list[dict[str, Any]] | None = None
    private_markers: list[str] | None = None
    require_evidence: bool = True


class OfflineExportPreviewBody(BaseModel):
    formats: list[OfflineExportFormat] = Field(default_factory=lambda: list(OFFLINE_EXPORT_FORMATS))
    scope: ScopeBody = ScopeBody()
    lang: Literal["vi", "en"] = "vi"
    include_notes: bool = True
    density: Literal["compact", "normal", "spacious"] = "normal"
    direction: Literal["TD", "LR"] = "TD"
    font_size: int = Field(default=13, ge=10, le=20)
    label_limit: int = Field(default=36, ge=4, le=120)
    target_width: int | None = Field(default=None, ge=200, le=10000)
    target_height: int | None = Field(default=None, ge=160, le=10000)
    require_evidence: bool = True


class OfflineExportRunBody(BaseModel):
    formats: list[OfflineExportFormat] = Field(default_factory=lambda: list(OFFLINE_EXPORT_FORMATS))
    scope: ScopeBody = ScopeBody()
    out_dir: str
    lang: Literal["vi", "en"] = "vi"
    include_notes: bool = True
    overwrite: bool = False
    allow_quality_override: bool = False
    expected_revision: str | None = None
    density: Literal["compact", "normal", "spacious"] = "normal"
    direction: Literal["TD", "LR"] = "TD"
    font_size: int = Field(default=13, ge=10, le=20)
    label_limit: int = Field(default=36, ge=4, le=120)
    target_width: int | None = Field(default=None, ge=200, le=10000)
    target_height: int | None = Field(default=None, ge=160, le=10000)
    require_evidence: bool = True
    cancelled: bool = False


def _writable_dir(raw: str) -> Path:
    path = Path(raw)
    if not path.is_absolute() or not path.is_dir():
        raise ApiError(400, "bad_path", "Thư mục đích phải là đường dẫn tuyệt đối tới một thư mục có sẵn")
    # Khi triển khai đặt NEXGRAPH_EXPORT_ROOT, mọi lần export phải nằm trong root đó.
    # Không set biến này thì giữ nguyên hợp đồng v1 (bất kỳ thư mục tuyệt đối có sẵn nào cũng được).
    export_root = os.environ.get("NEXGRAPH_EXPORT_ROOT")
    if export_root and not path.resolve().is_relative_to(Path(export_root).resolve()):
        raise ApiError(400, "bad_path", "Thư mục đích nằm ngoài NEXGRAPH_EXPORT_ROOT")
    try:
        fd, probe = tempfile.mkstemp(dir=path, prefix=".nexgraph-probe-")
        os.close(fd)
        os.unlink(probe)
    except OSError as exc:
        raise ApiError(400, "bad_path", f"Không ghi được vào thư mục đích: {exc.strerror}") from exc
    return path


def _scope(body: ScopeBody) -> Scope:
    return Scope(kind=body.kind, value=body.value)


def _layout(body: DiagramReviewBody | OfflineExportPreviewBody | OfflineExportRunBody) -> QualityLayoutOptions:
    measure = body.measure_geometry if isinstance(body, DiagramReviewBody) else True
    return QualityLayoutOptions(
        density=body.density,
        direction=body.direction,
        font_size=body.font_size,
        label_limit=body.label_limit,
        target_width=body.target_width,
        target_height=body.target_height,
        measure_geometry=measure,
    )


def _is_request_disconnected(request: Request) -> bool:
    checker = getattr(request, "is_disconnected", None)
    if not callable(checker):
        return False
    if inspect.iscoroutinefunction(checker):
        try:
            return bool(anyio.from_thread.run(checker))
        except RuntimeError:
            return False
    try:
        res = checker()
    except Exception:
        return False
    if inspect.isawaitable(res):
        try:
            return bool(anyio.from_thread.run(lambda: res))
        except RuntimeError:
            close = getattr(res, "close", None)
            if callable(close):
                close()
            return False
    return bool(res)


@router.post("/export")
def export(project_id: str, request: Request, body: ExportBody) -> dict:
    out_dir = _writable_dir(body.out_dir)
    if _is_request_disconnected(request):
        return {"files": [], "truncated": False, "collapsed_edges": 0, "cancelled": True, "destination_preserved": True}
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if (body.enforce_policy or body.quality_gate or for_model(request)) else None
        data_dir = request.app.state.services.data_dir
        try:
            r = export_graph(
                store,
                body.format,
                _scope(body.scope),
                out_dir,
                info.name,
                lang=body.lang,
                id_mode=body.id_mode,
                source=source,
                root=info.path,
                project_id=project_id,
                data_dir=data_dir,
                strict_quality_gate=body.quality_gate,
                cancel_check=lambda: _is_request_disconnected(request),
            )
        except KeyError as exc:
            raise ApiError(404, "unknown_scope", f"Không có phạm vi {body.scope.value}") from exc
        except ExportCancelledError:
            return {"files": [], "truncated": False, "collapsed_edges": 0, "cancelled": True, "destination_preserved": True}
        except QualityGateBlockedError as exc:
            raise ApiError(422, "quality_gate_blocked", str(exc)) from exc
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        except Exception as exc:  # lỗi trong exporter của Graphify: trả lỗi JSON thay vì 500 trần
            detail = type(exc).__name__ if for_model(request) else str(exc)
            raise ApiError(500, "export_failed", f"Xuất {body.format} thất bại: {detail}") from exc
        return {"files": r.files, "truncated": r.truncated, "collapsed_edges": r.collapsed_edges}


@router.post("/export/review")
def export_review(project_id: str, request: Request, body: DiagramReviewBody | None = None) -> dict:
    req = body or DiagramReviewBody()
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude())
        data_dir = request.app.state.services.data_dir
        try:
            return review_diagram(
                store,
                scope=_scope(req.scope),
                root=info.path,
                project_id=project_id,
                data_dir=data_dir,
                source=source,
                lang=req.lang,
                layout=_layout(req),
                svg_text=req.svg_text,
                boxes=req.boxes,
                include_notes=req.include_notes,
                expected_revision=req.expected_revision,
                private_markers=req.private_markers,
                require_evidence=req.require_evidence,
            )
        except KeyError as exc:
            raise ApiError(404, "unknown_scope", f"Không có phạm vi {req.scope.value}") from exc
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc


@router.post("/export/preview")
def export_preview(project_id: str, request: Request, body: OfflineExportPreviewBody | None = None) -> dict:
    req = body or OfflineExportPreviewBody()
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude())
        data_dir = request.app.state.services.data_dir
        try:
            return preview_offline_export(
                store,
                formats=req.formats,
                scope=_scope(req.scope),
                root=info.path,
                project_id=project_id,
                project_name=info.name,
                data_dir=data_dir,
                source=source,
                lang=req.lang,
                include_notes=req.include_notes,
                layout=_layout(req),
                require_evidence=req.require_evidence,
            )
        except KeyError as exc:
            raise ApiError(404, "unknown_scope", f"Không có phạm vi {req.scope.value}") from exc
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc


@router.post("/export/offline")
def export_offline(project_id: str, request: Request, body: OfflineExportRunBody) -> dict:
    out_dir = _writable_dir(body.out_dir)
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude())
        data_dir = request.app.state.services.data_dir
        try:
            return run_offline_export(
                store,
                out_dir,
                formats=body.formats,
                scope=_scope(body.scope),
                root=info.path,
                project_id=project_id,
                project_name=info.name,
                data_dir=data_dir,
                source=source,
                lang=body.lang,
                include_notes=body.include_notes,
                overwrite=body.overwrite,
                allow_quality_override=body.allow_quality_override,
                expected_revision=body.expected_revision,
                layout=_layout(body),
                require_evidence=body.require_evidence,
                cancel_check=lambda: body.cancelled or _is_request_disconnected(request),
            )
        except KeyError as exc:
            raise ApiError(404, "unknown_scope", f"Không có phạm vi {body.scope.value}") from exc
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc


@router.post("/export/push")
def push(project_id: str, request: Request, body: PushBody) -> dict:
    try:
        validate_push_uri(body.uri)  # 400 bad_param thay vì để driver chạy URI tuỳ ý (SSRF)
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc
    with open_store(request, project_id) as (store, _):
        try:
            return push_graph(store, body.target, body.uri, body.user, body.password, _scope(body.scope))
        except KeyError as exc:
            raise ApiError(404, "unknown_scope", f"Không có phạm vi {body.scope.value}") from exc
        except Exception as exc:  # lỗi kết nối/đăng nhập của driver; không đưa mật khẩu vào thông điệp
            raise ApiError(502, "push_failed", f"Không đẩy được lên {body.target}: {type(exc).__name__}") from exc
