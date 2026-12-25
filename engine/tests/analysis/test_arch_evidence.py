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


def _build_g031_diff_store(tmp_path: Path):
    from nexgraph_engine.core.ids import file_node_id
    from nexgraph_engine.core.schema.db import open_graph_db
    from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
    from nexgraph_engine.storage.store.graph_store import GraphStore
    from nexgraph_engine.storage.store.models import Edge, FileRec, Node

    root = tmp_path / "g031_diff_proj"
    root.mkdir()
    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")
    (root / "app.py").write_text("def A():\n    return B()\n\ndef B():\n    return C()\n\ndef C():\n    return 1\n", encoding="utf-8")
    (root / "dup.py").write_text("def B():\n    return 2\n", encoding="utf-8")
    (root / "secret").mkdir()
    (root / "secret" / "hidden.py").write_text("def hidden_fn():\n    return 3\n", encoding="utf-8")

    conn = open_graph_db(tmp_path / "g031_diff.db")
    store = GraphStore(conn)
    store.init_project("g031_diff_proj", False)
    run_id = store.begin_run(files_total=3)
    store.add_file(run_id, FileRec("app.py", "python", 100, 1, "a" * 64))
    store.add_file(run_id, FileRec("dup.py", "python", 100, 1, "b" * 64))
    store.add_file(run_id, FileRec("secret/hidden.py", "python", 100, 1, "c" * 64))

    n_a = "app.py::A#function"
    n_b = "app.py::B#function"
    n_c = "app.py::C#function"
    n_d = "dup.py::B#function"
    n_h = "secret/hidden.py::hidden_fn#function"

    store.add_nodes([
        Node(file_node_id("app.py"), NodeKind.FILE, "app.py", "app.py", file="app.py"),
        Node(file_node_id("dup.py"), NodeKind.FILE, "dup.py", "dup.py", file="dup.py"),
        Node(file_node_id("secret/hidden.py"), NodeKind.FILE, "hidden.py", "secret/hidden.py", file="secret/hidden.py"),
        Node(n_a, NodeKind.FUNCTION, "A", "app.A", file="app.py", line_start=1, line_end=2),
        Node(n_b, NodeKind.FUNCTION, "B", "app.B", file="app.py", line_start=4, line_end=5),
        Node(n_c, NodeKind.FUNCTION, "C", "app.C", file="app.py", line_start=7, line_end=8),
        Node(n_d, NodeKind.FUNCTION, "B", "dup.B", file="dup.py", line_start=1, line_end=2),
        Node(n_h, NodeKind.FUNCTION, "hidden_fn", "secret.hidden_fn", file="secret/hidden.py", line_start=1, line_end=2),
    ])
    store.insert_edges([
        Edge(n_a, n_b, EdgeType.CALLS, confidence=Confidence.EXTRACTED, origin=Origin.AST, line=2, col=4),
        Edge(n_b, n_c, EdgeType.CALLS, confidence=Confidence.EXTRACTED, origin=Origin.AST, line=5, col=4),
        Edge(n_c, n_h, EdgeType.CALLS, confidence=Confidence.EXTRACTED, origin=Origin.AST, line=8, col=4),
    ])
    store.set_run_state(run_id, "hoan_tat", files_done=3, files_total=3)
    store.commit()
    return store, conn, root, (n_a, n_b, n_c, n_d, n_h)


def test_diagram_diff_matches_direction_across_all_four_formats(tmp_path: Path) -> None:
    import json

    from nexgraph_engine.analysis.arch.evidence import evidence_for
    from nexgraph_engine.analysis.policy import SourcePolicy

    store, conn, root, (n_a, n_b, n_c, n_d, n_h) = _build_g031_diff_store(tmp_path)
    try:
        policy = SourcePolicy(root)
        edge_count_before = conn.execute("SELECT count(*) FROM canh").fetchone()[0]

        # 1. Mermaid: A->B (match), C->B (reversed B->C), solo_b["B"] (ambiguous with n_b & n_d)
        mermaid_src = (
            "flowchart TD\n"
            f'    {n_a}["A"] --> {n_b}["B"]\n'
            f'    {n_c}["C"] --> {n_b}["B"]\n'
            '    solo_b["B"]\n'
        )
        res_mmd = evidence_for(store, view="diagram_diff", diagram_source=mermaid_src, diagram_format="mermaid", source=policy)
        assert res_mmd["security_blocked"] is False
        assert res_mmd["summary"] == {"match": 1, "reversed": 1, "missing": 0, "extra": 0, "ambiguous": 1}
        rev_items = [i for i in res_mmd["items"] if i["status"] == "reversed"]
        assert len(rev_items) == 1
        assert rev_items[0]["evidence_file"] == "app.py"
        assert rev_items[0]["evidence_line"] == 5
        ambig_items = [i for i in res_mmd["items"] if i["status"] == "ambiguous_node"]
        assert len(ambig_items) == 1
        assert set(ambig_items[0]["candidate_node_ids"]) == {n_b, n_d}

        # Changing label / avoiding explicit ID on ambiguous node must NOT guess-connect via text
        mermaid_ambig_edge = (
            "flowchart TD\n"
            f'    {n_a}["A"] --> solo_b["B"]\n'
            f'    {n_c}["C"]\n'
        )
        res_ambig = evidence_for(
            store, view="diagram_diff", diagram_source=mermaid_ambig_edge, diagram_format="mermaid", source=policy
        )
        assert res_ambig["summary"]["match"] == 0
        assert res_ambig["summary"]["ambiguous"] == 1
        assert res_ambig["summary"]["extra"] == 1

        # 2. draw.io XML
        drawio_src = (
            '<mxfile><diagram id="d1" name="Page-1"><mxGraphModel><root>'
            '<mxCell id="0"/><mxCell id="1" parent="0"/>'
            f'<mxCell id="{n_a}" value="A" vertex="1" parent="1"/>'
            f'<mxCell id="{n_b}" value="B" vertex="1" parent="1"/>'
            f'<mxCell id="{n_c}" value="C" vertex="1" parent="1"/>'
            '<mxCell id="solo_b" value="B" vertex="1" parent="1"/>'
            f'<mxCell id="e1" edge="1" source="{n_a}" target="{n_b}" parent="1"/>'
            f'<mxCell id="e2" edge="1" source="{n_c}" target="{n_b}" parent="1"/>'
            '</root></mxGraphModel></diagram></mxfile>'
        )
        res_drawio = evidence_for(store, view="diagram_diff", diagram_source=drawio_src, diagram_format="drawio", source=policy)
        assert res_drawio["summary"] == {"match": 1, "reversed": 1, "missing": 0, "extra": 0, "ambiguous": 1}

        # 3. Excalidraw JSON
        excalidraw_src = json.dumps({
            "type": "excalidraw",
            "version": 2,
            "elements": [
                {"id": n_a, "type": "rectangle", "text": "A"},
                {"id": n_b, "type": "rectangle", "text": "B"},
                {"id": n_c, "type": "rectangle", "text": "C"},
                {"id": "solo_b", "type": "rectangle", "text": "B"},
                {
                    "id": "arr1", "type": "arrow",
                    "startBinding": {"elementId": n_a},
                    "endBinding": {"elementId": n_b},
                    "startArrowhead": None, "endArrowhead": "arrow",
                },
                {
                    "id": "arr2", "type": "arrow",
                    "startBinding": {"elementId": n_c},
                    "endBinding": {"elementId": n_b},
                    "startArrowhead": None, "endArrowhead": "arrow",
                },
            ],
        })
        res_exc = evidence_for(store, view="diagram_diff", diagram_source=excalidraw_src, diagram_format="excalidraw", source=policy)
        assert res_exc["summary"] == {"match": 1, "reversed": 1, "missing": 0, "extra": 0, "ambiguous": 1}

        # 4. SVG XML
        svg_src = (
            '<svg xmlns="http://www.w3.org/2000/svg">'
            f'<g class="node" data-node-id="{n_a}"><text>A</text></g>'
            f'<g class="node" data-node-id="{n_b}"><text>B</text></g>'
            f'<g class="node" data-node-id="{n_c}"><text>C</text></g>'
            '<g class="node" id="solo_b"><text>B</text></g>'
            f'<path data-from="{n_a}" data-to="{n_b}"/>'
            f'<path data-from="{n_c}" data-to="{n_b}"/>'
            '</svg>'
        )
        res_svg = evidence_for(store, view="diagram_diff", diagram_source=svg_src, diagram_format="svg", source=policy)
        assert res_svg["summary"] == {"match": 1, "reversed": 1, "missing": 0, "extra": 0, "ambiguous": 1}

        # SourcePolicy hides secret/hidden.py::hidden_fn#function so referencing it never matches graph edge
        secret_mmd = f"flowchart TD\n    {n_c} --> {n_h}\n"
        res_sec = evidence_for(store, view="diagram_diff", diagram_source=secret_mmd, diagram_format="mermaid", source=policy)
        assert res_sec["summary"]["match"] == 0
        assert res_sec["summary"]["extra"] == 1

        # Reading diagrams must NEVER mutate graph.db
        assert conn.execute("SELECT count(*) FROM canh").fetchone()[0] == edge_count_before
    finally:
        conn.close()


def test_diagram_diff_blocks_xxe_entity_expansion_light_dom_and_duplicate_attrs(tmp_path: Path) -> None:
    import json

    from nexgraph_engine.analysis.arch.diagram_diff import diff_diagram_with_graph

    store, conn, _, _ = _build_g031_diff_store(tmp_path)
    try:
        # 1. XXE / external DTD
        xxe_svg = (
            '<?xml version="1.0"?>'
            '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>'
            '<svg xmlns="http://www.w3.org/2000/svg"><text>&xxe;</text></svg>'
        )
        r_xxe = diff_diagram_with_graph(store, source_text=xxe_svg, diagram_format="svg")
        assert r_xxe["security_blocked"] is True
        assert "xml_dtd_or_entity_forbidden" in r_xxe["security_violations"]

        # 2. Billion laughs entity expansion in draw.io
        laughs_drawio = (
            '<!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;">]>'
            '<mxfile><diagram><mxGraphModel><root><mxCell id="1" value="&lol2;"/></root></mxGraphModel></diagram></mxfile>'
        )
        r_lol = diff_diagram_with_graph(store, source_text=laughs_drawio, diagram_format="drawio")
        assert r_lol["security_blocked"] is True
        assert "xml_dtd_or_entity_forbidden" in r_lol["security_violations"]

        # 3. Light-DOM <template shadowrootmode> + CSS url()/@import/image-set()
        shadow_svg = (
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<foreignObject><template shadowrootmode="open"><style>@import "x.css";</style></template></foreignObject>'
            '<rect style="background: url(foo.png)"/>'
            '</svg>'
        )
        r_shadow = diff_diagram_with_graph(store, source_text=shadow_svg, diagram_format="svg")
        assert r_shadow["security_blocked"] is True
        assert "light_dom_shadowrootmode_forbidden" in r_shadow["security_violations"]
        assert "css_external_url_or_import_forbidden" in r_shadow["security_violations"]

        # 4. Duplicate attribute on same HTML/SVG tag
        dup_attr_svg = (
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<g data-node-id="A" data-node-id="B"><text>A</text></g>'
            '</svg>'
        )
        r_dup = diff_diagram_with_graph(store, source_text=dup_attr_svg, diagram_format="svg")
        assert r_dup["security_blocked"] is True
        assert "duplicate_attribute:data-node-id" in r_dup["security_violations"]

        # 5. Excalidraw link/text XSS payload
        bad_exc = json.dumps({
            "type": "excalidraw",
            "elements": [{"id": "n1", "type": "rectangle", "text": "A", "link": "javascript:alert(1)"}],
        })
        r_exc = diff_diagram_with_graph(store, source_text=bad_exc, diagram_format="excalidraw")
        assert r_exc["security_blocked"] is True
        assert "dangerous_uri_scheme_forbidden" in r_exc["security_violations"]

        # 6. Entity-encoded external URL in SVG / draw.io
        encoded_svg = (
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<a href="&#x68;ttps://evil.example/exfil"><text>A</text></a>'
            '</svg>'
        )
        r_enc_svg = diff_diagram_with_graph(store, source_text=encoded_svg, diagram_format="svg")
        assert r_enc_svg["security_blocked"] is True
        assert "external_http_url_forbidden" in r_enc_svg["security_violations"]

        encoded_drawio = (
            '<mxfile><diagram><mxGraphModel><root>'
            '<mxCell id="1" value="http&#58;//evil.example/leak" vertex="1"/>'
            '</root></mxGraphModel></diagram></mxfile>'
        )
        r_enc_drawio = diff_diagram_with_graph(store, source_text=encoded_drawio, diagram_format="drawio")
        assert r_enc_drawio["security_blocked"] is True
        assert "external_http_url_forbidden" in r_enc_drawio["security_violations"]
    finally:
        conn.close()
