import pytest

from nexgraph_engine.analysis.arch import map as map_mod
from nexgraph_engine.analysis.arch.builder import UnknownBlock
from nexgraph_engine.analysis.arch.evidence import evidence_between
from nexgraph_engine.analysis.arch.map import build_map
from support import make

SPEC = {
    "app/main.py": ["core.db", "core.auth.login", "web.views"],
    "core/db.py": [],
    "core/auth/login.py": ["core.db"],
    "core/auth/token.py": ["core.db"],
    "web/views.py": ["core.auth.login"],
    "web/static/a.py": [], "web/static/b.py": [], "web/static/c.py": [],
    "setup.py": [],
}


def test_low_detail_keeps_top_level_directories(tmp_path, index_project):
    store = make(tmp_path, SPEC, index_project)
    m = build_map(store.conn, None, detail=4)
    assert {n["id"]: (n["kind"], n["files"]) for n in m["nodes"]} == {
        "file:app/main.py": ("file", 1), "dir:core": ("directory", 3), "dir:web": ("directory", 4), "file:setup.py": ("file", 1)}
    edges = {(e["source"], e["target"]): e for e in m["edges"]}       # thư mục app chỉ có một tệp nên hiện là tệp
    assert edges[("file:app/main.py", "dir:core")]["weight"] == 2
    assert edges[("file:app/main.py", "dir:core")]["types"] == {"IMPORTS": 2}
    assert ("dir:core", "dir:core") not in edges
    assert m["totals"] == {"files": 9, "nodes": 4} and m["truncated"] is False and m["parent"] is None


def test_higher_detail_opens_largest_directory_first(tmp_path, index_project):
    store = make(tmp_path, SPEC, index_project)
    ids = {n["id"] for n in build_map(store.conn, None, detail=5)["nodes"]}
    # web (4 tệp) mở trước: 4 -> 5 nút; mở tiếp core sẽ thành 6 > 5 nên core đóng
    assert ids == {"file:app/main.py", "dir:core", "file:web/views.py", "dir:web/static", "file:setup.py"}
    ids = {n["id"] for n in build_map(store.conn, None, detail=400)["nodes"]}
    assert ids == {f"file:{p}" for p in SPEC}


def test_drill_into_directory_and_labels_are_relative(tmp_path, index_project):
    store = make(tmp_path, SPEC, index_project)
    m = build_map(store.conn, "dir:core", detail=2)
    assert m["parent"] == {"id": "dir:core", "label": "core"}
    assert {n["id"]: n["label"] for n in m["nodes"]} == {"file:core/db.py": "db.py", "dir:core/auth": "auth"}
    assert [(e["source"], e["target"], e["weight"]) for e in m["edges"]] == [("dir:core/auth", "file:core/db.py", 2)]
    with pytest.raises(UnknownBlock):
        build_map(store.conn, "dir:nope", 400)
    with pytest.raises(UnknownBlock):
        build_map(store.conn, "file:setup.py", 400)


def test_single_child_directories_are_collapsed(tmp_path, index_project):
    store = make(tmp_path, {"a/b/c/x.py": [], "a/b/c/y.py": [], "z.py": []}, index_project)
    assert {n["id"] for n in build_map(store.conn, None, detail=2)["nodes"]} == {"dir:a/b/c", "file:z.py"}


def test_edge_cap_sets_truncated(tmp_path, index_project, monkeypatch):
    monkeypatch.setattr(map_mod, "MAX_EDGES", 1)
    store = make(tmp_path, SPEC, index_project)
    m = build_map(store.conn, None, detail=400)
    assert len(m["edges"]) == 1 and m["truncated"] is True


def test_map_ids_work_with_evidence(tmp_path, index_project):
    store = make(tmp_path, SPEC, index_project)
    ev = evidence_between(store.conn, "dir:app", "dir:core")
    assert sorted((e.file, e.edge.line) for e in ev) == [("app/main.py", 1), ("app/main.py", 2)]


def test_root_with_more_files_than_detail_keeps_most_symbols(tmp_path, index_project):
    spec = {f"f{i}.py": [] for i in range(5)}
    store = make(tmp_path, spec, index_project)
    (tmp_path / "f3.py").write_text("def a():\n    pass\n\ndef b():\n    pass\n")
    from nexgraph_engine.pipeline.legacy_refresh import refresh_project
    refresh_project(store, tmp_path)
    m = build_map(store.conn, None, detail=2)
    assert len(m["nodes"]) == 2 and m["truncated"] is True and "file:f3.py" in {n["id"] for n in m["nodes"]}


def test_external_file_has_readable_label(tmp_path):
    """[UI-external-name]: tệp tổng hợp của nút ngoài dự án không lộ tên nội bộ trên Kiến trúc/Bản đồ (ADR 0025)."""
    import json as _json

    from nexgraph_engine.analysis.arch.builder import build_view
    from nexgraph_engine.analysis.arch.map import build_map
    from nexgraph_engine.core.schema.db import open_graph_db
    from nexgraph_engine.indexing.graphify_import import EXTERNAL_FILE, import_graph_json
    from nexgraph_engine.indexing.graphify_import.mapping import EXTERNAL_LABEL
    from nexgraph_engine.storage.store.graph_store import GraphStore

    root = tmp_path / "app"
    root.mkdir()
    (root / "app.py").write_text("import requests\n\ndef go():\n    requests.get('x')\n", encoding="utf-8")
    out = root / ".nexgraph"
    out.mkdir()
    (out / "graph.json").write_text(_json.dumps({
        "nodes": [
            {"id": "app_go", "label": "go()", "_callable": True, "_origin": "ast",
             "source_file": "app.py", "source_location": "L3"},
            {"id": "requests_get", "label": "get()", "_callable": True, "_origin": "ast"},
        ],
        "links": [{"source": "app_go", "target": "requests_get", "relation": "calls",
                   "source_location": "L4", "confidence": "EXTRACTED"}],
    }), encoding="utf-8")
    store = GraphStore(open_graph_db(tmp_path / "graph.db"))
    import_graph_json(store, root, out / "graph.json")
    assert store.get_node("requests_get#variable").file == EXTERNAL_FILE

    view = build_view(store.conn)
    ext = next(b for b in view.blocks if b.id == f"file:{EXTERNAL_FILE}")
    assert ext.label == EXTERNAL_LABEL
    assert all("graphify" not in b.label for b in view.blocks)
    assert any(l.target == ext.id for l in view.links)

    m = build_map(store.conn)
    node = next(n for n in m["nodes"] if n["id"] == f"file:{EXTERNAL_FILE}")
    assert node["label"] == EXTERNAL_LABEL


def test_b01_shared_service_canonical_id_ungrouped_and_snapshot_cache(tmp_path, index_project, monkeypatch):
    """[B01] Dịch vụ dùng chung 2 khối năng lực giữ 1 canonical ID, giữ ungrouped_overview và cache parent-index."""
    from nexgraph_engine.analysis.arch.builder import (
        UNGROUPED_BLOCK_ID,
        build_architecture_projection,
        build_capability_projection,
        canonical_block_id,
        get_snapshot_cache,
        snapshot_parent_index,
    )

    spec = {
        "auth/login.py": ["shared.audit"],
        "payment/checkout.py": ["shared.audit"],
        "shared/audit.py": [],
        "misc/notes.py": [],
    }
    store = make(tmp_path, spec, index_project)

    # 1. Cache snapshot parent-index: gọi nhiều lần không quét lại SQL nếu DB không đổi.
    snap1 = get_snapshot_cache(store.conn)
    snap2 = get_snapshot_cache(store.conn)
    assert snap1 is snap2
    pindex = snapshot_parent_index(store.conn)
    assert pindex["auth/login.py"]["dir"] == "dir:auth"
    assert pindex["misc/notes.py"]["top_dir"] == "dir:misc"

    # 2. Capability projection: `shared/audit` dùng chung giữa auth & payment giữ đúng 1 canonical ID.
    cap = build_capability_projection(store.conn)
    by_id = {g["id"]: g for g in cap["groups"]}
    assert "cap:auth" in by_id and "cap:payment" in by_id
    assert "dir:shared" in by_id["cap:auth"]["block_ids"]
    assert "dir:shared" in by_id["cap:payment"]["block_ids"]
    shared = next(s for s in cap["shared_services"] if s["canonical_id"] == "dir:shared")
    assert set(shared["groups"]) >= {"cap:auth", "cap:payment"}
    assert canonical_block_id("cap:auth::dir:shared") == canonical_block_id("cap:payment::dir:shared") == "dir:shared"

    # 3. `ungrouped_overview` giữ tệp/khối chưa gán nhóm (`misc/notes.py`).
    ug = cap["ungrouped_overview"]
    assert ug["id"] == UNGROUPED_BLOCK_ID
    assert "dir:misc" in ug["block_ids"]
    assert "misc/notes.py" in ug["files"]

    # 4. Chuyển qua lại các góc nhìn giữ bất biến `edge_set_hash` và báo rõ khi thiếu focus.
    hashes = set()
    for view_name in ("folder", "logic", "capability", "swimlane", "c4"):
        proj = build_architecture_projection(store.conn, view=view_name, focus="dir:shared")
        hashes.add(proj["edge_set_hash"])
        assert proj["focus"]["found"] is True
        assert proj["focus"]["canonical_id"] == "dir:shared"
    assert len(hashes) == 1

    missing = build_architecture_projection(store.conn, view="logic", focus="dir:does_not_exist")
    assert missing["focus"]["found"] is False
    assert missing["focus"]["suggested_action"] == "back"
    assert "does_not_exist" in missing["focus"]["reason"]

    # 5. Đảm bảo monkeypatch `conn` mutation làm cache vô hiệu đúng lúc.
    store.conn.execute("UPDATE tep SET kich_thuoc = kich_thuoc + 1 WHERE duong_dan_tuong_doi = 'misc/notes.py'")
    snap3 = get_snapshot_cache(store.conn)
    assert snap3 is not snap1
    assert callable(monkeypatch.setattr)


def test_b02_b03_map_edge_hash_community_boundary_and_neighbors_cursor(tmp_path, index_project):
    """[B02/B03] build_map có edge_set_hash, build_community_view có include_boundary, paginate_neighbors_result theo cursor."""
    from nexgraph_engine.analysis.arch.map import build_community_view, paginate_neighbors_result
    from nexgraph_engine.analysis.query.source_policy import SourcePolicy

    spec = {
        "auth/a.py": ["auth.b", "billing.c"],
        "auth/b.py": ["auth.a"],
        "billing/c.py": ["billing.d"],
        "billing/d.py": ["billing.c"],
        "loose/orphan.py": [],
    }
    store = make(tmp_path, spec, index_project)

    m_low = build_map(store.conn, None, detail=3)
    assert "edge_set_hash" in m_low and len(m_low["edge_set_hash"]) == 64
    assert m_low["ungrouped_count"] >= 1
    assert any("orphan" in nid for nid in m_low["ungrouped_node_ids"])

    comms = store.communities()
    assert len(comms) >= 1
    cid = comms[0]["id"]
    cv_no = build_community_view(store.conn, cid, include_boundary=False)
    assert "boundary" not in cv_no
    assert cv_no["community"]["id"] == f"com:{cid}"

    cv_with = build_community_view(store.conn, f"com:{cid}", include_boundary=True)
    assert "boundary" in cv_with
    assert cv_with["boundary"]["incoming_count"] + cv_with["boundary"]["outgoing_count"] >= 1

    # SourcePolicy giữ lọc tệp ở boundary
    policy = SourcePolicy(tmp_path, ["billing/**"])
    cv_filtered = build_community_view(store.conn, cid, include_boundary=True, keep_file=policy.allows)
    for edge in cv_filtered["boundary"]["outgoing"] + cv_filtered["boundary"]["incoming"]:
        assert not edge["source_file"].startswith("billing/")
        assert not edge["target_file"].startswith("billing/")

    # paginate_neighbors_result báo hidden_count và next_cursor rõ ràng
    hood = {
        "nodes": [{"id": f"n{i}"} for i in range(5)],
        "edges": [{"source": "n0", "target": "n1"}, {"source": "n1", "target": "n2"}],
        "truncated": False,
        "total": 8,
    }
    p1 = paginate_neighbors_result(hood, cursor=None, limit=2)
    assert [n["id"] for n in p1["nodes"]] == ["n0", "n1"]
    assert p1["next_cursor"] == "off:2"
    assert p1["has_more"] is True
    assert p1["hidden_count"] == 6
    assert p1["edges"] == [{"source": "n0", "target": "n1"}]

    p2 = paginate_neighbors_result(hood, cursor=p1["next_cursor"], limit=3)
    assert [n["id"] for n in p2["nodes"]] == ["n2", "n3", "n4"]
    assert p2["next_cursor"] is None
    assert p2["has_more"] is False
    assert p2["hidden_count"] == 3


def test_g013_snapshot_cache_does_not_collide_across_projects_on_connection_reuse(tmp_path, index_project, monkeypatch):
    """[G013] Đóng/mở kết nối giữa 2 dự án khác nhau có cùng (tep_cnt, canh_cnt) không bao giờ dùng nhầm cache."""
    import nexgraph_engine.analysis.arch.builder as arch_builder
    from nexgraph_engine.analysis.arch.builder import build_view, get_snapshot_cache
    from nexgraph_engine.core.schema.db import open_graph_db

    root_a = tmp_path / "proj_a"
    root_b = tmp_path / "proj_b"
    store_a = make(root_a, {"alpha/one.py": ["alpha.two"], "alpha/two.py": []}, index_project)
    store_b = make(root_b, {"beta/first.py": ["beta.second"], "beta/second.py": []}, index_project)
    db_a = root_a / "a.db"
    db_b = root_b / "b.db"
    # Ghi ra 2 tệp CSDL trên đĩa có cùng số tệp & số cạnh.
    file_conn_a = open_graph_db(db_a)
    store_a.conn.backup(file_conn_a)
    file_conn_a.close()
    store_a.conn.close()

    file_conn_b = open_graph_db(db_b)
    store_b.conn.backup(file_conn_b)
    file_conn_b.close()
    store_b.conn.close()

    # Giả lập id(conn) bị tái sử dụng giống hệt nhau giữa hai kết nối đóng/mở nối tiếp.
    monkeypatch.setattr(arch_builder, "id", lambda _obj: 0xDEAD_BEEF, raising=False)
    conn_a = open_graph_db(db_a, read_only=True)
    try:
        snap_a = get_snapshot_cache(conn_a)
        view_a = build_view(conn_a)
        assert snap_a.files == ("alpha/one.py", "alpha/two.py")
        assert {b.id for b in view_a.blocks} == {"file:alpha/one.py", "file:alpha/two.py"}
    finally:
        conn_a.close()

    conn_b = open_graph_db(db_b, read_only=True)
    try:
        snap_b = get_snapshot_cache(conn_b)
        view_b = build_view(conn_b)
        assert snap_b.files == ("beta/first.py", "beta/second.py")
        assert {b.id for b in view_b.blocks} == {"file:beta/first.py", "file:beta/second.py"}
        assert snap_b is not snap_a
    finally:
        conn_b.close()


def test_memory_databases_never_share_snapshot_cache_and_version_errors_skip_cache(tmp_path, index_project, monkeypatch):
    """Silent Failure Re-Hunter #4: :memory: DB và kết nối lỗi metadata version không dùng hoặc ghi _SNAPSHOT_CACHE."""
    import sqlite3
    import nexgraph_engine.analysis.arch.builder as arch_builder
    from nexgraph_engine.analysis.arch.builder import (
        _SNAPSHOT_CACHE,
        _snapshot_cache_key,
        _snapshot_version,
        build_view,
        get_snapshot_cache,
    )
    from nexgraph_engine.core.schema.db import connect_sqlite

    _SNAPSHOT_CACHE.clear()
    root_a = tmp_path / "mem_a"
    root_b = tmp_path / "mem_b"
    store_a = make(root_a, {"alpha/one.py": []}, index_project)
    store_b = make(root_b, {"beta/two.py": []}, index_project)

    mem_a = connect_sqlite(":memory:")
    mem_b = connect_sqlite(":memory:")
    mem_a.row_factory = sqlite3.Row
    mem_b.row_factory = sqlite3.Row
    try:
        store_a.conn.backup(mem_a)
        store_b.conn.backup(mem_b)
        assert _snapshot_cache_key(mem_a) is None
        assert _snapshot_cache_key(mem_b) is None

        # Kể cả khi id(conn) bị ép trùng nhau, hai DB :memory: không bao giờ chia sẻ hay ghi _SNAPSHOT_CACHE.
        monkeypatch.setattr(arch_builder, "id", lambda _obj: 0xCAFE_BABE, raising=False)
        snap_a1 = get_snapshot_cache(mem_a)
        snap_a2 = get_snapshot_cache(mem_a)
        snap_b = get_snapshot_cache(mem_b)
        assert snap_a1 is not snap_a2
        assert snap_a1.files == ("alpha/one.py",)
        assert snap_b.files == ("beta/two.py",)
        assert [b.id for b in build_view(mem_a).blocks] == ["file:alpha/one.py"]
        assert [b.id for b in build_view(mem_b).blocks] == ["file:beta/two.py"]
        assert len(_SNAPSHOT_CACHE) == 0

        # Kết nối file thật nếu lỗi sqlite3.Error khi đọc metadata version cũng không được ghi vào _SNAPSHOT_CACHE.
        class _BrokenVersionConn:
            total_changes = 1

            def __init__(self, inner):
                self._inner = inner

            def execute(self, sql, params=()):
                if "PRAGMA data_version" in sql or "SELECT (SELECT count(*)" in sql or "SELECT ma_du_an" in sql:
                    raise sqlite3.OperationalError("metadata busy")
                return self._inner.execute(sql, params)

        wrapped = _BrokenVersionConn(store_a.conn)
        assert _snapshot_version(wrapped) is None  # type: ignore[arg-type]
        _SNAPSHOT_CACHE.clear()
        snap_err = get_snapshot_cache(wrapped)  # type: ignore[arg-type]
        assert snap_err.files == ("alpha/one.py",)
        assert len(_SNAPSHOT_CACHE) == 0
    finally:
        store_a.conn.close()
        store_b.conn.close()
        mem_a.close()
        mem_b.close()
        _SNAPSHOT_CACHE.clear()
