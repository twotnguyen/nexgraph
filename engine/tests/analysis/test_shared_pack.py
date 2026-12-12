"""Shared Knowledge Pack: export/import bộ nhớ, nhãn cộng đồng và luật `.nexgraph/rules/`."""
from __future__ import annotations

import json
import shutil
from datetime import UTC, datetime, timedelta
from pathlib import Path

import yaml

from nexgraph_engine.analysis.arch.builder import synced_community_names
from nexgraph_engine.analysis.export.shared_pack import export_shared_pack, import_shared_pack
from nexgraph_engine.analysis.memory import recall, remember, update_memory
from nexgraph_engine.core.ids import file_node_id, membership_signature, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.interfaces.cli import thin_main
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import FileRec, Node

T1 = datetime(2026, 12, 1, 10, 0, tzinfo=UTC)
T2 = T1 + timedelta(hours=1)
T3 = T1 + timedelta(hours=2)
T4 = T1 + timedelta(hours=3)
FIRST_DOC = {"id": "no-first", "pattern": "first", "message": "Chặn thứ nhất"}
SECOND_DOC = {"id": "no-second", "pattern": "second"}


def _setup(tmp_path: Path, db_path: Path | None = None, *, label: bool = True):
    root = tmp_path / "repo"
    root.mkdir(parents=True, exist_ok=True)
    db = db_path or tmp_path / "graph.db"
    db.parent.mkdir(parents=True, exist_ok=True)
    conn = open_graph_db(db)
    store = GraphStore(conn)
    store.init_project("shared", False, project_id="00000000-0000-0000-0000-000000000010")
    run_id = store.begin_run(files_total=2)
    store.add_file(run_id, FileRec("app.py", "python", 40, 1, "a" * 64))
    store.add_file(run_id, FileRec("auth.py", "python", 40, 1, "b" * 64))
    n1 = node_id("app.py", "login", NodeKind.FUNCTION)
    n2 = node_id("auth.py", "logout", NodeKind.FUNCTION)
    store.add_nodes([
        Node(file_node_id("app.py"), NodeKind.FILE, "app.py", "app.py", file="app.py"),
        Node(file_node_id("auth.py"), NodeKind.FILE, "auth.py", "auth.py", file="auth.py"),
        Node(n1, NodeKind.FUNCTION, "login", "login", file="app.py", line_start=1, line_end=2),
        Node(n2, NodeKind.FUNCTION, "logout", "logout", file="auth.py", line_start=1, line_end=2),
    ])
    store.set_run_state(run_id, "hoan_tat", files_done=2, files_total=2)
    cid = store.add_community("Cụm", 0.9, ["app.py"])
    if label:
        conn.execute(
            "INSERT INTO nhan_cum (cum_id, ten, chu_ky_thanh_vien, nguon, tao_luc) VALUES (?, ?, ?, 'nguoi_dung', ?)",
            (str(cid), "Auth Core", membership_signature(["app.py"]), int(T1.timestamp())),
        )
    store.commit()
    return store, conn, root, cid, n1, n2


def _seed_memories(conn, root: Path, n1: str, n2: str) -> dict:
    m1 = remember(conn, "decision", "Dùng JWT cho phiên đăng nhập", [n1], "nguoi_dung",
                  now=T1, root=root, valid_from_commit="a" * 40)
    m2 = remember(conn, "lesson", "Token hết hạn phải thu hồi ngay", [n2], "tro_ly", now=T2, root=root)
    m3 = remember(conn, "decision", "Dùng cookie HttpOnly thay JWT", [n1], "nguoi_dung",
                  now=T3, root=root, supersedes_id=m1["id"])
    m4 = remember(conn, "incident", "Phiên đăng nhập bị lặp vòng", [n2], "mcp", now=T4, root=root)
    update_memory(conn, m4["id"], trang_thai="can_ra_lai", now=T4)
    conn.commit()
    return {"m1": m1["id"], "m2": m2["id"], "m3": m3["id"], "m4": m4["id"]}


def _seed_rules(root: Path) -> Path:
    rules = root / ".nexgraph" / "rules"
    rules.mkdir(parents=True, exist_ok=True)
    (rules / "b-second.yml").write_text("id: no-second\npattern: second\n", encoding="utf-8")
    (rules / "a-first.yaml").write_text(
        "id: no-first\npattern: first\nmessage: Chặn thứ nhất\n", encoding="utf-8")
    return rules


def _seeded(tmp_path: Path, db_path: Path | None = None):
    store, conn, root, cid, n1, n2 = _setup(tmp_path, db_path)
    ids = _seed_memories(conn, root, n1, n2)
    _seed_rules(root)
    return store, conn, root, cid, n1, n2, ids


def test_export_writes_three_files(tmp_path):
    store, _conn, root, cid, _n1, _n2, ids = _seeded(tmp_path)
    stats = export_shared_pack(store, root)
    pack = root / ".nexgraph-shared"
    assert stats == {"memory": 4, "labels": 1, "rule_files": 2, "out_dir": str(pack)}

    lines = [json.loads(line) for line in (pack / "memory.jsonl").read_text(encoding="utf-8").splitlines()]
    assert [line["id"] for line in lines] == [ids["m1"], ids["m2"], ids["m3"], ids["m4"]]
    by_id = {line["id"]: line for line in lines}
    assert by_id[ids["m1"]]["trang_thai"] == "het_hieu_luc"
    assert by_id[ids["m1"]]["superseded_by"] == ids["m3"]
    assert by_id[ids["m1"]]["valid_from_commit"] == "a" * 40
    assert by_id[ids["m1"]]["invalid_at"] == int(T3.timestamp())
    assert by_id[ids["m4"]]["trang_thai"] == "can_ra_lai" and by_id[ids["m4"]]["needs_review"]

    assert json.loads((pack / "labels.json").read_text(encoding="utf-8")) == {str(cid): "Auth Core"}
    docs = list(yaml.safe_load_all((pack / "arch-rules.yaml").read_text(encoding="utf-8")))
    assert docs == [FIRST_DOC, SECOND_DOC]  # sort theo tên tệp, không theo thứ tự tạo


def test_import_roundtrip_dedupes_and_skips_garbage(tmp_path):
    _store, _conn, root, _cid, _n1, _n2, _ids = _seeded(tmp_path)
    export_shared_pack(_store, root)
    pack = root / ".nexgraph-shared"
    with (pack / "memory.jsonl").open("a", encoding="utf-8") as fh:
        fh.write("{not json\n")
    labels = json.loads((pack / "labels.json").read_text(encoding="utf-8"))
    labels.update({"../evil": "Xâm nhập", "999": "Không tồn tại"})
    (pack / "labels.json").write_text(json.dumps(labels, ensure_ascii=False), encoding="utf-8")

    rules = root / ".nexgraph" / "rules"
    shutil.rmtree(rules)
    rules.mkdir(parents=True)
    (rules / "keep.yml").write_text("id: keep\npattern: keep\n", encoding="utf-8")

    store2, conn2, _root, cid2, n1, n2 = _setup(tmp_path, tmp_path / "second.db", label=False)
    assert synced_community_names(conn2)[cid2] == "Cụm"

    stats = import_shared_pack(store2, root)
    assert stats["memory_added"] == 4 and stats["memory_skipped"] == 1
    assert stats["labels_applied"] == 1 and stats["labels_skipped"] == 2
    assert stats["rule_files"] == 2 and stats["skipped"] == 3

    by_node = {m["text"]: m for m in recall(conn2, node_id=n1, include_history=True)["memories"]}
    assert by_node["Dùng JWT cho phiên đăng nhập"]["trang_thai"] == "het_hieu_luc"
    assert by_node["Dùng JWT cho phiên đăng nhập"]["superseded_by"] == by_node["Dùng cookie HttpOnly thay JWT"]["id"]
    assert by_node["Dùng JWT cho phiên đăng nhập"]["valid_from_commit"] == "a" * 40
    by_node2 = {m["text"]: m for m in recall(conn2, node_id=n2, include_history=True)["memories"]}
    assert by_node2["Phiên đăng nhập bị lặp vòng"]["trang_thai"] == "can_ra_lai"
    assert synced_community_names(conn2)[cid2] == "Auth Core"
    assert yaml.safe_load((rules / "rule-001.yaml").read_text(encoding="utf-8")) == FIRST_DOC
    assert yaml.safe_load((rules / "rule-002.yaml").read_text(encoding="utf-8")) == SECOND_DOC
    assert (rules / "keep.yml").exists()
    assert not (tmp_path / "evil").exists()
    assert list(root.rglob("evil*")) == []

    again = import_shared_pack(store2, root)
    assert again["memory_added"] == 0
    assert again["memory_skipped"] == 5  # 4 bản trùng + 1 dòng hỏng còn trong tệp


def test_export_import_empty_project(tmp_path):
    store, _conn, root, _cid, _n1, _n2 = _setup(tmp_path, label=False)
    stats = export_shared_pack(store, root)
    pack = root / ".nexgraph-shared"
    assert stats["memory"] == 0 and stats["labels"] == 0 and stats["rule_files"] == 0
    assert (pack / "arch-rules.yaml").read_text(encoding="utf-8") == "# no arch rules\n"
    stats2 = import_shared_pack(store, root)
    assert stats2 == {"memory_added": 0, "memory_skipped": 0, "labels_applied": 0,
                      "labels_skipped": 0, "rule_files": 0, "skipped": 0}


def test_thin_cli_shared_pack(tmp_path, capsys):
    _store, conn, root, _cid, _n1, _n2, _ids = _seeded(tmp_path, tmp_path / "repo" / ".nexgraph" / "graph.db")
    conn.close()
    assert thin_main(["shared-pack", "export", "--root", str(root)]) == 0
    payload = json.loads(capsys.readouterr().out.strip())
    assert payload["memory"] == 4 and payload["labels"] == 1 and payload["rule_files"] == 2

    assert thin_main(["shared-pack", "import", "--root", str(root)]) == 0
    payload = json.loads(capsys.readouterr().out.strip())
    assert payload["memory_added"] == 0  # chống trùng ngay trên CSDL gốc

    empty = tmp_path / "empty"
    empty.mkdir()
    assert thin_main(["shared-pack", "export", "--root", str(empty)]) == 3
