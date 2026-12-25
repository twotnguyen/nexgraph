"""Đo đối chứng cặp khám phá công cụ (`+search_tools` progressive discovery vs liệt kê đủ 47 tool, `G041` / `J09`).

Chạy từ gốc kho `nexgraph/`:
    uv run --project engine --locked python -X utf8 tools/eval/eval_tool_discovery.py --json
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import tempfile
import threading
import time
from typing import Any

import anyio
from mcp.shared.memory import create_connected_server_and_client_session

from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.interfaces.mcp.server import build_server
from nexgraph_engine.interfaces.mcp.tool_search import search_registered_tools
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore

DISCOVERY_TASKS: list[dict[str, Any]] = [
    {"id": "J01", "query": "ai gọi hàm login_user và đối chiếu bí danh", "expected": ["get_callers"]},
    {"id": "J02", "query": "sửa hàm createOrder thì ảnh hưởng ở đâu và test nào liên quan", "expected": ["get_impact", "affected"]},
    {"id": "J03", "query": "truy vết taint sql injection và cắt lát CFG", "expected": ["trace_taint"]},
    {"id": "J04", "query": "đọc tệp csv và cơ sở dữ liệu sqlite ngoài chỉ đọc", "expected": ["inspect_tabular_file"]},
    {"id": "J05", "query": "liệt kê các HTTP endpoint route và middleware", "expected": ["list_routes"]},
    {"id": "J06", "query": "xem sơ đồ tuần tự sequence diagram cho một endpoint", "expected": ["route_sequence"]},
    {"id": "J07", "query": "tìm theo cấu trúc AST ast-grep hoặc xem trước tái cấu trúc rewrite_preview", "expected": ["ast_search"]},
    {"id": "J08", "query": "kiểm tra luật kiến trúc forbidden allowed vi phạm", "expected": ["check_arch_rules"]},
    {"id": "J09", "query": "tìm chu trình phụ thuộc cycles và mô hình phân tầng kiến trúc", "expected": ["get_arch_pattern"]},
    {"id": "J10", "query": "so sánh chênh lệch kiến trúc delta giữa hai mốc", "expected": ["get_architecture_delta"]},
    {"id": "J11", "query": "đường đi ngắn nhất shortest path giữa hai nút", "expected": ["shortest_path"]},
    {"id": "J12", "query": "thứ tự đọc đồ thị topo theo mục tiêu học dự án", "expected": ["get_reading_order"]},
    {"id": "J13", "query": "tìm mã ít dùng dead code và cụm clone cấu trúc", "expected": ["dead_code"]},
    {"id": "J14", "query": "hợp nhất chẩn đoán LSP SARIF lint hoặc điều tra traceback", "expected": ["get_diagnostics"]},
    {"id": "J15", "query": "kiểm chứng 4 lớp verify changes sau khi sửa mã", "expected": ["verify_changes"]},
    {"id": "J16", "query": "xem lịch sử commit git hotspot bus factor và change coupling", "expected": ["git_hotspots"]},
    {"id": "J17", "query": "danh sách màn hình UI navigation và design tokens", "expected": ["list_screens"]},
    {"id": "J18", "query": "xem tech stack dependencies release manifest asar source map", "expected": ["tech_stack"]},
    {"id": "J19", "query": "gộp nhiều bước truy vấn đọc chỉ 1 lượt batch query", "expected": ["batch_query"]},
    {"id": "J20", "query": "kiểm tra độ tươi stale health và báo cáo phòng đo eval", "expected": ["graph_stats"]},
]


def _json_bytes(obj: Any) -> int:
    return len(json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def _list_mcp_tools(server: Any) -> list[Any]:
    async def run() -> list[Any]:
        async with create_connected_server_and_client_session(server._mcp_server) as client:
            return (await client.list_tools()).tools

    return anyio.run(run)


def _tool_schema_dict(tool: Any) -> dict[str, Any]:
    return {
        "name": tool.name,
        "description": tool.description,
        "inputSchema": tool.inputSchema,
    }


def run_tool_discovery_benchmark(k: int = 3) -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="ng-g041-j09-") as tmp:
        tmp_path = Path(tmp)
        root = tmp_path / "repo"
        root.mkdir()
        (root / "app.py").write_text("def main():\n    return 1\n", encoding="utf-8")
        app_dir = tmp_path / "appdata"
        db_path = root / ".nexgraph" / "graph.db"
        db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = open_graph_db(db_path)
        try:
            store = GraphStore(conn)
            store.init_project("repo", has_git=False)
            res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event(), workers=1).run()
            if res.state != "hoan_tat":
                raise RuntimeError(f"Index thất bại: {res.state}")
        finally:
            conn.close()

        default_srv = build_server(root, app_dir, global_graph=False)
        global_srv = build_server(root, app_dir, global_graph=True)
        default_tools = _list_mcp_tools(default_srv)
        global_tools = _list_mcp_tools(global_srv)

    full_catalog_payload = [_tool_schema_dict(t) for t in default_tools]
    full_catalog_bytes = _json_bytes(full_catalog_payload)
    full_catalog_tokens = max(1, round(full_catalog_bytes / 4))

    # Chi phí khởi tạo ở chế độ progressive discovery: chỉ nạp 2 lõi (nexgraph_explore + search_tools).
    core_names = {"nexgraph_explore", "search_tools"}
    core_payload = [_tool_schema_dict(t) for t in default_tools if t.name in core_names]
    core_init_bytes = _json_bytes(core_payload)

    per_task: list[dict[str, Any]] = []
    hits_top1 = 0
    hits_topk = 0
    mrr_sum = 0.0
    total_disc_bytes = 0
    total_latency_ms = 0.0

    for task in DISCOVERY_TASKS:
        expected = set(task["expected"])
        t0 = time.perf_counter()
        res = search_registered_tools(
            default_tools,
            query=task["query"],
            limit=k,
            read_only_only=True,
            include_schema=True,
        )
        lat_ms = round((time.perf_counter() - t0) * 1000.0, 3)
        names = [item["name"] for item in res["tools"]]
        rank = next((idx for idx, nm in enumerate(names, start=1) if nm in expected), None)
        if rank == 1:
            hits_top1 += 1
        if rank is not None:
            hits_topk += 1
            mrr_sum += 1.0 / rank
        disc_bytes = core_init_bytes + _json_bytes(res)
        total_disc_bytes += disc_bytes
        total_latency_ms += lat_ms
        per_task.append({
            "id": task["id"],
            "query": task["query"],
            "expected": task["expected"],
            "returned": names,
            "hit_rank": rank,
            "latency_ms": lat_ms,
            "progressive_bytes": disc_bytes,
            "full_catalog_bytes": full_catalog_bytes,
        })

    # Kiểm tra bảo mật & không rò công cụ/bí danh theo mode (G041 Bước 01 & 04).
    sec_default_global = search_registered_tools(
        default_tools, query="list_repositories multi repo global", limit=10
    )
    sec_readonly_remember = search_registered_tools(
        default_tools, query="remember memory_write lưu bài học", limit=10, read_only_only=True
    )
    sec_excluded_alias = search_registered_tools(
        default_tools, query="callers get_callers ai gọi", limit=10, exclude_tools=["get_callers"]
    )
    sec_global_has_repos = search_registered_tools(
        global_tools, query="list_repositories multi repo", limit=5
    )

    security_checks = {
        "default_mode_hides_list_repositories": all(
            t["name"] != "list_repositories" and "repos" not in t["aliases"]
            for t in sec_default_global["tools"]
        ),
        "read_only_mode_hides_remember_and_alias": all(
            t["name"] != "remember" and "memory_write" not in t["aliases"]
            for t in sec_readonly_remember["tools"]
        ),
        "excluded_tool_hides_canonical_and_alias": all(
            t["name"] != "get_callers" and "callers" not in t["aliases"]
            for t in sec_excluded_alias["tools"]
        ),
        "global_mode_exposes_list_repositories": any(
            t["name"] == "list_repositories" for t in sec_global_has_repos["tools"]
        ),
    }
    security_checks["all_passed"] = all(security_checks.values())

    n_tasks = len(DISCOVERY_TASKS)
    avg_prog_bytes = round(total_disc_bytes / n_tasks)
    avg_prog_tokens = max(1, round(avg_prog_bytes / 4))
    byte_reduction = round(1.0 - (avg_prog_bytes / max(1, full_catalog_bytes)), 4)
    top1_acc = round(hits_top1 / n_tasks, 4)
    topk_acc = round(hits_topk / n_tasks, 4)
    mrr = round(mrr_sum / n_tasks, 4)
    avg_lat_ms = round(total_latency_ms / n_tasks, 3)

    reasons: list[str] = []
    if not security_checks["all_passed"]:
        reasons.append("vi phạm kiểm tra rò công cụ/bí danh theo mode")
    if topk_acc < 0.90:
        reasons.append(f"Recall@{k} chưa đạt ({topk_acc:.1%} < 90%)")
    if byte_reduction < 0.50:
        reasons.append(f"mức giảm schema bytes chưa đạt ({byte_reduction:.1%} < 50%)")

    gate_passed = len(reasons) == 0
    gate_reason = (
        f"Đạt cổng G041 (+search_tools): giảm {byte_reduction:.1%} schema bytes/token "
        f"({avg_prog_bytes}B / ~{avg_prog_tokens} tok vs {full_catalog_bytes}B / ~{full_catalog_tokens} tok), "
        f"Recall@{k}={topk_acc:.1%}, Top-1={top1_acc:.1%}, MRR={mrr:.3f}, độ trễ TB {avg_lat_ms}ms, 0 rò quyền/alias."
        if gate_passed
        else f"Hoãn có điều kiện (+search_tools): {'; '.join(reasons)}"
    )

    return {
        "goal": "G041-J09",
        "k": k,
        "task_count": n_tasks,
        "full_catalog": {
            "tool_count": len(default_tools),
            "schema_bytes": full_catalog_bytes,
            "estimated_tokens": full_catalog_tokens,
        },
        "progressive_discovery": {
            "core_tool_count": len(core_payload),
            "core_init_bytes": core_init_bytes,
            "avg_total_bytes": avg_prog_bytes,
            "avg_estimated_tokens": avg_prog_tokens,
            "byte_reduction_pct": round(byte_reduction * 100.0, 2),
            "top1_accuracy": top1_acc,
            "recall_at_k": topk_acc,
            "mrr": mrr,
            "avg_latency_ms": avg_lat_ms,
        },
        "security_checks": security_checks,
        "gate_passed": gate_passed,
        "gate_reason": gate_reason,
        "tasks": per_task,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Đo đối chứng progressive tool discovery (+search_tools, G041/J09)")
    parser.add_argument("--k", type=int, default=3)
    parser.add_argument("--json", dest="as_json", action="store_true")
    parser.add_argument("--out", type=Path, default=None)
    args = parser.parse_args(argv)

    report = run_tool_discovery_benchmark(k=args.k)
    text = json.dumps(report, ensure_ascii=False, indent=2)
    if args.out is not None:
        args.out.write_text(text + "\n", encoding="utf-8")
    if args.as_json:
        print(text)
    else:
        print(report["gate_reason"])
    return 0 if report["gate_passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
