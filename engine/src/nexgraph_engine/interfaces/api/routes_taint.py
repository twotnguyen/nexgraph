"""API HTTP `/v1/projects/{project_id}/taint/*` cho truy vết dòng dữ liệu, slice CFG và what-if (G028 F01–F03).

Router này được mount vào `app.py` ở bước tích hợp `M3.2-int`. Mọi đường đọc/truy vết đều đi qua
`open_store` (chỉ đọc) và áp `SourcePolicy` khi `for_model(request)` bật.
"""
from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, Field

from nexgraph_engine.analysis.policy import SourcePolicy, protected_source
from nexgraph_engine.analysis.taint.cfg import slice_taint
from nexgraph_engine.analysis.taint.simulate import simulate_taint
from nexgraph_engine.analysis.taint.summary import trace_taint
from nexgraph_engine.core.paths import UnsafeProjectPathError
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store

router = APIRouter(prefix="/v1/projects/{project_id}")


class TaintTraceBody(BaseModel):
    sources: list[str] = Field(..., min_length=1, max_length=100)
    sinks: list[str] = Field(..., min_length=1, max_length=100)
    sanitizers: list[str] = Field(default_factory=list, max_length=100)
    scope: Literal["project", "file", "function"] = "project"
    files: list[str] | None = Field(default=None, max_length=500)
    entry: str | None = Field(default=None, max_length=512)
    max_depth: int = Field(default=8, ge=1, le=32)
    max_paths: int = Field(default=50, ge=1, le=500)
    max_iterations: int = Field(default=64, ge=4, le=500)
    text_overrides: dict[str, str] | None = None


class TaintSliceBody(BaseModel):
    file: str = Field(..., min_length=1, max_length=1024)
    line: int = Field(..., ge=1)
    col: int | None = Field(default=None, ge=0)
    direction: Literal["backward", "forward", "both"] = "both"
    anchor_binding: str | None = Field(default=None, max_length=255)
    text_override: str | None = None


class WhatIfSanitizerRuleBody(BaseModel):
    id: str = Field(..., min_length=1, max_length=128)
    function_name: str = Field(..., min_length=1, max_length=255)
    signature: str | None = Field(default=None, max_length=512)
    clears_property_paths: list[str] | None = Field(default=None, max_length=50)
    enabled: bool = True


class TaintSimulateBody(BaseModel):
    sources: list[str] = Field(..., min_length=1, max_length=100)
    sinks: list[str] = Field(..., min_length=1, max_length=100)
    sanitizers: list[str] = Field(default_factory=list, max_length=100)
    rules: list[WhatIfSanitizerRuleBody] = Field(default_factory=list, max_length=100)
    scope: Literal["project", "file", "function"] = "project"
    files: list[str] | None = Field(default=None, max_length=500)
    entry: str | None = Field(default=None, max_length=512)
    max_depth: int = Field(default=8, ge=1, le=32)
    max_paths: int = Field(default=50, ge=1, le=500)
    max_iterations: int = Field(default=64, ge=4, le=500)
    text_overrides: dict[str, str] | None = None


@router.post("/taint/trace")
def post_taint_trace(
    project_id: str,
    request: Request,
    body: TaintTraceBody,
) -> dict[str, Any]:
    """Truy vết dòng dữ liệu `source -> sink` trong hàm và liên hàm (G028 F01)."""
    with open_store(request, project_id) as (store, info):
        policy = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        try:
            payload = trace_taint(
                store,
                info.path,
                sources=body.sources,
                sinks=body.sinks,
                sanitizers=body.sanitizers,
                scope=body.scope,
                files=body.files,
                entry=body.entry,
                max_depth=body.max_depth,
                max_paths=body.max_paths,
                max_iterations=body.max_iterations,
                source_policy=policy,
                text_overrides=body.text_overrides,
            )
        except PermissionError as exc:
            raise protected_source() from exc
        except FileNotFoundError as exc:
            raise ApiError(404, "file_not_found", str(exc)) from exc
        except (ValueError, UnsafeProjectPathError) as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        return model_payload(request, store, info, payload)


def _run_slice(
    project_id: str,
    request: Request,
    *,
    file: str,
    line: int,
    col: int | None,
    direction: Literal["backward", "forward", "both"],
    anchor_binding: str | None,
    text_override: str | None,
) -> dict[str, Any]:
    with open_store(request, project_id) as (store, info):
        policy = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        overrides = {file: text_override} if text_override is not None else None
        try:
            payload = slice_taint(
                store,
                info.path,
                file=file,
                line=line,
                col=col,
                direction=direction,
                anchor_binding=anchor_binding,
                source_policy=policy,
                text_overrides=overrides,
            )
        except PermissionError as exc:
            raise protected_source() from exc
        except FileNotFoundError as exc:
            raise ApiError(404, "file_not_found", str(exc)) from exc
        except (ValueError, UnsafeProjectPathError) as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        return model_payload(request, store, info, payload)


@router.get("/taint/slice")
def get_taint_slice(
    project_id: str,
    request: Request,
    file: str = Query(..., min_length=1, max_length=1024),
    line: int = Query(..., ge=1),
    col: int | None = Query(None, ge=0),
    direction: Literal["backward", "forward", "both"] = Query("both"),
    anchor_binding: str | None = Query(None, max_length=255),
) -> dict[str, Any]:
    """Lát cắt mã hai chiều quanh neo `file:line:col` kèm CFG và dominator/post-dominator (G028 F02)."""
    return _run_slice(
        project_id,
        request,
        file=file,
        line=line,
        col=col,
        direction=direction,
        anchor_binding=anchor_binding,
        text_override=None,
    )


@router.post("/taint/slice")
def post_taint_slice(
    project_id: str,
    request: Request,
    body: TaintSliceBody,
) -> dict[str, Any]:
    """Lát cắt mã hai chiều (hỗ trợ `text_override` từ buffer Monaco, G028 F02)."""
    return _run_slice(
        project_id,
        request,
        file=body.file,
        line=body.line,
        col=body.col,
        direction=body.direction,
        anchor_binding=body.anchor_binding,
        text_override=body.text_override,
    )


@router.post("/taint/simulate")
def post_taint_simulate(
    project_id: str,
    request: Request,
    body: TaintSimulateBody,
) -> dict[str, Any]:
    """Mô phỏng what-if thêm luật làm sạch trên bản sao mô hình tạm (G028 F03)."""
    with open_store(request, project_id) as (store, info):
        policy = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        try:
            payload = simulate_taint(
                store,
                info.path,
                sources=body.sources,
                sinks=body.sinks,
                rules=[r.model_dump() for r in body.rules],
                sanitizers=body.sanitizers,
                scope=body.scope,
                files=body.files,
                entry=body.entry,
                max_depth=body.max_depth,
                max_paths=body.max_paths,
                max_iterations=body.max_iterations,
                source_policy=policy,
                text_overrides=body.text_overrides,
            )
        except PermissionError as exc:
            raise protected_source() from exc
        except FileNotFoundError as exc:
            raise ApiError(404, "file_not_found", str(exc)) from exc
        except (ValueError, UnsafeProjectPathError) as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        return model_payload(request, store, info, payload)
