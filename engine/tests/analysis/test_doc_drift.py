"""Kiểm thử G037 G09 (`doc_drift.py`): phát hiện sai lệch tài liệu, sơ đồ và khóa cấu hình YAML/JSON."""
from __future__ import annotations

import json
import subprocess

from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.analysis.verify.doc_drift import analyze_doc_drift, parse_markdown_safely
from nexgraph_engine.analysis.verify.runner import run_verify
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.core.subprocesses import safe_git_env
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import FileRec, Node


def _git_commit_all(repo, msg: str) -> str:
    env = safe_git_env()
    if not (repo / ".git").exists():
        subprocess.run(["git", "init"], cwd=repo, env=env, check=True, capture_output=True)
        subprocess.run(["git", "config", "user.email", "test@nexgraph.local"], cwd=repo, env=env, check=True, capture_output=True)
        subprocess.run(["git", "config", "user.name", "NexGraph Test"], cwd=repo, env=env, check=True, capture_output=True)
    subprocess.run(["git", "add", "-A"], cwd=repo, env=env, check=True, capture_output=True)
    subprocess.run(["git", "commit", "-m", msg], cwd=repo, env=env, check=True, capture_output=True)
    return subprocess.run(
        ["git", "rev-parse", "HEAD"], cwd=repo, env=env, check=True, capture_output=True, text=True
    ).stdout.strip()


def test_markdown_ignores_headings_and_links_in_html_comments_and_fences():
    """G09 (#6167): `# Heading` trong `<!-- ... -->` hoặc fenced code block không được tạo mục lục/liên kết giả."""
    md = (
        "# Real Title\n"
        "<!-- # Fake Inline Comment Heading -->\n"
        "<!--\n"
        "# Fake Multiline Comment Heading\n"
        "[Ghost Link](nonexistent.md)\n"
        "-->\n"
        "```python\n"
        "# Python Comment Heading\n"
        "def f():\n"
        "    pass\n"
        "```\n"
        "## Real Section\n"
        "[Jump Fake](#fake-multiline-comment-heading)\n"
        "[Jump Real](#real-section)\n"
    )
    parsed = parse_markdown_safely(md)
    assert list(parsed.headings.keys()) == ["real-title", "real-section"]
    assert parsed.headings["real-title"] == 1
    assert parsed.headings["real-section"] == 12
    targets = [t for _, _, t in parsed.links]
    assert "nonexistent.md" not in targets
    assert "#fake-multiline-comment-heading" in targets
    assert "#real-section" in targets

    drift = analyze_doc_drift(
        None,
        root=__import__("pathlib").Path("."),
        head_texts={"README.md": md},
        base_texts={},
    )
    missing = [it for it in drift["items"] if it["status"] == "missing_target"]
    assert len(missing) == 1
    assert missing[0]["target_ref"] == "#fake-multiline-comment-heading"


def test_yaml_json_key_drift_redacts_secrets_and_ignores_value_only_changes(tmp_path):
    """G09: Chỉ đối chiếu đường khóa YAML/JSON, gắn `values_redacted=True`, không lộ giá trị bí mật giả."""
    repo = tmp_path / "cfg_repo"
    repo.mkdir()
    old_secret_yaml = "SECRET_YAML_VALUE_ABC_12345"
    new_secret_yaml = "SECRET_YAML_VALUE_XYZ_98765"
    old_secret_json = "SECRET_JSON_TOKEN_OLD_111"
    new_secret_json = "SECRET_JSON_TOKEN_NEW_222"

    (repo / "config.yaml").write_text(
        f"auth:\n  api_key: \"{old_secret_yaml}\"\n  timeout: 30\n",
        encoding="utf-8",
    )
    (repo / "settings.json").write_text(
        json.dumps({"db": {"host": "127.0.0.1", "password": old_secret_json, "port": 5432}}),
        encoding="utf-8",
    )
    _git_commit_all(repo, "base config")

    # Ca 1: Chỉ đổi giá trị bí mật dưới cùng khóa -> không báo sai lệch và 0 lộ giá trị
    (repo / "config.yaml").write_text(
        f"auth:\n  api_key: \"{new_secret_yaml}\"\n  timeout: 60\n",
        encoding="utf-8",
    )
    (repo / "settings.json").write_text(
        json.dumps({"db": {"host": "10.0.0.9", "password": new_secret_json, "port": 5432}}),
        encoding="utf-8",
    )
    drift_val_only = analyze_doc_drift(None, repo)
    assert drift_val_only["summary"]["yaml_json_key_drift"] == 0
    assert drift_val_only["items"] == []
    dumped_val = json.dumps(drift_val_only)
    for sec in (old_secret_yaml, new_secret_yaml, old_secret_json, new_secret_json):
        assert sec not in dumped_val

    # Ca 2: Đổi tên khóa YAML (`auth.api_key` -> `auth.token_key`), xóa khóa JSON (`db.host`), đổi kiểu (`db.port`)
    (repo / "config.yaml").write_text(
        f"auth:\n  token_key: \"{new_secret_yaml}\"\n  timeout: 60\n",
        encoding="utf-8",
    )
    (repo / "settings.json").write_text(
        json.dumps({"db": {"password": new_secret_json, "port": {"primary": 5432}}}),
        encoding="utf-8",
    )
    drift_keys = analyze_doc_drift(None, repo)
    assert drift_keys["summary"]["yaml_json_key_drift"] >= 3
    by_ref = {it["target_ref"]: it for it in drift_keys["items"]}

    assert by_ref["auth.api_key"]["status"] == "renamed"
    assert by_ref["auth.api_key"]["candidate_renamed_to"] == "auth.token_key"
    assert by_ref["auth.api_key"]["yaml_json_key_drift"]["values_redacted"] is True

    assert by_ref["db.host"]["status"] == "missing_target"
    assert by_ref["db.host"]["yaml_json_key_drift"]["values_redacted"] is True

    assert by_ref["db.port"]["status"] == "conflict"
    assert by_ref["db.port"]["yaml_json_key_drift"]["change"] == "type_changed"
    assert by_ref["db.port"]["yaml_json_key_drift"]["values_redacted"] is True

    dumped_keys = json.dumps(drift_keys)
    for sec in (old_secret_yaml, new_secret_yaml, old_secret_json, new_secret_json, "127.0.0.1", "10.0.0.9"):
        assert sec not in dumped_keys


def test_doc_drift_distinguishes_unindexed_missing_renamed_conflict_and_source_policy(tmp_path):
    """G09: Phân biệt `unindexed` vs `missing_target` vs `renamed` vs `conflict` và lọc `SourcePolicy`."""
    repo = tmp_path / "doc_repo"
    repo.mkdir()
    (repo / ".gitignore").write_text("secret/\n", encoding="utf-8")
    (repo / "secret").mkdir()
    (repo / "secret" / "keys.yaml").write_text("secret_token: SUPER_HIDDEN_999\n", encoding="utf-8")
    (repo / "docs").mkdir()
    (repo / "svc.py").write_text(
        "@app.post('/v1/pay')\n"
        "def pay(x, y):\n"
        "    return x + y\n",
        encoding="utf-8",
    )
    (repo / "gone.py").write_text("def vanished():\n    return 1\n", encoding="utf-8")
    (repo / "old_mod.py").write_text("def legacy():\n    return 2\n", encoding="utf-8")
    (repo / "README.md").write_text(
        "# Service Docs\n"
        "- [Service](svc.py)\n"
        "- [Unindexed Guide](docs/new_guide.md)\n"
        "- [Gone File](gone.py)\n"
        "- [Renamed Module](old_mod.py)\n"
        "- [Secret](secret/keys.yaml)\n"
        "- [Escape](../../outside.md)\n"
        "- Call `pay(x)` via `GET /v1/pay` or `extra.py`\n",
        encoding="utf-8",
    )
    _git_commit_all(repo, "base")

    # Head: xóa gone.py, đổi tên old_mod.py -> new_mod.py, tạo thêm tệp trên đĩa chưa index vào graph.db
    subprocess.run(["git", "rm", "-q", "gone.py"], cwd=repo, env=safe_git_env(), check=True)
    subprocess.run(["git", "mv", "old_mod.py", "new_mod.py"], cwd=repo, env=safe_git_env(), check=True)
    (repo / "docs" / "new_guide.md").write_text("# New Guide\n", encoding="utf-8")
    (repo / "extra.py").write_text("def extra_fn():\n    return 3\n", encoding="utf-8")

    conn = open_graph_db(tmp_path / "graph_doc.db")
    store = GraphStore(conn)
    try:
        store.init_project("g09", True, project_id="00000000-0000-0000-0000-000000000039")
        rid = store.begin_run(files_total=2)
        store.add_file(rid, FileRec("svc.py", "python", 80, 1, "1" * 64))
        store.add_file(rid, FileRec("README.md", "markdown", 200, 1, "2" * 64))
        store.add_nodes([
            Node(file_node_id("svc.py"), NodeKind.FILE, "svc.py", "svc.py", file="svc.py"),
            Node(file_node_id("README.md"), NodeKind.FILE, "README.md", "README.md", file="README.md"),
            Node(
                node_id("svc.py", "pay", NodeKind.FUNCTION),
                NodeKind.FUNCTION,
                "pay",
                "pay",
                file="svc.py",
                line_start=2,
                line_end=3,
                signature="def pay(x, y)",
            ),
        ])
        store.set_run_state(rid, "hoan_tat", files_done=2, files_total=2)
        store.commit()

        policy = SourcePolicy(repo)
        res = run_verify(store, repo, files=["README.md", "svc.py"], sections="doc_drift", source=policy)
        dd = res["doc_drift"]
        by_target = {it["target_ref"]: it for it in dd["items"]}

        # Tệp có thật trên đĩa nhưng chưa index vào đồ thị -> unindexed (KHÔNG phải missing_target)
        assert by_target["docs/new_guide.md"]["status"] == "unindexed"
        assert by_target["extra.py"]["status"] == "unindexed"

        # Tệp bị xóa -> missing_target
        assert by_target["gone.py"]["status"] == "missing_target"

        # Tệp đổi tên qua git mv -> renamed
        assert by_target["old_mod.py"]["status"] == "renamed"
        assert by_target["old_mod.py"]["candidate_renamed_to"] == "new_mod.py"

        # Mâu thuẫn tham số `pay(x)` vs `def pay(x, y)` và route `GET /v1/pay` vs `@app.post('/v1/pay')` -> conflict
        assert by_target["pay(x)"]["status"] == "conflict"
        assert by_target["GET /v1/pay"]["status"] == "conflict"

        # Liên kết vượt gốc -> missing_target
        assert by_target["../../outside.md"]["status"] == "missing_target"

        # SourcePolicy chặn tệp bí mật trong .gitignore
        assert "secret/keys.yaml" not in by_target
        assert "SUPER_HIDDEN_999" not in json.dumps(dd)
        assert dd["summary"]["ok"] >= 1
    finally:
        conn.close()


def test_doc_drift_surfaces_config_syntax_read_diagram_and_sqlite_errors_fail_closed(tmp_path):
    """Silent-failure guard: lỗi YAML/JSON, lỗi đọc đĩa, lỗi sơ đồ và sqlite3.Error đều phải báo rõ/fail-closed."""
    repo = tmp_path / "err_repo"
    repo.mkdir()
    secret_val = "SECRET_BROKEN_YAML_VAL_9988"
    (repo / "broken.yaml").write_text(f"auth:\n  api_key: [{secret_val}\n", encoding="utf-8")
    (repo / "huge.md").write_text("# Huge\n" + ("x" * (5 * 1024 * 1024 + 128)), encoding="utf-8")
    (repo / "bad_diag.md").write_text(
        "# Diagram Doc\n"
        "```mermaid\n"
        "flowchart TD\n"
        "  A[<script>alert(1)</script>] --> B\n"
        "```\n",
        encoding="utf-8",
    )
    (repo / "bad.excalidraw").write_text("{}", encoding="utf-8")

    conn = open_graph_db(tmp_path / "graph_err.db")
    store = GraphStore(conn)
    try:
        store.init_project("g09-err", False, project_id="00000000-0000-0000-0000-000000000040")
        rid = store.begin_run(files_total=2)
        store.add_file(rid, FileRec("bad_diag.md", "markdown", 100, 1, "a" * 64))
        store.add_file(rid, FileRec("bad.excalidraw", "json", 2, 1, "b" * 64))
        store.set_run_state(rid, "hoan_tat", files_done=2, files_total=2)
        store.commit()

        drift = analyze_doc_drift(store, repo)
        assert drift["comparable"] is True
        assert any(pe["kind"] == "config_parse_error" and pe["file"] == "broken.yaml" for pe in drift["parse_errors"])
        assert any(pe["kind"] == "disk_read_error" and pe["file"] == "huge.md" for pe in drift["parse_errors"])
        assert any(pe["kind"] == "diagram_security_blocked" and pe["file"] == "bad_diag.md" for pe in drift["parse_errors"])
        assert any(pe["kind"] == "diagram_parse_error" and pe["file"] == "bad.excalidraw" for pe in drift["parse_errors"])
        assert len(drift["warnings"]) >= 4
        cfg_items = [it for it in drift["items"] if it["doc_file"] == "broken.yaml"]
        assert len(cfg_items) == 1
        assert cfg_items[0]["status"] == "conflict"
        assert cfg_items[0]["yaml_json_key_drift"]["change"] == "parse_error"
        assert cfg_items[0]["yaml_json_key_drift"]["values_redacted"] is True
        assert secret_val not in json.dumps(drift)

        # sqlite3.Error -> fail-closed comparable=False + graph_db_unavailable (không giả vờ indexed_files=set())
        conn.execute("DROP TABLE tep")
        drift_db_err = analyze_doc_drift(store, repo)
        assert drift_db_err["comparable"] is False
        assert "graph_db_unavailable" in (drift_db_err["reason"] or "")
        assert any(pe["kind"] == "graph_db_unavailable" for pe in drift_db_err["parse_errors"])
        assert drift_db_err["summary"]["ok"] == 0
    finally:
        conn.close()


def test_git_show_texts_batch_and_walk_prunes_skip_dirs(tmp_path):
    """Tối ưu B03-05: `_git_show_texts_batch` đọc đúng nhiều tệp trong 1 tiến trình và bỏ qua thư mục `node_modules`."""
    from nexgraph_engine.analysis.verify.doc_drift import (
        _DOC_EXTS,
        _CODE_EXTS,
        _git_show_texts_batch,
        _walk_project_files,
    )

    repo = tmp_path / "batch_repo"
    repo.mkdir()
    (repo / "README.md").write_text("# Xin chào\nNội dung tiếng Việt\n", encoding="utf-8")
    (repo / "src").mkdir()
    (repo / "src" / "app.ts").write_text("export function run() { return 1 }\n", encoding="utf-8")
    sha = _git_commit_all(repo, "init batch")

    # Thêm tệp nằm trong node_modules sau commit -> `_walk_project_files` phải bỏ qua ngay từ cấp thư mục
    nm_dir = repo / "node_modules" / "pkg"
    nm_dir.mkdir(parents=True)
    (nm_dir / "index.ts").write_text("export const ignored = true\n", encoding="utf-8")

    batched = _git_show_texts_batch(repo, sha, ["README.md", "does_not_exist.md", "src/app.ts"])
    assert set(batched.keys()) == {"README.md", "src/app.ts"}
    assert "Nội dung tiếng Việt" in batched["README.md"]
    assert "export function run()" in batched["src/app.ts"]

    walked = _walk_project_files(repo, _DOC_EXTS | _CODE_EXTS, None)
    assert walked == ["README.md", "src/app.ts"]

