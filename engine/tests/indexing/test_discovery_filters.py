"""CH-07: Kiểm thử lọc tệp 4 tầng đồng bộ với `detect.py` và đọc đủ 5 khóa `.graphifyrc`."""
from __future__ import annotations

from pathlib import Path

from nexgraph_engine.indexing.index.discovery import discover, load_graphifyrc_config


def _write(root: Path, rel: str, text: str = "def ok():\n    return 1\n") -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def test_four_layer_ignore_gitignore_graphifyignore_git_info_exclude_and_no_gitignore(tmp_path: Path):
    _write(tmp_path, ".gitignore", "gi_ignored.py\n")
    _write(tmp_path, ".graphifyignore", "gf_ignored.py\n")
    _write(tmp_path, ".git/info/exclude", "info_ignored.py\n")
    for rel in ("keep.py", "gi_ignored.py", "gf_ignored.py", "info_ignored.py"):
        _write(tmp_path, rel)

    # Mặc định: cả 3 tầng ignore đều có tác dụng
    assert [f.rel_path for f in discover(tmp_path)] == ["keep.py"]

    # `no_gitignore=True`: bỏ qua `.gitignore` và `.git/info/exclude`, nhưng `.graphifyignore` VẪN có tác dụng
    assert [f.rel_path for f in discover(tmp_path, no_gitignore=True)] == [
        "gi_ignored.py",
        "info_ignored.py",
        "keep.py",
    ]


def test_git_worktree_commondir_info_exclude_and_unc_rejected(tmp_path: Path):
    # Mô phỏng linked worktree (`.git` là tệp trỏ tới `gitdir:` có `commondir`)
    common_git = tmp_path / "common.git"
    _write(common_git, "info/exclude", "wt_excluded.py\n")
    worktree_git = tmp_path / "wt.git"
    _write(worktree_git, "commondir", str(common_git) + "\n")

    proj = tmp_path / "repo"
    _write(proj, ".git", f"gitdir: {worktree_git}\n")
    _write(proj, "wt_excluded.py")
    _write(proj, "keep.py")
    assert [f.rel_path for f in discover(proj)] == ["keep.py"]

    # UNC path trong `.git` bị chặn an toàn (GHSA-g6c9-j4vm-mwq4)
    unc_proj = tmp_path / "unc_repo"
    _write(unc_proj, ".git", "gitdir: //attacker-smb/share/git\n")
    _write(unc_proj, "keep.py")
    assert [f.rel_path for f in discover(unc_proj)] == ["keep.py"]


def test_sensitive_files_filtered_in_discover_while_sparing_real_source(tmp_path: Path):
    _write(tmp_path, "secrets.yaml", "db_pass: topsecret\n")
    _write(tmp_path, "credentials.json", '{"key": "secret"}\n')
    _write(tmp_path, "secret.txt", "my secret\n")
    _write(tmp_path, "api_token.txt", "tok_12345\n")
    _write(tmp_path, ".env", "API_KEY=123\n")
    _write(tmp_path, "secrets/db.yaml", "pass: 123\n")
    _write(tmp_path, ".ssh/notes.md", "# SSH\n")
    _write(tmp_path, ".env.md", "# Env\n")
    # Các tệp an toàn phải được giữ lại
    _write(tmp_path, "src/auth_token.py", "def issue_token():\n    return 'x'\n")
    _write(tmp_path, "docs/token-economics-guide.md", "# Token Economics\n")
    _write(tmp_path, "package.json", '{"name": "demo"}\n')
    _write(tmp_path, "app.yaml", "name: demo\n")

    stats: dict[str, int] = {}
    found = [f.rel_path for f in discover(tmp_path, include_docs=True, include_config=True, skip_stats=stats)]
    assert "secrets.yaml" not in found
    assert "credentials.json" not in found
    assert "secret.txt" not in found
    assert "api_token.txt" not in found
    assert ".env" not in found
    assert "secrets/db.yaml" not in found
    assert ".ssh/notes.md" not in found
    assert ".env.md" not in found
    assert "src/auth_token.py" in found
    assert "docs/token-economics-guide.md" in found
    assert "package.json" in found
    assert "app.yaml" in found
    assert stats.get("sensitive", 0) >= 3


def test_graphifyrc_reads_all_five_keys(tmp_path: Path):
    (tmp_path / ".graphifyrc").write_text(
        "# Project config\n"
        "language.inc = php\n"
        "viz_node_limit = 3500\n"
        "query_budget = 4096\n"
        "query_depth = 4\n"
        "demote_docs = true\n",
        encoding="utf-8",
    )
    _write(tmp_path, "mod.inc", "<?php function run() { return 1; }\n")

    cfg = load_graphifyrc_config(tmp_path)
    assert cfg.languages == {".inc": "php"}
    assert cfg.viz_node_limit == 3500
    assert cfg.query_budget == 4096
    assert cfg.query_depth == 4
    assert cfg.demote_docs is True

    rc_out: dict[str, object] = {}
    files = list(discover(tmp_path, rc_out=rc_out))
    assert [(f.rel_path, f.language) for f in files] == [("mod.inc", "php")]
    assert rc_out["viz_node_limit"] == 3500
    assert rc_out["query_budget"] == 4096
    assert rc_out["query_depth"] == 4
    assert rc_out["demote_docs"] is True
