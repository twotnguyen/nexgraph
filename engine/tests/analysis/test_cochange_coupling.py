"""M4 G036 (G03, G10) tests: co-change coupling max-denominator, missing partners, window/scope, fail-closed."""
from __future__ import annotations

import os
import subprocess
from datetime import UTC, datetime, timedelta
from pathlib import Path

from nexgraph_engine.analysis.changes import coupling
from nexgraph_engine.analysis.changes.coupling import analyze_git_coupling, git_coupling_report
from nexgraph_engine.analysis.history.hotspots import build_git_history


def _write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def _git(root: Path, *args: str, env_extra: dict[str, str] | None = None) -> str:
    env = os.environ.copy()
    if env_extra:
        env.update(env_extra)
    proc = subprocess.run(
        ["git", "-c", "user.name=Test", "-c", "user.email=test@nexgraph.local", *args],
        cwd=root,
        env=env,
        check=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    return proc.stdout.strip()


def test_cochange_minimum_is_explicit_on_real_5_commit_repo(tmp_path: Path) -> None:
    """Repo Git tạm 5 commit (`xy`, `x`, `xy`, `z`, `xy`): kiểm chứng 2/3=0.6667 vs ngưỡng 3 vs 3/4=0.75."""
    repo = tmp_path / "cochange5"
    repo.mkdir()
    _git(repo, "init", "-q")

    # Commit 1: xy
    _write(repo, "src/x.py", "def x():\n    return 1\n")
    _write(repo, "src/y.py", "def y():\n    return 1\n")
    _git(repo, "add", "src/x.py", "src/y.py")
    _git(repo, "commit", "-q", "-m", "c1: xy")

    # Commit 2: x
    _write(repo, "src/x.py", "def x():\n    return 2\n")
    _git(repo, "add", "src/x.py")
    _git(repo, "commit", "-q", "-m", "c2: x")

    # Commit 3: xy
    _write(repo, "src/x.py", "def x():\n    return 3\n")
    _write(repo, "src/y.py", "def y():\n    return 2\n")
    _git(repo, "add", "src/x.py", "src/y.py")
    _git(repo, "commit", "-q", "-m", "c3: xy")

    # Commit 4: z
    _write(repo, "src/z.py", "def z():\n    return 1\n")
    _git(repo, "add", "src/z.py")
    _git(repo, "commit", "-q", "-m", "c4: z")

    # Sau 4 commit: ngưỡng 2 -> 2/3 = 0.6667; ngưỡng mặc định 3 -> vắng mặt.
    res_min2 = analyze_git_coupling(repo, min_co_changes=2, min_coupling=0.0)
    assert res_min2.available is True
    assert len(res_min2.pairs) == 1
    p4 = res_min2.pairs[0]
    assert (p4.file_a, p4.file_b) == ("src/x.py", "src/y.py")
    assert p4.co_changes == 2
    assert p4.changes_a == 3 and p4.changes_b == 2
    assert p4.max_denom == 3
    assert p4.coupling == 0.6667
    assert p4.coupling_max == 0.6667

    res_default_4 = analyze_git_coupling(repo)
    assert res_default_4.available is True
    assert res_default_4.pairs == []

    # Commit 5: xy -> ngưỡng mặc định 3 xuất hiện với 3/4 = 0.75.
    _write(repo, "src/x.py", "def x():\n    return 4\n")
    _write(repo, "src/y.py", "def y():\n    return 3\n")
    _git(repo, "add", "src/x.py", "src/y.py")
    _git(repo, "commit", "-q", "-m", "c5: xy")

    res_default_5 = analyze_git_coupling(repo)
    assert res_default_5.available is True
    assert res_default_5.status == "ok"
    assert len(res_default_5.pairs) == 1
    p5 = res_default_5.pairs[0]
    assert p5.co_changes == 3
    assert p5.changes_a == 4 and p5.changes_b == 3
    assert p5.max_denom == 4
    assert p5.coupling == 0.75
    assert p5.coupling_max == 0.75
    assert len(p5.shared_commits) == 3
    assert [c["subject"] for c in p5.shared_commits] == ["c5: xy", "c3: xy", "c1: xy"]


def test_cochange_missing_partners_and_no_graph_edge(tmp_path: Path) -> None:
    repo = tmp_path / "missing_partner_repo"
    repo.mkdir()
    _git(repo, "init", "-q")

    for idx in range(3):
        _write(repo, "a.py", f"def a(): return {idx}\n")
        _write(repo, "b.py", f"def b(): return {idx}\n")
        _git(repo, "add", "a.py", "b.py")
        _git(repo, "commit", "-q", "-m", f"pair {idx}")
    _write(repo, "a.py", "def a(): return 99\n")
    _git(repo, "add", "a.py")
    _git(repo, "commit", "-q", "-m", "solo a")

    report = git_coupling_report(repo, target_files=["a.py"])
    assert report["available"] is True
    assert report["coupling_max"] == 0.75
    assert len(report["missing_partners"]) == 1
    mp = report["missing_partners"][0]
    assert mp["changed_file"] == "a.py"
    assert mp["partner_file"] == "b.py"
    assert mp["co_changes"] == 3
    assert mp["max_denom"] == 4
    assert mp["coupling_max"] == 0.75
    assert mp["is_graph_edge"] is False
    assert len(mp["shared_commits"]) == 3

    # Nếu cả hai tệp đều đã nằm trong diff thì không còn missing_partners.
    both = git_coupling_report(repo, target_files=["a.py", "b.py"])
    assert both["missing_partners"] == []


def test_cochange_window_scope_and_validation(tmp_path: Path) -> None:
    repo = tmp_path / "window_scope"
    repo.mkdir()
    _git(repo, "init", "-q")

    old_dt = (datetime.now(UTC) - timedelta(days=45)).strftime("%Y-%m-%dT%H:%M:%SZ")
    new_dt = (datetime.now(UTC) - timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")

    for idx in range(2):
        _write(repo, "pkg/a.py", f"A = {idx}\n")
        _write(repo, "pkg/b.py", f"B = {idx}\n")
        _git(repo, "add", "pkg/a.py", "pkg/b.py")
        _git(
            repo,
            "commit",
            "-q",
            "-m",
            f"old {idx}",
            env_extra={"GIT_AUTHOR_DATE": old_dt, "GIT_COMMITTER_DATE": old_dt},
        )

    for idx in range(2):
        _write(repo, "pkg/a.py", f"A = {10 + idx}\n")
        _write(repo, "pkg/b.py", f"B = {10 + idx}\n")
        _write(repo, "other/c.py", f"C = {10 + idx}\n")
        _git(repo, "add", "pkg/a.py", "pkg/b.py", "other/c.py")
        _git(
            repo,
            "commit",
            "-q",
            "-m",
            f"new {idx}",
            env_extra={"GIT_AUTHOR_DATE": new_dt, "GIT_COMMITTER_DATE": new_dt},
        )

    # Toàn bộ cửa sổ 6 tháng có 4 commit -> 4/4 = 1.0
    full_res = analyze_git_coupling(repo, scope="pkg")
    assert len(full_res.pairs) == 1
    assert full_res.pairs[0].co_changes == 4
    assert all(p.file_a.startswith("pkg/") and p.file_b.startswith("pkg/") for p in full_res.pairs)

    # Thu hẹp cửa sổ còn 7d -> chỉ còn 2 commit -> vắng ở ngưỡng mặc định 3!
    narrow_res = analyze_git_coupling(repo, window="7d", scope="pkg")
    assert narrow_res.pairs == []
    assert narrow_res.window["commit_count"] == 2

    # Tham số window / scope độc hại bị từ chối fail-closed
    bad_win = analyze_git_coupling(repo, window="--exec=evil")
    assert bad_win.available is False and bad_win.status == "invalid_window"
    bad_scope = analyze_git_coupling(repo, scope="../escape")
    assert bad_scope.available is False and bad_scope.status == "invalid_scope"


def test_cochange_fail_closed_shallow_no_git_and_hotspots_consistency(
    tmp_path: Path, monkeypatch, index_project,
) -> None:
    origin = tmp_path / "origin"
    origin.mkdir()
    _git(origin, "init", "-q")

    # 5 commits: xy, x, xy, z, xy
    _write(origin, "x.py", "def x(): return 1\n")
    _write(origin, "y.py", "def y(): return 1\n")
    _git(origin, "add", ".")
    _git(origin, "commit", "-q", "-m", "c1")

    _write(origin, "x.py", "def x(): return 2\n")
    _git(origin, "add", ".")
    _git(origin, "commit", "-q", "-m", "c2")

    _write(origin, "x.py", "def x(): return 3\n")
    _write(origin, "y.py", "def y(): return 2\n")
    _git(origin, "add", ".")
    _git(origin, "commit", "-q", "-m", "c3")

    _write(origin, "z.py", "def z(): return 1\n")
    _git(origin, "add", ".")
    _git(origin, "commit", "-q", "-m", "c4")

    _write(origin, "x.py", "def x(): return 4\n")
    _write(origin, "y.py", "def y(): return 3\n")
    _git(origin, "add", ".")
    _git(origin, "commit", "-q", "-m", "c5")

    # Kiểm chứng đồng nhất 100% giữa hotspots.py và coupling.py trên cùng tập commit
    store, _, _ = index_project(origin)
    hs = build_git_history(store, origin)
    cp = analyze_git_coupling(origin)
    assert hs["change_coupling"][0]["max_denom"] == cp.pairs[0].max_denom == 4
    assert hs["change_coupling"][0]["coupling_max"] == cp.pairs[0].coupling_max == 0.75
    hs_x = next(h for h in hs["hotspots"] if h["file"] == "x.py")
    assert hs_x["coupling_max"] == 0.75
    assert hs_x["max_denom"] == 4

    # Shallow clone (--depth=1) qua file:// URL phải fail-closed
    shallow = tmp_path / "shallow"
    subprocess.run(
        ["git", "clone", "--depth=1", origin.as_uri(), str(shallow)],
        check=True,
        capture_output=True,
    )
    sh_res = analyze_git_coupling(shallow)
    assert sh_res.available is False
    assert sh_res.status == "shallow_clone"
    assert sh_res.shallow_clone is True
    assert sh_res.history_limited is True
    assert sh_res.history_limit_reason == "shallow_clone"
    assert sh_res.pairs == []

    # Giả lập thiếu lệnh git (FileNotFoundError)
    def _missing_git(*args, **kwargs):
        raise FileNotFoundError("git not found")

    monkeypatch.setattr(coupling, "run_captured", _missing_git)
    no_git_res = analyze_git_coupling(origin)
    assert no_git_res.available is False
    assert no_git_res.status == "no_git"
    assert no_git_res.history_limited is True
    assert no_git_res.history_limit_reason == "no_git"
