"""Wave 4 W4.1: tìm kiếm AST bằng ast-grep (chỉ đọc) — lõi, SourcePolicy, giới hạn và route HTTP."""
from __future__ import annotations

import pytest

from nexgraph_engine.analysis.query.ast_search import ast_search
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.core.errors import ApiError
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


def test_cst_utf16_byte_roundtrip_with_emoji_and_edits(tmp_path):
    """G023 C07: ánh xạ byte ↔ UTF-16 ↔ dòng/cột chính xác sau emoji, kiểm ngược chuỗi trước & sau sửa."""
    from nexgraph_engine.analysis.query.ast_search import (
        BufferPositionMapper,
        inspect_cst_selection,
        query_cst_in_text,
    )

    code_v1 = 'def outer():\n    x = 1\n    def inner():\n        tag = "😀🎉"; x = 2\n        return x\n'
    mapper_v1 = BufferPositionMapper(code_v1)
    # Tìm vị trí chính xác của biến `x` sau emoji `"😀🎉"; ` trên dòng index 3.
    line3 = code_v1.splitlines()[3]
    char_col = line3.index("x = 2")
    expected_u16_col = len(line3[:char_col].encode("utf-16-le")) // 2
    expected_byte_offset = len("\n".join(code_v1.splitlines()[:3]).encode("utf-8")) + 1 + len(line3[:char_col].encode("utf-8"))
    # Emoji surrogate pairs: UTF-16 col > Python char col, và byte offset còn lớn hơn nữa.
    assert expected_u16_col == char_col + 2
    assert mapper_v1.utf16_to_position(3, expected_u16_col)["byte_offset"] == expected_byte_offset
    assert mapper_v1.byte_to_position(expected_byte_offset)["utf16_col"] == expected_u16_col

    sel_v1 = inspect_cst_selection(code_v1, "python", file="app.py", line=3, utf16_col=expected_u16_col, buffer_version=1)
    assert sel_v1["node"] is not None
    assert sel_v1["node"]["type"] == "identifier"
    assert mapper_v1.slice_range(sel_v1["node"]["range"]) == "x"
    assert sel_v1["node"]["range"]["start"] == {"line": 3, "utf16_col": expected_u16_col, "byte_offset": expected_byte_offset}

    # Sửa văn bản: chèn thêm emoji trước `x` -> revision đổi và round-trip vẫn khớp đúng `x`.
    code_v2 = code_v1.replace("😀🎉", "😀🎉🚀")
    sel_v2 = inspect_cst_selection(code_v2, "python", file="app.py", line=3, utf16_col=expected_u16_col + 2, buffer_version=2)
    mapper_v2 = BufferPositionMapper(code_v2)
    assert sel_v2["revision"] != sel_v1["revision"]
    assert mapper_v2.slice_range(sel_v2["node"]["range"]) == "x"

    # Phiên bản cũ truyền vào buffer mới phải bị từ chối.
    with pytest.raises(ValueError, match="Phiên bản buffer không khớp"):
        inspect_cst_selection(code_v2, "python", file="app.py", line=3, utf16_col=expected_u16_col, expected_revision=sel_v1["revision"])

    # Truy vấn S-expression và lỗi S-expression không hợp lệ.
    qres = query_cst_in_text(code_v1, "(function_definition name: (identifier) @fn)", "python", file="app.py")
    assert [c["node"]["text_preview"] for c in qres["captures"]] == ["outer", "inner"]
    with pytest.raises(ValueError, match="S-expression"):
        query_cst_in_text(code_v1, "(not_a_real_node_type_xyz)", "python")


def test_cst_scope_shadowing_error_recovery_name_child_and_injections(tmp_path):
    """G023 C07: scope cha/con shadowing, ERROR node phía sau, `name_child`, injection HTML/SQL & SourcePolicy."""
    from nexgraph_engine.analysis.query.ast_search import inspect_cst_selection

    py_code = (
        "def parent():\n"
        "    token = 'outer'\n"
        "    def child():\n"
        "        prefix = '😀'; token = 'inner'\n"
        "        return token\n"
        "    q = \"SELECT id, name FROM users WHERE id = 1\"\n"
        "    broken_syntax(\n"
    )
    line4 = py_code.splitlines()[4]
    ret_token_u16 = len(line4[:line4.index("token")].encode("utf-16-le")) // 2
    sel = inspect_cst_selection(py_code, "python", file="shadow.py", line=4, utf16_col=ret_token_u16)
    # Dù có ERROR phía sau ở dòng 7, anh em hợp lệ và shadowing scope vẫn nguyên vẹn.
    assert any(e["kind"] == "ERROR" for e in sel["errors"])
    assert sel["node"]["type"] == "identifier"
    assert sel["node"]["scope"] is not None
    assert sel["node"]["scope"]["name"] == "token"
    assert sel["node"]["scope"]["shadows"] is not None
    assert sel["node"]["scope"]["parent_scope_id"] != sel["node"]["scope"]["scope_id"]
    # Vùng SQL nhúng được tách ra.
    assert any(inj["language"] == "sql" and inj["parent_language"] == "python" for inj in sel["injections"])

    # HTML <script> và <style> injections
    html_code = "<html><head><style>body { color: red; }</style></head><body><script>const x = 1;</script></body></html>"
    html_sel = inspect_cst_selection(html_code, "html", file="index.html", line=0, utf16_col=0)
    assert {(i["language"], i["parent_language"]) for i in html_sel["injections"]} == {
        ("css", "html"),
        ("javascript", "html"),
    }

    # `name_child` fallback cho node không có trường `name` (Solidity state_variable_declaration)
    sol_code = "contract Vault {\n    uint256 public totalSupply;\n}\n"
    sol_line = sol_code.splitlines()[1]
    sol_u16 = len(sol_line[:sol_line.index("uint256")].encode("utf-16-le")) // 2
    sol_sel = inspect_cst_selection(sol_code, "solidity", file="Vault.sol", line=1, utf16_col=sol_u16)
    state_decl = next(
        a for a in [sol_sel["node"], *sol_sel["ancestors"]]
        if a["type"] == "state_variable_declaration"
    )
    assert state_decl["name_child"] == "totalSupply"

    # SourcePolicy chặn đọc tệp nhạy cảm trong ast_search(mode="cst")
    conn, store, root = _project(tmp_path, {"shadow.py": py_code, ".env": "token = 'secret'\n"})
    try:
        res_ok = ast_search(store, root, mode="cst", file="shadow.py", line=4, utf16_col=ret_token_u16, source=SourcePolicy(root))
        assert res_ok["node"]["scope"]["name"] == "token"
        with pytest.raises(ApiError) as exc_info:
            ast_search(store, root, mode="cst", file=".env", line=0, utf16_col=0, source=SourcePolicy(root))
        assert exc_info.value.code == "protected_source"
    finally:
        conn.close()


def test_rules_mode_positive_negative_partial_errors_containment_and_no_js(tmp_path):
    """G023 D05: cặp test dương/âm, 1 luật lỗi không làm hỏng luật khác, containment `#3120`, chặn JS, exemption có lý do."""
    conn, store, root = _project(tmp_path, {
        "app.py": "def run(cmd):\n    eval(cmd)\n    s = 'eval(cmd)'\n    exec(cmd)\n",
        "legacy.py": "def legacy_run(cmd):\n    eval(cmd)\n",
        ".env": "eval('secret')\n",
    })
    outside = tmp_path / "outside_fixtures"
    outside.mkdir()
    (outside / "bad.py").write_text("eval(x)\n", encoding="utf-8")

    try:
        rules_yaml = """
- id: no-eval
  language: python
  severity: error
  category: sast
  version: "1.0.0"
  message: Không dùng eval trực tiếp
  pattern: eval($X)
  test_cases:
    - name: call_violation
      code: eval(user_input)
      expect_match: true
    - name: string_literal_safe
      code: msg = "eval(user_input)"
      expect_match: false
  exemptions:
    - id: ex-legacy
      file: legacy.py
      line: 2
      reason: Đã kiểm toán đầu vào tĩnh ở runner cũ
- id: broken-kind
  language: python
  severity: warning
  category: smell
  version: "1.0.0"
  message: Luật hỏng kind
  rule:
    kind: nonexistent_node_kind_xyz
- id: forbidden-js-rule
  language: python
  severity: error
  version: "1.0.0"
  pattern: exec($X)
  script: "process.exit(1)"
- id: escaped-fixture-rule
  language: python
  severity: warning
  version: "1.0.0"
  pattern: exec($X)
  fixtures_dir: "../outside_fixtures"
- id: missing-exemption-reason
  language: python
  severity: warning
  version: "1.0.0"
  pattern: exec($X)
  exemptions:
    - file: app.py
      line: 4
      reason: "   "
"""
        res = ast_search(store, root, mode="rules", rules=rules_yaml, source=SourcePolicy(root))
        assert res["mode"] == "rules"
        assert res["rules_failed"] == 4
        assert {e["rule_id"] for e in res["rule_errors"]} == {
            "broken-kind", "forbidden-js-rule", "escaped-fixture-rule", "missing-exemption-reason",
        }
        # Luật hợp lệ `no-eval` vẫn chạy và trả finding từ `app.py` (không lộ `.env`).
        assert len(res["findings"]) == 1
        f = res["findings"][0]
        assert (f["rule_id"], f["file"], f["line"]) == ("no-eval", "app.py", 2)
        assert f["exempted"] is False
        # Ngoại lệ có lý do ở `legacy.py:2` nằm trong `exempted_findings`.
        assert len(res["exempted_findings"]) == 1
        ex_f = res["exempted_findings"][0]
        assert (ex_f["file"], ex_f["line"], ex_f["exempted"]) == ("legacy.py", 2, True)
        assert "kiểm toán" in ex_f["exemption_reason"]
        # Cặp test dương/âm đều đạt.
        assert [(tc["case_name"], tc["passed"]) for tc in res["test_outcomes"]] == [
            ("call_violation", True),
            ("string_literal_safe", True),
        ]
        assert res["files_scanned"] == 2
    finally:
        conn.close()


def test_inline_rule_fixtures_dir_blocked_by_source_policy(tmp_path):
    """Bảo mật D05: `fixtures_dir` trong luật inline không thể dùng để dò `.git/hooks`, `.nexgraph` hoặc tệp bị loại trừ."""
    from nexgraph_engine.analysis.query.ast_search import parse_ast_rules, test_ast_rule_cases

    conn, store, root = _project(tmp_path, {
        "app.py": "eval(x)\n",
        ".gitignore": "secrets/\nignored_fixture.py\n",
        ".git/hooks/pre-commit": "eval('hook')\n",
        ".nexgraph/internal.py": "eval('internal')\n",
        "secrets/key.py": "eval('secret')\n",
        "fixtures/valid_safe.py": "print('eval(x)')\n",
        "fixtures/bad_call.py": "eval(y)\n",
        "fixtures/.env": "eval('env_secret')\n",
        "fixtures/ignored_fixture.py": "eval('ignored')\n",
    })
    try:
        policy = SourcePolicy(root)
        # 1. Thư mục hệ thống / bị .gitignore loại đều bị chặn ngay khi parse_ast_rules(..., source=policy)
        for blocked_dir in (".git/hooks", ".nexgraph", "secrets"):
            valid, errs = parse_ast_rules(
                [{"id": "probe", "language": "python", "pattern": "eval($X)", "fixtures_dir": blocked_dir}],
                root=root,
                source=policy,
            )
            assert valid == []
            assert len(errs) == 1 and "chính sách nguồn" in errs[0]["error"]

        # 2. Thư mục fixture hợp lệ chứa `.env` và tệp trong `.gitignore`: không được rò tên hay kết quả tệp bị chặn.
        res = ast_search(
            store,
            root,
            mode="rules",
            source=policy,
            rules=[{
                "id": "eval-with-fixtures",
                "language": "python",
                "severity": "error",
                "pattern": "eval($X)",
                "fixtures_dir": "fixtures",
            }],
        )
        assert res["rules_failed"] == 0
        case_names = {o["case_name"] for o in res["test_outcomes"]}
        assert case_names == {"fixture:bad_call.py", "fixture:valid_safe.py"}
        assert all(o["passed"] for o in res["test_outcomes"])

        # 3. Nếu gọi trực tiếp test_ast_rule_cases với rule_def đã có sẵn fixtures_dir nhạy cảm + source -> vẫn chặn.
        direct_outcomes = test_ast_rule_cases(
            {"id": "direct", "language": "python", "rule": {"pattern": "eval($X)"}, "fixtures_dir": ".git/hooks"},
            root=root,
            source=policy,
        )
        assert len(direct_outcomes) == 1
        assert direct_outcomes[0]["passed"] is False
        assert "chính sách nguồn" in direct_outcomes[0]["error"]
    finally:
        conn.close()
