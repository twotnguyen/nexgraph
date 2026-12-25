"""ENG-07: lỗi trên đường người dùng thấy phải tới được người dùng, không im lặng.

Tệp không đọc được trước đây chỉ ghi vào bảng `loi_phan_tich`; job vẫn báo "done" nên app không có gì để hiện.
Nay số tệp lỗi đi theo `ProgressEvent` cuối (thành `job.message`), và lần lập chỉ mục mà **không đọc được tệp
nào** kết thúc ở trạng thái lỗi thay vì công bố đồ thị rỗng.
"""
import os
import threading

import pytest

from nexgraph_engine.core.ids import file_node_id
from nexgraph_engine.pipeline import legacy_indexer as indexer_module
from nexgraph_engine.indexing.index.events import EventBus
from nexgraph_engine.pipeline.legacy_indexer import ExtractedFile, Indexer, ProgressEvent, RunResult
from nexgraph_engine.pipeline.job_manager import JobManager
from nexgraph_engine.indexing.index.scan import scan_project
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import FileRec, Node

unreadable_only = pytest.mark.skipif(os.name == "nt" or (hasattr(os, "geteuid") and os.geteuid() == 0),
                                     reason="chmod 000 không chặn được trên Windows/root")

FILES = {
    "a.py": "def a():\n    return 1\n",
    "b.py": "def b():\n    return 2\n",
    "c.py": "def c():\n    return 3\n",
}


def _write(root):
    for rel, text in FILES.items():
        (root / rel).write_text(text, encoding="utf-8")


def _broken(monkeypatch, names):
    real = indexer_module.extract_file

    def fake(root, f, **kw):
        if f.rel_path in names:
            rec = FileRec(f.rel_path, f.language, f.size, f.mtime, "0" * 64, f.is_test)
            node = Node(id=file_node_id(f.rel_path), kind=NodeKind.FILE, label=f.rel_path,
                        qualified_name=f.rel_path, file=f.rel_path, is_test=f.is_test)
            return ExtractedFile(rec, [node], [], [], {}, [("read", f"Không đọc được tệp: {f.rel_path}")])
        return real(root, f, **kw)

    monkeypatch.setattr(indexer_module, "extract_file", fake)


def _run(root, tmp_path, events):
    store = GraphStore(open_graph_db(tmp_path / "g.db"))
    store.init_project("p", has_git=False)
    result = Indexer(store, root, on_progress=events.append, cancel=threading.Event()).run()
    return result


def test_partial_read_failure_is_reported_in_done_event(tmp_path, monkeypatch):
    root = tmp_path / "src"
    root.mkdir()
    _write(root)
    _broken(monkeypatch, {"b.py"})
    events: list[ProgressEvent] = []
    result = _run(root, tmp_path, events)

    assert result.state == "hoan_tat"
    final = events[-1]
    assert final.state == "done"
    assert final.message and "1 tệp" in final.message and "b.py" in final.message


def test_clean_run_keeps_done_message_empty(tmp_path):
    root = tmp_path / "src"
    root.mkdir()
    _write(root)
    events: list[ProgressEvent] = []
    result = _run(root, tmp_path, events)
    assert result.state == "hoan_tat" and events[-1].state == "done" and events[-1].message is None


def test_nothing_readable_fails_the_run(tmp_path, monkeypatch):
    root = tmp_path / "src"
    root.mkdir()
    _write(root)
    _broken(monkeypatch, set(FILES))
    events: list[ProgressEvent] = []
    result = _run(root, tmp_path, events)

    assert result.state == "loi"
    assert events[-1].state == "error"
    assert events[-1].message and "3 tệp" in events[-1].message


class WarningIndexer(Indexer):
    """Indexer giả: chỉ phát sự kiện cuối kèm cảnh báo để kiểm job.message."""

    def run(self) -> RunResult:
        self.on_progress(ProgressEvent("done", 1, 1, "1 tệp không đọc được"))
        return RunResult(1, "hoan_tat", 1, 0, 0, 0.0)


def test_job_payload_carries_the_warning_message(tmp_path, copy_fixture):
    from nexgraph_engine.storage.store.projects import ProjectRegistry

    registry = ProjectRegistry(tmp_path / "appdata")
    info = registry.open_project(copy_fixture("py_mini"))
    manager = JobManager(registry, EventBus(), indexer_cls=WarningIndexer)
    try:
        job_id = manager.start_index(info.project_id)
        job = None
        for _ in range(2000):
            job = manager.get(job_id)
            if job["state"] in ("done", "error", "cancelled"):
                break
            threading.Event().wait(0.01)
        assert job["state"] == "done"
        assert job["message"] == "1 tệp không đọc được"
    finally:
        manager.shutdown()


def _run_indexer(root, tmp_path, events):
    store = GraphStore(open_graph_db(tmp_path / "g.db"))
    store.init_project("p", has_git=False)
    indexer = Indexer(store, root, on_progress=events.append, cancel=threading.Event())
    return indexer.run(), indexer


@unreadable_only
def test_unreadable_directory_is_reported_not_silently_skipped(tmp_path):
    """A1 F6: thư mục chmod 000 bị bỏ qua im lặng — phải thành cảnh báo, index vẫn xong."""
    root = tmp_path / "src"
    root.mkdir()
    (root / "a.py").write_text("def a():\n    return 1\n", encoding="utf-8")
    secret = root / "secret"
    secret.mkdir()
    (secret / "b.py").write_text("def b():\n    return 2\n", encoding="utf-8")
    secret.chmod(0)
    try:
        events: list[ProgressEvent] = []
        result, indexer = _run_indexer(root, tmp_path, events)
        assert result.state == "hoan_tat"
        assert indexer.unreadable_paths == ["secret"]
        final = events[-1]
        assert final.state == "done" and final.message and "secret" in final.message

        scan = scan_project(root)
        assert scan.files == 1 and scan.unreadable == ["secret"]
    finally:
        secret.chmod(0o755)


@unreadable_only
def test_index_job_result_carries_unreadable_paths(tmp_path):
    """A1 F6: kết quả job index có trường ổn định để desktop hiện cảnh báo."""
    from nexgraph_engine.storage.store.projects import ProjectRegistry

    root = tmp_path / "proj"
    root.mkdir()
    (root / "a.py").write_text("def a():\n    return 1\n", encoding="utf-8")
    locked = root / "locked"
    locked.mkdir()
    (locked / "b.py").write_text("def b():\n    return 2\n", encoding="utf-8")
    locked.chmod(0)
    registry = ProjectRegistry(tmp_path / "appdata")
    info = registry.open_project(root)
    manager = JobManager(registry, EventBus())
    try:
        job_id = manager.start_index(info.project_id)
        job = None
        for _ in range(3000):
            job = manager.get(job_id)
            if job["state"] in ("done", "error", "cancelled"):
                break
            threading.Event().wait(0.01)
        assert job["state"] == "done", job
        assert job["result"]["unreadable_paths"] == ["locked"]
        assert job["result"]["unreadable_count"] == 1
        assert "locked" in (job["message"] or "")
    finally:
        manager.shutdown()
        locked.chmod(0o755)


def test_coverage_separates_files_from_calls(tmp_path):
    """A03: tách kiểm kê từng tệp (candidates, included, partial, excluded, unindexed, skipped, failed)
    khỏi tham chiếu chưa giải (`unresolved_refs`), và không tính phần trăm khi `candidates <= 0`."""
    from nexgraph_engine.analysis.query.contracts import stats_json

    root = tmp_path / "cov_proj"
    root.mkdir()
    (root / "good.py").write_text("def run():\n    return dynamic_unknown_call()\n", encoding="utf-8")
    (root / "partial.py").write_text("def ok_sym():\n    return 1\n\ndef broken(:\n    pass\n", encoding="utf-8")
    (root / "clean.py").write_text("def helper():\n    return 2\n", encoding="utf-8")
    (root / "ignored.py").write_text("def skipped_fn():\n    return 3\n", encoding="utf-8")

    store = GraphStore(open_graph_db(tmp_path / "g.db"))
    try:
        store.init_project("cov_proj", has_git=False)
        res = Indexer(
            store,
            root,
            on_progress=lambda _e: None,
            cancel=threading.Event(),
            exclude=["ignored.py"],
        ).run()
        assert res.state == "hoan_tat"

        stats = stats_json(store, root)
        cov = stats["coverage"]
        assert cov["candidates"] == 4
        assert cov["included"] == 3
        assert cov["partial"] == 1
        assert cov["excluded"] == 1
        assert cov["unindexed"] == 0
        assert cov["failed"] == 0
        assert cov["unresolved_refs"] >= 1
        assert cov["coverage_pct"] == 75.0

        # Thêm tệp chưa index trên đĩa -> unindexed tăng, đi vào unmapped_files
        (root / "unindexed.py").write_text("def later():\n    return 4\n", encoding="utf-8")
        stats2 = stats_json(store, root)
        assert stats2["coverage"]["candidates"] == 5
        assert stats2["coverage"]["unindexed"] == 1
        assert "unindexed.py" in stats2["unmapped_files"]

        # Đếm phần trăm trả None khi candidates <= 0 (dự án rỗng)
        empty_root = tmp_path / "empty_proj"
        empty_root.mkdir()
        empty_store = GraphStore(open_graph_db(tmp_path / "empty.db"))
        try:
            empty_store.init_project("empty", has_git=False)
            Indexer(empty_store, empty_root, on_progress=lambda _e: None, cancel=threading.Event()).run()
            empty_cov = stats_json(empty_store, empty_root)["coverage"]
            assert empty_cov["candidates"] == 0
            assert empty_cov["coverage_pct"] is None
        finally:
            empty_store.conn.close()
    finally:
        store.conn.close()


def test_partial_extraction_stored_and_surfaced_across_query_surfaces(api, tmp_path):
    """A03: `parse_partial` lưu JSON có cấu trúc (và tương thích chuỗi cũ), hiện `partial_extraction`
    trên `get_node_json`, `vendor_text get_node`, `locate_json`, `read_code`, `search`/`find` và `nexgraph_explore`."""
    import json
    from nexgraph_engine.analysis.query.context import locate_json
    from nexgraph_engine.analysis.query.contracts import get_node_json, read_code, search_json
    from nexgraph_engine.analysis.query.explore import explore
    from nexgraph_engine.interfaces.mcp.server import build_server
    from nexgraph_engine.storage.store.projects import ProjectRegistry
    from support import call, payload

    root = tmp_path / "partial_proj"
    root.mkdir()
    (root / "partial.py").write_text("def ok_sym():\n    return 1\n\ndef broken(:\n    pass\n", encoding="utf-8")
    (root / "clean.py").write_text("def clean_fn():\n    return 2\n", encoding="utf-8")

    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    db_path = root / ".nexgraph" / "graph.db"
    conn = open_graph_db(db_path)
    try:
        store = GraphStore(conn)
        row = conn.execute(
            "SELECT l.chi_tiet FROM loi_phan_tich l JOIN tep t ON t.ma_tep = l.ma_tep"
            " WHERE t.duong_dan_tuong_doi = 'partial.py' AND l.loai = 'parse_partial'"
        ).fetchone()
        assert row is not None
        detail = json.loads(row[0])
        assert detail["error_line"] == 4
        assert detail["symbols_extracted"] >= 1
        assert detail["language"] == "python"
        assert detail["phase"] == "ast"
        assert detail["message"]

        node_id = "partial.py::ok_sym#function"
        node_out = get_node_json(store, node_id)
        assert node_out["partial_extraction"]["error_line"] == 4
        assert node_out["partial_extraction"]["symbols_extracted"] >= 1
        assert "trích xuất một phần" in node_out["partial_extraction"]["warning"].lower()

        # Tệp sạch không có trường partial_extraction
        clean_node = get_node_json(store, "clean.py::clean_fn#function")
        assert "partial_extraction" not in clean_node

        loc_out = locate_json(store, "partial.py", 1)
        assert loc_out["partial_extraction"]["error_line"] == 4

        code_out = read_code(store, root, "partial.py", 1, 5)
        assert code_out["partial_extraction"]["error_line"] == 4

        search_out = search_json(store, "ok_sym", None, 10)
        assert search_out and search_out[0]["partial_extraction"]["error_line"] == 4

        exp_out = explore(store, root, "ok_sym")
        assert "partial.py" in exp_out["partial_extractions"]
        assert exp_out["items"][0]["partial_extraction"]["error_line"] == 4

        # Tương thích ngược với dòng chi_tiet dạng chuỗi văn bản cũ
        conn.execute(
            "UPDATE loi_phan_tich SET chi_tiet = 'Cú pháp lỗi tại dòng 9' WHERE loai = 'parse_partial'"
        )
        conn.commit()
        legacy_out = get_node_json(store, node_id)
        assert legacy_out["partial_extraction"]["error_line"] == 9
        assert legacy_out["partial_extraction"]["symbols_extracted"] >= 1

        # Khôi phục JSON để kiểm MCP (bao gồm cả explore markdown)
        conn.execute("UPDATE loi_phan_tich SET chi_tiet = ? WHERE loai = 'parse_partial'", (row[0],))
        conn.commit()
    finally:
        conn.close()

    srv = build_server(root, api.app.state.services.data_dir)
    md = call(srv, "nexgraph_explore", {"query": "ok_sym", "format": "markdown"})
    assert md.isError is False and "Tệp trích xuất một phần" in md.content[0].text
    found = payload(call(srv, "find", {"query": "ok_sym", "kind": "function"}))
    assert found[0]["partial_extraction"]["error_line"] == 4

    # Nhánh vendor_text get_node khi có .nexgraph/graph.json + mốc compat
    graph_json = root / ".nexgraph" / "graph.json"
    graph_json.write_text(json.dumps({
        "nodes": [
            {"id": "partial_py", "label": "partial.py", "source_file": "partial.py", "file_type": "code"},
            {"id": "partial_ok_sym", "label": "ok_sym()", "source_file": "partial.py",
             "source_location": "L1", "_callable": True},
        ],
        "links": [
            {"source": "partial_py", "target": "partial_ok_sym", "relation": "contains"},
        ],
    }), encoding="utf-8")
    (root / ".nexgraph" / "legacy-build").unlink(missing_ok=True)
    reg = ProjectRegistry(tmp_path / "appdata2")
    reg.open_project(root)
    srv_vendor = build_server(root, tmp_path / "appdata2")
    vnode = call(srv_vendor, "get_node", {"label": "ok_sym()"})
    assert vnode.isError is False
    assert "Partial extraction:" in vnode.content[0].text
    assert "trích xuất một phần" in vnode.content[0].text.lower()


def test_stats_json_surfaces_unreadable_dirs_and_parse_error_fields(tmp_path, monkeypatch):
    """Thư mục không đọc được trong `discover` phải hiện cảnh báo & `parse_errors`, không thổi phồng `coverage_pct`,
    và mọi mục `parse_errors['files']` đều có cả `line` & `message` lẫn `error_line` & `detail`."""
    from nexgraph_engine.analysis.query import contracts as q_contracts
    from nexgraph_engine.analysis.query.contracts import stats_json

    root = tmp_path / "err_fields_proj"
    root.mkdir()
    (root / "partial.py").write_text("def ok():\n    return 1\n\ndef bad(:\n    pass\n", encoding="utf-8")

    store = GraphStore(open_graph_db(tmp_path / "g_err.db"))
    try:
        store.init_project("err_fields_proj", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat"

        base_stats = stats_json(store, root)
        err_items = base_stats["parse_errors"]["files"]
        assert err_items
        assert err_items[0]["line"] == 4
        assert err_items[0]["error_line"] == 4
        assert isinstance(err_items[0]["message"], str) and err_items[0]["message"]
        assert err_items[0]["detail"]

        real_discover = q_contracts.discover

        def discover_with_unreadable(*args, **kwargs):
            unreadable = kwargs.get("unreadable")
            if isinstance(unreadable, list):
                unreadable.append("locked_dir")
            return real_discover(*args, **kwargs)

        monkeypatch.setattr(q_contracts, "discover", discover_with_unreadable)
        unreadable_stats = stats_json(store, root)
        cov = unreadable_stats["coverage"]
        assert cov["candidates"] is None
        assert cov["coverage_pct"] is None
        assert cov["unreadable_paths"] == ["locked_dir"]
        assert cov["warnings"] and "locked_dir" in cov["warnings"][0]
        assert unreadable_stats["parse_errors"]["by_kind"]["read"] == 1
        assert any(
            item["file"] == "locked_dir" and item["line"] is None and item["message"]
            for item in unreadable_stats["parse_errors"]["files"]
        )
    finally:
        store.conn.close()
