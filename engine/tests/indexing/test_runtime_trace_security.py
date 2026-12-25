"""Kiểm soát bảo mật của threat model cho runtime trace (G029 F04/F05)."""
from __future__ import annotations

import gzip
import json
import zipfile
from pathlib import Path

import pytest

from nexgraph_engine.indexing.runtime_trace import import_runtime_trace
from nexgraph_engine.indexing.runtime_trace.importer import (
    MAX_TRACE_BYTES,
    MAX_TRACE_DEPTH,
    RuntimeTraceOptInError,
    RuntimeTraceParseError,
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


def _runtime_observations(store) -> int:
    return int(store.conn.execute("SELECT count(*) FROM vet_chay_quan_sat").fetchone()[0])


def test_import_requires_explicit_opt_in(tmp_path: Path, index_project):
    root = _project(tmp_path / "proj")
    store, _res, _ = index_project(root)
    trace = root / "trace.json"
    trace.write_text(json.dumps(_trace()), encoding="utf-8")
    with pytest.raises(RuntimeTraceOptInError):
        import_runtime_trace(store, root, trace)
    with pytest.raises(ValueError):
        import_runtime_trace(store, root, trace, opt_in=False)
    assert _runtime_observations(store) == 0
    assert int(store.conn.execute("SELECT count(*) FROM vet_chay_lan").fetchone()[0]) == 0
    assert import_runtime_trace(store, root, trace, opt_in=True)["observations_recorded"] >= 1


def test_trace_file_over_size_limit_rejected(tmp_path: Path, index_project, monkeypatch):
    root = _project(tmp_path / "proj")
    store, _res, _ = index_project(root)
    trace = root / "trace-big.json"
    trace.write_text(json.dumps(_trace()), encoding="utf-8")
    monkeypatch.setattr("nexgraph_engine.indexing.runtime_trace.importer.MAX_TRACE_BYTES", 64)
    with pytest.raises(ValueError, match="vượt quá giới hạn"):
        import_runtime_trace(store, root, trace, opt_in=True)
    assert _runtime_observations(store) == 0


def test_payload_over_size_limit_rejected(tmp_path: Path, index_project, monkeypatch):
    root = _project(tmp_path / "proj")
    store, _res, _ = index_project(root)
    payload = {**_trace(), "covered": "x" * 2000}
    monkeypatch.setattr("nexgraph_engine.indexing.runtime_trace.importer.MAX_TRACE_BYTES", 512)
    with pytest.raises(ValueError, match="vượt quá giới hạn"):
        import_runtime_trace(store, root, payload, opt_in=True)
    assert _runtime_observations(store) == 0


def test_trace_path_outside_root_env_or_symlink_rejected(tmp_path: Path, index_project):
    root = _project(tmp_path / "proj")
    store, _res, _ = index_project(root)
    outside = tmp_path / "outside-trace.json"
    outside.write_text(json.dumps(_trace()), encoding="utf-8")
    env_trace = root / ".env"
    env_trace.write_text(json.dumps(_trace()), encoding="utf-8")
    for raw in (outside, "../outside-trace.json", "sub/../../outside-trace.json", ".env", env_trace):
        with pytest.raises(ValueError):
            import_runtime_trace(store, root, raw, opt_in=True)
    link = root / "trace-link.json"
    try:
        link.symlink_to(outside)
    except OSError:
        pytest.skip("môi trường không cho tạo symlink")
    with pytest.raises(ValueError):
        import_runtime_trace(store, root, link, opt_in=True)
    assert _runtime_observations(store) == 0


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
    assert summary["skipped_blocked"] == 5
    rows = store.conn.execute(
        "SELECT COALESCE(ns.id_nut, ''), COALESCE(nd.id_nut, ''), COALESCE(t.duong_dan_tuong_doi, '')"
        " FROM vet_chay_quan_sat q"
        " LEFT JOIN nut ns ON ns.ma_nut = q.ma_nut_nguon"
        " LEFT JOIN nut nd ON nd.ma_nut = q.ma_nut_dich"
        " LEFT JOIN tep t ON t.ma_tep = q.ma_tep"
    ).fetchall()
    assert rows
    assert not any(bad in str(col) for row in rows for col in row for bad in ("shadow", "hosts", "win.ini", "outside.py"))


def test_deep_json_nan_infinity_and_non_object_rejected(tmp_path: Path, index_project):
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

    for bad_name, bad_content in (
        ("nan.json", '{"tests": [], "value": NaN}'),
        ("inf.json", '{"tests": [], "value": Infinity}'),
    ):
        bad_file = root / bad_name
        bad_file.write_text(bad_content, encoding="utf-8")
        with pytest.raises(ValueError):
            import_runtime_trace(store, root, bad_file, opt_in=True)

    with pytest.raises(ValueError):
        import_runtime_trace(store, root, [1, 2], opt_in=True)
    assert _runtime_observations(store) == 0


def test_secret_like_fields_are_dropped_before_processing(tmp_path: Path, index_project):
    root = _project(tmp_path / "proj")
    store, _res, _ = index_project(root)
    secret_values = [
        "ghp_superSecretToken123",
        "sk-live-apiKey456",
        "hunter2-password",
        "Bearer-top-secret",
        "cookie-session-xyz",
    ]
    payload = {
        **_trace(),
        "token": secret_values[0],
        "apiKey": secret_values[1],
        "auth_token": "another-secret",
        "password": secret_values[2],
        "authorization": secret_values[3],
        "nested": {"client_secret": "nested-secret", "cookie": secret_values[4], "env": {"API_KEY": "env-secret"}},
        "headers": [{"name": "Authorization", "value": "Bearer header-secret"}],
    }
    sanitized = _load_trace_payload(root, payload)
    dumped = json.dumps(sanitized, ensure_ascii=False)
    for forbidden in ("token", "apiKey", "password", "authorization", "client_secret", "cookie", "API_KEY"):
        assert forbidden not in sanitized
    for value in (*secret_values, "another-secret", "nested-secret", "env-secret", "header-secret"):
        assert value not in dumped
    summary = import_runtime_trace(store, root, payload, opt_in=True)
    assert summary["matched_tests"] >= 1
    assert all(value not in json.dumps(summary) for value in secret_values)
    assert _runtime_observations(store) >= 1


def test_pragma_trusted_schema_off_is_enforced(tmp_path: Path, index_project) -> None:
    root = _project(tmp_path / "proj")
    store, _res, _ = index_project(root)
    store.conn.execute("PRAGMA trusted_schema = ON")
    assert store.conn.execute("PRAGMA trusted_schema").fetchone()[0] == 1
    import_runtime_trace(store, root, _trace(), opt_in=True)
    assert store.conn.execute("PRAGMA trusted_schema").fetchone()[0] == 0


def test_unrecognized_vs_truncated_classification(tmp_path: Path, index_project) -> None:
    root = _project(tmp_path / "proj")
    store, _res, _ = index_project(root)

    # Truncated JSON
    trunc_json = root / "trunc.json"
    trunc_json.write_text('{"calls": [{"caller": "a"', encoding="utf-8")
    with pytest.raises(RuntimeTraceParseError) as exc_tj:
        import_runtime_trace(store, root, trunc_json, opt_in=True)
    assert exc_tj.value.error_kind == "truncated"

    # Truncated gzip
    gz_full = gzip.compress(json.dumps(_trace()).encode("utf-8"))
    trunc_gz = root / "trunc.json.gz"
    trunc_gz.write_bytes(gz_full[:-6])
    with pytest.raises(RuntimeTraceParseError) as exc_gz:
        import_runtime_trace(store, root, trunc_gz, opt_in=True)
    assert exc_gz.value.error_kind == "truncated"

    # Unrecognized JSON schema
    unk_json = root / "unknown.json"
    unk_json.write_text('{"hello": "world"}', encoding="utf-8")
    with pytest.raises(RuntimeTraceParseError) as exc_unk:
        import_runtime_trace(store, root, unk_json, opt_in=True)
    assert exc_unk.value.error_kind == "unrecognized"

    # Corrupt non-zip binary
    bad_bin = root / "bad.pb"
    bad_bin.write_bytes(b"\x89PNG\r\n\x1a\nnot-a-trace")
    with pytest.raises(RuntimeTraceParseError) as exc_bin:
        import_runtime_trace(store, root, bad_bin, format="pprof", opt_in=True)
    assert exc_bin.value.error_kind == "unrecognized"

    # Valid zip with invalid JSON inside
    bad_zip = root / "bad.zip"
    with zipfile.ZipFile(bad_zip, "w") as zf:
        zf.writestr("trace.json", '{"unknown_key": 1}')
    with pytest.raises(RuntimeTraceParseError) as exc_zip:
        import_runtime_trace(store, root, bad_zip, opt_in=True)
    assert exc_zip.value.error_kind == "unrecognized"


def test_size_limit_constant_is_32_mib() -> None:
    assert MAX_TRACE_BYTES == 32 * 1024 * 1024
    assert MAX_TRACE_DEPTH == 64
