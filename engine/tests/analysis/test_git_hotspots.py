"""Kiểm thử phân tích lịch sử Git, hotspots, bus factor, change coupling và snapshots (`analysis/history/hotspots.py`)."""
from __future__ import annotations

import json
import subprocess
from pathlib import Path

from nexgraph_engine.analysis.arch.delta import persist_arch_snapshot
from nexgraph_engine.analysis.history.hotspots import build_git_history
from nexgraph_engine.analysis.query.source_policy import SourcePolicy


def _write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def _git(root: Path, *args: str, name: str = "Alice", email: str = "alice@example.com") -> str:
    proc = subprocess.run(
        ["git", "-c", f"user.name={name}", "-c", f"user.email={email}", *args],
        cwd=root,
        check=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    return proc.stdout.strip()


def test_non_git_directory_returns_empty_structure(tmp_path: Path, index_project) -> None:
    root = tmp_path / "plain_dir"
    _write(root, "src/app.py", "def run():\n    return 1\n")
    store, _, _ = index_project(root)

    res = build_git_history(store, root)
    assert res == {
        "has_git": False,
        "reason": "not_repo",
        "head_sha": None,
        "branch": None,
        "shallow_clone": False,
        "history_limited": True,
        "history_limit_reason": "not_repo",
        "scope": None,
        "window": None,
        "timeline": [],
        "hotspots": [],
        "bus_factor": [],
        "change_coupling": [],
        "snapshots": [],
        "stats": {
            "commits": 0,
            "contributors": 0,
            "files": 0,
            "hotspot_files": 0,
            "coupling_pairs": 0,
            "bus_factor_risk_areas": 0,
        },
        "evidence": [],
    }


def test_git_history_hotspots_coupling_bus_factor_unicode_and_source_policy(
    tmp_path: Path, index_project
) -> None:
    root = tmp_path / "Nhóm 8_Repo"
    root.mkdir(parents=True)
    _git(root, "init")

    # Commit 1: Alice adds core/auth.py + core/session.py + secret .env
    _write(root, "core/auth.py", "def login(u):\n    return check(u)\n\ndef check(u):\n    return bool(u)\n")
    _write(root, "core/session.py", "from core.auth import login\n\ndef start(u):\n    return login(u)\n")
    _write(root, ".env", "API_SECRET=super-secret-value\n")
    _git(root, "add", "core/auth.py", "core/session.py", ".env")
    _git(root, "commit", "-m", "feat: initial auth and session", name="Alice", email="alice@example.com")

    # Commit 2: Alice modifies core/auth.py + core/session.py + adds Unicode file
    _write(root, "core/auth.py", "def login(u):\n    return check(u)\n\ndef check(u):\n    return u != ''\n\ndef logout():\n    return True\n")
    _write(root, "core/session.py", "from core.auth import login, logout\n\ndef start(u):\n    return login(u)\n")
    _write(root, "Nhóm 8/tài_liệu.py", "def chao():\n    return 'xin chào'\n")
    _git(root, "add", "core/auth.py", "core/session.py", "Nhóm 8/tài_liệu.py")
    _git(root, "commit", "-m", "feat: extend auth & add unicode module", name="Alice", email="alice@example.com")

    # Commit 3: Bob adds api/routes.py and updates core/auth.py
    _write(root, "api/routes.py", "from core.auth import login\n\ndef handle():\n    return login('a')\n")
    _write(root, "core/auth.py", "def login(u):\n    return check(u)\n\ndef check(u):\n    return bool(u and len(u) > 1)\n\ndef logout():\n    return True\n")
    _git(root, "add", "api/routes.py", "core/auth.py")
    _git(root, "commit", "-m", "feat: add api route", name="Bob", email="bob@example.com")

    # Commit 4: Alice updates api/routes.py so api/ has 2 contributors (50/50 -> not at_risk)
    _write(root, "api/routes.py", "from core.auth import login, logout\n\ndef handle():\n    return login('b')\n")
    _git(root, "add", "api/routes.py")
    _git(root, "commit", "-m", "fix: api logout import", name="Alice", email="alice@example.com")

    store, _, _ = index_project(root)
    policy = SourcePolicy(root, store.last_exclude())
    res = build_git_history(store, root, keep_file=policy.allows, max_commits=50, lang="vi")

    assert res["has_git"] is True
    assert isinstance(res["head_sha"], str) and len(res["head_sha"]) >= 40

    # .env MUST NEVER appear anywhere in the returned payload
    dumped = json.dumps(res, ensure_ascii=False)
    assert ".env" not in dumped
    assert "API_SECRET" not in dumped

    # Timeline ordering (newest first) & fields
    assert len(res["timeline"]) == 4
    latest = res["timeline"][0]
    assert latest["message"] == "fix: api logout import"
    assert latest["author"] == "Alice"
    assert len(latest["short_sha"]) >= 7
    assert latest["files_changed"] == 1

    # Commit 1 touched 2 allowed files (.env excluded)
    oldest = res["timeline"][-1]
    assert oldest["files_changed"] == 2

    # Hotspots include Unicode file and rank core/auth.py high
    hotspot_files = [h["file"] for h in res["hotspots"]]
    assert "core/auth.py" in hotspot_files
    assert "Nhóm 8/tài_liệu.py" in hotspot_files
    top_hs = res["hotspots"][0]
    assert top_hs["file"] == "core/auth.py"
    assert top_hs["commits_count"] == 3
    assert top_hs["churn"] > 0
    assert top_hs["complexity"] >= 1
    assert top_hs["hotspot_score"] >= top_hs["commits_count"]
    assert "Alice" in top_hs["top_authors"]

    # Change coupling: core/auth.py & core/session.py co-changed 2 times
    pairs = {(c["file_a"], c["file_b"]): c for c in res["change_coupling"]}
    assert ("core/auth.py", "core/session.py") in pairs
    assert pairs[("core/auth.py", "core/session.py")]["co_changes"] == 2
    assert pairs[("core/auth.py", "core/session.py")]["support_pct"] > 0

    # Bus factor: api has 2 authors (50/50, not at risk); Nhóm 8 has 1 author (100%, at risk)
    bf_by_area = {b["area"]: b for b in res["bus_factor"]}
    assert bf_by_area["api"]["contributors_count"] == 2
    assert bf_by_area["api"]["at_risk"] is False
    assert bf_by_area["Nhóm 8"]["contributors_count"] == 1
    assert bf_by_area["Nhóm 8"]["at_risk"] is True

    # Stats & evidence
    assert res["stats"]["commits"] == 4
    assert res["stats"]["contributors"] == 2
    assert res["stats"]["hotspot_files"] == len(res["hotspots"])
    assert res["stats"]["coupling_pairs"] == len(res["change_coupling"])
    assert res["stats"]["bus_factor_risk_areas"] >= 1
    assert len(res["evidence"]) >= 1
    assert all(ev["file"] != ".env" for ev in res["evidence"])


def test_git_history_snapshots_and_arch_delta(tmp_path: Path, index_project) -> None:
    root = tmp_path / "snap_repo"
    root.mkdir(parents=True)
    _git(root, "init")

    _write(root, "mod_a/a.py", "def fa():\n    return 1\n")
    _git(root, "add", "mod_a/a.py")
    _git(root, "commit", "-m", "v1")
    sha1 = _git(root, "rev-parse", "HEAD")

    store1, _, _ = index_project(root)
    persist_arch_snapshot(store1, root, commit_sha=sha1)

    _write(root, "mod_b/b.py", "from mod_a.a import fa\n\ndef fb():\n    return fa()\n")
    _git(root, "add", "mod_b/b.py")
    _git(root, "commit", "-m", "v2")
    sha2 = _git(root, "rev-parse", "HEAD")

    # Re-index into same store is simulated by persisting snapshot2 into store1 after adding nodes,
    # or copying snapshot1 into store2:
    store2, _, _ = index_project(root)
    snap1 = store1.get_arch_snapshot(sha1)
    assert snap1 is not None
    store2.save_arch_snapshot(sha1, snap1.arch_json, created_at=1000)
    persist_arch_snapshot(store2, root, commit_sha=sha2)

    res = build_git_history(store2, root, lang="en")
    assert len(res["snapshots"]) == 2
    assert res["snapshots"][0]["commit_sha"] == sha2
    assert res["snapshots"][1]["commit_sha"] == sha1
    assert res["snapshots"][0]["delta_from_previous"] is not None
    assert "summary" in res["snapshots"][0]["delta_from_previous"]


def test_git_history_subfolder_project_uses_relative_paths_and_rich_fields(
    tmp_path: Path, index_project
) -> None:
    """Dự án là thư mục con của repo: chỉ lấy commit chạm thư mục đó, đường dẫn tương đối theo dự án."""
    repo = tmp_path / "mono"
    root = repo / "apps" / "web"
    _write(root, "src/a.py", "def a():\n    return 1\n")
    _write(root, "src/b.py", "def b():\n    return 2\n")
    _write(repo, "other/x.py", "X = 1\n")
    _git(repo, "init", "-q", "-b", "main")
    _git(repo, "add", ".")
    _git(repo, "commit", "-q", "-m", "init")
    _write(root, "src/a.py", "def a():\n    return 10\n\n\ndef a2():\n    return 3\n")
    _write(root, "src/b.py", "def b():\n    return 20\n")
    _git(repo, "add", ".", name="Bob", email="bob@example.com")
    _git(repo, "commit", "-q", "-m", "both", name="Bob", email="bob@example.com")
    _write(repo, "other/x.py", "X = 2\n")
    _git(repo, "add", ".")
    _git(repo, "commit", "-q", "-m", "outside only")
    _write(root, "src/a.py", "def a():\n    return 11\n")
    _write(root, "src/b.py", "def b():\n    return 21\n")
    _git(repo, "add", ".")
    _git(repo, "commit", "-q", "-m", "both again")

    store, _, _ = index_project(root)
    res = build_git_history(store, root)

    assert res["has_git"] is True
    assert res["branch"] == "main"
    # Commit "outside only" không chạm apps/web nên bị loại.
    assert [t["message"] for t in res["timeline"]] == ["both again", "both", "init"]
    files = {h["file"] for h in res["hotspots"]}
    assert files == {"src/a.py", "src/b.py"}
    assert res["stats"]["files"] == 2

    top = res["timeline"][1]
    assert top["insertions"] > 0 and top["deletions"] > 0

    hot_a = next(h for h in res["hotspots"] if h["file"] == "src/a.py")
    assert hot_a["commits_count"] == 3
    assert hot_a["authors_count"] == 2
    assert hot_a["insertions"] >= hot_a["deletions"] > 0

    area = next(a for a in res["bus_factor"] if a["area"] == "src")
    # Mỗi commit tính một lần cho vùng dù sửa hai tệp.
    assert area["total_commits"] == 3
    assert area["contributors"][0] == {"author": "Alice", "commits": 2, "share_pct": 66.7}
    assert area["files"] == ["src/a.py", "src/b.py"]

    pair = res["change_coupling"][0]
    assert (pair["file_a"], pair["file_b"]) == ("src/a.py", "src/b.py")
    assert pair["co_changes"] == 3
    assert pair["commits_a"] == pair["commits_b"] == 3
    assert pair["coupling_pct"] == 100.0
    assert pair["max_denom"] == 3
    assert pair["coupling_max"] == 1.0


def test_git_hotspots_shallow_clone_scope_window_and_no_git(
    tmp_path: Path, monkeypatch, index_project
) -> None:
    import nexgraph_engine.analysis.history.hotspots as hotspots_mod

    origin = tmp_path / "origin_hs"
    origin.mkdir(parents=True)
    _git(origin, "init", "-q")

    _write(origin, "core/a.py", "def a(): return 1\n")
    _write(origin, "core/b.py", "def b(): return 1\n")
    _git(origin, "add", ".")
    _git(origin, "commit", "-q", "-m", "feat: c1")

    _write(origin, "core/a.py", "def a(): return 2\n")
    _git(origin, "add", ".")
    _git(origin, "commit", "-q", "-m", "fix: c2")

    _write(origin, "core/a.py", "def a(): return 3\n")
    _write(origin, "core/b.py", "def b(): return 2\n")
    _write(origin, "ui/view.py", "def v(): return 1\n")
    _git(origin, "add", ".")
    _git(origin, "commit", "-q", "-m", "feat: c3")

    store, _, _ = index_project(origin)
    full = build_git_history(store, origin, scope="core", window="30d")
    assert full["has_git"] is True
    assert full["shallow_clone"] is False
    assert full["history_limited"] is False
    assert full["scope"] == "core"
    assert full["window"] == "30d"
    assert {h["file"] for h in full["hotspots"]} == {"core/a.py", "core/b.py"}
    pair = full["change_coupling"][0]
    assert pair["co_changes"] == 2
    assert pair["max_denom"] == 3
    assert pair["coupling_max"] == 0.6667

    # Shallow clone (--depth=1) gắn nhãn `shallow_clone=True`, `history_limited=True`
    shallow = tmp_path / "shallow_hs"
    subprocess.run(
        ["git", "clone", "--depth=1", origin.as_uri(), str(shallow)],
        check=True,
        capture_output=True,
    )
    sh_store, _, _ = index_project(shallow)
    sh_res = build_git_history(sh_store, shallow)
    assert sh_res["has_git"] is True
    assert sh_res["shallow_clone"] is True
    assert sh_res["history_limited"] is True
    assert sh_res["history_limit_reason"] == "shallow_clone"
    assert all(h["shallow_clone"] is True and h["history_limited"] is True for h in sh_res["hotspots"])

    # Tham số window/scope độc hại bị chặn fail-closed
    bad_win = build_git_history(store, origin, window="--bad")
    assert bad_win["has_git"] is False and bad_win["history_limit_reason"] == "invalid_window"
    bad_scope = build_git_history(store, origin, scope="../secret")
    assert bad_scope["has_git"] is False and bad_scope["history_limit_reason"] == "invalid_scope"

    # Giả lập thiếu lệnh git (`FileNotFoundError`)
    def _missing_git(*args, **kwargs):
        raise FileNotFoundError("git missing")

    monkeypatch.setattr(hotspots_mod, "run_captured", _missing_git)
    no_git_res = build_git_history(store, origin)
    assert no_git_res["has_git"] is False
    assert no_git_res["history_limited"] is True
    assert no_git_res["history_limit_reason"] == "no_git"
