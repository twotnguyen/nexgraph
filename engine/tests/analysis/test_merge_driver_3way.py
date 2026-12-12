"""Wave 2 Pillar 1 tests: 3-way semantic JSON merge driver (6 Git merge scenarios, #2418 guard)."""
from __future__ import annotations

import json
from pathlib import Path

from nexgraph_engine.analysis.export.merge_driver import merge_graph_json


def _write(path: Path, payload: object) -> Path:
    path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    return path


def _graph(nodes, links=(), hyperedges=None, **meta):
    out = {"directed": False, "multigraph": False, "graph": {}, "nodes": list(nodes), "links": list(links), **meta}
    if hyperedges is not None:
        out["hyperedges"] = list(hyperedges)
    return out


def test_scenario_1_disjoint_additions_both_kept(tmp_path):
    base = _write(tmp_path / "base.json", _graph([{"id": "n1", "label": "A"}]))
    ours = _write(
        tmp_path / "ours.json",
        _graph([{"id": "n1", "label": "A"}, {"id": "n2", "label": "B"}], [{"source": "n1", "target": "n2", "relation": "calls"}]),
    )
    theirs = _write(
        tmp_path / "theirs.json",
        _graph([{"id": "n1", "label": "A"}, {"id": "n3", "label": "C"}], [{"source": "n1", "target": "n3", "relation": "imports_from"}]),
    )

    assert merge_graph_json(base, ours, theirs) == 0
    merged = json.loads(ours.read_text(encoding="utf-8"))
    assert {n["id"] for n in merged["nodes"]} == {"n1", "n2", "n3"}
    assert {(e["source"], e["target"], e["relation"]) for e in merged["links"]} == {
        ("n1", "n2", "calls"),
        ("n1", "n3", "imports_from"),
    }


def test_scenario_2_deletion_in_ours_does_not_resurrect_phantom_node_2418(tmp_path):
    n1 = {"id": "n1", "label": "Keep"}
    n2 = {"id": "n2", "label": "DeletedInOurs"}
    n3 = {"id": "n3", "label": "AddedInTheirs"}
    base = _write(tmp_path / "base.json", _graph([n1, n2], [{"source": "n1", "target": "n2", "relation": "calls"}]))
    ours = _write(tmp_path / "ours.json", _graph([n1], []))
    theirs = _write(
        tmp_path / "theirs.json",
        _graph(
            [n1, n2, n3],
            [
                {"source": "n1", "target": "n2", "relation": "calls"},
                {"source": "n3", "target": "n2", "relation": "references"},
            ],
        ),
    )

    assert merge_graph_json(base, ours, theirs) == 0
    merged = json.loads(ours.read_text(encoding="utf-8"))
    assert {n["id"] for n in merged["nodes"]} == {"n1", "n3"}
    # Dangling edges targeting deleted n2 are pruned cleanly
    assert merged["links"] == []


def test_scenario_3_deletion_in_theirs_does_not_resurrect_phantom_node_2418(tmp_path):
    n1 = {"id": "n1", "label": "Keep"}
    n2 = {"id": "n2", "label": "DeletedInTheirs"}
    base = _write(tmp_path / "base.json", _graph([n1, n2], [{"source": "n1", "target": "n2", "relation": "calls"}]))
    ours = _write(
        tmp_path / "ours.json",
        _graph([n1, n2], [{"source": "n1", "target": "n2", "relation": "calls"}]),
    )
    theirs = _write(tmp_path / "theirs.json", _graph([n1], []))

    assert merge_graph_json(base, ours, theirs) == 0
    merged = json.loads(ours.read_text(encoding="utf-8"))
    assert {n["id"] for n in merged["nodes"]} == {"n1"}
    assert merged["links"] == []


def test_scenario_4_concurrent_attribute_updates_and_ours_conflict_precedence(tmp_path, capsys):
    base = _write(tmp_path / "base.json", _graph([{"id": "n1", "label": "Old", "community": 0}]))
    ours = _write(tmp_path / "ours.json", _graph([{"id": "n1", "label": "OursLabel", "community": 0}]))
    theirs = _write(tmp_path / "theirs.json", _graph([{"id": "n1", "label": "TheirsLabel", "community": 2}]))

    assert merge_graph_json(base, ours, theirs) == 0
    merged = json.loads(ours.read_text(encoding="utf-8"))
    node = merged["nodes"][0]
    # Non-conflicting change from theirs (community: 0 -> 2) is preserved; conflicting label keeps ours
    assert node["label"] == "OursLabel"
    assert node["community"] == 2
    assert "conflict" in capsys.readouterr().err.lower()


def test_scenario_5_hyperedges_pruned_and_empty_dropped(tmp_path):
    n1, n2, n3 = {"id": "n1", "label": "A"}, {"id": "n2", "label": "B"}, {"id": "n3", "label": "C"}
    he_keep = {"id": "h1", "label": "KeepGroup", "relation": "co_acts", "nodes": ["n1", "n2"]}
    he_empty = {"id": "h2", "label": "GoneGroup", "relation": "co_acts", "nodes": ["n2"]}
    base = _write(tmp_path / "base.json", _graph([n1, n2, n3], hyperedges=[he_keep, he_empty]))
    ours = _write(tmp_path / "ours.json", _graph([n1, n3], hyperedges=[he_keep, he_empty]))
    theirs = _write(tmp_path / "theirs.json", _graph([n1, n2, n3], hyperedges=[he_keep, he_empty]))

    assert merge_graph_json(base, ours, theirs) == 0
    merged = json.loads(ours.read_text(encoding="utf-8"))
    assert {n["id"] for n in merged["nodes"]} == {"n1", "n3"}
    assert len(merged["hyperedges"]) == 1
    assert merged["hyperedges"][0]["id"] == "h1"
    assert merged["hyperedges"][0]["nodes"] == ["n1"]


def test_scenario_6_corrupt_json_returns_exit_1_and_preserves_ours(tmp_path):
    base = _write(tmp_path / "base.json", _graph([{"id": "n1", "label": "A"}]))
    ours = _write(tmp_path / "ours.json", _graph([{"id": "n1", "label": "ImportantOurs"}]))
    theirs = tmp_path / "theirs.json"
    theirs.write_text("{corrupt json!!!", encoding="utf-8")
    before_bytes = ours.read_bytes()

    assert merge_graph_json(base, ours, theirs) == 1
    assert ours.read_bytes() == before_bytes
