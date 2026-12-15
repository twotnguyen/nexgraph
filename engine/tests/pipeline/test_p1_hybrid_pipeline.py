"""Luồng P1: chọn đường kết hợp (đường nhóm cho FULL_SUPPORT, Graphify cho ngôn ngữ ngoài),
tuỳ chọn 'Tương thích Graphify', ép bằng NEXGRAPH_PIPELINE hai chiều, và phát hiện Graph cũ
không trộn ID khi đổi đường dựng."""
from __future__ import annotations

import json
import shutil
import time
from pathlib import Path

import pytest

from nexgraph_engine.analysis.changes.freshness import freshness
from nexgraph_engine.core.ids import REPOSITORY_ID
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.storage.store.graph_store import GraphStore

FIXTURES = Path(__file__).parents[1] / "fixtures"


def _index_with(api, pid: str, body: dict | None = None, timeout: float = 180.0) -> dict:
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


def _node_ids(root: Path) -> set[str]:
    conn = open_graph_db(root / ".nexgraph" / "graph.db")
    try:
        return {row[0] for row in conn.execute("SELECT id_nut FROM nut")}
    finally:
        conn.close()


@pytest.mark.parametrize(
    ("filename", "content"),
    [
        ("app.ts", "export function greet(x: string): string { return x.trim(); }\n"),
        ("app.js", "export function greet(x) { return x.trim(); }\n"),
        ("app.py", "def greet(x: str) -> str:\n    return x.strip()\n"),
        ("App.cs", "public class App { public int Run() { return 1; } }\n"),
        ("lib/main.dart", "int run() => 1;\n"),
    ],
)
def test_p1_auto_mode_picks_legacy_for_full_support_languages(api, tmp_path, monkeypatch, filename, content):
    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
    root = tmp_path / "full_proj"
    target = root / filename
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")

    pid = api.open(root)["project_id"]
    job = _index_with(api, pid)

    assert job["state"] == "done", job
    assert job["result"]["pipeline"] == "legacy", job["result"]
    assert job["result"]["fallback_reason"] is None, job["result"]
    stats = api.get(f"/v1/projects/{pid}/stats").json()
    assert stats["stale"] is False, stats
    assert not stats.get("pipeline_mismatch"), stats


@pytest.mark.parametrize(
    ("filename", "content"),
    [
        ("main.go", 'package main\n\nfunc helper() int { return 1 }\n\nfunc main() { _ = helper() }\n'),
        ("src/lib.rs", "pub fn helper() -> i32 { 1 }\npub fn run() -> i32 { helper() }\n"),
    ],
)
def test_p1_auto_mode_picks_graphify_for_non_full_support_projects(api, tmp_path, monkeypatch, filename, content):
    """2B (v0.3.1): chế độ mặc định hợp nhất Go/Rust vào đường SQLite thống nhất (`legacy`), 0 tiến trình con `graph.json`."""
    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
    root = tmp_path / "other_lang_proj"
    target = root / filename
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")

    pid = api.open(root)["project_id"]
    job = _index_with(api, pid)

    assert job["state"] == "done", job
    assert job["result"]["pipeline"] == "legacy", job["result"]
    assert job["result"]["fallback_reason"] is None, job["result"]
    assert not (root / ".nexgraph" / "manifest.json").exists()
    stats = api.get(f"/v1/projects/{pid}/stats").json()
    assert stats["stale"] is False, stats
    assert not stats.get("pipeline_mismatch"), stats

    # Sửa tệp → refresh tăng dần đi tiếp bằng đường SQLite thống nhất.
    target.write_text(content + "\n// edited\n", encoding="utf-8")
    ref = api.post(f"/v1/projects/{pid}/refresh").json()
    assert ref["status"] == "ok" and ref["pipeline"] == "legacy", ref


def test_p1_graphify_compat_option_overrides_auto_and_persists_until_disabled(api, tmp_path, monkeypatch):
    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
    root = tmp_path / "compat_app"
    shutil.copytree(FIXTURES / "graphify_import_app", root)

    pid = api.open(root)["project_id"]
    # Bật "Tương thích Graphify" trên dự án Python/TS → chạy Graphify, không báo stale.
    job = _index_with(api, pid, {"graphify_compat": True})
    assert job["state"] == "done" and job["result"]["pipeline"] == "graphify", job
    assert (root / ".nexgraph" / "graphify-compat").is_file()

    stats = api.get(f"/v1/projects/{pid}/stats").json()
    assert stats["stale"] is False and not stats.get("pipeline_mismatch"), stats

    # Sửa tệp → refresh giữ đúng đường Graphify (không báo mismatch).
    app_py = root / "app.py"
    app_py.write_text(app_py.read_text(encoding="utf-8") + "\n\ndef extra_compat():\n    return 42\n", encoding="utf-8")
    ref = api.post(f"/v1/projects/{pid}/refresh").json()
    assert ref["status"] == "ok" and ref["pipeline"] == "graphify", ref

    # Bấm Index lại không gửi cờ → vẫn giữ chế độ tương thích đã chọn.
    job_keep = _index_with(api, pid)
    assert job_keep["state"] == "done" and job_keep["result"]["pipeline"] == "graphify", job_keep

    # Tắt tường minh "Tương thích Graphify" → quay lại đường nhóm, xoá mốc compat.
    job_off = _index_with(api, pid, {"graphify_compat": False})
    assert job_off["state"] == "done" and job_off["result"]["pipeline"] == "legacy", job_off
    assert not (root / ".nexgraph" / "graphify-compat").exists()
    stats_off = api.get(f"/v1/projects/{pid}/stats").json()
    assert stats_off["stale"] is False and not stats_off.get("pipeline_mismatch"), stats_off


def test_p1_env_override_forces_both_directions(api, tmp_path, monkeypatch):
    # 1. Ép legacy trên dự án Go thuần.
    go_root = tmp_path / "go_forced"
    go_root.mkdir()
    (go_root / "main.go").write_text("package main\nfunc main() {}\n", encoding="utf-8")
    monkeypatch.setenv("NEXGRAPH_PIPELINE", "legacy")
    pid_go = api.open(go_root)["project_id"]
    job_go = _index_with(api, pid_go)
    assert job_go["state"] == "done" and job_go["result"]["pipeline"] == "legacy", job_go
    assert job_go["result"]["fallback_reason"] == "env_legacy"

    # 2. Ép graphify trên dự án Python/TS.
    py_root = tmp_path / "py_forced"
    shutil.copytree(FIXTURES / "graphify_import_app", py_root)
    monkeypatch.setenv("NEXGRAPH_PIPELINE", "graphify")
    pid_py = api.open(py_root)["project_id"]
    job_py = _index_with(api, pid_py)
    assert job_py["state"] == "done" and job_py["result"]["pipeline"] == "graphify", job_py


def test_p1_pre_upgrade_graphify_build_is_stale_and_never_mixes_node_ids(api, tmp_path, monkeypatch):
    """Dự án dựng bằng Graphify trước đây mở ở chế độ mặc định mới → báo stale, refresh từ chối trộn ID."""
    root = tmp_path / "pre_upgrade_app"
    shutil.copytree(FIXTURES / "graphify_import_app", root)

    # Giả lập dự án đã dựng bằng Graphify từ bản trước (không có mốc graphify-compat).
    monkeypatch.setenv("NEXGRAPH_PIPELINE", "graphify")
    pid = api.open(root)["project_id"]
    job_old = _index_with(api, pid)
    assert job_old["state"] == "done" and job_old["result"]["pipeline"] == "graphify", job_old
    assert not (root / ".nexgraph" / "graphify-compat").exists()
    ids_before = _node_ids(root)
    assert REPOSITORY_ID not in ids_before

    # Nâng cấp sang chế độ kết hợp mặc định (không đặt NEXGRAPH_PIPELINE).
    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
    stats = api.get(f"/v1/projects/{pid}/stats").json()
    assert stats["stale"] is True, stats
    assert stats["pipeline_mismatch"] is True, stats

    # Sửa tệp và gọi refresh trước khi dựng lại → PHẢI bỏ qua (pipeline_mismatch), không trộn hai kiểu ID.
    app_py = root / "app.py"
    app_py.write_text(app_py.read_text(encoding="utf-8") + "\n\ndef touched():\n    return 1\n", encoding="utf-8")
    ref = api.post(f"/v1/projects/{pid}/refresh").json()
    assert ref["status"] == "skipped" and ref["reason"] == "pipeline_mismatch", ref
    ids_after_skip = _node_ids(root)
    assert ids_after_skip == ids_before
    assert not any("::" in nid for nid in ids_after_skip)

    # Dựng lại theo đề nghị → chuyển sạch sang đường nhóm, hết stale, refresh bình thường.
    job_new = _index_with(api, pid)
    assert job_new["state"] == "done" and job_new["result"]["pipeline"] == "legacy", job_new
    ids_new = _node_ids(root)
    assert REPOSITORY_ID in ids_new
    assert "app_greet#function" not in ids_new
    stats_new = api.get(f"/v1/projects/{pid}/stats").json()
    assert stats_new["stale"] is False and not stats_new.get("pipeline_mismatch"), stats_new


def test_f1_missing_graph_json_keeps_graphify_refresh_and_rebuilds_export(api, tmp_path, monkeypatch):
    """F1: mất graph.json không kéo refresh về legacy; dựng lại JSON và không trộn ID."""
    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
    root = tmp_path / "compat_missing_json"
    shutil.copytree(FIXTURES / "graphify_import_app", root)
    pid = api.open(root)["project_id"]
    job = _index_with(api, pid, {"graphify_compat": True})
    assert job["state"] == "done" and job["result"]["pipeline"] == "graphify", job
    out = root / ".nexgraph"
    ids_before = _node_ids(root)
    assert REPOSITORY_ID not in ids_before
    assert "app_greet#function" in ids_before
    (out / "graph.json").unlink()
    assert not (out / "graph.json").exists()

    app_py = root / "app.py"
    app_py.write_text(app_py.read_text(encoding="utf-8") + "\n\ndef added_without_json():\n    return 5\n", encoding="utf-8")
    ref = api.post(f"/v1/projects/{pid}/refresh").json()
    assert ref["status"] == "ok" and ref["pipeline"] == "graphify", ref
    assert (out / "graph.json").is_file(), "refresh Graphify phải dựng lại graph.json khi tệp xuất bị mất"
    ids_after = _node_ids(root)
    assert REPOSITORY_ID not in ids_after, "không được ghi ID legacy vào graph Graphify"
    assert "app_greet#function" in ids_after
    assert any("added_without_json" in nid for nid in ids_after), ids_after
    exported = json.loads((out / "graph.json").read_text(encoding="utf-8"))
    json_ids = {str(node.get("id")) for node in exported.get("nodes", [])}
    assert "app_greet" in json_ids, json_ids
    assert not any(nid.endswith("#function") for nid in json_ids), "JSON dựng lại phải dùng hệ ID Graphify"

    # Đổi chế độ thật (ép legacy) → mismatch, giữ nguyên đồ thị.
    monkeypatch.setenv("NEXGRAPH_PIPELINE", "legacy")
    app_py.write_text(app_py.read_text(encoding="utf-8") + "\n\ndef after_mode_switch():\n    return 6\n", encoding="utf-8")
    skipped = api.post(f"/v1/projects/{pid}/refresh").json()
    assert skipped["status"] == "skipped" and skipped["reason"] == "pipeline_mismatch", skipped
    assert _node_ids(root) == ids_after


def test_p1_legacy_build_opened_under_forced_graphify_is_stale_and_no_mix(api, tmp_path, monkeypatch):
    """Chiều ngược lại: dự án dựng bằng đường nhóm mở dưới NEXGRAPH_PIPELINE=graphify → stale + không trộn ID."""
    root = tmp_path / "reverse_mismatch"
    shutil.copytree(FIXTURES / "graphify_import_app", root)

    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
    pid = api.open(root)["project_id"]
    job = _index_with(api, pid)
    assert job["state"] == "done" and job["result"]["pipeline"] == "legacy", job
    ids_before = _node_ids(root)
    assert REPOSITORY_ID in ids_before

    monkeypatch.setenv("NEXGRAPH_PIPELINE", "graphify")
    conn = open_graph_db(root / ".nexgraph" / "graph.db")
    try:
        f = freshness(GraphStore(conn), root)
    finally:
        conn.close()
    assert f["stale"] is True and f["pipeline_mismatch"] is True, f

    ref = api.post(f"/v1/projects/{pid}/refresh").json()
    assert ref["status"] == "skipped" and ref["reason"] == "pipeline_mismatch", ref
    assert _node_ids(root) == ids_before
