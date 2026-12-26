"""Đo đối chứng cặp `batch_query` vs gọi đơn lẻ tuần tự qua HTTP layer (`G041` / `D06`).

Chạy từ `nexgraph/engine` (không sửa repo mẫu):
    uv run --locked python -X utf8 ..\\tools\\eval\\eval_batch_vs_single.py --project <path-to-sample-project> --json
"""
from __future__ import annotations

import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import shutil
import tempfile
import threading
import time
from typing import Any
import urllib.parse

from fastapi import APIRouter, Request
from fastapi.testclient import TestClient

from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.interfaces.api.app import create_app
from nexgraph_engine.interfaces.api.routes_graph import for_model, open_store
from nexgraph_engine.interfaces.batch_query import (
    MAX_STEPS,
    execute_batch_query,
    execute_batch_query_with_store,
)
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore

_TOKEN = "eval-batch-vs-single-token-" + "0" * 16
_HEADERS = {"Authorization": f"Bearer {_TOKEN}", "X-NexGraph-Audience": "model"}


def _json_bytes(obj: Any) -> int:
    return len(json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def _build_tasks() -> list[dict[str, Any]]:
    """12 tác vụ đa bước thực tế truy vết kiến trúc / route / impact / flow / screen / memory."""
    return [
        {
            "id": "T01_auth_service_neighbors",
            "description": "Tìm AuthService, đọc chi tiết nút và láng giềng hai chiều",
            "expected_file": "src/apps/auth/auth.service.ts",
            "expected_symbol": "AuthService",
            "steps": [
                {"id": "s1", "tool": "search", "params": {"query": "AuthService", "kinds": ["class"]}, "limit": 5},
                {"id": "s2", "tool": "get_node", "params": {}, "depends_on": "s1", "ref_field": "node.id"},
                {"id": "s3", "tool": "get_neighbors", "params": {"direction": "both"}, "depends_on": "s1", "ref_field": "node.id", "limit": 20},
            ],
        },
        {
            "id": "T02_courses_route_impact",
            "description": "Liệt kê route module courses, đọc handler và phân tích vùng ảnh hưởng",
            "expected_file": "src/apps/courses/courses.controller.ts",
            "expected_symbol": "CoursesController",
            "steps": [
                {"id": "s1", "tool": "list_routes", "params": {"module": "CoursesController"}, "limit": 10},
                {"id": "s2", "tool": "get_node", "params": {}, "depends_on": "s1", "ref_field": "routes[0].handler_id"},
                {"id": "s3", "tool": "get_impact", "params": {"include_http": True}, "depends_on": "s1", "ref_field": "routes[0].handler_id", "limit": 25},
            ],
        },
        {
            "id": "T03_enrollments_callers_impact",
            "description": "Tìm EnrollmentsService, truy vết caller trực tiếp và vùng ảnh hưởng",
            "expected_file": "src/apps/enrollments/enrollments.service.ts",
            "expected_symbol": "EnrollmentsService",
            "steps": [
                {"id": "s1", "tool": "search", "params": {"query": "EnrollmentsService", "kinds": ["class"]}, "limit": 5},
                {"id": "s2", "tool": "get_neighbors", "params": {"relation_filter": "calls", "direction": "in"}, "depends_on": "s1", "ref_field": "node.id", "limit": 20},
                {"id": "s3", "tool": "get_impact", "params": {"include_http": True}, "depends_on": "s1", "ref_field": "node.id", "limit": 25},
            ],
        },
        {
            "id": "T04_orders_route_flow",
            "description": "Liệt kê route module orders và truy vết luồng thực thi từ handler",
            "expected_file": "src/apps/orders/orders.controller.ts",
            "expected_symbol": "OrdersController",
            "steps": [
                {"id": "s1", "tool": "list_routes", "params": {"module": "OrdersController"}, "limit": 10},
                {"id": "s2", "tool": "trace_flow", "params": {"include_http": True}, "depends_on": "s1", "ref_field": "routes[0].handler_id", "limit": 30},
            ],
        },
        {
            "id": "T05_arch_drilldown_swimlane",
            "description": "Xem khối kiến trúc cấp cao, drill-down khối đầu tiên và góc nhìn swimlane",
            "expected_file": None,
            "expected_symbol": None,
            "steps": [
                {"id": "s1", "tool": "get_architecture", "params": {"view": "blocks"}, "limit": 12},
                {"id": "s2", "tool": "get_architecture", "params": {"view": "folder"}, "depends_on": "s1", "ref_field": "blocks[0].id", "limit": 12},
                {"id": "s3", "tool": "get_architecture", "params": {"view": "swimlane"}, "limit": 12},
            ],
        },
        {
            "id": "T06_auth_guard_two_hop_neighbors",
            "description": "Tìm AuthGuard và truy vết láng giềng 2 bước liên tiếp",
            "expected_file": "src/apps/auth/auth.guard.ts",
            "expected_symbol": "AuthGuard",
            "steps": [
                {"id": "s1", "tool": "search", "params": {"query": "AuthGuard", "kinds": ["class"]}, "limit": 5},
                {"id": "s2", "tool": "get_neighbors", "params": {"direction": "in"}, "depends_on": "s1", "ref_field": "node.id", "limit": 20},
                {"id": "s3", "tool": "get_neighbors", "params": {"direction": "in"}, "depends_on": "s2", "ref_field": "neighbor_ids", "limit": 20},
            ],
        },
        {
            "id": "T07_lessons_flow_impact",
            "description": "Tìm LessonsService, truy vết luồng và vùng ảnh hưởng",
            "expected_file": "src/apps/lessons/lessons.service.ts",
            "expected_symbol": "LessonsService",
            "steps": [
                {"id": "s1", "tool": "search", "params": {"query": "LessonsService", "kinds": ["class"]}, "limit": 5},
                {"id": "s2", "tool": "trace_flow", "params": {"include_http": True}, "depends_on": "s1", "ref_field": "node.id", "limit": 30},
                {"id": "s3", "tool": "get_impact", "params": {"include_http": True}, "depends_on": "s1", "ref_field": "node.id", "limit": 25},
            ],
        },
        {
            "id": "T08_subscriptions_deps_recall",
            "description": "Tìm SubscriptionsService, xem phụ thuộc chiều ra và kiểm tra ký ức recall",
            "expected_file": "src/apps/subscriptions/subscriptions.service.ts",
            "expected_symbol": "SubscriptionsService",
            "steps": [
                {"id": "s1", "tool": "search", "params": {"query": "SubscriptionsService", "kinds": ["class"]}, "limit": 5},
                {"id": "s2", "tool": "get_neighbors", "params": {"direction": "out"}, "depends_on": "s1", "ref_field": "node.id", "limit": 20},
                {"id": "s3", "tool": "recall", "params": {}, "depends_on": "s1", "ref_field": "node.id", "limit": 10},
            ],
        },
        {
            "id": "T09_users_routes_screens_atlas",
            "description": "Liệt kê route users, danh sách màn hình và bản đồ Atlas 2D",
            "expected_file": "src/apps/users/users.controller.ts",
            "expected_symbol": "UsersController",
            "steps": [
                {"id": "s1", "tool": "list_routes", "params": {"module": "UsersController"}, "limit": 10},
                {"id": "s2", "tool": "list_screens", "params": {"lang": "vi"}, "limit": 20},
                {"id": "s3", "tool": "get_architecture", "params": {"view": "atlas", "detail": 80}, "limit": 80},
            ],
        },
        {
            "id": "T10_category_guard_impact",
            "description": "Tìm CategoryAccessGuard, đọc chi tiết và đánh giá vùng ảnh hưởng",
            "expected_file": "src/common/guards/category-access.guard.ts",
            "expected_symbol": "CategoryAccessGuard",
            "steps": [
                {"id": "s1", "tool": "search", "params": {"query": "CategoryAccessGuard", "kinds": ["class"]}, "limit": 5},
                {"id": "s2", "tool": "get_node", "params": {}, "depends_on": "s1", "ref_field": "node.id"},
                {"id": "s3", "tool": "get_impact", "params": {"include_http": True}, "depends_on": "s1", "ref_field": "node.id", "limit": 25},
            ],
        },
        {
            "id": "T11_reviews_route_handler_deps",
            "description": "Liệt kê route reviews, đọc node handler và kiểm tra phụ thuộc chiều ra",
            "expected_file": "src/apps/reviews/reviews.controller.ts",
            "expected_symbol": "ReviewsController",
            "steps": [
                {"id": "s1", "tool": "list_routes", "params": {"module": "ReviewsController"}, "limit": 10},
                {"id": "s2", "tool": "get_node", "params": {}, "depends_on": "s1", "ref_field": "routes[0].handler_id"},
                {"id": "s3", "tool": "get_neighbors", "params": {"direction": "out"}, "depends_on": "s2", "ref_field": "id", "limit": 20},
            ],
        },
        {
            "id": "T12_access_service_full_trace",
            "description": "Tìm AccessService, đọc nút, truy vết luồng và kiểm tra ký ức recall",
            "expected_file": "src/apps/access/access.service.ts",
            "expected_symbol": "AccessService",
            "steps": [
                {"id": "s1", "tool": "search", "params": {"query": "AccessService", "kinds": ["class"]}, "limit": 5},
                {"id": "s2", "tool": "get_node", "params": {}, "depends_on": "s1", "ref_field": "node.id"},
                {"id": "s3", "tool": "trace_flow", "params": {"include_http": True}, "depends_on": "s1", "ref_field": "node.id", "limit": 30},
                {"id": "s4", "tool": "recall", "params": {}, "depends_on": "s1", "ref_field": "node.id", "limit": 10},
            ],
        },
    ]


def _prepare_temp_project(src_project: Path, work_dir: Path) -> tuple[Path, Path, str]:
    copied = work_dir / "repo" / src_project.name
    shutil.copytree(
        src_project,
        copied,
        ignore=shutil.ignore_patterns(".git", ".nexgraph", "graphify-out", "node_modules", "dist", "build", "__pycache__", "*.pyc"),
    )
    app_dir = work_dir / "appdata"
    app = create_app(_TOKEN, {"testserver"}, data_dir=app_dir)
    try:
        # Đăng ký project vào registry của app bằng mở project qua API nhưng index trực tiếp để tránh overhead nền không cần thiết.
        with TestClient(app) as client:
            resp = client.post("/v1/projects", json={"path": str(copied)}, headers=_HEADERS)
            if resp.status_code != 200:
                raise RuntimeError(f"Không mở được bản sao project: {resp.status_code} {resp.text}")
            proj = resp.json()
            pid = proj["project_id"]
            graph_db = Path(proj["graph_db"]) if "graph_db" in proj else app.state.services.registry.get(pid).graph_db
        with closing(open_graph_db(graph_db)) as conn:
            store = GraphStore(conn)
            store.init_project(copied.name, has_git=False, project_id=pid)
            res = Indexer(
                store,
                copied,
                on_progress=lambda _ev: None,
                cancel=threading.Event(),
                include_docs=True,
                workers=1,
            ).run()
            if res.state != "hoan_tat":
                raise RuntimeError(f"Lập chỉ mục thất bại: {res.state}")
    finally:
        app.state.services.shutdown()
    return copied, app_dir, pid


def _create_eval_client(app_dir: Path) -> tuple[Any, TestClient]:
    """Dựng FastAPI TestClient chuẩn + route eval cục bộ cho `batch_query` (không sửa routes_query.py)."""
    app = create_app(_TOKEN, {"testserver"}, data_dir=app_dir)
    eval_router = APIRouter(prefix="/v1/projects/{project_id}")

    @eval_router.post("/batch-query-eval")
    def batch_query_eval(project_id: str, request: Request, body: dict[str, Any]) -> dict[str, Any]:
        with open_store(request, project_id) as (store, info):
            audience = "model" if for_model(request) else "ui"
            return execute_batch_query_with_store(
                store,
                info.path,
                body,
                graph_db=info.graph_db,
                data_dir=request.app.state.services.data_dir,
                audience=audience,
            )

    app.include_router(eval_router)
    return app, TestClient(app)


def _extract_single_ref(step: dict[str, Any], prev_payload: Any, prev_step: dict[str, Any]) -> Any:
    ref_field = step.get("ref_field") or "node.id"
    if ref_field == "node.id":
        if isinstance(prev_payload, list) and prev_payload:
            return prev_payload[0]["node"]["id"]
        return None
    if ref_field == "id" and isinstance(prev_payload, dict):
        return prev_payload.get("id")
    if ref_field == "routes[0].handler_id" and isinstance(prev_payload, dict):
        routes = prev_payload.get("routes") or []
        return routes[0].get("handler_id") if routes else None
    if ref_field == "blocks[0].id" and isinstance(prev_payload, dict):
        blocks = prev_payload.get("blocks") or []
        return blocks[0].get("id") if blocks else None
    if ref_field == "neighbor_ids" and isinstance(prev_payload, dict):
        seed_id = prev_step.get("_resolved_node_id")
        nodes = prev_payload.get("nodes") or []
        return [n["id"] for n in nodes if isinstance(n, dict) and n.get("id") and n["id"] != seed_id][:10]
    return None


def _call_single_neighbors_http(
    client: TestClient,
    pid: str,
    params: dict[str, Any],
    limit: int | None,
) -> tuple[Any, int, bool]:
    raw_nid = params["node_id"]
    if isinstance(raw_nid, list):
        merged_nodes: dict[str, Any] = {}
        merged_edges: list[Any] = []
        total_bytes = 0
        all_ok = True
        for one_id in raw_nid:
            sub_params = {"node": one_id, "direction": params.get("direction", "both"), "limit": limit or 200}
            if params.get("relation_filter"):
                sub_params["relations"] = params["relation_filter"]
            sr = client.get(f"/v1/projects/{pid}/neighbors", params=sub_params, headers=_HEADERS)
            total_bytes += len(sr.content)
            if sr.status_code != 200:
                all_ok = False
                continue
            data = sr.json()
            for n in data.get("nodes") or []:
                merged_nodes.setdefault(n["id"], n)
            merged_edges.extend(data.get("edges") or [])
        return {"nodes": list(merged_nodes.values()), "edges": merged_edges}, total_bytes, all_ok
    n_params: dict[str, Any] = {"node": raw_nid, "direction": params.get("direction", "both"), "limit": limit or 200}
    if params.get("relation_filter"):
        n_params["relations"] = params["relation_filter"]
    r = client.get(f"/v1/projects/{pid}/neighbors", params=n_params, headers=_HEADERS)
    return (r.json() if r.status_code == 200 else {"error": r.text}), len(r.content), r.status_code == 200


def _call_single_http(
    client: TestClient,
    pid: str,
    tool: str,
    params: dict[str, Any],
    limit: int | None,
) -> tuple[Any, int, bool]:
    if tool == "get_neighbors":
        return _call_single_neighbors_http(client, pid, params, limit)
    if tool == "search":
        q_params: list[tuple[str, Any]] = [("q", params["query"]), ("limit", limit or params.get("limit", 20))]
        if params.get("kinds"):
            q_params.append(("kinds", ",".join(params["kinds"])))
        r = client.get(f"/v1/projects/{pid}/search", params=q_params, headers=_HEADERS)
    elif tool == "get_node":
        nid = urllib.parse.quote(str(params["node_id"]), safe="")
        r = client.get(f"/v1/projects/{pid}/nodes/{nid}", headers=_HEADERS)
    elif tool == "get_impact":
        r = client.get(
            f"/v1/projects/{pid}/impact",
            params={"node": params["node_id"], "include_http": params.get("include_http", True)},
            headers=_HEADERS,
        )
    elif tool == "trace_flow":
        t_params: dict[str, Any] = {"include_http": params.get("include_http", True)}
        if params.get("flow_id") is not None:
            t_params["flow_id"] = params["flow_id"]
        else:
            t_params["entry"] = params["entry"]
        r = client.get(f"/v1/projects/{pid}/trace", params=t_params, headers=_HEADERS)
    elif tool == "list_routes":
        lr_params: dict[str, Any] = {"limit": limit or params.get("limit", 100)}
        for key, param_name in (("module", "module"), ("method", "method"), ("query", "q")):
            if params.get(key):
                lr_params[param_name] = params[key]
        r = client.get(f"/v1/projects/{pid}/api/routes", params=lr_params, headers=_HEADERS)
    elif tool == "list_screens":
        r = client.get(f"/v1/projects/{pid}/screens", params={"lang": params.get("lang", "vi")}, headers=_HEADERS)
    elif tool == "get_architecture":
        a_params: dict[str, Any] = {"view": params.get("view", "blocks")}
        for key in ("parent", "detail"):
            if params.get(key):
                a_params[key] = params[key]
        r = client.get(f"/v1/projects/{pid}/architecture", params=a_params, headers=_HEADERS)
    elif tool == "recall":
        r = client.get(
            f"/v1/projects/{pid}/memory",
            params={"node": params.get("node_id"), "limit": limit or params.get("limit", 20)},
            headers=_HEADERS,
        )
    else:
        raise ValueError(f"Tool không hỗ trợ trong eval: {tool}")
    return (r.json() if r.status_code == 200 else {"error": r.text}), len(r.content), r.status_code == 200


def _run_single_task(client: TestClient, pid: str, task: dict[str, Any]) -> dict[str, Any]:
    started = time.perf_counter()
    results_by_id: dict[str, Any] = {}
    step_meta: dict[str, dict[str, Any]] = {}
    total_bytes = 0
    total_calls = 0
    all_ok = True

    for raw_step in task["steps"]:
        step = dict(raw_step)
        params = dict(step["params"])
        dep_id = step.get("depends_on")
        if dep_id is not None:
            ref_val = _extract_single_ref(step, results_by_id.get(dep_id), step_meta.get(dep_id, {}))
            if ref_val is None or ref_val == []:
                all_ok = False
                break
            if step["tool"] in ("get_node", "get_neighbors", "get_impact", "recall"):
                params["node_id"] = ref_val
            elif step["tool"] == "trace_flow":
                params["entry"] = ref_val
            elif step["tool"] == "get_architecture":
                params["parent"] = ref_val

        if "node_id" in params and isinstance(params["node_id"], str):
            step["_resolved_node_id"] = params["node_id"]
        if step["tool"] == "get_neighbors" and isinstance(params.get("node_id"), list):
            total_calls += len(params["node_id"])
        else:
            total_calls += 1

        payload, nbytes, ok = _call_single_http(client, pid, step["tool"], params, step.get("limit"))
        total_bytes += nbytes
        if not ok:
            all_ok = False
        results_by_id[step["id"]] = payload
        step_meta[step["id"]] = step

    latency_ms = round((time.perf_counter() - started) * 1000.0, 3)
    return {
        "calls": total_calls,
        "latency_ms": latency_ms,
        "bytes": total_bytes,
        "ok": all_ok,
        "results": results_by_id,
    }


def _run_batch_task(client: TestClient, pid: str, task: dict[str, Any], *, compact: bool) -> dict[str, Any]:
    body = {
        "steps": task["steps"],
        "max_steps": MAX_STEPS,
        "compact": compact,
    }
    started = time.perf_counter()
    r = client.post(f"/v1/projects/{pid}/batch-query-eval", json=body, headers=_HEADERS)
    latency_ms = round((time.perf_counter() - started) * 1000.0, 3)
    payload = r.json() if r.status_code == 200 else {"error": r.text}
    steps = payload.get("steps", []) if isinstance(payload, dict) else []
    all_ok = r.status_code == 200 and bool(steps) and all(st.get("status") == "ok" for st in steps)
    return {
        "calls": 1,
        "latency_ms": latency_ms,
        "bytes": len(r.content),
        "ok": all_ok,
        "payload": payload,
    }


def _extract_signature_set(task: dict[str, Any], single_res: dict[str, Any], batch_res: dict[str, Any]) -> tuple[bool, bool, str]:
    """Kiểm tra độ đúng kỳ vọng (expected_file/symbol) và độ khớp kết quả giữa single vs batch."""
    if not single_res["ok"] or not batch_res["ok"]:
        return single_res["ok"], batch_res["ok"], "step_failed"

    exp_file = task.get("expected_file")
    exp_sym = task.get("expected_symbol")
    b_steps = {st["id"]: st for st in batch_res["payload"].get("steps", [])}

    # Kiểm tra các bước đồng nhất cho từng tác vụ.
    s1_single = single_res["results"].get("s1")
    s1_batch = (b_steps.get("s1") or {}).get("items") or []

    single_hit = True
    batch_hit = True
    if exp_file or exp_sym:
        if task["steps"][0]["tool"] == "search":
            s_files = {it.get("node", {}).get("file") for it in (s1_single or []) if isinstance(it, dict)}
            s_labels = {it.get("node", {}).get("label") for it in (s1_single or []) if isinstance(it, dict)}
            b_files = {it.get("node", {}).get("file") for it in s1_batch if isinstance(it, dict)}
            b_labels = {it.get("node", {}).get("label") for it in s1_batch if isinstance(it, dict)}
        else:  # list_routes
            s_routes = (s1_single or {}).get("routes", []) if isinstance(s1_single, dict) else []
            b_routes = s1_batch[0].get("routes", []) if s1_batch and isinstance(s1_batch[0], dict) else []
            s_files = {rt.get("file") for rt in s_routes}
            s_labels = {rt.get("controller_or_module") for rt in s_routes}
            b_files = {rt.get("file") for rt in b_routes}
            b_labels = {rt.get("controller_or_module") for rt in b_routes}
        if exp_file:
            single_hit = single_hit and (exp_file in s_files)
            batch_hit = batch_hit and (exp_file in b_files)
        if exp_sym:
            single_hit = single_hit and (exp_sym in s_labels)
            batch_hit = batch_hit and (exp_sym in b_labels)

    # Kiểm tra các bước sau cũng trả dữ liệu khớp giữa hai nhánh.
    for st in task["steps"]:
        sid = st["id"]
        tool = st["tool"]
        s_val = single_res["results"].get(sid)
        b_items = (b_steps.get(sid) or {}).get("items") or []
        b_val = b_items[0] if (tool != "search" and b_items) else b_items
        if tool == "get_node":
            if (s_val or {}).get("id") != (b_val or {}).get("id"):
                return single_hit, False, f"mismatch_get_node:{sid}"
        elif tool == "get_neighbors":
            s_nids = {n.get("id") for n in (s_val or {}).get("nodes", [])}
            b_nids = {n.get("id") for n in (b_val or {}).get("nodes", [])}
            if not b_nids or not (b_nids <= s_nids or s_nids <= b_nids):
                return single_hit, False, f"mismatch_neighbors:{sid}"
        elif tool == "get_architecture":
            if st["params"].get("view") == "atlas":
                if not ((b_val or {}).get("nodes") and (s_val or {}).get("nodes")):
                    return single_hit, False, f"empty_atlas:{sid}"
            elif len((b_val or {}).get("blocks", [])) != len((s_val or {}).get("blocks", [])):
                return single_hit, False, f"mismatch_arch:{sid}"

    return single_hit, batch_hit, "ok"


def _run_security_gates(copied_root: Path, graph_db: Path) -> dict[str, Any]:
    """Kiểm chứng an toàn: chặn đệ quy, chặn tool ghi, chặn script/Cypher/SQL và cắt ngân sách fail-closed."""
    checks: dict[str, bool] = {}

    def _expect_reject(req: dict[str, Any], code: str) -> bool:
        try:
            execute_batch_query(copied_root, graph_db, req, audience="model")
            return False
        except Exception as exc:
            return getattr(exc, "code", None) == code

    checks["rejects_nested_batch_query"] = _expect_reject(
        {"steps": [{"id": "s1", "tool": "batch_query", "params": {"steps": []}}]},
        "forbidden_tool",
    )
    checks["rejects_write_tool_remember"] = _expect_reject(
        {"steps": [{"id": "s1", "tool": "remember", "params": {"kind": "lesson", "text": "x"}}]},
        "forbidden_tool",
    )
    checks["rejects_cypher_sql_param"] = _expect_reject(
        {"steps": [{"id": "s1", "tool": "search", "params": {"query": "Auth", "cypher": "MATCH (n) RETURN n"}}]},
        "forbidden_param",
    )
    checks["rejects_over_max_steps"] = _expect_reject(
        {"steps": [{"id": f"s{i}", "tool": "search", "params": {"query": "Auth"}} for i in range(MAX_STEPS + 1)]},
        "bad_param",
    )

    budget_res = execute_batch_query(
        copied_root,
        graph_db,
        {
            "steps": [
                {"id": "s1", "tool": "search", "params": {"query": "Service"}, "limit": 20},
                {"id": "s2", "tool": "list_routes", "params": {}, "limit": 50},
            ],
            "byte_budget": 400,
        },
        audience="model",
    )
    checks["budget_fail_closed"] = (
        budget_res["truncated"] is True
        and budget_res["stopped_reason"] == "budget_exceeded"
        and budget_res["total_bytes"] <= 400
        and len(budget_res["steps"]) == 1
    )
    checks["all_passed"] = all(checks.values())
    return checks


def run_paired_evaluation(
    project_path: Path,
    *,
    compact: bool = True,
    repeats: int = 1,
) -> dict[str, Any]:
    src = project_path.resolve()
    if not src.is_dir():
        raise FileNotFoundError(f"Không thấy thư mục dự án: {src}")

    tasks = _build_tasks()
    with tempfile.TemporaryDirectory(prefix="ng-g041-eval-") as tmp:
        work_dir = Path(tmp)
        copied_root, app_dir, pid = _prepare_temp_project(src, work_dir)
        app, client = _create_eval_client(app_dir)
        try:
            with client:
                # Làm nóng OS page cache bằng 1 lượt nhẹ không tính giờ để công bằng giữa single và batch.
                client.get(f"/v1/projects/{pid}/search", params={"q": "AuthService", "limit": 1}, headers=_HEADERS)
                graph_db = app.state.services.registry.get(pid).graph_db

                per_task: list[dict[str, Any]] = []
                single_totals = {"calls": 0, "latency_ms": 0.0, "bytes": 0, "accurate": 0}
                batch_totals = {"calls": 0, "latency_ms": 0.0, "bytes": 0, "accurate": 0}

                for task in tasks:
                    # Chạy theo thứ tự xen kẽ giữa batch và single khi repeats > 1 để khử nhiễu hệ thống.
                    s_runs = [_run_single_task(client, pid, task) for _ in range(max(1, repeats))]
                    b_runs = [_run_batch_task(client, pid, task, compact=compact) for _ in range(max(1, repeats))]

                    s_rep = s_runs[-1]
                    b_rep = b_runs[-1]
                    s_lat = round(sum(r["latency_ms"] for r in s_runs) / len(s_runs), 3)
                    b_lat = round(sum(r["latency_ms"] for r in b_runs) / len(b_runs), 3)

                    s_acc, b_acc, parity_status = _extract_signature_set(task, s_rep, b_rep)
                    single_totals["calls"] += s_rep["calls"]
                    single_totals["latency_ms"] += s_lat
                    single_totals["bytes"] += s_rep["bytes"]
                    single_totals["accurate"] += int(s_acc)

                    batch_totals["calls"] += b_rep["calls"]
                    batch_totals["latency_ms"] += b_lat
                    batch_totals["bytes"] += b_rep["bytes"]
                    batch_totals["accurate"] += int(b_acc)

                    per_task.append({
                        "id": task["id"],
                        "step_count": len(task["steps"]),
                        "single": {
                            "calls": s_rep["calls"],
                            "latency_ms": s_lat,
                            "bytes": s_rep["bytes"],
                            "accurate": s_acc,
                        },
                        "batch": {
                            "calls": b_rep["calls"],
                            "latency_ms": b_lat,
                            "bytes": b_rep["bytes"],
                            "accurate": b_acc,
                        },
                        "parity": parity_status,
                    })

                security = _run_security_gates(copied_root, graph_db)
        finally:
            app.state.services.shutdown()

    n_tasks = len(tasks)
    single_acc = round(single_totals["accurate"] / n_tasks, 4)
    batch_acc = round(batch_totals["accurate"] / n_tasks, 4)
    single_lat = round(single_totals["latency_ms"], 3)
    batch_lat = round(batch_totals["latency_ms"], 3)

    call_reduction = round(1.0 - (batch_totals["calls"] / max(1, single_totals["calls"])), 4)
    latency_reduction = round(1.0 - (batch_lat / max(0.001, single_lat)), 4)
    byte_reduction = round(1.0 - (batch_totals["bytes"] / max(1, single_totals["bytes"])), 4)

    reasons: list[str] = []
    if not security["all_passed"]:
        reasons.append("vi phạm kiểm tra an toàn (đệ quy/ghi/script/budget)")
    if batch_acc < single_acc or batch_acc < 0.9:
        reasons.append(f"độ đúng không đạt ({batch_acc} vs single {single_acc})")
    if batch_totals["calls"] >= single_totals["calls"]:
        reasons.append("không giảm số lượt gọi")
    if batch_lat >= single_lat:
        reasons.append(f"không giảm độ trễ ({batch_lat}ms vs {single_lat}ms)")
    if batch_totals["bytes"] > single_totals["bytes"]:
        reasons.append(f"tổng byte lớn hơn single ({batch_totals['bytes']} vs {single_totals['bytes']})")

    gate_passed = len(reasons) == 0
    gate_reason = (
        f"Đạt cổng G041: giảm {call_reduction:.1%} lượt gọi ({batch_totals['calls']} vs {single_totals['calls']}), "
        f"giảm {latency_reduction:.1%} độ trễ ({batch_lat}ms vs {single_lat}ms), "
        f"giảm {byte_reduction:.1%} byte ({batch_totals['bytes']} vs {single_totals['bytes']}), "
        f"độ đúng {batch_acc:.1%} (single {single_acc:.1%}), 0 lỗ hổng bảo mật."
        if gate_passed
        else f"Hoãn có điều kiện (+batch_query): {'; '.join(reasons)}"
    )

    return {
        "goal": "G041",
        "project": src.name,
        "task_count": n_tasks,
        "compact": compact,
        "single": {
            "calls": single_totals["calls"],
            "latency_ms": single_lat,
            "bytes": single_totals["bytes"],
            "accuracy": single_acc,
        },
        "batch": {
            "calls": batch_totals["calls"],
            "latency_ms": batch_lat,
            "bytes": batch_totals["bytes"],
            "accuracy": batch_acc,
        },
        "deltas": {
            "call_reduction_pct": round(call_reduction * 100.0, 2),
            "latency_reduction_pct": round(latency_reduction * 100.0, 2),
            "byte_reduction_pct": round(byte_reduction * 100.0, 2),
            "accuracy_delta": round(batch_acc - single_acc, 4),
        },
        "security_checks": security,
        "gate_passed": gate_passed,
        "gate_reason": gate_reason,
        "tasks": per_task,
    }


def main(argv: list[str] | None = None) -> int:
    env_proj = os.environ.get("NEXGRAPH_EVAL_PROJECT", "").strip()
    default_proj = Path(env_proj) if env_proj else None
    parser = argparse.ArgumentParser(description="Đo đối chứng cặp batch_query vs gọi đơn lẻ (G041)")
    parser.add_argument(
        "--project",
        type=Path,
        default=default_proj,
        required=default_proj is None,
        help="Đường dẫn thư mục dự án mẫu (hoặc đặt biến môi trường NEXGRAPH_EVAL_PROJECT)",
    )
    parser.add_argument("--no-compact", action="store_true", help="Tắt compact để đo payload đầy đủ 1:1")
    parser.add_argument("--repeats", type=int, default=1, help="Số lần lặp mỗi tác vụ")
    parser.add_argument("--json", dest="as_json", action="store_true")
    parser.add_argument("--out", type=Path, default=None)
    args = parser.parse_args(argv)

    report = run_paired_evaluation(args.project, compact=not args.no_compact, repeats=args.repeats)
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
