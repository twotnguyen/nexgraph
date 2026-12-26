"""API HTTP `/v1/projects/{project_id}/diagnostics` cho hợp nhất chẩn đoán đa nguồn và thử luật AST (G023 D05, F08).

Router này được tích hợp vào `app.py` ở bước `M3.1-int`. Mọi đầu vào đều kiểm soát qua
`SourcePolicy` khi `for_model(request)` bật và `model_payload(...)`.
"""
from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, Field

from nexgraph_engine.analysis.diagnostics.traceback import investigate_traceback
from nexgraph_engine.analysis.diagnostics.unify import unify_diagnostics
from nexgraph_engine.analysis.query.ast_search import scan_ast_rules
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store

router = APIRouter(prefix="/v1/projects/{project_id}")


class DiagnosticsQueryBody(BaseModel):
    scope: Literal["project", "changed", "in_project"] = "project"
    sources: list[str] | None = Field(default=None, max_length=12)
    severities: list[str] | None = Field(default=None, max_length=8)
    file: str | None = Field(default=None, max_length=1024)
    lsp_diagnostics: list[dict[str, Any]] | None = Field(default=None, max_length=2000)
    scip_diagnostics: list[dict[str, Any]] | None = Field(default=None, max_length=2000)
    parser_diagnostics: list[dict[str, Any]] | None = Field(default=None, max_length=2000)
    lint_diagnostics: list[dict[str, Any]] | None = Field(default=None, max_length=2000)
    sarif_reports: list[str | dict[str, Any]] | None = Field(default=None, max_length=20)
    ast_rules: str | dict[str, Any] | list[Any] | None = None
    include_ast_rules: bool = True
    include_parser: bool = True
    include_scip: bool = True
    working_tree_revision: str | None = Field(default=None, max_length=128)
    include_stale: bool = True
    limit: int = Field(default=500, ge=1, le=2000)


class AstRuleEvaluateBody(BaseModel):
    rules: str | dict[str, Any] | list[Any] | None = None
    files: list[str] | None = Field(default=None, max_length=500)
    lang: str | None = Field(default=None, max_length=64)
    category: str | None = Field(default=None, max_length=64)
    limit: int = Field(default=200, ge=1, le=1000)
    timeout_s: float = Field(default=10.0, ge=0.0, le=30.0)
    run_tests: bool = True
    text_overrides: dict[str, str] | None = None


class TracebackInvestigateBody(BaseModel):
    raw_traceback: str | None = Field(default=None, max_length=600_000)
    traceback_text: str | None = Field(default=None, max_length=600_000)
    selected_candidates: dict[int, str] | None = None
    working_tree_revision: str | None = Field(default=None, max_length=128)
    lsp_diagnostics: list[dict[str, Any]] | None = Field(default=None, max_length=2000)
    lint_diagnostics: list[dict[str, Any]] | None = Field(default=None, max_length=2000)
    sarif_reports: list[str | dict[str, Any]] | None = Field(default=None, max_length=20)
    include_ast_rules: bool = False


def _split_csv(raw: str | None) -> list[str] | None:
    if raw is None:
        return None
    parts = [p.strip() for p in raw.split(",") if p.strip()]
    return parts or None


@router.get("/diagnostics")
def get_project_diagnostics(
    project_id: str,
    request: Request,
    scope: Literal["project", "changed", "in_project"] = Query("project"),
    source: str | None = Query(None),
    severity: str | None = Query(None),
    file: str | None = Query(None),
    include_ast_rules: bool = Query(True),
    include_parser: bool = Query(True),
    include_scip: bool = Query(True),
    include_stale: bool = Query(True),
    limit: int = Query(500, ge=1, le=2000),
) -> dict[str, Any]:
    """Lấy danh sách chẩn đoán hợp nhất từ đồ thị và luật dự án."""
    with open_store(request, project_id) as (store, info):
        policy = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        try:
            payload = unify_diagnostics(
                store,
                info.path,
                scope=scope,
                sources=_split_csv(source),
                severities=_split_csv(severity),
                file=file,
                include_ast_rules=include_ast_rules,
                include_parser=include_parser,
                include_scip=include_scip,
                include_stale=include_stale,
                limit=limit,
                source_policy=policy,
            )
        except PermissionError as exc:
            raise protected_source() from exc
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        return model_payload(request, store, info, payload)


@router.post("/diagnostics")
def post_project_diagnostics(
    project_id: str,
    request: Request,
    body: DiagnosticsQueryBody | None = None,
) -> dict[str, Any]:
    """Hợp nhất chẩn đoán đa nguồn (kèm payload LSP/lint/SARIF/SCIP/luật gửi từ client)."""
    req = body or DiagnosticsQueryBody()
    with open_store(request, project_id) as (store, info):
        policy = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        try:
            payload = unify_diagnostics(
                store,
                info.path,
                scope=req.scope,
                sources=req.sources,
                severities=req.severities,
                file=req.file,
                lsp_diagnostics=req.lsp_diagnostics,
                scip_diagnostics=req.scip_diagnostics,
                parser_diagnostics=req.parser_diagnostics,
                lint_diagnostics=req.lint_diagnostics,
                sarif_reports=req.sarif_reports,
                ast_rules=req.ast_rules,
                include_ast_rules=req.include_ast_rules,
                include_parser=req.include_parser,
                include_scip=req.include_scip,
                working_tree_revision=req.working_tree_revision,
                include_stale=req.include_stale,
                limit=req.limit,
                source_policy=policy,
            )
        except PermissionError as exc:
            raise protected_source() from exc
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        return model_payload(request, store, info, payload)


@router.post("/diagnostics/rules/evaluate")
def evaluate_diagnostic_rules(
    project_id: str,
    request: Request,
    body: AstRuleEvaluateBody | None = None,
) -> dict[str, Any]:
    """Thử nghiệm luật YAML/JSON AST trên cặp dương/âm và quét phạm vi dự án (G023 D05)."""
    req = body or AstRuleEvaluateBody()
    with open_store(request, project_id) as (store, info):
        policy = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        try:
            payload = scan_ast_rules(
                store,
                info.path,
                req.rules,
                files=req.files,
                lang=req.lang,
                category=req.category,
                limit=req.limit,
                timeout_s=req.timeout_s,
                source=policy,
                run_tests=req.run_tests,
                text_overrides=req.text_overrides,
            )
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        except RuntimeError as exc:
            raise ApiError(503, "ast_grep_unavailable", str(exc)) from exc
        return model_payload(request, store, info, payload)


@router.post("/diagnostics/traceback")
def post_diagnostics_traceback(
    project_id: str,
    request: Request,
    body: TracebackInvestigateBody | None = None,
) -> dict[str, Any]:
    """Phân tích traceback đa ngôn ngữ, nối symbol/luồng/chẩn đoán và bảo toàn dòng phân cách cắt cụt (G029 F06)."""
    req = body or TracebackInvestigateBody()
    raw_text = req.raw_traceback if req.raw_traceback is not None else req.traceback_text
    if raw_text is None or not raw_text.strip():
        raise ApiError(400, "bad_param", "Cần raw_traceback hoặc traceback_text")
    if req.selected_candidates and any(k < 0 for k in req.selected_candidates):
        raise ApiError(400, "bad_param", "Chỉ số frame trong selected_candidates phải >= 0")
    with open_store(request, project_id) as (store, info):
        policy = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        try:
            payload = investigate_traceback(
                store,
                info.path,
                raw_text,
                source_policy=policy,
                selected_candidates=req.selected_candidates,
                working_tree_revision=req.working_tree_revision,
                lsp_diagnostics=req.lsp_diagnostics,
                lint_diagnostics=req.lint_diagnostics,
                sarif_reports=req.sarif_reports,
                include_ast_rules=req.include_ast_rules,
            )
        except PermissionError as exc:
            raise protected_source() from exc
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        return model_payload(request, store, info, payload)
