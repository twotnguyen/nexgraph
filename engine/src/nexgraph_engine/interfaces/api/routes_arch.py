import json
from typing import Annotated, Any

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, Field

from nexgraph_engine.analysis.arch.builder import (
    ARCH_VIEWS,
    UnknownBlock,
    _focus_to_canonical,
    build_architecture_projection,
    build_view,
)
from nexgraph_engine.analysis.arch.delta import arch_delta_for_project, resolve_git_commit
from nexgraph_engine.analysis.arch.evidence import edge_evidence, evidence_for
from nexgraph_engine.analysis.arch.map import build_community_guide, build_community_view
from nexgraph_engine.analysis.arch.pattern import detect_arch_pattern
from nexgraph_engine.analysis.query.contracts import evidence_json
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store

router = APIRouter(prefix="/v1/projects/{project_id}")


@router.get("/architecture")
def architecture(
    project_id: str,
    request: Request,
    parent: str | None = None,
    view: str | None = None,
    focus: str | None = None,
) -> dict:
    if view is not None and view not in ARCH_VIEWS:
        raise ApiError(400, "bad_param", f"Góc nhìn kiến trúc không hợp lệ: {view}")
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        keep_file = source.allows if source else None
        commit_sha = resolve_git_commit(info.path, "HEAD")
        if commit_sha is None:
            run = store.last_completed_run()
            commit_sha = run[1] if run and run[1] else None
        snaps = [
            {"id": s.id, "commit_sha": s.commit_sha, "created_at": s.created_at}
            for s in store.list_arch_snapshots(limit=20)
        ]
        if view is None and focus is None:
            try:
                arch_view = build_view(
                    store.conn,
                    parent or None,
                    root=info.path,
                    commit_sha=commit_sha,
                    keep_file=keep_file,
                )
            except UnknownBlock as exc:
                raise ApiError(404, "unknown_block", f"Không có khối {parent}") from exc
            payload = {
                "parent": {"id": arch_view.parent[0], "label": arch_view.parent[1]} if arch_view.parent else None,
                "blocks": [
                    {
                        "id": b.id,
                        "label": b.label,
                        "kind": b.kind,
                        "size": b.size,
                        "symbols": b.symbols,
                        "drillable": b.drillable,
                    }
                    for b in arch_view.blocks
                ],
                "links": [{"from": l.source, "to": l.target, "count": l.count, "types": l.types} for l in arch_view.links],
                "commit_sha": arch_view.commit_sha,
                "snapshots": snaps,
            }
            return model_payload(request, store, info, payload)

        if source is not None and focus is not None:
            model = ModelGraph(store, info.path, source=source)
            if not model._allows_ref(_focus_to_canonical(focus)):
                raise protected_source()
        try:
            proj = build_architecture_projection(
                store.conn,
                view=view or "blocks",
                parent=parent or None,
                focus=focus,
                root=info.path,
                commit_sha=commit_sha,
                keep_file=keep_file,
            )
        except UnknownBlock as exc:
            raise ApiError(404, "unknown_block", f"Không có khối {parent}") from exc
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        proj["snapshots"] = snaps
        return model_payload(request, store, info, proj)


@router.get("/communities/{cid}")
def community_detail(
    project_id: str,
    cid: str,
    request: Request,
    limit: int = Query(200, ge=1, le=2000),
    include_boundary: bool = Query(False),
    sections: str | None = Query(None),
) -> dict:
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        keep_file = source.allows if source else None
        want_guide = bool(sections and "guide" in {s.strip().lower() for s in sections.split(",") if s.strip()})
        try:
            payload = build_community_view(
                store.conn,
                cid,
                limit=limit,
                include_boundary=include_boundary,
                keep_file=keep_file,
            )
            if want_guide:
                payload = {
                    **payload,
                    "guide": build_community_guide(
                        store.conn,
                        cid,
                        root=info.path,
                        limit=limit,
                        keep_file=keep_file,
                    ),
                }
        except UnknownBlock as exc:
            raise ApiError(404, "unknown_block", f"Không có cộng đồng {cid}") from exc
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


class EvidenceBody(BaseModel):
    from_block: str | None = Field(default=None, max_length=512)
    to_block: str | None = Field(default=None, max_length=512)
    limit: int = Field(default=50, ge=1, le=200)
    edge: dict[str, Any] | None = None
    claim: dict[str, Any] | str | None = None


def _resolve_evidence_http(
    request: Request,
    project_id: str,
    *,
    from_block: str | None,
    to_block: str | None,
    limit: int,
    edge: dict[str, Any] | None,
    claim: dict[str, Any] | str | None,
) -> list[dict] | dict:
    has_from = bool(from_block and str(from_block).strip())
    has_to = bool(to_block and str(to_block).strip())
    has_blocks = has_from or has_to
    has_edge = edge is not None
    has_claim = claim is not None
    selected = int(has_blocks) + int(has_edge) + int(has_claim)
    if selected > 1:
        raise ApiError(400, "bad_param", "Chỉ cung cấp đúng một trong ba: (from_block, to_block), edge hoặc claim")
    if selected == 0:
        raise ApiError(400, "bad_param", "Phải cung cấp đúng một trong ba: (from_block và to_block), edge hoặc claim")
    if has_blocks:
        if not (has_from and has_to):
            raise ApiError(400, "bad_param", "Cần cả from_block và to_block")
        assert from_block is not None and to_block is not None
        with open_store(request, project_id) as (store, info):
            return model_payload(request, store, info, evidence_json(store.conn, from_block, to_block, limit))
    if has_claim:
        if not isinstance(claim, (dict, str)):
            raise ApiError(400, "bad_param", "claim phải là object hoặc chuỗi")
        if isinstance(claim, str) and not claim.strip():
            raise ApiError(400, "bad_param", "claim không được rỗng")
        with open_store(request, project_id) as (store, info):
            source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
            try:
                payload = evidence_for(store, claim=claim, limit=limit, root=info.path, source=source)
            except ValueError as exc:
                raise ApiError(400, "bad_param", str(exc)) from exc
            return model_payload(request, store, info, payload)
    assert isinstance(edge, dict)
    source_id = edge.get("source_id")
    target_id = edge.get("target_id")
    if not isinstance(source_id, str) or not source_id.strip() or not isinstance(target_id, str) or not target_id.strip():
        raise ApiError(400, "bad_param", "edge cần source_id và target_id hợp lệ")
    raw_line = edge.get("line")
    if raw_line is not None and (isinstance(raw_line, bool) or not isinstance(raw_line, int) or raw_line < 1):
        raise ApiError(400, "bad_param", "edge.line phải là số nguyên >= 1")
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        payload = edge_evidence(
            store,
            source_id=source_id,
            target_id=target_id,
            line=raw_line,
            source=source,
        )
        return model_payload(request, store, info, payload)


@router.get("/evidence")
def get_evidence_http(
    project_id: str,
    request: Request,
    from_block: str | None = Query(None),
    to_block: str | None = Query(None),
    from_: str | None = Query(None, alias="from"),
    to: str | None = Query(None),
    source_id: str | None = Query(None),
    target_id: str | None = Query(None),
    line: int | None = Query(None, ge=1),
    claim: str | None = Query(None),
    limit: int = Query(50, ge=1, le=200),
) -> list[dict] | dict:
    eff_from = from_block if from_block is not None else from_
    eff_to = to_block if to_block is not None else to
    edge: dict[str, Any] | None = None
    if source_id is not None or target_id is not None or line is not None:
        edge = {"source_id": source_id or "", "target_id": target_id or "", **({"line": line} if line is not None else {})}
    parsed_claim: dict[str, Any] | str | None = claim
    if isinstance(claim, str) and claim.lstrip().startswith("{"):
        try:
            loaded = json.loads(claim)
            if isinstance(loaded, dict):
                parsed_claim = loaded
        except ValueError:
            pass
    return _resolve_evidence_http(
        request,
        project_id,
        from_block=eff_from,
        to_block=eff_to,
        limit=limit,
        edge=edge,
        claim=parsed_claim,
    )


@router.post("/evidence")
def post_evidence_http(
    project_id: str,
    request: Request,
    body: EvidenceBody | None = None,
) -> list[dict] | dict:
    req = body or EvidenceBody()
    return _resolve_evidence_http(
        request,
        project_id,
        from_block=req.from_block,
        to_block=req.to_block,
        limit=req.limit,
        edge=req.edge,
        claim=req.claim,
    )
