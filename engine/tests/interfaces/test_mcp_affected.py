"""Kiểm thử MCP tool #12 `affected` trên SQLite: hạt giống, lọc quan hệ, hub, SourcePolicy và ghi đè arity Java."""
from __future__ import annotations

import json
from pathlib import Path

from nexgraph_engine.analysis.query.affected import affected_query, parse_signature_params
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.interfaces.mcp.server import build_server
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node
from support import call, payload


def _build_java_override_store(tmp_path: Path) -> GraphStore:
    conn = open_graph_db(tmp_path / "java_override.db")
    store = GraphStore(conn)
    store.init_project("java-demo", False)
    run_id = store.begin_run()
    store.add_file(run_id, FileRec(rel_path="src/Base.java", language="java", size=100, mtime=1, sha256="a" * 64))
    store.add_file(run_id, FileRec(rel_path="src/Sub.java", language="java", size=100, mtime=1, sha256="b" * 64))
    store.add_file(run_id, FileRec(rel_path="src/Caller.java", language="java", size=100, mtime=1, sha256="c" * 64))

    nodes = [
        Node("src/Base.java#file", NodeKind.FILE, "Base.java", "src/Base.java", "java", "src/Base.java", 1, 20),
        Node("src/Base.java::Base#class", NodeKind.CLASS, "Base", "src/Base.java::Base", "java", "src/Base.java", 1, 20),
        Node("src/Base.java::Base.run_0#method", NodeKind.METHOD, "run", "src/Base.java::Base.run", "java", "src/Base.java", 3, 5, signature="void run()"),
        Node("src/Base.java::Base.run_int#method", NodeKind.METHOD, "run", "src/Base.java::Base.run", "java", "src/Base.java", 7, 9, signature="void run(int count)"),
        Node("src/Base.java::Base.run_str#method", NodeKind.METHOD, "run", "src/Base.java::Base.run", "java", "src/Base.java", 11, 13, signature="void run(String msg)"),
        Node("src/Base.java::Base.save_gen#method", NodeKind.METHOD, "save", "src/Base.java::Base.save", "java", "src/Base.java", 15, 17, signature="void save(T item)"),
        Node("src/Sub.java#file", NodeKind.FILE, "Sub.java", "src/Sub.java", "java", "src/Sub.java", 1, 20),
        Node("src/Sub.java::Sub#class", NodeKind.CLASS, "Sub", "src/Sub.java::Sub", "java", "src/Sub.java", 1, 20),
        Node("src/Sub.java::Sub.run_int#method", NodeKind.METHOD, "run", "src/Sub.java::Sub.run", "java", "src/Sub.java", 3, 5, signature="void run(int n)"),
        Node("src/Sub.java::Sub.save_str#method", NodeKind.METHOD, "save", "src/Sub.java::Sub.save", "java", "src/Sub.java", 7, 9, signature="void save(String item)"),
        Node("src/Caller.java#file", NodeKind.FILE, "Caller.java", "src/Caller.java", "java", "src/Caller.java", 1, 30),
        Node("src/Caller.java::callZero#method", NodeKind.METHOD, "callZero", "src/Caller.java::callZero", "java", "src/Caller.java", 2, 4),
        Node("src/Caller.java::callInt#method", NodeKind.METHOD, "callInt", "src/Caller.java::callInt", "java", "src/Caller.java", 6, 8),
        Node("src/Caller.java::callStr#method", NodeKind.METHOD, "callStr", "src/Caller.java::callStr", "java", "src/Caller.java", 10, 12),
        Node("src/Caller.java::callSave#method", NodeKind.METHOD, "callSave", "src/Caller.java::callSave", "java", "src/Caller.java", 14, 16),
    ]
    store.add_nodes(nodes)

    edges = [
        Edge("src/Base.java::Base#class", "src/Base.java::Base.run_0#method", EdgeType.CONTAINS),
        Edge("src/Base.java::Base#class", "src/Base.java::Base.run_int#method", EdgeType.CONTAINS),
        Edge("src/Base.java::Base#class", "src/Base.java::Base.run_str#method", EdgeType.CONTAINS),
        Edge("src/Base.java::Base#class", "src/Base.java::Base.save_gen#method", EdgeType.CONTAINS),
        Edge("src/Sub.java::Sub#class", "src/Sub.java::Sub.run_int#method", EdgeType.CONTAINS),
        Edge("src/Sub.java::Sub#class", "src/Sub.java::Sub.save_str#method", EdgeType.CONTAINS),
        Edge("src/Sub.java::Sub#class", "src/Base.java::Base#class", EdgeType.INHERITS, line=1),
        Edge("src/Caller.java::callZero#method", "src/Base.java::Base.run_0#method", EdgeType.CALLS, line=3),
        Edge("src/Caller.java::callInt#method", "src/Base.java::Base.run_int#method", EdgeType.CALLS, line=7),
        Edge("src/Caller.java::callStr#method", "src/Base.java::Base.run_str#method", EdgeType.CALLS, line=11),
        Edge("src/Caller.java::callSave#method", "src/Base.java::Base.save_gen#method", EdgeType.CALLS, line=15),
    ]
    store.add_edges(edges)
    store.set_run_state(run_id, "hoan_tat", files_done=3, files_total=3)
    return store


def test_java_arity_and_erased_type_override_matching(tmp_path):
    assert parse_signature_params("void run(final int a, List<String>... items)", is_java=True) == ["int", "List[]"]
    store = _build_java_override_store(tmp_path)
    try:
        # Sub.run(int) chỉ ghi đè Base.run(int), KHÔNG chạm Base.run() hay Base.run(String).
        res_int = affected_query(store, "src/Sub.java::Sub.run_int#method", relation_filter="calls", depth=2)
        hit_labels = {h["node"]["label"] for h in res_int["hits"]}
        assert hit_labels == {"callInt"}

        # Sub.save(String) ghi đè Base.save(T) nhờ xóa kiểu generic (type erasure).
        res_save = affected_query(store, "src/Sub.java::Sub.save_str#method", relation_filter="calls", depth=2)
        assert {h["node"]["label"] for h in res_save["hits"]} == {"callSave"}
    finally:
        store.conn.close()


def test_mcp_affected_tool_seeds_relations_depth_and_source_policy(api, copy_fixture, tmp_path):
    root = copy_fixture("flow_app")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    server = build_server(root, tmp_path / "appdata")

    # 1. Hạt giống tệp repo.py mở rộng sang thành viên find_user/all_books -> truy ngược về service.py và app.py.
    by_file = payload(call(server, "affected", {"seed": "repo.py", "relation_filter": "calls", "depth": 2}))
    labels_d2 = {h["node"]["label"] for h in by_file["hits"]}
    assert "login_user" in labels_d2 and "login" in labels_d2

    # 2. depth=1 chỉ dừng ở lớp gọi trực tiếp (service.py), chưa lan lên app.py::login.
    d1 = payload(call(server, "affected", {"seed": "repo.py::find_user#function", "relation_filter": "calls", "depth": 1}))
    assert {h["node"]["label"] for h in d1["hits"]} == {"login_user"}

    # 3. Nhiều hạt giống cùng lúc.
    multi = payload(call(server, "affected", {"seed": ["find_user", "all_books"], "relation_filter": "calls", "depth": 1}))
    assert {"login_user", "list_books"} <= {h["node"]["label"] for h in multi["hits"]}

    # 4. SourcePolicy chặn tệp trong .gitignore.
    (root / ".gitignore").write_text("app.py\n", encoding="utf-8")
    filtered = payload(call(server, "affected", {"seed": "repo.py::find_user#function", "relation_filter": "calls", "depth": 2}))
    assert all(h["node"]["file"] != "app.py" for h in filtered["hits"])
    blocked_seed = call(server, "affected", {"seed": "app.py"})
    assert blocked_seed.isError is True


def test_affected_exclude_hubs_percentile(api, tmp_path):
    root = tmp_path / "hub_aff"
    root.mkdir()
    (root / "mod.py").write_text(
        "def target_fn():\n    return 1\n\n\n"
        "def mega_hub():\n    return target_fn()\n\n\n"
        + "\n\n".join(f"def c_{i}():\n    return mega_hub()" for i in range(12))
        + "\n",
        encoding="utf-8",
    )
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    server = build_server(root, tmp_path / "appdata")

    with_hub = payload(call(server, "affected", {"seed": "target_fn", "relation_filter": "calls", "depth": 2}))
    labels = {h["node"]["label"] for h in with_hub["hits"]}
    assert "mega_hub" in labels and "c_0" in labels

    no_hub = payload(call(server, "affected", {
        "seed": "target_fn",
        "relation_filter": "calls",
        "depth": 2,
        "exclude_hubs_percentile": 50,
    }))
    assert all(h["node"]["label"] != "mega_hub" for h in no_hub["hits"])


def _seed_depth_three_project(root: Path, *, with_shortcut: bool = False) -> tuple[Path, dict[str, str]]:
    """Dựng đồ thị A->B->C->D, vòng B<->C, tuỳ chọn A->X->D và nhánh HTTP fe->route<-handler->D."""
    (root / "src").mkdir(parents=True, exist_ok=True)
    (root / "src" / "d.py").write_text("def fn_d(x: int):\n    return x\n", encoding="utf-8")
    (root / "src" / "c.py").write_text(
        "from src.d import fn_d\n\ndef fn_c(v):\n    return fn_d(v)\n",
        encoding="utf-8",
    )
    (root / "src" / "b.py").write_text(
        "from src.c import fn_c\n\ndef fn_b(v):\n    return fn_c(v)\n",
        encoding="utf-8",
    )
    if with_shortcut:
        (root / "src" / "x.py").write_text(
            "from src.d import fn_d\n\ndef fn_x(v):\n    return fn_d(v)\n",
            encoding="utf-8",
        )
        (root / "src" / "a.py").write_text(
            "from src.b import fn_b\nfrom src.x import fn_x\n\ndef fn_a(v):\n    return fn_b(v) + fn_x(v)\n",
            encoding="utf-8",
        )
    else:
        (root / "src" / "a.py").write_text(
            "from src.b import fn_b\n\ndef fn_a(v):\n    return fn_b(v)\n",
            encoding="utf-8",
        )
    ids = {
        "A": node_id("src/a.py", "fn_a", NodeKind.FUNCTION),
        "B": node_id("src/b.py", "fn_b", NodeKind.FUNCTION),
        "C": node_id("src/c.py", "fn_c", NodeKind.FUNCTION),
        "D": node_id("src/d.py", "fn_d", NodeKind.FUNCTION),
        "X": node_id("src/x.py", "fn_x", NodeKind.FUNCTION),
        "FE": node_id("web/page.ts", "loadPage", NodeKind.FUNCTION),
        "ROUTE": node_id("api/ctrl.ts", "__route__GET__/api/d", NodeKind.ROUTE),
        "HANDLER": node_id("api/ctrl.ts", "handleD", NodeKind.METHOD),
    }
    return root, ids


def _populate_depth_three_store(db_path: Path, root: Path, ids: dict[str, str], *, with_shortcut: bool, with_http: bool) -> GraphStore:
    conn = open_graph_db(db_path)
    store = GraphStore(conn)
    store.init_project("g007-d3", False)
    run_id = store.begin_run()
    files = [
        FileRec("src/a.py", "python", 100, 1, "a" * 64),
        FileRec("src/b.py", "python", 100, 1, "b" * 64),
        FileRec("src/c.py", "python", 100, 1, "c" * 64),
        FileRec("src/d.py", "python", 100, 1, "d" * 64),
    ]
    if with_shortcut:
        files.append(FileRec("src/x.py", "python", 100, 1, "e" * 64))
    if with_http:
        files.extend([
            FileRec("web/page.ts", "typescript", 100, 1, "f" * 64),
            FileRec("api/ctrl.ts", "typescript", 100, 1, "1" * 64),
        ])
    for f in files:
        store.add_file(run_id, f)

    nodes = [
        Node(file_node_id("src/a.py"), NodeKind.FILE, "a.py", "src/a.py", "python", "src/a.py"),
        Node(file_node_id("src/b.py"), NodeKind.FILE, "b.py", "src/b.py", "python", "src/b.py"),
        Node(file_node_id("src/c.py"), NodeKind.FILE, "c.py", "src/c.py", "python", "src/c.py"),
        Node(file_node_id("src/d.py"), NodeKind.FILE, "d.py", "src/d.py", "python", "src/d.py"),
        Node(ids["A"], NodeKind.FUNCTION, "fn_a", "fn_a", "python", "src/a.py", 4, 5, signature="def fn_a(v)"),
        Node(ids["B"], NodeKind.FUNCTION, "fn_b", "fn_b", "python", "src/b.py", 4, 5, signature="def fn_b(v)"),
        Node(ids["C"], NodeKind.FUNCTION, "fn_c", "fn_c", "python", "src/c.py", 4, 5, signature="def fn_c(v)"),
        Node(ids["D"], NodeKind.FUNCTION, "fn_d", "fn_d", "python", "src/d.py", 1, 2, signature="def fn_d(x: int)"),
    ]
    if with_shortcut:
        nodes.extend([
            Node(file_node_id("src/x.py"), NodeKind.FILE, "x.py", "src/x.py", "python", "src/x.py"),
            Node(ids["X"], NodeKind.FUNCTION, "fn_x", "fn_x", "python", "src/x.py", 4, 5, signature="def fn_x(v)"),
        ])
    if with_http:
        nodes.extend([
            Node(file_node_id("web/page.ts"), NodeKind.FILE, "page.ts", "web/page.ts", "typescript", "web/page.ts"),
            Node(file_node_id("api/ctrl.ts"), NodeKind.FILE, "ctrl.ts", "api/ctrl.ts", "typescript", "api/ctrl.ts"),
            Node(ids["FE"], NodeKind.FUNCTION, "loadPage", "loadPage", "typescript", "web/page.ts", 1, 3),
            Node(ids["ROUTE"], NodeKind.ROUTE, "GET /api/d", "__route__GET__/api/d", "typescript", "api/ctrl.ts", 1, 1),
        ])
    store.add_nodes(nodes)

    edges = [
        Edge(ids["C"], ids["D"], EdgeType.CALLS, line=5),
        Edge(ids["B"], ids["C"], EdgeType.CALLS, line=5),
        Edge(ids["C"], ids["B"], EdgeType.CALLS, line=5),  # vòng B <-> C
        Edge(ids["A"], ids["B"], EdgeType.CALLS, line=5),
    ]
    if with_shortcut:
        edges.extend([
            Edge(ids["X"], ids["D"], EdgeType.CALLS, line=5),
            Edge(ids["A"], ids["X"], EdgeType.CALLS, line=5),
        ])
    if with_http:
        edges.extend([
            Edge(ids["C"], ids["ROUTE"], EdgeType.HANDLES, line=4),
            Edge(ids["FE"], ids["ROUTE"], EdgeType.HTTP_CALLS, line=2),
        ])
    store.add_edges(edges)
    store.set_run_state(run_id, "hoan_tat", files_done=len(files), files_total=len(files))
    store.commit()
    return store


def test_affected_depth_three(api, tmp_path):
    """G007 Bước 01: A->B->C->D, vòng B<->C, đường tắt A->X->D, cạnh HTTP, via_target_id và path_ids."""
    root = tmp_path / "d3_proj"
    _seed_depth_three_project(root, with_shortcut=False)
    pid = api.open(root)["project_id"]
    # Thay graph.db bằng đồ thị xác định có vòng B<->C + đường HTTP để kiểm chứng bất biến BFS
    db_path = root / ".nexgraph" / "graph.db"
    db_path.parent.mkdir(parents=True, exist_ok=True)
    _, ids = _seed_depth_three_project(root, with_shortcut=False)
    store = _populate_depth_three_store(db_path, root, ids, with_shortcut=False, with_http=True)
    try:
        # 1. Chuỗi đơn A->B->C->D (kèm vòng B<->C), tắt HTTP -> total=3, không nhân đôi caller, hạt giống bị loại
        res = api.post(
            f"/v1/projects/{pid}/affected",
            json={"seed": ids["D"], "relation_filter": "calls", "depth": 3, "include_http": False},
        )
        assert res.status_code == 200
        body = res.json()
        assert body["total"] == 3 and body["truncated"] is False
        by_id = {h["node"]["id"]: h for h in body["hits"]}
        assert set(by_id) == {ids["C"], ids["B"], ids["A"]}
        assert ids["D"] not in by_id
        assert by_id[ids["C"]]["depth"] == 1
        assert by_id[ids["C"]]["via_target_id"] == ids["D"]
        assert by_id[ids["C"]]["path_ids"] == [ids["C"], ids["D"]]
        assert by_id[ids["B"]]["depth"] == 2
        assert by_id[ids["B"]]["via_target_id"] == ids["C"]
        assert by_id[ids["B"]]["path_ids"] == [ids["B"], ids["C"], ids["D"]]
        assert by_id[ids["A"]]["depth"] == 3
        assert by_id[ids["A"]]["via_target_id"] == ids["B"]
        assert by_id[ids["A"]]["path_ids"] == [ids["A"], ids["B"], ids["C"], ids["D"]]
        # Không đánh confirmed_break chỉ vì khoảng cách
        assert by_id[ids["A"]]["compatibility_status"] == "distance_only"
        assert by_id[ids["B"]]["compatibility_status"] == "distance_only"

        # 2. Bật xuyên HTTP trên cùng đồ thị -> thêm route (d=2) và fe caller (d=3)
        res_http = api.post(
            f"/v1/projects/{pid}/affected",
            json={"seed": ids["D"], "relation_filter": "calls", "depth": 3, "include_http": True},
        ).json()
        http_by_id = {h["node"]["id"]: h for h in res_http["hits"]}
        assert ids["ROUTE"] in http_by_id and http_by_id[ids["ROUTE"]]["depth"] == 2
        assert ids["FE"] in http_by_id and http_by_id[ids["FE"]]["depth"] == 3
        assert http_by_id[ids["FE"]]["path_ids"] == [ids["FE"], ids["ROUTE"], ids["C"], ids["D"]]
    finally:
        store.conn.close()

    # 3. Thêm đường tắt A->X->D: A chuyển từ d=3 sang d=2 và không bị trùng
    _seed_depth_three_project(root, with_shortcut=True)
    db_path.unlink(missing_ok=True)
    store2 = _populate_depth_three_store(db_path, root, ids, with_shortcut=True, with_http=False)
    try:
        res_short = affected_query(store2, ids["D"], root=root, relation_filter="calls", depth=3)
        assert res_short["total"] == 4
        hit_ids = [h["node"]["id"] for h in res_short["hits"]]
        assert len(hit_ids) == len(set(hit_ids)) == 4
        short_by_id = {h["node"]["id"]: h for h in res_short["hits"]}
        assert short_by_id[ids["A"]]["depth"] == 2
        assert short_by_id[ids["A"]]["via_target_id"] == ids["X"]
        assert short_by_id[ids["A"]]["path_ids"] == [ids["A"], ids["X"], ids["D"]]
    finally:
        store2.conn.close()


def test_affected_mid_bfs_source_policy_blocks_secret_bridge(tmp_path):
    """D <- Secret <- A: khi Secret bị SourcePolicy chặn, Secret không thể làm cầu nối đường tắt cho A."""
    root = tmp_path / "secret_bridge"
    root.mkdir()
    (root / "d.py").write_text("def d(): return 1\n", encoding="utf-8")
    (root / "c.py").write_text("def c(): return d()\n", encoding="utf-8")
    (root / "b.py").write_text("def b(): return c()\n", encoding="utf-8")
    (root / "secret.py").write_text("def sec(): return d()\n", encoding="utf-8")
    (root / "a.py").write_text("def a(): return b() + sec()\n", encoding="utf-8")

    conn = open_graph_db(tmp_path / "bridge.db")
    try:
        store = GraphStore(conn)
        store.init_project("bridge", False)
        run_id = store.begin_run()
        for idx, name in enumerate(("d.py", "c.py", "b.py", "secret.py", "a.py")):
            store.add_file(run_id, FileRec(name, "python", 50, 1, f"{idx}" * 64))
        d_id = node_id("d.py", "d", NodeKind.FUNCTION)
        c_id = node_id("c.py", "c", NodeKind.FUNCTION)
        b_id = node_id("b.py", "b", NodeKind.FUNCTION)
        sec_id = node_id("secret.py", "sec", NodeKind.FUNCTION)
        a_id = node_id("a.py", "a", NodeKind.FUNCTION)
        store.add_nodes([
            Node(d_id, NodeKind.FUNCTION, "d", "d", "python", "d.py", 1, 1, signature="def d()"),
            Node(c_id, NodeKind.FUNCTION, "c", "c", "python", "c.py", 1, 1, signature="def c()"),
            Node(b_id, NodeKind.FUNCTION, "b", "b", "python", "b.py", 1, 1, signature="def b()"),
            Node(sec_id, NodeKind.FUNCTION, "sec", "sec", "python", "secret.py", 1, 1, signature="def sec()"),
            Node(a_id, NodeKind.FUNCTION, "a", "a", "python", "a.py", 1, 1, signature="def a()"),
        ])
        store.add_edges([
            Edge(c_id, d_id, EdgeType.CALLS, line=1),
            Edge(b_id, c_id, EdgeType.CALLS, line=1),
            Edge(a_id, b_id, EdgeType.CALLS, line=1),
            Edge(sec_id, d_id, EdgeType.CALLS, line=1),
            Edge(a_id, sec_id, EdgeType.CALLS, line=1),
        ])
        store.set_run_state(run_id, "hoan_tat", files_done=5, files_total=5)
        store.commit()

        # Khi chưa chặn: A đi đường tắt qua Secret ở d=2
        unblocked = affected_query(store, d_id, root=root, relation_filter="calls", depth=3)
        assert {h["node"]["id"]: h["depth"] for h in unblocked["hits"]}[a_id] == 2

        # Chặn secret.py: kiểm tra mid-BFS không đi qua Secret -> A đi vòng qua B->C->D ở d=3, không lộ secret.py
        (root / ".gitignore").write_text("secret.py\n", encoding="utf-8")
        from nexgraph_engine.analysis.query.source_policy import SourcePolicy

        policy = SourcePolicy(root, store.last_exclude())
        blocked = affected_query(store, d_id, root=root, relation_filter="calls", depth=3, source=policy)
        blocked_by_id = {h["node"]["id"]: h for h in blocked["hits"]}
        assert sec_id not in blocked_by_id
        assert blocked_by_id[a_id]["depth"] == 3
        assert blocked_by_id[a_id]["via_target_id"] == b_id
        assert blocked_by_id[a_id]["path_ids"] == [a_id, b_id, c_id, d_id]
        assert "secret.py" not in json.dumps(blocked)

        # Nếu chỉ có đường qua Secret (xoá nhánh B->C->D hoặc depth=2), A hoàn toàn không chạm tới
        blocked_d2 = affected_query(store, d_id, root=root, relation_filter="calls", depth=2, source=policy)
        assert a_id not in {h["node"]["id"] for h in blocked_d2["hits"]}
    finally:
        conn.close()


def test_affected_and_get_impact_fail_closed_token_budget(api, tmp_path):
    """MCP affected và get_impact áp dụng output-budget fail-closed: cắt lớp phụ hoặc báo budget_exceeded."""
    root = tmp_path / "budget_proj"
    root.mkdir()
    (root / "d.py").write_text("def fn_d(a, b):\n    return a + b\n", encoding="utf-8")
    (root / "c1.py").write_text("from d import fn_d\n\ndef fn_c1():\n    return fn_d(1)\n", encoding="utf-8")
    (root / "c2.py").write_text("from d import fn_d\n\ndef fn_c2():\n    return fn_d(1, 2)\n", encoding="utf-8")
    (root / "b.py").write_text("from c1 import fn_c1\n\ndef fn_b():\n    return fn_c1()\n", encoding="utf-8")
    (root / "a.py").write_text("from b import fn_b\n\ndef fn_a():\n    return fn_b()\n", encoding="utf-8")

    api.open(root)
    db_path = root / ".nexgraph" / "graph.db"
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = open_graph_db(db_path)
    try:
        store = GraphStore(conn)
        store.init_project("budget", False)
        run_id = store.begin_run()
        for idx, rel in enumerate(("d.py", "c1.py", "c2.py", "b.py", "a.py")):
            store.add_file(run_id, FileRec(rel, "python", 80, 1, f"{idx}" * 64))
        d_id = "d.py::fn_d#function"
        c1_id = "c1.py::fn_c1#function"
        c2_id = "c2.py::fn_c2#function"
        b_id = "b.py::fn_b#function"
        a_id = "a.py::fn_a#function"
        store.add_nodes([
            Node("d.py#file", NodeKind.FILE, "d.py", "d.py", "python", "d.py"),
            Node("c1.py#file", NodeKind.FILE, "c1.py", "c1.py", "python", "c1.py"),
            Node("c2.py#file", NodeKind.FILE, "c2.py", "c2.py", "python", "c2.py"),
            Node("b.py#file", NodeKind.FILE, "b.py", "b.py", "python", "b.py"),
            Node("a.py#file", NodeKind.FILE, "a.py", "a.py", "python", "a.py"),
            Node(d_id, NodeKind.FUNCTION, "fn_d", "fn_d", "python", "d.py", 1, 2, signature="def fn_d(a, b)"),
            Node(c1_id, NodeKind.FUNCTION, "fn_c1", "fn_c1", "python", "c1.py", 3, 4, signature="def fn_c1()"),
            Node(c2_id, NodeKind.FUNCTION, "fn_c2", "fn_c2", "python", "c2.py", 3, 4, signature="def fn_c2()"),
            Node(b_id, NodeKind.FUNCTION, "fn_b", "fn_b", "python", "b.py", 3, 4, signature="def fn_b()"),
            Node(a_id, NodeKind.FUNCTION, "fn_a", "fn_a", "python", "a.py", 3, 4, signature="def fn_a()"),
        ])
        store.add_edges([
            Edge(c1_id, d_id, EdgeType.CALLS, line=4),
            Edge(c2_id, d_id, EdgeType.CALLS, line=4),
            Edge(b_id, c1_id, EdgeType.CALLS, line=4),
            Edge(a_id, b_id, EdgeType.CALLS, line=4),
        ])
        store.set_run_state(run_id, "hoan_tat", files_done=5, files_total=5)
        store.commit()
    finally:
        conn.close()
    server = build_server(root, tmp_path / "appdata")

    # 1. token_budget không hợp lệ (< 1) -> ToolError
    bad_budget_aff = call(server, "affected", {"seed": d_id, "token_budget": 0})
    assert bad_budget_aff.isError is True
    bad_budget_imp = call(server, "get_impact", {"node_id": d_id, "token_budget": 0})
    assert bad_budget_imp.isError is True

    # 2. Đủ ngân sách: không gắn budget_trimmed
    full_aff = payload(call(server, "affected", {"seed": d_id, "relation_filter": "calls", "depth": 3, "token_budget": 50_000}))
    assert "budget_trimmed" not in full_aff
    assert full_aff["total"] == 4

    # 3. Ngân sách trung bình cho phép giữ d=1 nhưng cắt bớt lớp d>=2 -> budget_trimmed=True
    d1_only = payload(call(server, "affected", {"seed": d_id, "relation_filter": "calls", "depth": 1}))
    d1_tokens = max(1, len(json.dumps({**d1_only, "truncated": True, "budget_trimmed": True}, ensure_ascii=False, separators=(",", ":"))) // 4)
    full_tokens = max(1, len(json.dumps(full_aff, ensure_ascii=False, separators=(",", ":"))) // 4)
    mid_budget = d1_tokens + 20
    assert mid_budget < full_tokens
    trimmed_aff = payload(call(server, "affected", {"seed": d_id, "relation_filter": "calls", "depth": 3, "token_budget": mid_budget}))
    assert trimmed_aff["budget_trimmed"] is True
    assert trimmed_aff["truncated"] is True
    assert {"c1.py::fn_c1#function", "c2.py::fn_c2#function"} <= {h["node"]["id"] for h in trimmed_aff["hits"]}
    assert trimmed_aff["total"] < full_aff["total"]

    # 4. Ngân sách quá chật (nhỏ hơn phần cốt lõi d=1) -> fail-closed ToolError với JSON cấu trúc
    too_tight_aff = call(server, "affected", {"seed": d_id, "relation_filter": "calls", "depth": 3, "token_budget": 10})
    assert too_tight_aff.isError is True
    aff_err_text = too_tight_aff.content[0].text.split(":", 1)[1].strip()
    aff_err = json.loads(aff_err_text)
    assert aff_err["error"] == "budget_exceeded"
    assert aff_err["budget_tokens"] == 10
    assert aff_err["core_tokens"] > 10
    assert aff_err["narrow_hint"]

    # 5. get_impact(incompatible_calls=True, token_budget=...)
    full_imp = payload(call(server, "get_impact", {"node_id": d_id, "incompatible_calls": True, "token_budget": 50_000}))
    assert "budget_trimmed" not in full_imp
    assert any(c["compatibility_status"] == "confirmed_break" and c["caller_id"] == "c1.py::fn_c1#function"
               for c in full_imp["incompatible_calls"])

    # Ngân sách chật cho get_impact (kể cả node_id=None) -> fail-closed
    too_tight_imp = call(server, "get_impact", {"node_id": d_id, "incompatible_calls": True, "token_budget": 10})
    assert too_tight_imp.isError is True
    imp_err = json.loads(too_tight_imp.content[0].text.split(":", 1)[1].strip())
    assert imp_err["error"] == "budget_exceeded"
    assert imp_err["budget_tokens"] == 10
    assert imp_err["core_tokens"] > 10

    (root / "d.py").write_text("def fn_d(a, b):\n    return a * b\n", encoding="utf-8")
    too_tight_changes = call(server, "get_impact", {"incompatible_calls": True, "token_budget": 10})
    assert too_tight_changes.isError is True
    chg_err = json.loads(too_tight_changes.content[0].text.split(":", 1)[1].strip())
    assert chg_err["error"] == "budget_exceeded"

    # Ngân sách trung bình cho get_impact giữ confirmed_break & d=1, cắt bớt d>=2 -> budget_trimmed=True
    full_imp_tokens = max(1, len(json.dumps(full_imp, ensure_ascii=False, separators=(",", ":"))) // 4)
    core_imp_est = max(1, len(json.dumps({
        **full_imp,
        "impacted": [i for i in full_imp["impacted"] if i["hops"] <= 1],
        "tests": [],
        "truncated": True,
        "budget_trimmed": True,
    }, ensure_ascii=False, separators=(",", ":"))) // 4)
    if core_imp_est + 5 < full_imp_tokens:
        trimmed_imp = payload(call(server, "get_impact", {
            "node_id": d_id,
            "incompatible_calls": True,
            "token_budget": core_imp_est + 5,
        }))
        assert trimmed_imp["budget_trimmed"] is True
        assert any(c["compatibility_status"] == "confirmed_break" for c in trimmed_imp["incompatible_calls"])
        assert len(trimmed_imp["impacted"]) < len(full_imp["impacted"])
