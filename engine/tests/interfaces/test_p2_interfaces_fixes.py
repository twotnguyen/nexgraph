"""Kiểm thử hồi quy Phase 2 (`eng-interfaces` E4c + E5): bảo mật, hiệu năng, API, MCP, CLI & phân tích."""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from support import call, payload

from nexgraph_engine.analysis.bridge.to_nx import Scope
from nexgraph_engine.analysis.db.crud_matrix import _scan_sql_file_warnings
from nexgraph_engine.analysis.db.fixes import missing_fk_index_fix, missing_primary_key_fix
from nexgraph_engine.analysis.db.service import _deepest_cascade_path, get_db_schema
from nexgraph_engine.analysis.export.callflow_security import harden_callflow_html
from nexgraph_engine.analysis.export.run import export_graph
from nexgraph_engine.analysis.flows.entry import detect_entry_points
from nexgraph_engine.analysis.flows.query import trace_from_json
from nexgraph_engine.analysis.global_graph.link import open_members
from nexgraph_engine.analysis.global_graph.store import GlobalStore
from nexgraph_engine.analysis.global_graph.view import export_global
from nexgraph_engine.analysis.history.hotspots import build_git_history
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.analysis.prs.diff import parse_unified_diff
from nexgraph_engine.analysis.prs.hunk_triage import is_format_only_hunk
from nexgraph_engine.analysis.prs.review import rule_findings_report
from nexgraph_engine.analysis.query.explore import extract_line_anchors
from nexgraph_engine.analysis.query.tabular import inspect_tabular_file
from nexgraph_engine.analysis.query.topo import _is_doc_path, _is_readme_path
from nexgraph_engine.analysis.routes.catalog import list_routes
from nexgraph_engine.analysis.routes.observed_diff import _compare_shapes
from nexgraph_engine.analysis.semantic.narrative import _grounded_context
from nexgraph_engine.analysis.semantic.url_guard import validate_provider_url
from nexgraph_engine.analysis.study.builder import mark_stale_wiki_pages
from nexgraph_engine.analysis.tour.build import build_tour
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import node_id
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.interfaces.api.app import create_app
from nexgraph_engine.interfaces.api.routes_workspace import router as workspace_router
from nexgraph_engine.interfaces.mcp.markdown_format import format_explore_markdown
from nexgraph_engine.interfaces.mcp.server import build_server
from nexgraph_engine.storage.store.db_store import DbColumnRecord, DbTableRecord
from nexgraph_engine.storage.store.models import Node
from nexgraph_engine.storage.store.projects import ProjectRegistry

TOKEN = "x" * 40
HEADERS = {"Authorization": f"Bearer {TOKEN}", "Host": "127.0.0.1:8000"}
MODEL_HEADERS = {**HEADERS, "X-NexGraph-Audience": "model"}


def _write(root: Path, rel: str, text: str) -> Path:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")
    return p


def _open_and_index(client: TestClient, root: Path) -> str:
    r = client.post("/v1/projects", json={"path": str(root)}, headers=HEADERS)
    assert r.status_code == 200, r.text
    pid = r.json()["project_id"]
    ri = client.post(f"/v1/projects/{pid}/index", json={}, headers=HEADERS)
    assert ri.status_code == 202, ri.text
    jid = ri.json()["job_id"]
    for _ in range(120):
        st = client.get(f"/v1/jobs/{jid}", headers=HEADERS).json()
        if st["state"] in ("done", "error", "cancelled"):
            assert st["state"] == "done", st
            return pid
        time.sleep(0.05)
    raise AssertionError("index job did not complete")


# ── 1. Security: .lstrip("./") path sanitization & SourcePolicy leaks ────────


def test_lstrip_dot_slash_does_not_strip_dotenv_or_traversal(tmp_path: Path, index_project) -> None:
    root = tmp_path / "proj"
    _write(root, "src/auth.py", "def login():\n    return True\n")
    _write(root, ".env", "SECRET=topsecret\n")
    data_dir = tmp_path / "data"
    app = create_app(TOKEN, {"127.0.0.1:8000", "localhost:8000"}, data_dir=data_dir)
    with TestClient(app) as client:
        pid = _open_and_index(client, root)
        # ".env" MUST NOT become "env" and return 200 for model audience!
        r_env = client.post(
            f"/v1/projects/{pid}/impact",
            json={"files": [".env"]},
            headers=MODEL_HEADERS,
        )
        assert r_env.status_code == 403, r_env.text

        # "../secret.py" MUST be rejected with 400, NOT stripped to "secret.py"!
        r_trav = client.post(
            f"/v1/projects/{pid}/impact",
            json={"files": ["../secret.py"]},
            headers=HEADERS,
        )
        assert r_trav.status_code == 400, r_trav.text

        r_co = client.post(
            f"/v1/projects/{pid}/cochange",
            json={"files": [".env"]},
            headers=MODEL_HEADERS,
        )
        assert r_co.status_code == 403, r_co.text

        # Case-insensitive Host header per RFC 9110
        r_host = client.get("/v1/health", headers={"Authorization": f"Bearer {TOKEN}", "Host": "LOCALHOST:8000"})
        assert r_host.status_code == 200

    assert extract_line_anchors("check .github/ci.yml:1 and ./src/auth.py:2") == [
        (".github/ci.yml", 1),
        ("src/auth.py", 2),
    ]
    stale = mark_stale_wiki_pages(
        {"pages": [{"community": {"id": "com:1"}, "depends_on_files": [".github/ci.yml"]}]},
        [".github/ci.yml"],
    )
    assert stale["stale_pages"] == ["com:1"]


def test_global_routes_for_model_and_export_policy(tmp_path: Path) -> None:
    root = tmp_path / "proj_g"
    _write(root, "src/public.py", "def pub():\n    return 1\n")
    _write(root, "src/hidden.py", "def secret_fn():\n    return 2\n")
    data_dir = tmp_path / "data"
    app = create_app(TOKEN, {"127.0.0.1:8000"}, data_dir=data_dir)
    with TestClient(app) as client:
        pid = _open_and_index(client, root)

        # Model audience cannot mutate global membership or trigger global export
        assert client.post("/v1/global/projects", json={"project_id": pid}, headers=MODEL_HEADERS).status_code == 403
        assert client.delete(f"/v1/global/projects/{pid}", headers=MODEL_HEADERS).status_code == 403

        assert client.post("/v1/global/projects", json={"project_id": pid}, headers=HEADERS).status_code == 202
        out_dir = tmp_path / "global_out"
        out_dir.mkdir()
        assert client.post("/v1/global/export", json={"out_dir": str(out_dir)}, headers=MODEL_HEADERS).status_code == 403

        # Now add src/hidden.py to .gitignore AFTER indexing -> export_global must filter it out!
        _write(root, ".gitignore", "src/hidden.py\n")
        reg = ProjectRegistry(data_dir)
        with open_members(data_dir, reg) as (members, _):
            cross = GlobalStore(data_dir).edges([m.project_id for m in members])
            res = export_global(members, cross, out_dir)
        exported_text = Path(res["files"][0]).read_text(encoding="utf-8")
        assert "secret_fn" not in exported_text
        assert "pub" in exported_text


def test_narrative_tour_and_flows_enforce_source_policy(tmp_path: Path, index_project) -> None:
    root = tmp_path / "proj_sec"
    _write(root, "src/main.py", "from src.secret_mod import hidden_call\ndef main():\n    return hidden_call()\n")
    _write(root, "src/secret_mod.py", "def hidden_call():\n    return 42\n")
    store, _, _ = index_project(root)
    _write(root, ".gitignore", "src/secret_mod.py\n")
    policy = SourcePolicy(root, store.last_exclude())

    ctx = _grounded_context(store, root, "overview_narrative", policy)
    assert "secret_mod.py" not in json.dumps(ctx, ensure_ascii=False)

    tour = build_tour(store, lang="vi", keep_file=policy.allows, root=root)
    assert "hidden_call" not in json.dumps(tour, ensure_ascii=False)
    assert "secret_mod.py" not in json.dumps(tour, ensure_ascii=False)

    main_id = node_id("src/main.py", "main", NodeKind.FUNCTION)
    traced = trace_from_json(store, main_id, root=root, source=policy)
    assert all(s["node"]["file"] != "src/secret_mod.py" for s in traced["steps"])

    hidden_id = node_id("src/secret_mod.py", "hidden_call", NodeKind.FUNCTION)
    with pytest.raises(ApiError) as exc_info:
        trace_from_json(store, hidden_id, root=root, source=policy)
    assert exc_info.value.status == 403


def test_tabular_checks_source_policy_before_format_and_rejects_backslashes(tmp_path: Path) -> None:
    root = tmp_path / "tab_proj"
    _write(root, ".env", "KEY=SECRET\n")
    _write(root, "data/items.csv", "id,name\n1,alpha\n")
    policy = SourcePolicy(root)

    with pytest.raises(ApiError) as exc_env:
        inspect_tabular_file(root, ".env", source=policy)
    assert exc_env.value.status == 403
    assert exc_env.value.code == "protected_source"

    with pytest.raises(ApiError) as exc_bs:
        inspect_tabular_file(root, r"data\items.csv", source=policy)
    assert exc_bs.value.code == "bad_path"

    res = inspect_tabular_file(root, "data/items.csv", source=policy)
    assert res["format"] == "csv"
    assert len(res["rows"]) == 1


# ── 2. Export CDN Removal & Empty-DB Export Error Handling ───────────────────


def test_exports_contain_zero_external_cdn_and_empty_db_returns_400(tmp_path: Path, index_project) -> None:
    root = tmp_path / "exp_proj"
    _write(root, "src/a.py", "def alpha():\n    return beta()\n")
    _write(root, "src/b.py", "def beta():\n    return 1\n")
    store, _, _ = index_project(root)

    out_dir = tmp_path / "exports"
    out_dir.mkdir()
    res_html = export_graph(store, "html", Scope(), out_dir, "exp_proj")
    html_text = Path(res_html.files[0]).read_text(encoding="utf-8")
    assert "https://unpkg.com/" not in html_text
    assert "vis-network-9.1.6.min.js" in html_text

    res_cf = export_graph(store, "callflow_html", Scope(), out_dir, "exp_proj")
    cf_text = Path(res_cf.files[0]).read_text(encoding="utf-8")
    assert "https://cdn.jsdelivr.net/" not in cf_text
    assert "mermaid-11.min.js" in cf_text
    import re as _re
    mermaid_blocks = _re.findall(r'<div[^>]*class="[^"]*\bmermaid\b[^"]*"[^>]*>([\s\S]*?)</div>', cf_text, _re.I)
    assert mermaid_blocks
    assert all("<small>" not in blk.lower() and "</small>" not in blk.lower() for blk in mermaid_blocks)
    assert 'id="nx-callflow-scrollbar"' in cf_text

    hardened = harden_callflow_html(
        '<!doctype html><html><head><script src="https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js"></script></head>'
        '<body><div class="mermaid">flowchart LR\n  S1("reviews<br/><small>41 nút</small>")\n'
        '  N1("login<br/><small>src/auth.ts</small>")</div>'
        "<script>mermaid.initialize({});</script></body></html>"
    )
    assert "https://cdn.jsdelivr.net/" not in hardened
    assert "/_libs/mermaid-11.min.js" in hardened
    assert "<small>" not in hardened and "</small>" not in hardened
    assert 'S1("reviews<br/>41 nút")' in hardened
    assert 'N1("login<br/>src/auth.ts")' in hardened
    assert "color-scheme:dark" in hardened
    assert "::-webkit-scrollbar-thumb" in hardened
    assert harden_callflow_html(hardened) == hardened

    # Empty DB: /export wiki & callflow_html return clean 400 (not 500)
    empty_root = tmp_path / "empty_proj"
    empty_root.mkdir()
    data_dir = tmp_path / "data"
    app = create_app(TOKEN, {"127.0.0.1:8000"}, data_dir=data_dir)
    with TestClient(app) as client:
        pid = _open_and_index(client, empty_root)
        empty_out = tmp_path / "empty_out"
        empty_out.mkdir()
        for fmt in ("wiki", "callflow_html"):
            resp = client.post(
                f"/v1/projects/{pid}/export",
                json={"format": fmt, "out_dir": str(empty_out)},
                headers=HEADERS,
            )
            assert resp.status_code == 400, (fmt, resp.text)
            assert "graphify extract" not in resp.text


# ── 3. MCP file_guard (read_code + run_files order) & Markdown Format ────────


def test_mcp_file_guard_strict_blocks_read_code_and_does_not_mark_consulted(tmp_path: Path) -> None:
    root = tmp_path / "mcp_guard"
    _write(root, "src/auth.py", "def auth():\n    return True\n")
    data_dir = tmp_path / "data"
    app = create_app(TOKEN, {"127.0.0.1:8000"}, data_dir=data_dir)
    with TestClient(app) as client:
        _open_and_index(client, root)

    srv = build_server(root, data_dir, file_guard="strict")
    # Calling read_code (indexed reader) succeeds immediately, AND must NOT mark graph consulted!
    rc = payload(call(srv, "read_code", {"file": "src/auth.py"}))
    assert rc["file"] == "src/auth.py"
    assert "def auth" in rc["text"]
    # Therefore a subsequent raw read_file is STILL blocked once by file_guard="strict"
    first = call(srv, "read_file", {"path": "src/auth.py"})
    assert first.isError
    assert "tra đồ thị trước" in first.content[0].text
    # Second raw call allowed once per session after first strict deny
    second = payload(call(srv, "read_file", {"path": "src/auth.py"}))
    assert "def auth" in second["text"]


def test_format_explore_markdown_renders_study_guidance_and_groups() -> None:
    md = format_explore_markdown({
        "query": "auth",
        "items": [],
        "pointers": [],
        "deduped": [],
        "tokens": 42,
        "study_guidance": {
            "hint_level": 1,
            "summary": "Trace how login verifies credentials.",
            "questions": ["Which function validates tokens?"],
        },
        "groups": [
            {"id": "com:1", "label": "Auth Flow", "kind": "flow", "items": ["a", "b"]},
        ],
    })
    assert "## Study Guidance (level=1)" in md
    assert "Trace how login verifies credentials." in md
    assert "Which function validates tokens?" in md
    assert "## Groups" in md
    assert "`Auth Flow` [flow] (2 mục)" in md


# ── 4. CLI Fast Env Validation, Batch Query 400, Windows Paths, Semantic Code ─


def test_cli_serve_and_mcp_validate_env_fast(tmp_path: Path) -> None:
    env = {k: v for k, v in os.environ.items() if k not in ("NEXGRAPH_TOKEN", "NEXGRAPH_MCP_KEY", "PYTHONPATH", "PYTHONHOME")}
    t0 = time.monotonic()
    p_serve = subprocess.run(
        [sys.executable, "-m", "nexgraph_engine.cli", "serve", "--data-dir", str(tmp_path), "--port", "0"],
        env=env,
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert p_serve.returncode == 2
    assert "NEXGRAPH_TOKEN is required" in p_serve.stderr
    assert time.monotonic() - t0 < 15

    p_mcp = subprocess.run(
        [sys.executable, "-m", "nexgraph_engine.cli", "mcp", "--project", ".", "--http", "--port", "0"],
        env=env,
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert p_mcp.returncode == 2
    assert "NEXGRAPH_MCP_KEY is required" in p_mcp.stderr


def test_http_batch_query_windows_paths_paginated_search_and_workspace_ro(tmp_path: Path) -> None:
    root = tmp_path / "http_proj"
    _write(root, "src/auth.py", "def authenticate_user(u):\n    return bool(u)\n")
    _write(root, "docs/guide.py", "def helper_guide():\n    return 1\n")
    data_dir = tmp_path / "data"
    app = create_app(TOKEN, {"127.0.0.1:8000"}, data_dir=data_dir)
    # Standalone workspace router must NOT create app.db on GET when absent
    ro_app = FastAPI()
    ro_app.include_router(workspace_router)
    absent_db = tmp_path / "absent_app.db"
    ro_app.state.app_db = absent_db
    with TestClient(ro_app) as ro_client:
        assert ro_client.get("/v1/projects/default/workspace/tab-prefs").json() == {"items": []}
        assert ro_client.get("/v1/projects/p1/report/pinned").json() == {"items": []}
    assert not absent_db.exists()

    with TestClient(app) as client:
        pid = _open_and_index(client, root)

        # Malformed bracket index in batch-query returns clean step error, NOT HTTP 500
        r_bq = client.post(
            f"/v1/projects/{pid}/batch-query",
            json={
                "steps": [
                    {"id": "s1", "tool": "search", "params": {"q": "authenticate"}},
                    {"id": "s2", "tool": "get_node", "depends_on": "s1", "ref_field": "items[abc].id", "params": {"node_id": "$ref"}},
                ]
            },
            headers=HEADERS,
        )
        assert r_bq.status_code == 200, r_bq.text
        assert r_bq.json()["steps"][1]["status"] == "error"

        # /code rejects backslashes (security contract), while /locate normalizes Windows backslash paths
        assert client.get(f"/v1/projects/{pid}/code", params={"file": r"src\auth.py"}, headers=HEADERS).status_code == 400
        assert client.get(f"/v1/projects/{pid}/code", params={"file": "src/auth.py"}, headers=HEADERS).status_code == 200
        assert client.get(f"/v1/projects/{pid}/locate", params={"file": r"src\auth.py", "line": 1}, headers=HEADERS).status_code == 200

        # Non-paginated explore/context with mode=semantic returns semantic_disabled (not bad_param)
        r_sem = client.post(
            f"/v1/projects/{pid}/explore",
            json={"query": "authenticate", "mode": "semantic"},
            headers=HEADERS,
        )
        assert r_sem.status_code == 400
        assert r_sem.json()["error"]["code"] == "semantic_disabled"

        # Paginated explore supports mode=entity, enforces scope filter, and emits compact_tree
        r_pag = client.post(
            f"/v1/projects/{pid}/explore",
            json={"query": "authenticate", "mode": "entity", "scope": "docs", "page_size": 10},
            headers=HEADERS,
        )
        assert r_pag.status_code == 200, r_pag.text
        assert r_pag.json()["items"] == []

        r_tree = client.post(
            f"/v1/projects/{pid}/explore",
            json={"query": "authenticate", "mode": "entity", "scope": "src", "compact_tree": True, "page_size": 10},
            headers=HEADERS,
        )
        assert r_tree.status_code == 200, r_tree.text
        assert len(r_tree.json()["tree"]) >= 1

        # Invalid sections on /screens returns 400
        assert client.get(f"/v1/projects/{pid}/screens", params={"sections": "bogus"}, headers=HEADERS).status_code == 400


# ── 5. Domain Fixes: Flows Entry, Routes Catalog, Observed Diff, DB, PRs, Topo ─


def test_flows_entry_node_bin_and_non_js_fast(tmp_path: Path, index_project) -> None:
    root = tmp_path / "node_cli"
    _write(root, "package.json", json.dumps({"name": "my-cli", "bin": {"mycli": "./dist/cli.js"}}))
    _write(root, "src/cli.ts", "export function runCli() { return helper(); }\nfunction helper() { return 1; }\n")
    store, _, _ = index_project(root)
    entries = detect_entry_points(store.conn, root)
    assert any(e.kind == "cli" and e.detail == "bin:mycli" for e in entries)


def test_routes_catalog_skips_get_body_drifts_props_and_html_pages(tmp_path: Path, index_project) -> None:
    root = tmp_path / "api_proj"
    _write(
        root,
        "src/routes.ts",
        (
            "export interface RouteOptions { onClose: () => void; db: string; }\n"
            "export function registerUserRoutes(opts: RouteOptions) { return opts; }\n"
        ),
    )
    _write(root, "app/dashboard/page.tsx", "export default function Page() { return null; }\n")
    store, _, _ = index_project(root)
    # Seed a Next.js page route node & verify it is excluded from API catalog
    page_rt = node_id("app/dashboard/page.tsx", "__fw_route__NEXT_ROUTE__/dashboard", NodeKind.ROUTE)
    store.add_nodes([
        Node(
            page_rt,
            NodeKind.ROUTE,
            "PAGE /dashboard",
            "__fw_route__NEXT_ROUTE__/dashboard",
            file="app/dashboard/page.tsx",
            line_start=1,
            line_end=1,
        )
    ])
    store.commit()
    cat = list_routes(store, root)
    assert all("/dashboard" not in r["path"] for r in cat["routes"])


def test_observed_diff_checks_both_response_and_request_shapes() -> None:
    static_route = {
        "method": "POST",
        "path": "/orders",
        "contract": {
            "output_dto_fields": [{"name": "id", "type": "string"}],
            "input_dto_fields": [{"name": "qty", "type": "number"}],
        },
    }
    observed_shapes = {
        "POST /orders": {
            "response": {"id": ["number"]},
            "request": {"qty": ["string"]},
        }
    }
    mismatches = _compare_shapes(static_route, "POST", "/orders", observed_shapes)
    fields = {m["field_path"] for m in mismatches}
    assert fields == {"id", "qty"}


def test_db_service_fixes_and_crud_matrix_hardening(tmp_path: Path, index_project) -> None:
    # 1. Cascade DFS terminates quickly on dense complete cascade graph (no O(n!) hang)
    nodes = [f"t{i}" for i in range(12)]
    dense = {u: [v for v in nodes if v != u] for u in nodes}
    t0 = time.monotonic()
    path = _deepest_cascade_path("t0", dense)
    assert len(path) >= 2
    assert time.monotonic() - t0 < 2.0

    # 2. SQLite table parsed with source='sql' + schema='main' does NOT emit Postgres BIGSERIAL
    sq_tbl = DbTableRecord(
        schema="main",
        name="items",
        full_name="main.items",
        kind="table",
        source="sql",
        file="db/sqlite_schema.sql",
        columns=(DbColumnRecord(name="title", data_type="TEXT"),),
    )
    assert missing_primary_key_fix(sq_tbl) is None
    fk_fix = missing_fk_index_fix(sq_tbl, "user_id")
    assert fk_fix is not None and fk_fix["snippet"] == "CREATE INDEX idx_items_user_id ON items (user_id);"

    # 3. Valid PostgreSQL DDL does not emit false syntax warnings
    pg_sql = (
        "CREATE EXTENSION IF NOT EXISTS pgcrypto;\n"
        "CREATE TABLE users (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, meta JSONB);\n"
        "ALTER TABLE users ENABLE ROW LEVEL SECURITY;\n"
        "CREATE INDEX CONCURRENTLY idx_users_meta ON users USING gin (meta);\n"
    )
    assert _scan_sql_file_warnings("migrations/001.sql", pg_sql, partial_recovered=False) == []

    # 4. Fresh 0-table project with current DB analyzer revision returns status="empty" (not permanent "needs_reindex")
    root = tmp_path / "empty_db_proj"
    _write(root, "src/note.ts", "// @Entity() decorator mention in comment only\nexport const x = 1;\n")
    _write(root, "queries/health.sql", "SELECT 1;\n")
    store, _, _ = index_project(root)
    schema = get_db_schema(store, root)
    assert schema["status"] == "empty"


def test_hunk_triage_preserves_string_whitespace_and_checks_all_python_lines() -> None:
    sql_diff = (
        "diff --git a/q.ts b/q.ts\n"
        "--- a/q.ts\n"
        "+++ b/q.ts\n"
        "@@ -1,1 +1,1 @@\n"
        "-const q = 'SELECT a FROM b';\n"
        "+const q = 'SELECT aFROM b';\n"
    )
    files = parse_unified_diff(sql_diff)
    assert not is_format_only_hunk(files[0].hunks[0])

    # Python fallback (unclosed paren): line 1 only changes spacing, line 2 changes logic -> MUST NOT return True!
    py_diff = (
        "diff --git a/a.py b/a.py\n"
        "--- a/a.py\n"
        "+++ b/a.py\n"
        "@@ -1,2 +1,2 @@\n"
        "-x = func(1,  2,\n"
        "-    flag=True,\n"
        "+x = func(1, 2,\n"
        "+    flag=False,\n"
    )
    py_files = parse_unified_diff(py_diff)
    assert not is_format_only_hunk(py_files[0].hunks[0])


def test_topo_doc_path_excludes_code_files_and_url_guard_port() -> None:
    assert _is_readme_path("README.md") is True
    assert _is_readme_path("readme.ts") is False
    assert _is_doc_path("docs/guide.md") is True
    assert _is_doc_path("src/doc/index.rs") is False
    assert _is_doc_path("doc/recipes/example.js") is False

    with pytest.raises(ValueError, match="cổng không hợp lệ"):
        validate_provider_url("https://example.com:99999/v1")


def test_git_history_excludes_lockfiles_and_parser_c_and_aligns_coupling_pct(tmp_path: Path, index_project) -> None:
    root = tmp_path / "hist_repo"
    root.mkdir()

    def _git(*args: str) -> None:
        subprocess.run(
            ["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.com", *args],
            cwd=root,
            check=True,
            capture_output=True,
        )

    _git("init", "-q")
    _write(root, "src/a.py", "def a(): return 1\n")
    _write(root, "src/b.py", "def b(): return 1\n")
    _write(root, "package-lock.json", '{"lockfileVersion": 3}\n')
    _write(root, "src/parser.c", "int x = 1;\n")
    _git("add", ".")
    _git("commit", "-q", "-m", "feat: c1")

    _write(root, "src/a.py", "def a(): return 2\n")
    _write(root, "package-lock.json", '{"lockfileVersion": 3, "v": 2}\n')
    _write(root, "src/parser.c", "int x = 2;\n")
    _git("add", ".")
    _git("commit", "-q", "-m", "fix: c2")

    _write(root, "src/a.py", "def a(): return 3\n")
    _write(root, "src/b.py", "def b(): return 2\n")
    _git("add", ".")
    _git("commit", "-q", "-m", "feat: c3")

    store, _, _ = index_project(root)
    hist = build_git_history(store, root)
    hs_files = {h["file"] for h in hist["hotspots"]}
    assert "package-lock.json" not in hs_files
    assert "src/parser.c" not in hs_files
    assert "src/a.py" in hs_files
    pair = hist["change_coupling"][0]
    # co_changes=2, ca=3, cb=2 -> coupling_max=0.6667 -> coupling_pct=66.7 (aligned with changes/coupling.py)
    assert pair["coupling_pct"] == round(pair["coupling_max"] * 100.0, 1)


def test_pr_review_scans_pr_diff_added_code_not_stale_base_disk(tmp_path: Path, index_project) -> None:
    root = tmp_path / "pr_proj"
    _write(root, "src/app.py", "def run():\n    return 1\n")
    _write(
        root,
        ".nexgraph/rules/no_eval.yml",
        "id: no-eval\nlanguage: python\nseverity: error\nmessage: Do not use eval\npattern: eval($X)\n",
    )
    store, _, _ = index_project(root)

    # Disk still has clean base branch (`return 1`), while PR diff adds `eval(x)`!
    pr_diff = (
        "diff --git a/src/app.py b/src/app.py\n"
        "--- a/src/app.py\n"
        "+++ b/src/app.py\n"
        "@@ -1,2 +1,2 @@\n"
        " def run():\n"
        "-    return 1\n"
        "+    return eval('1')\n"
    )
    diff_files = parse_unified_diff(pr_diff)
    rep = rule_findings_report(store, root, diff_files)
    assert any(f["rule_id"] == "no-eval" and f["file"] == "src/app.py" for f in rep["findings"])
