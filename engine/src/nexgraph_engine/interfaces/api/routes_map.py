"""Route bản đồ toàn cảnh, chỉ số vai trò (G022 B07/B11) và vòng phụ thuộc (F12)."""
import json
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, Field

from nexgraph_engine.analysis.arch.builder import UnknownBlock
from nexgraph_engine.analysis.arch.cycles import import_cycles
from nexgraph_engine.analysis.arch.map import build_hyperedge_layer, build_map
from nexgraph_engine.analysis.arch.metrics_m3 import (
    DuplicateEdgePolicy,
    RoleGraphDirection,
    RoleMetricKind,
    RoleProjectionUnit,
    compute_role_metrics,
    simulate_hide_node,
)
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store

router = APIRouter(prefix="/v1/projects/{project_id}")


class SimulateHideBody(BaseModel):
    hidden_node_ids: list[str] = Field(default_factory=list, max_length=200)
    scope: RoleProjectionUnit = "file"
    direction: RoleGraphDirection | None = None
    parent: str | None = None
    duplicate_edge_policy: DuplicateEdgePolicy = "sum_weight"
    relations: list[str] | str | None = None


def map_json(
    conn,
    parent: str | None,
    detail: int,
    *,
    keep_file=None,
    include_hyperedges: bool = False,
) -> dict:
    try:
        return build_map(
            conn,
            parent or None,
            detail,
            keep_file=keep_file,
            include_hyperedges=include_hyperedges,
        )
    except UnknownBlock as exc:
        raise ApiError(404, "unknown_block", f"Không có khối {parent}") from exc


@router.get("/map")
def project_map(
    project_id: str,
    request: Request,
    parent: str | None = None,
    detail: int = Query(400, ge=50, le=1500),
    include_hyperedges: bool = Query(False),
) -> dict:
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        payload = map_json(
            store.conn,
            parent,
            detail,
            keep_file=source.allows if (include_hyperedges and source is not None) else None,
            include_hyperedges=include_hyperedges,
        )
        if include_hyperedges and source is not None:
            payload["hyperedges"] = build_hyperedge_layer(
                store.conn,
                projection="file",
                source=source,
                keep_file=source.allows,
            )
        filtered = model_payload(request, store, info, payload)
        if filtered is not payload:  # tổng số phải khớp các khối còn lại, không đếm cả khối bị ẩn
            nodes = filtered["nodes"]
            filtered["totals"] = {"files": sum(node.get("files", 0) for node in nodes), "nodes": len(nodes)}
        return filtered


@router.get("/map/metrics")
@router.get("/map/role-metrics")
def project_map_role_metrics(
    project_id: str,
    request: Request,
    metric: Annotated[RoleMetricKind, Query()] = "pagerank",
    scope: Annotated[RoleProjectionUnit, Query()] = "file",
    direction: Annotated[RoleGraphDirection | None, Query()] = None,
    parent: str | None = Query(None),
    exclude_hubs: bool = Query(False),
    exclude_hubs_percentile: float | None = Query(None, ge=0.0, le=100.0),
    duplicate_edge_policy: Annotated[DuplicateEdgePolicy, Query()] = "sum_weight",
    relations: str | None = Query(None),
    limit: int | None = Query(None, ge=1, le=2000),
    sample_count: int | None = Query(None, ge=1, le=5000),
    snapshot_label: str | None = Query(None, max_length=128),
) -> dict[str, Any]:
    """Tính chỉ số vai trò (PageRank, HITS, betweenness, articulation, bridge, k-core, onion, disparity)."""
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        if source is not None and parent and not ModelGraph(store, info.path, source=source)._allows_block(parent):
            raise protected_source()
        eff_percentile = 95.0 if (exclude_hubs and exclude_hubs_percentile is None) else exclude_hubs_percentile
        try:
            payload = compute_role_metrics(
                store.conn,
                metric=metric,
                scope=scope,
                parent=parent,
                graph_direction=direction,
                duplicate_edge_policy=duplicate_edge_policy,
                relations=_parse_relations_param(relations),
                source=source,
                exclude_hubs_percentile=eff_percentile,
                limit=limit,
                sample_k=sample_count,
                snapshot_label=snapshot_label,
            )
        except UnknownBlock as exc:
            raise ApiError(404, "unknown_block", f"Không có khối {parent}") from exc
        except (ValueError, json.JSONDecodeError) as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        return model_payload(request, store, info, payload)


@router.post("/map/simulate-hide")
def project_map_simulate_hide(
    project_id: str,
    request: Request,
    body: SimulateHideBody,
) -> dict[str, Any]:
    """Mô phỏng ẩn nút và đo thay đổi thành phần liên thông + cạnh đứt gãy (`G022 B07`)."""
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        if source is not None and body.parent and not ModelGraph(store, info.path, source=source)._allows_block(body.parent):
            raise protected_source()
        if body.direction == "directed":
            raise ApiError(400, "bad_param", "Mô phỏng ẩn nút chỉ xác định trên đồ thị vô hướng")
        rels = _parse_relations_param(body.relations) if isinstance(body.relations, str) else body.relations
        try:
            payload = simulate_hide_node(
                store.conn,
                body.hidden_node_ids,
                scope=body.scope,
                parent=body.parent,
                duplicate_edge_policy=body.duplicate_edge_policy,
                relations=rels,
                source=source,
            )
        except UnknownBlock as exc:
            raise ApiError(404, "unknown_block", f"Không có khối {body.parent}") from exc
        except (ValueError, json.JSONDecodeError) as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        return model_payload(request, store, info, payload)


def _parse_relations_param(raw: str | None) -> list[str] | None:
    if raw is None:
        return None
    text = raw.strip()
    if not text:
        return []
    if text.startswith("["):
        parsed = json.loads(text)
        if not isinstance(parsed, list):
            raise ValueError("relations phải là mảng JSON")
        return [str(x) for x in parsed]
    return [part.strip() for part in text.split(",") if part.strip()]


def _parse_exclude_edges_param(raw: str | None) -> list[Any] | None:
    if raw is None:
        return None
    text = raw.strip()
    if not text:
        return []
    if text.startswith("["):
        parsed = json.loads(text)
        if not isinstance(parsed, list):
            raise ValueError("exclude_edges phải là mảng JSON")
        return parsed
    out: list[Any] = []
    for item in text.split(","):
        piece = item.strip()
        if not piece:
            continue
        if "->" in piece:
            src, dst = piece.split("->", 1)
            out.append([src.strip(), dst.strip()])
        elif "|" in piece:
            src, dst = piece.split("|", 1)
            out.append([src.strip(), dst.strip()])
        else:
            out.append(piece)
    return out


@router.get("/cycles")
def project_cycles(
    project_id: str,
    request: Request,
    limit: int = Query(20, ge=1, le=100),
    scope: Literal["file", "module", "symbol"] = Query("file"),
    relations: str | None = Query(None),
    exclude_edges: str | None = Query(None),
    include_details: bool = Query(False),
    partial_scan: bool | None = Query(None),
) -> dict:
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        has_ext = (
            include_details
            or scope != "file"
            or relations is not None
            or exclude_edges is not None
            or partial_scan is not None
        )
        try:
            payload = import_cycles(
                store.conn,
                limit,
                scope=scope,
                relations=_parse_relations_param(relations),
                exclude_edges=_parse_exclude_edges_param(exclude_edges),
                source=source if has_ext else None,
                root=info.path,
                partial_scan=partial_scan,
                include_details=include_details,
            )
        except (ValueError, json.JSONDecodeError) as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        if not for_model(request):
            return payload
        # Danh sách tệp trần nên `ModelGraph.filter` không lọc được: bỏ cả chu trình có tệp bị loại.
        filtered = ModelGraph(store, info.path, source=source).filter_cycles(payload)
        return model_payload(request, store, info, filtered) if has_ext else filtered
