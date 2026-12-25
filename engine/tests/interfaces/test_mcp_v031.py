"""Kiểm thử MCP v0.3.1 (Wave 2): audit multigraph, hyperedges + SourcePolicy, include_http,
get_architecture_delta, verify_changes, và bi-temporal remember/recall."""
from __future__ import annotations

import json
import time
from pathlib import Path

import anyio
from mcp.shared.memory import create_connected_server_and_client_session
from pydantic import AnyUrl

from nexgraph_engine.analysis.arch.builder import ArchView, Block, Link
from nexgraph_engine.analysis.arch.delta import arch_view_to_json
from nexgraph_engine.analysis.flows.build import rebuild_flows
from nexgraph_engine.analysis.memory import reconcile_memory_on_refresh
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.interfaces.mcp.server import build_server
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Hyperedge, Node
from support import call, payload


def _read_resource(server, uri: str) -> str:
    async def run():
        async with create_connected_server_and_client_session(server._mcp_server) as client:
            res = await client.read_resource(AnyUrl(uri))
            return res.contents[0].text

    return anyio.run(run)


def _list_tools(server) -> dict[str, object]:
    async def run():
        async with create_connected_server_and_client_session(server._mcp_server) as client:
            return {t.name: t for t in (await client.list_tools()).tools}

    return anyio.run(run)


def _seed_project(tmp_path: Path, *, exclude: list[str] | None = None) -> tuple[Path, Path]:
    root = tmp_path / "proj"
    root.mkdir()
    (root / "a.py").write_text("def fn_a():\n    return 1\n", encoding="utf-8")
    (root / "b.py").write_text("def fn_b():\n    return 2\n", encoding="utf-8")
    secret_dir = root / "secret"
    secret_dir.mkdir()
    (secret_dir / "vault.py").write_text("def leak():\n    return 'top-secret'\n", encoding="utf-8")

    db_path = root / ".nexgraph" / "graph.db"
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = open_graph_db(db_path)
    store = GraphStore(conn)
    store.init_project(root.name, False)
    run_id = store.begin_run(exclude=exclude)
    store.add_file(run_id, FileRec(rel_path="a.py", language="python", size=30, mtime=1, sha256="a" * 64))
    store.add_file(run_id, FileRec(rel_path="b.py", language="python", size=30, mtime=1, sha256="b" * 64))
    store.add_file(run_id, FileRec(rel_path="secret/vault.py", language="python", size=40, mtime=1, sha256="c" * 64))

    store.add_nodes([
        Node(id="a.py#file", kind=NodeKind.FILE, label="a.py", qualified_name="a.py", file="a.py"),
        Node(id="b.py#file", kind=NodeKind.FILE, label="b.py", qualified_name="b.py", file="b.py"),
        Node(id="secret/vault.py#file", kind=NodeKind.FILE, label="vault.py", qualified_name="secret/vault.py", file="secret/vault.py"),
        Node(id="a.py::fn_a#function", kind=NodeKind.FUNCTION, label="fn_a", qualified_name="a.fn_a", file="a.py", line_start=1, line_end=2),
        Node(id="b.py::fn_b#function", kind=NodeKind.FUNCTION, label="fn_b", qualified_name="b.fn_b", file="b.py", line_start=1, line_end=2),
        Node(id="secret/vault.py::leak#function", kind=NodeKind.FUNCTION, label="leak", qualified_name="secret.vault.leak",
             file="secret/vault.py", line_start=1, line_end=2),
    ])
    store.add_edges([
        Edge(source="a.py::fn_a#function", target="b.py::fn_b#function", type=EdgeType.CALLS,
             confidence=Confidence.EXTRACTED, origin=Origin.AST, line=1),
        Edge(source="a.py::fn_a#function", target="b.py::fn_b#function", type=EdgeType.REFERENCES,
             confidence=Confidence.EXTRACTED, origin=Origin.AST, line=2),
        Edge(source="secret/vault.py::leak#function", target="a.py::fn_a#function", type=EdgeType.CALLS,
             confidence=Confidence.EXTRACTED, origin=Origin.AST, line=1),
        Edge(source="secret/vault.py::leak#function", target="a.py::fn_a#function", type=EdgeType.REFERENCES,
             confidence=Confidence.EXTRACTED, origin=Origin.AST, line=2),
    ])
    store.upsert_hyperedges([
        Hyperedge(
            id="he:public",
            label="Public Flow",
            nodes=("a.py::fn_a#function", "b.py::fn_b#function"),
            relation="participates_in",
            confidence=Confidence.EXTRACTED,
            origin=Origin.AST,
            file="a.py",
        ),
        Hyperedge(
            id="he:secret",
            label="Secret Flow",
            nodes=("a.py::fn_a#function", "secret/vault.py::leak#function"),
            relation="participates_in",
            confidence=Confidence.EXTRACTED,
            origin=Origin.AST,
            file="a.py",
        ),
    ])
    store.set_run_state(run_id, "hoan_tat")
    conn.close()
    return root, db_path


def test_audit_resource_includes_multigraph_diagnostics_and_filters_blocked_sources(tmp_path):
    root, _ = _seed_project(tmp_path, exclude=["secret/**"])
    server = build_server(root, None)

    audit = json.loads(_read_resource(server, "nexgraph://audit"))
    diag = audit["multigraph_diagnostics"]
    assert diag["schema_version"] == 1
    assert diag["node_count"] == 6
    assert diag["raw_edge_count"] == 4
    assert diag["hyperedge_count"] == 2
    assert diag["directed_same_endpoint_collapsed_edges"] == 2
    assert diag["same_endpoint_group_count"] == 2
    # ModelGraph lọc sạch top_examples chứa nút trong secret/vault.py.
    examples = diag["top_examples"]
    assert len(examples) == 1
    assert examples[0]["source"] == "a.py::fn_a#function"
    assert examples[0]["target"] == "b.py::fn_b#function"
    assert "secret/vault.py" not in json.dumps(audit)


def test_get_node_and_graph_stats_expose_hyperedges_and_resolution_metrics_with_source_policy(tmp_path):
    root, _ = _seed_project(tmp_path, exclude=["secret/**"])
    server = build_server(root, None)

    node = payload(call(server, "get_node", {"node_id": "a.py::fn_a#function"}))
    assert node["id"] == "a.py::fn_a#function"
    # Chỉ trả siêu cạnh công khai; siêu cạnh chứa secret/vault.py bị ẩn cùng số đếm.
    assert node["hyperedge_count"] == 1
    assert len(node["hyperedges"]) == 1
    assert node["hyperedges"][0]["id"] == "he:public"
    assert "secret/vault.py" not in json.dumps(node)

    # Trực tiếp gọi get_node vào nút bị loại -> bị từ chối.
    blocked = call(server, "get_node", {"node_id": "secret/vault.py::leak#function"})
    assert blocked.isError is True

    stats = payload(call(server, "graph_stats", {}))
    # SourcePolicy loại bỏ `he:secret` (chứa `secret/vault.py`) trước khi đếm trên MCP `graph_stats`.
    assert stats["hyperedge_count"] == 1
    assert stats["hyperedges"] == 1
    assert isinstance(stats["unresolved_ref_count"], int)
    assert "call_resolution_rate" in stats


def test_get_impact_and_trace_flow_include_http_toggle(tmp_path):
    root = tmp_path / "http_proj"
    root.mkdir()
    (root / "client.ts").write_text("export function fetchOrders() { return fetch('/api/orders'); }\n", encoding="utf-8")
    (root / "server.ts").write_text("export function getOrders() { return loadDb(); }\nexport function loadDb() { return []; }\n", encoding="utf-8")

    db_path = root / ".nexgraph" / "graph.db"
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = open_graph_db(db_path)
    store = GraphStore(conn)
    store.init_project(root.name, False)
    run_id = store.begin_run()
    store.add_file(run_id, FileRec(rel_path="client.ts", language="typescript", size=60, mtime=1, sha256="1" * 64))
    store.add_file(run_id, FileRec(rel_path="server.ts", language="typescript", size=80, mtime=1, sha256="2" * 64))

    caller_id = "client.ts::fetchOrders#function"
    route_id = "server.ts::__route__GET__/api/orders#route"
    handler_id = "server.ts::getOrders#function"
    db_id = "server.ts::loadDb#function"
    store.add_nodes([
        Node(id="client.ts#file", kind=NodeKind.FILE, label="client.ts", qualified_name="client.ts", file="client.ts"),
        Node(id="server.ts#file", kind=NodeKind.FILE, label="server.ts", qualified_name="server.ts", file="server.ts"),
        Node(id=caller_id, kind=NodeKind.FUNCTION, label="fetchOrders", qualified_name="client.fetchOrders",
             file="client.ts", line_start=1, line_end=1),
        Node(id=route_id, kind=NodeKind.ROUTE, label="GET /api/orders", qualified_name="__route__GET__/api/orders",
             file="server.ts", line_start=1, line_end=1),
        Node(id=handler_id, kind=NodeKind.FUNCTION, label="getOrders", qualified_name="server.getOrders",
             file="server.ts", line_start=1, line_end=1),
        Node(id=db_id, kind=NodeKind.FUNCTION, label="loadDb", qualified_name="server.loadDb",
             file="server.ts", line_start=2, line_end=2),
    ])
    store.add_edges([
        Edge(source=caller_id, target=route_id, type=EdgeType.HTTP_CALLS,
             confidence=Confidence.INFERRED, confidence_score=0.9, origin=Origin.RESOLVER, line=1),
        Edge(source=handler_id, target=route_id, type=EdgeType.HANDLES,
             confidence=Confidence.EXTRACTED, origin=Origin.AST, line=1),
        Edge(source=handler_id, target=db_id, type=EdgeType.CALLS,
             confidence=Confidence.EXTRACTED, origin=Origin.AST, line=1),
    ])
    store.set_run_state(run_id, "hoan_tat")
    rebuild_flows(store, root)
    flow_row = conn.execute(
        "SELECT ma_luong FROM luong WHERE ma_nut_vao = ?", (store.pk_of(caller_id),)
    ).fetchone()
    flow_id = int(flow_row[0]) if flow_row else None
    conn.close()

    server = build_server(root, None)

    # get_impact: include_http=True lan ngược handler -> client caller; include_http=False thì không.
    imp_with_http = payload(call(server, "get_impact", {"node_id": handler_id, "include_http": True}))
    assert caller_id in {i["node"]["id"] for i in imp_with_http["impacted"]}

    imp_no_http = payload(call(server, "get_impact", {"node_id": handler_id, "include_http": False}))
    assert caller_id not in {i["node"]["id"] for i in imp_no_http["impacted"]}

    # trace_flow(entry=...): include_http=True băng qua route tới handler + loadDb; False dừng ở caller.
    tr_with_http = payload(call(server, "trace_flow", {"entry": caller_id, "include_http": True}))
    tr_with_ids = [s["node"]["id"] for s in tr_with_http["steps"]]
    assert handler_id in tr_with_ids and db_id in tr_with_ids

    tr_no_http = payload(call(server, "trace_flow", {"entry": caller_id, "include_http": False}))
    assert [s["node"]["id"] for s in tr_no_http["steps"]] == [caller_id]

    if flow_id is not None:
        fl_with = payload(call(server, "trace_flow", {"flow_id": flow_id, "include_http": True}))
        fl_without = payload(call(server, "trace_flow", {"flow_id": flow_id, "include_http": False}))
        assert handler_id in [s["node"]["id"] for s in fl_with["steps"]]
        assert [s["node"]["id"] for s in fl_without["steps"]] == [caller_id]


def test_get_architecture_delta_and_verify_changes_are_read_only_and_enforced(tmp_path):
    root, db_path = _seed_project(tmp_path, exclude=["secret/**"])
    conn = open_graph_db(db_path)
    base_view = ArchView(
        parent=None,
        blocks=[
            Block("dir:a", "a", "directory", 1, 1, True),
            Block("dir:b", "b", "directory", 1, 1, True),
        ],
        links=[Link("dir:a", "dir:b", 1, {"IMPORTS": 1})],
    )
    head_view = ArchView(
        parent=None,
        blocks=[
            Block("dir:a", "a", "directory", 1, 1, True),
            Block("dir:b", "b", "directory", 1, 1, True),
        ],
        links=[
            Link("dir:a", "dir:b", 1, {"IMPORTS": 1}),
            Link("dir:b", "dir:a", 1, {"IMPORTS": 1}),
        ],
    )
    sha_base = "1" * 40
    sha_head = "2" * 40
    now = int(time.time())
    conn.execute(
        "INSERT INTO anh_chup_kien_truc (commit_sha, tao_luc, kien_truc_json) VALUES (?, ?, ?)",
        (sha_base, now - 10, arch_view_to_json(base_view, sha_base)),
    )
    conn.execute(
        "INSERT INTO anh_chup_kien_truc (commit_sha, tao_luc, kien_truc_json) VALUES (?, ?, ?)",
        (sha_head, now, arch_view_to_json(head_view, sha_head)),
    )
    conn.commit()
    conn.close()

    server = build_server(root, None)
    tools = _list_tools(server)
    assert tools["get_architecture_delta"].annotations.readOnlyHint is True
    assert tools["verify_changes"].annotations.readOnlyHint is True

    delta = payload(call(server, "get_architecture_delta", {"base": sha_base, "head": sha_head}))
    assert delta["new_cycle_link"] is True
    assert len(delta["new_reverse_links"]) == 1
    assert delta["summary"]["new_cycle_links"] >= 1

    verify = payload(call(server, "verify_changes", {"files": ["a.py"], "include_http": True}))
    assert verify["status"] in ("pass", "warn", "fail")
    assert set(verify) >= {
        "ok", "status", "elapsed_ms", "structural_delta", "lsp_diagnostics",
        "architecture_rules", "targeted_tests", "risk_summary",
    }

    # Truyền tệp bị chặn vào verify_changes -> bị từ chối bởi SourcePolicy.
    denied = call(server, "verify_changes", {"files": ["secret/vault.py"]})
    assert denied.isError is True


def test_remember_supersedes_and_recall_bitemporal_history_and_needs_review(tmp_path):
    root, db_path = _seed_project(tmp_path)
    server = build_server(root, None)

    tools = _list_tools(server)
    assert tools["remember"].annotations.readOnlyHint is False
    assert tools["recall"].annotations.readOnlyHint is True

    nid = "a.py::fn_a#function"
    m1 = payload(call(server, "remember", {
        "kind": "decision",
        "text": "Dùng Redis làm bộ đệm tạm",
        "node_ids": [nid],
    }))
    assert m1["created"] is True and m1["trang_thai"] == "hieu_luc"

    m2 = payload(call(server, "remember", {
        "kind": "decision",
        "text": "Chuyển sang SQLite WAL cục bộ",
        "node_ids": [nid],
        "supersedes_id": m1["id"],
    }))
    assert m2["created"] is True and m2["id"] != m1["id"]

    active = payload(call(server, "recall", {"node_id": nid, "include_history": False}))
    assert [m["id"] for m in active["memories"]] == [m2["id"]]
    assert active["memories"][0]["needs_review"] is False

    history = payload(call(server, "recall", {"node_id": nid, "include_history": True}))
    by_id = {m["id"]: m for m in history["memories"]}
    assert set(by_id) == {m1["id"], m2["id"]}
    assert by_id[m1["id"]]["trang_thai"] == "het_hieu_luc"
    assert by_id[m1["id"]]["superseded_by"] == m2["id"]

    # Khi nút neo đổi sau refresh -> reconcile đánh dấu `can_ra_lai` (`needs_review=True`).
    conn = open_graph_db(db_path)
    reconcile_memory_on_refresh(conn, changed_ids=[nid], deleted_ids=[])
    conn.commit()
    conn.close()

    reviewed = payload(call(server, "recall", {"node_id": nid}))
    assert len(reviewed["memories"]) == 1
    assert reviewed["memories"][0]["id"] == m2["id"]
    assert reviewed["memories"][0]["trang_thai"] == "can_ra_lai"
    assert reviewed["memories"][0]["needs_review"] is True
