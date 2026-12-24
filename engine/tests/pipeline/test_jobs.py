import threading
import time

import pytest

from nexgraph_engine.indexing.index.events import EventBus
from nexgraph_engine.pipeline.legacy_indexer import Indexer, ProgressEvent
from nexgraph_engine.pipeline.job_manager import IndexAlreadyRunning, JobManager, UnknownProject
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.storage.store.projects import ProjectRegistry

TERMINAL = {"done", "error", "cancelled"}


@pytest.fixture
def env(tmp_path, copy_fixture):
    registry = ProjectRegistry(tmp_path / "appdata")
    info = registry.open_project(copy_fixture("bookstore_app"))
    bus = EventBus()
    manager = JobManager(registry, bus)
    yield registry, info, bus, manager
    manager.shutdown()


def wait_done(manager, job_id, timeout=30):
    end = time.time() + timeout
    while time.time() < end:
        job = manager.get(job_id)
        if job["state"] in TERMINAL:
            return job
        time.sleep(0.01)
    raise AssertionError("job không kết thúc")


def drain(sub):
    out = []
    while (e := sub.get(timeout=0.2)) is not None:
        out.append(e)
    return out


def test_job_runs_to_done_and_emits_events(env):
    _, info, bus, manager = env
    sub = bus.subscribe()
    job_id = manager.start_index(info.project_id)
    job = wait_done(manager, job_id)
    assert job["state"] == "done" and job["files_done"] == job["files_total"] == 9
    events = drain(sub)
    progress = [e["state"] for e in events if e["type"] == "job_progress"]
    assert progress[0] == "queued" and progress[-1] == "done" and "structure" in progress and "resolve" in progress
    assert [e for e in events if e["type"] == "graph_updated"] == [
        {"type": "graph_updated", "project_id": info.project_id}]
    assert all(e["job_id"] == job_id and e["project_id"] == info.project_id
               for e in events if e["type"] == "job_progress")


class BlockingIndexer(Indexer):
    gate = threading.Event()

    def run(self):
        self.on_progress(ProgressEvent("structure", 0, 9))
        while not self.gate.is_set() and not self.cancel.is_set():
            time.sleep(0.01)
        if self.cancel.is_set():
            self.on_progress(ProgressEvent("cancelled", 0, 9))
            return None
        self.on_progress(ProgressEvent("done", 9, 9))
        return None


def test_second_start_while_running_rejected(env):
    registry, info, bus, _ = env
    BlockingIndexer.gate = threading.Event()
    manager = JobManager(registry, bus, indexer_cls=BlockingIndexer)
    try:
        first = manager.start_index(info.project_id)
        with pytest.raises(IndexAlreadyRunning) as conflict:
            manager.start_index(info.project_id)
        assert conflict.value.job_id == first
        BlockingIndexer.gate.set()
        wait_done(manager, first)
        assert manager.start_index(info.project_id)  # chạy lại được sau khi xong
    finally:
        BlockingIndexer.gate.set()
        manager.shutdown()


def test_cancel_running_job(env):
    registry, info, bus, _ = env
    BlockingIndexer.gate = threading.Event()
    manager = JobManager(registry, bus, indexer_cls=BlockingIndexer)
    try:
        job_id = manager.start_index(info.project_id)
        assert manager.cancel(job_id) is True
        assert wait_done(manager, job_id)["state"] == "cancelled"
        assert manager.cancel(job_id) is False  # đã kết thúc
    finally:
        manager.shutdown()


def test_unknown_project_and_job(env):
    _, _, _, manager = env
    with pytest.raises(UnknownProject):
        manager.start_index("00000000-0000-0000-0000-000000000000")
    assert manager.get("nope") is None and manager.cancel("nope") is False


def test_slow_subscriber_does_not_block_publisher():
    bus = EventBus()
    bus.subscribe()  # không bao giờ đọc
    start = time.time()
    for i in range(5000):
        bus.publish({"type": "job_progress", "i": i})
    assert time.time() - start < 2


def test_event_queue_is_bounded_and_keeps_latest_graph_updated():
    bus = EventBus()
    sub = bus.subscribe()
    for i in range(3000):
        bus.publish({"type": "job_progress", "i": i})
    bus.publish({"type": "graph_updated", "project_id": "p"})
    got = drain(sub)
    assert len(got) <= 1000  # drop-oldest tuyệt đối, kể cả khi graph_updated liên tiếp
    assert got[-1] == {"type": "graph_updated", "project_id": "p"}


def test_closed_subscription_stops_receiving():
    bus = EventBus()
    sub = bus.subscribe()
    sub.close()
    bus.publish({"type": "graph_updated", "project_id": "p"})
    assert sub.get(timeout=0.05) is None


def test_reader_can_query_during_index(env):
    _, info, bus, manager = env
    sub = bus.subscribe()
    job_id = manager.start_index(info.project_id)
    reader = None
    counts = []
    while (e := sub.get(timeout=5)) is not None:
        if e["type"] == "job_progress" and e["state"] in ("structure", "resolve"):
            reader = reader or open_graph_db(info.graph_db, read_only=True)
            counts.append(reader.execute("SELECT count(*) FROM nut").fetchone()[0])
        if e["type"] == "job_progress" and e["state"] in TERMINAL:
            break
    assert counts and wait_done(manager, job_id)["state"] == "done"
    if reader:
        reader.close()


def test_stale_run_from_crash_is_cleared(env):
    registry, info, bus, manager = env
    conn = open_graph_db(info.graph_db)
    conn.execute("INSERT INTO lan_lap_chi_muc (ma_du_an, loai, trang_thai, bat_dau_luc) "
                 "SELECT ma_du_an, 'day_du', 'cau_truc', 1 FROM du_an")
    conn.commit()
    conn.close()
    assert wait_done(manager, manager.start_index(info.project_id))["state"] == "done"


def test_finished_jobs_are_pruned_by_limit(env):
    """REV-19: `_jobs` không được phình mãi; job đã xong cũ bị bỏ, job mới còn tra được."""
    registry, info, bus, _ = env
    manager = JobManager(registry, bus, max_finished_jobs=2)
    try:
        ids = []
        for _ in range(4):
            job_id = manager.start_task(None, "probe", lambda ctx: {"ok": True})
            assert wait_done(manager, job_id)["state"] == "done"
            ids.append(job_id)
        assert manager.get(ids[0]) is None and manager.get(ids[1]) is None
        assert manager.get(ids[-1])["state"] == "done"
        assert len(manager._jobs) <= 2
    finally:
        manager.shutdown()


def test_finished_jobs_are_pruned_by_ttl(env, monkeypatch):
    registry, info, bus, _ = env
    manager = JobManager(registry, bus, finished_job_ttl_seconds=0.15)
    try:
        job_id = manager.start_task(None, "probe", lambda ctx: None)
        assert wait_done(manager, job_id)["state"] == "done"
        assert manager.get(job_id) is not None  # vừa xong: chưa bị dọn
        time.sleep(0.3)
        assert manager.get(job_id) is None
    finally:
        manager.shutdown()


def test_index_job_also_honours_finished_ttl(env):
    """F2: TTL 1 h áp cho mọi job đã xong, kể cả job index (trước chỉ job `start_task` có `finished_at`)."""
    registry, info, bus, _ = env
    manager = JobManager(registry, bus, finished_job_ttl_seconds=0.15)
    try:
        job_id = manager.start_index(info.project_id)
        assert wait_done(manager, job_id)["state"] == "done"
        assert manager.get(job_id)["finished_at"] > 0
        time.sleep(0.3)
        assert manager.get(job_id) is None
    finally:
        manager.shutdown()


def test_long_running_job_is_not_evicted_when_it_finishes(env):
    """F3: prune theo thời điểm xong — job dài xong sau nhiều job ngắn vẫn tra được kết quả."""
    registry, info, bus, _ = env
    manager = JobManager(registry, bus, max_finished_jobs=2)
    gate = threading.Event()
    try:
        long_id = manager.start_task(None, "long", lambda ctx: (gate.wait(10), {"ok": True})[1])
        deadline = time.time() + 10
        while manager.get(long_id)["state"] != "running" and time.time() < deadline:
            time.sleep(0.01)
        for _ in range(3):
            quick = manager.start_task(None, "quick", lambda ctx: {"ok": True})
            assert wait_done(manager, quick)["state"] == "done"
        gate.set()
        assert wait_done(manager, long_id)["state"] == "done"
        assert manager.get(long_id)["result"] == {"ok": True}
    finally:
        gate.set()
        manager.shutdown()


def test_app_shutdown_stops_job_manager(tmp_path, monkeypatch):
    """REV-19: engine tắt phải gọi shutdown() (huỷ + join job nền), không chỉ trong test."""
    from fastapi.testclient import TestClient

    from nexgraph_engine.interfaces.api.app import create_app

    app = create_app("t" * 40, {"testserver"}, data_dir=tmp_path / "appdata")
    called: list[bool] = []
    monkeypatch.setattr(app.state.services.jobs, "shutdown", lambda: called.append(True))
    with TestClient(app):
        pass
    assert called == [True]


def test_job_phase_timings_monotonic_statuses_and_cancellation(env):
    registry, info, bus, _ = env
    BlockingIndexer.gate = threading.Event()
    manager = JobManager(registry, bus, indexer_cls=BlockingIndexer)
    try:
        # 1. Job bị huỷ khi đang chạy structure: pha resolve chưa bắt đầu giữ started_at=None, status=cancelled
        job_id = manager.start_index(info.project_id, scope_snapshot={"subdir": None, "exclude": ["dist/"]})
        deadline = time.time() + 5
        while manager.get(job_id)["phases"]["structure"]["status"] != "running" and time.time() < deadline:
            time.sleep(0.01)
        assert manager.cancel(job_id) is True
        done_job = wait_done(manager, job_id)
        assert done_job["state"] == "cancelled"
        phases = done_job["phases"]
        assert phases["structure"]["status"] == "cancelled"
        assert phases["structure"]["queued_at"] <= phases["structure"]["started_at"] <= phases["structure"]["finished_at"]
        assert phases["resolve"]["status"] == "cancelled"
        assert phases["resolve"]["started_at"] is None
        assert phases["resolve"]["waiting"] is False

        # 2. Nhiệm vụ lỗi -> pha chuyển failed; record_phase hỗ trợ cache_hit và skipped
        fail_id = manager.start_task(info.project_id, "probe_fail", lambda _ctx: (_ for _ in ()).throw(RuntimeError("boom")))
        fail_job = wait_done(manager, fail_id)
        assert fail_job["state"] == "error"
        assert fail_job["phases"]["probe_fail"]["status"] == "failed"

        ok_id = manager.start_task(info.project_id, "probe_ok", lambda _ctx: {"ok": True})
        ok_job = wait_done(manager, ok_id)
        assert ok_job["state"] == "done"
        assert ok_job["phases"]["probe_ok"]["status"] == "done"
        rec = manager.record_phase(ok_id, "semantic", "cache_hit", cache_hits=4, reason="digest_match")
        assert rec is not None and rec["status"] == "cache_hit" and rec["cache_hits"] == 4
    finally:
        BlockingIndexer.gate.set()
        manager.shutdown()


def test_incremental_a_b_c_digests_and_derived_writeback(tmp_path):
    from nexgraph_engine.pipeline.incremental import apply_selective_fts_writeback, snapshot_fts_fields_for_file
    from nexgraph_engine.pipeline.legacy_indexer import Indexer
    from nexgraph_engine.pipeline.legacy_refresh import refresh_project
    from nexgraph_engine.storage.store.graph_store import GraphStore

    repo = tmp_path / "repo"
    repo.mkdir()
    src = repo / "calc.py"
    src.write_text("def compute(x):\n    return x + 1\n\ndef keep_same(y):\n    return y * 2\n", encoding="utf-8")

    db_path = repo / ".nexgraph" / "graph.db"
    db_path.parent.mkdir(parents=True)
    conn = open_graph_db(db_path)
    try:
        store = GraphStore(conn)
        store.init_project("repo", False)
        Indexer(store, repo, on_progress=lambda _e: None, cancel=threading.Event()).run()

        # Bản A nóng (không đổi gì) -> UNCHANGED
        warm = refresh_project(store, repo)
        assert warm.change_kind == "UNCHANGED"
        assert warm.added == 0 and warm.changed == 0

        # Sửa khoảng trắng cuối tệp (không đổi AST / số dòng ký hiệu) -> file-row-digests cache hit!
        src.write_text("def compute(x):\n    return x + 1\n\ndef keep_same(y):\n    return y * 2\n\n\n", encoding="utf-8")
        ws_same_lines = refresh_project(store, repo)
        assert ws_same_lines.change_kind == "UNCHANGED"
        assert ws_same_lines.cache_hits >= 1
        assert ws_same_lines.fts_updated == 0

        # Bản B: chèn dòng trống đầu tệp (đổi dòng nhưng không đổi cấu trúc) -> COSMETIC, skip FTS trên ký hiệu không đổi!
        src.write_text("\n\ndef compute(x):\n    return x + 1\n\ndef keep_same(y):\n    return y * 2\n", encoding="utf-8")
        cosmetic = refresh_project(store, repo)
        assert cosmetic.change_kind == "COSMETIC"
        assert cosmetic.fts_skipped >= 2

        # Kiểm tra trực tiếp derived-writeback: chỉ chạm đúng hàng nút bị đổi FTS
        before = snapshot_fts_fields_for_file(conn, "calc.py")
        nodes = [n for n in store.all_nodes() if n.file == "calc.py" and n.kind.value != "file"]
        pks = {n.id: store.pk_of(n.id) for n in nodes}
        from dataclasses import replace as dc_replace
        edited_nodes = [
            dc_replace(nodes[0], doc="Updated doc"),
            *nodes[1:],
        ]
        stats = apply_selective_fts_writeback(conn, before, edited_nodes, pks)
        assert stats["updated"] == 1
        assert stats["skipped_unchanged"] == len(nodes) - 1

        # Bản C: thêm một hàm mới -> STRUCTURAL
        src.write_text(
            "def compute(x):\n    if x > 0:\n        return x + 1\n    return 0\n\ndef extra():\n    return 9\n",
            encoding="utf-8",
        )
        structural = refresh_project(store, repo)
        assert structural.change_kind == "STRUCTURAL"
    finally:
        conn.close()


def test_incremental_barrel_python_init_and_go_package_dependents(tmp_path):
    from nexgraph_engine.pipeline.incremental import (
        expand_1hop_barrel_dependents,
        go_same_package_dependents,
        python_init_importer_dependents,
    )
    from nexgraph_engine.pipeline.legacy_indexer import Indexer
    from nexgraph_engine.storage.store.graph_store import GraphStore

    repo = tmp_path / "poly"
    (repo / "src" / "barrel").mkdir(parents=True)
    (repo / "mypkg").mkdir(parents=True)
    (repo / "app").mkdir(parents=True)
    (repo / "gopkg").mkdir(parents=True)

    (repo / "src" / "barrel" / "item.ts").write_text("export function itemFn() { return 1; }\n", encoding="utf-8")
    (repo / "src" / "barrel" / "index.ts").write_text("export { itemFn } from './item';\n", encoding="utf-8")
    (repo / "src" / "consumer.ts").write_text("import { itemFn } from './barrel';\nexport function run() { return itemFn(); }\n", encoding="utf-8")

    (repo / "mypkg" / "core.py").write_text("def core_fn():\n    return 1\n", encoding="utf-8")
    (repo / "mypkg" / "__init__.py").write_text("from .core import core_fn\n__all__ = ['core_fn']\n", encoding="utf-8")
    (repo / "app" / "main.py").write_text("from mypkg import core_fn\n\ndef entry():\n    return core_fn()\n", encoding="utf-8")

    (repo / "gopkg" / "a.go").write_text("package gopkg\n\nfunc HelperA() int { return 1 }\n", encoding="utf-8")
    (repo / "gopkg" / "b.go").write_text("package gopkg\n\nfunc UseA() int { return HelperA() }\n", encoding="utf-8")

    disk_files = [
        "src/barrel/item.ts", "src/barrel/index.ts", "src/consumer.ts",
        "mypkg/core.py", "mypkg/__init__.py", "app/main.py",
        "gopkg/a.go", "gopkg/b.go",
    ]
    db_path = repo / ".nexgraph" / "graph.db"
    db_path.parent.mkdir(parents=True)
    conn = open_graph_db(db_path)
    try:
        store = GraphStore(conn)
        store.init_project("repo", False)
        Indexer(store, repo, on_progress=lambda _e: None, cancel=threading.Event()).run()

        barrel_deps = expand_1hop_barrel_dependents(conn, ["src/barrel/index.ts"], disk_files, root=repo)
        assert "src/consumer.ts" in barrel_deps
        assert "src/barrel/item.ts" in barrel_deps

        py_deps = python_init_importer_dependents(conn, repo, ["mypkg/__init__.py"], disk_files)
        assert "app/main.py" in py_deps

        go_deps = go_same_package_dependents(repo, ["gopkg/a.go"], disk_files)
        assert go_deps == {"gopkg/b.go"}
    finally:
        conn.close()


def test_cancel_phase2_preserves_published_snapshot_and_burst_watcher_schedules_phase2(tmp_path):
    from nexgraph_engine.pipeline.refresh_service import ProjectLocks, RefreshService

    repo = tmp_path / "repo"
    repo.mkdir()
    mod = repo / "mod.py"
    mod.write_text("def a():\n    return 1\n", encoding="utf-8")

    registry = ProjectRegistry(tmp_path / "appdata")
    info = registry.open_project(repo)
    bus = EventBus()
    jobs = JobManager(registry, bus)
    locks = ProjectLocks()
    refresh_svc = RefreshService(
        registry, bus, jobs, locks,
        local_debounce_seconds=0.05,
        global_debounce_seconds=0.12,
        max_global_delay_seconds=0.35,
    )
    try:
        assert wait_done(jobs, jobs.start_index(info.project_id))["state"] == "done"

        # Xác nhận kết nối SQLite qua open_graph_db luôn bật PRAGMA trusted_schema = OFF (0)
        with open_graph_db(info.graph_db, read_only=True) as check_conn:
            assert check_conn.execute("PRAGMA trusted_schema").fetchone()[0] == 0
            before_nodes = check_conn.execute("SELECT count(*) FROM nut").fetchone()[0]

        # Pha 1 cục bộ thêm hàm mới
        mod.write_text("def a():\n    return 1\n\ndef b():\n    return a()\n", encoding="utf-8")
        p1 = refresh_svc.refresh(info.project_id, two_tier=True)
        assert p1["status"] == "ok" and p1["change_kind"] == "STRUCTURAL"
        assert refresh_svc.is_global_pending(info.project_id) is True

        # Huỷ pha 2 (ngữ nghĩa / toàn cục) -> phải giữ nguyên snapshot cấu trúc đã công bố ở pha 1!
        cancel_ev = threading.Event()
        cancel_ev.set()
        p2_cancelled = refresh_svc.flush_global(info.project_id, cancel=cancel_ev)
        assert p2_cancelled["status"] == "cancelled"
        with open_graph_db(info.graph_db, read_only=True) as check_conn:
            after_nodes = check_conn.execute("SELECT count(*) FROM nut").fetchone()[0]
            assert after_nodes > before_nodes
            assert check_conn.execute("SELECT 1 FROM nut WHERE nhan = 'b'").fetchone() is not None

        # Burst watcher liên tiếp: sửa nhanh 4 lần -> Pha 2 vẫn được lên lịch & chạy xong trong trần delay cap
        sub = bus.subscribe()
        for i in range(4):
            mod.write_text(f"def a():\n    return {i}\n\ndef b():\n    return a()\n\ndef c_{i}():\n    return {i}\n", encoding="utf-8")
            assert refresh_svc.schedule_watch_refresh(info.project_id) is True
            time.sleep(0.03)

        deadline = time.time() + 5.0
        saw_global = False
        while time.time() < deadline:
            ev = sub.get(timeout=0.2)
            if ev and ev.get("type") == "graph_updated" and ev.get("phase") == "global":
                saw_global = True
                break
        assert saw_global is True
        metrics = refresh_svc.timing_metrics()
        assert metrics["max_observed_global_delay_s"] <= 0.4
    finally:
        refresh_svc.shutdown()
        jobs.shutdown()


def test_post_index_include_globs_filters_files_and_exclusions_always_win(api, tmp_path):
    """G009: POST /index với include_globs=['src/a/**'] chỉ lập chỉ mục src/a/**; loại trừ luôn thắng glob."""
    root = tmp_path / "glob_proj"
    (root / "src" / "a").mkdir(parents=True)
    (root / "src" / "b").mkdir(parents=True)
    (root / ".gitignore").write_text("src/a/ignored.py\n", encoding="utf-8")
    (root / "src" / "a" / "keep.py").write_text("def keep_fn():\n    return 1\n", encoding="utf-8")
    (root / "src" / "a" / "ignored.py").write_text("def ignored_fn():\n    return 2\n", encoding="utf-8")
    (root / "src" / "a" / "excluded.py").write_text("def excluded_fn():\n    return 3\n", encoding="utf-8")
    (root / "src" / "a" / "policy_blocked.py").write_text("def policy_fn():\n    return 4\n", encoding="utf-8")
    (root / "src" / "a" / ".env").write_text("SECRET=123\n", encoding="utf-8")
    (root / "src" / "b" / "outside.py").write_text("def outside_fn():\n    return 5\n", encoding="utf-8")

    pid = api.open(root)["project_id"]
    resp = api.post(
        f"/v1/projects/{pid}/index",
        json={
            "exclude": ["src/a/excluded.py"],
            "include_globs": ["src/a/**", "!src/a/ignored.py", "!src/a/excluded.py"],
            "scope_snapshot": {
                "policy_exclude": ["src/a/policy_blocked.py"],
                "precision_mode": "standard",
            },
        },
    )
    assert resp.status_code == 202, resp.text
    job_id = resp.json()["job_id"]
    deadline = time.time() + 30
    job = None
    while time.time() < deadline:
        job = api.get(f"/v1/jobs/{job_id}").json()
        if job["state"] in TERMINAL:
            break
        time.sleep(0.02)
    assert job is not None and job["state"] == "done"
    assert job["scope_snapshot"]["include_globs"] == ["src/a/**"]

    info = api.app.state.services.registry.get(pid)
    with open_graph_db(info.graph_db, read_only=True) as conn:
        indexed_files = [r[0] for r in conn.execute("SELECT duong_dan_tuong_doi FROM tep ORDER BY 1").fetchall()]
    assert indexed_files == ["src/a/keep.py"]


def test_import_graph_json_filters_include_globs(tmp_path):
    import json
    from nexgraph_engine.indexing.graphify_import.importer import import_graph_json
    from nexgraph_engine.storage.store.graph_store import GraphStore

    root = tmp_path / "gj_glob"
    (root / "src" / "a").mkdir(parents=True)
    (root / "src" / "b").mkdir(parents=True)
    (root / "src" / "a" / "keep.py").write_text("def keep_fn():\n    return 1\n", encoding="utf-8")
    (root / "src" / "b" / "drop.py").write_text("def drop_fn():\n    return 2\n", encoding="utf-8")

    gj = tmp_path / "graph.json"
    gj.write_text(json.dumps({
        "nodes": [
            {"id": "keep_file", "label": "keep.py", "source_file": "src/a/keep.py"},
            {"id": "keep_fn", "label": "keep_fn", "source_file": "src/a/keep.py", "source_location": "src/a/keep.py:1", "_callable": True},
            {"id": "drop_file", "label": "drop.py", "source_file": "src/b/drop.py"},
            {"id": "drop_fn", "label": "drop_fn", "source_file": "src/b/drop.py", "source_location": "src/b/drop.py:1", "_callable": True},
        ],
        "links": [
            {"source": "keep_fn", "target": "drop_fn", "relation": "calls", "source_location": "src/a/keep.py:1"},
        ],
    }), encoding="utf-8")

    conn = open_graph_db(tmp_path / "graph.db")
    try:
        store = GraphStore(conn)
        store.init_project("gj_glob", False)
        report = import_graph_json(store, root, gj, include_globs=["src/a/**"])
        assert report.files == 1
        files = [r[0] for r in conn.execute("SELECT duong_dan_tuong_doi FROM tep").fetchall()]
        assert files == ["src/a/keep.py"]
        assert conn.execute("SELECT count(*) FROM canh").fetchone()[0] == 0
    finally:
        conn.close()
