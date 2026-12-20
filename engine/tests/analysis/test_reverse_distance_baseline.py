"""G001/Bước 02 — khoảng cách ngược (affected) không phải điểm ảnh hưởng (impact).

Fixture G: A→B→C→D (CALLS), đổi D.
- `affected_query(calls, depth=3)` trả C/1, B/2, A/3; depth=2 dừng ở C/1, B/2 (không có A).
- `analyze` trả impacted C/1 (1.0), B/2 (0.6); A vắng vì MAX_DEPTH=2 dù điểm lý thuyết 0.36 > MIN_SCORE 0.2.
- `tests`/`test_gaps` là báo cáo riêng, không cộng vào số caller.
- Trên fixture g001_golden, đường mặc định (auto → legacy cho Python) và graphify cho cùng khoảng cách.
"""
from __future__ import annotations

import shutil
from pathlib import Path
from runpy import run_path

from nexgraph_engine.analysis.changes.model import ChangeSet, FileChange
from nexgraph_engine.analysis.impact import params
from nexgraph_engine.analysis.impact.analyze import analyze
from nexgraph_engine.analysis.query.affected import affected_query
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.storage.store.graph_store import GraphStore

G = run_path(str(Path(__file__).with_name("test_impact.py")))["G"]
FIXTURES = Path(__file__).parents[1] / "fixtures"


def _chain(tmp_path: Path) -> G:
    graph = G(tmp_path)
    for name in "ABCD":
        graph.fn(name)
    for caller, target in ("AB", "BC", "CD"):
        graph.edge(caller, target)
    return graph


def _pairs(hits):
    return [(h["node"]["label"], h["depth"]) for h in hits]


def _bare(label: str) -> str:
    return label[:-2] if label.endswith("()") else label


def test_reverse_distance_is_not_impact_score(tmp_path):
    graph = _chain(tmp_path)
    try:
        depth2 = affected_query(graph.store, graph.ids["D"], relation_filter="calls", depth=2)
        assert _pairs(depth2["hits"]) == [("C", 1), ("B", 2)]
        depth3 = affected_query(graph.store, graph.ids["D"], relation_filter="calls", depth=3)
        assert _pairs(depth3["hits"]) == [("C", 1), ("B", 2), ("A", 3)]
        assert depth3["total"] == 3 and depth3["truncated"] is False

        report = analyze(graph.conn, graph.change("D"))
        assert [n.label for n in report.changed_nodes] == ["D"]
        assert [(i.node.label, i.hops) for i in report.impacted] == [("C", 1), ("B", 2)]
        assert [(i.node.label, i.score) for i in report.impacted] == [("C", 1.0), ("B", 0.6)]
        # Caller và test là hai báo cáo riêng: không có TESTED_BY nên tests rỗng, D là test gap.
        assert report.tests == []
        assert [n.label for n in report.test_gaps] == ["D"]

        # Vì sao A có trong affected (depth 3) nhưng vắng ở impact: MAX_DEPTH=2 chặn lan tiếp.
        # Nếu chỉ xét ngưỡng điểm thì 0.6**2 = 0.36 vẫn > MIN_SCORE=0.2 — không phải do điểm cắt.
        assert params.MAX_DEPTH == 2
        assert params.DECAY ** 2 > params.MIN_SCORE
        assert "A" in {h["node"]["label"] for h in depth3["hits"]}
        assert "A" not in {i.node.label for i in report.impacted}
    finally:
        graph.conn.close()


def test_g001_golden_default_and_graphify_pipelines_agree_on_distances(api, tmp_path, monkeypatch):
    outcomes = {}
    for mode in (None, "graphify"):
        if mode is None:
            monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
            name = "golden-default"
        else:
            monkeypatch.setenv("NEXGRAPH_PIPELINE", mode)
            name = "golden-graphify"
        root = tmp_path / name
        shutil.copytree(FIXTURES / "g001_golden", root)
        pid = api.open(root)["project_id"]
        job = api.index(pid, timeout=180)
        assert job["state"] == "done", job
        expected_pipeline = "legacy" if mode is None else "graphify"
        assert job["result"]["pipeline"] == expected_pipeline, job["result"]
        assert job["result"]["fallback_reason"] is None, job["result"]

        conn = open_graph_db(root / ".nexgraph" / "graph.db")
        store = GraphStore(conn)
        try:
            seed = next(row[0] for row in conn.execute("SELECT id_nut FROM nut WHERE nhan IN ('D', 'D()')"))
            data = affected_query(store, seed, relation_filter="calls", depth=3)
            # So cặp (tên trần, depth, via_line), không so thứ tự ID số của hai DB độc lập.
            observed = [(_bare(h["node"]["label"]), h["depth"], h["via_line"]) for h in data["hits"]]
            assert observed == [("C", 1, 15), ("B", 2, 9), ("A", 3, 5)], (mode, observed)
            # Hai hàm cùng tên C: mọi hit phải thuộc demo.py, không trộn other.py::C.
            assert {h["node"]["file"] for h in data["hits"]} == {"demo.py"}, mode
            assert sum(1 for h in data["hits"] if _bare(h["node"]["label"]) == "C") == 1

            report = analyze(conn, ChangeSet("git_head", None, [FileChange("demo.py", "M", None, [(18, 18)])]))
            assert [_bare(n.label) for n in report.changed_nodes] == ["D"]
            assert [(_bare(i.node.label), i.hops) for i in report.impacted] == [("C", 1), ("B", 2)], mode
            assert [( _bare(i.node.label), round(i.score, 3)) for i in report.impacted] == [("C", 1.0), ("B", 0.6)]
            assert report.tests == [] and [_bare(n.label) for n in report.test_gaps] == ["D"]
            outcomes[mode or "default"] = (len(data["hits"]), len(report.impacted))
        finally:
            conn.close()
    assert outcomes == {"default": (3, 2), "graphify": (3, 2)}
