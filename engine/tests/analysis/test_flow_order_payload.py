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
