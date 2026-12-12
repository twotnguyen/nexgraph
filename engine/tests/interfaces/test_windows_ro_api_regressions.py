"""Hồi quy PR #2A: vá WinError 32 khi gỡ dự án, out_dir cho dự án chỉ đọc (app_dir) ở CLI & MCP,
và đồng bộ hợp đồng API v1 (POST /v1/global/projects 202, clone last_index_error).
"""
from __future__ import annotations

import json
import os
import sys
import threading
import time
from pathlib import Path

import anyio
import pytest
from mcp.shared.memory import create_connected_server_and_client_session

from nexgraph_engine.interfaces import cli as cli_mod
from nexgraph_engine.interfaces.mcp import graphify_view
from nexgraph_engine.interfaces.mcp.server import build_server
from nexgraph_engine.pipeline import pages as pages_mod
from support import payload

readonly_only = pytest.mark.skipif(
    sys.platform == "win32" or (hasattr(os, "geteuid") and os.geteuid() == 0),
    reason="chmod 555 không chặn được trên Windows/root",
)


def _wait_index(api, job_id: str, timeout: float = 30.0) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        job = api.get(f"/v1/jobs/{job_id}").json()
        if job["state"] in ("done", "error", "cancelled"):
            return job
        time.sleep(0.02)
    raise AssertionError(f"index timeout: {job_id}")


def test_remove_project_cancels_and_waits_for_in_flight_page_rebuild(api, tmp_path, monkeypatch):
    """DELETE /v1/projects/{pid} phải huỷ và đợi PageRebuilder đang chạy đóng handle CSDL trước khi gỡ."""
    root = tmp_path / "win32_proj"
    root.mkdir()
    (root / "app.py").write_text("def hello():\n    return 1\n", encoding="utf-8")
    pid = api.open(root)["project_id"]
    job = _wait_index(api, api.post(f"/v1/projects/{pid}/index").json()["job_id"])
    assert job["state"] == "done", job

    services = api.app.state.services
    services.pages.debounce_seconds = 0.0

    started = threading.Event()
    release = threading.Event()
    events: list[str] = []

    def slow_export(*_args, **_kwargs):
        started.set()
        release.wait(timeout=5.0)
        events.append("export_finished")
        return []

    monkeypatch.setattr(pages_mod, "export_project_pages", slow_export)
    orig_remove = services.jobs.remove_project

    def tracked_remove(project_id: str) -> None:
        events.append("remove_project")
        orig_remove(project_id)

    monkeypatch.setattr(services.jobs, "remove_project", tracked_remove)

    services.pages.schedule(pid)
    assert started.wait(timeout=5.0), "PageRebuilder._fire không khởi chạy kịp"

    result: dict = {}

    def do_delete() -> None:
        result["resp"] = api.delete(f"/v1/projects/{pid}")

    deleter = threading.Thread(target=do_delete, daemon=True)
    deleter.start()
    time.sleep(0.1)
    assert deleter.is_alive(), "DELETE không được trả về trước khi PageRebuilder nhả handle CSDL"
    assert events == [], f"remove_project chạy trước khi PageRebuilder dừng: {events}"

    release.set()
    deleter.join(timeout=5.0)
    assert not deleter.is_alive()
    assert result["resp"].status_code == 200
    assert result["resp"].json() == {"removed": True}
    assert events == ["export_finished", "remove_project"]


def test_remove_project_404_and_409_do_not_cancel_pages(api, tmp_path, monkeypatch):
    """Không được huỷ hẹn dựng trang khi dự án không tồn tại (404) hoặc đang có job chạy (409)."""
    root = tmp_path / "busy_proj"
    root.mkdir()
    (root / "a.py").write_text("def f():\n    return 1\n", encoding="utf-8")
    pid = api.open(root)["project_id"]

    services = api.app.state.services
    cancelled: list[str] = []
    orig_cancel = services.pages.cancel

    def spy_cancel(project_id: str, **kwargs):
        cancelled.append(project_id)
        return orig_cancel(project_id, **kwargs)

    monkeypatch.setattr(services.pages, "cancel", spy_cancel)

    r404 = api.delete("/v1/projects/00000000-0000-0000-0000-000000000000")
    assert r404.status_code == 404
    assert cancelled == []

    monkeypatch.setattr(services.jobs, "is_active", lambda p: p == pid)
    r409 = api.delete(f"/v1/projects/{pid}")
    assert r409.status_code == 409
    assert r409.json()["error"]["code"] == "project_busy"
    assert cancelled == []


def _force_app_dir_storage(api, monkeypatch) -> None:
    registry = api.app.state.services.registry

    def app_dir_only(_root: Path, project_id: str, _in_project_db: Path):
        return registry._app_dir_db(project_id), "app_dir"

    monkeypatch.setattr(registry, "_create_storage", app_dir_only)


def test_app_dir_cli_refresh_and_mcp_stats_both_pipelines(api, tmp_path, monkeypatch):
    """Dự án lưu trong `app_dir` (mô phỏng chỉ đọc đa nền tảng): CLI refresh và MCP truyền đúng `out_dir`."""
    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
    _force_app_dir_storage(api, monkeypatch)
    graphify_view.clear_views()

    # 1. Dự án Python đường mặc định (legacy) lưu ở app_dir
    py_root = tmp_path / "appdir_py"
    py_root.mkdir()
    (py_root / "app.py").write_text("def helper():\n    return 1\n\ndef main():\n    return helper()\n", encoding="utf-8")

    opened_py = api.open(py_root)
    assert opened_py["storage"] == "app_dir"
    pid_py = opened_py["project_id"]
    job_py = _wait_index(api, api.post(f"/v1/projects/{pid_py}/index").json()["job_id"])
    assert job_py["state"] == "done" and job_py["result"]["pipeline"] == "legacy"
    assert not (py_root / ".nexgraph").exists()

    services = api.app.state.services
    code_py, out_py = cli_mod._refresh(py_root, services.data_dir)
    assert code_py == 0 and out_py["status"] == "ok" and out_py["pipeline"] == "legacy", out_py
    assert not (py_root / ".nexgraph").exists()

    srv_py = build_server(py_root, services.data_dir)

    async def check_py_mcp():
        async with create_connected_server_and_client_session(srv_py._mcp_server) as client:
            stats = payload(await client.call_tool("graph_stats", {}))
            res = await client.read_resource("nexgraph://stats")
            res_data = json.loads(res.contents[0].text)
            return stats, res_data

    stats_py, res_py = anyio.run(check_py_mcp)
    assert isinstance(stats_py, dict)
    assert stats_py["stale"] is False and not stats_py.get("pipeline_mismatch"), stats_py
    assert res_py["stale"] is False and not res_py.get("pipeline_mismatch"), res_py

    # 2. Dự án Python chạy chế độ tương thích Graphify (`graphify_compat=True`) lưu ở app_dir
    compat_root = tmp_path / "appdir_compat"
    compat_root.mkdir()
    (compat_root / "mod.py").write_text("def alpha():\n    return 2\n\ndef beta():\n    return alpha()\n", encoding="utf-8")

    opened_c = api.open(compat_root)
    assert opened_c["storage"] == "app_dir"
    pid_c = opened_c["project_id"]
    job_c = _wait_index(api, api.post(f"/v1/projects/{pid_c}/index", json={"graphify_compat": True}).json()["job_id"])
    assert job_c["state"] == "done" and job_c["result"]["pipeline"] == "graphify"
    assert not (compat_root / ".nexgraph").exists()

    info_c = services.registry.get(pid_c)
    assert info_c is not None
    app_out = info_c.graph_db.parent
    assert (app_out / "graph.json").is_file()
    assert (app_out / "graphify-compat").is_file()

    # CLI refresh không được báo pipeline_mismatch hay tạo <compat_root>/.nexgraph
    code_c, out_c = cli_mod._refresh(compat_root, services.data_dir)
    assert code_c == 0 and out_c["status"] == "ok" and out_c["pipeline"] == "graphify", out_c
    assert not (compat_root / ".nexgraph").exists()

    # MCP vendor_view đọc graph.json từ app_dir với đúng project_root
    view = graphify_view.view_for(compat_root, out_dir=app_out)
    loaded = view.get()
    assert loaded is not None and loaded.root == compat_root.resolve()

    srv_c = build_server(compat_root, services.data_dir)

    async def check_compat_mcp():
        async with create_connected_server_and_client_session(srv_c._mcp_server) as client:
            text_stats = await client.call_tool("graph_stats", {})
            res = await client.read_resource("nexgraph://stats")
            res_data = json.loads(res.contents[0].text)
            return text_stats.content[0].text, res_data

    text_c, res_c = anyio.run(check_compat_mcp)
    assert "Nodes:" in text_c, text_c
    assert res_c["stale"] is False and not res_c.get("pipeline_mismatch"), res_c
    graphify_view.clear_views()


@readonly_only
def test_chmod_555_readonly_project_cli_refresh_and_mcp(api, tmp_path, monkeypatch):
    """Dự án thật `chmod 555` (macOS/Linux): CLI refresh & MCP hoạt động sạch mà không ghi vào thư mục dự án."""
    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
    graphify_view.clear_views()

    ro_root = tmp_path / "ro_go_555"
    ro_root.mkdir()
    (ro_root / "main.go").write_text("package main\nfunc helper() int { return 1 }\nfunc main() { _ = helper() }\n",
                                     encoding="utf-8")
    ro_root.chmod(0o555)
    try:
        opened = api.open(ro_root)
        assert opened["storage"] == "app_dir"
        pid = opened["project_id"]
        job = _wait_index(api, api.post(f"/v1/projects/{pid}/index", json={"graphify_compat": True}).json()["job_id"])
        assert job["state"] == "done" and job["result"]["pipeline"] == "graphify"

        services = api.app.state.services
        code, out = cli_mod._refresh(ro_root, services.data_dir)
        assert code == 0 and out["status"] == "ok" and out["pipeline"] == "graphify", out
        assert not (ro_root / ".nexgraph").exists()

        srv = build_server(ro_root, services.data_dir)

        async def check_mcp():
            async with create_connected_server_and_client_session(srv._mcp_server) as client:
                res = await client.read_resource("nexgraph://stats")
                return json.loads(res.contents[0].text)

        res_data = anyio.run(check_mcp)
        assert res_data["stale"] is False and not res_data.get("pipeline_mismatch"), res_data
    finally:
        ro_root.chmod(0o755)
        graphify_view.clear_views()
