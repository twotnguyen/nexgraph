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
