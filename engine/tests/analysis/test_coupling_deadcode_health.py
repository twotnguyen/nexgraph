"""Wave 2 W2.4 tests: Git Change Coupling (Zimmermann 2005), 5-pass Dead Code, and 0-100 Health Score."""
from __future__ import annotations

import subprocess

from nexgraph_engine.analysis.changes.coupling import analyze_git_coupling
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.analysis.report.dead_code import detect_dead_code
from nexgraph_engine.analysis.report.health import (
    HEALTH_FORMULA_VERSION,
    compute_function_mccabe,
    compute_health,
    measure_project_mccabe,
)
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
    assert [it["label"] for it in dead["candidates"]] == ["_unused_private"]
    assert dead["total"] == 1
    assert dead["filtered_out"]["tests_and_entrypoints"] >= 2  # main + test_something
    assert dead["filtered_out"]["exported"] >= 1               # public_api in __init__.py
    assert dead["filtered_out"]["overrides"] >= 1              # Sub.process
    assert dead["filtered_out"]["implements_and_builtins"] >= 2  # JobImpl.execute + Sub.toString
    exempt_reasons = {it["label"]: it["exempt_reason"] for it in dead["exempted"]}
    assert exempt_reasons["main"] == "entrypoint"
    assert exempt_reasons["test_something"] == "test"
    assert exempt_reasons["public_api"] == "public_api"
    assert exempt_reasons["process"] == "override"
    assert exempt_reasons["execute"] == "interface"
    assert exempt_reasons["toString"] == "callback"
    assert dead["cloneClusters"] == []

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


def test_health_formula_version_deductions_policy_and_trend_excludes_cancelled(tmp_path):
    (tmp_path / ".gitignore").write_text("private/\n", encoding="utf-8")
    conn = open_graph_db(tmp_path / "graph.db")
    try:
        store = GraphStore(conn)
        store.init_project("health_a08", False, project_id="00000000-0000-0000-0000-000000000029")
        run_id = store.begin_run(files_total=4)
        for idx, rel in enumerate(("src/a.py", "src/b.py", "src/orphan.py", "private/secret.py")):
            store.add_file(run_id, FileRec(rel, "python", 80, 1, f"{idx}" * 64))
            store.add_nodes([Node(file_node_id(rel), NodeKind.FILE, rel.rsplit("/", 1)[-1], rel, file=rel)])
        store.insert_edges([
            Edge(file_node_id("src/a.py"), file_node_id("src/b.py"), EdgeType.IMPORTS, line=1),
            Edge(file_node_id("src/b.py"), file_node_id("src/a.py"), EdgeType.IMPORTS, line=1),
        ])
        store.set_run_state(run_id, "hoan_tat", files_done=4, files_total=4)
        # Thêm 1 lượt bị huỷ (`huy`) trong bảng lan_lap_chi_muc
        cancelled_run = store.begin_run(files_total=4)
        store.set_run_state(cancelled_run, "huy")
        store.commit()

        policy = SourcePolicy(tmp_path)
        history = [
            {"status": "hoan_tat", "score": 90, "breakdown": {"cycles": {"score": 95}, "cohesion": {"score": 80}, "god_nodes": {"score": 100}, "orphan_modules": {"score": 100}, "dead_code": {"score": 100}}},
            {"status": "huy", "score": 10, "breakdown": {"cycles": {"score": 10}}},
        ]
        res = compute_health(conn, source=policy, history=history)
        assert res["formula_version"] == HEALTH_FORMULA_VERSION
        assert round(100.0 - res["formula"]["total_penalty"]) == res["score"]
        assert "src/orphan.py" in res["breakdown"]["orphan_modules"]["files"]
        assert "private/secret.py" not in res["breakdown"]["orphan_modules"]["files"]
        assert res["trend"]["available"] is True
        assert res["trend"]["previous_score"] == 90
        assert res["trend"]["delta"] == res["score"] - 90
        assert res["trend"]["excluded_cancelled_runs"] >= 2

        no_hist = compute_health(conn)
        assert no_hist["trend"]["available"] is False
        assert no_hist["trend"]["delta"] is None
    finally:
        conn.close()


def test_mccabe_complexity_straight_vs_if_and_unsupported_returns_null(tmp_path):
    # Python: thẳng = 1, thêm đúng 1 if = 2 (nested def không cộng vào hàm ngoài)
    py_straight = b"def f(x):\n    return x + 1\n"
    py_one_if = b"def f(x):\n    if x > 0:\n        return x\n    return 0\n"
    py_nested = b"def outer(x):\n    def inner(y):\n        if y > 0:\n            return y\n        return 0\n    return inner(x)\n"
    assert compute_function_mccabe(py_straight, "python", "a.py")[0]["complexity"] == 1
    assert compute_function_mccabe(py_one_if, "python", "a.py")[0]["complexity"] == 2
    outer_fns = compute_function_mccabe(py_nested, "python", "a.py")
    assert [fn["name"] for fn in outer_fns] == ["outer", "inner"]
    assert outer_fns[0]["complexity"] == 1
    assert outer_fns[1]["complexity"] == 2

    # TypeScript & Go & Dart: thêm đúng 1 if tăng đúng 1 đơn vị
    ts_s = compute_function_mccabe(b"export function g(x: number) { return x; }\n", "typescript", "g.ts")
    ts_i = compute_function_mccabe(b"export function g(x: number) { if (x > 0) return x; return 0; }\n", "typescript", "g.ts")
    assert ts_s[0]["complexity"] == 1 and ts_i[0]["complexity"] == 2

    go_s = compute_function_mccabe(b"package p\nfunc h(x int) int { return x }\n", "go", "h.go")
    go_i = compute_function_mccabe(b"package p\nfunc h(x int) int { if x > 0 { return x }; return 0 }\n", "go", "h.go")
    assert go_s[0]["complexity"] == 1 and go_i[0]["complexity"] == 2

    dart_s = compute_function_mccabe(b"int d(int x) { return x; }\n", "dart", "d.dart")
    dart_i = compute_function_mccabe(b"int d(int x) { if (x > 0) return x; return 0; }\n", "dart", "d.dart")
    assert dart_s[0]["complexity"] == 1 and dart_i[0]["complexity"] == 2

    # Ngôn ngữ chưa hỗ trợ trả None (null), tuyệt đối không gán 0 hay điểm tối đa
    assert compute_function_mccabe(b"IDENTIFICATION DIVISION.\n", "cobol", "a.cbl") is None

    # Kiểm tra end-to-end trong SQLite với 1 file Python đo được và 1 file COBOL chưa hỗ trợ
    (tmp_path / "ok.py").write_bytes(py_one_if)
    (tmp_path / "legacy.cbl").write_text("       PROCEDURE DIVISION.\n", encoding="utf-8")
    conn = open_graph_db(tmp_path / "graph.db")
    try:
        store = GraphStore(conn)
        store.init_project("mccabe", False, project_id="00000000-0000-0000-0000-000000000030")
        run_id = store.begin_run(files_total=2)
        store.add_file(run_id, FileRec("ok.py", "python", 50, 1, "1" * 64))
        store.add_file(run_id, FileRec("legacy.cbl", "cobol", 30, 1, "2" * 64))
        store.add_nodes([
            Node(file_node_id("ok.py"), NodeKind.FILE, "ok.py", "ok.py", file="ok.py"),
            Node(node_id("ok.py", "f", NodeKind.FUNCTION), NodeKind.FUNCTION, "f", "f", file="ok.py", line_start=1, line_end=4),
            Node(file_node_id("legacy.cbl"), NodeKind.FILE, "legacy.cbl", "legacy.cbl", file="legacy.cbl"),
            Node(node_id("legacy.cbl", "PROC", NodeKind.FUNCTION), NodeKind.FUNCTION, "PROC", "PROC", file="legacy.cbl", line_start=1, line_end=1),
        ])
        store.set_run_state(run_id, "hoan_tat", files_done=2, files_total=2)
        store.commit()

        health = compute_health(conn, root=tmp_path)
        comp = health["complexity"]
        assert comp["measured_symbols"] == 1
        assert comp["unmeasured_symbols"] == 1
        assert comp["average"] == 2.0
        assert comp["max"] == 2
        assert comp["per_language"]["cobol"]["supported"] is False
        assert comp["per_language"]["cobol"]["average"] is None
        assert comp["per_language"]["cobol"]["max"] is None
        assert "cobol" in comp["unsupported_languages"]

        # Dự án chỉ có COBOL -> average và max phải là None (null), không phải 0 hay 100
        conn.execute("DELETE FROM tep WHERE duong_dan_tuong_doi = 'ok.py'")
        conn.commit()
        only_cbl = measure_project_mccabe(conn, root=tmp_path)
        assert only_cbl["average"] is None
        assert only_cbl["max"] is None
        assert only_cbl["measured_symbols"] == 0
        assert only_cbl["unmeasured_symbols"] == 1
    finally:
        conn.close()


def test_health_trend_logs_warning_and_marks_history_unavailable_on_sqlite_error(tmp_path, caplog):
    import logging
    import sqlite3
    from nexgraph_engine.analysis.report.health import compute_health_trend

    broken_conn = sqlite3.connect(tmp_path / "broken.db")
    try:
        with caplog.at_level(logging.WARNING):
            trend = compute_health_trend(85, {"cycles": {"score": 90}}, conn=broken_conn)
        assert trend["available"] is False
        assert trend["reason"] == "history_unavailable"
        assert any("lan_lap_chi_muc" in rec.message for rec in caplog.records)
    finally:
        broken_conn.close()

    no_conn_trend = compute_health_trend(85, {"cycles": {"score": 90}})
    assert no_conn_trend["available"] is False
    assert no_conn_trend["reason"] == "no_prior_completed_snapshot"


def _seed_star_graph(tmp_path):
    conn = open_graph_db(tmp_path / "star.db")
    store = GraphStore(conn)
    store.init_project("star", False, project_id="00000000-0000-0000-0000-000000000101")
    run_id = store.begin_run(files_total=5)
    files = ["src/S.py", "src/L1.py", "src/L2.py", "src/L3.py", "src/L4.py"]
    for idx, rel in enumerate(files):
        store.add_file(run_id, FileRec(rel, "python", 50, 1, f"{idx}" * 64))
    store.add_nodes([Node(file_node_id(rel), NodeKind.FILE, rel.rsplit("/", 1)[-1], rel, file=rel) for rel in files])
    store.insert_edges([
        Edge(file_node_id("src/S.py"), file_node_id(leaf), EdgeType.IMPORTS, line=1)
        for leaf in files[1:]
    ])
    store.set_run_state(run_id, "hoan_tat", files_done=5, files_total=5)
    store.commit()
    return conn


def _seed_directed_pqrtz(tmp_path, *, include_secret: bool = False):
    if include_secret:
        (tmp_path / ".gitignore").write_text("secret/\n", encoding="utf-8")
    conn = open_graph_db(tmp_path / "pqrtz.db")
    store = GraphStore(conn)
    store.init_project("pqrtz", False, project_id="00000000-0000-0000-0000-000000000102")
    files = ["p/P.py", "q/Q.py", "r/R.py", "t/T.py", "z/Z.py"]
    if include_secret:
        files.append("secret/hidden.py")
    run_id = store.begin_run(files_total=len(files))
    for idx, rel in enumerate(files):
        store.add_file(run_id, FileRec(rel, "python", 50, 1, f"{idx}" * 64))
    store.add_nodes([Node(file_node_id(rel), NodeKind.FILE, rel.rsplit("/", 1)[-1], rel, file=rel) for rel in files])
    edges = [
        Edge(file_node_id("p/P.py"), file_node_id("q/Q.py"), EdgeType.IMPORTS, line=1),
        Edge(file_node_id("q/Q.py"), file_node_id("r/R.py"), EdgeType.IMPORTS, line=1),
        Edge(file_node_id("q/Q.py"), file_node_id("t/T.py"), EdgeType.IMPORTS, line=2),
    ]
    if include_secret:
        edges.append(Edge(file_node_id("secret/hidden.py"), file_node_id("q/Q.py"), EdgeType.IMPORTS, line=1))
        edges.append(Edge(file_node_id("q/Q.py"), file_node_id("secret/hidden.py"), EdgeType.CALLS, line=3))
    store.insert_edges(edges)
    store.set_run_state(run_id, "hoan_tat", files_done=len(files), files_total=len(files))
    store.commit()
    return conn


def test_b07_star_undirected_metrics_and_hide_node(tmp_path):
    """[G022 B07] Hình sao tâm S và 4 lá: betweenness, articulation, bridges, k-core, onion, ẩn nút."""
    from nexgraph_engine.analysis.arch.metrics_m3 import compute_role_metrics, simulate_hide_node

    conn = _seed_star_graph(tmp_path)
    try:
        btw = compute_role_metrics(conn, metric="betweenness", scope="file")
        assert btw["meta"]["graph_direction"] == "undirected"
        assert btw["meta"]["approximated"] is False
        assert btw["meta"]["sample_count"] is None
        assert btw["nodes"][0]["node_id"] == "src/S.py"
        assert btw["nodes"][0]["betweenness"] > 0.0
        assert all(n["betweenness"] == 0.0 for n in btw["nodes"][1:])

        art = compute_role_metrics(conn, metric="articulation", scope="file")
        assert art["articulation_points"] == ["src/S.py"]

        br = compute_role_metrics(conn, metric="bridge", scope="file")
        assert len(br["bridges"]) == 4
        assert all(e["is_bridge"] is True for e in br["bridges"])

        kc = compute_role_metrics(conn, metric="k_core", scope="file")
        assert kc["max_k_core"] == 1
        assert all(n["k_core"] == 1 for n in kc["nodes"])

        onion = compute_role_metrics(conn, metric="onion", scope="file")
        assert onion["max_onion_layer"] == 2
        onion_by_id = {n["node_id"]: n["onion_layer"] for n in onion["nodes"]}
        assert onion_by_id["src/S.py"] == 2
        assert all(onion_by_id[f"src/L{i}.py"] == 1 for i in range(1, 5))

        sim = simulate_hide_node(conn, "src/S.py", scope="file")
        assert sim["components_before"] == 1
        assert sim["components_after"] == 4
        assert sim["broken_edges"] == 4
        assert sim["disconnected_node_ids"] == ["src/L1.py", "src/L2.py", "src/L3.py", "src/L4.py"]
    finally:
        conn.close()


def test_b07_directed_pagerank_hits_disparity_budget_and_policy(tmp_path):
    """[G022 B07] PageRank/HITS có hướng, không dùng vô hướng, ngân sách/hủy, disparity và SourcePolicy."""
    import threading
    import pytest
    from nexgraph_engine.analysis.arch.metrics_m3 import compute_role_metrics, simulate_hide_node
    from nexgraph_engine.core.errors import ApiError

    conn = _seed_directed_pqrtz(tmp_path, include_secret=True)
    try:
        policy = SourcePolicy(tmp_path)
        with pytest.raises(ValueError):
            compute_role_metrics(conn, metric="pagerank", scope="file", graph_direction="undirected", source=policy)
        with pytest.raises(ValueError):
            compute_role_metrics(conn, metric="hits_hub", scope="file", graph_direction="undirected", source=policy)

        pr = compute_role_metrics(conn, metric="pagerank", scope="file", source=policy)
        assert pr["meta"]["graph_direction"] == "directed"
        assert pr["meta"]["converged"] is True
        assert pr["meta"]["budget_exhausted"] is False
        assert pr["total_nodes"] == 5
        assert all("secret/hidden.py" not in n["node_id"] for n in pr["nodes"])

        hubs = compute_role_metrics(conn, metric="hits_hub", scope="file", source=policy)
        auths = compute_role_metrics(conn, metric="hits_authority", scope="file", source=policy)
        hub_by_id = {n["node_id"]: n["hits_hub"] for n in hubs["nodes"]}
        auth_by_id = {n["node_id"]: n["hits_authority"] for n in auths["nodes"]}
        assert hub_by_id["q/Q.py"] > hub_by_id["p/P.py"]
        assert auth_by_id["r/R.py"] > auth_by_id["q/Q.py"]
        assert auth_by_id["t/T.py"] > auth_by_id["q/Q.py"]

        # Hết ngân sách max_iter=1 phải báo converged=False, budget_exhausted=True
        exhausted = compute_role_metrics(conn, metric="pagerank", scope="file", max_iter=1, tol=1e-12, source=policy)
        assert exhausted["meta"]["converged"] is False
        assert exhausted["meta"]["budget_exhausted"] is True

        # Lấy mẫu xấp xỉ
        sampled = compute_role_metrics(conn, metric="betweenness", scope="file", sample_k=2, source=policy)
        assert sampled["meta"]["approximated"] is True
        assert sampled["meta"]["sample_count"] == 2

        # Hủy tính toán giữa chừng (sau khi vào vòng lặp, chưa cạn ngân sách):
        # phải trả cancelled=True và budget_exhausted=False
        mid_ev = threading.Event()

        class _CancelAfterFirst:
            def __init__(self, target):
                self._target = target
                self._calls = 0

            def is_set(self):
                self._calls += 1
                if self._calls >= 3:
                    self._target.set()
                return self._target.is_set()

        cancelled_mid_dir = compute_role_metrics(
            conn,
            metric="pagerank",
            scope="file",
            max_iter=100,
            cancel_event=_CancelAfterFirst(mid_ev),  # type: ignore[arg-type]
            snapshot_label="snap-mid-dir",
            source=policy,
        )
        assert cancelled_mid_dir["meta"]["cancelled"] is True
        assert cancelled_mid_dir["meta"]["budget_exhausted"] is False
        assert cancelled_mid_dir["meta"]["snapshot_label"] == "snap-mid-dir"
        assert cancelled_mid_dir["nodes"] == []

        # Hủy giữa chừng trên metric vô hướng (betweenness / k_core / onion / disparity)
        undir_ev = threading.Event()
        cancelled_mid_undir = compute_role_metrics(
            conn,
            metric="k_core",
            scope="file",
            cancel_event=_CancelAfterFirst(undir_ev),  # type: ignore[arg-type]
            snapshot_label="snap-mid-undir",
            source=policy,
        )
        assert cancelled_mid_undir["meta"]["cancelled"] is True
        assert cancelled_mid_undir["meta"]["budget_exhausted"] is False
        assert cancelled_mid_undir["meta"]["snapshot_label"] == "snap-mid-undir"
        assert cancelled_mid_undir["nodes"] == []

        # Hủy ngay trước khi chạy
        ev = threading.Event()
        ev.set()
        cancelled = compute_role_metrics(
            conn, metric="pagerank", scope="file", cancel_event=ev, snapshot_label="snap-prev", source=policy
        )
        assert cancelled["meta"]["cancelled"] is True
        assert cancelled["meta"]["budget_exhausted"] is False
        assert cancelled["meta"]["snapshot_label"] == "snap-prev"
        assert cancelled["nodes"] == []

        # Ẩn nút bị SourcePolicy chặn phải từ chối
        with pytest.raises(ApiError):
            simulate_hide_node(conn, "secret/hidden.py", scope="file", source=policy)
    finally:
        conn.close()

    # Kiểm tra disparity filter trên đồ thị có trọng số không đều
    d_conn = open_graph_db(tmp_path / "disp.db")
    try:
        st = GraphStore(d_conn)
        st.init_project("disp", False, project_id="00000000-0000-0000-0000-000000000103")
        files = ["hub.py", "heavy.py", "light1.py", "light2.py", "light3.py"]
        rid = st.begin_run(files_total=len(files))
        for idx, rel in enumerate(files):
            st.add_file(rid, FileRec(rel, "python", 50, 1, f"{idx}" * 64))
        st.add_nodes([Node(file_node_id(rel), NodeKind.FILE, rel, rel, file=rel) for rel in files])
        heavy_edges = [
            Edge(file_node_id("hub.py"), file_node_id("heavy.py"), EdgeType.CALLS, line=i)
            for i in range(1, 16)
        ]
        light_edges = [
            Edge(file_node_id("hub.py"), file_node_id(f"light{i}.py"), EdgeType.CALLS, line=1)
            for i in range(1, 4)
        ]
        st.insert_edges([*heavy_edges, *light_edges])
        st.set_run_state(rid, "hoan_tat", files_done=len(files), files_total=len(files))
        st.commit()

        disp = compute_role_metrics(d_conn, metric="disparity", scope="file", duplicate_edge_policy="sum_weight")
        by_pair = {(e["source"], e["target"]): e for e in disp["bridges"]}
        heavy_edge = by_pair.get(("heavy.py", "hub.py")) or by_pair[("hub.py", "heavy.py")]
        light_edge = by_pair.get(("hub.py", "light1.py")) or by_pair[("light1.py", "hub.py")]
        assert heavy_edge["disparity_retained"] is True
        assert heavy_edge["disparity_alpha"] < 0.05
        assert light_edge["disparity_retained"] is False
        assert light_edge["disparity_alpha"] > 0.05
        assert disp["disparity_retained_edges"] == 1
        assert disp["disparity_total_edges"] == 4
    finally:
        d_conn.close()


def test_instability_has_real_denominator(tmp_path):
    """[G022 B08] P->Q, Q->R, Q->T, Z cô lập: Q có Ca=1, Ce=2, I=2/3; Z có I=None; ô DSM đúng hướng & SDP."""
    import math
    from nexgraph_engine.analysis.arch.coupling_m3 import compute_coupling_report

    conn = _seed_directed_pqrtz(tmp_path, include_secret=True)
    try:
        policy = SourcePolicy(tmp_path)
        rep = compute_coupling_report(conn, scope="module", source=policy)
        assert rep["delta_convention"] == "from_minus_to"
        by_mod = {m["id"]: m for m in rep["modules"]}
        assert "secret" not in by_mod

        assert by_mod["q"]["ca"] == 1
        assert by_mod["q"]["ce"] == 2
        assert math.isclose(by_mod["q"]["instability"], 2.0 / 3.0)
        assert by_mod["p"]["ca"] == 0 and by_mod["p"]["ce"] == 1 and by_mod["p"]["instability"] == 1.0
        assert by_mod["r"]["ca"] == 1 and by_mod["r"]["ce"] == 0 and by_mod["r"]["instability"] == 0.0
        assert by_mod["z"]["ca"] == 0 and by_mod["z"]["ce"] == 0
        assert by_mod["z"]["instability"] is None  # Tuyệt đối không gán 0 cho nút cô lập

        cells = {(c["from"], c["to"]): c for c in rep["cells"]}
        assert ("q", "r") in cells
        assert cells[("q", "r")]["edge_count"] == 1
        assert ("r", "q") not in cells  # Ô ngược không tự điền
        assert math.isclose(cells[("p", "q")]["instability_delta"], 1.0 - (2.0 / 3.0))
        assert rep["sdp_violations"] == []

        # Thêm u1->r, u2->r, p->x và phụ thuộc ngược chiều ổn định r -> p (I(r)=0.25 < I(p)=2/3)
        st = GraphStore(conn)
        extra_files = ["u1/U1.py", "u2/U2.py", "x/X.py"]
        rid2 = st.begin_run(files_total=len(extra_files))
        for idx, rel in enumerate(extra_files, start=10):
            st.add_file(rid2, FileRec(rel, "python", 50, 1, f"{idx:02d}" * 32))
        st.add_nodes([Node(file_node_id(rel), NodeKind.FILE, rel.rsplit("/", 1)[-1], rel, file=rel) for rel in extra_files])
        st.insert_edges([
            Edge(file_node_id("u1/U1.py"), file_node_id("r/R.py"), EdgeType.IMPORTS, line=1),
            Edge(file_node_id("u2/U2.py"), file_node_id("r/R.py"), EdgeType.IMPORTS, line=1),
            Edge(file_node_id("p/P.py"), file_node_id("x/X.py"), EdgeType.IMPORTS, line=2),
            Edge(file_node_id("r/R.py"), file_node_id("p/P.py"), EdgeType.IMPORTS, line=2),
        ])
        st.set_run_state(rid2, "hoan_tat", files_done=len(extra_files), files_total=len(extra_files))
        st.commit()
        rep_viol = compute_coupling_report(conn, scope="module", source=policy)
        assert len(rep_viol["sdp_violations"]) == 1
        v = rep_viol["sdp_violations"][0]
        assert (v["from"], v["to"]) == ("r", "p")
        assert v["sdp_violation"] is True
        assert math.isclose(v["instability_delta"], 0.25 - (2.0 / 3.0))
    finally:
        conn.close()


def test_dead_code_surfaces_unresolved_ref_query_error_and_unreadable_file_warnings(tmp_path, caplog):
    """[Wave1 Silent #6] detect_dead_code ghi nhận warning & logger.warning khi truy vấn SQLite hoặc đọc tệp lỗi."""
    import logging

    (tmp_path / "src").mkdir(parents=True)
    (tmp_path / "src" / "alive.py").write_text("def _dead_one():\n    return 1\n", encoding="utf-8")

    conn = open_graph_db(tmp_path / "dc_warn.db")
    try:
        store = GraphStore(conn)
        store.init_project("dc-warn", False, project_id="00000000-0000-0000-0000-000000000103")
        rid = store.begin_run(files_total=2)
        store.add_file(rid, FileRec("src/alive.py", "python", 40, 2, "a" * 64))
        store.add_file(rid, FileRec("src/deleted.py", "python", 40, 2, "b" * 64))
        store.add_nodes([
            Node(file_node_id("src/alive.py"), NodeKind.FILE, "alive.py", "src/alive.py", file="src/alive.py"),
            Node(node_id("src/alive.py", "_dead_one", NodeKind.FUNCTION), NodeKind.FUNCTION, "_dead_one", "_dead_one", file="src/alive.py", line_start=1, line_end=2),
            Node(file_node_id("src/deleted.py"), NodeKind.FILE, "deleted.py", "src/deleted.py", file="src/deleted.py"),
            Node(node_id("src/deleted.py", "_dead_two", NodeKind.FUNCTION), NodeKind.FUNCTION, "_dead_two", "_dead_two", file="src/deleted.py", line_start=1, line_end=2),
        ])
        store.set_run_state(rid, "hoan_tat", files_done=2, files_total=2)
        store.commit()

        # Xóa bảng tham_chieu_chua_phan_giai để kích hoạt sqlite3.Error ở nhánh truy vấn tham chiếu chưa phân giải
        conn.execute("DROP TABLE tham_chieu_chua_phan_giai")
        conn.commit()

        with caplog.at_level(logging.WARNING):
            dead = detect_dead_code(conn, root=tmp_path, include_clones=False)

        assert [it["label"] for it in dead["items"]] == ["_dead_one", "_dead_two"]
        assert dead["total"] == 2
        assert any(w["code"] == "unresolved_refs_query_failed" for w in dead["warnings"])
        assert any(w["code"] == "file_read_error" and w["file"] == "src/deleted.py" for w in dead["scan_warnings"])
        assert any(s["file"] == "src/deleted.py" and s["reason"] == "file_not_found" for s in dead["skipped_files"])
        assert any("tham_chieu_chua_phan_giai" in rec.message for rec in caplog.records)
        assert any("src/deleted.py" in rec.message for rec in caplog.records)
    finally:
        conn.close()
