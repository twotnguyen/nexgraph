"""Kiểm thử Pillar 1: `ask_graph` chấm điểm hạt giống qua `id_graphify` và giải xung đột `_2`/`_3`."""
from __future__ import annotations

from nexgraph_engine.analysis.bridge.to_nx import Scope, build_nx
from nexgraph_engine.analysis.query.ask import HUB_FLOOR, ask_graph
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node


def _make_store(tmp_path) -> GraphStore:
    conn = open_graph_db(tmp_path / "graph.db")
    store = GraphStore(conn)
    store.init_project("parity_demo", False)
    return store


def test_ask_graph_scores_with_id_graphify_and_returns_canonical_ids(tmp_path):
    store = _make_store(tmp_path)
    run_id = store.begin_run()
    store.add_file(run_id, FileRec(rel_path="svc/auth.py", language="python", size=120, mtime=1, sha256="a" * 64))
    store.add_file(run_id, FileRec(rel_path="svc/token.py", language="python", size=120, mtime=1, sha256="b" * 64))

    canonical_auth = "svc/auth.py::AuthService.verify#method"
    canonical_token = "svc/token.py::issue_jwt#function"
    store.add_nodes([
        Node(
            id=canonical_auth,
            kind=NodeKind.METHOD,
            label="verify",
            qualified_name="svc.auth.AuthService.verify",
            file="svc/auth.py",
            line_start=5,
            line_end=15,
            id_graphify="auth_gatekeeper_slug",
        ),
        Node(
            id=canonical_token,
            kind=NodeKind.FUNCTION,
            label="issue_jwt",
            qualified_name="svc.token.issue_jwt",
            file="svc/token.py",
            line_start=1,
            line_end=10,
            id_graphify="token_minter_slug",
        ),
    ])
    store.add_edges([
        Edge(
            source=canonical_auth,
            target=canonical_token,
            type=EdgeType.CALLS,
            confidence=Confidence.EXTRACTED,
            origin=Origin.AST,
            line=10,
        ),
    ])
    store.set_run_state(run_id, "hoan_tat")

    # Truy vấn theo token chỉ xuất hiện trong `id_graphify` (không có trong label hay id_nut):
    # Graphify `_score_query` chấm điểm qua node ID (`id_mode="graphify"`), sau đó `ask_graph`
    # ánh xạ ngược về `id_nut` chuẩn của SQLite cho cả `seeds`, `nodes` và `edges`.
    res = ask_graph(store, "auth_gatekeeper_slug", depth=2, budget=5000)
    assert [n["id"] for n in res["seeds"]] == [canonical_auth]
    node_ids = {n["id"] for n in res["nodes"]}
    assert node_ids == {canonical_auth, canonical_token}
    assert res["edges"] and res["edges"][0]["source"] == canonical_auth
    assert res["edges"][0]["target"] == canonical_token
    store.conn.close()


def test_id_graphify_collision_disambiguation_preserves_all_nodes_and_ambiguous_rivals(tmp_path):
    store = _make_store(tmp_path)
    run_id = store.begin_run()
    for name in ("a.py", "b.py", "c.py"):
        store.add_file(run_id, FileRec(rel_path=name, language="python", size=50, mtime=1, sha256=name[0] * 64))

    ids = [
        "a.py::alpha_handler#function",
        "b.py::beta_handler#function",
        "c.py::gamma_handler#function",
    ]
    # Cả 3 nút đều có trùng hệt `id_graphify = "shared_slug"`!
    store.add_nodes([
        Node(id=ids[0], kind=NodeKind.FUNCTION, label="alpha_handler", qualified_name="a.alpha_handler",
             file="a.py", line_start=1, line_end=4, id_graphify="shared_slug"),
        Node(id=ids[1], kind=NodeKind.FUNCTION, label="beta_handler", qualified_name="b.beta_handler",
             file="b.py", line_start=1, line_end=4, id_graphify="shared_slug"),
        Node(id=ids[2], kind=NodeKind.FUNCTION, label="gamma_handler", qualified_name="c.gamma_handler",
             file="c.py", line_start=1, line_end=4, id_graphify="shared_slug"),
    ])
    store.add_edges([
        Edge(source=ids[0], target=ids[1], type=EdgeType.CALLS, confidence=Confidence.EXTRACTED, origin=Origin.AST, line=2),
        Edge(source=ids[1], target=ids[2], type=EdgeType.CALLS, confidence=Confidence.EXTRACTED, origin=Origin.AST, line=2),
    ])
    store.set_run_state(run_id, "hoan_tat")

    bg = build_nx(store, Scope(limit=10**9), id_mode="graphify")
    assert set(bg.G.nodes()) == {"shared_slug", "shared_slug_2", "shared_slug_3"}
    assert bg.ext_to_internal == {
        "shared_slug": ids[0],
        "shared_slug_2": ids[1],
        "shared_slug_3": ids[2],
    }

    # Mỗi nút trùng `id_graphify` vẫn được tìm thấy độc lập và trả về đúng `id_nut` chuẩn.
    for label, expected_id in (("alpha_handler", ids[0]), ("beta_handler", ids[1]), ("gamma_handler", ids[2])):
        res = ask_graph(store, label, depth=1, budget=5000)
        assert res["seeds"] and res["seeds"][0]["id"] == expected_id
        assert all("#function" in n["id"] for n in res["nodes"])

    # Hai nút trùng cả `label` lẫn `id_graphify` ở hai tệp khác nhau → `ambiguous` trả đủ `id_nut` chuẩn.
    run2 = store.begin_run()
    store.add_file(run2, FileRec(rel_path="d.py", language="python", size=50, mtime=1, sha256="d" * 64))
    store.add_file(run2, FileRec(rel_path="e.py", language="python", size=50, mtime=1, sha256="e" * 64))
    dup_a = "d.py::process#function"
    dup_b = "e.py::process#function"
    store.add_nodes([
        Node(id=dup_a, kind=NodeKind.FUNCTION, label="process", qualified_name="d.process",
             file="d.py", line_start=1, line_end=5, id_graphify="dup_process"),
        Node(id=dup_b, kind=NodeKind.FUNCTION, label="process", qualified_name="e.process",
             file="e.py", line_start=1, line_end=5, id_graphify="dup_process"),
    ])
    store.set_run_state(run2, "hoan_tat")

    amb = ask_graph(store, "process", depth=1, budget=5000)
    assert amb["seeds"] == []
    assert {n["id"] for n in amb["ambiguous"]} == {dup_a, dup_b}
    store.conn.close()


def test_ask_graph_hub_suppression_maps_id_graphify_to_canonical_id(tmp_path):
    store = _make_store(tmp_path)
    run_id = store.begin_run()
    store.add_file(run_id, FileRec(rel_path="core.py", language="python", size=500, mtime=1, sha256="1" * 64))
    store.add_file(run_id, FileRec(rel_path="entry.py", language="python", size=100, mtime=1, sha256="2" * 64))
    store.add_file(run_id, FileRec(rel_path="spokes.py", language="python", size=1000, mtime=1, sha256="3" * 64))

    entry_id = "entry.py::start_checkout#function"
    hub_id = "core.py::log_event#function"
    nodes = [
        Node(id=entry_id, kind=NodeKind.FUNCTION, label="start_checkout", qualified_name="entry.start_checkout",
             file="entry.py", line_start=1, line_end=5, id_graphify="entry_start_checkout"),
        Node(id=hub_id, kind=NodeKind.FUNCTION, label="log_event", qualified_name="core.log_event",
             file="core.py", line_start=1, line_end=5, id_graphify="core_logger_hub"),
    ]
    edges = [
        Edge(source=entry_id, target=hub_id, type=EdgeType.CALLS, confidence=Confidence.EXTRACTED, origin=Origin.AST, line=3),
    ]
    # Tạo hub có bậc >= HUB_FLOOR nối với các nút không liên quan ở depth 2.
    spoke_count = HUB_FLOOR + 5
    for idx in range(spoke_count):
        sid = f"spokes.py::spoke_{idx}#function"
        nodes.append(Node(
            id=sid, kind=NodeKind.FUNCTION, label=f"spoke_{idx}", qualified_name=f"spokes.spoke_{idx}",
            file="spokes.py", line_start=idx + 1, line_end=idx + 1, id_graphify=f"spoke_slug_{idx}",
        ))
        edges.append(Edge(
            source=sid, target=hub_id, type=EdgeType.CALLS, confidence=Confidence.EXTRACTED, origin=Origin.AST, line=idx + 1,
        ))
    store.add_nodes(nodes)
    store.add_edges(edges)
    store.set_run_state(run_id, "hoan_tat")

    res = ask_graph(store, "start_checkout", depth=2, budget=100_000)
    returned_ids = {n["id"] for n in res["nodes"]}
    assert entry_id in returned_ids
    assert hub_id in returned_ids
    # Hub không được mở rộng tiếp sang các spoke ở hop 2 dù id_graphify != id_nut.
    assert not any(nid.startswith("spokes.py::spoke_") for nid in returned_ids)
    store.conn.close()
