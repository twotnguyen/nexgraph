"""Kiểm soát bảo mật của threat model cho runtime trace (H4, W4.4)."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from nexgraph_engine.indexing.runtime_trace import import_runtime_trace
from nexgraph_engine.indexing.runtime_trace.importer import (
    MAX_TRACE_BYTES,
    MAX_TRACE_DEPTH,
    RuntimeTraceOptInError,
    _load_trace_payload,
)


def _project(root: Path) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    (root / "app.py").write_text(
        "def compute_tax(amount: int) -> int:\n    return amount // 10\n\ndef checkout(amount: int) -> int:\n    return amount + compute_tax(amount)\n",
        encoding="utf-8",
    )
    (root / "tests").mkdir()
    (root / "tests" / "test_app.py").write_text("def test_checkout():\n    assert True\n", encoding="utf-8")
    return root


def _trace() -> dict:
    return {
        "tests": [
            {
                "test_name": "test_checkout",
                "test_file": "tests/test_app.py",
                "covered_symbols": ["app.py::compute_tax"],
            }
        ],
        "calls": [{"caller": "app.py::checkout", "callee": "app.py::compute_tax", "line": 5}],
    }


def _runtime_edges(store) -> int:
    return int(store.conn.execute("SELECT count(*) FROM canh WHERE loai_con = 'runtime_trace'").fetchone()[0])


def test_import_requires_explicit_opt_in(tmp_path: Path, index_project):
    root = _project(tmp_path / "proj")
    store, _res, _ = index_project(root)
    trace = root / "trace.json"
    trace.write_text(json.dumps(_trace()), encoding="utf-8")
    with pytest.raises(RuntimeTraceOptInError):
        import_runtime_trace(store, root, trace)
    with pytest.raises(ValueError):
        import_runtime_trace(store, root, trace, opt_in=False)
    assert _runtime_edges(store) == 0
    assert import_runtime_trace(store, root, trace, opt_in=True)["edges_added"] >= 1


def test_trace_file_over_size_limit_rejected(tmp_path: Path, index_project, monkeypatch):
    root = _project(tmp_path / "proj")
    store, _res, _ = index_project(root)
    trace = root / "trace-big.json"
    trace.write_text(json.dumps(_trace()), encoding="utf-8")
    monkeypatch.setattr("nexgraph_engine.indexing.runtime_trace.importer.MAX_TRACE_BYTES", 64)
    with pytest.raises(ValueError, match="vượt quá giới hạn"):
        import_runtime_trace(store, root, trace, opt_in=True)
    assert _runtime_edges(store) == 0


def test_payload_over_size_limit_rejected(tmp_path: Path, index_project, monkeypatch):
    root = _project(tmp_path / "proj")
    store, _res, _ = index_project(root)
    payload = {**_trace(), "covered": "x" * 2000}
    monkeypatch.setattr("nexgraph_engine.indexing.runtime_trace.importer.MAX_TRACE_BYTES", 512)
    with pytest.raises(ValueError, match="vượt quá giới hạn"):
        import_runtime_trace(store, root, payload, opt_in=True)
    assert _runtime_edges(store) == 0


def test_trace_path_outside_root_or_symlink_rejected(tmp_path: Path, index_project):
    root = _project(tmp_path / "proj")
    store, _res, _ = index_project(root)
    outside = tmp_path / "outside-trace.json"
    outside.write_text(json.dumps(_trace()), encoding="utf-8")
    for raw in (outside, "../outside-trace.json", "sub/../../outside-trace.json"):
        with pytest.raises(ValueError):
            import_runtime_trace(store, root, raw, opt_in=True)
    link = root / "trace-link.json"
    try:
        link.symlink_to(outside)
    except OSError:
        pytest.skip("môi trường không cho tạo symlink")
    with pytest.raises(ValueError):
        import_runtime_trace(store, root, link, opt_in=True)
    assert _runtime_edges(store) == 0


def test_payload_escape_paths_never_resolve_or_persist(tmp_path: Path, index_project):
    root = _project(tmp_path / "proj")
    store, _res, _ = index_project(root)
    payload = {
        "tests": [
            {
                "test_name": "test_checkout",
                "test_file": "tests/test_app.py",
                "covered_lines": {
                    "../../etc/shadow": [1],
                    "/etc/hosts": [1],
                    "C:/Windows/win.ini": [1],
                    "app.py": [1],
                },
            }
        ],
        "calls": [
            {"caller": "../../etc/shadow::x", "callee": "app.py::compute_tax"},
            {"caller": "app.py::checkout", "callee": "../outside.py::secret"},
        ],
    }
    summary = import_runtime_trace(store, root, payload, opt_in=True)
    assert summary["skipped_blocked"] == 3
    rows = store.conn.execute(
        "SELECT s.id_nut, t.id_nut FROM canh c JOIN nut s ON s.ma_nut = c.ma_nut_nguon"
        " JOIN nut t ON t.ma_nut = c.ma_nut_dich WHERE c.loai_con = 'runtime_trace'"
    ).fetchall()
    assert rows
    assert not any(bad in str(row[0]) for row in rows for bad in ("shadow", "hosts", "win.ini"))


def test_deep_json_nan_and_non_object_rejected(tmp_path: Path, index_project):
    root = _project(tmp_path / "proj")
    store, _res, _ = index_project(root)
    deep: dict = {"tests": []}
    node: dict = deep
    for _ in range(MAX_TRACE_DEPTH + 5):
        child: dict = {}
        node["x"] = child
        node = child
    with pytest.raises(ValueError, match="lồng quá"):
        import_runtime_trace(store, root, deep, opt_in=True)
    deep_file = root / "deep.json"
    deep_file.write_text(json.dumps(deep), encoding="utf-8")
    with pytest.raises(ValueError, match="lồng quá"):
        import_runtime_trace(store, root, deep_file, opt_in=True)
    bad_nan = root / "nan.json"
    bad_nan.write_text('{"tests": [], "value": NaN}', encoding="utf-8")
    with pytest.raises(ValueError):
        import_runtime_trace(store, root, bad_nan, opt_in=True)
    with pytest.raises(ValueError):
        import_runtime_trace(store, root, [1, 2], opt_in=True)
    assert _runtime_edges(store) == 0


def test_secret_like_fields_are_dropped_before_processing(tmp_path: Path, index_project):
    root = _project(tmp_path / "proj")
    store, _res, _ = index_project(root)
    secret_values = ["ghp_superSecretToken123", "sk-live-apiKey456", "hunter2-password", "Bearer-top-secret"]
    payload = {
        **_trace(),
        "token": secret_values[0],
        "apiKey": secret_values[1],
        "auth_token": "another-secret",
        "password": secret_values[2],
        "authorization": secret_values[3],
        "nested": {"client_secret": "nested-secret", "cookie": "session-cookie", "env": {"API_KEY": "env-secret"}},
    }
    sanitized = _load_trace_payload(root, payload)
    dumped = json.dumps(sanitized, ensure_ascii=False)
    for forbidden in ("token", "apiKey", "password", "authorization", "client_secret", "cookie", "API_KEY"):
        assert forbidden not in sanitized
    for value in (*secret_values, "another-secret", "nested-secret", "session-cookie", "env-secret"):
        assert value not in dumped
    summary = import_runtime_trace(store, root, payload, opt_in=True)
    assert summary["matched_tests"] >= 1
    assert all(value not in json.dumps(summary) for value in secret_values)
    assert int(store.conn.execute("SELECT count(*) FROM canh WHERE loai_con = 'runtime_trace'").fetchone()[0]) >= 1


def test_size_limit_constant_is_32_mib() -> None:
    assert MAX_TRACE_BYTES == 32 * 1024 * 1024
    assert MAX_TRACE_DEPTH == 64
