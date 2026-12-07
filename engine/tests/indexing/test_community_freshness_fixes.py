"""Kiểm thử hồi quy cho PR 1: cộng đồng từ `.graphify_analysis.json`, màu Bản đồ, freshness và `EXTERNAL_FILE`."""
from __future__ import annotations

import json
from pathlib import Path

from nexgraph_engine.analysis.arch.map import build_map
from nexgraph_engine.analysis.changes.freshness import freshness
from nexgraph_engine.analysis.query.contracts import stats_json
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.indexing.graphify_import import EXTERNAL_FILE, import_graph_json
from nexgraph_engine.storage.store.graph_store import GraphStore


def _write_sample_project(root: Path) -> tuple[Path, Path]:
    (root / "src").mkdir(parents=True)
    (root / "src" / "auth.py").write_text("def login():\n    return check()\n\ndef check():\n    return True\n", encoding="utf-8")
    (root / "src" / "orders.py").write_text("def create_order():\n    return 1\n", encoding="utf-8")
    graph_json = root / ".nexgraph" / "graph.json"
    analysis_json = root / ".nexgraph" / ".graphify_analysis.json"
    graph_json.parent.mkdir(parents=True, exist_ok=True)
    # Mô phỏng đúng graph.json của vendor: các nút không có trường `community`, chỉ có trong `.graphify_analysis.json`,
    # và có nút ngoài không có `source_file` (được gắn vào `EXTERNAL_FILE`).
    graph_json.write_text(json.dumps({
        "nodes": [
            {"id": "f_auth", "label": "auth.py", "source_file": "src/auth.py", "file_type": "code"},
            {"id": "fn_login", "label": "login()", "source_file": "src/auth.py", "source_location": "L1", "_callable": True},
            {"id": "fn_check", "label": "check()", "source_file": "src/auth.py", "source_location": "L4", "_callable": True},
            {"id": "f_orders", "label": "orders.py", "source_file": "src/orders.py", "file_type": "code"},
            {"id": "fn_order", "label": "create_order()", "source_file": "src/orders.py", "source_location": "L1", "_callable": True},
            {"id": "ext_pkg", "label": "requests", "file_type": "concept"},
        ],
        "links": [
            {"source": "f_auth", "target": "fn_login", "relation": "contains"},
            {"source": "f_auth", "target": "fn_check", "relation": "contains"},
            {"source": "fn_login", "target": "fn_check", "relation": "calls", "source_location": "L2", "confidence": "EXTRACTED"},
            {"source": "f_orders", "target": "fn_order", "relation": "contains"},
            {"source": "fn_order", "target": "ext_pkg", "relation": "imports_from", "source_location": "L1", "confidence": "EXTRACTED"},
        ],
    }), encoding="utf-8")
    analysis_json.write_text(json.dumps({
        "communities": {
            "0": ["fn_login", "fn_check"],
            "1": ["fn_order"],
        },
        "cohesion": {"0": 0.85, "1": 0.6},
    }), encoding="utf-8")
    return graph_json, analysis_json


def test_import_recovers_communities_from_analysis_json_and_colors_map(tmp_path):
    graph_json, analysis_json = _write_sample_project(tmp_path)
    conn = open_graph_db(tmp_path / ".nexgraph" / "graph.db")
    try:
        store = GraphStore(conn)
        report = import_graph_json(store, tmp_path, graph_json, analysis_path=analysis_json)
        assert report.communities == 2
        assert report.files == 3  # gồm 2 tệp thật + 1 tệp tổng hợp EXTERNAL_FILE trong bảng tep

        # Cả ký hiệu lẫn nút tệp (suy theo đa số ký hiệu) đều có `ma_khoi`.
        rows = dict(conn.execute("SELECT id_nut, ma_khoi FROM nut").fetchall())
        assert rows["fn_login#function"] is not None
        assert rows["fn_check#function"] == rows["fn_login#function"]
        assert rows["src/auth.py#file"] == rows["fn_login#function"]
        assert rows["fn_order#function"] is not None
        assert rows["src/orders.py#file"] == rows["fn_order#function"]
        assert rows["src/auth.py#file"] != rows["src/orders.py#file"]

        # Bản đồ WebGL nhận đủ màu cụm cho cả hai tệp thật.
        m = build_map(conn)
        by_id = {n["id"]: n for n in m["nodes"]}
        assert by_id["file:src/auth.py"]["community"] is not None
        assert by_id["file:src/orders.py"]["community"] is not None
        assert by_id["file:src/auth.py"]["community"] != by_id["file:src/orders.py"]["community"]
    finally:
        conn.close()


def test_external_file_does_not_trigger_false_stale_or_leak_into_stats(tmp_path, monkeypatch):
    monkeypatch.setenv("NEXGRAPH_PIPELINE", "graphify")
    graph_json, analysis_json = _write_sample_project(tmp_path)
    conn = open_graph_db(tmp_path / ".nexgraph" / "graph.db")
    try:
        store = GraphStore(conn)
        import_graph_json(store, tmp_path, graph_json, analysis_path=analysis_json)
        assert store.file_record(EXTERNAL_FILE) is not None

        f = freshness(store, tmp_path)
        assert f["changed_files"] == 0
        assert f["stale"] is False

        s = stats_json(store, tmp_path)
        assert s["files"] == 2
        assert "external" not in s["languages"]
        assert "external" not in s["generic_languages"]
        assert s["stale"] is False
    finally:
        conn.close()


def test_imported_config_files_not_falsely_stale_until_modified_or_deleted(tmp_path, monkeypatch):
    """Tệp cấu hình (.json/.yml) do pipeline nhập khi `include_config=False` không báo cũ giả,
    nhưng vẫn báo cũ khi tệp thực sự bị sửa hoặc xóa trên đĩa."""
    monkeypatch.setenv("NEXGRAPH_PIPELINE", "graphify")
    graph_json, analysis_json = _write_sample_project(tmp_path)
    pkg = tmp_path / "package.json"
    pkg.write_text('{"name": "demo"}\n', encoding="utf-8")
    data = json.loads(graph_json.read_text(encoding="utf-8"))
    data["nodes"].append({"id": "f_pkg", "label": "package.json", "source_file": "package.json", "file_type": "config"})
    graph_json.write_text(json.dumps(data), encoding="utf-8")

    conn = open_graph_db(tmp_path / ".nexgraph" / "graph.db")
    try:
        store = GraphStore(conn)
        import_graph_json(store, tmp_path, graph_json, analysis_path=analysis_json)
        assert store.last_config_flag() is False

        f0 = freshness(store, tmp_path)
        assert f0["changed_files"] == 0 and f0["stale"] is False

        # Sửa thật tệp cấu hình → phải phát hiện stale.
        pkg.write_text('{"name": "demo", "version": "1.0.0"}\n', encoding="utf-8")
        f1 = freshness(store, tmp_path)
        assert f1["changed_files"] == 1 and f1["stale"] is True

        # Xóa tệp cấu hình → vẫn phát hiện stale.
        pkg.unlink()
        f2 = freshness(store, tmp_path)
        assert f2["changed_files"] == 1 and f2["stale"] is True
    finally:
        conn.close()
