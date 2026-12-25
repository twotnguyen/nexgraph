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
COUNTS = {"default": 47, "global": 48, "compact": 1}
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

    assert (len(default), len(global_), len(compact)) == (47, 48, 1)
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
    assert len(read_only) == sum(COUNTS.values()) - 2  # default 43 đọc + global 44 đọc (thêm list_repositories) + compact 1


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


def test_mcp_m13c_architecture_node_sections_trace_flow_and_evidence_xor(api, tmp_path):
    """M1.3c: get_architecture(view='features'), get_node(sections=...), trace_flow(code_order/boundaries), get_evidence XOR."""
    root = tmp_path / "m13c_mcp"
    (root / "src").mkdir(parents=True)
    (root / "secret").mkdir(parents=True)
    (root / "package.json").write_text(
        json.dumps({"name": "m13c-mcp", "dependencies": {"@nestjs/common": "^10.0.0"}}),
        encoding="utf-8",
    )
    (root / "src" / "orders.service.ts").write_text(
        "export class OrdersService {\n"
        "  helper(v: number) {\n"
        "    if (v > 0) return this.confirm(v - 1);\n"
        "    return v;\n"
        "  }\n"
        "  confirm(v: number) {\n"
        "    const a = this.helper(v);\n"
        "    const b = this.helper(v);\n"
        "    return a + b;\n"
        "  }\n"
        "}\n",
        encoding="utf-8",
    )
    (root / "src" / "orders.controller.ts").write_text(
        "import { Controller, Post } from '@nestjs/common';\n"
        "import { OrdersService } from './orders.service';\n\n"
        "@Controller('orders')\n"
        "export class OrdersController {\n"
        "  constructor(private readonly svc: OrdersService) {}\n"
        "  @Post('confirm')\n"
        "  confirmOrder() {\n"
        "    return this.svc.confirm(1);\n"
        "  }\n"
        "}\n",
        encoding="utf-8",
    )
    (root / "src" / "partial.py").write_text(
        "def ok_part():\n    return 1\n\ndef broken(:\n    pass\n",
        encoding="utf-8",
    )
    (root / "secret" / "hidden.ts").write_text(
        "export function hiddenSecret() { return 42; }\n",
        encoding="utf-8",
    )

    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")

    # Tạo graph.json compat giả lập để kiểm chứng bypass vendor_text khi truyền sections / view='features'.
    (root / ".nexgraph" / "graph.json").write_text(
        json.dumps({
            "nodes": [{"id": "orders_confirm", "label": "confirm", "source_file": "src/orders.service.ts"}],
            "links": [],
        }),
        encoding="utf-8",
    )
    (root / ".nexgraph" / "legacy-build").unlink(missing_ok=True)

    server = build_server(root, tmp_path / "appdata_m13c")

    # 1. get_architecture(view="features") trả feature_groups + evidence đã lọc SourcePolicy
    feat_arch = payload(call(server, "get_architecture", {"view": "features"}))
    assert feat_arch["view"] == "features"
    assert isinstance(feat_arch["feature_groups"], list) and len(feat_arch["feature_groups"]) >= 1
    assert "secret/hidden.ts" not in json.dumps(feat_arch)

    # Default view="blocks" giữ nguyên
    block_arch = payload(call(server, "get_architecture", {}))
    assert "blocks" in block_arch and "links" in block_arch

    # 2. get_node(..., sections=["calls", "lesson"]) bỏ qua vendor_text, giữ partial_extraction và lọc SourcePolicy
    confirm_id = "src/orders.service.ts::OrdersService.confirm#method"
    helper_id = "src/orders.service.ts::OrdersService.helper#method"
    node_full = payload(call(server, "get_node", {"node_id": confirm_id, "sections": ["calls", "lesson"]}))
    assert isinstance(node_full, dict)
    assert node_full["id"] == confirm_id
    assert node_full["sections"] == ["calls", "lesson"]
    assert helper_id in [n["id"] for n in node_full["calls"]["callees"]["nodes"]]
    assert isinstance(node_full["lessons"], list) and len(node_full["lessons"]) >= 1
    assert "secret/hidden.ts" not in json.dumps(node_full)

    partial_node = payload(call(server, "get_node", {"node_id": "src/partial.py::ok_part#function", "sections": "calls"}))
    assert partial_node["partial_extraction"]["warning"]

    assert call(server, "get_node", {"node_id": confirm_id, "sections": []}).isError is True
    assert call(server, "get_node", {"node_id": confirm_id, "sections": ["invalid"]}).isError is True
    assert call(server, "get_node", {"node_id": "secret/hidden.ts::hiddenSecret#function", "sections": "calls"}).isError is True

    # 3. trace_flow hỗ trợ view="code_order" & include_boundaries=True
    traced = payload(call(server, "trace_flow", {
        "entry": confirm_id,
        "view": "code_order",
        "include_boundaries": True,
    }))
    assert traced["view"] == "code_order"
    assert isinstance(traced["call_sites"], list) and len(traced["call_sites"]) >= 2
    assert isinstance(traced["boundaries"], list) and len(traced["boundaries"]) >= 1

    # 4. get_evidence: kiểm tra XOR nghiêm ngặt và trả edge_evidence khi truyền edge
    assert call(server, "get_evidence", {}).isError is True
    assert call(server, "get_evidence", {"from_block": "dir:src"}).isError is True
    assert call(server, "get_evidence", {
        "from_block": "dir:src",
        "to_block": "dir:src",
        "edge": {"source_id": confirm_id, "target_id": helper_id},
    }).isError is True
    assert call(server, "get_evidence", {
        "edge": {"source_id": confirm_id, "target_id": "secret/hidden.ts::hiddenSecret#function"},
    }).isError is True

    ev_edge = payload(call(server, "get_evidence", {
        "edge": {"source_id": confirm_id, "target_id": helper_id},
    }))
    assert ev_edge["source_id"] == confirm_id
    assert ev_edge["target_id"] == helper_id
    assert ev_edge["edge_count"] >= 1
    assert ev_edge["resolution_chain"]


def test_mcp_m21_wave1_tools_and_parity(api, tmp_path):
    """M2.1-int: kiểm tra thông suốt HTTP + MCP + ModelGraph/SourcePolicy cho G009, G010, G011, G012."""
    root = tmp_path / "m21_int"
    (root / "src").mkdir(parents=True)
    (root / "secret").mkdir(parents=True)
    (root / "src" / "auth.ts").write_text(
        "export interface AuthPort { login(user: string): boolean; }\n"
        "export class JwtAuth implements AuthPort {\n"
        "  login(user: string): boolean { return Boolean(user); }\n"
        "}\n"
        "export function runFlow(paid: boolean, course: boolean) {\n"
        "  if (paid) return false;\n"
        "  if (course) return new JwtAuth().login('u');\n"
        "  return true;\n"
        "}\n",
        encoding="utf-8",
    )
    (root / "secret" / "hidden.ts").write_text(
        "export function hiddenFn() { return 1; }\n",
        encoding="utf-8",
    )

    pid = api.open(root)["project_id"]
    # G009: preflight scan với include_globs và policy_exclude
    scan_res = api.get(
        f"/v1/projects/{pid}/scan",
        params=[("include_globs", "src/**"), ("policy_exclude", "secret/**")],
    )
    assert scan_res.status_code == 200
    assert scan_res.json()["preflight"]["total_files"] >= 1

    # G009: start index với scope_snapshot
    job = api.post(
        f"/v1/projects/{pid}/index",
        json={"include_globs": ["src/**", "secret/**"], "scope_snapshot": {"subdir": None, "precision_mode": "standard"}},
    )
    assert job.status_code == 202
    job_id = job.json()["job_id"]
    import time
    deadline = time.time() + 30
    while time.time() < deadline:
        st = api.get(f"/v1/jobs/{job_id}").json()["state"]
        if st in ("done", "error", "cancelled"):
            assert st == "done"
            break
        time.sleep(0.02)

    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")
    # Giả lập .nexgraph/graph.json để bảo đảm mọi cờ mới của MCP luôn bypass vendor_text.
    (root / ".nexgraph" / "graph.json").write_text(
        json.dumps({"nodes": [{"id": "runFlow", "label": "runFlow", "source_file": "src/auth.ts"}], "links": []}),
        encoding="utf-8",
    )
    (root / ".nexgraph" / "legacy-build").unlink(missing_ok=True)
    server = build_server(root, tmp_path / "appdata_m21")

    # 1. G009: graph_stats(sections=["preflight", "index_runs", "scip", "health"]) & HTTP /stats + /scip
    mcp_stats = payload(call(server, "graph_stats", {"sections": ["preflight", "index_runs", "scip", "health"]}))
    http_stats = api.get(
        f"/v1/projects/{pid}/stats",
        params={"sections": "preflight,index_runs,scip,health"},
        headers=MODEL_HEADERS,
    ).json()
    assert mcp_stats["sections"] == ["preflight", "index_runs", "scip", "health"]
    assert mcp_stats["health"]["score"] == http_stats["health"]["score"]
    assert mcp_stats["preflight"]["excluded_samples"] == {}
    assert "secret/hidden.ts" not in json.dumps(mcp_stats)
    assert len(mcp_stats["index_runs"]["runs"]) >= 1
    http_scip = api.get(f"/v1/projects/{pid}/scip", headers=MODEL_HEADERS)
    assert http_scip.status_code == 200 and http_scip.json() == mcp_stats["scip"]

    # 2. G010 & G011 & G012: get_node(sections=["scip", "twin", "profile"]) & anchor
    run_flow_id = "src/auth.ts::runFlow#function"
    mcp_node = payload(call(server, "get_node", {"node_id": run_flow_id, "sections": ["scip", "twin", "profile"]}))
    http_node = api.get(
        f"/v1/projects/{pid}/nodes/{_q(run_flow_id)}",
        params={"sections": "scip,twin,profile"},
        headers=MODEL_HEADERS,
    ).json()
    assert mcp_node["id"] == http_node["id"] == run_flow_id
    assert mcp_node["twin"]["provenance"] == "deterministic"
    assert mcp_node["profile"]["resolved"] is True
    assert "scip" in mcp_node and "scip" in http_node

    by_anchor = payload(call(server, "get_node", {"anchor": "src/auth.ts:5", "sections": "profile"}))
    assert by_anchor["id"] == run_flow_id
    assert call(server, "get_node", {"node_id": "secret/hidden.ts::hiddenFn#function", "sections": "twin"}).isError is True

    # 3. G010: get_neighbors(relations="implementations") & HTTP /implementations + /neighbors?relations=implementations
    auth_port_id = "src/auth.ts::AuthPort#class"
    mcp_impls = payload(call(server, "get_neighbors", {"node_id": auth_port_id, "relations": "implementations"}))
    http_impls = api.get(
        f"/v1/projects/{pid}/neighbors",
        params={"node": auth_port_id, "relations": "implementations"},
        headers=MODEL_HEADERS,
    ).json()
    assert mcp_impls == http_impls
    http_impl_candidates = api.get(
        f"/v1/projects/{pid}/implementations",
        params={"node": auth_port_id},
        headers=MODEL_HEADERS,
    )
    assert http_impl_candidates.status_code == 200
    assert "JwtAuth" in json.dumps(http_impl_candidates.json())

    # 4. G011: trace_flow(include_guards=True, include_effects=True) & HTTP /flows/twin
    mcp_trace = payload(call(server, "trace_flow", {
        "entry": run_flow_id,
        "view": "code_order",
        "include_guards": True,
        "include_effects": True,
    }))
    http_trace = api.get(
        f"/v1/projects/{pid}/trace",
        params={"entry": run_flow_id, "view": "code_order", "include_guards": "true", "include_effects": "true"},
        headers=MODEL_HEADERS,
    ).json()
    assert mcp_trace == http_trace
    assert api.get(f"/v1/projects/{pid}/flows/twin", params={"file": "secret/hidden.ts"}, headers=MODEL_HEADERS).status_code == 403
    file_twin = api.get(f"/v1/projects/{pid}/flows/twin", params={"file": "src/auth.ts"}, headers=MODEL_HEADERS)
    assert file_twin.status_code == 200 and file_twin.json()["provenance"] == "deterministic"

    # 5. G012: get_context(sections="excerpts", excerpts=[...], offset=0, byte_budget=2000) & SourcePolicy
    excerpts_req = [
        {"file": "src/auth.ts", "start_line": 1, "end_line": 4, "label": "AuthPort"},
        {"file": "src/auth.ts", "start_line": 3, "end_line": 6, "label": "JwtAuth"},
        {"file": "secret/hidden.ts", "start_line": 1, "end_line": 1, "label": "Secret"},
    ]
    mcp_ctx = payload(call(server, "get_context", {
        "sections": "excerpts",
        "excerpts": excerpts_req,
        "offset": 0,
        "byte_budget": 2000,
    }))
    http_ctx = api.post(
        f"/v1/projects/{pid}/context",
        json={"sections": "excerpts", "excerpts": excerpts_req, "offset": 0, "byte_budget": 2000},
        headers=MODEL_HEADERS,
    ).json()
    assert mcp_ctx == http_ctx
    assert len(mcp_ctx["items"]) == 1
    assert mcp_ctx["items"][0]["start_line"] == 1 and mcp_ctx["items"][0]["end_line"] == 6
    assert len(mcp_ctx["items"][0]["anchors"]) == 2
    assert "secret/hidden.ts" not in json.dumps(mcp_ctx)
    assert "hiddenFn" not in json.dumps(mcp_ctx)


def test_m23_int_mcp_and_http_parity(tmp_path, api):
    """M2.3-int: xác thực đồng bộ G014 & G017 qua MCP (bypass vendor_text + SourcePolicy) và HTTP."""
    root = tmp_path / "proj_m23"
    (root / "src").mkdir(parents=True)
    (root / "secret").mkdir(parents=True)
    (root / "src" / "a.ts").write_text(
        "import { bStep } from './b';\nexport function aEntry() { return bStep(); }\n",
        encoding="utf-8",
    )
    (root / "src" / "b.ts").write_text(
        "import type { aEntry } from './a';\nexport function bStep() { return 42; }\n",
        encoding="utf-8",
    )
    (root / "secret" / "hidden.ts").write_text(
        "export function secretFn() { return 99; }\n",
        encoding="utf-8",
    )

    pid = api.open(root)["project_id"]
    job = api.post(f"/v1/projects/{pid}/index", json={"include_globs": ["src/**", "secret/**"]})
    assert job.status_code == 202
    job_id = job.json()["job_id"]
    import time
    deadline = time.time() + 30
    while time.time() < deadline:
        st = api.get(f"/v1/jobs/{job_id}").json()["state"]
        if st in ("done", "error", "cancelled"):
            assert st == "done"
            break
        time.sleep(0.02)

    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")
    # Giả lập .nexgraph/graph.json để chứng minh các cờ mới G014/G017 bypass vendor_text.
    (root / ".nexgraph" / "graph.json").write_text(
        json.dumps({"nodes": [{"id": "aEntry", "label": "aEntry", "source_file": "src/a.ts"}], "links": []}),
        encoding="utf-8",
    )
    (root / ".nexgraph" / "legacy-build").unlink(missing_ok=True)
    server = build_server(root, tmp_path / "appdata_m23")

    a_id = "src/a.ts::aEntry#function"
    b_id = "src/b.ts::bStep#function"
    hidden_id = "secret/hidden.ts::secretFn#function"

    # G014: shortest_path mở rộng & POST /paths
    mcp_path = payload(call(server, "shortest_path", {
        "source": a_id,
        "target": b_id,
        "alternatives": 2,
        "relations": "CALLS",
        "direction": "out",
    }))
    http_path = api.post(
        f"/v1/projects/{pid}/paths",
        json={"node_ids": [a_id, b_id], "alternatives": 2, "relations": "CALLS", "direction": "out"},
        headers=MODEL_HEADERS,
    ).json()
    assert mcp_path == http_path
    assert api.post(
        f"/v1/projects/{pid}/paths",
        json={"node_ids": [a_id, hidden_id], "alternatives": 2},
        headers=MODEL_HEADERS,
    ).status_code == 403

    # G014: get_arch_pattern(sections=["cycles"]) & GET /cycles
    mcp_arch = payload(call(server, "get_arch_pattern", {"sections": ["cycles"], "scope": "file"}))
    http_cycles = api.get(
        f"/v1/projects/{pid}/cycles",
        params={"scope": "file", "include_details": "true"},
        headers=MODEL_HEADERS,
    ).json()
    assert mcp_arch["cycles"] == http_cycles
    assert "partial_scan" in mcp_arch["cycles"]
    assert "secret/hidden.ts" not in json.dumps(mcp_arch)

    # G014: get_reading_order mở rộng (exclude_type_only + exclude_edges) & GET /topo-order + /topo
    mcp_topo = payload(call(server, "get_reading_order", {
        "scope": "file",
        "direction": "execution",
        "exclude_type_only": True,
    }))
    http_topo = api.get(
        f"/v1/projects/{pid}/topo-order",
        params={"scope": "file", "direction": "execution", "exclude_type_only": "true"},
        headers=MODEL_HEADERS,
    ).json()
    assert mcp_topo == http_topo
    assert mcp_topo["scc_count"] == 0
    assert "secret/hidden.ts" not in json.dumps(mcp_topo)

    mcp_topo_excl = payload(call(server, "get_reading_order", {
        "scope": "file",
        "direction": "build",
        "exclude_edges": [["src/b.ts", "src/a.ts"]],
    }))
    http_topo_excl = api.get(
        f"/v1/projects/{pid}/topo",
        params={"scope": "file", "direction": "build", "exclude_edges": "src/b.ts->src/a.ts"},
        headers=MODEL_HEADERS,
    ).json()
    assert mcp_topo_excl == http_topo_excl
    assert mcp_topo_excl["scc_count"] == 0

    # G017: get_community(sections=["guide"]) & GET /communities/{cid}?sections=guide
    report_comms = api.get(f"/v1/projects/{pid}/report", headers=MODEL_HEADERS).json().get("communities") or []
    if not report_comms:
        api.post(f"/v1/projects/{pid}/communities")
        report_comms = api.get(f"/v1/projects/{pid}/report", headers=MODEL_HEADERS).json().get("communities") or []
    cid = report_comms[0]["id"]
    mcp_comm = payload(call(server, "get_community", {"community_id": cid, "sections": ["guide"]}))
    http_comm = api.get(
        f"/v1/projects/{pid}/communities/{_q(cid)}",
        params={"sections": "guide"},
        headers=MODEL_HEADERS,
    ).json()
    assert isinstance(mcp_comm, dict) and mcp_comm["guide"]["offline"] is True
    assert mcp_comm["guide"] == http_comm["guide"]
    assert "secret/hidden.ts" not in json.dumps(mcp_comm)

    # G017: nexgraph_explore(intent="study") & POST /explore
    mcp_study_exp = payload(call(server, "nexgraph_explore", {
        "query": "aEntry",
        "format": "json",
        "intent": "study",
        "hint_level": 1,
        "revealed": False,
    }))
    http_study_exp = api.post(
        f"/v1/projects/{pid}/explore",
        json={"query": "aEntry", "format": "json", "intent": "study", "hint_level": 1, "revealed": False},
        headers=MODEL_HEADERS,
    ).json()
    assert mcp_study_exp["study_guidance"] == http_study_exp["study_guidance"]
    assert mcp_study_exp["study_guidance"]["revealed"] is False
    assert mcp_study_exp["study_guidance"]["evidence_explanation"] is None
    assert str(mcp_study_exp["study_guidance"]["target_node_id"]).startswith("study:target:")
    assert "aEntry" not in json.dumps(
        {"items": mcp_study_exp["items"], "pointers": mcp_study_exp["pointers"], "study_guidance": mcp_study_exp["study_guidance"]},
        ensure_ascii=False,
    )

    # G017 HTTP: study/trails CRUD + 409 conflict + rebind + resolve
    created = api.post(
        f"/v1/projects/{pid}/study/trails",
        json={
            "id": "trail-m23",
            "title": "Hành trình A",
            "steps": [{"step_id": "s1", "order": 1, "title": "Bước 1", "node_id": a_id, "file": "src/a.ts"}],
            "current_step": 0,
            "path": [a_id],
        },
    )
    assert created.status_code == 200 and created.json()["revision"] == 1
    assert api.get(f"/v1/projects/{pid}/study/trails", headers=MODEL_HEADERS).status_code == 403
    listed = api.get(f"/v1/projects/{pid}/study/trails", params={"rebind": "true"})
    assert listed.status_code == 200 and listed.json()["total"] == 1

    # Xung đột revision trả HTTP 409
    conflict = api.client.put(
        f"/v1/projects/{pid}/study/trails/trail-m23",
        json={"title": "Cập nhật lỗi rev", "steps": [], "current_step": 0, "path": [], "expected_revision": 999},
        headers=api.headers,
    )
    assert conflict.status_code == 409 and conflict.json()["error"]["code"] == "trail_conflict"

    rebound = api.post(f"/v1/projects/{pid}/study/trails/trail-m23/rebind")
    assert rebound.status_code == 200 and rebound.json()["revision"] == 2
    resolved = api.post(
        f"/v1/projects/{pid}/study/trails/trail-m23/steps/0/resolve",
        json={"chosen_node_id": b_id},
    )
    assert resolved.status_code == 200 and resolved.json()["steps"][0]["node_id"] == b_id
    assert api.delete(f"/v1/projects/{pid}/study/trails/trail-m23").status_code == 200

    # G017 HTTP: /pages/wiki
    wiki = api.get(f"/v1/projects/{pid}/pages/wiki", params={"changed_files": "src/a.ts"}, headers=MODEL_HEADERS)
    assert wiki.status_code == 200
    assert wiki.json()["offline"] is True
    assert "secret/hidden.ts" not in json.dumps(wiki.json())

    # G017 HTTP: /study + /study/challenges/{id}/grade
    study_plan = api.get(f"/v1/projects/{pid}/study").json()
    assert "challenges" in study_plan
    if study_plan["challenges"]:
        ch = study_plan["challenges"][0]
        graded = api.post(
            f"/v1/projects/{pid}/study/challenges/{_q(ch['id'])}/grade",
            json={"submitted_node_id": ch["answer_node_id"]},
        )
        assert graded.status_code == 200 and graded.json()["graded"] is True and graded.json()["correct"] is True


def test_mcp_m24_investigations_claims_evidence_and_recall(api, tmp_path):
    """M2.4: /study/investigations CRUD+409, recall(scope='investigation'), get_evidence(claim=...) XOR, verify_changes(claims=...)."""
    root = tmp_path / "m24_repo"
    (root / "src").mkdir(parents=True)
    (root / "secret").mkdir(parents=True)
    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")
    (root / "src" / "a.ts").write_text(
        "export function verifyFlow(flag: boolean): number {\n"
        "  if (flag) {\n"
        "    return 1;\n"
        "  }\n"
        "  return 0;\n"
        "}\n",
        encoding="utf-8",
    )
    (root / "secret" / "hidden.ts").write_text(
        "export function hiddenSecret(): string {\n  return 'secret';\n}\n",
        encoding="utf-8",
    )

    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    app_dir = api.client.app.state.services.data_dir
    server = build_server(root, app_dir)

    # 1. /study/investigations chặn model + CRUD + validation + 409 conflict
    assert api.get(f"/v1/projects/{pid}/study/investigations", headers=MODEL_HEADERS).status_code == 403
    assert api.post(
        f"/v1/projects/{pid}/study/investigations",
        json={"id": "inv-blocked", "title": "Blocked"},
        headers=MODEL_HEADERS,
    ).status_code == 403

    created = api.post(
        f"/v1/projects/{pid}/study/investigations",
        json={
            "id": "inv-1",
            "title": "Kiểm tra verifyFlow",
            "hypothesis": "verifyFlow trả 1 khi flag=true",
            "status": "open",
            "questions": [{"id": "q1", "text": "Có nhánh trả 0 không?", "open": True}],
            "evidence": [{"id": "ev1", "role": "supporting", "file": "src/a.ts", "line": 3, "note": "return 1"}],
            "shared": True,
            "new_content": "Giả thuyết ban đầu",
        },
    )
    assert created.status_code == 200
    assert created.json()["version"] == 1

    # Không cho đóng verified khi câu hỏi còn mở -> 400
    bad_close = api.client.put(
        f"/v1/projects/{pid}/study/investigations/inv-1",
        json={
            "title": "Kiểm tra verifyFlow",
            "hypothesis": "verifyFlow trả 1 khi flag=true",
            "status": "verified",
            "questions": [{"id": "q1", "text": "Có nhánh trả 0 không?", "open": True}],
            "evidence": [{"id": "ev1", "role": "supporting", "file": "src/a.ts", "line": 3}],
            "expected_version": 1,
        },
        headers=api.headers,
    )
    assert bad_close.status_code == 400

    # Sai expected_version -> HTTP 409 investigation_conflict
    conflict = api.client.put(
        f"/v1/projects/{pid}/study/investigations/inv-1",
        json={"title": "Kiểm tra verifyFlow", "status": "open", "expected_version": 99},
        headers=api.headers,
    )
    assert conflict.status_code == 409
    assert conflict.json()["error"]["code"] == "investigation_conflict"

    # Đóng câu hỏi + cập nhật đúng version -> version 2
    updated = api.client.put(
        f"/v1/projects/{pid}/study/investigations/inv-1",
        json={
            "title": "Kiểm tra verifyFlow",
            "hypothesis": "verifyFlow xử lý cả 2 nhánh",
            "status": "verified",
            "questions": [{"id": "q1", "text": "Có nhánh trả 0 không?", "open": False}],
            "evidence": [{"id": "ev1", "role": "supporting", "file": "src/a.ts", "line": 3, "note": "return 1"}],
            "shared": True,
            "new_content": "Đã xác minh cả 2 nhánh",
            "expected_version": 1,
        },
        headers=api.headers,
    )
    assert updated.status_code == 200
    assert updated.json()["version"] == 2
    assert len(updated.json()["revisions"]) == 1

    # Tạo thêm mục riêng tư (shared=False) và mục có evidence trong secret/
    assert api.post(
        f"/v1/projects/{pid}/study/investigations",
        json={"id": "inv-private", "title": "Riêng tư", "shared": False},
    ).status_code == 200
    assert api.post(
        f"/v1/projects/{pid}/study/investigations",
        json={
            "id": "inv-secret-ev",
            "title": "Liên quan bí mật",
            "shared": True,
            "evidence": [{"id": "ev-sec", "role": "supporting", "file": "secret/hidden.ts", "line": 1}],
        },
    ).status_code == 200

    # 2. recall(scope="investigation") không cần query/node_id, đọc app.db chỉ đọc, lọc shared=False & SourcePolicy
    mcp_inv = payload(call(server, "recall", {"scope": "investigation"}))
    inv_ids = {it["id"] for it in mcp_inv["investigations"]}
    assert "inv-1" in inv_ids
    assert "inv-private" not in inv_ids
    assert "secret/hidden.ts" not in json.dumps(mcp_inv)

    http_inv_model = api.post(
        f"/v1/projects/{pid}/memory/recall",
        json={"scope": "investigation"},
        headers=MODEL_HEADERS,
    )
    assert http_inv_model.status_code == 200
    assert {it["id"] for it in http_inv_model.json()["investigations"]} == inv_ids
    assert "secret/hidden.ts" not in json.dumps(http_inv_model.json())

    http_inv_ui = api.get(f"/v1/projects/{pid}/memory", params={"scope": "investigation"})
    assert http_inv_ui.status_code == 200
    assert "inv-private" in {it["id"] for it in http_inv_ui.json()["investigations"]}

    # 3. get_evidence strict 3-way XOR + claim mode + POST/GET /evidence
    assert call(server, "get_evidence", {}).isError is True
    assert call(server, "get_evidence", {
        "from_block": "dir:src",
        "to_block": "dir:src",
        "claim": "verifyFlow returns 1",
    }).isError is True
    assert call(server, "get_evidence", {
        "edge": {"source_id": "a", "target_id": "b"},
        "claim": "verifyFlow returns 1",
    }).isError is True
    assert api.client.post(
        f"/v1/projects/{pid}/evidence",
        json={"from_block": "dir:src", "to_block": "dir:src", "claim": "test"},
        headers=api.headers,
    ).status_code == 400

    claim_arg = {
        "claim_id": "c1",
        "text": "Hàm verifyFlow(flag)",
        "citations": [{"file": "src/a.ts", "line": 1}],
    }
    mcp_claim_ev = payload(call(server, "get_evidence", {"claim": claim_arg}))
    http_claim_ev = api.post(
        f"/v1/projects/{pid}/evidence",
        json={"claim": claim_arg},
        headers=MODEL_HEADERS,
    )
    assert http_claim_ev.status_code == 200
    assert mcp_claim_ev["claim_role"] == http_claim_ev.json()["claim_role"]
    assert mcp_claim_ev["anchor_valid"] is True

    # 4. verify_changes(claims=...) & POST /verify với claims
    mcp_ver = payload(call(server, "verify_changes", {"claims": [claim_arg]}))
    http_ver = api.post(f"/v1/projects/{pid}/verify", json={"claims": [claim_arg]}, headers=MODEL_HEADERS)
    assert http_ver.status_code == 200
    assert len(mcp_ver["claims"]) == 1
    assert mcp_ver["claims"][0]["claim_id"] == http_ver.json()["claims"][0]["claim_id"] == "c1"
    assert mcp_ver["claim_verification"]["question_open"] is False

    # 5. Xoá mục điều tra
    assert api.delete(f"/v1/projects/{pid}/study/investigations/inv-1").status_code == 200
    assert api.client.delete(f"/v1/projects/{pid}/study/investigations/inv-1", headers=api.headers).status_code == 404


def test_wave1_http_and_mcp_parity_and_source_policy(api, tmp_path):
    """M3 Wave 1: đối chiếu parity HTTP /v1 ↔ MCP và SourcePolicy trên toàn bộ endpoint/tool mở rộng."""
    root = tmp_path / "wave1_repo"
    (root / "src").mkdir(parents=True)
    (root / "secret").mkdir(parents=True)
    (root / "src" / "a.ts").write_text(
        "export function alpha(x: number): number {\n"
        "  if (x > 0) {\n"
        "    return x + 1;\n"
        "  }\n"
        "  return 0;\n"
        "}\n",
        encoding="utf-8",
    )
    (root / "src" / "b.ts").write_text(
        "import { alpha } from './a';\n"
        "export function beta(v: number): number {\n"
        "  return alpha(v);\n"
        "}\n",
        encoding="utf-8",
    )
    (root / "src" / "c.ts").write_text(
        "import { alpha } from './a';\n"
        "import { beta } from './b';\n"
        "export function gamma(n: number): number {\n"
        "  return alpha(n) + beta(n);\n"
        "}\n",
        encoding="utf-8",
    )
    (root / "src" / "routes.ts").write_text(
        "import { gamma } from './c';\n"
        "const app = { get: (_p: string, _fn: any) => {} };\n"
        "export function getItems(_req: any, res: any) {\n"
        "  return res.json({ value: gamma(1) });\n"
        "}\n"
        "app.get('/items', getItems);\n",
        encoding="utf-8",
    )
    (root / "secret" / "hidden.ts").write_text(
        "export function hiddenFn(): string {\n  return 'top-secret';\n}\n",
        encoding="utf-8",
    )

    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    # Chặn secret/hidden.ts bằng .gitignore sau khi index để kiểm SourcePolicy khi DB vẫn chứa nút bí mật.
    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")

    app_dir = api.client.app.state.services.data_dir
    server = build_server(root, app_dir)

    # 1. get_diagnostics MCP + GET/POST /diagnostics + model policy
    mcp_diag = payload(call(server, "get_diagnostics", {}))
    http_diag = api.post(f"/v1/projects/{pid}/diagnostics", json={}, headers=MODEL_HEADERS)
    assert http_diag.status_code == 200
    assert mcp_diag["counts_by_severity"] == http_diag.json()["counts_by_severity"]
    assert "secret/hidden.ts" not in json.dumps(mcp_diag)
    assert "secret/hidden.ts" not in json.dumps(http_diag.json())
    assert api.get(f"/v1/projects/{pid}/diagnostics", params={"file": "secret/hidden.ts"}, headers=MODEL_HEADERS).status_code == 403
    assert call(server, "get_diagnostics", {"file": "secret/hidden.ts"}).isError is True

    # 2. god_nodes (role metrics + simulate_hide) & /map/metrics + /map/role-metrics + /map/simulate-hide
    mcp_role = payload(call(server, "god_nodes", {"metric": "pagerank", "scope": "file"}))
    http_role = api.get(
        f"/v1/projects/{pid}/map/metrics",
        params={"metric": "pagerank", "scope": "file"},
        headers=MODEL_HEADERS,
    )
    http_role_alias = api.get(
        f"/v1/projects/{pid}/map/role-metrics",
        params={"metric": "pagerank", "scope": "file"},
        headers=MODEL_HEADERS,
    )
    assert http_role.status_code == 200 and http_role_alias.status_code == 200
    assert [it["node_id"] for it in mcp_role["nodes"]] == [it["node_id"] for it in http_role.json()["nodes"]]
    assert "secret/hidden.ts" not in json.dumps(mcp_role)

    mcp_sim = payload(call(server, "god_nodes", {"simulate_hide": ["src/a.ts"], "scope": "file"}))
    http_sim = api.post(
        f"/v1/projects/{pid}/map/simulate-hide",
        json={"hidden_node_ids": ["src/a.ts"], "scope": "file"},
        headers=MODEL_HEADERS,
    )
    assert http_sim.status_code == 200
    assert mcp_sim["broken_edges"] == http_sim.json()["broken_edges"]
    assert "secret/hidden.ts" not in json.dumps(mcp_sim)

    # 3. get_architecture(sections='coupling,hyperedges', view='story') & /architecture/coupling + /story + /hyperedges + /map
    mcp_arch_sec = payload(call(server, "get_architecture", {"sections": ["coupling", "hyperedges"]}))
    http_arch_sec = api.get(
        f"/v1/projects/{pid}/architecture",
        params={"sections": "coupling,hyperedges"},
        headers=MODEL_HEADERS,
    )
    assert http_arch_sec.status_code == 200
    assert "coupling" in mcp_arch_sec and "hyperedges" in mcp_arch_sec
    assert "coupling" in http_arch_sec.json() and "hyperedges" in http_arch_sec.json()
    assert "secret/hidden.ts" not in json.dumps(mcp_arch_sec)

    mcp_story = payload(call(server, "get_architecture", {"view": "story", "lang": "vi"}))
    http_story = api.get(f"/v1/projects/{pid}/architecture/story", params={"lang": "vi"}, headers=MODEL_HEADERS)
    assert http_story.status_code == 200
    assert len(mcp_story.get("scenes", [])) == len(http_story.json().get("scenes", [])) == 3
    assert api.get(f"/v1/projects/{pid}/architecture/coupling", headers=MODEL_HEADERS).status_code == 200
    assert api.get(f"/v1/projects/{pid}/hyperedges", headers=MODEL_HEADERS).status_code == 200
    http_map = api.get(f"/v1/projects/{pid}/map", params={"include_hyperedges": True}, headers=MODEL_HEADERS)
    assert http_map.status_code == 200 and "hyperedges" in http_map.json()
    assert "secret/hidden.ts" not in json.dumps(http_map.json())

    # 4. Diagram IR, Plan, Diff & 4-way XOR get_evidence(view='diagram_diff')
    http_ir = api.post(f"/v1/projects/{pid}/diagram/ir", json={"view": "blocks"}, headers=MODEL_HEADERS)
    assert http_ir.status_code == 200
    assert api.post(f"/v1/projects/{pid}/diagram/plan", json={"view": "blocks"}, headers=MODEL_HEADERS).status_code == 200
    mermaid_src = "flowchart LR\n  a[\"src/a.ts\"] --> b[\"src/b.ts\"]\n"
    http_diff = api.post(
        f"/v1/projects/{pid}/diagram/diff",
        json={"source_text": mermaid_src, "diagram_format": "mermaid"},
        headers=MODEL_HEADERS,
    )
    assert http_diff.status_code == 200
    assert call(server, "get_evidence", {"from_block": "dir:src", "to_block": "dir:src", "view": "diagram_diff", "diagram_source": mermaid_src}).isError is True
    mcp_ev_diff = payload(call(server, "get_evidence", {"view": "diagram_diff", "diagram_source": mermaid_src}))
    http_ev_diff = api.post(
        f"/v1/projects/{pid}/evidence",
        json={"view": "diagram_diff", "diagram_source": mermaid_src},
        headers=MODEL_HEADERS,
    )
    assert http_ev_diff.status_code == 200
    assert mcp_ev_diff["summary"] == http_ev_diff.json()["summary"] == http_diff.json()["summary"]
    assert "secret/hidden.ts" not in json.dumps(mcp_ev_diff)

    # 5. get_community(sections='hyperedges'), graph_stats(sections='retrieval_health'), get_context(view='chunks'), explore cursor/snapshot
    report_comms = api.get(f"/v1/projects/{pid}/report", headers=MODEL_HEADERS).json().get("communities") or []
    if not report_comms:
        api.post(f"/v1/projects/{pid}/communities")
        report_comms = api.get(f"/v1/projects/{pid}/report", headers=MODEL_HEADERS).json().get("communities") or []
    comm_id = report_comms[0]["id"]
    mcp_comm = payload(call(server, "get_community", {"community_id": comm_id, "sections": ["hyperedges"]}))
    http_comm = api.get(
        f"/v1/projects/{pid}/communities/{_q(comm_id)}",
        params={"sections": "hyperedges"},
        headers=MODEL_HEADERS,
    )
    assert http_comm.status_code == 200
    assert "hyperedges" in mcp_comm and "hyperedges" in http_comm.json()
    assert mcp_comm["hyperedges"] == http_comm.json()["hyperedges"]
    assert "secret/hidden.ts" not in json.dumps(mcp_comm)

    mcp_stats = payload(call(server, "graph_stats", {"sections": ["retrieval_health"]}))
    http_stats = api.get(f"/v1/projects/{pid}/stats", params={"sections": "retrieval_health"}, headers=MODEL_HEADERS)
    assert http_stats.status_code == 200
    assert "retrieval_health" in mcp_stats and "retrieval_health" in http_stats.json()

    mcp_ctx = payload(call(server, "get_context", {"question": "alpha", "view": "chunks"}))
    http_ctx = api.post(f"/v1/projects/{pid}/context", json={"question": "alpha", "view": "chunks"}, headers=MODEL_HEADERS)
    assert http_ctx.status_code == 200
    assert "items" in mcp_ctx and "items" in http_ctx.json()
    assert mcp_ctx["items"] == http_ctx.json()["items"]
    assert "secret/hidden.ts" not in json.dumps(mcp_ctx)

    http_exp1 = api.post(
        f"/v1/projects/{pid}/explore",
        json={"query": "alpha", "page_size": 1},
        headers=MODEL_HEADERS,
    )
    assert http_exp1.status_code == 200
    exp1 = http_exp1.json()
    assert "items" in exp1 and "snapshot" in exp1
    mcp_exp = payload(call(server, "nexgraph_explore", {"query": "alpha", "page_size": 1, "snapshot": exp1["snapshot"]}))
    assert mcp_exp["snapshot"] == exp1["snapshot"]
    assert "secret/hidden.ts" not in json.dumps(mcp_exp)

    # 6. ast_search(mode='cst'|'rules') & trace_flow(view='cross_service')
    mcp_cst = payload(call(server, "ast_search", {"mode": "cst", "file": "src/a.ts", "line": 1, "utf16_col": 1}))
    http_cst = api.post(
        f"/v1/projects/{pid}/search/ast",
        json={"mode": "cst", "file": "src/a.ts", "line": 1, "utf16_col": 1},
        headers=MODEL_HEADERS,
    )
    assert http_cst.status_code == 200
    assert mcp_cst["file"] == http_cst.json()["file"] == "src/a.ts"
    assert mcp_cst["node"] == http_cst.json()["node"]
    assert call(server, "ast_search", {"mode": "cst", "file": "secret/hidden.ts", "line": 1, "utf16_col": 1}).isError is True

    rule_def = [{"id": "ret-zero", "language": "typescript", "rule": {"pattern": "return 0;"}, "message": "zero"}]
    mcp_rules = payload(call(server, "ast_search", {"mode": "rules", "rules": rule_def}))
    http_rules = api.post(
        f"/v1/projects/{pid}/search/ast",
        json={"mode": "rules", "rules": rule_def},
        headers=MODEL_HEADERS,
    )
    assert http_rules.status_code == 200
    assert mcp_rules["mode"] == http_rules.json()["mode"] == "rules"
    assert len(mcp_rules["findings"]) == len(http_rules.json()["findings"]) >= 1
    assert "secret/hidden.ts" not in json.dumps(mcp_rules)

    mcp_cross = payload(call(server, "trace_flow", {"view": "cross_service"}))
    http_cross = api.get(f"/v1/projects/{pid}/flows/cross-service", headers=MODEL_HEADERS)
    http_cross_trace = api.get(f"/v1/projects/{pid}/trace", params={"view": "cross_service"}, headers=MODEL_HEADERS)
    assert http_cross.status_code == 200 and http_cross_trace.status_code == 200
    assert mcp_cross["channels"] == http_cross.json()["channels"] == http_cross_trace.json()["channels"]
    assert "secret/hidden.ts" not in json.dumps(mcp_cross)

    # 7. list_routes(drift=True) & route_sequence(include_contract=True)
    mcp_routes = payload(call(server, "list_routes", {"drift": True}))
    http_routes = api.get(f"/v1/projects/{pid}/api/routes", params={"drift": True}, headers=MODEL_HEADERS)
    assert http_routes.status_code == 200
    assert mcp_routes["routes"] == http_routes.json()["routes"]
    assert "secret/hidden.ts" not in json.dumps(mcp_routes)
    if mcp_routes.get("routes"):
        assert "contract" in mcp_routes["routes"][0]
        rid = mcp_routes["routes"][0]["id"]
        mcp_seq = payload(call(server, "route_sequence", {"route_id": rid, "include_contract": True}))
        http_seq = api.get(
            f"/v1/projects/{pid}/api/route-sequence",
            params={"route_id": rid, "include_contract": True},
            headers=MODEL_HEADERS,
        )
        assert http_seq.status_code == 200
        assert mcp_seq["route"]["id"] == http_seq.json()["route"]["id"] == rid
        assert "contract" in mcp_seq and "contract" in http_seq.json()


def test_m4_wave1_http_and_mcp_parity_and_source_policy(api, tmp_path):
    """M4.1a: đối chiếu parity HTTP /v1 ↔ MCP và SourcePolicy cho G035 & G036."""
    import subprocess

    def _git(cwd, *args):
        subprocess.run(
            ["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.com", *args],
            cwd=cwd,
            check=True,
            capture_output=True,
            text=True,
        )

    root = tmp_path / "m4_w1_repo"
    (root / "UI").mkdir(parents=True)
    (root / "Service").mkdir(parents=True)
    (root / "DB").mkdir(parents=True)
    (root / "secret").mkdir(parents=True)

    _git(root, "init")
    (root / "UI" / "page.py").write_text(
        "from Service.order_svc import place_order\n"
        "from DB.order_repo import fetch_order\n\n"
        "def render():\n    return place_order(1) + fetch_order(1)\n",
        encoding="utf-8",
    )
    (root / "Service" / "order_svc.py").write_text(
        "from DB.order_repo import fetch_order\n\n"
        "def place_order(x):\n    return fetch_order(x)\n",
        encoding="utf-8",
    )
    (root / "DB" / "order_repo.py").write_text(
        "def fetch_order(x):\n    return x\n\n"
        "def _dead_helper(x):\n    a = x + 1\n    b = a * 2\n    return b\n",
        encoding="utf-8",
    )
    (root / "DB" / "extra.py").write_text(
        "def _dead_clone(y):\n    u = y + 1\n    v = u * 2\n    return v\n",
        encoding="utf-8",
    )
    (root / "secret" / "vault.py").write_text(
        "def read_secret():\n    return 'TOP_SECRET'\n",
        encoding="utf-8",
    )
    _git(root, "add", ".")
    _git(root, "commit", "-m", "c1: initial")

    # 3 commits touching UI/page.py + DB/order_repo.py together for co-change >= 3 & coupling >= 0.3
    for idx in (2, 3, 4):
        (root / "UI" / "page.py").write_text(
            "from Service.order_svc import place_order\n"
            "from DB.order_repo import fetch_order\n\n"
            f"def render():\n    return place_order({idx}) + fetch_order({idx})\n",
            encoding="utf-8",
        )
        (root / "DB" / "order_repo.py").write_text(
            f"def fetch_order(x):\n    return x + {idx}\n\n"
            "def _dead_helper(x):\n    a = x + 1\n    b = a * 2\n    return b\n",
            encoding="utf-8",
        )
        _git(root, "add", "UI/page.py", "DB/order_repo.py")
        _git(root, "commit", "-m", f"c{idx}: update ui and db")

    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    # Sau khi index mới thêm .gitignore để kiểm chứng lọc SourcePolicy/ModelGraph khi DB vẫn chứa nút secret/
    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")

    app_dir = api.client.app.state.services.data_dir
    server = build_server(root, app_dir)
    server_no_data = build_server(root, None)

    # 1. check_arch_rules: fail-closed khi chưa có rule (kể cả rt.data_dir is None)
    unconf_mcp = payload(call(server_no_data, "check_arch_rules", {}))
    assert unconf_mcp["configured"] is False
    assert unconf_mcp["status"] == "unconfigured"
    assert unconf_mcp["passed"] is False
    assert unconf_mcp["total_violations"] == 0

    unconf_http = api.post(f"/v1/projects/{pid}/architecture/rules/check", json={}, headers=MODEL_HEADERS)
    assert unconf_http.status_code == 200
    assert unconf_http.json()["configured"] is False
    assert unconf_http.json()["passed"] is False

    # 2. Lưu rule_set qua PUT /architecture/rules (chặn model 403, chặn ReDoS 400)
    rule_set = {
        "version": 1,
        "rules": [
            {
                "id": "no-ui-to-db",
                "version": 1,
                "kind": "forbidden",
                "severity": "error",
                "direct_only": True,
                "from": {"path": "^UI/"},
                "to": {"path": "^(DB|secret)/"},
            }
        ],
    }
    assert api.client.put(
        f"/v1/projects/{pid}/architecture/rules",
        json=rule_set,
        headers={**api.headers, **MODEL_HEADERS},
    ).status_code == 403
    assert api.client.put(
        f"/v1/projects/{pid}/architecture/rules",
        json={
            "version": 1,
            "rules": [{"id": "redos", "version": 1, "kind": "required", "module": {"path": "(a+)+$"}}],
        },
        headers=api.headers,
    ).status_code == 400

    saved_rules = api.client.put(
        f"/v1/projects/{pid}/architecture/rules",
        json=rule_set,
        headers=api.headers,
    )
    assert saved_rules.status_code == 200, saved_rules.text
    assert saved_rules.json()["version"] == 1
    got_rules = api.get(f"/v1/projects/{pid}/architecture/rules")
    assert got_rules.status_code == 200 and got_rules.json()["rules"][0]["id"] == "no-ui-to-db"

    # Thêm cạnh UI -> secret/vault.py trong working tree? Không cần: test check inline với rule bắt cả secret/
    # Lưu baseline (UI -> DB) trước khi thêm vi phạm hoặc kiểm so sánh UI vs Model audience:
    # Ở trên DB không có cạnh UI->secret, nên hãy thêm 1 cạnh trong graph.db hoặc test baseline + check_arch_rules:
    # Chạy check_arch_rules từ app.db (không truyền rule_set inline)
    mcp_chk = payload(call(server, "check_arch_rules", {"scope": {"granularity": ["file", "folder", "block"]}}))
    http_chk = api.post(
        f"/v1/projects/{pid}/architecture/rules/check",
        json={"scope": {"granularity": ["file", "folder", "block"]}},
        headers=MODEL_HEADERS,
    )
    assert http_chk.status_code == 200
    assert mcp_chk["configured"] is True
    assert mcp_chk["total_violations"] == http_chk.json()["total_violations"] == len(mcp_chk["violations"])
    assert mcp_chk["total_violations"] >= 1
    assert mcp_chk["passed"] is False

    # Lưu baseline qua POST /architecture/baseline & GET /architecture/baseline
    assert api.client.post(
        f"/v1/projects/{pid}/architecture/baseline",
        json={
            "rule_set_hash": mcp_chk["rule_set_hash"],
            "scope_digest": mcp_chk["scope_digest"],
            "scope": mcp_chk["scope"],
            "violations": mcp_chk["violations"],
        },
        headers={**api.headers, **MODEL_HEADERS},
    ).status_code == 403
    saved_bl = api.post(
        f"/v1/projects/{pid}/architecture/baseline",
        json={
            "rule_set_hash": mcp_chk["rule_set_hash"],
            "scope_digest": mcp_chk["scope_digest"],
            "scope": mcp_chk["scope"],
            "violations": mcp_chk["violations"],
        },
    )
    assert saved_bl.status_code == 200, saved_bl.text
    got_bl = api.get(f"/v1/projects/{pid}/architecture/baseline")
    assert got_bl.status_code == 200 and got_bl.json()["id"] == saved_bl.json()["id"]

    # Gọi lại check_arch_rules (đọc cả rule & baseline từ app.db): new=[], existing=violations
    mcp_chk2 = payload(call(server, "check_arch_rules", {"scope": {"granularity": ["file", "folder", "block"]}}))
    assert mcp_chk2["baseline"]["stale"] is False
    assert mcp_chk2["baseline"]["new"] == []
    assert len(mcp_chk2["baseline"]["existing"]) == mcp_chk2["total_violations"]

    # Inline rule_set vẫn chạy khi rt.data_dir is None
    inline_chk = payload(call(server_no_data, "check_arch_rules", {"rule_set": rule_set}))
    assert inline_chk["configured"] is True and inline_chk["total_violations"] >= 1

    # Kiểm tra lọc & tính lại total_violations khi có vi phạm chạm tệp bị .gitignore chặn:
    # Tạo thêm project nơi UI/page.py gọi thẳng secret/vault.py TRƯỚC khi chặn bằng .gitignore
    pol_root = tmp_path / "m4_w1_policy_recount"
    (pol_root / "UI").mkdir(parents=True)
    (pol_root / "DB").mkdir(parents=True)
    (pol_root / "secret").mkdir(parents=True)
    (pol_root / "UI" / "page.py").write_text(
        "from DB.repo import get_db\nfrom secret.vault import get_key\n"
        "def run():\n    return get_db() + get_key()\n",
        encoding="utf-8",
    )
    (pol_root / "DB" / "repo.py").write_text("def get_db():\n    return 'db'\n", encoding="utf-8")
    (pol_root / "secret" / "vault.py").write_text("def get_key():\n    return 'k'\n", encoding="utf-8")
    pol_pid = api.open(pol_root)["project_id"]
    assert api.index(pol_pid)["state"] == "done"
    (pol_root / ".gitignore").write_text("secret/\n", encoding="utf-8")

    pol_rule_set = {
        "version": 1,
        "rules": [
            {
                "id": "no-ui-direct",
                "version": 1,
                "kind": "forbidden",
                "direct_only": True,
                "from": {"path": "^UI/"},
                "to": {"path": "^(DB|secret)/"},
            }
        ],
    }
    ui_chk = api.post(
        f"/v1/projects/{pol_pid}/architecture/rules/check",
        json={"rule_set": pol_rule_set, "scope": {"granularity": ["file"]}},
    )
    model_chk = api.post(
        f"/v1/projects/{pol_pid}/architecture/rules/check",
        json={"rule_set": pol_rule_set, "scope": {"granularity": ["file"]}},
        headers=MODEL_HEADERS,
    )
    assert ui_chk.status_code == 200 and model_chk.status_code == 200
    assert ui_chk.json()["total_violations"] == 2
    assert model_chk.json()["total_violations"] == 1
    assert len(model_chk.json()["violations"]) == 1
    assert model_chk.json()["violations"][0]["to_file"] == "DB/repo.py"
    assert "secret/vault.py" not in json.dumps(model_chk.json())

    pol_server = build_server(pol_root, app_dir)
    pol_mcp = payload(call(pol_server, "check_arch_rules", {"rule_set": pol_rule_set, "scope": {"granularity": ["file"]}}))
    assert pol_mcp["total_violations"] == 1
    assert "secret/vault.py" not in json.dumps(pol_mcp)

    # 3. dead_code MCP ↔ GET /report/dead-code + SourcePolicy
    mcp_dead = payload(call(server, "dead_code", {"mode": "summary", "include_exempted": True, "include_clones": True}))
    http_dead = api.get(
        f"/v1/projects/{pid}/report/dead-code",
        params={"mode": "summary", "include_exempted": "true", "include_clones": "true"},
        headers=MODEL_HEADERS,
    )
    assert http_dead.status_code == 200
    assert mcp_dead == http_dead.json()
    assert "secret/vault.py" not in json.dumps(mcp_dead)
    assert len(mcp_dead["cloneClusters"]) >= 1

    # 4. get_impact(include_cochange=...) giữ nguyên key khi False, ghép cochange/missing_partners khi True
    ui_node = "UI/page.py::render#function"
    imp_default = payload(call(server, "get_impact", {"node_id": ui_node}))
    assert "cochange" not in imp_default and "missing_partners" not in imp_default
    imp_co = payload(call(server, "get_impact", {"node_id": ui_node, "include_cochange": True}))
    http_imp_co = api.post(
        f"/v1/projects/{pid}/impact",
        json={"node": ui_node, "include_cochange": True},
        headers=MODEL_HEADERS,
    )
    assert http_imp_co.status_code == 200
    assert imp_co["cochange"] == http_imp_co.json()["cochange"]
    assert imp_co["missing_partners"] == http_imp_co.json()["missing_partners"]
    assert any(m["partner_file"] == "DB/order_repo.py" for m in imp_co["missing_partners"])
    assert "secret/vault.py" not in json.dumps(imp_co)

    # POST /impact với files + include_cochange=True (khớp history-delta-ipc.ts) & GET/POST /cochange
    http_files_imp = api.post(
        f"/v1/projects/{pid}/impact",
        json={"files": ["UI/page.py"], "include_cochange": True},
        headers=MODEL_HEADERS,
    )
    assert http_files_imp.status_code == 200
    assert any(m["partner_file"] == "DB/order_repo.py" for m in http_files_imp.json()["missing_partners"])
    http_co_get = api.get(f"/v1/projects/{pid}/cochange", params={"files": "UI/page.py"}, headers=MODEL_HEADERS)
    assert http_co_get.status_code == 200
    assert http_co_get.json()["missing_partners"] == http_files_imp.json()["missing_partners"]

    # 5. get_architecture_delta(scope, base, head) ↔ GET /architecture/delta
    mcp_delta = payload(call(server, "get_architecture_delta", {"base": "HEAD~1", "head": "HEAD", "scope": "folder"}))
    http_delta = api.get(
        f"/v1/projects/{pid}/architecture/delta",
        params={"base": "HEAD~1", "head": "HEAD", "scope": "folder"},
        headers=MODEL_HEADERS,
    )
    assert http_delta.status_code == 200
    assert mcp_delta == http_delta.json()
    assert "secret/vault.py" not in json.dumps(mcp_delta)

    # 6. git_hotspots(scope, window) ↔ GET /git/hotspots
    mcp_hs = payload(call(server, "git_hotspots", {"scope": "DB", "window": "all", "lang": "en"}))
    http_hs = api.get(
        f"/v1/projects/{pid}/git/hotspots",
        params={"scope": "DB", "window": "all", "lang": "en"},
        headers=MODEL_HEADERS,
    )
    assert http_hs.status_code == 200
    assert mcp_hs == http_hs.json()
    assert all(h["file"].startswith("DB/") for h in mcp_hs["hotspots"])
    assert "secret/vault.py" not in json.dumps(mcp_hs)


def test_mcp_arch_delta_filters_excluded_changes_and_recomputes_summary(api, tmp_path):
    """[Wave1 Security #1] get_architecture_delta lọc triệt để block/link/rename/symbol_change bị loại và tính lại summary."""
    import subprocess

    def _git(cwd: Path, *args: str) -> None:
        subprocess.run(
            ["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.com", *args],
            cwd=cwd,
            check=True,
            capture_output=True,
            text=True,
        )

    root = tmp_path / "delta_policy_repo"
    (root / "src").mkdir(parents=True)
    (root / "secret").mkdir(parents=True)
    _git(root, "init")

    (root / "src" / "core.py").write_text("def core_fn():\n    return 1\n", encoding="utf-8")
    (root / "secret" / "vault.py").write_text("def old_secret():\n    return 0\n", encoding="utf-8")
    _git(root, "add", ".")
    _git(root, "commit", "-m", "c1: base")

    # Commit HEAD: sửa src/core.py, thêm src_extra/helper.py, thêm secret_aux/gate.py + chu trình src <-> secret
    (root / "src_extra").mkdir()
    (root / "secret_aux").mkdir()
    (root / "src_extra" / "__init__.py").write_text("", encoding="utf-8")
    (root / "src_extra" / "helper.py").write_text("def helper():\n    return 2\n", encoding="utf-8")
    (root / "src" / "core.py").write_text(
        "from src_extra.helper import helper\nfrom secret.vault import new_secret\n\n"
        "def core_fn():\n    return helper() + new_secret()\n",
        encoding="utf-8",
    )
    (root / "secret" / "vault.py").write_text(
        "from secret_aux.gate import check_gate\nfrom src.core import core_fn\n\n"
        "def new_secret():\n    return check_gate() + core_fn()\n",
        encoding="utf-8",
    )
    (root / "secret_aux" / "__init__.py").write_text("", encoding="utf-8")
    (root / "secret_aux" / "gate.py").write_text(
        "from secret.vault import new_secret\n\ndef check_gate():\n    return 1\n",
        encoding="utf-8",
    )
    _git(root, "add", ".")
    _git(root, "commit", "-m", "c2: add src_extra and secret_aux cycle")

    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    # Sau khi index mới ghi .gitignore để mô phỏng DB còn dữ liệu cũ nhưng SourcePolicy phải chặn
    (root / ".gitignore").write_text("secret/\nsecret_aux/\n", encoding="utf-8")

    app_dir = api.client.app.state.services.data_dir
    server = build_server(root, app_dir)

    for scope_val in ("files", "folder"):
        ui_delta = api.get(
            f"/v1/projects/{pid}/architecture/delta",
            params={"base": "HEAD~1", "head": "HEAD", "scope": scope_val},
        )
        assert ui_delta.status_code == 200
        ui_body = ui_delta.json()
        assert "secret" in json.dumps(ui_body)

        http_model_delta = api.get(
            f"/v1/projects/{pid}/architecture/delta",
            params={"base": "HEAD~1", "head": "HEAD", "scope": scope_val},
            headers=MODEL_HEADERS,
        )
        assert http_model_delta.status_code == 200
        mcp_delta = payload(
            call(server, "get_architecture_delta", {"base": "HEAD~1", "head": "HEAD", "scope": scope_val})
        )
        assert mcp_delta == http_model_delta.json()
        dumped = json.dumps(mcp_delta)
        assert "secret/" not in dumped
        assert "secret_aux/" not in dumped
        assert "vault.py" not in dumped
        assert "gate.py" not in dumped
        for key in (
            "added_blocks",
            "removed_blocks",
            "changed_blocks",
            "added_links",
            "removed_links",
            "changed_links",
            "new_reverse_links",
            "new_cycle_links",
        ):
            assert mcp_delta["summary"][key] == len(mcp_delta[key]), (scope_val, key)
        assert mcp_delta["new_cycle_link"] == (len(mcp_delta["new_cycle_links"]) > 0)
        assert ui_body["summary"]["added_blocks"] > mcp_delta["summary"]["added_blocks"]
        assert ui_body["summary"]["added_links"] > mcp_delta["summary"]["added_links"]
        assert ui_body["new_cycle_link"] is True
        assert mcp_delta["new_cycle_link"] is False


def test_mcp_check_arch_rules_distinguishes_app_db_error_from_unconfigured(api, tmp_path):
    """[Wave1 Silent #7] app.db lỗi/hỏng phải trả status='error', reason='app_db_read_error' (trừ khi truyền đủ inline rule_set)."""
    root = tmp_path / "arch_db_err_repo"
    (root / "UI").mkdir(parents=True)
    (root / "DB").mkdir(parents=True)
    (root / "UI" / "page.py").write_text("from DB.repo import f\ndef run():\n    return f()\n", encoding="utf-8")
    (root / "DB" / "repo.py").write_text("def f():\n    return 1\n", encoding="utf-8")

    # Mở và lập chỉ mục dự án bằng app_dir chính để có graph.db hợp lệ
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    # 1. app.db là tệp hỏng (không phải thiếu tệp)
    corrupt_app_dir = tmp_path / "corrupt_appdata"
    corrupt_app_dir.mkdir(parents=True)
    (corrupt_app_dir / "app.db").write_bytes(b"NOT_A_VALID_SQLITE_FILE_CORRUPT")

    # Sao chép graph.db vào corrupt_app_dir? build_server nhận app_dir nơi chứa graph.db nếu storage='app_dir'
    # hoặc nhận chính app_dir nơi đặt app.db; kiểm tra đường dẫn graph.db đang dùng:
    main_app_dir = Path(api.client.app.state.services.data_dir)
    # Copy thư mục dự án con (nếu graph.db lưu theo project_id) sang corrupt_app_dir
    for sub in main_app_dir.iterdir():
        if sub.is_dir():
            import shutil
            shutil.copytree(sub, corrupt_app_dir / sub.name, dirs_exist_ok=True)

    srv_corrupt = build_server(root, corrupt_app_dir)
    err_res = payload(call(srv_corrupt, "check_arch_rules", {}))
    assert err_res["configured"] is False
    assert err_res["status"] == "error"
    assert err_res["passed"] is False
    assert err_res["reason"] == "app_db_read_error"
    assert isinstance(err_res.get("error"), str) and err_res["error"]
    assert str(corrupt_app_dir) not in err_res["error"]

    # Inline rule_set + baseline_id (cần đọc app.db để lấy baseline) cũng phải báo app_db_read_error chứ không giả missing_baseline
    inline_rule_set = {
        "version": 1,
        "rules": [
            {
                "id": "no-ui-to-db",
                "version": 1,
                "kind": "forbidden",
                "direct_only": True,
                "from": {"path": "^UI/"},
                "to": {"path": "^DB/"},
            }
        ],
    }
    err_bl_res = payload(call(srv_corrupt, "check_arch_rules", {"rule_set": inline_rule_set, "baseline": "bl-1"}))
    assert err_bl_res["configured"] is False
    assert err_bl_res["status"] == "error"
    assert err_bl_res["passed"] is False
    assert err_bl_res["reason"] == "app_db_read_error"

    # Truyền đủ inline rule_set (không yêu cầu baseline từ app.db) vẫn đánh giá bình thường
    ok_inline = payload(call(srv_corrupt, "check_arch_rules", {
        "rule_set": inline_rule_set,
        "scope": {"granularity": ["file"]},
    }))
    assert ok_inline["configured"] is True
    assert ok_inline["status"] == "ok"
    assert ok_inline["total_violations"] == 1

    # 2. app.db mở được nhưng bảng luat_kien_truc thiếu cột (lỗi schema SQLite) -> cũng trả app_db_read_error
    import sqlite3 as _sqlite3

    schema_err_dir = tmp_path / "schema_err_appdata"
    schema_err_dir.mkdir(parents=True)
    for sub in main_app_dir.iterdir():
        if sub.is_dir():
            import shutil
            shutil.copytree(sub, schema_err_dir / sub.name, dirs_exist_ok=True)
    conn_bad = _sqlite3.connect(schema_err_dir / "app.db")
    try:
        conn_bad.execute("CREATE TABLE luat_kien_truc (id TEXT)")
        conn_bad.commit()
    finally:
        conn_bad.close()
    srv_bad_schema = build_server(root, schema_err_dir)
    err_schema_res = payload(call(srv_bad_schema, "check_arch_rules", {}))
    assert err_schema_res["configured"] is False
    assert err_schema_res["status"] == "error"
    assert err_schema_res["passed"] is False
    assert err_schema_res["reason"] == "app_db_read_error"
    assert "OperationalError" in err_schema_res["error"]


def test_m4_wave2_verify_changes_doc_drift_http_mcp_parity_and_source_policy(api, tmp_path):
    """M4.2a: đối chiếu parity HTTP /v1 (POST/GET /verify, GET /doc-drift) ↔ MCP verify_changes + SourcePolicy."""
    import subprocess

    def _git(cwd: Path, *args: str) -> None:
        subprocess.run(
            ["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.com", *args],
            cwd=cwd,
            check=True,
            capture_output=True,
            text=True,
        )

    root = tmp_path / "m4_w2_repo"
    (root / "src").mkdir(parents=True)
    (root / "secret").mkdir(parents=True)
    _git(root, "init")

    old_secret = "SECRET_TOKEN_OLD_M42A"
    new_secret = "SECRET_TOKEN_NEW_M42A"
    (root / "src" / "svc.py").write_text(
        "def pay(x):\n    return x * 2\n",
        encoding="utf-8",
    )
    (root / "src" / "caller.py").write_text(
        "from src.svc import pay\n\ndef checkout():\n    return pay(10)\n",
        encoding="utf-8",
    )
    (root / "README.md").write_text(
        "# Docs\n"
        "<!-- # Fake Comment Heading -->\n"
        "- [Service](src/svc.py)\n"
        "- [Missing](src/missing.py)\n"
        "- [FakeAnchor](#fake-comment-heading)\n",
        encoding="utf-8",
    )
    (root / "config.yaml").write_text(
        f"auth:\n  api_key: \"{old_secret}\"\n",
        encoding="utf-8",
    )
    (root / "secret" / "hidden.py").write_text(
        "def secret_fn(x):\n    return x\n",
        encoding="utf-8",
    )
    (root / "secret" / "keys.yaml").write_text(
        f"vault:\n  token: \"{old_secret}\"\n",
        encoding="utf-8",
    )
    _git(root, "add", ".")
    _git(root, "commit", "-m", "c1: base")

    # Head commit: breaking signature pay(x, y), rename YAML key auth.api_key -> auth.token_key, đổi secret file
    (root / "src" / "svc.py").write_text(
        "def pay(x, y):\n    return x + y\n",
        encoding="utf-8",
    )
    (root / "config.yaml").write_text(
        f"auth:\n  token_key: \"{new_secret}\"\n",
        encoding="utf-8",
    )
    (root / "secret" / "hidden.py").write_text(
        "def secret_fn(x, y):\n    return x + y\n",
        encoding="utf-8",
    )
    (root / "secret" / "keys.yaml").write_text(
        f"vault:\n  token_v2: \"{new_secret}\"\n",
        encoding="utf-8",
    )
    _git(root, "add", ".")
    _git(root, "commit", "-m", "c2: breaking contract and doc/config drift")

    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    # Thêm .gitignore sau khi index để kiểm tra lọc động qua SourcePolicy/ModelGraph
    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")

    app_dir = api.client.app.state.services.data_dir
    server = build_server(root, app_dir)

    # 1. Không truyền tham số mới -> giữ nguyên 100% tập key mặc định ở cả MCP và HTTP
    default_keys = {
        "ok",
        "status",
        "elapsed_ms",
        "structural_delta",
        "lsp_diagnostics",
        "architecture_rules",
        "targeted_tests",
        "risk_summary",
    }
    mcp_def = payload(call(server, "verify_changes", {}))
    http_def = api.post(f"/v1/projects/{pid}/verify", json={}, headers=MODEL_HEADERS)
    assert http_def.status_code == 200
    assert set(mcp_def) == set(http_def.json()) == default_keys

    # 2. Mở rộng đầy đủ: include_hunks + sections + base + head + scope (parity MCP ↔ POST /verify ↔ GET /verify)
    mcp_ext = payload(call(server, "verify_changes", {
        "include_hunks": True,
        "sections": ["doc_drift", "taint_delta", "signature_diff", "callers"],
        "base": "HEAD~1",
        "head": "HEAD",
        "scope": "working",
    }))
    http_post_ext = api.post(
        f"/v1/projects/{pid}/verify",
        json={
            "include_hunks": True,
            "sections": ["doc_drift", "taint_delta", "signature_diff", "callers"],
            "base": "HEAD~1",
            "head": "HEAD",
            "scope": "working",
        },
        headers=MODEL_HEADERS,
    )
    http_get_ext = api.get(
        f"/v1/projects/{pid}/verify",
        params={
            "include_hunks": "true",
            "sections": "doc_drift,taint_delta,signature_diff,callers",
            "base": "HEAD~1",
            "head": "HEAD",
            "scope": "working",
        },
        headers=MODEL_HEADERS,
    )
    assert http_post_ext.status_code == 200
    assert http_get_ext.status_code == 200
    for key in (
        "ok",
        "status",
        "scope",
        "base_sha",
        "head_sha",
        "comparable",
        "hunks",
        "caller_snapshots",
        "signature_diff",
        "taint_delta",
        "doc_drift",
    ):
        if key in ("hunks", "caller_snapshots", "signature_diff", "taint_delta", "doc_drift", "scope", "base_sha", "head_sha", "comparable"):
            assert mcp_ext[key] == http_post_ext.json()[key] == http_get_ext.json()[key], key

    assert mcp_ext["scope"] == "working"
    assert mcp_ext["comparable"] is True
    assert any(h["file"] == "src/svc.py" for h in mcp_ext["hunks"])
    assert any(s["label"] == "pay" and s["breaking_kind"] == "arity_required_added" for s in mcp_ext["signature_diff"])
    assert len(mcp_ext["caller_snapshots"]) >= 1
    assert mcp_ext["taint_delta"]["comparable"] is False  # fail-closed khi chưa truyền sources/sinks

    # 3. Kiểm tra doc_drift + GET /doc-drift parity + không lộ giá trị bí mật YAML
    http_dd = api.get(
        f"/v1/projects/{pid}/doc-drift",
        params={"base": "HEAD~1", "head": "HEAD"},
        headers=MODEL_HEADERS,
    )
    assert http_dd.status_code == 200
    assert http_dd.json() == mcp_ext["doc_drift"]

    dd_items = mcp_ext["doc_drift"]["items"]
    dd_targets = {it["target_ref"]: it for it in dd_items}
    assert dd_targets["src/missing.py"]["status"] == "missing_target"
    assert dd_targets["#fake-comment-heading"]["status"] == "missing_target"
    assert dd_targets["auth.api_key"]["status"] == "renamed"
    assert dd_targets["auth.api_key"]["yaml_json_key_drift"]["values_redacted"] is True

    # 4. SourcePolicy / ModelGraph lọc triệt để tệp bí mật ở mọi field và 0 lộ giá trị cấu hình
    dumped_mcp = json.dumps(mcp_ext, ensure_ascii=False)
    dumped_http = json.dumps(http_post_ext.json(), ensure_ascii=False)
    for forbidden in ("secret/hidden.py", "secret/keys.yaml", "secret_fn", "vault.token", old_secret, new_secret):
        assert forbidden not in dumped_mcp, forbidden
        assert forbidden not in dumped_http, forbidden

    # Giao diện người dùng (không có X-NexGraph-Audience: model) thấy secret/hidden.py nhưng VẪN ẩn giá trị YAML
    ui_dd = api.get(f"/v1/projects/{pid}/doc-drift", params={"base": "HEAD~1", "head": "HEAD"})
    assert ui_dd.status_code == 200
    assert "secret/keys.yaml" in json.dumps(ui_dd.json(), ensure_ascii=False)
    assert old_secret not in json.dumps(ui_dd.json(), ensure_ascii=False)
    assert new_secret not in json.dumps(ui_dd.json(), ensure_ascii=False)

    # 5. Chặn tệp/scope được bảo vệ và tham số lỗi
    assert api.post(f"/v1/projects/{pid}/verify", json={"files": ["secret/hidden.py"]}, headers=MODEL_HEADERS).status_code == 403
    assert api.post(f"/v1/projects/{pid}/verify", json={"scope": "secret"}, headers=MODEL_HEADERS).status_code == 403
    assert api.post(f"/v1/projects/{pid}/verify", json={"base": "--exec=evil"}, headers=MODEL_HEADERS).status_code == 400
    assert api.get(f"/v1/projects/{pid}/doc-drift", params={"base": "--bad"}, headers=MODEL_HEADERS).status_code == 400
    assert call(server, "verify_changes", {"files": ["secret/hidden.py"]}).isError is True
    assert call(server, "verify_changes", {"scope": "secret"}).isError is True
    assert call(server, "verify_changes", {"base": "--exec=evil"}).isError is True


def test_m4_wave3_http_mcp_parity_rewrite_preview_prs_and_verify_session(api, tmp_path, monkeypatch):
    """M4.3a: đối chiếu parity HTTP /v1 ↔ MCP cho G038 (triage_prs, get_pr_impact, hunk_da_doc) & G039 (ast_search rewrite_preview, verify scope='session')."""
    import gh_fake

    root = tmp_path / "m4_w3_repo"
    (root / "UI").mkdir(parents=True)
    (root / "Service").mkdir(parents=True)
    (root / "DB").mkdir(parents=True)
    (root / "secret").mkdir(parents=True)

    (root / "UI" / "page.py").write_text(
        "from Service.order_svc import save_order\n\n"
        "def render(x):\n"
        "    return save_order(x)\n",
        encoding="utf-8",
    )
    (root / "Service" / "order_svc.py").write_text(
        "from DB.order_repo import db_write\n\n"
        "def save_order(x):\n"
        "    return db_write(x)\n",
        encoding="utf-8",
    )
    (root / "DB" / "order_repo.py").write_text(
        "def db_write(x):\n"
        "    return x\n",
        encoding="utf-8",
    )
    (root / "secret" / "vault.py").write_text(
        "def secret_op(x):\n"
        "    return x\n",
        encoding="utf-8",
    )

    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")

    # Lưu luật kiến trúc G035 trong app.db
    rule_set = {
        "version": 1,
        "rules": [
            {
                "id": "no-ui-to-db",
                "version": 1,
                "kind": "forbidden",
                "direct_only": True,
                "from": {"path": "^UI/"},
                "to": {"path": "^DB/"},
            }
        ],
    }
    assert api.client.put(f"/v1/projects/{pid}/architecture/rules", json=rule_set, headers=api.headers).status_code == 200

    app_dir = api.client.app.state.services.data_dir
    server = build_server(root, app_dir)

    # 1. ast_search(mode='rewrite_preview'): parity POST /ast-search <-> POST /search/ast <-> MCP ast_search, 0 ghi đĩa, đọc luat_kien_truc
    disk_before = {
        p.relative_to(root).as_posix(): p.read_bytes()
        for p in root.rglob("*")
        if p.is_file() and ".nexgraph" not in p.relative_to(root).parts
    }
    rw_req = {
        "mode": "rewrite_preview",
        "action": "rewrite",
        "target": "save_order($ARG)",
        "replacement": "db_write($ARG)",
        "scope_files": ["UI/page.py"],
    }
    mcp_rw = payload(call(server, "ast_search", rw_req))
    http_rw_new = api.post(f"/v1/projects/{pid}/ast-search", json=rw_req, headers=MODEL_HEADERS)
    http_rw_compat = api.post(f"/v1/projects/{pid}/search/ast", json=rw_req, headers=MODEL_HEADERS)
    assert http_rw_new.status_code == 200 and http_rw_compat.status_code == 200
    assert mcp_rw["rewrite_preview"] == http_rw_new.json()["rewrite_preview"] == http_rw_compat.json()["rewrite_preview"]
    assert mcp_rw["rewrite_preview"]["in_memory_only"] is True
    assert mcp_rw["rewrite_preview"]["files_written"] == 0
    assert any(v["rule_id"] == "no-ui-to-db" for v in mcp_rw["rewrite_preview"]["arch_violations"])
    assert {
        p.relative_to(root).as_posix(): p.read_bytes()
        for p in root.rglob("*")
        if p.is_file() and ".nexgraph" not in p.relative_to(root).parts
    } == disk_before

    # SourcePolicy chặn target/scope thuộc secret/
    assert api.post(
        f"/v1/projects/{pid}/ast-search",
        json={"mode": "rewrite_preview", "action": "rename", "target": "secret/vault.py::secret_op", "new_name": "pub"},
        headers=MODEL_HEADERS,
    ).status_code == 403
    assert call(server, "ast_search", {
        "mode": "rewrite_preview", "action": "rename", "target": "secret/vault.py::secret_op", "new_name": "pub",
    }).isError is True

    # 2. G038 PR triage + impact + diff-tour + hunk_da_doc parity
    sha_base = "a" * 40
    sha_head = "b" * 40
    pr_diff = (
        "diff --git a/Service/order_svc.py b/Service/order_svc.py\n"
        "--- a/Service/order_svc.py\n+++ b/Service/order_svc.py\n"
        "@@ -3,2 +3,2 @@\n-def save_order(x):\n+def save_order(x, mode):\n     return db_write(x)\n"
        "diff --git a/secret/vault.py b/secret/vault.py\n"
        "--- a/secret/vault.py\n+++ b/secret/vault.py\n"
        "@@ -1,2 +1,2 @@\n-def secret_op(x):\n+def secret_op(x, y):\n     return x\n"
    )
    pr_item = {
        "number": 11,
        "title": "Breaking save_order",
        "state": "OPEN",
        "headRefName": "feat-11",
        "baseRefName": "main",
        "baseRefOid": sha_base,
        "headRefOid": sha_head,
        "author": {"login": "dev"},
        "isDraft": False,
        "reviewDecision": "",
        "statusCheckRollup": [],
        "updatedAt": gh_fake.recent(),
        "url": "https://github.com/acme/demo/pull/11",
        "files": [{"path": "Service/order_svc.py"}, {"path": "secret/vault.py"}],
    }
    gh_fake.install(monkeypatch, {
        ("pr", "list"): json.dumps([pr_item]),
        ("pr", "view", "11"): json.dumps(pr_item),
        ("pr", "diff", "11"): pr_diff,
    })

    mcp_tri = payload(call(server, "triage_prs", {"sections": "risk"}))
    http_tri = api.get(f"/v1/projects/{pid}/prs/triage", params={"sections": "risk"}, headers=MODEL_HEADERS)
    assert http_tri.status_code == 200
    assert mcp_tri["items"] == http_tri.json()["items"]
    assert mcp_tri["conflict_matrix"] == http_tri.json()["conflict_matrix"]
    assert "secret/vault.py" not in json.dumps(mcp_tri)

    mcp_imp = payload(call(server, "get_pr_impact", {
        "pr_number": 11,
        "sections": "risk",
        "view": "review_first",
        "goal": "correctness",
        "repo_key": "acme/demo",
    }))
    http_imp = api.get(
        f"/v1/projects/{pid}/prs/11/impact",
        params={"sections": "risk", "view": "review_first", "goal": "correctness", "repo_key": "acme/demo"},
        headers=MODEL_HEADERS,
    )
    assert http_imp.status_code == 200
    assert mcp_imp["risk"] == http_imp.json()["risk"]
    assert mcp_imp["diff_tour"] == http_imp.json()["diff_tour"]
    assert "secret/vault.py" not in json.dumps(mcp_imp)

    hunk = mcp_imp["diff_tour"]["hunks"][0]
    mark_body = {
        "repo_key": "acme/demo",
        "base_sha": sha_base,
        "head_sha": sha_head,
        "file_path": hunk["file_path"],
        "hunk_digest": hunk["hunk_digest"],
        "read": True,
    }
    assert api.post(f"/v1/projects/{pid}/prs/mark-hunk-read", json=mark_body, headers=MODEL_HEADERS).status_code == 403
    assert api.post(f"/v1/projects/{pid}/prs/mark-hunk-read", json=mark_body).status_code == 200

    mcp_imp_read = payload(call(server, "get_pr_impact", {
        "pr_number": 11,
        "view": "review_first",
        "repo_key": "acme/demo",
    }))
    assert mcp_imp_read["diff_tour"]["hunks"][0]["read"] is True
    assert mcp_imp_read["diff_tour"]["read_count"] == 1

    # 3. verify_changes(scope='session') parity + giữ 8 key mặc định khi không truyền tham số mới
    mcp_v_def = payload(call(server, "verify_changes", {}))
    assert set(mcp_v_def) == {
        "ok", "status", "elapsed_ms", "structural_delta", "lsp_diagnostics",
        "architecture_rules", "targeted_tests", "risk_summary",
    }
    mcp_v_sess = payload(call(server, "verify_changes", {"scope": "session"}))
    http_v_sess = api.post(f"/v1/projects/{pid}/verify", json={"scope": "session"}, headers=MODEL_HEADERS)
    assert http_v_sess.status_code == 200
    assert mcp_v_sess["scope"] == http_v_sess.json()["scope"] == "session"
    assert mcp_v_sess["status"] == http_v_sess.json()["status"]


def test_mcp_and_http_ast_search_rewrite_preview_report_corrupt_app_db(api, tmp_path, monkeypatch):
    """[Wave 3 Silent #4] MCP ast_search & HTTP POST /ast-search cùng báo arch_rules_unavailable khi app.db hỏng."""
    import shutil

    root = tmp_path / "m4_w3_corrupt_db"
    (root / "UI").mkdir(parents=True)
    (root / "Service").mkdir(parents=True)
    (root / "UI" / "page.py").write_text(
        "from Service.order_svc import save_order\n\ndef render(x):\n    return save_order(x)\n",
        encoding="utf-8",
    )
    (root / "Service" / "order_svc.py").write_text("def save_order(x):\n    return x\n", encoding="utf-8")

    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    main_app_dir = Path(api.client.app.state.services.data_dir)
    corrupt_app_dir = tmp_path / "corrupt_appdata_rw"
    corrupt_app_dir.mkdir(parents=True)
    for sub in main_app_dir.iterdir():
        if sub.is_dir():
            shutil.copytree(sub, corrupt_app_dir / sub.name, dirs_exist_ok=True)
    (corrupt_app_dir / "app.db").write_bytes(b"NOT_A_VALID_SQLITE_FILE_CORRUPT")

    srv_corrupt = build_server(root, corrupt_app_dir)
    rw_req = {
        "mode": "rewrite_preview",
        "action": "rewrite",
        "target": "save_order($ARG)",
        "replacement": "save_order($ARG)",
        "scope_files": ["UI/page.py"],
    }
    mcp_res = payload(call(srv_corrupt, "ast_search", rw_req))
    pv_mcp = mcp_res["rewrite_preview"]
    assert pv_mcp["arch_rules_unavailable"] is True
    assert any(
        w["kind"] == "app_db_read_error" and "app_db_read_error:" in w["detail"] and w["blocking"] is False
        for w in pv_mcp["warnings"]
    )
    assert str(corrupt_app_dir) not in json.dumps(pv_mcp, ensure_ascii=False)

    # HTTP parity với cùng app.db hỏng
    monkeypatch.setattr(api.client.app.state.services, "data_dir", corrupt_app_dir)
    http_res = api.post(f"/v1/projects/{pid}/ast-search", json=rw_req, headers=MODEL_HEADERS)
    assert http_res.status_code == 200
    assert http_res.json()["rewrite_preview"] == pv_mcp

    # Khi truyền inline rule_set -> không báo app_db_read_error
    ok_inline = payload(call(srv_corrupt, "ast_search", {**rw_req, "rule_set": {"version": 1, "rules": []}}))
    assert "arch_rules_unavailable" not in ok_inline["rewrite_preview"]
    assert all(w["kind"] != "app_db_read_error" for w in ok_inline["rewrite_preview"]["warnings"])
