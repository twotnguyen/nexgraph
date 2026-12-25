"""HTTP route for 4-layer deterministic post-edit verification (`POST /v1/projects/{id}/verify`)."""
from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Request
from pydantic import BaseModel, Field, field_validator

from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.analysis.verify.runner import run_verify
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store

router = APIRouter(prefix="/v1/projects/{project_id}")


class LspDiagnosticBody(BaseModel):
    file: str = Field(min_length=1, max_length=2048)
    line: int = Field(ge=1)
    column: int | None = Field(default=None, ge=0)
    end_line: int | None = Field(default=None, ge=1)
    severity: Literal["error", "warning", "info", "hint"] = "error"
    message: str = Field(max_length=4000)
    source: str | None = Field(default=None, max_length=128)
    code: str | int | None = Field(default=None)

    @field_validator("code", mode="before")
    @classmethod
    def _normalize_code(cls, value: object) -> str | None:
        if value is None:
            return None
        if isinstance(value, bool) or not isinstance(value, (str, int)):
            raise ValueError("Input should be a valid string or integer")
        text = str(value)
        if len(text) > 128:
            raise ValueError("String should have at most 128 characters")
        return text


class VerifyBody(BaseModel):
    files: list[str] | None = Field(default=None, max_length=500)
    lsp_diagnostics: list[LspDiagnosticBody] | None = Field(default=None, max_length=2000)
    include_http: bool = True
    claims: list[dict[str, Any] | str] | None = Field(default=None, max_length=200)


@router.post("/verify")
def verify_project(project_id: str, request: Request, body: VerifyBody | None = None) -> dict:
    req = body or VerifyBody()
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        raw_lsp = [d.model_dump() for d in req.lsp_diagnostics] if req.lsp_diagnostics is not None else None
        try:
            payload = run_verify(
                store,
                info.path,
                files=req.files,
                lsp_diagnostics=raw_lsp,
                include_http=req.include_http,
                db_path=info.graph_db,
                claims=req.claims,
                source=source,
            )
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        if source is not None:
            lsp = payload["lsp_diagnostics"]
            filtered_lsp = [it for it in lsp["items"] if not it["file"] or source.allows(it["file"])]
            payload["lsp_diagnostics"] = {
                **lsp,
                "items": filtered_lsp,
                "error_count": sum(1 for it in filtered_lsp if it["severity"] == "error"),
                "warning_count": sum(1 for it in filtered_lsp if it["severity"] == "warning"),
            }
            payload["architecture_rules"] = {
                **payload["architecture_rules"],
                "new_cycles": [
                    c for c in payload["architecture_rules"]["new_cycles"]
                    if all(source.allows(p) for p in c.get("files", []))
                ],
            }
        return model_payload(request, store, info, payload)
