"""Kiểm thử nhập runtime trace tùy chọn (`indexing/runtime_trace/`, W4.4)."""
from __future__ import annotations

import json
import threading
from pathlib import Path

import pytest

from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.indexing.runtime_trace import clear_runtime_trace, import_runtime_trace
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore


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

    summary = import_runtime_trace(store, tmp_path, trace_file, opt_in=True)
    assert summary["tested_by_added"] >= 2
    # Cạnh CALLS tĩnh checkout→compute_tax đã có từ lập chỉ mục ở cùng dòng nên runtime không chèn thêm (dedup ở store).
    assert summary["calls_added"] == 0
    assert summary["skipped_blocked"] == 2  # .env và ../outside.py bị chặn

    rows = conn.execute(
        "SELECT loai_canh FROM canh WHERE loai_con = 'runtime_trace'"
    ).fetchall()
    types = {str(r[0]) for r in rows}
    assert "TESTED_BY" in types
    assert "CALLS" not in types

    # Idempotent khi replace=True
    summary2 = import_runtime_trace(store, tmp_path, trace_file, replace=True, opt_in=True)
    assert summary2["edges_added"] == summary["edges_added"]

    # Xóa sạch
    deleted = clear_runtime_trace(store)
    assert deleted == summary["edges_added"]
    assert conn.execute("SELECT COUNT(*) FROM canh WHERE loai_con = 'runtime_trace'").fetchone()[0] == 0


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
        # Ghi riêng số quan sát đầu vào (`matched_calls`) và số cạnh thực sự thêm (`calls_added`).
        # Không dùng số cạnh làm số lượt gọi: cạnh tĩnh cùng vị trí đã có → dedup ở store.
        assert summary["matched_calls"] == 1
        assert summary["calls_added"] == 0
        assert conn.execute(
            "SELECT COUNT(*) FROM canh WHERE loai_con = 'runtime_trace' AND loai_canh = 'CALLS'"
        ).fetchone()[0] == 0
    finally:
        conn.close()


def test_import_coverage_py_contexts(tmp_path: Path) -> None:
    (tmp_path / "calc.py").write_text(
        "def add(a, b):\n    return a + b\n",
        encoding="utf-8",
    )
    (tmp_path / "test_calc.py").write_text(
        "def test_add():\n    assert True\n",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "g.db")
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
    summary = import_runtime_trace(store, tmp_path, cov, opt_in=True)
    assert summary["tested_by_added"] == 1
    assert summary["skipped_blocked"] == 1


def test_import_runtime_trace_rejects_missing_or_bad_json(tmp_path: Path) -> None:
    conn = open_graph_db(tmp_path / "g.db")
    store = GraphStore(conn)
    with pytest.raises(ValueError):
        import_runtime_trace(store, tmp_path, tmp_path / "nope.json", opt_in=True)
