"""G001/Bước 04 — hợp đồng `tools/list` ba chế độ và đối chiếu HTTP/MCP trên cùng entry.

Snapshot `__snapshots__/mcp_tools_cc3323df.json` chụp từ revision cc3323df (engine 1.1.0rc1, mcp SDK 1.30.0):
danh sách tool, mô tả, tham số bắt buộc, annotations, inputSchema/outputSchema đầy đủ cho
default (40) / global (41) / compact (1). Sửa hợp đồng tool có chủ đích thì cập nhật snapshot;
lệch ngoài ý muốn làm test đỏ.

Đối chiếu HTTP `/v1/projects/{pid}/...` với MCP trên fixture `flow_app` đã lập chỉ mục:
- HTTP không có header `X-NexGraph-Audience: model` là đường UI (trả cả nguồn thô);
- HTTP có header `model` và MCP cùng áp ModelGraph/SourcePolicy → payload phải trùng khít.
"""

from __future__ import annotations

import json
import urllib.parse
from pathlib import Path

import anyio
from mcp.shared.memory import create_connected_server_and_client_session

from nexgraph_engine.interfaces.mcp.server import build_server
from support import call, payload

SNAPSHOT = Path(__file__).parent / "__snapshots__" / "mcp_tools_cc3323df.json"
MODES = {"default": {}, "global": {"global_graph": True}, "compact": {"compact_tools": True}}
COUNTS = {"default": 40, "global": 41, "compact": 1}
MODEL_HEADERS = {"X-NexGraph-Audience": "model"}


def _tools(server):
    async def run():
        async with create_connected_server_and_client_session(server._mcp_server) as client:
            return (await client.list_tools()).tools
    return anyio.run(run)


def _tool_contract(tool) -> dict:
    return {
        "name": tool.name,
        "description": tool.description,
        "required": list(tool.inputSchema.get("required", [])),
        "annotations": tool.annotations.model_dump() if tool.annotations else None,
        "inputSchema": tool.inputSchema,
        "outputSchema": tool.outputSchema,
    }


def _pid(api) -> str:
    projects = api.get("/v1/projects").json()
    assert len(projects) == 1
    return projects[0]["project_id"]


def _q(value: str) -> str:
    return urllib.parse.quote(value, safe="")


def test_tools_list_contract_matches_snapshot(indexed_flow):
    root, app_dir = indexed_flow
    snap = json.loads(SNAPSHOT.read_text(encoding="utf-8"))
    for mode, kwargs in MODES.items():
        tools = _tools(build_server(root, app_dir, **kwargs))
        names = [t.name for t in tools]
        assert len(names) == len(set(names)) == COUNTS[mode] == snap["modes"][mode]["count"]
        live = [_tool_contract(t) for t in tools]
        assert live == snap["modes"][mode]["tools"], f"tools/list mode={mode} lệch snapshot {SNAPSHOT.name}"


def test_mode_tool_sets_do_not_leak_out_of_scope(indexed_flow):
    root, app_dir = indexed_flow
    default = {t.name: t for t in _tools(build_server(root, app_dir))}
    global_ = {t.name: t for t in _tools(build_server(root, app_dir, global_graph=True))}
    compact_srv = build_server(root, app_dir, compact_tools=True)
    compact = {t.name: t for t in _tools(compact_srv)}

    assert (len(default), len(global_), len(compact)) == (40, 41, 1)
    assert set(compact) == {"nexgraph_explore"}
    assert set(default) - set(global_) == set()
    assert set(global_) - set(default) == {"list_repositories"}
    assert "list_repositories" not in default
    assert "repository" not in default["query_graph"].inputSchema["properties"]
    assert "repository" in global_["query_graph"].inputSchema["properties"]
    # query_graph được thay thế (không nhân đôi) khi bật --global.
    assert len([t for t in _tools(build_server(root, app_dir, global_graph=True)) if t.name == "query_graph"]) == 1

    # compact chỉ gọi được mega-tool; tool ngoài tập bị từ chối.
    blocked = call(compact_srv, "search", {"query": "login"})
    assert blocked.isError is True and "Unknown tool: search" in blocked.content[0].text
    explored = payload(call(compact_srv, "nexgraph_explore", {"query": "login", "format": "json"}))
    assert explored["items"] and explored["query"] == "login"


def test_annotations_read_only_except_remember(indexed_flow):
    root, app_dir = indexed_flow
    read_only, writes = [], []
    for mode, kwargs in MODES.items():
        for tool in _tools(build_server(root, app_dir, **kwargs)):
            ann = tool.annotations
            assert ann is not None, (mode, tool.name)
            hints = (ann.readOnlyHint, ann.destructiveHint, ann.idempotentHint, ann.openWorldHint)
            if tool.name == "remember":
                assert hints == (False, False, True, False), (mode, tool.name, hints)
                writes.append(tool.name)
            else:
                assert hints == (True, False, True, False), (mode, tool.name, hints)
                read_only.append(tool.name)
    assert set(writes) == {"remember"}
    assert "remember" in {t.name for t in _tools(build_server(root, app_dir))}
    assert len(read_only) == sum(COUNTS.values()) - 2  # default 39 đọc + global 40 đọc (thêm list_repositories) + compact 1


def test_remember_writes_memory_not_project_files(api, indexed_flow):
    root, app_dir = indexed_flow
    pid = _pid(api)
    source_files = ("app.py", "repo.py", "service.py", "test_service.py")
    before = {name: (root / name).read_bytes() for name in source_files}
    server = build_server(root, app_dir)
    note = "G001 ghi chú kiểm thử remember"

    saved = payload(call(server, "remember", {
        "kind": "lesson", "text": note, "node_ids": ["service.py::login_user#function"]}))
    assert saved["created"] is True and saved["id"] >= 1

    recalled = payload(call(server, "recall", {"query": note}))
    assert [m["text"] for m in recalled["memories"]] == [note]
    http = api.get(f"/v1/projects/{pid}/memory", params={"q": note})
    assert http.status_code == 200
    assert [m["text"] for m in http.json()["memories"]] == [note]
    after = {name: (root / name).read_bytes() for name in source_files}
    assert after == before


def test_missing_and_invalid_params_return_tool_errors(indexed_flow):
    root, app_dir = indexed_flow
    server = build_server(root, app_dir)
    cases = [
        ("search", {}, "query"),                                      # thiếu bắt buộc
        ("search", {"query": 123}, "string"),                         # sai kiểu
        ("shortest_path", {"source": "service.py::login_user#function"}, "target"),
        ("read_code", {}, "file"),
        ("get_callers", {}, "node_id"),
        ("affected", {}, "seed"),
        ("remember", {"kind": "lesson"}, "text"),
        ("get_context", {"question": "login", "mode": "xyz"}, "mode"),  # sai enum
        ("remember", {"kind": "nope", "text": "x"}, "kind"),
    ]
    for name, args, needle in cases:
        result = call(server, name, args)
        assert result.isError is True, (name, args)
        text = result.content[0].text
        assert text.startswith(f"Error executing tool {name}:"), text
        assert needle in text, (name, args, text)

    # Lỗi nghiệp vụ (không phải validation schema) cũng trả isError + thông báo tiếng Việt.
    missing_label = call(server, "get_node", {})
    assert missing_label.isError is True and "Cần label hoặc node_id" in missing_label.content[0].text
    unknown_node = call(server, "get_node", {"node_id": "khong-co#x"})
    assert unknown_node.isError is True and "Không có nút khong-co#x" in unknown_node.content[0].text
    bad_kind = call(server, "find", {"query": "login", "kind": "nope"})
    assert bad_kind.isError is True and "Loại nút không hợp lệ" in bad_kind.content[0].text
    unindexed = call(server, "read_code", {"file": "missing.py"})
    assert unindexed.isError is True and "chưa được lập chỉ mục" in unindexed.content[0].text
    traversal = call(server, "read_code", {"file": "../x.py"})
    assert traversal.isError is True and "tương đối" in traversal.content[0].text


def test_http_and_mcp_agree_on_same_entry(api, indexed_flow):
    root, app_dir = indexed_flow
    pid = _pid(api)
    server = build_server(root, app_dir)

    # get_node: cùng nút service.py::login_user#function.
    node_id = "service.py::login_user#function"
    http_node = api.get(f"/v1/projects/{pid}/nodes/{_q(node_id)}").json()
    http_node_model = api.get(f"/v1/projects/{pid}/nodes/{_q(node_id)}", headers=MODEL_HEADERS).json()
    mcp_node = payload(call(server, "get_node", {"node_id": node_id}))
    assert http_node == http_node_model == mcp_node
    assert {"id", "kind", "label", "file", "line_start", "line_end", "community_id"} <= set(mcp_node)

    # read_code: cùng lát service.py dòng 4–7.
    http_code = api.get(f"/v1/projects/{pid}/code", params={"file": "service.py", "start": 4, "end": 7}).json()
    http_code_model = api.get(f"/v1/projects/{pid}/code", params={"file": "service.py", "start": 4, "end": 7},
                              headers=MODEL_HEADERS).json()
    mcp_code = payload(call(server, "read_code", {"file": "service.py", "start": 4, "end": 7}))
    assert http_code == http_code_model == mcp_code
    assert set(mcp_code) == {"file", "language", "start", "end", "text", "truncated", "stale"}
    assert "def login_user(body):" in mcp_code["text"] and mcp_code["language"] == "python"

    # affected: cùng hạt giống repo.py::find_user#function, calls, depth=2.
    body = {"seed": "repo.py::find_user#function", "relation_filter": "calls", "depth": 2}
    http_aff = api.post(f"/v1/projects/{pid}/affected", json=body).json()
    http_aff_model = api.post(f"/v1/projects/{pid}/affected", json=body, headers=MODEL_HEADERS).json()
    mcp_aff = payload(call(server, "affected", body))
    assert http_aff == http_aff_model == mcp_aff
    assert {"service.py::login_user#function", "app.py::login#function"} <= {
        hit["node"]["id"] for hit in mcp_aff["hits"]}


def test_mcp_hides_ignored_source_like_http_model_audience(api, indexed_flow):
    """trường HTTP (không header model) có mà MCP ẩn là hợp lệ: ModelGraph/SourcePolicy loại app.py."""
    root, app_dir = indexed_flow
    pid = _pid(api)
    server = build_server(root, app_dir)
    node_id = "app.py::login#function"
    # Trước khi .gitignore: hai đường đều thấy app.py.
    (root / ".gitignore").write_text("app.py\n", encoding="utf-8")

    # get_node: HTTP UI vẫn trả nút; HTTP model + MCP ẩn theo chính sách nguồn.
    raw = api.get(f"/v1/projects/{pid}/nodes/{_q(node_id)}")
    assert raw.status_code == 200 and raw.json()["file"] == "app.py"
    blocked_http = api.get(f"/v1/projects/{pid}/nodes/{_q(node_id)}", headers=MODEL_HEADERS)
    assert blocked_http.status_code == 403 and blocked_http.json()["error"]["code"] == "protected_source"
    blocked_mcp = call(server, "get_node", {"node_id": node_id})
    assert blocked_mcp.isError is True and "Nguồn bị loại khỏi ngữ cảnh AI" in blocked_mcp.content[0].text

    # search: HTTP UI có app.py; HTTP model == MCP, cả hai không còn nút nào của app.py.
    def _ids(hits):
        return [h["node"]["id"] for h in hits]

    raw_ids = _ids(api.get(f"/v1/projects/{pid}/search", params={"q": "login"}).json())
    assert "app.py::login#function" in raw_ids
    model_ids = _ids(api.get(f"/v1/projects/{pid}/search", params={"q": "login"},
                             headers=MODEL_HEADERS).json())
    mcp_ids = _ids(payload(call(server, "search", {"query": "login"})))
    assert model_ids == mcp_ids and not any(i.startswith("app.py") for i in mcp_ids)

    # read_code: HTTP UI đọc được app.py; HTTP model + MCP từ chối cùng mã lỗi nguồn.
    assert api.get(f"/v1/projects/{pid}/code", params={"file": "app.py"}).status_code == 200
    blocked_code = api.get(f"/v1/projects/{pid}/code", params={"file": "app.py"}, headers=MODEL_HEADERS)
    assert blocked_code.status_code == 403 and blocked_code.json()["error"]["code"] == "protected_source"
    blocked_read = call(server, "read_code", {"file": "app.py"})
    assert blocked_read.isError is True and "Nguồn bị loại khỏi ngữ cảnh AI" in blocked_read.content[0].text

    # affected: cả nhánh HTTP (kể cả không header) và MCP đều lọc theo chính sách nguồn → trùng khít.
    body = {"seed": "repo.py::find_user#function", "relation_filter": "calls", "depth": 2}
    http_aff = api.post(f"/v1/projects/{pid}/affected", json=body, headers=MODEL_HEADERS).json()
    mcp_aff = payload(call(server, "affected", body))
    assert http_aff == mcp_aff
    assert all(hit["node"]["file"] != "app.py" for hit in mcp_aff["hits"])
