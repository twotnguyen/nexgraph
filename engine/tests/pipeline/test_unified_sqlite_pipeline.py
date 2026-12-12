"""2B — Pipeline SQLite thống nhất, `id_graphify` tất định, gom cụm Leiden mặc định (+ fallback Louvain) và import siêu cạnh."""
from __future__ import annotations

import json
import threading
import time
from pathlib import Path

import networkx as nx

from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.indexing.graphify_import.importer import import_graph_json
from nexgraph_engine.indexing.graphify_import.incremental import replace_files
from nexgraph_engine.pipeline.clustering import detect_communities, partition_file_graph
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore


def test_unified_sqlite_pipeline_indexes_polyglot_with_id_graphify_and_no_graph_json_subprocess(api, tmp_path: Path, monkeypatch):
    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
    root = tmp_path / "polyglot_unified"
    root.mkdir()
    (root / "main.go").write_text("package main\nfunc helper() int { return 1 }\nfunc main() { _ = helper() }\n", encoding="utf-8")
    (root / "lib.rs").write_text("pub fn compute() -> i32 { 42 }\npub fn entry() -> i32 { compute() }\n", encoding="utf-8")
    (root / "math.pas").write_text(
        "unit MathUnit;\ninterface\nfunction DoubleIt(x: Integer): Integer;\nimplementation\n"
        "function DoubleIt(x: Integer): Integer;\nbegin\n  Result := x * 2;\nend;\nend.\n",
        encoding="utf-8",
    )

    from nexgraph_engine.pipeline import runner as runner_mod

    spawned_steps: list[str] = []
    monkeypatch.setattr(runner_mod, "run_step", lambda *_a, **_k: spawned_steps.append("step"))

    pid = api.open(root)["project_id"]
    r = api.post(f"/v1/projects/{pid}/index")
    assert r.status_code == 202
    job_id = r.json()["job_id"]
    job = None
    for _ in range(300):
        job = api.get(f"/v1/jobs/{job_id}").json()
        if job["state"] in ("done", "error", "cancelled"):
            break
        time.sleep(0.02)
    assert job is not None and job["state"] == "done", job
    # Đường SQLite thống nhất không sinh tiến trình con `graphify extract` / `manifest.json`
    assert job["result"]["pipeline"] == "legacy"
    assert spawned_steps == []
    assert not (root / ".nexgraph" / "manifest.json").exists()

    conn = open_graph_db(root / ".nexgraph" / "graph.db")
    try:
        null_gids = conn.execute("SELECT id_nut FROM nut WHERE id_graphify IS NULL").fetchall()
        assert null_gids == [], f"mọi nút phải có id_graphify tất định: {null_gids}"
        # Đủ nút từ cả Go, Rust và Pascal
        langs = {r[0] for r in conn.execute("SELECT DISTINCT ngon_ngu FROM tep")}
        assert {"go", "rust", "pascal"} <= langs
    finally:
        conn.close()


def test_leiden_default_clustering_deterministic_and_louvain_fallback(tmp_path: Path, monkeypatch):
    g = nx.Graph()
    # 2 cụm tách biệt rõ rệt nối qua 1 cầu yếu
    for a, b in [("a1.py", "a2.py"), ("a2.py", "a3.py"), ("a1.py", "a3.py")]:
        g.add_edge(a, b, weight=5.0)
    for a, b in [("b1.py", "b2.py"), ("b2.py", "b3.py"), ("b1.py", "b3.py")]:
        g.add_edge(a, b, weight=5.0)
    g.add_edge("a1.py", "b1.py", weight=1.0)

    groups_1, algo_1 = partition_file_graph(g, algorithm="leiden")
    groups_2, algo_2 = partition_file_graph(g, algorithm="leiden")
    assert algo_1 == "leiden" and algo_2 == "leiden"
    assert groups_1 == groups_2
    assert groups_1 == [["a1.py", "a2.py", "a3.py"], ["b1.py", "b2.py", "b3.py"]]

    # Kiểm fallback an toàn sang Louvain khi Leiden lỗi
    import nexgraph_engine.pipeline.clustering as clustering_mod

    monkeypatch.setattr(clustering_mod, "_partition_leiden", lambda *_a, **_k: (_ for _ in ()).throw(ImportError("no leiden")))
    groups_fb, algo_fb = partition_file_graph(g, algorithm="leiden")
    assert algo_fb == "louvain"
    assert len(groups_fb) == 2

    # Kiểm detect_communities() chạy được trực tiếp trên SQLite store
    root = tmp_path / "cluster_proj"
    root.mkdir()
    (root / "a.py").write_text("from b import fb\ndef fa(): return fb()\n", encoding="utf-8")
    (root / "b.py").write_text("def fb(): return 1\n", encoding="utf-8")
    conn = open_graph_db(tmp_path / "cluster.db")
    store = GraphStore(conn)
    try:
        store.init_project("cluster_proj", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat"
        assert detect_communities(store) >= 1
    finally:
        conn.close()


def test_graphify_import_persists_id_graphify_edge_rationale_and_hyperedges(tmp_path: Path):
    root = tmp_path / "he_repo"
    root.mkdir()
    (root / "a.py").write_text("def fa():\n    return 1\n", encoding="utf-8")
    (root / "b.py").write_text("def fb():\n    return 2\n", encoding="utf-8")
    (root / "c.py").write_text("def fc():\n    return 3\n", encoding="utf-8")

    gj = root / ".nexgraph" / "graph.json"
    gj.parent.mkdir(parents=True)
    payload = {
        "directed": True,
        "nodes": [
            {"id": "a_fa", "label": "fa()", "source_file": "a.py", "source_location": "L1", "_callable": True},
            {"id": "b_fb", "label": "fb()", "source_file": "b.py", "source_location": "L1", "_callable": True},
            {"id": "c_fc", "label": "fc()", "source_file": "c.py", "source_location": "L1", "_callable": True},
        ],
        "links": [
            {
                "source": "a_fa",
                "target": "b_fb",
                "relation": "calls",
                "confidence": "INFERRED",
                "source_location": "L2",
                "rationale": "fa uỷ quyền tính toán cho fb",
            }
        ],
        "hyperedges": [
            {
                "id": "he_ab",
                "label": "Nhóm AB",
                "relation": "collaborates",
                "nodes": ["a_fa", "b_fb"],
                "confidence": "INFERRED",
                "confidence_score": 0.85,
                "rationale": "Cặp A-B xử lý đơn",
                "source_file": "a.py",
            },
            {
                "id": "he_c_only",
                "label": "Nhóm C giữ nguyên",
                "relation": "domain_group",
                "nodes": ["c_fc"],
                "confidence": "INFERRED",
                "confidence_score": 0.75,
                "source_file": "c.py",
            },
        ],
    }
    gj.write_text(json.dumps(payload), encoding="utf-8")

    conn = open_graph_db(tmp_path / "graph.db")
    store = GraphStore(conn)
    try:
        import_graph_json(store, root, gj)
        gids = {r[0]: r[1] for r in conn.execute("SELECT id_nut, id_graphify FROM nut")}
        assert gids["a_fa#function"] == "a_fa"
        assert gids["b_fb#function"] == "b_fb"

        rat = conn.execute("SELECT giai_thich FROM canh WHERE loai_canh = 'CALLS'").fetchone()
        assert rat is not None and rat[0] == "fa uỷ quyền tính toán cho fb"

        hes = {h.id: h for h in store.list_hyperedges()}
        assert set(hes) == {"he_ab", "he_c_only"}
        assert hes["he_ab"].nodes == ("a_fa#function", "b_fb#function")
        assert hes["he_ab"].rationale == "Cặp A-B xử lý đơn"

        # Nạp tăng dần riêng `a.py`: cập nhật `he_ab`, bảo toàn `he_c_only` của tệp không đổi!
        payload["hyperedges"][0]["label"] = "Nhóm AB v2"
        gj.write_text(json.dumps(payload), encoding="utf-8")
        replace_files(store, ["a.py"], gj, root=root)
        hes_after = {h.id: h for h in store.list_hyperedges()}
        assert set(hes_after) == {"he_ab", "he_c_only"}
        assert hes_after["he_ab"].label == "Nhóm AB v2"
        assert hes_after["he_c_only"].label == "Nhóm C giữ nguyên"
    finally:
        conn.close()
