"""Wave 2 W2.4 tests: Git Change Coupling (Zimmermann 2005), 5-pass Dead Code, and 0-100 Health Score."""
from __future__ import annotations

import subprocess

from nexgraph_engine.analysis.changes.coupling import analyze_git_coupling
from nexgraph_engine.analysis.report.dead_code import detect_dead_code
from nexgraph_engine.analysis.report.health import compute_health
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node


def _git(root, *args: str) -> None:
    subprocess.run(["git", *args], cwd=root, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def test_git_change_coupling_zimmermann_and_bulk_skip(tmp_path):
    # Non-git repo handled gracefully
    non_git = tmp_path / "plain"
    non_git.mkdir()
    res_plain = analyze_git_coupling(non_git)
    assert res_plain.available is False
    assert res_plain.pairs == []

    # Git repo with 4 coupled commits (a.py + b.py), 1 uncoupled commit (c.py), and 1 bulk commit (> 50 files)
    repo = tmp_path / "gitrepo"
    repo.mkdir()
    _git(repo, "init", "-q")
    _git(repo, "config", "user.email", "test@nexgraph.local")
    _git(repo, "config", "user.name", "Test")

    for i in range(4):
        (repo / "a.py").write_text(f"x = {i}\n", encoding="utf-8")
        (repo / "b.py").write_text(f"y = {i}\n", encoding="utf-8")
        _git(repo, "add", "a.py", "b.py")
        _git(repo, "commit", "-q", "-m", f"pair {i}")

    (repo / "c.py").write_text("z = 1\n", encoding="utf-8")
    _git(repo, "add", "c.py")
    _git(repo, "commit", "-q", "-m", "solo c")

    # Bulk commit touching 55 files must be skipped by > 50 file guard
    for i in range(55):
        (repo / f"bulk_{i}.py").write_text(f"v = {i}\n", encoding="utf-8")
    _git(repo, "add", ".")
    _git(repo, "commit", "-q", "-m", "bulk formatting")

    res = analyze_git_coupling(repo)
    assert res.available is True
    assert len(res.pairs) == 1
    p = res.pairs[0]
    assert (p.file_a, p.file_b) == ("a.py", "b.py")
    assert p.co_changes == 4
    assert p.coupling == 1.0


def test_dead_code_5_pass_filter_and_health_score(tmp_path):
    conn = open_graph_db(tmp_path / "graph.db")
    store = GraphStore(conn)
    store.init_project("health", False, project_id="00000000-0000-0000-0000-000000000028")
    run_id = store.begin_run(files_total=6)

    files = [
        ("src/core.py", False),
        ("src/cycle_a.py", False),
        ("src/cycle_b.py", False),
        ("src/orphan.py", False),
        ("src/__init__.py", False),
        ("tests/test_core.py", True),
    ]
    for idx, (rel, is_t) in enumerate(files):
        store.add_file(run_id, FileRec(rel, "python", 100, 1, f"{idx}" * 64, is_test=is_t))

    nodes = [
        Node(file_node_id(rel), NodeKind.FILE, rel.rsplit("/", 1)[-1], rel, file=rel, is_test=is_t)
        for rel, is_t in files
    ]
    # Base class, subclass, interface, impl class
    cls_base = node_id("src/core.py", "Base", NodeKind.CLASS)
    cls_sub = node_id("src/core.py", "Sub", NodeKind.CLASS)
    cls_iface = node_id("src/core.py", "Runner", NodeKind.CLASS)
    cls_impl = node_id("src/core.py", "JobImpl", NodeKind.CLASS)

    fn_main = node_id("src/core.py", "main", NodeKind.FUNCTION)
    fn_called = node_id("src/core.py", "helper", NodeKind.FUNCTION)
    fn_dead = node_id("src/core.py", "_unused_private", NodeKind.FUNCTION)
    fn_exported = node_id("src/__init__.py", "public_api", NodeKind.FUNCTION)
    fn_test = node_id("tests/test_core.py", "test_something", NodeKind.FUNCTION)
    m_base = node_id("src/core.py", "Base.process", NodeKind.METHOD)
    m_override = node_id("src/core.py", "Sub.process", NodeKind.METHOD)
    m_iface = node_id("src/core.py", "Runner.execute", NodeKind.METHOD)
    m_impl = node_id("src/core.py", "JobImpl.execute", NodeKind.METHOD)
    m_builtin = node_id("src/core.py", "Sub.toString", NodeKind.METHOD)

    nodes.extend([
        Node(cls_base, NodeKind.CLASS, "Base", "Base", file="src/core.py", line_start=1, line_end=10),
        Node(cls_sub, NodeKind.CLASS, "Sub", "Sub", file="src/core.py", line_start=11, line_end=25),
        Node(cls_iface, NodeKind.CLASS, "Runner", "Runner", file="src/core.py", line_start=26, line_end=35),
        Node(cls_impl, NodeKind.CLASS, "JobImpl", "JobImpl", file="src/core.py", line_start=36, line_end=45),
        Node(fn_main, NodeKind.FUNCTION, "main", "main", file="src/core.py", line_start=50, line_end=55),
        Node(fn_called, NodeKind.FUNCTION, "helper", "helper", file="src/core.py", line_start=56, line_end=60),
        Node(fn_dead, NodeKind.FUNCTION, "_unused_private", "_unused_private", file="src/core.py", line_start=61, line_end=65),
        Node(fn_exported, NodeKind.FUNCTION, "public_api", "public_api", file="src/__init__.py", line_start=1, line_end=5),
        Node(fn_test, NodeKind.FUNCTION, "test_something", "test_something", file="tests/test_core.py", line_start=1, line_end=5, is_test=True),
        Node(m_base, NodeKind.METHOD, "process", "Base.process", file="src/core.py", line_start=2, line_end=5),
        Node(m_override, NodeKind.METHOD, "process", "Sub.process", file="src/core.py", line_start=12, line_end=15),
        Node(m_iface, NodeKind.METHOD, "execute", "Runner.execute", file="src/core.py", line_start=27, line_end=30),
        Node(m_impl, NodeKind.METHOD, "execute", "JobImpl.execute", file="src/core.py", line_start=37, line_end=40),
        Node(m_builtin, NodeKind.METHOD, "toString", "Sub.toString", file="src/core.py", line_start=16, line_end=20),
    ])
    store.add_nodes(nodes)
    store.insert_edges([
        Edge(fn_main, fn_called, EdgeType.CALLS, line=51),
        Edge(fn_main, m_base, EdgeType.CALLS, line=52),
        Edge(fn_main, m_iface, EdgeType.CALLS, line=53),
        Edge(cls_base, m_base, EdgeType.DEFINES),
        Edge(cls_sub, m_override, EdgeType.DEFINES),
        Edge(cls_sub, m_builtin, EdgeType.DEFINES),
        Edge(cls_sub, cls_base, EdgeType.INHERITS, line=11),
        Edge(cls_iface, m_iface, EdgeType.DEFINES),
        Edge(cls_impl, m_impl, EdgeType.DEFINES),
        Edge(cls_impl, cls_iface, EdgeType.IMPLEMENTS, line=36),
        # Import cycle between cycle_a.py and cycle_b.py
        Edge(file_node_id("src/cycle_a.py"), file_node_id("src/cycle_b.py"), EdgeType.IMPORTS, line=1),
        Edge(file_node_id("src/cycle_b.py"), file_node_id("src/cycle_a.py"), EdgeType.IMPORTS, line=1),
        Edge(file_node_id("src/__init__.py"), file_node_id("src/core.py"), EdgeType.IMPORTS, line=1),
    ])
    store.set_run_state(run_id, "hoan_tat", files_done=len(files), files_total=len(files))
    store.commit()

    # 5-pass Dead Code: ONLY `_unused_private` survives all 5 passes!
    dead = detect_dead_code(store.conn)
    assert [it["label"] for it in dead["items"]] == ["_unused_private"]
    assert dead["total"] == 1
    assert dead["filtered_out"]["tests_and_entrypoints"] >= 2  # main + test_something
    assert dead["filtered_out"]["exported"] >= 1               # public_api in __init__.py
    assert dead["filtered_out"]["overrides"] >= 1              # Sub.process
    assert dead["filtered_out"]["implements_and_builtins"] >= 2  # JobImpl.execute + Sub.toString

    # Health Score 0-100 detects cycle, orphan module (`src/orphan.py`), and dead code with file:line
    health = compute_health(store.conn)
    assert 0 <= health["score"] <= 100
    assert health["grade"] in ("A", "B", "C", "D", "F")
    assert health["metrics"]["cycle_count"] == 1
    assert health["metrics"]["orphan_module_count"] == 1
    assert health["metrics"]["dead_code_count"] == 1
    kinds = {ap["kind"] for ap in health["anti_patterns"]}
    assert {"import_cycle", "orphan_module", "dead_code"} <= kinds
    assert all(ap.get("file") and ap.get("line") for ap in health["anti_patterns"])


def test_report_health_and_dead_code_routes(api, copy_fixture):
    root = copy_fixture("py_mini")
    proj = api.open(root)
    pid = proj["project_id"]
    assert api.index(pid)["state"] == "done"

    rh = api.get(f"/v1/projects/{pid}/report/health")
    assert rh.status_code == 200
    hbody = rh.json()
    assert 0 <= hbody["score"] <= 100
    assert set(hbody["breakdown"]) == {"cycles", "cohesion", "god_nodes", "orphan_modules", "dead_code"}

    rd = api.get(f"/v1/projects/{pid}/report/dead-code")
    assert rd.status_code == 200
    dbody = rd.json()
    assert "items" in dbody and "total" in dbody and "filtered_out" in dbody
