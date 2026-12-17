"""Kiểm thử API HTTP cho các route M3 (`/screens`, `/screens/components`, `/screens/state`, `/screens/journeys`)."""
from __future__ import annotations

import json
import time
from pathlib import Path

import pytest
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.testclient import TestClient

from nexgraph_engine.analysis.query.model_view import MODEL_AUDIENCE_HEADER
from nexgraph_engine.interfaces.api import routes_projects, routes_screens
from nexgraph_engine.interfaces.api.errors import ApiError, error_response
from nexgraph_engine.interfaces.api.services import Services

_M3_ENDPOINTS = ("/screens", "/screens/components", "/screens/state", "/screens/journeys")


def _write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def _build_test_app(services: Services) -> FastAPI:
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    app.state.services = services

    @app.exception_handler(ApiError)
    async def _api_error(_: Request, exc: ApiError):
        return error_response(exc.status, exc.code, exc.message)

    @app.exception_handler(RequestValidationError)
    async def _validation(_: Request, exc: RequestValidationError):
        first = exc.errors()[0] if exc.errors() else {}
        where = ".".join(str(p) for p in first.get("loc", ())[1:]) or "request"
        return error_response(400, "bad_param", f"Tham số không hợp lệ ({where}): {first.get('msg', '')}")

    app.include_router(routes_projects.router)
    app.include_router(routes_screens.router)
    return app


class _M3Api:
    def __init__(self, client: TestClient) -> None:
        self.client = client

    def open_and_index(self, root: Path) -> str:
        opened = self.client.post("/v1/projects", json={"path": str(root)})
        assert opened.status_code == 200, opened.text
        pid = str(opened.json()["project_id"])
        started = self.client.post(f"/v1/projects/{pid}/index")
        assert started.status_code == 202, started.text
        job_id = started.json()["job_id"]
        deadline = time.time() + 30
        while time.time() < deadline:
            job = self.client.get(f"/v1/jobs/{job_id}").json()
            if job["state"] in ("done", "error", "cancelled"):
                assert job["state"] == "done", job
                return pid
            time.sleep(0.02)
        raise AssertionError("index job timed out")


@pytest.fixture
def m3_api(tmp_path: Path):
    services = Services(tmp_path / "appdata")
    app = _build_test_app(services)
    client = TestClient(app)
    yield _M3Api(client)
    services.shutdown()


def _create_ui_fullstack_repo(root: Path) -> None:
    _write(root, "db/schema.sql", "CREATE TABLE public.products (id uuid PRIMARY KEY, title text);\n")
    _write(
        root,
        "server/products.repo.ts",
        "export class ProductsRepo { list() { return prisma.products.findMany(); } }\n",
    )
    _write(
        root,
        "server/products.controller.ts",
        (
            "import { ProductsRepo } from './products.repo';\n"
            "@Controller('api/products')\n"
            "export class ProductsController {\n"
            "  constructor(private readonly repo: ProductsRepo) {}\n"
            "  @Get()\n"
            "  listProducts() { return this.repo.list(); }\n"
            "}\n"
        ),
    )
    _write(
        root,
        "src/store/catalogSlice.ts",
        (
            "import { createSlice } from '@reduxjs/toolkit';\n"
            "export const catalogSlice = createSlice({\n"
            "  name: 'catalog',\n"
            "  initialState: { items: [] },\n"
            "  reducers: { setItems: (state, action) => { state.items = action.payload; } },\n"
            "});\n"
        ),
    )
    _write(
        root,
        "src/components/ProductCard.tsx",
        (
            "export function ProductCard({ title, price }: { title: string; price: number }) {\n"
            "  return <article>{title}: {price}</article>;\n"
            "}\n"
        ),
    )
    _write(
        root,
        "src/screens/CatalogScreen.tsx",
        (
            "import React from 'react';\n"
            "import { useSelector, useDispatch } from 'react-redux';\n"
            "import { ProductCard } from '../components/ProductCard';\n"
            "export function CatalogScreen() {\n"
            "  const dispatch = useDispatch();\n"
            "  const items = useSelector((s: any) => s.catalog.items);\n"
            "  function refresh() {\n"
            "    fetch('/api/products');\n"
            "    dispatch(setItems([]));\n"
            "  }\n"
            "  return <main onClick={refresh}><ProductCard title='Item' price={10} /></main>;\n"
            "}\n"
        ),
    )
    _write(
        root,
        "src/App.tsx",
        (
            "import { Routes, Route } from 'react-router-dom';\n"
            "import { CatalogScreen } from './screens/CatalogScreen';\n"
            "export function App() {\n"
            "  return <Routes><Route path='/catalog/:category' element={<CatalogScreen />} /></Routes>;\n"
            "}\n"
        ),
    )


def test_m3_endpoints_and_lang_validation(m3_api: _M3Api, tmp_path: Path) -> None:
    root = tmp_path / "ui_fullstack"
    _create_ui_fullstack_repo(root)
    pid = m3_api.open_and_index(root)

    # 1. GET /screens
    r_scr = m3_api.client.get(f"/v1/projects/{pid}/screens")
    assert r_scr.status_code == 200, r_scr.text
    scr = r_scr.json()
    assert scr["stats"]["total_screens"] >= 1
    cat = next(s for s in scr["screens"] if s["name"] == "CatalogScreen")
    assert cat["route_path"] == "/catalog/:category"
    assert cat["params"] == ["category"]
    assert any(a["path"] == "/api/products" for a in cat["apis_called"])

    # 2. GET /screens/components
    r_cmp = m3_api.client.get(f"/v1/projects/{pid}/screens/components")
    assert r_cmp.status_code == 200, r_cmp.text
    cmp_data = r_cmp.json()
    assert cmp_data["stats"]["total_components"] >= 2
    assert cmp_data["stats"]["max_depth"] >= 2
    by_name = {it["name"]: it for it in cmp_data["flat_items"]}
    assert set(by_name["ProductCard"]["props"]) >= {"title", "price"}

    # 3. GET /screens/state
    r_st = m3_api.client.get(f"/v1/projects/{pid}/screens/state")
    assert r_st.status_code == 200, r_st.text
    st_data = r_st.json()
    assert st_data["stats"]["total_stores"] >= 1
    assert st_data["stats"]["total_event_flows"] >= 1

    # 4. GET /screens/journeys (vi & en)
    r_j_vi = m3_api.client.get(f"/v1/projects/{pid}/screens/journeys")
    r_j_en = m3_api.client.get(f"/v1/projects/{pid}/screens/journeys", params={"lang": "en"})
    assert r_j_vi.status_code == 200 and r_j_en.status_code == 200
    j_vi = r_j_vi.json()
    j_en = r_j_en.json()
    assert j_vi["stats"]["total_journeys"] >= 1
    assert j_vi["stats"]["tables_covered"] >= 1
    assert j_vi["journeys"][0]["steps"][-1]["detail"] != j_en["journeys"][0]["steps"][-1]["detail"]


def test_m3_empty_backend_validation_and_unknown_project(m3_api: _M3Api, tmp_path: Path) -> None:
    empty_root = tmp_path / "backend_only"
    _write(empty_root, "src/health.py", "def health(): return {'ok': True}\n")
    pid = m3_api.open_and_index(empty_root)

    for endpoint in _M3_ENDPOINTS:
        ok = m3_api.client.get(f"/v1/projects/{pid}{endpoint}")
        assert ok.status_code == 200, (endpoint, ok.text)

        bad_lang = m3_api.client.get(f"/v1/projects/{pid}{endpoint}", params={"lang": "jp"})
        assert bad_lang.status_code == 400
        assert bad_lang.json()["error"]["code"] == "bad_param"

        missing = m3_api.client.get(f"/v1/projects/unknown-project{endpoint}")
        assert missing.status_code == 404
        assert missing.json()["error"]["code"] == "unknown_project"

    assert m3_api.client.get(f"/v1/projects/{pid}/screens").json()["screens"] == []
    assert m3_api.client.get(f"/v1/projects/{pid}/screens/components").json()["flat_items"] == []
    assert m3_api.client.get(f"/v1/projects/{pid}/screens/state").json()["stores"] == []
    assert m3_api.client.get(f"/v1/projects/{pid}/screens/journeys").json()["journeys"] == []


def test_m3_model_audience_redacts_excluded_files(m3_api: _M3Api, tmp_path: Path) -> None:
    root = tmp_path / "policy_m3"
    _create_ui_fullstack_repo(root)
    _write(root, ".env", "UI_TOP_SECRET=DO_NOT_EXPOSED\n")
    _write(
        root,
        "src/screens/HiddenVaultScreen.tsx",
        (
            "export function HiddenVaultScreen() {\n"
            "  fetch('/api/products');\n"
            "  return <div>HiddenVault</div>;\n"
            "}\n"
        ),
    )
    _write(
        root,
        "src/App.tsx",
        (
            "import { Routes, Route } from 'react-router-dom';\n"
            "import { CatalogScreen } from './screens/CatalogScreen';\n"
            "import { HiddenVaultScreen } from './screens/HiddenVaultScreen';\n"
            "export function App() {\n"
            "  return (\n"
            "    <Routes>\n"
            "      <Route path='/catalog/:category' element={<CatalogScreen />} />\n"
            "      <Route path='/hidden-vault' element={<HiddenVaultScreen />} />\n"
            "    </Routes>\n"
            "  );\n"
            "}\n"
        ),
    )

    pid = m3_api.open_and_index(root)
    _write(root, ".gitignore", ".env\nsrc/screens/HiddenVaultScreen.tsx\n")

    # Normal audience sees HiddenVaultScreen
    normal_scr = m3_api.client.get(f"/v1/projects/{pid}/screens").json()
    assert any(s["name"] == "HiddenVaultScreen" for s in normal_scr["screens"])

    # Model audience MUST NOT see HiddenVaultScreen or .env
    hdr = {MODEL_AUDIENCE_HEADER: "model"}
    for endpoint in _M3_ENDPOINTS:
        resp = m3_api.client.get(f"/v1/projects/{pid}{endpoint}", headers=hdr)
        assert resp.status_code == 200, (endpoint, resp.text)
        dump = json.dumps(resp.json(), ensure_ascii=False)
        for token in (".env", "DO_NOT_EXPOSED", "HiddenVaultScreen", "hidden-vault"):
            assert token not in dump, (endpoint, token)

    model_scr = m3_api.client.get(f"/v1/projects/{pid}/screens", headers=hdr).json()
    assert any(s["name"] == "CatalogScreen" for s in model_scr["screens"])
