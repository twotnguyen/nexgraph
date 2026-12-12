"""Kiểm thử Pillar 1 CLI: `nexgraph-engine merge-driver` và thin CLI `nexgraph merge-driver` / `nexgraph diagnose`."""
from __future__ import annotations

import json
from pathlib import Path

from nexgraph_engine.analysis.diagnostics.multigraph import diagnose_store
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.interfaces.cli import main as engine_main, thin_main
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Hyperedge, Node


def _write_json(path: Path, data: dict) -> Path:
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    return path


def test_engine_merge_driver_clean_3way_and_prunes_dangling_hyperedges(tmp_path):
    base = {
        "directed": False,
        "multigraph": False,
        "graph": {},
        "nodes": [
            {"id": "n_keep", "label": "Keep"},
            {"id": "n_del_ours", "label": "DelOurs"},
            {"id": "n_del_theirs", "label": "DelTheirs"},
        ],
        "links": [
            {"source": "n_keep", "target": "n_del_ours", "relation": "calls"},
            {"source": "n_keep", "target": "n_del_theirs", "relation": "calls"},
        ],
        "hyperedges": [
            {"id": "he_dead", "label": "DeadHE", "nodes": ["n_keep", "n_del_ours"], "relation": "participates_in"},
        ],
    }
    ours = {
        "directed": False,
        "multigraph": False,
        "graph": {},
        "nodes": [
            {"id": "n_keep", "label": "Keep", "updated": "ours"},
            {"id": "n_del_theirs", "label": "DelTheirs"},
            {"id": "n_add_ours", "label": "AddOurs"},
        ],
        "links": [
            {"source": "n_keep", "target": "n_add_ours", "relation": "calls"},
            {"source": "n_keep", "target": "n_del_theirs", "relation": "calls"},
        ],
        "hyperedges": [
            {"id": "he_alive", "label": "AliveHE", "nodes": ["n_keep", "n_add_ours"], "relation": "participates_in"},
        ],
    }
    theirs = {
        "directed": False,
        "multigraph": False,
        "graph": {},
        "nodes": [
            {"id": "n_keep", "label": "Keep"},
            {"id": "n_del_ours", "label": "DelOurs"},
            {"id": "n_add_theirs", "label": "AddTheirs"},
        ],
        "links": [
            {"source": "n_keep", "target": "n_del_ours", "relation": "calls"},
            {"source": "n_add_theirs", "target": "n_keep", "relation": "imports_from"},
            {"source": "n_add_theirs", "target": "n_del_ours", "relation": "calls"},
        ],
        "hyperedges": [
            {"id": "he_dead", "label": "DeadHE", "nodes": ["n_keep", "n_del_ours"], "relation": "participates_in"},
            {"id": "he_theirs", "label": "TheirsHE", "nodes": ["n_keep", "n_add_theirs"], "relation": "participates_in"},
        ],
    }

    p_o = _write_json(tmp_path / "base.json", base)
    p_a = _write_json(tmp_path / "ours.json", ours)
    p_b = _write_json(tmp_path / "theirs.json", theirs)

    rc = engine_main(["merge-driver", str(p_o), str(p_a), str(p_b)])
    assert rc == 0

    merged = json.loads(p_a.read_text(encoding="utf-8"))
    assert {n["id"] for n in merged["nodes"]} == {"n_keep", "n_add_ours", "n_add_theirs"}
    assert {(e["source"], e["target"]) for e in merged["links"]} == {
        ("n_keep", "n_add_ours"),
        ("n_add_theirs", "n_keep"),
    }
    assert {he["id"] for he in merged["hyperedges"]} == {"he_alive", "he_theirs"}


def test_engine_and_thin_merge_driver_corrupt_json_exits_1_without_touching_ours(tmp_path, capsys):
    valid = {"nodes": [{"id": "a", "label": "A"}], "links": []}
    p_o = _write_json(tmp_path / "o.json", valid)
    p_a = _write_json(tmp_path / "a.json", valid)
    p_b = tmp_path / "b.json"
    p_b.write_text("{corrupt json", encoding="utf-8")

    ours_before = p_a.read_bytes()

    assert engine_main(["merge-driver", str(p_o), str(p_a), str(p_b)]) == 1
    assert p_a.read_bytes() == ours_before

    rc_thin = thin_main(["merge-driver", str(p_o), str(p_a), str(p_b), "--json"])
    out = capsys.readouterr().out
    assert rc_thin == 1
    assert p_a.read_bytes() == ours_before
    assert json.loads(out)["status"] == "error"

    # Với -o <out> không tạo tệp đích rác và vẫn giữ nguyên %A.
    out_file = tmp_path / "out.json"
    rc_out = thin_main(["merge-driver", str(p_o), str(p_a), str(p_b), "-o", str(out_file)])
    assert rc_out == 1
    assert not out_file.exists()
    assert p_a.read_bytes() == ours_before


def test_thin_diagnose_matches_diagnose_store_exact_metrics(tmp_path, capsys):
    root = tmp_path / "diag_proj"
    root.mkdir()
    (root / "a.py").write_text("def a():\n    pass\n", encoding="utf-8")
    (root / "b.py").write_text("def b():\n    pass\n", encoding="utf-8")

    db_path = root / ".nexgraph" / "graph.db"
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = open_graph_db(db_path)
    store = GraphStore(conn)
    store.init_project(root.name, False)
    run_id = store.begin_run()
    store.add_file(run_id, FileRec(rel_path="a.py", language="python", size=20, mtime=1, sha256="a" * 64))
    store.add_file(run_id, FileRec(rel_path="b.py", language="python", size=20, mtime=1, sha256="b" * 64))
    store.add_nodes([
        Node(id="a.py::a#function", kind=NodeKind.FUNCTION, label="a", qualified_name="a.a", file="a.py", line_start=1, line_end=2),
        Node(id="b.py::b#function", kind=NodeKind.FUNCTION, label="b", qualified_name="b.b", file="b.py", line_start=1, line_end=2),
    ])
    # 3 cạnh song song giữa (a -> b): 2 loại quan hệ + 2 dòng bằng chứng, thêm 1 cạnh chiều ngược (b -> a)
    store.add_edges([
        Edge(source="a.py::a#function", target="b.py::b#function", type=EdgeType.CALLS, confidence=Confidence.EXTRACTED, origin=Origin.AST, line=1),
        Edge(source="a.py::a#function", target="b.py::b#function", type=EdgeType.CALLS, confidence=Confidence.EXTRACTED, origin=Origin.AST, line=2),
        Edge(source="a.py::a#function", target="b.py::b#function", type=EdgeType.REFERENCES, confidence=Confidence.EXTRACTED, origin=Origin.AST, line=2),
        Edge(source="b.py::b#function", target="a.py::a#function", type=EdgeType.CALLS, confidence=Confidence.EXTRACTED, origin=Origin.AST, line=1),
    ])
    store.upsert_hyperedges([
        Hyperedge(
            id="he:ab",
            label="AB Collaboration",
            nodes=("a.py::a#function", "b.py::b#function"),
            relation="participates_in",
            confidence=Confidence.EXTRACTED,
            origin=Origin.AST,
            file="a.py",
        ),
    ])
    store.set_run_state(run_id, "hoan_tat")
    expected = diagnose_store(store, max_examples=5)
    conn.close()

    rc = thin_main(["diagnose", str(root), "--json"])
    captured = capsys.readouterr()
    assert rc == 0, captured.err
    payload = json.loads(captured.out)

    assert payload["status"] == "ok"
    assert payload["schema_version"] >= 10
    assert payload["hyperedges"] == 1
    assert payload["multigraph"] == expected
    assert payload["multigraph"]["directed_same_endpoint_collapsed_edges"] == 2
    assert payload["multigraph"]["undirected_same_endpoint_collapsed_edges"] == 3
    assert payload["multigraph"]["same_endpoint_group_count"] == 1
    assert payload["multigraph"]["relation_variant_groups"] == 1
    assert payload["multigraph"]["source_location_variant_groups"] == 1
    assert payload["multigraph"]["top_examples"][0]["edge_count"] == 3
