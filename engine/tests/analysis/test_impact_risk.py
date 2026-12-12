"""Wave 2 W2.3 & W2.6 tests: Clean-room 4-tier RiskSummary + HTTP cross-layer impact & flow tracing."""
from __future__ import annotations

from nexgraph_engine.analysis.changes.model import ChangeSet, FileChange
from nexgraph_engine.analysis.flows.build import rebuild_flows
from nexgraph_engine.analysis.flows.query import trace_from_json
from nexgraph_engine.analysis.impact import analyze as impact_mod
from nexgraph_engine.analysis.impact.risk import summarize_risk
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node


def _setup_http_graph(tmp_path) -> GraphStore:
    conn = open_graph_db(tmp_path / "graph.db")
    store = GraphStore(conn)
    store.init_project("fullstack", False, project_id="00000000-0000-0000-0000-000000000026")
    run_id = store.begin_run(files_total=3)
    for idx, (rel, lang) in enumerate([
        ("web/orders_page.ts", "typescript"),
        ("api/orders_controller.ts", "typescript"),
        ("api/orders_service.ts", "typescript"),
    ]):
        store.add_file(run_id, FileRec(rel, lang, 120, 1, f"{idx}" * 64))

    fe_caller = node_id("web/orders_page.ts", "loadOrders", NodeKind.FUNCTION)
    route_node = node_id("api/orders_controller.ts", "__route__GET__/api/orders/{}", NodeKind.ROUTE)
    be_handler = node_id("api/orders_controller.ts", "findOrder", NodeKind.METHOD)
    be_service = node_id("api/orders_service.ts", "queryOrder", NodeKind.METHOD)

    store.add_nodes([
        Node(file_node_id("web/orders_page.ts"), NodeKind.FILE, "orders_page.ts", "web/orders_page.ts", file="web/orders_page.ts"),
        Node(file_node_id("api/orders_controller.ts"), NodeKind.FILE, "orders_controller.ts", "api/orders_controller.ts", file="api/orders_controller.ts"),
        Node(file_node_id("api/orders_service.ts"), NodeKind.FILE, "orders_service.ts", "api/orders_service.ts", file="api/orders_service.ts"),
        Node(fe_caller, NodeKind.FUNCTION, "loadOrders", "loadOrders", file="web/orders_page.ts", line_start=1, line_end=10),
        Node(route_node, NodeKind.ROUTE, "GET /api/orders/{}", "__route__GET__/api/orders/{}", file="api/orders_controller.ts", line_start=4, line_end=4),
        Node(be_handler, NodeKind.METHOD, "findOrder", "OrdersController.findOrder", file="api/orders_controller.ts", line_start=5, line_end=15),
        Node(be_service, NodeKind.METHOD, "queryOrder", "OrdersService.queryOrder", file="api/orders_service.ts", line_start=1, line_end=10),
    ])
    store.insert_edges([
        Edge(fe_caller, route_node, EdgeType.HTTP_CALLS, line=5),
        Edge(be_handler, route_node, EdgeType.HANDLES, line=5),
        Edge(be_handler, be_service, EdgeType.CALLS, line=8),
    ])
    store.set_run_state(run_id, "hoan_tat", files_done=3, files_total=3)
    store.commit()
    return store


def test_http_cross_layer_impact_and_flows(tmp_path):
    store = _setup_http_graph(tmp_path)
    fe_caller = node_id("web/orders_page.ts", "loadOrders", NodeKind.FUNCTION)
    route_node = node_id("api/orders_controller.ts", "__route__GET__/api/orders/{}", NodeKind.ROUTE)
    be_handler = node_id("api/orders_controller.ts", "findOrder", NodeKind.METHOD)
    be_service = node_id("api/orders_service.ts", "queryOrder", NodeKind.METHOD)

    # 1. Impact propagation when backend service changes reaches frontend caller within 2 hops when include_http=True
    cs = ChangeSet("last_index", None, [FileChange("api/orders_service.ts", "M")])
    rep_http = impact_mod.analyze(store.conn, cs, include_http=True)
    impacted_ids = {i.node.id for i in rep_http.impacted}
    assert be_handler in impacted_ids
    assert fe_caller in impacted_ids

    # When include_http=False, frontend caller is NOT impacted (strict backward-compatible mode)
    rep_no_http = impact_mod.analyze(store.conn, cs, include_http=False)
    impacted_no_http = {i.node.id for i in rep_no_http.impacted}
    assert be_handler in impacted_no_http
    assert fe_caller not in impacted_no_http

    # 2. Execution flow traces caller -> route -> handler -> service when include_http=True
    count = rebuild_flows(store, tmp_path, include_http=True)
    assert count >= 1
    traced = trace_from_json(store, fe_caller, include_http=True)
    step_ids = [s["node"]["id"] for s in traced["steps"]]
    assert step_ids == [fe_caller, route_node, be_handler, be_service]

    traced_off = trace_from_json(store, fe_caller, include_http=False)
    assert [s["node"]["id"] for s in traced_off["steps"]] == [fe_caller]


def test_risk_summary_four_tiers_and_unused_axes(tmp_path):
    store = _setup_http_graph(tmp_path)
    # No flows built yet, no tests in DB, no git -> explicit unused_axes
    empty_rep = impact_mod.ImpactReport()
    low = summarize_risk(store.conn, empty_rep, has_git=False)
    assert low.level == "LOW"
    assert low.unused_axes == ["no_flows", "no_tests", "no_git"]

    # Build flows so `no_flows` disappears
    rebuild_flows(store, tmp_path, include_http=True)
    cs = ChangeSet("last_index", None, [FileChange("api/orders_service.ts", "M")])
    rep = impact_mod.analyze(store.conn, cs, include_http=True)
    med = summarize_risk(store.conn, rep, has_git=True)
    assert med.level == "MEDIUM"
    assert med.flows >= 1
    assert med.modules == 2  # web/orders_page.ts + api/*
    assert "no_flows" not in med.unused_axes
    assert "no_tests" in med.unused_axes
    assert "no_git" not in med.unused_axes

    # Synthetic high & critical blast radii
    high_nodes = [
        Node(f"m{i % 2}/f.py::fn{i}#function", NodeKind.FUNCTION, f"fn{i}", f"fn{i}", file=f"m{i % 2}/f.py", line_start=1, line_end=2)
        for i in range(15)
    ]
    high_rep = impact_mod.ImpactReport(
        changed_nodes=high_nodes[:2],
        impacted=[impact_mod.Impacted(n, 0.8, 1) for n in high_nodes[2:15]],
    )
    assert summarize_risk(store.conn, high_rep, has_git=True).level == "HIGH"

    crit_nodes = [
        Node(f"m{i}/f.py::fn{i}#function", NodeKind.FUNCTION, f"fn{i}", f"fn{i}", file=f"m{i}/f.py", line_start=1, line_end=2)
        for i in range(35)
    ]
    crit_rep = impact_mod.ImpactReport(
        changed_nodes=crit_nodes[:2],
        impacted=[impact_mod.Impacted(n, 0.8, 1) for n in crit_nodes[2:34]],
    )
    assert summarize_risk(store.conn, crit_rep, has_git=True).level == "CRITICAL"


def test_changes_api_emits_risk_coupling_and_delta(api, copy_fixture):
    root = copy_fixture("py_mini")
    proj = api.open(root)
    pid = proj["project_id"]
    assert api.index(pid)["state"] == "done"

    r = api.get(f"/v1/projects/{pid}/changes", params={"refresh": "false"})
    assert r.status_code == 200
    body = r.json()
    assert "risk_summary" in body
    assert body["risk_summary"]["level"] in ("LOW", "MEDIUM", "HIGH", "CRITICAL")
    assert isinstance(body["git_coupling"], list)
    assert "structural_delta" in body
