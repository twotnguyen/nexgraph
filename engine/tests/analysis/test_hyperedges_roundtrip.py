"""Wave 2 Pillar 1 tests: LLM hyperedges, edge rationale, id_graphify bridge/export, and report hyperedges."""
from __future__ import annotations

import json

from nexgraph_engine.analysis.bridge.to_nx import Scope, build_nx
from nexgraph_engine.analysis.export.run import export_graph
from nexgraph_engine.analysis.report.build import report_json
from nexgraph_engine.analysis.semantic.ingest import parse_fragment, write_fragment
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Hyperedge, Node


def _make_store(tmp_path) -> GraphStore:
    db = tmp_path / "graph.db"
    conn = open_graph_db(db)
    store = GraphStore(conn)
    store.init_project("demo", False, project_id="00000000-0000-0000-0000-000000000001")
    run_id = store.begin_run(files_total=4)
    store.add_file(run_id, FileRec("docs/arch.md", "markdown", 100, 1, "a" * 64))
    store.add_file(run_id, FileRec("src/auth.py", "python", 100, 1, "b" * 64))
    store.add_file(run_id, FileRec("src/dup_a.py", "python", 50, 1, "c" * 64))
    store.add_file(run_id, FileRec("src/dup_b.py", "python", 50, 1, "d" * 64))
    store.add_nodes([
        Node(file_node_id("docs/arch.md"), NodeKind.FILE, "arch.md", "docs/arch.md", file="docs/arch.md", id_graphify="docs_arch"),
        Node(file_node_id("src/auth.py"), NodeKind.FILE, "auth.py", "src/auth.py", file="src/auth.py", id_graphify="src_auth"),
        Node(file_node_id("src/dup_a.py"), NodeKind.FILE, "dup_a.py", "src/dup_a.py", file="src/dup_a.py", id_graphify="dup_file"),
        Node(file_node_id("src/dup_b.py"), NodeKind.FILE, "dup_b.py", "src/dup_b.py", file="src/dup_b.py", id_graphify="dup_file"),
        Node(
            node_id("src/auth.py", "verify_token", NodeKind.FUNCTION),
            NodeKind.FUNCTION,
            "verify_token",
            "verify_token",
            file="src/auth.py",
            line_start=1,
            line_end=10,
            id_graphify="auth_verify_token",
        ),
        Node(
            node_id("src/dup_a.py", "helper", NodeKind.FUNCTION),
            NodeKind.FUNCTION,
            "helper",
            "helper",
            file="src/dup_a.py",
            line_start=1,
            line_end=5,
            id_graphify="shared_helper",
        ),
        Node(
            node_id("src/dup_b.py", "helper", NodeKind.FUNCTION),
            NodeKind.FUNCTION,
            "helper",
            "helper",
            file="src/dup_b.py",
            line_start=1,
            line_end=5,
            id_graphify="shared_helper",
        ),
    ])
    store.set_run_state(run_id, "hoan_tat", files_done=4, files_total=4)
    store.commit()
    return store


def test_semantic_ingest_writes_rationale_and_hyperedges(tmp_path):
    store = _make_store(tmp_path)
    payload = {
        "nodes": [
            {"id": "c_jwt", "label": "JWT Auth", "file_type": "concept", "source_file": "docs/arch.md"},
            {"id": "c_sym", "label": "verify_token", "file_type": "code", "source_file": "docs/arch.md"},
            {"id": "c_ghost", "label": "nonexistent_fn", "file_type": "code", "source_file": "docs/arch.md"},
        ],
        "edges": [
            {
                "source": "c_jwt",
                "target": "c_sym",
                "relation": "documents",
                "source_file": "docs/arch.md",
                "confidence": "EXTRACTED",
                "confidence_score": 0.9,
                "rationale": "Arch doc explains JWT verification flow",
            }
        ],
        "hyperedges": [
            {
                "id": "he_auth_flow",
                "label": "Authentication Pipeline",
                "nodes": ["c_jwt", "c_sym"],
                "relation": "participates_in",
                "confidence": "EXTRACTED",
                "confidence_score": 0.85,
                "rationale": "Doc concept and real token verifier form auth pipeline",
            },
            {
                "id": "he_unverified",
                "label": "Ghost Group",
                "nodes": ["c_jwt", "c_ghost"],
                "relation": "participates_in",
                "confidence": "INFERRED",
                "confidence_score": 0.8,
            },
        ],
    }
    fragment = parse_fragment(json.dumps(payload))
    assert len(fragment["hyperedges"]) == 2

    added_nodes, added_edges = write_fragment(store, ["docs/arch.md"], fragment)
    assert added_nodes == 2  # JWT Auth + unverified ghost concept (verify_token matched real symbol)
    assert added_edges >= 1

    # Edge rationale persisted on SQLite `canh.giai_thich`
    row = store.conn.execute("SELECT giai_thich, muc_tin_cay FROM canh WHERE loai_canh = 'DOCUMENTS'").fetchone()
    assert row is not None
    assert row[0] == "Arch doc explains JWT verification flow"
    assert row[1] == "INFERRED"  # LLM confidence capped at INFERRED

    # Hyperedges persisted: verified capped at INFERRED, unverified downgraded to AMBIGUOUS
    hes = {h.id: h for h in store.list_hyperedges()}
    assert set(hes) == {"he_auth_flow", "he_unverified"}
    assert hes["he_auth_flow"].confidence == Confidence.INFERRED
    assert hes["he_auth_flow"].rationale == "Doc concept and real token verifier form auth pipeline"
    assert hes["he_unverified"].confidence == Confidence.AMBIGUOUS

    # Re-ingest with replace=True cleans old LLM hyperedges for docs/arch.md
    write_fragment(store, ["docs/arch.md"], {"nodes": [], "edges": [], "hyperedges": []}, replace=True)
    assert store.list_hyperedges() == []


def test_bridge_id_mode_graphify_collision_and_json_export_roundtrip(tmp_path):
    store = _make_store(tmp_path)
    src_a = node_id("src/dup_a.py", "helper", NodeKind.FUNCTION)
    src_b = node_id("src/dup_b.py", "helper", NodeKind.FUNCTION)
    auth = node_id("src/auth.py", "verify_token", NodeKind.FUNCTION)

    # Parallel edges between src_a and auth (different lines & types -> collapsed in simple nx.Graph)
    store.insert_edges([
        Edge(src_a, auth, EdgeType.CALLS, line=2, rationale="calls token verification"),
        Edge(src_a, auth, EdgeType.REFERENCES, line=3),
    ])
    store.upsert_hyperedges([
        Hyperedge(
            id="he_core",
            label="Core Helpers",
            relation="co_orchestrates",
            nodes=(src_a, src_b, auth),
            confidence=Confidence.INFERRED,
            confidence_score=0.8,
            origin=Origin.LLM,
            rationale="Shared helper group",
            file="src/dup_a.py",
        )
    ])
    store.commit()

    bg = build_nx(store, Scope(limit=100), id_mode="graphify")
    # Deterministic collision disambiguation by ma_nut order: shared_helper and shared_helper_2
    assert "shared_helper" in bg.G
    assert "shared_helper_2" in bg.G
    assert bg.ext_to_internal["shared_helper"] == src_a
    assert bg.ext_to_internal["shared_helper_2"] == src_b
    assert bg.ext_to_internal["auth_verify_token"] == auth
    assert bg.collapsed_edges == 1
    assert bg.G.edges["shared_helper", "auth_verify_token"]["rationale"] == "calls token verification"

    # Hyperedges projected to active id_graphify IDs
    assert len(bg.G.graph["hyperedges"]) == 1
    assert bg.G.graph["hyperedges"][0]["nodes"] == ["shared_helper", "shared_helper_2", "auth_verify_token"]

    # Export JSON with id_mode="graphify"
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    res = export_graph(store, "json", Scope(limit=100), out_dir, "demo", id_mode="graphify")
    assert res.collapsed_edges == 1
    data = json.loads((out_dir / "demo-graph.json").read_text(encoding="utf-8"))
    exported_ids = {n["id"] for n in data["nodes"]}
    assert {"shared_helper", "shared_helper_2", "auth_verify_token"} <= exported_ids
    assert len(data["hyperedges"]) == 1
    assert data["hyperedges"][0]["nodes"] == ["shared_helper", "shared_helper_2", "auth_verify_token"]

    # Report JSON surfaces hyperedges and diagnostics
    rep = report_json(store, tmp_path)
    assert rep["hyperedge_count"] == 1
    assert rep["hyperedges"][0]["id"] == "he_core"
    assert rep["diagnostics"]["hyperedge_count"] == 1
    assert rep["diagnostics"]["directed_same_endpoint_collapsed_edges"] == 1


def test_b11_hyperedges_preserve_roles_origin_shared_and_never_flatten(tmp_path):
    """[G022 B11] Siêu cạnh {P,Q,R} và {Q,T} giữ nguyên vai_tro, nguon, shared_with_hyperedges, lọc SourcePolicy."""
    from nexgraph_engine.analysis.arch.communities import (
        read_hyperedges_with_roles,
        write_hyperedges_with_roles,
    )
    from nexgraph_engine.analysis.policy import SourcePolicy
    from nexgraph_engine.analysis.query.contracts import hyperedge_json

    (tmp_path / ".gitignore").write_text("secret/\n", encoding="utf-8")
    conn = open_graph_db(tmp_path / "b11.db")
    try:
        store = GraphStore(conn)
        store.init_project("b11", False, project_id="00000000-0000-0000-0000-000000000111")
        files = ["p.py", "q.py", "r.py", "t.py", "secret/s.py"]
        rid = store.begin_run(files_total=len(files))
        for idx, rel in enumerate(files):
            store.add_file(rid, FileRec(rel, "python", 50, 1, f"{idx}" * 64))
        n_p = node_id("p.py", "P", NodeKind.FUNCTION)
        n_q = node_id("q.py", "Q", NodeKind.FUNCTION)
        n_r = node_id("r.py", "R", NodeKind.FUNCTION)
        n_t = node_id("t.py", "T", NodeKind.FUNCTION)
        n_s = node_id("secret/s.py", "S", NodeKind.FUNCTION)
        store.add_nodes([
            Node(n_p, NodeKind.FUNCTION, "P", "P", file="p.py", line_start=1, line_end=5),
            Node(n_q, NodeKind.FUNCTION, "Q", "Q", file="q.py", line_start=1, line_end=5),
            Node(n_r, NodeKind.FUNCTION, "R", "R", file="r.py", line_start=1, line_end=5),
            Node(n_t, NodeKind.FUNCTION, "T", "T", file="t.py", line_start=1, line_end=5),
            Node(n_s, NodeKind.FUNCTION, "S", "S", file="secret/s.py", line_start=1, line_end=5),
        ])
        store.set_run_state(rid, "hoan_tat", files_done=len(files), files_total=len(files))

        calls_before = conn.execute("SELECT count(*) FROM canh WHERE loai_canh = 'CALLS'").fetchone()[0]
        written = write_hyperedges_with_roles(conn, [
            {
                "id": "he:pqr",
                "label": "Pipeline PQR",
                "relation": "co_orchestrates",
                "origin": "ast",
                "confidence": "EXTRACTED",
                "confidence_score": 1.0,
                "file": "p.py",
                "members": [
                    {"node_id": n_p, "vai_tro": "initiator"},
                    {"node_id": n_q, "vai_tro": "orchestrator"},
                    {"node_id": n_r, "vai_tro": "sink"},
                ],
            },
            {
                "id": "he:qt",
                "label": "Pair QT",
                "relation": "coordinates",
                "origin": "llm",
                "confidence": "INFERRED",
                "confidence_score": 0.75,
                "file": "q.py",
                "members": [
                    {"node_id": n_q, "vai_tro": "relay"},
                    {"node_id": n_t, "vai_tro": "target"},
                ],
            },
            {
                "id": "he:secret",
                "label": "Secret Group",
                "relation": "co_orchestrates",
                "origin": "llm",
                "confidence": "INFERRED",
                "confidence_score": 0.6,
                "file": "secret/s.py",
                "members": [
                    {"node_id": n_q, "vai_tro": "bridge"},
                    {"node_id": n_s, "vai_tro": "vault"},
                ],
            },
        ])
        conn.commit()
        assert written == 3

        # Không được làm phẳng siêu cạnh thành các cạnh CALLS trong bảng `canh`
        calls_after = conn.execute("SELECT count(*) FROM canh WHERE loai_canh = 'CALLS'").fetchone()[0]
        assert calls_after == calls_before == 0

        policy = SourcePolicy(tmp_path)
        layer = read_hyperedges_with_roles(conn, source=policy)
        assert layer["total_before_filter"] == 3
        assert layer["total_after_filter"] == 2
        by_id = {he["id"]: he for he in layer["hyperedges"]}
        assert set(by_id) == {"he:pqr", "he:qt"}
        assert "secret/s.py" not in json.dumps(layer)

        pqr = by_id["he:pqr"]
        assert pqr["nguon"] == "ast"
        assert pqr["inferred"] is False
        assert pqr["shared_with_hyperedges"] == ["he:qt"]
        assert [(m["node_id"], m["vai_tro"]) for m in pqr["members"]] == [
            (n_p, "initiator"),
            (n_q, "orchestrator"),
            (n_r, "sink"),
        ]

        qt = by_id["he:qt"]
        assert qt["nguon"] == "llm"
        assert qt["inferred"] is True
        assert qt["shared_with_hyperedges"] == ["he:pqr"]

        # `hyperedge_json` giữ nguyên cấu trúc + nguon + vai_tro
        he_model = Hyperedge(
            id="he:pqr",
            label="Pipeline PQR",
            relation="co_orchestrates",
            nodes=(n_p, n_q, n_r),
            confidence=Confidence.EXTRACTED,
            confidence_score=1.0,
            origin=Origin.AST,
            file="p.py",
        )
        as_json = hyperedge_json(
            he_model,
            nguon="ast",
            member_roles={n_p: "initiator", n_q: "orchestrator", n_r: "sink"},
        )
        assert as_json["nguon"] == "ast"
        assert as_json["inferred"] is False
        assert [m["vai_tro"] for m in as_json["members"]] == ["initiator", "orchestrator", "sink"]
        assert as_json["nodes"] == [n_p, n_q, n_r]
    finally:
        conn.close()
