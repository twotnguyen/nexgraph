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


def test_signature_arity_and_call_compatibility_classifications(api, tmp_path):
    """G007 Bước 04: phân biệt confirmed_break vs needs_review vs compatible vs distance_only từ nut.chu_ky."""
    from nexgraph_engine.analysis.impact.signature import parse_signature_arity
    from nexgraph_engine.analysis.query.affected import affected_query
    from nexgraph_engine.analysis.query.paths import impact_of
    from nexgraph_engine.core.ids import file_node_id, node_id

    # 1. Unit check parse_signature_arity trên nhiều ngôn ngữ
    assert (parse_signature_arity("def run(self, a: int, b: str)", language="python", node_kind="method").min_required_args) == 2
    assert (parse_signature_arity("def run(self, a: int, b: str)", language="python", node_kind="method").max_args) == 2
    opt_py = parse_signature_arity("def greet(name: str, prefix: str = 'Hi')", language="python", node_kind="function")
    assert opt_py.min_required_args == 1 and opt_py.max_args == 2 and opt_py.has_optional_or_default is True
    var_ts = parse_signature_arity("export function log(msg: string, ...args: any[])", language="typescript", node_kind="function")
    assert var_ts.is_variadic is True and var_ts.max_args is None
    opt_ts = parse_signature_arity("confirm(id: string, force?: boolean): Promise<void>", language="typescript", node_kind="method")
    assert opt_ts.min_required_args == 1 and opt_ts.max_args == 2 and opt_ts.has_optional_or_default is True
    dart_req = parse_signature_arity("void go(String? name)", language="dart", node_kind="function")
    assert dart_req.min_required_args == 1 and dart_req.max_args == 1 and dart_req.has_optional_or_default is False
    assert parse_signature_arity(None).unparseable is True

    # 2. Tích hợp với affected_query, impact_of(incompatible_calls=True) và GET /impact?incompatible_calls=true
    root = tmp_path / "sig_compat"
    root.mkdir()
    (root / "target.py").write_text(
        "class OrderSvc:\n"
        "    def confirm(self, order_id: str, force: bool):\n"
        "        return order_id\n\n"
        "def opt_fn(a: int, b: int = 1):\n"
        "    return a + b\n\n"
        "def var_fn(a: int, *rest):\n"
        "    return a\n\n"
        "def no_sig_fn(x):\n"
        "    return x\n",
        encoding="utf-8",
    )
    (root / "callers.py").write_text(
        "from target import OrderSvc, opt_fn, var_fn, no_sig_fn\n\n"
        "def bad_short(svc: OrderSvc):\n"
        "    return svc.confirm('o1')\n\n"
        "def bad_many(svc: OrderSvc):\n"
        "    return svc.confirm('o1', True, 'extra')\n\n"
        "def ok_exact(svc: OrderSvc):\n"
        "    return svc.confirm('o1', True)\n\n"
        "def spread_call(svc: OrderSvc, args):\n"
        "    return svc.confirm(*args)\n\n"
        "def outer_chain(svc: OrderSvc):\n"
        "    return bad_short(svc)\n\n"
        "def call_opt():\n"
        "    return opt_fn(1)\n\n"
        "def call_var():\n"
        "    return var_fn(1, 2)\n\n"
        "def call_nosig():\n"
        "    return no_sig_fn(1)\n",
        encoding="utf-8",
    )

    pid = api.open(root)["project_id"]
    db_path = root / ".nexgraph" / "graph.db"
    db_path.parent.mkdir(parents=True, exist_ok=True)

    # Ghi GraphStore xác định (kể cả no_sig_fn có chu_ky=NULL) để test chính xác mọi nhánh phân loại
    conn = open_graph_db(db_path)
    try:
        store = GraphStore(conn)
        store.init_project("sig_compat", False)
        run_id = store.begin_run()
        store.add_file(run_id, FileRec("target.py", "python", 300, 1, "a" * 64))
        store.add_file(run_id, FileRec("callers.py", "python", 500, 1, "b" * 64))

        confirm_id = node_id("target.py", "OrderSvc.confirm", NodeKind.METHOD)
        opt_id = node_id("target.py", "opt_fn", NodeKind.FUNCTION)
        var_id = node_id("target.py", "var_fn", NodeKind.FUNCTION)
        nosig_id = node_id("target.py", "no_sig_fn", NodeKind.FUNCTION)
        bad_short_id = node_id("callers.py", "bad_short", NodeKind.FUNCTION)
        bad_many_id = node_id("callers.py", "bad_many", NodeKind.FUNCTION)
        ok_exact_id = node_id("callers.py", "ok_exact", NodeKind.FUNCTION)
        spread_id = node_id("callers.py", "spread_call", NodeKind.FUNCTION)
        outer_id = node_id("callers.py", "outer_chain", NodeKind.FUNCTION)
        call_opt_id = node_id("callers.py", "call_opt", NodeKind.FUNCTION)
        call_var_id = node_id("callers.py", "call_var", NodeKind.FUNCTION)
        call_nosig_id = node_id("callers.py", "call_nosig", NodeKind.FUNCTION)

        store.add_nodes([
            Node(file_node_id("target.py"), NodeKind.FILE, "target.py", "target.py", "python", "target.py"),
            Node(file_node_id("callers.py"), NodeKind.FILE, "callers.py", "callers.py", "python", "callers.py"),
            Node(confirm_id, NodeKind.METHOD, "confirm", "OrderSvc.confirm", "python", "target.py", 2, 3, signature="def confirm(self, order_id: str, force: bool)"),
            Node(opt_id, NodeKind.FUNCTION, "opt_fn", "opt_fn", "python", "target.py", 5, 6, signature="def opt_fn(a: int, b: int = 1)"),
            Node(var_id, NodeKind.FUNCTION, "var_fn", "var_fn", "python", "target.py", 8, 9, signature="def var_fn(a: int, *rest)"),
            Node(nosig_id, NodeKind.FUNCTION, "no_sig_fn", "no_sig_fn", "python", "target.py", 11, 12, signature=None),
            Node(bad_short_id, NodeKind.FUNCTION, "bad_short", "bad_short", "python", "callers.py", 3, 4, signature="def bad_short(svc: OrderSvc)"),
            Node(bad_many_id, NodeKind.FUNCTION, "bad_many", "bad_many", "python", "callers.py", 6, 7, signature="def bad_many(svc: OrderSvc)"),
            Node(ok_exact_id, NodeKind.FUNCTION, "ok_exact", "ok_exact", "python", "callers.py", 9, 10, signature="def ok_exact(svc: OrderSvc)"),
            Node(spread_id, NodeKind.FUNCTION, "spread_call", "spread_call", "python", "callers.py", 12, 13, signature="def spread_call(svc: OrderSvc, args)"),
            Node(outer_id, NodeKind.FUNCTION, "outer_chain", "outer_chain", "python", "callers.py", 15, 16, signature="def outer_chain(svc: OrderSvc)"),
            Node(call_opt_id, NodeKind.FUNCTION, "call_opt", "call_opt", "python", "callers.py", 18, 19, signature="def call_opt()"),
            Node(call_var_id, NodeKind.FUNCTION, "call_var", "call_var", "python", "callers.py", 21, 22, signature="def call_var()"),
            Node(call_nosig_id, NodeKind.FUNCTION, "call_nosig", "call_nosig", "python", "callers.py", 24, 25, signature="def call_nosig()"),
        ])
        store.add_edges([
            Edge(bad_short_id, confirm_id, EdgeType.CALLS, line=4),
            Edge(bad_many_id, confirm_id, EdgeType.CALLS, line=7),
            Edge(ok_exact_id, confirm_id, EdgeType.CALLS, line=10),
            Edge(spread_id, confirm_id, EdgeType.CALLS, line=13),
            Edge(outer_id, bad_short_id, EdgeType.CALLS, line=16),
            Edge(call_opt_id, opt_id, EdgeType.CALLS, line=19),
            Edge(call_var_id, var_id, EdgeType.CALLS, line=22),
            Edge(call_nosig_id, nosig_id, EdgeType.CALLS, line=25),
        ])
        store.set_run_state(run_id, "hoan_tat", files_done=2, files_total=2)
        store.commit()

        aff = affected_query(store, confirm_id, root=root, relation_filter="calls", depth=2)
        hits = {h["node"]["id"]: h for h in aff["hits"]}
        assert hits[bad_short_id]["compatibility_status"] == "confirmed_break"
        assert hits[bad_short_id]["caller_arg_count"] == 1
        assert hits[bad_short_id]["callee_min_args"] == 2
        assert hits[bad_short_id]["callee_max_args"] == 2

        assert hits[bad_many_id]["compatibility_status"] == "confirmed_break"
        assert hits[bad_many_id]["caller_arg_count"] == 3

        assert hits[ok_exact_id]["compatibility_status"] == "compatible"
        assert hits[ok_exact_id]["caller_arg_count"] == 2
        assert hits[ok_exact_id]["compatibility_reason"] is None

        assert hits[spread_id]["compatibility_status"] == "needs_review"
        assert hits[spread_id]["caller_arg_count"] is None

        # Depth 2 tuyệt đối không bị đánh confirmed_break
        assert hits[outer_id]["depth"] == 2
        assert hits[outer_id]["compatibility_status"] == "distance_only"

        # Default/optional, variadic, NULL chu_ky -> đều về needs_review bảo thủ
        assert affected_query(store, opt_id, root=root, relation_filter="calls", depth=1)["hits"][0]["compatibility_status"] == "needs_review"
        assert affected_query(store, var_id, root=root, relation_filter="calls", depth=1)["hits"][0]["compatibility_status"] == "needs_review"
        assert affected_query(store, nosig_id, root=root, relation_filter="calls", depth=1)["hits"][0]["compatibility_status"] == "needs_review"

        # impact_of(incompatible_calls=True) chỉ trả các lời gọi không tương thích / cần rà (không gồm ok_exact)
        imp = impact_of(store, confirm_id, incompatible_calls=True, root=root)
        incompat_ids = {c["caller_id"]: c for c in imp["incompatible_calls"]}
        assert set(incompat_ids) == {bad_short_id, bad_many_id, spread_id}
        assert ok_exact_id not in incompat_ids
        assert incompat_ids[bad_short_id]["callee_id"] == confirm_id
        assert incompat_ids[bad_short_id]["caller_file"] == "callers.py"
        assert incompat_ids[bad_short_id]["callee_file"] == "target.py"

        # Mặc định incompatible_calls=False không phát field incompatible_calls
        assert "incompatible_calls" not in impact_of(store, confirm_id)
    finally:
        conn.close()

    # HTTP GET /v1/projects/{pid}/impact?incompatible_calls=true
    r_http = api.get(
        f"/v1/projects/{pid}/impact",
        params={"node": confirm_id, "incompatible_calls": "true"},
    )
    assert r_http.status_code == 200
    http_body = r_http.json()
    assert "incompatible_calls" in http_body
    assert {c["caller_id"] for c in http_body["incompatible_calls"]} == {bad_short_id, bad_many_id, spread_id}
    assert call_opt_id and call_var_id and call_nosig_id and file_node_id("target.py")


def test_legacy_indexer_and_refresh_populate_signatures_and_detect_break(tmp_path):
    """Bug 1: legacy_indexer (extract_generic) & legacy_refresh lưu nut.chu_ky cho FUNCTION/METHOD, không ghi cho CLASS."""
    import threading
    from nexgraph_engine.analysis.query.affected import affected_query
    from nexgraph_engine.analysis.query.paths import impact_of
    from nexgraph_engine.pipeline.legacy_indexer import Indexer
    from nexgraph_engine.pipeline.legacy_refresh import refresh_project

    root = tmp_path / "ts_sig_proj"
    (root / "src").mkdir(parents=True)
    (root / "src" / "enrollments.service.ts").write_text(
        "export class EnrollmentsService {\n"
        "  async isEnrolled(userId: string, courseId: string): Promise<boolean> {\n"
        "    return Boolean(userId && courseId);\n"
        "  }\n"
        "}\n",
        encoding="utf-8",
    )
    (root / "src" / "access.service.ts").write_text(
        "import { EnrollmentsService } from './enrollments.service';\n\n"
        "export class AccessService {\n"
        "  constructor(private readonly enrollmentsService: EnrollmentsService) {}\n"
        "  async canAccessCourse(userId: string, courseId: string) {\n"
        "    return this.enrollmentsService.isEnrolled(userId, courseId);\n"
        "  }\n"
        "}\n",
        encoding="utf-8",
    )
    (root / "src" / "orders.service.ts").write_text(
        "import { EnrollmentsService } from './enrollments.service';\n\n"
        "export class OrdersService {\n"
        "  constructor(private readonly enrollmentsService: EnrollmentsService) {}\n"
        "  async create(userId: string, courseId: string) {\n"
        "    return this.enrollmentsService.isEnrolled(userId, courseId);\n"
        "  }\n"
        "}\n",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "ts_sig.db")
    try:
        store = GraphStore(conn)
        store.init_project("ts-sig", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat"

        # Kiểm tra nut.chu_ky được điền cho FUNCTION/METHOD và vẫn NULL cho CLASS
        is_enrolled_id = "src/enrollments.service.ts::EnrollmentsService.isEnrolled#method"
        class_id = "src/enrollments.service.ts::EnrollmentsService#class"
        enrolled_node = store.get_node(is_enrolled_id)
        class_node = store.get_node(class_id)
        assert enrolled_node is not None and enrolled_node.signature is not None
        assert "isEnrolled(userId: string, courseId: string)" in enrolled_node.signature
        assert class_node is not None and class_node.signature is None

        # Sửa chữ ký isEnrolled thêm tham số bắt buộc thứ 3 + cập nhật AccessService đủ 3, giữ OrdersService 2 đối số
        (root / "src" / "enrollments.service.ts").write_text(
            "export class EnrollmentsService {\n"
            "  async isEnrolled(userId: string, courseId: string, requireActive: boolean): Promise<boolean> {\n"
            "    return Boolean(userId && courseId && requireActive);\n"
            "  }\n"
            "}\n",
            encoding="utf-8",
        )
        (root / "src" / "access.service.ts").write_text(
            "import { EnrollmentsService } from './enrollments.service';\n\n"
            "export class AccessService {\n"
            "  constructor(private readonly enrollmentsService: EnrollmentsService) {}\n"
            "  async canAccessCourse(userId: string, courseId: string) {\n"
            "    return this.enrollmentsService.isEnrolled(userId, courseId, true);\n"
            "  }\n"
            "}\n",
            encoding="utf-8",
        )

        ref_res = refresh_project(store, root)
        assert ref_res.changed >= 2

        updated_node = store.get_node(is_enrolled_id)
        assert updated_node is not None and updated_node.signature is not None
        assert "requireActive: boolean" in updated_node.signature

        aff = affected_query(store, is_enrolled_id, root=root, relation_filter="calls", depth=2)
        hits = {h["node"]["id"]: h for h in aff["hits"]}
        orders_create_id = "src/orders.service.ts::OrdersService.create#method"
        access_can_id = "src/access.service.ts::AccessService.canAccessCourse#method"
        assert hits[orders_create_id]["compatibility_status"] == "confirmed_break"
        assert hits[orders_create_id]["caller_arg_count"] == 2
        assert hits[orders_create_id]["callee_min_args"] == 3
        assert hits[access_can_id]["compatibility_status"] == "compatible"
        assert hits[access_can_id]["caller_arg_count"] == 3

        imp = impact_of(store, is_enrolled_id, incompatible_calls=True, root=root)
        assert [c["caller_id"] for c in imp["incompatible_calls"]] == [orders_create_id]
        assert imp["incompatible_calls"][0]["compatibility_status"] == "confirmed_break"
    finally:
        conn.close()


def test_signature_class_kind_attributes_generics_and_receivers(tmp_path):
    """Bug 2 & Bug 3: CLASS không bao giờ confirmed_break; C# [Attr], TS <T=() => void>, const fn: ..., Rust/C# receivers."""
    from nexgraph_engine.analysis.impact.signature import assess_call_compatibility, parse_signature_arity

    # Bug 2: NodeKind.CLASS với signature class UserService(BaseService) -> needs_review, không bao giờ confirmed_break
    cls_arity = parse_signature_arity("class UserService(BaseService)", language="python", node_kind="class")
    assert cls_arity.unparseable is True
    for kw in (
        "class UserService(BaseService)",
        "export class OrderService(Base)",
        "interface IFoo(Bar)",
        "struct Point(a, b)",
        "enum Status(A, B)",
        "trait Runner(Base)",
    ):
        assert parse_signature_arity(kw).unparseable is True

    root = tmp_path / "edge_sig"
    root.mkdir()
    (root / "caller.py").write_text("def make():\n    return UserService()\n", encoding="utf-8")
    conn = open_graph_db(tmp_path / "edge_sig.db")
    try:
        store = GraphStore(conn)
        caller_node = Node("caller.py::make#function", NodeKind.FUNCTION, "make", "make", "python", "caller.py", 1, 2)
        class_callee = Node(
            "models.py::UserService#class",
            NodeKind.CLASS,
            "UserService",
            "UserService",
            "python",
            "models.py",
            1,
            5,
            signature="class UserService(BaseService)",
        )
        compat = assess_call_compatibility(
            store,
            caller=caller_node,
            callee=class_callee,
            via_relation="CALLS",
            depth=1,
            via_file="caller.py",
            via_line=2,
            root=root,
        )
        assert compat.status == "needs_review"
    finally:
        conn.close()

    # Bug 3a: C# attributes [HttpGet("users")] không bị bắt nhầm ("users")
    cs_attr = parse_signature_arity('[HttpGet("users")] public IActionResult List()', language="csharp", node_kind="method")
    assert not cs_attr.unparseable and cs_attr.min_required_args == 0 and cs_attr.max_args == 0
    cs_attr_bad = parse_signature_arity('[HttpGet("users") public IActionResult List()', language="csharp", node_kind="method")
    assert cs_attr_bad.unparseable is True

    # Bug 3b: TypeScript <T = (a: number, b: number) => void>(x: T) bỏ qua (...) bên trong <...>
    ts_gen = parse_signature_arity(
        "function foo<T = (a: number, b: number) => void>(x: T)",
        language="typescript",
        node_kind="function",
    )
    assert not ts_gen.unparseable and ts_gen.min_required_args == 1 and ts_gen.max_args == 1

    # Bug 3c: Type annotation trước dấu `=` (`const fn: (a: number, b: number) => void = (x) => ...`) -> bảo thủ needs_review
    ts_const_ann = parse_signature_arity(
        "const fn: (a: number, b: number) => void = (x) => x",
        language="typescript",
        node_kind="function",
    )
    assert ts_const_ann.unparseable is True

    # Bug 3d: Rust lifetime receivers (&'a self, &'a mut self, 'a mut self) & C# extension receiver (this string s)
    for r_sig in (
        "pub fn get(&'a self, id: u64)",
        "pub fn set(&'a mut self, id: u64)",
        "pub fn own('a mut self, id: u64)",
    ):
        rs = parse_signature_arity(r_sig, language="rust", node_kind="method")
        assert not rs.unparseable and rs.min_required_args == 1 and rs.max_args == 1, r_sig

    cs_ext = parse_signature_arity(
        "public static int WordCount(this string s, bool strict)",
        language="csharp",
        node_kind="method",
    )
    assert not cs_ext.unparseable and cs_ext.min_required_args == 1 and cs_ext.max_args == 1
