"""Tests for G031 I02 (edge_choice, DiagramIr, Mermaid compilation) and H05 (0-LLM 3-scene story)."""
from __future__ import annotations

from pathlib import Path

from nexgraph_engine.analysis.arch.evidence import diagram_diff_evidence
from nexgraph_engine.analysis.export.diagram_ir import build_architecture_story, build_diagram_ir, suggest_diagram_plan
from nexgraph_engine.analysis.export.edge_choice import (
    BALANCED_EDGE_BUDGET,
    BALANCED_NODE_BUDGET,
    choose_diagram_kind,
    select_diagram_budget,
)
from nexgraph_engine.analysis.export.mermaid_arch import compile_diagram_ir_to_mermaid, validate_mermaid_diagram
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.core.ids import file_node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node


def _make_rich_store(tmp_path: Path):
    root = tmp_path / "story_proj"
    root.mkdir()
    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")
    (root / "secret").mkdir()
    (root / "secret" / "keys.py").write_text("def load_key():\n    return 'x'\n", encoding="utf-8")
    (root / "main.py").write_text("def entry():\n    return service()\n", encoding="utf-8")

    conn = open_graph_db(tmp_path / "story.db")
    store = GraphStore(conn)
    store.init_project("story_proj", False)
    run_id = store.begin_run(files_total=15)

    nodes_to_add: list[Node] = []
    edges_to_add: list[Edge] = []

    store.add_file(run_id, FileRec("main.py", "python", 50, 1, "0" * 64))
    store.add_file(run_id, FileRec("secret/keys.py", "python", 50, 1, "f" * 64))
    nodes_to_add.append(Node(file_node_id("main.py"), NodeKind.FILE, "main.py", "main.py", file="main.py"))
    nodes_to_add.append(Node(file_node_id("secret/keys.py"), NodeKind.FILE, "keys.py", "secret/keys.py", file="secret/keys.py"))

    fn_ids: list[str] = []
    for i in range(12):
        rel = f"mod_{i}.py"
        (root / rel).write_text(f"def fn_{i}():\n    return {i}\n", encoding="utf-8")
        store.add_file(run_id, FileRec(rel, "python", 40, 1, f"{i:064x}"))
        nodes_to_add.append(Node(file_node_id(rel), NodeKind.FILE, rel, rel, file=rel))
        nid = f"{rel}::fn_{i}#function"
        fn_ids.append(nid)
        nodes_to_add.append(Node(nid, NodeKind.FUNCTION, f"fn_{i}", f"mod_{i}.fn_{i}", file=rel, line_start=1, line_end=3))

    n_secret = "secret/keys.py::load_key#function"
    nodes_to_add.append(Node(n_secret, NodeKind.FUNCTION, "load_key", "secret.load_key", file="secret/keys.py", line_start=1, line_end=2))
    store.add_nodes(nodes_to_add)

    # Create dense call graph (> 12 edges) + 1 edge into secret/keys.py
    for i in range(11):
        edges_to_add.append(
            Edge(fn_ids[i], fn_ids[i + 1], EdgeType.CALLS, confidence=Confidence.EXTRACTED, origin=Origin.AST, line=2, col=4)
        )
    # Hotspot edges converging onto fn_2
    for i in (0, 1, 3, 4, 5, 6):
        if i != 1:
            edges_to_add.append(
                Edge(fn_ids[i], fn_ids[2], EdgeType.CALLS, confidence=Confidence.INFERRED, origin=Origin.RESOLVER, line=2, col=4)
            )
    edges_to_add.append(
        Edge(fn_ids[0], n_secret, EdgeType.CALLS, confidence=Confidence.EXTRACTED, origin=Origin.AST, line=2, col=4)
    )
    store.insert_edges(edges_to_add)

    # Add a business flow (fn_0 -> fn_1 -> fn_2 -> fn_3)
    entry_pk = store.pk_of(fn_ids[0])
    cur = conn.execute(
        "INSERT INTO luong (ma_nut_vao, ten, loai_vao, mo_ta_vao, so_buoc, so_tep, do_sau, diem)"
        " VALUES (?, 'checkout', 'route', 'POST /checkout', 4, 4, 3, 0.9)",
        (entry_pk,),
    )
    fid = int(cur.lastrowid)
    for order, nid in enumerate(fn_ids[:4]):
        conn.execute(
            "INSERT INTO buoc_luong (ma_luong, thu_tu, ma_nut, do_sau) VALUES (?, ?, ?, ?)",
            (fid, order, store.pk_of(nid), order),
        )

    store.set_run_state(run_id, "hoan_tat", files_done=15, files_total=15)
    store.commit()
    return store, conn, root, fn_ids, n_secret, fid


def test_edge_choice_kind_selection_budget_and_inferred_cap() -> None:
    assert choose_diagram_kind("Kiến trúc phụ thuộc giữa các module") == "architecture"
    assert choose_diagram_kind("Thứ tự các bước xử lý request") == "sequence"
    assert choose_diagram_kind("", has_bfs_only=True) == "flowchart"
    assert choose_diagram_kind("", has_sequence=True) == "sequence"
    assert choose_diagram_kind("", has_dependencies=True) == "architecture"

    nodes = [{"id": f"n{i}", "label": f"N{i}"} for i in range(14)]
    edges = [
        {"id": f"e{i}", "from": f"n{i}", "to": f"n{i + 1}", "has_evidence": True, "inferred": False}
        for i in range(13)
    ]
    # Add inferred edges + 1 ungrounded edge without evidence
    edges.extend([
        {"id": f"inf{j}", "from": "n0", "to": f"n{j + 2}", "has_evidence": True, "inferred": True}
        for j in range(6)
    ])
    edges.append({"id": "hyp0", "from": "n1", "to": "n4", "has_evidence": False})

    res = select_diagram_budget(nodes, edges)
    assert len(res.nodes) <= BALANCED_NODE_BUDGET == 9
    assert len(res.edges) <= BALANCED_EDGE_BUDGET == 12
    assert res.truncated is True
    assert res.inferred_count <= res.inferred_cap
    assert any(r["id"] == "hyp0" and r["is_hypothesis"] is True for r in res.rejected_edges)


def test_diagram_ir_determinism_anchors_hypothesis_rejection_and_roundtrip(tmp_path: Path) -> None:
    store, conn, root, fn_ids, n_secret, fid = _make_rich_store(tmp_path)
    try:
        policy = SourcePolicy(root)

        # 1. Determinism: rebuilding twice yields identical IDs and anchors
        ir1 = build_diagram_ir(store, intent="Kiến trúc phụ thuộc", source=policy, root=root)
        ir2 = build_diagram_ir(store, intent="Kiến trúc phụ thuộc", source=policy, root=root)
        assert ir1 == ir2
        assert len(ir1["nodes"]) <= 9
        assert len(ir1["edges"]) <= 12
        assert all(n["source_node_id"] and n["file"] and n["line"] for n in ir1["nodes"])
        assert all(e["has_evidence"] and e["source_file"] and e["source_line"] for e in ir1["edges"])
        # SourcePolicy hides secret/keys.py
        assert all(n["source_node_id"] != n_secret for n in ir1["nodes"])

        # 2. Ungrounded edge without source evidence is rejected (or marked hypothesis if explicitly allowed)
        cand = [
            {"from": fn_ids[0], "to": fn_ids[1], "source_file": "mod_0.py", "source_line": 2},
            {"from": fn_ids[1], "to": fn_ids[3], "has_evidence": False},
        ]
        ir_strict = build_diagram_ir(store, candidate_edges=cand, source=policy)
        assert len(ir_strict["edges"]) == 1
        assert len(ir_strict["rejected_edges"]) == 1
        assert ir_strict["rejected_edges"][0]["is_hypothesis"] is True

        ir_hyp = build_diagram_ir(store, candidate_edges=cand, allow_hypothesis=True, source=policy)
        assert any(e["is_hypothesis"] is True for e in ir_hyp["edges"])

        # 3. Compile IR -> strict Mermaid -> validate -> round-trip back through I03 diagram_diff
        plan = suggest_diagram_plan(store, question="Luồng chính checkout", flow_id=fid, source=policy, root=root)
        assert plan["kind"] == "sequence"
        assert plan["node_ids"]

        mmd = compile_diagram_ir_to_mermaid(ir1, project_name="StoryProj", lang="vi")
        v_res = validate_mermaid_diagram(mmd)
        assert v_res.valid is True
        diff = diagram_diff_evidence(store, diagram_source=mmd, diagram_format="mermaid", source=policy)
        assert diff["security_blocked"] is False
        assert diff["summary"]["match"] == len(ir1["edges"])
        assert diff["summary"]["reversed"] == 0
    finally:
        conn.close()


def test_architecture_story_three_deterministic_scenes_and_missing_target(tmp_path: Path) -> None:
    store, conn, root, fn_ids, n_secret, _ = _make_rich_store(tmp_path)
    try:
        policy = SourcePolicy(root)
        s1 = build_architecture_story(store, lang="vi", source=policy, root=root)
        s2 = build_architecture_story(store, lang="vi", source=policy, root=root)
        assert s1 == s2
        assert s1["deterministic"] is True
        assert len(s1["scenes"]) == 3
        assert [sc["kind"] for sc in s1["scenes"]] == ["overview", "business", "detail"]
        assert len(s1["ir_ids"]) == 3

        # Every scene carries real file:line anchors and respects SourcePolicy
        for sc in s1["scenes"]:
            assert sc["node_ids"]
            assert sc["file"] and not sc["file"].startswith("secret/")
            assert sc["line"] >= 1
            assert n_secret not in sc["node_ids"]
            assert sc["target_missing"] is False
        assert s1["scenes"][2]["closing_summary"]

        # Scene with missing target marks target_missing=True & skip_available=True
        s_missing = build_architecture_story(
            store,
            lang="en",
            source=policy,
            root=root,
            missing_node_ids=[fn_ids[0]],
            expected_scene_targets={"business": [fn_ids[0]]},
        )
        biz_scene = next(sc for sc in s_missing["scenes"] if sc["kind"] == "business")
        assert biz_scene["target_missing"] is True
        assert biz_scene["skip_available"] is True
        assert s_missing["warnings"]
    finally:
        conn.close()
