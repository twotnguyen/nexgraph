import json
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, Field

from nexgraph_engine.analysis.arch.builder import (
    ARCH_VIEWS,
    UnknownBlock,
    _focus_to_canonical,
    build_architecture_projection,
    build_view,
    files_of_block,
)
from nexgraph_engine.analysis.arch.coupling_m3 import CouplingScope, compute_coupling_report
from nexgraph_engine.analysis.arch.delta import arch_delta_for_project, resolve_git_commit
from nexgraph_engine.analysis.arch.diagram_diff import diff_diagram_with_graph
from nexgraph_engine.analysis.arch.evidence import edge_evidence, evidence_for
from nexgraph_engine.analysis.arch.map import build_community_guide, build_community_view, build_hyperedge_layer
from nexgraph_engine.analysis.arch.pattern import detect_arch_pattern
from nexgraph_engine.analysis.c4.builder import build_c4
from nexgraph_engine.analysis.export.diagram_ir import (
    build_architecture_story,
    build_diagram_ir,
    suggest_diagram_plan,
)
from nexgraph_engine.analysis.infra.scanner import build_deployment_view
from nexgraph_engine.analysis.query.contracts import evidence_json
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store

router = APIRouter(prefix="/v1/projects/{project_id}")

_ARCH_SECTIONS = frozenset({"coupling", "hyperedges"})
_COMM_SECTIONS = frozenset({"community", "boundary", "guide", "hyperedges"})


def _parse_arch_sections(raw: str | None) -> list[str]:
    if not raw:
        return []
    parts = [p.strip().lower() for p in raw.split(",") if p.strip()]
    invalid = [p for p in parts if p not in _ARCH_SECTIONS]
    if invalid:
        raise ApiError(400, "bad_param", f"Mục kiến trúc không hợp lệ: {', '.join(invalid)}")
    return list(dict.fromkeys(parts))


def _attach_arch_sections(
    payload: dict[str, Any],
    *,
    sections: list[str],
    store: Any,
    root: Any,
    parent: str | None,
    scope: CouplingScope,
    source: SourcePolicy | None,
) -> dict[str, Any]:
    if not sections:
        return payload
    out = dict(payload)
    if "coupling" in sections:
        out["coupling"] = compute_coupling_report(
            store.conn,
            scope=scope,
            parent=parent or None,
            root=root,
            source=source,
        )
    if "hyperedges" in sections:
        out["hyperedges"] = build_hyperedge_layer(
            store.conn,
            projection="file",
            source=source,
            keep_file=source.allows if source else None,
        )
    return out


@router.get("/architecture")
def architecture(
    project_id: str,
    request: Request,
    parent: str | None = None,
    view: str | None = None,
    focus: str | None = None,
    sections: str | None = Query(None),
    scope: Annotated[CouplingScope, Query()] = "module",
    lang: Literal["vi", "en"] = Query("vi"),
    projection: Literal["structure", "sequence", "deployment"] | None = Query(None),
    level: Literal["context", "container", "component"] = Query("container"),
) -> dict:
    if view is not None and view not in ARCH_VIEWS and view not in ("story", "deployment"):
        raise ApiError(400, "bad_param", f"Góc nhìn kiến trúc không hợp lệ: {view}")
    if projection is not None and view != "c4":
        raise ApiError(400, "bad_param", "projection chỉ dùng với view='c4'")
    req_sections = _parse_arch_sections(sections)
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
        if view == "deployment":
            dep_view = build_deployment_view(store, info.path, keep_file=keep_file, lang=lang)
            dep_view["view"] = "deployment"
            dep_view["snapshots"] = snaps
            dep_view = _attach_arch_sections(
                dep_view, sections=req_sections, store=store, root=info.path,
                parent=parent, scope=scope, source=source,
            )
            return model_payload(request, store, info, dep_view)
        if view == "c4" and projection is not None:
            try:
                c4_payload = build_c4(
                    store, info.path, keep_file=keep_file, lang=lang, projection=projection, level=level,
                )
            except ValueError as exc:
                raise ApiError(400, "bad_param", str(exc)) from exc
            c4_payload["view"] = "c4"
            c4_payload["snapshots"] = snaps
            c4_payload = _attach_arch_sections(
                c4_payload, sections=req_sections, store=store, root=info.path,
                parent=parent, scope=scope, source=source,
            )
            return model_payload(request, store, info, c4_payload)
        if view == "story":
            if source is not None and focus is not None:
                model = ModelGraph(store, info.path, source=source)
                if not model.allows_node(focus) or not model._allows_ref(_focus_to_canonical(focus)):
                    raise protected_source()
            try:
                story = build_architecture_story(
                    store,
                    project_id=project_id,
                    parent_block=parent or None,
                    focus_node_ids=[focus] if focus else None,
                    lang=lang,
                    source=source,
                    root=info.path,
                )
            except ValueError as exc:
                raise ApiError(400, "bad_param", str(exc)) from exc
            story["snapshots"] = snaps
            story = _attach_arch_sections(
                story, sections=req_sections, store=store, root=info.path,
                parent=parent, scope=scope, source=source,
            )
            return model_payload(request, store, info, story)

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
            payload: dict[str, Any] = {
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
            payload = _attach_arch_sections(
                payload, sections=req_sections, store=store, root=info.path,
                parent=parent, scope=scope, source=source,
            )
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
        proj = _attach_arch_sections(
            proj, sections=req_sections, store=store, root=info.path,
            parent=parent, scope=scope, source=source,
        )
        return model_payload(request, store, info, proj)


@router.get("/architecture/coupling")
def architecture_coupling(
    project_id: str,
    request: Request,
    scope: Annotated[CouplingScope, Query()] = "module",
    parent: str | None = Query(None),
    include_abstractness: bool = Query(True),
    relations: str | None = Query(None),
    max_sample_edges: int = Query(20, ge=1, le=200),
    snapshot_label: str | None = Query(None, max_length=128),
) -> dict[str, Any]:
    """Tính `Ca`, `Ce`, độ bất ổn `I` (`null` khi `Ca+Ce=0`), vi phạm SDP và ma trận DSM (`G022 B08`)."""
    del include_abstractness
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        try:
            payload = compute_coupling_report(
                store.conn,
                scope=scope,
                parent=parent or None,
                root=info.path,
                relations=relations,
                source=source,
                max_sample_edges=max_sample_edges,
                snapshot_label=snapshot_label,
            )
        except UnknownBlock as exc:
            raise ApiError(404, "unknown_block", f"Không có khối {parent}") from exc
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        return model_payload(request, store, info, payload)


@router.get("/architecture/story")
def architecture_story(
    project_id: str,
    request: Request,
    parent: str | None = Query(None),
    focus: str | None = Query(None),
    lang: Literal["vi", "en"] = Query("vi"),
) -> dict[str, Any]:
    """Kể chuyện kiến trúc 3 cảnh tất định 0-LLM (`G031 H05`)."""
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        if source is not None and focus is not None:
            model = ModelGraph(store, info.path, source=source)
            if not model.allows_node(focus) or not model._allows_ref(_focus_to_canonical(focus)):
                raise protected_source()
        try:
            payload = build_architecture_story(
                store,
                project_id=project_id,
                parent_block=parent or None,
                focus_node_ids=[focus] if focus else None,
                lang=lang,
                source=source,
                root=info.path,
            )
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        return model_payload(request, store, info, payload)


@router.get("/hyperedges")
def project_hyperedges(
    project_id: str,
    request: Request,
    projection: Literal["file", "module", "symbol", "community"] = Query("file"),
    parent: str | None = Query(None),
    community_id: str | None = Query(None),
    include_inferred: bool = Query(True),
    nguon: str | None = Query(None, max_length=128),
    limit: int = Query(500, ge=1, le=1000),
) -> dict[str, Any]:
    """Đọc lớp phủ siêu cạnh `HyperedgeLayerData` kèm `vai_tro` và `nguon` (`G022 B11`)."""
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        eff_cid = community_id or (parent if parent and parent.startswith("com:") else None)
        payload = build_hyperedge_layer(
            store.conn,
            projection=projection,
            community_id=eff_cid,
            source=source,
            keep_file=source.allows if source else None,
        )
        items = list(payload["hyperedges"])
        if parent and not parent.startswith("com:"):
            try:
                allowed_files = set(files_of_block(store.conn, parent))
            except UnknownBlock as exc:
                raise ApiError(404, "unknown_block", f"Không có khối {parent}") from exc
            items = [
                he for he in items
                if (he.get("file") in allowed_files)
                or any(m.get("file") in allowed_files for m in he.get("members") or [])
            ]
        if not include_inferred:
            items = [he for he in items if not he.get("inferred")]
        if nguon:
            items = [he for he in items if he.get("nguon") == nguon]
        items = items[:limit]
        kept_ids = {he["id"] for he in items}
        payload["hyperedges"] = items
        payload["hulls"] = [h for h in payload["hulls"] if h["hyperedge_id"] in kept_ids]
        payload["total_after_filter"] = len(items)
        return model_payload(request, store, info, payload)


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
        sec_set = {s.strip().lower() for s in sections.split(",") if s.strip()} if sections else set()
        if sec_set - _COMM_SECTIONS:
            raise ApiError(400, "bad_param", f"Mục cộng đồng không hợp lệ: {sections}")
        want_guide = "guide" in sec_set
        want_hyperedges = "hyperedges" in sec_set
        want_boundary = include_boundary or ("boundary" in sec_set)
        try:
            payload = build_community_view(
                store.conn,
                cid,
                limit=limit,
                include_boundary=want_boundary,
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
            if want_hyperedges:
                payload = {
                    **payload,
                    "hyperedges": build_hyperedge_layer(
                        store.conn,
                        projection="community",
                        community_id=cid,
                        source=source,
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


class DiagramIrBody(BaseModel):
    intent: str = Field(default="", max_length=2000)
    kind: str | None = Field(default=None, max_length=64)
    focus_node_ids: list[str] | None = Field(default=None, max_length=200)
    parent_block: str | None = Field(default=None, max_length=512)
    flow_id: int | None = Field(default=None, ge=1)
    candidate_edges: list[dict[str, Any]] | None = Field(default=None, max_length=500)
    preset: str = Field(default="balanced", max_length=32)
    node_budget: int | None = Field(default=None, ge=1, le=50)
    edge_budget: int | None = Field(default=None, ge=1, le=100)
    max_inferred_ratio: float = Field(default=0.25, ge=0.0, le=1.0)
    allow_hypothesis: bool = False


class DiagramPlanBody(BaseModel):
    question: str = Field(default="", max_length=2000)
    intent: str = Field(default="", max_length=2000)
    kind: str | None = Field(default=None, max_length=64)
    focus_node_ids: list[str] | None = Field(default=None, max_length=200)
    parent_block: str | None = Field(default=None, max_length=512)
    flow_id: int | None = Field(default=None, ge=1)
    candidate_edges: list[dict[str, Any]] | None = Field(default=None, max_length=500)
    node_budget: int = Field(default=9, ge=1, le=50)
    edge_budget: int = Field(default=12, ge=1, le=100)
    allow_hypothesis: bool = False
    lang: Literal["vi", "en"] = "vi"


class DiagramDiffBody(BaseModel):
    diagram_source: str | None = Field(default=None, max_length=2_100_000)
    source_text: str | None = Field(default=None, max_length=2_100_000)
    diagram_format: str = Field(default="mermaid", max_length=32)
    scope_node_ids: list[str] | None = Field(default=None, max_length=500)


def _assert_focus_nodes_allowed(
    store: Any,
    root: Any,
    source: SourcePolicy | None,
    node_ids: list[str] | None,
) -> None:
    if source is None or not node_ids:
        return
    model = ModelGraph(store, root, source=source)
    for nid in node_ids:
        if not model.allows_node(nid):
            raise protected_source()


@router.post("/diagram/ir")
def post_diagram_ir(
    project_id: str,
    request: Request,
    body: DiagramIrBody | None = None,
) -> dict[str, Any]:
    """Sinh `DiagramIr` tất định có neo nguồn & ngân sách 9 nút / 12 cạnh (`G031 I02`)."""
    req = body or DiagramIrBody()
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        _assert_focus_nodes_allowed(store, info.path, source, req.focus_node_ids)
        try:
            payload = build_diagram_ir(
                store,
                intent=req.intent,
                kind=req.kind,
                focus_node_ids=req.focus_node_ids,
                parent_block=req.parent_block,
                flow_id=req.flow_id,
                candidate_edges=req.candidate_edges,
                preset=req.preset,
                node_budget=req.node_budget,
                edge_budget=req.edge_budget,
                max_inferred_ratio=req.max_inferred_ratio,
                allow_hypothesis=req.allow_hypothesis,
                source=source,
                root=info.path,
            )
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        return model_payload(request, store, info, payload)


@router.post("/diagram/plan")
def post_diagram_plan(
    project_id: str,
    request: Request,
    body: DiagramPlanBody | None = None,
) -> dict[str, Any]:
    """Đề xuất kế hoạch sơ đồ `@diagram.plan` tất định (`G031 I02`)."""
    req = body or DiagramPlanBody()
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        _assert_focus_nodes_allowed(store, info.path, source, req.focus_node_ids)
        try:
            payload = suggest_diagram_plan(
                store,
                question=req.question,
                intent=req.intent,
                kind=req.kind,
                focus_node_ids=req.focus_node_ids,
                parent_block=req.parent_block,
                flow_id=req.flow_id,
                candidate_edges=req.candidate_edges,
                node_budget=req.node_budget,
                edge_budget=req.edge_budget,
                allow_hypothesis=req.allow_hypothesis,
                source=source,
                root=info.path,
                lang=req.lang,
            )
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        return model_payload(request, store, info, payload)


@router.post("/diagram/diff")
def post_diagram_diff(
    project_id: str,
    request: Request,
    body: DiagramDiffBody,
) -> dict[str, Any]:
    """Đối sánh sơ đồ tĩnh 4 định dạng (`mermaid`, `drawio`, `excalidraw`, `svg`) với đồ thị mã (`G031 I03`)."""
    raw_src = body.diagram_source if body.diagram_source is not None else body.source_text
    if raw_src is None:
        raise ApiError(400, "bad_param", "Cần diagram_source để đối sánh sơ đồ")
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        _assert_focus_nodes_allowed(store, info.path, source, body.scope_node_ids)
        try:
            payload = diff_diagram_with_graph(
                store,
                source_text=raw_src,
                diagram_format=body.diagram_format,
                source=source,
                scope_node_ids=body.scope_node_ids,
            )
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        return model_payload(request, store, info, payload)


class EvidenceBody(BaseModel):
    from_block: str | None = Field(default=None, max_length=512)
    to_block: str | None = Field(default=None, max_length=512)
    limit: int = Field(default=50, ge=1, le=200)
    edge: dict[str, Any] | None = None
    claim: dict[str, Any] | str | None = None
    view: Literal["diagram_diff"] | None = None
    diagram_source: str | None = Field(default=None, max_length=2_100_000)
    diagram_format: str = Field(default="mermaid", max_length=32)
    scope_node_ids: list[str] | None = Field(default=None, max_length=500)


def _resolve_evidence_edge(request: Request, project_id: str, edge: dict[str, Any]) -> dict:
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


def _resolve_evidence_http(
    request: Request,
    project_id: str,
    *,
    from_block: str | None,
    to_block: str | None,
    limit: int,
    edge: dict[str, Any] | None,
    claim: dict[str, Any] | str | None,
    view: str | None = None,
    diagram_source: str | None = None,
    diagram_format: str = "mermaid",
    scope_node_ids: list[str] | None = None,
) -> list[dict] | dict:
    has_from = bool(from_block and str(from_block).strip())
    has_to = bool(to_block and str(to_block).strip())
    has_blocks = has_from or has_to
    has_edge = edge is not None
    has_claim = claim is not None
    has_diff = view == "diagram_diff" or diagram_source is not None
    selected = int(has_blocks) + int(has_edge) + int(has_claim) + int(has_diff)
    if selected > 1:
        raise ApiError(
            400,
            "bad_param",
            "Chỉ cung cấp đúng một trong bốn: (from_block, to_block), edge, claim hoặc view='diagram_diff'",
        )
    if selected == 0:
        raise ApiError(
            400,
            "bad_param",
            "Phải cung cấp đúng một trong bốn: (from_block và to_block), edge, claim hoặc view='diagram_diff'",
        )
    if has_diff:
        if view is not None and view != "diagram_diff":
            raise ApiError(400, "bad_param", f"Chế độ evidence không hợp lệ: {view}")
        if not diagram_source:
            raise ApiError(400, "bad_param", "Cần diagram_source khi view='diagram_diff'")
        with open_store(request, project_id) as (store, info):
            source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
            _assert_focus_nodes_allowed(store, info.path, source, scope_node_ids)
            try:
                payload = evidence_for(
                    store,
                    view="diagram_diff",
                    diagram_source=diagram_source,
                    diagram_format=diagram_format,
                    scope_node_ids=scope_node_ids,
                    source=source,
                )
            except ValueError as exc:
                raise ApiError(400, "bad_param", str(exc)) from exc
            return model_payload(request, store, info, payload)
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
    return _resolve_evidence_edge(request, project_id, edge)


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
    view: Literal["diagram_diff"] | None = Query(None),
    diagram_source: str | None = Query(None),
    diagram_format: str = Query("mermaid"),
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
        view=view,
        diagram_source=diagram_source,
        diagram_format=diagram_format,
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
        view=req.view,
        diagram_source=req.diagram_source,
        diagram_format=req.diagram_format,
        scope_node_ids=req.scope_node_ids,
    )
