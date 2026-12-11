from fastapi import APIRouter, Query, Request

from nexgraph_engine.analysis.arch.pattern import detect_arch_pattern
from nexgraph_engine.analysis.query.contracts import architecture_json, evidence_json
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store

router = APIRouter(prefix="/v1/projects/{project_id}")


@router.get("/architecture")
def architecture(project_id: str, request: Request, parent: str | None = None) -> dict:
    with open_store(request, project_id) as (store, info):
        return model_payload(request, store, info, architecture_json(store.conn, parent))


@router.get("/architecture/evidence")
def architecture_evidence(project_id: str, request: Request, from_: str = Query(..., alias="from"),
                          to: str = Query(...), limit: int = Query(50, ge=1, le=200)) -> list[dict]:
    with open_store(request, project_id) as (store, info):
        return model_payload(request, store, info, evidence_json(store.conn, from_, to, limit))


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
