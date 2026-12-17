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
    dep_names = {d["name"] for d in result["dependencies"]}
    assert {"express", "unused-pkg", "vitest"} <= dep_names
    assert "secret-only-dep" not in dep_names
    assert not any("secret/" in m["path"] for m in result["manifests"])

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
