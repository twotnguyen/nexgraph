"""Wave 3: thứ tự đọc topo tất định (execution/build) + enrichment cộng đồng ở contracts."""
from __future__ import annotations

import time

import pytest

from nexgraph_engine.analysis.query.contracts import get_node_json
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.analysis.query.topo import topo_json
from nexgraph_engine.core.ids import file_node_id, membership_signature, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node

PROJECT_ID = "00000000-0000-0000-0000-0000000000a1"


def _store(tmp_path, *, files, edges=(), symbols=(), symbol_edges=(), file_nodes=True,
           test_files=(), communities=None, db_name="graph.db"):
    conn = open_graph_db(tmp_path / db_name)
    store = GraphStore(conn)
    store.init_project("demo", False, project_id=PROJECT_ID)
    run = store.begin_run(files_total=len(files))
    for i, rel in enumerate(files):
        store.add_file(run, FileRec(rel, "python", 100, 1, f"{i:064x}", is_test=rel in test_files))
    if file_nodes:
        store.add_nodes([
            Node(file_node_id(r), NodeKind.FILE, r.rsplit("/", 1)[-1], r, file=r, is_test=r in test_files)
            for r in files
        ])
    if symbols:
        store.add_nodes([
            Node(node_id(rel, qname, kind), kind, qname, qname, file=rel, line_start=1, line_end=3)
            for rel, qname, kind in symbols
        ])
    if edges:
        store.insert_edges([
            Edge(file_node_id(a), file_node_id(b), EdgeType.IMPORTS, line=1) for a, b in edges
        ])
    if symbol_edges:
        store.insert_edges([
            Edge(node_id(a[0], a[1], a[2]), node_id(b[0], b[1], b[2]), EdgeType.CALLS, line=1)
            for a, b in symbol_edges
        ])
    cids: dict[str, int] = {}
    for name, members in communities or []:
        cids[name] = store.add_community(name, 0.9, list(members))
    store.set_run_state(run, "hoan_tat", files_done=len(files), files_total=len(files))
    store.commit()
    return conn, store, cids


@pytest.fixture
def linear(tmp_path):
    conn, store, _ = _store(
        tmp_path, files=["a.py", "b.py", "c.py", "d.py"],
        edges=[("a.py", "b.py"), ("b.py", "c.py"), ("c.py", "d.py")])
    yield store
    conn.close()


def _ids(body: dict) -> list[str]:
    return [it["id"] for it in body["items"]]


def test_linear_execution_and_build_are_reversed(linear):
    exe = topo_json(linear, order="execution")
    assert exe["order"] == "execution" and exe["total"] == 4 and exe["truncated"] is False
    assert exe["scc_count"] == 0
    assert _ids(exe) == [file_node_id(f) for f in ("a.py", "b.py", "c.py", "d.py")]
    assert [it["depth"] for it in exe["items"]] == [0, 1, 2, 3]
    assert all(it["in_cycle"] is False and it["scc_id"] is None for it in exe["items"])
    assert set(exe["items"][0]) == {"id", "label", "kind", "file", "depth", "in_cycle", "scc_id"}
    assert exe["items"][0]["kind"] == "file" and exe["items"][0]["file"] == "a.py"

    build = topo_json(linear, order="build")
    assert _ids(build) == list(reversed(_ids(exe)))


def test_cycle_scc_fields(tmp_path):
    conn, store, _ = _store(
        tmp_path, files=["a.py", "b.py", "c.py", "d.py"],
        edges=[("d.py", "a.py"), ("a.py", "b.py"), ("b.py", "c.py"), ("c.py", "a.py")])
    try:
        exe = topo_json(store, order="execution")
        assert exe["scc_count"] == 1 and exe["total"] == 4
        by_id = {it["id"]: it for it in exe["items"]}
        assert by_id[file_node_id("d.py")]["in_cycle"] is False
        assert by_id[file_node_id("d.py")]["scc_id"] is None
        assert by_id[file_node_id("d.py")]["depth"] == 0
        for rel in ("a.py", "b.py", "c.py"):
            item = by_id[file_node_id(rel)]
            assert item["in_cycle"] is True and item["scc_id"] == 0 and item["depth"] == 1
        # Trong SCC, thứ tự tất định theo (label, id).
        cycle_ids = [i for i in _ids(exe) if by_id[i]["in_cycle"]]
        assert cycle_ids == [file_node_id(f) for f in ("a.py", "b.py", "c.py")]
        build = topo_json(store, order="build")
        assert _ids(build) == list(reversed(_ids(exe)))
        assert {it["scc_id"] for it in build["items"] if it["in_cycle"]} == {0}
    finally:
        conn.close()


def test_scope_file_fallback_to_symbols_and_explicit_symbol_scope(tmp_path):
    fa = ("a.py", "fa", NodeKind.FUNCTION)
    gb = ("b.py", "gb", NodeKind.FUNCTION)
    conn, store, _ = _store(tmp_path, files=["a.py", "b.py"], file_nodes=False,
                            symbols=[fa, gb], symbol_edges=[(fa, gb)])
    try:
        fallback = topo_json(store, scope="file")
        assert fallback["total"] == 2
        assert _ids(fallback) == [node_id("a.py", "fa", NodeKind.FUNCTION),
                                  node_id("b.py", "gb", NodeKind.FUNCTION)]
        assert all(it["kind"] == "function" for it in fallback["items"])
        explicit = topo_json(store, scope="symbol", order="build")
        assert _ids(explicit) == list(reversed(_ids(fallback)))
    finally:
        conn.close()


def test_include_tests_filter(tmp_path):
    conn, store, _ = _store(
        tmp_path, files=["a.py", "tests/test_a.py"], test_files={"tests/test_a.py"},
        edges=[("a.py", "tests/test_a.py")])
    try:
        default = topo_json(store)
        assert _ids(default) == [file_node_id("a.py")] and default["total"] == 1
        with_tests = topo_json(store, include_tests=True)
        assert with_tests["total"] == 2
        assert _ids(with_tests) == [file_node_id("a.py"), file_node_id("tests/test_a.py")]
    finally:
        conn.close()


def test_limit_truncated_and_validation(linear):
    body = topo_json(linear, limit=2)
    assert len(body["items"]) == 2 and body["total"] == 4 and body["truncated"] is True
    with pytest.raises(ValueError):
        topo_json(linear, order="sideways")  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        topo_json(linear, limit=0)


def test_deterministic_across_runs_and_insertion_order(tmp_path):
    files = ["a.py", "b.py", "c.py", "d.py"]
    edges = [("a.py", "b.py"), ("a.py", "c.py"), ("b.py", "d.py"), ("c.py", "d.py")]
    conn1, store1, _ = _store(tmp_path, files=files, edges=edges, db_name="one.db")
    conn2, store2, _ = _store(tmp_path, files=list(reversed(files)), edges=list(reversed(edges)),
                              db_name="two.db")
    try:
        first = topo_json(store1)
        assert first == topo_json(store1)
        assert first == topo_json(store2)
        assert [it["label"] for it in first["items"]] == ["a.py", "b.py", "c.py", "d.py"]
        assert [it["depth"] for it in first["items"]] == [0, 1, 1, 2]
    finally:
        conn1.close()
        conn2.close()


def test_source_policy_excludes_blocked_nodes(tmp_path):
    root = tmp_path / "proj"
    root.mkdir()
    for rel in ("a.py", "b.py", "c.py"):
        (root / rel).write_text("x = 1\n", encoding="utf-8")
    conn, store, _ = _store(tmp_path, files=["a.py", "b.py", "c.py"],
                            edges=[("a.py", "b.py"), ("b.py", "c.py")])
    try:
        body = topo_json(store, source=SourcePolicy(root, ["b.py"]))
        assert _ids(body) == [file_node_id("a.py"), file_node_id("c.py")]
        assert body["total"] == 2
        assert [it["depth"] for it in body["items"]] == [0, 0]
    finally:
        conn.close()


def test_node_json_community_enrichment_and_masking(tmp_path):
    root = tmp_path / "proj"
    root.mkdir()
    for rel in ("a.py", "b.py"):
        (root / rel).write_text("x = 1\n", encoding="utf-8")
    conn, store, cids = _store(tmp_path, files=["a.py", "b.py"],
                               communities=[("Cụm gốc", ["a.py", "b.py"])])
    try:
        cid = cids["Cụm gốc"]
        sig = membership_signature(["a.py", "b.py"])
        conn.execute(
            "INSERT INTO nhan_cum (cum_id, ten, chu_ky_thanh_vien, nguon, tao_luc) VALUES (?, ?, ?, 'llm', ?)",
            (str(cid), "Nhãn AI", sig, int(time.time())))
        store.commit()

        plain = get_node_json(store, file_node_id("a.py"))
        assert plain["community_id"] == cid and plain["community_label"] == "Nhãn AI"
        assert plain["community"] is None  # khoá cũ giữ nguyên

        masked = get_node_json(store, file_node_id("a.py"), source=SourcePolicy(root, ["b.py"]))
        assert masked["community_id"] == cid and masked["community_label"] is None
    finally:
        conn.close()


def test_topo_route(api, copy_fixture):
    root = copy_fixture("bookstore_app")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    body = api.get(f"/v1/projects/{pid}/topo?order=execution&limit=5").json()
    assert body["order"] == "execution" and 0 < len(body["items"]) <= 5
    assert body["total"] >= len(body["items"]) and body["scc_count"] >= 0
    assert set(body["items"][0]) == {"id", "label", "kind", "file", "depth", "in_cycle", "scc_id"}
    assert api.get(f"/v1/projects/{pid}/topo?order=sideways").status_code == 400
    assert api.get(f"/v1/projects/{pid}/topo?limit=0").status_code == 400
    assert api.get(f"/v1/projects/{pid}/topo?limit=2001").status_code == 400
