"""Route bản đồ toàn cảnh và vòng phụ thuộc (F12)."""
import json
from typing import Any, Literal

from fastapi import APIRouter, Query, Request

from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store
from nexgraph_engine.analysis.arch.builder import UnknownBlock
from nexgraph_engine.analysis.arch.cycles import import_cycles
from nexgraph_engine.analysis.arch.map import build_map
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.source_policy import SourcePolicy

router = APIRouter(prefix="/v1/projects/{project_id}")


def map_json(conn, parent: str | None, detail: int) -> dict:
    try:
        return build_map(conn, parent or None, detail)
    except UnknownBlock as exc:
        raise ApiError(404, "unknown_block", f"Không có khối {parent}") from exc


@router.get("/map")
def project_map(project_id: str, request: Request, parent: str | None = None,
                detail: int = Query(400, ge=50, le=1500)) -> dict:
    with open_store(request, project_id) as (store, info):
        payload = map_json(store.conn, parent, detail)
        filtered = model_payload(request, store, info, payload)
        if filtered is not payload:  # tổng số phải khớp các khối còn lại, không đếm cả khối bị ẩn
            nodes = filtered["nodes"]
            filtered["totals"] = {"files": sum(node.get("files", 0) for node in nodes), "nodes": len(nodes)}
        return filtered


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
