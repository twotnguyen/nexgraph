"""Kiểm thử Goal G039 (G08): Xem trước tái cấu trúc AST/CST hoàn toàn trong RAM (`ast_rewrite.py`)."""
from __future__ import annotations

import hashlib
import os
from pathlib import Path

import pytest

from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.analysis.query.ast_rewrite import ast_rewrite_preview
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_app_db, open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node


def _snapshot_tree(root: Path) -> dict[str, tuple[int, int, str]]:
    snap: dict[str, tuple[int, int, str]] = {}
    for p in sorted(root.rglob("*")):
        if p.is_symlink() or not p.is_file():
            continue
        st = p.stat()
        snap[p.relative_to(root).as_posix()] = (
            st.st_mtime_ns,
            st.st_size,
            hashlib.sha256(p.read_bytes()).hexdigest(),
        )
    return snap


def _build_project(
    tmp_path: Path,
    files: dict[str, bytes | str],
    *,
    symbols: list[tuple[str, str, NodeKind, int, int]] | None = None,
    edges: list[tuple[str, str, EdgeType, int]] | None = None,
    blocks: dict[str, tuple[int, str]] | None = None,
):
    root = tmp_path / "proj"
    root.mkdir(parents=True, exist_ok=True)
    for rel, content in files.items():
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        raw = content if isinstance(content, bytes) else content.encode("utf-8")
        p.write_bytes(raw)

    db_path = tmp_path / "graph.db"
    conn = open_graph_db(db_path)
    store = GraphStore(conn)
    pid = "00000000-0000-0000-0000-000000000039"
    store.init_project("g039-demo", False, project_id=pid)
    run_id = store.begin_run(files_total=len(files))

    for rel, content in files.items():
        raw = content if isinstance(content, bytes) else content.encode("utf-8")
        ext = Path(rel).suffix.lower()
        lang = {
            ".py": "python",
            ".ts": "typescript",
            ".tsx": "tsx",
            ".js": "javascript",
        }.get(ext, "text")
        store.add_file(
            run_id,
            FileRec(rel, lang, len(raw), 1, hashlib.sha256(raw).hexdigest()),
        )

    if blocks:
        for _, (cid, cname) in sorted({v[0]: v for v in blocks.values()}.items()):
            conn.execute(
                "INSERT INTO khoi_kien_truc (ma_khoi, ten, do_gan_ket) VALUES (?, ?, ?)",
                (cid, cname, 0.9),
            )

    nodes: list[Node] = [
        Node(file_node_id(rel), NodeKind.FILE, Path(rel).name, rel, file=rel)
        for rel in files
    ]
    if symbols:
        for rel, name, kind, ls, le in symbols:
            nodes.append(
                Node(
                    node_id(rel, name, kind),
                    kind,
                    name,
                    f"{rel}::{name}",
                    file=rel,
                    line_start=ls,
                    line_end=le,
                )
            )
    store.add_nodes(nodes)
    if blocks:
        for rel, (cid, _) in blocks.items():
            conn.execute(
                "UPDATE nut SET ma_khoi = ? WHERE ma_tep IN (SELECT ma_tep FROM tep WHERE duong_dan_tuong_doi = ?)",
                (cid, rel),
            )

    if edges:
        store.insert_edges([
            Edge(src, dst, etype, line=ln)
            for src, dst, etype, ln in edges
        ])

    store.set_run_state(run_id, "hoan_tat", files_done=len(files), files_total=len(files))
    store.commit()
    conn.close()
    ro_conn = open_graph_db(db_path, read_only=True)
    return ro_conn, GraphStore(ro_conn), root


def test_rename_dependent_a_b_vs_independent_c_zero_disk_writes_and_crlf_bom(tmp_path: Path):
    """[G039 G08] Đổi tên phụ thuộc A+B gom chung required_group; C độc lập tách riêng; giữ CRLF+BOM; 0 ghi đĩa."""
    bom = b"\xef\xbb\xbf"
    a_bytes = bom + (
        b"def old_pay(amount):\r\n"
        b"    # comment old_pay should stay\r\n"
        b"    msg = 'old_pay literal'\r\n"
        b"    return amount + 1\r\n"
    )
    b_bytes = (
        b"from A import old_pay\n"
        b"\n"
        b"def checkout(val):\n"
        b"    return old_pay(val)\n"
    )
    c_bytes = (
        b"def helper():\n"
        b"    return 42\n"
    )

    conn, store, root = _build_project(
        tmp_path,
        {"A.py": a_bytes, "B.py": b_bytes, "C.py": c_bytes},
        symbols=[
            ("A.py", "old_pay", NodeKind.FUNCTION, 1, 4),
            ("B.py", "checkout", NodeKind.FUNCTION, 3, 4),
            ("C.py", "helper", NodeKind.FUNCTION, 1, 2),
        ],
        edges=[
            (node_id("B.py", "checkout", NodeKind.FUNCTION), node_id("A.py", "old_pay", NodeKind.FUNCTION), EdgeType.CALLS, 4),
            (file_node_id("B.py"), file_node_id("A.py"), EdgeType.IMPORTS, 1),
        ],
    )
    try:
        disk_before = _snapshot_tree(tmp_path)
        res = ast_rewrite_preview(
            store,
            root,
            action="rename",
            target="A.py::old_pay",
            new_name="process_pay",
        )
        assert _snapshot_tree(tmp_path) == disk_before

        assert res["in_memory_only"] is True
        assert res["files_written"] == 0
        assert res["blocked"] is False
        assert res["stopped"] is False
        assert res["parse_issues"] == []
        assert res["conflicts"] == []

        # C.py độc lập không bị đụng và không bị gộp vào nhóm bắt buộc của A+B
        assert {h["file"] for h in res["hunks"]} == {"A.py", "B.py"}
        assert len(res["required_groups"]) == 1
        grp = res["required_groups"][0]
        assert grp["must_apply_together"] is True
        assert grp["files"] == ["A.py", "B.py"]
        assert set(grp["hunk_ids"]) == {h["hunk_id"] for h in res["hunks"]}

        # Kiểm tra giữ nguyên CRLF + UTF-8 BOM ở A.py (và không sửa comment/chuỗi)
        h_a = next(h for h in res["hunks"] if h["file"] == "A.py")
        assert h_a["eol"] == "CRLF"
        assert h_a["has_bom"] is True
        assert h_a["before_sha256"] == hashlib.sha256(a_bytes).hexdigest()
        expected_a_after = bom + (
            b"def process_pay(amount):\r\n"
            b"    # comment old_pay should stay\r\n"
            b"    msg = 'old_pay literal'\r\n"
            b"    return amount + 1\r\n"
        )
        assert h_a["after_sha256"] == hashlib.sha256(expected_a_after).hexdigest()

        # Kiểm tra B.py cập nhật cả import lẫn lời gọi
        h_b = next(h for h in res["hunks"] if h["file"] == "B.py")
        assert h_b["eol"] == "LF"
        expected_b_after = (
            b"from A import process_pay\n"
            b"\n"
            b"def checkout(val):\n"
            b"    return process_pay(val)\n"
        )
        assert h_b["after_sha256"] == hashlib.sha256(expected_b_after).hexdigest()
    finally:
        conn.close()


def test_rename_target_name_collision_and_ambiguity_stop_fail_closed(tmp_path: Path):
    """[G039 G08] Trùng tên đích hoặc mục tiêu/tham chiếu mơ hồ buộc dừng preview fail-closed."""
    # 1. Trùng tên đích trong cùng tệp/phạm vi
    conn, store, root = _build_project(
        tmp_path / "collision",
        {
            "A.py": "def old_fn(x):\n    return x\n\ndef existing_fn(y):\n    return y\n",
            "B.py": "from A import old_fn\n\ndef run(v):\n    return old_fn(v)\n",
        },
        symbols=[
            ("A.py", "old_fn", NodeKind.FUNCTION, 1, 2),
            ("A.py", "existing_fn", NodeKind.FUNCTION, 4, 5),
            ("B.py", "run", NodeKind.FUNCTION, 3, 4),
        ],
        edges=[
            (node_id("B.py", "run", NodeKind.FUNCTION), node_id("A.py", "old_fn", NodeKind.FUNCTION), EdgeType.CALLS, 4),
        ],
    )
    try:
        res_col = ast_rewrite_preview(
            store, root, action="rename", target="A.py::old_fn", new_name="existing_fn",
        )
        assert res_col["blocked"] is True
        assert res_col["stopped"] is True
        assert res_col["hunks"] == []
        assert res_col["files_written"] == 0
        assert any(c["kind"] == "name_collision" for c in res_col["conflicts"])
    finally:
        conn.close()

    # 2. Định nghĩa mơ hồ (2 tệp cùng có `pay`)
    conn2, store2, root2 = _build_project(
        tmp_path / "ambig",
        {
            "A.py": "def pay(x):\n    return x\n",
            "D.py": "def pay(x):\n    return x * 2\n",
        },
        symbols=[
            ("A.py", "pay", NodeKind.FUNCTION, 1, 2),
            ("D.py", "pay", NodeKind.FUNCTION, 1, 2),
        ],
    )
    try:
        res_amb = ast_rewrite_preview(
            store2, root2, action="rename", target="pay", new_name="pay_v2",
        )
        assert res_amb["blocked"] is True
        assert res_amb["stopped"] is True
        assert res_amb["hunks"] == []
        assert any(c["kind"] == "ambiguous_match" for c in res_amb["conflicts"])
    finally:
        conn2.close()

    # 3. Lệch vị trí tham chiếu (B.py đã sửa sau khi index -> dòng 4 không còn `old_fn`)
    conn3, store3, root3 = _build_project(
        tmp_path / "stale_ref",
        {
            "A.py": "def old_fn(x):\n    return x\n",
            "B.py": "def run(v):\n    return other_fn(v)\n",
        },
        symbols=[
            ("A.py", "old_fn", NodeKind.FUNCTION, 1, 2),
            ("B.py", "run", NodeKind.FUNCTION, 1, 2),
        ],
        edges=[
            (node_id("B.py", "run", NodeKind.FUNCTION), node_id("A.py", "old_fn", NodeKind.FUNCTION), EdgeType.CALLS, 2),
        ],
    )
    try:
        res_stale = ast_rewrite_preview(
            store3, root3, action="rename", target="A.py::old_fn", new_name="new_fn",
        )
        assert res_stale["blocked"] is True
        assert res_stale["stopped"] is True
        assert res_stale["hunks"] == []
        assert any(c["kind"] == "ambiguous_reference" for c in res_stale["conflicts"])
    finally:
        conn3.close()


def test_rewrite_projected_arch_rules_g035_and_new_cycles_in_ram(tmp_path: Path):
    """[G039 G08] Rewrite trong RAM kiểm tra vi phạm luật kiến trúc G035 + vòng phụ thuộc dự kiến."""
    conn, store, root = _build_project(
        tmp_path,
        {
            "UI/page.py": "from Service.order_svc import save_order\n\ndef render(x):\n    return save_order(x)\n",
            "Service/order_svc.py": "from DB.order_repo import db_write\n\ndef save_order(x):\n    return db_write(x)\n",
            "DB/order_repo.py": "def db_write(x):\n    return x\n",
        },
        symbols=[
            ("UI/page.py", "render", NodeKind.FUNCTION, 3, 4),
            ("Service/order_svc.py", "save_order", NodeKind.FUNCTION, 3, 4),
            ("DB/order_repo.py", "db_write", NodeKind.FUNCTION, 1, 2),
        ],
        edges=[
            (file_node_id("UI/page.py"), file_node_id("Service/order_svc.py"), EdgeType.IMPORTS, 1),
            (node_id("UI/page.py", "render", NodeKind.FUNCTION), node_id("Service/order_svc.py", "save_order", NodeKind.FUNCTION), EdgeType.CALLS, 4),
            (file_node_id("Service/order_svc.py"), file_node_id("DB/order_repo.py"), EdgeType.IMPORTS, 1),
            (node_id("Service/order_svc.py", "save_order", NodeKind.FUNCTION), node_id("DB/order_repo.py", "db_write", NodeKind.FUNCTION), EdgeType.CALLS, 4),
        ],
        blocks={
            "UI/page.py": (1, "UI"),
            "Service/order_svc.py": (2, "Service"),
            "DB/order_repo.py": (3, "DB"),
        },
    )
    try:
        rule_set = {
            "version": 1,
            "rules": [
                {
                    "id": "no-ui-to-db",
                    "version": 1,
                    "kind": "forbidden",
                    "severity": "error",
                    "direct_only": True,
                    "from": {"block": "^UI$"},
                    "to": {"block": "^DB$"},
                }
            ],
        }
        disk_before = _snapshot_tree(tmp_path)
        res = ast_rewrite_preview(
            store,
            root,
            action="rewrite",
            target="save_order($ARG)",
            replacement="db_write($ARG)",
            rule_set=rule_set,
            scope_files=["UI/page.py"],
        )
        assert _snapshot_tree(tmp_path) == disk_before
        assert res["in_memory_only"] is True
        assert res["files_written"] == 0
        assert res["blocked"] is True
        assert res["stopped"] is True
        assert res["block_reason"] and "no-ui-to-db" in res["block_reason"]
        assert res["summary"]["blocking_issues"] >= 3
        assert len(res["hunks"]) == 1
        assert "db_write(x)" in res["hunks"][0]["diff_text"]
        assert {v["granularity"] for v in res["arch_violations"]} == {"file", "folder", "block"}
        assert all(v["rule_id"] == "no-ui-to-db" for v in res["arch_violations"])

        # Kiểm tra luật có regex lỗi (ReDoS) -> arch_rule_error chặn fail-closed
        bad_rule_set = {
            "version": 1,
            "rules": [{"id": "redos-rule", "version": 1, "kind": "forbidden", "from": {"path": "(a+)+$"}, "to": {"block": "^DB$"}}],
        }
        res_bad_rule = ast_rewrite_preview(
            store,
            root,
            action="rewrite",
            target="save_order($ARG)",
            replacement="db_write($ARG)",
            rule_set=bad_rule_set,
            scope_files=["UI/page.py"],
        )
        assert res_bad_rule["blocked"] is True
        assert res_bad_rule["stopped"] is True
        assert res_bad_rule["summary"]["blocking_issues"] >= 1
        assert any(w["kind"] == "arch_rule_error" for w in res_bad_rule["warnings"])

        # Kiểm tra đọc luật G035 từ app.db khi không truyền rule_set inline + phát hiện vòng phụ thuộc mới
        app_conn = open_app_db(tmp_path / "app.db")
        try:
            pid = store.project_id()
            assert pid is not None
            AppPrefsStore(app_conn).save_arch_rules(pid, rule_set)
            res_app = ast_rewrite_preview(
                store,
                root,
                action="rewrite",
                target="save_order($ARG)",
                replacement="db_write($ARG)",
                scope_files=["UI/page.py"],
                app_conn=app_conn,
            )
            assert res_app["blocked"] is True
            assert res_app["stopped"] is True
            assert any(v["rule_id"] == "no-ui-to-db" for v in res_app["arch_violations"])
        finally:
            app_conn.close()
    finally:
        conn.close()

    # Ca phát hiện vòng phụ thuộc mới (`Service -> UI` khi `UI -> Service` đã tồn tại)
    conn_cyc, store_cyc, root_cyc = _build_project(
        tmp_path / "cyc",
        {
            "ui.py": "def render(x):\n    return svc_step(x)\n",
            "svc.py": "def svc_step(x):\n    return noop(x)\n",
        },
        symbols=[
            ("ui.py", "render", NodeKind.FUNCTION, 1, 2),
            ("svc.py", "svc_step", NodeKind.FUNCTION, 1, 2),
        ],
        edges=[
            (file_node_id("ui.py"), file_node_id("svc.py"), EdgeType.IMPORTS, 1),
        ],
    )
    try:
        res_cyc = ast_rewrite_preview(
            store_cyc,
            root_cyc,
            action="rewrite",
            target="noop($X)",
            replacement="render($X)",
            scope_files=["svc.py"],
        )
        assert res_cyc["blocked"] is True
        assert res_cyc["stopped"] is True
        assert res_cyc["summary"]["blocking_issues"] >= 1
        assert res_cyc["block_reason"] and "vòng phụ thuộc" in res_cyc["block_reason"]
        assert res_cyc["new_cycles"] == [{"files": ["svc.py", "ui.py"], "size": 2}]
        assert any(w["kind"] == "cycle_introduced" and w["blocking"] is True for w in res_cyc["warnings"])
    finally:
        conn_cyc.close()


def test_rewrite_grouping_overlap_syntax_error_and_protected_paths(tmp_path: Path):
    """[G039 G08] Rewrite nhóm A+B độc lập với C, chặn overlap/syntax error/SourcePolicy/stale revision."""
    conn, store, root = _build_project(
        tmp_path,
        {
            "A.py": "def f():\n    return legacy_call(1, 2)\n",
            "B.py": "from A import f\n\ndef g():\n    return legacy_call(3, 4)\n",
            "C.py": "def indie():\n    return legacy_call(5, 6)\n",
            "nested.py": "x = wrap(wrap(1))\n",
            ".env": "SECRET = legacy_call(0, 0)\n",
            "ignored.py": "y = legacy_call(9, 9)\n",
        },
        edges=[
            (file_node_id("B.py"), file_node_id("A.py"), EdgeType.IMPORTS, 1),
        ],
    )
    (root / ".gitignore").write_text("ignored.py\n", encoding="utf-8")
    policy = SourcePolicy(root)
    try:
        # 1. Rewrite đổi vị trí tham số trên A, B, C -> A+B chung group-1, C riêng group-2; .env & ignored.py không lọt
        res = ast_rewrite_preview(
            store,
            root,
            action="rewrite",
            target="legacy_call($A, $B)",
            replacement="modern_call($B, $A)",
            scope_files=["A.py", "B.py", "C.py"],
            source=policy,
        )
        assert res["blocked"] is False
        assert {h["file"] for h in res["hunks"]} == {"A.py", "B.py", "C.py"}
        groups_by_files = {tuple(g["files"]): g for g in res["required_groups"]}
        assert ("A.py", "B.py") in groups_by_files
        assert ("C.py",) in groups_by_files
        assert any("modern_call(2, 1)" in ln for h in res["hunks"] if h["file"] == "A.py" for ln in h["new_lines"])

        # 2. Chặn đường dẫn bảo vệ / SourcePolicy trong scope_files
        for bad_path in (".env", "ignored.py", "../outside.py"):
            res_prot = ast_rewrite_preview(
                store, root, action="rewrite", target="legacy_call($A, $B)", replacement="modern_call($B, $A)",
                scope_files=[bad_path], source=policy,
            )
            assert res_prot["blocked"] is True
            assert res_prot["stopped"] is True
            assert any(c["kind"] == "protected_path" for c in res_prot["conflicts"])

        # 3. Match chồng lấn nhau -> dừng fail-closed
        res_overlap = ast_rewrite_preview(
            store, root, action="rewrite", target="wrap($X)", replacement="unwrap($X)",
            scope_files=["nested.py"], source=policy,
        )
        assert res_overlap["blocked"] is True
        assert res_overlap["stopped"] is True
        assert any(c["kind"] == "ambiguous_match" for c in res_overlap["conflicts"])

        # 4. Lỗi cú pháp sau rewrite trong RAM -> stopped=True + parse_issues
        res_syn = ast_rewrite_preview(
            store, root, action="rewrite", target="legacy_call($A, $B)", replacement="def ((broken",
            scope_files=["A.py"], source=policy,
        )
        assert res_syn["blocked"] is True
        assert res_syn["stopped"] is True
        assert any(p["kind"] == "syntax_error" and p["file"] == "A.py" for p in res_syn["parse_issues"])

        # 5. Stale revision khi tệp đổi sau khi xem trước
        (root / "A.py").write_text("def f():\n    return legacy_call(10, 20)\n", encoding="utf-8")
        res_stale = ast_rewrite_preview(
            store, root, action="rewrite", target="legacy_call($A, $B)", replacement="modern_call($B, $A)",
            scope_files=["A.py"], expected_revision=res["base_revision"], source=policy,
        )
        assert res_stale["blocked"] is True
        assert res_stale["stopped"] is True
        assert any(c["kind"] == "stale_revision" for c in res_stale["conflicts"])
    finally:
        conn.close()


def test_move_symbol_collision_protected_and_ts_rename(tmp_path: Path):
    """[G039 G08] Move symbol cập nhật caller + kiểm trùng tên đích; hỗ trợ TypeScript rename."""
    conn, store, root = _build_project(
        tmp_path,
        {
            "src_mod.py": "def helper_fn(x):\r\n    return x + 1\r\n\r\ndef keep_fn(x):\r\n    return helper_fn(x)\r\n",
            "caller.py": "from src_mod import helper_fn\n\ndef run(v):\n    return helper_fn(v)\n",
            "existing_dst.py": "def helper_fn(x):\n    return x\n",
            "web.ts": "export function oldPay(x: number) {\n  return x;\n}\n",
            "web_caller.ts": "import { oldPay } from './web';\nexport const v = oldPay(1);\n",
        },
        symbols=[
            ("src_mod.py", "helper_fn", NodeKind.FUNCTION, 1, 2),
            ("src_mod.py", "keep_fn", NodeKind.FUNCTION, 4, 5),
            ("caller.py", "run", NodeKind.FUNCTION, 3, 4),
            ("existing_dst.py", "helper_fn", NodeKind.FUNCTION, 1, 2),
            ("web.ts", "oldPay", NodeKind.FUNCTION, 1, 3),
        ],
        edges=[
            (node_id("caller.py", "run", NodeKind.FUNCTION), node_id("src_mod.py", "helper_fn", NodeKind.FUNCTION), EdgeType.CALLS, 4),
            (file_node_id("caller.py"), file_node_id("src_mod.py"), EdgeType.IMPORTS, 1),
            (file_node_id("web_caller.ts"), file_node_id("web.ts"), EdgeType.IMPORTS, 1),
        ],
    )
    try:
        disk_before = _snapshot_tree(tmp_path)
        res_move = ast_rewrite_preview(
            store, root, action="move", target="src_mod.py::helper_fn", move_to="shared/helpers.py",
        )
        assert _snapshot_tree(tmp_path) == disk_before
        assert res_move["in_memory_only"] is True
        assert res_move["files_written"] == 0
        assert res_move["blocked"] is False
        assert {h["file"] for h in res_move["hunks"]} == {"src_mod.py", "shared/helpers.py", "caller.py"}
        assert not (root / "shared/helpers.py").exists()

        # Trùng tên ở tệp đích -> dừng preview
        res_dup = ast_rewrite_preview(
            store, root, action="move", target="src_mod.py::helper_fn", move_to="existing_dst.py",
        )
        assert res_dup["blocked"] is True
        assert res_dup["stopped"] is True
        assert any(c["kind"] == "name_collision" for c in res_dup["conflicts"])

        # Di chuyển vào đường dẫn nhạy cảm -> dừng preview
        res_env = ast_rewrite_preview(
            store, root, action="move", target="src_mod.py::helper_fn", move_to=".env.py",
            source=SourcePolicy(root),
        )
        assert res_env["blocked"] is True
        assert any(c["kind"] == "protected_path" for c in res_env["conflicts"])

        # TypeScript rename A+B
        res_ts = ast_rewrite_preview(
            store, root, action="rename", target="web.ts::oldPay", new_name="newPay",
        )
        assert res_ts["blocked"] is False
        assert {h["file"] for h in res_ts["hunks"]} == {"web.ts", "web_caller.ts"}
        assert _snapshot_tree(tmp_path) == disk_before
    finally:
        conn.close()


def test_symlinks_and_validation_errors(tmp_path: Path):
    """[G039 G08] Từ chối symlink và tham số không hợp lệ fail-closed."""
    conn, store, root = _build_project(tmp_path, {"a.py": "def fn():\n    return 1\n"})
    try:
        with pytest.raises(ValueError):
            ast_rewrite_preview(store, root, action="invalid", target="fn")  # type: ignore[arg-type]
        with pytest.raises(ValueError):
            ast_rewrite_preview(store, root, action="rename", target="", new_name="x")
        with pytest.raises(ValueError):
            ast_rewrite_preview(store, root, action="rename", target="fn", new_name="")
        with pytest.raises(ValueError):
            ast_rewrite_preview(store, root, action="rewrite", target="fn()", replacement=None)
        with pytest.raises(ValueError):
            ast_rewrite_preview(store, root, action="move", target="fn", move_to=None)

        outside = tmp_path / "outside.py"
        outside.write_text("SECRET = 1\n", encoding="utf-8")
        sym_path = root / "link.py"
        try:
            os.symlink(outside, sym_path)
        except OSError:
            pytest.skip("Hệ điều hành không cho tạo symlink không có đặc quyền")
        res_sym = ast_rewrite_preview(
            store, root, action="rewrite", target="SECRET", replacement="PUBLIC", scope_files=["link.py"],
        )
        assert res_sym["blocked"] is True
        assert res_sym["stopped"] is True
        assert any(c["kind"] == "protected_path" for c in res_sym["conflicts"])
    finally:
        conn.close()


def test_parser_unavailable_unreadable_move_dst_truncation_and_caller_imports(tmp_path: Path, monkeypatch):
    """[Silent Failure #4 & #8] Thiếu parser, lỗi đọc đích move, chạm limit truncation & import caller TS/Python."""
    from nexgraph_engine.analysis.query import ast_rewrite as ar_mod

    conn, store, root = _build_project(
        tmp_path,
        {
            "a.py": "def f():\n    x = legacy(1)\n    y = legacy(2)\n    z = legacy(3)\n    return x + y + z\n",
            "src_mod.py": "def move_me(x):\n    return x + 1\n",
            "py_dyn_caller.py": "import src_mod\n\ndef run(v):\n    return src_mod.move_me(v)\n",
            "ts_src.ts": "export function tsMove(x: number) {\n  return x + 1;\n}\n",
            "ts_caller.ts": "import { tsMove } from './ts_src';\nexport const out = tsMove(1);\n",
            "ts_ns_caller.ts": "import * as ns from './ts_src';\nexport const out2 = ns.tsMove(2);\n",
            "too_big_dst.py": "def existing():\n    return " + ("1" * 100) + "\n",
        },
        symbols=[
            ("src_mod.py", "move_me", NodeKind.FUNCTION, 1, 2),
            ("py_dyn_caller.py", "run", NodeKind.FUNCTION, 3, 4),
            ("ts_src.ts", "tsMove", NodeKind.FUNCTION, 1, 3),
            ("ts_caller.ts", "out", NodeKind.VARIABLE, 2, 2),
            ("ts_ns_caller.ts", "out2", NodeKind.VARIABLE, 2, 2),
        ],
        edges=[
            (node_id("py_dyn_caller.py", "run", NodeKind.FUNCTION), node_id("src_mod.py", "move_me", NodeKind.FUNCTION), EdgeType.CALLS, 4),
            (file_node_id("py_dyn_caller.py"), file_node_id("src_mod.py"), EdgeType.IMPORTS, 1),
            (file_node_id("ts_caller.ts"), file_node_id("ts_src.ts"), EdgeType.IMPORTS, 1),
            (node_id("ts_caller.ts", "out", NodeKind.VARIABLE), node_id("ts_src.ts", "tsMove", NodeKind.FUNCTION), EdgeType.CALLS, 2),
            (file_node_id("ts_ns_caller.ts"), file_node_id("ts_src.ts"), EdgeType.IMPORTS, 1),
            (node_id("ts_ns_caller.ts", "out2", NodeKind.VARIABLE), node_id("ts_src.ts", "tsMove", NodeKind.FUNCTION), EdgeType.CALLS, 2),
        ],
    )
    try:
        # 1. Truncation khi chạm limit trong _preview_rewrite
        res_trunc = ast_rewrite_preview(
            store, root, action="rewrite", target="legacy($A)", replacement="modern($A)",
            scope_files=["a.py"], limit=2,
        )
        assert res_trunc["blocked"] is False
        assert res_trunc["truncated"] is True
        assert any(w["kind"] == "matches_truncated" for w in res_trunc["warnings"])

        # 2. Move cập nhật static TS import (ts_caller.ts) và phát warning rà tay cho namespace/dynamic caller
        res_ts_move = ast_rewrite_preview(
            store, root, action="move", target="ts_src.ts::tsMove", move_to="shared/ts_helpers.ts",
        )
        assert res_ts_move["blocked"] is False
        assert "ts_caller.ts" in {h["file"] for h in res_ts_move["hunks"]}
        ts_caller_hunk = next(h for h in res_ts_move["hunks"] if h["file"] == "ts_caller.ts")
        assert any("./shared/ts_helpers" in ln for ln in ts_caller_hunk["new_lines"])
        assert any(w["kind"] == "caller_import_manual_review_required:ts_ns_caller.ts" for w in res_ts_move["warnings"])

        # Move Python caller dùng `import src_mod` (không phải `from src_mod import ...`) -> cảnh báo rà tay
        res_py_move = ast_rewrite_preview(
            store, root, action="move", target="src_mod.py::move_me", move_to="shared/py_helpers.py",
        )
        assert res_py_move["blocked"] is False
        assert any(w["kind"] == "caller_import_manual_review_required:py_dyn_caller.py" for w in res_py_move["warnings"])

        # 3. Move tới tệp đích tồn tại nhưng lỗi đọc (vd quá cỡ MAX_MODEL_SOURCE_BYTES hoặc OSError) -> KHÔNG coi như tệp mới rỗng & KHÔNG lộ path tuyệt đối
        monkeypatch.setattr(ar_mod, "MAX_MODEL_SOURCE_BYTES", 50)
        res_dst_err = ast_rewrite_preview(
            store, root, action="move", target="src_mod.py::move_me", move_to="too_big_dst.py",
        )
        assert res_dst_err["blocked"] is True
        assert res_dst_err["stopped"] is True
        assert any(c["kind"] == "read_error" and c["file"] == "too_big_dst.py" for c in res_dst_err["conflicts"])
        assert str(root) not in (res_dst_err["block_reason"] or "")
        assert all(str(root) not in (c.get("detail") or "") for c in res_dst_err["conflicts"])
        monkeypatch.undo()

        # OSError chứa exc.filename tuyệt đối không được rò ra block_reason hoặc conflicts[].detail
        def _raise_oserror(*_a, **_kw):
            raise PermissionError(13, "Permission denied", str(root / "a.py"))

        monkeypatch.setattr(ar_mod, "read_contained_bytes", _raise_oserror)
        res_oserr = ast_rewrite_preview(
            store, root, action="rewrite", target="legacy($A)", replacement="modern($A)", scope_files=["a.py"],
        )
        assert res_oserr["blocked"] is True
        assert res_oserr["stopped"] is True
        assert any(c["kind"] == "read_error" and "PermissionError" in (c.get("detail") or "") for c in res_oserr["conflicts"])
        assert str(root) not in (res_oserr["block_reason"] or "")
        assert all(str(root) not in (c.get("detail") or "") for c in res_oserr["conflicts"])
        monkeypatch.undo()

        # 4. Parser Tree-sitter không tải được -> KHÔNG âm thầm trả parse_issues: []
        monkeypatch.setattr(ar_mod, "_parse_tree_bytes", lambda _b, _l: None)
        res_no_parser = ast_rewrite_preview(
            store, root, action="rewrite", target="legacy($A)", replacement="modern($A)",
            scope_files=["a.py"],
        )
        assert res_no_parser["blocked"] is True
        assert res_no_parser["stopped"] is True
        assert any(p["kind"] == "parser_unavailable:python" for p in res_no_parser["parse_issues"])
        assert any(w["kind"] == "parser_unavailable:python" for w in res_no_parser["warnings"])
    finally:
        conn.close()
