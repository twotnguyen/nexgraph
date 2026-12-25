"""Wave 2 W2.1 tests: Bi-temporal Memory (commit validity, supersession, reconcile, PATCH/DELETE API)."""
from __future__ import annotations

import subprocess
from datetime import UTC, datetime

from nexgraph_engine.analysis import memory
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import FileRec, Node


def _git_init_commit(root) -> str:
    subprocess.run(["git", "init", "-q"], cwd=root, check=True)
    subprocess.run(["git", "config", "user.email", "test@nexgraph.local"], cwd=root, check=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=root, check=True)
    (root / "app.py").write_text("def login():\n    return True\n", encoding="utf-8")
    subprocess.run(["git", "add", "app.py"], cwd=root, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=root, check=True)
    return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()


def _setup_store(tmp_path):
    root = tmp_path / "repo"
    root.mkdir()
    sha = _git_init_commit(root)
    conn = open_graph_db(tmp_path / "graph.db")
    store = GraphStore(conn)
    store.init_project("mem", True, project_id="00000000-0000-0000-0000-000000000010")
    run_id = store.begin_run(files_total=1)
    store.add_file(run_id, FileRec("app.py", "python", 40, 1, "a" * 64))
    n1 = node_id("app.py", "login", NodeKind.FUNCTION)
    n2 = node_id("app.py", "logout", NodeKind.FUNCTION)
    store.add_nodes([
        Node(file_node_id("app.py"), NodeKind.FILE, "app.py", "app.py", file="app.py"),
        Node(n1, NodeKind.FUNCTION, "login", "login", file="app.py", line_start=1, line_end=2),
        Node(n2, NodeKind.FUNCTION, "logout", "logout", file="app.py", line_start=3, line_end=4),
    ])
    store.set_run_state(run_id, "hoan_tat", files_done=1, files_total=1)
    store.commit()
    return store, root, sha, n1, n2


def test_bitemporal_remember_supersede_and_history_recall(tmp_path):
    store, root, sha, n1, _ = _setup_store(tmp_path)
    t1 = datetime(2026, 12, 1, 10, 0, tzinfo=UTC)
    t2 = datetime(2026, 12, 2, 10, 0, tzinfo=UTC)

    m1 = memory.remember(store.conn, "decision", "Use HS256 for JWT", [n1], "nguoi_dung", now=t1, root=root)
    assert m1["created"] is True
    assert m1["valid_from_commit"] == sha
    assert m1["trang_thai"] == "hieu_luc"

    m2 = memory.remember(
        store.conn,
        "decision",
        "Migrate JWT to EdDSA",
        [n1],
        "nguoi_dung",
        now=t2,
        root=root,
        supersedes_id=m1["id"],
    )
    assert m2["created"] is True
    assert m2["id"] != m1["id"]

    # Default recall excludes superseded (`het_hieu_luc`) entry
    active = memory.recall(store.conn, node_id=n1)
    assert [m["id"] for m in active["memories"]] == [m2["id"]]
    assert active["memories"][0]["trang_thai"] == "hieu_luc"
    assert active["memories"][0]["needs_review"] is False

    # include_history=True returns full supersession chain
    full = memory.recall(store.conn, node_id=n1, include_history=True)
    by_id = {m["id"]: m for m in full["memories"]}
    assert set(by_id) == {m1["id"], m2["id"]}
    assert by_id[m1["id"]]["trang_thai"] == "het_hieu_luc"
    assert by_id[m1["id"]]["superseded_by"] == m2["id"]
    assert by_id[m1["id"]]["invalid_at"] == int(t2.timestamp())
    assert by_id[m1["id"]]["expired_at"] == int(t2.timestamp())


def test_reconcile_memory_on_refresh_changed_and_deleted(tmp_path):
    store, root, _sha, n1, n2 = _setup_store(tmp_path)
    m_changed = memory.remember(store.conn, "lesson", "Login must check nonce", [n1], "nguoi_dung", root=root)
    m_deleted = memory.remember(store.conn, "incident", "Logout race fixed", [n2], "nguoi_dung", root=root)

    updated = memory.reconcile_memory_on_refresh(store.conn, changed_ids=[n1], deleted_ids=[n2])
    assert updated == 2

    # Changed node -> `can_ra_lai` (visible in default recall with `needs_review=True`)
    rec_n1 = memory.recall(store.conn, node_id=n1)
    assert len(rec_n1["memories"]) == 1
    assert rec_n1["memories"][0]["id"] == m_changed["id"]
    assert rec_n1["memories"][0]["trang_thai"] == "can_ra_lai"
    assert rec_n1["memories"][0]["needs_review"] is True

    # Deleted node -> `het_hieu_luc` (hidden from default recall, visible in history)
    assert memory.recall(store.conn, node_id=n2)["memories"] == []
    hist_n2 = memory.recall(store.conn, node_id=n2, include_history=True)["memories"]
    assert len(hist_n2) == 1
    assert hist_n2[0]["id"] == m_deleted["id"]
    assert hist_n2[0]["trang_thai"] == "het_hieu_luc"
    assert hist_n2[0]["invalid_at"] is not None

    # Confirming restores `hieu_luc`
    confirmed = memory.update_memory(store.conn, m_changed["id"], confirm=True, root=root)
    assert confirmed["trang_thai"] == "hieu_luc"
    assert confirmed["needs_review"] is False
    assert confirmed["invalid_at"] is None


def test_memory_api_patch_and_soft_delete(api, tmp_path):
    root = tmp_path / "proj"
    root.mkdir()
    _git_init_commit(root)
    proj = api.open(root)
    pid = proj["project_id"]
    assert api.index(pid)["state"] == "done"

    nodes = api.get(f"/v1/projects/{pid}/search", params={"q": "login"}).json()
    nid = nodes[0]["node"]["id"]

    created = api.post(f"/v1/projects/{pid}/memory", json={"kind": "decision", "text": "Keep login fast", "node_ids": [nid]})
    assert created.status_code == 200
    mid = created.json()["id"]
    assert created.json()["valid_from_commit"] is not None

    patched = api.client.patch(
        f"/v1/projects/{pid}/memory/{mid}",
        headers=api.headers,
        json={"text": "Keep login < 50ms", "confirm": True},
    )
    assert patched.status_code == 200
    assert patched.json()["text"] == "Keep login < 50ms"
    assert patched.json()["trang_thai"] == "hieu_luc"

    deleted = api.delete(f"/v1/projects/{pid}/memory/{mid}")
    assert deleted.status_code == 200
    assert deleted.json()["deleted"] is True
    assert deleted.json()["trang_thai"] == "het_hieu_luc"

    # Hidden by default, returned with include_history=true
    assert api.get(f"/v1/projects/{pid}/memory", params={"node": nid}).json()["memories"] == []
    hist = api.get(f"/v1/projects/{pid}/memory", params={"node": nid, "include_history": "true"}).json()["memories"]
    assert len(hist) == 1 and hist[0]["id"] == mid

    assert api.client.patch(f"/v1/projects/{pid}/memory/999999", headers=api.headers, json={"confirm": True}).status_code == 404
    assert api.delete(f"/v1/projects/{pid}/memory/999999").status_code == 404


def test_memory_uses_two_times_and_half_open_boundaries(tmp_path):
    """H07 Bước 03–04: ma trận [(7,8,A),(7,11,B),(3,11,A)], biên nửa mở [valid_at, invalid_at) × [known_at, expired_at)."""
    from datetime import timedelta

    store, root, _sha, n1, _n2 = _setup_store(tmp_path)
    base = datetime(2026, 12, 1, 0, 0, tzinfo=UTC)

    def day(d: int) -> datetime:
        return base + timedelta(days=d)

    # A có hiệu lực ngày 1, được nhập ngày 1.
    a = memory.remember(
        store.conn,
        "decision",
        "Decision A: Session cookie",
        [n1],
        "nguoi_dung",
        now=day(1),
        valid_at=day(1),
        root=root,
    )
    # B thay A từ ngày 5, đến ngày 10 mới được ghi nhận.
    b = memory.remember(
        store.conn,
        "decision",
        "Decision B: JWT EdDSA",
        [n1],
        "nguoi_dung",
        now=day(10),
        valid_at=day(5),
        root=root,
        supersedes_id=a["id"],
    )
    store.conn.commit()

    # Ma trận bắt buộc: [(7,8,A), (7,11,B), (3,11,A)]
    for as_of_d, known_d, expected_id in ((7, 8, a["id"]), (7, 11, b["id"]), (3, 11, a["id"])):
        got = memory.recall(store.conn, node_id=n1, as_of=day(as_of_d), known_at=day(known_d))
        assert [m["id"] for m in got["memories"]] == [expected_id], (as_of_d, known_d, got)

    # Biên nửa mở ở mốc thay thế (ngày 5) và mốc ghi nhận (ngày 10)
    assert [m["id"] for m in memory.recall(store.conn, node_id=n1, as_of=day(5), known_at=day(11))["memories"]] == [b["id"]]
    assert [m["id"] for m in memory.recall(store.conn, node_id=n1, as_of=day(5), known_at=day(10))["memories"]] == [b["id"]]
    assert [m["id"] for m in memory.recall(store.conn, node_id=n1, as_of=day(1), known_at=day(1))["memories"]] == [a["id"]]
    assert memory.recall(store.conn, node_id=n1, as_of=day(0), known_at=day(8))["memories"] == []
    assert memory.recall(store.conn, node_id=n1, as_of=day(3), known_at=day(0))["memories"] == []


def test_bitemporal_dnf_reserved_keys_legacy_unknown_and_rollback(tmp_path):
    """P0-20: 2 nhánh lọc tham số riêng, bảo toàn khoá hệ thống, bản cũ NULL valid_at báo unknown, rollback sạch."""
    import sqlite3
    import pytest
    from nexgraph_engine.analysis.memory.bitemporal import (
        MEMORY_RESERVED_KEYS,
        DateFilter,
        build_bitemporal_clauses,
        build_dnf_sql,
    )
    from nexgraph_engine.core.schema.db import GRAPH_SCHEMA_VERSION, open_graph_db
    from nexgraph_engine.storage.store.publication import graph_writer

    # 1. Khoá hệ thống bất biến & 2 nhánh dùng tham số riêng
    bt_sql, bt_params = build_bitemporal_clauses(as_of=700, known_at=800)
    assert "bt_b1_known" in bt_params and "bt_b2_known" in bt_params
    assert "bt_b1_as_of" in bt_params and "bt_b2_as_of" in bt_params
    assert ") OR (" in bt_sql

    # DNF rỗng là no-op
    assert build_dnf_sql([]) == ("", {})
    assert build_dnf_sql([[]]) == ("", {})

    # DNF nhiều nhánh dùng tham số riêng :dnf_{i}_{j}, không đụng khoá hệ thống
    dnf_sql, dnf_params = build_dnf_sql([
        [DateFilter("valid_at", ">=", 100), DateFilter("invalid_at", "IS NULL")],
        [DateFilter("known_at", "<", 500)],
    ])
    assert "dnf_0_0" in dnf_params and "dnf_1_0" in dnf_params
    assert dnf_sql.startswith("((") and " OR " in dnf_sql
    for reserved in ("known_at", "valid_at", "tao_luc", "as_of"):
        assert reserved in MEMORY_RESERVED_KEYS
        with pytest.raises(ValueError):
            build_dnf_sql([[DateFilter("valid_at", "=", 1)]], param_prefix=reserved)
    with pytest.raises(ValueError):
        build_dnf_sql([[DateFilter("noi_dung", "=", 1)]])
    with pytest.raises(ValueError):
        build_dnf_sql([[DateFilter("valid_at", "DROP TABLE", 1)]])

    # 2. Bản cũ thiếu valid_at (mở DB trước v13 hoặc ghi NULL valid_at) -> báo valid_at=None, valid_at_unknown=True
    store, root, _sha, n1, _n2 = _setup_store(tmp_path)
    legacy = memory.remember(store.conn, "decision", "Legacy rule without valid_at", [n1], "nguoi_dung", root=root)
    assert legacy["valid_at"] is None
    assert legacy["valid_at_unknown"] is True
    store.conn.commit()
    rec = memory.recall(store.conn, node_id=n1, as_of=9999999999, known_at=9999999999)
    assert len(rec["memories"]) == 1
    assert rec["memories"][0]["valid_at"] is None
    assert rec["memories"][0]["valid_at_unknown"] is True

    # Hạ version giả lập v12 không có cột valid_at rồi nâng cấp lại lên v13
    db_path = tmp_path / "graph_v12.db"
    c12 = open_graph_db(db_path)
    c12.close()
    raw = sqlite3.connect(db_path)
    raw.execute("ALTER TABLE ky_uc DROP COLUMN valid_at")
    raw.execute("PRAGMA user_version = 12")
    raw.commit()
    raw.close()
    upgraded = open_graph_db(db_path)
    assert upgraded.execute("PRAGMA user_version").fetchone()[0] == GRAPH_SCHEMA_VERSION == 14
    assert any(r[1] == "valid_at" for r in upgraded.execute("PRAGMA table_info(ky_uc)"))
    upgraded.close()

    # 3. Cạnh tranh ghi (MemoryBusy) & rollback sạch khi lỗi giữa giao dịch
    g_db = tmp_path / "graph.db"
    with graph_writer(g_db), pytest.raises(memory.MemoryBusy), memory.writer(g_db):
        pass

    before_count = store.conn.execute("SELECT count(*) FROM ky_uc").fetchone()[0]
    with pytest.raises(RuntimeError), memory.writer(g_db) as wconn:
        memory.remember(wconn, "lesson", "Should rollback", [n1], "nguoi_dung", root=root)
        raise RuntimeError("abort transaction")
    with open_graph_db(g_db, read_only=True) as ro:
        assert ro.execute("SELECT count(*) FROM ky_uc").fetchone()[0] == before_count


def test_h06_anchor_annotations_crud_rebind_and_private_isolation(api, tmp_path):
    """H06 Bước 02: ghi chú neo bền trong app.db v8, rebind 1 đích/nhiều ứng viên/mất đích, không rò ghi chú riêng."""
    import uuid
    from contextlib import closing
    from nexgraph_engine.analysis.memory.annotations import line_content_digest, manual_rebind_annotation, rebind_annotations
    from nexgraph_engine.core.schema.db import open_app_db
    from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore

    root = tmp_path / "proj_h06"
    (root / "src").mkdir(parents=True)
    (root / "secret").mkdir()
    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")
    target_file = root / "src" / "auth.py"
    target_file.write_text(
        "def verify_token(tok):\n"
        "    if not tok:\n"
        "        return False\n"
        "    return tok == 'ok'\n",
        encoding="utf-8",
    )
    (root / "secret" / "keys.py").write_text("SECRET_TOKEN = 'abc'\n", encoding="utf-8")

    proj = api.open(root)
    pid = proj["project_id"]
    assert api.index(pid)["state"] == "done"

    # 1. Mặc định shared=False (riêng tư), tạo qua HTTP
    c_priv = api.post(
        f"/v1/projects/{pid}/memory/annotations",
        json={"rel_path": "src/auth.py", "line": 4, "body": "Ghi chú riêng tư của dev"},
    )
    assert c_priv.status_code == 200, c_priv.text
    priv_ann = c_priv.json()
    assert priv_ann["shared"] is False
    assert priv_ann["rebind_status"] == "bound"

    c_pub = api.post(
        f"/v1/projects/{pid}/memory/annotations",
        json={"rel_path": "src/auth.py", "line": 2, "body": "Kiểm tra tok rỗng trước", "shared": True},
    )
    assert c_pub.status_code == 200, c_pub.text
    pub_ann = c_pub.json()
    assert pub_ann["shared"] is True

    # Ghi chú chia sẻ nhưng trỏ vào thư mục bị .gitignore -> phải bị SourcePolicy chặn cho audience=model
    c_sec = api.post(
        f"/v1/projects/{pid}/memory/annotations",
        json={"rel_path": "secret/keys.py", "line": 1, "body": "Bí mật không được lộ", "shared": True},
    )
    assert c_sec.status_code == 200

    # 2. Bảo mật cứng: recall(scope='annotations') CHỈ trả shared=True và lọc SourcePolicy!
    r_model = api.post(
        f"/v1/projects/{pid}/memory/recall",
        json={"scope": "annotations"},
        headers={"X-NexGraph-Audience": "model"},
    )
    assert r_model.status_code == 200
    model_anns = r_model.json()["annotations"]
    assert [a["id"] for a in model_anns] == [pub_ann["id"]]
    assert "Ghi chú riêng tư" not in r_model.text
    assert "secret/keys.py" not in r_model.text

    # Ngay cả khi caller không gắn header model, scope='annotations' cũng không rò ghi chú riêng tư (shared=False)!
    r_scope_ui = api.get(f"/v1/projects/{pid}/memory", params={"scope": "annotations"})
    assert r_scope_ui.status_code == 200
    ui_scope_ids = {a["id"] for a in r_scope_ui.json()["annotations"]}
    assert priv_ann["id"] not in ui_scope_ids
    assert pub_ann["id"] in ui_scope_ids

    # Giao diện editor gutter (GET /memory/annotations) thấy được ghi chú riêng của người dùng, nhưng model thì không!
    assert len(api.get(f"/v1/projects/{pid}/memory/annotations").json()["annotations"]) == 3
    assert [a["id"] for a in api.get(
        f"/v1/projects/{pid}/memory/annotations",
        headers={"X-NexGraph-Audience": "model"},
    ).json()["annotations"]] == [pub_ann["id"]]

    # 3. Rebuild graph.db (sửa tệp: dòng 4 dời xuống dòng 6; thêm dòng lặp tạo nhiều ứng viên; xóa dòng tạo mất đích)
    target_file.write_text(
        "# header 1\n"
        "# header 2\n"
        "def verify_token(tok):\n"
        "    if not tok:\n"
        "        return False\n"
        "    return tok == 'ok'\n",
        encoding="utf-8",
    )
    assert api.index(pid)["state"] == "done"

    # Rebind đúng 1 đích -> bound ở dòng 6 (priv_ann) và dòng 4 (pub_ann)
    reb1 = api.post(f"/v1/projects/{pid}/memory/annotations/rebind", json={})
    assert reb1.status_code == 200
    by_id = {a["id"]: a for a in reb1.json()["annotations"]}
    assert by_id[priv_ann["id"]]["rebind_status"] == "bound"
    assert by_id[priv_ann["id"]]["line"] == 6
    assert by_id[pub_ann["id"]]["rebind_status"] == "bound"
    assert by_id[pub_ann["id"]]["line"] == 4

    # Nhiều ứng viên (dòng `return tok == 'ok'` xuất hiện 2 lần) -> ambiguous, KHÔNG tự chọn dòng gần nhất!
    target_file.write_text(
        "def verify_token(tok):\n"
        "    if tok == 'admin':\n"
        "        return tok == 'ok'\n"
        "    return tok == 'ok'\n",
        encoding="utf-8",
    )
    reb2 = api.post(f"/v1/projects/{pid}/memory/annotations/rebind", json={"annotation_id": priv_ann["id"]})
    assert reb2.status_code == 200
    amb = reb2.json()["annotations"][0]
    assert amb["rebind_status"] == "ambiguous"
    assert amb["line"] == 6  # giữ nguyên vị trí cũ, không đoán bừa
    assert len(amb["candidates"]) == 2

    # Chọn thủ công ứng viên dòng 3 -> trở lại bound
    man = api.post(f"/v1/projects/{pid}/memory/annotations/{priv_ann['id']}/rebind", json={"line": 3})
    assert man.status_code == 200
    assert man.json()["rebind_status"] == "bound" and man.json()["line"] == 3

    # Mất đích -> unbound, giữ nguyên dòng hiện tại, không chọn dòng gần nhất
    target_file.write_text("def verify_token(tok):\n    return False\n", encoding="utf-8")
    reb3 = api.post(f"/v1/projects/{pid}/memory/annotations/rebind", json={"annotation_id": priv_ann["id"]})
    assert reb3.status_code == 200
    unb = reb3.json()["annotations"][0]
    assert unb["rebind_status"] == "unbound"
    assert unb["line"] == 3
    assert unb["candidates"] == []

    # Kiểm tra trực tiếp AppPrefsStore cô lập project_id
    app_db_path = api.app.state.services.data_dir / "app.db"
    with closing(open_app_db(app_db_path, read_only=True)) as app_conn:
        prefs = AppPrefsStore(app_conn)
        assert prefs.list_annotations(str(uuid.uuid4())) == []
        assert line_content_digest("  return True  ") == line_content_digest("return True")
        # Đảm bảo không lỗi mypy/unused imports
        assert callable(rebind_annotations) and callable(manual_rebind_annotation)


def test_recall_scope_memory_empty_query_and_optional_graph_conn_fail_closed(api, tmp_path):
    """H07 UI Bug A.4 & Silent Failure 1: scope='memory' liệt kê khi ô tìm kiếm trống; graph.db hỏng phải fail-closed."""
    root = tmp_path / "proj_fail_closed"
    (root / "src").mkdir(parents=True)
    (root / "src" / "a.py").write_text("def fn():\n    return 1\n", encoding="utf-8")
    proj = api.open(root)
    pid = proj["project_id"]
    assert api.index(pid)["state"] == "done"

    nodes = api.get(f"/v1/projects/{pid}/search", params={"q": "fn"}).json()
    nid = nodes[0]["node"]["id"]
    assert api.post(
        f"/v1/projects/{pid}/memory",
        json={"kind": "decision", "text": "Always validate input", "node_ids": [nid]},
    ).status_code == 200
    assert api.post(
        f"/v1/projects/{pid}/memory/annotations",
        json={"rel_path": "src/a.py", "line": 1, "body": "Public note", "shared": True},
    ).status_code == 200

    # UI mở tab Trí nhớ (2 trục) với scope='memory', query rỗng & chưa kéo thanh trượt -> vẫn trả bản ghi
    listed = api.get(f"/v1/projects/{pid}/memory", params={"scope": "memory"})
    assert listed.status_code == 200, listed.text
    assert [m["text"] for m in listed.json()["memories"]] == ["Always validate input"]

    # Gọi trần không scope và không filter vẫn bị từ chối 400
    assert api.get(f"/v1/projects/{pid}/memory").status_code == 400

    # Làm hỏng graph.db hiện có -> _optional_graph_conn PHẢI fail-closed (không rơi về excludes=[])
    info = api.app.state.services.registry.get(pid)
    for suffix in ("", "-wal", "-shm"):
        p = info.graph_db.with_name(info.graph_db.name + suffix)
        if suffix == "":
            p.write_bytes(b"not a sqlite database")
        else:
            p.unlink(missing_ok=True)

    res_model = api.get(
        f"/v1/projects/{pid}/memory/annotations",
        headers={"X-NexGraph-Audience": "model"},
    )
    assert res_model.status_code >= 400

    res_rebind = api.post(f"/v1/projects/{pid}/memory/annotations/rebind", json={})
    assert res_rebind.status_code >= 400
