"""API HTTP cho AI Upgrade Advisor: thu thập tín hiệu đồ thị, Health Score và Baseline Suggestions."""
from __future__ import annotations

from fastapi import APIRouter, Query, Request

from nexgraph_engine.analysis.advisor.signals import (
    InvalidScopeError,
    UnknownScopeError,
    collect_advisor_signals,
    parse_scope,
)
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store

router = APIRouter(prefix="/v1/projects/{project_id}")


def _check_model_scope(conn, parsed_scope, source: SourcePolicy) -> None:
    if parsed_scope.kind == "dir" and parsed_scope.dir_prefix:
        prefix = parsed_scope.dir_prefix
        if not source.allows(prefix, directory=True):
            raise protected_source()
        prefix_slash = f"{prefix}/"
        dir_files = [
            str(r[0])
            for r in conn.execute("SELECT duong_dan_tuong_doi FROM tep").fetchall()
            if str(r[0]) != EXTERNAL_FILE and (str(r[0]) == prefix or str(r[0]).startswith(prefix_slash))
        ]
        if dir_files and not any(source.allows(f) for f in dir_files):
            raise protected_source()
        return
    if parsed_scope.kind == "community" and parsed_scope.community_id is not None:
        rows = conn.execute(
            "SELECT DISTINCT t.duong_dan_tuong_doi FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE n.ma_khoi = ?",
            (parsed_scope.community_id,),
        ).fetchall()
        if any(str(r[0]) != EXTERNAL_FILE and not source.allows(str(r[0])) for r in rows):
            raise protected_source()


@router.get("/advisor/signals")
def advisor_signals(
    project_id: str,
    request: Request,
    scope: str = Query("all"),
    lang: str = Query("vi"),
) -> dict:
    if lang not in ("vi", "en"):
        raise ApiError(400, "bad_param", f"Ngôn ngữ không hỗ trợ: {lang}")
    with open_store(request, project_id) as (store, info):
        try:
            parsed = parse_scope(store.conn, scope)
        except InvalidScopeError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        except UnknownScopeError as exc:
            raise ApiError(404, "unknown_scope", f"Không tìm thấy phạm vi {scope}") from exc

        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        if source is not None:
            _check_model_scope(store.conn, parsed, source)

        payload = collect_advisor_signals(
            store,
            info.path,
            project_id=project_id,
            scope=parsed.raw,
            lang=lang,
            keep_file=source.allows if source is not None else None,
        )
        return model_payload(request, store, info, payload)
