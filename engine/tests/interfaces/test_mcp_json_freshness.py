"""F2: MCP phải thấy dữ liệu mới sau refresh cấu trúc dù `graph.json` cũ hoặc bị mất.

Cùng một tiến trình MCP (một `McpRuntime`): JSON cũ → view dựng tương đương từ SQLite; dựng lại
JSON → quay về đọc tệp xuất; `project_path` và SourcePolicy giữ nguyên hiệu lực.
"""
from __future__ import annotations

import json
import shutil
import sqlite3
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
    finally:
        conn.close()

    app_py = root / "app.py"

    def _def_line(name: str) -> int:
        text = app_py.read_text(encoding="utf-8")
        return next(i for i, row in enumerate(text.splitlines(), 1) if row.startswith(f"def {name}("))

    def assert_all_tools(
        focus: str, *, nodes: int, edges: int, communities: int, community_member: str
    ) -> None:
        # Mỗi tool phải trả nội dung/kết quả mong đợi theo đúng dữ liệu đồ thị, không chỉ khác rỗng.
        node = call(server, "get_node", {"label": focus})
        assert node.isError is False, node.content[0].text
        node_text = node.content[0].text
        assert node_text.startswith(f"Node: {focus}()\n"), node_text
        assert f"  ID: app_{focus}\n" in node_text, node_text
        assert "  Source: app.py L" in node_text, node_text
        assert "  Degree: " in node_text, node_text

        neighbors = call(server, "get_neighbors", {"label": focus})
        assert neighbors.isError is False, neighbors.content[0].text
        neighbors_text = neighbors.content[0].text
        assert neighbors_text.startswith(f"Neighbors of {focus}():\n"), neighbors_text
        assert f"  <-- app.py [contains] [EXTRACTED] at=app.py:L{_def_line(focus)}" in neighbors_text, neighbors_text
        if focus == "greet":
            assert "  <-- shout() [calls] [EXTRACTED] at=app.py:L9" in neighbors_text, neighbors_text

        path = call(server, "shortest_path", {"source": focus, "target": "greet"})
        assert path.isError is False, path.content[0].text
        path_text = path.content[0].text
        if focus == "greet":
            assert path_text == (
                "'greet' and 'greet' both resolved to the same node 'app_greet'."
                " Use a more specific label or the exact node ID."
            ), path_text
        else:
            assert path_text.startswith("Shortest path (2 hops):\n"), path_text
            assert (
                f"  {focus}() <--contains [EXTRACTED]-- app.py --contains [EXTRACTED]--> greet()"
                in path_text
            ), path_text
            assert "Path confidence: EXTRACTED (weakest hop 1: contains)" in path_text, path_text

        gods = call(server, "god_nodes", {})
        assert gods.isError is False, gods.content[0].text
        gods_text = gods.content[0].text
        assert gods_text.startswith(
            "God nodes (most connected):\n  1. Greeter - 5 edges\n"
        ), gods_text
        assert "greet() - 4 edges" in gods_text, gods_text

        stats = call(server, "graph_stats", {})
        assert stats.isError is False, stats.content[0].text
        stats_lines = stats.content[0].text.splitlines()
        assert stats_lines[0] == f"Nodes: {nodes}", stats_lines
        assert stats_lines[1] == f"Edges: {edges}", stats_lines
        assert stats_lines[2] == f"Communities: {communities}", stats_lines
        assert stats_lines[3].startswith("EXTRACTED: "), stats_lines

        community = call(server, "get_community", {"community_id": community_id})
        assert community.isError is False, community.content[0].text
        community_text = community.content[0].text
        community_lines = community_text.splitlines()
        assert community_lines[0].startswith(f"Community {community_id}") and community_lines[0].endswith(
            "(7 nodes):"
        ), community_text
        assert community_member in community_text, community_text

        query = call(server, "query_graph", {"question": focus})
        assert query.isError is False, query.content[0].text
        query_text = query.content[0].text
        assert query_text.startswith("Graph: "), query_text
        assert f"({nodes} nodes)" in query_text.splitlines()[0], query_text
        assert f"Start: ['{focus}()']" in query_text, query_text
        assert f"NODE {focus}() [" in query_text, query_text

        section = call(server, "get_section", {"label": focus})
        assert section.isError is False, section.content[0].text
        assert section.content[0].text == (
            f"'{focus}()' is not a Markdown heading or page. get_section reads Markdown sections only."
        ), section.content[0].text

    # Bảng 8 tool trên JSON còn mới: tất cả trả đúng nội dung vendor theo dữ liệu gốc.
    assert_all_tools("greet", nodes=18, edges=30, communities=3, community_member="Counter [util.ts]")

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
    assert_all_tools(
        "fresh_symbol", nodes=19, edges=31, communities=4, community_member="greet() [app.py]"
    )
    hidden = call(server, "get_node", {"label": "hidden_symbol"})
    assert "Node: hidden_symbol" not in hidden.content[0].text, hidden.content[0].text
    outside = call(server, "get_node", {"label": "fresh_symbol", "project_path": str(tmp_path)})
    assert outside.isError is True, outside.content[0].text

    # graph.json mất hẳn → cả 8 tool vẫn dùng view SQLite (không trả lỗi thiếu tệp).
    (root / ".nexgraph" / "graph.json").unlink()
    assert_all_tools(
        "fresh_symbol", nodes=19, edges=31, communities=4, community_member="greet() [app.py]"
    )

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
    assert_all_tools(
        "fresh_symbol", nodes=19, edges=31, communities=4, community_member="greet() [app.py]"
    )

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


def _index_body(api, pid: str, body: dict | None = None, timeout: float = 180.0) -> dict:
    r = api.post(f"/v1/projects/{pid}/index", json=body) if body is not None else api.post(f"/v1/projects/{pid}/index")
    assert r.status_code == 202, r.text
    job_id = r.json()["job_id"]
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        job = api.get(f"/v1/jobs/{job_id}").json()
        if job["state"] in ("done", "error", "cancelled"):
            return job
        time.sleep(0.05)
    raise AssertionError(f"job {job_id} quá thời gian")


def _wait_for(predicate, timeout: float = 12.0, interval: float = 0.05) -> None:
    deadline = time.monotonic() + timeout
    last_error: Exception | None = None
    while time.monotonic() < deadline:
        try:
            if predicate():
                return
        except Exception as exc:  # noqa: BLE001 - file có thể đang được thay nguyên tử
            last_error = exc
        time.sleep(interval)
    raise AssertionError(f"quá thời gian chờ điều kiện ({last_error})")


def _desktop_snapshot(root: Path) -> dict:
    out = root / ".nexgraph"
    manifest = json.loads((out / "pages.json").read_text(encoding="utf-8"))
    generation_dir = out / ".pages" / manifest["generation"]
    data = json.loads((generation_dir / "graph.json").read_text(encoding="utf-8"))
    return {
        "generation": manifest["generation"],
        "labels": [str(node.get("label", "")) for node in data.get("nodes", [])],
        "stale": (out / ".pages.stale").is_file(),
        "json_stale": (out / ".graph.json.stale").is_file(),
        "files": sorted(p.name for p in generation_dir.iterdir()),
    }


def _has_label(labels: list[str], symbol: str) -> bool:
    return any(symbol in label for label in labels)


def _max_run_id(root: Path) -> int:
    conn = open_graph_db(root / ".nexgraph" / "graph.db", read_only=True)
    try:
        return int(conn.execute("SELECT max(ma_lan) FROM lan_lap_chi_muc").fetchone()[0])
    finally:
        conn.close()


def _sqlite_ids_for_symbol(root: Path, symbol: str) -> list[str]:
    conn = open_graph_db(root / ".nexgraph" / "graph.db", read_only=True)
    try:
        return [str(row[0]) for row in conn.execute("SELECT id_nut FROM nut WHERE nhan LIKE ?", (f"%{symbol}%",))]
    finally:
        conn.close()


def _mcp_sees_symbol(server, root: Path, symbol: str) -> bool:
    result = call(server, "get_node", {"label": symbol})
    if not result.isError:
        text = result.content[0].text
        if f"Node: {symbol}" in text:
            return True
        if text.startswith("{"):
            data = json.loads(text)
            if isinstance(data, dict) and symbol in str(data.get("label", "")):
                return True
    for node_id in _sqlite_ids_for_symbol(root, symbol):
        r2 = call(server, "get_node", {"node_id": node_id})
        if r2.isError:
            continue
        try:
            data = json.loads(r2.content[0].text)
        except ValueError:
            continue
        if isinstance(data, dict) and symbol in str(data.get("label", "")):
            return True
    return False


def test_f2_sqlite_error_returns_clear_error_instead_of_stale_json_and_recovers(api, tmp_path, monkeypatch):
    """F2: không mở/xác thực được SQLite thì báo lỗi rõ ràng, không trả kết quả âm giả từ JSON cũ."""
    import nexgraph_engine.interfaces.mcp.runtime as runtime_mod

    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
    root = tmp_path / "compat_sqlite_failure"
    shutil.copytree(FIXTURES / "graphify_import_app", root)
    pid = api.open(root)["project_id"]
    job = _index_compat(api, pid)
    assert job["state"] == "done" and job["result"]["pipeline"] == "graphify", job
    api.app.state.services.pages.debounce_seconds = 60.0
    server = build_server(root, tmp_path / "appdata")
    app_py = root / "app.py"
    app_py.write_text(app_py.read_text(encoding="utf-8") + "\n\ndef after_break_symbol():\n    return 21\n", encoding="utf-8")
    assert api.post(f"/v1/projects/{pid}/refresh").json()["status"] == "ok"
    assert (root / ".nexgraph" / ".graph.json.stale").is_file()
    assert _mcp_sees_symbol(server, root, "after_break_symbol")

    real_open = runtime_mod.open_graph_db

    def broken_open(*_args, **_kwargs):
        raise sqlite3.OperationalError("mô phỏng SQLite bị khóa")

    monkeypatch.setattr(runtime_mod, "open_graph_db", broken_open)
    failed = call(server, "get_node", {"label": "after_break_symbol"})
    assert failed.isError is True, failed.content[0].text
    assert "SQLite" in failed.content[0].text or "xác nhận" in failed.content[0].text, failed.content[0].text
    assert "No node matching" not in failed.content[0].text
    stats_failed = call(server, "graph_stats", {})
    assert stats_failed.isError is True, stats_failed.content[0].text

    monkeypatch.setattr(runtime_mod, "open_graph_db", real_open)
    recovered = call(server, "get_node", {"label": "after_break_symbol"})
    assert recovered.isError is False and "Node: after_break_symbol" in recovered.content[0].text


def test_f3_f2_integration_same_mcp_session_pipeline_switch_and_publish_failure(api, tmp_path, monkeypatch):
    """F3+F2: một phiên MCP, legacy → Graphify → legacy, refresh/full index và công bố lỗi."""
    import nexgraph_engine.analysis.export.run as export_run

    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
    root = tmp_path / "switch_pipeline"
    shutil.copytree(FIXTURES / "graphify_import_app", root)
    pid = api.open(root)["project_id"]
    services = api.app.state.services
    services.pages.debounce_seconds = 0.05
    app_py = root / "app.py"
    base_text = app_py.read_text(encoding="utf-8")
    app_py.write_text(base_text + "\n\ndef legacy_symbol():\n    return 1\n", encoding="utf-8")

    job = _index_body(api, pid)
    assert job["state"] == "done" and job["result"]["pipeline"] == "legacy", job
    server = build_server(root, tmp_path / "appdata")
    snap = _desktop_snapshot(root)
    assert not snap["stale"] and not snap["json_stale"]
    assert _has_label(snap["labels"], "legacy_symbol"), snap["labels"]
    assert _mcp_sees_symbol(server, root, "legacy_symbol")

    # Chuyển legacy → Graphify (full index): desktop qua manifest và MCP cùng thấy ký hiệu mới.
    app_py.write_text(app_py.read_text(encoding="utf-8").replace("legacy_symbol", "graphify_symbol"), encoding="utf-8")
    job = _index_body(api, pid, {"graphify_compat": True})
    assert job["state"] == "done" and job["result"]["pipeline"] == "graphify", job
    snap = _desktop_snapshot(root)
    assert _has_label(snap["labels"], "graphify_symbol") and not _has_label(snap["labels"], "legacy_symbol"), snap["labels"]
    assert not snap["stale"] and not snap["json_stale"]
    assert _mcp_sees_symbol(server, root, "graphify_symbol") and not _mcp_sees_symbol(server, root, "legacy_symbol")
    first_full_run = _max_run_id(root)

    # Refresh Graphify rồi để PageRebuilder công bố bộ trang mới ở nền.
    generation_before = snap["generation"]
    app_py.write_text(app_py.read_text(encoding="utf-8").replace("graphify_symbol", "refresh_symbol"), encoding="utf-8")
    assert api.post(f"/v1/projects/{pid}/refresh").json()["status"] == "ok"
    _wait_for(lambda: (
        (s := _desktop_snapshot(root))["generation"] != generation_before
        and not s["stale"] and not s["json_stale"] and _has_label(s["labels"], "refresh_symbol")
    ))
    assert _mcp_sees_symbol(server, root, "refresh_symbol") and not _mcp_sees_symbol(server, root, "graphify_symbol")
    assert _max_run_id(root) > first_full_run

    # Full index Graphify lần nữa (số lượt index trong SQLite có thể trùng lại): MCP cùng tiến trình vẫn tươi.
    app_py.write_text(app_py.read_text(encoding="utf-8").replace("refresh_symbol", "final_symbol"), encoding="utf-8")
    job = _index_body(api, pid, {"graphify_compat": True})
    assert job["state"] == "done" and job["result"]["pipeline"] == "graphify", job
    snap = _desktop_snapshot(root)
    assert _has_label(snap["labels"], "final_symbol") and not _has_label(snap["labels"], "refresh_symbol"), snap["labels"]
    assert not snap["stale"] and not snap["json_stale"]
    assert _mcp_sees_symbol(server, root, "final_symbol") and not _mcp_sees_symbol(server, root, "refresh_symbol")
    assert _max_run_id(root) > first_full_run

    # Công bố lỗi: desktop giữ bộ cũ + cảnh báo; MCP vẫn thấy dữ liệu SQLite mới.
    real_write = export_run.write_pipeline_pages

    def fail_pages(*_args, **_kwargs):
        raise RuntimeError("mô phỏng dựng trang lỗi")

    monkeypatch.setattr(export_run, "write_pipeline_pages", fail_pages)
    app_py.write_text(app_py.read_text(encoding="utf-8").replace("final_symbol", "error_symbol"), encoding="utf-8")
    assert api.post(f"/v1/projects/{pid}/refresh").json()["status"] == "ok"
    _wait_for(lambda: (root / ".nexgraph" / ".pages.stale").is_file())
    snap = _desktop_snapshot(root)
    assert snap["stale"]
    assert _has_label(snap["labels"], "final_symbol") and not _has_label(snap["labels"], "error_symbol"), snap["labels"]
    assert _mcp_sees_symbol(server, root, "error_symbol") and not _mcp_sees_symbol(server, root, "final_symbol")

    monkeypatch.setattr(export_run, "write_pipeline_pages", real_write)
    services.pages.schedule(pid)
    _wait_for(lambda: (
        (s := _desktop_snapshot(root))["stale"] is False
        and _has_label(s["labels"], "error_symbol") and not s["json_stale"]
    ))
    assert _mcp_sees_symbol(server, root, "error_symbol")

    # Quay lại legacy: MCP dùng JSON SQLite của đường nhóm, desktop theo manifest mới.
    app_py.write_text(app_py.read_text(encoding="utf-8").replace("error_symbol", "back_legacy_symbol"), encoding="utf-8")
    job = _index_body(api, pid, {"graphify_compat": False})
    assert job["state"] == "done" and job["result"]["pipeline"] == "legacy", job
    snap = _desktop_snapshot(root)
    assert _has_label(snap["labels"], "back_legacy_symbol") and not _has_label(snap["labels"], "error_symbol"), snap["labels"]
    assert not snap["stale"] and not snap["json_stale"]
    assert _mcp_sees_symbol(server, root, "back_legacy_symbol") and not _mcp_sees_symbol(server, root, "error_symbol")
    stats = payload(call(server, "graph_stats", {}))
    assert isinstance(stats, dict) and "nodes_by_kind" in stats


def test_f2_f3_top_level_json_copy_failure_keeps_sqlite_view_and_marker(api, tmp_path, monkeypatch):
    """F2+F3: manifest đã sang bộ B nhưng bản sao graph.json cấp ngoài lỗi → MCP vẫn dùng SQLite mới."""
    import nexgraph_engine.pipeline.pages as pages_mod

    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
    root = tmp_path / "copy_failure"
    shutil.copytree(FIXTURES / "graphify_import_app", root)
    pid = api.open(root)["project_id"]
    job = _index_compat(api, pid)
    assert job["state"] == "done" and job["result"]["pipeline"] == "graphify", job
    api.app.state.services.pages.debounce_seconds = 60.0
    server = build_server(root, tmp_path / "appdata")
    out = root / ".nexgraph"
    old_json = (out / "graph.json").read_bytes()
    old_generation = _desktop_snapshot(root)["generation"]
    app_py = root / "app.py"
    app_py.write_text(app_py.read_text(encoding="utf-8") + "\n\ndef copy_fail_symbol():\n    return 31\n", encoding="utf-8")
    assert api.post(f"/v1/projects/{pid}/refresh").json()["status"] == "ok"

    real_one = pages_mod._one_file

    def fail_json(src: Path, dest: Path) -> None:
        if dest.name == "graph.json":
            raise OSError("lỗi cập nhật bản sao JSON")
        real_one(src, dest)

    monkeypatch.setattr(pages_mod, "_one_file", fail_json)
    conn = open_graph_db(out / "graph.db", read_only=True)
    try:
        warnings = export_project_pages(GraphStore(conn), root, root.name, id_mode="graphify")
    finally:
        conn.close()
    assert warnings
    assert _desktop_snapshot(root)["generation"] != old_generation
    assert (out / ".graph.json.stale").is_file()
    assert (out / "graph.json").read_bytes() == old_json
    # Cùng server MCP: bản sao JSON cấp ngoài còn cũ nhưng SQLite đã mới và marker stale còn đó.
    assert _mcp_sees_symbol(server, root, "copy_fail_symbol")

    monkeypatch.setattr(pages_mod, "_one_file", real_one)
    conn = open_graph_db(out / "graph.db", read_only=True)
    try:
        assert export_project_pages(GraphStore(conn), root, root.name, id_mode="graphify") == []
    finally:
        conn.close()
    assert not (out / ".graph.json.stale").exists()
    assert b"copy_fail_symbol" in (out / "graph.json").read_bytes()
    assert _mcp_sees_symbol(server, root, "copy_fail_symbol")


def test_f2_cache_invalidates_when_sqlite_changes_with_same_run_id(api, tmp_path, monkeypatch):
    """F2: cache SQLite không chỉ dựa vào số lượt index — dữ liệu đổi cùng ma_lan vẫn phải thấy mới."""
    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
    root = tmp_path / "same_run_cache"
    shutil.copytree(FIXTURES / "graphify_import_app", root)
    pid = api.open(root)["project_id"]
    job = _index_compat(api, pid)
    assert job["state"] == "done" and job["result"]["pipeline"] == "graphify", job
    api.app.state.services.pages.debounce_seconds = 60.0
    server = build_server(root, tmp_path / "appdata")
    app_py = root / "app.py"
    app_py.write_text(app_py.read_text(encoding="utf-8") + "\n\ndef cache_symbol():\n    return 41\n", encoding="utf-8")
    assert api.post(f"/v1/projects/{pid}/refresh").json()["status"] == "ok"
    assert (root / ".nexgraph" / ".graph.json.stale").is_file()
    assert _mcp_sees_symbol(server, root, "cache_symbol")
    conn = open_graph_db(root / ".nexgraph" / "graph.db", read_only=True)
    try:
        run_before = int(conn.execute("SELECT max(ma_lan) FROM lan_lap_chi_muc").fetchone()[0])
    finally:
        conn.close()
    # Đổi dữ liệu trực tiếp trong SQLite nhưng giữ nguyên số lượt index (mô phỏng CSDL dựng lại trùng ma_lan).
    conn = open_graph_db(root / ".nexgraph" / "graph.db")
    try:
        conn.execute("UPDATE nut SET nhan = 'changed_same_run' WHERE nhan LIKE '%cache_symbol%'")
        conn.commit()
    finally:
        conn.close()
    conn = open_graph_db(root / ".nexgraph" / "graph.db", read_only=True)
    try:
        assert int(conn.execute("SELECT max(ma_lan) FROM lan_lap_chi_muc").fetchone()[0]) == run_before
    finally:
        conn.close()
    assert _mcp_sees_symbol(server, root, "changed_same_run")
    assert not _mcp_sees_symbol(server, root, "cache_symbol")
