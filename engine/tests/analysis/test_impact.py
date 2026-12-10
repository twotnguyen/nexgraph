import time

import pytest

from nexgraph_engine.analysis.changes.model import ChangeSet, FileChange
from nexgraph_engine.analysis.impact import params
from nexgraph_engine.analysis.impact import analyze as impact
from nexgraph_engine.analysis.impact.analyze import analyze, map_to_nodes
from nexgraph_engine.indexing.index.tested_by import derive_tested_by
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node


class G:
    """Đồ thị nhỏ dựng tay: mỗi nút hàm/test nằm trong tệp riêng `lib/<tên>.dart` (hoặc `test/<tên>_test.dart`)."""

    def __init__(self, tmp_path):
        self.conn = open_graph_db(tmp_path / "g.db")
        self.store = GraphStore(self.conn)
        self.store.init_project("g", False)
        self.run = self.store.begin_run()
        self.ids: dict[str, str] = {}

    def fn(self, name, kind=NodeKind.FUNCTION, test=False, lines=(1, 10)):
        path = f"test/{name}_test.dart" if test else f"lib/{name}.dart"
        self.store.add_file(self.run, FileRec(path, "dart", 1, 1, name.encode().hex().ljust(64, "0")[:64], test))
        fid = f"{path}#file"
        kind = NodeKind.TEST if test else kind
        self.store.add_nodes([
            Node(fid, NodeKind.FILE, path, path, file=path, is_test=test),
            Node(f"{path}::{name}#{kind.value}", kind, name, name, file=path,
                 line_start=lines[0], line_end=lines[1], is_test=test)])
        self.ids[name] = f"{path}::{name}#{kind.value}"
        self.ids[f"{name}.file"] = fid
        return self.ids[name]

    def edge(self, a, b, type_=EdgeType.CALLS, line=5, file_level=False):
        src = self.ids[f"{a}.file"] if file_level else self.ids[a]
        dst = self.ids[f"{b}.file"] if file_level else self.ids[b]
        self.store.add_edges([Edge(src, dst, type_, confidence=Confidence.INFERRED, confidence_score=0.9,
                                   origin=Origin.RESOLVER, line=1 if file_level else line)])

    def change(self, *names, ranges=None):
        files = [FileChange(self.ids[n].split("::")[0], "M", None, ranges) for n in names]
        return ChangeSet("git_head", "a" * 40, files)


@pytest.fixture
def g(tmp_path):
    graph = G(tmp_path)
    yield graph
    graph.conn.close()


def scores(report):
    return {i.node.label: (i.score, i.hops) for i in report.impacted}


def test_map_ranges_to_nodes(project_bookstore):
    store, _ = project_bookstore
    login = store.get_node("lib/services/auth_service.dart::AuthService.login#method")
    path = login.file
    inside = ChangeSet("git_head", None, [FileChange(path, "M", None, [(login.line_start + 1, login.line_start + 1)])])
    got = {n.id for n in map_to_nodes(store.conn, inside)}
    assert got == {login.id, "lib/services/auth_service.dart::AuthService#class"}
    assert map_to_nodes(store.conn, ChangeSet("git_head", None, [FileChange(path, "M", None, [(900, 901)])])) == []
    whole = map_to_nodes(store.conn, ChangeSet("last_index", None, [FileChange(path, "M", None, None)]))
    assert {n.label for n in whole} >= {"AuthService", "login"}
    assert not [n for n in whole if n.kind in (NodeKind.FILE, NodeKind.DIRECTORY)]
    deleted = map_to_nodes(store.conn, ChangeSet("git_head", None, [FileChange(path, "D", None, None)]))
    assert {n.label for n in deleted} >= {"AuthService", "login"}


@pytest.fixture
def project_bookstore(copy_fixture, index_project):
    store, _, _ = index_project(copy_fixture("bookstore_app"))
    return store, None


def test_login_change_impacts_callers(project_bookstore):
    store, _ = project_bookstore
    login = store.get_node("lib/services/auth_service.dart::AuthService.login#method")
    cs = ChangeSet("git_head", None, [FileChange(login.file, "M", None, [(login.line_start + 1,) * 2])])
    report = analyze(store.conn, cs)
    s = scores(report)
    assert s["build"] == (1.0, 1)
    assert all(sc <= 0.6 for sc, h in s.values() if h == 2)
    order = [i.score for i in report.impacted]
    assert order == sorted(order, reverse=True)
    assert not [i for i in report.impacted if i.node.is_test]
    assert "login returns a user" in {t.label for t in report.tests}
    assert report.test_gaps == []


def test_weights_and_decay_exact(g):
    for n in "abcde":
        g.fn(n)
    g.edge("b", "c")           # b gọi c
    g.edge("a", "b")           # a gọi b
    g.edge("d", "c", EdgeType.INHERITS)
    g.edge("e", "d", EdgeType.REFERENCES)
    report = analyze(g.conn, g.change("c"))
    s = scores(report)
    assert s["b"] == (1.0, 1)
    assert s["a"] == (pytest.approx(0.6), 2)
    assert s["d"] == (pytest.approx(0.9), 1)
    assert s["e"] == (pytest.approx(0.9 * 0.6 * 0.6), 2)


def test_two_paths_take_max_and_low_scores_are_cut(g):
    for n in "xyzw":
        g.fn(n)
    g.edge("y", "x", EdgeType.IMPORTS, file_level=True)   # tệp y import tệp x: 0.5
    g.edge("y", "x")                                      # hàm y gọi hàm x: 1.0
    g.edge("z", "x", EdgeType.IMPORTS, file_level=True)   # tệp z import trực tiếp: 0.5
    g.edge("z", "y", EdgeType.IMPORTS, file_level=True)   # z qua y: 0.5 * 0.5 * 0.6 = 0.15 (kém hơn, và dưới ngưỡng)
    g.edge("w", "y", EdgeType.IMPORTS, file_level=True)   # w chỉ qua y: 0.15 < MIN_SCORE nên bị cắt
    s = scores(analyze(g.conn, g.change("x")))
    assert s["y"] == (1.0, 1)
    assert s["lib/y.dart"] == (0.5, 1)
    assert s["lib/z.dart"] == (0.5, 1)
    assert "lib/w.dart" not in s


def test_inheritance_and_imports_propagate(g):
    for n in ("base", "child", "user"):
        g.fn(n, NodeKind.CLASS)
    g.edge("child", "base", EdgeType.INHERITS)
    g.edge("user", "base", EdgeType.IMPORTS, file_level=True)
    labels = scores(analyze(g.conn, g.change("base")))
    assert labels["child"] == (pytest.approx(0.9), 1)
    assert labels["lib/user.dart"] == (pytest.approx(0.5), 1)  # nút tệp của `user`


def test_cycles_and_self_recursion_terminate(g):
    g.fn("a")
    g.fn("b")
    g.edge("a", "b")
    g.edge("b", "a")
    g.edge("a", "a")
    report = analyze(g.conn, g.change("a"))
    assert [i.node.label for i in report.impacted] == ["b"]
    assert all(i.hops <= 2 for i in report.impacted)


def test_huge_fan_in_is_capped(g):
    g.fn("hub")
    for i in range(1500):
        g.fn(f"c{i}")
        g.edge(f"c{i}", "hub")
    t0 = time.time()
    report = analyze(g.conn, g.change("hub"))
    assert time.time() - t0 < 2
    assert report.truncated is True
    assert len(report.impacted) <= params.MAX_IMPACTED


def test_tests_via_tested_by_and_callers(g):
    for n in ("target", "c1", "c2", "c3"):
        g.fn(n)
    for n in ("tt", "t1", "t2", "t3"):
        g.fn(n, test=True)
    g.edge("c1", "target")
    g.edge("c2", "c1")
    g.edge("c3", "c2")
    for t, f in (("tt", "target"), ("t1", "c1"), ("t2", "c2"), ("t3", "c3")):
        g.edge(t, f)
    derive_tested_by(g.store)
    assert {n.label for n in impact.tests_for(g.conn, g.ids["target"])} == {"tt", "t1", "t2"}  # t3 cách 3 hop


def test_test_gap_marks_untested_changed_function(g):
    g.fn("login")
    g.fn("newfn")
    g.fn("helper")
    g.fn("caller")
    g.fn("t", test=True)
    g.edge("t", "login")
    g.edge("caller", "helper")  # helper có caller, và caller có test: không phải gap
    g.edge("t", "caller")
    derive_tested_by(g.store)
    report = analyze(g.conn, g.change("login", "newfn", "helper", "t"))
    assert {n.label for n in report.test_gaps} == {"newfn"}
    assert "t" in {n.label for n in report.tests}


def test_function_with_tested_caller_within_two_hops_is_not_a_gap(g):
    g.fn("leaf")
    g.fn("mid")
    g.fn("t", test=True)
    g.edge("mid", "leaf")
    g.edge("t", "mid")
    derive_tested_by(g.store)
    assert analyze(g.conn, g.change("leaf")).test_gaps == []


def test_non_git_file_level_changes(g):
    g.fn("a")
    g.fn("b")
    g.edge("b", "a")
    cs = ChangeSet("last_index", None, [FileChange(g.ids["a"].split("::")[0], "M")], note="x")
    report = analyze(g.conn, cs)
    assert [n.label for n in report.changed_nodes] == ["a"]
    assert scores(report)["b"] == (1.0, 1)


def test_edit_outside_any_symbol_does_not_impact_importers(g):
    g.fn("a", lines=(1, 3))
    g.fn("b")
    g.edge("b", "a", EdgeType.IMPORTS, file_level=True)
    path = g.ids["a"].split("::")[0]
    cs = ChangeSet("git_head", None, [FileChange(path, "M", None, [(50, 50)])])
    report = analyze(g.conn, cs)
    assert report.changed_nodes == [] and report.impacted == []


def test_python_per_pair_import_fallback_and_class_direct_coverage(tmp_path):
    """Kiểm chứng hồi quy E3:
    1. Per-pair `(test_file, target_file)`: tệp pytest gọi hàm ở `mod_a.py` vẫn fallback `IMPORTS` sang `mod_b.py`
       (ưu tiên symbol `ServiceB` thay vì `mod_b.py#file`), còn mô-đun không ai test (`mod_untested.py`) vẫn là test_gap.
    2. `TESTED_BY (direct)` trên lớp bao ngoài (`StringUtil#class` hoặc lớp của caller `Variants#class`) phủ được
       phương thức khi test chỉ khởi tạo lớp (DI/decorator), nhưng không che lấp phương thức anh em nếu test đã có
       `TESTED_BY (direct)` vào một phương thức cụ thể của chính lớp đó."""
    conn = open_graph_db(tmp_path / "e3_reg.db")
    try:
        s = GraphStore(conn)
        s.init_project("demo", has_git=False)
        run = s.begin_run()
        for rel, is_test in [
            ("app/mod_a.py", False),
            ("app/mod_b.py", False),
            ("app/mod_untested.py", False),
            ("app/string_util.py", False),
            ("app/util.py", False),
            ("app/variants.py", False),
            ("tests/test_py.py", True),
            ("tests/test_util.py", True),
            ("tests/test_variants.py", True),
        ]:
            s.add_file(run, FileRec(rel, "python", 1, 1, rel.encode().hex().ljust(64, "0")[:64], is_test=is_test))
        s.add_nodes([
            Node("app/mod_a.py#file", NodeKind.FILE, "mod_a.py", "app/mod_a.py", file="app/mod_a.py"),
            Node("app/mod_a.py::helper#function", NodeKind.FUNCTION, "helper", "helper", file="app/mod_a.py", line_start=1, line_end=3),
            Node("app/mod_b.py#file", NodeKind.FILE, "mod_b.py", "app/mod_b.py", file="app/mod_b.py"),
            Node("app/mod_b.py::ServiceB#class", NodeKind.CLASS, "ServiceB", "ServiceB", file="app/mod_b.py", line_start=1, line_end=8),
            Node("app/mod_b.py::ServiceB.run#method", NodeKind.METHOD, "run", "ServiceB.run", file="app/mod_b.py", line_start=2, line_end=6),
            Node("app/mod_untested.py#file", NodeKind.FILE, "mod_untested.py", "app/mod_untested.py", file="app/mod_untested.py"),
            Node("app/mod_untested.py::orphan#function", NodeKind.FUNCTION, "orphan", "orphan", file="app/mod_untested.py", line_start=1, line_end=3),
            Node("app/string_util.py#file", NodeKind.FILE, "string_util.py", "app/string_util.py", file="app/string_util.py"),
            Node("app/string_util.py::StringUtil#class", NodeKind.CLASS, "StringUtil", "StringUtil", file="app/string_util.py", line_start=1, line_end=10),
            Node("app/string_util.py::StringUtil.hash#method", NodeKind.METHOD, "hash", "StringUtil.hash", file="app/string_util.py", line_start=2, line_end=5),
            Node("app/util.py#file", NodeKind.FILE, "util.py", "app/util.py", file="app/util.py"),
            Node("app/util.py::parse_attr#function", NodeKind.FUNCTION, "parse_attr", "parse_attr", file="app/util.py", line_start=1, line_end=4),
            Node("app/variants.py#file", NodeKind.FILE, "variants.py", "app/variants.py", file="app/variants.py"),
            Node("app/variants.py::Variants#class", NodeKind.CLASS, "Variants", "Variants", file="app/variants.py", line_start=1, line_end=10),
            Node("app/variants.py::Variants.import_all#method", NodeKind.METHOD, "import_all", "Variants.import_all", file="app/variants.py", line_start=2, line_end=6),
            Node("tests/test_py.py#file", NodeKind.FILE, "test_py.py", "tests/test_py.py", file="tests/test_py.py", is_test=True),
            Node("tests/test_py.py::test_a#function", NodeKind.FUNCTION, "test_a", "test_a", file="tests/test_py.py", line_start=1, line_end=4, is_test=True),
            Node("tests/test_util.py#file", NodeKind.FILE, "test_util.py", "tests/test_util.py", file="tests/test_util.py", is_test=True),
            Node("tests/test_util.py::test_su#function", NodeKind.FUNCTION, "test_su", "test_su", file="tests/test_util.py", line_start=1, line_end=4, is_test=True),
            Node("tests/test_variants.py#file", NodeKind.FILE, "test_variants.py", "tests/test_variants.py", file="tests/test_variants.py", is_test=True),
            Node("tests/test_variants.py::test_var#function", NodeKind.FUNCTION, "test_var", "test_var", file="tests/test_variants.py", line_start=1, line_end=4, is_test=True),
        ])
        s.add_edges([
            Edge("app/mod_b.py#file", "app/mod_b.py::ServiceB#class", EdgeType.DEFINES, origin=Origin.AST),
            Edge("app/mod_b.py::ServiceB#class", "app/mod_b.py::ServiceB.run#method", EdgeType.DEFINES, origin=Origin.AST),
            Edge("app/string_util.py#file", "app/string_util.py::StringUtil#class", EdgeType.DEFINES, origin=Origin.AST),
            Edge("app/string_util.py::StringUtil#class", "app/string_util.py::StringUtil.hash#method", EdgeType.DEFINES, origin=Origin.AST),
            Edge("app/variants.py#file", "app/variants.py::Variants#class", EdgeType.DEFINES, origin=Origin.AST),
            Edge("app/variants.py::Variants#class", "app/variants.py::Variants.import_all#method", EdgeType.DEFINES, origin=Origin.AST),
            # Per-pair: test_py gọi mod_a::helper nhưng chỉ import mod_b::ServiceB
            Edge("tests/test_py.py::test_a#function", "app/mod_a.py::helper#function", EdgeType.CALLS, origin=Origin.RESOLVER, line=2),
            Edge("tests/test_py.py#file", "app/mod_b.py#file", EdgeType.IMPORTS, origin=Origin.AST, line=1),
            Edge("tests/test_py.py#file", "app/mod_b.py::ServiceB#class", EdgeType.IMPORTS, origin=Origin.AST, line=1),
            # Class-level direct TESTED_BY (DI / khởi tạo Cog) trên lớp của chính nút đổi & lớp của caller 1-hop
            Edge("tests/test_util.py::test_su#function", "app/string_util.py::StringUtil#class", EdgeType.CALLS, subtype="construct", origin=Origin.RESOLVER, line=2),
            Edge("app/variants.py::Variants.import_all#method", "app/util.py::parse_attr#function", EdgeType.CALLS, origin=Origin.RESOLVER, line=4),
            Edge("tests/test_variants.py::test_var#function", "app/variants.py::Variants#class", EdgeType.CALLS, subtype="construct", origin=Origin.RESOLVER, line=2),
        ])
        derive_tested_by(s)

        # 1) mod_b.ServiceB.run phủ qua per-pair import fallback gắn trên ServiceB#class
        rep_b = analyze(conn, ChangeSet("git_head", None, [FileChange("app/mod_b.py", "M", None, [(3, 3)])]))
        assert [t.file for t in rep_b.tests] == ["tests/test_py.py"]
        assert rep_b.test_gaps == []

        # 2) mod_untested.orphan vẫn báo test_gap
        rep_u = analyze(conn, ChangeSet("git_head", None, [FileChange("app/mod_untested.py", "M", None, [(2, 2)])]))
        assert rep_u.tests == []
        assert [g.id for g in rep_u.test_gaps] == ["app/mod_untested.py::orphan#function"]

        # 3) StringUtil.hash phủ qua TESTED_BY (direct) trên StringUtil#class (hop 0) → hết gap giả
        rep_su = analyze(conn, ChangeSet("git_head", None, [FileChange("app/string_util.py", "M", None, [(3, 3)])]))
        assert [t.file for t in rep_su.tests] == ["tests/test_util.py"]
        assert rep_su.test_gaps == []

        # 4) parse_attr phủ gián tiếp qua caller 1-hop Variants.import_all → Variants#class → test_variants.py
        rep_pa = analyze(conn, ChangeSet("git_head", None, [FileChange("app/util.py", "M", None, [(2, 2)])]))
        assert [t.file for t in rep_pa.tests] == ["tests/test_variants.py"]
        assert rep_pa.test_gaps == []
    finally:
        conn.close()


def test_analyze_does_not_pull_tests_beyond_two_hops(g):
    """analyze() không kéo test ở khoảng cách 3 hop (f0 <- f1 <- f2 <- f3 <- t3)."""
    for n in ("f0", "f1", "f2", "f3"):
        g.fn(n)
    g.fn("t3", test=True)
    g.edge("f1", "f0")
    g.edge("f2", "f1")
    g.edge("f3", "f2")
    g.edge("t3", "f3")
    derive_tested_by(g.store)
    rep = analyze(g.conn, g.change("f0"))
    assert rep.tests == []
    assert [n.label for n in rep.test_gaps] == ["f0"]
