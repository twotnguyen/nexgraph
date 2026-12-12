"""Kiểm thử CH-12: nối đủ 6 tham số MCP SQLite/global và chuẩn hoá giới hạn `god_nodes`/`shortest_path`."""
from __future__ import annotations

import json

import pytest

from nexgraph_engine.interfaces.mcp.server import build_server
from support import call, payload
from test_api_global import _join, _pair


@pytest.fixture
def sqlite_docs_project(api, tmp_path):
    root = tmp_path / "sqlite_parity_proj"
    root.mkdir()
    (root / "a.py").write_text(
        "from b import helper_b\n\n"
        "def entry_a():\n"
        "    return helper_b()\n",
        encoding="utf-8",
    )
    (root / "b.py").write_text(
        "from c import leaf_c\n\n"
        "def helper_b():\n"
        "    return leaf_c()\n",
        encoding="utf-8",
    )
    (root / "c.py").write_text("def leaf_c():\n    return 42\n", encoding="utf-8")
    (root / "GUIDE.md").write_text(
        "# Auth Guide\n\n## Login Flow\n\n" + ("Chi tiết đăng nhập helper_b. " * 120) + "\n",
        encoding="utf-8",
    )
    pid = api.open(root)["project_id"]
    r = api.post(f"/v1/projects/{pid}/index", json={"include_docs": True})
    import time
    for _ in range(1500):
        if api.get(f"/v1/jobs/{r.json()['job_id']}").json()["state"] in ("done", "error"):
            break
        time.sleep(0.02)
    return root, tmp_path / "appdata"


def test_query_graph_context_filter_and_demote_docs_on_sqlite(sqlite_docs_project):
    server = build_server(*sqlite_docs_project)

    # context_filter=['calls'] chỉ giữ cạnh CALLS, loại bỏ IMPORTS/DEFINES.
    calls_only = payload(call(server, "query_graph", {
        "question": "entry_a helper_b",
        "context_filter": ["calls"],
    }))
    assert calls_only["edges"]
    assert all(e["type"] == "CALLS" for e in calls_only["edges"])

    # demote_docs=False không đẩy nút document xuống sau và bổ sung document khớp câu hỏi.
    with_docs = payload(call(server, "query_graph", {
        "question": "Login Flow helper_b",
        "demote_docs": False,
    }))
    demoted = payload(call(server, "query_graph", {
        "question": "Login Flow helper_b",
        "demote_docs": True,
    }))
    assert any(n["kind"] == "document" for n in with_docs["nodes"])
    # Khi demote_docs=True, mọi nút non-document phải đứng trước nút document (nếu có).
    kinds_demoted = [n["kind"] == "document" for n in demoted["nodes"]]
    assert kinds_demoted == sorted(kinds_demoted)


def test_get_section_enforces_max_chars_on_sqlite(sqlite_docs_project):
    server = build_server(*sqlite_docs_project)
    hits = payload(call(server, "search", {"query": "Login Flow", "kinds": ["document"]}))
    assert hits
    doc_id = hits[0]["node"]["id"]
    short = payload(call(server, "get_section", {"node_id": doc_id, "max_chars": 80}))
    assert len(short["text"]) <= 80 and short["truncated"] is True


def test_get_neighbors_relation_filter_and_token_budget_on_sqlite(sqlite_docs_project):
    server = build_server(*sqlite_docs_project)
    target = "b.py::helper_b#function"
    calls = payload(call(server, "get_neighbors", {"node_id": target, "relation_filter": "calls"}))
    assert calls["edges"] and all(e["type"] == "CALLS" for e in calls["edges"])

    # Ngân sách token nhỏ -> cắt bớt láng giềng và đánh dấu truncated=True.
    tight = payload(call(server, "get_neighbors", {"node_id": target, "depth": 2, "token_budget": 10}))
    assert tight["truncated"] is True and len(tight["nodes"]) == 1

    # relation_filter không khớp -> trả rỗng sạch, không crash.
    empty = payload(call(server, "get_neighbors", {"node_id": target, "relation_filter": "nonexistent_rel"}))
    assert empty["edges"] == [] and len(empty["nodes"]) == 1


def test_get_community_token_budget_on_sqlite(api, copy_fixture, tmp_path):
    from nexgraph_engine.core.schema.db import open_graph_db
    from nexgraph_engine.storage.store.projects import resolve_graph_db

    root = copy_fixture("bookstore_app")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    data_dir = tmp_path / "appdata"
    conn = open_graph_db(resolve_graph_db(root, data_dir), read_only=True)
    try:
        first_cid = conn.execute("SELECT ma_khoi FROM khoi_kien_truc ORDER BY ma_khoi LIMIT 1").fetchone()[0]
    finally:
        conn.close()
    server = build_server(root, data_dir)
    full = payload(call(server, "get_community", {"community_id": first_cid, "limit": 200, "token_budget": 50_000}))
    assert len(full["nodes"]) >= 2
    tight = payload(call(server, "get_community", {"community_id": first_cid, "limit": 200, "token_budget": 10}))
    assert tight["truncated"] is True and len(tight["nodes"]) < len(full["nodes"])


def test_god_nodes_percentile_and_limit_over_10_on_sqlite(api, tmp_path):
    root = tmp_path / "many_nodes"
    root.mkdir()
    # Tạo 15 hàm + 1 hàm hub gọi tất cả 15 hàm để kiểm top_n > 10 và exclude_hubs_percentile.
    defs = [f"def fn_{i}():\n    return {i}\n" for i in range(15)]
    hub = "def super_hub():\n" + "".join(f"    fn_{i}()\n" for i in range(15))
    (root / "mod.py").write_text("\n".join(defs) + "\n" + hub, encoding="utf-8")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    server = build_server(root, tmp_path / "appdata")

    res_all = call(server, "god_nodes", {"top_n": 15})
    assert res_all.isError is False
    gods_all = [json.loads(c.text) for c in res_all.content]
    assert len(gods_all) > 10
    assert gods_all[0]["node"]["label"] == "super_hub"

    # exclude_hubs_percentile=50 phải loại nút siêu hub ra khỏi kết quả.
    res_filtered = call(server, "god_nodes", {"top_n": 15, "exclude_hubs_percentile": 50})
    assert res_filtered.isError is False
    gods_filtered = [json.loads(c.text) for c in res_filtered.content]
    assert all(item["node"]["label"] != "super_hub" for item in gods_filtered)


def test_shortest_path_allows_up_to_8_hops_on_sqlite(api, tmp_path):
    root = tmp_path / "chain8"
    root.mkdir()
    lines = ["def f0():\n    return f1()\n"]
    for i in range(1, 8):
        lines.append(f"def f{i}():\n    return f{i + 1}()\n")
    lines.append("def f8():\n    return 8\n")
    (root / "chain.py").write_text("\n".join(lines), encoding="utf-8")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    server = build_server(root, tmp_path / "appdata")

    out = payload(call(server, "shortest_path", {
        "source": "chain.py::f0#function",
        "target": "chain.py::f8#function",
        "max_hops": 8,
    }))
    assert out["unconnected"] == [] and len(out["nodes"]) == 9


def test_global_query_graph_respects_context_filter(api, copy_fixture):
    lib, app = _pair(api, copy_fixture)
    _join(api, lib, app)
    services = api.app.state.services
    app_root = services.registry.get(app).path
    server = build_server(app_root, services.data_dir, global_graph=True)

    out = payload(call(server, "query_graph", {
        "question": "checkout",
        "context_filter": ["calls"],
        "demote_docs": True,
    }))
    assert all(e["type"] == "CALLS" for e in out["edges"])
