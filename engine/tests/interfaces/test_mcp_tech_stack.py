"""Kiểm thử MCP tool `tech_stack` (M2-INT) và router `routes_m2` trong `create_app`."""
from __future__ import annotations

import json
from pathlib import Path

import anyio
from mcp.shared.memory import create_connected_server_and_client_session

from nexgraph_engine.interfaces.api.app import create_app
from nexgraph_engine.interfaces.mcp.server import build_server
from support import call, payload


def _write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def _list_tools(server) -> dict[str, object]:
    async def run():
        async with create_connected_server_and_client_session(server._mcp_server) as client:
            return {t.name: t for t in (await client.list_tools()).tools}

    return anyio.run(run)


def test_mcp_tech_stack_read_only_and_source_policy(api, tmp_path: Path):
    root = tmp_path / "stack_proj"
    _write(
        root,
        "package.json",
        json.dumps({
            "name": "web-api",
            "version": "1.0.0",
            "dependencies": {
                "express": "^4.18.0",
                "unused-pkg": "^1.0.0",
            },
            "devDependencies": {
                "vitest": "^1.0.0",
            },
        }),
    )
    _write(
        root,
        "package-lock.json",
        json.dumps({
            "name": "web-api",
            "lockfileVersion": 3,
            "packages": {
                "node_modules/express": {"version": "4.19.2", "license": "MIT"},
                "node_modules/unused-pkg": {"version": "1.0.0", "license": "Apache-2.0"},
            },
        }),
    )
    _write(
        root,
        "src/app.ts",
        "import express from 'express';\nexport const app = express();\n",
    )
    _write(
        root,
        "src/routes.ts",
        "import express from 'express';\nexport const router = express.Router();\n",
    )
    _write(
        root,
        "secret/package.json",
        json.dumps({"name": "secret-pkg", "dependencies": {"secret-only-dep": "1.0.0"}}),
    )

    opened = api.open(root)
    pid = opened["project_id"]
    assert api.index(pid)["state"] == "done"

    # Thêm .gitignore sau khi index để kiểm SourcePolicy chặn secret/ tại tầng MCP.
    _write(root, ".gitignore", "secret/\n")

    server = build_server(root, tmp_path / "appdata", file_guard="strict")
    tools = _list_tools(server)
    assert "tech_stack" in tools
    assert tools["tech_stack"].annotations.readOnlyHint is True

    result = payload(call(server, "tech_stack", {"lang": "en"}))
    assert "manifests" in result and "dependencies" in result and "radar" in result and "stats" in result
    assert "usage_details" not in result and "deprecations" not in result
    dep_names = {d["name"] for d in result["dependencies"]}
    assert {"express", "unused-pkg", "vitest"} <= dep_names
    assert "secret-only-dep" not in dep_names
    assert not any("secret/" in m["path"] for m in result["manifests"])

    ext_result = payload(call(server, "tech_stack", {"lang": "en", "sections": ["usage", "deprecations"]}))
    assert "usage_details" in ext_result and "deprecations" in ext_result
    assert any(u["name"] == "express" for u in ext_result["usage_details"])
    assert not any("secret/" in json.dumps(u) for u in ext_result["usage_details"])

    exp = next(d for d in result["dependencies"] if d["name"] == "express")
    assert exp["resolved_version"] == "4.19.2"
    assert exp["license"] == "MIT"
    assert exp["unused_declared"] is False
    assert exp["radar_ring"] == "Adopt"

    unused = next(d for d in result["dependencies"] if d["name"] == "unused-pkg")
    assert unused["unused_declared"] is True
    assert unused["radar_ring"] == "Assess"

    # Gọi `tech_stack` phải đánh dấu `consulted = True` để `read_file` không bị file_guard="strict" chặn.
    read_res = payload(call(server, "read_file", {"path": "src/app.ts"}))
    assert "express" in read_res["text"]


def test_create_app_mounts_m2_routes(tmp_path: Path):
    from fastapi.testclient import TestClient

    app = create_app("tok", {"testserver"}, data_dir=tmp_path / "data")
    client = TestClient(app)
    headers = {"Authorization": "Bearer tok"}
    for url in (
        "/v1/projects/missing-pid/c4",
        "/v1/projects/missing-pid/stack",
        "/v1/projects/missing-pid/infra",
        "/v1/projects/missing-pid/architecture/compare",
    ):
        resp = client.get(url, headers=headers)
        assert resp.status_code == 404
        assert resp.json()["error"]["code"] == "unknown_project"


def test_routes_m2_g027_query_params_and_model_redaction(tmp_path: Path):
    import time
    from fastapi import FastAPI, Request
    from fastapi.exceptions import RequestValidationError
    from fastapi.testclient import TestClient

    from nexgraph_engine.analysis.query.model_view import MODEL_AUDIENCE_HEADER
    from nexgraph_engine.interfaces.api import routes_m2, routes_projects
    from nexgraph_engine.interfaces.api.errors import ApiError, error_response
    from nexgraph_engine.interfaces.api.services import Services

    root = tmp_path / "m2_g027_http"
    _write(root, "package.json", json.dumps({"name": "svc", "dependencies": {"express": "^4.18.0", "moment": "^2.30.1"}}))
    _write(root, "package-lock.json", json.dumps({"lockfileVersion": 3, "packages": {"node_modules/express": {"version": "4.18.2"}, "node_modules/q-lock": {"version": "1.0.0"}}}))
    _write(root, "src/app.ts", "import express from 'express';\nimport moment from 'moment';\nexport const app = [express, moment];\n")
    _write(root, ".env", "API_SECRET=NEVER_EXPOSED\n")
    _write(root, "k8s/deploy.yaml", "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: api\n  namespace: ns-a\nspec:\n  template:\n    spec:\n      containers:\n        - name: api\n          image: api:v1\n")
    _write(root, "secret/private.ts", "import moment from 'moment';\nexport const priv = moment();\n")
    _write(root, ".gitignore", "secret/\n.env\n")

    services = Services(tmp_path / "appdata")
    try:
        app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
        app.state.services = services

        @app.exception_handler(ApiError)
        async def _api_error(_: Request, exc: ApiError):
            return error_response(exc.status, exc.code, exc.message)

        @app.exception_handler(RequestValidationError)
        async def _validation(_: Request, exc: RequestValidationError):
            return error_response(400, "bad_param", str(exc))

        app.include_router(routes_projects.router)
        app.include_router(routes_m2.router)
        client = TestClient(app)

        pid = str(client.post("/v1/projects", json={"path": str(root)}).json()["project_id"])
        job_id = client.post(f"/v1/projects/{pid}/index").json()["job_id"]
        for _ in range(500):
            if client.get(f"/v1/jobs/{job_id}").json()["state"] == "done":
                break
            time.sleep(0.02)

        r_c4 = client.get(f"/v1/projects/{pid}/c4", params={"projection": "deployment", "level": "component"})
        assert r_c4.status_code == 200
        assert r_c4.json()["projection_data"]["projection"] == "deployment"

        r_stack = client.get(f"/v1/projects/{pid}/stack", params={"sections": "usage,deprecations"})
        assert r_stack.status_code == 200
        body_stack = r_stack.json()
        assert any(u["name"] == "q-lock" and u["usage_kind"] == "lockfile_only" for u in body_stack["usage_details"])
        assert any(d["package_name"] == "moment" for d in body_stack["deprecations"])

        r_dep = client.get(f"/v1/projects/{pid}/infra", params={"view": "deployment"})
        assert r_dep.status_code == 200
        assert "entry_traces" in r_dep.json()

        r_bad = client.get(f"/v1/projects/{pid}/stack", params={"sections": "bogus"})
        assert r_bad.status_code == 400

        # Model audience must never leak secret/ or .env
        r_mod = client.get(
            f"/v1/projects/{pid}/stack",
            params={"sections": "usage,deprecations"},
            headers={MODEL_AUDIENCE_HEADER: "model"},
        )
        assert r_mod.status_code == 200
        dump = json.dumps(r_mod.json())
        assert "secret/private.ts" not in dump
        assert "NEVER_EXPOSED" not in dump
    finally:
        services.shutdown()
