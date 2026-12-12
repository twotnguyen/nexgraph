"""Kiểm thử MCP tool #12 `affected` trên SQLite: hạt giống, lọc quan hệ, hub, SourcePolicy và ghi đè arity Java."""
from __future__ import annotations

from pathlib import Path

from nexgraph_engine.analysis.query.affected import affected_query, parse_signature_params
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
