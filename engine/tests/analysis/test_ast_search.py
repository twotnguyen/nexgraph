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


def test_captures_context_and_exclude_pattern(tmp_path):
    from nexgraph_engine.analysis.query.ast_search import build_ast_pattern, find_in_text

    sample = (
        "def run():\n"
        "    before_line = 1\n"
        "    pay(order_total)\n"
        "    after_line = 2\n"
        "    pay(0)\n"
        "    # pay(commented)\n"
        "    txt = 'pay(instring)'\n"
    )
    conn, store, root = _project(tmp_path, {"pay.py": sample})
    try:
        res = ast_search(
            store,
            root,
            "pay($ARG)",
            captures=True,
            context=1,
            exclude_pattern="pay(0)",
        )
        assert res["exclude_pattern"] == "pay(0)"
        assert len(res["matches"]) == 1
        hit = res["matches"][0]
        assert hit["line"] == 3
        assert hit["captures"] == {"ARG": "order_total"}
        assert hit["context_before"] == [{"line": 2, "text": "    before_line = 1"}]
        assert hit["context_after"] == [{"line": 4, "text": "    after_line = 2"}]

        built = build_ast_pattern("pay(order.total, user_id);", lang="py")
        assert built["pattern"] == "pay($ARG1, $ARG2)"
        assert built["captures"] == ["ARG1", "ARG2"]
        assert built["lang"] == "python"
        assert build_ast_pattern("pay(x)")["pattern"] == "pay($ARG)"
        assert build_ast_pattern("pay()")["pattern"] == "pay()"

        # Whitelist SUPPORTED_LANGS vẫn chặn ngôn ngữ lạ ngay cả khi gọi trực tiếp find_in_text.
        with pytest.raises(ValueError, match="Ngôn ngữ ast-grep không hỗ trợ"):
            find_in_text("pay(x)", "pay($ARG)", "not_a_real_lang")
    finally:
        conn.close()


def test_invalid_ast_pattern_syntax_raises_value_error_and_valid_metavars_pass(api, tmp_path):
    """G015: mẫu cú pháp hỏng như `confirmPayment(((`, `if (`, `function (` phải ném ValueError/400, không trả rỗng."""
    from nexgraph_engine.analysis.query.ast_search import build_ast_pattern, find_in_text

    conn, store, root = _project(tmp_path, {
        "mod.ts": "import { x } from 'y';\nfunction greet(a: string) { return a; }\nobj.foo(1);\n",
        "mod.py": "import os\ndef f(x):\n    return x\n",
        "comp.tsx": "export const Btn = () => <Button label='ok' />;\n",
    })
    try:
        for bad in ("confirmPayment(((", "if (", "function (", "a[", "const $X = {", 'pay("unclosed', "foo())"):
            with pytest.raises(ValueError, match="Mẫu AST chưa hợp lệ"):
                ast_search(store, root, bad)
            with pytest.raises(ValueError, match="Mẫu AST chưa hợp lệ"):
                ast_search(store, root, bad, lang="typescript")
            with pytest.raises(ValueError, match="Mẫu AST chưa hợp lệ"):
                find_in_text("confirmPayment(1)", bad, "typescript")

        # Lỗi cú pháp không mất cân bằng ngoặc như `if ()` / `<Button` cũng phải báo ValueError
        with pytest.raises(ValueError, match="Mẫu AST chưa hợp lệ"):
            ast_search(store, root, "if ()", lang="typescript")
        with pytest.raises(ValueError, match="Mẫu AST chưa hợp lệ"):
            ast_search(store, root, "<Button", lang="tsx")
        with pytest.raises(ValueError, match="Mẫu AST chưa hợp lệ"):
            build_ast_pattern("pay(((", lang="ts")

        # Các pattern ast-grep hợp lệ với metavariable vẫn phải chạy bình thường
        assert ast_search(store, root, "import $$$", lang="typescript")["matches"]
        assert ast_search(store, root, "function $F($$$ARGS) { $$$BODY }", lang="typescript")["matches"]
        assert ast_search(store, root, "$A($B)", lang="typescript")["matches"]
        assert ast_search(store, root, "$OBJ.foo($ARG)", lang="typescript")["matches"]
        assert ast_search(store, root, "def $F($$$ARGS): $$$BODY", lang="python")["matches"]
    finally:
        conn.close()

    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    for bad in ("confirmPayment(((", "if (", "function ("):
        r_bad = api.post(f"/v1/projects/{pid}/search/ast", json={"pattern": bad})
        assert r_bad.status_code == 400, (bad, r_bad.text)
        assert r_bad.json()["error"]["code"] == "bad_param"


def test_polyglot_with_yaml_css_sh_still_rejects_broken_ast_patterns_and_unclosed_single_quotes(tmp_path):
    """Silent Failure Re-Hunter #5: dự án có .yaml/.css/.sh không làm nuốt pattern lỗi thành matches: []."""
    from nexgraph_engine.analysis.query.ast_search import build_ast_pattern, find_in_text

    # Dự án có cả mã nguồn (.py / .ts) lẫn cấu hình/style/script (.yaml, .css, .sh)
    (tmp_path / "poly").mkdir()
    conn_poly, store_poly, root_poly = _project(tmp_path / "poly", {
        "app.py": "def ok(x):\n    return x\n",
        "mod.ts": "export function ok(x: number) { return x; }\n",
        "config.yaml": "key: value\n",
        "style.css": "body { color: red; }\n",
        "run.sh": "echo hi\n",
    })
    try:
        for bad in ("foo(1, , 2)", "def (x):", "foo('bar)"):
            with pytest.raises(ValueError, match="Mẫu AST chưa hợp lệ"):
                ast_search(store_poly, root_poly, bad)
        # Pattern hợp lệ đa ngôn ngữ vẫn chạy bình thường trên dự án có .yaml/.css/.sh
        hits = ast_search(store_poly, root_poly, "return $X")["matches"]
        assert {h["file"] for h in hits} == {"app.py", "mod.ts"}
    finally:
        conn_poly.close()

    # Dự án chỉ có .ts + .yaml/.css/.sh vẫn bắt được `foo(1, , 2)` và `foo('bar)`
    (tmp_path / "ts_yaml").mkdir()
    conn_ts, store_ts, root_ts = _project(tmp_path / "ts_yaml", {
        "mod.ts": "foo(1, 2);\n",
        "config.yaml": "a: 1\n",
        "style.css": ".btn { padding: 0; }\n",
        "build.sh": "exit 0\n",
    })
    try:
        for bad in ("foo(1, , 2)", "foo('bar)"):
            with pytest.raises(ValueError, match="Mẫu AST chưa hợp lệ"):
                ast_search(store_ts, root_ts, bad)
    finally:
        conn_ts.close()

    # Dự án chỉ có .yaml/.css/.sh vẫn bắt được chuỗi nháy đơn chưa đóng
    (tmp_path / "cfg_only").mkdir()
    conn_cfg, store_cfg, root_cfg = _project(tmp_path / "cfg_only", {
        "config.yaml": "a: 1\n",
        "style.css": ".btn { padding: 0; }\n",
        "build.sh": "echo 'ok'\n",
    })
    try:
        with pytest.raises(ValueError, match="chuỗi '\\.\\.\\.' chưa đóng"):
            ast_search(store_cfg, root_cfg, "foo('bar)")
    finally:
        conn_cfg.close()

    with pytest.raises(ValueError, match="chuỗi '\\.\\.\\.' chưa đóng"):
        find_in_text("foo(1)", "foo('bar)", "python")
    with pytest.raises(ValueError, match="chuỗi '\\.\\.\\.' chưa đóng"):
        build_ast_pattern("x = 'unclosed")

    # Lifetime của Rust vẫn hợp lệ khi lang="rust"
    rust_hits = find_in_text("fn borrow<'a>(x: &'a str) -> &'a str { x }", "fn borrow<'a>($X) -> $R { $$$B }", "rust")
    assert len(rust_hits) == 1
