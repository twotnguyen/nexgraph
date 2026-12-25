"""Kiểm thử G028 (F01, F02, F03): taint nội hàm/liên hàm, CFG/dominators/slice và what-if."""
from __future__ import annotations

import hashlib

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.analysis.query.model_view import MODEL_AUDIENCE_HEADER
from nexgraph_engine.analysis.taint import (
    parse_file_functions,
    simulate_taint,
    slice_taint,
    trace_taint,
)
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import file_node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.interfaces.api.errors import error_response
from nexgraph_engine.interfaces.api.routes_taint import router as taint_router
from nexgraph_engine.interfaces.api.services import Services
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import FileRec, Node

PROJECT_ID = "00000000-0000-0000-0000-000000000028"


def _setup_project(tmp_path, files: dict[str, str]):
    root = tmp_path / "proj"
    root.mkdir(parents=True, exist_ok=True)
    for rel, text in files.items():
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")

    conn = open_graph_db(tmp_path / "graph.db")
    store = GraphStore(conn)
    store.init_project("g028-demo", False, project_id=PROJECT_ID)
    run = store.begin_run(files_total=len(files))
    for i, rel in enumerate(files):
        lang = "python" if rel.endswith(".py") else "typescript"
        store.add_file(run, FileRec(rel, lang, len(files[rel]), 1, f"{i + 1:064x}"))
    store.add_nodes([
        Node(file_node_id(rel), NodeKind.FILE, rel.rsplit("/", 1)[-1], rel, file=rel)
        for rel in files
    ])
    store.set_run_state(run, "hoan_tat", files_done=len(files), files_total=len(files))
    store.commit()
    return conn, store, root


# -------------------------------------------------------------------------------------------------
# Bước 01 & 02 (F01): Đi thẳng, nhánh, gán hằng vô điều kiện, shadowing scope và self.attr
# -------------------------------------------------------------------------------------------------


def test_straight_line_taint_flow_ts_and_python(tmp_path):
    ts_code = (
        "function handle() {\n"
        "  const x = input();\n"
        "  let y = x;\n"
        "  display(y);\n"
        "}\n"
    )
    py_code = (
        "def handle_py():\n"
        "    x = input()\n"
        "    y = x\n"
        "    display(y)\n"
    )
    conn, store, root = _setup_project(tmp_path, {"flow.ts": ts_code, "flow.py": py_code})
    try:
        res_ts = trace_taint(store, root, sources=["input"], sinks=["display"], files=["flow.ts"])
        assert res_ts["verdict"] == "FOUND"
        assert res_ts["simulated"] is False
        assert len(res_ts["paths"]) == 1
        path = res_ts["paths"][0]
        assert path["reaches_sink"] is True
        assert (path["source_line"], path["sink_line"]) == (2, 4)
        kinds = [s["kind"] for s in path["steps"]]
        assert kinds[0] == "source" and kinds[-1] == "sink"
        assert [s["binding_name"] for s in path["steps"]] == ["input", "x", "y", "y"]
        assert "display" in (path["steps"][-1]["reason"] or "")
        assert sorted({s["line"] for s in path["steps"]}) == [2, 3, 4]

        res_py = trace_taint(store, root, sources=["input"], sinks=["display"], files=["flow.py"])
        assert res_py["verdict"] == "FOUND"
        assert res_py["paths"][0]["source_line"] == 2
        assert res_py["paths"][0]["sink_line"] == 4
    finally:
        conn.close()


def test_sanitizer_on_one_branch_and_constant_overwrite_and_shadowing(tmp_path):
    one_branch = (
        "function f(ok: boolean) {\n"
        "  const x = input();\n"
        "  let y = x;\n"
        "  if (ok) y = clean(y);\n"
        "  display(y);\n"
        "}\n"
    )
    both_sanitized = (
        "function f(ok: boolean) {\n"
        "  const x = input();\n"
        "  let y = x;\n"
        "  if (ok) { y = clean(y); } else { y = clean(y); }\n"
        "  display(y);\n"
        "}\n"
    )
    const_overwrite = (
        "function f() {\n"
        "  const x = input();\n"
        "  let y = x;\n"
        "  y = 'safe_const';\n"
        "  display(y);\n"
        "}\n"
    )
    block_shadow = (
        "function f(ok: boolean) {\n"
        "  const x = input();\n"
        "  let y = x;\n"
        "  if (ok) {\n"
        "    let y = 'inner_safe';\n"
        "    y = clean(y);\n"
        "  }\n"
        "  display(y);\n"
        "}\n"
    )
    conn, store, root = _setup_project(
        tmp_path,
        {
            "one.ts": one_branch,
            "both.ts": both_sanitized,
            "const.ts": const_overwrite,
            "shadow.ts": block_shadow,
        },
    )
    try:
        r_one = trace_taint(store, root, sources=["input"], sinks=["display"], sanitizers=["clean"], files=["one.ts"])
        assert r_one["verdict"] == "FOUND"
        assert len(r_one["paths"]) == 1
        assert r_one["paths"][0]["reaches_sink"] is True
        assert "!(ok)" in (r_one["paths"][0]["branch_reason"] or "")

        r_both = trace_taint(store, root, sources=["input"], sinks=["display"], sanitizers=["clean"], files=["both.ts"])
        assert r_both["verdict"] == "NO_FLOW"
        assert r_both["paths"] == []
        assert r_both["gaps"] == []

        r_const = trace_taint(store, root, sources=["input"], sinks=["display"], sanitizers=["clean"], files=["const.ts"])
        assert r_const["verdict"] == "NO_FLOW"
        assert r_const["paths"] == []

        # Inner `let y = ...` trong block `if` không được che hoặc ghi đè `y` ngoài.
        r_shadow = trace_taint(store, root, sources=["input"], sinks=["display"], sanitizers=["clean"], files=["shadow.ts"])
        assert r_shadow["verdict"] == "FOUND"
    finally:
        conn.close()


def test_python_self_attr_and_local_shadowing(tmp_path):
    code = (
        "class Handler:\n"
        "    def run(self):\n"
        "        self.attr = input()\n"
        "        attr = 'local_safe'\n"
        "        display(attr)\n"
        "        display(self.attr)\n"
    )
    conn, store, root = _setup_project(tmp_path, {"handler.py": code})
    try:
        res = trace_taint(store, root, sources=["input"], sinks=["display"])
        assert res["verdict"] == "FOUND"
        # Chỉ dòng 6 (`display(self.attr)`) bẩn; dòng 5 (`display(attr)`) đọc biến cục bộ sạch.
        assert [p["sink_line"] for p in res["paths"]] == [6]
    finally:
        conn.close()


# -------------------------------------------------------------------------------------------------
# Bước 03 (F02): CFG, Dominator, Post-Dominator, Slice hai chiều & Scope isolation
# -------------------------------------------------------------------------------------------------


def test_cfg_dominator_post_dominator_diamond_and_early_return():
    diamond_ts = (
        "function diamond(ok: boolean) {\n"
        "  const x = input();\n"
        "  let y = x;\n"
        "  if (ok) {\n"
        "    y = clean(y);\n"
        "  } else {\n"
        "    y = wrap(y);\n"
        "  }\n"
        "  display(y);\n"
        "}\n"
    )
    units, err = parse_file_functions("diamond.ts", diamond_ts)
    assert err is None and len(units) == 1
    u = units[0]
    branch_blk = next(b for b in u.blocks.values() if b.kind == "branch")
    then_blk = next(b for b in u.blocks.values() if b.label == "then")
    else_blk = next(b for b in u.blocks.values() if b.label == "else")
    merge_blk = next(b for b in u.blocks.values() if b.label == "merge")

    # Đầu nhánh chi phối cả hai nhánh và điểm nhập; điểm nhập hậu chi phối đầu nhánh và hai nhánh.
    assert u.idom[then_blk.id] == branch_blk.id
    assert u.idom[else_blk.id] == branch_blk.id
    assert u.idom[merge_blk.id] == branch_blk.id
    assert u.ipdom[then_blk.id] == merge_blk.id
    assert u.ipdom[else_blk.id] == merge_blk.id
    assert u.ipdom[branch_blk.id] == merge_blk.id

    early_ts = (
        "function guard(bad: boolean) {\n"
        "  if (bad) return;\n"
        "  display(1);\n"
        "}\n"
    )
    e_units, _ = parse_file_functions("early.ts", early_ts)
    eu = e_units[0]
    e_branch = next(b for b in eu.blocks.values() if b.kind == "branch")
    e_merge = next(b for b in eu.blocks.values() if b.label == "merge")
    # Khi một nhánh `return`, `merge` không hậu chi phối `branch` (`ipdom[branch] == exit`).
    assert eu.ipdom[e_branch.id] == eu.exit_id
    assert eu.ipdom[e_branch.id] != e_merge.id


def test_two_way_slice_and_scope_isolation_and_partial_cfg(tmp_path):
    ts_code = (
        "function flow(ok: boolean) {\n"
        "  const x = input();\n"
        "  let y = x;\n"
        "  if (ok) y = clean(y);\n"
        "  const unrelated = 42;\n"
        "  display(y);\n"
        "}\n"
    )
    scoped_code = (
        "function scoped(ok: boolean) {\n"
        "  let y = input();\n"
        "  if (ok) {\n"
        "    let y = 'inner';\n"
        "    log(y);\n"
        "  }\n"
        "  display(y);\n"
        "}\n"
    )
    broken_code = "function broken() {\n  const x = ;\n  display(x);\n}\n"

    conn, store, root = _setup_project(
        tmp_path,
        {
            "slice.ts": ts_code,
            "scoped.ts": scoped_code,
            "broken.ts": broken_code,
            "notes.txt": "plain text\n",
        },
    )
    try:
        # Backward slice từ dòng 6 (`display(y)`): kéo theo khai báo x, y, điều kiện `if (ok)`, bỏ dòng 5 `unrelated`.
        bwd = slice_taint(store, root, file="slice.ts", line=6, col=10, direction="backward")
        assert 2 in bwd["included_lines"]
        assert 3 in bwd["included_lines"]
        assert 4 in bwd["included_lines"]
        assert 6 in bwd["included_lines"]
        assert 5 in bwd["excluded_lines"]
        assert any(c["line"] == 4 and "ok" in c["condition"] for c in bwd["control_conditions"])
        assert any(n["dominator_id"] is not None for n in bwd["cfg_nodes"])

        # Forward slice từ dòng 2 (`const x = input()`)
        fwd = slice_taint(store, root, file="slice.ts", line=2, col=8, direction="forward")
        assert 2 in fwd["included_lines"] and 3 in fwd["included_lines"]
        assert 5 in fwd["excluded_lines"]

        # Both slice
        both = slice_taint(store, root, file="slice.ts", line=3, direction="both")
        assert {2, 3, 4, 6}.issubset(set(both["included_lines"]))

        # Hai biến cùng tên khác scope không trộn: slice ở `display(y)` dòng 7 không kéo dòng 4-5 inner `let y`.
        s_outer = slice_taint(store, root, file="scoped.ts", line=7, col=10, direction="backward")
        assert 2 in s_outer["included_lines"]
        assert 4 not in s_outer["included_lines"]
        assert 5 not in s_outer["included_lines"]

        # Mã có lỗi cú pháp vẫn trả kết quả partial_cfg=True, không sập.
        s_broken = slice_taint(store, root, file="broken.ts", line=3, direction="backward")
        assert s_broken["partial_cfg"] is True
        assert s_broken["missing_reason"] == "ast_parse_error"

        # Ngôn ngữ chưa hỗ trợ CFG -> partial_cfg=True + missing_reason='unsupported_language'
        s_txt = slice_taint(store, root, file="notes.txt", line=1, direction="both")
        assert s_txt["partial_cfg"] is True
        assert s_txt["missing_reason"] == "unsupported_language"
    finally:
        conn.close()


# -------------------------------------------------------------------------------------------------
# Bước 04 (F01): Liên hàm, phân biệt trường `exclusions`, vòng lặp & 3 fixture chuẩn
# -------------------------------------------------------------------------------------------------


def test_field_exclusions_preserved_and_interprocedural_summaries(tmp_path):
    field_clean_a_code = (
        "function testCleanA() {\n"
        "  const obj = input();\n"
        "  obj.a = clean(obj.a);\n"
        "  sink(obj.a);\n"
        "}\n"
    )
    field_dirty_b_code = (
        "function testDirtyB() {\n"
        "  const obj = input();\n"
        "  obj.a = clean(obj.a);\n"
        "  sink(obj.b);\n"
        "}\n"
    )
    inter_alias_code = (
        "function identity(o) {\n"
        "  return o;\n"
        "}\n"
        "function run() {\n"
        "  const obj = input();\n"
        "  obj.a = clean(obj.a);\n"
        "  const alias = identity(obj);\n"
        "  sink(alias.a);\n"
        "  sink(alias.b);\n"
        "}\n"
    )
    cross_file_a = (
        "import { forward } from './helper';\n"
        "function main() {\n"
        "  const x = input();\n"
        "  const y = forward(x);\n"
        "  display(y);\n"
        "}\n"
    )
    cross_file_b = "export function forward(p: string) {\n  return p;\n}\n"
    reverse_field_order_code = (
        "function testReverseFieldOrder() {\n"
        "  const obj = {};\n"
        "  obj.a = clean(obj.a);\n"
        "  obj.b = input();\n"
        "  sink(obj.a);\n"
        "  sink(obj.b);\n"
        "}\n"
    )

    conn, store, root = _setup_project(
        tmp_path,
        {
            "clean_a.ts": field_clean_a_code,
            "dirty_b.ts": field_dirty_b_code,
            "alias.ts": inter_alias_code,
            "main.ts": cross_file_a,
            "helper.ts": cross_file_b,
            "rev.ts": reverse_field_order_code,
        },
    )
    try:
        # `obj.a = clean(obj.a); sink(obj.a)` -> an toàn trong phạm vi (`NO_FLOW`)
        r_a = trace_taint(store, root, sources=["input"], sinks=["sink"], sanitizers=["clean"], files=["clean_a.ts"])
        assert r_a["verdict"] == "NO_FLOW"
        assert r_a["paths"] == []

        # `obj.a = clean(obj.a); sink(obj.b)` -> `obj.b` vẫn bẩn (`FOUND`), bảo toàn exclusion `obj.a`!
        r_b = trace_taint(store, root, sources=["input"], sinks=["sink"], sanitizers=["clean"], files=["dirty_b.ts"])
        assert r_b["verdict"] == "FOUND"
        assert len(r_b["paths"]) == 1
        assert "obj.a" in r_b["paths"][0]["exclusions_preserved"]

        # `obj.a = clean(obj.a); obj.b = input(); sink(obj.a); sink(obj.b)` -> chỉ dòng 6 (obj.b) bẩn!
        r_rev = trace_taint(store, root, sources=["input"], sinks=["sink"], sanitizers=["clean"], files=["rev.ts"])
        assert r_rev["verdict"] == "FOUND"
        assert [p["sink_line"] for p in r_rev["paths"]] == [6]
        assert "obj.a" in r_rev["paths"][0]["exclusions_preserved"]

        # Qua hàm `identity(obj)` vẫn bảo toàn exclusion `a` trên `alias`, chỉ dòng 9 (`alias.b`) tới sink!
        r_alias = trace_taint(store, root, sources=["input"], sinks=["sink"], sanitizers=["clean"], files=["alias.ts"])
        assert r_alias["verdict"] == "FOUND"
        assert [p["sink_line"] for p in r_alias["paths"]] == [9]
        assert any("a" in ex for ex in r_alias["paths"][0]["exclusions_preserved"])

        # Liên hàm xuyên tệp `main.ts -> helper.ts::forward -> display`
        r_cross = trace_taint(
            store, root, sources=["input"], sinks=["display"], files=["main.ts", "helper.ts"],
        )
        assert r_cross["verdict"] == "FOUND"
        assert any(s["kind"] == "param_pass" and s["file"] == "main.ts" for s in r_cross["paths"][0]["steps"])
        assert any(s["file"] == "helper.ts" for s in r_cross["paths"][0]["steps"])
    finally:
        conn.close()


def test_three_fixtures_and_loops_and_recursion_budget(tmp_path):
    direct_code = "function d() { const x = input(); const y = x; display(y); }\n"
    const_code = "function c() { const x = input(); let y = x; y = 'ok'; display(y); }\n"
    unknown_code = "function u() { const x = input(); const y = externalTransform(x); display(y); }\n"
    loop_code = (
        "function loopFlow(n: number) {\n"
        "  let x = input();\n"
        "  while (n > 0) {\n"
        "    x = step(x);\n"
        "    n = n - 1;\n"
        "  }\n"
        "  display(x);\n"
        "}\n"
        "function step(v: string) { return v; }\n"
    )
    rec_code = (
        "function rec(v: string) {\n"
        "  return rec(v);\n"
        "}\n"
        "function start() {\n"
        "  const x = input();\n"
        "  display(rec(x));\n"
        "}\n"
    )
    conn, store, root = _setup_project(
        tmp_path,
        {
            "direct.ts": direct_code,
            "const.ts": const_code,
            "unknown.ts": unknown_code,
            "loop.ts": loop_code,
            "rec.ts": rec_code,
        },
    )
    try:
        r_d = trace_taint(store, root, sources=["input"], sinks=["display"], files=["direct.ts"])
        r_c = trace_taint(store, root, sources=["input"], sinks=["display"], files=["const.ts"])
        r_u = trace_taint(store, root, sources=["input"], sinks=["display"], files=["unknown.ts"])

        # Ba fixture: truyền thẳng -> FOUND, gán hằng -> NO_FLOW, hàm lạ -> UNKNOWN + gaps
        assert r_d["verdict"] == "FOUND"
        assert r_c["verdict"] == "NO_FLOW" and r_c["gaps"] == []
        assert r_u["verdict"] == "UNKNOWN"
        assert any(g["kind"] == "out_of_model_call" and g["symbol"] == "externalTransform" for g in r_u["gaps"])

        # Vòng lặp hội tụ bình thường và giữ đường tới sink
        r_loop = trace_taint(store, root, sources=["input"], sinks=["display"], files=["loop.ts"])
        assert r_loop["verdict"] == "FOUND"

        # Đệ quy dừng sạch sẽ theo ngân sách, ghi gap `budget_exhausted`
        r_rec = trace_taint(store, root, sources=["input"], sinks=["display"], files=["rec.ts"], max_depth=2)
        assert r_rec["budget"]["exhausted"] is True
        assert any(g["kind"] == "budget_exhausted" for g in r_rec["gaps"])
    finally:
        conn.close()


# -------------------------------------------------------------------------------------------------
# Bước 05 (F03): What-if Sanitizer Simulation, kiểm chữ ký & bất biến dữ liệu gốc
# -------------------------------------------------------------------------------------------------


def test_what_if_simulation_signature_check_and_disable_preserves_ids(tmp_path):
    code = (
        "function extraClean(v: string) {\n"
        "  return v;\n"
        "}\n"
        "function handle(ok: boolean) {\n"
        "  const x = input();\n"
        "  let y: string = x;\n"
        "  if (ok) {\n"
        "    y = clean(y);\n"
        "  } else {\n"
        "    y = extraClean(y);\n"
        "  }\n"
        "  display(y);\n"
        "}\n"
    )
    conn, store, root = _setup_project(tmp_path, {"app.ts": code})
    db_path = tmp_path / "graph.db"
    src_path = root / "app.ts"
    db_sha_before = hashlib.sha256(db_path.read_bytes()).hexdigest()
    src_sha_before = hashlib.sha256(src_path.read_bytes()).hexdigest()

    try:
        base = trace_taint(store, root, sources=["input"], sinks=["display"], sanitizers=["clean"])
        assert base["verdict"] == "FOUND"
        assert len(base["paths"]) == 1
        base_id = base["paths"][0]["id"]

        # 1. Tắt rule what-if -> trả nguyên kết quả và đúng ID gốc
        off_sim = simulate_taint(
            store,
            root,
            sources=["input"],
            sinks=["display"],
            sanitizers=["clean"],
            rules=[{"id": "r1", "function_name": "extraClean", "signature": "(string)", "enabled": False}],
        )
        assert off_sim["simulated"] is True
        assert off_sim["baseline_verdict"] == "FOUND"
        assert off_sim["simulated_verdict"] == "FOUND"
        assert off_sim["applied_rules"] == []
        assert off_sim["baseline_path_ids"] == [base_id]
        assert [p["id"] for p in off_sim["remaining_paths"]] == [base_id]
        assert off_sim["eliminated_path_ids"] == []

        # 2. Bật rule sai chữ ký (sai arity hoặc sai kiểu `number` cho `y: string`) -> không áp dụng!
        wrong_arity = simulate_taint(
            store,
            root,
            sources=["input"],
            sinks=["display"],
            sanitizers=["clean"],
            rules=[{"id": "r_arity", "function_name": "extraClean", "signature": "(a: string, b: string)", "enabled": True}],
        )
        assert wrong_arity["applied_rules"] == []
        assert wrong_arity["simulated_verdict"] == "FOUND"
        assert wrong_arity["eliminated_path_ids"] == []

        wrong_type = simulate_taint(
            store,
            root,
            sources=["input"],
            sinks=["display"],
            sanitizers=["clean"],
            rules=[{"id": "r_type", "function_name": "extraClean", "signature": "(val: number)", "enabled": True}],
        )
        assert wrong_type["applied_rules"] == []
        assert wrong_type["simulated_verdict"] == "FOUND"

        # 3. Bật rule đúng chữ ký `(val: string)` -> loại sạch đường còn lại trên nhánh else!
        valid_sim = simulate_taint(
            store,
            root,
            sources=["input"],
            sinks=["display"],
            sanitizers=["clean"],
            rules=[{"id": "r_ok", "function_name": "extraClean", "signature": "(val: string) -> string", "enabled": True}],
        )
        assert valid_sim["baseline_verdict"] == "FOUND"
        assert valid_sim["simulated_verdict"] == "NO_FLOW"
        assert [r["id"] for r in valid_sim["applied_rules"]] == ["r_ok"]
        assert valid_sim["eliminated_path_ids"] == [base_id]
        assert valid_sim["remaining_paths"] == []

        # 4. Đảm bảo tuyệt đối không sửa graph.db hay tệp nguồn
        assert hashlib.sha256(db_path.read_bytes()).hexdigest() == db_sha_before
        assert hashlib.sha256(src_path.read_bytes()).hexdigest() == src_sha_before
    finally:
        conn.close()


# -------------------------------------------------------------------------------------------------
# Bảo mật SourcePolicy & API Router (`routes_taint.py`)
# -------------------------------------------------------------------------------------------------


def test_source_policy_and_routes_taint_api(tmp_path):
    root = tmp_path / "api_proj"
    root.mkdir()
    (root / "app.ts").write_text(
        "function run(ok: boolean) {\n"
        "  const x = input();\n"
        "  let y = x;\n"
        "  if (ok) y = clean(y);\n"
        "  display(y);\n"
        "}\n",
        encoding="utf-8",
    )
    (root / ".env").write_text("const s = input(); display(s);\n", encoding="utf-8")

    app = FastAPI()
    services = Services(tmp_path / "appdata")
    app.state.services = services

    @app.exception_handler(ApiError)
    def _handle_api_error(_request, exc: ApiError):
        return error_response(exc.status, exc.code, exc.message)

    app.include_router(taint_router)
    client = TestClient(app)

    try:
        info = services.registry.open_project(root)
        conn = open_graph_db(info.graph_db)
        store = GraphStore(conn)
        store.init_project("taint-api", False, project_id=info.project_id)
        run = store.begin_run(files_total=2)
        store.add_file(run, FileRec("app.ts", "typescript", 90, 1, "a" * 64))
        store.add_file(run, FileRec(".env", "typescript", 30, 1, "b" * 64))
        store.add_nodes([
            Node(file_node_id("app.ts"), NodeKind.FILE, "app.ts", "app.ts", file="app.ts"),
            Node(file_node_id(".env"), NodeKind.FILE, ".env", ".env", file=".env"),
        ])
        store.set_run_state(run, "hoan_tat", files_done=2, files_total=2)
        store.commit()
        conn.close()

        # 1. /taint/trace
        r_trace = client.post(
            f"/v1/projects/{info.project_id}/taint/trace",
            headers={MODEL_AUDIENCE_HEADER: "model"},
            json={"sources": ["input"], "sinks": ["display"], "sanitizers": ["clean"]},
        )
        assert r_trace.status_code == 200, r_trace.text
        b_trace = r_trace.json()
        assert b_trace["verdict"] == "FOUND"
        assert all(s["file"] != ".env" for p in b_trace["paths"] for s in p["steps"])

        # Truy cập thẳng .env với audience=model phải trả 403 protected_source
        r_blocked = client.post(
            f"/v1/projects/{info.project_id}/taint/slice",
            headers={MODEL_AUDIENCE_HEADER: "model"},
            json={"file": ".env", "line": 1, "direction": "both"},
        )
        assert r_blocked.status_code == 403
        assert r_blocked.json()["error"]["code"] == "protected_source"

        # Path traversal phải trả 400 bad_param
        r_trav = client.post(
            f"/v1/projects/{info.project_id}/taint/slice",
            json={"file": "../secret.ts", "line": 1, "direction": "both"},
        )
        assert r_trav.status_code == 400

        # 2. /taint/slice (POST & GET)
        r_slice = client.post(
            f"/v1/projects/{info.project_id}/taint/slice",
            json={"file": "app.ts", "line": 5, "col": 10, "direction": "backward"},
        )
        assert r_slice.status_code == 200, r_slice.text
        assert {2, 3, 4, 5}.issubset(set(r_slice.json()["included_lines"]))

        r_slice_get = client.get(
            f"/v1/projects/{info.project_id}/taint/slice",
            params={"file": "app.ts", "line": 2, "direction": "forward"},
        )
        assert r_slice_get.status_code == 200, r_slice_get.text
        assert 5 in r_slice_get.json()["included_lines"]

        # 3. /taint/simulate
        r_sim = client.post(
            f"/v1/projects/{info.project_id}/taint/simulate",
            headers={MODEL_AUDIENCE_HEADER: "model"},
            json={
                "sources": ["input"],
                "sinks": ["display"],
                "sanitizers": ["clean"],
                "rules": [{"id": "w1", "function_name": "clean", "enabled": True}],
            },
        )
        assert r_sim.status_code == 200, r_sim.text
        assert r_sim.json()["simulated"] is True
        assert r_sim.json()["baseline_verdict"] == "FOUND"

        # Kiểm tra trực tiếp SourcePolicy chặn đọc file loại trừ
        with pytest.raises(PermissionError):
            slice_taint(None, root, file=".env", line=1, source_policy=SourcePolicy(root))
    finally:
        services.shutdown()
