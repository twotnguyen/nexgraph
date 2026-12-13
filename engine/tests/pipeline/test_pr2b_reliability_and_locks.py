"""Hồi quy cho PR 2B (`fix/engine-reliability-and-locks`):
BUG-04/ENG-08, ENG-04, ENG-06, ENG-09, BUG-06, BUG-07, BUG-08.
"""
from __future__ import annotations

import json
import os
import shutil
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

import anyio
import pytest
from mcp.shared.memory import create_connected_server_and_client_session

from nexgraph_engine.analysis import memory
from nexgraph_engine.analysis.changes import freshness as freshness_mod
from nexgraph_engine.analysis.query.contracts import MAX_CODE_FILE_BYTES, read_code
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.analysis.semantic.chunks import Sources
from nexgraph_engine.analysis.semantic.run import Request as SemanticRequest
from nexgraph_engine.analysis.semantic.run import make_work
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.schema import db as db_mod
from nexgraph_engine.core.schema.db import UnsafeDatabasePathError, open_graph_db
from nexgraph_engine.core.schema.enums import NodeKind, Origin
from nexgraph_engine.core.tasks import TaskCancelled, TaskContext
from nexgraph_engine.indexing.index.pipeline_state import (
    GRAPHIFY_COMPAT,
    LEGACY_BUILD,
    built_with_legacy,
    is_compat_build,
    write_build_markers,
)
from nexgraph_engine.interfaces.mcp.server import build_server
from nexgraph_engine.pipeline import job as pipeline_job
from nexgraph_engine.pipeline import refresh as pipeline_refresh
from nexgraph_engine.pipeline import runner as pipeline_runner
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import FileRec, Node
from nexgraph_engine.storage.store.publication import graph_writer
from support import call, payload

FIXTURES = Path(__file__).parents[1] / "fixtures"


# ---------------------------------------------------------------------------
# BUG-04 / ENG-08: semantic thả khoá graph_writer khi chờ LLM (đường A & B)
# ---------------------------------------------------------------------------
def _index_docs_project(api, copy_fixture):
    root = copy_fixture("docs_app")
    pid = api.open(root)["project_id"]
    r = api.post(f"/v1/projects/{pid}/index", json={"include_docs": True})
    assert r.status_code == 202
    job_id = r.json()["job_id"]
    deadline = time.time() + 90
    while time.time() < deadline:
        job = api.get(f"/v1/jobs/{job_id}").json()
        if job["state"] in ("done", "error", "cancelled"):
            assert job["state"] == "done", job
            return pid, root
        time.sleep(0.02)
    raise AssertionError("index timeout")


def test_semantic_path_a_releases_graph_writer_while_waiting_llm(api, copy_fixture):
    pid, _root = _index_docs_project(api, copy_fixture)
    r = api.client.put(
        f"/v1/projects/{pid}/ai",
        headers=api.headers,
        json={"enabled": True, "transport": "app", "model": "m"},
    )
    assert r.status_code == 200

    start = api.post(f"/v1/projects/{pid}/semantic", json={"targets": "docs", "transport": {"kind": "app"}})
    assert start.status_code == 202
    job_id = start.json()["job_id"]

    deadline = time.time() + 60
    while time.time() < deadline:
        st = api.get(f"/v1/jobs/{job_id}").json()
        if st["state"] == "waiting_llm":
            break
        time.sleep(0.02)
    else:
        raise AssertionError("job không vào waiting_llm")

    # Trong lúc semantic đang chờ LLM, graph_writer PHẢI trống để memory.remember / tiến trình khác ghi ngay.
    info = api.app.state.services.registry.get(pid)
    with graph_writer(info.graph_db):
        pass
    with memory.writer(info.graph_db) as conn:
        rec = memory.remember(conn, "lesson", "Ghi ký ức được khi semantic đang chờ LLM", [], "mcp")
        assert rec["created"] is True

    # Trả lời các khối và xác nhận job hoàn tất sạch.
    answered = 0
    while True:
        nxt = api.get(f"/v1/jobs/{job_id}/llm/next")
        # Sau khi trả lời khối cuối, luồng job có thể đã đóng & gỡ hàng đợi (404) trước khi vòng lặp hỏi tiếp (204).
        if nxt.status_code == 204 or (answered > 0 and nxt.status_code == 404):
            break
        assert nxt.status_code == 200
        chunk = nxt.json()
        rel = chunk["user"].split('<untrusted_source path="')[1].split('"')[0]
        reply = json.dumps({
            "nodes": [{"id": "n0", "label": "Khái niệm A", "file_type": "concept", "source_file": rel}],
            "edges": [],
        })
        ans = api.post(f"/v1/jobs/{job_id}/llm/{chunk['chunk_id']}", json={"text": reply})
        assert ans.status_code == 200
        answered += 1
    assert answered >= 1

    deadline = time.time() + 60
    while time.time() < deadline:
        final = api.get(f"/v1/jobs/{job_id}").json()
        if final["state"] in ("done", "error", "cancelled"):
            assert final["state"] == "done", final
            assert final["result"]["nodes_added"] >= 1
            return
        time.sleep(0.02)
    raise AssertionError("semantic path A không xong")


def test_semantic_path_b_releases_graph_writer_and_cancels_cleanly(api, copy_fixture):
    pid, root = _index_docs_project(api, copy_fixture)
    info = api.app.state.services.registry.get(pid)
    in_flight = threading.Event()
    release = threading.Event()

    class _BlockingTransport:
        def complete(self, chunk):
            in_flight.set()
            release.wait(10.0)
            rel = chunk.files[0]
            return json.dumps({
                "nodes": [{"id": "late", "label": "Không được ghi", "file_type": "concept", "source_file": rel}],
                "edges": [],
            }), 10, 5

    cancel = threading.Event()
    work = make_work(
        graph_db=info.graph_db,
        src=Sources(root, None, None),
        req=SemanticRequest("docs", 100_000, [], True),
        transport=_BlockingTransport(),  # type: ignore[arg-type]
        on_written=lambda: None,
    )
    outcome: dict = {}

    def runner():
        try:
            outcome["res"] = work(TaskContext(cancel, lambda *_a: None))
        except BaseException as exc:
            outcome["exc"] = exc

    t = threading.Thread(target=runner, daemon=True)
    t.start()
    assert in_flight.wait(5.0), "transport chưa được gọi"

    # Không giữ graph_writer khi HTTP đường B đang chạy.
    with graph_writer(info.graph_db):
        pass

    t0 = time.perf_counter()
    cancel.set()
    t.join(timeout=2.0)
    elapsed = time.perf_counter() - t0
    release.set()

    assert not t.is_alive(), "luồng semantic đường B phải huỷ ngay"
    assert elapsed < 1.0, f"huỷ đường B quá chậm: {elapsed:.3f}s"
    assert isinstance(outcome.get("exc"), TaskCancelled)

    # Đợi một chút để chắc chắn luồng nền bị bỏ không ghi lén vào CSDL.
    time.sleep(0.1)
    conn = open_graph_db(info.graph_db, read_only=True)
    try:
        assert conn.execute("SELECT count(*) FROM nut WHERE nhan = 'Không được ghi'").fetchone()[0] == 0
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# ENG-04: GraphStore xoá _file_pk và _node_pk khi atomic rollback / rollback_to
# ---------------------------------------------------------------------------
def test_graph_store_clears_pk_caches_on_atomic_rollback_and_rollback_to(tmp_path):
    conn = open_graph_db(tmp_path / "g.db")
    try:
        store = GraphStore(conn)
        store.init_project("demo", False)
        run_id = store.begin_run(1)
        sha_a = "a" * 64
        sha_b = "b" * 64

        with pytest.raises(RuntimeError, match="boom"), store.atomic():
                store.add_file(run_id, FileRec("a.py", "python", 10, 1, sha_a, False))
                store.add_nodes([Node("a.py#file", NodeKind.FILE, "a.py", "a.py", "python", "a.py", 1, 1, False, Origin.AST)])
                assert "a.py" in store._file_pk and "a.py#file" in store._node_pk
                raise RuntimeError("boom")

        assert store._file_pk == {}
        assert store._node_pk == {}
        with pytest.raises(KeyError):
            store._file("a.py")
        with pytest.raises(KeyError):
            store.pk_of("a.py#file")

        # Kiểm savepoint + rollback_to.
        with store.atomic():
            store.add_file(run_id, FileRec("a.py", "python", 10, 1, sha_a, False))
            store.add_nodes([Node("a.py#file", NodeKind.FILE, "a.py", "a.py", "python", "a.py", 1, 1, False, Origin.AST)])
            store.savepoint("step_b")
            store.add_file(run_id, FileRec("b.py", "python", 10, 1, sha_b, False))
            store.add_nodes([Node("b.py#file", NodeKind.FILE, "b.py", "b.py", "python", "b.py", 1, 1, False, Origin.AST)])
            assert "b.py" in store._file_pk and "b.py#file" in store._node_pk
            store.rollback_to("step_b")
            assert store._file_pk == {}
            assert store._node_pk == {}
            with pytest.raises(KeyError):
                store._file("b.py")
            with pytest.raises(KeyError):
                store.pk_of("b.py#file")
            # Nút trước savepoint vẫn tra lại được từ CSDL.
            assert store.pk_of("a.py#file") > 0
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# ENG-06: read_code giới hạn kích thước (413) và từ chối tệp nhị phân (415)
# ---------------------------------------------------------------------------
def test_read_code_rejects_oversized_and_binary_files(api, tmp_path):
    root = tmp_path / "code_limits"
    root.mkdir()
    (root / "ok.py").write_text("def hi():\n    return 1\n", encoding="utf-8")
    (root / "huge.py").write_text("x = 1\n", encoding="utf-8")
    (root / "bin.py").write_text("y = 2\n", encoding="utf-8")

    pid = api.open(root)["project_id"]
    job = api.index(pid)
    assert job["state"] == "done", job

    # Sau khi lập chỉ mục, làm phình huge.py (> 2 MB) và ghi byte NUL vào bin.py.
    (root / "huge.py").write_bytes(b"a" * (MAX_CODE_FILE_BYTES + 1024))
    (root / "bin.py").write_bytes(b"ELF\x00\x01\x02binary payload")

    r_huge = api.get(f"/v1/projects/{pid}/code", params={"file": "huge.py"})
    assert r_huge.status_code == 413, r_huge.text
    assert r_huge.json()["error"]["code"] == "file_too_large"

    r_bin = api.get(f"/v1/projects/{pid}/code", params={"file": "bin.py"})
    assert r_bin.status_code == 415, r_bin.text
    assert r_bin.json()["error"]["code"] == "binary_file"

    # Kiểm luôn đường có SourcePolicy (MCP / model).
    info = api.app.state.services.registry.get(pid)
    conn = open_graph_db(info.graph_db, read_only=True)
    try:
        store = GraphStore(conn)
        policy = SourcePolicy(root, [])
        with pytest.raises(ApiError) as exc_huge:
            read_code(store, root, "huge.py", None, None, source=policy)
        assert exc_huge.value.status == 413 and exc_huge.value.code == "file_too_large"

        with pytest.raises(ApiError) as exc_bin:
            read_code(store, root, "bin.py", None, None, source=policy)
        assert exc_bin.value.status == 415 and exc_bin.value.code == "binary_file"
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# ENG-09: SSE đóng tức thì khi shutdown + POST /v1/shutdown + WAL checkpoint
# ---------------------------------------------------------------------------
def test_shutdown_endpoint_requires_auth_and_closes_bus(api):
    assert api.client.post("/v1/shutdown").status_code == 401

    sub = api.app.state.services.bus.subscribe()
    called = []
    api.app.state.on_shutdown = lambda: called.append(True)

    woke = threading.Event()
    t0 = time.perf_counter()

    def waiter():
        sub.get(timeout=15.0)
        woke.set()

    t = threading.Thread(target=waiter, daemon=True)
    t.start()
    time.sleep(0.05)

    r = api.post("/v1/shutdown")
    assert r.status_code == 200 and r.json() == {"status": "shutting_down"}
    assert called == [True]
    assert woke.wait(1.0), "subscriber SSE không thức dậy khi đóng bus"
    assert time.perf_counter() - t0 < 1.0
    assert sub.closed is True


def test_serve_graceful_shutdown_with_open_sse_and_wal_checkpoint(tmp_path):
    token = "t" * 40
    data_dir = tmp_path / "data"
    proj_dir = tmp_path / "proj"
    proj_dir.mkdir()
    (proj_dir / "a.py").write_text("def f():\n    return 1\n", encoding="utf-8")

    env = {k: v for k, v in os.environ.items() if k != "PYTHONPATH"}
    env["NEXGRAPH_TOKEN"] = token
    proc = subprocess.Popen(
        [sys.executable, "-m", "nexgraph_engine.cli", "serve", "--data-dir", str(data_dir), "--port", "0"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
    )
    try:
        ready_line = proc.stdout.readline()
        ready = json.loads(ready_line)
        port = ready["port"]
        base = f"http://127.0.0.1:{port}"
        headers = {"Authorization": f"Bearer {token}", "Host": f"127.0.0.1:{port}"}

        # Mở 1 dự án để ghi dữ liệu vào app.db (WAL).
        req_open = urllib.request.Request(
            f"{base}/v1/projects",
            data=json.dumps({"path": str(proj_dir)}).encode("utf-8"),
            headers={**headers, "Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req_open, timeout=5) as resp:
            assert resp.status in (200, 201)

        # Mở luồng SSE thật và giữ mở trong nền.
        sse_connected = threading.Event()
        sse_done = threading.Event()

        def hold_sse():
            req_sse = urllib.request.Request(f"{base}/v1/events", headers=headers, method="GET")
            try:
                with urllib.request.urlopen(req_sse, timeout=10) as resp:
                    sse_connected.set()
                    resp.read()
            except Exception:
                pass
            finally:
                sse_done.set()

        sse_thread = threading.Thread(target=hold_sse, daemon=True)
        sse_thread.start()
        assert sse_connected.wait(5.0), "không kết nối được SSE"

        # Gọi POST /v1/shutdown: phải thoát nhanh dù SSE đang mở (mặc định ping 15 s).
        t0 = time.perf_counter()
        req_stop = urllib.request.Request(f"{base}/v1/shutdown", data=b"", headers=headers, method="POST")
        with urllib.request.urlopen(req_stop, timeout=5) as resp:
            assert resp.status == 200
            assert json.loads(resp.read().decode("utf-8")) == {"status": "shutting_down"}

        exit_code = proc.wait(timeout=5.0)
        elapsed = time.perf_counter() - t0
        assert exit_code == 0
        assert elapsed < 3.0, f"engine thoát quá chậm khi còn SSE mở: {elapsed:.3f}s"
        assert sse_done.wait(2.0)

        # Kiểm tra WAL đã checkpoint sạch.
        wal = data_dir / "app.db-wal"
        assert (not wal.exists()) or wal.stat().st_size == 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)


# ---------------------------------------------------------------------------
# BUG-06: staging HTML sau publish_stage + bỏ chạy thừa `graphify export html`
# ---------------------------------------------------------------------------
def test_failed_graphify_index_does_not_overwrite_live_html(api, tmp_path, monkeypatch):
    monkeypatch.setenv("NEXGRAPH_PIPELINE", "graphify")
    root = tmp_path / "staged_html_app"
    shutil.copytree(FIXTURES / "graphify_import_app", root)
    pid = api.open(root)["project_id"]
    assert api.index(pid, timeout=180)["state"] == "done"

    live_html = root / ".nexgraph" / "graph.html"
    sentinel = "<!-- SENTINEL_LIVE_V1 -->"
    live_html.write_text(sentinel, encoding="utf-8")

    # Làm hỏng bước import (sau khi vendor đã dựng xong các trang trong staging).
    monkeypatch.setattr(pipeline_job, "import_graph_json", lambda *_a, **_kw: (_ for _ in ()).throw(RuntimeError("boom")))
    failed = api.index(pid, timeout=180)
    assert failed["state"] == "error"
    assert live_html.read_text(encoding="utf-8") == sentinel, "trang sống bị ghi đè khi job thất bại trước publish_stage"
    assert not list((root / ".nexgraph").glob(".pipeline-stage-*")), "thư mục staging phải được dọn sạch"


def test_graphify_refresh_skips_redundant_export_html_subprocess(api, tmp_path, monkeypatch):
    monkeypatch.setenv("NEXGRAPH_PIPELINE", "graphify")
    root = tmp_path / "refresh_no_export_html"
    shutil.copytree(FIXTURES / "graphify_import_app", root)
    pid = api.open(root)["project_id"]
    assert api.index(pid, timeout=180)["state"] == "done"

    seen_steps: list[str] = []
    real_run_step = pipeline_runner.run_step

    def spy_run_step(r, out, step, **kw):
        seen_steps.append(step.name)
        return real_run_step(r, out, step, **kw)

    monkeypatch.setattr(pipeline_runner, "run_step", spy_run_step)

    app_py = root / "app.py"
    app_py.write_text(app_py.read_text(encoding="utf-8") + "\n\ndef fresh_no_dup():\n    return 42\n", encoding="utf-8")
    ref = api.post(f"/v1/projects/{pid}/refresh").json()
    assert ref["status"] == "ok" and ref["pipeline"] == "graphify", ref
    # W1.3: cập nhật tăng dần trực tiếp vào SQLite không sinh tiến trình con `update`/`export html`,
    # chỉ đánh dấu `.graph.html.stale` để dựng `graph.html` theo yêu cầu.
    assert seen_steps == [], f"không được gọi tiến trình con thừa trong refresh nóng: {seen_steps}"
    assert pipeline_refresh.is_graph_html_stale(root / ".nexgraph")

    conn = open_graph_db(root / ".nexgraph" / "graph.db")
    try:
        pipeline_refresh.ensure_graph_html(GraphStore(conn), root / ".nexgraph", root.name)
    finally:
        conn.close()
    assert not pipeline_refresh.is_graph_html_stale(root / ".nexgraph")
    assert "fresh_no_dup" in (root / ".nexgraph" / "graph.html").read_text(encoding="utf-8")


# ---------------------------------------------------------------------------
# BUG-07: đóng kết nối khi _migrate/_enable_wal lỗi, kiểm in_transaction, symlink markers
# ---------------------------------------------------------------------------
def test_open_db_closes_connection_on_enable_wal_and_migrate_errors(tmp_path, monkeypatch):
    opened: list[sqlite3.Connection] = []
    real_connect = db_mod.connect_sqlite

    def spy_connect(*args, **kwargs):
        c = real_connect(*args, **kwargs)
        opened.append(c)
        return c

    monkeypatch.setattr(db_mod, "connect_sqlite", spy_connect)
    monkeypatch.setattr(db_mod, "_enable_wal", lambda _c: (_ for _ in ()).throw(sqlite3.OperationalError("wal fail")))

    with pytest.raises(sqlite3.OperationalError, match="wal fail"):
        open_graph_db(tmp_path / "wal_err.db")
    assert len(opened) == 1
    with pytest.raises(sqlite3.ProgrammingError):
        opened[0].execute("SELECT 1")

    # Kiểm _migrate lỗi trước khi có transaction (không bị che bởi lỗi ROLLBACK) và đóng kết nối.
    db_path = tmp_path / "mig_err.db"
    raw = sqlite3.connect(db_path)
    raw.execute("PRAGMA user_version = 1")
    raw.commit()
    raw.close()

    opened.clear()
    monkeypatch.setattr(
        db_mod,
        "_split_statements",
        lambda _sql: (_ for _ in ()).throw(RuntimeError("migrate boom")),
    )
    with pytest.raises(RuntimeError, match="migrate boom"):
        open_graph_db(db_path)
    assert len(opened) == 1
    with pytest.raises(sqlite3.ProgrammingError):
        opened[0].execute("SELECT 1")


def test_pipeline_state_markers_reject_symlinks(tmp_path):
    outside = tmp_path / "outside.txt"
    outside.write_text("KEEP_ME", encoding="utf-8")
    root = tmp_path / "repo"
    nex = root / ".nexgraph"
    nex.mkdir(parents=True)

    for marker_name in (LEGACY_BUILD, GRAPHIFY_COMPAT):
        link = nex / marker_name
        link.symlink_to(outside)

    assert built_with_legacy(root) is False
    assert is_compat_build(root) is False

    with pytest.raises(UnsafeDatabasePathError):
        write_build_markers(root, "legacy")
    with pytest.raises(UnsafeDatabasePathError):
        write_build_markers(root, "graphify", compat=True)
    assert outside.read_text(encoding="utf-8") == "KEEP_ME"


# ---------------------------------------------------------------------------
# BUG-08: freshness int mtime + MCP --global query_graph đủ tham số & guard_state
# ---------------------------------------------------------------------------
def test_freshness_compares_int_mtime_for_non_discovered_files(tmp_path, monkeypatch):
    root = tmp_path / "mtime_app"
    root.mkdir()
    cfg = root / "settings.json"
    cfg.write_text('{"k": 1}\n', encoding="utf-8")
    past = int(time.time()) - 120
    # Đặt mtime dạng float có phần lẻ .75 như APFS/ext4/NTFS thật.
    os.utime(cfg, (past + 0.75, past + 0.75))

    conn = open_graph_db(tmp_path / "g.db")
    try:
        store = GraphStore(conn)
        store.init_project("mtime_app", False)
        run_id = store.begin_run(1, include_config=False)
        from nexgraph_engine.indexing.index.discovery import sha256_file
        store.add_file(run_id, FileRec("settings.json", "json", cfg.stat().st_size, past, sha256_file(cfg), False))
        store.set_run_state(run_id, "hoan_tat", files_done=1, files_total=1)

        hashed: list[Path] = []
        monkeypatch.setattr(freshness_mod, "sha256_file", lambda p: hashed.append(p) or "0" * 64)

        state = freshness_mod.freshness(store, root)
        assert state["changed_files"] == 0
        assert state["stale"] is False
        assert hashed == [], f"không được băm lại tệp có cùng int(st_mtime) và size: {hashed}"
    finally:
        conn.close()


def test_mcp_global_query_graph_supports_full_params_and_sets_guard_state(api, copy_fixture):
    lib = api.open(copy_fixture("global_ts_lib"))["project_id"]
    assert api.index(lib)["state"] == "done"
    app_pid = api.open(copy_fixture("global_ts_app"))["project_id"]
    assert api.index(app_pid)["state"] == "done"
    for pid in (lib, app_pid):
        r = api.post("/v1/global/projects", json={"project_id": pid})
        assert r.status_code == 202, r.text
        if job_id := r.json().get("relink_job_id"):
            end = time.time() + 30
            while time.time() < end:
                st = api.get(f"/v1/jobs/{job_id}").json()
                if st["state"] in ("done", "error", "cancelled"):
                    assert st["state"] == "done", st
                    break
                time.sleep(0.02)
    services = api.app.state.services
    app_root = services.registry.get(app_pid).path

    server = build_server(app_root, services.data_dir, global_graph=True, file_guard="strict")

    async def list_tools():
        async with create_connected_server_and_client_session(server._mcp_server) as client:
            return {t.name: t for t in (await client.list_tools()).tools}

    tools = anyio.run(list_tools)
    props = tools["query_graph"].inputSchema["properties"]
    for expected_param in ("question", "mode", "depth", "budget", "repository",
                           "token_budget", "context_filter", "demote_docs", "project_path"):
        assert expected_param in props, f"thiếu tham số {expected_param} trong --global query_graph"

    # Gọi query_graph với đầy đủ 4 tham số từng bị rơi + project_path hợp lệ.
    res = payload(call(server, "query_graph", {
        "question": "checkout",
        "token_budget": 1500,
        "context_filter": ["call"],
        "demote_docs": True,
        "project_path": str(app_root),
    }))
    assert res["repository"] == app_pid

    # Sau khi gọi query_graph trong chế độ --global + file_guard=strict, read_file KHÔNG được bị chặn hay nhắc.
    file_out = payload(call(server, "read_file", {"path": "src/cart.ts"}))
    assert "text" in file_out
    assert "hint" not in file_out, f"guard_state['consulted'] chưa được bật: {file_out}"

    # project_path trỏ sai thư mục phải bị từ chối.
    bad_path = call(server, "query_graph", {"question": "checkout", "project_path": str(app_root.parent)})
    assert bad_path.isError
