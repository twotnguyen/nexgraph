"""Schema v11: nâng cấp từ v10 và quy tắc "chỉ mục dựng bằng bộ phân tích cũ" qua lập chỉ mục tăng dần."""
from __future__ import annotations

from nexgraph_engine.analysis.db.service import get_db_schema
from nexgraph_engine.core.schema.db import GRAPH_SCHEMA_VERSION, open_graph_db
from nexgraph_engine.indexing.db import DB_ANALYZER_REVISION
from nexgraph_engine.pipeline.legacy_refresh import refresh_project
from nexgraph_engine.storage.store.graph_store import GraphStore


def test_v10_database_upgrades_with_null_analyzer_revision(tmp_path):
    path = tmp_path / "graph.db"
    conn = open_graph_db(path)
    GraphStore(conn).init_project("demo", False)
    conn.execute("DROP TABLE db_enum")
    for column in ("mo_ta", "ten_enum", "nguon_mac_dinh"):
        conn.execute(f"ALTER TABLE db_cot DROP COLUMN {column}")
    conn.execute("ALTER TABLE du_an DROP COLUMN phien_ban_phan_tich_db")
    conn.execute("UPDATE du_an SET phien_ban_schema = 10")
    conn.execute("PRAGMA user_version = 10")
    conn.commit()
    conn.close()

    upgraded = open_graph_db(path)
    try:
        assert upgraded.execute("PRAGMA user_version").fetchone()[0] == GRAPH_SCHEMA_VERSION == 12
        row = upgraded.execute("SELECT ten, phien_ban_schema, phien_ban_phan_tich_db FROM du_an").fetchone()
        assert tuple(row) == ("demo", GRAPH_SCHEMA_VERSION, None)
        columns = {r[1] for r in upgraded.execute("PRAGMA table_info(db_cot)")}
        assert {"mo_ta", "ten_enum", "nguon_mac_dinh"} <= columns
        assert upgraded.execute("SELECT count(*) FROM db_enum").fetchone()[0] == 0
        assert upgraded.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    finally:
        upgraded.close()


def test_project_without_tables_is_never_outdated(tmp_path, index_project):
    root = tmp_path / "plain"
    root.mkdir()
    (root / "a.py").write_text("x = 1\n", encoding="utf-8")
    store, _, _ = index_project(root)
    store.conn.execute("UPDATE du_an SET phien_ban_phan_tich_db = NULL")
    store.conn.commit()
    assert get_db_schema(store, root)["analyzer"]["outdated"] is False


def test_only_rebuilding_the_schema_clears_outdated(tmp_path, index_project):
    root = tmp_path / "app"
    (root / "db").mkdir(parents=True)
    ddl = root / "db" / "001.sql"
    ddl.write_text("CREATE TABLE person (id int PRIMARY KEY);\n", encoding="utf-8")
    note = root / "notes.md"
    note.write_text("# ghi chú\n", encoding="utf-8")
    store, _, _ = index_project(root)
    assert get_db_schema(store, root)["analyzer"] == {"built": DB_ANALYZER_REVISION, "current": DB_ANALYZER_REVISION, "outdated": False}

    store.conn.execute("UPDATE du_an SET phien_ban_phan_tich_db = NULL")
    store.conn.commit()
    note.write_text("# ghi chú\n\nthêm một dòng\n", encoding="utf-8")
    refresh_project(store, root)
    assert get_db_schema(store, root)["analyzer"]["outdated"] is True

    ddl.write_text("CREATE TABLE person (id int PRIMARY KEY, email text);\n", encoding="utf-8")
    refresh_project(store, root)
    assert get_db_schema(store, root)["analyzer"]["outdated"] is False
