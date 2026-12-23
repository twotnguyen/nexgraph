import os
import shutil
import subprocess
import threading
from pathlib import Path

import pytest

from nexgraph_engine.analysis.changes.freshness import freshness
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.pipeline.legacy_refresh import refresh_project
from nexgraph_engine.storage.store.graph_store import GraphStore

pytestmark = pytest.mark.skipif(shutil.which("git") is None, reason="cần git trong PATH")
GIT_ENV = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_SYSTEM": os.devnull}


def git(root: Path, *args: str) -> None:
    out = subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t.t", "-c", "commit.gpgsign=false", *args],
                         cwd=root, env=GIT_ENV, capture_output=True, text=True, encoding="utf-8")
    assert out.returncode == 0, out.stderr


def commit_all(root: Path) -> None:
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "c")


@pytest.fixture
def git_project(copy_fixture, index_project):
    root = copy_fixture("py_mini")
    git(root, "init", "-q", "-b", "main")
    commit_all(root)
    store, _, _ = index_project(root)
    return store, root


def test_fresh_right_after_index(git_project):
    store, root = git_project
    f = freshness(store, root)
    assert f["stale"] is False and f["changed_files"] == 0 and f["head_commit"] == f["index_commit"]


def test_source_change_is_detected_without_git_metadata(git_project, monkeypatch):
    store, root = git_project
    monkeypatch.setattr("nexgraph_engine.analysis.changes.freshness._git_head", lambda _root: None)
    (root / "util.py").write_text("def helper(x):\n    return x + 3\n")
    result = freshness(store, root)
    assert result["head_commit"] is None
    assert result["stale"] and result["changed_files"] == 1


def test_stale_after_edit_and_after_new_commit(git_project):
    store, root = git_project
    (root / "util.py").write_text("def helper(x):\n    return x + 2\n")
    assert freshness(store, root)["stale"] is True and freshness(store, root)["changed_files"] == 1
    commit_all(root)
    f = freshness(store, root)
    assert f["stale"] is True and f["head_commit"] != f["index_commit"]
    refresh_project(store, root)                       # hook post-commit làm đúng việc này
    f = freshness(store, root)
    assert f["stale"] is False and f["head_commit"] == f["index_commit"]


def test_uncommitted_edit_that_the_graph_already_has_is_not_stale(git_project):
    store, root = git_project
    (root / "util.py").write_text("def helper(x):\n    return x + 7\n")
    assert freshness(store, root)["stale"] is True
    refresh_project(store, root)  # app tự refresh khi mở thẻ Thay đổi; Git vẫn báo tệp đổi so với HEAD
    f = freshness(store, root)
    assert f["stale"] is False and f["changed_files"] == 0


def test_commit_without_indexable_changes_clears_stale_after_refresh(git_project):
    store, root = git_project
    (root / "NOTES.txt").write_text("x\n")
    commit_all(root)
    assert freshness(store, root)["stale"] is True
    refresh_project(store, root)
    assert freshness(store, root)["stale"] is False


def test_no_git_uses_baseline(copy_fixture, index_project):
    root = copy_fixture("py_mini")
    store, _, _ = index_project(root)
    assert freshness(store, root) == {**freshness(store, root), "head_commit": None, "stale": False}
    (root / "util.py").write_text("def helper(x):\n    return 0\n")
    assert freshness(store, root)["stale"] is True


def test_reverting_dirty_source_to_head_is_stale(git_project):
    store, root = git_project
    source = root / "util.py"
    original = source.read_text(encoding="utf-8")
    source.write_text("def helper(x):\n    return x + 7\n")
    refresh_project(store, root)
    source.write_text(original)
    assert freshness(store, root)["stale"] is True


def test_recent_edit_with_unchanged_stat_is_still_hashed(copy_fixture, index_project, monkeypatch):
    """Cùng luật với refresh_project: stat không đổi thì tin, trừ khi mtime vừa mới đây (sửa hai lần trong một giây)."""
    root = copy_fixture("py_mini")
    source = root / "util.py"
    # Máy CI chậm lập chỉ mục lâu hơn RACY_SECONDS thật, nên nới ngưỡng để mtime vẫn tính là "vừa mới đây".
    monkeypatch.setattr("nexgraph_engine.analysis.changes.freshness.RACY_SECONDS", 3600)
    monkeypatch.setattr("nexgraph_engine.pipeline.legacy_refresh.RACY_SECONDS", 3600)
    source.touch()  # mtime = bây giờ, như tệp vừa lưu ngay trước khi lập chỉ mục
    store, _, _ = index_project(root)
    stat = source.stat()
    original = source.read_text(encoding="utf-8")
    changed = original.replace("+ 1", "+ 2")
    assert len(changed) == len(original)
    source.write_text(changed)
    os.utime(source, ns=(stat.st_atime_ns, stat.st_mtime_ns))
    assert freshness(store, root)["changed_files"] == 1
    assert refresh_project(store, root).changed == 1
    assert freshness(store, root)["stale"] is False


def test_freshness_only_counts_discovered_scope_and_excludes(tmp_path, index_project):
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "main.py").write_text("def main():\n    return 1\n")
    (tmp_path / "src" / "ignored.py").write_text("def ignored():\n    return 1\n")
    (tmp_path / "outside.py").write_text("def outside():\n    return 1\n")
    store, _, _ = index_project(tmp_path)
    from nexgraph_engine.pipeline.legacy_indexer import Indexer
    import threading

    Indexer(store, tmp_path, on_progress=lambda event: None, cancel=threading.Event(),
            subdir="src", exclude=["src/ignored.py"]).run()
    (tmp_path / "outside.py").write_text("def outside():\n    return 2\n")
    (tmp_path / "src" / "ignored.py").write_text("def ignored():\n    return 2\n")
    assert freshness(store, tmp_path)["stale"] is False
    (tmp_path / "src" / "main.py").write_text("def main():\n    return 2\n")
    assert freshness(store, tmp_path)["changed_files"] == 1


def test_freshness_counts_indexed_documents_not_unindexed_media(tmp_path, index_project):
    (tmp_path / "main.py").write_text("def main():\n    return 1\n")
    (tmp_path / "notes.md").write_text("initial\n")
    (tmp_path / "audio.mp3").write_bytes(b"initial")
    store, _, _ = index_project(tmp_path)
    from nexgraph_engine.pipeline.legacy_indexer import Indexer
    import threading

    Indexer(store, tmp_path, on_progress=lambda event: None, cancel=threading.Event(), include_docs=True).run()
    (tmp_path / "notes.md").write_text("changed\n")
    (tmp_path / "audio.mp3").write_bytes(b"changed")
    assert freshness(store, tmp_path)["changed_files"] == 1


def test_stats_name_languages_with_generic_support_only(copy_fixture, index_project):
    from nexgraph_engine.interfaces.api.routes_graph import stats_json
    root = copy_fixture("py_mini")
    (root / "main.go").write_text("package main\n\nfunc main() {}\n")
    store, _, _ = index_project(root)
    assert stats_json(store, root)["generic_languages"] == ["go"]


def test_resolution_inputs_digest_marks_stale_without_head_or_source_changes(copy_fixture, index_project):
    root = copy_fixture("py_mini")
    tsconfig = root / "tsconfig.json"
    tsconfig.write_text('{"compilerOptions": {"baseUrl": "."}}\n', encoding="utf-8")
    git(root, "init", "-q", "-b", "main")
    commit_all(root)
    store, _, _ = index_project(root)

    f0 = freshness(store, root)
    assert f0["stale"] is False
    assert f0["resolution_config_changed"] is False
    assert f0["stale_reasons"] == []

    # Chỉ sửa tsconfig.json (giữ nguyên HEAD và toàn bộ tệp mã nguồn) -> phải báo stale + resolution_config
    tsconfig.write_text('{"compilerOptions": {"baseUrl": "./src"}}\n', encoding="utf-8")
    f1 = freshness(store, root)
    assert f1["head_commit"] == f1["index_commit"]
    assert f1["changed_files"] == 0
    assert f1["resolution_config_changed"] is True
    assert f1["stale"] is True
    assert f1["stale_reasons"] == ["resolution_config"]
    assert "tsconfig.json" not in str(f1["changed_file_paths"])

    refresh_project(store, root)
    f2 = freshness(store, root)
    # Refresh với 0 tệp mã nguồn thay đổi không được ghi đè digest cấu hình phân giải
    assert f2["resolution_config_changed"] is True
    assert f2["stale"] is True
    assert f2["stale_reasons"] == ["resolution_config"]

    # Chỉ lập chỉ mục lại đầy đủ mới cập nhật resolution_inputs_digest và xoá stale
    Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
    f3 = freshness(store, root)
    assert f3["resolution_config_changed"] is False
    assert f3["stale"] is False
    assert f3["stale_reasons"] == []


def test_compute_resolution_inputs_digest_returns_none_on_missing_or_unreadable_root(tmp_path, monkeypatch):
    from nexgraph_engine.indexing.index.source_state import compute_resolution_inputs_digest

    missing = tmp_path / "does_not_exist"
    assert compute_resolution_inputs_digest(missing) is None

    root = tmp_path / "proj"
    root.mkdir()
    (root / "app.py").write_text("def ok():\n    return 1\n", encoding="utf-8")
    store = GraphStore(open_graph_db(tmp_path / "g.db"))
    try:
        store.init_project("proj", has_git=False)
        Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert freshness(store, root)["stale"] is False

        def fail_scandir(_path):
            raise PermissionError("blocked")

        monkeypatch.setattr(os, "scandir", fail_scandir)
        assert compute_resolution_inputs_digest(root) is None
        f_unreadable = freshness(store, root)
        assert f_unreadable["stale"] is True
    finally:
        store.conn.close()


def test_refresh_pipeline_no_code_change_preserves_resolution_digest(tmp_path):
    from nexgraph_engine.pipeline.refresh import refresh_pipeline

    root = tmp_path / "proj_v2"
    root.mkdir()
    (root / "app.py").write_text("def ok():\n    return 1\n", encoding="utf-8")
    (root / "tsconfig.json").write_text('{"compilerOptions": {}}\n', encoding="utf-8")
    store = GraphStore(open_graph_db(tmp_path / "g2.db"))
    try:
        store.init_project("proj_v2", has_git=False)
        Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        before_digest = store.last_resolution_inputs_digest()
        assert before_digest is not None

        (root / "tsconfig.json").write_text('{"compilerOptions": {"strict": true}}\n', encoding="utf-8")
        res = refresh_pipeline(store, root, out_dir=tmp_path / "out_v2")
        assert res.change_kind == "UNCHANGED"
        assert store.last_resolution_inputs_digest() == before_digest
        assert freshness(store, root)["resolution_config_changed"] is True
        assert freshness(store, root)["stale"] is True
    finally:
        store.conn.close()


def test_resolution_inputs_digest_gitless_and_symlink_safe(tmp_path, index_project):
    from contextlib import suppress
    from nexgraph_engine.indexing.index.source_state import compute_resolution_inputs_digest

    root = tmp_path / "proj"
    root.mkdir()
    (root / "app.py").write_text("def run():\n    return 1\n", encoding="utf-8")
    (root / "pyproject.toml").write_text('[project]\nname = "demo"\n', encoding="utf-8")
    outside = tmp_path / "outside_tsconfig.json"
    outside.write_text('{"secret": true}\n', encoding="utf-8")
    with suppress(OSError):
        (root / "tsconfig.json").symlink_to(outside)

    digest_before = compute_resolution_inputs_digest(root)
    assert len(digest_before) == 64
    store, _, _ = index_project(root)
    assert freshness(store, root)["stale"] is False

    # Sửa pyproject.toml trên dự án không có Git -> vẫn phát hiện stale qua digest + moc_tep
    (root / "pyproject.toml").write_text('[project]\nname = "demo-v2"\n', encoding="utf-8")
    f = freshness(store, root)
    assert f["head_commit"] is None
    assert f["resolution_config_changed"] is True
    assert f["stale"] is True
    assert "resolution_config" in f["stale_reasons"]
    # Đảm bảo moc_tep không bị chèn hàng giả
    assert all(p == "app.py" for p in store.baseline())


def test_freshness_changed_file_paths_filtered_by_source_policy(copy_fixture, index_project):
    from nexgraph_engine.analysis.policy import SourcePolicy

    root = copy_fixture("py_mini")
    (root / "secret.py").write_text("def hidden():\n    return 9\n", encoding="utf-8")
    store, _, _ = index_project(root)
    (root / ".gitignore").write_text("secret.py\n", encoding="utf-8")
    (root / "util.py").write_text("def helper(x):\n    return x + 99\n", encoding="utf-8")
    (root / "secret.py").write_text("def hidden():\n    return 100\n", encoding="utf-8")

    unfiltered = freshness(store, root)
    assert unfiltered["changed_files"] == 2
    assert set(unfiltered["changed_file_paths"]) == {"secret.py", "util.py"}

    filtered = freshness(store, root, source=SourcePolicy(root, store.last_exclude()))
    assert filtered["changed_files"] == 1
    assert filtered["changed_file_paths"] == ["util.py"]
