"""NG-PIPE-2: job lập chỉ mục dùng pipeline vendor; cờ `NEXGRAPH_PIPELINE=legacy` giữ đường cũ."""
import shutil
import time
from pathlib import Path

import pytest

from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.storage.store.graph_store import GraphStore

FIXTURES = Path(__file__).parents[1] / "fixtures"


@pytest.fixture
def pipeline_root(tmp_path):
    """Fixture Python/TS nhỏ — vendor hỗ trợ cả hai ngôn ngữ nên đồ thị không rỗng."""
    root = tmp_path / "Đồ án" / "pipeline app"
    shutil.copytree(FIXTURES / "graphify_import_app", root)
    return root


def test_index_job_uses_pipeline(api, pipeline_root, monkeypatch):
    monkeypatch.setenv("NEXGRAPH_PIPELINE", "graphify")
    p = api.open(pipeline_root)

    job = api.index(p["project_id"], timeout=180)

    assert job["state"] == "done", job
    assert job["result"]["pipeline"] == "graphify" and job["result"]["fallback_reason"] is None
    assert job["result"]["nodes"] >= 4 and job["result"]["edges"] >= 3
    out = pipeline_root / ".nexgraph"
    assert (out / "graph.html").is_file()
    assert (out / "GRAPH_TREE.html").is_file()
    assert len(list(out.glob("*-callflow.html"))) == 1

    stats = api.get(f"/v1/projects/{p['project_id']}/stats").json()
    assert stats["nodes_by_kind"]["function"] >= 2

    # graph.db có đúng nút do bộ nạp #67 sinh (`<id vendor>#<kind>`, nút tệp theo `ids.file_node_id`).
    conn = open_graph_db(pipeline_root / ".nexgraph" / "graph.db")
    try:
        store = GraphStore(conn)
        assert store.get_node("app_greet#function") is not None
        assert store.get_node("app.py#file") is not None
    finally:
        conn.close()


def test_job_publishes_step_progress_without_vendor_lines(api, pipeline_root, monkeypatch):
    """Job báo tiến độ theo bước; dòng thô của vendor ở lại `vendor_warnings`, không thành `message`."""
    monkeypatch.setenv("NEXGRAPH_PIPELINE", "graphify")
    p = api.open(pipeline_root)
    sub = api.app.state.services.bus.subscribe()
    try:
        job = api.index(p["project_id"], timeout=180)
        events = []
        while (event := sub.get(timeout=0.05)) is not None:
            events.append(event)
    finally:
        sub.close()
    assert job["state"] == "done"
    progress = [event for event in events if event["type"] == "job_progress"]
    from nexgraph_engine.pipeline.job import STEP_MESSAGES
    # Chỉ còn câu NexGraph tự đặt; không dòng nào của vendor (vd. "AST extraction") lọt vào.
    allowed = {*STEP_MESSAGES, "Đang nạp đồ thị vào chỉ mục"}
    seen_messages = {event.get("message") for event in progress if event.get("message")}
    assert seen_messages <= allowed and seen_messages >= {STEP_MESSAGES[0], "Đang nạp đồ thị vào chỉ mục"}
    assert sorted({event["files_done"] for event in progress if event["state"] == "structure"}) == [0, 1]
    assert job["result"]["vendor_warnings"], "log vendor vẫn được giữ trong kết quả job"
    # [N2-E2-vendor-warn] Log vendor đi qua API/MCP: không mang đường dẫn tuyệt đối của dự án hay thư mục nhà.
    joined = "\n".join(job["result"]["vendor_warnings"])
    assert str(pipeline_root) not in joined and str(pipeline_root.resolve()) not in joined
    assert str(Path.home()) not in joined
    states = {event["state"] for event in events if event["type"] == "job_progress"}
    assert {"structure", "resolve", "done"} <= states


def test_legacy_flag_keeps_old_extractor(api, copy_fixture, monkeypatch):
    monkeypatch.setenv("NEXGRAPH_PIPELINE", "legacy")
    root = copy_fixture("bookstore_app")

    job = api.index(api.open(root)["project_id"])

    assert job["state"] == "done", job
    assert job["result"]["pipeline"] == "legacy" and job["result"]["fallback_reason"] == "env_legacy"
    stats = api.get(f"/v1/projects/{job['project_id']}/stats").json()
    assert stats["nodes_by_kind"]["widget"] == 3  # Dart: chỉ bộ trích xuất cũ hiểu
    # P2 & P3: đường nhóm cũng dựng đủ graph.html, *-callflow.html, graph.json và GRAPH_TREE.html từ SQLite.
    out = root / ".nexgraph"
    assert (out / "graph.html").is_file()
    assert (out / "graph.json").is_file()
    assert (out / "GRAPH_TREE.html").is_file()
    assert len(list(out.glob("*-callflow.html"))) == 1


def test_pipeline_maps_ignore_dirs_to_vendor_excludes(api, pipeline_root, monkeypatch):
    """Thư mục NexGraph luôn bỏ (`third_party`, `vendor`…) và mẫu người dùng chọn phải được vendor tôn trọng."""
    monkeypatch.setenv("NEXGRAPH_PIPELINE", "graphify")
    vendored = pipeline_root / "engine" / "third_party" / "lib"
    vendored.mkdir(parents=True)
    (vendored / "vendored.py").write_text("def vendored_helper():\n    return 1\n", encoding="utf-8")
    private = pipeline_root / "private"
    private.mkdir()
    (private / "secret.py").write_text("def secret_helper():\n    return 2\n", encoding="utf-8")
    p = api.open(pipeline_root)

    r = api.post(f"/v1/projects/{p['project_id']}/index", json={"exclude": ["private"]})
    assert r.status_code == 202, r.text
    job_id = r.json()["job_id"]
    job: dict = {}
    for _ in range(3000):
        job = api.get(f"/v1/jobs/{job_id}").json()
        if job["state"] in ("done", "error", "cancelled"):
            break
        time.sleep(0.02)

    assert job["state"] == "done", job
    conn = open_graph_db(pipeline_root / ".nexgraph" / "graph.db")
    try:
        files = {row[0] for row in conn.execute("SELECT duong_dan_tuong_doi FROM tep")}
    finally:
        conn.close()
    assert "app.py" in files
    assert not any(path.startswith("engine/third_party/") for path in files)
    assert not any(path.startswith("private/") for path in files)


def test_subdir_index_falls_back_to_legacy(api, copy_fixture, monkeypatch):
    """Pipeline vendor chỉ quét cả gốc: lập chỉ mục thư mục con giữ đường cũ và báo lý do."""
    monkeypatch.setenv("NEXGRAPH_PIPELINE", "graphify")
    root = copy_fixture("bookstore_app")
    p = api.open(root)
    r = api.post(f"/v1/projects/{p['project_id']}/index", json={"subdir": "lib"})
    assert r.status_code == 202, r.text
    job = api.get(f"/v1/jobs/{r.json()['job_id']}").json()
    for _ in range(600):
        job = api.get(f"/v1/jobs/{r.json()['job_id']}").json()
        if job["state"] in ("done", "error", "cancelled"):
            break
    assert job["state"] == "done", job
    assert job["result"]["pipeline"] == "legacy" and job["result"]["fallback_reason"] == "subdir"


def _index_with(api, pid, body):
    r = api.post(f"/v1/projects/{pid}/index", json=body)
    assert r.status_code == 202, r.text
    for _ in range(1800):
        job = api.get(f"/v1/jobs/{r.json()['job_id']}").json()
        if job["state"] in ("done", "error", "cancelled"):
            return job
        time.sleep(0.1)
    raise AssertionError("job không kết thúc")


def test_refresh_follows_path_of_last_full_index(api, pipeline_root, monkeypatch):
    """[N2-E2-legacy-mix] Lần đầy đủ gần nhất chạy legacy (fallback) thì refresh cũng legacy, dù graph.json
    của lần pipeline trước vẫn còn; trộn hai đường làm nhãn lẫn `greet`/`greet()`."""
    monkeypatch.setenv("NEXGRAPH_PIPELINE", "graphify")
    pid = api.open(pipeline_root)["project_id"]
    assert api.index(pid, timeout=180)["result"]["pipeline"] == "graphify"

    job = _index_with(api, pid, {"include_docs": True})
    assert job["state"] == "done" and job["result"]["pipeline"] == "legacy", job
    assert (pipeline_root / ".nexgraph" / "graph.json").is_file()
    (pipeline_root / "app.py").write_text((pipeline_root / "app.py").read_text(encoding="utf-8") + "\n\ndef added():\n    return 1\n", encoding="utf-8")
    body = api.post(f"/v1/projects/{pid}/refresh").json()
    assert body["status"] == "ok" and body["pipeline"] != "graphify", body

    job = _index_with(api, pid, {"include_docs": False})
    assert job["result"]["pipeline"] == "graphify", job
    (pipeline_root / "app.py").write_text((pipeline_root / "app.py").read_text(encoding="utf-8") + "\n\ndef added_again():\n    return 2\n", encoding="utf-8")
    assert api.post(f"/v1/projects/{pid}/refresh").json()["pipeline"] == "graphify"


def test_flutter_project_defaults_to_treesitter_dart_and_skips_native_runners(api, copy_fixture, monkeypatch):
    """Dự án Flutter ở chế độ mặc định (`NEXGRAPH_PIPELINE=graphify`) tự dùng Tree-sitter Dart:
    có đủ `widget`, `CALLS`, `Flows`, `TESTED_BY`, bỏ boilerplate native (`windows/`, `android/`), và
    refresh tăng dần sau khi sửa `.dart` đi tiếp đúng đường đó.
    """
    monkeypatch.setenv("NEXGRAPH_PIPELINE", "graphify")
    root = copy_fixture("bookstore_app")
    # Thêm tệp runner native giống cấu trúc thật do `flutter create` sinh ra.
    win_dir = root / "windows" / "runner"
    win_dir.mkdir(parents=True)
    (win_dir / "flutter_window.cpp").write_text("int wWinMain() { return 0; }\n", encoding="utf-8")
    and_dir = root / "android" / "app"
    and_dir.mkdir(parents=True)
    (and_dir / "MainActivity.kt").write_text("class MainActivity {}\n", encoding="utf-8")

    pid = api.open(root)["project_id"]
    job = api.index(pid, timeout=180)

    assert job["state"] == "done", job
    assert job["result"]["pipeline"] == "legacy"
    assert job["result"]["fallback_reason"] == "dart"

    stats = api.get(f"/v1/projects/{pid}/stats").json()
    assert stats["nodes_by_kind"].get("widget", 0) == 3
    assert stats["edges_by_type"].get("CALLS", 0) > 0
    assert stats["edges_by_type"].get("TESTED_BY", 0) > 0

    flows = api.get(f"/v1/projects/{pid}/flows").json()
    assert flows["total"] > 0
    assert not any("wWinMain" in (f.get("name") or "") for f in flows["flows"])

    conn = open_graph_db(root / ".nexgraph" / "graph.db")
    try:
        files = {row[0] for row in conn.execute("SELECT duong_dan_tuong_doi FROM tep")}
    finally:
        conn.close()
    assert any(path.startswith("lib/") for path in files)
    assert not any(path.startswith(("windows/", "android/")) for path in files)

    # Sửa 1 tệp Dart và gọi refresh: phải tiếp tục đường Tree-sitter (không trộn pipeline vendor).
    main_dart = root / "lib" / "main.dart"
    main_dart.write_text(main_dart.read_text(encoding="utf-8") + "\nvoid addedFlutterHelper() {}\n", encoding="utf-8")
    ref = api.post(f"/v1/projects/{pid}/refresh").json()
    assert ref["status"] == "ok" and ref["changed"] >= 1 and ref["pipeline"] != "graphify", ref
