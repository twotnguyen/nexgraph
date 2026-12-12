"""Kiểm thử MCP mega-tool `nexgraph_explore`, Markdown gọn và cờ `--compact-tools` / `--all-tools`."""
from __future__ import annotations

import json

import anyio
import pytest
from mcp.shared.memory import create_connected_server_and_client_session

from nexgraph_engine.analysis.query.explore import clear_session
from nexgraph_engine.interfaces.cli import _build_parser
from nexgraph_engine.interfaces.hook_guard import stamp_path
from nexgraph_engine.interfaces.mcp.server import COMPACT_SERVER_INSTRUCTIONS, build_server
from support import call, payload


@pytest.fixture
def flow_proj(api, copy_fixture, tmp_path):
    clear_session()
    root = copy_fixture("flow_app")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    return root, tmp_path / "appdata", pid


def _list_tools(server):
    async def run():
        async with create_connected_server_and_client_session(server._mcp_server) as client:
            init = await client.initialize()
            tools = (await client.list_tools()).tools
            return init.instructions, tools

    return anyio.run(run)


def test_mcp_nexgraph_explore_markdown_saves_tokens_over_json(flow_proj):
    root, data_dir, pid = flow_proj
    server = build_server(root, data_dir)

    md_res = call(server, "nexgraph_explore", {
        "query": "login_user check_password find_user",
        "budget": 6000,
        "format": "markdown",
    })
    assert md_res.isError is False
    md_text = "\n".join(c.text for c in md_res.content)
    assert "# Explore:" in md_text and "login_user" in md_text and "\t" in md_text
    assert stamp_path(data_dir, pid).is_file()

    json_res = call(server, "nexgraph_explore", {
        "query": "login_user check_password find_user",
        "budget": 6000,
        "format": "json",
    })
    assert json_res.isError is False
    json_text = "\n".join(c.text for c in json_res.content)
    parsed = json.loads(json_text)
    assert parsed["items"]
    # Markdown gọn phải tiết kiệm đáng kể phần vỏ so với JSON đầy đủ (>= 20%).
    savings = 1.0 - (len(md_text) / len(json_text))
    assert savings >= 0.20, f"Kỳ vọng tiết kiệm >=20%, thực tế {savings:.2%} ({len(md_text)} vs {len(json_text)})"


def test_mcp_nexgraph_explore_session_dedup_and_blast_radius(flow_proj):
    root, data_dir, _ = flow_proj
    server = build_server(root, data_dir)

    first = payload(call(server, "nexgraph_explore", {
        "query": "service.py:5",
        "session_id": "mcp-s1",
        "include_blast_radius": True,
        "format": "json",
    }))
    assert first["items"] and first["blast_radius"] is not None

    second_md = call(server, "nexgraph_explore", {
        "query": "service.py:5",
        "session_id": "mcp-s1",
        "format": "markdown",
    })
    assert second_md.isError is False
    text = "\n".join(c.text for c in second_md.content)
    assert "dedup" in text.lower()


def test_mcp_nexgraph_explore_enforces_source_policy(flow_proj):
    root, data_dir, _ = flow_proj
    (root / ".gitignore").write_text("repo.py\n", encoding="utf-8")
    server = build_server(root, data_dir)
    res = call(server, "nexgraph_explore", {"query": "find_user save_session", "format": "markdown"})
    assert res.isError is False
    text = "\n".join(c.text for c in res.content)
    assert "repo.py" not in text


def test_compact_tools_vs_all_tools_mode(flow_proj):
    root, data_dir, _ = flow_proj
    compact_server = build_server(root, data_dir, compact_tools=True)
    instructions, tools = _list_tools(compact_server)
    assert instructions == COMPACT_SERVER_INSTRUCTIONS
    assert [t.name for t in tools] == ["nexgraph_explore"]
    assert tools[0].annotations and tools[0].annotations.readOnlyHint is True

    full_server = build_server(root, data_dir, compact_tools=False)
    _, full_tools = _list_tools(full_server)
    full_names = {t.name for t in full_tools}
    assert {"nexgraph_explore", "affected", "query_graph", "search"} <= full_names
    assert len(full_names) >= 31

    # Cờ CLI --compact-tools và --all-tools hoạt động đúng.
    a_compact = _build_parser().parse_args(["mcp", "--project", str(root), "--compact-tools"])
    a_all = _build_parser().parse_args(["mcp", "--project", str(root), "--all-tools"])
    a_default = _build_parser().parse_args(["mcp", "--project", str(root)])
    assert a_compact.compact_tools is True
    assert a_all.compact_tools is False
    assert a_default.compact_tools is False
