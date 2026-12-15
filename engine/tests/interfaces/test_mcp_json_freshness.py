"""F2: MCP phải thấy dữ liệu mới sau refresh cấu trúc dù `graph.json` cũ hoặc bị mất.

Cùng một tiến trình MCP (một `McpRuntime`): JSON cũ → view dựng tương đương từ SQLite; dựng lại
JSON → quay về đọc tệp xuất; `project_path` và SourcePolicy giữ nguyên hiệu lực.
"""
from __future__ import annotations

import json
import shutil
import time
from pathlib import Path

from nexgraph_engine.analysis.bridge.to_nx import Scope, build_nx
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.indexing.index.pipeline_state import built_with_legacy
from nexgraph_engine.interfaces.mcp.runtime import blocked_nodes
from nexgraph_engine.interfaces.mcp.server import build_server
from nexgraph_engine.pipeline.pages import export_project_pages
from nexgraph_engine.storage.store.graph_store import GraphStore
from support import call, payload

FIXTURES = Path(__file__).parents[1] / "fixtures"


def _index_compat(api, pid: str, timeout: float = 180.0) -> dict:
    r = api.post(f"/v1/projects/{pid}/index", json={"graphify_compat": True})
    assert r.status_code == 202, r.text
    job_id = r.json()["job_id"]
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        job = api.get(f"/v1/jobs/{job_id}").json()
        if job["state"] in ("done", "error", "cancelled"):
            return job
        time.sleep(0.05)
    raise AssertionError(f"job {job_id} quá thời gian")


def _sqlite_view_size(root: Path) -> int:
    conn = open_graph_db(root / ".nexgraph" / "graph.db", read_only=True)
    try:
        store = GraphStore(conn)
        policy = SourcePolicy(root, store.last_exclude())
        bg = build_nx(store, Scope(), id_mode="graphify")
        return len(bg.G) - len(blocked_nodes(bg.G, policy))
    finally:
        conn.close()


def test_f2_stale_and_missing_graph_json_use_sqlite_then_rebuilt_json(api, tmp_path, monkeypatch):
    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
    root = tmp_path / "compat_freshness"
    shutil.copytree(FIXTURES / "graphify_import_app", root)
    pid = api.open(root)["project_id"]
    job = _index_compat(api, pid)
    assert job["state"] == "done" and job["result"]["pipeline"] == "graphify", job
    api.app.state.services.pages.debounce_seconds = 60.0

    server = build_server(root, tmp_path / "appdata")
    fresh = call(server, "get_node", {"label": "greet"})
    assert fresh.isError is False, fresh.content[0].text
    assert "Node: greet" in fresh.content[0].text

    conn = open_graph_db(root / ".nexgraph" / "graph.db", read_only=True)
    try:
        community_id = conn.execute("SELECT min(ma_khoi) FROM khoi_kien_truc").fetchone()[0]
        section_row = conn.execute(
            "SELECT n.nhan FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE n.loai_nut = 'document' LIMIT 1"
        ).fetchone()
        section_label = section_row[0] if section_row else "greet"
    finally:
        conn.close()

    def assert_all_tools(focus: str) -> None:
        for tool, args in {
            "get_node": {"label": focus},
            "get_neighbors": {"label": focus},
            "shortest_path": {"source": focus, "target": "greet"},
            "god_nodes": {},
            "graph_stats": {},
            "get_community": {"community_id": community_id},
            "query_graph": {"question": focus},
            "get_section": {"label": section_label},
        }.items():
            result = call(server, tool, args)
            assert result.isError is False, (tool, result.content[0].text)
            assert result.content[0].text, tool

    # Bảng 8 tool trên JSON còn mới: tất cả trả văn bản vendor, không lỗi.
    assert_all_tools("greet")

    app_py = root / "app.py"
    app_py.write_text(app_py.read_text(encoding="utf-8") + "\n\ndef fresh_symbol():\n    return 11\n", encoding="utf-8")
    # Tệp bị SourcePolicy loại: không được lộ qua view SQLite hay JSON.
    (root / ".gitignore").write_text("secret.py\n", encoding="utf-8")
    (root / "secret.py").write_text("def hidden_symbol():\n    return 0\n", encoding="utf-8")
    ref = api.post(f"/v1/projects/{pid}/refresh").json()
    assert ref["status"] == "ok" and ref["pipeline"] == "graphify", ref
    assert (root / ".nexgraph" / ".graph.json.stale").is_file(), "refresh cấu trúc phải đánh dấu JSON cũ"

    # Cùng tiến trình MCP: JSON cũ → dùng view SQLite tương đương, thấy hàm vừa thêm.
    node = call(server, "get_node", {"label": "fresh_symbol", "project_path": str(root)})
    assert node.isError is False, node.content[0].text
    assert "Node: fresh_symbol" in node.content[0].text, node.content[0].text
    query = call(server, "query_graph", {"question": "fresh_symbol"})
    assert "fresh_symbol" in query.content[0].text, query.content[0].text
    stats = call(server, "graph_stats", {"project_path": str(root)})
    expected = _sqlite_view_size(root)
    assert f"Nodes: {expected}" in stats.content[0].text, stats.content[0].text
    # Cùng bảng 8 tool trên nguồn SQLite thay thế: vẫn đúng định dạng vendor và thấy dữ liệu mới.
    assert_all_tools("fresh_symbol")
    hidden = call(server, "get_node", {"label": "hidden_symbol"})
    assert "Node: hidden_symbol" not in hidden.content[0].text, hidden.content[0].text
    outside = call(server, "get_node", {"label": "fresh_symbol", "project_path": str(tmp_path)})
    assert outside.isError is True, outside.content[0].text

    # graph.json mất hẳn → cả 8 tool vẫn dùng view SQLite (không trả lỗi thiếu tệp).
    (root / ".nexgraph" / "graph.json").unlink()
    assert_all_tools("fresh_symbol")

    # Dựng lại JSON từ SQLite → quay về đọc tệp xuất, cache SQLite không còn được dùng.
    conn = open_graph_db(root / ".nexgraph" / "graph.db", read_only=True)
    try:
        warnings = export_project_pages(GraphStore(conn), root, root.name, id_mode="graphify")
    finally:
        conn.close()
    assert warnings == []
    assert (root / ".nexgraph" / "graph.json").is_file()
    assert not (root / ".nexgraph" / ".graph.json.stale").exists()
    exported = json.loads((root / ".nexgraph" / "graph.json").read_text(encoding="utf-8"))
    labels = {str(item.get("label", "")) for item in exported.get("nodes", [])}
    assert any("fresh_symbol" in label for label in labels), labels
    rebuilt = call(server, "get_node", {"label": "fresh_symbol"})
    assert rebuilt.isError is False and "Node: fresh_symbol" in rebuilt.content[0].text
    assert "Nodes:" in call(server, "graph_stats", {}).content[0].text
    # Vừa dựng lại: cả 8 tool quay về đọc tệp xuất, vẫn thấy dữ liệu mới.
    assert_all_tools("fresh_symbol")

    # Refresh tiếp theo trong cùng tiến trình: JSON lại cũ → cache SQLite theo lần chạy mới.
    app_py.write_text(app_py.read_text(encoding="utf-8") + "\n\ndef second_fresh_symbol():\n    return 12\n", encoding="utf-8")
    assert api.post(f"/v1/projects/{pid}/refresh").json()["status"] == "ok"
    second = call(server, "get_node", {"label": "second_fresh_symbol"})
    assert second.isError is False and "Node: second_fresh_symbol" in second.content[0].text, second.content[0].text

    # Đổi tên hàm trong cùng tệp rồi refresh: cùng tiến trình MCP không còn thấy tên cũ.
    app_py.write_text(
        app_py.read_text(encoding="utf-8").replace("second_fresh_symbol", "renamed_symbol"), encoding="utf-8",
    )
    assert api.post(f"/v1/projects/{pid}/refresh").json()["status"] == "ok"
    assert (root / ".nexgraph" / ".graph.json.stale").is_file()
    old_name = call(server, "get_node", {"label": "second_fresh_symbol"})
    assert "Node: second_fresh_symbol" not in old_name.content[0].text, old_name.content[0].text
    renamed = call(server, "get_node", {"label": "renamed_symbol"})
    assert renamed.isError is False and "Node: renamed_symbol" in renamed.content[0].text, renamed.content[0].text
    assert "renamed_symbol" in call(server, "query_graph", {"question": "renamed_symbol"}).content[0].text
    conn = open_graph_db(root / ".nexgraph" / "graph.db", read_only=True)
    try:
        labels = {str(row[0]) for row in conn.execute("SELECT nhan FROM nut")}
    finally:
        conn.close()
    assert any("renamed_symbol" in label for label in labels), labels
    assert not any("second_fresh_symbol" in label for label in labels), labels

    # Xóa hàm rồi refresh: cùng tiến trình MCP không còn trả về hàm đã xóa.
    app_py.write_text(
        app_py.read_text(encoding="utf-8").replace("\n\ndef renamed_symbol():\n    return 12\n", ""), encoding="utf-8",
    )
    assert api.post(f"/v1/projects/{pid}/refresh").json()["status"] == "ok"
    gone = call(server, "get_node", {"label": "renamed_symbol"})
    assert "Node: renamed_symbol" not in gone.content[0].text, gone.content[0].text
    conn = open_graph_db(root / ".nexgraph" / "graph.db", read_only=True)
    try:
        labels = {str(row[0]) for row in conn.execute("SELECT nhan FROM nut")}
    finally:
        conn.close()
    assert not any("renamed_symbol" in label for label in labels), labels


def test_f2_legacy_build_ignores_graph_json_even_when_present(api, tmp_path, monkeypatch):
    """Đồ thị đường nhóm luôn dùng SQLite, không đọc JSON cũ (P4) — F2 không làm đổi hành vi này."""
    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
    root = tmp_path / "legacy_ignores_json"
    shutil.copytree(FIXTURES / "graphify_import_app", root)
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    conn = open_graph_db(root / ".nexgraph" / "graph.db", read_only=True)
    try:
        assert built_with_legacy(root) is True
    finally:
        conn.close()
    (root / ".nexgraph" / "graph.json").write_text('{"nodes": [], "links": []}', encoding="utf-8")
    server = build_server(root, tmp_path / "appdata")
    stats = payload(call(server, "graph_stats", {}))
    assert "nodes_by_kind" in stats and "Nodes:" not in json.dumps(stats)
