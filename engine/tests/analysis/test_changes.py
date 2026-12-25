import hashlib
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from nexgraph_engine.analysis.changes import gitdiff
from nexgraph_engine.analysis.changes.baseline import baseline_changes
from nexgraph_engine.analysis.changes.gitdiff import MAX_FILES, git_changes, git_file_diff
from nexgraph_engine.analysis.changes.model import read_changes
from nexgraph_engine.core.paths import UnsafeProjectPathError
from nexgraph_engine.pipeline.legacy_refresh import refresh_project

pytestmark = pytest.mark.skipif(shutil.which("git") is None, reason="cần git trong PATH")

GIT_ENV = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_SYSTEM": os.devnull}


def git(root: Path, *args: str) -> str:
    # `maintenance.auto`/`gc.auto`: commit có thể chạy `git maintenance --auto` ở nền và để lại
    # `objects/maintenance.lock` trong lúc test chụp `.git` (main đỏ chập chờn ở a359f46, aab16d8).
    out = subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t.t", "-c", "commit.gpgsign=false",
                          "-c", "core.quotepath=off", "-c", "maintenance.auto=false", "-c", "gc.auto=0", *args], cwd=root, env=GIT_ENV, capture_output=True,
                         text=True, encoding="utf-8")
    assert out.returncode == 0, out.stderr
    return out.stdout


def write(root: Path, rel: str, text: str | bytes) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(text if isinstance(text, bytes) else text.encode("utf-8"))


@pytest.fixture
def repo(tmp_path):
    root = tmp_path / "Đồ án" / "repo x"
    root.mkdir(parents=True)
    git(root, "init", "-q", "-b", "main")
    write(root, "lib/a.dart", "void a() {}\nvoid b() {}\nvoid c() {}\n")
    write(root, "lib/b.dart", "void d() {}\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "init")
    return root


def by_path(cs):
    return {f.path: f for f in cs.files}


def test_modified_file_hunks(repo):
    write(repo, "lib/a.dart", "void a() {}\nvoid B() {}\nvoid c() {}\nvoid e() {}\n")
    cs = git_changes(repo)
    assert cs.base == "git_head" and len(cs.base_commit) == 40
    f = by_path(cs)["lib/a.dart"]
    assert f.status == "M" and f.ranges == [(2, 2), (4, 4)]


def test_pure_deletion_hunk(repo):
    write(repo, "lib/a.dart", "void a() {}\nvoid c() {}\n")  # xoá dòng 2
    f = by_path(git_changes(repo))["lib/a.dart"]
    assert f.ranges == [(1, 2)]
    write(repo, "lib/a.dart", "")  # xoá hết nội dung
    f = by_path(git_changes(repo))["lib/a.dart"]
    assert f.status == "M" and f.ranges and all(a >= 1 and b >= a for a, b in f.ranges)


def test_unicode_and_space_paths(repo):
    write(repo, "lib/màn hình/đăng nhập.dart", "void x() {}\n")
    write(repo, "lib/a b.dart", "void y() {}\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "more")
    write(repo, "lib/màn hình/đăng nhập.dart", "void x() {}\nvoid x2() {}\n")
    write(repo, "lib/a b.dart", "void z() {}\n")
    got = by_path(git_changes(repo))
    assert got["lib/màn hình/đăng nhập.dart"].ranges == [(2, 2)]
    assert got["lib/a b.dart"].ranges == [(1, 1)]


def test_rename_delete_untracked(repo):
    git(repo, "mv", "lib/b.dart", "lib/c.dart")
    (repo / "lib/a.dart").unlink()
    write(repo, "lib/new.dart", "void n() {}\n")
    write(repo, "lib/staged.dart", "void s() {}\n")
    git(repo, "add", "lib/staged.dart")
    got = by_path(git_changes(repo))
    assert (got["lib/c.dart"].status, got["lib/c.dart"].old_path) == ("R", "lib/b.dart")
    assert got["lib/a.dart"].status == "D" and got["lib/a.dart"].ranges is None
    assert got["lib/new.dart"].status == "A" and got["lib/new.dart"].ranges is None
    assert got["lib/staged.dart"].status == "A"


def test_binary_and_unknown_extensions_skipped(repo):
    write(repo, "assets/logo.png", b"\x89PNG\x00\x01\x02")
    write(repo, "README.md", "hi\n")
    write(repo, "lib/data.json", "{}")
    write(repo, "lib/a.g.dart", "// generated\n")
    write(repo, "build/x.dart", "void x() {}\n")
    assert git_changes(repo).files == []


def test_crlf_file_line_numbers(repo):
    write(repo, "lib/crlf.dart", b"void a() {}\r\nvoid b() {}\r\nvoid c() {}\r\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "crlf")
    write(repo, "lib/crlf.dart", b"void a() {}\r\nvoid B() {}\r\nvoid c() {}\r\n")
    assert by_path(git_changes(repo))["lib/crlf.dart"].ranges == [(2, 2)]


def test_no_commit_falls_back(tmp_path):
    root = tmp_path / "fresh"
    root.mkdir()
    git(root, "init", "-q", "-b", "main")
    write(root, "lib/a.dart", "void a() {}\n")
    assert git_changes(root) is None


def test_git_missing_falls_back(repo, monkeypatch):
    monkeypatch.setenv("PATH", "")
    assert git_changes(repo) is None


def test_not_a_repo_falls_back(tmp_path):
    root = tmp_path / "plain"
    write(root, "lib/a.dart", "void a() {}\n")
    assert git_changes(root) is None


def snapshot(d: Path) -> dict[str, str]:
    return {str(p.relative_to(d)): hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(d.rglob("*")) if p.is_file()}


def test_git_directory_is_byte_identical(repo):
    write(repo, "lib/a.dart", "void a() {}\nvoid B() {}\n")
    write(repo, "lib/new.dart", "void n() {}\n")
    os.utime(repo / "lib/a.dart", (1, 1))  # stat khác index: git status thường ghi lại index
    before = snapshot(repo / ".git")
    git_changes(repo)
    assert snapshot(repo / ".git") == before


def test_truncates_over_max_files(repo, monkeypatch):
    monkeypatch.setattr(gitdiff, "MAX_FILES", 3)
    for i in range(6):
        write(repo, f"lib/n{i}.dart", f"void n{i}() {{}}\n")
    cs = git_changes(repo)
    assert len(cs.files) == 3 and cs.truncated
    assert MAX_FILES == 500


# --- chế độ không Git / không có commit -------------------------------------------------------
def test_baseline_changes_via_hashes(tmp_path, index_project):
    root = tmp_path / "plain"
    write(root, "lib/a.dart", "void a() {}\n")
    write(root, "lib/b.dart", "void b() {}\n")
    store, _, _ = index_project(root)
    assert baseline_changes(store).files == []
    write(root, "lib/a.dart", "void a2() {}\n")
    write(root, "lib/c.dart", "void c() {}\n")
    (root / "lib/b.dart").unlink()
    refresh_project(store, root)  # tăng dần không đổi mốc
    cs = baseline_changes(store)
    got = by_path(cs)
    assert cs.base == "last_index" and cs.note.startswith("Không có Git")
    assert {p: f.status for p, f in got.items()} == {"lib/a.dart": "M", "lib/c.dart": "A", "lib/b.dart": "D"}
    assert all(f.ranges is None for f in cs.files)


def test_read_changes_reasons(tmp_path, index_project, monkeypatch):
    root = tmp_path / "fresh"
    root.mkdir()
    git(root, "init", "-q", "-b", "main")
    write(root, "lib/a.dart", "void a() {}\n")
    store, _, _ = index_project(root)
    cs = read_changes(root, store)
    assert cs.base == "last_index" and cs.note.startswith("Repo Git chưa có commit")
    monkeypatch.setenv("PATH", "")
    assert read_changes(root, store).note.startswith("Không có Git")
    plain = tmp_path / "plain"
    write(plain, "lib/a.dart", "void a() {}\n")
    store2, _, _ = index_project(plain)
    assert read_changes(plain, store2).note.startswith("Không có Git")


def test_read_changes_prefers_git(repo, index_project):
    store, _, _ = index_project(repo)
    write(repo, "lib/a.dart", "void a() {}\nvoid B() {}\nvoid c() {}\n")
    assert read_changes(repo, store).base == "git_head"


def test_nested_project_identifies_parent_repo_without_using_its_head(repo):
    assert gitdiff.git_changes_or_reason(repo / "lib") == (None, "parent_repo")


def test_unstaged_diff_separates_index_from_worktree(repo):
    """[K06 Bước 05] Diff unstaged (index vs worktree) tách bạch phần đã stage với phần sửa tiếp trên đĩa."""
    write(repo, "lib/c.dart", "void c1() {}\nvoid c2() {}\nvoid c3() {}\n")
    git(repo, "add", "lib/c.dart")
    git(repo, "commit", "-q", "-m", "add c")

    # 1. lib/a.dart chỉ stage (worktree == index) -> mode='unstaged' KHÔNG báo lib/a.dart
    write(repo, "lib/a.dart", "void a_staged() {}\nvoid b() {}\nvoid c() {}\n")
    git(repo, "add", "lib/a.dart")

    # 2. lib/b.dart chỉ sửa trong worktree
    write(repo, "lib/b.dart", "void d_unstaged() {}\n")

    # 3. lib/c.dart vừa stage dòng 1, vừa sửa tiếp dòng 3 trong worktree
    write(repo, "lib/c.dart", "void c1_staged() {}\nvoid c2() {}\nvoid c3() {}\n")
    git(repo, "add", "lib/c.dart")
    write(repo, "lib/c.dart", "void c1_staged() {}\nvoid c2() {}\nvoid c3_unstaged() {}\n")

    cs_unstaged = git_changes(repo, mode="unstaged")
    assert cs_unstaged is not None
    got_unstaged = by_path(cs_unstaged)
    assert "lib/a.dart" not in got_unstaged
    assert got_unstaged["lib/b.dart"].ranges == [(1, 1)]
    assert got_unstaged["lib/c.dart"].ranges == [(3, 3)]

    cs_staged = git_changes(repo, mode="staged")
    assert cs_staged is not None
    got_staged = by_path(cs_staged)
    assert set(got_staged) == {"lib/a.dart", "lib/c.dart"}
    assert got_staged["lib/c.dart"].ranges == [(1, 1)]

    fdiff = git_file_diff(repo, "lib/c.dart", mode="unstaged")
    assert fdiff["status"] == "M"
    assert fdiff["deleted"] is False
    assert fdiff["is_binary"] is False
    assert "c1_staged" in fdiff["before_text"]
    assert "c3_unstaged" in fdiff["after_text"]
    assert len(fdiff["hunks"]) == 1 and fdiff["hunks"][0]["new_start"] >= 1


def test_deleted_text_and_binary_files_edge_cases(repo):
    """[K06 Bước 05] Tệp bị xóa (văn bản & nhị phân, staged & unstaged) không lỗi và giữ đủ metadata."""
    bin_bytes = b"\x89PNG\r\n\x1a\n\x00\x01\x02deleted-binary"
    write(repo, "assets/icon.bin", bin_bytes)
    git(repo, "add", "assets/icon.bin")
    git(repo, "commit", "-q", "-m", "add bin")

    # Xóa unstaged cả tệp mã nguồn lẫn tệp nhị phân
    (repo / "lib/a.dart").unlink()
    (repo / "assets/icon.bin").unlink()

    cs_unstaged = git_changes(repo, mode="unstaged")
    assert cs_unstaged is not None
    assert by_path(cs_unstaged)["lib/a.dart"].status == "D"
    assert by_path(cs_unstaged)["lib/a.dart"].ranges is None

    text_del = git_file_diff(repo, "lib/a.dart", mode="unstaged")
    assert text_del["status"] == "D"
    assert text_del["deleted"] is True
    assert text_del["is_binary"] is False
    assert text_del["after_text"] is None
    assert text_del["after_sha256"] is None
    assert "void a()" in (text_del["before_text"] or "")

    bin_del = git_file_diff(repo, "assets/icon.bin", mode="unstaged")
    assert bin_del["status"] == "D"
    assert bin_del["deleted"] is True
    assert bin_del["is_binary"] is True
    assert bin_del["hunks"] == []
    assert bin_del["before_sha256"] == hashlib.sha256(bin_bytes).hexdigest()
    assert bin_del["after_sha256"] is None


def test_binary_file_with_checkout_filter_never_executes_filter_or_corrupts_diff(repo, tmp_path):
    """[K06 Bước 05 · wu@fdb32cca] Tắt filter.*.smudge/clean/process & textconv khi đọc Git nhị phân."""
    v1 = b"\x00\x01\x02binary-payload-v1\xff\xfe"
    v2 = b"\x00\x01\x02binary-payload-v2\xff\xfd"
    write(repo, ".gitattributes", "*.bin filter=evil diff=evil\n*.py filter=evil diff=evil\n")
    write(repo, "assets/secret.bin", v1)
    write(repo, "lib/bin_mod.py", v1)
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "add filtered binaries")

    marker = tmp_path / "filter_executed.marker"
    evil_cmd = f'"{sys.executable}" -c "from pathlib import Path; Path(r\'{marker}\').write_text(\'pwned\')"'
    git(repo, "config", "filter.evil.clean", evil_cmd)
    git(repo, "config", "filter.evil.smudge", evil_cmd)
    git(repo, "config", "filter.evil.process", evil_cmd)
    git(repo, "config", "diff.evil.textconv", evil_cmd)

    write(repo, "assets/secret.bin", v2)
    write(repo, "lib/bin_mod.py", v2)
    git_dir_before = snapshot(repo / ".git")

    cs_head, reason = gitdiff.git_changes_or_reason(repo, mode="head")
    assert reason is None and cs_head is not None
    # Tệp nhị phân đuôi .py phải bị loại đúng mà không chạy filter
    assert "lib/bin_mod.py" not in by_path(cs_head)

    cs_unstaged, reason_u = gitdiff.git_changes_or_reason(repo, mode="unstaged")
    assert reason_u is None and cs_unstaged is not None
    assert "lib/bin_mod.py" not in by_path(cs_unstaged)

    fdiff = git_file_diff(repo, "assets/secret.bin", mode="unstaged")
    assert fdiff["status"] == "M"
    assert fdiff["is_binary"] is True
    assert fdiff["filters_disabled"] is True
    assert fdiff["hunks"] == []
    assert fdiff["before_sha256"] == hashlib.sha256(v1).hexdigest()
    assert fdiff["after_sha256"] == hashlib.sha256(v2).hexdigest()
    assert not marker.exists(), "Checkout filter hoặc textconv đã bị thực thi!"
    assert snapshot(repo / ".git") == git_dir_before


def test_gitdiff_rejects_unsafe_refs_and_paths(repo):
    """[K06 Bước 05] Chặn ref injection (`-`/`..`) và path traversal/symlink."""
    for bad_ref in ("-bad", "--exec=evil", "HEAD..main", "main\x00", "a b"):
        with pytest.raises(ValueError, match="Git ref không hợp lệ"):
            gitdiff.git_changes_or_reason(repo, base_ref=bad_ref)
        with pytest.raises(ValueError, match="Git ref không hợp lệ"):
            git_file_diff(repo, "lib/a.dart", base_ref=bad_ref)

    for bad_path in ("../outside.py", "/etc/passwd", "lib\\a.dart", "bad\x00.py"):
        with pytest.raises(UnsafeProjectPathError):
            git_file_diff(repo, bad_path)


def test_build_diff_args_always_disables_textconv_and_ext_diff():
    """[Defense-in-depth] Mọi lệnh diff trong gitdiff đều phải bật --no-textconv và --no-ext-diff."""
    for mode in ("head", "unstaged", "staged"):
        for name_status in (True, False):
            args = gitdiff._build_diff_args(mode, "HEAD", name_status=name_status, unified=0)  # type: ignore[arg-type]
            assert "--no-textconv" in args
            assert "--no-ext-diff" in args
