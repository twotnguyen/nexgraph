from typing import Annotated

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
        if source is None:
            return payload
        model = ModelGraph(store, info.path, source=source)
        return model.filter(model.filter_cycles(payload))


@router.get("/report/health")
def report_health(project_id: str, request: Request) -> dict:
    with open_store(request, project_id) as (store, info):
        payload = compute_health(store.conn)
        if not for_model(request):
            return payload
        source = SourcePolicy(info.path, store.last_exclude())
        model = ModelGraph(store, info.path, source=source)
        filtered_patterns = []
        for item in payload["anti_patterns"]:
            f = item.get("file")
            if f and not source.allows(f):
                continue
            files = item.get("files")
            if files and not all(source.allows(p) for p in files):
                continue
            filtered_patterns.append(item)
        return model.filter({**payload, "anti_patterns": filtered_patterns})


@router.get("/report/dead-code")
def report_dead_code(
    project_id: str,
    request: Request,
    limit: Annotated[int, Query(ge=1, le=500)] = 200,
) -> dict:
    with open_store(request, project_id) as (store, info):
        payload = detect_dead_code(store.conn, limit=limit)
        if not for_model(request):
            return payload
        source = SourcePolicy(info.path, store.last_exclude())
        items = [it for it in payload["items"] if source.allows(it["file"])]
        return {**payload, "items": items, "total": len(items)}
