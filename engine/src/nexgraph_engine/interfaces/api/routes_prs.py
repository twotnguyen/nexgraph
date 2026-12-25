"""Pull request của GitHub (W7 / M4 G038): trạng thái `gh`, danh sách PR, triage rủi ro, ảnh hưởng và tour đọc diff."""
from __future__ import annotations

import re
import sqlite3
import subprocess
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, Field

from nexgraph_engine.analysis.changes.structural_delta import is_safe_git_ref
from nexgraph_engine.analysis.prs import gh
from nexgraph_engine.analysis.prs.diff import parse_unified_diff
from nexgraph_engine.analysis.prs.hunk_triage import build_diff_tour
from nexgraph_engine.analysis.prs.listing import (
    MAX_LIST,
    PrState,
    gh_status,
    list_prs_json,
    resolve_git_remote_repo_key,
    resolve_git_sha,
    triage_prs,
)
from nexgraph_engine.analysis.prs.review import mark_pr_hunk_read_state, pr_detail_json
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.source_policy import protected_source
from nexgraph_engine.core.schema.db import open_app_db
from nexgraph_engine.core.subprocesses import run_captured, safe_git_cmd, safe_git_env
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store
from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore

router = APIRouter(prefix="/v1/projects/{project_id}/prs")

_GIT_SHA_RE = re.compile(r"^[0-9a-f]{40,64}$")
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
_VALID_TRIAGE_SECTIONS = frozenset({"risk", "risk_breakdown", "conflicts", "conflict_matrix", "all"})


class PrTriageBody(BaseModel):
    limit: int = Field(50, ge=1, le=MAX_LIST)
    state: PrState = "open"
    base: str | None = Field(default=None, max_length=200)
    wrong_base: bool | None = None
    repo: str | None = Field(default=None, max_length=255)
    sections: list[str] | str | None = None
    fetch_diffs: bool = False
    allow_degraded_availability: bool = False


class PrImpactBody(BaseModel):
    sections: list[str] | str | None = None
    view: Literal["default", "review_first"] | None = None
    goal: Literal["impact", "correctness", "security", "tests"] | None = None
    include_hidden: bool = False
    base_sha: str | None = Field(default=None, max_length=256)
    head_sha: str | None = Field(default=None, max_length=256)
    repo_key: str | None = Field(default=None, max_length=255)
    repo: str | None = Field(default=None, max_length=255)


class MarkPrHunkReadBody(BaseModel):
    project_id: str | None = Field(default=None, min_length=1, max_length=128)
    repo_key: str = Field(min_length=1, max_length=255)
    base_sha: str = Field(min_length=40, max_length=64)
    head_sha: str = Field(min_length=40, max_length=64)
    file_path: str = Field(min_length=1, max_length=1024)
    hunk_digest: str = Field(min_length=64, max_length=64)
    read: bool = True


def _model(request: Request, store: Any, info: Any) -> ModelGraph | None:
    # Lọc trước khi dựng chuỗi (nhận xét, danh sách tệp): ModelGraph.filter ở cuối không nhìn vào trong chuỗi.
    return ModelGraph(store, info.path) if for_model(request) else None


def _resolve_data_dir(request: Request) -> Path | None:
    services = getattr(request.app.state, "services", None)
    data_dir = getattr(services, "data_dir", None) if services is not None else None
    return Path(data_dir) if data_dir is not None else None


def _resolve_app_db_path(request: Request, project_id: str) -> Path:
    services = getattr(request.app.state, "services", None)
    if services is not None:
        if services.registry.get(project_id) is None:
            raise ApiError(404, "unknown_project", f"Không có dự án {project_id}")
        return Path(services.data_dir) / "app.db"
    app_db = getattr(request.app.state, "app_db", None)
    if app_db is None:
        raise ApiError(500, "internal_error", "Thiếu cấu hình app_db")
    return Path(app_db)


@contextmanager
def _open_app_conn(
    request: Request,
    project_id: str,
    *,
    read_only: bool = True,
) -> Iterator[sqlite3.Connection | None]:
    app_db_path = _resolve_app_db_path(request, project_id)
    if read_only and not app_db_path.is_file():
        yield None
        return
    conn = open_app_db(app_db_path, read_only=read_only)
    try:
        yield conn
    finally:
        conn.close()


def _validate_optional_git_ref(raw: str | None, label: str) -> str | None:
    if raw is None:
        return None
    trimmed = raw.strip()
    if not trimmed:
        return None
    if (
        not is_safe_git_ref(trimmed)
        or "//" in trimmed
        or "@{" in trimmed
        or trimmed.startswith("/")
        or trimmed.endswith(("/", ".", ".lock"))
    ):
        raise ApiError(400, "invalid_ref", f"{label} không hợp lệ hoặc có ký tự bị cấm")
    return trimmed


def _validate_optional_repo_key(raw: str | None) -> str | None:
    if raw is None:
        return None
    trimmed = raw.strip()
    if not trimmed or len(trimmed) > 255 or ".." in trimmed or "\0" in trimmed or "\r" in trimmed or "\n" in trimmed:
        raise ApiError(400, "bad_param", "repo_key không hợp lệ")
    return trimmed


def _validate_rel_file_path(raw: str, label: str = "file_path") -> str:
    if not isinstance(raw, str) or "\0" in raw or len(raw) > 1024:
        raise ApiError(400, "bad_param", f"{label} không hợp lệ")
    cleaned = raw.strip().replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    if (
        not cleaned
        or cleaned == "."
        or cleaned.startswith("/")
        or re.match(r"^[A-Za-z]:", cleaned)
        or any(seg in ("..", ".") for seg in cleaned.split("/"))
    ):
        raise ApiError(400, "bad_param", f"{label} phải là đường dẫn tương đối hợp lệ")
    return cleaned


def _parse_triage_sections(sections: list[str] | str | None) -> list[str] | None:
    if sections is None:
        return None
    if isinstance(sections, str):
        raw_items = [p.strip().lower() for p in sections.split(",") if p.strip()]
    else:
        raw_items = [str(p).strip().lower() for p in sections if str(p).strip()]
    if not raw_items:
        raise ApiError(400, "bad_param", "sections không được rỗng")
    invalid = [s for s in raw_items if s not in _VALID_TRIAGE_SECTIONS]
    if invalid:
        raise ApiError(400, "bad_param", f"Mục triage PR không hợp lệ: {', '.join(invalid)}")
    return raw_items


def _run_triage(
    project_id: str,
    request: Request,
    *,
    limit: int,
    state: PrState,
    base: str | None,
    wrong_base: bool | None,
    repo: str | None,
    sections: list[str] | str | None,
    fetch_diffs: bool,
    allow_degraded_availability: bool,
) -> dict[str, Any]:
    _parse_triage_sections(sections)
    with open_store(request, project_id) as (store, info):
        model = _model(request, store, info)
        data_dir = _resolve_data_dir(request)
        inline_rules: dict[str, Any] | None = None
        if data_dir is None:
            with _open_app_conn(request, project_id, read_only=True) as app_conn:
                if app_conn is not None:
                    rec = AppPrefsStore(app_conn).get_arch_rules(project_id)
                    if rec is not None:
                        inline_rules = rec.get("payload")
        try:
            payload = triage_prs(
                store,
                info.path,
                limit,
                base=base,
                state=state,
                wrong_base=wrong_base,
                repo=repo,
                model=model,
                fetch_diffs=fetch_diffs,
                data_dir=data_dir,
                rule_set=inline_rules,
                allow_degraded_availability=allow_degraded_availability,
            )
            return model_payload(request, store, info, payload)
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        except gh.GhError as exc:
            raise exc.api_error(for_model=for_model(request)) from exc


def _run_pr_detail(
    project_id: str,
    number: str,
    request: Request,
    *,
    sections: list[str] | str | None = None,
    view: Literal["default", "review_first"] | None = None,
    goal: Literal["impact", "correctness", "security", "tests"] | None = None,
    include_hidden: bool = False,
    base_sha: str | None = None,
    head_sha: str | None = None,
    repo_key: str | None = None,
    repo: str | None = None,
) -> dict[str, Any]:
    try:
        n = gh.pr_number(number)
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc
    safe_base = _validate_optional_git_ref(base_sha, "base_sha")
    safe_head = _validate_optional_git_ref(head_sha, "head_sha")
    safe_repo_key = _validate_optional_repo_key(repo_key)

    with open_store(request, project_id) as (store, info):
        data_dir = _resolve_data_dir(request)
        with _open_app_conn(request, project_id, read_only=True) as app_conn:
            inline_rules: dict[str, Any] | None = None
            if data_dir is None and app_conn is not None:
                rec = AppPrefsStore(app_conn).get_arch_rules(project_id)
                if rec is not None:
                    inline_rules = rec.get("payload")
            try:
                detail = pr_detail_json(
                    store,
                    info.path,
                    n,
                    repo=repo,
                    model=_model(request, store, info),
                    data_dir=data_dir,
                    sections=sections,
                    view=view,
                    goal=goal,
                    include_hidden=include_hidden,
                    app_conn=app_conn,
                    base_sha=safe_base,
                    head_sha=safe_head,
                    repo_key=safe_repo_key,
                    rule_set=inline_rules,
                )
            except ValueError as exc:
                raise ApiError(400, "bad_param", str(exc)) from exc
            except gh.GhError as exc:
                raise exc.api_error(for_model=for_model(request)) from exc
        if isinstance(detail.get("risk"), dict):
            detail["risk_breakdown"] = detail["risk"]["risk_breakdown"]
            detail["unmeasured_factors"] = detail["risk"]["unmeasured_factors"]
            detail["arch_rule_violations"] = detail["risk"]["arch_rule_violations"]
        return model_payload(request, store, info, detail)


def _local_git_diff_text(root: Path, base_sha: str, head_sha: str | None) -> str:
    if not (Path(root) / ".git").exists():
        raise ApiError(409, "not_repo", "Thư mục dự án không phải kho Git")
    args = ["diff", "--no-color", "--no-ext-diff", "-M", base_sha]
    if head_sha is not None:
        args.append(head_sha)
    args.append("--")
    try:
        proc = run_captured(safe_git_cmd(*args), cwd=Path(root), env=safe_git_env(), timeout=15)
    except FileNotFoundError as exc:
        raise ApiError(409, "no_git", "Không tìm thấy git CLI") from exc
    except (OSError, subprocess.SubprocessError) as exc:
        raise ApiError(502, "git_failed", f"Không đọc được diff cục bộ: {exc}") from exc
    if proc.returncode != 0:
        raise ApiError(400, "invalid_ref", "Không thể so diff giữa base_sha và head_sha")
    return proc.stdout.decode("utf-8", "replace")


@router.get("/status")
def status(project_id: str, request: Request) -> dict:
    info = request.app.state.services.registry.get(project_id)
    if info is None:
        raise ApiError(404, "unknown_project", f"Không có dự án {project_id}")
    return gh_status(info.path)


@router.get("")
def list_prs(
    project_id: str,
    request: Request,
    limit: int = Query(50, ge=1, le=MAX_LIST),
    state: PrState = "open",
    base: Annotated[str | None, Query(max_length=200)] = None,
    wrong_base: bool | None = None,
    repo: Annotated[str | None, Query(max_length=255)] = None,
) -> dict:
    with open_store(request, project_id) as (store, info):
        try:
            return model_payload(
                request,
                store,
                info,
                list_prs_json(
                    store,
                    info.path,
                    limit,
                    base=base,
                    state=state,
                    wrong_base=wrong_base,
                    repo=repo,
                    model=_model(request, store, info),
                ),
            )
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        except gh.GhError as exc:
            raise exc.api_error(for_model=for_model(request)) from exc


@router.get("/triage")
def triage_prs_get(
    project_id: str,
    request: Request,
    limit: int = Query(50, ge=1, le=MAX_LIST),
    state: PrState = "open",
    base: Annotated[str | None, Query(max_length=200)] = None,
    wrong_base: bool | None = None,
    repo: Annotated[str | None, Query(max_length=255)] = None,
    sections: Annotated[str | None, Query(max_length=256)] = None,
    fetch_diffs: bool = False,
) -> dict[str, Any]:
    return _run_triage(
        project_id,
        request,
        limit=limit,
        state=state,
        base=base,
        wrong_base=wrong_base,
        repo=repo,
        sections=sections,
        fetch_diffs=fetch_diffs,
        allow_degraded_availability=False,
    )


@router.post("/triage")
def triage_prs_post(
    project_id: str,
    request: Request,
    body: PrTriageBody | None = None,
) -> dict[str, Any]:
    req = body or PrTriageBody()
    return _run_triage(
        project_id,
        request,
        limit=req.limit,
        state=req.state,
        base=req.base,
        wrong_base=req.wrong_base,
        repo=req.repo,
        sections=req.sections,
        fetch_diffs=req.fetch_diffs,
        allow_degraded_availability=req.allow_degraded_availability,
    )


@router.get("/diff-tour")
def pr_diff_tour_route(
    project_id: str,
    request: Request,
    pr_number: int | None = Query(default=None, ge=1, le=gh.MAX_PR_NUMBER),
    repo_key: Annotated[str | None, Query(max_length=255)] = None,
    base_sha: Annotated[str | None, Query(max_length=256)] = None,
    head_sha: Annotated[str | None, Query(max_length=256)] = None,
    goal: Literal["impact", "correctness", "security", "tests"] | None = None,
    include_hidden: bool = False,
    repo: Annotated[str | None, Query(max_length=255)] = None,
) -> dict[str, Any]:
    if pr_number is not None:
        detail = _run_pr_detail(
            project_id,
            str(pr_number),
            request,
            view="review_first",
            goal=goal,
            include_hidden=include_hidden,
            base_sha=base_sha,
            head_sha=head_sha,
            repo_key=repo_key,
            repo=repo,
        )
        return detail["diff_tour"]

    safe_base = _validate_optional_git_ref(base_sha, "base_sha")
    safe_head = _validate_optional_git_ref(head_sha, "head_sha")
    safe_repo_key = _validate_optional_repo_key(repo_key)

    with open_store(request, project_id) as (store, info):
        eff_base = resolve_git_sha(info.path, safe_base or "HEAD")
        eff_head = resolve_git_sha(info.path, safe_head or "HEAD")
        if eff_base is None or eff_head is None:
            raise ApiError(400, "invalid_ref", "Không phân giải được base_sha/head_sha hợp lệ trong kho Git")
        raw_diff = _local_git_diff_text(info.path, eff_base, eff_head if safe_head else None)
        files = parse_unified_diff(raw_diff)
        model = _model(request, store, info)
        if model is not None:
            files = [f for f in files if model.source.allows(f.path) and (f.old_path is None or model.source.allows(f.old_path))]
        eff_repo = safe_repo_key or resolve_git_remote_repo_key(info.path) or info.path.name
        with _open_app_conn(request, project_id, read_only=True) as app_conn:
            try:
                tour = build_diff_tour(
                    store,
                    info.path,
                    files,
                    repo_key=eff_repo,
                    base_sha=eff_base,
                    head_sha=eff_head,
                    pr_number=None,
                    goal=goal,
                    include_hidden=include_hidden,
                    source=model.source if model is not None else None,
                    app_conn=app_conn,
                    project_id=store.project_id(),
                )
            except ValueError as exc:
                raise ApiError(400, "bad_param", str(exc)) from exc
        return model_payload(request, store, info, tour)


@router.post("/hunks/read")
@router.post("/mark-hunk-read")
def mark_pr_hunk_read_route(
    project_id: str,
    request: Request,
    body: MarkPrHunkReadBody,
) -> dict[str, Any]:
    if for_model(request):
        raise protected_source()
    if body.project_id is not None and body.project_id.strip() != project_id:
        raise ApiError(400, "bad_param", "project_id trong body không khớp URL")
    clean_repo = _validate_optional_repo_key(body.repo_key)
    if clean_repo is None:
        raise ApiError(400, "bad_param", "repo_key không hợp lệ")
    clean_base = body.base_sha.strip().lower()
    clean_head = body.head_sha.strip().lower()
    if not _GIT_SHA_RE.fullmatch(clean_base) or not _GIT_SHA_RE.fullmatch(clean_head):
        raise ApiError(400, "invalid_ref", "base_sha và head_sha phải là Git SHA hex 40 đến 64 ký tự")
    clean_file = _validate_rel_file_path(body.file_path, "file_path")
    clean_digest = body.hunk_digest.strip().lower()
    if not _HEX64_RE.fullmatch(clean_digest):
        raise ApiError(400, "bad_param", "hunk_digest phải là chuỗi SHA-256 hex 64 ký tự")

    with _open_app_conn(request, project_id, read_only=False) as app_conn:
        assert app_conn is not None
        try:
            return mark_pr_hunk_read_state(
                app_conn,
                project_id=project_id,
                repo_key=clean_repo,
                base_sha=clean_base,
                head_sha=clean_head,
                file_path=clean_file,
                hunk_digest=clean_digest,
                read=body.read,
            )
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc


@router.get("/{number}/diff-tour")
def pr_number_diff_tour(
    project_id: str,
    number: str,
    request: Request,
    repo_key: Annotated[str | None, Query(max_length=255)] = None,
    base_sha: Annotated[str | None, Query(max_length=256)] = None,
    head_sha: Annotated[str | None, Query(max_length=256)] = None,
    goal: Literal["impact", "correctness", "security", "tests"] | None = None,
    include_hidden: bool = False,
    repo: Annotated[str | None, Query(max_length=255)] = None,
) -> dict[str, Any]:
    detail = _run_pr_detail(
        project_id,
        number,
        request,
        view="review_first",
        goal=goal,
        include_hidden=include_hidden,
        base_sha=base_sha,
        head_sha=head_sha,
        repo_key=repo_key,
        repo=repo,
    )
    return detail["diff_tour"]


@router.get("/{number}/impact")
def pr_impact_get(
    project_id: str,
    number: str,
    request: Request,
    sections: Annotated[str | None, Query(max_length=256)] = None,
    view: Literal["default", "review_first"] | None = None,
    goal: Literal["impact", "correctness", "security", "tests"] | None = None,
    include_hidden: bool = False,
    base_sha: Annotated[str | None, Query(max_length=256)] = None,
    head_sha: Annotated[str | None, Query(max_length=256)] = None,
    repo_key: Annotated[str | None, Query(max_length=255)] = None,
    repo: Annotated[str | None, Query(max_length=255)] = None,
) -> dict[str, Any]:
    return _run_pr_detail(
        project_id,
        number,
        request,
        sections=sections,
        view=view,
        goal=goal,
        include_hidden=include_hidden,
        base_sha=base_sha,
        head_sha=head_sha,
        repo_key=repo_key,
        repo=repo,
    )


@router.post("/{number}/impact")
def pr_impact_post(
    project_id: str,
    number: str,
    request: Request,
    body: PrImpactBody | None = None,
) -> dict[str, Any]:
    req = body or PrImpactBody()
    return _run_pr_detail(
        project_id,
        number,
        request,
        sections=req.sections,
        view=req.view,
        goal=req.goal,
        include_hidden=req.include_hidden,
        base_sha=req.base_sha,
        head_sha=req.head_sha,
        repo_key=req.repo_key,
        repo=req.repo,
    )


@router.get("/{number}")
def pr_detail(
    project_id: str,
    number: str,
    request: Request,
    sections: Annotated[str | None, Query(max_length=256)] = None,
    view: Literal["default", "review_first"] | None = None,
    goal: Literal["impact", "correctness", "security", "tests"] | None = None,
    include_hidden: bool = False,
    base_sha: Annotated[str | None, Query(max_length=256)] = None,
    head_sha: Annotated[str | None, Query(max_length=256)] = None,
    repo_key: Annotated[str | None, Query(max_length=255)] = None,
    repo: Annotated[str | None, Query(max_length=255)] = None,
) -> dict:
    return _run_pr_detail(
        project_id,
        number,
        request,
        sections=sections,
        view=view,
        goal=goal,
        include_hidden=include_hidden,
        base_sha=base_sha,
        head_sha=head_sha,
        repo_key=repo_key,
        repo=repo,
    )
