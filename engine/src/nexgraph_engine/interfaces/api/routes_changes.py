from typing import Annotated

from fastapi import APIRouter, Query, Request

from nexgraph_engine.analysis.changes.coupling import git_coupling_json
from nexgraph_engine.analysis.changes.model import read_changes
from nexgraph_engine.analysis.changes.structural_delta import fallback_live_delta, get_last_delta
from nexgraph_engine.analysis.impact.analyze import analyze
from nexgraph_engine.analysis.impact.risk import summarize_risk
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store
from nexgraph_engine.pipeline.job_manager import UnknownProject
from nexgraph_engine.storage.store.json_v1 import node_json

router = APIRouter(prefix="/v1/projects/{project_id}")


@router.post("/refresh")
def refresh(project_id: str, request: Request) -> dict:
    try:
        return request.app.state.services.refresh.refresh(project_id)
    except UnknownProject as exc:
        raise ApiError(404, "unknown_project", f"Không có dự án {project_id}") from exc


def _filter_structural_delta(delta: dict | None, source: SourcePolicy) -> dict | None:
    if delta is None:
        return None
    return {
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


@router.get("/changes")
def changes(
    project_id: str,
    request: Request,
    refresh: Annotated[bool, Query()] = True,
    include_http: Annotated[bool, Query()] = True,
) -> dict:
    if refresh:
        try:
            request.app.state.services.refresh.refresh(project_id)  # `skipped` vẫn đọc được thay đổi từ đồ thị hiện có
        except UnknownProject as exc:
            raise ApiError(404, "unknown_project", f"Không có dự án {project_id}") from exc
    with open_store(request, project_id) as (store, info):
        cs = read_changes(info.path, store)
        report = analyze(store.conn, cs, include_http=include_http)
        risk = summarize_risk(store.conn, report, has_git=(cs.base == "git_head"))
        touched_paths = [f.path for f in cs.files]
        coupling = git_coupling_json(info.path, target_files=touched_paths) if touched_paths else []
        cached_delta = get_last_delta(info.graph_db)
        if cached_delta is not None:
            structural_delta: dict | None = cached_delta
        elif touched_paths:
            structural_delta = fallback_live_delta(store.conn, touched_paths).to_dict()
        else:
            structural_delta = None
        payload = {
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
        if for_model(request):
            source = SourcePolicy(info.path, store.last_exclude())
            payload["structural_delta"] = _filter_structural_delta(structural_delta, source)
            payload["git_coupling"] = [
                p for p in coupling if source.allows(str(p["file_a"])) and source.allows(str(p["file_b"]))
            ]
        return model_payload(request, store, info, payload)

