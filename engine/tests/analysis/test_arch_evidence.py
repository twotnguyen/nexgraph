from pathlib import Path

import pytest

from nexgraph_engine.analysis.arch.builder import UnknownBlock, build_view
from nexgraph_engine.analysis.arch.evidence import evidence_between


def write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


@pytest.fixture
def bookstore(copy_fixture, index_project):
    root = copy_fixture("bookstore_app")
    store, _, _ = index_project(root)
    return store, root


def test_evidence_matches_link_count(bookstore):
    store, root = bookstore
    checked = 0
    for parent in (None, "dir:lib", "dir:lib/services"):
        for l in build_view(store.conn, parent).links:
            ev = evidence_between(store.conn, l.source, l.target, limit=200)
            assert len(ev) == l.count
            for se in ev:
                assert se.file and se.edge.line >= 1
                assert se.edge.line <= len((root / se.file).read_text(encoding="utf-8").splitlines())
                assert se.edge.type.value in ("IMPORTS", "CALLS")
            checked += 1
    assert checked >= 5


def test_evidence_is_ordered_and_limited(bookstore):
    store, _ = bookstore
    full = evidence_between(store.conn, "dir:lib/screens", "dir:lib/services", limit=200)
    assert len(full) >= 2
    keys = [(se.file, se.edge.line, se.id) for se in full]
    assert keys == sorted(keys)
    one = evidence_between(store.conn, "dir:lib/screens", "dir:lib/services", limit=1)
    assert [se.id for se in one] == [full[0].id]
    assert [se.id for se in evidence_between(store.conn, "dir:lib/screens", "dir:lib/services", limit=200)] == [se.id for se in full]


def test_evidence_between_group_block(tmp_path, index_project):
    root = tmp_path / "proj"
    imports = {0: "../d15/f.dart", 16: "../d17/f.dart"}   # d15, d16, d17 nằm trong khối gộp (d11..d19)
    for d in range(20):
        head = f"import '{imports[d]}';\n" if d in imports else ""
        write(root, f"lib/d{d:02d}/f.dart", head + f"class C{d} {{}}\n")
        write(root, f"lib/d{d:02d}/h.dart", f"class H{d} {{}}\n")     # mọi thư mục có 2 tệp nên thứ tự theo nhãn
    store, _, _ = index_project(root)
    v = build_view(store.conn)
    group = v.blocks[-1]
    assert group.kind == "group"
    ev = evidence_between(store.conn, "dir:lib/d00", group.id)
    assert [(se.file, se.edge.target) for se in ev] == [("lib/d00/f.dart", "lib/d15/f.dart#file")]
    assert [l.count for l in v.links if l.source == "dir:lib/d00" and l.target == group.id] == [1]
    # liên kết nội bộ trong khối gộp hiện ra khi đi sâu
    inner = build_view(store.conn, group.id)
    assert any(l.source == "dir:lib/d16" and l.target == "dir:lib/d17" for l in inner.links)


def test_unknown_blocks_raise(bookstore):
    store, _ = bookstore
    with pytest.raises(UnknownBlock):
        evidence_between(store.conn, "dir:nope", "dir:lib")
    with pytest.raises(UnknownBlock):
        evidence_between(store.conn, "dir:lib", "zzz:1")
    assert evidence_between(store.conn, "dir:lib/models", "dir:lib/screens") == []


def test_edge_evidence_resolution_chain_and_source_policy(tmp_path: Path) -> None:
    from nexgraph_engine.analysis.arch.evidence import edge_evidence
    from nexgraph_engine.analysis.policy import SourcePolicy
    from nexgraph_engine.core.errors import ApiError
    from nexgraph_engine.core.ids import file_node_id, node_id
    from nexgraph_engine.core.schema.db import open_graph_db
    from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
    from nexgraph_engine.storage.store.graph_store import GraphStore
    from nexgraph_engine.storage.store.models import Edge, FileRec, Node

    root = tmp_path / "ev_proj"
    root.mkdir()
    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")

    conn = open_graph_db(tmp_path / "ev.db")
    try:
        store = GraphStore(conn)
        store.init_project("ev_proj", False)
        run_id = store.begin_run(files_total=3)
        store.add_file(run_id, FileRec("svc.py", "python", 100, 1, "a" * 64))
        store.add_file(run_id, FileRec("repo.py", "python", 100, 1, "b" * 64))
        store.add_file(run_id, FileRec("secret/vault.py", "python", 100, 1, "c" * 64))

        n_svc = node_id("svc.py", "run", NodeKind.FUNCTION)
        n_repo = node_id("repo.py", "save", NodeKind.FUNCTION)
        n_vault = node_id("secret/vault.py", "read_secret", NodeKind.FUNCTION)
        store.add_nodes([
            Node(file_node_id("svc.py"), NodeKind.FILE, "svc.py", "svc.py", file="svc.py"),
            Node(file_node_id("repo.py"), NodeKind.FILE, "repo.py", "repo.py", file="repo.py"),
            Node(file_node_id("secret/vault.py"), NodeKind.FILE, "vault.py", "secret/vault.py", file="secret/vault.py"),
            Node(n_svc, NodeKind.FUNCTION, "run", "run", file="svc.py", line_start=1, line_end=20),
            Node(n_repo, NodeKind.FUNCTION, "save", "save", file="repo.py", line_start=1, line_end=10),
            Node(n_vault, NodeKind.FUNCTION, "read_secret", "read_secret", file="secret/vault.py", line_start=1, line_end=5),
        ])
        store.insert_edges([
            Edge(
                n_svc,
                n_repo,
                EdgeType.CALLS,
                subtype="calls.imported",
                confidence=Confidence.INFERRED,
                confidence_score=0.8,
                origin=Origin.RESOLVER,
                line=5,
                col=4,
                call_order=0,
                control_label="await",
            ),
            Edge(
                n_svc,
                n_repo,
                EdgeType.CALLS,
                subtype="calls.imported",
                confidence=Confidence.INFERRED,
                confidence_score=0.8,
                origin=Origin.RESOLVER,
                line=12,
                col=8,
                call_order=1,
                control_label="maybe",
            ),
            Edge(
                n_repo,
                n_svc,
                EdgeType.DEPENDS_ON,
                subtype="llm.co_usage",
                confidence=Confidence.INFERRED,
                confidence_score=0.65,
                origin=Origin.LLM,
                line=None,
                col=None,
            ),
            Edge(
                n_svc,
                n_vault,
                EdgeType.CALLS,
                subtype="calls.imported",
                confidence=Confidence.INFERRED,
                confidence_score=0.8,
                origin=Origin.RESOLVER,
                line=15,
                col=4,
            ),
        ])
        store.set_run_state(run_id, "hoan_tat", files_done=3, files_total=3)
        store.commit()

        # 1. Multi-call resolution chain ordered by call_order/line
        ev = edge_evidence(store, source_id=n_svc, target_id=n_repo)
        assert ev["edge_count"] == 2
        assert ev["source_file"] == "svc.py"
        assert ev["line"] == 5
        assert ev["col"] == 4
        assert ev["resolution_method"] == "calls.imported"
        assert ev["confidence"] == "INFERRED"
        assert ev["confidence_score"] == 0.8
        assert ev["missing_reason"] is None
        assert "calls.imported" in ev["rationale"]
        assert [(item["line"], item["col"], item["control_label"]) for item in ev["resolution_chain"]] == [
            (5, 4, "await"),
            (12, 8, "maybe"),
        ]

        # 2. Specific line filter narrows to that exact call site
        ev_line12 = edge_evidence(store, source_id=n_svc, target_id=n_repo, line=12)
        assert ev_line12["edge_count"] == 1
        assert ev_line12["line"] == 12
        assert ev_line12["col"] == 8

        # 3. Inferred edge without direct line reports method & limits without fabricating a line number
        ev_no_line = edge_evidence(store, source_id=n_repo, target_id=n_svc)
        assert ev_no_line["edge_count"] == 1
        assert ev_no_line["line"] is None
        assert ev_no_line["col"] is None
        assert ev_no_line["resolution_method"] == "llm.co_usage"
        assert ev_no_line["missing_reason"] is not None
        assert "llm.co_usage" in ev_no_line["missing_reason"]
        assert "llm.co_usage" in ev_no_line["rationale"]

        # 4. SourcePolicy blocks excluded endpoints
        policy = SourcePolicy(root)
        assert edge_evidence(store, source_id=n_svc, target_id=n_repo, source=policy)["edge_count"] == 2
        with pytest.raises(ApiError) as exc_info:
            edge_evidence(store, source_id=n_svc, target_id=n_vault, source=policy)
        assert exc_info.value.code == "protected_source"
    finally:
        conn.close()


def test_http_architecture_edge_evidence_and_model_policy(api, tmp_path: Path) -> None:
    from nexgraph_engine.analysis.query.model_view import MODEL_AUDIENCE_HEADER

    root = tmp_path / "http_ev_proj"
    (root / "secret").mkdir(parents=True)
    (root / "svc.py").write_text(
        "def helper():\n    return 1\n\n"
        "def run():\n    return helper()\n",
        encoding="utf-8",
    )
    (root / "secret" / "hidden.py").write_text("def hidden_fn():\n    return 2\n", encoding="utf-8")

    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")

    r = api.get(
        f"/v1/projects/{pid}/architecture/edge-evidence",
        params={"source_id": "svc.py::run#function", "target_id": "svc.py::helper#function"},
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["edge_count"] == 1
    assert body["source_file"] == "svc.py"
    assert body["line"] == 5
    assert body["resolution_method"]
    assert body["missing_reason"] is None

    r_blocked = api.get(
        f"/v1/projects/{pid}/architecture/edge-evidence",
        params={"source_id": "svc.py::run#function", "target_id": "secret/hidden.py::hidden_fn#function"},
        headers={MODEL_AUDIENCE_HEADER: "model"},
    )
    assert r_blocked.status_code == 403
