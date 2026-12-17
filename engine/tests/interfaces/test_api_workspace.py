"""Kiểm thử API workspace (`routes_workspace.py`): tab-prefs, report/pinned, for_model và di trú app.db v5 → v6."""
from __future__ import annotations

import sqlite3
import uuid

import pytest
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.testclient import TestClient

from nexgraph_engine.analysis.query.model_view import MODEL_AUDIENCE_HEADER
from nexgraph_engine.interfaces.api import routes_projects, routes_workspace
from nexgraph_engine.interfaces.api.errors import ApiError, error_response
from nexgraph_engine.interfaces.api.services import Services


def _build_test_app(*, services: Services | None = None, app_db=None) -> FastAPI:
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    if services is not None:
        app.state.services = services
    if app_db is not None:
        app.state.app_db = app_db

    @app.exception_handler(ApiError)
    async def _api_error(_: Request, exc: ApiError):
        return error_response(exc.status, exc.code, exc.message)

    @app.exception_handler(RequestValidationError)
    async def _validation(_: Request, exc: RequestValidationError):
        first = exc.errors()[0] if exc.errors() else {}
        where = ".".join(str(p) for p in first.get("loc", ())[1:]) or "request"
        return error_response(400, "bad_param", f"Tham số không hợp lệ ({where}): {first.get('msg', '')}")

    if services is not None:
        app.include_router(routes_projects.router)
    app.include_router(routes_workspace.router)
    return app


@pytest.fixture
def ws_api(tmp_path):
    services = Services(tmp_path / "appdata")
    app = _build_test_app(services=services)
    client = TestClient(app)
    root = tmp_path / "demo_repo"
    root.mkdir()
    opened = client.post("/v1/projects", json={"path": str(root)})
    assert opened.status_code == 200, opened.text
    yield client, app, opened.json()["project_id"], root
    services.shutdown()


def test_tab_prefs_and_pinned_reports_full_crud(ws_api, tmp_path):
    client, app, pid, root = ws_api

    # 1. Ban đầu rỗng (cả project lẫn __default__)
    assert client.get(f"/v1/projects/{pid}/workspace/tab-prefs").json() == {"items": []}
    assert client.get("/v1/projects/__default__/workspace/tab-prefs").json() == {"items": []}
    assert client.get(f"/v1/projects/{pid}/report/pinned").json() == {"items": []}

    # 2. Lưu & đọc tab prefs
    items = [
        {"id": "overview", "pinned": True, "hidden": False, "order": 0},
        {"id": "api", "pinned": False, "hidden": True, "order": 1},
    ]
    put_res = client.put(f"/v1/projects/{pid}/workspace/tab-prefs", json={"items": items})
    assert put_res.status_code == 200, put_res.text
    assert put_res.json() == {"items": items}
    assert client.get(f"/v1/projects/{pid}/workspace/tab-prefs").json() == {"items": items}

    # Lưu cho __default__ không đè project
    default_items = [{"id": "arch", "pinned": True, "hidden": False, "order": 0}]
    assert client.put("/v1/projects/__default__/workspace/tab-prefs", json={"items": default_items}).status_code == 200
    assert client.get("/v1/projects/__default__/workspace/tab-prefs").json() == {"items": default_items}
    assert client.get(f"/v1/projects/{pid}/workspace/tab-prefs").json() == {"items": items}

    # 3. Ghim báo cáo & phân tách theo dự án
    other_root = tmp_path / "other_repo"
    other_root.mkdir()
    other_pid = client.post("/v1/projects", json={"path": str(other_root)}).json()["project_id"]

    pin_res = client.post(
        f"/v1/projects/{pid}/report/pinned",
        json={"view_id": "api", "title": "Danh sách API", "kind": "table", "data": {"total": 8}},
    )
    assert pin_res.status_code == 200, pin_res.text
    pin = pin_res.json()
    assert pin["project_id"] == pid
    assert pin["view_id"] == "api"
    assert pin["title"] == "Danh sách API"
    assert pin["kind"] == "table"
    assert pin["data"] == {"total": 8}
    assert isinstance(pin["id"], int) and isinstance(pin["created_at"], int)

    assert client.get(f"/v1/projects/{pid}/report/pinned").json() == {"items": [pin]}
    assert client.get(f"/v1/projects/{other_pid}/report/pinned").json() == {"items": []}

    # Không xoá được ghim thuộc dự án khác
    wrong_del = client.delete(f"/v1/projects/{other_pid}/report/pinned/{pin['id']}")
    assert wrong_del.status_code == 404 and wrong_del.json()["error"]["code"] == "unknown_pin"

    # Sống sót qua remove + reopen
    assert app.state.services.registry.remove(pid) is True
    assert client.post("/v1/projects", json={"path": str(root)}).json()["project_id"] == pid
    assert client.get(f"/v1/projects/{pid}/report/pinned").json() == {"items": [pin]}

    # Xoá thành công & xoá lại trả 404
    del_res = client.delete(f"/v1/projects/{pid}/report/pinned/{pin['id']}")
    assert del_res.status_code == 200 and del_res.json() == {"deleted": True, "id": pin["id"]}
    assert client.get(f"/v1/projects/{pid}/report/pinned").json() == {"items": []}
    assert client.delete(f"/v1/projects/{pid}/report/pinned/{pin['id']}").status_code == 404


def test_for_model_rejected_on_all_workspace_endpoints(ws_api):
    client, _, pid, _ = ws_api
    headers = {MODEL_AUDIENCE_HEADER: "model"}

    cases = [
        ("GET", f"/v1/projects/{pid}/workspace/tab-prefs", None),
        ("PUT", f"/v1/projects/{pid}/workspace/tab-prefs", {"items": []}),
        ("GET", f"/v1/projects/{pid}/report/pinned", None),
        (
            "POST",
            f"/v1/projects/{pid}/report/pinned",
            {"view_id": "overview", "title": "Summary", "kind": "summary", "data": {}},
        ),
        ("DELETE", f"/v1/projects/{pid}/report/pinned/1", None),
    ]
    for method, url, payload in cases:
        res = client.request(method, url, headers=headers, json=payload)
        assert res.status_code == 403, f"{method} {url}: {res.text}"
        assert res.json()["error"]["code"] == "protected_source"


def test_validation_and_unknown_project_errors(ws_api):
    client, _, pid, _ = ws_api
    unknown = str(uuid.uuid4())
    assert client.get(f"/v1/projects/{unknown}/workspace/tab-prefs").status_code == 404
    assert client.get(f"/v1/projects/{unknown}/report/pinned").status_code == 404
    assert client.get("/v1/projects/__default__/report/pinned").status_code == 404

    # Payload sai
    assert (
        client.put(
            f"/v1/projects/{pid}/workspace/tab-prefs",
            json={"items": [{"id": "arch", "pinned": "yes", "hidden": False, "order": 0}]},
        ).status_code
        == 400
    )
    assert (
        client.put(
            f"/v1/projects/{pid}/workspace/tab-prefs",
            json={
                "items": [
                    {"id": "arch", "pinned": True, "hidden": False, "order": 0},
                    {"id": "arch", "pinned": False, "hidden": True, "order": 1},
                ]
            },
        ).status_code
        == 400
    )
    assert (
        client.post(
            f"/v1/projects/{pid}/report/pinned",
            json={"view_id": "api", "title": "   ", "kind": "table", "data": {}},
        ).status_code
        == 400
    )
    assert (
        client.post(
            f"/v1/projects/{pid}/report/pinned",
            json={"view_id": "api", "title": "Valid", "kind": "bad_kind", "data": {}},
        ).status_code
        == 400
    )

    # Giới hạn 512 KiB cho payload `data` khi ghim báo cáo
    oversized = client.post(
        f"/v1/projects/{pid}/report/pinned",
        json={"view_id": "api", "title": "Too big", "kind": "table", "data": {"blob": "x" * 524_288}},
    )
    assert oversized.status_code == 400 and oversized.json()["error"]["code"] == "bad_param"
    assert client.get(f"/v1/projects/{pid}/report/pinned").json() == {"items": []}

    # Vừa khít dưới ngưỡng 512 KiB phải được chấp nhận
    max_ok = client.post(
        f"/v1/projects/{pid}/report/pinned",
        json={"view_id": "api", "title": "At limit", "kind": "table", "data": {"b": "x" * (524_288 - 10)}},
    )
    assert max_ok.status_code == 200, max_ok.text


def test_standalone_app_db_and_v5_migration_via_workspace_routes(tmp_path):
    db_path = tmp_path / "app.db"
    pid = str(uuid.uuid4())
    c5 = sqlite3.connect(db_path)
    c5.executescript(
        """
        PRAGMA foreign_keys = ON;
        PRAGMA user_version = 5;
        CREATE TABLE du_an_da_mo (
            ma_du_an TEXT NOT NULL PRIMARY KEY CHECK (length(ma_du_an) = 36),
            duong_dan_tuyet_doi TEXT NOT NULL UNIQUE,
            ten TEXT NOT NULL,
            noi_luu TEXT NOT NULL,
            mo_lan_cuoi INTEGER NOT NULL,
            da_go INTEGER NOT NULL DEFAULT 0 CHECK (da_go IN (0, 1))
        );
        CREATE TABLE ai_theo_du_an (
            ma_du_an TEXT NOT NULL PRIMARY KEY REFERENCES du_an_da_mo (ma_du_an) ON DELETE CASCADE,
            bat INTEGER NOT NULL DEFAULT 0 CHECK (bat IN (0, 1)),
            kieu_ket_noi TEXT,
            ten_model TEXT
        );
        CREATE TABLE chu_thich_db (
            ma_du_an TEXT NOT NULL CHECK (length(ma_du_an) = 36),
            loai TEXT NOT NULL,
            khoa TEXT NOT NULL,
            gia_tri TEXT NOT NULL,
            cap_nhat_luc INTEGER NOT NULL,
            PRIMARY KEY (ma_du_an, loai, khoa)
        );
        """
    )
    c5.commit()
    c5.close()

    app = _build_test_app(app_db=db_path)
    client = TestClient(app)

    # GET trước khi nâng cấp không lỗi
    assert client.get(f"/v1/projects/{pid}/workspace/tab-prefs").json() == {"items": []}
    assert client.get(f"/v1/projects/{pid}/report/pinned").json() == {"items": []}

    # PUT/POST tự nâng cấp v5 → v6 và lưu được dữ liệu
    res = client.put(
        f"/v1/projects/{pid}/workspace/tab-prefs",
        json={"items": [{"id": "overview", "pinned": True, "hidden": False, "order": 0}]},
    )
    assert res.status_code == 200
    pin = client.post(
        f"/v1/projects/{pid}/report/pinned",
        json={"view_id": "overview", "title": "Tổng quan", "kind": "metrics", "data": {"files": 5}},
    )
    assert pin.status_code == 200
    assert client.get(f"/v1/projects/{pid}/report/pinned").json()["items"][0]["title"] == "Tổng quan"
