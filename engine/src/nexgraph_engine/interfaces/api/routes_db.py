"""API HTTP cho Database Schema (ERD), DB↔Code usage/cascade impact, chẩn đoán và xuất offline."""
from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Request
from pydantic import BaseModel

from nexgraph_engine.analysis.db.access_flows import get_access_flow, list_access_flows
from nexgraph_engine.analysis.db.conceptual import build_conceptual_model
from nexgraph_engine.analysis.db.crud_matrix import CrudGroup, get_crud_matrix
from nexgraph_engine.analysis.db.dependency import build_dependency_order
from nexgraph_engine.analysis.db.dfd import build_dfd
from nexgraph_engine.analysis.db.dictionary import build_data_dictionary
from nexgraph_engine.analysis.db.service import (
    ProtectedTableError,
    get_db_diagnostics,
    get_db_schema,
    get_table_usage,
)
from nexgraph_engine.analysis.export.db_crud_csv import export_crud_csv
from nexgraph_engine.analysis.export.db_flow_mermaid import export_flow_mermaid, render_dfd_mermaid, render_sequence_mermaid
from nexgraph_engine.analysis.export.db_html import DbExportFormat, DbExportTheme, export_db_schema
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_export import _writable_dir
from nexgraph_engine.interfaces.api.routes_graph import for_model, open_store

router = APIRouter(prefix="/v1/projects/{project_id}/database")


class DbExportBody(BaseModel):
    format: DbExportFormat = "html"
    theme: DbExportTheme = "light"
    out_dir: str | None = None
    lang: Literal["vi", "en"] = "vi"
    group: CrudGroup = "file"
    # Chỉ dùng cho `mermaid-seq`: luồng cần xuất và có bỏ giới hạn 5 lifeline / 12 thông điệp hay không.
    flow_id: int | None = None
    full: bool = False


@router.get("/schema")
def database_schema(project_id: str, request: Request) -> dict:
    with open_store(request, project_id) as (store, info):
        keep = SourcePolicy(info.path, store.last_exclude()).allows if for_model(request) else None
        return get_db_schema(store, info.path, keep_file=keep)


@router.get("/conceptual")
def database_conceptual(project_id: str, request: Request) -> dict:
    """ERD khái niệm: thực thể, quan hệ kèm bản số, bảng trung gian gộp thành N-N (suy ra, có cờ `inferred`)."""
    with open_store(request, project_id) as (store, info):
        keep = SourcePolicy(info.path, store.last_exclude()).allows if for_model(request) else None
        return build_conceptual_model(get_db_schema(store, info.path, keep_file=keep))


@router.get("/dictionary")
def database_dictionary(project_id: str, request: Request) -> dict:
    """Từ điển dữ liệu: mỗi bảng với cột, kiểu, NULL, khoá, mặc định, tham chiếu xuôi/ngược và chỉ mục."""
    with open_store(request, project_id) as (store, info):
        keep = SourcePolicy(info.path, store.last_exclude()).allows if for_model(request) else None
        return build_data_dictionary(get_db_schema(store, info.path, keep_file=keep))


@router.get("/dependency-order")
def database_dependency_order(project_id: str, request: Request) -> dict:
    """Phụ thuộc và thứ tự: hạng topo, thứ tự tạo/xoá bảng, vòng khoá ngoại, fan-in/fan-out."""
    with open_store(request, project_id) as (store, info):
        keep = SourcePolicy(info.path, store.last_exclude()).allows if for_model(request) else None
        return build_dependency_order(get_db_schema(store, info.path, keep_file=keep))


@router.get("/crud-matrix")
def database_crud_matrix(project_id: str, request: Request, group: CrudGroup = "file") -> dict:
    """Ma trận CRUD: hàm/lớp/tệp truy cập bảng nào, với C/R/U/D và dòng bằng chứng (suy ra từ mã, có độ tin cậy)."""
    with open_store(request, project_id) as (store, info):
        keep = SourcePolicy(info.path, store.last_exclude()).allows if for_model(request) else None
        return get_crud_matrix(store, info.path, keep_file=keep, group=group)


@router.get("/access-flows")
def database_access_flows(project_id: str, request: Request) -> dict:
    """Luồng truy cập dữ liệu: các luồng (điểm vào → hàm → bảng) chạm ít nhất một bảng, theo độ quan trọng."""
    with open_store(request, project_id) as (store, info):
        keep = SourcePolicy(info.path, store.last_exclude()).allows if for_model(request) else None
        return list_access_flows(store, info.path, keep_file=keep)


@router.get("/access-flows/{flow_id}")
def database_access_flow(project_id: str, flow_id: int, request: Request, full: bool = False) -> dict:
    """Sơ đồ tuần tự của một luồng chạm bảng (lifeline + thông điệp); `full` bỏ giới hạn 5 lifeline / 12 thông điệp."""
    with open_store(request, project_id) as (store, info):
        keep = SourcePolicy(info.path, store.last_exclude()).allows if for_model(request) else None
        detail = get_access_flow(store, info.path, flow_id, keep_file=keep, full=full)
        if detail is None:
            raise ApiError(404, "unknown_flow", f"Không có luồng chạm bảng {flow_id}")
        return detail


@router.get("/dfd")
def database_dfd(project_id: str, request: Request) -> dict:
    """Sơ đồ luồng dữ liệu (DFD): tác nhân ngoài → tiến trình (khối kiến trúc) → kho dữ liệu, suy ra từ các luồng chạm bảng."""
    with open_store(request, project_id) as (store, info):
        keep = SourcePolicy(info.path, store.last_exclude()).allows if for_model(request) else None
        return build_dfd(store, info.path, keep_file=keep)


@router.get("/table/{table_id:path}/usage")
def database_table_usage(project_id: str, table_id: str, request: Request) -> dict:
    with open_store(request, project_id) as (store, info):
        keep = SourcePolicy(info.path, store.last_exclude()).allows if for_model(request) else None
        try:
            usage = get_table_usage(store, info.path, table_id, keep_file=keep)
        except ProtectedTableError as exc:
            raise protected_source() from exc
        if usage is None:
            raise ApiError(404, "unknown_table", f"Không tìm thấy bảng cơ sở dữ liệu {table_id}")
        return usage


@router.get("/diagnostics")
def database_diagnostics(project_id: str, request: Request) -> list[dict]:
    with open_store(request, project_id) as (store, info):
        keep = SourcePolicy(info.path, store.last_exclude()).allows if for_model(request) else None
        return get_db_diagnostics(store, info.path, keep_file=keep)


@router.post("/export-html")
def database_export_html(project_id: str, request: Request, body: DbExportBody) -> dict:
    out_dir = _writable_dir(body.out_dir) if body.out_dir is not None else None
    with open_store(request, project_id) as (store, info):
        keep = SourcePolicy(info.path, store.last_exclude()).allows if for_model(request) else None
        if body.format == "csv":
            matrix = get_crud_matrix(store, info.path, keep_file=keep, group=body.group)
            try:
                return export_crud_csv(matrix, info.name, out_dir=out_dir, lang=body.lang)
            except Exception as exc:
                raise ApiError(500, "export_failed", f"Xuất ma trận CRUD (csv) thất bại: {type(exc).__name__}: {exc}") from exc
        if body.format in ("mermaid-seq", "mermaid-dfd"):
            if body.format == "mermaid-seq":
                if body.flow_id is None:
                    raise ApiError(400, "bad_param", "Thiếu flow_id: mermaid-seq xuất một luồng cụ thể")
                detail = get_access_flow(store, info.path, body.flow_id, keep_file=keep, full=body.full)
                if detail is None:
                    raise ApiError(404, "unknown_flow", f"Không có luồng chạm bảng {body.flow_id}")
                content, tables = render_sequence_mermaid(detail, lang=body.lang), int(detail["stats"]["tables"])
            else:
                dfd = build_dfd(store, info.path, keep_file=keep)
                content, tables = render_dfd_mermaid(dfd, lang=body.lang), int(dfd["stats"]["stores"])
            try:
                return export_flow_mermaid(content, info.name, kind=body.format, tables=tables, flow_id=body.flow_id, out_dir=out_dir)
            except Exception as exc:
                raise ApiError(500, "export_failed", f"Xuất {body.format} thất bại: {type(exc).__name__}: {exc}") from exc
        schema = get_db_schema(store, info.path, keep_file=keep)
        try:
            return export_db_schema(schema, info.name, fmt=body.format, theme=body.theme, out_dir=out_dir, lang=body.lang)
        except Exception as exc:
            raise ApiError(500, "export_failed", f"Xuất sơ đồ DB ({body.format}) thất bại: {type(exc).__name__}: {exc}") from exc
