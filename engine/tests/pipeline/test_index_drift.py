"""W1.3: Test hội tụ 10 thao tác Index Drift, COSMETIC vs STRUCTURAL, Symbol-loss gate,
`incremental_resolver` qua `idx_tc_duoi_ten`, lazy `graph.html` và Two-tier Watch Mode."""
from __future__ import annotations

import os
import threading
import time
from pathlib import Path

from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.core.schema.hash import compute_snapshot_hash
from nexgraph_engine.indexing.index.events import EventBus
from nexgraph_engine.indexing.index.incremental_resolver import (
    find_matching_failed_refs,
    rebind_unresolved_refs,
    record_unresolved_calls,
)
from nexgraph_engine.pipeline import legacy_refresh as legacy_refresh_mod
from nexgraph_engine.pipeline.job_manager import JobManager
from nexgraph_engine.pipeline.legacy_indexer import ExtractedFile, Indexer
from nexgraph_engine.pipeline.legacy_refresh import refresh_project
from nexgraph_engine.pipeline.refresh_service import ProjectLocks, RefreshService
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import FileRec, Node, UnresolvedRef
from nexgraph_engine.storage.store.projects import ProjectRegistry
from nexgraph_engine.storage.store.publication import (
    check_symbol_loss_gate,
    classify_structural_change,
    snapshot_file_structure,
)


def _write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")
    # Đẩy mtime lùi 100 s để tránh nhánh racy-second trong test
    ts = time.time() - 100 + (len(text) % 13)
    os.utime(p, (ts, ts))


def _fresh_hash(root: Path, db_path: Path) -> str:
    conn = open_graph_db(db_path)
    try:
        store = GraphStore(conn)
        store.init_project("fresh", has_git=False)
        res = Indexer(store, root, on_progress=lambda e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat"
        return compute_snapshot_hash(conn)
    finally:
        conn.close()


def test_10_op_index_drift_convergence_python(tmp_path: Path):
    """Chuỗi 10 thao tác sửa/thêm/xóa/đổi tên Python qua refresh tăng dần hội tụ 0% sai lệch với rebuild."""
    root = tmp_path / "py_drift"
    _write(root, "pkg/__init__.py", "")
    _write(root, "pkg/core.py", "def alpha(x: int) -> int:\n    return x + 1\n\ndef beta(x: int) -> int:\n    return alpha(x)\n")
    _write(root, "pkg/app.py", "from pkg.core import beta\n\ndef run() -> int:\n    return beta(1)\n")
    _write(root, "tests/test_app.py", "from pkg.app import run\n\ndef test_run():\n    assert run() == 2\n")

    conn = open_graph_db(tmp_path / "inc.db")
    try:
        store = GraphStore(conn)
        store.init_project("drift-py", has_git=False)
        assert Indexer(store, root, on_progress=lambda e: None, cancel=threading.Event()).run().state == "hoan_tat"

        ops = [
            # 1. Sửa comment (COSMETIC)
            lambda: _write(root, "pkg/core.py", "# cosmetic comment\n" + (root / "pkg/core.py").read_text(encoding="utf-8")),
            # 2. Thêm hàm mới trong tệp có sẵn
            lambda: _write(root, "pkg/core.py", (root / "pkg/core.py").read_text(encoding="utf-8") + "\ndef gamma(v: int) -> int:\n    return v * 2\n"),
            # 3. Thêm tệp mới gọi tới hàm chưa tồn tại (unresolved ref)
            lambda: _write(root, "pkg/extra.py", "def call_future() -> int:\n    return future_fn()\n"),
            # 4. Tạo định nghĩa `future_fn` ở tệp khác -> tự rebind qua `idx_tc_duoi_ten`
            lambda: _write(root, "pkg/future.py", "def future_fn() -> int:\n    return 99\n"),
            # 5. Đổi tên tệp (`pkg/extra.py` -> `pkg/extra_v2.py`)
            lambda: (root / "pkg/extra.py").rename(root / "pkg/extra_v2.py"),
            # 6. Sửa thân hàm thêm lời gọi xuyên tệp
            lambda: _write(root, "pkg/app.py", "from pkg.core import beta, gamma\n\ndef run() -> int:\n    return gamma(beta(1))\n"),
            # 7. Thêm tệp gây trùng tên hàm `future_fn` (mơ hồ -> gỡ cạnh đoán)
            lambda: _write(root, "pkg/dup_future.py", "def future_fn() -> int:\n    return 100\n"),
            # 8. Xóa tệp trùng tên -> `future_fn` duy nhất trở lại -> nối lại cạnh
            lambda: (root / "pkg/dup_future.py").unlink(),
            # 9. Thêm test mới
            lambda: _write(root, "tests/test_future.py", "from pkg.future import future_fn\n\ndef test_future():\n    assert future_fn() == 99\n"),
            # 10. Xóa tệp `pkg/extra_v2.py`
            lambda: (root / "pkg/extra_v2.py").unlink(),
        ]
        assert len(ops) == 10
        for step_idx, op in enumerate(ops, 1):
            op()
            refresh_project(store, root)
            inc_hash = compute_snapshot_hash(conn)
            fresh_hash = _fresh_hash(root, tmp_path / f"fresh_py_{step_idx}.db")
            assert inc_hash == fresh_hash, f"Python drift tại bước {step_idx}"
    finally:
        conn.close()


def test_10_op_index_drift_convergence_typescript(tmp_path: Path):
    """Chuỗi 10 thao tác sửa/thêm/xóa/đổi tên TypeScript hội tụ 0% sai lệch với rebuild."""
    root = tmp_path / "ts_drift"
    _write(root, "src/math.ts", "export function add(a: number, b: number): number {\n  return a + b\n}\n")
    _write(root, "src/service.ts", "import { add } from './math'\nexport class CalcService {\n  compute(x: number): number {\n    return add(x, 1)\n  }\n}\n")
    _write(root, "src/service.spec.ts", "import { CalcService } from './service'\ndescribe('Calc', () => { it('works', () => { new CalcService().compute(1) }) })\n")

    conn = open_graph_db(tmp_path / "inc_ts.db")
    try:
        store = GraphStore(conn)
        store.init_project("drift-ts", has_git=False)
        assert Indexer(store, root, on_progress=lambda e: None, cancel=threading.Event()).run().state == "hoan_tat"

        ops = [
            # 1. Sửa comment thuần (COSMETIC)
            lambda: _write(root, "src/math.ts", "// note\nexport function add(a: number, b: number): number {\n  return a + b\n}\n"),
            # 2. Thêm hàm `mul`
            lambda: _write(root, "src/math.ts", "export function add(a: number, b: number): number {\n  return a + b\n}\nexport function mul(a: number, b: number): number {\n  return a * b\n}\n"),
            # 3. Thêm tệp gọi `laterHelper` chưa có
            lambda: _write(root, "src/consumer.ts", "export function useLater(): number {\n  return laterHelper()\n}\n"),
            # 4. Thêm tệp định nghĩa `laterHelper`
            lambda: _write(root, "src/helper.ts", "export function laterHelper(): number {\n  return 7\n}\n"),
            # 5. Sửa `CalcService.compute` gọi thêm `mul`
            lambda: _write(root, "src/service.ts", "import { add, mul } from './math'\nexport class CalcService {\n  compute(x: number): number {\n    return mul(add(x, 1), 2)\n  }\n}\n"),
            # 6. Đổi tên `src/consumer.ts` -> `src/client.ts`
            lambda: (root / "src/consumer.ts").rename(root / "src/client.ts"),
            # 7. Thêm class mới
            lambda: _write(root, "src/logger.ts", "export class Logger {\n  info(msg: string): void {}\n}\n"),
            # 8. Xóa `src/helper.ts`
            lambda: (root / "src/helper.ts").unlink(),
            # 9. Tạo lại `src/helper.ts`
            lambda: _write(root, "src/helper.ts", "export function laterHelper(): number {\n  return 8\n}\n"),
            # 10. Xóa `src/logger.ts`
            lambda: (root / "src/logger.ts").unlink(),
        ]
        assert len(ops) == 10
        for step_idx, op in enumerate(ops, 1):
            op()
            refresh_project(store, root)
            inc_hash = compute_snapshot_hash(conn)
            fresh_hash = _fresh_hash(root, tmp_path / f"fresh_ts_{step_idx}.db")
            assert inc_hash == fresh_hash, f"TypeScript drift tại bước {step_idx}"
    finally:
        conn.close()


def test_cosmetic_vs_structural_classification_and_symbol_loss_gate(tmp_path: Path, monkeypatch):
    root = tmp_path / "gate_proj"
    body = "\n".join(f"def fn_{i}(x: int) -> int:\n    return x + {i}\n" for i in range(6))
    _write(root, "app.py", body)

    conn = open_graph_db(tmp_path / "gate.db")
    try:
        store = GraphStore(conn)
        store.init_project("gate", has_git=False)
        assert Indexer(store, root, on_progress=lambda e: None, cancel=threading.Event()).run().state == "hoan_tat"
        before_snap = snapshot_file_structure(conn, "app.py")
        assert before_snap.symbol_count == 6

        # Sửa chỉ thêm comment & dòng trống -> COSMETIC
        _write(root, "app.py", "# only a comment\n\n" + body)
        res_cosmetic = refresh_project(store, root)
        assert res_cosmetic.change_kind == "COSMETIC"
        after_cosmetic = snapshot_file_structure(conn, "app.py")
        assert classify_structural_change(before_snap, after_cosmetic) == "COSMETIC"

        # Kiểm trực tiếp cổng fail-closed > 80% mất ký hiệu không lỗi cú pháp
        blocked = check_symbol_loss_gate(10, 1, has_parse_error=False, prior_bytes=1000, new_bytes=950)
        assert blocked.blocked is True and blocked.reason is not None
        allowed_parse_err = check_symbol_loss_gate(10, 1, has_parse_error=True, prior_bytes=1000, new_bytes=950)
        assert allowed_parse_err.blocked is False
        allowed_real_delete = check_symbol_loss_gate(10, 0, has_parse_error=False, prior_bytes=1000, new_bytes=50)
        assert allowed_real_delete.blocked is False

        # Mô phỏng lỗi extractor im lặng mất hết 6/6 hàm dù tệp vẫn đầy mã nguồn -> fail-closed giữ snapshot cũ!
        _write(root, "app.py", "# edited\n" + body + "\n# keep size similar\n")
        real_extract = legacy_refresh_mod.extract_file

        def broken_extract(r, f, **kw):
            out = real_extract(r, f, **kw)
            file_only = [n for n in out.nodes if n.kind == NodeKind.FILE]
            return ExtractedFile(out.rec, file_only, [], [], {}, [])

        monkeypatch.setattr(legacy_refresh_mod, "extract_file", broken_extract)
        res_blocked = refresh_project(store, root)
        assert res_blocked.warnings and any("fail-closed" in w for w in res_blocked.warnings)
        # Snapshot cũ vẫn còn đủ 6 hàm trong SQLite!
        assert snapshot_file_structure(conn, "app.py").symbol_count == 6
    finally:
        conn.close()


def test_incremental_resolver_records_and_rebinds_via_tail_index(tmp_path: Path):
    conn = open_graph_db(tmp_path / "inc_res.db")
    try:
        store = GraphStore(conn)
        store.init_project("rebind", has_git=False)
        run = store.begin_run()
        store.add_file(run, FileRec("a.py", "python", 40, 1, "a" * 64))
        store.add_nodes([
            Node("a.py#file", NodeKind.FILE, "a.py", "a.py", file="a.py"),
            Node("a.py::caller#function", NodeKind.FUNCTION, "caller", "caller", file="a.py", line_start=1, line_end=5),
        ])
        inserted = record_unresolved_calls(
            store,
            [UnresolvedRef(source="a.py::caller#function", name="svc.compute_total", type=EdgeType.CALLS, line=3, col=4)],
            mark_failed=True,
        )
        assert inserted == 1
        hits = find_matching_failed_refs(store, ["compute_total"])
        assert len(hits) == 1 and hits[0][1].name == "svc.compute_total"

        # Xác nhận kế hoạch truy vấn dùng đúng chỉ mục đuôi tên `idx_tc_duoi_ten`
        plan = " ".join(
            str(row[3])
            for row in conn.execute(
                "EXPLAIN QUERY PLAN SELECT ma_tc FROM tham_chieu_chua_phan_giai"
                " WHERE trang_thai = 'that_bai' AND"
                " substr(ten_tham_chieu, length(rtrim(ten_tham_chieu, replace(ten_tham_chieu, '.', ''))) + 1) = 'compute_total'"
            )
        )
        assert "idx_tc_duoi_ten" in plan

        # Ghi thêm lời gọi tên trần `target_fn` rồi thêm định nghĩa ở `b.py` -> rebind tự nối cạnh CALLS!
        record_unresolved_calls(
            store,
            [UnresolvedRef(source="a.py::caller#function", name="target_fn", type=EdgeType.CALLS, line=4, col=4)],
            mark_failed=True,
        )
        store.add_file(run, FileRec("b.py", "python", 30, 1, "b" * 64))
        store.add_nodes([
            Node("b.py#file", NodeKind.FILE, "b.py", "b.py", file="b.py"),
            Node("b.py::target_fn#function", NodeKind.FUNCTION, "target_fn", "target_fn", file="b.py", line_start=1, line_end=2),
        ])
        report = rebind_unresolved_refs(store, changed_symbols=["target_fn"])
        assert report.requeued == 1 and report.resolved == 1
        call_targets = [
            e.edge.target for e in store.neighbors("a.py::caller#function", direction="out", types={EdgeType.CALLS}).edges
        ]
        assert "b.py::target_fn#function" in call_targets
    finally:
        conn.close()


def test_two_tier_watch_mode_local_then_global_and_clean_cancel(tmp_path: Path):
    data_dir = tmp_path / "data"
    proj_dir = tmp_path / "watch_proj"
    _write(proj_dir, "a.py", "def alpha():\n    return 1\n")
    _write(proj_dir, "b.py", "from a import alpha\n\ndef entry():\n    return alpha()\n")

    registry = ProjectRegistry(data_dir)
    bus = EventBus()
    locks = ProjectLocks()
    jobs = JobManager(registry, bus, locks=locks)
    # Đặt debounce toàn cục lớn (30 s) để kiểm tra Pha 1 xong ngay và hẹn Pha 2, sau đó flush/cancel sạch.
    service = RefreshService(registry, bus, jobs, locks, local_debounce_seconds=0.05, global_debounce_seconds=30.0)
    try:
        info = registry.open_project(str(proj_dir))
        pid = info.project_id
        job_id = jobs.start_index(pid)
        for _ in range(300):
            job = jobs.get(job_id)
            if job and job["state"] in ("done", "error", "cancelled"):
                break
            time.sleep(0.02)
        assert jobs.get(job_id)["state"] == "done"

        # 1. Sửa COSMETIC trong chế độ Two-tier -> KHÔNG hẹn Pha 2 toàn cục
        _write(proj_dir, "a.py", "# pure comment\ndef alpha():\n    return 1\n")
        res1 = service.refresh(pid, two_tier=True)
        assert res1["status"] == "ok" and res1["change_kind"] == "COSMETIC"
        assert res1["global_pending"] is False
        assert service.is_global_pending(pid) is False

        # 2. Sửa STRUCTURAL trong chế độ Two-tier -> Pha 1 cập nhật nút ngay, hẹn Pha 2 (30 s)
        _write(proj_dir, "a.py", "def alpha():\n    return 1\n\ndef newly_added():\n    return alpha()\n")
        res2 = service.refresh(pid, two_tier=True)
        assert res2["status"] == "ok" and res2["change_kind"] == "STRUCTURAL"
        assert res2["global_pending"] is True
        assert pid in service.pending_global_projects()

        # Hủy sạch khi chuyển/đóng dự án -> không còn timer nền nào treo
        service.cancel_watch(pid, wait=True)
        assert service.is_global_pending(pid) is False

        # 3. Flush thủ công Pha 2 toàn cục chạy sạch và cập nhật cộng đồng/luồng
        g = service.flush_global(pid)
        assert g["status"] == "ok" and g["communities"] >= 1
    finally:
        service.shutdown(timeout=5.0)
        jobs.shutdown()
        bus.close()
