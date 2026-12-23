from typing import Annotated

from fastapi import APIRouter, Query, Request

from nexgraph_engine.analysis.arch.builder import UnknownBlock, build_view
from nexgraph_engine.analysis.arch.delta import arch_delta_for_project, resolve_git_commit
from nexgraph_engine.analysis.arch.evidence import edge_evidence
from nexgraph_engine.analysis.arch.pattern import detect_arch_pattern
from nexgraph_engine.analysis.query.contracts import evidence_json
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store

router = APIRouter(prefix="/v1/projects/{project_id}")


@router.get("/architecture")
def architecture(project_id: str, request: Request, parent: str | None = None) -> dict:
    with open_store(request, project_id) as (store, info):
        commit_sha = resolve_git_commit(info.path, "HEAD")
        if commit_sha is None:
            run = store.last_completed_run()
            commit_sha = run[1] if run and run[1] else None
        try:
            view = build_view(store.conn, parent or None, root=info.path, commit_sha=commit_sha)
        except UnknownBlock as exc:
            raise ApiError(404, "unknown_block", f"Không có khối {parent}") from exc
        snaps = [
            {"id": s.id, "commit_sha": s.commit_sha, "created_at": s.created_at}
            for s in store.list_arch_snapshots(limit=20)
        ]
        payload = {
            "parent": {"id": view.parent[0], "label": view.parent[1]} if view.parent else None,
            "blocks": [
                {
                    "id": b.id,
                    "label": b.label,
                    "kind": b.kind,
                    "size": b.size,
                    "symbols": b.symbols,
                    "drillable": b.drillable,
                }
                for b in view.blocks
            ],
            "links": [{"from": l.source, "to": l.target, "count": l.count, "types": l.types} for l in view.links],
            "commit_sha": view.commit_sha,
            "snapshots": snaps,
        }
        return model_payload(request, store, info, payload)


@router.get("/architecture/delta")
def architecture_delta(
    project_id: str,
    request: Request,
    base: Annotated[str | None, Query(max_length=128)] = None,
    head: Annotated[str | None, Query(max_length=128)] = None,
    parent: Annotated[str | None, Query(max_length=1024)] = None,
) -> dict:
    with open_store(request, project_id) as (store, info):
        try:
            payload = arch_delta_for_project(store, info.path, base=base, head=head, parent=parent)
        except UnknownBlock as exc:
            raise ApiError(404, "unknown_block", f"Không có khối {parent}") from exc
        return model_payload(request, store, info, payload)


@router.get("/architecture/evidence")
def architecture_evidence(project_id: str, request: Request, from_: str = Query(..., alias="from"),
                          to: str = Query(...), limit: int = Query(50, ge=1, le=200)) -> list[dict]:
    with open_store(request, project_id) as (store, info):
        return model_payload(request, store, info, evidence_json(store.conn, from_, to, limit))


@router.get("/architecture/edge-evidence")
def architecture_edge_evidence(
    project_id: str,
    request: Request,
    source_id: str = Query(...),
    target_id: str = Query(...),
    line: int | None = Query(None, ge=1),
) -> dict:
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        payload = edge_evidence(
            store,
            source_id=source_id,
            target_id=target_id,
            line=line,
            source=source,
        )
        return model_payload(request, store, info, payload)


@router.get("/architecture/pattern")
def architecture_pattern(project_id: str, request: Request, lang: str = Query("vi")) -> dict:
    if lang not in ("vi", "en"):
        raise ApiError(400, "bad_param", f"Ngôn ngữ không hỗ trợ: {lang}")
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        payload = detect_arch_pattern(
            store,
            info.path,
            lang=lang,
            keep_file=source.allows if source else None,
        )
        return model_payload(request, store, info, payload)
