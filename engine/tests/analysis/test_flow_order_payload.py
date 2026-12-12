"""Wave 3 W3.4 tests: Ordered Execution Flow query payload (`call_order`, `control_label`, `repeat_count`, ordering)."""
from __future__ import annotations

from nexgraph_engine.analysis.flows.build import rebuild_flows
from nexgraph_engine.analysis.flows.query import flow_json, trace_from_json
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node


def test_flow_steps_expose_call_order_control_label_and_repeat_count(tmp_path):
    conn = open_graph_db(tmp_path / "graph.db")
    store = GraphStore(conn)
    store.init_project("flow_ord", False)
    run_id = store.begin_run(files_total=1)
    store.add_file(run_id, FileRec("svc.py", "python", 200, 1, "a" * 64))

    entry = node_id("svc.py", "main", NodeKind.FUNCTION)
    step_a = node_id("svc.py", "fetch_data", NodeKind.FUNCTION)
    step_b = node_id("svc.py", "retry_save", NodeKind.FUNCTION)
    store.add_nodes([
        Node(file_node_id("svc.py"), NodeKind.FILE, "svc.py", "svc.py", file="svc.py"),
        Node(entry, NodeKind.FUNCTION, "main", "main", file="svc.py", line_start=1, line_end=20),
        Node(step_a, NodeKind.FUNCTION, "fetch_data", "fetch_data", file="svc.py", line_start=21, line_end=25),
        Node(step_b, NodeKind.FUNCTION, "retry_save", "retry_save", file="svc.py", line_start=26, line_end=30),
    ])
    store.insert_edges([
        # step_b has call_order=0 (first in AST), step_a has call_order=1 (await), step_b called twice (repeat_count=2)
        Edge(entry, step_b, EdgeType.CALLS, line=5, call_order=0, control_label="await_loop"),
        Edge(entry, step_a, EdgeType.CALLS, line=8, call_order=1, control_label="await"),
        Edge(entry, step_b, EdgeType.CALLS, line=12, call_order=2, control_label="maybe"),
    ])
    store.set_run_state(run_id, "hoan_tat", files_done=1, files_total=1)
    store.commit()

    count = rebuild_flows(store, tmp_path)
    assert count == 1
    flow_id = conn.execute("SELECT ma_luong FROM luong LIMIT 1").fetchone()[0]

    for payload in (flow_json(store, flow_id), trace_from_json(store, entry, include_http=False)):
        steps = payload["steps"]
        assert [s["node"]["id"] for s in steps] == [entry, step_b, step_a]
        # Entry step defaults
        assert steps[0]["call_order"] is None
        assert steps[0]["control_label"] is None
        assert steps[0]["repeat_count"] == 1
        # step_b called twice (×2), first at call_order=0 with await_loop
        assert steps[1]["call_order"] == 0
        assert steps[1]["control_label"] == "await_loop"
        assert steps[1]["repeat_count"] == 2
        assert steps[1]["edge_type"] == "CALLS"
        assert steps[1]["confidence"] == "EXTRACTED"
        assert steps[1]["confidence_score"] == 1.0
        # step_a called once at call_order=1 with await
        assert steps[2]["call_order"] == 1
        assert steps[2]["control_label"] == "await"
        assert steps[2]["repeat_count"] == 1
    conn.close()
