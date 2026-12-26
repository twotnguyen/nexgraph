import json
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, Field

from nexgraph_engine.analysis.arch.arch_rules import (
    check_arch_rules as eval_arch_rules,
    compare_with_baseline,
    compute_rule_set_hash,
    compute_scope_digest,
    normalize_rule_item,
    normalize_scope,
    validate_arch_rule_set,
)
from nexgraph_engine.analysis.arch.atlas import AtlasMode, build_atlas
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
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.schema.db import open_app_db
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store
from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore, ArchRuleConflictError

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


def _build_arch_atlas_payload(
    store: Any,
    *,
    parent: str | None,
    detail: int,
    source: SourcePolicy | None,
    keep_file: Any,
    mode: AtlasMode | None,
    webgl_available: bool,
    reduced_motion: bool,
    selected_id: str | None,
    scene_id: str | None,
    community_filter: str | None,
    relation_filter: str | None,
    search_query: str | None,
    evidence_only: bool,
    lang: Literal["vi", "en"],
) -> dict[str, Any]:
    comm_filter = [p.strip() for p in community_filter.split(",") if p.strip()] if community_filter else None
    rel_filter = [p.strip() for p in relation_filter.split(",") if p.strip()] if relation_filter else None
    try:
        return build_atlas(
            store.conn,
            parent=parent or None,
            detail=detail,
            source=source,
            keep_file=keep_file,
            mode=mode,
            webgl_available=webgl_available,
            reduced_motion=reduced_motion,
            selected_id=selected_id,
            scene_id=scene_id,
            community_filter=comm_filter,
            relation_filter=rel_filter,
            search_query=search_query,
            evidence_only=evidence_only,
            locale=lang,
        )
    except UnknownBlock as exc:
        raise ApiError(404, "unknown_block", f"Không có khối {parent}") from exc
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc


def _build_arch_story_payload(
    store: Any,
    info: Any,
    *,
    project_id: str,
    parent: str | None,
    focus: str | None,
    lang: Literal["vi", "en"],
    source: SourcePolicy | None,
) -> dict[str, Any]:
    if source is not None and focus is not None:
        model = ModelGraph(store, info.path, source=source)
        if not model.allows_node(focus) or not model._allows_ref(_focus_to_canonical(focus)):
            raise protected_source()
    try:
        return build_architecture_story(
            store,
            project_id=project_id,
            parent_block=parent or None,
            focus_node_ids=[focus] if focus else None,
            lang=lang,
            source=source,
            root=info.path,
        )
    except UnknownBlock as exc:
        raise ApiError(404, "unknown_block", f"Không có khối {parent}") from exc
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc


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
    detail: int = Query(400, ge=1, le=2000),
    mode: Annotated[AtlasMode | None, Query()] = None,
    webgl_available: bool = Query(True),
    reduced_motion: bool = Query(False),
    selected_id: str | None = Query(None, max_length=512),
    scene_id: str | None = Query(None, max_length=128),
    community_filter: str | None = Query(None, max_length=512),
    relation_filter: str | None = Query(None, max_length=512),
    search_query: str | None = Query(None, max_length=256),
    evidence_only: bool = Query(False),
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
        if view == "c4" and (projection is not None or level is not None):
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
        if view == "atlas":
            atlas_payload = _build_arch_atlas_payload(
                store,
                parent=parent,
                detail=detail,
                source=source,
                keep_file=keep_file,
                mode=mode,
                webgl_available=webgl_available,
                reduced_motion=reduced_motion,
                selected_id=selected_id,
                scene_id=scene_id,
                community_filter=community_filter,
                relation_filter=relation_filter,
                search_query=search_query,
                evidence_only=evidence_only,
                lang=lang,
            )
            atlas_payload["snapshots"] = snaps
            atlas_payload = _attach_arch_sections(
                atlas_payload, sections=req_sections, store=store, root=info.path,
                parent=parent, scope=scope, source=source,
            )
            return model_payload(request, store, info, atlas_payload)
        if view == "story":
            story = _build_arch_story_payload(
                store, info, project_id=project_id, parent=parent, focus=focus, lang=lang, source=source,
            )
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
        except UnknownBlock as exc:
            raise ApiError(404, "unknown_block", f"Không có khối {parent}") from exc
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
        if source is not None and parent:
            model = ModelGraph(store, info.path, source=source)
            if not model._allows_block(parent):
                raise protected_source()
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


def _recompute_arch_delta_summary(payload: dict[str, Any]) -> dict[str, Any]:
    out = dict(payload)
    if isinstance(out.get("summary"), dict):
        summary_keys = (
            "added_blocks", "removed_blocks", "changed_blocks",
            "added_links", "removed_links", "changed_links",
            "new_reverse_links", "new_cycle_links",
        )
        out["summary"] = {k: len(out.get(k) or []) for k in summary_keys}
        out["new_cycle_link"] = len(out.get("new_cycle_links") or []) > 0
    return out


@router.get("/architecture/delta")
def architecture_delta(
    project_id: str,
    request: Request,
    base: Annotated[str | None, Query(max_length=128)] = None,
    head: Annotated[str | None, Query(max_length=128)] = None,
    parent: Annotated[str | None, Query(max_length=1024)] = None,
    scope: Annotated[str | None, Query(max_length=512)] = None,
) -> dict:
    with open_store(request, project_id) as (store, info):
        try:
            payload = arch_delta_for_project(store, info.path, base=base, head=head, parent=parent, scope=scope)
        except UnknownBlock as exc:
            raise ApiError(404, "unknown_block", f"Không có khối {parent}") from exc
        if for_model(request):
            policy = SourcePolicy(info.path, store.last_exclude())
            if isinstance(payload.get("renames"), list):
                payload["renames"] = [
                    r for r in payload["renames"]
                    if (not r.get("old_path") or policy.allows(str(r["old_path"])))
                    and (not r.get("new_path") or policy.allows(str(r["new_path"])))
                ]
            if isinstance(payload.get("symbol_changes"), list):
                payload["symbol_changes"] = [
                    item for item in payload["symbol_changes"]
                    if (not item.get("file") or policy.allows(str(item["file"])))
                    and (not item.get("old_file") or policy.allows(str(item["old_file"])))
                ]
            filtered = model_payload(request, store, info, payload)
            return _recompute_arch_delta_summary(filtered)
        return payload


class ArchRulesPutBody(BaseModel):
    id: str | None = Field(default=None, min_length=1, max_length=128)
    version: int = Field(default=1, ge=1)
    rule_set_hash: str | None = Field(default=None, min_length=64, max_length=64)
    scope: dict[str, Any] | None = None
    rules: list[dict[str, Any]] = Field(default_factory=list, max_length=200)
    expected_version: int | None = Field(default=None, ge=0)


class ArchRulesCheckBody(BaseModel):
    scope: dict[str, Any] | None = None
    rule_set: dict[str, Any] | list[dict[str, Any]] | None = None
    baseline: dict[str, Any] | str | None = None
    baseline_id: str | None = Field(default=None, min_length=1, max_length=128)
    reduce_debt_only: bool = False


class ArchBaselinePostBody(BaseModel):
    id: str | None = Field(default=None, min_length=1, max_length=128)
    rule_set_hash: str = Field(min_length=64, max_length=64)
    scope_digest: str | None = Field(default=None, min_length=64, max_length=64)
    scope: dict[str, Any] = Field(default_factory=dict)
    violations: list[dict[str, Any]] = Field(default_factory=list, max_length=5000)


def _resolve_arch_app_db(request: Request, project_id: str) -> Path:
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
def _open_arch_prefs(
    request: Request,
    project_id: str,
    *,
    read_only: bool = False,
) -> Iterator[AppPrefsStore | None]:
    app_db_path = _resolve_arch_app_db(request, project_id)
    if read_only and not app_db_path.exists():
        yield None
        return
    conn = open_app_db(app_db_path, read_only=read_only)
    try:
        yield AppPrefsStore(conn)
    finally:
        conn.close()


def _flatten_arch_rule_set_record(rec: dict[str, Any]) -> dict[str, Any]:
    raw_payload = rec.get("payload")
    payload: dict[str, Any] = raw_payload if isinstance(raw_payload, dict) else {}
    out: dict[str, Any] = {
        "id": rec["id"],
        "project_id": rec["project_id"],
        "rule_set_hash": rec["rule_set_hash"],
        "version": rec["version"],
        "rules": list(payload.get("rules") or []),
        "created_at": rec["created_at"],
        "updated_at": rec["updated_at"],
    }
    if isinstance(payload.get("scope"), dict):
        out["scope"] = payload["scope"]
    return out


def _arch_token_allowed(token: object, policy: SourcePolicy, model: ModelGraph) -> bool:
    if not isinstance(token, str) or not token.strip():
        return True
    s = token.strip()
    if s == EXTERNAL_FILE:
        return True
    if s.startswith(("file:", "dir:", "com:", "more:")):
        return model._allows_ref(s)
    if "/" in s or "." in s:
        return policy.allows(s)
    return True


def _filter_arch_violation_http(
    v: dict[str, Any],
    policy: SourcePolicy,
    model: ModelGraph,
) -> dict[str, Any] | None:
    for fkey in ("from_file", "to_file"):
        fval = v.get(fkey)
        if isinstance(fval, str) and fval and fval != EXTERNAL_FILE and not policy.allows(fval):
            return None
    for dkey in ("from_folder", "to_folder"):
        dval = v.get(dkey)
        if isinstance(dval, str) and dval and dval != "." and not policy.allows(dval, directory=True):
            return None
    for rkey in ("from_id", "to_id"):
        rval = v.get(rkey)
        if isinstance(rval, str) and rval and not _arch_token_allowed(rval, policy, model):
            return None
    for item in v.get("evidence_path") or []:
        if not _arch_token_allowed(item, policy, model):
            return None
    raw_edges = v.get("evidence_edges")
    if isinstance(raw_edges, list) and raw_edges:
        kept_edges = [
            e for e in raw_edges
            if isinstance(e, dict)
            and (not e.get("file") or e["file"] == EXTERNAL_FILE or policy.allows(str(e["file"])))
            and _arch_token_allowed(e.get("from"), policy, model)
            and _arch_token_allowed(e.get("to"), policy, model)
        ]
        if not kept_edges:
            return None
        return {**v, "evidence_edges": kept_edges}
    return v


def _filter_arch_violation_list_http(
    items: list[dict[str, Any]],
    policy: SourcePolicy,
    model: ModelGraph,
) -> list[dict[str, Any]]:
    kept: list[dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        filtered = _filter_arch_violation_http(item, policy, model)
        if filtered is not None:
            kept.append(filtered)
    return kept


def _finalize_arch_check_payload(
    raw: dict[str, Any],
    *,
    configured: bool,
    policy: SourcePolicy | None,
    model: ModelGraph | None,
    reduce_debt_only: bool = False,
) -> dict[str, Any]:
    out = dict(raw)
    if policy is not None and model is not None:
        if isinstance(out.get("scope"), dict) and isinstance(out["scope"].get("files"), list):
            out["scope"] = {
                **out["scope"],
                "files": [f for f in out["scope"]["files"] if policy.allows(str(f))],
            }
        out["violations"] = _filter_arch_violation_list_http(
            list(out.get("violations") or []), policy, model
        )
        baseline = out.get("baseline")
        if isinstance(baseline, dict):
            out["baseline"] = {
                **baseline,
                "new": _filter_arch_violation_list_http(list(baseline.get("new") or []), policy, model),
                "existing": _filter_arch_violation_list_http(list(baseline.get("existing") or []), policy, model),
                "resolved": _filter_arch_violation_list_http(list(baseline.get("resolved") or []), policy, model),
            }

    violations = list(out.get("violations") or [])
    regex_errors = list(out.get("regex_errors") or [])
    out["configured"] = configured
    out["total_violations"] = len(violations)
    if not configured:
        out["status"] = "unconfigured"
        out["passed"] = False
    elif regex_errors:
        out["status"] = "regex_error"
        out["passed"] = False
    else:
        out["status"] = "ok"
        if reduce_debt_only and isinstance(out.get("baseline"), dict) and not out["baseline"].get("stale"):
            out["passed"] = len(out["baseline"].get("new") or []) == 0
        else:
            out["passed"] = len(violations) == 0
    if reduce_debt_only:
        out["reduce_debt_only"] = True
    return model.filter(out) if model is not None else out


@router.get("/architecture/rules")
def get_architecture_rules(
    project_id: str,
    request: Request,
    rule_id: Annotated[str | None, Query(max_length=128)] = None,
) -> dict[str, Any] | None:
    try:
        with _open_arch_prefs(request, project_id, read_only=True) as prefs:
            rec = prefs.get_arch_rules(project_id, rule_id) if prefs is not None else None
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc
    if rec is None:
        return None
    flat = _flatten_arch_rule_set_record(rec)
    if for_model(request) and isinstance(flat.get("scope"), dict) and isinstance(flat["scope"].get("files"), list):
        with open_store(request, project_id) as (store, info):
            policy = SourcePolicy(info.path, store.last_exclude())
            flat["scope"] = {
                **flat["scope"],
                "files": [f for f in flat["scope"]["files"] if policy.allows(str(f))],
            }
    return flat


@router.put("/architecture/rules")
def put_architecture_rules(
    project_id: str,
    body: ArchRulesPutBody,
    request: Request,
) -> dict[str, Any]:
    if for_model(request):
        raise protected_source()
    try:
        normalized_rules = [normalize_rule_item(r) for r in body.rules]
        norm_scope = normalize_scope(body.scope) if body.scope is not None else None
        payload_dict: dict[str, Any] = {"rules": normalized_rules}
        if norm_scope is not None:
            payload_dict["scope"] = norm_scope
        regex_errors = validate_arch_rule_set(payload_dict)
        if regex_errors:
            first = regex_errors[0]
            raise ApiError(400, "bad_param", f"Regex không hợp lệ ở {first['rule_id']}.{first['field']}: {first['reason']}")
        rule_hash = compute_rule_set_hash(payload_dict)
        with _open_arch_prefs(request, project_id, read_only=False) as prefs:
            assert prefs is not None
            saved = prefs.save_arch_rules(
                project_id,
                payload_dict,
                rule_id=body.id,
                rule_set_hash=rule_hash,
                expected_version=body.expected_version,
            )
    except ArchRuleConflictError as exc:
        raise ApiError(409, "arch_rule_conflict", str(exc)) from exc
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc
    return _flatten_arch_rule_set_record(saved)


@router.post("/architecture/rules/check")
def check_architecture_rules(
    project_id: str,
    request: Request,
    body: ArchRulesCheckBody | None = None,
) -> dict[str, Any]:
    req = body or ArchRulesCheckBody()
    with open_store(request, project_id) as (store, info):
        model_audience = for_model(request)
        policy = SourcePolicy(info.path, store.last_exclude()) if model_audience else None
        model = ModelGraph(store, info.path, source=policy) if policy is not None else None

        stored_rules: dict[str, Any] | None = None
        resolved_baseline: dict[str, Any] | None = req.baseline if isinstance(req.baseline, dict) else None
        baseline_id = req.baseline_id or (req.baseline if isinstance(req.baseline, str) and req.baseline.strip() else None)
        if req.rule_set is None or resolved_baseline is None:
            try:
                with _open_arch_prefs(request, project_id, read_only=True) as prefs:
                    if prefs is not None:
                        if req.rule_set is None:
                            stored_rules = prefs.get_arch_rules(project_id)
                        if resolved_baseline is None:
                            resolved_baseline = prefs.get_arch_baseline(project_id, baseline_id)
            except (sqlite3.Error, ValueError) as exc:
                raise ApiError(400, "bad_param", str(exc)) from exc

        effective_rules: dict[str, Any] | list[dict[str, Any]] | None = req.rule_set
        if effective_rules is None and stored_rules is not None:
            effective_rules = stored_rules.get("payload") or stored_rules

        want_baseline = resolved_baseline is not None or req.baseline is not None or req.baseline_id is not None
        if effective_rules is None:
            try:
                norm_scope = normalize_scope(req.scope)
            except ValueError as exc:
                raise ApiError(400, "bad_param", str(exc)) from exc
            empty_hash = compute_rule_set_hash({"rules": []})
            s_digest = compute_scope_digest(norm_scope)
            baseline_cmp = (
                compare_with_baseline(
                    current_violations=[],
                    rule_set_hash=empty_hash,
                    scope_digest=s_digest,
                    scope=norm_scope,
                    baseline=resolved_baseline,
                )
                if want_baseline
                else None
            )
            return _finalize_arch_check_payload(
                {
                    "reason": "no_rules_configured",
                    "rule_set_hash": empty_hash,
                    "scope_digest": s_digest,
                    "scope": norm_scope,
                    "violations": [],
                    "baseline": baseline_cmp,
                    "regex_errors": [],
                    "filtered_by_policy": policy is not None,
                },
                configured=False,
                policy=policy,
                model=model,
                reduce_debt_only=req.reduce_debt_only,
            )

        try:
            raw = eval_arch_rules(
                store.conn,
                effective_rules,
                scope=req.scope,
                baseline=resolved_baseline,
                compare_baseline=want_baseline,
                source=policy,
            )
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        return _finalize_arch_check_payload(
            raw,
            configured=True,
            policy=policy,
            model=model,
            reduce_debt_only=req.reduce_debt_only,
        )


@router.get("/architecture/baseline")
def get_architecture_baseline(
    project_id: str,
    request: Request,
    baseline_id: Annotated[str | None, Query(max_length=128)] = None,
    rule_set_hash: Annotated[str | None, Query(min_length=64, max_length=64)] = None,
    scope_digest: Annotated[str | None, Query(min_length=64, max_length=64)] = None,
) -> dict[str, Any] | None:
    try:
        with _open_arch_prefs(request, project_id, read_only=True) as prefs:
            rec = (
                prefs.get_arch_baseline(
                    project_id,
                    baseline_id,
                    rule_set_hash=rule_set_hash,
                    scope_digest=scope_digest,
                )
                if prefs is not None
                else None
            )
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc
    if rec is None:
        return None
    if for_model(request):
        with open_store(request, project_id) as (store, info):
            policy = SourcePolicy(info.path, store.last_exclude())
            model = ModelGraph(store, info.path, source=policy)
            out = dict(rec)
            out["violations"] = _filter_arch_violation_list_http(
                list(rec.get("violations") or []), policy, model
            )
            if isinstance(out.get("scope"), dict) and isinstance(out["scope"].get("files"), list):
                out["scope"] = {
                    **out["scope"],
                    "files": [f for f in out["scope"]["files"] if policy.allows(str(f))],
                }
            return out
    return rec


@router.post("/architecture/baseline")
def post_architecture_baseline(
    project_id: str,
    body: ArchBaselinePostBody,
    request: Request,
) -> dict[str, Any]:
    if for_model(request):
        raise protected_source()
    try:
        norm_scope = normalize_scope(body.scope)
        s_digest = body.scope_digest or compute_scope_digest(norm_scope)
        payload: dict[str, Any] = {
            **({"id": body.id} if body.id else {}),
            "rule_set_hash": body.rule_set_hash,
            "scope_digest": s_digest,
            "scope": norm_scope,
            "violations": body.violations,
        }
        with _open_arch_prefs(request, project_id, read_only=False) as prefs:
            assert prefs is not None
            return prefs.save_arch_baseline(project_id, payload)
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc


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
        if source is not None:
            model = ModelGraph(store, info.path, source=source)
            if not model.allows_node(source_id) or not model.allows_node(target_id):
                raise protected_source()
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
        if source is not None:
            model = ModelGraph(store, info.path, source=source)
            if not model.allows_node(source_id) or not model.allows_node(target_id):
                raise protected_source()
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
