"""Wave 2 Global Graph tests: cross-repo HTTP linking (tiers, local floor, AMBIGUOUS), hyperedges, WebGL uncapped, [ENG-global-import]."""
from __future__ import annotations

import json

from nexgraph_engine.analysis.global_graph.link import (
    Member,
    compute_links,
    link_http_routes,
    relink,
)
from nexgraph_engine.analysis.global_graph.store import GlobalStore
from nexgraph_engine.analysis.global_graph.view import export_global, graph_global
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Hyperedge, Node
from nexgraph_engine.storage.store.projects import ProjectInfo


def _make_member(tmp_path, pid: str, name: str, setup_fn) -> Member:
    root = tmp_path / name
    root.mkdir()
    db_dir = root / ".nexgraph"
    db_dir.mkdir()
    db = db_dir / "graph.db"
    conn = open_graph_db(db)
    store = GraphStore(conn)
    store.init_project(name, False, project_id=pid)
    run_id = store.begin_run(files_total=1)
    setup_fn(store, root, run_id)
    store.set_run_state(run_id, "hoan_tat", files_done=1, files_total=1)
    store.commit()
    info = ProjectInfo(
        project_id=pid,
        path=root,
        name=name,
        is_git=False,
        storage="in_project",
        graph_db=db,
        last_opened=1,
    )
    return Member(project_id=pid, info=info, conn=conn)


def test_link_http_routes_tiers_ambiguity_and_local_floor(tmp_path):
    fe_pid = "11111111-1111-1111-1111-111111111111"
    be1_pid = "22222222-2222-2222-2222-222222222222"
    be2_pid = "33333333-3333-3333-3333-333333333333"

    def setup_fe(store: GraphStore, _root, run_id: int):
        store.add_file(run_id, FileRec("src/api.ts", "typescript", 100, 1, "a" * 64))
        f = file_node_id("src/api.ts")
        c_orders = node_id("src/api.ts", "fetchOrders", NodeKind.FUNCTION)
        c_health = node_id("src/api.ts", "checkHealth", NodeKind.FUNCTION)
        c_local = node_id("src/api.ts", "callLocal", NodeKind.FUNCTION)
        h_local = node_id("src/api.ts", "handleLocal", NodeKind.FUNCTION)
        r_orders = node_id("src/api.ts", "__route__GET__/api/orders/{}", NodeKind.ROUTE)
        r_health = node_id("src/api.ts", "__route__GET__/health", NodeKind.ROUTE)
        r_local = node_id("src/api.ts", "__route__GET__/api/local", NodeKind.ROUTE)
        store.add_nodes([
            Node(f, NodeKind.FILE, "api.ts", "src/api.ts", file="src/api.ts"),
            Node(c_orders, NodeKind.FUNCTION, "fetchOrders", "fetchOrders", file="src/api.ts", line_start=1, line_end=5),
            Node(c_health, NodeKind.FUNCTION, "checkHealth", "checkHealth", file="src/api.ts", line_start=6, line_end=10),
            Node(c_local, NodeKind.FUNCTION, "callLocal", "callLocal", file="src/api.ts", line_start=11, line_end=15),
            Node(h_local, NodeKind.FUNCTION, "handleLocal", "handleLocal", file="src/api.ts", line_start=16, line_end=20),
            Node(r_orders, NodeKind.ROUTE, "GET /api/orders/{}", "__route__GET__/api/orders/{}", file="src/api.ts", line_start=2, line_end=2),
            Node(r_health, NodeKind.ROUTE, "GET /health", "__route__GET__/health", file="src/api.ts", line_start=7, line_end=7),
            Node(r_local, NodeKind.ROUTE, "GET /api/local", "__route__GET__/api/local", file="src/api.ts", line_start=12, line_end=12),
        ])
        store.insert_edges([
            Edge(c_orders, r_orders, EdgeType.HTTP_CALLS, line=2),
            Edge(c_health, r_health, EdgeType.HTTP_CALLS, line=7),
            Edge(c_local, r_local, EdgeType.HTTP_CALLS, line=12),
            Edge(h_local, r_local, EdgeType.HANDLES, line=17),
        ])
        # Also attach a hyperedge to verify export_global & graph_global preserve it
        store.upsert_hyperedges([
            Hyperedge(
                id="he_fe_calls",
                label="Frontend API Group",
                relation="co_calls",
                nodes=(c_orders, c_health),
                confidence=Confidence.INFERRED,
                confidence_score=0.8,
                origin=Origin.LLM,
                file="src/api.ts",
            )
        ])

    def setup_be1(store: GraphStore, _root, run_id: int):
        store.add_file(run_id, FileRec("orders.py", "python", 100, 1, "b" * 64))
        f = file_node_id("orders.py")
        h_orders = node_id("orders.py", "get_order", NodeKind.FUNCTION)
        h_health = node_id("orders.py", "health", NodeKind.FUNCTION)
        h_local = node_id("orders.py", "other_local", NodeKind.FUNCTION)
        r_orders = node_id("orders.py", "__route__GET__/api/orders/{}", NodeKind.ROUTE)
        r_health = node_id("orders.py", "__route__GET__/health", NodeKind.ROUTE)
        r_local = node_id("orders.py", "__route__GET__/api/local", NodeKind.ROUTE)
        store.add_nodes([
            Node(f, NodeKind.FILE, "orders.py", "orders.py", file="orders.py"),
            Node(h_orders, NodeKind.FUNCTION, "get_order", "get_order", file="orders.py", line_start=1, line_end=5),
            Node(h_health, NodeKind.FUNCTION, "health", "health", file="orders.py", line_start=6, line_end=10),
            Node(h_local, NodeKind.FUNCTION, "other_local", "other_local", file="orders.py", line_start=11, line_end=15),
            Node(r_orders, NodeKind.ROUTE, "GET /api/orders/{}", "__route__GET__/api/orders/{}", file="orders.py", line_start=1, line_end=1),
            Node(r_health, NodeKind.ROUTE, "GET /health", "__route__GET__/health", file="orders.py", line_start=6, line_end=6),
            Node(r_local, NodeKind.ROUTE, "GET /api/local", "__route__GET__/api/local", file="orders.py", line_start=11, line_end=11),
        ])
        store.insert_edges([
            Edge(h_orders, r_orders, EdgeType.HANDLES, line=1),
            Edge(h_health, r_health, EdgeType.HANDLES, line=6),
            Edge(h_local, r_local, EdgeType.HANDLES, line=11),
        ])

    def setup_be2(store: GraphStore, _root, run_id: int):
        store.add_file(run_id, FileRec("billing.py", "python", 100, 1, "c" * 64))
        f = file_node_id("billing.py")
        h_health = node_id("billing.py", "billing_health", NodeKind.FUNCTION)
        r_health = node_id("billing.py", "__route__GET__/health", NodeKind.ROUTE)
        store.add_nodes([
            Node(f, NodeKind.FILE, "billing.py", "billing.py", file="billing.py"),
            Node(h_health, NodeKind.FUNCTION, "billing_health", "billing_health", file="billing.py", line_start=1, line_end=5),
            Node(r_health, NodeKind.ROUTE, "GET /health", "__route__GET__/health", file="billing.py", line_start=1, line_end=1),
        ])
        store.insert_edges([Edge(h_health, r_health, EdgeType.HANDLES, line=1)])

    m_fe = _make_member(tmp_path, fe_pid, "frontend", setup_fe)
    m_be1 = _make_member(tmp_path, be1_pid, "orders-svc", setup_be1)
    m_be2 = _make_member(tmp_path, be2_pid, "billing-svc", setup_be2)
    members = [m_fe, m_be1, m_be2]

    try:
        rows = link_http_routes(members)
        by_src = {}
        for r in rows:
            by_src.setdefault(r["id_nut_nguon"], []).append(r)

        # 1. Exact concrete route -> Tier 1 (0.9), INFERRED
        c_orders = node_id("src/api.ts", "fetchOrders", NodeKind.FUNCTION)
        assert len(by_src[c_orders]) == 1
        assert by_src[c_orders][0]["loai_canh"] == "HTTP_CALLS"
        assert by_src[c_orders][0]["loai_con"] == "http_route"
        assert by_src[c_orders][0]["muc_tin_cay"] == "INFERRED"
        assert by_src[c_orders][0]["diem_tin_cay"] == 0.9

        # 2. Multi-backend /health (k=2) -> Tier 2 (0.7) * (1/2) = 0.35, AMBIGUOUS
        c_health = node_id("src/api.ts", "checkHealth", NodeKind.FUNCTION)
        assert len(by_src[c_health]) == 2
        assert all(r["muc_tin_cay"] == "AMBIGUOUS" for r in by_src[c_health])
        assert all(r["diem_tin_cay"] == 0.35 for r in by_src[c_health])

        # 3. Caller-local floor: callLocal has local handler in frontend -> NOT linked cross-repo
        c_local = node_id("src/api.ts", "callLocal", NodeKind.FUNCTION)
        assert c_local not in by_src

        # Persist in GlobalStore v2 (allows HTTP_CALLS + http_route + AMBIGUOUS)
        data_dir = tmp_path / "data"
        data_dir.mkdir()
        gs = GlobalStore(data_dir)
        for m in members:
            gs.add(m.project_id)
        assert gs.replace_edges(rows) == 3
        stored = gs.edges()
        assert len(stored) == 3

        # graph_global uncapped (limit=0) returns all nodes + hyperedges + cross-repo HTTP edges
        gg = graph_global(members, stored, limit=0)
        assert gg["truncated"] is False
        assert len(gg["hyperedges"]) == 1
        assert gg["hyperedges"][0]["id"] == f"{fe_pid}::he_fe_calls"
        assert any(e.get("cross_repo") and e["type"] == "HTTP_CALLS" for e in gg["edges"])

        # export_global preserves prefixed hyperedges (not hardcoded [])
        out_dir = tmp_path / "export"
        out_dir.mkdir()
        exp = export_global(members, stored, out_dir)
        exported = json.loads((out_dir / "nexgraph-global-graph.json").read_text(encoding="utf-8"))
        assert len(exported["hyperedges"]) == 1
        assert all(nid.startswith("frontend::") for nid in exported["hyperedges"][0]["nodes"])
        assert exp["nodes"] > 0
    finally:
        for m in members:
            m.conn.close()


def test_eng_global_import_works_for_vendor_pipeline_repo(tmp_path):
    """Regression for [ENG-global-import]: bare imported calls link even without tham_chieu_chua_phan_giai."""
    lib_pid = "44444444-4444-4444-4444-444444444444"
    app_pid = "55555555-5555-5555-5555-555555555555"

    def setup_lib(store: GraphStore, root, run_id: int):
        (root / "package.json").write_text('{"name": "mathlib"}', encoding="utf-8")
        (root / "index.ts").write_text("export function formatSum(a: number): string { return String(a); }\n", encoding="utf-8")
        store.add_file(run_id, FileRec("index.ts", "typescript", 70, 1, "a" * 64))
        store.add_nodes([
            Node(file_node_id("index.ts"), NodeKind.FILE, "index.ts", "index.ts", file="index.ts"),
            Node("index_formatsum#function", NodeKind.FUNCTION, "formatSum()", "index.ts::formatSum()", file="index.ts", line_start=1, line_end=1),
        ])
        (root / ".nexgraph" / "graph.json").write_text(
            json.dumps({"nodes": [{"id": "index_formatsum", "label": "formatSum()"}], "links": []}),
            encoding="utf-8",
        )

    def setup_app(store: GraphStore, root, run_id: int):
        (root / "package.json").write_text('{"name": "webapp"}', encoding="utf-8")
        (root / "main.ts").write_text(
            'import { formatSum } from "mathlib";\n\nexport function run(): string {\n  return formatSum(42);\n}\n',
            encoding="utf-8",
        )
        store.add_file(run_id, FileRec("main.ts", "typescript", 95, 1, "b" * 64))
        store.add_nodes([
            Node(file_node_id("main.ts"), NodeKind.FILE, "main.ts", "main.ts", file="main.ts"),
            Node("main_run#function", NodeKind.FUNCTION, "run()", "main.ts::run()", file="main.ts", line_start=3, line_end=5),
        ])
        # Simulate pipeline repo with graph.json and ZERO rows in tham_chieu_chua_phan_giai
        (root / ".nexgraph" / "graph.json").write_text(
            json.dumps({"nodes": [{"id": "main_run", "label": "run()"}], "links": []}),
            encoding="utf-8",
        )

    m_lib = _make_member(tmp_path, lib_pid, "mathlib", setup_lib)
    m_app = _make_member(tmp_path, app_pid, "webapp", setup_app)
    try:
        rows = compute_links([m_lib, m_app])
        imp_rows = [r for r in rows if r["loai_con"] == "import_symbol"]
        assert len(imp_rows) == 1
        assert imp_rows[0]["du_an_nguon"] == app_pid
        assert imp_rows[0]["id_nut_nguon"] == "main_run#function"
        assert imp_rows[0]["du_an_dich"] == lib_pid
        assert imp_rows[0]["id_nut_dich"] == "index_formatsum#function"
    finally:
        m_lib.conn.close()
        m_app.conn.close()


def test_global_graph_route_accepts_uncapped_and_high_limits(api, tmp_path):
    r1 = tmp_path / "svc1"
    r1.mkdir()
    (r1 / "a.py").write_text("def alpha():\n    return 1\n", encoding="utf-8")
    p1 = api.open(r1)["project_id"]
    assert api.index(p1)["state"] == "done"

    services = api.app.state.services
    GlobalStore(services.data_dir).add(p1)
    relink(services.data_dir, services.registry)

    res_uncapped = api.get("/v1/global/graph", params={"limit": 0})
    assert res_uncapped.status_code == 200
    body = res_uncapped.json()
    assert body["truncated"] is False
    assert "hyperedges" in body

    res_high = api.get("/v1/global/graph", params={"limit": 5000})
    assert res_high.status_code == 200
