"""Luồng P2 & P3: dựng graph.html, *-callflow.html, graph.json và GRAPH_TREE.html từ SQLite cho đường nhóm,
và rebuild trễ (debounce) sau refresh để không làm chậm refresh tăng dần."""
from __future__ import annotations

import json
import os
import re
import shutil
import sys
import threading
import time
from pathlib import Path

import pytest

from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import FileRec, Node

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
    generation_a = json.loads((out / "pages.json").read_text(encoding="utf-8"))["generation"]

    import graphify.tree_html as vendor_tree

    real_tree = vendor_tree.write_tree_html
    monkeypatch.setattr(vendor_tree, "write_tree_html", lambda *a, **kw: (_ for _ in ()).throw(RuntimeError("tree boom")))
    app_py = root / "app.py"
    app_py.write_text(app_py.read_text(encoding="utf-8") + "\n\ndef after_failed_pages_build():\n    return 7\n", encoding="utf-8")
    assert api.post(f"/v1/projects/{pid}/refresh").json()["status"] == "ok"
    # Refresh hẹn một lượt dựng trang nền. Huỷ và chờ nó dừng để lượt nền không chen vào giữa các lượt dựng
    # thủ công bên dưới: chen vào thì lượt của test bị coi là cũ (seq) và không xoá `.pages.stale` (CI Windows).
    api.app.state.services.pages.cancel(pid, wait=True, timeout=30.0)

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
    assert json.loads((out / "pages.json").read_text(encoding="utf-8"))["generation"] == generation_a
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
    manifest = json.loads((out / "pages.json").read_text(encoding="utf-8"))
    assert manifest["generation"] != generation_a
    generation_dir = out / ".pages" / manifest["generation"]
    for name in ("graph.json", "graph.html", "GRAPH_TREE.html"):
        assert (generation_dir / name).is_file(), name
    assert len(list(generation_dir.glob("*-callflow.html"))) == 1
    data = json.loads((out / "graph.json").read_text(encoding="utf-8"))
    labels = {str(node.get("label", "")) for node in data.get("nodes", [])}
    assert any("after_failed_pages_build" in label for label in labels), labels
    assert "after_failed_pages_build" in (out / "GRAPH_TREE.html").read_text(encoding="utf-8")


def test_f3_each_build_step_failure_keeps_the_complete_set(tmp_path, monkeypatch):
    """F3: lỗi ở từng bước (JSON, HTML, callflow, tree) đều không công bố bộ dở."""
    import nexgraph_engine.analysis.export.run as export_run
    import nexgraph_engine.adapters.graphify.export as vendor_export
    import graphify.tree_html as vendor_tree
    from nexgraph_engine.pipeline.pages import export_project_pages

    root = tmp_path / "step_failures"
    shutil.copytree(FIXTURES / "graphify_import_app", root)
    conn = open_graph_db(root / ".nexgraph" / "graph.db")
    try:
        store = GraphStore(conn)
        store.init_project(root.name, has_git=False)
        run_id = store.begin_run()
        store.add_file(run_id, FileRec(rel_path="app.py", language="python", size=30, mtime=1, sha256="a" * 64))
        store.add_nodes([Node(id="app.py#file", kind=NodeKind.FILE, label="app.py",
                              qualified_name="app.py", file="app.py")])
        assert export_project_pages(store, root, root.name) == []
    finally:
        conn.close()
    out = root / ".nexgraph"
    pages = ["graph.json", "graph.html", "GRAPH_TREE.html"]
    callflows = sorted(out.glob("*-callflow.html"))
    pages.append(callflows[0].name)
    before = {name: (out / name).read_bytes() for name in pages}
    generation_a = json.loads((out / "pages.json").read_text(encoding="utf-8"))["generation"]

    def boom(*_args, **_kwargs):
        raise RuntimeError("bước dựng lỗi")

    cases = [
        ("json", export_run, "write_graph_json"),
        ("html", vendor_export, "to_html"),
        ("callflow", export_run, "_write_callflow_from_bridge"),
        ("tree", vendor_tree, "write_tree_html"),
    ]
    import contextlib

    for label, module, attribute in cases:
        with monkeypatch.context() as mp:
            mp.setattr(module, attribute, boom)
            conn = open_graph_db(out / "graph.db", read_only=True)
            try:
                warnings = export_project_pages(GraphStore(conn), root, root.name)
            finally:
                conn.close()
            assert warnings, label
            for name, data in before.items():
                assert (out / name).read_bytes() == data, f"{label}: {name} bị thay"
            assert json.loads((out / "pages.json").read_text(encoding="utf-8"))["generation"] == generation_a, label
            assert (out / ".pages.stale").is_file(), label
    # Gỡ mốc cũ để không ảnh hưởng các test khác trong dự án tạm.
    with contextlib.suppress(OSError):
        (out / ".pages.stale").unlink()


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


def test_f3_concurrent_reader_only_sees_complete_generations(tmp_path):
    """F3: người đọc đọc `pages.json` một lần rồi mở cả bốn tệp trong đúng thế hệ đó — không trộn A/B."""
    from nexgraph_engine.pipeline.pages import export_project_pages

    root = tmp_path / "concurrent_pages"
    shutil.copytree(FIXTURES / "graphify_import_app", root)
    conn = open_graph_db(root / ".nexgraph" / "graph.db")
    try:
        store = GraphStore(conn)
        store.init_project(root.name, has_git=False)
        run_id = store.begin_run()
        store.add_file(run_id, FileRec(rel_path="app.py", language="python", size=30, mtime=1, sha256="a" * 64))
        store.add_nodes([Node(id="app.py#file", kind=NodeKind.FILE, label="app.py",
                              qualified_name="app.py", file="app.py")])
        store.commit()
        export_project_pages(store, root, root.name)
    finally:
        conn.close()
    out = root / ".nexgraph"
    errors: list[BaseException] = []
    stop = threading.Event()

    def read_pointer() -> str:
        # Windows: mở `pages.json` đúng lúc `os.replace` đang thay nó trả PermissionError thoáng qua.
        # Chỉ con trỏ được thử lại; tệp trong thế hệ là bất biến nên mọi lỗi đọc chúng vẫn là lỗi.
        deadline = time.monotonic() + 2
        while True:
            try:
                return (out / "pages.json").read_text(encoding="utf-8")
            except PermissionError:
                if sys.platform != "win32" or time.monotonic() >= deadline:
                    raise
                time.sleep(0.002)

    def reader() -> None:
        while not stop.is_set():
            try:
                manifest = json.loads(read_pointer())
                generation = out / ".pages" / manifest["generation"]
                for name in ("graph.json", "graph.html", "GRAPH_TREE.html"):
                    assert (generation / name).read_bytes()
                callflows = list(generation.glob("*-callflow.html"))
                assert len(callflows) == 1 and callflows[0].read_bytes()
                data = json.loads((generation / "graph.json").read_text(encoding="utf-8"))
                assert isinstance(data.get("nodes"), list)
            except BaseException as exc:  # noqa: BLE001 - đẩy lỗi về luồng chính
                errors.append(exc)
                return

    thread = threading.Thread(target=reader, daemon=True)
    thread.start()
    try:
        conn = open_graph_db(out / "graph.db", read_only=True)
        try:
            store = GraphStore(conn)
            for _ in range(6):
                assert export_project_pages(store, root, root.name) == [], "reader không được làm hỏng lượt công bố"
        finally:
            conn.close()
    finally:
        stop.set()
        thread.join(10)
    assert not errors, errors
    assert not thread.is_alive()


@pytest.mark.parametrize("target", ["manifest", "top_level"])
def test_f3_replace_retries_transient_sharing_violation(tmp_path, monkeypatch, target):
    """F3: trên Windows, người đọc đang mở tệp đích làm `os.replace` bị từ chối trong chốc lát."""
    import nexgraph_engine.pipeline.pages as pages_mod

    real_replace = os.replace
    failures = 3

    def busy_replace(src, dest):
        nonlocal failures
        if failures:
            failures -= 1
            raise PermissionError(13, "Access is denied")
        real_replace(src, dest)

    monkeypatch.setattr(pages_mod, "_RETRY_REPLACE", True)
    monkeypatch.setattr(os, "replace", busy_replace)
    if target == "manifest":
        pages_mod._write_manifest(tmp_path, "a" * 32, ["graph.json"], stale=False)
        assert _manifest(tmp_path)["generation"] == "a" * 32
    else:
        src = tmp_path / "src.json"
        src.write_text("new", encoding="utf-8")
        dest = tmp_path / "graph.json"
        dest.write_text("old", encoding="utf-8")
        pages_mod._one_file(src, dest)
        assert dest.read_text(encoding="utf-8") == "new"
    assert failures == 0
    assert not list(tmp_path.glob(".*.tmp"))


@pytest.mark.parametrize("retry", [True, False])
def test_f3_replace_gives_up_and_keeps_old_manifest(tmp_path, monkeypatch, retry):
    """F3: từ chối kéo dài (hoặc ngoài Windows) vẫn báo lỗi, không đụng manifest cũ, không để lại tệp tạm."""
    import nexgraph_engine.pipeline.pages as pages_mod

    manifest = tmp_path / "pages.json"
    manifest.write_text("old", encoding="utf-8")
    attempts = 0

    def denied(_src, _dest):
        nonlocal attempts
        attempts += 1
        raise PermissionError(13, "Access is denied")

    monkeypatch.setattr(pages_mod, "_RETRY_REPLACE", retry)
    monkeypatch.setattr(pages_mod, "_REPLACE_TIMEOUT_SECONDS", 0.05)
    monkeypatch.setattr(os, "replace", denied)
    with pytest.raises(PermissionError):
        pages_mod._write_manifest(tmp_path, "a" * 32, ["graph.json"], stale=False)
    assert attempts > 1 if retry else attempts == 1
    assert manifest.read_text(encoding="utf-8") == "old"
    assert not list(tmp_path.glob(".*.tmp"))


def test_f3_graphify_stage_missing_tree_keeps_old_pages_and_marks_stale(tmp_path):
    """F3 trên đường công bố job Graphify: staging thiếu cây thì không công bố nửa bộ trang."""
    from nexgraph_engine.pipeline.job import publish_pipeline_artifacts

    out = tmp_path / "out"
    out.mkdir()
    (out / "graph.json").write_text('{"nodes": [{"id": "a"}]}', encoding="utf-8")
    (out / "graph.html").write_text("<html>old graph</html>", encoding="utf-8")
    (out / "GRAPH_TREE.html").write_text("<html>old tree</html>", encoding="utf-8")
    (out / "old-callflow.html").write_text("<html>old flow</html>", encoding="utf-8")
    before = {name: (out / name).read_bytes() for name in ("graph.json", "graph.html", "GRAPH_TREE.html", "old-callflow.html")}

    stage = tmp_path / "stage"
    stage.mkdir()
    (stage / "graph.json").write_text('{"nodes": [{"id": "b"}]}', encoding="utf-8")
    (stage / "graph.html").write_text("<html>new graph</html>", encoding="utf-8")
    (stage / "new-callflow.html").write_text("<html>new flow</html>", encoding="utf-8")
    (stage / "manifest.json").write_text("{}", encoding="utf-8")
    publish_pipeline_artifacts(stage, out)
    for name, data in before.items():
        assert (out / name).read_bytes() == data, f"{name} bị thay khi staged thiếu cây"
    assert (out / "manifest.json").is_file(), "manifest/cache vẫn được cập nhật"
    assert (out / ".pages.stale").is_file()
    assert (out / ".graph.json.stale").is_file()

    stage2 = tmp_path / "stage2"
    stage2.mkdir()
    (stage2 / "graph.json").write_text('{"nodes": [{"id": "c"}]}', encoding="utf-8")
    (stage2 / "graph.html").write_text("<html>new graph 2</html>", encoding="utf-8")
    (stage2 / "GRAPH_TREE.html").write_text("<html>new tree 2</html>", encoding="utf-8")
    (stage2 / "new-callflow.html").write_text("<html>new flow 2</html>", encoding="utf-8")
    publish_pipeline_artifacts(stage2, out)
    assert (out / "GRAPH_TREE.html").read_text(encoding="utf-8") == "<html>new tree 2</html>"
    assert not (out / ".pages.stale").exists() and not (out / ".graph.json.stale").exists()
    assert not (out / "old-callflow.html").exists(), "bộ cũ chỉ dọn sau khi bộ mới đầy đủ"


def _pages_store(db_path: Path, project_name: str, marker: str):
    conn = open_graph_db(db_path)
    store = GraphStore(conn)
    store.init_project(project_name, has_git=False)
    run_id = store.begin_run()
    store.add_file(run_id, FileRec(rel_path=f"{marker}.py", language="python", size=40, mtime=1, sha256="a" * 64))
    store.add_nodes([Node(id=f"{marker}.py#file", kind=NodeKind.FILE, label=f"{marker}.py",
                          qualified_name=f"{marker}.py", file=f"{marker}.py")])
    store.commit()
    return store


def test_f3_a_and_b_markers_in_all_four_files_and_failed_b_keeps_a(tmp_path, monkeypatch):
    """F3: bộ A/B có dấu hiệu riêng trong cả bốn tệp; dựng B lỗi giữ nguyên trọn bộ A."""
    from nexgraph_engine.pipeline.pages import export_project_pages

    root = tmp_path / "ab_markers"
    (root / ".nexgraph").mkdir(parents=True)
    store = _pages_store(root / ".nexgraph" / "graph.db", "Alpha", "alpha")
    try:
        assert export_project_pages(store, root, "Alpha") == []
    finally:
        store.conn.close()
    out = root / ".nexgraph"
    gen_a = json.loads((out / "pages.json").read_text(encoding="utf-8"))["generation"]
    alpha_files = sorted(p.name for p in (out / ".pages" / gen_a).iterdir())
    assert "Alpha-callflow.html" in alpha_files
    before = {name: (out / ".pages" / gen_a / name).read_bytes() for name in alpha_files}
    assert "Alpha" in (out / ".pages" / gen_a / "graph.json").read_text(encoding="utf-8")
    assert "Alpha" in (out / ".pages" / gen_a / "graph.html").read_text(encoding="utf-8")
    assert "Alpha" in (out / ".pages" / gen_a / "Alpha-callflow.html").read_text(encoding="utf-8")
    assert "Alpha" in (out / ".pages" / gen_a / "GRAPH_TREE.html").read_text(encoding="utf-8")

    import graphify.tree_html as vendor_tree

    monkeypatch.setattr(vendor_tree, "write_tree_html", lambda *a, **kw: (_ for _ in ()).throw(RuntimeError("tree boom")))
    conn = open_graph_db(out / "graph.db", read_only=True)
    try:
        failed = export_project_pages(GraphStore(conn), root, "Beta")
    finally:
        conn.close()
    assert failed and "GRAPH_TREE.html" in failed[0], failed
    assert json.loads((out / "pages.json").read_text(encoding="utf-8"))["generation"] == gen_a
    for name, data in before.items():
        assert (out / ".pages" / gen_a / name).read_bytes() == data, name
        assert (out / name).read_bytes() == data, f"top-level {name} bị trộn khi B lỗi"
    assert (out / ".pages.stale").is_file()

    monkeypatch.undo()
    conn = open_graph_db(out / "graph.db", read_only=True)
    try:
        assert export_project_pages(GraphStore(conn), root, "Beta") == []
    finally:
        conn.close()
    manifest = json.loads((out / "pages.json").read_text(encoding="utf-8"))
    assert manifest["generation"] != gen_a
    gen_b = out / ".pages" / manifest["generation"]
    names = sorted(p.name for p in gen_b.iterdir())
    assert "Beta-callflow.html" in names
    # Dấu hiệu Beta có trong cả bốn tệp của bộ mới.
    assert "Beta" in (gen_b / "graph.json").read_text(encoding="utf-8")
    assert "Beta" in (gen_b / "graph.html").read_text(encoding="utf-8")
    assert "Beta" in (gen_b / "Beta-callflow.html").read_text(encoding="utf-8")
    assert "Beta" in (gen_b / "GRAPH_TREE.html").read_text(encoding="utf-8")
    assert not (out / "Alpha-callflow.html").exists()
    assert not (out / ".pages.stale").exists()


def test_f3_older_build_finishing_after_newer_is_discarded(tmp_path, monkeypatch):
    """F3: tác vụ dựng cũ kết thúc sau tác vụ mới không được ghi đè bộ mới."""
    import nexgraph_engine.analysis.export.run as export_run
    from nexgraph_engine.pipeline.pages import export_project_pages

    root = tmp_path / "old_after_new"
    (root / ".nexgraph").mkdir(parents=True)
    store = _pages_store(root / ".nexgraph" / "graph.db", "Project", "shared")
    store.conn.close()
    out = root / ".nexgraph"
    real_write = export_run.write_pipeline_pages
    alpha_entered = threading.Event()
    release_alpha = threading.Event()

    def controlled(store_arg, out_arg, project_name, **kwargs):
        if project_name == "Alpha":
            alpha_entered.set()
            assert release_alpha.wait(15)
        return real_write(store_arg, out_arg, project_name, **kwargs)

    monkeypatch.setattr(export_run, "write_pipeline_pages", controlled)
    result: dict[str, list[str]] = {}

    def build_alpha() -> None:
        conn_a = open_graph_db(out / "graph.db", read_only=True)
        try:
            result["alpha"] = export_project_pages(GraphStore(conn_a), root, "Alpha")
        finally:
            conn_a.close()

    thread = threading.Thread(target=build_alpha)
    thread.start()
    assert alpha_entered.wait(15)
    conn_b = open_graph_db(out / "graph.db", read_only=True)
    try:
        assert export_project_pages(GraphStore(conn_b), root, "Beta") == []
    finally:
        conn_b.close()
    beta_generation = json.loads((out / "pages.json").read_text(encoding="utf-8"))["generation"]
    beta_bytes = {p.name: p.read_bytes() for p in (out / ".pages" / beta_generation).iterdir()}

    release_alpha.set()
    thread.join(15)
    assert not thread.is_alive()
    assert result["alpha"] == [], result
    assert json.loads((out / "pages.json").read_text(encoding="utf-8"))["generation"] == beta_generation
    for name, data in beta_bytes.items():
        if name.startswith("."):
            continue
        assert (out / ".pages" / beta_generation / name).read_bytes() == data, name
    assert (out / "Beta-callflow.html").is_file()
    assert not (out / "Alpha-callflow.html").exists()


def test_f3_empty_graph_reports_not_ready_then_rebuild_succeeds(tmp_path):
    """F3: đồ thị rỗng không công bố bộ trang; thêm dữ liệu rồi dựng lại thành công."""
    from nexgraph_engine.pipeline.pages import export_project_pages

    root = tmp_path / "empty_pages"
    (root / ".nexgraph").mkdir(parents=True)
    conn = open_graph_db(root / ".nexgraph" / "graph.db")
    try:
        store = GraphStore(conn)
        store.init_project("Empty", has_git=False)
        warnings = export_project_pages(store, root, "Empty")
        assert warnings and "rỗng" in warnings[0].lower(), warnings
    finally:
        conn.close()
    out = root / ".nexgraph"
    assert not (out / "graph.html").exists() and not (out / "graph.json").exists()
    assert (out / ".pages.stale").is_file()

    store = _pages_store(out / "graph.db", "Empty", "filled")
    try:
        assert export_project_pages(store, root, "Empty") == []
    finally:
        store.conn.close()
    assert (out / "graph.html").is_file() and (out / "graph.json").is_file()
    assert not (out / ".pages.stale").exists()


def _stage_bundle(stage: Path, marker: str) -> Path:
    stage.mkdir(parents=True, exist_ok=True)
    (stage / "graph.json").write_text(
        json.dumps({"project_name": marker, "nodes": [{"id": marker.lower(), "label": marker.lower()}]}),
        encoding="utf-8",
    )
    (stage / "graph.html").write_text(
        f"<!DOCTYPE html><html><head><title>{marker} — NexGraph</title></head><body>{marker}</body></html>",
        encoding="utf-8",
    )
    (stage / "GRAPH_TREE.html").write_text(
        f"<html><head><title>{marker}</title></head><body>{marker}</body></html>", encoding="utf-8",
    )
    (stage / f"{marker}-callflow.html").write_text(
        f"<html><head><title>{marker}</title></head><body>{marker}</body></html>", encoding="utf-8",
    )
    return stage


def _manifest(out: Path) -> dict:
    return json.loads((out / "pages.json").read_text(encoding="utf-8"))


def test_f3_graphify_publish_uses_manifest_switch_and_keeps_json_marker_on_copy_error(tmp_path, monkeypatch):
    """F3 đường Graphify thật: manifest B hoàn chỉnh; lỗi thay graph.html sau tree không trộn bộ đọc app."""
    import nexgraph_engine.pipeline.pages as pages_mod
    from nexgraph_engine.pipeline.job import publish_pipeline_artifacts

    out = tmp_path / "out"
    publish_pipeline_artifacts(_stage_bundle(tmp_path / "stage_a", "Alpha"), out)
    manifest_a = _manifest(out)["generation"]
    assert all("Alpha" in (out / ".pages" / manifest_a / name).read_text(encoding="utf-8")
               for name in ("graph.json", "graph.html", "GRAPH_TREE.html", "Alpha-callflow.html"))

    real_one = pages_mod._one_file

    def fail_html(src: Path, dest: Path) -> None:
        if dest.name == "graph.html":
            raise OSError("mô phỏng lỗi thay graph.html sau tree")
        real_one(src, dest)

    monkeypatch.setattr(pages_mod, "_one_file", fail_html)
    publish_pipeline_artifacts(_stage_bundle(tmp_path / "stage_b", "Beta"), out)
    manifest = _manifest(out)
    gen_b = manifest["generation"]
    assert gen_b != manifest_a
    names_b = sorted(p.name for p in (out / ".pages" / gen_b).iterdir())
    assert names_b == ["Beta-callflow.html", "GRAPH_TREE.html", "graph.html", "graph.json"]
    for name in names_b:
        assert "Beta" in (out / ".pages" / gen_b / name).read_text(encoding="utf-8"), name
    # Đường đọc của ứng dụng (manifest) là trọn bộ B, không trộn A.
    assert "Beta" in (out / "GRAPH_TREE.html").read_text(encoding="utf-8")
    assert "Alpha" in (out / "graph.html").read_text(encoding="utf-8")
    assert "Alpha" in (out / "graph.json").read_text(encoding="utf-8")
    assert (out / ".graph.json.stale").is_file(), "bản sao JSON cấp ngoài còn cũ nên MCP phải thấy stale"
    assert not (out / ".pages.stale").exists(), "bộ trang theo manifest đã chuyển thành công"

    monkeypatch.setattr(pages_mod, "_one_file", real_one)
    publish_pipeline_artifacts(_stage_bundle(tmp_path / "stage_c", "Gamma"), out)
    assert not (out / ".graph.json.stale").exists()
    assert not (out / ".pages.stale").exists()
    assert "Gamma" in (out / "graph.json").read_text(encoding="utf-8")
    assert "Gamma" in (out / "graph.html").read_text(encoding="utf-8")


def test_f3_manifest_write_failure_keeps_old_set_and_marks_both_stale(tmp_path, monkeypatch):
    import nexgraph_engine.pipeline.pages as pages_mod
    from nexgraph_engine.pipeline.job import publish_pipeline_artifacts

    out = tmp_path / "out_manifest_fail"
    publish_pipeline_artifacts(_stage_bundle(tmp_path / "stage_a", "Alpha"), out)
    manifest_a = _manifest(out)
    before = {p.name: p.read_bytes() for p in out.iterdir() if p.is_file()}

    def fail_manifest(*_args, **_kwargs):
        raise OSError("mô phỏng lỗi ghi manifest")

    monkeypatch.setattr(pages_mod, "_write_manifest", fail_manifest)
    publish_pipeline_artifacts(_stage_bundle(tmp_path / "stage_b", "Beta"), out)
    assert _manifest(out) == manifest_a
    assert not any(p.name != manifest_a["generation"] for p in (out / ".pages").iterdir() if p.is_dir())
    for name, data in before.items():
        assert (out / name).read_bytes() == data, name
    assert (out / ".pages.stale").is_file()
    assert (out / ".graph.json.stale").is_file()


def test_f3_top_level_json_copy_failure_keeps_json_stale_until_successful_retry(tmp_path, monkeypatch):
    import nexgraph_engine.pipeline.pages as pages_mod
    from nexgraph_engine.pipeline.pages import export_project_pages

    root = tmp_path / "json_copy_fail"
    (root / ".nexgraph").mkdir(parents=True)
    store = _pages_store(root / ".nexgraph" / "graph.db", "Project", "shared")
    try:
        assert export_project_pages(store, root, "Alpha") == []
        out = root / ".nexgraph"
        gen_a = _manifest(out)["generation"]
        real_one = pages_mod._one_file

        def fail_json(src: Path, dest: Path) -> None:
            if dest.name == "graph.json":
                raise OSError("mô phỏng lỗi cập nhật JSON cấp ngoài")
            real_one(src, dest)

        monkeypatch.setattr(pages_mod, "_one_file", fail_json)
        warnings = export_project_pages(store, root, "Beta")
        assert warnings, "phải báo cảnh báo bản sao cấp ngoài lỗi"
        manifest = _manifest(out)
        assert manifest["generation"] != gen_a
        assert (out / ".graph.json.stale").is_file(), "manifest đã đổi nhưng JSON cấp ngoài cũ vẫn phải stale"
        assert not (out / ".pages.stale").exists()
        assert "Alpha" in (out / "graph.json").read_text(encoding="utf-8")  # JSON cấp ngoài vẫn là bộ cũ
        monkeypatch.setattr(pages_mod, "_one_file", real_one)
        assert export_project_pages(store, root, "Gamma") == []
        assert not (out / ".graph.json.stale").exists()
        assert "Gamma" in (out / "graph.json").read_text(encoding="utf-8")
    finally:
        store.conn.close()


def test_f3_old_task_paused_before_manifest_does_not_overwrite_or_clear_new_warning(tmp_path, monkeypatch):
    import nexgraph_engine.analysis.export.run as export_run
    import nexgraph_engine.pipeline.pages as pages_mod
    from nexgraph_engine.pipeline.pages import export_project_pages

    root = tmp_path / "old_before_manifest"
    (root / ".nexgraph").mkdir(parents=True)
    store = _pages_store(root / ".nexgraph" / "graph.db", "Project", "shared")
    try:
        assert export_project_pages(store, root, "Base") == []
        out = root / ".nexgraph"
        base_manifest = _manifest(out)["generation"]
        base_bytes = {p.name: p.read_bytes() for p in (out / ".pages" / base_manifest).iterdir()}

        alpha_entered = threading.Event()
        release_alpha = threading.Event()
        real_manifest = pages_mod.commit_staged_pages

        def controlled_manifest(out_arg, seq, stage, names):
            if not alpha_entered.is_set():
                alpha_entered.set()
                assert release_alpha.wait(15)
            return real_manifest(out_arg, seq, stage, names)

        monkeypatch.setattr(pages_mod, "commit_staged_pages", controlled_manifest)
        real_write = export_run.write_pipeline_pages

        def fail_beta(store_arg, out_arg, project_name, **kwargs):
            if project_name == "Beta":
                raise RuntimeError("lượt mới dựng lỗi")
            return real_write(store_arg, out_arg, project_name, **kwargs)

        monkeypatch.setattr(export_run, "write_pipeline_pages", fail_beta)
        result: dict[str, list[str]] = {}

        def old_build() -> None:
            conn = open_graph_db(out / "graph.db", read_only=True)
            try:
                result["alpha"] = export_project_pages(GraphStore(conn), root, "Alpha")
            finally:
                conn.close()

        thread = threading.Thread(target=old_build)
        thread.start()
        assert alpha_entered.wait(15)
        # Lượt mới bắt đầu sau, dựng lỗi trước khi đổi manifest → ghi cảnh báo stale.
        beta_warnings = export_project_pages(store, root, "Beta")
        assert beta_warnings
        assert (out / ".pages.stale").is_file() and (out / ".graph.json.stale").is_file()
        release_alpha.set()
        thread.join(15)
        assert not thread.is_alive()
        assert result["alpha"] == []
        assert _manifest(out)["generation"] == base_manifest
        for name, data in base_bytes.items():
            assert (out / ".pages" / base_manifest / name).read_bytes() == data, name
        assert not any(p.name.startswith("Alpha-") for p in out.iterdir())
        # Tác vụ cũ không được xóa cảnh báo của lượt mới.
        assert (out / ".pages.stale").is_file()
        assert (out / ".graph.json.stale").is_file()
    finally:
        store.conn.close()


def test_f3_old_project_without_manifest_keeps_complete_top_level_and_marks_stale(tmp_path, monkeypatch):
    import nexgraph_engine.analysis.export.run as export_run
    from nexgraph_engine.pipeline.pages import export_project_pages

    root = tmp_path / "old_without_manifest"
    out = root / ".nexgraph"
    out.mkdir(parents=True)
    for name, marker in (("graph.json", "Alpha"), ("graph.html", "Alpha"), ("GRAPH_TREE.html", "Alpha"),
                         ("Alpha-callflow.html", "Alpha")):
        (out / name).write_text(f'{{"nodes": [], "marker": "{marker}"}}' if name.endswith(".json") else marker,
                                encoding="utf-8")
    before = {p.name: p.read_bytes() for p in out.iterdir() if p.is_file()}
    assert not (out / "pages.json").exists()

    real_write = export_run.write_pipeline_pages
    monkeypatch.setattr(export_run, "write_pipeline_pages",
                        lambda *a, **kw: (_ for _ in ()).throw(RuntimeError("dựng bộ B lỗi")))
    conn = open_graph_db(out / "graph.db") if (out / "graph.db").exists() else None
    if conn is None:
        # Tạo store tối thiểu nhưng không ghi tệp trang: lỗi dựng xảy ra trước khi đọc store.
        class _DummyStore:
            pass
        warnings = export_project_pages(_DummyStore(), root, "Beta")
    else:
        try:
            warnings = export_project_pages(GraphStore(conn), root, "Beta")
        finally:
            conn.close()
    assert warnings
    for name, data in before.items():
        assert (out / name).read_bytes() == data, name
    assert not (out / "pages.json").exists()
    assert (out / ".pages.stale").is_file() and (out / ".graph.json.stale").is_file()

    # Dựng lại thành công trên dự án cũ chưa có manifest: chuyển sang thế hệ mới, gỡ cảnh báo.
    monkeypatch.setattr(export_run, "write_pipeline_pages", real_write)
    store = _pages_store(out / "graph.db", "OldProject", "beta")
    try:
        assert export_project_pages(store, root, "Beta") == []
    finally:
        store.conn.close()
    manifest = _manifest(out)
    gen_dir = out / ".pages" / manifest["generation"]
    assert (gen_dir / "graph.json").is_file() and (gen_dir / "graph.html").is_file()
    assert "Beta" in (out / "graph.html").read_text(encoding="utf-8")
    assert not (out / ".pages.stale").exists() and not (out / ".graph.json.stale").exists()


def test_f3_app_dir_publish_uses_generation_and_keeps_stale_on_copy_error(tmp_path, monkeypatch):
    import nexgraph_engine.pipeline.pages as pages_mod
    from nexgraph_engine.pipeline.pages import export_project_pages

    root = tmp_path / "readonly_project"
    root.mkdir()
    out = tmp_path / "app_dir_out"
    out.mkdir()
    store = _pages_store(out / "graph.db", "AppDir", "alpha")
    try:
        assert export_project_pages(store, root, "Alpha", storage="app_dir", out_dir=out) == []
        manifest_a = _manifest(out)
        assert (out / ".pages" / manifest_a["generation"] / "graph.json").is_file()
        assert not (root / ".nexgraph").exists()

        real_one = pages_mod._one_file

        def fail_json(src: Path, dest: Path) -> None:
            if dest.name == "graph.json":
                raise OSError("lỗi JSON app_dir")
            real_one(src, dest)

        monkeypatch.setattr(pages_mod, "_one_file", fail_json)
        warnings = export_project_pages(store, root, "Beta", storage="app_dir", out_dir=out)
        assert warnings
        manifest = _manifest(out)
        assert manifest["generation"] != manifest_a["generation"]
        assert (out / ".graph.json.stale").is_file()
        assert not (out / ".pages.stale").exists()
        assert "Alpha" in (out / "graph.json").read_text(encoding="utf-8")
        assert not (root / ".nexgraph").exists()
    finally:
        store.conn.close()


def test_f3_graphify_does_not_expose_partial_first_set(tmp_path):
    from nexgraph_engine.pipeline.job import publish_pipeline_artifacts

    out = tmp_path / "out"
    out.mkdir()
    (out / "graph.html").write_text("incomplete", encoding="utf-8")
    stage = _stage_bundle(tmp_path / "stage", "New")
    (stage / "graph.json").unlink()
    publish_pipeline_artifacts(stage, out)
    assert not (out / "graph.html").exists()
    assert (out / ".pages.stale").is_file()


def test_f3_old_writer_resuming_after_manifest_cannot_roll_back_json(tmp_path, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor

    import nexgraph_engine.pipeline.pages as pages
    from nexgraph_engine.pipeline.job import publish_pipeline_artifacts

    out = tmp_path / "out"
    switched = threading.Event()
    resume = threading.Event()
    copy_files = pages._publish_top_level
    second_started = threading.Event()

    def pause_after_switch(directory, generation, names):
        if "Alpha-callflow.html" in names:
            switched.set()
            assert resume.wait(10)
        return copy_files(directory, generation, names)

    def publish_beta():
        second_started.set()
        publish_pipeline_artifacts(tmp_path / "b", out)

    monkeypatch.setattr(pages, "_publish_top_level", pause_after_switch)
    _stage_bundle(tmp_path / "b", "Beta")
    with ThreadPoolExecutor(max_workers=2) as pool:
        older = pool.submit(publish_pipeline_artifacts, _stage_bundle(tmp_path / "a", "Alpha"), out)
        try:
            assert switched.wait(10)
            newer = pool.submit(publish_beta)
            assert second_started.wait(10)
            assert pages._EXPORT_LOCK.locked()
            assert (out / ".graph.json.stale").is_file()
            assert "Alpha-callflow.html" in _manifest(out)["files"]
        finally:
            resume.set()
        older.result()
        newer.result()
    manifest = _manifest(out)
    for name in manifest["files"]:
        assert (out / name).read_bytes() == (out / ".pages" / manifest["generation"] / name).read_bytes()
    assert "Beta" in (out / "graph.json").read_text(encoding="utf-8")
    assert not (out / ".graph.json.stale").exists()
