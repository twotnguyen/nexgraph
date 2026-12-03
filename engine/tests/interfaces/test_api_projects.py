import os
import sqlite3
import threading

import pytest

from nexgraph_engine.pipeline.legacy_indexer import Indexer, ProgressEvent
from nexgraph_engine.core.schema.db import SchemaVersionError
import time


class Blocking(Indexer):
    gate = threading.Event()

    def run(self):
        self.on_progress(ProgressEvent("structure", 0, 9))
        while not self.gate.is_set() and not self.cancel.is_set():
            time.sleep(0.01)
        self.on_progress(ProgressEvent("cancelled" if self.cancel.is_set() else "done", 0, 9))


def test_open_project_and_list(api, copy_fixture):
    root = copy_fixture("bookstore_app")
    p = api.open(root)
    assert set(p) == {"project_id", "path", "name", "is_git", "storage", "last_indexed_at", "last_index_commit",
                      "last_index_error"}
    assert p["last_index_error"] is None
    assert p["last_indexed_at"] is None
    assert p["storage"] == "in_project" and p["is_git"] is False and p["name"] == "bookstore_app app"
    (listed,) = api.get("/v1/projects").json()
    assert listed["project_id"] == p["project_id"] and listed["last_indexed_at"] is None
    assert listed["last_index_commit"] is None


def test_open_missing_path_400(api, tmp_path):
    r = api.post("/v1/projects", json={"path": str(tmp_path / "missing")})
    assert r.status_code == 400 and r.json()["error"]["code"] == "bad_path"
    assert api.post("/v1/projects", json={}).status_code == 400


def test_index_then_stats_nonzero(api, copy_fixture):
    p = api.open(copy_fixture("bookstore_app"))
    job = api.index(p["project_id"])
    assert job["state"] == "done" and job["files_total"] == 9 and job["project_id"] == p["project_id"]
    stats = api.get(f"/v1/projects/{p['project_id']}/stats").json()
    assert stats["files"] == 9 and stats["nodes_by_kind"]["widget"] == 3 and stats["edges_by_type"]["CALLS"] > 5
    (listed,) = api.get("/v1/projects").json()
    assert isinstance(listed["last_indexed_at"], int)
    assert api.open(listed["path"])["last_indexed_at"] == listed["last_indexed_at"]  # mở lại: app biết đã index


def test_index_job_result_reports_skipped_bundle_files(api, tmp_path):
    """Kết quả job JSON có số tệp bị bỏ vì sinh tự động (PERF-L mục 3)."""
    root = tmp_path / "proj"
    (root / "lib").mkdir(parents=True)
    (root / "lib/a.py").write_text("def a():\n    return 1\n", encoding="utf-8")
    (root / "plugins/site/_next/static/chunks").mkdir(parents=True)
    (root / "plugins/site/_next/static/chunks/x.js").write_text("var a=1;\n" * 5, encoding="utf-8")
    (root / "lib/vendor.min.js").write_text("var a=1;\n", encoding="utf-8")
    p = api.open(root)
    job = api.index(p["project_id"])
    assert job["state"] == "done"
    assert job["result"]["files_skipped"] == 2
    assert job["result"]["skipped"] == {"bundle": 2}


def test_remove_registered_project_keeps_source_and_published_graph(api, copy_fixture):
    root = copy_fixture("bookstore_app")
    source = root / "lib/main.dart"
    original = source.read_bytes()
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    route = f"/v1/projects/{pid}"
    initial = api.get(f"{route}/stats").json()

    assert api.client.delete(route).status_code == 401
    assert api.delete(route).json() == {"removed": True}
    assert api.get("/v1/projects").json() == []
    assert api.get(f"{route}/stats").json()["error"]["code"] == "unknown_project"
    assert api.post(f"{route}/index").status_code == 404
    assert api.post(f"{route}/refresh").status_code == 404
    assert api.delete(route).status_code == 404
    assert source.read_bytes() == original and (root / ".nexgraph/graph.db").is_file()

    reopened = api.open(root)
    assert reopened["project_id"] == pid
    assert reopened["last_indexed_at"] == initial["indexed_at"]
    assert api.get(f"{route}/stats").json()["nodes_by_kind"] == initial["nodes_by_kind"]


def test_index_twice_409_while_running(api, copy_fixture):
    p = api.open(copy_fixture("bookstore_app"))
    Blocking.gate = threading.Event()
    api.app.state.services.jobs._indexer_cls = Blocking
    try:
        first = api.post(f"/v1/projects/{p['project_id']}/index")
        assert first.status_code == 202
        second = api.post(f"/v1/projects/{p['project_id']}/index")
        assert second.status_code == 409 and second.json()["error"]["code"] == "index_running"
        job_id = first.json()["job_id"]
        assert second.json()["error"]["job_id"] == job_id
        removal = api.delete(f"/v1/projects/{p['project_id']}")
        assert removal.status_code == 409 and removal.json()["error"]["code"] == "project_busy"
        assert api.get("/v1/projects").json()[0]["project_id"] == p["project_id"]
        assert api.delete(f"/v1/jobs/{job_id}").json() == {"cancelled": True}
    finally:
        Blocking.gate.set()


def test_remove_waits_for_background_refresh(api, copy_fixture):
    """Refresh nền (pipeline mất cỡ giây) giữ khoá dự án: Gỡ dự án chờ nó xong, không báo đang bận.

    Smoke bộ cài: rời workspace rồi gỡ ngay thì gặp `project_busy` vì refresh nền chưa xong.
    """
    pid = api.open(copy_fixture("bookstore_app"))["project_id"]
    lock = api.app.state.services.jobs._locks.get(pid)
    assert lock.acquire(blocking=False)  # đóng vai refresh nền đang chạy
    threading.Timer(0.3, lock.release).start()

    removal = api.delete(f"/v1/projects/{pid}")

    assert removal.status_code == 200, removal.json()
    assert api.get("/v1/projects").json() == []


def test_remove_still_busy_when_refresh_outlasts_wait(api, copy_fixture, monkeypatch):
    from nexgraph_engine.pipeline import job_manager as jobs_module

    monkeypatch.setattr(jobs_module, "REMOVE_WAIT_SECONDS", 0.2)
    pid = api.open(copy_fixture("bookstore_app"))["project_id"]
    lock = api.app.state.services.jobs._locks.get(pid)
    assert lock.acquire(blocking=False)
    try:
        removal = api.delete(f"/v1/projects/{pid}")
    finally:
        lock.release()
    assert removal.status_code == 409 and removal.json()["error"]["code"] == "project_busy"
    assert api.get("/v1/projects").json()[0]["project_id"] == pid


def test_remove_stops_waiting_when_user_job_starts_during_wait(api, copy_fixture):
    """N2-E2-remove-wait: Gỡ đang chờ refresh nền nhả khoá thì người dùng chạy lập chỉ mục.

    Job người dùng xếp hàng sau cùng khoá: Gỡ phải trả `project_busy` ngay khi thấy job đó, không ngồi chờ hết hạn.
    """
    p = api.open(copy_fixture("bookstore_app"))
    pid = p["project_id"]
    lock = api.app.state.services.jobs._locks.get(pid)
    assert lock.acquire(blocking=False)  # refresh nền giữ khoá suốt phép thử
    Blocking.gate = threading.Event()
    api.app.state.services.jobs._indexer_cls = Blocking
    job: dict = {}
    threading.Timer(0.3, lambda: job.update(api.post(f"/v1/projects/{pid}/index").json())).start()
    try:
        started = time.monotonic()
        removal = api.delete(f"/v1/projects/{pid}")
        elapsed = time.monotonic() - started
        assert removal.status_code == 409 and removal.json()["error"]["code"] == "project_busy"
        assert elapsed < 2, elapsed
    finally:
        lock.release()
        Blocking.gate.set()
    if job.get("job_id"):
        api.delete(f"/v1/jobs/{job['job_id']}")


def test_remove_refuses_running_index_job_without_waiting(api, copy_fixture):
    """Job lập chỉ mục do người dùng chạy: từ chối ngay, không ngồi chờ hết hạn khoá."""
    p = api.open(copy_fixture("bookstore_app"))
    Blocking.gate = threading.Event()
    api.app.state.services.jobs._indexer_cls = Blocking
    try:
        job_id = api.post(f"/v1/projects/{p['project_id']}/index").json()["job_id"]
        started = time.monotonic()
        removal = api.delete(f"/v1/projects/{p['project_id']}")
        assert time.monotonic() - started < 2
        assert removal.status_code == 409 and removal.json()["error"]["code"] == "project_busy"
        assert api.delete(f"/v1/jobs/{job_id}").json() == {"cancelled": True}
    finally:
        Blocking.gate.set()


def test_unknown_project_and_job(api):
    assert api.post("/v1/projects/nope/index").status_code == 404
    assert api.post("/v1/projects/nope/index").json()["error"]["code"] == "unknown_project"
    r = api.get("/v1/jobs/nope")
    assert r.status_code == 404 and r.json()["error"]["code"] == "unknown_job"
    assert api.get("/v1/projects/nope/stats").status_code == 404


def test_all_routes_require_token_and_host(api, copy_fixture):
    p = api.open(copy_fixture("bookstore_app"))
    pid = p["project_id"]
    urls = ["/v1/health", "/v1/projects", f"/v1/projects/{pid}/stats", f"/v1/projects/{pid}/neighbors?node=x",
            f"/v1/projects/{pid}/code?file=lib/main.dart", "/v1/jobs/x", f"/v1/projects/{pid}/nodes/x"]
    for u in urls:
        assert api.client.get(u).status_code == 401, u
        assert api.client.get(u, headers={**api.headers, "Host": "evil.com"}).status_code == 403, u
    assert api.client.post("/v1/projects", json={"path": "/"}).status_code == 401


def test_index_with_subdir(api, copy_fixture):
    p = api.open(copy_fixture("bookstore_app"))
    pid = p["project_id"]
    r = api.post(f"/v1/projects/{pid}/index", json={"subdir": "lib/services"})
    assert r.status_code == 202
    for _ in range(300):
        job = api.get(f"/v1/jobs/{r.json()['job_id']}").json()
        if job["state"] in ("done", "error", "cancelled"):
            break
        time.sleep(0.02)
    assert job["state"] == "done" and job["files_total"] == 2
    stats = api.get(f"/v1/projects/{pid}/stats").json()
    assert stats["files"] == 2
    node = api.get(f"/v1/projects/{pid}/nodes/lib%2Fservices%2Fauth_service.dart%23file")
    assert node.status_code == 200


def test_index_bad_subdir_is_400_and_creates_no_job(api, copy_fixture):
    pid = api.open(copy_fixture("bookstore_app"))["project_id"]
    for bad in ("../x", "/etc", "nope", "lib/main.dart"):
        r = api.post(f"/v1/projects/{pid}/index", json={"subdir": bad})
        assert r.status_code == 400 and r.json()["error"]["code"] == "bad_path", bad
    assert api.index(pid)["state"] == "done"  # không có job nào bị kẹt


def test_scan_route(api, copy_fixture):
    pid = api.open(copy_fixture("bookstore_app"))["project_id"]
    body = api.get(f"/v1/projects/{pid}/scan").json()
    assert body["files"] == 9 and body["large"] is False and body["threshold"] == 5000
    assert body["by_language"] == {"dart": 9} and body["top_dirs"][0] == {"path": "lib", "files": 8}
    assert body["unreadable_paths"] == [] and body["unreadable_count"] == 0
    assert api.get("/v1/projects/nope/scan").status_code == 404


@pytest.mark.skipif(os.name == "nt" or (hasattr(os, "geteuid") and os.geteuid() == 0),
                    reason="chmod 000 không chặn được trên Windows/root")
def test_scan_route_reports_unreadable_directory(api, tmp_path):
    """A1 F6: quét trước khi index cũng phải nói ra thư mục không đọc được."""
    root = tmp_path / "proj"
    (root / "lib").mkdir(parents=True)
    (root / "lib" / "a.py").write_text("def a():\n    return 1\n", encoding="utf-8")
    secret = root / "secret"
    secret.mkdir()
    (secret / "b.py").write_text("def b():\n    return 2\n", encoding="utf-8")
    secret.chmod(0)
    try:
        pid = api.open(root)["project_id"]
        body = api.get(f"/v1/projects/{pid}/scan").json()
        assert body["files"] == 1
        assert body["unreadable_paths"] == ["secret"] and body["unreadable_count"] == 1
    finally:
        secret.chmod(0o755)


def test_unreadable_graph_db_is_reported_not_treated_as_new_project(api, copy_fixture):
    """M3: graph.db hỏng phải báo lỗi HTTP và cảnh báo trong danh sách, không im lặng thành dự án mới."""
    root = copy_fixture("bookstore_app")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    (root / ".nexgraph" / "graph.db").write_bytes(b"not a sqlite database")

    opened = api.post("/v1/projects", json={"path": str(root)})
    assert opened.status_code == 400 and opened.json()["error"]["code"] == "graph_unreadable"
    listed = next(p for p in api.get("/v1/projects").json() if p["project_id"] == pid)
    assert listed["last_indexed_at"] is None
    assert "Không đọc được lần lập chỉ mục cuối" in listed["last_index_error"]


@pytest.mark.parametrize(("exc", "reported"), [
    (sqlite3.OperationalError("database is locked"), False),
    (sqlite3.OperationalError("database table is locked: du_an"), False),
    (sqlite3.OperationalError("no such table: du_an"), False),
    (SchemaVersionError("CSDL phiên bản 9, ứng dụng chỉ hỗ trợ đến 7"), False),
    (sqlite3.DatabaseError("file is not a database"), True),
])
def test_last_index_error_only_for_real_read_failures(api, copy_fixture, monkeypatch, exc, reported):
    """F6: CSDL đang bận/schema mới hơn chỉ là tạm thời — không báo như thể mất đồ thị."""
    root = copy_fixture("bookstore_app")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    def boom(*_args, **_kwargs):
        raise exc

    monkeypatch.setattr("nexgraph_engine.interfaces.api.routes_projects.open_graph_db", boom)
    listed = next(p for p in api.get("/v1/projects").json() if p["project_id"] == pid)
    if reported:
        assert "Không đọc được lần lập chỉ mục cuối" in listed["last_index_error"]
    else:
        assert listed["last_index_error"] is None and listed["last_indexed_at"] is None
