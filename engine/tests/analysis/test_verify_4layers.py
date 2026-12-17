"""Wave 2 W2.2/2D tests: 4-layer deterministic verification runner and `POST /v1/projects/{id}/verify`."""
from __future__ import annotations

from nexgraph_engine.analysis.changes.structural_delta import capture_file_snapshots
from nexgraph_engine.analysis.verify.runner import run_verify
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node


def _make_store(tmp_path) -> GraphStore:
    conn = open_graph_db(tmp_path / "graph.db")
    store = GraphStore(conn)
    store.init_project("verify", False, project_id="00000000-0000-0000-0000-000000000024")
    run_id = store.begin_run(files_total=3)
    for idx, (rel, is_t) in enumerate([("svc.py", False), ("api.py", False), ("tests/test_svc.py", True)]):
        store.add_file(run_id, FileRec(rel, "python", 100, 1, f"{idx}" * 64, is_test=is_t))
    fn_svc = node_id("svc.py", "calc", NodeKind.FUNCTION)
    fn_api = node_id("api.py", "endpoint", NodeKind.FUNCTION)
    fn_test = node_id("tests/test_svc.py", "test_calc", NodeKind.TEST)
    store.add_nodes([
        Node(file_node_id("svc.py"), NodeKind.FILE, "svc.py", "svc.py", file="svc.py"),
        Node(file_node_id("api.py"), NodeKind.FILE, "api.py", "api.py", file="api.py"),
        Node(file_node_id("tests/test_svc.py"), NodeKind.FILE, "test_svc.py", "tests/test_svc.py", file="tests/test_svc.py", is_test=True),
        Node(fn_svc, NodeKind.FUNCTION, "calc", "calc", file="svc.py", line_start=1, line_end=5),
        Node(fn_api, NodeKind.FUNCTION, "endpoint", "endpoint", file="api.py", line_start=1, line_end=5),
        Node(fn_test, NodeKind.TEST, "test_calc", "test_calc", file="tests/test_svc.py", line_start=1, line_end=5, is_test=True),
    ])
    store.insert_edges([
        Edge(file_node_id("api.py"), file_node_id("svc.py"), EdgeType.IMPORTS, line=1),
        Edge(fn_api, fn_svc, EdgeType.CALLS, line=2),
        Edge(fn_svc, fn_test, EdgeType.TESTED_BY, subtype="direct"),
    ])
    store.set_run_state(run_id, "hoan_tat", files_done=3, files_total=3)
    store.commit()
    return store


def test_run_verify_all_four_layers_pass_warn_fail(tmp_path):
    store = _make_store(tmp_path)

    # Clean pass with LSP pass & covered test
    res = run_verify(store, tmp_path, files=["svc.py"], lsp_diagnostics=[])
    assert res["ok"] is True
    assert res["status"] == "pass"
    assert res["elapsed_ms"] < 5000.0
    assert res["structural_delta"]["status"] == "pass"
    assert res["lsp_diagnostics"]["status"] == "pass"
    assert res["architecture_rules"]["status"] == "pass"
    assert res["targeted_tests"]["status"] == "pass"
    assert [t["label"] for t in res["targeted_tests"]["tests"]] == ["test_calc"]
    assert res["targeted_tests"]["test_gaps"] == []
    assert res["risk_summary"]["level"] in ("LOW", "MEDIUM", "HIGH", "CRITICAL")

    # Layer 2 LSP error triggers fail
    res_lsp_err = run_verify(
        store,
        tmp_path,
        files=["svc.py"],
        lsp_diagnostics=[{"file": "svc.py", "line": 2, "severity": "error", "message": "Undefined var", "source": "pyright"}],
    )
    assert res_lsp_err["ok"] is False
    assert res_lsp_err["status"] == "fail"
    assert res_lsp_err["lsp_diagnostics"]["status"] == "fail"
    assert res_lsp_err["lsp_diagnostics"]["error_count"] == 1

    # Layer 1 dangling caller + Layer 3 new cycle triggers fail
    before = capture_file_snapshots(store.conn, ["svc.py"])
    store.conn.execute("DELETE FROM nut WHERE id_nut = ?", (node_id("svc.py", "calc", NodeKind.FUNCTION),))
    store.insert_edges([Edge(file_node_id("svc.py"), file_node_id("api.py"), EdgeType.IMPORTS, line=1)])
    store.commit()

    res_broken = run_verify(store, tmp_path, files=["svc.py"], before_snapshots=before)
    assert res_broken["ok"] is False
    assert res_broken["structural_delta"]["status"] == "fail"
    assert len(res_broken["structural_delta"]["data"]["dangling_callers"]) == 1
    assert res_broken["architecture_rules"]["status"] == "fail"
    assert len(res_broken["architecture_rules"]["new_cycles"]) == 1
    assert res_broken["lsp_diagnostics"]["status"] == "skipped"


def test_verify_http_endpoint_and_source_policy(api, copy_fixture):
    root = copy_fixture("py_mini")
    proj = api.open(root)
    pid = proj["project_id"]
    assert api.index(pid)["state"] == "done"

    r = api.post(
        f"/v1/projects/{pid}/verify",
        json={
            "files": ["app.py"],
            "lsp_diagnostics": [
                {"file": "app.py", "line": 1, "severity": "warning", "message": "Unused import", "source": "ruff"},
            ],
        },
    )
    assert r.status_code == 200
    body = r.json()
    assert set(body) >= {
        "ok",
        "status",
        "elapsed_ms",
        "structural_delta",
        "lsp_diagnostics",
        "architecture_rules",
        "targeted_tests",
        "risk_summary",
    }
    assert body["lsp_diagnostics"]["warning_count"] == 1
    assert body["status"] in ("warn", "fail")


def test_verify_accepts_numeric_ts_lsp_diagnostic_codes_and_normalizes_to_str(api, copy_fixture, tmp_path):
    """P1-03 (UX-O1): TS LSP phát mã lỗi dạng số (vd 2307); `/verify` và `run_verify` phải chấp nhận và chuẩn hoá về chuỗi."""
    store = _make_store(tmp_path)
    try:
        direct = run_verify(
            store,
            tmp_path,
            files=["svc.py"],
            lsp_diagnostics=[
                {"file": "svc.py", "line": 3, "severity": "error", "message": "Cannot find module", "source": "ts", "code": 2307},
                {"file": "svc.py", "line": 4, "severity": "warning", "message": "Zero code", "source": "ts", "code": 0},
                {"file": "svc.py", "line": 5, "severity": "info", "message": "No code", "source": "ts", "code": None},
            ],
        )
        assert [it["code"] for it in direct["lsp_diagnostics"]["items"]] == ["2307", "0", None]
    finally:
        store.conn.close()

    root = copy_fixture("py_mini")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    r = api.post(
        f"/v1/projects/{pid}/verify",
        json={
            "files": ["app.py"],
            "lsp_diagnostics": [
                {"file": "app.py", "line": 1, "severity": "error", "message": "Cannot find module './x'", "source": "ts", "code": 2307},
                {"file": "app.py", "line": 2, "severity": "warning", "message": "Zero code edge case", "source": "ts", "code": 0},
                {"file": "app.py", "line": 3, "severity": "warning", "message": "String code", "source": "eslint", "code": "no-unused-vars"},
                {"file": "app.py", "line": 4, "severity": "info", "message": "Null code", "source": "ts", "code": None},
                {"file": "app.py", "line": 5, "severity": "hint", "message": "Omitted code", "source": "ts"},
            ],
        },
    )
    assert r.status_code == 200, r.text
    lsp = r.json()["lsp_diagnostics"]
    assert lsp["status"] == "fail"
    assert lsp["error_count"] == 1
    assert lsp["warning_count"] == 2
    assert [it["code"] for it in lsp["items"]] == ["2307", "0", "no-unused-vars", None, None]

    # Boolean, float hoặc chuỗi vượt quá 128 ký tự vẫn bị từ chối bằng HTTP 400.
    for bad_code in (True, 23.07, "x" * 129):
        bad = api.post(
            f"/v1/projects/{pid}/verify",
            json={
                "files": ["app.py"],
                "lsp_diagnostics": [
                    {"file": "app.py", "line": 1, "severity": "error", "message": "Invalid code", "code": bad_code},
                ],
            },
        )
        assert bad.status_code == 400, (bad_code, bad.status_code, bad.text)
