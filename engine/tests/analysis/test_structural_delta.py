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


def _init_git_repo(repo_dir, files: dict[str, str]):
    import subprocess
    from nexgraph_engine.core.subprocesses import safe_git_env

    repo_dir.mkdir(parents=True, exist_ok=True)
    for rel, text in files.items():
        p = repo_dir / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")
    env = safe_git_env()
    for args in (
        ["git", "init"],
        ["git", "config", "user.email", "test@nexgraph.local"],
        ["git", "config", "user.name", "NexGraph Test"],
        ["git", "add", "."],
        ["git", "commit", "-m", "base"],
    ):
        subprocess.run(args, cwd=repo_dir, env=env, check=True, capture_output=True)
    sha = subprocess.run(
        ["git", "rev-parse", "HEAD"], cwd=repo_dir, env=env, check=True, capture_output=True, text=True
    ).stdout.strip()
    return sha


def _make_git_store(tmp_path, repo_dir, files: dict[str, str]) -> GraphStore:
    conn = open_graph_db(tmp_path / "graph_git.db")
    store = GraphStore(conn)
    store.init_project("g04-git", True, project_id="00000000-0000-0000-0000-000000000037")
    run_id = store.begin_run(files_total=len(files))
    for i, rel in enumerate(sorted(files)):
        lang = "python" if rel.endswith(".py") else "typescript"
        store.add_file(run_id, FileRec(rel, lang, len(files[rel]), 1, f"{i + 1:064x}"))
    store.add_nodes([
        Node(file_node_id(rel), NodeKind.FILE, rel.rsplit("/", 1)[-1], rel, file=rel)
        for rel in sorted(files)
    ])
    store.set_run_state(run_id, "hoan_tat", files_done=len(files), files_total=len(files))
    store.commit()
    return store


def test_deleted_symbol_checks_base(tmp_path):
    """G037 G04 Bước 01: Xóa thuần (`addedLines == 0`) vẫn chụp symbol & caller từ base; không báo lỗi nếu caller cũng bị xóa."""
    from nexgraph_engine.analysis.changes.structural_delta import analyze_contract_delta
    from nexgraph_engine.analysis.verify.runner import run_verify

    repo = tmp_path / "repo_pure_del"
    base_files = {
        "svc.py": (
            "def keep():\n"
            "    return 1\n\n"
            "def pay(x):\n"
            "    return x * 2\n"
        ),
        "caller.py": (
            "from svc import pay\n\n"
            "def checkout():\n"
            "    return pay(10)\n"
        ),
    }
    _init_git_repo(repo, base_files)
    store = _make_git_store(tmp_path, repo, base_files)
    try:
        # Head 1: xóa thuần `pay` (`addedLines == 0`), `checkout` vẫn còn gọi `pay`
        (repo / "svc.py").write_text("def keep():\n    return 1\n", encoding="utf-8")

        res = run_verify(store, repo, include_hunks=True)
        assert res["ok"] is False
        assert res["status"] == "fail"
        assert res["structural_delta"]["status"] == "fail"
        assert any(h["added_lines"] == 0 and h["removed_lines"] > 0 for h in res["hunks"])

        data = res["structural_delta"]["data"]
        assert [s["label"] for s in data["removed_symbols"]] == ["pay"]
        assert len(data["dangling_callers"]) == 1
        assert data["dangling_callers"][0]["caller_label"] == "checkout"
        assert data["dangling_callers"][0]["target_label"] == "pay"
        assert len(res["caller_snapshots"]) == 1
        csnap = res["caller_snapshots"][0]
        assert csnap["snapshot_side"] == "base"
        assert csnap["caller_still_exists"] is True
        assert csnap["target_removed"] is True
        assert csnap["pure_deletion"] is True
        assert res["signature_diff"][0]["breaking_kind"] == "removed"

        # Head 2: cả caller `checkout` cũng bị xóa -> không gắn lỗi caller còn tồn tại
        (repo / "caller.py").write_text("def other():\n    return 0\n", encoding="utf-8")
        info_both_del = analyze_contract_delta(store.conn, repo)
        assert info_both_del is not None
        assert info_both_del["delta"]["dangling_callers"] == []
        assert any(c["caller_still_exists"] is False for c in info_both_del["delta"]["caller_snapshots"])
    finally:
        store.conn.close()


def test_signature_contract_arity_keyword_async_and_default_param(tmp_path):
    """G037 G04 Bước 02: pay(x, y) gãy caller pay(x), pay(x, y=0) an toàn, đổi keyword/async gãy."""
    from nexgraph_engine.analysis.verify.runner import run_verify

    repo = tmp_path / "repo_sig"
    base_files = {
        "svc.py": "def pay(x):\n    return x\n",
        "caller.py": (
            "from svc import pay\n\n"
            "def run_pos():\n"
            "    return pay(10)\n\n"
            "def run_kw():\n"
            "    return pay(x=10)\n"
        ),
    }
    _init_git_repo(repo, base_files)
    store = _make_git_store(tmp_path, repo, base_files)
    try:
        # 1. Thêm tham số bắt buộc pay(x, y) -> gãy cả run_pos và run_kw
        (repo / "svc.py").write_text("def pay(x, y):\n    return x + y\n", encoding="utf-8")
        res_break = run_verify(store, repo, files=["svc.py"], include_hunks=True)
        assert res_break["ok"] is False
        assert res_break["structural_delta"]["status"] == "fail"
        sig_break = res_break["signature_diff"][0]
        assert sig_break["breaking_kind"] == "arity_required_added"
        assert sig_break["contract_status"] == "breaking"
        assert sig_break["fail_closed"] is False
        assert len(sig_break["affected_callers"]) == 2

        # 2. Thêm tham số có default pay(x, y=0) -> KHÔNG gãy caller pay(x) / pay(x=10)
        (repo / "svc.py").write_text("def pay(x, y=0):\n    return x + y\n", encoding="utf-8")
        res_safe = run_verify(store, repo, files=["svc.py"], include_hunks=True)
        assert res_safe["structural_delta"]["status"] != "fail"
        sig_safe = res_safe["signature_diff"][0]
        assert sig_safe["breaking_kind"] is None
        assert sig_safe["contract_status"] == "compatible"
        assert sig_safe["fail_closed"] is False
        assert sig_safe["affected_callers"] == []

        # 3. Đổi tên tham số pay(amount) -> gãy caller truyền keyword pay(x=10)
        (repo / "svc.py").write_text("def pay(amount):\n    return amount\n", encoding="utf-8")
        res_kw = run_verify(store, repo, files=["svc.py"], include_hunks=True)
        assert res_kw["structural_delta"]["status"] == "fail"
        assert res_kw["signature_diff"][0]["breaking_kind"] == "keyword_changed"

        # 4. Đổi sang async def pay(x) trong khi caller gọi không await -> gãy async_changed
        (repo / "svc.py").write_text("async def pay(x):\n    return x\n", encoding="utf-8")
        res_async = run_verify(store, repo, files=["svc.py"], include_hunks=True)
        assert res_async["structural_delta"]["status"] == "fail"
        assert res_async["signature_diff"][0]["breaking_kind"] == "async_changed"
    finally:
        store.conn.close()


def test_fail_closed_dynamic_exports_and_spread(tmp_path):
    """G037 G04 (#4063): `__all__.append(...)`, `*args`/`**kwargs`, spread `...args` -> uncertain / fail_closed (không báo xanh)."""
    from nexgraph_engine.analysis.verify.runner import run_verify

    repo = tmp_path / "repo_dyn"
    base_files = {
        "svc.py": "def pay(x):\n    return x\n",
        "caller.py": "from svc import pay\n\ndef run():\n    return pay(1)\n",
        "mod.ts": "export function send(a: string) { return a; }\n",
        "use.ts": "import { send } from './mod';\nexport function go(items: string[]) { return send(items[0]); }\n",
    }
    _init_git_repo(repo, base_files)
    store = _make_git_store(tmp_path, repo, base_files)
    try:
        # 1. __all__.append(...) -> uncertain / fail_closed
        (repo / "svc.py").write_text(
            "__all__ = []\n__all__.append('pay')\n\ndef pay(x):\n    return x\n",
            encoding="utf-8",
        )
        res_all = run_verify(store, repo, files=["svc.py"], lsp_diagnostics=[], include_hunks=True)
        assert res_all["status"] != "pass"
        assert res_all["structural_delta"]["status"] != "pass"
        assert res_all["structural_delta"]["data"]["fail_closed"] is True
        assert any(
            s["breaking_kind"] == "dynamic_export_unknown" and s["fail_closed"] is True
            and s["contract_status"] == "uncertain"
            for s in res_all["signature_diff"]
        )

        # 2. *args / **kwargs -> spread_unknown / fail_closed
        (repo / "svc.py").write_text("def pay(*args, **kwargs):\n    return args\n", encoding="utf-8")
        res_var = run_verify(store, repo, files=["svc.py"], lsp_diagnostics=[], include_hunks=True)
        assert res_var["status"] != "pass"
        assert res_var["structural_delta"]["data"]["fail_closed"] is True
        assert any(
            s["breaking_kind"] == "spread_unknown" and s["fail_closed"] is True
            and s["contract_status"] == "uncertain"
            for s in res_var["signature_diff"]
        )

        # 3. TS spread `...args` -> spread_unknown / fail_closed
        (repo / "mod.ts").write_text("export function send(...args: string[]) { return args[0]; }\n", encoding="utf-8")
        res_ts = run_verify(store, repo, files=["mod.ts"], lsp_diagnostics=[], include_hunks=True)
        assert res_ts["status"] != "pass"
        assert res_ts["structural_delta"]["data"]["fail_closed"] is True
        assert res_ts["signature_diff"][0]["breaking_kind"] == "spread_unknown"
        assert res_ts["signature_diff"][0]["contract_status"] == "uncertain"
    finally:
        store.conn.close()


def test_analyze_contract_delta_fails_closed_on_git_errors_and_unparseable_signatures(tmp_path, monkeypatch):
    """Silent-failure guard: Git lỗi/timeout, thiếu HEAD, git show lỗi, và chữ ký unparseable đều fail-closed."""
    import subprocess
    from types import SimpleNamespace
    from nexgraph_engine.analysis.changes import structural_delta as sd
    from nexgraph_engine.core.subprocesses import safe_git_env

    # 1. Kho Git chưa có commit (thiếu HEAD) -> comparable=False
    empty_sub = tmp_path / "empty_sub"
    empty_sub.mkdir()
    empty_repo = empty_sub / "empty_git"
    empty_repo.mkdir()
    subprocess.run(["git", "init"], cwd=empty_repo, env=safe_git_env(), check=True, capture_output=True)
    store_empty = _make_git_store(empty_sub, empty_repo, {"svc.py": "def pay(x): return x\n"})
    try:
        res_no_head = sd.analyze_contract_delta(store_empty.conn, empty_repo)
        assert res_no_head is not None
        assert res_no_head["comparable"] is False
        assert res_no_head["missing_sides_reason"]
    finally:
        store_empty.conn.close()

    # 2. git diff lỗi/timeout khi files=None -> comparable=False (không trả comparable=True rỗng)
    err_sub = tmp_path / "err_sub"
    err_sub.mkdir()
    repo = err_sub / "git_err_repo"
    base_files = {"svc.py": "def pay(x):\n    return x\n"}
    _init_git_repo(repo, base_files)
    store = _make_git_store(err_sub, repo, base_files)
    try:
        real_run_captured = sd.run_captured

        def fail_diff(argv, *, cwd, timeout, env=None):
            if "diff" in argv:
                return SimpleNamespace(returncode=128, stdout=b"", stderr=b"fatal: diff failed")
            return real_run_captured(argv, cwd=cwd, timeout=timeout, env=env)

        monkeypatch.setattr(sd, "run_captured", fail_diff)
        res_diff_err = sd.analyze_contract_delta(store.conn, repo)
        assert res_diff_err is not None
        assert res_diff_err["comparable"] is False
        assert "git diff" in (res_diff_err["missing_sides_reason"] or "")

        # 3. git show lỗi/timeout -> comparable=False
        def fail_show(argv, *, cwd, timeout, env=None):
            if "show" in argv:
                raise OSError("git show timeout")
            return real_run_captured(argv, cwd=cwd, timeout=timeout, env=env)

        monkeypatch.setattr(sd, "run_captured", fail_show)
        res_show_err = sd.analyze_contract_delta(store.conn, repo, files=["svc.py"])
        assert res_show_err is not None
        assert res_show_err["comparable"] is False
        assert "git show" in (res_show_err["missing_sides_reason"] or "")
    finally:
        store.conn.close()

    # 4. Chữ ký không parse được -> fail_closed=True, contract_status="uncertain" (không so khớp sai max_pos_count=0)
    old_sym = sd.SymbolSnap("svc.py::pay#function", "pay", "pay", "function", "svc.py", 1, 2, "def pay(x)", "fp1")
    bad_sym = sd.SymbolSnap("svc.py::pay#function", "pay", "pay", "function", "svc.py", 1, 2, "not a signature", "fp2")
    caller = sd.CallerSnap("c.py::go#function", "go", "c.py", 2, "svc.py::pay#function", "pay", "svc.py")
    sig_item, affected, is_fc = sd._assess_signature_contract(
        old_sym, bad_sym, [caller], root=None, file_texts={"c.py": "def go():\n    pay(1)\n"}, source=None,
    )
    assert is_fc is True
    assert sig_item["fail_closed"] is True
    assert sig_item["contract_status"] == "uncertain"
    assert sig_item["breaking_kind"] == "unparseable_signature"
    assert affected == []


def test_git_show_batch_checked_multi_file_and_fail_closed(tmp_path, monkeypatch):
    from nexgraph_engine.analysis.changes import structural_delta as sd

    repo = tmp_path / "batch_repo"
    _init_git_repo(repo, {
        "a.py": "def fa():\n    return 1\n",
        "dir with space/b.py": "def fb():\n    return 2\n",
    })
    blobs, err = sd.git_show_batch_checked(repo, "HEAD", ["a.py", "dir with space/b.py", "missing.py"])
    assert err is None
    assert set(blobs.keys()) == {"a.py", "dir with space/b.py"}
    assert b"def fa()" in blobs["a.py"]
    assert b"def fb()" in blobs["dir with space/b.py"]

    def _boom(*args, **kwargs):
        raise OSError("cat-file timeout")

    monkeypatch.setattr(sd, "run_captured", _boom)
    blobs_err, err_msg = sd.git_show_batch_checked(repo, "HEAD", ["a.py", "dir with space/b.py"])
    assert blobs_err == {}
    assert err_msg is not None and "git show" in err_msg
