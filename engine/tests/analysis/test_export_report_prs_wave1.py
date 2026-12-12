"""Wave 1 (v0.3.0) analysis tests: CH-04 top_k_edges=12, CH-19 canvas/tree_html, CH-13 Lessons Learned, PR filters, pg8000, W1.2 impact."""
from __future__ import annotations

import builtins
import json
import sys
import types
from contextlib import closing
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

import gh_fake
from nexgraph_engine.analysis.bridge.to_nx import Scope
from nexgraph_engine.analysis.export.run import TREE_HTML_TOP_K_EDGES, export_graph, write_pipeline_pages
from nexgraph_engine.analysis.impact import analyze as impact_analyze
from nexgraph_engine.analysis.memory import rate, writer
from nexgraph_engine.analysis.prs.listing import list_prs_json, triage_json
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.analysis.report.build import report_markdown
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.indexing.db.postgres_schema import introspect_postgres_schema, parse_pg_dsn_for_pg8000


# --- CH-04 & CH-19: top_k_edges=12 + standalone canvas & tree_html exports --------------------------
def test_write_pipeline_pages_passes_top_k_edges_12(copy_fixture, index_project, tmp_path: Path, monkeypatch):
    import graphify.tree_html as vendor_tree

    seen_kwargs: dict = {}
    real_write = vendor_tree.write_tree_html

    def spy_write(graph_path, output_path, **kwargs):
        seen_kwargs.update(kwargs)
        return real_write(graph_path, output_path, **kwargs)

    monkeypatch.setattr(vendor_tree, "write_tree_html", spy_write)
    store, _, _ = index_project(copy_fixture("py_mini"))
    warnings = write_pipeline_pages(store, tmp_path, "py_mini")
    assert warnings == []
    assert seen_kwargs["top_k_edges"] == TREE_HTML_TOP_K_EDGES == 12
    assert (tmp_path / "GRAPH_TREE.html").is_file()


def test_standalone_canvas_and_tree_html_exports(copy_fixture, index_project, tmp_path: Path, monkeypatch):
    import graphify.tree_html as vendor_tree

    seen_kwargs: dict = {}
    real_write = vendor_tree.write_tree_html

    def spy_write(graph_path, output_path, **kwargs):
        seen_kwargs.update(kwargs)
        return real_write(graph_path, output_path, **kwargs)

    monkeypatch.setattr(vendor_tree, "write_tree_html", spy_write)
    store, _, _ = index_project(copy_fixture("py_mini"))

    canvas_res = export_graph(store, "canvas", Scope(), tmp_path, "py_mini app")
    canvas_path = tmp_path / "py_mini app.canvas"
    assert canvas_res.files == [str(canvas_path)] and canvas_path.is_file()
    canvas_data = json.loads(canvas_path.read_text(encoding="utf-8"))
    assert isinstance(canvas_data.get("nodes"), list) and len(canvas_data["nodes"]) > 0
    assert isinstance(canvas_data.get("edges"), list)

    tree_res = export_graph(store, "tree_html", Scope(), tmp_path, "py_mini app")
    tree_path = tmp_path / "py_mini app-tree.html"
    assert tree_res.files == [str(tree_path)] and tree_path.is_file()
    assert seen_kwargs["top_k_edges"] == 12
    html = tree_path.read_text(encoding="utf-8")
    assert "<title>py_mini app — NexGraph</title>" in html


# --- CH-13: Lessons Learned in exported GRAPH_REPORT.md ---------------------------------------------
def test_report_markdown_and_export_include_lessons_learned_en_and_vi(api, copy_fixture, tmp_path: Path):
    root = copy_fixture("bookstore_app")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    info = api.app.state.services.registry.get(pid)
    auth = "lib/services/auth_service.dart#file"
    login = "lib/screens/login_screen.dart#file"
    button = "lib/widgets/primary_button.dart#file"
    now = datetime.now(UTC)

    # Without ratings, no Lessons Learned section is emitted
    with closing(open_graph_db(info.graph_db, read_only=True)) as conn:
        from nexgraph_engine.storage.store.graph_store import GraphStore

        empty_md = report_markdown(GraphStore(conn), "bookstore")
        assert "## Lessons Learned" not in empty_md

    with writer(info.graph_db) as conn:
        rate(conn, "Where is login handled?", "AuthService.login", "huu_ich", [auth], now=now - timedelta(days=1))
        rate(conn, "Which service authenticates?", "AuthService", "huu_ich", [auth], now=now - timedelta(days=2))
        rate(conn, "Where is login UI?", "LoginScreen", "huu_ich", [login], now=now - timedelta(days=1))
        rate(conn, "Does button store token?", "No", "ngo_cut", [button], now=now - timedelta(days=1))
        rate(conn, "Where are tokens saved?", "localStorage", "da_sua", [login], correction="SharedPreferences", now=now)

    with closing(open_graph_db(info.graph_db, read_only=True)) as conn:
        from nexgraph_engine.storage.store.graph_store import GraphStore

        store = GraphStore(conn)
        en = report_markdown(store, "bookstore", lang="en")
        vi = report_markdown(store, "bookstore", lang="vi")

        assert "## Lessons Learned" in en
        assert "**Preferred sources**" in en and "`auth_service.dart`" in en
        assert "**Corrections**" in en and "SharedPreferences" in en
        assert "**Known dead ends**" in en and "Does button store token?" in en

        assert "## Bài học rút ra" in vi
        assert "**Nguồn ưu tiên**" in vi and "`auth_service.dart`" in vi
        assert "**Đính chính từ đánh giá**" in vi and "SharedPreferences" in vi
        assert "**Ngõ cụt đã biết**" in vi

        # SourcePolicy hides lessons tied to ignored files
        (root / ".gitignore").write_text("lib/services/auth_service.dart\n", encoding="utf-8")
        filtered = report_markdown(store, "bookstore", source=SourcePolicy(root, []), lang="en")
        assert "`auth_service.dart`" not in filtered and "SharedPreferences" in filtered

        # Exported GRAPH_REPORT.md includes Lessons Learned
        full_exp = export_graph(store, "markdown", Scope(), tmp_path, "bookstore", lang="en")
        full_text = Path(full_exp.files[0]).read_text(encoding="utf-8")
        assert "## Lessons Learned" in full_text and "`auth_service.dart`" in full_text

    # Disconnected node scope excludes out-of-scope lessons cleanly
    iso_root = tmp_path / "two_mods"
    iso_root.mkdir()
    (iso_root / "left.py").write_text("def left_fn():\n    return 1\n", encoding="utf-8")
    (iso_root / "right.py").write_text("def right_fn():\n    return 2\n", encoding="utf-8")
    pid2 = api.open(iso_root)["project_id"]
    assert api.index(pid2)["state"] == "done"
    info2 = api.app.state.services.registry.get(pid2)
    with closing(open_graph_db(info2.graph_db, read_only=True)) as conn2:
        left_id = conn2.execute("SELECT id_nut FROM nut WHERE nhan = 'left_fn'").fetchone()[0]
        right_id = conn2.execute("SELECT id_nut FROM nut WHERE nhan = 'right_fn'").fetchone()[0]
    with writer(info2.graph_db) as conn2:
        rate(conn2, "Left Q1?", "left_fn", "huu_ich", [left_id], now=now - timedelta(days=1))
        rate(conn2, "Left Q2?", "left_fn", "huu_ich", [left_id], now=now - timedelta(days=2))
        rate(conn2, "Right dead end?", "nope", "ngo_cut", [right_id], now=now - timedelta(days=1))
    with closing(open_graph_db(info2.graph_db, read_only=True)) as conn2:
        from nexgraph_engine.storage.store.graph_store import GraphStore

        scoped_exp = export_graph(
            GraphStore(conn2),
            "markdown",
            Scope(kind="node", value=left_id),
            tmp_path,
            "two-mods-scoped",
            lang="en",
        )
        scoped_text = Path(scoped_exp.files[0]).read_text(encoding="utf-8")
        assert "## Lessons Learned" in scoped_text and "`left_fn`" in scoped_text
        assert "Right dead end?" not in scoped_text


# --- CH-19: PR state / base / wrong_base filters & dead fetch_worktrees removal ---------------------
def test_prs_state_base_and_wrong_base_filters(copy_fixture, index_project, monkeypatch):
    root = copy_fixture("py_mini")
    store, _, _ = index_project(root)
    raw = json.loads(gh_fake.fixture("pr_list.json"))
    # Add a CLOSED and a MERGED PR into fixture list
    raw.append({
        "number": 9,
        "title": "Closed PR",
        "state": "CLOSED",
        "headRefName": "feat/old",
        "baseRefName": "main",
        "author": {"login": "alice"},
        "isDraft": False,
        "reviewDecision": "",
        "statusCheckRollup": [],
        "updatedAt": gh_fake.recent(),
        "url": "https://github.com/acme/demo/pull/9",
        "files": [{"path": "util.py"}],
    })
    raw.append({
        "number": 10,
        "title": "Merged PR",
        "state": "MERGED",
        "headRefName": "feat/merged",
        "baseRefName": "release",
        "author": {"login": "bob"},
        "isDraft": False,
        "reviewDecision": "APPROVED",
        "statusCheckRollup": [],
        "updatedAt": gh_fake.recent(),
        "url": "https://github.com/acme/demo/pull/10",
        "files": [{"path": "util.py"}],
    })
    calls = gh_fake.install(monkeypatch, {("pr", "list"): json.dumps(raw)})

    all_out = list_prs_json(store, root, state="all")
    assert all_out["state"] == "all"
    assert any("--state" in c and "all" in c for c in calls)
    statuses = {p["number"]: p["status"] for p in all_out["prs"]}
    assert statuses[9] == "CLOSED" and statuses[10] == "MERGED"
    # Closed/merged PRs do not produce merge conflicts or break triage_json
    assert not any(c["a"] in (9, 10) or c["b"] in (9, 10) for c in all_out["conflicts"])
    triaged = triage_json(all_out)
    assert all(p["number"] not in (1, 5, 9, 10) for p in triaged["ranked"])

    # wrong_base=True returns ONLY PRs not targeting `base`
    wrong_only = list_prs_json(store, root, state="all", base="main", wrong_base=True)
    assert {p["number"] for p in wrong_only["prs"]} == {1, 10}

    # wrong_base=False hides wrong-base PRs
    right_only = list_prs_json(store, root, state="all", base="main", wrong_base=False)
    assert 1 not in {p["number"] for p in right_only["prs"]}
    assert 10 not in {p["number"] for p in right_only["prs"]}
    assert 8 in {p["number"] for p in right_only["prs"]}

    # Custom base="release" flips which PRs match base
    rel_only = list_prs_json(store, root, state="all", base="release", wrong_base=False)
    assert rel_only["base"] == "release"
    assert {p["number"] for p in rel_only["prs"]} == {10}

    with pytest.raises(ValueError, match="Trạng thái PR"):
        list_prs_json(store, root, state="invalid")  # type: ignore[arg-type]


def test_dead_fetch_worktrees_removed_from_gateway():
    from nexgraph_engine.adapters.graphify import serve as serve_gate

    assert "fetch_worktrees" not in serve_gate.NAMES
    assert "fetch_worktrees" not in serve_gate.__all__
    with pytest.raises(AttributeError):
        _ = serve_gate.fetch_worktrees


# --- Pure-Python pg8000 DB-API 2.0 fallback ---------------------------------------------------------
def test_parse_pg_dsn_for_pg8000_uri_and_libpq(monkeypatch):
    uri_kw = parse_pg_dsn_for_pg8000("postgresql://alice:p%40ss@db.example:5433/shop?sslmode=require&connect_timeout=7")
    assert uri_kw["host"] == "db.example" and uri_kw["port"] == 5433
    assert uri_kw["user"] == "alice" and uri_kw["password"] == "p@ss" and uri_kw["database"] == "shop"
    assert uri_kw["timeout"] == 7.0 and "ssl_context" in uri_kw

    kv_kw = parse_pg_dsn_for_pg8000("host=127.0.0.1 port=5434 user=bob password='s e c' dbname=app connect_timeout=5")
    assert kv_kw["host"] == "127.0.0.1" and kv_kw["port"] == 5434
    assert kv_kw["user"] == "bob" and kv_kw["password"] == "s e c" and kv_kw["database"] == "app"
    assert kv_kw["timeout"] == 5.0


def test_postgres_schema_falls_back_to_pg8000_dbapi(monkeypatch):
    class FakeCursor:
        def __init__(self) -> None:
            self.i = 0
            self.results = [
                [("public", "users", "BASE TABLE"), ("public", "orders", "BASE TABLE")],
                [("public", "users", "id", "uuid", "NO", None), ("public", "orders", "user_id", "uuid", "NO", None)],
                [("public", "users", "id")],
                [],
                [("public", "orders", "user_id", "public", "users", "id", "fk_orders_user", "CASCADE", "NO ACTION")],
                [("public", "orders", "idx_orders_user", "CREATE INDEX idx_orders_user ON public.orders (user_id)")],
            ]

        def execute(self, sql: str) -> None:
            self.i += 1

        def fetchall(self):
            return self.results[self.i - 1]

        def close(self) -> None:
            pass

    seen_connect: dict = {}

    class FakeConn:
        autocommit = False

        def cursor(self) -> FakeCursor:
            return FakeCursor()

        def close(self) -> None:
            pass

    fake_dbapi = types.ModuleType("pg8000.dbapi")

    def fake_connect(**kwargs):
        seen_connect.update(kwargs)
        return FakeConn()

    fake_dbapi.connect = fake_connect  # type: ignore[attr-defined]
    fake_pg8000 = types.ModuleType("pg8000")
    fake_pg8000.dbapi = fake_dbapi  # type: ignore[attr-defined]

    real_import = builtins.__import__

    def block_psycopg(name, *a, **k):
        if name == "psycopg":
            raise ImportError("no psycopg")
        return real_import(name, *a, **k)

    monkeypatch.setattr(builtins, "__import__", block_psycopg)
    monkeypatch.setitem(sys.modules, "pg8000", fake_pg8000)
    monkeypatch.setitem(sys.modules, "pg8000.dbapi", fake_dbapi)

    ext = introspect_postgres_schema("postgresql://u:pw@db.local:5432/shop")
    assert seen_connect["host"] == "db.local" and seen_connect["database"] == "shop"
    assert set(ext.tables) == {"public.users", "public.orders"}
    assert len(ext.foreign_keys) == 1 and ext.foreign_keys[0].on_delete == "CASCADE"


def test_graphify_pg_introspect_falls_back_to_pg8000_and_sanitizes_errors(monkeypatch):
    from nexgraph_engine.adapters.graphify.ingest import introspect_postgres

    executed: list[str] = []

    class FakeCursor:
        def __init__(self) -> None:
            self.step = 0

        def execute(self, sql: str) -> None:
            executed.append(sql.strip())
            self.step += 1

        def fetchall(self):
            if self.step == 2:
                return [("public", "users", "BASE TABLE"), ("public", "orders", "BASE TABLE")]
            if self.step == 3:
                return []
            if self.step == 4:
                return []
            if self.step == 5:
                return [("fk_u", "public", "orders", ["user_id"], "public", "users", ["id"])]
            return []

        def close(self) -> None:
            pass

    class FakeConn:
        def cursor(self) -> FakeCursor:
            return FakeCursor()

        def close(self) -> None:
            pass

    fake_dbapi = types.ModuleType("pg8000.dbapi")
    fake_dbapi.connect = lambda **kw: FakeConn()  # type: ignore[attr-defined]
    fake_pg8000 = types.ModuleType("pg8000")
    fake_pg8000.dbapi = fake_dbapi  # type: ignore[attr-defined]

    real_import = builtins.__import__
    monkeypatch.setattr(
        builtins,
        "__import__",
        lambda name, *a, **k: (_ for _ in ()).throw(ModuleNotFoundError("no psycopg")) if name == "psycopg" else real_import(name, *a, **k),
    )
    monkeypatch.setitem(sys.modules, "pg8000", fake_pg8000)
    monkeypatch.setitem(sys.modules, "pg8000.dbapi", fake_dbapi)

    res = introspect_postgres("postgresql://u:TOPSECRET@pg.internal/shop")
    assert any("READ ONLY DEFERRABLE" in q for q in executed)
    labels = {n["label"].replace('"', "") for n in res["nodes"]}
    assert {"public.users", "public.orders"} <= labels

    # Connection failure via pg8000 must raise sanitized ConnectionError with no password leak
    def boom(**kw):
        raise RuntimeError(f"failed auth for {kw.get('password')}")

    fake_dbapi.connect = boom  # type: ignore[attr-defined]
    with pytest.raises(ConnectionError) as exc:
        introspect_postgres("postgresql://u:TOPSECRET@pg.internal/shop")
    assert "TOPSECRET" not in str(exc.value)


# --- W1.2: analysis/impact/analyze.py accepts both legacy and standardized TESTED_BY loai_con -------
def test_impact_tests_for_supports_standardized_tested_by_subtypes(tmp_path: Path, index_project):
    root = tmp_path / "impact_std"
    root.mkdir()
    (root / "svc.py").write_text("class Svc:\n    def run(self):\n        return 1\n", encoding="utf-8")
    (root / "test_svc.py").write_text("from svc import Svc\n\ndef test_run():\n    assert Svc().run() == 1\n", encoding="utf-8")
    store, _, _ = index_project(root)
    # Rewrite legacy subtypes to standardized W1.2 subtypes
    store.conn.execute("UPDATE canh SET loai_con = 'tested_by.direct' WHERE loai_canh = 'TESTED_BY' AND loai_con = 'direct'")
    store.conn.execute("UPDATE canh SET loai_con = 'tested_by.import_fallback' WHERE loai_canh = 'TESTED_BY' AND loai_con = 'import'")
    store.conn.commit()
    run_id = store.conn.execute("SELECT id_nut FROM nut WHERE nhan = 'run' AND loai_nut = 'method'").fetchone()[0]
    found = impact_analyze.tests_for(store.conn, run_id)
    assert any(n.file == "test_svc.py" for n in found)
