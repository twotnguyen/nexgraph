"""Wave 2 Pillar 1 tests: SQLite read-only multigraph & integrity diagnostics."""
from __future__ import annotations

import time

from nexgraph_engine.analysis.diagnostics.multigraph import SCHEMA_VERSION, diagnose_store
from nexgraph_engine.analysis.report.build import audit_json
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Hyperedge, Node, UnresolvedRef


def test_diagnose_store_exact_metrics_and_top_examples(tmp_path):
    conn = open_graph_db(tmp_path / "graph.db")
    store = GraphStore(conn)
    store.init_project("diag", False, project_id="00000000-0000-0000-0000-000000000002")
    run_id = store.begin_run(files_total=2)
    store.add_file(run_id, FileRec("a.py", "python", 100, 1, "a" * 64))
    store.add_file(run_id, FileRec("b.py", "python", 100, 1, "b" * 64))

    fa = file_node_id("a.py")
    fb = file_node_id("b.py")
    na = node_id("a.py", "alpha", NodeKind.FUNCTION)
    nb = node_id("b.py", "beta", NodeKind.FUNCTION)
    ghost = node_id("a.py", "ghost", NodeKind.CONCEPT)

    store.add_nodes([
        Node(fa, NodeKind.FILE, "a.py", "a.py", file="a.py"),
        Node(fb, NodeKind.FILE, "b.py", "b.py", file="b.py"),
        Node(na, NodeKind.FUNCTION, "alpha", "alpha", file="a.py", line_start=1, line_end=20),
        Node(nb, NodeKind.FUNCTION, "beta", "beta", file="b.py", line_start=1, line_end=20),
        Node(
            ghost,
            NodeKind.CONCEPT,
            "ghost",
            "ghost",
            file="a.py",
            origin=Origin.LLM,
            doc="Chưa kiểm chứng: model nêu symbol này nhưng không có trong mã nguồn.",
        ),
    ])
    store.insert_edges([
        # 3 parallel edges na -> nb (2 CALLS at lines 3, 5 + 1 REFERENCES at line 7)
        Edge(na, nb, EdgeType.CALLS, line=3),
        Edge(na, nb, EdgeType.CALLS, line=5),
        Edge(na, nb, EdgeType.REFERENCES, line=7),
        # Reverse edge nb -> na (directed distinct pair, undirected collapses with na -> nb!)
        Edge(nb, na, EdgeType.CALLS, line=4),
        # Self loop na -> na
        Edge(na, na, EdgeType.CALLS, line=9),
    ])
    store.add_unresolved([UnresolvedRef(na, "missing_fn", EdgeType.CALLS, 12, 0)])
    conn.execute("UPDATE tham_chieu_chua_phan_giai SET trang_thai = 'that_bai'")
    store.add_file_error("b.py", "parse_partial", "syntax warning")
    store.upsert_hyperedges([
        Hyperedge(
            id="he1",
            label="Pair",
            relation="co_acts",
            nodes=(na, nb),
            confidence=Confidence.INFERRED,
            confidence_score=0.7,
            origin=Origin.LLM,
            file="a.py",
        )
    ])
    store.set_run_state(run_id, "hoan_tat", files_done=2, files_total=2)
    store.commit()

    t0 = time.perf_counter()
    diag = diagnose_store(store, max_examples=5)
    elapsed_ms = (time.perf_counter() - t0) * 1000.0

    assert diag["schema_version"] == SCHEMA_VERSION
    assert diag["node_count"] == 5
    assert diag["raw_edge_count"] == 5
    assert diag["hyperedge_count"] == 1
    assert diag["self_loop_edges"] == 1
    assert diag["unverified_node_count"] == 1
    assert diag["unresolved_ref_count"] == 1
    assert diag["parse_error_count"] == 1

    # Directed unique pairs: (na, nb), (nb, na), (na, na) = 3 -> 5 - 3 = 2 collapsed
    assert diag["directed_unique_endpoint_pairs"] == 3
    assert diag["directed_same_endpoint_collapsed_edges"] == 2
    assert diag["same_endpoint_group_count"] == 1
    assert diag["relation_variant_groups"] == 1
    assert diag["source_location_variant_groups"] == 1

    # Undirected unique pairs: {na, nb}, {na, na} = 2 -> 5 - 2 = 3 collapsed
    assert diag["undirected_unique_endpoint_pairs"] == 2
    assert diag["undirected_same_endpoint_collapsed_edges"] == 3

    assert len(diag["top_examples"]) == 1
    ex = diag["top_examples"][0]
    assert ex == {
        "source": na,
        "target": nb,
        "edge_count": 3,
        "relations": ["CALLS", "REFERENCES"],
        "lines": [3, 5, 7],
    }
    assert elapsed_ms < 50.0

    # Exposed in audit_json for MCP resource `nexgraph://audit`
    audit = audit_json(store)
    assert audit["multigraph_diagnostics"] == diag
