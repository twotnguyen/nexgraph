"""Kiểm thử hồi quy Phase 2 Wave 2 (E4b): taint, report/health/dead_code/clones, doc_drift, impact, policy."""
from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

from nexgraph_engine.analysis.changes.model import ChangeSet, FileChange
from nexgraph_engine.analysis.impact.analyze import (
    _search_spec_test_files,
    analyze,
    assess_test_coverage,
    propagate,
    tests_for as find_tests_for,
)
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.analysis.report.build import audit_json, report_json, report_markdown
from nexgraph_engine.analysis.report.clones import compare_ast_snippets
from nexgraph_engine.analysis.report.dead_code import detect_dead_code
from nexgraph_engine.analysis.report.health import compute_health
from nexgraph_engine.analysis.taint import trace_taint
from nexgraph_engine.analysis.verify.doc_drift import analyze_doc_drift, parse_config_key_paths
from nexgraph_engine.analysis.verify.taint_delta import _norm_rel as taint_delta_norm_rel
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind
from nexgraph_engine.core.subprocesses import safe_git_env
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node


def _make_taint_project(tmp_path: Path, files: dict[str, str]):
    root = tmp_path / "taint_proj"
    root.mkdir(parents=True, exist_ok=True)
    for rel, text in files.items():
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")
    conn = open_graph_db(tmp_path / "taint.db")
    store = GraphStore(conn)
    store.init_project("e4b-taint", False, project_id="00000000-0000-0000-0000-00000000e4b1")
    rid = store.begin_run(files_total=len(files))
    for i, rel in enumerate(files):
        lang = "python" if rel.endswith(".py") else "typescript"
        store.add_file(rid, FileRec(rel, lang, len(files[rel]), 1, f"{i + 1:064x}"))
    store.add_nodes([
        Node(file_node_id(rel), NodeKind.FILE, Path(rel).name, rel, file=rel)
        for rel in files
    ])
    store.set_run_state(rid, "hoan_tat", files_done=len(files), files_total=len(files))
    store.commit()
    return conn, store, root


def _git_commit(repo: Path, msg: str) -> str:
    env = safe_git_env()
    if not (repo / ".git").exists():
        subprocess.run(["git", "init"], cwd=repo, env=env, check=True, capture_output=True)
        subprocess.run(["git", "config", "user.email", "test@nexgraph.local"], cwd=repo, env=env, check=True, capture_output=True)
        subprocess.run(["git", "config", "user.name", "NexGraph Test"], cwd=repo, env=env, check=True, capture_output=True)
    subprocess.run(["git", "add", "-A"], cwd=repo, env=env, check=True, capture_output=True)
    subprocess.run(["git", "commit", "-m", msg], cwd=repo, env=env, check=True, capture_output=True)
    return subprocess.run(
        ["git", "rev-parse", "HEAD"], cwd=repo, env=env, check=True, capture_output=True, text=True,
    ).stdout.strip()


# -------------------------------------------------------------------------------------------------
# 1. Taint: EXT-P0-01 (template literals & f-strings) + EXT-P0-02 (receiver taint propagation)
# -------------------------------------------------------------------------------------------------


def test_taint_js_template_literals_and_python_fstrings(tmp_path: Path):
    ts_tpl = (
        "function queryUser() {\n"
        "  const uid = getInput();\n"
        "  const sql = `SELECT * FROM users WHERE id = ${uid}`;\n"
        "  execSql(sql);\n"
        "}\n"
    )
    ts_static_tpl = (
        "function safeQuery() {\n"
        "  const uid = getInput();\n"
        "  const sql = `SELECT 1`;\n"
        "  execSql(sql);\n"
        "}\n"
    )
    py_fstr = (
        "def query_user():\n"
        "    uid = get_input()\n"
        "    sql = f'SELECT * FROM users WHERE id = {uid}'\n"
        "    exec_sql(sql)\n"
    )
    conn, store, root = _make_taint_project(
        tmp_path,
        {"tpl.ts": ts_tpl, "static.ts": ts_static_tpl, "fstr.py": py_fstr},
    )
    try:
        r_ts = trace_taint(store, root, sources=["getInput"], sinks=["execSql"], files=["tpl.ts"])
        assert r_ts["verdict"] == "FOUND"
        assert r_ts["paths"][0]["sink_line"] == 4

        r_static = trace_taint(store, root, sources=["getInput"], sinks=["execSql"], files=["static.ts"])
        assert r_static["verdict"] == "NO_FLOW"

        r_py = trace_taint(store, root, sources=["get_input"], sinks=["exec_sql"], files=["fstr.py"])
        assert r_py["verdict"] == "FOUND"
        assert r_py["paths"][0]["sink_line"] == 4
    finally:
        conn.close()


def test_taint_receiver_propagation_chained_and_out_of_model_gap(tmp_path: Path):
    ts_chain = (
        "function handle() {\n"
        "  const raw = getInput();\n"
        "  const norm = raw.trim().toLowerCase().replace('a', 'b').slice(0, 16);\n"
        "  display(norm);\n"
        "}\n"
    )
    py_chain = (
        "def handle():\n"
        "    raw = get_input()\n"
        "    norm = raw.strip().lower().replace('a', 'b')\n"
        "    display(norm)\n"
    )
    ts_unknown = (
        "function handleUnknown() {\n"
        "  const raw = getInput();\n"
        "  const out = raw.customUntrackedTransform();\n"
        "  display(out);\n"
        "}\n"
    )
    ts_san_method = (
        "function handleSan() {\n"
        "  const raw = getInput();\n"
        "  const safe = raw.escapeHtml();\n"
        "  display(safe);\n"
        "}\n"
    )
    conn, store, root = _make_taint_project(
        tmp_path,
        {
            "chain.ts": ts_chain,
            "chain.py": py_chain,
            "unknown.ts": ts_unknown,
            "san.ts": ts_san_method,
        },
    )
    try:
        r_ts = trace_taint(store, root, sources=["getInput"], sinks=["display"], files=["chain.ts"])
        assert r_ts["verdict"] == "FOUND"
        assert r_ts["paths"][0]["sink_line"] == 4

        r_py = trace_taint(store, root, sources=["get_input"], sinks=["display"], files=["chain.py"])
        assert r_py["verdict"] == "FOUND"
        assert r_py["paths"][0]["sink_line"] == 4

        r_unk = trace_taint(store, root, sources=["getInput"], sinks=["display"], files=["unknown.ts"])
        assert r_unk["verdict"] != "NO_FLOW"
        assert any(g["kind"] == "out_of_model_call" for g in r_unk["gaps"])

        r_san = trace_taint(
            store, root, sources=["getInput"], sinks=["display"], sanitizers=["escapeHtml"], files=["san.ts"],
        )
        assert r_san["verdict"] == "NO_FLOW"
        assert r_san["gaps"] == []
    finally:
        conn.close()


# -------------------------------------------------------------------------------------------------
# 2. Report / Health / Dead Code / Build / Clones
# -------------------------------------------------------------------------------------------------


def test_health_empty_db_mjs_virtual_path_source_policy_and_root_forwarding(tmp_path: Path):
    # 2a. Empty DB must NOT score 94 (A)
    empty_conn = open_graph_db(tmp_path / "empty.db")
    try:
        empty_store = GraphStore(empty_conn)
        empty_store.init_project("empty", False, project_id="00000000-0000-0000-0000-00000000e4b2")
        empty_store.commit()
        h_empty = compute_health(empty_conn)
        assert h_empty["score"] == 0
        assert h_empty["grade"] == "F"
        assert round(100.0 - h_empty["formula"]["total_penalty"]) == h_empty["score"]
    finally:
        empty_conn.close()

    # 2b. Populated DB with .gitignore secret/, virtual nguon://, .mjs entrypoint, and disk callback
    proj = tmp_path / "health_proj"
    (proj / "src").mkdir(parents=True)
    (proj / "secret").mkdir(parents=True)
    (proj / ".gitignore").write_text("secret/\n", encoding="utf-8")
    (proj / "src" / "app.py").write_text(
        "def register(cb):\n    return cb\n\ndef disk_hook():\n    return 1\n\nregister(disk_hook)\n",
        encoding="utf-8",
    )
    (proj / "src" / "index.mjs").write_text("export const ok = 1;\n", encoding="utf-8")
    (proj / "src" / "types.d.ts").write_text("export declare function ghost(): void;\n", encoding="utf-8")
    (proj / "src" / "orphan.py").write_text("x = 1\n", encoding="utf-8")
    (proj / "secret" / "hidden.py").write_text("def hidden_dead():\n    return 0\n", encoding="utf-8")
    (proj / "secret" / "cyc_a.py").write_text("import cyc_b\n", encoding="utf-8")
    (proj / "secret" / "cyc_b.py").write_text("import cyc_a\n", encoding="utf-8")

    conn = open_graph_db(tmp_path / "health.db")
    try:
        store = GraphStore(conn)
        store.init_project("h", False, project_id="00000000-0000-0000-0000-00000000e4b3")
        rid = store.begin_run(files_total=8)
        file_specs = [
            ("src/app.py", "python"),
            ("src/index.mjs", "javascript"),
            ("src/types.d.ts", "typescript"),
            ("src/orphan.py", "python"),
            ("secret/hidden.py", "python"),
            ("secret/cyc_a.py", "python"),
            ("secret/cyc_b.py", "python"),
            ("nguon://config_keys", "config"),
        ]
        for idx, (rel, lang) in enumerate(file_specs):
            store.add_file(rid, FileRec(rel, lang, 50, 1, f"{idx + 1:064x}"))
            store.add_nodes([Node(file_node_id(rel), NodeKind.FILE, Path(rel).name, rel, file=rel)])
        fn_hook = node_id("src/app.py", "disk_hook", NodeKind.FUNCTION)
        fn_hidden = node_id("secret/hidden.py", "hidden_dead", NodeKind.FUNCTION)
        store.add_nodes([
            Node(fn_hook, NodeKind.FUNCTION, "disk_hook", "disk_hook", file="src/app.py", line_start=4, line_end=5),
            Node(fn_hidden, NodeKind.FUNCTION, "hidden_dead", "hidden_dead", file="secret/hidden.py", line_start=1, line_end=2),
        ])
        store.insert_edges([
            Edge(file_node_id("secret/cyc_a.py"), file_node_id("secret/cyc_b.py"), EdgeType.IMPORTS, line=1),
            Edge(file_node_id("secret/cyc_b.py"), file_node_id("secret/cyc_a.py"), EdgeType.IMPORTS, line=1),
        ])
        store.set_run_state(rid, "hoan_tat", files_done=len(file_specs), files_total=len(file_specs))
        store.commit()

        policy = SourcePolicy(proj)
        h = compute_health(conn, root=proj, source=policy)
        # Virtual file excluded from total_files & orphans; .mjs & .d.ts excluded from orphans
        assert h["metrics"]["total_files"] == 7
        assert "nguon://config_keys" not in h["breakdown"]["orphan_modules"]["files"]
        assert "src/index.mjs" not in h["breakdown"]["orphan_modules"]["files"]
        assert "src/types.d.ts" not in h["breakdown"]["orphan_modules"]["files"]
        # root forwarded into dead_code -> disk_hook is exempted; source forwarded -> hidden_dead excluded
        assert h["metrics"]["dead_code_count"] == 0
        # SourcePolicy enforced on ALL anti_patterns (no secret/ leakage!)
        assert all(not str(ap.get("file") or "").startswith("secret/") for ap in h["anti_patterns"])
        assert "secret/" not in json.dumps(h["anti_patterns"])
    finally:
        conn.close()


def test_health_god_nodes_scales_for_large_repos(tmp_path: Path):
    conn = open_graph_db(tmp_path / "scale.db")
    try:
        store = GraphStore(conn)
        store.init_project("scale", False, project_id="00000000-0000-0000-0000-00000000e4b4")
        rid = store.begin_run(files_total=2)
        store.add_file(rid, FileRec("a.py", "python", 100, 1, "1" * 64))
        store.add_file(rid, FileRec("b.py", "python", 100, 1, "2" * 64))
        nodes = [
            Node(file_node_id("a.py"), NodeKind.FILE, "a.py", "a.py", file="a.py"),
            Node(file_node_id("b.py"), NodeKind.FILE, "b.py", "b.py", file="b.py"),
        ]
        # 1,600 symbols (so adaptive threshold > 20) with 25 moderate hubs of degree 22
        for i in range(1600):
            nodes.append(Node(node_id("a.py", f"f{i}", NodeKind.FUNCTION), NodeKind.FUNCTION, f"f{i}", f"f{i}", file="a.py", line_start=i + 1, line_end=i + 1))
        store.add_nodes(nodes)
        edges = []
        for h in range(25):
            hub = node_id("a.py", f"f{h}", NodeKind.FUNCTION)
            for c in range(22):
                caller = node_id("a.py", f"f{100 + h * 25 + c}", NodeKind.FUNCTION)
                edges.append(Edge(caller, hub, EdgeType.CALLS, line=1))
        store.insert_edges(edges)
        store.set_run_state(rid, "hoan_tat", files_done=2, files_total=2)
        store.commit()

        res = compute_health(conn)
        # Previously 25 * 4.0 = 100 penalty -> score 0/100; with scaled threshold/penalty it must stay healthy.
        assert res["breakdown"]["god_nodes"]["score"] >= 80
    finally:
        conn.close()


def test_dead_code_self_def_fix_virtual_guard_and_framework_exemptions(tmp_path: Path):
    proj = tmp_path / "dc_proj"
    files = {
        "app/models.py": (
            "class Settings:\n"
            "    @field_validator('name', mode='before')\n"
            "    def check_name(cls, v):\n"
            "        return v\n"
            "    @model_serializer\n"
            "    def dump_me(self):\n"
            "        return {}\n"
            "    def settings_customise_sources(cls):\n"
            "        return ()\n"
        ),
        "alembic/versions/001_init.py": (
            "def upgrade():\n    pass\n\ndef downgrade():\n    pass\n"
        ),
        "pkg/__init__.py": (
            "__all__ = [\n"
            "    'exported_multi_a',\n"
            "    'exported_multi_b',\n"
            "]\n"
            "def exported_multi_a():\n    return 1\n"
        ),
        "pkg/cli.py": (
            "def _cmd_eval():\n    return 1\n\n"
            "def _truly_dead_private():\n    return 2\n\n"
            "parser.set_defaults(func=_cmd_eval)\n"
        ),
        "web/app/api/users/route.ts": (
            "export async function GET() { return null; }\n"
            "export async function POST() { return null; }\n"
        ),
        "web/app/layout.tsx": (
            "export default function RootLayout() { return null; }\n"
            "export function generateStaticParams() { return []; }\n"
        ),
        "web/widget.ts": (
            "class Box {\n"
            "  #computeSecret() { return 42; }\n"
            "  run() { return this.#computeSecret(); }\n"
            "  private deadClassMethod() { return 0; }\n"
            "}\n"
            "const deadArrow = (x: number) => x + 1;\n"
            "function onlyUsedByUnitSpec() { return 9; }\n"
        ),
        "web/types.d.ts": "declare function ambientDecl(): void;\n",
        "rust/lib_item.rs": (
            "impl Display for Foo {\n"
            "  fn fmt(&self, f: &mut Formatter) -> Result { Ok(()) }\n"
            "  fn dead_rust_helper(&self) -> i32 { 1 }\n"
            "}\n"
        ),
        "tests/test_widget.ts": "onlyUsedByUnitSpec();\n",
        "README.md": "Mention deadArrow() and deadClassMethod() in docs\n",
    }
    for rel, text in files.items():
        p = proj / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")

    conn = open_graph_db(tmp_path / "dc.db")
    try:
        store = GraphStore(conn)
        store.init_project("dc", False, project_id="00000000-0000-0000-0000-00000000e4b5")
        rid = store.begin_run(files_total=len(files) + 1)
        for idx, rel in enumerate(files):
            lang = "python" if rel.endswith(".py") else ("rust" if rel.endswith(".rs") else ("markdown" if rel.endswith(".md") else "typescript"))
            store.add_file(rid, FileRec(rel, lang, len(files[rel]), 1, f"{idx + 1:064x}", is_test=rel.startswith("tests/")))
            store.add_nodes([Node(file_node_id(rel), NodeKind.FILE, Path(rel).name, rel, file=rel, is_test=rel.startswith("tests/"))])
        # Virtual config_keys file — must NEVER raise WinError 123 or warnings
        store.add_file(rid, FileRec("nguon://config_keys", "config", 10, 1, "f" * 64))
        store.add_nodes([Node(file_node_id("nguon://config_keys"), NodeKind.FILE, "config_keys", "nguon://config_keys", file="nguon://config_keys")])

        store.add_nodes([
            # Deliberately stripped decorators in chu_ky (like spans.py) — dead_code must check disk lines above ls!
            Node(node_id("app/models.py", "Settings.check_name", NodeKind.METHOD), NodeKind.METHOD, "check_name", "Settings.check_name", file="app/models.py", line_start=3, line_end=4, signature="def check_name(cls, v):"),
            Node(node_id("app/models.py", "Settings.dump_me", NodeKind.METHOD), NodeKind.METHOD, "dump_me", "Settings.dump_me", file="app/models.py", line_start=6, line_end=7, signature="def dump_me(self):"),
            Node(node_id("app/models.py", "Settings.settings_customise_sources", NodeKind.METHOD), NodeKind.METHOD, "settings_customise_sources", "Settings.settings_customise_sources", file="app/models.py", line_start=8, line_end=9),
            Node(node_id("alembic/versions/001_init.py", "downgrade", NodeKind.FUNCTION), NodeKind.FUNCTION, "downgrade", "downgrade", file="alembic/versions/001_init.py", line_start=4, line_end=5),
            Node(node_id("pkg/__init__.py", "exported_multi_a", NodeKind.FUNCTION), NodeKind.FUNCTION, "exported_multi_a", "exported_multi_a", file="pkg/__init__.py", line_start=5, line_end=6),
            Node(node_id("pkg/cli.py", "_cmd_eval", NodeKind.FUNCTION), NodeKind.FUNCTION, "_cmd_eval", "_cmd_eval", file="pkg/cli.py", line_start=1, line_end=2),
            Node(node_id("pkg/cli.py", "_truly_dead_private", NodeKind.FUNCTION), NodeKind.FUNCTION, "_truly_dead_private", "_truly_dead_private", file="pkg/cli.py", line_start=4, line_end=5),
            Node(node_id("web/app/api/users/route.ts", "GET", NodeKind.FUNCTION), NodeKind.FUNCTION, "GET", "GET", file="web/app/api/users/route.ts", line_start=1, line_end=1),
            Node(node_id("web/app/api/users/route.ts", "POST", NodeKind.FUNCTION), NodeKind.FUNCTION, "POST", "POST", file="web/app/api/users/route.ts", line_start=2, line_end=2),
            Node(node_id("web/app/layout.tsx", "RootLayout", NodeKind.FUNCTION), NodeKind.FUNCTION, "RootLayout", "RootLayout", file="web/app/layout.tsx", line_start=1, line_end=1),
            Node(node_id("web/app/layout.tsx", "generateStaticParams", NodeKind.FUNCTION), NodeKind.FUNCTION, "generateStaticParams", "generateStaticParams", file="web/app/layout.tsx", line_start=2, line_end=2),
            Node(node_id("web/widget.ts", "Box.#computeSecret", NodeKind.METHOD), NodeKind.METHOD, "#computeSecret", "Box.#computeSecret", file="web/widget.ts", line_start=2, line_end=2),
            Node(node_id("web/widget.ts", "Box.deadClassMethod", NodeKind.METHOD), NodeKind.METHOD, "deadClassMethod", "Box.deadClassMethod", file="web/widget.ts", line_start=4, line_end=4),
            Node(node_id("web/widget.ts", "deadArrow", NodeKind.FUNCTION), NodeKind.FUNCTION, "deadArrow", "deadArrow", file="web/widget.ts", line_start=6, line_end=6),
            Node(node_id("web/widget.ts", "onlyUsedByUnitSpec", NodeKind.FUNCTION), NodeKind.FUNCTION, "onlyUsedByUnitSpec", "onlyUsedByUnitSpec", file="web/widget.ts", line_start=7, line_end=7),
            Node(node_id("web/widget.ts", "<module_exports>", NodeKind.FUNCTION), NodeKind.FUNCTION, "<module_exports>", "<module_exports>", file="web/widget.ts", line_start=1, line_end=1),
            Node(node_id("web/types.d.ts", "ambientDecl", NodeKind.FUNCTION), NodeKind.FUNCTION, "ambientDecl", "ambientDecl", file="web/types.d.ts", line_start=1, line_end=1),
            Node(node_id("rust/lib_item.rs", "fmt", NodeKind.METHOD), NodeKind.METHOD, "fmt", "Foo.fmt", file="rust/lib_item.rs", line_start=2, line_end=2),
            Node(node_id("rust/lib_item.rs", "dead_rust_helper", NodeKind.METHOD), NodeKind.METHOD, "dead_rust_helper", "Foo.dead_rust_helper", file="rust/lib_item.rs", line_start=3, line_end=3),
        ])
        store.set_run_state(rid, "hoan_tat", files_done=len(files) + 1, files_total=len(files) + 1)
        store.commit()

        res = detect_dead_code(conn, root=proj, include_clones=False)
        assert res["warnings"] == []
        assert res["skipped_files"] == []
        dead_labels = {it["label"] for it in res["items"]}
        # Truly dead symbols MUST NOT self-exempt (EXT-P0-05)
        assert {"_truly_dead_private", "deadClassMethod", "deadArrow", "onlyUsedByUnitSpec", "dead_rust_helper"} == dead_labels
    finally:
        conn.close()


def test_report_build_god_nodes_community_source_policy_and_empty_db(tmp_path: Path):
    # Empty DB report_markdown must not claim corpus is large enough
    empty_conn = open_graph_db(tmp_path / "empty_rep.db")
    try:
        empty_store = GraphStore(empty_conn)
        empty_store.init_project("empty-rep", False, project_id="00000000-0000-0000-0000-00000000e4b6")
        empty_store.commit()
        md_en = report_markdown(empty_store, "empty-rep", lang="en")
        assert "large enough" not in md_en.lower()
        assert "0 nodes" in md_en
        rj_empty = report_json(empty_store, tmp_path, lang="en")
        assert rj_empty["benchmark"] is None
        assert rj_empty["warnings"] == []
    finally:
        empty_conn.close()

    # Populated DB: community populated on god_nodes + SourcePolicy hides secret/ in cycles, gaps, audit
    proj = tmp_path / "rep_proj"
    (proj / "src").mkdir(parents=True)
    (proj / "secret").mkdir(parents=True)
    (proj / ".gitignore").write_text("secret/\n", encoding="utf-8")
    for rel in ("src/a.py", "src/b.py", "secret/s1.py", "secret/s2.py"):
        (proj / rel).write_text("x = 1\n", encoding="utf-8")

    conn = open_graph_db(tmp_path / "rep.db")
    try:
        store = GraphStore(conn)
        store.init_project("rep", False, project_id="00000000-0000-0000-0000-00000000e4b7")
        rid = store.begin_run(files_total=4)
        for idx, rel in enumerate(("src/a.py", "src/b.py", "secret/s1.py", "secret/s2.py")):
            store.add_file(rid, FileRec(rel, "python", 20, 1, f"{idx + 1:064x}"))
            store.add_nodes([Node(file_node_id(rel), NodeKind.FILE, Path(rel).name, rel, file=rel)])
        conn.execute("INSERT INTO khoi_kien_truc(ma_khoi, ten, do_gan_ket) VALUES (1, 'Cụm quanh core', 0.9)")
        f_a = node_id("src/a.py", "core_fn", NodeKind.FUNCTION)
        f_b = node_id("src/b.py", "caller_fn", NodeKind.FUNCTION)
        f_s = node_id("secret/s1.py", "secret_orphan", NodeKind.FUNCTION)
        store.add_nodes([
            Node(f_a, NodeKind.FUNCTION, "core_fn", "core_fn", file="src/a.py", line_start=1, line_end=2),
            Node(f_b, NodeKind.FUNCTION, "caller_fn", "caller_fn", file="src/b.py", line_start=1, line_end=2),
            Node(f_s, NodeKind.FUNCTION, "secret_orphan", "secret_orphan", file="secret/s1.py", line_start=1, line_end=2),
        ])
        conn.execute("UPDATE nut SET ma_khoi = 1 WHERE id_nut IN (?, ?)", (f_a, f_b))
        store.insert_edges([
            Edge(f_b, f_a, EdgeType.CALLS, line=1),
            Edge(file_node_id("secret/s1.py"), file_node_id("secret/s2.py"), EdgeType.IMPORTS, line=1),
            Edge(file_node_id("secret/s2.py"), file_node_id("secret/s1.py"), EdgeType.IMPORTS, line=1),
            Edge(f_s, f_a, EdgeType.CALLS, confidence=Confidence.AMBIGUOUS, confidence_score=0.2, line=1),
        ])
        s1_pk = conn.execute("SELECT ma_tep FROM tep WHERE duong_dan_tuong_doi = 'secret/s1.py'").fetchone()[0]
        conn.execute("INSERT INTO loi_phan_tich(ma_tep, loai, chi_tiet) VALUES (?, 'parse_partial', 'secret err')", (s1_pk,))
        store.set_run_state(rid, "hoan_tat", files_done=4, files_total=4)
        store.commit()

        policy = SourcePolicy(proj)
        rj = report_json(store, proj, source=policy, lang="en")
        assert rj["god_nodes"]
        top = rj["god_nodes"][0]
        assert top["community"] == "com:1"
        assert top["community_label"] is not None
        assert top["node"]["community"] == 1
        assert rj["cycles"]["total"] == 0
        assert all(n["file"] != "secret/s1.py" for n in rj["gaps"]["isolated"]["nodes"])
        assert rj["gaps"]["ambiguous_edges"]["total"] == 0

        aud = audit_json(store, source=policy)
        assert aud["parse_errors"]["total"] == 0
        assert all(f["file"] != "secret/s1.py" for f in aud["parse_errors"]["files"])
    finally:
        conn.close()


def test_clones_dart_bodies_and_property_method_names():
    # Dart: same signature, completely different bodies -> MUST NOT be exact clone
    dart_a = "int compute(int x) {\n  return x + 1;\n}\n"
    dart_b = "int compute(int x) {\n  if (x > 10) {\n    return x * 2;\n  }\n  return -x;\n}\n"
    res_diff = compare_ast_snippets(dart_a, dart_b, "dart")
    assert res_diff["comparable"] is True
    assert res_diff["exact"] is False
    assert res_diff["similarity"] < 0.9

    # Dart: renamed param, identical body -> exact clone
    dart_c = "int calc(int val) {\n  return val + 1;\n}\n"
    res_same = compare_ast_snippets(dart_a, dart_c, "dart")
    assert res_same["comparable"] is True
    assert res_same["exact"] is True
    assert res_same["similarity"] == 1.0

    # Python & TS: property/method names (repo.create vs repo.delete) MUST NOT alpha-rename identically
    py_create = "def save_item(repo, item):\n    return repo.create(item)\n"
    py_delete = "def remove_item(repo, item):\n    return repo.delete(item)\n"
    py_cmp = compare_ast_snippets(py_create, py_delete, "python")
    assert py_cmp["comparable"] is True
    assert py_cmp["exact"] is False

    ts_create = "function saveItem(repo: any, item: any) { return repo.create(item); }\n"
    ts_delete = "function removeItem(repo: any, item: any) { return repo.delete(item); }\n"
    ts_cmp = compare_ast_snippets(ts_create, ts_delete, "typescript")
    assert ts_cmp["comparable"] is True
    assert ts_cmp["exact"] is False


# -------------------------------------------------------------------------------------------------
# 3. doc_drift.py & taint_delta.py
# -------------------------------------------------------------------------------------------------


def test_doc_drift_clean_head_over_300_files_svg_dirs_helm_jsonc_anchors_routes(tmp_path: Path):
    repo = tmp_path / "big_doc_repo"
    (repo / "src").mkdir(parents=True)
    (repo / "assets").mkdir(parents=True)
    (repo / "docs").mkdir(parents=True)
    (repo / "charts" / "app" / "templates").mkdir(parents=True)
    (repo / "tests" / "fixtures").mkdir(parents=True)

    # 315 code files (> old 300 cap) + 10 UI .svg icons
    for i in range(315):
        (repo / "src" / f"mod_{i:03d}.py").write_text(f"def fn_{i:03d}():\n    return {i}\n", encoding="utf-8")
    for i in range(10):
        (repo / "assets" / f"icon_{i}.svg").write_text("<svg xmlns='http://www.w3.org/2000/svg'><circle r='5'/></svg>\n", encoding="utf-8")

    (repo / "src" / "api.py").write_text(
        "@app.get('/v1/repos/{repository_id}')\n"
        "def get_repo(repository_id):\n"
        "    return repository_id\n",
        encoding="utf-8",
    )
    (repo / "docs" / "guide.md").write_text("# Guide\n", encoding="utf-8")
    (repo / "charts" / "app" / "templates" / "secret.yaml").write_text(
        "apiVersion: v1\nkind: Secret\ndata:\n  token: {{ .Values.token | b64enc }}\n",
        encoding="utf-8",
    )
    (repo / "deploy.yaml").write_text("kind: ConfigMap\nname: a\n---\nkind: Service\nname: b\n", encoding="utf-8")
    (repo / "settings.json").write_text("// jsonc comment\n{\n  \"mode\": \"fast\",\n}\n", encoding="utf-8")
    (repo / "bundle.min.js").write_text("function a(){return 1}\n", encoding="utf-8")
    (repo / "tests" / "fixtures" / "invalid.yaml").write_text("broken: [unclosed\n", encoding="utf-8")
    (repo / "README.md").write_text(
        "# Main\n"
        "## Setup\n"
        "First setup.\n"
        "## Setup\n"
        "Second setup.\n"
        "- [Docs dir](docs/)\n"
        "- [Guide doc](docs/guide.md)\n"
        "- [Second setup](#setup-1)\n"
        "- Endpoint `GET /v1/repos/{id}`\n"
        "```mermaid\n"
        "flowchart LR\n"
        "  User --> LLM --> VectorDB\n"
        "```\n",
        encoding="utf-8",
    )
    _git_commit(repo, "clean head")

    # Index with include_docs=False (co_tai_lieu=0, only code files in tep)
    conn = open_graph_db(tmp_path / "doc_big.db")
    store = GraphStore(conn)
    try:
        store.init_project("big", True, project_id="00000000-0000-0000-0000-00000000e4b8")
        rid = store.begin_run(files_total=316)
        for i in range(315):
            rel = f"src/mod_{i:03d}.py"
            store.add_file(rid, FileRec(rel, "python", 30, 1, f"{i + 1:064x}"))
            store.add_nodes([Node(file_node_id(rel), NodeKind.FILE, f"mod_{i:03d}.py", rel, file=rel)])
        store.add_file(rid, FileRec("src/api.py", "python", 80, 1, "a" * 64))
        store.add_nodes([Node(file_node_id("src/api.py"), NodeKind.FILE, "api.py", "src/api.py", file="src/api.py")])
        store.set_run_state(rid, "hoan_tat", files_done=316, files_total=316)
        store.commit()

        drift = analyze_doc_drift(store, repo)
        assert drift["comparable"] is True
        assert drift["parse_errors"] == []
        assert drift["summary"]["missing_target"] == 0
        assert drift["summary"]["unindexed"] == 0
        assert drift["summary"]["conflict"] == 0
        assert drift["items"] == []
    finally:
        conn.close()

    # Verify parse_config_key_paths directly on multi-doc YAML, Helm, and JSONC
    assert parse_config_key_paths("k8s.yaml", "a: 1\n---\nb: 2\n") == {"a": "number", "b": "number"}
    assert parse_config_key_paths("charts/x/templates/secret.yaml", "k: {{ .Values.x }}\n") == {}
    assert parse_config_key_paths("app.json", "// comment\n{\"k\": 1,}\n") == {"k": "number"}


def test_taint_delta_norm_rel_preserves_dotfiles_and_rejects_parent():
    assert taint_delta_norm_rel(".env") == ".env"
    assert taint_delta_norm_rel("./.env") == ".env"
    assert taint_delta_norm_rel("./src/app.py") == "src/app.py"
    with pytest.raises(ValueError):
        taint_delta_norm_rel("../secret.py")


# -------------------------------------------------------------------------------------------------
# 4. Impact: MAX_FAN_IN prod priority, COMPOSES/NAVIGATES_TO, HANDLES SQL, include_http, barrel, SourcePolicy
# -------------------------------------------------------------------------------------------------


def test_impact_prod_callers_not_starved_by_1000_test_callers(tmp_path: Path):
    conn = open_graph_db(tmp_path / "fanin.db")
    try:
        store = GraphStore(conn)
        store.init_project("fanin", False, project_id="00000000-0000-0000-0000-00000000e4b9")
        rid = store.begin_run(files_total=2)
        store.add_file(rid, FileRec("src/hub.py", "python", 10, 1, "1" * 64))
        store.add_file(rid, FileRec("tests/test_hub.py", "python", 10, 1, "2" * 64, is_test=True))
        hub_id = node_id("src/hub.py", "extract", NodeKind.FUNCTION)
        nodes = [
            Node(file_node_id("src/hub.py"), NodeKind.FILE, "hub.py", "src/hub.py", file="src/hub.py"),
            Node(file_node_id("tests/test_hub.py"), NodeKind.FILE, "test_hub.py", "tests/test_hub.py", file="tests/test_hub.py", is_test=True),
            Node(hub_id, NodeKind.FUNCTION, "extract", "extract", file="src/hub.py", line_start=1, line_end=5),
        ]
        # 1,050 test callers inserted BEFORE 5 production callers
        edges: list[Edge] = []
        for i in range(1050):
            tid = node_id("tests/test_hub.py", f"test_call_{i}", NodeKind.TEST)
            nodes.append(Node(tid, NodeKind.TEST, f"test_call_{i}", f"test_call_{i}", file="tests/test_hub.py", line_start=i + 1, line_end=i + 1, is_test=True))
            edges.append(Edge(tid, hub_id, EdgeType.CALLS, line=i + 1))
        for i in range(5):
            pid = node_id("src/hub.py", f"prod_caller_{i}", NodeKind.FUNCTION)
            nodes.append(Node(pid, NodeKind.FUNCTION, f"prod_caller_{i}", f"prod_caller_{i}", file="src/hub.py", line_start=20 + i, line_end=20 + i))
            edges.append(Edge(pid, hub_id, EdgeType.CALLS, line=20 + i))
        store.add_nodes(nodes)
        store.insert_edges(edges)
        store.set_run_state(rid, "hoan_tat", files_done=2, files_total=2)
        store.commit()

        rep = analyze(conn, ChangeSet("git_head", None, [FileChange("src/hub.py", "M", None, [(2, 2)])]))
        impacted_labels = {i.node.label for i in rep.impacted}
        assert {f"prod_caller_{i}" for i in range(5)} <= impacted_labels
    finally:
        conn.close()


def test_impact_composes_navigates_to_and_reverse_handles_http_test_gaps(tmp_path: Path):
    conn = open_graph_db(tmp_path / "ui_http.db")
    try:
        store = GraphStore(conn)
        store.init_project("ui_http", False, project_id="00000000-0000-0000-0000-00000000e4ba")
        rid = store.begin_run(files_total=5)
        for idx, (rel, lang, is_t) in enumerate([
            ("web/Button.tsx", "tsx", False),
            ("web/Home.tsx", "tsx", False),
            ("web/Nav.tsx", "tsx", False),
            ("api/orders.py", "python", False),
            ("web/ordersClient.ts", "typescript", False),
            ("tests/test_client.ts", "typescript", True),
        ]):
            store.add_file(rid, FileRec(rel, lang, 20, 1, f"{idx + 1:064x}", is_test=is_t))
            store.add_nodes([Node(file_node_id(rel), NodeKind.FILE, Path(rel).name, rel, file=rel, is_test=is_t)])

        btn = node_id("web/Button.tsx", "Button", NodeKind.WIDGET)
        home = node_id("web/Home.tsx", "HomeScreen", NodeKind.SCREEN)
        nav = node_id("web/Nav.tsx", "NavMenu", NodeKind.WIDGET)
        handler = node_id("api/orders.py", "list_orders", NodeKind.FUNCTION)
        route = node_id("api/orders.py", "GET /orders", NodeKind.ROUTE)
        client = node_id("web/ordersClient.ts", "fetchOrders", NodeKind.FUNCTION)
        t_client = node_id("tests/test_client.ts", "testFetchOrders", NodeKind.TEST)

        store.add_nodes([
            Node(btn, NodeKind.WIDGET, "Button", "Button", file="web/Button.tsx", line_start=1, line_end=5),
            Node(home, NodeKind.SCREEN, "HomeScreen", "HomeScreen", file="web/Home.tsx", line_start=1, line_end=5),
            Node(nav, NodeKind.WIDGET, "NavMenu", "NavMenu", file="web/Nav.tsx", line_start=1, line_end=5),
            Node(handler, NodeKind.FUNCTION, "list_orders", "list_orders", file="api/orders.py", line_start=1, line_end=5),
            Node(route, NodeKind.ROUTE, "GET /orders", "GET /orders", file="api/orders.py", line_start=1, line_end=1),
            Node(client, NodeKind.FUNCTION, "fetchOrders", "fetchOrders", file="web/ordersClient.ts", line_start=1, line_end=5),
            Node(t_client, NodeKind.TEST, "testFetchOrders", "testFetchOrders", file="tests/test_client.ts", line_start=1, line_end=5, is_test=True),
        ])
        store.insert_edges([
            Edge(home, btn, EdgeType.COMPOSES, line=2),
            Edge(nav, home, EdgeType.NAVIGATES_TO, line=3),
            Edge(handler, route, EdgeType.HANDLES, line=1),
            Edge(client, route, EdgeType.HTTP_CALLS, line=2),
            Edge(client, t_client, EdgeType.TESTED_BY, subtype="direct", line=2),
        ])
        store.set_run_state(rid, "hoan_tat", files_done=6, files_total=6)
        store.commit()

        # COMPOSES + NAVIGATES_TO propagate impact upward from Button -> HomeScreen -> NavMenu
        prop_ui, _ = propagate(conn, [btn])
        ui_labels = {i.node.label for i in prop_ui}
        assert {"HomeScreen", "NavMenu"} <= ui_labels

        # Reverse HANDLES + HTTP_CALLS finds test_client for handler & aligns test_gaps with include_http
        found_tests = find_tests_for(conn, handler, include_http=True)
        assert [t.label for t in found_tests] == ["testFetchOrders"]

        rep_http = analyze(conn, ChangeSet("git_head", None, [FileChange("api/orders.py", "M", None, [(2, 2)])]), include_http=True)
        assert rep_http.test_gaps == []
        assert any(t.label == "testFetchOrders" for t in rep_http.tests)

        rep_no_http = analyze(conn, ChangeSet("git_head", None, [FileChange("api/orders.py", "M", None, [(2, 2)])]), include_http=False)
        assert [g.label for g in rep_no_http.test_gaps] == ["list_orders"]
    finally:
        conn.close()


def test_impact_non_code_tests_barrel_index_and_source_policy(tmp_path: Path):
    proj = tmp_path / "imp_proj"
    (proj / "src").mkdir(parents=True)
    (proj / "secret").mkdir(parents=True)
    (proj / "tests").mkdir(parents=True)
    (proj / ".gitignore").write_text("secret/\n", encoding="utf-8")
    (proj / "src" / "index.ts").write_text("export const x = 1;\n", encoding="utf-8")
    (proj / "secret" / "vault.py").write_text("def vault_fn():\n    return 1\n", encoding="utf-8")
    (proj / "tests" / "README.md").write_text("# Test docs\n", encoding="utf-8")
    (proj / "tests" / ".gitignore").write_text("*.tmp\n", encoding="utf-8")
    (proj / "tests" / "styles.spec.ts").write_text("const css = 'z-index: 10';\n", encoding="utf-8")

    conn = open_graph_db(tmp_path / "imp.db")
    try:
        store = GraphStore(conn)
        store.init_project("imp", False, project_id="00000000-0000-0000-0000-00000000e4bb")
        rid = store.begin_run(files_total=3)
        store.add_file(rid, FileRec("src/index.ts", "typescript", 20, 1, "1" * 64))
        store.add_file(rid, FileRec("secret/vault.py", "python", 20, 1, "2" * 64))
        store.add_file(rid, FileRec("tests/styles.spec.ts", "typescript", 30, 1, "3" * 64, is_test=True))
        idx_node = Node(file_node_id("src/index.ts"), NodeKind.FILE, "index.ts", "src/index.ts", file="src/index.ts")
        vault_fn = Node(node_id("secret/vault.py", "vault_fn", NodeKind.FUNCTION), NodeKind.FUNCTION, "vault_fn", "vault_fn", file="secret/vault.py", line_start=1, line_end=2)
        pub_fn = Node(node_id("src/index.ts", "pubFn", NodeKind.FUNCTION), NodeKind.FUNCTION, "pubFn", "pubFn", file="src/index.ts", line_start=1, line_end=1)
        store.add_nodes([
            idx_node,
            Node(file_node_id("secret/vault.py"), NodeKind.FILE, "vault.py", "secret/vault.py", file="secret/vault.py"),
            Node(file_node_id("tests/styles.spec.ts"), NodeKind.FILE, "styles.spec.ts", "tests/styles.spec.ts", file="tests/styles.spec.ts", is_test=True),
            vault_fn,
            pub_fn,
        ])
        store.insert_edges([Edge(vault_fn.id, pub_fn.id, EdgeType.CALLS, line=1)])
        store.set_run_state(rid, "hoan_tat", files_done=3, files_total=3)
        store.commit()

        # Non-code files in tests/ (README.md, .gitignore) MUST NOT trigger insufficient_test_index
        cov = assess_test_coverage(conn, root=proj)
        assert cov["unindexed_test_files"] == []
        assert cov["status"] != "insufficient_test_index"

        # Barrel file `index.ts` MUST NOT match CSS `'z-index'`
        hits = _search_spec_test_files(store, proj, idx_node, source=None)
        assert hits == []

        # SourcePolicy filters secret/vault.py out of analyze() & propagate()
        policy = SourcePolicy(proj)
        prop_filtered, _ = propagate(conn, [pub_fn.id], source=policy)
        assert all(i.node.file != "secret/vault.py" for i in prop_filtered)

        rep = analyze(
            conn,
            ChangeSet("git_head", None, [FileChange("src/index.ts", "M"), FileChange("secret/vault.py", "M")]),
            root=proj,
            source=policy,
        )
        assert all(n.file != "secret/vault.py" for n in rep.changed_nodes)
        assert all(i.node.file != "secret/vault.py" for i in rep.impacted)
        assert all(g.file != "secret/vault.py" for g in rep.test_gaps)
    finally:
        conn.close()


# -------------------------------------------------------------------------------------------------
# 5. policy.py (sec-contracts P1-1): .opencode, .ssh, .aws & sensitive directories
# -------------------------------------------------------------------------------------------------


def test_policy_blocks_opencode_ssh_aws_and_sensitive_directories(tmp_path: Path):
    for rel in (
        ".opencode/opencode.json",
        ".ssh/id_ed25519",
        ".aws/credentials",
        ".gnupg/secring.gpg",
        "secrets/prod.yaml",
        "credentials/token.json",
        "src/app.py",
    ):
        p = tmp_path / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("x\n", encoding="utf-8")

    policy = SourcePolicy(tmp_path)
    for blocked_dir in (".opencode", ".ssh", ".aws", ".gnupg", "secrets", "credentials"):
        assert not policy.allows(blocked_dir, directory=True), blocked_dir
        assert not policy.allows(blocked_dir), blocked_dir
        with pytest.raises(ApiError) as exc:
            policy.resolve(blocked_dir)
        assert exc.value.code == "protected_source"

    for blocked_file in (".opencode/opencode.json", ".ssh/id_ed25519", ".aws/credentials", ".gnupg/secring.gpg"):
        assert not policy.allows(blocked_file), blocked_file

    assert policy.allows("src", directory=True)
    assert policy.allows("src/app.py")
