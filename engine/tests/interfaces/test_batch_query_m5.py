"""Kiểm thử M5 cho Goal G041 (D06): `batch_query` READ_ONLY, bảo mật, ngân sách, SourcePolicy và eval cặp."""
from __future__ import annotations

import ast
import importlib.util
import json
from pathlib import Path
import threading

import pytest

from nexgraph_engine.analysis import memory
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType
from nexgraph_engine.interfaces import batch_query
from nexgraph_engine.interfaces.batch_query import (
    BATCH_QUERY_WHITELIST,
    MAX_STEPS,
    execute_batch_query,
    execute_batch_query_with_store,
)
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore

REPO_ROOT = Path(__file__).resolve().parents[3]
BATCH_MODULE_PATH = REPO_ROOT / "engine" / "src" / "nexgraph_engine" / "interfaces" / "batch_query.py"
EVAL_BATCH_SCRIPT = REPO_ROOT / "tools" / "eval" / "eval_batch_vs_single.py"


def _load_eval_batch_mod():
    spec = importlib.util.spec_from_file_location("eval_batch_vs_single_m5", EVAL_BATCH_SCRIPT)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _build_call_chain_project(tmp_path: Path) -> tuple[Path, Path]:
    """Dựng fixture A->B->C và D->B (G041) rồi lập chỉ mục vào CSDL tạm."""
    root = tmp_path / "chain_repo"
    root.mkdir()
    (root / "chain.py").write_text(
        "def c():\n"
        "    return 1\n\n"
        "def b():\n"
        "    return c()\n\n"
        "def a():\n"
        "    return b()\n\n"
        "def d():\n"
        "    return b()\n",
        encoding="utf-8",
    )
    db_path = tmp_path / "chain_graph.db"
    conn = open_graph_db(db_path)
    try:
        store = GraphStore(conn)
        store.init_project("chain_repo", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event(), workers=1).run()
        assert res.state == "hoan_tat"
    finally:
        conn.close()
    return root, db_path


def test_batch_query_has_no_interface_subpackage_cycles():
    tree = ast.parse(BATCH_MODULE_PATH.read_text(encoding="utf-8"))
    imported: list[str] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported.extend(a.name for a in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            imported.append(node.module)
    for mod in imported:
        assert not mod.startswith("nexgraph_engine.interfaces"), f"batch_query không được import {mod}"


def test_batch_query_supports_all_nine_whitelisted_tools(copy_fixture, tmp_path):
    root = copy_fixture("flow_app")
    db_path = tmp_path / "flow.db"
    conn = open_graph_db(db_path)
    try:
        store = GraphStore(conn)
        store.init_project("flow_app", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event(), include_docs=True, workers=1).run()
        assert res.state == "hoan_tat"
        memory.remember(conn, "lesson", "Ghi nhớ đăng nhập", ["service.py::login_user#function"], "nguoi_dung", root=root)
        conn.commit()
    finally:
        conn.close()

    assert len(BATCH_QUERY_WHITELIST) == 9
    req = {
        "steps": [
            {"id": "s1", "tool": "search", "params": {"query": "login_user"}, "limit": 5},
            {"id": "s2", "tool": "get_node", "params": {}, "depends_on": "s1", "ref_field": "node.id"},
            {"id": "s3", "tool": "get_neighbors", "params": {"direction": "both"}, "depends_on": "s1", "ref_field": "node.id", "limit": 10},
            {"id": "s4", "tool": "get_impact", "params": {"include_http": True}, "depends_on": "s1", "ref_field": "node.id", "limit": 10},
            {"id": "s5", "tool": "trace_flow", "params": {"include_http": True}, "depends_on": "s1", "ref_field": "node.id", "limit": 10},
            {"id": "s6", "tool": "list_routes", "params": {}, "limit": 20},
            {"id": "s7", "tool": "list_screens", "params": {"lang": "vi"}, "limit": 10},
            {"id": "s8", "tool": "get_architecture", "params": {"view": "blocks"}, "limit": 12},
            {"id": "s9", "tool": "recall", "params": {}, "depends_on": "s1", "ref_field": "node.id", "limit": 10},
        ],
    }
    out = execute_batch_query(root, db_path, req, audience="model")
    assert out["truncated"] is False
    assert out["cancelled"] is False
    assert out["steps_executed"] == 9
    assert out["total_bytes"] > 0
    assert out["total_latency_ms"] >= 0.0
    assert [st["tool"] for st in out["steps"]] == [
        "search", "get_node", "get_neighbors", "get_impact", "trace_flow",
        "list_routes", "list_screens", "get_architecture", "recall",
    ]
    assert all(st["status"] == "ok" for st in out["steps"])
    assert out["steps"][1]["items"][0]["id"] == "service.py::login_user#function"
    assert out["steps"][8]["items"][0]["memories"]


def test_batch_rechecks_mode_and_matches_two_hop_callers_with_cancel(tmp_path, monkeypatch):
    root, db_path = _build_call_chain_project(tmp_path)
    c_id = "chain.py::c#function"
    b_id = "chain.py::b#function"
    a_id = "chain.py::a#function"
    d_id = "chain.py::d#function"

    # 1. Đối chứng 2 bước từ C -> [B] -> [A, D] với gọi đơn lẻ tuần tự.
    conn = open_graph_db(db_path, read_only=True)
    try:
        store = GraphStore(conn)
        single_1 = store.neighbors(c_id, types={EdgeType.CALLS}, direction="in", depth=1, limit=50)
        step1_callers = sorted(n.id for n in single_1.nodes if n.id != c_id)
        assert step1_callers == [b_id]
        single_2 = store.neighbors(step1_callers[0], types={EdgeType.CALLS}, direction="in", depth=1, limit=50)
        step2_callers = sorted(n.id for n in single_2.nodes if n.id != b_id)
        assert step2_callers == sorted([a_id, d_id])
    finally:
        conn.close()

    batch_out = execute_batch_query(
        root,
        db_path,
        {
            "steps": [
                {"id": "step1", "tool": "get_neighbors", "params": {"node_id": c_id, "relation_filter": "calls", "direction": "in"}},
                {"id": "step2", "tool": "get_neighbors", "params": {"relation_filter": "calls", "direction": "in"}, "depends_on": "step1", "ref_field": "neighbor_ids"},
            ],
        },
        audience="model",
    )
    assert batch_out["steps_executed"] == 2
    b_step1_nodes = {n["id"] for n in batch_out["steps"][0]["items"][0]["nodes"] if n["id"] != c_id}
    b_step2_nodes = {n["id"] for n in batch_out["steps"][1]["items"][0]["nodes"] if n["id"] != b_id}
    assert sorted(b_step1_nodes) == [b_id]
    assert sorted(b_step2_nodes) == sorted([a_id, d_id])

    # 2. Huỷ sau bước 1 thì số lần đọc ở bước 2 phải là 0.
    read_calls: list[str] = []
    real_exec = batch_query._execute_single_tool
    cancel_ev = threading.Event()

    def spy_exec(*args, **kwargs):
        read_calls.append(str(args[3]))
        res = real_exec(*args, **kwargs)
        if len(read_calls) == 1:
            cancel_ev.set()
        return res

    monkeypatch.setattr(batch_query, "_execute_single_tool", spy_exec)
    cancelled_out = execute_batch_query(
        root,
        db_path,
        {
            "steps": [
                {"id": "step1", "tool": "get_neighbors", "params": {"node_id": c_id, "relation_filter": "calls", "direction": "in"}},
                {"id": "step2", "tool": "get_neighbors", "params": {"relation_filter": "calls", "direction": "in"}, "depends_on": "step1", "ref_field": "neighbor_ids"},
            ],
        },
        audience="model",
        cancel=cancel_ev,
    )
    assert read_calls == ["get_neighbors"]
    assert cancelled_out["cancelled"] is True
    assert cancelled_out["stopped_reason"] == "cancelled"
    assert cancelled_out["stopped_at_step_id"] == "step2"
    assert cancelled_out["steps"][1]["status"] == "cancelled"

    # 3. Đổi mode sau bước 1 khiến bước 2 bị chặn -> bước 2 không đọc CSDL và bị denied.
    read_calls.clear()
    mode_state = {"mode": "edit"}

    def mode_recheck(_idx: int, tool: str) -> tuple[bool, str | None]:
        if mode_state["mode"] == "restricted" and tool == "get_neighbors":
            return False, "Chế độ mới không cho phép get_neighbors"
        return True, None

    def spy_mode_exec(*args, **kwargs):
        read_calls.append(str(args[3]))
        res = real_exec(*args, **kwargs)
        mode_state["mode"] = "restricted"
        return res

    monkeypatch.setattr(batch_query, "_execute_single_tool", spy_mode_exec)
    denied_out = execute_batch_query(
        root,
        db_path,
        {
            "steps": [
                {"id": "step1", "tool": "search", "params": {"query": "c"}},
                {"id": "step2", "tool": "get_neighbors", "params": {"direction": "in"}, "depends_on": "step1", "ref_field": "node.id"},
            ],
        },
        audience="model",
        mode_checker=mode_recheck,
    )
    assert read_calls == ["search"]
    assert denied_out["steps"][0]["status"] == "ok"
    assert denied_out["steps"][1]["status"] == "denied"
    assert denied_out["steps"][1]["error"]["code"] == "tool_denied"


@pytest.mark.parametrize(
    ("bad_req", "expected_code"),
    [
        ({"steps": [{"id": "s1", "tool": "batch_query", "params": {"steps": []}}]}, "forbidden_tool"),
        ({"steps": [{"id": "s1", "tool": "batch", "params": {}}]}, "forbidden_tool"),
        ({"steps": [{"id": "s1", "tool": "remember", "params": {"kind": "lesson", "text": "hack"}}]}, "forbidden_tool"),
        ({"steps": [{"id": "s1", "tool": "edit", "params": {"file": "a.py"}}]}, "forbidden_tool"),
        ({"steps": [{"id": "s1", "tool": "inspect_tabular_file", "params": {"path": "a.csv"}}]}, "forbidden_tool"),
        ({"steps": [{"id": "s1", "tool": "cypher", "params": {"query": "MATCH (n) RETURN n"}}]}, "forbidden_tool"),
        ({"steps": [{"id": "s1", "tool": "search", "params": {"query": "x", "cypher": "MATCH (n)"}}]}, "forbidden_param"),
        ({"steps": [{"id": "s1", "tool": "search", "params": {"query": "x", "sql": "SELECT 1"}}]}, "forbidden_param"),
        ({"steps": [{"id": "s1", "tool": "search", "params": {"query": "x", "project_path": "../other"}}]}, "forbidden_param"),
        ({"steps": [{"id": f"s{i}", "tool": "search", "params": {"query": "x"}} for i in range(MAX_STEPS + 1)]}, "bad_param"),
        ({"steps": [{"id": "s1", "tool": "search", "params": {"query": "x"}}], "max_steps": MAX_STEPS + 1}, "bad_param"),
        ({"steps": [{"id": "s1", "tool": "search", "params": {"query": "x"}, "depends_on": "s1"}]}, "bad_param"),
        ({"steps": [
            {"id": "s1", "tool": "search", "params": {"query": "x"}, "depends_on": "s2"},
            {"id": "s2", "tool": "search", "params": {"query": "y"}, "depends_on": "s1"},
        ]}, "bad_param"),
    ],
)
def test_batch_query_rejects_recursion_writes_scripts_and_over_cap(tmp_path, bad_req, expected_code):
    root, db_path = _build_call_chain_project(tmp_path)
    with pytest.raises(batch_query.ApiError) as exc_info:
        execute_batch_query(root, db_path, bad_req, audience="model")
    assert exc_info.value.code == expected_code


def test_batch_query_fail_closed_byte_and_token_budgets(copy_fixture, tmp_path):
    root = copy_fixture("flow_app")
    db_path = tmp_path / "flow_budget.db"
    conn = open_graph_db(db_path)
    try:
        store = GraphStore(conn)
        store.init_project("flow_app", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event(), workers=1).run()
        assert res.state == "hoan_tat"
    finally:
        conn.close()

    # Cắt fail-closed theo byte_budget.
    byte_out = execute_batch_query(
        root,
        db_path,
        {
            "steps": [
                {"id": "s1", "tool": "search", "params": {"query": "login"}, "limit": 20},
                {"id": "s2", "tool": "get_architecture", "params": {"view": "blocks"}},
            ],
            "byte_budget": 350,
        },
        audience="model",
    )
    assert byte_out["truncated"] is True
    assert byte_out["stopped_reason"] == "budget_exceeded"
    assert byte_out["total_bytes"] <= 350
    assert len(byte_out["steps"]) == 1
    assert byte_out["steps"][0]["status"] == "truncated"

    # Cắt fail-closed theo token_budget.
    tok_out = execute_batch_query(
        root,
        db_path,
        {
            "steps": [
                {"id": "s1", "tool": "search", "params": {"query": "login"}, "limit": 20},
                {"id": "s2", "tool": "get_architecture", "params": {"view": "blocks"}},
            ],
            "token_budget": 80,
        },
        audience="model",
    )
    assert tok_out["truncated"] is True
    assert tok_out["stopped_reason"] == "budget_exceeded"
    assert tok_out["estimated_tokens"] <= 80


def test_batch_query_enforces_source_policy_across_steps(tmp_path):
    root = tmp_path / "policy_repo"
    root.mkdir()
    (root / "public.py").write_text("def greet():\n    return 42\n", encoding="utf-8")
    (root / "secret.py").write_text("def secret_fn():\n    return 'top-secret'\n", encoding="utf-8")

    db_path = tmp_path / "policy.db"
    conn = open_graph_db(db_path)
    try:
        store = GraphStore(conn)
        store.init_project("policy_repo", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event(), workers=1).run()
        assert res.state == "hoan_tat"
    finally:
        conn.close()

    # Loại trừ secret.py sau khi lập chỉ mục (mô phỏng .gitignore mới).
    (root / ".gitignore").write_text("secret.py\n", encoding="utf-8")

    out = execute_batch_query(
        root,
        db_path,
        {
            "steps": [
                {"id": "s1", "tool": "search", "params": {"query": "secret_fn"}, "limit": 10},
                {"id": "s2", "tool": "get_node", "params": {"node_id": "secret.py::secret_fn#function"}},
                {"id": "s3", "tool": "get_neighbors", "params": {"node_id": "secret.py::secret_fn#function"}},
                {"id": "s4", "tool": "get_impact", "params": {"node_id": "secret.py::secret_fn#function"}},
                {"id": "s5", "tool": "trace_flow", "params": {"entry": "secret.py::secret_fn#function"}},
                {"id": "s6", "tool": "list_routes", "params": {}, "limit": 20},
                {"id": "s7", "tool": "search", "params": {"query": "greet"}, "limit": 5},
            ],
        },
        audience="model",
    )
    # Tìm kiếm không được trả về nút trong secret.py.
    assert out["steps"][0]["status"] == "ok"
    assert out["steps"][0]["items"] == []
    # Các bước truy cập thẳng nguồn bị loại phải bị từ chối (denied).
    for idx in (1, 2, 3, 4):
        assert out["steps"][idx]["status"] == "denied"
        assert out["steps"][idx]["items"] == []
    # list_routes vẫn trả kết quả bình thường và không chứa secret.py.
    assert out["steps"][5]["status"] == "ok"
    assert all(r.get("file") != "secret.py" for r in out["steps"][5]["items"][0].get("routes", []))
    # Bước hợp lệ sau đó vẫn chạy bình thường.
    assert out["steps"][6]["status"] == "ok"
    assert out["steps"][6]["items"][0]["node"]["file"] == "public.py"


def test_batch_query_get_neighbors_rejects_invalid_relation_filter(tmp_path):
    root, db_path = _build_call_chain_project(tmp_path)
    out = execute_batch_query(
        root,
        db_path,
        {
            "steps": [
                {
                    "id": "s1",
                    "tool": "get_neighbors",
                    "params": {
                        "node_id": "chain.py::c#function",
                        "relation_filter": "not_a_real_relation",
                    },
                },
            ],
        },
        audience="model",
    )
    assert out["steps_executed"] == 0
    step = out["steps"][0]
    assert step["status"] == "error"
    assert step["items"] == []
    assert step["error"] is not None
    assert step["error"]["code"] == "bad_param"


def test_batch_query_with_store_helper_works(tmp_path):
    root, db_path = _build_call_chain_project(tmp_path)
    conn = open_graph_db(db_path, read_only=True)
    try:
        store = GraphStore(conn)
        out = execute_batch_query_with_store(
            store,
            root,
            {"steps": [{"id": "s1", "tool": "search", "params": {"query": "b"}}]},
            audience="model",
        )
        assert out["steps"][0]["status"] == "ok"
        assert out["steps"][0]["items"]
    finally:
        conn.close()


def test_eval_batch_vs_single_smoke_on_fixture(copy_fixture, tmp_path):
    mod = _load_eval_batch_mod()
    proj = copy_fixture("bookstore_app")
    # Kiểm smoke với 2 tác vụ thật trên fixture nhẹ để kiểm tra hợp đồng JSON và 0 ghi vào bản gốc.
    small_tasks = [
        {
            "id": "smoke_1",
            "description": "search + get_node + get_neighbors",
            "expected_file": "lib/services/auth_service.dart",
            "expected_symbol": "AuthService",
            "steps": [
                {"id": "s1", "tool": "search", "params": {"query": "AuthService"}, "limit": 5},
                {"id": "s2", "tool": "get_node", "params": {}, "depends_on": "s1", "ref_field": "node.id"},
                {"id": "s3", "tool": "get_neighbors", "params": {"direction": "both"}, "depends_on": "s1", "ref_field": "node.id", "limit": 10},
            ],
        },
        {
            "id": "smoke_2",
            "description": "architecture blocks + folder",
            "expected_file": None,
            "expected_symbol": None,
            "steps": [
                {"id": "s1", "tool": "get_architecture", "params": {"view": "blocks"}, "limit": 12},
                {"id": "s2", "tool": "get_architecture", "params": {"view": "folder"}, "depends_on": "s1", "ref_field": "blocks[0].id", "limit": 12},
            ],
        },
    ]
    orig_builder = mod._build_tasks
    mod._build_tasks = lambda: small_tasks
    try:
        out_path = tmp_path / "smoke.json"
        rc = mod.main(["--project", str(proj), "--out", str(out_path), "--json"])
        report = json.loads(out_path.read_text(encoding="utf-8"))
        assert rc in (0, 1)
        assert report["goal"] == "G041"
        assert report["task_count"] == 2
        assert report["batch"]["calls"] < report["single"]["calls"]
        assert report["security_checks"]["all_passed"] is True
        assert isinstance(report["gate_passed"], bool)
    finally:
        mod._build_tasks = orig_builder


def test_mcp_search_tools_progressive_discovery_and_mode_isolation(indexed_flow):
    """G041 / J09: search_tools trả đúng công cụ đọc, không lộ tool ngoài mode hoặc bí danh bị cấm."""
    from nexgraph_engine.interfaces.mcp.server import build_server
    from support import call, payload

    root, app_dir = indexed_flow
    default_srv = build_server(root, app_dir, global_graph=False)
    global_srv = build_server(root, app_dir, global_graph=True)

    # 1. Tìm công cụ phân tích vùng ảnh hưởng & tải schema theo nhu cầu.
    hit = payload(call(default_srv, "search_tools", {
        "query": "vùng ảnh hưởng blast radius",
        "limit": 3,
        "read_only_only": True,
        "include_schema": True,
    }))
    assert hit["returned"] >= 1
    assert hit["tools"][0]["name"] == "get_impact"
    assert hit["tools"][0]["effect"] == "read_only"
    assert isinstance(hit["tools"][0].get("inputSchema"), dict)

    # 2. Chế độ mặc định (global_graph=False) không được lộ list_repositories hay bí danh của nó.
    no_global = payload(call(default_srv, "search_tools", {
        "query": "list_repositories multi repo global",
        "limit": 10,
    }))
    assert all(t["name"] != "list_repositories" for t in no_global["tools"])
    assert all("repos" not in (t.get("aliases") or []) for t in no_global["tools"])

    # 3. Chế độ global_graph=True phải tìm thấy list_repositories.
    with_global = payload(call(global_srv, "search_tools", {
        "query": "list_repositories multi repo",
        "limit": 5,
    }))
    assert any(t["name"] == "list_repositories" for t in with_global["tools"])

    # 4. read_only_only=True ẩn hoàn toàn remember và alias memory_write.
    ro_res = payload(call(default_srv, "search_tools", {
        "query": "remember memory_write lưu bài học",
        "limit": 10,
        "read_only_only": True,
    }))
    assert all(t["name"] != "remember" for t in ro_res["tools"])
    assert all("memory_write" not in (t.get("aliases") or []) for t in ro_res["tools"])

    # 5. exclude_tools ẩn cả tên chính thức lẫn bí danh của công cụ bị chặn.
    excl_res = payload(call(default_srv, "search_tools", {
        "query": "callers get_callers ai gọi",
        "limit": 10,
        "exclude_tools": ["get_callers"],
    }))
    assert all(t["name"] != "get_callers" for t in excl_res["tools"])
    assert all("callers" not in (t.get("aliases") or []) for t in excl_res["tools"])


def test_eval_tool_discovery_gate_passes():
    """G041 / J09: benchmark progressive discovery +search_tools phải đạt cổng giảm >50% bytes & >=90% Recall@3."""
    script = REPO_ROOT / "tools" / "eval" / "eval_tool_discovery.py"
    spec = importlib.util.spec_from_file_location("eval_tool_discovery_m5", script)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    report = mod.run_tool_discovery_benchmark(k=3)
    assert report["gate_passed"] is True, report["gate_reason"]
    assert report["security_checks"]["all_passed"] is True
    assert report["progressive_discovery"]["byte_reduction_pct"] >= 50.0
    assert report["progressive_discovery"]["recall_at_k"] >= 0.90
