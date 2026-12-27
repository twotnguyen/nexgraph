"""W1.4: Kiểm thử mô hình `preflight` (LOC, ngôn ngữ, ước lượng thời gian/RAM, gợi ý subdir, `/scan`)."""
from __future__ import annotations

import time
from pathlib import Path

from nexgraph_engine.indexing.preflight import (
    estimate_resources,
    freeze_scope_snapshot,
    run_preflight,
    scan_project,
)


def _write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def test_preflight_counts_loc_languages_and_respects_ignore_and_sensitive(tmp_path: Path):
    _write(tmp_path, ".gitignore", "ignored_dir/\n")
    _write(tmp_path, ".graphifyignore", "generated_out/\n")
    _write(tmp_path, "ignored_dir/skip.py", "x = 1\n" * 50)
    _write(tmp_path, "generated_out/skip.ts", "export const x = 1;\n" * 50)
    _write(tmp_path, ".env", "API_KEY=supersecret\n")
    _write(tmp_path, "secrets.yaml", "password: secret\n")
    _write(tmp_path, "src/core/a.py", "def a():\n    return 1\n\ndef b():\n    return 2\n")  # 5 lines
    _write(tmp_path, "src/core/b.py", "x = 1\ny = 2\n")  # 2 lines
    _write(tmp_path, "web/ui/app.ts", "export function render() {\n  return 1;\n}\n")  # 3 lines

    report = run_preflight(tmp_path, include_config=True)
    assert report.total_files == 3
    assert report.total_loc == 10
    assert report.total_bytes > 0
    assert set(report.language_breakdown) == {"python", "typescript"}
    assert report.language_breakdown["python"].files == 2
    assert report.language_breakdown["python"].loc == 7
    assert report.language_breakdown["typescript"].files == 1
    assert report.language_breakdown["typescript"].loc == 3
    assert report.estimated_seconds > 0
    assert report.estimated_ram_mb >= 64
    paths = [s.path for s in report.suggested_subdirs]
    assert "src" in paths and "src/core" in paths and "web" in paths


def test_preflight_calibration_scales_reasonably_across_tiers():
    small_s, small_ram = estimate_resources(10, 600, 10.0, 600.0)
    med_s, med_ram = estimate_resources(200, 20_000, 240.0, 24_000.0)
    large_s, large_ram = estimate_resources(5_644, 600_000, 6_800.0, 720_000.0)

    assert small_s < med_s < large_s
    assert small_ram < med_ram < large_ram
    assert 64 <= small_ram <= 150
    assert 900 <= large_ram <= 1600


def test_preflight_fast_on_large_synthetic_tree(tmp_path: Path):
    """Dùng nhánh ngoại suy lấy mẫu khi > 1.000 tệp: quét 1.200 tệp phải rất nhanh (< 1.5 s trên máy thử)."""
    for d in range(12):
        sub = tmp_path / f"pkg_{d:02d}"
        sub.mkdir()
        for i in range(100):
            (sub / f"m_{i:03d}.py").write_text("def f(x):\n    return x + 1\n", encoding="utf-8")

    t0 = time.perf_counter()
    report = run_preflight(tmp_path)
    elapsed = time.perf_counter() - t0

    assert report.total_files == 1200
    assert report.total_loc >= 2000
    assert elapsed < 3.0, f"preflight quá chậm: {elapsed:.2f}s"
    assert len(report.suggested_subdirs) > 0


def test_scan_endpoint_attaches_backward_compatible_preflight(api, copy_fixture):
    pid = api.open(copy_fixture("bookstore_app"))["project_id"]
    body = api.get(f"/v1/projects/{pid}/scan").json()

    # Các trường cũ giữ nguyên 100%
    assert body["files"] == 9
    assert body["by_language"] == {"dart": 9}
    assert body["large"] is False
    assert body["threshold"] == 5000

    # Trường mới `preflight` đủ hợp đồng W1.4
    pf = body["preflight"]
    assert pf["total_files"] == 9
    assert pf["total_loc"] > 50
    assert pf["total_bytes"] > 0
    assert isinstance(pf["estimated_seconds"], (int, float)) and pf["estimated_seconds"] > 0
    assert isinstance(pf["estimated_ram_mb"], int) and pf["estimated_ram_mb"] >= 64
    assert "dart" in pf["language_breakdown"]
    assert pf["language_breakdown"]["dart"]["files"] == 9
    assert pf["language_breakdown"]["dart"]["loc"] == pf["total_loc"]
    assert any(s["path"] == "lib" for s in pf["suggested_subdirs"])


def test_preflight_buckets_heavy_long_lines_generated_and_two_phase_estimates(tmp_path: Path):
    _write(tmp_path, "src/app.py", "def run(x):\n    return x + 1\n")
    _write(tmp_path, "src/long_line.ts", "export const data = '" + ("a" * 600) + "';\n")
    _write(tmp_path, "src/heavy.py", "# heavy\n" + ("x = 1\n" * 25_000))  # > 128 KiB
    _write(tmp_path, "generated/out.py", "GENERATED = True\n")
    _write(tmp_path, "src/model.g.dart", "class Gen {}\n")
    _write(tmp_path, ".env", "SECRET=123\n")

    report = run_preflight(tmp_path)
    data = report.to_dict()

    assert any(h["path"] == "src/heavy.py" and h["reason"] == "large_file" for h in data["heavy_files"])
    assert any(ll["path"] == "src/long_line.ts" and ll["max_line_bytes"] >= 600 for ll in data["long_line_files"])
    assert any(g["path"] == "generated" for g in data["generated_dirs"])
    assert data["exclusion_reasons"].get("generated", 0) >= 2
    assert data["exclusion_reasons"].get("sensitive", 0) >= 1

    phases = data["phase_estimates"]
    assert phases["structural"]["files"] == report.total_files
    assert phases["structural"]["estimated_seconds"] == report.estimated_seconds
    assert phases["semantic"]["files"] <= report.total_files
    assert phases["semantic"]["estimated_chunks"] >= 1
    assert data["scope_snapshot"]["policy_enforced"] is True
    assert len(data["scope_snapshot"]["digest"]) == 64


def test_preflight_policy_exclude_always_wins_over_include_globs(tmp_path: Path):
    _write(tmp_path, ".gitignore", "ignored_dir/\n")
    _write(tmp_path, "ignored_dir/skip.py", "x = 1\n")
    _write(tmp_path, "vendor_priv/secret.py", "KEY = 'x'\n")
    _write(tmp_path, "src/secret_mod.py", "TOKEN = 'y'\n")
    _write(tmp_path, "src/main.py", "def main():\n    return 0\n")
    _write(tmp_path, ".env", "API_KEY=secret\n")

    # Người dùng cố đưa vào lại mọi tệp bị chính sách/gitignore/sensitive chặn
    report = run_preflight(
        tmp_path,
        policy_exclude=["vendor_priv/**", "src/secret_mod.py"],
        include_globs=["vendor_priv/**", "src/secret_mod.py", "ignored_dir/**", ".env", "!vendor_priv/secret.py", "src/**"],
    )
    assert report.total_files == 1
    assert report.policy_enforced is True
    assert report.exclusion_reasons.get("policy", 0) >= 2
    snap = freeze_scope_snapshot(
        tmp_path,
        policy_exclude=["vendor_priv/**", "src/secret_mod.py"],
        include_globs=["vendor_priv/**", "src/secret_mod.py", "src/**"],
    )
    assert snap.effective_files == 1
    assert snap.policy_enforced is True


def test_preflight_never_starts_job(tmp_path: Path, monkeypatch):
    from nexgraph_engine.indexing.index.events import EventBus
    from nexgraph_engine.pipeline.job_manager import JobManager
    from nexgraph_engine.storage.store.projects import ProjectRegistry

    _write(tmp_path, "repo/src/a.py", "def a():\n    return 1\n")
    registry = ProjectRegistry(tmp_path / "appdata")
    info = registry.open_project(tmp_path / "repo")
    manager = JobManager(registry, EventBus())
    started_calls: list[str] = []
    monkeypatch.setattr(manager, "start_index", lambda *a, **kw: started_calls.append("called") or "j1")

    try:
        from nexgraph_engine.core.schema.db import open_graph_db
        from nexgraph_engine.storage.store.graph_store import GraphStore

        res = scan_project(info.path, exclude=["dist/"], policy_exclude=["secrets/**"])
        assert res["files"] == 1
        assert res["preflight"]["total_files"] == 1
        assert started_calls == []
        assert manager.is_active(info.project_id) is False
        with open_graph_db(info.graph_db, read_only=True) as conn:
            store = GraphStore(conn)
            assert store.has_published_graph() is False
            assert conn.execute("SELECT count(*) FROM lan_lap_chi_muc").fetchone()[0] == 0
            assert conn.execute("SELECT count(*) FROM tep").fetchone()[0] == 0
    finally:
        manager.shutdown()


def test_scan_model_filters_all_path_fields_and_fails_closed_on_unreadable_graph_db(api, tmp_path: Path):
    """G009: /scan với audience=model lọc sạch mọi trường đường dẫn qua SourcePolicy và fail-closed 503 khi graph.db hỏng."""
    root = tmp_path / "scan_model_proj"
    _write(root, "src/ok.py", "def ok():\n    return 1\n")
    _write(root, "src/ok_heavy.py", "# heavy ok\n" + ("x = 1\n" * 25_000))
    _write(root, "src/ok_long.ts", "export const okData = '" + ("a" * 500) + "';\n")
    _write(root, "src/generated/out.py", "GEN_OK = True\n")

    _write(root, "secret_dir/sec_heavy.py", "# heavy sec\n" + ("y = 1\n" * 25_000))
    _write(root, "secret_dir/sec_long.ts", "export const secData = '" + ("b" * 500) + "';\n")
    _write(root, "secret_dir/generated/out.py", "GEN_SEC = True\n")
    _write(root, "gi_secret/generated/out.py", "GEN_GI = True\n")
    _write(root, ".gitignore", "gi_secret/\n")

    pid = api.open(root)["project_id"]
    job_id = api.post(f"/v1/projects/{pid}/index", json={"exclude": ["secret_dir/**"]}).json()["job_id"]
    deadline = time.time() + 30
    st = ""
    while time.time() < deadline:
        st = api.get(f"/v1/jobs/{job_id}").json()["state"]
        if st in ("done", "error", "cancelled"):
            break
        time.sleep(0.02)
    assert st == "done", f"Index job chưa hoàn tất trong 30s (state={st!r})"

    ui_body = api.get(f"/v1/projects/{pid}/scan").json()
    assert any(g["path"].startswith("gi_secret") for g in ui_body["preflight"]["generated_dirs"])

    model_res = api.get(f"/v1/projects/{pid}/scan", headers={"X-NexGraph-Audience": "model"})
    assert model_res.status_code == 200, model_res.text
    body = model_res.json()
    pf = body["preflight"]

    assert all(not d["path"].startswith("secret_dir") and not d["path"].startswith("gi_secret") for d in body["top_dirs"])
    assert all(not s["path"].startswith("secret_dir") and not s["path"].startswith("gi_secret") for s in pf["suggested_subdirs"])
    assert all(not h["path"].startswith("secret_dir") and not h["path"].startswith("gi_secret") for h in pf["heavy_files"])
    assert all(not item["path"].startswith("secret_dir") and not item["path"].startswith("gi_secret") for item in pf["long_line_files"])
    assert all(not g["path"].startswith("secret_dir") and not g["path"].startswith("gi_secret") for g in pf["generated_dirs"])
    assert any(h["path"] == "src/ok_heavy.py" for h in pf["heavy_files"])
    assert any(item["path"] == "src/ok_long.ts" for item in pf["long_line_files"])
    assert any(g["path"] == "src/generated" for g in pf["generated_dirs"])

    # Khi graph.db tồn tại nhưng bị hỏng -> fail-closed 503 ở model mode (không nuốt lỗi để trả thiếu last_exclude)
    info = api.app.state.services.registry.get(pid)
    info.graph_db.write_bytes(b"corrupt sqlite header")
    failed = api.get(f"/v1/projects/{pid}/scan", headers={"X-NexGraph-Audience": "model"})
    assert failed.status_code == 503
    assert failed.json()["error"]["code"] == "graph_unavailable"
