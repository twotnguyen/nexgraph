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


def test_citation_is_not_proof(tmp_path):
    """G018 J03: 1 trích dẫn có thật trên dòng `order.save()` chỉ chứng minh neo (`anchor_valid=True`),
    KHÔNG được đánh dấu nhận định chưa chứng minh ("đã ghi danh thành công") là `claim_supported=True`.
    """
    from nexgraph_engine.analysis.arch.evidence import evidence_for
    from nexgraph_engine.analysis.policy import SourcePolicy

    (tmp_path / ".gitignore").write_text("secret/\n", encoding="utf-8")
    (tmp_path / "secret").mkdir()
    (tmp_path / "secret" / "token.py").write_text("API_KEY = 'secret'\n", encoding="utf-8")

    (tmp_path / "orders.py").write_text(
        "def checkout(order, user):\n"
        "    order.save()\n"
        "    if order.status == 'PAID':\n"
        "        create_enrollment(user, order)\n",
        encoding="utf-8",
    )
    (tmp_path / "tests").mkdir()
    (tmp_path / "tests" / "test_orders.py").write_text(
        "def test_retry_callback():\n"
        "    assert True\n",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "graph_j03.db")
    try:
        store = GraphStore(conn)
        store.init_project("j03", False, project_id="00000000-0000-0000-0000-000000000018")
        run_id = store.begin_run(files_total=3)
        store.add_file(run_id, FileRec("orders.py", "python", 120, 1, "a" * 64))
        store.add_file(run_id, FileRec("tests/test_orders.py", "python", 50, 1, "b" * 64, is_test=True))
        store.add_file(run_id, FileRec("secret/token.py", "python", 30, 1, "c" * 64))

        fn_checkout = node_id("orders.py", "checkout", NodeKind.FUNCTION)
        fn_save = node_id("orders.py", "save", NodeKind.FUNCTION)
        fn_enroll = node_id("orders.py", "create_enrollment", NodeKind.FUNCTION)
        fn_test_retry = node_id("tests/test_orders.py", "test_retry_callback", NodeKind.TEST)
        store.add_nodes([
            Node(file_node_id("orders.py"), NodeKind.FILE, "orders.py", "orders.py", file="orders.py"),
            Node(file_node_id("tests/test_orders.py"), NodeKind.FILE, "test_orders.py", "tests/test_orders.py",
                 file="tests/test_orders.py", is_test=True),
            Node(file_node_id("secret/token.py"), NodeKind.FILE, "token.py", "secret/token.py", file="secret/token.py"),
            Node(fn_checkout, NodeKind.FUNCTION, "checkout", "checkout", file="orders.py", line_start=1, line_end=4),
            Node(fn_save, NodeKind.FUNCTION, "save", "order.save", file="orders.py", line_start=1, line_end=4),
            Node(fn_enroll, NodeKind.FUNCTION, "create_enrollment", "create_enrollment",
                 file="orders.py", line_start=1, line_end=4),
            Node(fn_test_retry, NodeKind.TEST, "test_retry_callback", "test_retry_callback",
                 file="tests/test_orders.py", line_start=1, line_end=2, is_test=True),
        ])
        store.insert_edges([
            Edge(fn_checkout, fn_save, EdgeType.CALLS, line=2),
            Edge(fn_checkout, fn_enroll, EdgeType.CALLS, line=4, control_label="if"),
            Edge(fn_checkout, fn_test_retry, EdgeType.TESTED_BY, subtype="direct"),
        ])
        store.set_run_state(run_id, "hoan_tat", files_done=3, files_total=3)
        store.commit()

        policy = SourcePolicy(tmp_path)

        # Cùng dòng `order.save()` (dòng 2): nhận định lưu đơn ĐÚNG, nhận định đã ghi danh thành công KHÔNG đủ bằng chứng!
        res = run_verify(
            store,
            tmp_path,
            files=["orders.py"],
            source=policy,
            claims=[
                {
                    "claim_id": "claim-save",
                    "text": "Hàm checkout gọi order.save() để lưu đơn",
                    "citations": [{"file": "orders.py", "line": 2}],
                },
                {
                    "claim_id": "claim-enroll",
                    "text": "Đã ghi danh thành công",
                    "citations": [{"file": "orders.py", "line": 2}],
                },
                {
                    "claim_id": "claim-conditional-enroll",
                    "text": "Đã ghi danh thành công",
                    "citations": [{"file": "orders.py", "line": 4}],
                },
                {
                    "claim_id": "claim-retry-test",
                    "text": "Đã ghi danh thành công",
                    "citations": [{"file": "tests/test_orders.py", "line": 1, "node_id": fn_test_retry}],
                },
                {
                    "claim_id": "claim-contra",
                    "text": "Đơn chưa thanh toán vẫn ghi danh",
                    "citations": [{"file": "orders.py", "line": 3, "role": "contradicting"}],
                },
            ],
        )

        by_id = {c["claim_id"]: c for c in res["claims"]}
        assert by_id["claim-save"]["anchor_valid"] is True
        assert by_id["claim-save"]["claim_role"] == "supporting"
        assert by_id["claim-save"]["claim_supported"] is True
        assert by_id["claim-save"]["question_open"] is False

        # Mốc so sánh G018: {lineExists: true, claimSupported: false, questionOpen: true}
        enroll_res = by_id["claim-enroll"]
        assert enroll_res["anchor_valid"] is True
        assert enroll_res["line_exists"] is True
        assert enroll_res["claim_role"] == "unknown"
        assert enroll_res["claim_supported"] is False
        assert enroll_res["question_open"] is True

        # Nhánh có điều kiện `if order.status == 'PAID'` và test chỉ kiểm gọi lại cũng không chứng minh hoàn tất
        assert by_id["claim-conditional-enroll"]["anchor_valid"] is True
        assert by_id["claim-conditional-enroll"]["claim_supported"] is False
        assert by_id["claim-conditional-enroll"]["question_open"] is True
        assert by_id["claim-retry-test"]["anchor_valid"] is True
        assert by_id["claim-retry-test"]["claim_supported"] is False

        # Phản chứng tách riêng vai trò contradicting
        assert by_id["claim-contra"]["anchor_valid"] is True
        assert by_id["claim-contra"]["claim_role"] == "contradicting"
        assert by_id["claim-contra"]["claim_supported"] is False
        assert by_id["claim-contra"]["question_open"] is True

        summary = res["claim_verification"]
        assert summary["question_open"] is True
        assert summary["claim_supported"] is False
        assert summary["supporting_count"] == 1
        assert summary["contradicting_count"] == 1
        assert summary["unknown_count"] == 3

        # SourcePolicy chặn trích dẫn vào tệp bị .gitignore qua evidence_for
        sec_ev = evidence_for(
            store,
            claim={"claim_id": "c-sec", "text": "API_KEY", "citations": [{"file": "secret/token.py", "line": 1}]},
            root=tmp_path,
            source=policy,
        )
        assert sec_ev["anchor_valid"] is False
        assert sec_ev["claim_role"] == "unknown"
        assert sec_ev["claim_supported"] is False
    finally:
        conn.close()


def test_run_verify_default_keys_unchanged_and_invalid_section_raises(tmp_path):
    """Giữ nguyên tập key JSON mặc định cũ khi không truyền `include_hunks`/`claims`/`sections`."""
    import pytest

    store = _make_store(tmp_path)
    try:
        res = run_verify(store, tmp_path, files=["svc.py"], lsp_diagnostics=[])
        assert set(res.keys()) == {
            "ok",
            "status",
            "elapsed_ms",
            "structural_delta",
            "lsp_diagnostics",
            "architecture_rules",
            "targeted_tests",
            "risk_summary",
        }
        with pytest.raises(ValueError):
            run_verify(store, tmp_path, files=["svc.py"], sections="unknown_section")
    finally:
        store.conn.close()


def test_taint_delta_same_rule_version_and_fail_closed(tmp_path):
    """G037 G04 Bước 03: so sánh taint base vs head dùng cùng version luật G028; fail-closed khi thiếu hoặc lệch scope/version."""
    import subprocess
    from nexgraph_engine.analysis.policy import SourcePolicy
    from nexgraph_engine.analysis.verify.taint_delta import G028_RULE_VERSION, compute_taint_delta
    from nexgraph_engine.core.subprocesses import safe_git_env

    repo = tmp_path / "repo_taint"
    repo.mkdir()
    (repo / ".gitignore").write_text("secret/\n", encoding="utf-8")
    (repo / "secret").mkdir()
    (repo / "secret" / "leak.py").write_text("def x():\n    display(input())\n", encoding="utf-8")
    (repo / "handler.py").write_text(
        "def handle():\n"
        "    raw = input()\n"
        "    safe = clean(raw)\n"
        "    display(safe)\n",
        encoding="utf-8",
    )
    env = safe_git_env()
    for args in (
        ["git", "init"],
        ["git", "config", "user.email", "test@nexgraph.local"],
        ["git", "config", "user.name", "NexGraph Test"],
        ["git", "add", "."],
        ["git", "commit", "-m", "base"],
    ):
        subprocess.run(args, cwd=repo, env=env, check=True, capture_output=True)

    # Head bỏ sanitizer `clean(...)` -> phát hiện đường taint mới qua run_verify
    (repo / "handler.py").write_text(
        "def handle():\n"
        "    raw = input()\n"
        "    safe = raw\n"
        "    display(safe)\n",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "graph_taint.db")
    store = GraphStore(conn)
    try:
        store.init_project("g028-delta", True, project_id="00000000-0000-0000-0000-000000000038")
        rid = store.begin_run(files_total=1)
        store.add_file(rid, FileRec("handler.py", "python", 100, 1, "a" * 64))
        store.add_nodes([Node(file_node_id("handler.py"), NodeKind.FILE, "handler.py", "handler.py", file="handler.py")])
        store.set_run_state(rid, "hoan_tat", files_done=1, files_total=1)
        store.commit()

        policy = SourcePolicy(repo)
        res = run_verify(
            store,
            repo,
            files=["handler.py"],
            sections=["taint_delta"],
            source=policy,
            taint_spec={"sources": ["input"], "sinks": ["display"], "sanitizers": ["clean"]},
        )
        td = res["taint_delta"]
        assert td["comparable"] is True
        assert td["status"] == "ok"
        assert td["rule_version"].startswith(f"{G028_RULE_VERSION}:")
        assert td["verdict_before"] == "NO_FLOW"
        assert td["verdict_after"] == "FOUND"
        assert len(td["new_paths"]) == 1
        assert td["resolved_paths"] == []
        assert len(td["removed_sanitizers"]) == 1
        assert td["removed_sanitizers"][0]["sanitizer"] == "clean"
        assert res["status"] != "pass"

        # Lệch phiên bản luật -> fail-closed
        mismatch_rv = compute_taint_delta(
            store,
            repo,
            sources=["input"],
            sinks=["display"],
            rule_version_base="g028.v1",
            rule_version_head="g028.v2",
        )
        assert mismatch_rv["comparable"] is False
        assert mismatch_rv["status"] == "rule_version_mismatch"
        assert mismatch_rv["new_paths"] == []

        # Khác phạm vi -> fail-closed chưa đối chiếu (kể cả bất đối xứng files_base vs files_head)
        mismatch_scope = compute_taint_delta(
            store,
            repo,
            sources=["input"],
            sinks=["display"],
            scope_base="file",
            scope_head="project",
        )
        assert mismatch_scope["comparable"] is False
        assert mismatch_scope["status"] == "scope_mismatch"

        for fb, fh in ((["handler.py"], None), (None, ["handler.py"]), (["a.py"], ["b.py"])):
            asym_scope = compute_taint_delta(
                store,
                repo,
                sources=["input"],
                sinks=["display"],
                files_base=fb,
                files_head=fh,
            )
            assert asym_scope["comparable"] is False
            assert asym_scope["status"] == "scope_mismatch"

        # Thiếu đặc tả hoặc thiếu base ref -> fail-closed, không tự gán delta bằng 0
        missing_base = compute_taint_delta(
            store,
            repo,
            sources=["input"],
            sinks=["display"],
            base_ref="nonexistent-ref-xyz",
        )
        assert missing_base["comparable"] is False
        assert missing_base["status"] == "missing_base"

        missing_spec = compute_taint_delta(store, repo)
        assert missing_spec["comparable"] is False
        assert missing_spec["status"] == "missing_spec"
    finally:
        conn.close()
