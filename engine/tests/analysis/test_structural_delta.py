"""Wave 2 W2.2 tests: Structural Delta (6 cases incl. Guards #3232, #3246, cycle delta, < 50 ms)."""
from __future__ import annotations

from nexgraph_engine.analysis.arch.cycles import import_cycles
from nexgraph_engine.analysis.changes.structural_delta import capture_file_snapshots, diff_snapshots
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node


def _build_base(tmp_path) -> GraphStore:
    conn = open_graph_db(tmp_path / "graph.db")
    store = GraphStore(conn)
    store.init_project("delta", False, project_id="00000000-0000-0000-0000-000000000022")
    run_id = store.begin_run(files_total=3)
    for idx, rel in enumerate(("svc.py", "caller.py", "helper.py")):
        store.add_file(run_id, FileRec(rel, "python", 100, 1, f"{idx}" * 64))
    store.add_nodes([
        Node(file_node_id("svc.py"), NodeKind.FILE, "svc.py", "svc.py", file="svc.py"),
        Node(file_node_id("caller.py"), NodeKind.FILE, "caller.py", "caller.py", file="caller.py"),
        Node(file_node_id("helper.py"), NodeKind.FILE, "helper.py", "helper.py", file="helper.py"),
        Node(
            node_id("svc.py", "compute", NodeKind.FUNCTION),
            NodeKind.FUNCTION,
            "compute",
            "compute",
            file="svc.py",
            line_start=1,
            line_end=5,
            signature="def compute(x: int) -> int",
        ),
        Node(
            node_id("caller.py", "run", NodeKind.FUNCTION),
            NodeKind.FUNCTION,
            "run",
            "run",
            file="caller.py",
            line_start=1,
            line_end=5,
            signature="def run() -> int",
        ),
        Node(
            node_id("helper.py", "aux", NodeKind.FUNCTION),
            NodeKind.FUNCTION,
            "aux",
            "aux",
            file="helper.py",
            line_start=1,
            line_end=4,
            signature="def aux(v: int) -> int",
        ),
    ])
    store.insert_edges([
        Edge(file_node_id("caller.py"), file_node_id("svc.py"), EdgeType.IMPORTS, line=1),
        Edge(node_id("caller.py", "run", NodeKind.FUNCTION), node_id("svc.py", "compute", NodeKind.FUNCTION), EdgeType.CALLS, line=2),
        Edge(node_id("svc.py", "compute", NodeKind.FUNCTION), node_id("helper.py", "aux", NodeKind.FUNCTION), EdgeType.CALLS, line=3),
    ])
    store.set_run_state(run_id, "hoan_tat", files_done=3, files_total=3)
    store.commit()
    return store


def test_case_1_removed_symbol_and_dangling_caller(tmp_path):
    store = _build_base(tmp_path)
    before = capture_file_snapshots(store.conn, ["svc.py"])
    store.conn.execute("DELETE FROM nut WHERE id_nut = ?", (node_id("svc.py", "compute", NodeKind.FUNCTION),))
    store.commit()
    after = capture_file_snapshots(store.conn, ["svc.py"])

    delta = diff_snapshots(before, after, ["svc.py"], after_conn=store.conn)
    assert [s["label"] for s in delta.removed_symbols] == ["compute"]
    assert len(delta.dangling_callers) == 1
    assert delta.dangling_callers[0]["caller_label"] == "run"
    assert delta.dangling_callers[0]["target_label"] == "compute"
    assert delta.elapsed_ms < 50.0


def test_case_2_renamed_symbol_and_case_3_alias_guard_3246(tmp_path):
    store = _build_base(tmp_path)
    before = capture_file_snapshots(store.conn, ["svc.py"])

    # Rename compute -> compute_v2 preserving same kind, signature params, span, and outgoing call to aux
    old_id = node_id("svc.py", "compute", NodeKind.FUNCTION)
    new_id = node_id("svc.py", "compute_v2", NodeKind.FUNCTION)
    store.conn.execute("DELETE FROM nut WHERE id_nut = ?", (old_id,))
    store.add_nodes([
        Node(
            new_id,
            NodeKind.FUNCTION,
            "compute_v2",
            "compute_v2",
            file="svc.py",
            line_start=1,
            line_end=5,
            signature="def compute_v2(x: int) -> int",
        )
    ])
    store.insert_edges([
        Edge(new_id, node_id("helper.py", "aux", NodeKind.FUNCTION), EdgeType.CALLS, line=3),
    ])
    store.commit()
    after = capture_file_snapshots(store.conn, ["svc.py"])

    # Without alias -> flagged as renamed + dangling caller
    delta_no_alias = diff_snapshots(before, after, ["svc.py"], after_conn=store.conn)
    assert delta_no_alias.removed_symbols == []
    assert len(delta_no_alias.renamed_symbols) == 1
    assert delta_no_alias.renamed_symbols[0]["old_label"] == "compute"
    assert delta_no_alias.renamed_symbols[0]["new_label"] == "compute_v2"
    assert len(delta_no_alias.dangling_callers) == 1

    # Guard #3246: alias `compute = compute_v2` suppresses dangling caller
    delta_with_alias = diff_snapshots(
        before,
        after,
        ["svc.py"],
        after_conn=store.conn,
        file_texts={"svc.py": "def compute_v2(x: int) -> int:\n    return aux(x)\n\ncompute = compute_v2\n"},
    )
    assert len(delta_with_alias.renamed_symbols) == 1
    assert delta_with_alias.dangling_callers == []

    # Guard #3246 TS re-export alias `export { compute_v2 as compute }`
    delta_ts_alias = diff_snapshots(
        before,
        after,
        ["svc.py"],
        after_conn=store.conn,
        file_texts={"svc.py": "export { compute_v2 as compute };\n"},
    )
    assert delta_ts_alias.dangling_callers == []


def test_case_4_signature_change_detected(tmp_path):
    store = _build_base(tmp_path)
    before = capture_file_snapshots(store.conn, ["svc.py"])
    store.conn.execute(
        "UPDATE nut SET chu_ky = ? WHERE id_nut = ?",
        ("def compute(x: int, strict: bool) -> int", node_id("svc.py", "compute", NodeKind.FUNCTION)),
    )
    store.commit()
    after = capture_file_snapshots(store.conn, ["svc.py"])

    delta = diff_snapshots(before, after, ["svc.py"], after_conn=store.conn)
    assert len(delta.signature_changes) == 1
    assert delta.signature_changes[0]["old_signature"] == "def compute(x: int) -> int"
    assert delta.signature_changes[0]["new_signature"] == "def compute(x: int, strict: bool) -> int"


def test_case_5_parse_error_guard_3232_suppresses_false_positives(tmp_path):
    store = _build_base(tmp_path)
    before = capture_file_snapshots(store.conn, ["svc.py"])
    # Simulate broken syntax: symbols disappear and parse_unusable recorded in loi_phan_tich
    store.conn.execute("DELETE FROM nut WHERE id_nut = ?", (node_id("svc.py", "compute", NodeKind.FUNCTION),))
    store.add_file_error("svc.py", "parse_unusable", "SyntaxError at line 2")
    store.commit()
    after = capture_file_snapshots(store.conn, ["svc.py"])

    delta = diff_snapshots(before, after, ["svc.py"], after_conn=store.conn)
    assert delta.suppressed_files == ["svc.py"]
    assert len(delta.parse_errors) == 1
    assert delta.parse_errors[0]["kind"] == "parse_unusable"
    # Guard #3232: zero false-positive removed symbols or dangling callers!
    assert delta.removed_symbols == []
    assert delta.dangling_callers == []


def test_case_6_new_import_cycle_delta_and_dangling_importer(tmp_path):
    store = _build_base(tmp_path)
    before = capture_file_snapshots(store.conn, ["svc.py", "helper.py"])
    before_cycles = import_cycles(store.conn)["cycles"]
    assert before_cycles == []

    # Introduce a new import cycle svc.py -> caller.py (caller.py already imports svc.py)
    store.insert_edges([
        Edge(file_node_id("svc.py"), file_node_id("caller.py"), EdgeType.IMPORTS, line=1),
    ])
    # Delete helper.py after adding an importer first
    store.insert_edges([Edge(file_node_id("svc.py"), file_node_id("helper.py"), EdgeType.IMPORTS, line=1)])
    store.commit()
    before_del = capture_file_snapshots(store.conn, ["helper.py"])
    store.conn.execute("DELETE FROM tep WHERE duong_dan_tuong_doi = 'helper.py'")
    store.commit()

    after = capture_file_snapshots(store.conn, ["svc.py", "helper.py"])
    delta = diff_snapshots(
        {**before, **before_del},
        after,
        ["svc.py", "helper.py"],
        after_conn=store.conn,
        before_cycles=before_cycles,
    )
    assert len(delta.new_import_cycles) == 1
    assert delta.new_import_cycles[0]["files"] == ["caller.py", "svc.py"]
    assert len(delta.dangling_importers) == 1
    assert delta.dangling_importers[0]["importer_file"] == "svc.py"
    assert delta.dangling_importers[0]["target_file"] == "helper.py"


def test_live_delta_only_reports_imports_on_changed_lines(tmp_path):
    from nexgraph_engine.analysis.changes.model import FileChange
    from nexgraph_engine.analysis.changes.structural_delta import fallback_live_delta

    store = _build_base(tmp_path)
    store.conn.execute(
        "INSERT INTO tham_chieu_chua_phan_giai (ma_nut_nguon, ten_tham_chieu, loai_tham_chieu, dong, cot, trang_thai)"
        " SELECT ma_nut, 'ref_nestjs_common', 'IMPORTS', 1, 1, 'that_bai' FROM nut WHERE id_nut = ?",
        (file_node_id("svc.py"),),
    )
    for line, expected in [(21, 0), (1, 1)]:
        change = FileChange("svc.py", "M", ranges=[(line, line)])
        assert len(fallback_live_delta(store.conn, [change]).dangling_importers) == expected


def test_git_show_bytes_uses_no_textconv_and_rejects_null_byte_paths(tmp_path, monkeypatch):
    """G016: _git_show_bytes chèn --no-textconv + 1 lần --no-optional-locks, và từ chối NUL byte an toàn."""
    from types import SimpleNamespace
    from nexgraph_engine.analysis.changes import structural_delta as sd

    root = tmp_path / "repo"
    (root / ".git").mkdir(parents=True)
    captured_cmds: list[list[str]] = []

    def fake_run_captured(argv, *, cwd, timeout, env=None):
        captured_cmds.append(list(argv))
        return SimpleNamespace(returncode=0, stdout=b"def ok():\n    return 1\n", stderr=b"")

    monkeypatch.setattr(sd, "run_captured", fake_run_captured)

    out = sd._git_show_bytes(root, "HEAD", "src/app.py")
    assert out == b"def ok():\n    return 1\n"
    assert len(captured_cmds) == 1
    cmd = captured_cmds[0]
    assert "--no-textconv" in cmd
    assert cmd.count("--no-optional-locks") == 1
    assert cmd.index("show") < cmd.index("--no-textconv") < cmd.index("HEAD:src/app.py")

    # NUL byte trong đường dẫn phải bị từ chối trước khi gọi subprocess.run
    assert sd._normalize_rel_file("src/a\x00b.py") == ""
    assert sd._git_show_bytes(root, "HEAD", "src/a\x00b.py") is None
    assert len(captured_cmds) == 1

    store = _build_base(tmp_path)
    try:
        res = sd.resolve_historical_cursor(store.conn, file="src/a\x00b.py", line=1, side="left", root=root)
        assert res.found is False
        assert res.source_kind == "missing"
    finally:
        store.conn.close()
