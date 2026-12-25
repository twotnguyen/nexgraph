"""Wave 3 W3.4 + G003 tests: Ordered Execution Flow (`call_order`, `control_label`, `call_sites`, UTF-16 `col`, SHA-256 revision anchor)."""
from __future__ import annotations

import hashlib
import os
import subprocess
import threading
from pathlib import Path

from nexgraph_engine.analysis.flows.build import rebuild_flows
from nexgraph_engine.analysis.flows.query import flow_json, trace_from_json
from nexgraph_engine.analysis.routes.catalog import list_routes
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.indexing.index.call_order import (
    sites_in_span,
    utf8_byte_col_to_utf16_col,
    utf8_offset_to_line_col,
)
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node


def test_flow_steps_expose_call_order_control_label_and_repeat_count(tmp_path):
    conn = open_graph_db(tmp_path / "graph.db")
    store = GraphStore(conn)
    store.init_project("flow_ord", False)
    run_id = store.begin_run(files_total=1)
    store.add_file(run_id, FileRec("svc.py", "python", 200, 1, "a" * 64))

    entry = node_id("svc.py", "main", NodeKind.FUNCTION)
    step_a = node_id("svc.py", "fetch_data", NodeKind.FUNCTION)
    step_b = node_id("svc.py", "retry_save", NodeKind.FUNCTION)
    store.add_nodes([
        Node(file_node_id("svc.py"), NodeKind.FILE, "svc.py", "svc.py", file="svc.py"),
        Node(entry, NodeKind.FUNCTION, "main", "main", file="svc.py", line_start=1, line_end=20),
        Node(step_a, NodeKind.FUNCTION, "fetch_data", "fetch_data", file="svc.py", line_start=21, line_end=25),
        Node(step_b, NodeKind.FUNCTION, "retry_save", "retry_save", file="svc.py", line_start=26, line_end=30),
    ])
    store.insert_edges([
        # step_b has call_order=0 (first in AST), step_a has call_order=1 (await), step_b called twice (repeat_count=2)
        Edge(entry, step_b, EdgeType.CALLS, line=5, call_order=0, control_label="await_loop"),
        Edge(entry, step_a, EdgeType.CALLS, line=8, call_order=1, control_label="await"),
        Edge(entry, step_b, EdgeType.CALLS, line=12, call_order=2, control_label="maybe"),
    ])
    store.set_run_state(run_id, "hoan_tat", files_done=1, files_total=1)
    store.commit()

    count = rebuild_flows(store, tmp_path)
    assert count == 1
    flow_id = conn.execute("SELECT ma_luong FROM luong LIMIT 1").fetchone()[0]

    for payload in (flow_json(store, flow_id), trace_from_json(store, entry, include_http=False)):
        steps = payload["steps"]
        assert [s["node"]["id"] for s in steps] == [entry, step_b, step_a]
        # Entry step defaults
        assert steps[0]["call_order"] is None
        assert steps[0]["control_label"] is None
        assert steps[0]["repeat_count"] == 1
        # step_b called twice (×2), first at call_order=0 with await_loop
        assert steps[1]["call_order"] == 0
        assert steps[1]["control_label"] == "await_loop"
        assert steps[1]["repeat_count"] == 2
        assert steps[1]["edge_type"] == "CALLS"
        assert steps[1]["confidence"] == "EXTRACTED"
        assert steps[1]["confidence_score"] == 1.0
        # step_a called once at call_order=1 with await
        assert steps[2]["call_order"] == 1
        assert steps[2]["control_label"] == "await"
        assert steps[2]["repeat_count"] == 1
    conn.close()


def test_utf16_col_conversion_and_sites_in_span_vietnamese_utf8() -> None:
    line_text = "  const note = 'Thanh toán 💳'; payNow();"
    line_bytes = line_text.encode("utf-8")
    byte_offset = line_bytes.index(b"payNow()")
    assert byte_offset > len(line_text[: line_text.index("payNow()")])  # UTF-8 multi-byte > char count

    expected_utf16_col = len(line_text[: line_text.index("payNow()")].encode("utf-16-le")) // 2 + 1
    assert utf8_byte_col_to_utf16_col(line_bytes, byte_offset) == expected_utf16_col

    source_text = (
        "function payNow() {}\n"
        "export function run() {\n"
        f"{line_text}\n"
        "}\n"
    )
    source_bytes = source_text.encode("utf-8")
    bom_bytes = b"\xef\xbb\xbf" + source_bytes
    assert utf8_offset_to_line_col(bom_bytes, source_bytes.index(b"payNow()", 20)) == (3, expected_utf16_col)

    sites = sites_in_span("typescript", bom_bytes, rel_path="pay.ts", line_start=2, line_end=4)
    assert sites is not None
    assert len(sites) == 1
    assert sites[0].line == 3
    assert sites[0].col == expected_utf16_col
    assert sites[0].callee_name == "payNow"


def test_flow_json_dual_site_caller_and_sha256_mismatch_fallback(tmp_path: Path) -> None:
    src_text = (
        "export function retrySave(step: string) { return step; }\n"
        "export async function checkout(ok: boolean) {\n"
        "  const nhãn = 'Đơn hàng'; retrySave('first');\n"
        "  if (ok) { await retrySave('second'); }\n"
        "}\n"
    )
    src_file = tmp_path / "orders.ts"
    src_bytes = src_text.encode("utf-8")
    src_file.write_bytes(src_bytes)
    sha = hashlib.sha256(src_bytes).hexdigest()

    conn = open_graph_db(tmp_path / "graph.db")
    try:
        store = GraphStore(conn)
        store.init_project("dual_site", False)
        run_id = store.begin_run(files_total=1)
        store.add_file(run_id, FileRec("orders.ts", "typescript", len(src_bytes), 1, sha))

        entry = node_id("orders.ts", "checkout", NodeKind.FUNCTION)
        callee = node_id("orders.ts", "retrySave", NodeKind.FUNCTION)
        store.add_nodes([
            Node(file_node_id("orders.ts"), NodeKind.FILE, "orders.ts", "orders.ts", file="orders.ts"),
            Node(entry, NodeKind.FUNCTION, "checkout", "checkout", file="orders.ts", line_start=2, line_end=5),
            Node(callee, NodeKind.FUNCTION, "retrySave", "retrySave", file="orders.ts", line_start=1, line_end=1),
        ])
        store.insert_edges([
            Edge(entry, callee, EdgeType.CALLS, line=3, call_order=0, control_label=None),
            Edge(entry, callee, EdgeType.CALLS, line=4, call_order=1, control_label="await"),
        ])
        store.set_run_state(run_id, "hoan_tat", files_done=1, files_total=1)
        store.commit()

        assert rebuild_flows(store, tmp_path) == 1
        flow_id = conn.execute("SELECT ma_luong FROM luong LIMIT 1").fetchone()[0]

        # 1. Disk SHA-256 matches tep.ma_bam -> dual call_sites exposed with UTF-16 col, NO fake step duplication.
        payload = flow_json(store, flow_id, root=tmp_path)
        assert [s["node"]["id"] for s in payload["steps"]] == [entry, callee]
        assert payload["steps"][0]["caller_file"] is None
        step = payload["steps"][1]
        assert step["caller_file"] == "orders.ts"
        assert step["repeat_count"] == 2
        assert "revision_mismatch" not in step
        sites = step["call_sites"]
        assert [c["order"] for c in sites] == [0, 1]
        assert [c["line"] for c in sites] == [3, 4]
        line3 = "  const nhãn = 'Đơn hàng'; retrySave('first');"
        expected_col3 = len(line3[: line3.index("retrySave")].encode("utf-16-le")) // 2 + 1
        line4 = "  if (ok) { await retrySave('second'); }"
        expected_col4 = len(line4[: line4.index("retrySave")].encode("utf-16-le")) // 2 + 1
        assert [c["col"] for c in sites] == [expected_col3, expected_col4]
        assert sites[0]["target_id"] == callee and sites[0]["target_name"] == "retrySave"
        assert sites[0]["control_label"] is None
        assert sites[1]["control_label"] == "await"

        # 2. Disk SHA-256 differs from tep.ma_bam -> revision_mismatch=True and omit stale call_sites.
        src_file.write_text("// shifted line\n" + src_text, encoding="utf-8")
        stale_payload = flow_json(store, flow_id, root=tmp_path)
        stale_step = stale_payload["steps"][1]
        assert stale_step["caller_file"] == "orders.ts"
        assert stale_step["revision_mismatch"] is True
        assert "call_sites" not in stale_step

        # 3. Missing indexed caller file on disk -> revision_mismatch=True and omit call_sites.
        src_file.unlink()
        missing_payload = flow_json(store, flow_id, root=tmp_path)
        missing_step = missing_payload["steps"][1]
        assert missing_step["caller_file"] == "orders.ts"
        assert missing_step["revision_mismatch"] is True
        assert "call_sites" not in missing_step

        # 4. Symlink escape inside root is rejected safely without reading outside target.
        outside = tmp_path.parent / f"{tmp_path.name}_outside.ts"
        outside.write_text(src_text, encoding="utf-8")
        try:
            os.symlink(outside, src_file)
        except OSError:
            pass
        else:
            symlink_payload = flow_json(store, flow_id, root=tmp_path)
            assert "call_sites" not in symlink_payload["steps"][1]
    finally:
        conn.close()


def test_payment_anchor_stays_on_revision(tmp_path: Path) -> None:
    root = tmp_path / "payment_pilot"
    (root / "src" / "apps" / "orders").mkdir(parents=True)
    controller_rel = "src/apps/orders/orders.controller.ts"
    service_rel = "src/apps/orders/orders.service.ts"
    spec_rel = "src/apps/orders/orders.service.spec.ts"

    controller_src = (
        "import { Controller, Post, Param } from '@nestjs/common';\n"
        "import { OrdersService } from './orders.service';\n\n"
        "@Controller('orders')\n"
        "export class OrdersController {\n"
        "  constructor(private readonly ordersService: OrdersService) {}\n\n"
        "  @Post(':id/confirm-payment')\n"
        "  confirmPayment(@Param('id') id: string) {\n"
        "    return this.ordersService.confirmPayment(id);\n"
        "  }\n"
        "}\n"
    )
    service_src = (
        "export class OrdersService {\n"
        "  confirmPayment(id: string) {\n"
        "    if (!id) { return { alreadyPaid: true }; }\n"
        "    this.saveOrder(id);\n"
        "    this.createEnrollment(id);\n"
        "    return this.activateOrExtendSubscription(id);\n"
        "  }\n"
        "  saveOrder(id: string) { return id; }\n"
        "  createEnrollment(id: string) { return id; }\n"
        "  activateOrExtendSubscription(id: string) { return id; }\n"
        "}\n"
    )
    spec_src = (
        "describe('OrdersService', () => {\n"
        "  it('kiểm thử tính Idempotency khi gọi confirmPayment lần 2', () => {\n"
        "    expect(true).toBe(true);\n"
        "  });\n"
        "});\n"
    )
    (root / controller_rel).write_text(controller_src, encoding="utf-8")
    (root / service_rel).write_text(service_src, encoding="utf-8")
    (root / spec_rel).write_text(spec_src, encoding="utf-8")

    # Optional git commit to exercise revision HEAD lookup.
    head_sha: str | None = None
    try:
        subprocess.run(["git", "init"], cwd=root, check=True, capture_output=True)
        subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=root, check=True, capture_output=True)
        subprocess.run(["git", "config", "user.name", "Test"], cwd=root, check=True, capture_output=True)
        subprocess.run(["git", "add", "."], cwd=root, check=True, capture_output=True)
        subprocess.run(["git", "commit", "-m", "init"], cwd=root, check=True, capture_output=True)
        head_sha = subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=root, check=True, capture_output=True, text=True
        ).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        head_sha = None

    conn = open_graph_db(tmp_path / "pilot.db")
    try:
        store = GraphStore(conn)
        store.init_project("payment_pilot", has_git=head_sha is not None)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat", res

        catalog = list_routes(store, root)
        assert catalog["revision"] == head_sha
        pay_route = next(r for r in catalog["routes"] if r["path"] == "/orders/{}/confirm-payment")
        assert pay_route["revision"] == head_sha
        assert pay_route["file"] == controller_rel
        assert pay_route["handler"]["label"].startswith("confirmPayment")

        flow_row = conn.execute(
            "SELECT l.ma_luong FROM luong l JOIN nut n ON n.ma_nut = l.ma_nut_vao WHERE n.id_nut = ?",
            (pay_route["handler"]["id"],),
        ).fetchone()
        assert flow_row is not None
        flow_id = int(flow_row[0])

        detail = flow_json(store, flow_id, root=root)
        ctrl_step = next(
            s for s in detail["steps"]
            if s["node"]["file"] == service_rel and "confirmPayment" in s["node"]["label"]
        )
        assert "revision_mismatch" not in ctrl_step
        assert [c["line"] for c in ctrl_step["call_sites"]] == [10]
        assert ctrl_step["call_sites"][0]["target_name"] == "confirmPayment"

        # Edit controller on disk after indexing -> anchor stays on indexed revision (revision_mismatch=True, no stale call_sites)
        (root / controller_rel).write_text("// shifted\n// shifted\n" + controller_src, encoding="utf-8")
        stale = flow_json(store, flow_id, root=root)
        stale_step = next(
            s for s in stale["steps"]
            if s["node"]["file"] == service_rel and "confirmPayment" in s["node"]["label"]
        )
        assert stale_step["revision_mismatch"] is True
        assert "call_sites" not in stale_step
        assert stale_step["line"] == 10  # Indexed anchor preserved, not overwritten with shifted line 12
    finally:
        conn.close()


def test_call_sites_preserve_columns(tmp_path: Path) -> None:
    src_text = (
        "export async function stepA(v: string) { return v; }\n"
        "export async function stepB(v: string) { return v; }\n"
        "export async function entry(items: string[]) {\n"
        "  const note = 'Xin chào 💳'; await stepB('first');\n"
        "  for (const x of items) {\n"
        "    stepA(x);\n"
        "    await stepB(x);\n"
        "  }\n"
        "}\n"
    )
    src_file = tmp_path / "flow.ts"
    src_bytes = src_text.encode("utf-8")
    src_file.write_bytes(src_bytes)
    sha = hashlib.sha256(src_bytes).hexdigest()

    conn = open_graph_db(tmp_path / "cols.db")
    try:
        store = GraphStore(conn)
        store.init_project("cols_proj", False)
        run_id = store.begin_run(files_total=1)
        store.add_file(run_id, FileRec("flow.ts", "typescript", len(src_bytes), 1, sha))

        entry = node_id("flow.ts", "entry", NodeKind.FUNCTION)
        step_a = node_id("flow.ts", "stepA", NodeKind.FUNCTION)
        step_b = node_id("flow.ts", "stepB", NodeKind.FUNCTION)
        store.add_nodes([
            Node(file_node_id("flow.ts"), NodeKind.FILE, "flow.ts", "flow.ts", file="flow.ts"),
            Node(entry, NodeKind.FUNCTION, "entry", "entry", file="flow.ts", line_start=3, line_end=9),
            Node(step_a, NodeKind.FUNCTION, "stepA", "stepA", file="flow.ts", line_start=1, line_end=1),
            Node(step_b, NodeKind.FUNCTION, "stepB", "stepB", file="flow.ts", line_start=2, line_end=2),
        ])
        store.insert_edges([
            Edge(entry, step_b, EdgeType.CALLS, line=4, call_order=0, control_label="await"),
            Edge(entry, step_a, EdgeType.CALLS, line=6, call_order=1, control_label="loop"),
            Edge(entry, step_b, EdgeType.CALLS, line=7, call_order=2, control_label="await_loop"),
        ])
        store.set_run_state(run_id, "hoan_tat", files_done=1, files_total=1)
        store.commit()
        assert rebuild_flows(store, tmp_path) == 1
        flow_id = int(conn.execute("SELECT ma_luong FROM luong LIMIT 1").fetchone()[0])

        line4 = "  const note = 'Xin chào 💳'; await stepB('first');"
        col4 = len(line4[: line4.index("stepB('first')")].encode("utf-16-le")) // 2 + 1
        line6 = "    stepA(x);"
        col6 = len(line6[: line6.index("stepA(x)")].encode("utf-16-le")) // 2 + 1
        line7 = "    await stepB(x);"
        col7 = len(line7[: line7.index("stepB(x)")].encode("utf-16-le")) // 2 + 1

        for payload in (
            flow_json(store, flow_id, root=tmp_path, view="code_order"),
            trace_from_json(store, entry, include_http=False, root=tmp_path, view="code_order"),
        ):
            assert payload["view"] == "code_order"
            # No fake step duplication from repeat_count=2
            assert [s["node"]["id"] for s in payload["steps"]] == [entry, step_b, step_a]
            sites = payload["call_sites"]
            assert [
                (c["order"], c["target_id"], c["line"], c["col"], c["control_label"], c["source"])
                for c in sites
            ] == [
                (0, step_b, 4, col4, "await", "ast"),
                (1, step_a, 6, col6, "loop", "ast"),
                (2, step_b, 7, col7, "await_loop", "ast"),
            ]

        # Modify disk file -> sha256 guard prevents reading stale columns/sites from disk
        src_file.write_text("// shifted\n" + src_text, encoding="utf-8")
        stale = flow_json(store, flow_id, root=tmp_path, view="code_order")
        assert stale["revision_mismatch"] is True
        assert stale["call_sites"] == []
    finally:
        conn.close()


def test_flow_bidirectional_cycle_dynamic_call_and_depth_reduction(tmp_path: Path) -> None:
    from nexgraph_engine.storage.store.models import UnresolvedRef

    conn = open_graph_db(tmp_path / "cycle_dyn.db")
    try:
        store = GraphStore(conn)
        store.init_project("cycle_dyn", False)
        run_id = store.begin_run(files_total=1)
        store.add_file(run_id, FileRec("chain.py", "python", 300, 1, "b" * 64))

        n_a = node_id("chain.py", "main", NodeKind.FUNCTION)
        n_b = node_id("chain.py", "func_b", NodeKind.FUNCTION)
        n_c = node_id("chain.py", "func_c", NodeKind.FUNCTION)
        n_d = node_id("chain.py", "func_d", NodeKind.FUNCTION)
        store.add_nodes([
            Node(file_node_id("chain.py"), NodeKind.FILE, "chain.py", "chain.py", file="chain.py"),
            Node(n_a, NodeKind.FUNCTION, "main", "main", file="chain.py", line_start=1, line_end=10),
            Node(n_b, NodeKind.FUNCTION, "func_b", "func_b", file="chain.py", line_start=11, line_end=20),
            Node(n_c, NodeKind.FUNCTION, "func_c", "func_c", file="chain.py", line_start=21, line_end=30),
            Node(n_d, NodeKind.FUNCTION, "func_d", "func_d", file="chain.py", line_start=31, line_end=40),
        ])
        # A <-> B bidirectional cycle + A -> C -> D chain + dynamic unresolved call on D
        store.insert_edges([
            Edge(n_a, n_b, EdgeType.CALLS, line=2, call_order=0),
            Edge(n_a, n_b, EdgeType.CALLS, line=3, call_order=1, control_label="maybe"),
            Edge(n_a, n_c, EdgeType.CALLS, line=4, call_order=2),
            Edge(n_b, n_a, EdgeType.CALLS, line=12, call_order=0),
            Edge(n_c, n_d, EdgeType.CALLS, line=22, call_order=0),
        ])
        store.add_unresolved([
            UnresolvedRef(source=n_d, name="await:dynamic_cb()", type=EdgeType.CALLS, line=32, col=4),
        ])
        store.fail_pending_refs()
        store.set_run_state(run_id, "hoan_tat", files_done=1, files_total=1)
        store.commit()
        assert rebuild_flows(store, tmp_path) >= 1
        flow_id = int(
            conn.execute(
                "SELECT l.ma_luong FROM luong l JOIN nut n ON n.ma_nut = l.ma_nut_vao WHERE n.id_nut = ?",
                (n_a,),
            ).fetchone()[0]
        )

        # Full depth: terminates despite A <-> B, preserves both A -> B call sites, reports cycle + dynamic_call
        full = flow_json(store, flow_id, view="code_order", include_boundaries=True)
        assert [s["node"]["id"] for s in full["steps"]] == [n_a, n_b, n_c, n_d]
        assert [(s["target_id"], s["line"]) for s in full["call_sites"] if s["caller_id"] == n_a] == [
            (n_b, 2),
            (n_b, 3),
            (n_c, 4),
        ]
        reasons_full = {(b["node_id"], b["reason"]): b for b in full["boundaries"]}
        assert (n_b, "cycle") in reasons_full
        assert reasons_full[(n_b, "cycle")]["target_id"] == n_a
        assert (n_d, "dynamic_call") in reasons_full
        assert reasons_full[(n_d, "dynamic_call")]["target_label"] == "await:dynamic_cb()"
        assert (n_c, "max_depth") not in reasons_full

        # Bidirectional reverse direction B -> A also works
        rev = trace_from_json(store, n_b, include_http=False, include_boundaries=True)
        assert [s["node"]["id"] for s in rev["steps"]][:2] == [n_b, n_a]
        assert any(b["reason"] == "cycle" and b["node_id"] == n_a and b["target_id"] == n_b for b in rev["boundaries"])

        # Depth reduction (depth=1): A -> B, C stop with deterministic max_depth boundaries at B (B->A) and C (C->D)
        shallow = flow_json(store, flow_id, include_boundaries=True, depth=1)
        assert [s["node"]["id"] for s in shallow["steps"]] == [n_a, n_b, n_c]
        assert shallow["flow"]["truncated"] is True
        max_bounds = {b["node_id"]: b for b in shallow["boundaries"] if b["reason"] == "max_depth"}
        assert set(max_bounds) == {n_b, n_c}
        assert max_bounds[n_c]["target_id"] == n_d
        assert [c["id"] for c in max_bounds[n_c]["candidates"]] == [n_d]
    finally:
        conn.close()


def test_flow_boundaries_all_seven_stop_reasons_and_no_candidate_autopick(tmp_path: Path) -> None:
    from nexgraph_engine.analysis.policy import SourcePolicy
    from nexgraph_engine.core.ids import EXTERNAL_FILE
    from nexgraph_engine.storage.store.models import UnresolvedRef

    root = tmp_path / "all_bounds"
    root.mkdir()
    (root / ".gitignore").write_text("hidden/\n", encoding="utf-8")

    conn = open_graph_db(tmp_path / "bounds.db")
    try:
        store = GraphStore(conn)
        store.init_project("bounds", False)
        run_id = store.begin_run(files_total=4)
        store.add_file(run_id, FileRec("entry.py", "python", 100, 1, "a" * 64))
        store.add_file(run_id, FileRec("broken.py", "python", 100, 1, "b" * 64))
        store.add_file(run_id, FileRec("impl1.py", "python", 100, 1, "c" * 64))
        store.add_file(run_id, FileRec("hidden/impl2.py", "python", 100, 1, "d" * 64))
        store.add_file(run_id, FileRec(EXTERNAL_FILE, "external", 0, 1, "e" * 64))

        n_entry = node_id("entry.py", "start", NodeKind.FUNCTION)
        n_leaf = node_id("entry.py", "leaf", NodeKind.FUNCTION)
        n_broken = node_id("broken.py", "bad_fn", NodeKind.FUNCTION)
        n_poly = node_id("entry.py", "dispatch", NodeKind.FUNCTION)
        n_dyn = node_id("entry.py", "dyn_call", NodeKind.FUNCTION)
        n_cycle = node_id("entry.py", "loop_fn", NodeKind.FUNCTION)
        n_ext = node_id(EXTERNAL_FILE, "requests.get", NodeKind.MODULE)
        n_impl1 = node_id("impl1.py", "handle", NodeKind.METHOD)
        n_impl2 = node_id("hidden/impl2.py", "handle", NodeKind.METHOD)

        store.add_nodes([
            Node(file_node_id("entry.py"), NodeKind.FILE, "entry.py", "entry.py", file="entry.py"),
            Node(file_node_id("broken.py"), NodeKind.FILE, "broken.py", "broken.py", file="broken.py"),
            Node(file_node_id("impl1.py"), NodeKind.FILE, "impl1.py", "impl1.py", file="impl1.py"),
            Node(file_node_id("hidden/impl2.py"), NodeKind.FILE, "impl2.py", "hidden/impl2.py", file="hidden/impl2.py"),
            Node(file_node_id(EXTERNAL_FILE), NodeKind.FILE, EXTERNAL_FILE, EXTERNAL_FILE, file=EXTERNAL_FILE),
            Node(n_entry, NodeKind.FUNCTION, "start", "start", file="entry.py", line_start=1, line_end=20),
            Node(n_leaf, NodeKind.FUNCTION, "leaf", "leaf", file="entry.py", line_start=21, line_end=25),
            Node(n_broken, NodeKind.FUNCTION, "bad_fn", "bad_fn", file="broken.py", line_start=1, line_end=5),
            Node(n_poly, NodeKind.FUNCTION, "dispatch", "dispatch", file="entry.py", line_start=26, line_end=35),
            Node(n_dyn, NodeKind.FUNCTION, "dyn_call", "dyn_call", file="entry.py", line_start=36, line_end=45),
            Node(n_cycle, NodeKind.FUNCTION, "loop_fn", "loop_fn", file="entry.py", line_start=46, line_end=55),
            Node(n_ext, NodeKind.MODULE, "requests.get", "requests.get", file=EXTERNAL_FILE),
            Node(n_impl1, NodeKind.METHOD, "handle", "Impl1.handle", file="impl1.py", line_start=1, line_end=3),
            Node(n_impl2, NodeKind.METHOD, "handle", "Impl2.handle", file="hidden/impl2.py", line_start=1, line_end=3),
        ])
        store.add_file_error("broken.py", "parse_partial", '{"error_line": 3, "symbols_extracted": 1}')
        store.insert_edges([
            Edge(n_entry, n_leaf, EdgeType.CALLS, line=2, call_order=0),
            Edge(n_entry, n_broken, EdgeType.CALLS, line=3, call_order=1),
            Edge(n_entry, n_poly, EdgeType.CALLS, line=4, call_order=2),
            Edge(n_entry, n_dyn, EdgeType.CALLS, line=5, call_order=3),
            Edge(n_entry, n_cycle, EdgeType.CALLS, line=6, call_order=4),
            Edge(n_entry, n_ext, EdgeType.CALLS, line=7, call_order=5),
            Edge(n_cycle, n_entry, EdgeType.CALLS, line=47, call_order=0),
        ])
        store.add_unresolved([
            UnresolvedRef(source=n_poly, name="worker.handle", type=EdgeType.CALLS, line=28, col=4),
            UnresolvedRef(source=n_dyn, name="cb", type=EdgeType.CALLS, line=38, col=4),
        ])
        store.fail_pending_refs()
        store.set_run_state(run_id, "hoan_tat", files_done=4, files_total=4)
        store.commit()

        # Unfiltered: all 6 non-max_depth reasons appear; polymorphic_unresolved returns BOTH candidates without auto-picking
        res = trace_from_json(store, n_entry, include_http=False, include_boundaries=True)
        reasons = {b["reason"] for b in res["boundaries"]}
        assert {"cycle", "dynamic_call", "external_library", "polymorphic_unresolved", "parse_error", "terminal_return"} <= reasons
        poly = next(b for b in res["boundaries"] if b["reason"] == "polymorphic_unresolved")
        assert poly["target_id"] is None
        assert [c["id"] for c in poly["candidates"]] == [n_impl2, n_impl1] or {c["id"] for c in poly["candidates"]} == {n_impl1, n_impl2}

        # Reducing depth=0 triggers deterministic max_depth
        at_zero = trace_from_json(store, n_entry, include_http=False, include_boundaries=True, depth=1)
        assert any(b["reason"] == "max_depth" for b in at_zero["boundaries"])

        # SourcePolicy hides excluded candidate `hidden/impl2.py`
        policy = SourcePolicy(root)
        filtered = trace_from_json(store, n_entry, include_http=False, include_boundaries=True, source=policy)
        assert all(
            not (c.get("file") or "").startswith("hidden/")
            for b in filtered["boundaries"]
            for c in b.get("candidates") or []
        )
    finally:
        conn.close()


def test_http_get_flow_code_order_boundaries_and_depth(api, tmp_path: Path) -> None:
    root = tmp_path / "http_flow_proj"
    root.mkdir()
    (root / "app.py").write_text(
        "def leaf():\n    return 1\n\n"
        "def mid():\n    return leaf()\n\n"
        "def entry():\n    mid()\n    mid()\n",
        encoding="utf-8",
    )
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    fid = api.get(f"/v1/projects/{pid}/flows", params={"q": "entry"}).json()["flows"][0]["id"]
    res = api.get(
        f"/v1/projects/{pid}/flows/{fid}",
        params={"view": "code_order", "include_boundaries": "true"},
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["view"] == "code_order"
    assert [(s["target_name"], s["line"]) for s in body["call_sites"] if s["caller_id"] == "app.py::entry#function"] == [
        ("mid", 8),
        ("mid", 9),
    ]
    assert any(b["reason"] == "terminal_return" and b["node_id"] == "app.py::leaf#function" for b in body["boundaries"])

    shallow = api.get(
        f"/v1/projects/{pid}/flows/{fid}",
        params={"include_boundaries": "true", "depth": 1},
    ).json()
    assert [s["node"]["id"] for s in shallow["steps"]] == ["app.py::entry#function", "app.py::mid#function"]
    assert any(b["reason"] == "max_depth" and b["node_id"] == "app.py::mid#function" for b in shallow["boundaries"])


def test_indirect_call_source_policy_model_graph_and_inspector_exclusion(tmp_path: Path) -> None:
    """[Security] indirect_call/dispatches_to respects SourcePolicy, ModelGraph blocks target_id, and _CallerSourceInspector skips excluded files."""
    from nexgraph_engine.analysis.flows.query import _CallerSourceInspector
    from nexgraph_engine.analysis.policy import SourcePolicy
    from nexgraph_engine.analysis.query.model_view import ModelGraph

    root = tmp_path / "sec_flow"
    (root / "secret").mkdir(parents=True)
    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")

    app_src = "def entry():\n    return 1\n"
    secret_src = "class SecretTarget:\n    pass\n"
    (root / "app.py").write_bytes(app_src.encode("utf-8"))
    (root / "secret" / "hidden.py").write_bytes(secret_src.encode("utf-8"))

    app_sha = hashlib.sha256(app_src.encode("utf-8")).hexdigest()
    sec_sha = hashlib.sha256(secret_src.encode("utf-8")).hexdigest()

    conn = open_graph_db(tmp_path / "sec.db")
    try:
        store = GraphStore(conn)
        store.init_project("sec_flow", False)
        run_id = store.begin_run(files_total=2)
        store.add_file(run_id, FileRec("app.py", "python", len(app_src), 1, app_sha))
        store.add_file(run_id, FileRec("secret/hidden.py", "python", len(secret_src), 1, sec_sha))

        n_entry = node_id("app.py", "entry", NodeKind.FUNCTION)
        n_hidden = node_id("secret/hidden.py", "SecretTarget", NodeKind.CLASS)
        store.add_nodes([
            Node(file_node_id("app.py"), NodeKind.FILE, "app.py", "app.py", file="app.py"),
            Node(file_node_id("secret/hidden.py"), NodeKind.FILE, "hidden.py", "secret/hidden.py", file="secret/hidden.py"),
            Node(n_entry, NodeKind.FUNCTION, "entry", "entry", file="app.py", line_start=1, line_end=2),
            Node(n_hidden, NodeKind.CLASS, "SecretTarget", "SecretTarget", file="secret/hidden.py", line_start=1, line_end=2),
        ])
        store.insert_edges([
            Edge(n_entry, n_hidden, EdgeType.CALLS, subtype="indirect_call", line=2, col=4),
            Edge(n_entry, n_hidden, EdgeType.CALLS, subtype="dispatches_to", line=2, col=8),
        ])
        store.set_run_state(run_id, "hoan_tat", files_done=2, files_total=2)
        store.commit()

        policy = SourcePolicy(root)
        # 1. _CallerSourceInspector skips excluded files before reading/parsing from disk
        inspector = _CallerSourceInspector(store, root, {"app.py", "secret/hidden.py"}, source=policy)
        assert "app.py" in inspector._file_meta
        assert "secret/hidden.py" not in inspector._file_meta
        assert inspector._inspect_file("secret/hidden.py") == ("unavailable", None)

        # 2. _collect_flow_boundaries / _collect_node_stop_boundaries filter indirect_call / dispatches_to via SourcePolicy
        unfiltered = trace_from_json(store, n_entry, include_http=False, root=root, include_boundaries=True)
        assert any(b.get("target_id") == n_hidden for b in unfiltered["boundaries"])

        filtered = trace_from_json(store, n_entry, include_http=False, root=root, include_boundaries=True, source=policy)
        assert all(b.get("target_id") != n_hidden for b in filtered["boundaries"])
        assert "secret/hidden.py" not in str(filtered)

        # 3. ModelGraph filters target_id / node_id / source_id / caller_id / source_file / target_file / caller_file
        mg = ModelGraph(store, root, source=policy)
        mg_filtered = mg.filter(unfiltered)
        assert all(b.get("target_id") != n_hidden for b in mg_filtered["boundaries"])
        assert mg.filter({"items": [{"target_id": n_hidden}, {"target_id": n_entry}]}) == {
            "items": [{"target_id": n_entry}]
        }
        assert mg.filter({"items": [{"caller_file": "secret/hidden.py"}, {"caller_file": "app.py"}]}) == {
            "items": [{"caller_file": "app.py"}]
        }
    finally:
        conn.close()


def test_multilang_code_order_fallback_and_neighbors_preserve_distinct_edges(tmp_path: Path) -> None:
    """Java/Rust/Kotlin view='code_order' falls back to _db_sites_for_step and neighbors preserves distinct (source, target, line, col)."""
    from nexgraph_engine.analysis.query.contracts import neighbors_json

    samples = [
        ("App.java", "java", "class App { void run() { work(); work(); } void work() {} }\n", 1, 1, 25, 33),
        ("main.rs", "rust", "fn work() {}\nfn run() { work(); work(); }\n", 2, 1, 11, 19),
        ("Main.kt", "kotlin", "fun work() {}\nfun run() { work(); work() }\n", 2, 1, 12, 20),
    ]
    for rel, lang, code, run_line, work_line, col1, col2 in samples:
        sub = tmp_path / lang
        sub.mkdir()
        src_bytes = code.encode("utf-8")
        (sub / rel).write_bytes(src_bytes)
        sha = hashlib.sha256(src_bytes).hexdigest()

        conn = open_graph_db(sub / "graph.db")
        try:
            store = GraphStore(conn)
            store.init_project(f"p_{lang}", False)
            run_id = store.begin_run(files_total=1)
            store.add_file(run_id, FileRec(rel, lang, len(src_bytes), 1, sha))
            n_run = node_id(rel, "run", NodeKind.FUNCTION)
            n_work = node_id(rel, "work", NodeKind.FUNCTION)
            store.add_nodes([
                Node(file_node_id(rel), NodeKind.FILE, rel, rel, file=rel),
                Node(n_run, NodeKind.FUNCTION, "run", "run", file=rel, line_start=run_line, line_end=run_line),
                Node(n_work, NodeKind.FUNCTION, "work", "work", file=rel, line_start=work_line, line_end=work_line),
            ])
            store.insert_edges([
                Edge(n_run, n_work, EdgeType.CALLS, line=run_line, col=col1, call_order=0),
                Edge(n_run, n_work, EdgeType.CALLS, line=run_line, col=col2, call_order=1),
            ])
            store.set_run_state(run_id, "hoan_tat", files_done=1, files_total=1)
            store.commit()
            assert rebuild_flows(store, sub) == 1
            flow_id = int(conn.execute("SELECT ma_luong FROM luong LIMIT 1").fetchone()[0])

            payload = flow_json(store, flow_id, root=sub, view="code_order")
            assert payload["view"] == "code_order"
            assert [(s["target_id"], s["line"], s["col"], s["source"]) for s in payload["call_sites"]] == [
                (n_work, run_line, col1, "db"),
                (n_work, run_line, col2, "db"),
            ]

            hood = neighbors_json(store, n_run, {EdgeType.CALLS}, "out", 1, 50)
            call_edges = [
                (e["source"], e["target"], e["evidence"]["line"], e["evidence"]["col"])
                for e in hood["edges"]
            ]
            assert call_edges == [
                (n_run, n_work, run_line, col1),
                (n_run, n_work, run_line, col2),
            ]
        finally:
            conn.close()
