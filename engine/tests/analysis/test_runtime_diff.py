"""Kiểm thử đối chiếu runtime vs đồ thị tĩnh (G029 F05) & phân tích traceback đa ngôn ngữ (G029 F06)."""
from __future__ import annotations

import hashlib
from pathlib import Path

from nexgraph_engine.analysis.diagnostics.traceback import investigate_traceback
from nexgraph_engine.analysis.flows.build import rebuild_flows
from nexgraph_engine.analysis.flows.runtime_diff import (
    ALL_DIFF_STATUSES,
    compute_runtime_diff,
    get_run_observations,
    probe_runtime_trace_adapter,
    summarize_call_counts_by_run,
)
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.indexing.runtime_trace import import_runtime_trace
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node


def _setup_diff_fixture(tmp_path: Path, *, commit_sha: str | None = None):
    root = tmp_path / "proj"
    root.mkdir()
    svc_code = (
        "def D():\n"
        "    return 4\n\n"
        "def B():\n"
        "    return D()\n\n"
        "def A():\n"
        "    B()\n"
        "    C()\n\n"
        "def C():\n"
        "    return 3\n"
    )
    svc_bytes = svc_code.encode("utf-8")
    sec_bytes = b"def hidden():\n    return 0\n"
    (root / "svc.py").write_bytes(svc_bytes)
    (root / "secret.py").write_bytes(sec_bytes)
    (root / ".gitignore").write_text("secret.py\n", encoding="utf-8")

    svc_sha = hashlib.sha256(svc_bytes).hexdigest()
    sec_sha = hashlib.sha256(sec_bytes).hexdigest()

    conn = open_graph_db(tmp_path / "diff.db")
    store = GraphStore(conn)
    store.init_project("diff_proj", False)
    rid = store.begin_run(files_total=2, commit_sha=commit_sha)
    st_svc = (root / "svc.py").stat()
    st_sec = (root / "secret.py").stat()
    store.add_file(rid, FileRec("svc.py", "python", st_svc.st_size, int(st_svc.st_mtime), svc_sha))
    store.add_file(rid, FileRec("secret.py", "python", st_sec.st_size, int(st_sec.st_mtime), sec_sha))

    n_a = node_id("svc.py", "A", NodeKind.FUNCTION)
    n_b = node_id("svc.py", "B", NodeKind.FUNCTION)
    n_c = node_id("svc.py", "C", NodeKind.FUNCTION)
    n_d = node_id("svc.py", "D", NodeKind.FUNCTION)
    n_sec = node_id("secret.py", "hidden", NodeKind.FUNCTION)
    store.add_nodes([
        Node(file_node_id("svc.py"), NodeKind.FILE, "svc.py", "svc.py", file="svc.py"),
        Node(file_node_id("secret.py"), NodeKind.FILE, "secret.py", "secret.py", file="secret.py"),
        Node(n_a, NodeKind.FUNCTION, "A", "A", file="svc.py", line_start=7, line_end=10),
        Node(n_b, NodeKind.FUNCTION, "B", "B", file="svc.py", line_start=4, line_end=6),
        Node(n_c, NodeKind.FUNCTION, "C", "C", file="svc.py", line_start=11, line_end=12),
        Node(n_d, NodeKind.FUNCTION, "D", "D", file="svc.py", line_start=1, line_end=2),
        Node(n_sec, NodeKind.FUNCTION, "hidden", "hidden", file="secret.py", line_start=1, line_end=2),
    ])
    store.insert_edges([
        Edge(n_a, n_b, EdgeType.CALLS, line=8),
        Edge(n_b, n_d, EdgeType.CALLS, line=5),
        Edge(n_a, n_sec, EdgeType.CALLS, line=9),
    ])
    store.set_run_state(rid, "hoan_tat", files_done=2, files_total=2)
    store.commit()
    return conn, store, root, {"A": n_a, "B": n_b, "C": n_c, "D": n_d, "sec": n_sec}


def test_runtime_diff_two_way_and_coverage_not_calls(tmp_path: Path) -> None:
    rev = "a" * 40
    conn, store, root, nodes = _setup_diff_fixture(tmp_path, commit_sha=rev)
    try:
        import_runtime_trace(
            store,
            root,
            {
                "calls": [
                    {"caller": "svc.py::A", "callee": "svc.py::B", "line": 8},
                    {"caller": "svc.py::A", "callee": "svc.py::B", "line": 8},
                    {"caller": "svc.py::A", "callee": "svc.py::C", "line": 9},
                ]
            },
            run_id="R1",
            commit_sha=rev,
            opt_in=True,
        )
        import_runtime_trace(
            store,
            root,
            {"calls": [{"caller": "svc.py::A", "callee": "svc.py::B", "line": 8}]},
            run_id="R2",
            commit_sha=rev,
            opt_in=True,
        )
        import_runtime_trace(
            store,
            root,
            {"files": {"svc.py": {"executed_lines": [8]}}},
            run_id="R3",
            commit_sha=rev,
            opt_in=True,
        )

        by_run = summarize_call_counts_by_run(store, source_policy=SourcePolicy(root))
        assert by_run["R1"]["call_counts"][(nodes["A"], nodes["B"])] == 2.0
        assert by_run["R1"]["call_counts"][(nodes["A"], nodes["C"])] == 1.0
        assert by_run["R2"]["call_counts"][(nodes["A"], nodes["B"])] == 1.0
        assert by_run["R3"]["calls_status"] == "unknown"

        # R1 + R2: A->B matched (3 calls), A->C runtime_only (1 call), B->D static_unobserved
        diff_calls = compute_runtime_diff(
            store,
            root,
            run_ids=["R1", "R2"],
            source_policy=SourcePolicy(root),
            working_tree_revision=rev,
        )
        assert set(diff_calls["counts"]) == set(ALL_DIFF_STATUSES)
        items = {(it["source_node_id"], it["target_node_id"], it["status"]): it for it in diff_calls["items"]}
        assert items[(nodes["A"], nodes["B"], "matched")]["observed_value"] == 3.0
        assert items[(nodes["A"], nodes["C"], "runtime_only")]["observed_value"] == 1.0
        assert (nodes["B"], nodes["D"], "static_unobserved") in items
        # SourcePolicy chặn secret.py
        assert all(it["target_node_id"] != nodes["sec"] for it in diff_calls["items"])

        # R3 chỉ có line_coverage: KHÔNG được xác nhận A->B là matched
        diff_cov = compute_runtime_diff(
            store,
            root,
            run_ids=["R3"],
            source_policy=SourcePolicy(root),
            working_tree_revision=rev,
        )
        assert diff_cov["counts"]["matched"] == 0
        assert diff_cov["counts"]["coverage_only"] == 1
        assert diff_cov["counts"]["static_unobserved"] == 2
        cov_item = next(it for it in diff_cov["items"] if it["status"] == "coverage_only")
        assert cov_item["signal_type"] == "line_coverage"
        assert cov_item["unit"] == "lines"
    finally:
        conn.close()


def test_runtime_diff_cpu_sample_unit_and_stale_revision(tmp_path: Path) -> None:
    rev_old = "a" * 40
    rev_new = "b" * 40
    conn, store, root, nodes = _setup_diff_fixture(tmp_path, commit_sha=rev_new)
    try:
        import_runtime_trace(
            store,
            root,
            {"calls": [{"caller": "svc.py::A", "callee": "svc.py::B", "line": 8}]},
            run_id="R-old",
            commit_sha=rev_old,
            opt_in=True,
        )
        import_runtime_trace(
            store,
            root,
            {
                "nodes": [
                    {"id": 1, "callFrame": {"functionName": "B", "url": "svc.py", "lineNumber": 4}, "hitCount": 42}
                ],
                "samples": [1],
            },
            run_id="R-cpu",
            commit_sha=rev_new,
            opt_in=True,
        )

        # Commit khác revision hiện tại -> stale_revision, không tự xác nhận matched
        stale_diff = compute_runtime_diff(
            store,
            root,
            run_ids=["R-old", "R-cpu"],
            source_policy=SourcePolicy(root),
            working_tree_revision=rev_new,
        )
        assert stale_diff["revision_warnings"]
        ab_stale = next(
            it for it in stale_diff["items"] if it["source_node_id"] == nodes["A"] and it["target_node_id"] == nodes["B"]
        )
        assert ab_stale["status"] == "stale_revision"
        assert ab_stale["stale_reason"]

        cpu_item = next(it for it in stale_diff["items"] if it["signal_type"] == "cpu_sample")
        assert cpu_item["unit"] == "samples"
        assert cpu_item["observed_value"] == 42.0
        assert cpu_item["status"] == "runtime_only"

        # Sửa tệp trên đĩa -> biến thành stale_revision dù commit_sha trùng
        (root / "svc.py").write_text("// changed\n" + (root / "svc.py").read_text(encoding="utf-8"), encoding="utf-8")
        disk_stale = compute_runtime_diff(
            store,
            root,
            run_ids=["R-cpu"],
            source_policy=SourcePolicy(root),
            working_tree_revision=rev_new,
        )
        assert disk_stale["counts"]["stale_revision"] == 1

        obs = get_run_observations(store, run_ids=["R-cpu"], source_policy=SourcePolicy(root))
        assert len(obs) == 1 and obs[0]["unit"] == "samples"
    finally:
        conn.close()


def test_runtime_diff_adapter_capabilities_and_probe_errors(tmp_path: Path) -> None:
    conn, store, root, _ = _setup_diff_fixture(tmp_path)
    try:
        diff = compute_runtime_diff(store, root)
        fmts = {a["format"]: a for a in diff["adapters"]}
        assert set(fmts) == {
            "nexgraph_json",
            "coverage_py",
            "istanbul",
            "v8",
            "cpu_profile",
            "pprof",
            "har",
            "otlp",
            "playwright_trace",
        }
        assert fmts["cpu_profile"]["unit"] == "samples"
        assert fmts["coverage_py"]["has_call_stack"] is False

        trunc_file = root / "cut.json"
        trunc_file.write_text('{"files": {"svc.py": ', encoding="utf-8")
        probe_trunc = probe_runtime_trace_adapter(root, trunc_file, format="coverage_py")
        assert probe_trunc["supported"] is False
        assert probe_trunc["error_kind"] == "truncated"

        unk_file = root / "bad.json"
        unk_file.write_text('{"random": 1}', encoding="utf-8")
        probe_unk = probe_runtime_trace_adapter(root, unk_file)
        assert probe_unk["supported"] is False
        assert probe_unk["error_kind"] == "unrecognized"
    finally:
        conn.close()


def test_traceback_multilang_and_separator_truncation_4086(tmp_path: Path) -> None:
    root = tmp_path / "tb_proj"
    (root / "src").mkdir(parents=True)
    files = {
        "src/entry.py": "def start():\n    return work()\n\ndef work():\n    raise RuntimeError('boom')\n",
        "src/handler.ts": "export function handle() {\n  return 1;\n}\n",
        "src/OrderService.java": "class OrderService {\n  void run() {}\n}\n",
        "src/orders.rs": "fn checkout() {\n    panic!(\"err\");\n}\n",
        "src/worker.go": "package main\nfunc run() {}\n",
    }
    for rel, code in files.items():
        (root / rel).write_text(code, encoding="utf-8")

    conn = open_graph_db(tmp_path / "tb.db")
    try:
        store = GraphStore(conn)
        store.init_project("tb_multilang", False)
        rid = store.begin_run(files_total=len(files))
        for i, (rel, code) in enumerate(files.items()):
            lang = {".py": "python", ".ts": "typescript", ".java": "java", ".rs": "rust", ".go": "go"}[Path(rel).suffix]
            store.add_file(rid, FileRec(rel, lang, len(code), 1, f"{i:064x}"))
            store.add_nodes([Node(file_node_id(rel), NodeKind.FILE, Path(rel).name, rel, file=rel)])
        n_start = node_id("src/entry.py", "start", NodeKind.FUNCTION)
        n_work = node_id("src/entry.py", "work", NodeKind.FUNCTION)
        store.add_nodes([
            Node(n_start, NodeKind.FUNCTION, "start", "start", file="src/entry.py", line_start=1, line_end=2),
            Node(n_work, NodeKind.FUNCTION, "work", "work", file="src/entry.py", line_start=4, line_end=5),
        ])
        store.insert_edges([Edge(n_start, n_work, EdgeType.CALLS, line=2)])
        store.set_run_state(rid, "hoan_tat", files_done=len(files), files_total=len(files))
        store.commit()
        assert rebuild_flows(store, root) >= 1

        raw_tb = "\n".join([
            "Traceback (most recent call last):",
            '  File "src/entry.py", line 2, in start',
            "    at handle (src/handler.ts:1:3)",
            "... 42 frames omitted ...",
            "    at com.acme.OrderService.run(OrderService.java:2)",
            "   0: crate::orders::checkout",
            "             at ./src/orders.rs:2:5",
            "example.com/pkg/worker.run(0x1234)",
            "\tsrc/worker.go:2 +0x1a",
            '  File "src/entry.py", line 5, in work',
        ])
        res = investigate_traceback(store, root, raw_tb)
        assert res["separator_truncated"] is True
        assert res["raw_truncated"] is False
        # Giữ nguyên cả khung đầu và khung cuối sau dòng phân cách #4086
        assert len(res["frames"]) == 6
        assert res["frames"][0]["rel_path"] == "src/entry.py"
        assert res["frames"][0]["node_id"] == n_start
        assert res["frames"][1]["rel_path"] == "src/handler.ts"
        assert res["frames"][2]["rel_path"] == "src/OrderService.java"
        assert res["frames"][3]["rel_path"] == "src/orders.rs"
        assert res["frames"][4]["rel_path"] == "src/worker.go"
        assert res["frames"][4]["function_name"] == "example.com/pkg/worker.run"
        assert res["frames"][5]["rel_path"] == "src/entry.py"
        assert res["frames"][5]["node_id"] == n_work
        assert res["linked_flows"]
    finally:
        conn.close()


def test_traceback_basename_ambiguity_source_policy_and_stale(tmp_path: Path) -> None:
    root = tmp_path / "amb_proj"
    (root / "pkg_a").mkdir(parents=True)
    (root / "pkg_b").mkdir(parents=True)
    (root / "pkg_a" / "utils.py").write_bytes(b"def run():\n    return 1\n")
    (root / "pkg_b" / "utils.py").write_bytes(b"def run():\n    return 2\n")
    (root / ".env").write_bytes(b"SECRET=123\n")

    conn = open_graph_db(tmp_path / "amb.db")
    try:
        store = GraphStore(conn)
        store.init_project("amb_proj", False)
        rid = store.begin_run(files_total=3)
        for rel in ("pkg_a/utils.py", "pkg_b/utils.py", ".env"):
            raw_bytes = (root / rel).read_bytes()
            st = (root / rel).stat()
            sha = hashlib.sha256(raw_bytes).hexdigest()
            store.add_file(rid, FileRec(rel, "python", st.st_size, int(st.st_mtime), sha))
            store.add_nodes([Node(file_node_id(rel), NodeKind.FILE, Path(rel).name, rel, file=rel)])
        n_a = node_id("pkg_a/utils.py", "run", NodeKind.FUNCTION)
        n_b = node_id("pkg_b/utils.py", "run", NodeKind.FUNCTION)
        store.add_nodes([
            Node(n_a, NodeKind.FUNCTION, "run", "pkg_a.run", file="pkg_a/utils.py", line_start=1, line_end=2),
            Node(n_b, NodeKind.FUNCTION, "run", "pkg_b.run", file="pkg_b/utils.py", line_start=1, line_end=2),
        ])
        store.add_file_error("pkg_b/utils.py", "parse_partial", '{"error_line": 2, "message": "warn"}')
        store.set_run_state(rid, "hoan_tat", files_done=3, files_total=3)
        store.commit()

        tb_text = "\n".join([
            '  File "utils.py", line 2, in run',
            '  File ".env", line 1, in leak',
            '  File "/etc/passwd", line 1, in outside',
            '  File "../outside.py", line 4, in escape',
        ])
        res = investigate_traceback(store, root, tb_text, source_policy=SourcePolicy(root))
        f0 = res["frames"][0]
        # Hai tệp trùng basename: KHÔNG tự đoán 1
        assert f0["in_project"] is True
        assert f0["ambiguous_basename"] is True
        assert f0["rel_path"] is None
        assert f0["selected_candidate"] is None
        assert [c["file"] for c in f0["candidates"]] == ["pkg_a/utils.py", "pkg_b/utils.py"]
        assert all(c["match_confidence"] == "basename_ambiguous" for c in f0["candidates"])

        # Khung .env và khung ngoài project bị chặn sạch
        for ext_f in res["frames"][1:]:
            assert ext_f["in_project"] is False
            assert ext_f["candidates"] == []
            assert ext_f["rel_path"] is None

        # Khi người dùng chọn rõ candidate pkg_b/utils.py -> nối được node_id và chẩn đoán
        chosen = investigate_traceback(
            store,
            root,
            tb_text,
            source_policy=SourcePolicy(root),
            selected_candidates={0: "pkg_b/utils.py"},
        )
        assert chosen["frames"][0]["rel_path"] == "pkg_b/utils.py"
        assert chosen["frames"][0]["node_id"] == n_b
        assert chosen["frames"][0]["ambiguous_basename"] is False
        assert any(d["file"] == "pkg_b/utils.py" for d in chosen["linked_diagnostics"])
        assert chosen["stale"] is False

        # Đổi mã nguồn trên đĩa -> chuyển sang trạng thái cũ (stale=True)
        (root / "pkg_b" / "utils.py").write_text("# modified\ndef run():\n    return 99\n", encoding="utf-8")
        stale_res = investigate_traceback(
            store,
            root,
            tb_text,
            source_policy=SourcePolicy(root),
            selected_candidates={0: "pkg_b/utils.py"},
        )
        assert stale_res["frames"][0]["stale"] is True
        assert stale_res["stale"] is True
    finally:
        conn.close()
