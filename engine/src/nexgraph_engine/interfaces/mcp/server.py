"""MCP server chỉ đọc của NexGraph cho trợ lý AI (spec §5.8, UC10).

Chạy: ``nexgraph-engine mcp --project <đường dẫn> [--data-dir <thư mục app>] [--http --port N]``
(stdio; hoặc Streamable HTTP tại 127.0.0.1 với header ``X-API-Key`` = biến môi trường ``NEXGRAPH_MCP_KEY``).

Mọi tool gọi cùng hàm với route HTTP ``/v1`` (ADR 0002), mở CSDL đồ thị ở chế độ chỉ đọc
cho từng lần gọi, nên app vẫn ghi song song được (WAL).

Phần ``_run_off_loop`` / ``_offload`` và cách viết SERVER_INSTRUCTIONS định tuyến theo loại câu hỏi
chép và rút gọn từ code-review-graph (MIT, Copyright (c) 2026 Tirth Kanani),
commit 29d8bd94312a02dc85b2f4e3e6c97ebe7e768fb8, tệp ``code_review_graph/main.py``.
Giấy phép: ``engine/third_party/code-review-graph/LICENSE``.
Modified by NexGraph contributors, 2026.
"""

from __future__ import annotations

import hmac
import json
import os
from pathlib import Path
from typing import Any

import anyio
from mcp.server.fastmcp import FastMCP

from nexgraph_engine import __version__
from nexgraph_engine.analysis.query.ask import ask_graph  # giữ ở cấp module để test monkeypatch
from nexgraph_engine.analysis.query.paths import find_paths  # giữ ở cấp module để test monkeypatch
from nexgraph_engine.interfaces.mcp.runtime import (
    FILE_GUARD_DENY as FILE_GUARD_DENY,
    FILE_GUARD_MODES as FILE_GUARD_MODES,
    FILE_GUARD_NUDGE as FILE_GUARD_NUDGE,
    READ_ONLY as READ_ONLY,
    WRITES_MEMORY as WRITES_MEMORY,
    McpRuntime,
    community_json as community_json,
)
from nexgraph_engine.interfaces.mcp.tools_files import register_file_tools
from nexgraph_engine.interfaces.mcp.tools_global import register_global_tools
from nexgraph_engine.interfaces.mcp.tools_graph import register_graph_tools, register_resources
from nexgraph_engine.interfaces.mcp.tools_query import register_explore_tool, register_query_tools
from nexgraph_engine.storage.store.projects import ProjectNotIndexed, resolve_graph_db  # noqa: F401 (cli, test dùng qua module này)

SERVER_INSTRUCTIONS = (
    "Đồ thị tri thức của dự án đang mở trong NexGraph (Tree-sitter AST + cạnh gọi hàm / import / kế thừa / "
    "kiểm thử, mỗi cạnh có bằng chứng tệp:dòng). Dùng khi câu hỏi là về QUAN HỆ giữa các phần của mã:\n"
    "- khám phá nhanh ngữ cảnh, line anchor `file:line`, `ui_anchors`, mode `entity`/`topic`/`text` + `group_by` (`flow`|`community`), chế độ học `intent='study'` (`hint_level`, `revealed`), RWR + luồng + blast radius -> nexgraph_explore\n"
    "- tìm công cụ đọc phù hợp theo nhu cầu và tải dần schema đúng quyền theo chế độ hiện hành (không lộ tool/alias bị cấm) -> search_tools\n"
    "- gộp nhiều bước truy vấn đọc chỉ 1 lượt (tối đa 10 bước trên whitelist 9 tool đọc, `depends_on`/`ref_field`, fail-closed theo ngân sách) -> batch_query\n"
    "- tìm ký hiệu, tệp theo tên (`explain=true` để xem đóng góp RRF) -> search; chỉ một loại nút (class, function, document...) -> find\n"
    "- chi tiết một nút (tệp, dòng, loại, cụm; `sections=['calls','lesson','scip','twin','profile']` và `anchor` để lấy caller/callee, SCIP, Semantic Twin hoặc hồ sơ symbol) -> get_node\n"
    "- ai gọi X (`cross_check=true` đối chiếu văn bản/bí danh/chưa phân giải) -> get_callers; ai import / kế thừa / triển khai X (`relations='implementations'`, `view='database'` cho bảng DB/CRUD, `cursor` phân trang) -> get_neighbors\n"
    "- test nào kiểm X (`include_paths=true` kèm phân loại bằng chứng và độ phủ) -> tests_for\n"
    "- X gọi / dùng gì -> get_neighbors direction=out\n"
    "- các khối kiến trúc (`view='blocks'|'folder'|'logic'|'capability'|'swimlane'|'c4'|'deployment'|'features'|'atlas'`, `projection`, `level`, `focus`) và mũi tên giữa chúng -> get_architecture, rồi get_evidence(from_block, to_block), get_evidence(edge={'source_id': ..., 'target_id': ..., 'line': ...}) hoặc get_evidence(claim=...) để lấy bằng chứng; nhận diện mô hình kiến trúc, phân tầng và chu trình phụ thuộc (`sections=['cycles']`, `scope`, `exclude_edges`) -> get_arch_pattern; kiểm tra luật kiến trúc khai báo (`allowed`/`forbidden`/`required`/`orphan`/`reachable`, ngưỡng) và đối chiếu baseline vi phạm (cấp `file`/`folder`/`block`) -> check_arch_rules; so sánh chênh lệch kiến trúc (mũi tên ngược chiều, chu trình mới) giữa hai mốc (`scope`, `base`, `head`) -> get_architecture_delta\n"
    "- sửa X thì ảnh hưởng đâu, test nào liên quan (`anchor`, `diff_scope`, `token_budget`, `include_cochange=true`) -> get_impact; truy vết ảnh hưởng ngược theo hạt giống/quan hệ/độ sâu -> affected; kiểm chứng 4 lớp sau khi sửa mã (biến động cấu trúc, LSP, quy tắc kiến trúc, test mục tiêu; hỗ trợ `claims` để kiểm chứng nhận định) -> verify_changes; hợp nhất chẩn đoán đa nguồn (LSP, SCIP, parser, ast_rule, SARIF, lint) hoặc điều tra traceback (`view='traceback'`, `traceback_text`) -> get_diagnostics\n"
    "- rà soát ứng viên mã ít dùng kèm lý do miễn trừ (`include_exempted`) và cụm clone cấu trúc AST (`include_clones`) -> dead_code\n"
    "- đọc đoạn mã để trích dẫn -> read_code\n"
    "- đọc tệp bất kỳ trong dự án (`view='outline'` kèm `offset` để lấy dàn ý CST), liệt kê thư mục -> read_file; đọc tệp bảng CSV/TSV phân trang hoặc SQLite ngoài chỉ đọc -> inspect_tabular_file\n"
    "- tìm chuỗi hoặc biểu thức trong nội dung tệp (`enclosing=true` kèm ký hiệu bao quanh) -> grep; tìm tệp theo mẫu tên -> glob\n"
    "- tìm theo cấu trúc AST bằng pattern ast-grep (`captures=true`, `context`, `exclude_pattern`; bỏ qua comment/chuỗi) -> ast_search\n"
    "- đọc một mục tài liệu (heading Markdown/docx/PDF; `include_contributions=true` để xem đóng góp nguồn) -> get_section\n"
    "- câu hỏi tự do, lấy đồ thị con liên quan -> query_graph\n"
    "- cần các đoạn mã liên quan nhất tới một câu hỏi, gộp nhiều đoạn (`sections='excerpts'`) hoặc giải thích/mô phỏng ngân sách 8 lớp (`explain=true`, `exclude`, `token_budget`) -> get_context\n"
    "- đường đi giữa hai nút (`alternatives`, `relations`, `direction`) -> shortest_path\n"
    "- nút trung tâm, số liệu tổng (`sections=['coverage','freshness','health','stats','preflight','index_runs','scip','retrieval_health','eval']`), một cộng đồng (`include_boundary=true`, `sections=['guide']`) -> god_nodes, graph_stats, get_community\n"
    "- thứ tự đọc toàn đồ thị theo mục tiêu (`goal`: `learn`|`debug`|`modify`, `flow_id`, `scope`: `file`|`module`|`symbol`, `direction`, `exclude_type_only`, `exclude_edges`) hoặc topo execution/build -> get_reading_order\n"
    "- một tính năng chạy qua những bước nào (`view='bfs'|'code_order'|'cross_service'|'motifs'|'runtime_diff'`, `include_runtime=true`, `run_id`, `compare`, `include_boundaries=true`, `include_guards=true`, `include_effects=true`), luồng xử lý một route/lệnh -> list_flows rồi trace_flow\n"
    "- truy vết taint liên hàm (`mode='trace'`), cắt lát CFG hai chiều quanh `file:line` (`mode='slice'`) hoặc mô phỏng what-if quy tắc làm sạch (`mode='simulate'`) -> trace_taint\n"
    "- danh sách HTTP endpoint (handler, middleware, DTO, bảng DB, client, đối chiếu runtime `view='observed_diff'`) -> list_routes; sơ đồ tuần tự một endpoint -> route_sequence\n"
    "- danh sách màn hình UI, route, điều hướng giữa màn hình, state, API được gọi và design tokens (`sections=['design_tokens']`) -> list_screens\n"
    "- lịch sử commit Git, hotspot tần suất × độ phức tạp, bus factor, change coupling và biến động snapshot kiến trúc -> git_hotspots\n"
    "- danh mục tech stack, thư viện/phụ thuộc từ manifest & lockfile (`sections=['usage','deprecations','release_manifest']`), thư viện chưa import và Tech Radar -> tech_stack\n"
    "- từ một hàm bất kỳ gọi tiếp tới đâu -> trace_flow entry=<id nút>\n"
    "- trước khi sửa một nút, xem bài học/quyết định/sự cố/người phụ trách đã ghi (`scope='investigation'|'annotations'|'lessons'|'all'`, `as_of`, `known_at`) -> recall node_id=<id nút>\n"
    "- ghi lại bài học, quyết định, sự cố, người phụ trách gắn với nút -> remember\n"
    "- PR nào đang mở, nên review PR nào trước -> list_prs, triage_prs; một PR ảnh hưởng đâu, test nào cần chạy "
    "-> get_pr_impact, review_status\n"
    "Trước khi tin kết quả, gọi graph_stats một lần: stale=true nghĩa là mã nguồn đã đổi sau lần lập chỉ mục, "
    "hãy đọc lại tệp bằng read_code để xác nhận.\n"
    "Khi trả lời, trích dẫn dạng tệp:dòng lấy từ kết quả tool; không bịa đường đi không có trong đồ thị. "
    "Mọi tool chỉ đọc, trừ remember (chỉ ghi bộ nhớ của NexGraph, không ghi tệp)."
)

COMPACT_SERVER_INSTRUCTIONS = (
    "Đồ thị tri thức NexGraph ở chế độ gọn (`--compact-tools`): dùng `nexgraph_explore` (chỉ đọc) để định vị "
    "nút/tệp (hỗ trợ line anchor `file:line`), xếp hạng RRF+RWR, lấy mã nguồn `<dòng>\\t<code>` theo ngân sách "
    "và tuỳ chọn vùng ảnh hưởng (`include_blast_radius=true`). Truyền `session_id` giữa các lượt để tránh lặp mã."
)


def build_server(project: Path, data_dir: Path | None, *, global_graph: bool = False,
                 file_guard: str = "off", compact_tools: bool = False) -> FastMCP:
    """Khởi tạo FastMCP và đăng ký đầy đủ các nhóm tool (hoặc chỉ mega-tool khi `compact_tools=True`)."""
    if file_guard not in FILE_GUARD_MODES:
        raise ValueError(f"file_guard phải là một trong {FILE_GUARD_MODES}")
    root = project.resolve()
    graph_db = resolve_graph_db(root, data_dir)
    instructions = COMPACT_SERVER_INSTRUCTIONS if compact_tools else SERVER_INSTRUCTIONS
    mcp = FastMCP("nexgraph", instructions=instructions)
    mcp._mcp_server.version = __version__
    rt = McpRuntime(
        root=root,
        graph_db=graph_db,
        data_dir=data_dir,
        file_guard=file_guard,
        ask_graph_fn=ask_graph,
        find_paths_fn=find_paths,
    )
    if compact_tools:
        register_explore_tool(mcp, rt)
        register_resources(mcp, rt)
        if global_graph:
            register_global_tools(mcp, rt)
        return mcp
    register_query_tools(mcp, rt)
    register_graph_tools(mcp, rt)
    register_file_tools(mcp, rt)
    register_resources(mcp, rt)
    if global_graph:
        register_global_tools(mcp, rt)
    return mcp


_UNAUTHORIZED_BODY_LIMIT = 1 << 20  # byte thân tối đa đọc bỏ của request chưa xác thực


class ApiKeyMiddleware:
    """Chặn mọi request HTTP thiếu/sai header X-API-Key (so sánh hằng thời gian)."""

    def __init__(self, app: Any, key: str) -> None:
        self.app, self.key = app, key.encode()

    async def __call__(self, scope: dict, receive: Any, send: Any) -> None:
        if scope["type"] == "http":
            given = dict(scope.get("headers") or []).get(b"x-api-key", b"")
            if not hmac.compare_digest(given, self.key):
                # Đọc hết thân (có trần) trước khi trả lời: đóng kết nối khi client còn đang gửi làm Windows
                # reset TCP và client nhận WinError 10053 thay vì 401.
                drained = 0
                while drained <= _UNAUTHORIZED_BODY_LIMIT:
                    message = await receive()
                    if message["type"] != "http.request":
                        break
                    drained += len(message.get("body", b""))
                    if not message.get("more_body", False):
                        break
                await send({"type": "http.response.start", "status": 401,
                            "headers": [(b"content-type", b"application/json")]})
                await send({"type": "http.response.body",
                            "body": b'{"error":{"code":"unauthorized","message":"X-API-Key sai hoac thieu"}}'})
                return
        await self.app(scope, receive, send)


def run_http(project: Path, data_dir: Path | None, port: int, key: str, global_graph: bool = False,
             file_guard: str = "off", *, compact_tools: bool = False) -> int:
    import socket

    import uvicorn

    mcp = build_server(project, data_dir, global_graph=global_graph, file_guard=file_guard, compact_tools=compact_tools)
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", port))
    sock.listen(128)
    print(json.dumps({"event": "ready", "port": sock.getsockname()[1], "pid": os.getpid()}), flush=True)
    app = ApiKeyMiddleware(mcp.streamable_http_app(), key)
    # Client AI giữ luồng SSE mở: không giới hạn thì tắt server (và thoát app) có thể treo mãi.
    uvicorn.Server(uvicorn.Config(app, log_level="warning", timeout_graceful_shutdown=2)).run(sockets=[sock])
    return 0


class _PreInitFilter:
    """Lọc stdin stdio: chặn message SDK sẽ nuốt cả chục dòng validation ra stderr.

    Claude Code 2.1.330 gửi probe `server/discover` trước initialize; SDK từ chối và in cả chục dòng
    validation ra stderr, client tưởng server hỏng rồi respawn (A4-F1). Method lạ — trước hay sau
    initialize — nhận MethodNotFound một dòng; batch JSON-RPC (SDK không hỗ trợ, làm chết vòng đọc)
    nhận -32600 cho từng request. `ping` được đi qua vì spec cho phép ping trước initialize.
    """

    def __init__(self, inner: Any, out: Any) -> None:
        self._inner = inner
        self._out = out

    def readline(self, size: int = -1) -> str:
        while True:
            line = self._inner.readline() if size < 0 else self._inner.readline(size)
            if not line:
                return line
            try:
                message = json.loads(line)
            except (TypeError, ValueError):
                return line
            if isinstance(message, list):  # batch: SDK không hỗ trợ và dừng đọc cả stream
                for item in message:
                    if isinstance(item, dict) and "id" in item:
                        self._reply(item["id"], -32600, "Invalid Request: JSON-RPC batch không được hỗ trợ")
                continue
            if not isinstance(message, dict):
                return line
            method = message.get("method")
            if method is None or method in _known_methods():
                return line
            if "id" in message:  # request lạ: trả lỗi JSON-RPC một dòng, không để SDK dump stack
                self._reply(message["id"], -32601, f"Method not found: {method}")
            # notification lạ: bỏ im lặng

    def _reply(self, request_id: Any, code: int, text: str) -> None:
        body = {"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": text}}
        self._out.write((json.dumps(body, ensure_ascii=False) + "\n").encode("utf-8"))
        self._out.flush()

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


_KNOWN_METHODS: frozenset[str] | None = None


def _known_methods() -> frozenset[str]:
    """Tên method SDK thật sự biết (đọc từ `mcp.types`), để không chặn method mới khi nâng SDK."""
    global _KNOWN_METHODS
    if _KNOWN_METHODS is None:
        from mcp import types

        found: set[str] = set()
        for name in dir(types):
            obj = getattr(types, name)
            field = getattr(obj, "model_fields", {}).get("method") if isinstance(obj, type) else None
            for literal in getattr(getattr(field, "annotation", None), "__args__", ()):
                if isinstance(literal, str):
                    found.add(literal)
        _KNOWN_METHODS = frozenset(found)
    return _KNOWN_METHODS


def _run_stdio_quiet(mcp: Any) -> None:
    import sys
    from io import TextIOWrapper

    raw_stdin: Any = _PreInitFilter(
        TextIOWrapper(sys.stdin.buffer, encoding="utf-8", errors="replace"), sys.stdout.buffer)
    stdin = anyio.wrap_file(raw_stdin)
    anyio.run(_serve_stdio, mcp, stdin)


async def _serve_stdio(mcp: Any, stdin: Any) -> None:
    from mcp.server.stdio import stdio_server

    async with stdio_server(stdin=stdin) as (read_stream, write_stream):
        await mcp._mcp_server.run(read_stream, write_stream, mcp._mcp_server.create_initialization_options())


def run_stdio(project: Path, data_dir: Path | None, global_graph: bool = False, file_guard: str = "off",
              *, compact_tools: bool = False) -> int:
    _run_stdio_quiet(build_server(project, data_dir, global_graph=global_graph, file_guard=file_guard,
                                  compact_tools=compact_tools))
    return 0
