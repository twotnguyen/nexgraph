"""Kiểm thử hợp nhất chẩn đoán đa nguồn & SARIF cho G023 F08."""
from __future__ import annotations

import json
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

from nexgraph_engine.analysis.diagnostics import parse_sarif_report, unify_diagnostics
from nexgraph_engine.analysis.query.ast_search import BufferPositionMapper
from nexgraph_engine.analysis.query.model_view import MODEL_AUDIENCE_HEADER
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.interfaces.api.routes_diagnostics import router as diagnostics_router
from nexgraph_engine.interfaces.api.services import Services
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import FileRec, Node

PROJECT_ID = "00000000-0000-0000-0000-0000000000f8"


def _setup_project(tmp_path: Path, files: dict[str, str], *, commit_sha: str | None = None):
    root = tmp_path / "proj"
    root.mkdir()
    for rel, text in files.items():
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")
    db_path = tmp_path / "graph.db"
    conn = open_graph_db(db_path)
    store = GraphStore(conn)
    store.init_project("diag-unify", False, project_id=PROJECT_ID)
    run_id = store.begin_run(files_total=len(files), commit_sha=commit_sha)
    for i, rel in enumerate(files):
        lang = "typescript" if rel.endswith(".ts") else "python"
        store.add_file(run_id, FileRec(rel, lang, 100, 1, f"{i:064x}"))
    nodes = [Node(file_node_id(r), NodeKind.FILE, r.rsplit("/", 1)[-1], r, file=r) for r in files]
    if "src/app.py" in files:
        nodes.append(
            Node(
                node_id("src/app.py", "inner", NodeKind.FUNCTION),
                NodeKind.FUNCTION,
                "inner",
                "outer.inner",
                file="src/app.py",
                line_start=3,
                line_end=6,
            )
        )
    store.add_nodes(nodes)
    store.set_run_state(run_id, "hoan_tat", files_done=len(files), files_total=len(files))
    store.commit()
    return conn, store, root, db_path


def test_diagnostic_preserves_sources(tmp_path):
    """G023 F08: cùng vị trí sau emoji từ `parser` và `lint` gộp thành 1 mục giữ đủ `origins`; khác rule/cột vẫn tách."""
    code = (
        "def outer():\n"
        "    x = 1\n"
        "    def inner():\n"
        '        prefix = "😀"; x = bad(\n'
        "        return x\n"
    )
    conn, store, root, _ = _setup_project(tmp_path, {"src/app.py": code})
    try:
        mapper = BufferPositionMapper(code)
        line3 = code.splitlines()[3]
        u16_col = len(line3[:line3.index("bad(")].encode("utf-16-le")) // 2
        pos = mapper.utf16_to_position(3, u16_col)
        # Kiểm ngược đúng vùng sau emoji
        cst_range = {"start": pos, "end": {"line": 3, "utf16_col": u16_col + 3, "byte_offset": pos["byte_offset"] + 3}}
        assert mapper.slice_range(cst_range) == "bad"

        # Hai nguồn (parser + lint) cùng báo lỗi `syntax-err` tại cùng vị trí chuẩn hoá (1-based)
        # + một rule khác (`no-shadow`) tại đúng vị trí đó -> phải ra 2 mục: {sameFinding: 1, origins: [parser, lint], otherRule: 1}.
        res = unify_diagnostics(
            store,
            root,
            include_ast_rules=False,
            include_parser=False,
            include_scip=False,
            parser_diagnostics=[
                {
                    "file": "src/app.py",
                    "range": cst_range,
                    "severity": "error",
                    "rule_id": "syntax-err",
                    "message": "Lỗi cú pháp chưa đóng ngoặc",
                }
            ],
            lint_diagnostics=[
                {
                    "file": "src/app.py",
                    "line": 4,
                    "column": u16_col + 1,
                    "end_line": 4,
                    "end_column": u16_col + 4,
                    "severity": "error",
                    "rule_id": "syntax-err",
                    "message": "Parsing error: unclosed call",
                },
                {
                    "file": "src/app.py",
                    "line": 4,
                    "column": u16_col + 1,
                    "end_line": 4,
                    "end_column": u16_col + 4,
                    "severity": "warning",
                    "rule_id": "no-shadow",
                    "message": "Biến x che biến scope cha",
                },
                {
                    # Khác cột trên cùng dòng -> không gộp theo dòng
                    "file": "src/app.py",
                    "line": 4,
                    "column": 9,
                    "end_line": 4,
                    "end_column": 15,
                    "severity": "info",
                    "rule_id": "syntax-err",
                    "message": "Biến prefix không dùng",
                },
            ],
        )
        items = res["items"]
        assert len(items) == 3
        same_finding = next(it for it in items if it["rule_id"] == "syntax-err" and it["range"]["start_col"] == u16_col + 1)
        assert same_finding["origins"] == ["parser", "lint"]
        assert len(same_finding["source_evidences"]) == 2
        assert {ev["origin"] for ev in same_finding["source_evidences"]} == {"parser", "lint"}
        assert same_finding["enclosing_symbol"] is not None
        assert same_finding["enclosing_symbol"]["label"] == "inner"

        other_rule = next(it for it in items if it["rule_id"] == "no-shadow")
        assert other_rule["origins"] == ["lint"]
        assert res["counts_by_origin"] == {"parser": 1, "lint": 3}
    finally:
        conn.close()


def test_unify_all_six_origins_sarif_stale_and_out_of_scope(tmp_path):
    """G023 F08: đủ 6 nguồn, SARIF cũ bị gắn stale (không đánh dấu lỗi mới), URI ngoài root là out_of_scope."""
    rev_old = "a" * 40
    rev_new = "b" * 40
    conn, store, root, _ = _setup_project(
        tmp_path,
        {
            "src/app.py": "def inner():\n    eval(x)\n    broken(\n",
            ".env": "eval('secret')\n",
        },
        commit_sha=rev_new,
    )
    store.add_file_error("src/app.py", "parse_partial", json.dumps({"error_line": 3, "message": "Syntax error"}))
    store.commit()

    sarif_doc = {
        "version": "2.1.0",
        "runs": [
            {
                "tool": {"driver": {"name": "bandit", "rules": [{"id": "B307", "defaultConfiguration": {"level": "warning"}}]}},
                "versionControlProvenance": [{"revisionId": rev_old}],
                "results": [
                    {
                        "ruleId": "B307",
                        "message": {"text": "Use of eval"},
                        "locations": [{
                            "physicalLocation": {
                                "artifactLocation": {"uri": "%SRCROOT%/src/app.py"},
                                "region": {"startLine": 2, "startColumn": 5, "endLine": 2, "endColumn": 12},
                            }
                        }],
                    },
                    {
                        "ruleId": "OUTSIDE",
                        "level": "error",
                        "message": {"text": "External file should never be opened"},
                        "locations": [{
                            "physicalLocation": {
                                "artifactLocation": {"uri": "file:///etc/passwd"},
                                "region": {"startLine": 1, "startColumn": 1},
                            }
                        }],
                    },
                ],
            }
        ],
    }

    try:
        ast_rules = "- id: no-eval\n  language: python\n  severity: error\n  pattern: eval($X)\n"
        parsed_sarif = parse_sarif_report(sarif_doc, root)
        assert len(parsed_sarif) == 2
        assert parsed_sarif[0]["file"] == "src/app.py" and parsed_sarif[0]["in_scope"] is True
        assert parsed_sarif[1]["in_scope"] is False

        res = unify_diagnostics(
            store,
            root,
            lsp_diagnostics=[{"file": "src/app.py", "line": 2, "column": 5, "end_line": 2, "end_column": 12, "severity": "error", "rule_id": "no-eval", "message": "LSP eval"}],
            scip_diagnostics=[{"file": "src/app.py", "line": 2, "column": 5, "end_line": 2, "end_column": 12, "severity": "info", "rule_id": "scip-warn", "message": "SCIP note"}],
            lint_diagnostics=[{"file": "src/app.py", "line": 2, "column": 5, "end_line": 2, "end_column": 12, "severity": "warning", "rule_id": "B307", "message": "Lint B307", "revision": rev_new}],
            sarif_reports=[sarif_doc],
            ast_rules=ast_rules,
            working_tree_revision=rev_new,
        )
        # Có đủ cả 6 nguồn trong kết quả
        assert set(res["counts_by_origin"]) == {"lsp", "scip", "parser", "ast_rule", "sarif", "lint"}
        # Mục `no-eval` trong `src/app.py` gộp từ `lsp` và `ast_rule`
        eval_item = next(it for it in res["items"] if it["rule_id"] == "no-eval" and it["file"] == "src/app.py")
        assert set(eval_item["origins"]) == {"lsp", "ast_rule"}
        # Mục ngoài root được đánh dấu out_of_scope
        outside_item = next(it for it in res["items"] if it["rule_id"] == "OUTSIDE")
        assert outside_item["working_tree_status"] == "out_of_scope"

        # Kiểm riêng SARIF cũ so với working_tree_revision -> phải đánh dấu stale, không đánh dấu lỗi mới.
        stale_only = unify_diagnostics(
            store,
            root,
            include_ast_rules=False,
            include_parser=False,
            include_scip=False,
            sarif_reports=[sarif_doc],
            working_tree_revision=rev_new,
        )
        b307 = next(it for it in stale_only["items"] if it["rule_id"] == "B307")
        assert b307["stale"] is True
        assert b307["working_tree_status"] == "stale"
        # Khi include_stale=False -> mục stale bị loại bỏ.
        no_stale = unify_diagnostics(
            store,
            root,
            include_ast_rules=False,
            include_parser=False,
            include_scip=False,
            sarif_reports=[sarif_doc],
            working_tree_revision=rev_new,
            include_stale=False,
        )
        assert not any(it["rule_id"] == "B307" for it in no_stale["items"])

        # SourcePolicy lọc sạch tệp `.env` và mục `out_of_scope`
        model_res = unify_diagnostics(
            store,
            root,
            lsp_diagnostics=[{"file": ".env", "line": 1, "severity": "error", "rule_id": "secret", "message": "leak"}],
            sarif_reports=[sarif_doc],
            ast_rules=ast_rules,
            working_tree_revision=rev_new,
            source_policy=SourcePolicy(root),
        )
        assert all(it["file"] != ".env" and it["working_tree_status"] != "out_of_scope" for it in model_res["items"])
    finally:
        conn.close()


def test_routes_diagnostics_api_and_model_audience(tmp_path):
    """G023 D05/F08: router `/v1/projects/{pid}/diagnostics` & `/diagnostics/rules/evaluate` tôn trọng SourcePolicy."""
    root = tmp_path / "api_proj"
    root.mkdir()
    (root / "main.py").write_text("def f():\n    eval(x)\n", encoding="utf-8")
    (root / ".env").write_text("eval('secret')\n", encoding="utf-8")
    rules_dir = root / ".nexgraph" / "rules"
    rules_dir.mkdir(parents=True)
    (rules_dir / "no-eval.yml").write_text(
        "id: no-eval\nlanguage: python\nseverity: error\npattern: eval($X)\n", encoding="utf-8",
    )

    app = FastAPI()
    services = Services(tmp_path / "appdata")
    app.state.services = services
    app.include_router(diagnostics_router)
    client = TestClient(app)
    try:
        info = services.registry.open_project(root)
        conn = open_graph_db(info.graph_db)
        store = GraphStore(conn)
        store.init_project("api-diag", False, project_id=info.project_id)
        run = store.begin_run(files_total=2)
        store.add_file(run, FileRec("main.py", "python", 20, 1, "1" * 64))
        store.add_file(run, FileRec(".env", "python", 20, 1, "2" * 64))
        store.add_nodes([
            Node(file_node_id("main.py"), NodeKind.FILE, "main.py", "main.py", file="main.py"),
            Node(file_node_id(".env"), NodeKind.FILE, ".env", ".env", file=".env"),
        ])
        store.set_run_state(run, "hoan_tat", files_done=2, files_total=2)
        store.commit()
        conn.close()

        r_get = client.get(f"/v1/projects/{info.project_id}/diagnostics")
        assert r_get.status_code == 200, r_get.text
        body_get = r_get.json()
        assert any(it["rule_id"] == "no-eval" and it["file"] == "main.py" for it in body_get["items"])

        r_model = client.post(
            f"/v1/projects/{info.project_id}/diagnostics",
            headers={MODEL_AUDIENCE_HEADER: "model"},
            json={
                "lsp_diagnostics": [
                    {"file": ".env", "line": 1, "severity": "error", "rule_id": "leak", "message": "secret"},
                    {"file": "main.py", "line": 2, "column": 5, "end_line": 2, "end_column": 12, "severity": "error", "rule_id": "no-eval", "message": "lsp"},
                ],
            },
        )
        assert r_model.status_code == 200, r_model.text
        items_m = r_model.json()["items"]
        assert all(it["file"] != ".env" for it in items_m)
        merged_eval = next(it for it in items_m if it["rule_id"] == "no-eval")
        assert set(merged_eval["origins"]) == {"ast_rule", "lsp"}

        r_eval = client.post(
            f"/v1/projects/{info.project_id}/diagnostics/rules/evaluate",
            json={
                "rules": [
                    {
                        "id": "no-eval-studio",
                        "language": "python",
                        "severity": "error",
                        "pattern": "eval($X)",
                        "test_cases": [
                            {"name": "pos", "code": "eval(x)", "expect_match": True},
                            {"name": "neg", "code": "print('eval(x)')", "expect_match": False},
                        ],
                    }
                ],
            },
        )
        assert r_eval.status_code == 200, r_eval.text
        eval_body = r_eval.json()
        assert eval_body["mode"] == "rules"
        assert all(tc["passed"] for tc in eval_body["test_outcomes"])

        # Model audience bị SourcePolicy chặn khi đặt fixtures_dir vào .git/hooks
        r_probe = client.post(
            f"/v1/projects/{info.project_id}/diagnostics/rules/evaluate",
            headers={MODEL_AUDIENCE_HEADER: "model"},
            json={
                "rules": [
                    {
                        "id": "probe-hooks",
                        "language": "python",
                        "pattern": "eval($X)",
                        "fixtures_dir": ".git",
                    }
                ],
            },
        )
        assert r_probe.status_code == 200
        probe_body = r_probe.json()
        assert probe_body["rules_failed"] == 1
        assert "chính sách nguồn" in probe_body["rule_errors"][0]["error"]
    finally:
        services.shutdown()


def test_unify_diagnostics_disk_oserror_records_limitation_and_does_not_mark_current(tmp_path, monkeypatch):
    """G023 F08: `_disk_changed_paths` gặp OSError không được nuốt âm thầm thành `[]` hoặc gán `'current'`."""
    from nexgraph_engine.analysis.diagnostics import unify as unify_mod

    conn, store, root, _ = _setup_project(tmp_path, {"src/app.py": "def inner():\n    return 1\n"})
    try:
        def _boom(*_args, **_kwargs):
            raise OSError("permission denied")

        monkeypatch.setattr(unify_mod, "_disk_changed_paths", _boom)
        res = unify_diagnostics(
            store,
            root,
            scope="changed",
            include_ast_rules=False,
            include_parser=False,
            include_scip=False,
            lsp_diagnostics=[
                {
                    "file": "src/app.py",
                    "line": 2,
                    "column": 5,
                    "severity": "warning",
                    "rule_id": "W001",
                    "message": "Check working tree",
                }
            ],
        )
        assert any(lim.get("code") == "changed_files_unavailable" for lim in res["adapter_limitations"])
        assert len(res["items"]) == 1
        assert res["items"][0]["stale"] is True
        assert res["items"][0]["working_tree_status"] == "stale"
    finally:
        conn.close()
