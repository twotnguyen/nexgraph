"""[ENG-ts-tested-by] Sinh cạnh TESTED_BY cho tệp test TypeScript/JS (callback ẩn danh) trên pipeline mặc định."""
from __future__ import annotations

import threading
from pathlib import Path

from nexgraph_engine.analysis.changes.model import ChangeSet, FileChange
from nexgraph_engine.analysis.impact import analyze as impact
from nexgraph_engine.analysis.impact.analyze import analyze
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.indexing.graphify_import.mapping import EXTERNAL_FILE
from nexgraph_engine.indexing.index.tested_by import derive_tested_by
from nexgraph_engine.pipeline.job import run_index_pipeline
from nexgraph_engine.pipeline.refresh import refresh_pipeline
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node


def _ts_demo_project(root: Path) -> None:
    (root / "src").mkdir(parents=True)
    (root / "src/string-util.service.ts").write_text(
        "export class StringUtilService {\n"
        "  compare(a: string, b: string): boolean {\n"
        "    return a === b;\n"
        "  }\n"
        "}\n",
        encoding="utf-8",
    )
    (root / "src/untested.service.ts").write_text(
        "export class UntestedService {\n"
        "  compute(x: number): number {\n"
        "    return x + 1;\n"
        "  }\n"
        "}\n",
        encoding="utf-8",
    )
    (root / "src/string-util.service.spec.ts").write_text(
        "import { Test } from '@nestjs/testing';\n"
        "import { StringUtilService } from './string-util.service';\n"
        "\n"
        "describe('StringUtilService', () => {\n"
        "  it('compares', () => {\n"
        "    const s = new StringUtilService();\n"
        "    expect(s.compare('a', 'a')).toBe(true);\n"
        "  });\n"
        "});\n",
        encoding="utf-8",
    )


def test_spec_ts_without_calls_derives_tested_by_from_imports_on_pipeline(tmp_path):
    root = tmp_path / "proj"
    _ts_demo_project(root)
    conn = open_graph_db(tmp_path / "graph.db")
    try:
        store = GraphStore(conn)
        store.init_project("demo", has_git=False)
        res = run_index_pipeline(store, root, on_event=lambda e: None, cancel=threading.Event())
        assert res is not None and res["tested_by"] >= 1

        rows = conn.execute(
            "SELECT a.id_nut, a.loai_nut, b.id_nut, c.loai_con, c.diem_tin_cay"
            " FROM canh c JOIN nut a ON a.ma_nut = c.ma_nut_nguon JOIN nut b ON b.ma_nut = c.ma_nut_dich"
            " WHERE c.loai_canh = 'TESTED_BY'"
        ).fetchall()
        assert [(r[0], r[1], r[2], r[3], r[4]) for r in rows] == [
            (
                "src_string_util_service_stringutilservice#class",
                "class",
                "src/string-util.service.spec.ts#file",
                "tested_by.import_fallback",
                0.6,
            )
        ]

        # Bước 6 demo: sửa thân hàm compare() → hiện đúng spec và không báo giả test_gaps.
        cs = ChangeSet("git_head", "a" * 40, [FileChange("src/string-util.service.ts", "M", None, [(3, 3)])])
        rep = analyze(conn, cs)
        assert [n.id for n in rep.tests] == ["src/string-util.service.spec.ts#file"]
        assert rep.test_gaps == []

        compare_id = "src_string_util_service_stringutilservice_compare#method"
        assert [n.id for n in impact.tests_for(conn, compare_id)] == ["src/string-util.service.spec.ts#file"]

        # Dịch vụ thật sự chưa có test vẫn báo test_gaps.
        cs_untested = ChangeSet("git_head", "a" * 40, [FileChange("src/untested.service.ts", "M", None, [(3, 3)])])
        rep_untested = analyze(conn, cs_untested)
        assert rep_untested.tests == []
        assert [n.id for n in rep_untested.test_gaps] == ["src_untested_service_untestedservice_compute#method"]
    finally:
        conn.close()


def test_test_file_with_calls_blocks_import_fallback_per_target_file(tmp_path):
    """Fallback IMPORTS áp dụng theo từng cặp `(test_file, target_file)`:
    - tệp nguồn đã có CALLS trực tiếp (`app/svc.py`) KHÔNG sinh thêm TESTED_BY (import) cho ký hiệu khác cùng tệp;
    - tệp nguồn khác chỉ được import chưa có CALLS (`app/other.py`) ưu tiên TESTED_BY (import) vào ký hiệu import."""
    conn = open_graph_db(tmp_path / "graph.db")
    try:
        s = GraphStore(conn)
        s.init_project("demo", has_git=False)
        run = s.begin_run()
        s.add_file(run, FileRec("app/svc.py", "python", 1, 1, "a" * 64))
        s.add_file(run, FileRec("app/other.py", "python", 1, 1, "b" * 64))
        s.add_file(run, FileRec("tests/test_svc.py", "python", 1, 1, "c" * 64, is_test=True))
        s.add_nodes([
            Node("app/svc.py#file", NodeKind.FILE, "svc.py", "app/svc.py", file="app/svc.py"),
            Node("app/svc.py::run#function", NodeKind.FUNCTION, "run", "run", file="app/svc.py", line_start=1, line_end=2),
            Node("app/svc.py::Unused#class", NodeKind.CLASS, "Unused", "Unused", file="app/svc.py", line_start=3, line_end=5),
            Node("app/other.py#file", NodeKind.FILE, "other.py", "app/other.py", file="app/other.py"),
            Node("app/other.py::Other#class", NodeKind.CLASS, "Other", "Other", file="app/other.py", line_start=1, line_end=2),
            Node("tests/test_svc.py#file", NodeKind.FILE, "test_svc.py", "tests/test_svc.py", file="tests/test_svc.py", is_test=True),
            Node("tests/test_svc.py::test_run#function", NodeKind.FUNCTION, "test_run", "test_run", file="tests/test_svc.py",
                 line_start=1, line_end=3, is_test=True),
        ])
        s.add_edges([
            Edge("tests/test_svc.py::test_run#function", "app/svc.py::run#function", EdgeType.CALLS,
                 confidence=Confidence.EXTRACTED, confidence_score=1.0, origin=Origin.AST, line=2),
            Edge("tests/test_svc.py#file", "app/svc.py::Unused#class", EdgeType.IMPORTS,
                 confidence=Confidence.EXTRACTED, confidence_score=1.0, origin=Origin.AST, line=1),
            Edge("tests/test_svc.py#file", "app/other.py#file", EdgeType.IMPORTS,
                 confidence=Confidence.EXTRACTED, confidence_score=1.0, origin=Origin.AST, line=1),
            Edge("tests/test_svc.py#file", "app/other.py::Other#class", EdgeType.IMPORTS,
                 confidence=Confidence.EXTRACTED, confidence_score=1.0, origin=Origin.AST, line=1),
        ])
        assert derive_tested_by(s) == 2
        rows = conn.execute(
            "SELECT a.id_nut, b.id_nut, c.loai_con FROM canh c"
            " JOIN nut a ON a.ma_nut = c.ma_nut_nguon JOIN nut b ON b.ma_nut = c.ma_nut_dich"
            " WHERE c.loai_canh = 'TESTED_BY' ORDER BY a.id_nut"
        ).fetchall()
        assert [(r[0], r[1], r[2]) for r in rows] == [
            ("app/other.py::Other#class", "tests/test_svc.py#file", "tested_by.import_fallback"),
            ("app/svc.py::run#function", "tests/test_svc.py::test_run#function", "tested_by.direct"),
        ]
    finally:
        conn.close()


def test_import_fallback_links_file_when_no_symbol_and_ignores_external_or_test(tmp_path):
    conn = open_graph_db(tmp_path / "graph.db")
    try:
        s = GraphStore(conn)
        s.init_project("demo", has_git=False)
        run = s.begin_run()
        s.add_file(run, FileRec("src/helper.ts", "typescript", 1, 1, "a" * 64))
        s.add_file(run, FileRec("src/helper.spec.ts", "typescript", 1, 1, "b" * 64, is_test=True))
        s.add_file(run, FileRec("src/fixtures.spec.ts", "typescript", 1, 1, "c" * 64, is_test=True))
        s.add_file(run, FileRec(EXTERNAL_FILE, "unknown", 1, 1, "d" * 64))
        s.add_nodes([
            Node("src/helper.ts#file", NodeKind.FILE, "helper.ts", "src/helper.ts", file="src/helper.ts"),
            Node("src/helper.spec.ts#file", NodeKind.FILE, "helper.spec.ts", "src/helper.spec.ts", file="src/helper.spec.ts", is_test=True),
            Node("src/fixtures.spec.ts#file", NodeKind.FILE, "fixtures.spec.ts", "src/fixtures.spec.ts", file="src/fixtures.spec.ts", is_test=True),
            Node("ext::pkg#concept", NodeKind.CONCEPT, "pkg", "pkg", file=EXTERNAL_FILE),
        ])
        s.add_edges([
            Edge("src/helper.spec.ts#file", "src/helper.ts#file", EdgeType.IMPORTS,
                 confidence=Confidence.EXTRACTED, confidence_score=1.0, origin=Origin.AST, line=1, subtype="imports_from"),
            Edge("src/helper.spec.ts#file", "ext::pkg#concept", EdgeType.IMPORTS,
                 confidence=Confidence.EXTRACTED, confidence_score=1.0, origin=Origin.AST, line=2, subtype="imports_from"),
            Edge("src/helper.spec.ts#file", "src/fixtures.spec.ts#file", EdgeType.IMPORTS,
                 confidence=Confidence.EXTRACTED, confidence_score=1.0, origin=Origin.AST, line=3, subtype="imports_from"),
        ])
        assert derive_tested_by(s) == 1
        first_id = conn.execute("SELECT ma_canh FROM canh WHERE loai_canh = 'TESTED_BY'").fetchone()[0]
        assert derive_tested_by(s) == 1
        assert conn.execute("SELECT ma_canh FROM canh WHERE loai_canh = 'TESTED_BY'").fetchone()[0] == first_id

        # Xoá cạnh import → cạnh TESTED_BY tương ứng cũng bị dọn.
        conn.execute("DELETE FROM canh WHERE loai_canh = 'IMPORTS'")
        assert derive_tested_by(s) == 0
    finally:
        conn.close()


def test_direct_tested_by_on_class_does_not_hide_untested_sibling_method(tmp_path):
    conn = open_graph_db(tmp_path / "graph.db")
    try:
        s = GraphStore(conn)
        s.init_project("demo", has_git=False)
        run = s.begin_run()
        s.add_file(run, FileRec("lib/auth.dart", "dart", 1, 1, "a" * 64))
        s.add_file(run, FileRec("test/auth_test.dart", "dart", 1, 1, "b" * 64, is_test=True))
        s.add_nodes([
            Node("lib/auth.dart::Auth#class", NodeKind.CLASS, "Auth", "Auth", file="lib/auth.dart", line_start=1, line_end=10),
            Node("lib/auth.dart::Auth.login#method", NodeKind.METHOD, "login", "Auth.login", file="lib/auth.dart", line_start=2, line_end=5),
            Node("lib/auth.dart::Auth.untested#method", NodeKind.METHOD, "untested", "Auth.untested", file="lib/auth.dart", line_start=6, line_end=9),
            Node("test/auth_test.dart::t1#test", NodeKind.TEST, "t1", "t1", file="test/auth_test.dart", line_start=1, line_end=4, is_test=True),
        ])
        s.add_edges([
            Edge("lib/auth.dart::Auth#class", "lib/auth.dart::Auth.login#method", EdgeType.DEFINES, origin=Origin.AST),
            Edge("lib/auth.dart::Auth#class", "lib/auth.dart::Auth.untested#method", EdgeType.DEFINES, origin=Origin.AST),
            Edge("test/auth_test.dart::t1#test", "lib/auth.dart::Auth#class", EdgeType.CALLS, origin=Origin.RESOLVER, line=2),
            Edge("test/auth_test.dart::t1#test", "lib/auth.dart::Auth.login#method", EdgeType.CALLS, origin=Origin.RESOLVER, line=3),
        ])
        derive_tested_by(s)
        cs = ChangeSet("git_head", "a" * 40, [FileChange("lib/auth.dart", "M", None, [(7, 7)])])
        rep = analyze(conn, cs)
        assert [n.id for n in rep.test_gaps] == ["lib/auth.dart::Auth.untested#method"]
    finally:
        conn.close()


def test_refresh_pipeline_updates_ts_tested_by(tmp_path):
    root = tmp_path / "proj"
    _ts_demo_project(root)
    conn = open_graph_db(tmp_path / "graph.db")
    try:
        store = GraphStore(conn)
        store.init_project("demo", has_git=False)
        res = run_index_pipeline(store, root, on_event=lambda e: None, cancel=threading.Event())
        assert res is not None and res["tested_by"] == 1

        # Bỏ import trong tệp spec rồi refresh tăng dần → cạnh TESTED_BY bị gỡ sạch.
        (root / "src/string-util.service.spec.ts").write_text(
            "describe('empty', () => { it('noop', () => {}); });\n",
            encoding="utf-8",
        )
        refresh_pipeline(store, root)
        assert conn.execute("SELECT count(*) FROM canh WHERE loai_canh = 'TESTED_BY'").fetchone()[0] == 0
    finally:
        conn.close()


def test_spec_ts_with_local_helper_function_still_links_via_imports(tmp_path):
    """Tệp *.spec.ts có hàm helper cục bộ (tạo nút function) nhưng test chính nằm trong describe/it vẫn có TESTED_BY."""
    root = tmp_path / "proj"
    _ts_demo_project(root)
    (root / "src/string-util.service.spec.ts").write_text(
        "import { StringUtilService } from './string-util.service';\n"
        "\n"
        "function makePair(): [string, string] { return ['a', 'a']; }\n"
        "\n"
        "describe('StringUtilService', () => {\n"
        "  it('compares', () => {\n"
        "    const [x, y] = makePair();\n"
        "    expect(new StringUtilService().compare(x, y)).toBe(true);\n"
        "  });\n"
        "});\n",
        encoding="utf-8",
    )
    conn = open_graph_db(tmp_path / "graph.db")
    try:
        store = GraphStore(conn)
        store.init_project("demo", has_git=False)
        res = run_index_pipeline(store, root, on_event=lambda e: None, cancel=threading.Event())
        assert res is not None and res["tested_by"] == 1
    finally:
        conn.close()


def test_ts_arrow_callback_it_and_new_class_on_legacy_indexer(tmp_path):
    """G02 Bước 01: lời gọi bên trong JS/TS arrow callback `it("...", () => ...)` và `new Class()`
    tạo `TESTED_BY (tested_by.direct)` cho cả lớp lẫn method được gọi."""
    from nexgraph_engine.pipeline.legacy_indexer import Indexer

    root = tmp_path / "proj"
    _ts_demo_project(root)
    conn = open_graph_db(tmp_path / "graph.db")
    try:
        store = GraphStore(conn)
        store.init_project("demo", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat"

        compare_id = "src/string-util.service.ts::StringUtilService.compare#method"
        cls_id = "src/string-util.service.ts::StringUtilService#class"
        res_cmp = impact.tests_for_with_fallback(store, root, compare_id, include_paths=True)
        assert res_cmp["source"] == "graph"
        assert res_cmp["status"] == "linked_tests"
        assert len(res_cmp["tests"]) == 1
        assert res_cmp["tests"][0]["id"] == "src/string-util.service.spec.ts#file"
        assert res_cmp["tests"][0]["evidence_type"] == "direct"

        res_cls = impact.tests_for(conn, cls_id, include_paths=True, root=root)
        assert res_cls["status"] == "linked_tests"
        assert [t["test_id"] for t in res_cls["tests"]] == ["src/string-util.service.spec.ts#file"]
        assert res_cls["tests"][0]["evidence_type"] == "direct"
    finally:
        conn.close()


def test_ts_arrow_callback_fallback_with_include_paths(tmp_path):
    """Khi fallback tìm chữ trong `*.spec.ts`, phát hiện arrow callback `it("...", () => ...)` và `new Class()`."""
    root = tmp_path / "proj"
    (root / "src").mkdir(parents=True)
    (root / "src/order.service.ts").write_text(
        "export class OrderService { submit() { return true; } }\n",
        encoding="utf-8",
    )
    (root / "src/order.service.spec.ts").write_text(
        "describe('OrderService', () => {\n"
        "  it('submits via arrow callback', () => {\n"
        "    const svc = new OrderService();\n"
        "    return svc.submit();\n"
        "  });\n"
        "});\n",
        encoding="utf-8",
    )
    conn = open_graph_db(tmp_path / "graph.db")
    try:
        s = GraphStore(conn)
        s.init_project("demo", has_git=False)
        run = s.begin_run()
        s.add_file(run, FileRec("src/order.service.ts", "typescript", 50, 1, "a" * 64))
        s.add_file(run, FileRec("src/order.service.spec.ts", "typescript", 150, 1, "b" * 64, is_test=True))
        s.add_nodes([
            Node("src/order.service.ts::OrderService#class", NodeKind.CLASS, "OrderService", "OrderService",
                 language="typescript", file="src/order.service.ts", line_start=1, line_end=1),
            Node("src/order.service.ts::OrderService.submit#method", NodeKind.METHOD, "submit", "OrderService.submit",
                 language="typescript", file="src/order.service.ts", line_start=1, line_end=1),
        ])
        s.set_run_state(run, "hoan_tat", files_done=2, files_total=2)
        s.commit()

        got = impact.tests_for_with_fallback(s, root, "src/order.service.ts::OrderService#class", include_paths=True)
        assert got["source"] == "text_search"
        assert got["status"] == "linked_tests"
        assert len(got["tests"]) >= 1
        assert all(t["arrow_callback"] is True and t["constructor_call"] is True for t in got["tests"])
        assert all(t["evidence_type"] == "text_match" for t in got["tests"])
    finally:
        conn.close()
