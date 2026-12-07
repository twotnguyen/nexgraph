"""TDD hồi quy cho các lỗi P5 khác: Graph cũ giả, `exclude` trên Graphify, mất cạnh khi refresh tăng dần."""
from __future__ import annotations

import json
import time
from pathlib import Path

import pytest

from nexgraph_engine.analysis.changes.freshness import freshness
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.indexing.graphify_import import import_graph_json, replace_files
from nexgraph_engine.storage.store.graph_store import GraphStore


def _index_with(api, pid: str, body: dict | None = None, timeout: float = 180) -> dict:
    r = api.post(f"/v1/projects/{pid}/index", json=body) if body is not None else api.post(f"/v1/projects/{pid}/index")
    assert r.status_code == 202, r.text
    job_id = r.json()["job_id"]
    deadline = time.time() + timeout
    while time.time() < deadline:
        job = api.get(f"/v1/jobs/{job_id}").json()
        if job["state"] in ("done", "error", "cancelled"):
            return job
        time.sleep(0.05)
    raise AssertionError("job không kết thúc")


@pytest.mark.parametrize("mode", ["legacy", "graphify"])
def test_external_and_dynamic_imports_do_not_cause_false_stale(api, tmp_path, monkeypatch, mode):
    """P5: `import express`, `await import('express')` và `await import('./missing.js')` không gây 'Graph cũ' giả."""
    monkeypatch.setenv("NEXGRAPH_PIPELINE", mode)
    root = tmp_path / f"stale_dyn_{mode}"
    (root / "src").mkdir(parents=True)
    (root / "package.json").write_text('{"name":"dyn","version":"1.0.0"}\n', encoding="utf-8")
    (root / "src" / "app.ts").write_text(
        "import express from 'express'\n"
        "export async function start() {\n"
        "  const mod = await import('express')\n"
        "  const opt = await import('./missing.js')\n"
        "  return { express, mod, opt }\n"
        "}\n",
        encoding="utf-8",
    )
    pid = api.open(root)["project_id"]
    job = _index_with(api, pid)
    assert job["state"] == "done", job
    assert job["result"]["pipeline"] == mode

    stats = api.get(f"/v1/projects/{pid}/stats").json()
    assert stats["stale"] is False and stats["changed_files"] == 0, stats

    ref = api.post(f"/v1/projects/{pid}/refresh").json()
    assert ref["status"] == "ok", ref
    stats_after = api.get(f"/v1/projects/{pid}/stats").json()
    assert stats_after["stale"] is False and stats_after["changed_files"] == 0, stats_after

    # Tạo thật tệp `src/missing.js` sau khi index → lúc này mới báo cũ thật
    (root / "src" / "missing.js").write_text("export const ready = true\n", encoding="utf-8")
    stats_created = api.get(f"/v1/projects/{pid}/stats").json()
    assert stats_created["stale"] is True and stats_created["changed_files"] == 1, stats_created


def test_graphify_import_persists_exclude_and_refresh_respects_it(api, tmp_path, monkeypatch):
    """P5: `exclude` được lưu khi nạp `graph.json`; refresh sau đó không kéo tệp bị loại về."""
    monkeypatch.setenv("NEXGRAPH_PIPELINE", "graphify")
    root = tmp_path / "excl_graphify"
    (root / "private").mkdir(parents=True)
    (root / "app.py").write_text("def hello():\n    return 'hi'\n", encoding="utf-8")
    (root / "private" / "secret.py").write_text("def hidden():\n    return 42\n", encoding="utf-8")

    pid = api.open(root)["project_id"]
    job = _index_with(api, pid, {"exclude": ["private"]})
    assert job["state"] == "done" and job["result"]["pipeline"] == "graphify", job

    conn = open_graph_db(root / ".nexgraph" / "graph.db")
    try:
        store = GraphStore(conn)
        assert store.last_exclude() == ["private"]
        assert freshness(store, root)["stale"] is False
    finally:
        conn.close()

    # Sửa tệp bị loại + thêm tệp mới trong thư mục bị loại + sửa tệp thật để kích hoạt update
    (root / "private" / "secret2.py").write_text("def hidden2():\n    return 99\n", encoding="utf-8")
    (root / "app.py").write_text("def hello():\n    return 'hi2'\n", encoding="utf-8")
    ref = api.post(f"/v1/projects/{pid}/refresh").json()
    assert ref["status"] == "ok" and ref["pipeline"] == "graphify", ref

    conn = open_graph_db(root / ".nexgraph" / "graph.db")
    try:
        files = {row[0] for row in conn.execute("SELECT duong_dan_tuong_doi FROM tep")}
        assert "app.py" in files
        assert not any(f.startswith("private/") for f in files), files
        assert freshness(GraphStore(conn), root)["stale"] is False
    finally:
        conn.close()


def test_graphify_incremental_refresh_keeps_incoming_and_enriched_edges(tmp_path):
    """P5 (`incremental.py:127-133`): sửa tệp B không làm mất cạnh A→B và cạnh tới nút đã enrich `#method`."""
    root = tmp_path / "inc_edges"
    root.mkdir()
    (root / "a.py").write_text(
        "from b import Worker\n"
        "from c import Helper\n\n"
        "class Caller:\n"
        "    def run(self):\n"
        "        Worker().work()\n"
        "        Helper().help()\n",
        encoding="utf-8",
    )
    (root / "b.py").write_text(
        "class Worker:\n"
        "    def work(self):\n"
        "        return 1\n",
        encoding="utf-8",
    )
    (root / "c.py").write_text(
        "class Helper:\n"
        "    def help(self):\n"
        "        return 2\n",
        encoding="utf-8",
    )
    # graph.json của vendor ghi phương thức là `_callable=True` (không có cạnh `method`), nên `parse_graph`
    # đặt `#function`, rồi `enrich_missing_fields` đổi sang `#method` trong SQLite.
    graph_data = {
        "nodes": [
            {"id": "a_file", "label": "a.py", "source_file": "a.py", "source_location": "L1", "community": 0},
            {"id": "a_caller_run", "label": "run()", "_callable": True, "_origin": "ast",
             "source_file": "a.py", "source_location": "L5", "community": 0},
            {"id": "b_file", "label": "b.py", "source_file": "b.py", "source_location": "L1", "community": 0},
            {"id": "b_worker_work", "label": "work()", "_callable": True, "_origin": "ast",
             "source_file": "b.py", "source_location": "L2", "community": 0},
            {"id": "c_file", "label": "c.py", "source_file": "c.py", "source_location": "L1", "community": 0},
            {"id": "c_helper_help", "label": "help()", "_callable": True, "_origin": "ast",
             "source_file": "c.py", "source_location": "L2", "community": 0},
        ],
        "links": [
            {"source": "a_caller_run", "target": "b_worker_work", "relation": "calls",
             "confidence": "EXTRACTED", "source_file": "a.py", "source_location": "L6", "_origin": "ast"},
            {"source": "a_caller_run", "target": "c_helper_help", "relation": "calls",
             "confidence": "EXTRACTED", "source_file": "a.py", "source_location": "L7", "_origin": "ast"},
        ],
    }
    out = root / ".nexgraph"
    out.mkdir()
    graph_json = out / "graph.json"
    graph_json.write_text(json.dumps(graph_data), encoding="utf-8")

    conn = open_graph_db(out / "graph.db")
    try:
        store = GraphStore(conn)
        import_graph_json(store, root, graph_json)
        # Xác nhận đã enrich sang `#method`
        assert store.get_node("a_caller_run#method") is not None
        assert store.get_node("b_worker_work#method") is not None
        assert store.get_node("c_helper_help#method") is not None

        def call_edges() -> set[tuple[str, str]]:
            return {
                (r[0], r[1])
                for r in conn.execute(
                    "SELECT ns.id_nut, nd.id_nut FROM canh c"
                    " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                    " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                    " WHERE c.loai_canh = 'CALLS'"
                )
            }

        assert ("a_caller_run#method", "b_worker_work#method") in call_edges()
        assert ("a_caller_run#method", "c_helper_help#method") in call_edges()

        # Ca 1: sửa tệp B (c.py không đổi và giữ id `#method` đã enrich; a.py bị expand vì gọi B)
        (root / "b.py").write_text(
            "class Worker:\n"
            "    def work(self):\n"
            "        return 100\n",
            encoding="utf-8",
        )
        replace_files(store, ["b.py"], graph_json, root=root)
        edges_after_b = call_edges()
        assert ("a_caller_run#method", "b_worker_work#method") in edges_after_b, edges_after_b
        assert ("a_caller_run#method", "c_helper_help#method") in edges_after_b, edges_after_b

        # Ca 2: sửa tệp A (chỉ a.py trong reload; b.py và c.py không đổi, đều đang là `#method`)
        (root / "a.py").write_text(
            "from b import Worker\n"
            "from c import Helper\n\n"
            "class Caller:\n"
            "    def run(self):\n"
            "        Worker().work()\n"
            "        return Helper().help()\n",
            encoding="utf-8",
        )
        replace_files(store, ["a.py"], graph_json, root=root)
        edges_after_a = call_edges()
        assert ("a_caller_run#method", "b_worker_work#method") in edges_after_a, edges_after_a
        assert ("a_caller_run#method", "c_helper_help#method") in edges_after_a, edges_after_a
    finally:
        conn.close()
