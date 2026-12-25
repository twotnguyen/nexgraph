import pytest

from nexgraph_engine.indexing.index.tested_by import derive_tested_by
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node

LIB, TST = "lib/a.dart", "test/a_test.dart"


@pytest.fixture
def store(tmp_path):
    conn = open_graph_db(tmp_path / "graph.db")
    s = GraphStore(conn)
    s.init_project("demo", has_git=False)
    run = s.begin_run()
    s.add_file(run, FileRec(LIB, "dart", 1, 1, "a" * 64))
    s.add_file(run, FileRec(TST, "dart", 1, 1, "b" * 64, is_test=True))
    s.add_nodes([
        Node(f"{LIB}::f#function", NodeKind.FUNCTION, "f", "f", file=LIB, line_start=1, line_end=3),
        Node(f"{LIB}::g#function", NodeKind.FUNCTION, "g", "g", file=LIB, line_start=4, line_end=6),
        Node(f"{TST}::t1#test", NodeKind.TEST, "t1", "t1", file=TST, line_start=1, line_end=5, is_test=True),
        Node(f"{TST}::t2#test", NodeKind.TEST, "t2", "t2", file=TST, line_start=6, line_end=9, is_test=True),
        Node(f"{TST}::helper#function", NodeKind.FUNCTION, "helper", "helper", file=TST, line_start=10, line_end=12,
             is_test=True),
    ])
    yield s
    conn.close()


def call(src, dst, line, score=0.9):
    return Edge(src, dst, EdgeType.CALLS, confidence=Confidence.INFERRED, confidence_score=score,
                origin=Origin.RESOLVER, line=line, col=0)


def _tested(store):
    return {(e.edge.source, e.edge.target): e for e in
            (store.neighbors(f"{LIB}::f#function", types={EdgeType.TESTED_BY}).edges
             + store.neighbors(f"{LIB}::g#function", types={EdgeType.TESTED_BY}).edges)}


def test_test_calls_become__tested(store):
    f, t1 = f"{LIB}::f#function", f"{TST}::t1#test"
    store.add_edges([call(t1, f, 2)])
    assert derive_tested_by(store) == 1
    edges = _tested(store)
    assert set(edges) == {(f, t1)}  # hướng: từ nút được kiểm thử tới test
    e = edges[(f, t1)].edge
    assert (e.subtype, e.confidence, e.origin, e.line) == ("tested_by.direct", Confidence.INFERRED, Origin.RESOLVER, None)


def test_one_edge_per_pair(store):
    f, t1 = f"{LIB}::f#function", f"{TST}::t1#test"
    store.add_edges([call(t1, f, 2, 0.5), call(t1, f, 3, 0.9), call(t1, f, 4, 0.7)])
    assert derive_tested_by(store) == 1
    assert _tested(store)[(f, t1)].edge.confidence_score == 0.9


def test_test_to_test_calls_ignored(store):
    t1, helper = f"{TST}::t1#test", f"{TST}::helper#function"
    store.add_edges([call(t1, helper, 2)])
    assert derive_tested_by(store) == 0


def test_idempotent_and_edge_ids_stable(store):
    f, t1 = f"{LIB}::f#function", f"{TST}::t1#test"
    store.add_edges([call(t1, f, 2)])
    derive_tested_by(store)
    first = _tested(store)[(f, t1)].id
    derive_tested_by(store)
    assert _tested(store)[(f, t1)].id == first
    assert store.stats()["edges_by_type"]["TESTED_BY"] == 1


def test_removed_when_call_removed(store):
    f, g = f"{LIB}::f#function", f"{LIB}::g#function"
    t1, t2 = f"{TST}::t1#test", f"{TST}::t2#test"
    store.add_edges([call(t1, f, 2), call(t2, g, 7)])
    derive_tested_by(store)
    store.conn.execute("DELETE FROM canh WHERE loai_canh = 'CALLS' AND ma_nut_nguon = (SELECT ma_nut FROM nut WHERE id_nut = ?)", (t1,))
    derive_tested_by(store)
    assert set(_tested(store)) == {(g, t2)}


def test_indexer_runs_it(copy_fixture, index_project):
    store, _, _ = index_project(copy_fixture("bookstore_app"))
    assert store.stats()["edges_by_type"]["TESTED_BY"] >= 2
    login = "lib/services/auth_service.dart::AuthService.login#method"
    cls_ = "lib/services/auth_service.dart::AuthService#class"
    t = "test/auth_service_test.dart::login returns a user#test"
    for src in (login, cls_):
        targets = {e.edge.target for e in store.neighbors(src, direction="out", types={EdgeType.TESTED_BY}).edges}
        assert targets == {t}
    # không có cạnh ngược lại
    assert not store.neighbors(t, direction="out", types={EdgeType.TESTED_BY}).edges


def test_derivation_scales_linearly_with_edge_count(tmp_path):
    """Trước H6 mỗi lần đồng bộ quét cả bảng tạm cho từng cạnh (82 s với 62.000 cạnh ở hermes-agent)."""
    import time
    conn = open_graph_db(tmp_path / "big.db")
    s = GraphStore(conn)
    s.init_project("big", has_git=False)
    run = s.begin_run()
    s.add_file(run, FileRec(LIB, "dart", 1, 1, "a" * 64))
    s.add_file(run, FileRec(TST, "dart", 1, 1, "b" * 64, is_test=True))
    n = 30_000
    nodes = [Node(f"{LIB}::f{i}#function", NodeKind.FUNCTION, f"f{i}", f"f{i}", file=LIB, line_start=1, line_end=2) for i in range(n)]
    nodes += [Node(f"{TST}::t{i}#test", NodeKind.TEST, f"t{i}", f"t{i}", file=TST, line_start=1, line_end=2, is_test=True) for i in range(n)]
    s.add_nodes(nodes)
    s.add_edges([call(f"{TST}::t{i}#test", f"{LIB}::f{i}#function", 2) for i in range(n)])
    assert derive_tested_by(s) == n
    t = time.perf_counter()
    assert derive_tested_by(s) == n  # lần đồng bộ thứ hai (refresh): đã có n cạnh TESTED_BY để so
    elapsed = time.perf_counter() - t
    conn.close()
    assert elapsed < 5.0, f"derive_tested_by chậm bất thường: {elapsed:.1f}s cho {n} cạnh"


def test_csharp_xunit_mstest_nunit_attributes_recognized_even_outside_test_dir(tmp_path):
    """Nhận diện attribute test C# xUnit (`[Fact]`/`[Theory]`), MSTest (`[TestMethod]`/`[DataTestMethod]`)
    và NUnit (`[TestCase]`/`[TestCaseSource]`) ngay cả khi tệp không mang hậu tố `*Test.cs`/`*Tests.cs`."""
    conn = open_graph_db(tmp_path / "cs_attrs.db")
    try:
        s = GraphStore(conn)
        s.init_project("cs", has_git=False)
        run = s.begin_run()
        s.add_file(run, FileRec("src/Calc.cs", "csharp", 1, 1, "a" * 64, is_test=False))
        s.add_file(run, FileRec("specs/CalcSpecs.cs", "csharp", 1, 1, "b" * 64, is_test=False))
        s.add_nodes([
            Node("src/Calc.cs::Calc#class", NodeKind.CLASS, "Calc", "Calc", language="csharp", file="src/Calc.cs", line_start=1, line_end=6),
            Node("src/Calc.cs::Calc.Add#method", NodeKind.METHOD, "Add", "Calc.Add", language="csharp", file="src/Calc.cs", line_start=2, line_end=5),
            Node("specs/CalcSpecs.cs::CalcSpecs.T1#method", NodeKind.METHOD, "T1", "CalcSpecs.T1", language="csharp",
                 file="specs/CalcSpecs.cs", line_start=2, line_end=3, is_test=False, signature="[Fact] public void T1()"),
            Node("specs/CalcSpecs.cs::CalcSpecs.T2#method", NodeKind.METHOD, "T2", "CalcSpecs.T2", language="csharp",
                 file="specs/CalcSpecs.cs", line_start=4, line_end=5, is_test=False, signature="[Theory] public void T2(int x)"),
            Node("specs/CalcSpecs.cs::CalcSpecs.T3#method", NodeKind.METHOD, "T3", "CalcSpecs.T3", language="csharp",
                 file="specs/CalcSpecs.cs", line_start=6, line_end=7, is_test=False, signature="[TestMethod] public void T3()"),
            Node("specs/CalcSpecs.cs::CalcSpecs.T4#method", NodeKind.METHOD, "T4", "CalcSpecs.T4", language="csharp",
                 file="specs/CalcSpecs.cs", line_start=8, line_end=9, is_test=False, signature="[DataTestMethod] public void T4(int x)"),
            Node("specs/CalcSpecs.cs::CalcSpecs.T5#method", NodeKind.METHOD, "T5", "CalcSpecs.T5", language="csharp",
                 file="specs/CalcSpecs.cs", line_start=10, line_end=11, is_test=False, signature="[TestCase(1)] public void T5(int x)"),
            Node("specs/CalcSpecs.cs::CalcSpecs.T6#method", NodeKind.METHOD, "T6", "CalcSpecs.T6", language="csharp",
                 file="specs/CalcSpecs.cs", line_start=12, line_end=13, is_test=False, signature="[TestCaseSource(nameof(Cases))] public void T6(int x)"),
        ])
        s.add_edges([
            Edge("specs/CalcSpecs.cs::CalcSpecs.T1#method", "src/Calc.cs::Calc#class", EdgeType.CALLS, subtype="calls.construct", line=2),
            Edge("specs/CalcSpecs.cs::CalcSpecs.T2#method", "src/Calc.cs::Calc.Add#method", EdgeType.CALLS, line=4),
            Edge("specs/CalcSpecs.cs::CalcSpecs.T3#method", "src/Calc.cs::Calc#class", EdgeType.CALLS, subtype="calls.construct", line=6),
            Edge("specs/CalcSpecs.cs::CalcSpecs.T4#method", "src/Calc.cs::Calc.Add#method", EdgeType.CALLS, line=8),
            Edge("specs/CalcSpecs.cs::CalcSpecs.T5#method", "src/Calc.cs::Calc#class", EdgeType.REFERENCES, subtype="instantiates", line=10),
            Edge("specs/CalcSpecs.cs::CalcSpecs.T6#method", "src/Calc.cs::Calc.Add#method", EdgeType.CALLS, line=12),
        ])
        count = derive_tested_by(s)
        assert count == 6
        cls_tests = {e.edge.target for e in s.neighbors("src/Calc.cs::Calc#class", direction="out", types={EdgeType.TESTED_BY}).edges}
        add_tests = {e.edge.target for e in s.neighbors("src/Calc.cs::Calc.Add#method", direction="out", types={EdgeType.TESTED_BY}).edges}
        assert cls_tests == {
            "specs/CalcSpecs.cs::CalcSpecs.T1#method",
            "specs/CalcSpecs.cs::CalcSpecs.T3#method",
            "specs/CalcSpecs.cs::CalcSpecs.T5#method",
        }
        assert add_tests == {
            "specs/CalcSpecs.cs::CalcSpecs.T2#method",
            "specs/CalcSpecs.cs::CalcSpecs.T4#method",
            "specs/CalcSpecs.cs::CalcSpecs.T6#method",
        }
    finally:
        conn.close()


def test_new_class_instantiates_references_derives_direct_tested_by(store):
    """Lời gọi khởi tạo `new Class()` (`REFERENCES` subtype `instantiates`) cũng sinh TESTED_BY direct."""
    store.add_nodes([
        Node(f"{LIB}::Svc#class", NodeKind.CLASS, "Svc", "Svc", file=LIB, line_start=10, line_end=15),
    ])
    store.add_edges([
        Edge(f"{TST}::t1#test", f"{LIB}::Svc#class", EdgeType.REFERENCES,
             confidence=Confidence.EXTRACTED, confidence_score=1.0, origin=Origin.AST, subtype="instantiates", line=2),
    ])
    assert derive_tested_by(store) == 1
    edges = store.neighbors(f"{LIB}::Svc#class", direction="out", types={EdgeType.TESTED_BY}).edges
    assert len(edges) == 1
    assert edges[0].edge.target == f"{TST}::t1#test"
    assert edges[0].edge.subtype == "tested_by.direct"
