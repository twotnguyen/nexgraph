"""Kiểm thử MCP tool `list_screens` (M3-INT) và router `routes_screens` trong `create_app`."""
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


def test_mcp_list_screens_read_only_and_source_policy(api, tmp_path: Path):
    root = tmp_path / "screens_proj"
    _write(
        root,
        "src/store/authSlice.ts",
        (
            "import { createSlice } from '@reduxjs/toolkit';\n"
            "export const authSlice = createSlice({\n"
            "  name: 'auth',\n"
            "  initialState: { loggedIn: false },\n"
            "  reducers: { signIn: (state) => { state.loggedIn = true; } },\n"
            "});\n"
        ),
    )
    _write(
        root,
        "src/screens/LoginScreen.tsx",
        (
            "import React from 'react';\n"
            "import { useNavigate } from 'react-router-dom';\n"
            "import { useDispatch, useSelector } from 'react-redux';\n"
            "export function LoginScreen() {\n"
            "  const navigate = useNavigate();\n"
            "  const dispatch = useDispatch();\n"
            "  const loggedIn = useSelector((s: any) => s.auth.loggedIn);\n"
            "  function submit() {\n"
            "    fetch('/api/login', { method: 'POST' });\n"
            "    dispatch(signIn());\n"
            "    navigate('/dashboard');\n"
            "  }\n"
            "  return <form onSubmit={submit}><button>Login {String(loggedIn)}</button></form>;\n"
            "}\n"
        ),
    )
    _write(
        root,
        "src/screens/DashboardScreen.tsx",
        (
            "import React from 'react';\n"
            "export function DashboardScreen() {\n"
            "  return <main>Dashboard</main>;\n"
            "}\n"
        ),
    )
    _write(
        root,
        "src/screens/SecretAdminScreen.tsx",
        (
            "import React from 'react';\n"
            "export function SecretAdminScreen() {\n"
            "  return <main>SecretAdminToken</main>;\n"
            "}\n"
        ),
    )
    _write(
        root,
        "src/App.tsx",
        (
            "import { Routes, Route } from 'react-router-dom';\n"
            "import { LoginScreen } from './screens/LoginScreen';\n"
            "import { DashboardScreen } from './screens/DashboardScreen';\n"
            "import { SecretAdminScreen } from './screens/SecretAdminScreen';\n"
            "export function App() {\n"
            "  return (\n"
            "    <Routes>\n"
            "      <Route path='/login' element={<LoginScreen />} />\n"
            "      <Route path='/dashboard' element={<DashboardScreen />} />\n"
            "      <Route path='/secret-admin' element={<SecretAdminScreen />} />\n"
            "    </Routes>\n"
            "  );\n"
            "}\n"
        ),
    )

    opened = api.open(root)
    pid = opened["project_id"]
    assert api.index(pid)["state"] == "done"

    # Chặn SecretAdminScreen bằng .gitignore sau khi index để kiểm SourcePolicy tại MCP.
    _write(root, ".gitignore", "src/screens/SecretAdminScreen.tsx\n")

    server = build_server(root, tmp_path / "appdata", file_guard="strict")
    tools = _list_tools(server)
    assert "list_screens" in tools
    assert tools["list_screens"].annotations.readOnlyHint is True

    result = payload(call(server, "list_screens", {"lang": "en"}))
    assert "screens" in result and "edges" in result and "stats" in result
    names = {s["name"] for s in result["screens"]}
    assert {"LoginScreen", "DashboardScreen"} <= names
    assert "SecretAdminScreen" not in names

    dump = json.dumps(result, ensure_ascii=False)
    assert "SecretAdminScreen" not in dump
    assert "/secret-admin" not in dump

    login = next(s for s in result["screens"] if s["name"] == "LoginScreen")
    assert login["route_path"] == "/login"
    assert any(st["name"] == "authSlice" for st in login["state_used"])
    assert any(dst["name"] == "DashboardScreen" for dst in login["navigates_to"])

    # Gọi `list_screens` phải đánh dấu `consulted = True` để `read_file` không bị file_guard="strict" chặn.
    read_res = payload(call(server, "read_file", {"path": "src/screens/LoginScreen.tsx"}))
    assert "LoginScreen" in read_res["text"]

    # Kiểm parity Wave 1 (sections="props", include_events=True) giữa MCP & HTTP /screens
    mcp_ext = payload(call(server, "list_screens", {"lang": "en", "sections": "props", "include_events": True}))
    http_ext = api.get(
        f"/v1/projects/{pid}/screens",
        params={"lang": "en", "sections": "props", "include_events": True},
        headers={"X-NexGraph-Audience": "model"},
    )
    assert http_ext.status_code == 200
    mcp_login = next(s for s in mcp_ext["screens"] if s["name"] == "LoginScreen")
    http_login = next(s for s in http_ext.json()["screens"] if s["name"] == "LoginScreen")
    assert "props" in mcp_login and "props" in http_login
    assert "events" in mcp_login and "events" in http_login
    assert mcp_login["props"] == http_login["props"]
    assert mcp_login["events"] == http_login["events"]
    assert "SecretAdminScreen" not in json.dumps(mcp_ext)
    assert "SecretAdminScreen" not in json.dumps(http_ext.json())


def test_create_app_mounts_m3_routes(tmp_path: Path):
    from fastapi.testclient import TestClient

    app = create_app("tok", {"testserver"}, data_dir=tmp_path / "data")
    client = TestClient(app)
    headers = {"Authorization": "Bearer tok"}
    for url in (
        "/v1/projects/missing-pid/screens",
        "/v1/projects/missing-pid/screens/components",
        "/v1/projects/missing-pid/screens/state",
        "/v1/projects/missing-pid/screens/journeys",
        "/v1/projects/missing-pid/diagnostics",
    ):
        resp = client.get(url, headers=headers)
        assert resp.status_code == 404
        assert resp.json()["error"]["code"] == "unknown_project"
