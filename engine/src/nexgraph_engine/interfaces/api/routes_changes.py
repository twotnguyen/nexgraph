from typing import Annotated, Any

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, Field

from nexgraph_engine.analysis.changes.coupling import git_coupling_json, git_coupling_report
from nexgraph_engine.analysis.changes.model import read_changes
from nexgraph_engine.analysis.changes.structural_delta import fallback_live_delta, get_last_delta
from nexgraph_engine.analysis.impact.analyze import analyze
from nexgraph_engine.analysis.impact.risk import summarize_risk
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store
from nexgraph_engine.pipeline.job_manager import UnknownProject
from nexgraph_engine.storage.store.json_v1 import node_json

router = APIRouter(prefix="/v1/projects/{project_id}")


class CochangeBody(BaseModel):
    files: list[str] | None = Field(default=None, max_length=200)
    scope: str | None = Field(default=None, max_length=512)
    window: str | None = Field(default=None, max_length=64)
    min_co_changes: int = Field(default=3, ge=1, le=100)
    min_coupling: float = Field(default=0.3, ge=0.0, le=1.0)
    max_commits: int = Field(default=2000, ge=1, le=5000)
    limit: int = Field(default=50, ge=1, le=200)


def _filter_cochange_result(raw: dict[str, Any], source: SourcePolicy | None) -> dict[str, Any]:
    if source is None:
        return raw
    pairs = [
        p for p in raw.get("pairs") or []
        if source.allows(str(p.get("file_a") or "")) and source.allows(str(p.get("file_b") or ""))
    ]
    missing = [
        m for m in raw.get("missing_partners") or []
        if source.allows(str(m.get("changed_file") or "")) and source.allows(str(m.get("partner_file") or ""))
    ]
    commits = [
        {**c, "files": [str(f) for f in c.get("files") or [] if source.allows(str(f))]}
        for c in raw.get("commits") or []
    ]
    return {
        **raw,
        "pairs": pairs,
        "missing_partners": missing,
        "commits": commits,
        "coupling_max": pairs[0].get("coupling_max") if pairs else None,
    }


def _sanitize_rel_files(files: list[str] | None, source: SourcePolicy | None) -> list[str] | None:
    if files is None:
        return None
    out: list[str] = []
    for raw in files:
        cleaned = str(raw).strip().replace("\\", "/")
        while cleaned.startswith("./"):
            cleaned = cleaned[2:]
        if not cleaned or cleaned == "." or cleaned.startswith("/") or "\0" in cleaned or ".." in cleaned.split("/"):
            raise ApiError(400, "bad_param", f"Đường dẫn tệp không hợp lệ: {raw}")
        if source is not None and not source.allows(cleaned):
            raise protected_source()
        out.append(cleaned)
    return out


@router.post("/refresh")
def refresh(project_id: str, request: Request) -> dict:
    try:
        return request.app.state.services.refresh.refresh(project_id)
    except UnknownProject as exc:
        raise ApiError(404, "unknown_project", f"Không có dự án {project_id}") from exc


def _filter_structural_delta(delta: dict | None, source: SourcePolicy) -> dict | None:
    if delta is None:
        return None
    out: dict[str, Any] = {
        **delta,
        "touched_files": [p for p in delta.get("touched_files", []) if source.allows(p)],
        "removed_symbols": [s for s in delta.get("removed_symbols", []) if source.allows(s.get("file", ""))],
        "renamed_symbols": [s for s in delta.get("renamed_symbols", []) if source.allows(s.get("file", ""))],
        "dangling_callers": [
            c for c in delta.get("dangling_callers", [])
            if source.allows(c.get("caller_file", "")) and source.allows(c.get("target_file", ""))
        ],
        "dangling_importers": [
            c for c in delta.get("dangling_importers", [])
            if source.allows(c.get("importer_file", "")) and source.allows(c.get("target_file", ""))
        ],
        "signature_changes": [s for s in delta.get("signature_changes", []) if source.allows(s.get("file", ""))],
        "new_import_cycles": [
            c for c in delta.get("new_import_cycles", [])
            if all(source.allows(p) for p in c.get("files", []))
        ],
        "parse_errors": [e for e in delta.get("parse_errors", []) if source.allows(e.get("file", ""))],
        "suppressed_files": [p for p in delta.get("suppressed_files", []) if source.allows(p)],
    }
    if "pure_deletions" in delta:
        out["pure_deletions"] = [p for p in delta.get("pure_deletions") or [] if source.allows(str(p))]
    if "hunks" in delta:
        out["hunks"] = [
            h for h in delta.get("hunks") or []
            if not isinstance(h, dict) or not h.get("file") or source.allows(str(h["file"]))
        ]
    if "caller_snapshots" in delta:
        out["caller_snapshots"] = [
            c for c in delta.get("caller_snapshots") or []
            if isinstance(c, dict)
            and (not c.get("file") or source.allows(str(c["file"])))
            and (not c.get("caller_file") or source.allows(str(c["caller_file"])))
        ]
    if "signature_diff" in delta:
        kept_sig: list[dict[str, Any]] = []
        for s in delta.get("signature_diff") or []:
            if not isinstance(s, dict):
                continue
            if s.get("file") and not source.allows(str(s["file"])):
                continue
            clean_s = dict(s)
            if isinstance(clean_s.get("affected_callers"), list):
                clean_s["affected_callers"] = [
                    c for c in clean_s["affected_callers"]
                    if isinstance(c, dict)
                    and (not c.get("file") or source.allows(str(c["file"])))
                    and (not c.get("caller_file") or source.allows(str(c["caller_file"])))
                ]
            kept_sig.append(clean_s)
        out["signature_diff"] = kept_sig
    if "uncertain_contracts" in delta:
        out["uncertain_contracts"] = [
            u for u in delta.get("uncertain_contracts") or []
            if not isinstance(u, dict) or not u.get("file") or source.allows(str(u["file"]))
        ]
    return out


@router.get("/changes")
def changes(
    project_id: str,
    request: Request,
    refresh: Annotated[bool, Query()] = True,
    include_http: Annotated[bool, Query()] = True,
    include_cochange: Annotated[bool, Query()] = False,
    scope: Annotated[str | None, Query(max_length=512)] = None,
    window: Annotated[str | None, Query(max_length=64)] = None,
) -> dict:
    if refresh:
        try:
            request.app.state.services.refresh.refresh(project_id)  # `skipped` vẫn đọc được thay đổi từ đồ thị hiện có
        except UnknownProject as exc:
            raise ApiError(404, "unknown_project", f"Không có dự án {project_id}") from exc
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        cs = read_changes(info.path, store)
        report = analyze(store.conn, cs, include_http=include_http)
        risk = summarize_risk(store.conn, report, has_git=(cs.base == "git_head"))
        touched_paths = [f.path for f in cs.files]
        coupling = git_coupling_json(info.path, target_files=touched_paths, source=source) if touched_paths else []
        cached_delta = get_last_delta(info.graph_db)
        if cached_delta is not None:
            structural_delta: dict | None = cached_delta
        elif touched_paths:
            structural_delta = fallback_live_delta(store.conn, cs.files, source=source).to_dict()
        else:
            structural_delta = None
        payload: dict[str, Any] = {
            "base": cs.base,
            "base_commit": cs.base_commit,
            "note": cs.note,
            "changed_files": [{"path": f.path, "status": f.status, "old_path": f.old_path} for f in cs.files],
            "changed_nodes": [node_json(n) for n in report.changed_nodes],
            "impacted": [{"node": node_json(i.node), "score": i.score, "hops": i.hops} for i in report.impacted],
            "tests": [node_json(n) for n in report.tests],
            "test_gaps": [node_json(n) for n in report.test_gaps],
            "truncated": cs.truncated or report.truncated,
            "structural_delta": structural_delta,
            "risk_summary": risk.to_dict(),
            "git_coupling": coupling,
        }
        if include_cochange:
            raw_co = git_coupling_report(
                info.path,
                target_files=touched_paths or None,
                scope=scope,
                window=window,
                source=source,
            )
            filtered_co = _filter_cochange_result(raw_co, source)
            payload["cochange"] = filtered_co
            payload["missing_partners"] = list(filtered_co["missing_partners"])
        if source is not None:
            payload["structural_delta"] = _filter_structural_delta(structural_delta, source)
            payload["git_coupling"] = [
                p for p in coupling if source.allows(str(p["file_a"])) and source.allows(str(p["file_b"]))
            ]
        return model_payload(request, store, info, payload)


@router.get("/cochange")
def get_cochange(
    project_id: str,
    request: Request,
    files: Annotated[list[str] | None, Query()] = None,
    scope: Annotated[str | None, Query(max_length=512)] = None,
    window: Annotated[str | None, Query(max_length=64)] = None,
    min_co_changes: Annotated[int, Query(ge=1, le=100)] = 3,
    min_coupling: Annotated[float, Query(ge=0.0, le=1.0)] = 0.3,
    max_commits: Annotated[int, Query(ge=1, le=5000)] = 2000,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
) -> dict[str, Any]:
    expanded_files: list[str] | None = None
    if files is not None:
        expanded_files = [
            part.strip()
            for entry in files
            for part in entry.split(",")
            if part.strip()
        ]
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        safe_files = _sanitize_rel_files(expanded_files, source)
        raw = git_coupling_report(
            info.path,
            target_files=safe_files,
            scope=scope,
            window=window,
            max_commits=max_commits,
            min_co_changes=min_co_changes,
            min_coupling=min_coupling,
            limit=limit,
            source=source,
        )
        return model_payload(request, store, info, _filter_cochange_result(raw, source))


@router.post("/cochange")
def post_cochange(
    project_id: str,
    request: Request,
    body: CochangeBody | None = None,
) -> dict[str, Any]:
    req = body or CochangeBody()
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        safe_files = _sanitize_rel_files(req.files, source)
        raw = git_coupling_report(
            info.path,
            target_files=safe_files,
            scope=req.scope,
            window=req.window,
            max_commits=req.max_commits,
            min_co_changes=req.min_co_changes,
            min_coupling=req.min_coupling,
            limit=req.limit,
            source=source,
        )
        return model_payload(request, store, info, _filter_cochange_result(raw, source))

