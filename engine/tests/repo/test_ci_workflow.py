"""Bất biến của .github/workflows/ci.yml.

`package` chạy song song với test khi push tag v* hoặc workflow_dispatch, và `release` phải
chờ `version-check`, `lint`, `module-rules`, `engine`, `desktop`, `package`, `e2e` và `e2e-windows`.
Tên các job chính (`lint`, `module-rules`, `engine`/`desktop`/`package` trên macOS và Windows)
được giữ cố định để lịch sử CI và cấu hình phát hành không bị lệch.
"""

from pathlib import Path

import yaml

WORKFLOW = Path(__file__).resolve().parents[3] / ".github" / "workflows" / "ci.yml"


def _jobs() -> dict:
    return yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))["jobs"]


def _needs(job: dict) -> set[str]:
    needs = job.get("needs") or []
    return {needs} if isinstance(needs, str) else set(needs)


def test_package_runs_in_parallel_with_tests():
    assert _needs(_jobs()["package"]) & {"engine", "desktop"} == set()


def test_release_still_waits_for_tests_and_package():
    release = _jobs()["release"]
    assert {"version-check", "lint", "engine", "desktop", "package", "module-rules"} <= _needs(release)
    assert release["if"] == "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')"


def test_required_check_names_unchanged():
    jobs = _jobs()
    assert jobs["lint"]["name"] == "lint"
    for job in ("engine", "desktop", "package"):
        assert jobs[job]["strategy"]["matrix"]["os"] == ["macos-latest", "windows-latest"]
    for job in ("engine", "package"):
        assert jobs[job]["name"] == f"{job} (${{{{ matrix.os }}}})"
    assert jobs["desktop"]["name"] == "desktop (${{ matrix.os }}, ${{ matrix.shard }}/2)"
    assert jobs["module-rules"]["name"] == "module-rules"


def test_module_rules_job_blocks():
    """Luật phụ thuộc chạy ở chế độ chặn (`pnpm rules:strict`) và job `release` phải chờ nó."""
    jobs = _jobs()
    job = jobs["module-rules"]
    assert job["name"] == "module-rules"
    runs = [s.get("run", "") for s in job["steps"]]
    assert "pnpm rules:strict" in runs
    assert "pnpm rules:report" not in runs
    assert "module-rules" in _needs(jobs["release"])


REQUIRED_MATRIX_JOBS = ("engine", "desktop")
FLAG = {"engine": "engine", "desktop": "desktop"}
WINDOWS_JOBS = ("engine", "desktop", "package")


def test_required_jobs_never_skipped_at_job_level():
    """CI-02: `if` ở cấp job làm job matrix bị bỏ, check `engine (macos-latest)`… không bao giờ có kết quả và PR kẹt.
    Bộ lọc theo tệp đổi chỉ được đặt ở từng bước."""
    jobs = _jobs()
    for name in (*REQUIRED_MATRIX_JOBS, "lint", "module-rules"):
        assert "if" not in jobs[name], name
    for name in REQUIRED_MATRIX_JOBS:
        assert "changes" in _needs(jobs[name]), name


def test_package_only_runs_on_tags_or_manual_dispatch():
    """Đóng gói chỉ chạy khi push tag v* hoặc kích hoạt tay (workflow_dispatch); push main chạy test nhanh."""
    package = _jobs()["package"]
    assert package["if"] == "startsWith(github.ref, 'refs/tags/v') || github.event_name == 'workflow_dispatch'"
    for step in package["steps"]:
        assert "needs.changes" not in step.get("if", ""), step.get("name") or step.get("uses")


def test_workflow_dispatch_and_concurrency():
    workflow = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    on_block = workflow.get("on") or workflow.get(True)
    assert "workflow_dispatch" in on_block
    assert workflow["concurrency"]["group"] == "ci-${{ github.event_name }}-${{ github.ref }}"
    assert workflow["concurrency"]["cancel-in-progress"] == (
        "${{ (github.event_name == 'push' || github.event_name == 'pull_request') "
        "&& !startsWith(github.ref, 'refs/tags/v') }}"
    )


def test_changes_job_falls_back_to_everything():
    """PR lọc theo danh sách tệp; push main so với lượt thành công gần nhất; còn lại và mọi ca thiếu mốc chạy đủ."""
    jobs = _jobs()
    steps = jobs["changes"]["steps"]
    pick = next(s for s in steps if s.get("id") == "pick")["run"]
    assert "node tools/ci/changes.mjs --all" in pick
    assert '[ "$EVENT" = pull_request ]' in pick
    assert '[ "$EVENT" = push ] && [ -s "$RUNNER_TEMP/base.txt" ]' in pick
    base = next(s for s in steps if "base.txt" in s.get("run", "") and s.get("id") != "pick")
    assert base["if"] == "github.event_name == 'push' && !startsWith(github.ref, 'refs/tags/')"
    assert "status=success" in base["run"]
    assert "merge-base --is-ancestor" in base["run"]
    assert set(jobs["changes"]["outputs"]) == {"engine", "desktop"}
    assert (WORKFLOW.parents[2] / "tools" / "ci" / "changes.mjs").is_file()


def test_every_heavy_step_is_gated_by_changes():
    """Bước nào không có điều kiện thì vẫn chạy khi PR không cần nó; bước nào thiếu thì bị bỏ cả trên main."""
    exempt = ("Tắt quét thời gian thực của Defender", "Tag phải khớp version ở 4 nguồn")
    jobs = _jobs()
    for job in REQUIRED_MATRIX_JOBS:
        flag = f"needs.changes.outputs.{FLAG[job]}"
        for step in jobs[job]["steps"]:
            label = step.get("name") or step.get("uses") or step.get("run")
            if label in exempt:
                continue
            assert flag in step.get("if", ""), f"{job}: {label}"


def test_desktop_vitest_shards_cover_the_whole_suite():
    """Số phần trong matrix phải khớp mẫu số của `--shard`, nếu không sẽ có test không bao giờ chạy."""
    job = _jobs()["desktop"]
    shards = job["strategy"]["matrix"]["shard"]
    assert shards == list(range(1, len(shards) + 1))
    sharded = [s["run"] for s in job["steps"] if "--shard" in s.get("run", "")]
    assert sharded == [f"pnpm --filter @nexgraph/desktop exec vitest run --shard=${{{{ matrix.shard }}}}/{len(shards)}"]


def test_engine_tests_run_in_parallel():
    runs = [s.get("run", "") for s in _jobs()["engine"]["steps"]]
    assert any(r.startswith("uv run --locked pytest tests -q -n auto") for r in runs)
    pyproject = (WORKFLOW.parents[2] / "engine" / "pyproject.toml").read_text(encoding="utf-8")
    assert "pytest-xdist" in pyproject


def test_defender_step_only_on_windows_and_never_fails_the_job():
    for job in WINDOWS_JOBS:
        step = next(s for s in _jobs()[job]["steps"] if s.get("name") == "Tắt quét thời gian thực của Defender")
        assert step["if"].startswith("runner.os == 'Windows'"), job
        assert step["continue-on-error"] is True, job


def test_labs_job_removed():
    """Thư mục labs/ đã gỡ khỏi repo (vẫn còn trong lịch sử git); không còn job labs trong CI."""
    jobs = _jobs()
    assert "labs" not in jobs
    assert "labs" not in jobs["changes"]["outputs"]
    assert not (WORKFLOW.parents[2] / "labs").exists()


def test_engine_runs_database_constraint_tests():
    """design/database/kiem_thu.py chạy trong job engine (cả macOS lẫn Windows) khi engine không bị skip."""
    steps = _jobs()["engine"]["steps"]
    step = next((s for s in steps if "design/database/kiem_thu.py" in s.get("run", "")), None)
    assert step is not None
    assert step.get("if") == "needs.changes.outputs.engine != 'skip'"
    assert step.get("working-directory") == "engine"
    assert "-X utf8" in step["run"]


def test_critical_e2e_blocks_release():
    """E2E @critical (macOS + Windows) chạy trên tag v*, dispatch, schedule; fail-closed và chặn release."""
    jobs = _jobs()
    expected_if = (
        "startsWith(github.ref, 'refs/tags/v') || github.event_name == 'workflow_dispatch' "
        "|| github.event_name == 'schedule'"
    )
    for name, expected_os in (("e2e", "macos-latest"), ("e2e-windows", "windows-latest")):
        job = jobs[name]
        assert job["runs-on"] == expected_os
        assert job["if"] == expected_if
        assert job.get("continue-on-error") is not True
        runs = [s.get("run", "") for s in job["steps"]]
        assert any(r.startswith("pnpm --dir apps/desktop e2e --grep @critical") for r in runs)
        assert any("verify-critical.mjs" in r for r in runs)
        assert name in _needs(jobs["release"])
    observation = jobs["e2e-observation"]
    assert observation["continue-on-error"] is True
    assert "e2e-observation" not in _needs(jobs["release"])


def test_audit_job_reports_without_blocking():
    """Job audit quét lỗ hổng phụ thuộc npm/Python trên ubuntu-latest, chỉ báo cáo, không chặn merge/release."""
    jobs = _jobs()
    job = jobs["audit"]
    assert job["runs-on"] == "ubuntu-latest"
    assert job.get("continue-on-error") is True
    assert "audit" not in _needs(jobs["release"])
    runs = "\n".join(s.get("run", "") for s in job["steps"])
    assert "pnpm --dir apps/desktop audit --prod" in runs
    assert "pip-audit" in runs


def test_lint_job_checks_dependency_licenses():
    """C-01: job lint (chặn merge & release) phải chạy tools/ci/check-licenses.mjs."""
    lint = _jobs()["lint"]
    runs = "\n".join(s.get("run", "") for s in lint["steps"])
    assert "node tools/ci/check-licenses.mjs" in runs
    assert (WORKFLOW.parents[2] / "tools" / "ci" / "check-licenses.mjs").is_file()
