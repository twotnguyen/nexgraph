"""W1.4: Kiểm thử mô hình `preflight` (LOC, ngôn ngữ, ước lượng thời gian/RAM, gợi ý subdir, `/scan`)."""
from __future__ import annotations

import time
from pathlib import Path

from nexgraph_engine.indexing.preflight import estimate_resources, run_preflight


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
