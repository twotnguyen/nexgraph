"""Kiểm thử tích hợp M5.2a Wave 2 (`G041` `+batch_query`): HTTP /v1 ↔ MCP parity, bảo mật & ngân sách."""
from __future__ import annotations

import json
from pathlib import Path

import anyio
from mcp.shared.memory import create_connected_server_and_client_session

from nexgraph_engine.interfaces.batch_query import MAX_STEPS
from nexgraph_engine.interfaces.mcp.server import build_server
from support import call, payload

MODEL_HEADERS = {"X-NexGraph-Audience": "model"}


def _build_batch_project(root: Path) -> None:
    (root / "src").mkdir(parents=True, exist_ok=True)
    (root / "secret").mkdir(parents=True, exist_ok=True)
    (root / "src" / "service.py").write_text(
        "def helper(x: int) -> int:\n"
        "    return x + 1\n\n"
        "def process_order(x: int) -> int:\n"
        "    return helper(x)\n",
        encoding="utf-8",
    )
    (root / "secret" / "hidden.py").write_text(
        "def hidden_secret() -> int:\n"
        "    return 42\n",
        encoding="utf-8",
    )


def _strip_latency(res: dict) -> dict:
    out = dict(res)
    out.pop("total_latency_ms", None)
    return out


def test_wave2_batch_query_http_mcp_parity_and_security(api, tmp_path):
    root = tmp_path / "wave2_proj"
    _build_batch_project(root)

    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")

    data_dir = Path(api.client.app.state.services.data_dir)
    server = build_server(root, data_dir)

    # 0. Xác nhận cả +batch_query và +search_tools đều đã qua cổng kiểm chứng G041 và có mặt
    async def list_names():
        async with create_connected_server_and_client_session(server._mcp_server) as client:
            return {t.name for t in (await client.list_tools()).tools}

    names = anyio.run(list_names)
    assert "batch_query" in names
    assert "search_tools" in names

    # 1. Parity HTTP /v1/projects/{pid}/batch-query (audience=model) <-> MCP batch_query
    req = {
        "steps": [
            {"id": "s1", "tool": "search", "params": {"query": "process_order"}, "limit": 5},
            {"id": "s2", "tool": "get_node", "params": {}, "depends_on": "s1", "ref_field": "node.id"},
            {
                "id": "s3",
                "tool": "get_neighbors",
                "params": {"direction": "both", "relation_filter": "calls"},
                "depends_on": "s1",
                "ref_field": "node.id",
                "limit": 10,
            },
            {"id": "s4", "tool": "get_architecture", "params": {"view": "blocks"}, "limit": 12},
        ],
        "token_budget": 65536,
        "byte_budget": 262144,
    }
    http_res = api.post(f"/v1/projects/{pid}/batch-query", json=req, headers=MODEL_HEADERS)
    assert http_res.status_code == 200, http_res.text
    mcp_res = payload(call(server, "batch_query", req))
    assert _strip_latency(http_res.json()) == _strip_latency(mcp_res)
    assert mcp_res["steps_executed"] == 4
    assert all(st["status"] == "ok" for st in mcp_res["steps"])
    assert mcp_res["steps"][1]["items"][0]["id"] == "src/service.py::process_order#function"

    # 2. SourcePolicy / ModelGraph chặn nút thuộc secret/
    sec_req = {
        "steps": [
            {"id": "s1", "tool": "get_node", "params": {"node_id": "secret/hidden.py::hidden_secret#function"}},
            {"id": "s2", "tool": "search", "params": {"query": "hidden_secret"}},
        ]
    }
    http_sec = api.post(f"/v1/projects/{pid}/batch-query", json=sec_req, headers=MODEL_HEADERS)
    assert http_sec.status_code == 200
    mcp_sec = payload(call(server, "batch_query", sec_req))
    assert _strip_latency(http_sec.json()) == _strip_latency(mcp_sec)
    assert mcp_sec["steps"][0]["status"] == "denied"
    assert mcp_sec["steps"][0]["error"]["code"] == "protected_source"
    assert "hidden_secret" not in json.dumps(mcp_sec["steps"][1]["items"])

    # 3. Fail-closed khi vượt MAX_STEPS, tool ngoài whitelist, lồng batch_query, hoặc tham số cấm
    too_many = {"steps": [{"id": f"s{i}", "tool": "search", "params": {"query": "helper"}} for i in range(MAX_STEPS + 1)]}
    r_many = api.post(f"/v1/projects/{pid}/batch-query", json=too_many, headers=MODEL_HEADERS)
    assert r_many.status_code == 400 and r_many.json()["error"]["code"] == "bad_param"
    assert call(server, "batch_query", too_many).isError is True

    nested = {"steps": [{"id": "s1", "tool": "batch_query", "params": {"steps": []}}]}
    r_nested = api.post(f"/v1/projects/{pid}/batch-query", json=nested, headers=MODEL_HEADERS)
    assert r_nested.status_code == 400 and r_nested.json()["error"]["code"] == "forbidden_tool"
    assert call(server, "batch_query", nested).isError is True

    non_wl = {"steps": [{"id": "s1", "tool": "remember", "params": {"kind": "lesson"}}]}
    r_non_wl = api.post(f"/v1/projects/{pid}/batch-query", json=non_wl, headers=MODEL_HEADERS)
    assert r_non_wl.status_code == 400 and r_non_wl.json()["error"]["code"] == "forbidden_tool"
    assert call(server, "batch_query", non_wl).isError is True

    bad_param = {"steps": [{"id": "s1", "tool": "search", "params": {"query": "helper", "cypher": "MATCH (n) RETURN n"}}]}
    r_bad_p = api.post(f"/v1/projects/{pid}/batch-query", json=bad_param, headers=MODEL_HEADERS)
    assert r_bad_p.status_code == 400 and r_bad_p.json()["error"]["code"] == "forbidden_param"
    assert call(server, "batch_query", bad_param).isError is True

    # 4. Cắt ngân sách byte_budget fail-closed
    tight = {
        "steps": [
            {"id": "s1", "tool": "search", "params": {"query": "helper"}},
            {"id": "s2", "tool": "get_node", "params": {"node_id": "src/service.py::process_order#function"}},
        ],
        "byte_budget": 100,
    }
    http_tight = api.post(f"/v1/projects/{pid}/batch-query", json=tight, headers=MODEL_HEADERS)
    mcp_tight = payload(call(server, "batch_query", tight))
    assert http_tight.status_code == 200
    assert _strip_latency(http_tight.json()) == _strip_latency(mcp_tight)
    assert mcp_tight["truncated"] is True
    assert mcp_tight["stopped_reason"] == "budget_exceeded"
