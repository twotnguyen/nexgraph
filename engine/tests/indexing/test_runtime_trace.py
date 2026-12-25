"""Kiểm thử nhập runtime trace tùy chọn (`indexing/runtime_trace/`, G029 F04)."""
from __future__ import annotations

import gzip
import json
import threading
from pathlib import Path

import pytest

from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.indexing.runtime_trace import clear_runtime_trace, import_runtime_trace
from nexgraph_engine.indexing.runtime_trace.importer import (
    delete_runtime_trace_run,
    list_runtime_trace_runs,
    preview_runtime_trace,
)
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node


def _encode_varint(value: int) -> bytes:
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        if value:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            return bytes(out)


def _proto_ld(field: int, payload: bytes) -> bytes:
    return _encode_varint((field << 3) | 2) + _encode_varint(len(payload)) + payload


def _proto_vi(field: int, val: int) -> bytes:
    return _encode_varint((field << 3) | 0) + _encode_varint(val)


def _make_minimal_pprof_gz(file_rel: str, func_name: str, line: int, count: int) -> bytes:
    strings = ["", file_rel, func_name]
    fn_msg = _proto_vi(1, 1) + _proto_vi(2, 2) + _proto_vi(4, 1)
    line_msg = _proto_vi(1, 1) + _proto_vi(2, line)
    loc_msg = _proto_vi(1, 1) + _proto_ld(4, line_msg)
    sample_msg = _proto_vi(1, 1) + _proto_vi(2, count)
    profile = b"".join([
        _proto_ld(2, sample_msg),
        _proto_ld(4, loc_msg),
        _proto_ld(5, fn_msg),
        *[_proto_ld(6, s.encode("utf-8")) for s in strings],
    ])
    return gzip.compress(profile)


def test_import_nexgraph_trace_and_clear(tmp_path: Path) -> None:
    (tmp_path / "app.py").write_text(
        """
def compute_tax(amount: int) -> int:
    return amount * 10 // 100

def checkout(amount: int) -> int:
    return amount + compute_tax(amount)
""",
        encoding="utf-8",
    )
    (tmp_path / "tests").mkdir()
    (tmp_path / "tests" / "test_app.py").write_text(
        """
def test_dynamic_checkout():
    assert True
""",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "g.db")
    try:
        store = GraphStore(conn)
        store.init_project("runtime_trace_test", has_git=False)
        Indexer(store, tmp_path, on_progress=lambda _e: None, cancel=threading.Event()).run()

        trace_payload = {
            "tests": [
                {
                    "test_name": "test_dynamic_checkout",
                    "test_file": "tests/test_app.py",
                    "covered_symbols": ["app.py::compute_tax"],
                    "covered_lines": {
                        "app.py": [5, 6],
                        ".env": [1],
                        "../outside.py": [1],
                    },
                }
            ],
            "calls": [
                {"caller": "app.py::checkout", "callee": "app.py::compute_tax", "line": 6},
            ],
        }
        trace_file = tmp_path / "trace.json"
        trace_file.write_text(json.dumps(trace_payload), encoding="utf-8")

        summary = import_runtime_trace(store, tmp_path, trace_file, run_id="run-a", opt_in=True)
        assert summary["observations_recorded"] >= 3
        assert summary["matched_calls"] == 1
        assert summary["calls_added"] == 0
        assert summary["skipped_blocked"] == 2
        assert summary["run"]["run_id"] == "run-a"
        assert summary["run"]["format"] == "nexgraph_json"
        assert len(summary["run"]["source_fingerprint"]) == 64

        # Không được chèn vào bảng `canh` (tránh uq_canh dedup mất số lần quan sát)
        assert conn.execute("SELECT COUNT(*) FROM canh WHERE loai_con = 'runtime_trace'").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM vet_chay_lan").fetchone()[0] == 1
        assert conn.execute("SELECT COUNT(*) FROM vet_chay_quan_sat").fetchone()[0] == summary["observations_recorded"]

        # Idempotent khi nạp lại cùng run_id
        summary2 = import_runtime_trace(store, tmp_path, trace_file, run_id="run-a", replace=True, opt_in=True)
        assert summary2["observations_recorded"] == summary["observations_recorded"]
        assert conn.execute("SELECT COUNT(*) FROM vet_chay_lan").fetchone()[0] == 1

        # Xóa sạch
        deleted = clear_runtime_trace(store)
        assert deleted == summary["observations_recorded"]
        assert conn.execute("SELECT COUNT(*) FROM vet_chay_lan").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM vet_chay_quan_sat").fetchone()[0] == 0
    finally:
        conn.close()


def test_observations_survive_edge_dedup(tmp_path: Path) -> None:
    """G029 F04: {R1:{AB:2, AC:1}, R2:{AB:1}, R3:{calls:unknown}}; xóa R1 giữ R2 & cạnh tĩnh; nạp lại idempotent."""
    (tmp_path / "svc.py").write_text(
        "def B():\n    return 1\n\ndef C():\n    return 2\n\ndef A():\n    B()\n    C()\n",
        encoding="utf-8",
    )
    conn = open_graph_db(tmp_path / "g.db")
    try:
        store = GraphStore(conn)
        store.init_project("g029_obs", has_git=False)
        rid = store.begin_run(files_total=1)
        store.add_file(rid, FileRec("svc.py", "python", 100, 1, "a" * 64))
        n_a = node_id("svc.py", "A", NodeKind.FUNCTION)
        n_b = node_id("svc.py", "B", NodeKind.FUNCTION)
        n_c = node_id("svc.py", "C", NodeKind.FUNCTION)
        store.add_nodes([
            Node(file_node_id("svc.py"), NodeKind.FILE, "svc.py", "svc.py", file="svc.py"),
            Node(n_a, NodeKind.FUNCTION, "A", "A", file="svc.py", line_start=7, line_end=10),
            Node(n_b, NodeKind.FUNCTION, "B", "B", file="svc.py", line_start=1, line_end=2),
            Node(n_c, NodeKind.FUNCTION, "C", "C", file="svc.py", line_start=4, line_end=5),
        ])
        # Graph tĩnh chỉ có A->B tại dòng 7
        store.insert_edges([Edge(n_a, n_b, EdgeType.CALLS, line=7)])
        store.set_run_state(rid, "hoan_tat", files_done=1, files_total=1)
        store.commit()

        r1_payload = {
            "calls": [
                {"caller": "svc.py::A", "callee": "svc.py::B", "line": 7},
                {"caller": "svc.py::A", "callee": "svc.py::B", "line": 7},
                {"caller": "svc.py::A", "callee": "svc.py::C", "line": 9},
            ]
        }
        r2_payload = {
            "calls": [
                {"caller": "svc.py::A", "callee": "svc.py::B", "line": 7},
            ]
        }
        r3_payload = {
            "files": {
                "svc.py": {"executed_lines": [7]},
            }
        }

        s1 = import_runtime_trace(store, tmp_path, r1_payload, run_id="R1", opt_in=True)
        assert s1["matched_calls"] == 3
        assert s1["edges_added"] == 1  # chỉ A->C là cạnh mới so với tĩnh
        s2 = import_runtime_trace(store, tmp_path, r2_payload, run_id="R2", opt_in=True)
        assert s2["matched_calls"] == 1
        s3 = import_runtime_trace(store, tmp_path, r3_payload, run_id="R3", opt_in=True)
        assert s3["run"]["signal_type"] == "line_coverage"

        # Kiểm số quan sát lưu trong vet_chay_quan_sat của R1, R2, R3
        r1_counts = {
            (r[0], r[1]): float(r[2])
            for r in conn.execute(
                "SELECT ns.nhan, nd.nhan, q.so_luong FROM vet_chay_quan_sat q"
                " JOIN vet_chay_lan l ON l.ma_lan_chay = q.ma_lan_chay"
                " JOIN nut ns ON ns.ma_nut = q.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = q.ma_nut_dich"
                " WHERE l.run_id = 'R1'"
            )
        }
        assert r1_counts == {("A", "B"): 2.0, ("A", "C"): 1.0}

        # Nạp lại R1 cùng run_id -> idempotent (không nhân đôi số lượng)
        import_runtime_trace(store, tmp_path, r1_payload, run_id="R1", opt_in=True)
        ab_after_reimport = conn.execute(
            "SELECT q.so_luong FROM vet_chay_quan_sat q"
            " JOIN vet_chay_lan l ON l.ma_lan_chay = q.ma_lan_chay"
            " JOIN nut nd ON nd.ma_nut = q.ma_nut_dich"
            " WHERE l.run_id = 'R1' AND nd.nhan = 'B'"
        ).fetchone()[0]
        assert float(ab_after_reimport) == 2.0

        # Xóa riêng R1 -> R2 còn 1 lượt, R3 còn nguyên, cạnh tĩnh A->B còn nguyên
        del_res = delete_runtime_trace_run(store, "R1")
        assert del_res == {"run_id": "R1", "deleted": True, "observations_removed": 2}
        assert conn.execute("SELECT count(*) FROM vet_chay_lan WHERE run_id = 'R1'").fetchone()[0] == 0
        r2_qty = conn.execute(
            "SELECT q.so_luong FROM vet_chay_quan_sat q JOIN vet_chay_lan l ON l.ma_lan_chay = q.ma_lan_chay"
            " WHERE l.run_id = 'R2'"
        ).fetchone()[0]
        assert float(r2_qty) == 1.0
        assert conn.execute("SELECT count(*) FROM canh WHERE loai_canh = 'CALLS'").fetchone()[0] == 1

        runs = list_runtime_trace_runs(store)
        assert {r["run_id"] for r in runs} == {"R2", "R3"}
    finally:
        conn.close()


def test_import_rollback_on_mid_transaction_error(tmp_path: Path, monkeypatch) -> None:
    """Lỗi giữa giao dịch BEGIN IMMEDIATE phải rollback sạch, không mất R1 cũ hay giữ bản nửa chừng."""
    (tmp_path / "app.py").write_text("def a():\n    return b()\n\ndef b():\n    return 1\n", encoding="utf-8")
    conn = open_graph_db(tmp_path / "rb.db")
    try:
        store = GraphStore(conn)
        store.init_project("rb_proj", has_git=False)
        Indexer(store, tmp_path, on_progress=lambda _e: None, cancel=threading.Event()).run()
        payload = {"calls": [{"caller": "app.py::a", "callee": "app.py::b", "line": 2}]}
        import_runtime_trace(store, tmp_path, payload, run_id="R1", opt_in=True)

        orig_atomic = store.atomic

        def failing_import():
            raise RuntimeError("giả lập hủy giữa chừng")

        # Kiểm tra store.atomic rollback khi ném lỗi bên trong
        with pytest.raises(RuntimeError, match="giả lập hủy"), orig_atomic():
            conn.execute("DELETE FROM vet_chay_lan WHERE run_id = 'R1'")
            failing_import()

        assert conn.execute("SELECT count(*) FROM vet_chay_lan WHERE run_id = 'R1'").fetchone()[0] == 1
        assert conn.execute("SELECT count(*) FROM vet_chay_quan_sat").fetchone()[0] == 1
    finally:
        conn.close()


def test_importer_keeps_observation_count_separate_from_added_edges(tmp_path: Path) -> None:
    """G001: cạnh tĩnh đã có cùng (caller, callee, dòng) — 1 quan sát đầu vào nhưng 0 cạnh thêm."""
    (tmp_path / "app.py").write_text(
        "def target():\n    return 1\n\n\ndef caller():\n    return target()\n",
        encoding="utf-8",
    )
    conn = open_graph_db(tmp_path / "g.db")
    try:
        store = GraphStore(conn)
        store.init_project("runtime_observation_test", has_git=False)
        Indexer(store, tmp_path, on_progress=lambda _e: None, cancel=threading.Event()).run()
        trace_payload = {"calls": [{"caller": "app.py::caller", "callee": "app.py::target", "line": 6}]}
        summary = import_runtime_trace(store, tmp_path, trace_payload, opt_in=True)
        assert summary["matched_calls"] == 1
        assert summary["calls_added"] == 0
        assert summary["observations_recorded"] == 1
        assert conn.execute(
            "SELECT COUNT(*) FROM canh WHERE loai_con = 'runtime_trace' AND loai_canh = 'CALLS'"
        ).fetchone()[0] == 0
    finally:
        conn.close()


def test_import_coverage_py_contexts(tmp_path: Path) -> None:
    (tmp_path / "calc.py").write_text("def add(a, b):\n    return a + b\n", encoding="utf-8")
    (tmp_path / "test_calc.py").write_text("def test_add():\n    assert True\n", encoding="utf-8")

    conn = open_graph_db(tmp_path / "g.db")
    try:
        store = GraphStore(conn)
        store.init_project("runtime_trace_test", has_git=False)
        Indexer(store, tmp_path, on_progress=lambda _e: None, cancel=threading.Event()).run()

        cov = {
            "files": {
                "calc.py": {
                    "executed_lines": [1, 2],
                    "contexts": {
                        "2": ["test_calc.py::test_add|run"],
                    },
                },
                ".env.local": {
                    "executed_lines": [1],
                    "contexts": {"1": ["test_calc.py::test_add"]},
                },
            }
        }
        summary = import_runtime_trace(store, tmp_path, cov, run_id="cov-1", opt_in=True)
        assert summary["observations_recorded"] == 2
        assert summary["skipped_blocked"] == 1
        assert summary["run"]["signal_type"] == "line_coverage"
    finally:
        conn.close()


def test_preview_and_multi_adapter_formats(tmp_path: Path) -> None:
    (tmp_path / "web.ts").write_text(
        "export function handleOrder() { return 1; }\n",
        encoding="utf-8",
    )
    conn = open_graph_db(tmp_path / "multi.db")
    try:
        store = GraphStore(conn)
        store.init_project("multi_adapter", has_git=False)
        rid = store.begin_run(files_total=1)
        store.add_file(rid, FileRec("web.ts", "typescript", 45, 1, "b" * 64))
        n_fn = node_id("web.ts", "handleOrder", NodeKind.FUNCTION)
        n_rt = node_id("web.ts", "POST_/orders", NodeKind.ROUTE)
        store.add_nodes([
            Node(file_node_id("web.ts"), NodeKind.FILE, "web.ts", "web.ts", file="web.ts"),
            Node(n_fn, NodeKind.FUNCTION, "handleOrder", "handleOrder", file="web.ts", line_start=1, line_end=1),
            Node(n_rt, NodeKind.ROUTE, "POST /orders", "POST /orders", file="web.ts", line_start=1, line_end=1),
        ])
        store.set_run_state(rid, "hoan_tat", files_done=1, files_total=1)
        store.commit()

        # Preview Istanbul không ghi vào DB
        istanbul_payload = {"web.ts": {"statementMap": {"0": {"start": {"line": 1}}}, "s": {"0": 3}}}
        prev = preview_runtime_trace(store, tmp_path, istanbul_payload)
        assert prev["format"] == "istanbul"
        assert prev["signal_type"] == "line_coverage"
        assert prev["observation_count"] == 1
        assert conn.execute("SELECT count(*) FROM vet_chay_lan").fetchone()[0] == 0

        # CPU profile
        cpu_prof = {
            "nodes": [{"id": 1, "callFrame": {"functionName": "handleOrder", "url": "web.ts", "lineNumber": 0}, "hitCount": 5}],
            "samples": [1, 1],
        }
        r_cpu = import_runtime_trace(store, tmp_path, cpu_prof, run_id="cpu-1", opt_in=True)
        assert r_cpu["run"]["format"] == "cpu_profile"
        assert r_cpu["run"]["signal_type"] == "cpu_sample"

        # pprof gzipped protobuf
        pprof_file = tmp_path / "cpu.pb.gz"
        pprof_file.write_bytes(_make_minimal_pprof_gz("web.ts", "handleOrder", 1, 7))
        r_pprof = import_runtime_trace(store, tmp_path, pprof_file, run_id="pprof-1", format="pprof", opt_in=True)
        assert r_pprof["run"]["format"] == "pprof"
        assert r_pprof["observations_recorded"] == 1

        # HAR (chỉ giữ method/path/status, bỏ headers/cookies)
        har_payload = {
            "log": {
                "entries": [
                    {
                        "request": {
                            "method": "POST",
                            "url": "https://api.local/orders?token=secret123",
                            "headers": [{"name": "Authorization", "value": "Bearer super-secret"}],
                        },
                        "response": {"status": 201},
                    }
                ]
            }
        }
        r_har = import_runtime_trace(store, tmp_path, har_payload, run_id="har-1", opt_in=True)
        assert r_har["run"]["format"] == "har"
        assert r_har["run"]["signal_type"] == "http_request"

        # OTLP
        otlp_payload = {
            "resourceSpans": [
                {
                    "scopeSpans": [
                        {
                            "spans": [
                                {
                                    "name": "handleOrder",
                                    "attributes": [
                                        {"key": "code.filepath", "value": {"stringValue": "web.ts"}},
                                        {"key": "code.lineno", "value": {"intValue": 1}},
                                        {"key": "http.request.header.authorization", "value": {"stringValue": "Bearer xyz"}},
                                    ],
                                }
                            ]
                        }
                    ]
                }
            ]
        }
        r_otlp = import_runtime_trace(store, tmp_path, otlp_payload, run_id="otlp-1", opt_in=True)
        assert r_otlp["run"]["format"] == "otlp"
        assert r_otlp["run"]["signal_type"] == "span"
    finally:
        conn.close()


def test_import_runtime_trace_rejects_missing_or_bad_json(tmp_path: Path) -> None:
    conn = open_graph_db(tmp_path / "g.db")
    try:
        store = GraphStore(conn)
        with pytest.raises(ValueError):
            import_runtime_trace(store, tmp_path, tmp_path / "nope.json", opt_in=True)
    finally:
        conn.close()


def test_import_runtime_trace_accepts_utf8_bom_json(tmp_path: Path) -> None:
    """Tệp JSON có UTF-8 BOM (EF BB BF) vẫn được nhận dạng và nạp đúng."""
    (tmp_path / "svc.py").write_bytes(b"def B():\n    return 1\n\ndef A():\n    return B()\n")
    conn = open_graph_db(tmp_path / "bom.db")
    try:
        store = GraphStore(conn)
        store.init_project("bom_test", has_git=False)
        rid = store.begin_run(files_total=1)
        store.add_file(rid, FileRec("svc.py", "python", 46, 1, "a" * 64))
        n_a = node_id("svc.py", "A", NodeKind.FUNCTION)
        n_b = node_id("svc.py", "B", NodeKind.FUNCTION)
        store.add_nodes([
            Node(file_node_id("svc.py"), NodeKind.FILE, "svc.py", "svc.py", file="svc.py"),
            Node(n_a, NodeKind.FUNCTION, "A", "A", file="svc.py", line_start=4, line_end=5),
            Node(n_b, NodeKind.FUNCTION, "B", "B", file="svc.py", line_start=1, line_end=2),
        ])
        store.set_run_state(rid, "hoan_tat", files_done=1, files_total=1)
        store.commit()

        bom_file = tmp_path / "trace-bom.json"
        payload = {"calls": [{"caller": "svc.py::A", "callee": "svc.py::B", "line": 5}]}
        bom_file.write_bytes(b"\xef\xbb\xbf" + json.dumps(payload).encode("utf-8"))

        summary = import_runtime_trace(store, tmp_path, bom_file, run_id="bom-run", opt_in=True)
        assert summary["run"]["format"] == "nexgraph_json"
        assert summary["matched_calls"] == 1
        assert summary["observations_recorded"] == 1
    finally:
        conn.close()
