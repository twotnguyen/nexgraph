"""Kiểm thử MCP tool `git_hotspots` (M4-INT) và router `routes_m4` trong `create_app`."""
from __future__ import annotations

import json
import subprocess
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


def _git(root: Path, *args: str, name: str = "Alice", email: str = "alice@example.com") -> str:
    proc = subprocess.run(
        ["git", "-c", f"user.name={name}", "-c", f"user.email={email}", *args],
        cwd=root,
        check=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    return proc.stdout.strip()


def _list_tools(server) -> dict[str, object]:
    async def run():
        async with create_connected_server_and_client_session(server._mcp_server) as client:
            return {t.name: t for t in (await client.list_tools()).tools}

    return anyio.run(run)


def test_mcp_git_hotspots_read_only_and_source_policy(api, tmp_path: Path):
    root = tmp_path / "git_hotspots_proj"
    root.mkdir(parents=True, exist_ok=True)
    _git(root, "init")

    _write(root, "src/core.py", "def compute(x):\n    return x + 1\n")
    _write(root, "src/api.py", "from src.core import compute\ndef handler(x):\n    return compute(x)\n")
    _write(root, ".env", "API_SECRET=SHOULD_NOT_LEAK\n")
    _write(root, "src/secret_ignored.py", "SECRET_VALUE = 'HIDDEN_FROM_MODEL'\n")
    _git(root, "add", "src/core.py", "src/api.py", ".env", "src/secret_ignored.py")
    _git(root, "commit", "-m", "initial commit", name="Alice", email="alice@example.com")

    _write(root, "src/core.py", "def compute(x):\n    return x * 2\n")
    _write(root, "src/api.py", "from src.core import compute\ndef handler(x):\n    return compute(x) + 1\n")
    _write(root, ".env", "API_SECRET=STILL_HIDDEN\n")
    _git(root, "add", "src/core.py", "src/api.py", ".env")
    _git(root, "commit", "-m", "second commit", name="Bob", email="bob@example.com")

    opened = api.open(root)
    pid = opened["project_id"]
    assert api.index(pid)["state"] == "done"

    # Chặn tệp bằng .gitignore sau khi index để kiểm tra SourcePolicy tại MCP.
    _write(root, ".gitignore", "src/secret_ignored.py\n")

    server = build_server(root, tmp_path / "appdata", file_guard="strict")
    tools = _list_tools(server)
    assert "git_hotspots" in tools
    assert tools["git_hotspots"].annotations.readOnlyHint is True
    assert "remember" in tools
    assert tools["remember"].annotations.readOnlyHint is False

    result = payload(call(server, "git_hotspots", {"max_commits": 50, "lang": "en"}))
    assert result["has_git"] is True
    assert len(result["timeline"]) == 2
    hotspot_files = {h["file"] for h in result["hotspots"]}
    assert {"src/core.py", "src/api.py"} <= hotspot_files
    assert ".env" not in hotspot_files
    assert "src/secret_ignored.py" not in hotspot_files
    assert any(p["file_a"] == "src/api.py" and p["file_b"] == "src/core.py" for p in result["change_coupling"])
    assert result["bus_factor"]

    dump = json.dumps(result, ensure_ascii=False)
    assert ".env" not in dump
    assert "secret_ignored.py" not in dump

    # Gọi `git_hotspots` phải đánh dấu `consulted = True` để `read_file` hoạt động dưới `file_guard="strict"`.
    read_res = payload(call(server, "read_file", {"path": "src/core.py"}))
    assert "def compute" in read_res["text"]

    # Gọi với scope và window
    scoped = payload(call(server, "git_hotspots", {"scope": "src", "window": "all", "lang": "en"}))
    assert scoped["has_git"] is True
    assert scoped["scope"] == "src"
    assert scoped["window"] == "all"
    assert all(h["file"].startswith("src/") for h in scoped["hotspots"])


def test_create_app_mounts_m4_routes(tmp_path: Path):
    from fastapi.testclient import TestClient

    app = create_app("tok", {"testserver"}, data_dir=tmp_path / "data")
    client = TestClient(app)
    headers = {"Authorization": "Bearer tok"}
    for url in (
        "/v1/projects/missing-pid/git/hotspots",
        "/v1/projects/missing-pid/study",
        "/v1/projects/missing-pid/report/bundle?format=html",
    ):
        resp = client.get(url, headers=headers)
        assert resp.status_code == 404
        assert resp.json()["error"]["code"] == "unknown_project"

    put_resp = client.put(
        "/v1/projects/missing-pid/study/progress",
        headers=headers,
        json={"stage_id": "tong_quan", "status": "da_hieu"},
    )
    assert put_resp.status_code == 404
    assert put_resp.json()["error"]["code"] == "unknown_project"
