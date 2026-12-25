from nexgraph_engine.analysis.arch.cycles import import_cycles
from support import make


def test_import_cycles(tmp_path, index_project):
    store = make(tmp_path, {"a.py": ["b"], "b.py": ["c"], "c.py": ["a"], "d.py": ["a"], "e.py": ["f"], "f.py": ["e"]}, index_project)
    r = import_cycles(store.conn)
    assert r == {"cycles": [{"files": ["a.py", "b.py", "c.py"], "size": 3}, {"files": ["e.py", "f.py"], "size": 2}], "total": 2}
    assert import_cycles(store.conn, limit=1)["total"] == 2 and len(import_cycles(store.conn, limit=1)["cycles"]) == 1


def test_map_routes(api, pid_flow):
    pid = pid_flow
    m = api.get(f"/v1/projects/{pid}/map").json()
    assert set(m) == {
        "parent", "nodes", "edges", "truncated", "totals", "community_labels",
        "edge_set_hash", "ungrouped_count", "ungrouped_node_ids",
    }
    assert m["totals"]["files"] == len(m["nodes"])
    assert len(m["edge_set_hash"]) == 64
    assert m["ungrouped_count"] == len(m["ungrouped_node_ids"])
    assert api.get(f"/v1/projects/{pid}/map", params={"detail": 10}).status_code == 400
    assert api.get(f"/v1/projects/{pid}/map", params={"detail": 1501}).status_code == 400
    assert api.get(f"/v1/projects/{pid}/map", params={"parent": "dir:nope"}).json()["error"]["code"] == "unknown_block"
    assert api.get(f"/v1/projects/{pid}/cycles").json() == {"cycles": [], "total": 0}


def test_map_role_metrics_and_hide_respect_parent(api, tmp_path):
    proj_dir = tmp_path / "proj_parent"
    (proj_dir / "pkg_a").mkdir(parents=True)
    (proj_dir / "pkg_b").mkdir(parents=True)
    (proj_dir / "pkg_a" / "a1.py").write_text("from pkg_a import a2\n", encoding="utf-8")
    (proj_dir / "pkg_a" / "a2.py").write_text("def f():\n    return 1\n", encoding="utf-8")
    (proj_dir / "pkg_b" / "b1.py").write_text("from pkg_b import b2\n", encoding="utf-8")
    (proj_dir / "pkg_b" / "b2.py").write_text("def g():\n    return 2\n", encoding="utf-8")

    pid = api.open(proj_dir)["project_id"]
    assert api.index(pid)["state"] == "done"

    all_metrics = api.get(f"/v1/projects/{pid}/map/metrics", params={"metric": "pagerank", "scope": "file"})
    assert all_metrics.status_code == 200
    assert all_metrics.json()["total_nodes"] == 4

    scoped = api.get(
        f"/v1/projects/{pid}/map/metrics",
        params={"metric": "pagerank", "scope": "file", "parent": "dir:pkg_a"},
    )
    assert scoped.status_code == 200
    scoped_body = scoped.json()
    assert scoped_body["total_nodes"] == 2
    assert {n["node_id"] for n in scoped_body["nodes"]} == {"pkg_a/a1.py", "pkg_a/a2.py"}

    bad_parent = api.get(
        f"/v1/projects/{pid}/map/metrics",
        params={"metric": "pagerank", "scope": "file", "parent": "dir:nope"},
    )
    assert bad_parent.status_code == 404
    assert bad_parent.json()["error"]["code"] == "unknown_block"

    hide_scoped = api.post(
        f"/v1/projects/{pid}/map/simulate-hide",
        json={"hidden_node_ids": ["pkg_a/a1.py"], "scope": "file", "parent": "dir:pkg_a"},
    )
    assert hide_scoped.status_code == 200
    assert hide_scoped.json()["components_before"] == 1
    assert hide_scoped.json()["broken_edges"] == 1
