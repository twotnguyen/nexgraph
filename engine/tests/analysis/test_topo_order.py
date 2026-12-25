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


def test_goal_based_reading_order_rankings_and_source_policy(tmp_path):
    """A02: learn (README/entry), debug (lỗi phân tích/hotspot), modify (callers + TESTED_BY), tôn trọng SourcePolicy."""
    root = tmp_path / "goal_proj"
    root.mkdir()
    for rel in ("README.md", "app.py", "service.py", "broken.py", "leaf.py", "tests/test_service.py", "secrets/hidden.py"):
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("# x\n", encoding="utf-8")

    conn = open_graph_db(tmp_path / "goal.db")
    store = GraphStore(conn)
    try:
        store.init_project("goal_demo", False, project_id=PROJECT_ID)
        run = store.begin_run(files_total=7)
        files = [
            "README.md", "app.py", "service.py", "broken.py",
            "leaf.py", "tests/test_service.py", "secrets/hidden.py",
        ]
        for i, rel in enumerate(files):
            lang = "markdown" if rel.endswith(".md") else "python"
            store.add_file(run, FileRec(rel, lang, 100, 1, f"{i:064x}", is_test=rel.startswith("tests/")))
        store.add_nodes([
            Node(node_id("README.md", "Overview", NodeKind.DOCUMENT), NodeKind.DOCUMENT, "Overview", "Overview", file="README.md", line_start=1, line_end=5),
            Node(node_id("app.py", "main", NodeKind.FUNCTION), NodeKind.FUNCTION, "main", "app.main", file="app.py", line_start=1, line_end=5),
            Node(node_id("service.py", "process", NodeKind.FUNCTION), NodeKind.FUNCTION, "process", "service.process", file="service.py", line_start=1, line_end=8),
            Node(node_id("broken.py", "faulty", NodeKind.FUNCTION), NodeKind.FUNCTION, "faulty", "broken.faulty", file="broken.py", line_start=1, line_end=5),
            Node(node_id("leaf.py", "helper", NodeKind.FUNCTION), NodeKind.FUNCTION, "helper", "leaf.helper", file="leaf.py", line_start=1, line_end=4),
            Node(node_id("tests/test_service.py", "test_process", NodeKind.TEST), NodeKind.TEST, "test_process", "test_service.test_process", file="tests/test_service.py", line_start=1, line_end=4, is_test=True),
            Node(node_id("secrets/hidden.py", "secret_fn", NodeKind.FUNCTION), NodeKind.FUNCTION, "secret_fn", "hidden.secret_fn", file="secrets/hidden.py", line_start=1, line_end=4),
        ])
        main_id = node_id("app.py", "main", NodeKind.FUNCTION)
        proc_id = node_id("service.py", "process", NodeKind.FUNCTION)
        faulty_id = node_id("broken.py", "faulty", NodeKind.FUNCTION)
        helper_id = node_id("leaf.py", "helper", NodeKind.FUNCTION)
        test_id = node_id("tests/test_service.py", "test_process", NodeKind.TEST)
        secret_id = node_id("secrets/hidden.py", "secret_fn", NodeKind.FUNCTION)
        store.insert_edges([
            Edge(main_id, proc_id, EdgeType.CALLS, line=2),
            Edge(proc_id, helper_id, EdgeType.CALLS, line=3),
            Edge(proc_id, test_id, EdgeType.TESTED_BY),
            Edge(secret_id, proc_id, EdgeType.CALLS, line=2),
        ])
        # Gắn lỗi phân tích vào broken.py + tham chiếu chưa phân giải cho faulty
        broken_tep = conn.execute("SELECT ma_tep FROM tep WHERE duong_dan_tuong_doi = 'broken.py'").fetchone()[0]
        conn.execute("INSERT INTO loi_phan_tich (ma_tep, loai, chi_tiet) VALUES (?, 'parse_partial', '{\"error_line\": 3}')", (broken_tep,))
        faulty_pk = store.pk_of(faulty_id)
        conn.execute(
            "INSERT INTO tham_chieu_chua_phan_giai (ma_nut_nguon, ten_tham_chieu, loai_tham_chieu, dong, cot, trang_thai)"
            " VALUES (?, 'missing_dep', 'CALLS', 2, 4, 'that_bai')",
            (faulty_pk,),
        )
        store.set_run_state(run, "hoan_tat", files_done=7, files_total=7)
        store.commit()

        policy = SourcePolicy(root, ["secrets/**"])

        learn = topo_json(store, scope="symbol", goal="learn", source=policy)
        assert learn["goal"] == "learn"
        learn_ids = [it["id"] for it in learn["items"]]
        assert secret_id not in learn_ids
        assert learn_ids[0] == node_id("README.md", "Overview", NodeKind.DOCUMENT)
        assert main_id in learn_ids[:2]
        assert all(it["rationale"] and isinstance(it["score"], float) for it in learn["items"])

        debug = topo_json(store, scope="symbol", goal="debug", source=policy)
        debug_ids = [it["id"] for it in debug["items"]]
        assert secret_id not in debug_ids
        assert debug_ids[0] == faulty_id
        assert "parse_partial" in debug["items"][0]["rationale"]

        modify = topo_json(store, scope="symbol", goal="modify", source=policy)
        modify_ids = [it["id"] for it in modify["items"]]
        assert secret_id not in modify_ids
        assert modify_ids[0] == proc_id
        assert "TESTED_BY" in modify["items"][0]["rationale"]
        # Giữ nguyên canonical node IDs giữa các mục tiêu
        assert set(modify_ids) <= {
            node_id("README.md", "Overview", NodeKind.DOCUMENT),
            main_id, proc_id, faulty_id, helper_id,
        }
        assert topo_json(store, scope="symbol", goal="modify", source=policy) == modify
    finally:
        conn.close()


def test_goal_based_get_reading_order_mcp_and_http(api, indexed_flow):
    """Kiểm thử MCP `get_reading_order(goal=..., flow_id=...)` và HTTP `/topo?goal=...` tôn trọng SourcePolicy."""
    import sys
    from pathlib import Path

    iface_dir = str(Path(__file__).resolve().parents[1] / "interfaces")
    if iface_dir not in sys.path:
        sys.path.insert(0, iface_dir)
    from nexgraph_engine.interfaces.mcp.server import build_server
    from support import call, payload

    root, app_dir = indexed_flow
    pid = api.get("/v1/projects").json()[0]["project_id"]
    flows = api.get(f"/v1/projects/{pid}/flows").json()["flows"]
    flow_id = int(flows[0]["id"])

    # HTTP /topo với goal và flow_id
    http_learn = api.get(f"/v1/projects/{pid}/topo", params={"goal": "learn", "scope": "symbol", "flow_id": flow_id})
    assert http_learn.status_code == 200, http_learn.text
    learn_body = http_learn.json()
    assert learn_body["goal"] == "learn" and learn_body["flow_id"] == flow_id
    assert len(learn_body["items"]) >= 2
    assert all(it["rationale"] for it in learn_body["items"])

    bad_goal = api.get(f"/v1/projects/{pid}/topo", params={"goal": "unknown"})
    assert bad_goal.status_code == 400

    # MCP get_reading_order (tương thích ngược mặc định + goal + flow_id + SourcePolicy)
    srv = build_server(root, app_dir)
    default_res = payload(call(srv, "get_reading_order", {"order": "execution", "limit": 10}))
    assert default_res["order"] == "execution" and "goal" not in default_res

    goal_res = payload(call(srv, "get_reading_order", {"goal": "modify", "flow_id": flow_id}))
    assert goal_res["goal"] == "modify" and goal_res["flow_id"] == flow_id
    assert len(goal_res["items"]) >= 1
    assert all(it["rationale"] for it in goal_res["items"])

    # Kiểm tra SourcePolicy trên get_reading_order khi thêm .gitignore chặn app.py
    (root / ".gitignore").write_text("app.py\n", encoding="utf-8")
    blocked_res = payload(call(srv, "get_reading_order", {"goal": "learn"}))
    assert all(it["file"] != "app.py" for it in blocked_res["items"])


def test_a02_learn_penalizes_private_and_dunder_helpers_below_main_and_public_api(tmp_path):
    """A02: Trong goal='learn', helper bắt đầu bằng '_' hoặc dunder (trừ __main__) luôn xếp sau main và public API."""
    root = tmp_path / "markitdown_like"
    root.mkdir()
    for rel in ("lib.py", "__main__.py"):
        (root / rel).write_text("# x\n", encoding="utf-8")

    conn = open_graph_db(tmp_path / "a02.db")
    store = GraphStore(conn)
    try:
        store.init_project("a02_lib", False, project_id=PROJECT_ID)
        run = store.begin_run(files_total=2)
        store.add_file(run, FileRec("lib.py", "python", 200, 1, "a" * 64))
        store.add_file(run, FileRec("__main__.py", "python", 100, 1, "b" * 64))

        n_dunder_main = node_id("__main__.py", "__main__", NodeKind.FUNCTION)
        n_pub_cls = node_id("lib.py", "MarkItDown", NodeKind.CLASS)
        n_pub_fn = node_id("lib.py", "convert", NodeKind.FUNCTION)
        n_priv_root = node_id("lib.py", "_convert_picture_to_markdown", NodeKind.FUNCTION)
        n_dunder_helper = node_id("lib.py", "__unicode__", NodeKind.METHOD)
        n_cls_priv = node_id("lib.py", "MarkItDown._internal_step", NodeKind.METHOD)
        store.add_nodes([
            Node(n_dunder_main, NodeKind.FUNCTION, "__main__", "__main__.__main__", file="__main__.py", line_start=1, line_end=3),
            Node(n_pub_cls, NodeKind.CLASS, "MarkItDown", "lib.MarkItDown", file="lib.py", line_start=1, line_end=20),
            Node(n_pub_fn, NodeKind.FUNCTION, "convert", "lib.convert", file="lib.py", line_start=21, line_end=30),
            Node(n_priv_root, NodeKind.FUNCTION, "_convert_picture_to_markdown", "lib._convert_picture_to_markdown", file="lib.py", line_start=31, line_end=40),
            Node(n_dunder_helper, NodeKind.METHOD, "__unicode__", "lib.__unicode__", file="lib.py", line_start=41, line_end=45),
            Node(n_cls_priv, NodeKind.METHOD, "MarkItDown._internal_step", "lib.MarkItDown._internal_step", file="lib.py", line_start=10, line_end=15),
        ])
        store.insert_edges([
            Edge(n_dunder_main, n_pub_fn, EdgeType.CALLS, line=2),
            Edge(n_pub_fn, n_pub_cls, EdgeType.CALLS, line=22),
            Edge(n_pub_fn, n_dunder_helper, EdgeType.CALLS, line=23),
            Edge(n_pub_cls, n_dunder_helper, EdgeType.CALLS, line=12),
        ])
        # Ngay cả khi _convert_picture_to_markdown được gắn làm root flow trong luong, vẫn phải xếp sau public API
        priv_pk = store.pk_of(n_priv_root)
        conn.execute(
            "INSERT INTO luong (ma_nut_vao, ten, loai_vao, mo_ta_vao, so_buoc, so_tep, do_sau, diem)"
            " VALUES (?, '_convert_picture_to_markdown', 'root', NULL, 2, 1, 1, 0.9)",
            (priv_pk,),
        )
        store.set_run_state(run, "hoan_tat", files_done=2, files_total=2)
        store.commit()

        learn = topo_json(store, scope="symbol", goal="learn")
        rank = {it["id"]: idx for idx, it in enumerate(learn["items"])}
        assert rank[n_dunder_main] < rank[n_pub_cls]
        assert rank[n_pub_cls] < rank[n_priv_root]
        assert rank[n_pub_fn] < rank[n_priv_root]
        assert rank[n_pub_fn] < rank[n_dunder_helper]
        assert rank[n_pub_fn] < rank[n_cls_priv]
    finally:
        conn.close()


def test_b06_g014_scc_condensation_build_vs_execution_and_module_scope(tmp_path):
    """B06: fixture A->B, B->C, C->A (type_only), A->D, D->C, E cô lập — co SCC, bỏ type_only cho build/execution & scope=module."""
    conn = open_graph_db(tmp_path / "b06.db")
    store = GraphStore(conn)
    try:
        store.init_project("b06", False, project_id=PROJECT_ID)
        files = ["mod_a/a.py", "mod_b/b.py", "mod_c/c.py", "mod_d/d.py", "mod_e/e.py"]
        run = store.begin_run(files_total=len(files))
        for i, rel in enumerate(files):
            store.add_file(run, FileRec(rel, "python", 10, 1, f"{i:064x}"))
        store.add_nodes([
            Node(file_node_id(rel), NodeKind.FILE, rel.rsplit("/", 1)[-1], rel, file=rel) for rel in files
        ])
        a, b, c, d, e = (file_node_id(rel) for rel in files)
        store.insert_edges([
            Edge(a, b, EdgeType.IMPORTS, subtype="runtime", line=1),
            Edge(b, c, EdgeType.IMPORTS, subtype="runtime", line=2),
            Edge(c, a, EdgeType.IMPORTS, subtype="type_only", line=3),
            Edge(a, d, EdgeType.IMPORTS, subtype="runtime", line=4),
            Edge(d, c, EdgeType.IMPORTS, subtype="runtime", line=5),
        ])
        store.set_run_state(run, "hoan_tat", files_done=len(files), files_total=len(files))
        store.commit()

        # 1. Có C->A type_only: A,B,C,D tạo 1 SCC (không mất E, cùng depth=0, không sinh thứ tự giả bên trong SCC)
        with_cycle = topo_json(store, order="execution")
        assert with_cycle["scc_count"] == 1
        assert with_cycle["total"] == 5
        assert e in _ids(with_cycle)
        assert with_cycle["sccs"] == [{"scc_id": 0, "nodes": [a, b, c, d], "size": 4, "depth": 0}]
        assert all(it["depth"] == 0 for it in with_cycle["items"])

        # 2. Bỏ cạnh type_only -> hết SCC; build đặt C trước B, D và B, D trước A; execution đảo hướng, giữ nguyên depth
        build = topo_json(store, direction="build", exclude_type_only=True)
        assert build["order"] == "build" and build["direction"] == "build"
        assert build["scc_count"] == 0
        build_pos = {it["id"]: idx for idx, it in enumerate(build["items"])}
        assert e in build_pos
        assert build_pos[c] < build_pos[b] < build_pos[a]
        assert build_pos[c] < build_pos[d] < build_pos[a]

        exe = topo_json(store, direction="execution", exclude_type_only=True)
        assert _ids(exe) == list(reversed(_ids(build)))
        depth_exe = {it["id"]: it["depth"] for it in exe["items"]}
        depth_build = {it["id"]: it["depth"] for it in build["items"]}
        assert depth_exe == depth_build == {a: 0, b: 1, d: 1, c: 2, e: 0}

        # 3. scope="module": gom theo thư mục module, giữ nguyên E cô lập
        mod_build = topo_json(store, scope="module", direction="build", exclude_type_only=True)
        assert mod_build["scope"] == "module"
        assert mod_build["total"] == 5
        mod_pos = {it["id"]: idx for idx, it in enumerate(mod_build["items"])}
        assert "mod:mod_e" in mod_pos
        assert mod_pos["mod:mod_c"] < mod_pos["mod:mod_b"] < mod_pos["mod:mod_a"]
        assert mod_pos["mod:mod_c"] < mod_pos["mod:mod_d"] < mod_pos["mod:mod_a"]
    finally:
        conn.close()


def test_g014_ts_import_type_and_exclude_edges_in_topo_http_and_mcp(api, tmp_path, index_project):
    """G014: topo_json(exclude_type_only=True) cắt được TS import type (`imports.gid`); /topo & get_reading_order hỗ trợ exclude_edges."""
    import sys
    from pathlib import Path

    iface_dir = str(Path(__file__).resolve().parents[1] / "interfaces")
    if iface_dir not in sys.path:
        sys.path.insert(0, iface_dir)
    from nexgraph_engine.interfaces.mcp.server import build_server
    from support import call, payload

    root = tmp_path / "ts_topo_proj"
    (root / "src").mkdir(parents=True)
    (root / "src" / "A.ts").write_text(
        "import { bVal } from './B';\nexport interface AType { id: string; }\nexport function aFn() { return bVal(); }\n",
        encoding="utf-8",
    )
    (root / "src" / "B.ts").write_text(
        "import { cVal } from './C';\nexport function bVal() { return cVal(); }\n",
        encoding="utf-8",
    )
    (root / "src" / "C.ts").write_text(
        "import type { AType } from './A';\nexport function cVal() { return 1; }\nexport function useA(x: AType) { return x.id; }\n",
        encoding="utf-8",
    )

    store, _, _ = index_project(root)
    with_cycle = topo_json(store, scope="file", direction="build", root=root)
    assert with_cycle["scc_count"] == 1

    cut_type = topo_json(store, scope="file", direction="build", exclude_type_only=True, root=root)
    assert cut_type["scc_count"] == 0
    pos = {it["file"]: idx for idx, it in enumerate(cut_type["items"])}
    assert pos["src/C.ts"] < pos["src/B.ts"] < pos["src/A.ts"]

    # Cắt mô phỏng qua exclude_edges trực tiếp
    cut_manual = topo_json(
        store,
        scope="file",
        direction="build",
        exclude_edges=[["src/C.ts", "src/A.ts"]],
        root=root,
    )
    assert cut_manual["scc_count"] == 0
    assert _ids(cut_manual) == _ids(cut_type)

    # Kiểm qua HTTP /topo và MCP get_reading_order
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    http_type = api.get(
        f"/v1/projects/{pid}/topo",
        params={"scope": "file", "direction": "build", "exclude_type_only": "true"},
    )
    assert http_type.status_code == 200 and http_type.json()["scc_count"] == 0

    http_excl = api.get(
        f"/v1/projects/{pid}/topo",
        params={"scope": "file", "direction": "build", "exclude_edges": "src/C.ts->src/A.ts"},
    )
    assert http_excl.status_code == 200 and http_excl.json()["scc_count"] == 0

    srv = build_server(root, tmp_path / "appdata_ts_topo")
    mcp_excl = payload(call(srv, "get_reading_order", {
        "scope": "file",
        "direction": "build",
        "exclude_edges": [["src/C.ts", "src/A.ts"]],
    }))
    assert mcp_excl["scc_count"] == 0
    mcp_pos = {it["file"]: idx for idx, it in enumerate(mcp_excl["items"])}
    assert mcp_pos["src/C.ts"] < mcp_pos["src/B.ts"] < mcp_pos["src/A.ts"]
