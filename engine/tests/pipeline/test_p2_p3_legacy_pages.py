"""Luồng P2 & P3: dựng graph.html, *-callflow.html, graph.json và GRAPH_TREE.html từ SQLite cho đường nhóm,
và rebuild trễ (debounce) sau refresh để không làm chậm refresh tăng dần."""
from __future__ import annotations

import json
import re
import shutil
import time
from pathlib import Path

from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.storage.store.graph_store import GraphStore

FIXTURES = Path(__file__).parents[1] / "fixtures"


def _copy_sample(tmp_path: Path, name: str = "legacy_pages_app") -> Path:
    root = tmp_path / name
    shutil.copytree(FIXTURES / "graphify_import_app", root)
    return root


def test_p2_p3_legacy_full_index_writes_all_pages_and_graph_json(api, tmp_path, monkeypatch):
    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
    root = _copy_sample(tmp_path)
    pid = api.open(root)["project_id"]

    job = api.index(pid, timeout=60)
    assert job["state"] == "done" and job["result"]["pipeline"] == "legacy", job

    out = root / ".nexgraph"
    graph_html = out / "graph.html"
    graph_json = out / "graph.json"
    tree_html = out / "GRAPH_TREE.html"
    callflows = list(out.glob("*-callflow.html"))

    assert graph_html.is_file() and graph_html.stat().st_size > 200
    assert graph_json.is_file() and graph_json.stat().st_size > 100
    assert len(callflows) == 1 and callflows[0].stat().st_size > 200
    assert tree_html.is_file() and tree_html.stat().st_size > 200

    # Kiểm tra cấu trúc graph.json phục vụ trang cộng đồng và chỉ mục tệp:dòng của desktop (pages.ts).
    data = json.loads(graph_json.read_text(encoding="utf-8"))
    assert data.get("project_name") == root.name
    nodes = data.get("nodes") or []
    links = data.get("links") or []
    assert len(nodes) >= 4 and len(links) >= 2
    by_label = {n.get("label"): n for n in nodes}
    greet_node = next((n for n in nodes if "greet" in str(n.get("label", "")) and n.get("source_file") == "app.py"), None)
    assert greet_node is not None, list(by_label)
    assert re.match(r"^L\d+$", str(greet_node.get("source_location", ""))), greet_node
    assert "community" in greet_node

    # Rebrand ADR 0025: tiêu đề các trang HTML không còn chữ Graphify.
    for page in (graph_html, tree_html, callflows[0]):
        title_match = re.search(r"<title>(.*?)</title>", page.read_text(encoding="utf-8"), re.S)
        assert title_match is not None, page.name
        assert "graphify" not in title_match.group(1).lower(), (page.name, title_match.group(1))


def test_p2_legacy_refresh_is_non_blocking_when_page_export_is_slow(api, tmp_path, monkeypatch):
    """Refresh 1 tệp không bao giờ chạy export HTML/graph.json đồng bộ (giữ ngưỡng refresh < 2 s)."""
    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
    root = _copy_sample(tmp_path, "fast_refresh_app")
    pid = api.open(root)["project_id"]
    job = api.index(pid, timeout=60)
    assert job["state"] == "done" and job["result"]["pipeline"] == "legacy", job

    from nexgraph_engine.analysis.export import run as export_run

    real_write = export_run.write_pipeline_pages
    calls: list[float] = []

    def slow_write(*args, **kwargs):
        calls.append(time.monotonic())
        time.sleep(1.5)
        return real_write(*args, **kwargs)

    monkeypatch.setattr(export_run, "write_pipeline_pages", slow_write)
    # Đặt debounce lớn để đảm bảo chỉ kiểm thời gian POST /refresh trả lời ngay.
    api.app.state.services.pages.debounce_seconds = 5.0

    app_py = root / "app.py"
    app_py.write_text(app_py.read_text(encoding="utf-8") + "\n\ndef fast_added():\n    return 99\n", encoding="utf-8")

    t0 = time.perf_counter()
    ref = api.post(f"/v1/projects/{pid}/refresh").json()
    elapsed = time.perf_counter() - t0

    assert ref["status"] == "ok" and ref["changed"] == 1 and ref["pipeline"] == "legacy", ref
    assert elapsed < 0.8, f"POST /refresh bị chậm bất thường ({elapsed:.3f}s) — nghi chạy export đồng bộ"
    assert calls == [], "export trang không được chạy đồng bộ bên trong POST /refresh"


def test_p2_p3_debounced_rebuilder_coalesces_bursts_and_updates_pages(api, tmp_path, monkeypatch):
    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
    root = _copy_sample(tmp_path, "debounced_app")
    pid = api.open(root)["project_id"]
    job = api.index(pid, timeout=60)
    assert job["state"] == "done" and job["result"]["pipeline"] == "legacy", job

    from nexgraph_engine.analysis.export import run as export_run
    from nexgraph_engine.pipeline import pages as pages_mod

    real_write = export_run.write_pipeline_pages
    rebuild_count = 0

    def tracked_write(*args, **kwargs):
        nonlocal rebuild_count
        rebuild_count += 1
        return real_write(*args, **kwargs)

    # Dùng timer giả tất định thay vì đua đồng hồ 0,2 s trên runner Windows tải cao ([FLAKY-debounced-rebuilder-win]).
    created_timers: list[object] = []

    class _ManualTimer:
        def __init__(self, interval: float, fn, args=()):
            self.interval = interval
            self.fn = fn
            self.args = args
            self.daemon = False
            self.name = ""
            self.cancelled = False
            self.started = False
            created_timers.append(self)

        def start(self) -> None:
            self.started = True

        def cancel(self) -> None:
            self.cancelled = True

        def fire(self) -> None:
            if not self.cancelled:
                self.fn(*self.args)

    monkeypatch.setattr(export_run, "write_pipeline_pages", tracked_write)
    monkeypatch.setattr(pages_mod.threading, "Timer", _ManualTimer)

    # Hai lần sửa + refresh liên tiếp trong cửa sổ debounce phải hủy hẹn cũ và gộp thành một lần dựng trang.
    app_py = root / "app.py"
    base = app_py.read_text(encoding="utf-8")
    app_py.write_text(base + "\n\ndef burst_one():\n    return 1\n", encoding="utf-8")
    assert api.post(f"/v1/projects/{pid}/refresh").json()["status"] == "ok"
    app_py.write_text(base + "\n\ndef burst_one():\n    return 1\n\ndef brand_new_debounced_fn():\n    return 2\n", encoding="utf-8")
    assert api.post(f"/v1/projects/{pid}/refresh").json()["status"] == "ok"

    assert len(created_timers) == 2
    first_timer, second_timer = created_timers
    assert isinstance(first_timer, _ManualTimer) and first_timer.cancelled is True
    assert isinstance(second_timer, _ManualTimer) and second_timer.started is True and second_timer.cancelled is False

    first_timer.fire()
    second_timer.fire()
    assert rebuild_count == 1, f"hai refresh sát nhau phải gộp thành 1 lần dựng trang, thực tế: {rebuild_count}"

    data = json.loads((root / ".nexgraph" / "graph.json").read_text(encoding="utf-8"))
    labels = {str(n.get("label", "")) for n in data.get("nodes", [])}
    assert any("brand_new_debounced_fn" in label for label in labels), labels
    assert "brand_new_debounced_fn" in (root / ".nexgraph" / "GRAPH_TREE.html").read_text(encoding="utf-8")


def test_p3_tree_failure_without_complete_set_reports_not_ready(api, tmp_path, monkeypatch):
    """F3: chưa có bộ hoàn chỉnh + dựng cây lỗi → không công bố tệp rời/trang sót lại; index SQLite vẫn xong."""
    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
    root = _copy_sample(tmp_path, "tree_fallback_app")
    stale_tree = root / ".nexgraph" / "GRAPH_TREE.html"
    stale_tree.parent.mkdir(parents=True, exist_ok=True)
    stale_tree.write_text("<html>stale</html>", encoding="utf-8")

    import graphify.tree_html as vendor_tree

    monkeypatch.setattr(vendor_tree, "write_tree_html", lambda *a, **kw: (_ for _ in ()).throw(RuntimeError("tree boom")))

    pid = api.open(root)["project_id"]
    job = api.index(pid, timeout=60)
    assert job["state"] == "done" and job["result"]["pipeline"] == "legacy", job
    # Không công bố một bộ dở: không graph.html/graph.json/trang sót lại, nhưng SQLite truy vấn được.
    out = root / ".nexgraph"
    assert not (out / "graph.html").exists()
    assert not (out / "graph.json").exists()
    assert not stale_tree.exists(), "trang cây sót lại không được hiển thị khi chưa có bộ hoàn chỉnh"
    assert (out / ".pages.stale").is_file()
    conn = open_graph_db(out / "graph.db")
    try:
        assert GraphStore(conn).has_published_graph() is True
        assert conn.execute("SELECT count(*) FROM nut").fetchone()[0] > 0
    finally:
        conn.close()


def test_p3_tree_failure_keeps_complete_set_a_and_clears_warning_on_rebuild(api, tmp_path, monkeypatch):
    """F3: đã có bộ A, dựng bộ B lỗi → giữ nguyên cả bốn tệp A, cảnh báo cũ; dựng lại thành công thì chuyển cả bộ."""
    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
    root = _copy_sample(tmp_path, "tree_keep_app")
    pid = api.open(root)["project_id"]
    job = api.index(pid, timeout=60)
    assert job["state"] == "done" and job["result"]["pipeline"] == "legacy", job
    out = root / ".nexgraph"
    pages = ["graph.html", "graph.json", "GRAPH_TREE.html"]
    callflows = sorted(out.glob("*-callflow.html"))
    assert callflows, "bộ A phải có trang luồng gọi"
    pages.append(callflows[0].name)
    before = {name: (out / name).read_bytes() for name in pages}

    import graphify.tree_html as vendor_tree

    real_tree = vendor_tree.write_tree_html
    monkeypatch.setattr(vendor_tree, "write_tree_html", lambda *a, **kw: (_ for _ in ()).throw(RuntimeError("tree boom")))
    app_py = root / "app.py"
    app_py.write_text(app_py.read_text(encoding="utf-8") + "\n\ndef after_failed_pages_build():\n    return 7\n", encoding="utf-8")
    assert api.post(f"/v1/projects/{pid}/refresh").json()["status"] == "ok"

    # Dựng bộ B (có dữ liệu mới trong SQLite) nhưng cây lỗi: không công bố, giữ nguyên bộ A.
    from nexgraph_engine.pipeline.pages import export_project_pages

    conn = open_graph_db(out / "graph.db", read_only=True)
    try:
        failed = export_project_pages(GraphStore(conn), root, root.name)
    finally:
        conn.close()
    assert failed and "GRAPH_TREE.html" in failed[0], failed
    for name, data in before.items():
        assert (out / name).read_bytes() == data, f"{name} bị trộn/ghi đè khi dựng bộ B lỗi"
    assert (out / ".pages.stale").is_file()
    conn = open_graph_db(out / "graph.db")
    try:
        labels = {row[0] for row in conn.execute("SELECT nhan FROM nut")}
        assert any("after_failed_pages_build" in label for label in labels), labels
    finally:
        conn.close()

    # Dựng lại thành công: cả bốn tệp chuyển sang bộ mới và cảnh báo biến mất.
    monkeypatch.setattr(vendor_tree, "write_tree_html", real_tree)
    conn = open_graph_db(out / "graph.db", read_only=True)
    try:
        warnings = export_project_pages(GraphStore(conn), root, root.name)
    finally:
        conn.close()
    assert warnings == []
    assert not (out / ".pages.stale").exists()
    data = json.loads((out / "graph.json").read_text(encoding="utf-8"))
    labels = {str(node.get("label", "")) for node in data.get("nodes", [])}
    assert any("after_failed_pages_build" in label for label in labels), labels
    assert "after_failed_pages_build" in (out / "GRAPH_TREE.html").read_text(encoding="utf-8")


def test_p2_app_dir_storage_does_not_write_pages_into_project_root(tmp_path):
    from nexgraph_engine.pipeline.pages import export_project_pages

    root = _copy_sample(tmp_path, "readonly_like")
    conn = open_graph_db(tmp_path / "external.db")
    try:
        store = GraphStore(conn)
        warnings = export_project_pages(store, root, root.name, storage="app_dir")
    finally:
        conn.close()
    assert warnings == []
    assert not (root / ".nexgraph").exists()
