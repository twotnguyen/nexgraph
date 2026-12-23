"""Wave 4 W4.1: tìm kiếm AST bằng ast-grep (chỉ đọc) — lõi, SourcePolicy, giới hạn và route HTTP."""
from __future__ import annotations

import pytest

from nexgraph_engine.analysis.query.ast_search import ast_search
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.core.ids import file_node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import FileRec, Node

PROJECT_ID = "00000000-0000-0000-0000-0000000000a2"

CODE = "def f():\n    exec(\n        cmd)\n# exec(commented)\ns = \"exec(instring)\"\nexec(other)\n"


def _project(tmp_path, files: dict[str, str]):
    root = tmp_path / "proj"
    root.mkdir()
    for rel, text in files.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    conn = open_graph_db(tmp_path / "graph.db")
    store = GraphStore(conn)
    store.init_project("demo", False, project_id=PROJECT_ID)
    run = store.begin_run(files_total=len(files))
    for i, rel in enumerate(files):
        # ".env" mang language python để test SourcePolicy lọc theo tên chứ không phải theo đuôi/lang.
        language = "python" if rel.endswith((".py", ".env")) else "text"
        store.add_file(run, FileRec(rel, language, 100, 1, f"{i:064x}"))
    store.add_nodes([
        Node(file_node_id(r), NodeKind.FILE, r.rsplit("/", 1)[-1], r, file=r) for r in files
    ])
    store.set_run_state(run, "hoan_tat", files_done=len(files), files_total=len(files))
    store.commit()
    return conn, store, root


def test_matches_multiline_call_not_comment_or_string(tmp_path):
    conn, store, root = _project(tmp_path, {"a.py": CODE})
    try:
        body = ast_search(store, root, "exec($CMD)")
        assert body["truncated"] is False and body["lang"] is None and body["elapsed_s"] >= 0
        assert [m["file"] for m in body["matches"]] == ["a.py", "a.py"]
        first, second = body["matches"]
        # range() của thư viện là 0-based/end-exclusive -> đầu ra 1-based.
        assert (first["line"], first["column"], first["end_line"], first["end_column"]) == (2, 5, 3, 13)
        assert first["text"].startswith("exec(")
        assert (second["line"], second["column"]) == (6, 1) and second["text"] == "exec(other)"
        assert set(first) == {"file", "line", "column", "end_line", "end_column", "text"}
    finally:
        conn.close()


def test_source_policy_excludes_files(tmp_path):
    conn, store, root = _project(tmp_path, {
        "a.py": "exec(a)\n", "b.py": "exec(b)\n", ".env": "exec(secret)\n",
    })
    try:
        body = ast_search(store, root, "exec($CMD)", source=SourcePolicy(root, ["b.py"]))
        assert [m["file"] for m in body["matches"]] == ["a.py"]
    finally:
        conn.close()


def test_limit_truncates_and_zero_timeout(tmp_path):
    conn, store, root = _project(tmp_path, {"a.py": "exec(a)\nexec(b)\nexec(c)\n"})
    try:
        body = ast_search(store, root, "exec($CMD)", limit=2)
        assert len(body["matches"]) == 2 and body["truncated"] is True
        timed_out = ast_search(store, root, "exec($CMD)", timeout_s=0.0)
        # timeout 0 = hết hạn tức thì trên mọi nền tảng: không một tệp nào được quét.
        assert timed_out["matches"] == [] and timed_out["truncated"] is True
    finally:
        conn.close()


def test_bad_pattern_and_unknown_lang_raise_value_error(tmp_path):
    conn, store, root = _project(tmp_path, {"a.py": CODE})
    try:
        with pytest.raises(ValueError):
            ast_search(store, root, "")
        with pytest.raises(ValueError):
            ast_search(store, root, "   ")
        with pytest.raises(ValueError):
            ast_search(store, root, "exec($CMD)", lang="notalang")
    finally:
        conn.close()


def test_explicit_lang_wins_over_extension(tmp_path):
    conn, store, root = _project(tmp_path, {"note.txt": "exec(x)\n"})
    try:
        assert ast_search(store, root, "exec($CMD)")["matches"] == []
        body = ast_search(store, root, "exec($CMD)", lang="python")
        assert body["lang"] == "python"
        assert [(m["file"], m["line"]) for m in body["matches"]] == [("note.txt", 1)]
    finally:
        conn.close()


def test_ast_search_route_smoke(api, copy_fixture):
    root = copy_fixture("bookstore_app")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    r = api.post(f"/v1/projects/{pid}/search/ast",
                 json={"pattern": "exec($CMD)", "lang": "python", "limit": 10})
    assert r.status_code == 200, r.text
    body = r.json()
    assert set(body) == {"matches", "truncated", "lang", "elapsed_s"}
    assert body["lang"] == "python" and isinstance(body["matches"], list)
    assert api.post(f"/v1/projects/{pid}/search/ast", json={"pattern": ""}).status_code == 400
    assert api.post(f"/v1/projects/{pid}/search/ast",
                    json={"pattern": "exec($CMD)", "limit": 0}).status_code == 400
    assert api.post(f"/v1/projects/{pid}/search/ast", json={"pattern": " "}).status_code == 400


def test_model_ast_redacts_document_before_matching(tmp_path):
    conn, store, root = _project(tmp_path, {"note.txt": 'API_KEY = "demo-42-hidden"\n'})
    try:
        assert ast_search(store, root, 'API_KEY = "demo-42-hidden"', lang="python")["matches"]
        assert not ast_search(store, root, 'API_KEY = "demo-42-hidden"', lang="python",
                              source=SourcePolicy(root))["matches"]
    finally:
        conn.close()
