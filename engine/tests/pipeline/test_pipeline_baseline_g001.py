"""G001/Bước 01 — hai pipeline, hai DB mới tinh; kết quả và log phản ánh đường thực chạy.

- Mỗi pipeline nhận một dự án/DB mới: `<root>/.nexgraph/graph.db` chưa tồn tại trước khi index.
- Chế độ mặc định (auto) với mã Python đủ hỗ trợ đi đường Tree-sitter (`legacy`, fallback_reason=None).
- Ép `NEXGRAPH_PIPELINE=graphify` chạy đường vendor; ép `legacy` ghi `env_legacy`.
- Khi yêu cầu `graphify` nhưng job rơi về legacy (`include_docs=True`) thì kết quả + progress log
  ghi đúng đường đã chạy (`legacy`, `fallback_reason="include_docs"`), không dán nhãn theo tùy chọn yêu cầu.
"""
from __future__ import annotations

import shutil
import time
from pathlib import Path

from nexgraph_engine.core.schema.db import open_graph_db

FIXTURES = Path(__file__).parents[1] / "fixtures"


def _copy(tmp_path: Path, name: str) -> Path:
    dest = tmp_path / name
    shutil.copytree(FIXTURES / "g001_golden", dest)
    return dest


def _ids(root: Path) -> set[str]:
    conn = open_graph_db(root / ".nexgraph" / "graph.db")
    try:
        return {row[0] for row in conn.execute("SELECT id_nut FROM nut")}
    finally:
        conn.close()


def _wait(api, job_id: str, timeout: float = 180.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        job = api.get(f"/v1/jobs/{job_id}").json()
        if job["state"] in ("done", "error", "cancelled"):
            return job
        time.sleep(0.05)
    raise AssertionError(f"job {job_id} quá thời gian")


def test_g001_default_and_forced_graphify_use_two_fresh_dbs_with_distinct_ids(api, tmp_path, monkeypatch):
    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
    default_root = _copy(tmp_path, "mac dinh app")
    graphify_root = _copy(tmp_path, "graphify app")
    # Hai DB trống riêng: chưa có graph.db trước khi index.
    assert not (default_root / ".nexgraph" / "graph.db").exists()
    assert not (graphify_root / ".nexgraph" / "graph.db").exists()

    p_default = api.open(default_root)
    job_default = api.index(p_default["project_id"], timeout=180)
    assert job_default["state"] == "done", job_default
    assert job_default["result"]["pipeline"] == "legacy", job_default["result"]
    assert job_default["result"]["fallback_reason"] is None, job_default["result"]
    assert "vendor_warnings" not in job_default["result"]  # đường legacy không có log vendor

    monkeypatch.setenv("NEXGRAPH_PIPELINE", "graphify")
    p_graph = api.open(graphify_root)
    job_graph = api.index(p_graph["project_id"], timeout=180)
    assert job_graph["state"] == "done", job_graph
    assert job_graph["result"]["pipeline"] == "graphify", job_graph["result"]
    assert job_graph["result"]["fallback_reason"] is None, job_graph["result"]
    assert job_graph["result"]["vendor_warnings"], "đường graphify phải giữ log vendor"

    assert (default_root / ".nexgraph" / "graph.db").is_file()
    assert (graphify_root / ".nexgraph" / "graph.db").is_file()
    assert default_root != graphify_root
    assert p_default["project_id"] != p_graph["project_id"]

    legacy_ids = _ids(default_root)
    graphify_ids = _ids(graphify_root)
    assert {"demo.py::A#function", "demo.py::C#function"} <= legacy_ids
    assert "demo_a#function" not in legacy_ids
    assert {"demo_a#function", "demo_c#function"} <= graphify_ids
    assert "demo.py::A#function" not in graphify_ids


def test_g001_forced_legacy_marks_env_legacy(api, tmp_path, monkeypatch):
    monkeypatch.setenv("NEXGRAPH_PIPELINE", "legacy")
    root = _copy(tmp_path, "legacy app")
    pid = api.open(root)["project_id"]
    job = api.index(pid, timeout=180)
    assert job["state"] == "done", job
    assert job["result"]["pipeline"] == "legacy" and job["result"]["fallback_reason"] == "env_legacy"
    assert "demo.py::A#function" in _ids(root) and "demo_a#function" not in _ids(root)


def test_g001_requested_graphify_fallback_reports_legacy_in_result_and_progress_log(api, tmp_path, monkeypatch):
    monkeypatch.setenv("NEXGRAPH_PIPELINE", "graphify")
    root = _copy(tmp_path, "fallback app")
    pid = api.open(root)["project_id"]
    sub = api.app.state.services.bus.subscribe()
    try:
        r = api.post(f"/v1/projects/{pid}/index", json={"include_docs": True})
        assert r.status_code == 202, r.text
        job = _wait(api, r.json()["job_id"])
        events = []
        while (event := sub.get(timeout=0.05)) is not None:
            events.append(event)
    finally:
        sub.close()
    assert job["state"] == "done", job
    # Đã yêu cầu graphify nhưng fallback: nhãn phải là legacy + lý do thật.
    assert job["result"]["pipeline"] == "legacy", job["result"]
    assert job["result"]["fallback_reason"] == "include_docs", job["result"]
    messages = [e.get("message") for e in events if e.get("type") == "job_progress" and e.get("message")]
    assert any("Dùng đường nhóm cho lần này (include_docs)" in (m or "") for m in messages), messages
    # DB mang họ ID của đường legacy, không phải graphify.
    ids = _ids(root)
    assert "demo.py::A#function" in ids and "demo_a#function" not in ids
