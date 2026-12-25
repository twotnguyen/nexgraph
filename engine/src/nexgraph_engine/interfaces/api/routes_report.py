from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query, Request

from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, open_store
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.analysis.report.build import report_json
from nexgraph_engine.analysis.report.dead_code import detect_dead_code
from nexgraph_engine.analysis.report.health import compute_health
from nexgraph_engine.analysis.report.i18n import check_lang
from nexgraph_engine.indexing.sources import sources_root

router = APIRouter(prefix="/v1/projects/{project_id}")


def _filter_health_for_model(model: ModelGraph, source: SourcePolicy, payload: dict[str, Any]) -> dict[str, Any]:
    filtered_patterns = []
    for item in payload.get("anti_patterns") or []:
        f = item.get("file")
        if f and not source.allows(f):
            continue
        files = item.get("files")
        if files and not all(source.allows(p) for p in files):
            continue
        filtered_patterns.append(item)
    return model.filter({**payload, "anti_patterns": filtered_patterns})


def _last_run_phases(request: Request, project_id: str) -> dict[str, Any]:
    services = getattr(request.app.state, "services", None)
    if services is None:
        return {}
    refresh = getattr(services, "refresh", None)
    if refresh is not None and hasattr(refresh, "last_run_phases"):
        phases = refresh.last_run_phases(project_id)
        if phases:
            return phases
    jobs = getattr(services, "jobs", None)
    if jobs is not None and hasattr(jobs, "last_run_phases"):
        return jobs.last_run_phases(project_id)
    return {}


@router.get("/report")
def report(project_id: str, request: Request, lang: str = Query("en")) -> dict:
    """`lang=vi|en` đổi ngôn ngữ câu hỏi/lý do do engine sinh; mặc định `en` như trước E4."""
    try:
        report_lang = check_lang(lang, "en")
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        storage_dir = info.graph_db.parent if info.storage == "app_dir" else None
        payload = report_json(store, info.path, source,
                              sources_dir=sources_root(request.app.state.services.data_dir, project_id),
                              lang=report_lang, out_dir=storage_dir)
        health = compute_health(store.conn, root=info.path, source=source)
        phases = _last_run_phases(request, project_id)
        if source is None:
            return {**payload, "health": health, "last_run_phases": phases}
        model = ModelGraph(store, info.path, source=source)
        filtered = model.filter(model.filter_cycles(payload))
        filtered["health"] = _filter_health_for_model(model, source, health)
        filtered["last_run_phases"] = phases
        return filtered


@router.get("/report/health")
def report_health(project_id: str, request: Request) -> dict:
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        payload = compute_health(store.conn, root=info.path, source=source)
        if source is None:
            return payload
        model = ModelGraph(store, info.path, source=source)
        return _filter_health_for_model(model, source, payload)


@router.get("/report/dead-code")
def report_dead_code(
    project_id: str,
    request: Request,
    limit: Annotated[int, Query(ge=1, le=500)] = 200,
    mode: Literal["summary", "full"] = Query("full"),
    include_exempted: bool = Query(True),
    include_clones: bool = Query(True),
) -> dict:
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        payload = detect_dead_code(
            store.conn,
            limit=limit,
            root=info.path,
            source=source,
            mode=mode,
            include_exempted=include_exempted,
            include_clones=include_clones,
        )
        if source is None:
            return payload
        filtered = ModelGraph(store, info.path, source=source).filter(payload)
        filtered["items"] = list(filtered.get("items") or [])
        filtered["candidates"] = list(filtered.get("candidates") or filtered["items"])
        if len(filtered["items"]) != len(payload.get("items") or []):
            filtered["total"] = len(filtered["items"])
        return filtered
