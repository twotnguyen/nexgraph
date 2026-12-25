import re
import sqlite3
from pathlib import Path

import pytest

from nexgraph_engine.core.schema.db import (
    GRAPH_SCHEMA_VERSION,
    SchemaOutdatedError,
    SchemaVersionError,
    UnsupportedSqliteError,
    load_sql,
    open_app_db,
    open_graph_db,
)
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin

REPO_ROOT = Path(__file__).resolve().parents[3]


def _check_values(sql: str, column: str) -> set[str]:
    m = re.search(rf"{column}\s+TEXT\s+NOT NULL\s+CHECK\s*\(\s*{column}\s+IN\s*\((.*?)\)\s*\)", sql, re.S)
    assert m, f"không thấy CHECK của {column}"
    return set(re.findall(r"'([^']+)'", m.group(1)))


@pytest.mark.parametrize("enum_cls,column", [
    (NodeKind, "loai_nut"), (EdgeType, "loai_canh"), (Confidence, "muc_tin_cay"), (Origin, "nguon_goc"),
])
def test_enums_match_sql(enum_cls, column):
    assert {e.value for e in enum_cls} == _check_values(load_sql("graph"), column)


@pytest.mark.parametrize("name", ["graph", "app", "global"])
def test_schema_files_match_design(name):
    design = REPO_ROOT / "design" / "database" / f"{name}.sql"
    if not design.exists():
        pytest.skip("không chạy trong repo đầy đủ")
    assert design.read_text(encoding="utf-8") == load_sql(name)


def test_open_is_idempotent(tmp_path):
    p = tmp_path / "graph.db"
    open_graph_db(p).close()
    conn = open_graph_db(p)
    assert conn.execute("PRAGMA user_version").fetchone()[0] == GRAPH_SCHEMA_VERSION
    assert conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    assert conn.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
    conn.close()


def test_future_version_rejected(tmp_path):
    p = tmp_path / "graph.db"
    conn = open_graph_db(p)
    conn.execute(f"PRAGMA user_version = {GRAPH_SCHEMA_VERSION + 1}")
    conn.close()
    with pytest.raises(SchemaVersionError):
        open_graph_db(p)


def test_read_only_cannot_write(tmp_path):
    p = tmp_path / "graph.db"
    open_graph_db(p).close()
    ro = open_graph_db(p, read_only=True)
    assert ro.execute("SELECT count(*) FROM nut").fetchone()[0] == 0
    with pytest.raises(sqlite3.OperationalError):
        ro.execute("INSERT INTO du_an (ma_du_an, ten, co_git, phien_ban_schema, tao_luc) VALUES ('x', 'x', 0, 1, 0)")
    ro.close()


def test_unicode_path(tmp_path):
    p = tmp_path / "Đồ án" / "dữ liệu" / "graph.db"
    conn = open_graph_db(p)
    assert p.exists()
    conn.close()
    open_graph_db(p, read_only=True).close()


def test_app_db_opens(tmp_path):
    conn = open_app_db(tmp_path / "app.db")
    assert conn.execute("SELECT count(*) FROM du_an_da_mo").fetchone()[0] == 0
    assert conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    conn.close()


def test_old_sqlite_rejected(tmp_path, monkeypatch):
    monkeypatch.setattr(sqlite3, "sqlite_version_info", (3, 40, 0))
    with pytest.raises(UnsupportedSqliteError):
        open_graph_db(tmp_path / "graph.db")


V1_SQL = Path(__file__).parents[1] / "fixtures" / "graph_v1.sql"


def _make_v1(path: Path) -> None:
    conn = sqlite3.connect(path)
    conn.executescript(V1_SQL.read_text(encoding="utf-8"))
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute(
        "INSERT INTO du_an (ma_du_an, ten, co_git, phien_ban_schema, tao_luc) VALUES (?, 'p', 0, 1, 0)",
        ("0" * 36,),
    )
    conn.execute("INSERT INTO lan_lap_chi_muc (ma_du_an, loai, trang_thai, bat_dau_luc) VALUES (?, 'day_du', 'cho', 0)", ("0" * 36,))
    conn.execute(
        "INSERT INTO tep (ma_lan, duong_dan_tuong_doi, ngon_ngu, ma_bam, kich_thuoc, mtime)"
        " VALUES (1, 'a.dart', 'dart', ?, 3, 0)",
        ("a" * 64,),
    )
    for i, name in enumerate(("a.dart#file", "a.dart::f#function")):
        conn.execute(
            "INSERT INTO nut (id_nut, loai_nut, nhan, ten_day_du, ma_tep, dong_bat_dau, dong_ket_thuc, nguon_goc)"
            " VALUES (?, ?, 'x', ?, 1, 1, 2, 'ast')",
            (name, "file" if i == 0 else "function", name),
        )
    conn.execute(
        "INSERT INTO canh (loai_canh, ma_nut_nguon, ma_nut_dich, muc_tin_cay, diem_tin_cay, nguon_goc)"
        " VALUES ('DEFINES', 1, 2, 'EXTRACTED', 1.0, 'ast')"
    )
    conn.commit()
    conn.close()


def test_v1_database_is_upgraded(tmp_path):
    p = tmp_path / "graph.db"
    _make_v1(p)
    conn = open_graph_db(p)
    assert conn.execute("PRAGMA user_version").fetchone()[0] == GRAPH_SCHEMA_VERSION
    assert conn.execute("SELECT count(*) FROM kieu_bien").fetchone()[0] == 0
    assert conn.execute("SELECT count(*) FROM moc_tep").fetchone()[0] == 0
    cols = {r["name"] for r in conn.execute("PRAGMA table_info(lan_lap_chi_muc)")}
    assert {"thu_muc_con", "mau_bo_qua", "gom_tai_lieu", "gom_media"} <= cols
    assert conn.execute("SELECT gom_tai_lieu, gom_media FROM lan_lap_chi_muc").fetchone()[:] == (0, 0)
    assert conn.execute("SELECT count(*) FROM nut").fetchone()[0] == 2
    assert conn.execute("SELECT count(*) FROM canh").fetchone()[0] == 1
    assert conn.execute("SELECT phien_ban_schema FROM du_an").fetchone()[0] == GRAPH_SCHEMA_VERSION
    assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
    conn.close()
    open_graph_db(p).close()  # lần hai không làm gì


def test_read_only_v1_is_rejected(tmp_path):
    p = tmp_path / "graph.db"
    _make_v1(p)
    with pytest.raises(SchemaOutdatedError):
        open_graph_db(p, read_only=True)


def test_new_database_is_current(tmp_path):
    conn = open_graph_db(tmp_path / "graph.db")
    assert conn.execute("PRAGMA user_version").fetchone()[0] == GRAPH_SCHEMA_VERSION
    tables = {r["name"] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert {"kieu_bien", "moc_tep", "luong", "buoc_luong"} <= tables

def _node(conn):
    conn.execute(
        "INSERT INTO du_an (ma_du_an, ten, co_git, phien_ban_schema, tao_luc) VALUES (?, 'p', 0, 2, 0)", ("0" * 36,)
    )
    conn.execute(
        "INSERT INTO nut (id_nut, loai_nut, nhan, ten_day_du, nguon_goc) VALUES ('.#repository', 'repository', 'r', 'r', 'ast')"
    )
    return conn.execute("SELECT ma_nut FROM nut").fetchone()[0]


def test_binding_cascade_with_node(tmp_path):
    conn = open_graph_db(tmp_path / "graph.db")
    n = _node(conn)
    conn.execute("INSERT INTO kieu_bien (ma_nut, ten, kieu) VALUES (?, '_auth', 'AuthService')", (n,))
    with pytest.raises(sqlite3.IntegrityError):
        conn.execute("INSERT INTO kieu_bien (ma_nut, ten, kieu) VALUES (?, '_auth', 'Other')", (n,))
    conn.execute("DELETE FROM nut")
    assert conn.execute("SELECT count(*) FROM kieu_bien").fetchone()[0] == 0


def test_baseline_rejects_bad_hash_and_backslash(tmp_path):
    conn = open_graph_db(tmp_path / "graph.db")
    conn.execute("INSERT INTO moc_tep VALUES ('lib/a.dart', ?)", ("a" * 64,))
    for path, h in (("lib/b.dart", "A" * 64), ("lib/b.dart", "a" * 63), ("lib\\b.dart", "a" * 64), ("/abs.dart", "a" * 64)):
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute("INSERT INTO moc_tep VALUES (?, ?)", (path, h))


def test_migrated_matches_fresh_schema(tmp_path):
    old = tmp_path / "old.db"
    _make_v1(old)
    a = open_graph_db(old)
    b = open_graph_db(tmp_path / "new.db")

    def shape(c):
        out = {}
        for t in ("kieu_bien", "moc_tep", "lan_lap_chi_muc", "luong", "buoc_luong"):
            out[t] = [tuple(r)[1:] for r in c.execute(f"PRAGMA table_info({t})")]
        return out

    assert shape(a) == shape(b)


def test_schema_sql_packaged():
    assert "kieu_bien" in load_sql("graph")
    from importlib import resources

    assert resources.files("nexgraph_engine.core.schema").joinpath("migrate_1_to_2.sql").is_file()
    assert resources.files("nexgraph_engine.core.schema").joinpath("migrate_4_to_5.sql").is_file()
    assert resources.files("nexgraph_engine.core.schema").joinpath("migrate_11_to_12.sql").is_file()
    assert resources.files("nexgraph_engine.core.schema").joinpath("migrate_12_to_13.sql").is_file()
    assert resources.files("nexgraph_engine.core.schema").joinpath("migrate_13_to_14.sql").is_file()
    assert resources.files("nexgraph_engine.core.schema").joinpath("migrate_app_7_to_8.sql").is_file()
    assert resources.files("nexgraph_engine.core.schema").joinpath("migrate_app_8_to_9.sql").is_file()


def test_v5_has_flow_tables_and_upgrades_v4(tmp_path):
    conn = open_graph_db(tmp_path / "g.db")
    cols = {r[1] for r in conn.execute("PRAGMA table_info(buoc_luong)")}
    assert cols == {"ma_luong", "thu_tu", "ma_nut", "do_sau", "ma_nut_goi", "dong_bang_chung"}
    assert conn.execute("PRAGMA user_version").fetchone()[0] == GRAPH_SCHEMA_VERSION
    with pytest.raises(sqlite3.IntegrityError):
        conn.execute("INSERT INTO luong (ma_nut_vao, ten, loai_vao, so_buoc, so_tep, do_sau, diem) VALUES (1,'x','khac',2,1,1,0.5)")

    # Kiểm tra nâng cấp từ v4 có sẵn dữ liệu nút
    v4_path = tmp_path / "v4.db"
    c4 = sqlite3.connect(v4_path)
    c4.executescript(_sql_v6())
    c4.execute("DROP TABLE buoc_luong")
    c4.execute("DROP TABLE luong")
    c4.execute("UPDATE du_an SET phien_ban_schema = 4")
    c4.execute("PRAGMA user_version = 4")
    c4.execute("INSERT INTO nut (id_nut, loai_nut, nhan, ten_day_du, nguon_goc) VALUES ('.#repository', 'repository', 'r', 'r', 'ast')")
    c4.commit()
    c4.close()

    c5 = open_graph_db(v4_path)
    assert c5.execute("PRAGMA user_version").fetchone()[0] == GRAPH_SCHEMA_VERSION
    assert c5.execute("SELECT nhan FROM nut WHERE id_nut = '.#repository'").fetchone()[0] == "r"
    c5_tables = {r["name"] for r in c5.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert {"luong", "buoc_luong"} <= c5_tables
    c5.close()


def _schema_rows(conn):
    return sorted(tuple(r) for r in conn.execute("select type, name, tbl_name, sql from sqlite_master"))


@pytest.mark.parametrize("name, opener", [("graph", "open_graph_db"), ("app", "open_app_db")])
def test_new_db_schema_matches_plain_script(tmp_path, name, opener):
    import sqlite3
    from nexgraph_engine.core.schema import db
    ref = sqlite3.connect(tmp_path / "ref.db")
    ref.executescript(db.load_sql(name))
    conn = getattr(db, opener)(tmp_path / "new.db")
    assert _schema_rows(conn) == _schema_rows(ref)
    assert conn.execute("PRAGMA user_version").fetchone()[0] == ref.execute("PRAGMA user_version").fetchone()[0]


def test_failed_schema_rolls_back_and_releases_lock(tmp_path, monkeypatch):
    import sqlite3
    from nexgraph_engine.core.schema import db
    good = db.load_sql
    monkeypatch.setattr(db, "load_sql", lambda name: good(name) + "\nCREATE TABLE nut (x);\n")
    with pytest.raises(sqlite3.OperationalError):
        db.open_graph_db(tmp_path / "g.db")
    monkeypatch.setattr(db, "load_sql", good)
    conn = db.open_graph_db(tmp_path / "g.db")  # không bị "database is locked", schema không dở dang
    assert conn.execute("PRAGMA user_version").fetchone()[0] == db.GRAPH_SCHEMA_VERSION


def test_concurrent_first_open_creates_schema_once(tmp_path):
    from concurrent.futures import ThreadPoolExecutor
    from nexgraph_engine.core.schema.db import APP_SCHEMA_VERSION, open_app_db
    path = tmp_path / "app.db"
    with ThreadPoolExecutor(8) as pool:
        versions = list(pool.map(lambda _: open_app_db(path).execute("PRAGMA user_version").fetchone()[0], range(8)))
    assert versions == [APP_SCHEMA_VERSION] * 8


def test_first_open_retries_journal_mode_when_sqlite_reports_busy(tmp_path, monkeypatch):
    """FLAKY-SCHEMA (CI Windows, PR #53): `PRAGMA journal_mode = WAL` cần khoá độc quyền và SQLite trả
    SQLITE_BUSY ngay khi kết nối khác (app + MCP mở lần đầu cùng lúc) đang giữ khoá — phải thử lại."""
    from nexgraph_engine.core.schema import db as schema_db

    real_connect = schema_db.sqlite3.connect
    busy = {"left": 2}

    class BusyOnce:
        def __init__(self, conn):
            self._conn = conn

        def execute(self, sql, *args):
            if sql.replace(" ", "").upper() == "PRAGMAJOURNAL_MODE=WAL" and busy["left"]:
                busy["left"] -= 1
                raise sqlite3.OperationalError("database is locked")
            return self._conn.execute(sql, *args)

        def __getattr__(self, name):
            return getattr(self._conn, name)

    monkeypatch.setattr(schema_db.sqlite3, "connect", lambda *a, **k: BusyOnce(real_connect(*a, **k)))
    conn = open_app_db(tmp_path / "app.db")

    assert busy["left"] == 0  # đã thử lại thay vì ném lỗi ở lần đầu
    assert conn.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
    conn.close()


def test_open_does_not_retry_other_database_errors(tmp_path, monkeypatch):
    """Chỉ thử lại khi bận; lỗi CSDL khác phải nổi lên ngay, không nuốt."""
    from nexgraph_engine.core.schema import db as schema_db

    real_connect = schema_db.sqlite3.connect
    calls = {"n": 0}

    class Broken:
        def __init__(self, conn):
            self._conn = conn

        def execute(self, sql, *args):
            if sql.replace(" ", "").upper() == "PRAGMAJOURNAL_MODE=WAL":
                calls["n"] += 1
                raise sqlite3.OperationalError("no such table: nut")
            return self._conn.execute(sql, *args)

        def __getattr__(self, name):
            return getattr(self._conn, name)

    monkeypatch.setattr(schema_db.sqlite3, "connect", lambda *a, **k: Broken(real_connect(*a, **k)))
    with pytest.raises(sqlite3.OperationalError, match="no such table"):
        open_app_db(tmp_path / "app.db")
    assert calls["n"] == 1


def _sql_v6() -> str:
    """graph.sql cắt trước mốc v7, để dựng CSDL đời cũ cho test nâng cấp."""
    sql = load_sql("graph")
    return sql[:sql.index("-- v7")].replace("PRAGMA user_version = 14;", "PRAGMA user_version = 6;")


NEW_KINDS = ", 'type', 'variable', 'table', 'resource', 'config_key'"


def _seed_file(c) -> None:
    c.execute("INSERT INTO du_an (ma_du_an, ten, co_git, phien_ban_schema, tao_luc) VALUES (?, 'p', 0, 5, 0)", ("0" * 36,))
    c.execute("INSERT INTO lan_lap_chi_muc (ma_du_an, loai, trang_thai, bat_dau_luc) VALUES (?, 'day_du', 'cho', 0)", ("0" * 36,))
    c.execute("INSERT INTO tep (ma_lan, duong_dan_tuong_doi, ngon_ngu, ma_bam, kich_thuoc, mtime)"
              " VALUES (1, 'a.rs', 'rust', ?, 3, 0)", ("a" * 64,))


def _add_node(c, nid: str, kind: str) -> None:
    c.execute("INSERT INTO nut (id_nut, loai_nut, nhan, ten_day_du, ma_tep, dong_bat_dau, dong_ket_thuc, nguon_goc)"
              " VALUES (?, ?, 'x', 'x', 1, 1, 2, 'ast')", (nid, kind))


def test_v6_node_kinds_and_upgrades_v5(tmp_path):
    # W2: loại nút cho ngôn ngữ mới; nâng v5 → v6 nới CHECK mà giữ dữ liệu và khoá ngoại.
    fresh = open_graph_db(tmp_path / "g.db")
    assert fresh.execute("PRAGMA user_version").fetchone()[0] == GRAPH_SCHEMA_VERSION
    _seed_file(fresh)
    _add_node(fresh, "a.rs::A#variable", "variable")

    v5_path = tmp_path / "v5.db"
    c5 = sqlite3.connect(v5_path)
    sql = _sql_v6()
    assert NEW_KINDS in sql
    c5.executescript(sql.replace(NEW_KINDS, "").replace("PRAGMA user_version = 6;", "PRAGMA user_version = 5;"))
    _seed_file(c5)
    _add_node(c5, "a.rs::f#function", "function")
    with pytest.raises(sqlite3.IntegrityError):
        _add_node(c5, "a.rs::t#table", "table")
    c5.commit()
    c5.close()

    c6 = open_graph_db(v5_path)
    assert c6.execute("PRAGMA user_version").fetchone()[0] == GRAPH_SCHEMA_VERSION
    assert c6.execute("SELECT phien_ban_schema FROM du_an").fetchone()[0] == GRAPH_SCHEMA_VERSION
    _add_node(c6, "a.rs::t#table", "table")
    assert c6.execute("SELECT count(*) FROM nut").fetchone()[0] == 2
    assert c6.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    assert c6.execute("PRAGMA foreign_key_check").fetchall() == []
    def nut_sql(c):
        return c.execute("SELECT sql FROM sqlite_master WHERE name = 'nut'").fetchone()[0]
    assert nut_sql(c6) == nut_sql(fresh)


def test_v5_run_table_gets_config_column(tmp_path):
    path = tmp_path / "v5.db"
    c5 = sqlite3.connect(path)
    sql = _sql_v6().replace(NEW_KINDS, "").replace("PRAGMA user_version = 6;", "PRAGMA user_version = 5;")
    line = next(l for l in sql.splitlines() if l.strip().startswith("gom_cau_hinh"))
    img = next(l for l in sql.splitlines() if l.strip().startswith("gom_anh"))
    c5.executescript(sql.replace(line + "\n", "").replace(img + "\n", ""))  # v5 chưa có cột cấu hình lẫn cột ảnh
    c5.close()
    cols = [r[1] for r in open_graph_db(path).execute("PRAGMA table_info(lan_lap_chi_muc)")]
    assert "gom_cau_hinh" in cols and cols[-1] == "gom_anh"  # v8 thêm cột ảnh sau cột cấu hình


V7_TABLES = {"nhan_cum", "ky_uc", "bo_nho_dem_ngu_nghia"}


def test_v7_semantic_and_memory_tables(tmp_path):
    # W9/W10: nhãn cụm do AI đặt, ký ức (đánh giá câu trả lời + memory tay), cache ngữ nghĩa.
    c = open_graph_db(tmp_path / "g.db")
    assert c.execute("PRAGMA user_version").fetchone()[0] == GRAPH_SCHEMA_VERSION == 14
    tables = {r["name"] for r in c.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert tables >= V7_TABLES
    c.execute("INSERT INTO nhan_cum VALUES ('3', 'Thanh toán', ?, 'llm', 0)", ("a" * 64,))
    c.execute("INSERT INTO ky_uc (loai, noi_dung, node_ids_json, ket_qua, tao_luc, nguon)"
              " VALUES ('danh_gia', 'q/a', '[\"a.py::f#function\"]', 'huu_ich', 0, 'nguoi_dung')")
    c.execute("INSERT INTO ky_uc (loai, noi_dung, tao_luc, nguon) VALUES ('lesson', 'Đừng sửa cache', 0, 'mcp')")
    c.execute("INSERT INTO bo_nho_dem_ngu_nghia VALUES (?, '{}', 0)", ("b" * 64,))
    for bad in (
        "INSERT INTO nhan_cum VALUES ('4', '  ', '" + "a" * 64 + "', 'llm', 0)",
        "INSERT INTO ky_uc (loai, noi_dung, tao_luc, nguon) VALUES ('danh_gia', 'x', 0, 'nguoi_dung')",  # thiếu ket_qua
        "INSERT INTO ky_uc (loai, noi_dung, ket_qua, tao_luc, nguon) VALUES ('lesson', 'x', 'huu_ich', 0, 'mcp')",
        "INSERT INTO ky_uc (loai, noi_dung, node_ids_json, tao_luc, nguon) VALUES ('lesson', 'x', '{', 0, 'mcp')",
        "INSERT INTO bo_nho_dem_ngu_nghia VALUES ('ngan', '{}', 0)",
    ):
        with pytest.raises(sqlite3.IntegrityError):
            c.execute(bad)


def test_v6_upgrades_to_v7_keeping_data(tmp_path):
    path = tmp_path / "v6.db"
    c6 = sqlite3.connect(path)
    sql = load_sql("graph")
    cut = sql.index("-- v7")
    c6.executescript(sql[:cut].replace("PRAGMA user_version = 14;", "PRAGMA user_version = 6;"))
    _seed_file(c6)
    _add_node(c6, "a.rs::f#function", "function")
    c6.commit()
    c6.close()
    c7 = open_graph_db(path)
    assert c7.execute("PRAGMA user_version").fetchone()[0] == GRAPH_SCHEMA_VERSION
    assert c7.execute("SELECT phien_ban_schema FROM du_an").fetchone()[0] == GRAPH_SCHEMA_VERSION
    assert c7.execute("SELECT count(*) FROM nut").fetchone()[0] == 1
    ref = open_graph_db(tmp_path / "fresh.db")

    def schema_shape(c):
        tables = sorted(r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"))
        return {t: [tuple(r)[1:] for r in c.execute(f"PRAGMA table_info({t})")] for t in tables}

    assert schema_shape(c7) == schema_shape(ref)
    assert c7.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    assert c7.execute("PRAGMA foreign_key_check").fetchall() == []


def test_v7_upgrades_to_v8_with_image_flag_column(tmp_path):
    """E10: v7 → v8 thêm cột `gom_anh` (cờ gồm ảnh) tại chỗ, giữ nguyên dữ liệu lần chạy cũ."""
    path = tmp_path / "v7.db"
    c7 = sqlite3.connect(path)
    sql = load_sql("graph")
    sql_v8 = sql[:sql.index("-- v9")]
    line = next(l for l in sql_v8.splitlines() if l.strip().startswith("gom_anh"))
    c7.executescript(sql_v8.replace(line + "\n", "").replace("PRAGMA user_version = 14;", "PRAGMA user_version = 7;"))
    _seed_file(c7)
    c7.commit()
    c7.close()

    c8 = open_graph_db(path)
    assert c8.execute("PRAGMA user_version").fetchone()[0] == GRAPH_SCHEMA_VERSION == 14
    assert c8.execute("SELECT phien_ban_schema FROM du_an").fetchone()[0] == GRAPH_SCHEMA_VERSION
    cols = {r[1] for r in c8.execute("PRAGMA table_info(lan_lap_chi_muc)")}
    assert "gom_anh" in cols
    assert c8.execute("SELECT gom_anh FROM lan_lap_chi_muc WHERE ma_lan = 1").fetchone()[0] == 0  # mặc định tắt
    with pytest.raises(sqlite3.IntegrityError):
        c8.execute("UPDATE lan_lap_chi_muc SET gom_anh = 2 WHERE ma_lan = 1")
    assert c8.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    assert c8.execute("PRAGMA foreign_key_check").fetchall() == []


V9_TABLES = {"db_bang", "db_cot", "db_khoa_ngoai", "db_chi_muc"}
V10_TABLES = {"sieu_canh", "sieu_canh_thanh_vien", "anh_chup_kien_truc"}


def test_v8_upgrades_to_v9_keeping_data(tmp_path):
    """PR-3: v8 → v9 → v10 tạo đủ bảng ERD + v10 và giữ nguyên dữ liệu cũ."""
    path = tmp_path / "v8.db"
    c8 = sqlite3.connect(path)
    sql = load_sql("graph")
    cut = sql.index("-- v9")
    c8.executescript(sql[:cut].replace("PRAGMA user_version = 14;", "PRAGMA user_version = 8;"))
    _seed_file(c8)
    _add_node(c8, "a.rs::f#function", "function")
    c8.commit()
    c8.close()

    c9 = open_graph_db(path)
    assert c9.execute("PRAGMA user_version").fetchone()[0] == GRAPH_SCHEMA_VERSION == 14
    assert c9.execute("SELECT phien_ban_schema FROM du_an").fetchone()[0] == GRAPH_SCHEMA_VERSION
    assert c9.execute("SELECT count(*) FROM nut").fetchone()[0] == 1
    tables = {r["name"] for r in c9.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert tables >= (V9_TABLES | V10_TABLES)
    ref = open_graph_db(tmp_path / "fresh_v10.db")

    def schema_shape(c):
        tbls = sorted(r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"))
        return {t: [tuple(r)[1:] for r in c.execute(f"PRAGMA table_info({t})")] for t in tbls}

    assert schema_shape(c9) == schema_shape(ref)
    assert c9.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    assert c9.execute("PRAGMA foreign_key_check").fetchall() == []

    # Kiểm ghi và xoá dây chuyền trên 4 bảng mới.
    c9.execute(
        "INSERT INTO db_bang (schema_ten, ten_bang, ten_day_du, loai, nguon, ma_tep, dong_bat_dau, dong_ket_thuc)"
        " VALUES ('public', 'orders', 'public.orders', 'table', 'sql', 1, 1, 10)"
    )
    c9.execute(
        "INSERT INTO db_cot (ma_bang, ten_cot, kieu_du_lieu, is_pk, is_nullable, thu_tu)"
        " VALUES (1, 'id', 'uuid', 1, 0, 0)"
    )
    c9.execute(
        "INSERT INTO db_chi_muc (ma_bang, ten_chi_muc, is_unique, cot_json)"
        " VALUES (1, 'idx_orders_id', 1, '[\"id\"]')"
    )
    assert c9.execute("SELECT count(*) FROM db_bang").fetchone()[0] == 1
    assert c9.execute("SELECT count(*) FROM db_cot").fetchone()[0] == 1
    assert c9.execute("SELECT count(*) FROM db_chi_muc").fetchone()[0] == 1
    c9.execute("DELETE FROM db_bang WHERE ma_bang = 1")
    assert c9.execute("SELECT count(*) FROM db_cot").fetchone()[0] == 0
    assert c9.execute("SELECT count(*) FROM db_chi_muc").fetchone()[0] == 0
    c9.close()
    ref.close()


def _make_real_v9(path: Path) -> None:
    """Dựng một CSDL v9 thật (từ v1 di trú tới v9? không — tạo trực tiếp lược đồ v9 thuần không có cột v10)
    kèm dữ liệu đầy đủ trên nut, canh, tham_chieu_chua_phan_giai, ky_uc, và 4 bảng ERD."""
    c = sqlite3.connect(path)
    c.executescript(V1_SQL.read_text(encoding="utf-8"))
    c.execute("PRAGMA foreign_keys = ON")
    from importlib import resources
    from nexgraph_engine.core.schema.db import _add_config_column, _add_image_column, _split_statements, _widen_node_kinds

    for v in range(1, 9):
        if v == 5:
            _widen_node_kinds(c)
            _add_config_column(c)
        if v == 7:
            _add_image_column(c)
        sql = resources.files("nexgraph_engine.core.schema").joinpath(f"migrate_{v}_to_{v + 1}.sql").read_text(encoding="utf-8")
        for stmt in _split_statements(sql):
            c.execute(stmt)
    assert c.execute("PRAGMA user_version").fetchone()[0] == 9
    c.execute("INSERT INTO du_an (ma_du_an, ten, co_git, phien_ban_schema, tao_luc) VALUES (?, 'demo', 1, 9, 100)", ("1" * 36,))
    c.execute("INSERT INTO lan_lap_chi_muc (ma_du_an, loai, trang_thai, bat_dau_luc, ket_thuc_luc, so_tep_xu_ly, so_tep_tong)"
              " VALUES (?, 'day_du', 'hoan_tat', 100, 101, 1, 1)", ("1" * 36,))
    c.execute("INSERT INTO tep (ma_lan, duong_dan_tuong_doi, ngon_ngu, ma_bam, kich_thuoc, mtime)"
              " VALUES (1, 'src/orders.ts', 'typescript', ?, 420, 100)", ("a" * 64,))
    c.execute("INSERT INTO nut (id_nut, loai_nut, nhan, ten_day_du, ma_tep, dong_bat_dau, dong_ket_thuc, nguon_goc)"
              " VALUES ('src/orders.ts#file', 'file', 'orders.ts', 'src/orders.ts', 1, NULL, NULL, 'ast')")
    c.execute("INSERT INTO nut (id_nut, loai_nut, nhan, ten_day_du, ma_tep, dong_bat_dau, dong_ket_thuc, nguon_goc)"
              " VALUES ('src/orders.ts::createOrder#function', 'function', 'createOrder', 'createOrder', 1, 10, 25, 'ast')")
    c.execute("INSERT INTO nut (id_nut, loai_nut, nhan, ten_day_du, ma_tep, dong_bat_dau, dong_ket_thuc, nguon_goc)"
              " VALUES ('src/orders.ts::saveOrder#function', 'function', 'saveOrder', 'saveOrder', 1, 30, 40, 'ast')")
    c.execute("INSERT INTO canh (ma_canh, ma_nut_nguon, ma_nut_dich, loai_canh, muc_tin_cay, diem_tin_cay, nguon_goc, dong_bang_chung, cot_bang_chung)"
              " VALUES (42, 2, 3, 'CALLS', 'EXTRACTED', 1.0, 'ast', 15, 4)")
    c.execute("INSERT INTO tham_chieu_chua_phan_giai (ma_tc, ma_nut_nguon, ten_tham_chieu, loai_tham_chieu, dong, cot, trang_thai)"
              " VALUES (7, 2, 'auditLog', 'CALLS', 18, 2, 'that_bai')")
    c.execute("INSERT INTO ky_uc (id, loai, noi_dung, node_ids_json, tao_luc, nguon)"
              " VALUES (5, 'decision', 'Giữ nguyên tổng đơn hàng', '[\"src/orders.ts::createOrder#function\"]', 100, 'nguoi_dung')")
    # Dữ liệu thật trên cả 4 bảng ERD v9
    c.execute("INSERT INTO db_bang (ma_bang, ma_nut, schema_ten, ten_bang, ten_day_du, loai, nguon, ma_tep, dong_bat_dau, dong_ket_thuc)"
              " VALUES (1, 2, 'public', 'customers', 'public.customers', 'table', 'sql', 1, 1, 5)")
    c.execute("INSERT INTO db_bang (ma_bang, ma_nut, schema_ten, ten_bang, ten_day_du, loai, nguon, ma_tep, dong_bat_dau, dong_ket_thuc)"
              " VALUES (2, 3, 'public', 'orders', 'public.orders', 'table', 'sql', 1, 6, 12)")
    c.execute("INSERT INTO db_cot (ma_cot, ma_bang, ten_cot, kieu_du_lieu, is_pk, is_nullable, thu_tu) VALUES (1, 1, 'id', 'uuid', 1, 0, 0)")
    c.execute("INSERT INTO db_cot (ma_cot, ma_bang, ten_cot, kieu_du_lieu, is_pk, is_fk, is_nullable, thu_tu) VALUES (2, 2, 'customer_id', 'uuid', 0, 1, 0, 0)")
    c.execute("INSERT INTO db_khoa_ngoai (ma_fk, ma_cot_nguon, ma_cot_dich, on_delete, on_update, ma_tep, dong) VALUES (1, 2, 1, 'CASCADE', 'NO ACTION', 1, 9)")
    c.execute("INSERT INTO db_chi_muc (ma_chi_muc, ma_bang, ten_chi_muc, is_unique, cot_json) VALUES (1, 2, 'idx_orders_cid', 0, '[\"customer_id\"]')")
    c.commit()
    c.close()


def test_v9_real_db_with_erd_upgrades_cleanly_to_v10(tmp_path):
    """W2.0: CSDL v9 thật có đủ nút, cạnh, tham chiếu, ký ức và 4 bảng ERD di trú nguyên vẹn lên v10."""
    from nexgraph_engine.storage.store.graph_store import GraphStore
    from nexgraph_engine.storage.store.models import Edge, Hyperedge

    path = tmp_path / "real_v9.db"
    _make_real_v9(path)

    c10 = open_graph_db(path)
    try:
        assert c10.execute("PRAGMA user_version").fetchone()[0] == GRAPH_SCHEMA_VERSION == 14
        assert c10.execute("PRAGMA foreign_keys").fetchone()[0] == 1
        assert c10.execute("SELECT phien_ban_schema FROM du_an").fetchone()[0] == GRAPH_SCHEMA_VERSION
        assert c10.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert c10.execute("PRAGMA foreign_key_check").fetchall() == []

        # Bảo toàn 100% dữ liệu v9 gồm ma_canh, ma_tc, ky_uc và cả 4 bảng ERD.
        assert [tuple(r) for r in c10.execute("SELECT ma_canh, loai_canh, dong_bang_chung FROM canh")] == [(42, "CALLS", 15)]
        assert [tuple(r) for r in c10.execute("SELECT ma_tc, ten_tham_chieu FROM tham_chieu_chua_phan_giai")] == [(7, "auditLog")]
        mem = c10.execute("SELECT id, noi_dung, trang_thai, valid_from_commit, superseded_by FROM ky_uc").fetchone()
        assert tuple(mem) == (5, "Giữ nguyên tổng đơn hàng", "hieu_luc", None, None)
        assert c10.execute("SELECT count(*) FROM db_bang").fetchone()[0] == 2
        assert c10.execute("SELECT count(*) FROM db_cot").fetchone()[0] == 2
        assert c10.execute("SELECT count(*) FROM db_khoa_ngoai").fetchone()[0] == 1
        assert c10.execute("SELECT count(*) FROM db_chi_muc").fetchone()[0] == 1

        # Trigger RB22 sau tái tạo bảng `canh` vẫn hoạt động.
        with pytest.raises(sqlite3.IntegrityError, match="RB22"):
            c10.execute(
                "INSERT INTO canh (ma_nut_nguon, ma_nut_dich, loai_canh, muc_tin_cay, diem_tin_cay, nguon_goc, dong_bang_chung)"
                " VALUES (2, 3, 'HTTP_CALLS', 'EXTRACTED', 0.9, 'ast', 99)"
            )
        # View v_canh_bang_chung hoạt động sau tái tạo bảng `canh`.
        ev = c10.execute("SELECT ma_canh, tep_bang_chung FROM v_canh_bang_chung").fetchall()
        assert [tuple(r) for r in ev] == [(42, "src/orders.ts")]

        # Kiểm API GraphStore v10: HTTP_CALLS + rationale + call_order + control_label, hyperedges & arch_snapshots.
        store = GraphStore(c10)
        assert store.add_edges([
            Edge(
                source="src/orders.ts::createOrder#function",
                target="src/orders.ts::saveOrder#function",
                type=EdgeType.HTTP_CALLS,
                confidence=Confidence.INFERRED,
                confidence_score=0.9,
                origin=Origin.AST,
                line=20,
                col=4,
                call_order=1,
                control_label="await",
                rationale="Gửi POST /orders",
            )
        ]) == 1
        hood = store.neighbors("src/orders.ts::createOrder#function", types={EdgeType.HTTP_CALLS}, direction="out")
        assert len(hood.edges) == 1
        e = hood.edges[0].edge
        assert (e.call_order, e.control_label, e.rationale) == (1, "await", "Gửi POST /orders")

        count = store.upsert_hyperedges([
            Hyperedge(
                id="he:order_flow",
                label="Luồng tạo đơn",
                relation="orchestrates",
                nodes=("src/orders.ts::createOrder#function", "src/orders.ts::saveOrder#function"),
                confidence=Confidence.INFERRED,
                confidence_score=0.8,
                origin=Origin.LLM,
                rationale="Nhóm xử lý đơn",
                file="src/orders.ts",
            )
        ])
        assert count == 1
        hes = store.list_hyperedges(node_ids=["src/orders.ts::createOrder#function"])
        assert len(hes) == 1 and hes[0].nodes == ("src/orders.ts::createOrder#function", "src/orders.ts::saveOrder#function")
        # Cập nhật thành viên không làm RB39 xoá nhầm hàng cha
        assert store.upsert_hyperedges([
            Hyperedge(
                id="he:order_flow",
                label="Luồng tạo đơn v2",
                relation="orchestrates",
                nodes=("src/orders.ts::saveOrder#function",),
                confidence=Confidence.INFERRED,
                confidence_score=0.85,
                origin=Origin.LLM,
                file="src/orders.ts",
            )
        ]) == 1
        assert store.list_hyperedges()[0].label == "Luồng tạo đơn v2"
        assert store.delete_llm_hyperedges_for_files(["src/orders.ts"]) == 1
        assert store.list_hyperedges() == []

        # Ảnh chụp kiến trúc giữ tối đa 20 bản gần nhất
        for i in range(25):
            store.save_arch_snapshot(f"{i:08x}" + "a" * 32, f'{{"step": {i}}}', created_at=1000 + i)
        snaps = store.list_arch_snapshots()
        assert len(snaps) == 20
        latest_sha = f"{24:08x}" + "a" * 32
        assert snaps[0].commit_sha == latest_sha
        assert store.get_arch_snapshot(latest_sha[:8]) is not None
        assert store.get_arch_snapshot(f"{0:08x}" + "a" * 32) is None
    finally:
        c10.close()


def test_app_v4_only_active_tables_and_upgrades_from_v2_and_v3(tmp_path):
    from nexgraph_engine.core.schema.db import APP_SCHEMA_VERSION

    c = open_app_db(tmp_path / "app.db")
    try:
        assert c.execute("PRAGMA user_version").fetchone()[0] == APP_SCHEMA_VERSION == 9
        tables = {r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        triggers = {r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type = 'trigger'")}
        assert tables == {
            "du_an_da_mo",
            "ai_theo_du_an",
            "chu_thich_db",
            "tuy_chon_the",
            "bao_cao_ghim",
            "tien_do_hoc",
            "lo_trinh_hoc",
            "so_dieu_tra",
            "ghi_chu_neo",
            "luat_kien_truc",
            "moc_vi_pham_kien_truc",
            "hunk_da_doc",
        }
        assert triggers == set()
        pid = "1" * 36
        c.execute("INSERT INTO du_an_da_mo VALUES (?, '/p', 'p', 'thu_muc_app', 0, 0)", (pid,))
        c.execute("INSERT INTO ai_theo_du_an (ma_du_an, bat, kieu_ket_noi, ten_model) VALUES (?, 1, 'direct', 'gpt')", (pid,))
        with pytest.raises(sqlite3.IntegrityError):
            c.execute("UPDATE ai_theo_du_an SET kieu_ket_noi = 'khac'")
        assert c.execute("SELECT bat FROM ai_theo_du_an").fetchone()[0] == 1
        c.execute("DELETE FROM du_an_da_mo")
        assert c.execute("SELECT count(*) FROM ai_theo_du_an").fetchone()[0] == 0  # xoá dự án thì xoá cấu hình AI
    finally:
        c.close()

    # Nâng cấp v2 → v3 → v4 → v5 → v6 (CSDL cũ có 6 bảng chết, chưa có ai_theo_du_an).
    v2_path = tmp_path / "v2.db"
    c2 = sqlite3.connect(v2_path)
    c2.executescript(
        """
        PRAGMA foreign_keys = ON;
        PRAGMA user_version = 2;
        CREATE TABLE du_an_da_mo (
            ma_du_an TEXT NOT NULL PRIMARY KEY CHECK (length(ma_du_an) = 36),
            duong_dan_tuyet_doi TEXT NOT NULL UNIQUE,
            ten TEXT NOT NULL,
            noi_luu TEXT NOT NULL,
            mo_lan_cuoi INTEGER NOT NULL,
            da_go INTEGER NOT NULL DEFAULT 0 CHECK (da_go IN (0, 1))
        );
        CREATE TABLE ket_noi_ai (ma_ket_noi INTEGER PRIMARY KEY, loai TEXT NOT NULL);
        CREATE TABLE dong_y_gui_du_lieu (
            ma_du_an TEXT NOT NULL REFERENCES du_an_da_mo (ma_du_an) ON DELETE CASCADE,
            ma_ket_noi INTEGER NOT NULL REFERENCES ket_noi_ai (ma_ket_noi) ON DELETE CASCADE,
            dong_y_luc INTEGER NOT NULL,
            PRIMARY KEY (ma_du_an, ma_ket_noi)
        );
        CREATE TABLE phien_chat (
            ma_phien INTEGER PRIMARY KEY,
            ma_du_an TEXT NOT NULL REFERENCES du_an_da_mo (ma_du_an) ON DELETE CASCADE,
            ma_ket_noi INTEGER REFERENCES ket_noi_ai (ma_ket_noi) ON DELETE SET NULL
        );
        CREATE TABLE tin_nhan (
            ma_tin INTEGER PRIMARY KEY,
            ma_phien INTEGER NOT NULL REFERENCES phien_chat (ma_phien) ON DELETE CASCADE,
            thu_tu INTEGER NOT NULL,
            vai_tro TEXT NOT NULL
        );
        CREATE TRIGGER trg_tin_nhan_lien_tuc BEFORE INSERT ON tin_nhan BEGIN SELECT 1; END;
        CREATE TABLE trich_dan (
            ma_trich_dan INTEGER PRIMARY KEY,
            ma_tin INTEGER NOT NULL REFERENCES tin_nhan (ma_tin) ON DELETE CASCADE
        );
        CREATE TABLE doan_ma_da_gui (
            ma_doan INTEGER PRIMARY KEY,
            ma_tin INTEGER NOT NULL REFERENCES tin_nhan (ma_tin) ON DELETE CASCADE
        );
        """
    )
    c2.execute("INSERT INTO du_an_da_mo VALUES (?, '/q', 'q', 'thu_muc_app', 10, 0)", (pid,))
    c2.execute("INSERT INTO ket_noi_ai VALUES (1, 'acp')")
    c2.execute("INSERT INTO dong_y_gui_du_lieu VALUES (?, 1, 10)", (pid,))
    c2.execute("INSERT INTO phien_chat VALUES (1, ?, 1)", (pid,))
    c2.execute("INSERT INTO tin_nhan VALUES (1, 1, 1, 'nguoi_dung')")
    c2.execute("INSERT INTO trich_dan VALUES (1, 1)")
    c2.execute("INSERT INTO doan_ma_da_gui VALUES (1, 1)")
    c2.commit()
    c2.close()

    c4 = open_app_db(v2_path)
    try:
        assert c4.execute("PRAGMA user_version").fetchone()[0] == 9
        assert {r[0] for r in c4.execute("SELECT name FROM sqlite_master WHERE type = 'table'")} == {
            "du_an_da_mo",
            "ai_theo_du_an",
            "chu_thich_db",
            "tuy_chon_the",
            "bao_cao_ghim",
            "tien_do_hoc",
            "lo_trinh_hoc",
            "so_dieu_tra",
            "ghi_chu_neo",
            "luat_kien_truc",
            "moc_vi_pham_kien_truc",
            "hunk_da_doc",
        }
        assert c4.execute("SELECT name FROM sqlite_master WHERE type = 'trigger'").fetchall() == []
        assert [tuple(r) for r in c4.execute("SELECT ma_du_an, duong_dan_tuyet_doi FROM du_an_da_mo")] == [(pid, "/q")]
        assert c4.execute("SELECT count(*) FROM ai_theo_du_an").fetchone()[0] == 0
        assert c4.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert c4.execute("PRAGMA foreign_key_check").fetchall() == []
    finally:
        c4.close()


def test_app_v5_upgrades_to_v6_idempotently_and_matches_fresh(tmp_path):
    from nexgraph_engine.core.schema.db import APP_SCHEMA_VERSION, _migrate_app_5_to_6

    v5_path = tmp_path / "app_v5.db"
    pid = "2" * 36
    c5 = sqlite3.connect(v5_path)
    c5.executescript(
        """
        PRAGMA foreign_keys = ON;
        PRAGMA user_version = 5;
        CREATE TABLE du_an_da_mo (
            ma_du_an            TEXT    NOT NULL PRIMARY KEY CHECK (length(ma_du_an) = 36),
            duong_dan_tuyet_doi TEXT    NOT NULL UNIQUE CHECK (length(duong_dan_tuyet_doi) <= 2048
                                    AND (duong_dan_tuyet_doi GLOB '/*'
                                         OR duong_dan_tuyet_doi GLOB '[A-Za-z]:[/\\]*'
                                         OR duong_dan_tuyet_doi GLOB '[\\][\\]*')),
            ten                 TEXT    NOT NULL CHECK (length(ten) BETWEEN 1 AND 255),
            noi_luu             TEXT    NOT NULL CHECK (noi_luu IN ('trong_du_an', 'thu_muc_app')),
            mo_lan_cuoi         INTEGER NOT NULL,
            da_go               INTEGER NOT NULL DEFAULT 0 CHECK (da_go IN (0, 1))
        );
        CREATE TABLE ai_theo_du_an (
            ma_du_an     TEXT    NOT NULL PRIMARY KEY REFERENCES du_an_da_mo (ma_du_an) ON DELETE CASCADE,
            bat          INTEGER NOT NULL DEFAULT 0 CHECK (bat IN (0, 1)),
            kieu_ket_noi TEXT    CHECK (kieu_ket_noi IS NULL OR kieu_ket_noi IN ('direct', 'app')),
            ten_model    TEXT    CHECK (ten_model IS NULL OR length(ten_model) <= 200)
        );
        CREATE TABLE chu_thich_db (
            ma_du_an     TEXT    NOT NULL CHECK (length(ma_du_an) = 36),
            loai         TEXT    NOT NULL CHECK (loai IN ('column_desc', 'table_desc', 'relation_label', 'dfd_label', 'dfd_actor')),
            khoa         TEXT    NOT NULL CHECK (length(trim(khoa)) BETWEEN 1 AND 512),
            gia_tri      TEXT    NOT NULL CHECK (length(trim(gia_tri)) BETWEEN 1 AND 2000),
            cap_nhat_luc INTEGER NOT NULL,
            PRIMARY KEY (ma_du_an, loai, khoa)
        );
        """
    )
    c5.execute("INSERT INTO du_an_da_mo VALUES (?, '/repo/v5', 'v5', 'trong_du_an', 100, 0)", (pid,))
    c5.execute("INSERT INTO chu_thich_db VALUES (?, 'table_desc', 'public.users', 'Người dùng', 100)", (pid,))
    c5.commit()
    c5.close()

    c6 = open_app_db(v5_path)
    fresh = open_app_db(tmp_path / "fresh_v6.db")
    try:
        assert c6.execute("PRAGMA user_version").fetchone()[0] == APP_SCHEMA_VERSION == 9
        assert c6.execute("PRAGMA trusted_schema").fetchone()[0] == 0
        assert c6.execute("PRAGMA foreign_keys").fetchone()[0] == 1
        assert [tuple(r) for r in c6.execute("SELECT ma_du_an, gia_tri FROM chu_thich_db")] == [(pid, "Người dùng")]

        def schema_shape(c):
            tables = sorted(
                r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
            )
            indexes = sorted(
                r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")
            )
            return {t: [tuple(r)[1:] for r in c.execute(f"PRAGMA table_info({t})")] for t in tables}, indexes

        assert schema_shape(c6) == schema_shape(fresh)
        # Luỹ đẳng khi gọi lại
        _migrate_app_5_to_6(c6)
        c6_reopened = open_app_db(v5_path)
        try:
            assert c6_reopened.execute("PRAGMA user_version").fetchone()[0] == 9
        finally:
            c6_reopened.close()
    finally:
        c6.close()
        fresh.close()


def test_global_db_created_at_v1_and_matches_script(tmp_path):
    from nexgraph_engine.core.schema.db import GLOBAL_SCHEMA_VERSION, open_global_db
    conn = open_global_db(tmp_path / "global.db")
    assert conn.execute("PRAGMA user_version").fetchone()[0] == GLOBAL_SCHEMA_VERSION == 2
    assert conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    ref = sqlite3.connect(tmp_path / "ref.db")
    ref.executescript(load_sql("global"))
    assert _schema_rows(conn) == _schema_rows(ref)
    conn.close()
    open_global_db(tmp_path / "global.db").close()  # mở lại không tạo lại schema

    # Di trú global.db v1 → v2 giữ nguyên cạnh cũ và chấp nhận HTTP_CALLS + AMBIGUOUS
    v1_path = tmp_path / "global_v1.db"
    c1 = sqlite3.connect(v1_path)
    c1.executescript(
        """
        PRAGMA user_version = 1;
        CREATE TABLE du_an_chung (ma_du_an TEXT NOT NULL PRIMARY KEY CHECK (length(ma_du_an) = 36), them_luc INTEGER NOT NULL);
        CREATE TABLE canh_lien_repo (
            ma_canh INTEGER PRIMARY KEY,
            du_an_nguon TEXT NOT NULL REFERENCES du_an_chung (ma_du_an) ON DELETE CASCADE,
            id_nut_nguon TEXT NOT NULL CHECK (length(id_nut_nguon) BETWEEN 1 AND 2048),
            du_an_dich TEXT NOT NULL REFERENCES du_an_chung (ma_du_an) ON DELETE CASCADE,
            id_nut_dich TEXT NOT NULL CHECK (length(id_nut_dich) BETWEEN 1 AND 2048),
            loai_canh TEXT NOT NULL CHECK (loai_canh IN ('CALLS', 'REFERENCES')),
            loai_con TEXT NOT NULL CHECK (loai_con IN ('member_call', 'import_symbol', 'same_type_as')),
            muc_tin_cay TEXT NOT NULL DEFAULT 'INFERRED' CHECK (muc_tin_cay = 'INFERRED'),
            diem_tin_cay REAL NOT NULL CHECK (diem_tin_cay BETWEEN 0 AND 1),
            tep_bang_chung TEXT,
            dong_bang_chung INTEGER CHECK (dong_bang_chung IS NULL OR dong_bang_chung >= 1),
            CHECK (du_an_nguon <> du_an_dich),
            UNIQUE (du_an_nguon, id_nut_nguon, du_an_dich, id_nut_dich, loai_canh)
        );
        CREATE INDEX idx_clr_dich ON canh_lien_repo (du_an_dich, id_nut_dich);
        """
    )
    a, b = "1" * 36, "2" * 36
    c1.execute("INSERT INTO du_an_chung VALUES (?, 1), (?, 2)", (a, b))
    c1.execute("INSERT INTO canh_lien_repo (du_an_nguon, id_nut_nguon, du_an_dich, id_nut_dich, loai_canh, loai_con, diem_tin_cay)"
               " VALUES (?, 'a#f', ?, 'b#f', 'CALLS', 'member_call', 0.8)", (a, b))
    c1.commit()
    c1.close()

    c2 = open_global_db(v1_path)
    try:
        assert c2.execute("PRAGMA user_version").fetchone()[0] == 2
        assert c2.execute("SELECT count(*) FROM canh_lien_repo").fetchone()[0] == 1
        c2.execute(
            "INSERT INTO canh_lien_repo (du_an_nguon, id_nut_nguon, du_an_dich, id_nut_dich, loai_canh, loai_con, muc_tin_cay, diem_tin_cay)"
            " VALUES (?, 'fe#f', ?, 'be#f', 'HTTP_CALLS', 'http_route', 'AMBIGUOUS', 0.45)",
            (a, b),
        )
        assert c2.execute("SELECT count(*) FROM canh_lien_repo").fetchone()[0] == 2
        assert c2.execute("PRAGMA foreign_key_check").fetchall() == []
    finally:
        c2.close()


def test_v11_upgrades_to_v12_with_resolution_inputs_digest(tmp_path):
    """v11 → v12 (G004 / A04) và tiếp tục → v13: thêm `resolution_inputs_digest` trên `lan_lap_chi_muc`, giữ nguyên `moc_tep`."""
    path = tmp_path / "v11.db"
    c11 = sqlite3.connect(path)
    sql = load_sql("graph")
    sql_pre_v13 = sql[:sql.index("-- v13")]
    # Dựng đúng bảng v11 (chưa có cột `resolution_inputs_digest`, `vai_tro`, `valid_at`)
    lines = [
        line for line in sql_pre_v13.splitlines(keepends=True)
        if "resolution_inputs_digest" not in line
        and "AND resolution_inputs_digest NOT GLOB" not in line
        and "OR (length(resolution_inputs_digest) = 64" not in line
        and "vai_tro" not in line
        and "    valid_at " not in line
    ]
    sql_v11 = "".join(lines).replace("PRAGMA user_version = 14;", "PRAGMA user_version = 11;")
    c11.executescript(sql_v11)
    c11.execute("INSERT INTO du_an (ma_du_an, ten, co_git, phien_ban_schema, tao_luc) VALUES (?, 'p', 0, 11, 0)", ("1" * 36,))
    c11.execute(
        "INSERT INTO lan_lap_chi_muc (ma_du_an, loai, trang_thai, bat_dau_luc, ket_thuc_luc, so_tep_xu_ly, so_tep_tong)"
        " VALUES (?, 'day_du', 'hoan_tat', 10, 12, 1, 1)",
        ("1" * 36,),
    )
    c11.execute("INSERT INTO moc_tep VALUES ('a.py', ?)", ("b" * 64,))
    c11.commit()
    c11.close()

    c12 = open_graph_db(path)
    fresh = open_graph_db(tmp_path / "fresh_v12.db")
    try:
        assert c12.execute("PRAGMA user_version").fetchone()[0] == GRAPH_SCHEMA_VERSION == 14
        assert c12.execute("SELECT phien_ban_schema FROM du_an").fetchone()[0] == 14
        assert c12.execute("SELECT resolution_inputs_digest FROM lan_lap_chi_muc WHERE ma_lan = 1").fetchone()[0] is None
        assert [tuple(r) for r in c12.execute("SELECT duong_dan_tuong_doi, ma_bam FROM moc_tep")] == [("a.py", "b" * 64)]

        # Giá trị hợp lệ vs vi phạm CHECK
        c12.execute("UPDATE lan_lap_chi_muc SET resolution_inputs_digest = ? WHERE ma_lan = 1", ("c" * 64,))
        for bad in ("short", "A" * 64, "g" * 64, "c" * 63, "c" * 65):
            with pytest.raises(sqlite3.IntegrityError):
                c12.execute("UPDATE lan_lap_chi_muc SET resolution_inputs_digest = ? WHERE ma_lan = 1", (bad,))

        def shape(c):
            tbls = sorted(r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"))
            return {t: [tuple(r)[1:] for r in c.execute(f"PRAGMA table_info({t})")] for t in tbls}

        assert shape(c12) == shape(fresh)
        assert c12.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert c12.execute("PRAGMA foreign_key_check").fetchall() == []
    finally:
        c12.close()
        fresh.close()


def test_global_db_newer_version_rejected(tmp_path):
    from nexgraph_engine.core.schema.db import GLOBAL_SCHEMA_VERSION, open_global_db
    conn = open_global_db(tmp_path / "global.db")
    conn.execute(f"PRAGMA user_version = {GLOBAL_SCHEMA_VERSION + 1}")
    conn.close()
    with pytest.raises(SchemaVersionError):
        open_global_db(tmp_path / "global.db")


def _make_v12_graph_db(path: Path) -> None:
    sql = load_sql("graph")
    sql_pre_v13 = sql[:sql.index("-- v13")]
    lines = [
        line for line in sql_pre_v13.splitlines(keepends=True)
        if "vai_tro" not in line and "    valid_at " not in line
    ]
    sql_v12 = "".join(lines).replace("PRAGMA user_version = 14;", "PRAGMA user_version = 12;")
    c12 = sqlite3.connect(path)
    c12.executescript(sql_v12)
    c12.execute("PRAGMA foreign_keys = ON")
    c12.execute("INSERT INTO du_an (ma_du_an, ten, co_git, phien_ban_schema, tao_luc) VALUES (?, 'm3', 1, 12, 100)", ("1" * 36,))
    c12.execute(
        "INSERT INTO lan_lap_chi_muc (ma_du_an, loai, trang_thai, bat_dau_luc, ket_thuc_luc, so_tep_xu_ly, so_tep_tong)"
        " VALUES (?, 'day_du', 'hoan_tat', 100, 110, 1, 1)",
        ("1" * 36,),
    )
    c12.execute(
        "INSERT INTO tep (ma_lan, duong_dan_tuong_doi, ngon_ngu, ma_bam, kich_thuoc, mtime)"
        " VALUES (1, 'src/a.py', 'python', ?, 100, 100)",
        ("a" * 64,),
    )
    c12.execute(
        "INSERT INTO nut (id_nut, loai_nut, nhan, ten_day_du, ma_tep, dong_bat_dau, dong_ket_thuc, nguon_goc)"
        " VALUES ('src/a.py::caller#function', 'function', 'caller', 'caller', 1, 1, 20, 'ast')"
    )
    c12.execute(
        "INSERT INTO nut (id_nut, loai_nut, nhan, ten_day_du, ma_tep, dong_bat_dau, dong_ket_thuc, nguon_goc)"
        " VALUES ('src/a.py::callee#function', 'function', 'callee', 'callee', 1, 22, 30, 'ast')"
    )
    c12.execute(
        "INSERT INTO canh (ma_nut_nguon, ma_nut_dich, loai_canh, muc_tin_cay, diem_tin_cay, nguon_goc, dong_bang_chung, cot_bang_chung)"
        " VALUES (1, 2, 'CALLS', 'EXTRACTED', 1.0, 'ast', 7, 4)"
    )
    c12.execute(
        "INSERT INTO sieu_canh (id_sieu_canh, nhan, loai_quan_he, muc_tin_cay, diem_tin_cay, nguon_goc, ma_tep)"
        " VALUES ('he:1', 'Nhóm 1', 'collaborates', 'INFERRED', 0.8, 'llm', 1)"
    )
    c12.execute("INSERT INTO sieu_canh_thanh_vien (ma_sieu_canh, ma_nut, thu_tu) VALUES (1, 1, 0), (1, 2, 1)")
    c12.execute(
        "INSERT INTO ky_uc (loai, noi_dung, tao_luc, nguon, trang_thai) VALUES ('decision', 'Quyết định cũ', 100, 'nguoi_dung', 'hieu_luc')"
    )
    c12.commit()
    c12.close()


def test_v12_upgrades_to_v13_with_runtime_trace_vai_tro_and_valid_at(tmp_path):
    """M3.0: nâng cấp graph.db v12 → v13, bảo toàn dữ liệu, kiểm ràng buộc & tính luỹ đẳng."""
    from nexgraph_engine.core.schema.db import _add_v13_columns

    p = tmp_path / "v12.db"
    _make_v12_graph_db(p)

    # Mở chỉ đọc v12 phải báo SchemaOutdatedError
    with pytest.raises(SchemaOutdatedError):
        open_graph_db(p, read_only=True)

    c13 = open_graph_db(p)
    fresh = open_graph_db(tmp_path / "fresh_v13.db")
    try:
        assert c13.execute("PRAGMA user_version").fetchone()[0] == GRAPH_SCHEMA_VERSION == 14
        assert c13.execute("PRAGMA trusted_schema").fetchone()[0] == 0
        assert c13.execute("PRAGMA foreign_keys").fetchone()[0] == 1
        assert c13.execute("SELECT phien_ban_schema FROM du_an").fetchone()[0] == 14

        def schema_shape(c):
            tbls = sorted(r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"))
            idxs = sorted(r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL"))
            return {t: [tuple(r)[1:] for r in c.execute(f"PRAGMA table_info({t})")] for t in tbls}, idxs

        assert schema_shape(c13) == schema_shape(fresh)

        # Dữ liệu cũ giữ nguyên, các cột mới DEFAULT NULL
        assert [tuple(r) for r in c13.execute("SELECT ma_nut, vai_tro FROM sieu_canh_thanh_vien ORDER BY thu_tu")] == [
            (1, None),
            (2, None),
        ]
        assert c13.execute("SELECT valid_at FROM ky_uc WHERE id = 1").fetchone()[0] is None
        c13.execute("UPDATE sieu_canh_thanh_vien SET vai_tro = 'entry' WHERE ma_sieu_canh = 1 AND ma_nut = 1")
        with pytest.raises(sqlite3.IntegrityError):
            c13.execute("UPDATE sieu_canh_thanh_vien SET vai_tro = ? WHERE ma_sieu_canh = 1 AND ma_nut = 1", ("x" * 65,))
        c13.execute("INSERT INTO ky_uc (loai, noi_dung, tao_luc, nguon, valid_at) VALUES ('decision', 'Mới', 10, 'nguoi_dung', 5)")

        # Ghi nhiều run độc lập vào vet_chay_lan + vet_chay_quan_sat và xóa riêng R1
        c13.execute(
            "INSERT INTO vet_chay_lan (run_id, dinh_dang, loai_tin_hieu, source_fingerprint, commit_sha, nap_luc)"
            " VALUES ('R1', 'nexgraph_json', 'call_count', ?, ?, 1000)",
            ("a" * 64, "b" * 40),
        )
        r1 = c13.execute("SELECT ma_lan_chay FROM vet_chay_lan WHERE run_id = 'R1'").fetchone()[0]
        c13.execute(
            "INSERT INTO vet_chay_lan (run_id, dinh_dang, loai_tin_hieu, source_fingerprint, nap_luc)"
            " VALUES ('R2', 'coverage_py', 'line_coverage', ?, 2000)",
            ("c" * 64,),
        )
        r2 = c13.execute("SELECT ma_lan_chay FROM vet_chay_lan WHERE run_id = 'R2'").fetchone()[0]
        c13.execute(
            "INSERT INTO vet_chay_quan_sat (ma_lan_chay, ma_nut_nguon, ma_nut_dich, ma_tep, dong, cot, loai_tin_hieu, don_vi, so_luong)"
            " VALUES (?, 1, 2, 1, 7, 4, 'call_count', 'calls', 2)",
            (r1,),
        )
        c13.execute(
            "INSERT INTO vet_chay_quan_sat (ma_lan_chay, ma_tep, dong, loai_tin_hieu, don_vi, so_luong)"
            " VALUES (?, 1, 7, 'line_coverage', 'lines', 1)",
            (r2,),
        )
        c13.execute("DELETE FROM vet_chay_lan WHERE ma_lan_chay = ?", (r1,))
        assert c13.execute("SELECT count(*) FROM vet_chay_quan_sat WHERE ma_lan_chay = ?", (r1,)).fetchone()[0] == 0
        assert c13.execute("SELECT count(*) FROM vet_chay_quan_sat WHERE ma_lan_chay = ?", (r2,)).fetchone()[0] == 1
        assert c13.execute("SELECT count(*) FROM canh WHERE loai_canh = 'CALLS'").fetchone()[0] == 1

        # Kiểm CHECK / UNIQUE / FK của vet_chay_*
        for bad_sql, params in (
            ("INSERT INTO vet_chay_lan (run_id, dinh_dang, loai_tin_hieu, source_fingerprint, nap_luc) VALUES ('  ', 'nexgraph_json', 'call_count', ?, 1)", ("d" * 64,)),
            ("INSERT INTO vet_chay_lan (run_id, dinh_dang, loai_tin_hieu, source_fingerprint, nap_luc) VALUES ('R2', 'nexgraph_json', 'call_count', ?, 1)", ("d" * 64,)),
            ("INSERT INTO vet_chay_lan (run_id, dinh_dang, loai_tin_hieu, source_fingerprint, nap_luc) VALUES ('R3', 'bad_fmt', 'call_count', ?, 1)", ("d" * 64,)),
            ("INSERT INTO vet_chay_lan (run_id, dinh_dang, loai_tin_hieu, source_fingerprint, nap_luc) VALUES ('R3', 'v8', 'cpu_sample', 'BAD', 1)", ()),
            ("INSERT INTO vet_chay_quan_sat (ma_lan_chay, ma_tep, dong, cot, loai_tin_hieu, don_vi, so_luong) VALUES (?, 1, NULL, 0, 'call_count', 'calls', 1)", (r2,)),
            ("INSERT INTO vet_chay_quan_sat (ma_lan_chay, loai_tin_hieu, don_vi, so_luong) VALUES (?, 'call_count', 'calls', 1)", (r2,)),
            ("INSERT INTO vet_chay_quan_sat (ma_lan_chay, ma_tep, loai_tin_hieu, don_vi, so_luong) VALUES (?, 1, 'call_count', 'calls', -1)", (r2,)),
            ("INSERT INTO vet_chay_quan_sat (ma_lan_chay, ma_tep, loai_tin_hieu, don_vi, so_luong) VALUES (9999, 1, 'call_count', 'calls', 1)", ()),
        ):
            with pytest.raises(sqlite3.IntegrityError):
                c13.execute(bad_sql, params)

        assert c13.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert c13.execute("PRAGMA foreign_key_check").fetchall() == []
        _add_v13_columns(c13)  # luỹ đẳng
    finally:
        c13.close()
        fresh.close()

    reopened = open_graph_db(p)
    try:
        assert reopened.execute("PRAGMA user_version").fetchone()[0] == 14
    finally:
        reopened.close()


def test_v12_to_v13_migration_rolls_back_on_mid_transaction_error(tmp_path, monkeypatch):
    """Nếu migration v12 → v13 lỗi giữa chừng, toàn bộ DDL/DML phải rollback sạch."""
    from nexgraph_engine.core.schema import db as schema_db

    p = tmp_path / "v12_fail.db"
    _make_v12_graph_db(p)

    orig_split = schema_db._split_statements

    def broken_split(sql: str) -> list[str]:
        stmts = orig_split(sql)
        if "CREATE TABLE IF NOT EXISTS vet_chay_lan" in sql:
            return [*stmts[:-1], "SELECT * FROM bang_khong_ton_tai_de_gay_loi;"]
        return stmts

    monkeypatch.setattr(schema_db, "_split_statements", broken_split)
    with pytest.raises(sqlite3.OperationalError, match="bang_khong_ton_tai_de_gay_loi"):
        open_graph_db(p)

    monkeypatch.setattr(schema_db, "_split_statements", orig_split)
    raw = sqlite3.connect(p)
    try:
        assert raw.execute("PRAGMA user_version").fetchone()[0] == 12
        assert raw.execute("SELECT phien_ban_schema FROM du_an").fetchone()[0] == 12
        assert raw.execute("SELECT name FROM sqlite_master WHERE name = 'vet_chay_lan'").fetchone() is None
        assert "vai_tro" not in {r[1] for r in raw.execute("PRAGMA table_info(sieu_canh_thanh_vien)")}
        assert "valid_at" not in {r[1] for r in raw.execute("PRAGMA table_info(ky_uc)")}
    finally:
        raw.close()

    # Mở lại bình thường sau khi hết lỗi thì nâng cấp thành công
    ok = open_graph_db(p)
    try:
        assert ok.execute("PRAGMA user_version").fetchone()[0] == 14
    finally:
        ok.close()


def _make_v13_graph_db(path: Path) -> None:
    sql = load_sql("graph")
    sql_v13 = (
        sql[:sql.index("-- v14")]
        .replace(", 'playwright_trace'", "")
        .replace("PRAGMA user_version = 14;", "PRAGMA user_version = 13;")
    )
    c13 = sqlite3.connect(path)
    c13.executescript(sql_v13)
    c13.execute("PRAGMA foreign_keys = ON")
    c13.execute("INSERT INTO du_an (ma_du_an, ten, co_git, phien_ban_schema, tao_luc) VALUES (?, 'm5', 1, 13, 100)", ("2" * 36,))
    c13.execute(
        "INSERT INTO lan_lap_chi_muc (ma_du_an, loai, trang_thai, bat_dau_luc, ket_thuc_luc, so_tep_xu_ly, so_tep_tong)"
        " VALUES (?, 'day_du', 'hoan_tat', 100, 110, 1, 1)",
        ("2" * 36,),
    )
    c13.execute(
        "INSERT INTO tep (ma_lan, duong_dan_tuong_doi, ngon_ngu, ma_bam, kich_thuoc, mtime)"
        " VALUES (1, 'src/routes.ts', 'typescript', ?, 120, 100)",
        ("a" * 64,),
    )
    c13.execute(
        "INSERT INTO nut (id_nut, loai_nut, nhan, ten_day_du, ma_tep, dong_bat_dau, dong_ket_thuc, nguon_goc)"
        " VALUES ('src/routes.ts::handler#function', 'function', 'handler', 'handler', 1, 1, 20, 'ast')"
    )
    c13.execute(
        "INSERT INTO nut (id_nut, loai_nut, nhan, ten_day_du, ma_tep, dong_bat_dau, dong_ket_thuc, nguon_goc)"
        " VALUES ('src/routes.ts::GET_/orders#route', 'route', 'GET /orders', '__route__GET__/orders', 1, 5, 5, 'ast')"
    )
    c13.execute(
        "INSERT INTO vet_chay_lan (ma_lan_chay, run_id, dinh_dang, loai_tin_hieu, source_fingerprint, commit_sha, nap_luc)"
        " VALUES (10, 'R1', 'nexgraph_json', 'call_count', ?, ?, 1000)",
        ("b" * 64, "c" * 40),
    )
    c13.execute(
        "INSERT INTO vet_chay_lan (ma_lan_chay, run_id, dinh_dang, loai_tin_hieu, source_fingerprint, nap_luc)"
        " VALUES (20, 'R2', 'har', 'http_request', ?, 2000)",
        ("d" * 64,),
    )
    c13.execute(
        "INSERT INTO vet_chay_quan_sat (ma_quan_sat, ma_lan_chay, ma_nut_nguon, ma_tep, dong, loai_tin_hieu, don_vi, so_luong)"
        " VALUES (101, 10, 1, 1, 7, 'call_count', 'calls', 3)"
    )
    c13.execute(
        "INSERT INTO vet_chay_quan_sat (ma_quan_sat, ma_lan_chay, ma_tep, dong, loai_tin_hieu, don_vi, so_luong)"
        " VALUES (102, 20, 1, 5, 'http_request', 'requests', 1)"
    )
    c13.commit()
    c13.close()


def test_v13_upgrades_to_v14_with_playwright_trace_and_http_observations(tmp_path):
    """M5.0: nâng cấp graph.db v13 → v14 giữ nguyên vet_chay_lan + vet_chay_quan_sat, thêm playwright_trace + vet_chay_http_quan_sat."""
    p = tmp_path / "v13.db"
    _make_v13_graph_db(p)

    with pytest.raises(SchemaOutdatedError):
        open_graph_db(p, read_only=True)

    c14 = open_graph_db(p)
    fresh = open_graph_db(tmp_path / "fresh_v14.db")
    try:
        assert c14.execute("PRAGMA user_version").fetchone()[0] == GRAPH_SCHEMA_VERSION == 14
        assert c14.execute("PRAGMA trusted_schema").fetchone()[0] == 0
        assert c14.execute("PRAGMA foreign_keys").fetchone()[0] == 1
        assert c14.execute("SELECT phien_ban_schema FROM du_an").fetchone()[0] == 14

        def schema_shape(c):
            tbls = sorted(r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"))
            idxs = sorted(r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL"))
            return {t: [tuple(r)[1:] for r in c.execute(f"PRAGMA table_info({t})")] for t in tbls}, idxs

        assert schema_shape(c14) == schema_shape(fresh)

        # Dữ liệu v13 trên vet_chay_lan và vet_chay_quan_sat được bảo toàn nguyên vẹn
        assert [tuple(r) for r in c14.execute("SELECT ma_lan_chay, run_id, dinh_dang FROM vet_chay_lan ORDER BY ma_lan_chay")] == [
            (10, "R1", "nexgraph_json"),
            (20, "R2", "har"),
        ]
        assert [tuple(r) for r in c14.execute("SELECT ma_quan_sat, ma_lan_chay, so_luong FROM vet_chay_quan_sat ORDER BY ma_quan_sat")] == [
            (101, 10, 3.0),
            (102, 20, 1.0),
        ]

        # Chấp nhận 'playwright_trace' và bảng vet_chay_http_quan_sat
        c14.execute(
            "INSERT INTO vet_chay_lan (ma_lan_chay, run_id, dinh_dang, loai_tin_hieu, source_fingerprint, nap_luc)"
            " VALUES (30, 'R-pw', 'playwright_trace', 'http_request', ?, 3000)",
            ("e" * 64,),
        )
        c14.execute(
            "INSERT INTO vet_chay_http_quan_sat (ma_lan_chay, method, path_pattern, status_code, so_luong, ma_nut_route)"
            " VALUES (30, 'GET', '/orders', 200, 2, 2)"
        )
        c14.execute(
            "INSERT INTO vet_chay_http_quan_sat (ma_lan_chay, method, path_pattern, status_code, so_luong, ma_nut_route)"
            " VALUES (30, 'POST', '/orders/:id', NULL, 1, NULL)"
        )

        # Ràng buộc uq_vchttp_entry (kể cả NULL status_code) & CHECK
        for bad_sql, params in (
            ("INSERT INTO vet_chay_http_quan_sat (ma_lan_chay, method, path_pattern, status_code, so_luong) VALUES (30, 'POST', '/orders/:id', NULL, 1)", ()),
            ("INSERT INTO vet_chay_http_quan_sat (ma_lan_chay, method, path_pattern, status_code, so_luong) VALUES (30, 'GET', '/orders?a=1', 200, 1)", ()),
            ("INSERT INTO vet_chay_http_quan_sat (ma_lan_chay, method, path_pattern, status_code, so_luong) VALUES (30, 'GET', '/orders#frag', 200, 1)", ()),
            ("INSERT INTO vet_chay_http_quan_sat (ma_lan_chay, method, path_pattern, status_code, so_luong) VALUES (30, 'GET', 'orders', 200, 1)", ()),
            ("INSERT INTO vet_chay_http_quan_sat (ma_lan_chay, method, path_pattern, status_code, so_luong) VALUES (30, 'GET', '/x', 99, 1)", ()),
            ("INSERT INTO vet_chay_http_quan_sat (ma_lan_chay, method, path_pattern, status_code, so_luong) VALUES (30, 'GET', '/x', 600, 1)", ()),
            ("INSERT INTO vet_chay_http_quan_sat (ma_lan_chay, method, path_pattern, status_code, so_luong) VALUES (30, 'GET', '/x', 200, 0)", ()),
        ):
            with pytest.raises(sqlite3.IntegrityError):
                c14.execute(bad_sql, params)

        # ON DELETE SET NULL khi xoá nút route & ON DELETE CASCADE khi xoá vet_chay_lan (cả vet_chay_quan_sat lẫn vet_chay_http_quan_sat)
        c14.execute("DELETE FROM nut WHERE ma_nut = 2")
        assert c14.execute("SELECT ma_nut_route FROM vet_chay_http_quan_sat WHERE ma_lan_chay = 30 AND method = 'GET'").fetchone()[0] is None
        c14.execute("DELETE FROM vet_chay_lan WHERE ma_lan_chay = 30")
        assert c14.execute("SELECT count(*) FROM vet_chay_http_quan_sat WHERE ma_lan_chay = 30").fetchone()[0] == 0
        c14.execute("DELETE FROM vet_chay_lan WHERE ma_lan_chay = 10")
        assert c14.execute("SELECT count(*) FROM vet_chay_quan_sat WHERE ma_lan_chay = 10").fetchone()[0] == 0
        assert c14.execute("SELECT count(*) FROM vet_chay_quan_sat WHERE ma_lan_chay = 20").fetchone()[0] == 1

        assert c14.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert c14.execute("PRAGMA foreign_key_check").fetchall() == []
    finally:
        c14.close()
        fresh.close()

    reopened = open_graph_db(p)
    try:
        assert reopened.execute("PRAGMA user_version").fetchone()[0] == 14
    finally:
        reopened.close()


def test_v13_to_v14_migration_rolls_back_on_mid_transaction_error(tmp_path, monkeypatch):
    """Nếu migration v13 → v14 lỗi giữa chừng (khi foreign_keys = OFF), rollback sạch và bật lại foreign_keys."""
    from nexgraph_engine.core.schema import db as schema_db

    p = tmp_path / "v13_fail.db"
    _make_v13_graph_db(p)

    orig_split = schema_db._split_statements

    def broken_split(sql: str) -> list[str]:
        stmts = orig_split(sql)
        if "CREATE TABLE vet_chay_lan_v14" in sql:
            return [*stmts[:-1], "SELECT * FROM bang_khong_ton_tai_v14;"]
        return stmts

    monkeypatch.setattr(schema_db, "_split_statements", broken_split)
    with pytest.raises(sqlite3.OperationalError, match="bang_khong_ton_tai_v14"):
        open_graph_db(p)

    monkeypatch.setattr(schema_db, "_split_statements", orig_split)
    raw = sqlite3.connect(p)
    try:
        assert raw.execute("PRAGMA user_version").fetchone()[0] == 13
        assert raw.execute("SELECT phien_ban_schema FROM du_an").fetchone()[0] == 13
        assert raw.execute("SELECT name FROM sqlite_master WHERE name = 'vet_chay_http_quan_sat'").fetchone() is None
        assert [tuple(r) for r in raw.execute("SELECT ma_lan_chay, run_id FROM vet_chay_lan ORDER BY ma_lan_chay")] == [
            (10, "R1"),
            (20, "R2"),
        ]
        with pytest.raises(sqlite3.IntegrityError):
            raw.execute(
                "INSERT INTO vet_chay_lan (run_id, dinh_dang, loai_tin_hieu, source_fingerprint, nap_luc)"
                " VALUES ('R-pw', 'playwright_trace', 'http_request', ?, 1)",
                ("e" * 64,),
            )
    finally:
        raw.close()

    ok = open_graph_db(p)
    try:
        assert ok.execute("PRAGMA user_version").fetchone()[0] == 14
        assert ok.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    finally:
        ok.close()


def _make_v7_app_db(path: Path, pid: str) -> None:
    sql = load_sql("app")
    sql_v7 = sql[:sql.index("-- 9. GHI_CHU_NEO")].replace("PRAGMA user_version = 9;", "PRAGMA user_version = 7;")
    c7 = sqlite3.connect(path)
    c7.executescript(sql_v7)
    c7.execute("INSERT INTO du_an_da_mo VALUES (?, '/repo/app_v7', 'app_v7', 'trong_du_an', 100, 0)", (pid,))
    c7.execute(
        "INSERT INTO lo_trinh_hoc (id, project_id, title, payload_json, revision, updated_at, user_edited_at)"
        " VALUES ('t1', ?, 'Lộ trình', '{}', 1, 100, 100)",
        (pid,),
    )
    c7.execute(
        "INSERT INTO so_dieu_tra (id, project_id, title, status, payload_json, version, updated_at, created_at)"
        " VALUES ('inv1', ?, 'Điều tra', 'open', '{}', 1, 100, 100)",
        (pid,),
    )
    c7.commit()
    c7.close()


def test_app_v7_upgrades_to_v8_with_ghi_chu_neo_idempotently_and_rolls_back(tmp_path, monkeypatch):
    """M3.0: app.db v7 → v8 thêm ghi_chu_neo bền vững, rollback sạch khi lỗi, mở lại luỹ đẳng."""
    from nexgraph_engine.core.schema import db as schema_db
    from nexgraph_engine.core.schema.db import APP_SCHEMA_VERSION

    pid = "3" * 36
    p = tmp_path / "app_v7.db"
    _make_v7_app_db(p, pid)

    orig_split = schema_db._split_statements

    def broken_split(sql: str) -> list[str]:
        stmts = orig_split(sql)
        if "ghi_chu_neo" in sql:
            return [*stmts[:-1], "INSERT INTO bang_khong_ton_tai VALUES (1);"]
        return stmts

    monkeypatch.setattr(schema_db, "_split_statements", broken_split)
    with pytest.raises(sqlite3.OperationalError, match="bang_khong_ton_tai"):
        open_app_db(p)

    monkeypatch.setattr(schema_db, "_split_statements", orig_split)
    raw = sqlite3.connect(p)
    try:
        assert raw.execute("PRAGMA user_version").fetchone()[0] == 7
        assert raw.execute("SELECT name FROM sqlite_master WHERE name = 'ghi_chu_neo'").fetchone() is None
    finally:
        raw.close()

    c8 = open_app_db(p)
    fresh = open_app_db(tmp_path / "fresh_app_v8.db")
    try:
        assert c8.execute("PRAGMA user_version").fetchone()[0] == APP_SCHEMA_VERSION == 9
        assert c8.execute("PRAGMA trusted_schema").fetchone()[0] == 0
        assert c8.execute("PRAGMA foreign_keys").fetchone()[0] == 1

        def shape(c):
            tbls = sorted(r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"))
            idxs = sorted(r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL"))
            return {t: [tuple(r)[1:] for r in c.execute(f"PRAGMA table_info({t})")] for t in tbls}, idxs

        assert shape(c8) == shape(fresh)
        assert c8.execute("SELECT title FROM lo_trinh_hoc WHERE id = 't1'").fetchone()[0] == "Lộ trình"
        assert c8.execute("SELECT title FROM so_dieu_tra WHERE id = 'inv1'").fetchone()[0] == "Điều tra"

        c8.execute(
            "INSERT INTO ghi_chu_neo (id, project_id, rel_path, line, node_id, content_digest, body, author, created_at, updated_at)"
            " VALUES ('n1', ?, 'src/app.py', 12, NULL, ?, 'Ghi chú', 'user', 1, 1)",
            (pid, "a" * 64),
        )
        assert c8.execute("SELECT shared, rebind_status FROM ghi_chu_neo WHERE id = 'n1'").fetchone()[:] == (0, "bound")
        c8.execute("DELETE FROM du_an_da_mo WHERE ma_du_an = ?", (pid,))
        assert c8.execute("SELECT count(*) FROM ghi_chu_neo WHERE id = 'n1'").fetchone()[0] == 1

        for bad_sql, params in (
            ("INSERT INTO ghi_chu_neo (id, project_id, rel_path, line, content_digest, body, author, created_at, updated_at) VALUES ('n2', ?, '/abs.py', 1, ?, 'b', 'user', 1, 1)", (pid, "a" * 64)),
            ("INSERT INTO ghi_chu_neo (id, project_id, rel_path, line, content_digest, body, author, created_at, updated_at) VALUES ('n2', ?, 'a.py', 0, ?, 'b', 'user', 1, 1)", (pid, "a" * 64)),
            ("INSERT INTO ghi_chu_neo (id, project_id, rel_path, line, content_digest, body, author, created_at, updated_at) VALUES ('n2', ?, 'a.py', 1, 'SHORT', 'b', 'user', 1, 1)", (pid,)),
            ("INSERT INTO ghi_chu_neo (id, project_id, rel_path, line, content_digest, body, shared, author, created_at, updated_at) VALUES ('n2', ?, 'a.py', 1, ?, 'b', 2, 'user', 1, 1)", (pid, "a" * 64)),
            ("INSERT INTO ghi_chu_neo (id, project_id, rel_path, line, content_digest, body, rebind_status, author, created_at, updated_at) VALUES ('n2', ?, 'a.py', 1, ?, 'b', 'bad', 'user', 1, 1)", (pid, "a" * 64)),
            ("INSERT INTO ghi_chu_neo (id, project_id, rel_path, line, content_digest, body, author, created_at, updated_at) VALUES ('n2', ?, 'a.py', 1, ?, 'b', 'bot', 1, 1)", (pid, "a" * 64)),
        ):
            with pytest.raises(sqlite3.IntegrityError):
                c8.execute(bad_sql, params)
    finally:
        c8.close()
        fresh.close()

    reopened = open_app_db(p)
    try:
        assert reopened.execute("PRAGMA user_version").fetchone()[0] == 9
    finally:
        reopened.close()


def _make_v8_app_db(path: Path, pid: str) -> None:
    sql = load_sql("app")
    sql_v8 = sql[:sql.index("-- 10. LUAT_KIEN_TRUC")].replace("PRAGMA user_version = 9;", "PRAGMA user_version = 8;")
    c8 = sqlite3.connect(path)
    c8.executescript(sql_v8)
    c8.execute("INSERT INTO du_an_da_mo VALUES (?, '/repo/app_v8', 'app_v8', 'trong_du_an', 100, 0)", (pid,))
    c8.execute(
        "INSERT INTO ghi_chu_neo (id, project_id, rel_path, line, node_id, content_digest, body, author, created_at, updated_at)"
        " VALUES ('n-v8', ?, 'src/app.py', 5, NULL, ?, 'Ghi chú v8', 'user', 100, 100)",
        (pid, "b" * 64),
    )
    c8.commit()
    c8.close()


def test_app_v8_upgrades_to_v9_with_m4_tables_idempotently_and_rolls_back(tmp_path, monkeypatch):
    """M4.0: app.db v8 → v9 thêm luat_kien_truc, moc_vi_pham_kien_truc, hunk_da_doc; rollback khi lỗi; luỹ đẳng."""
    from nexgraph_engine.core.schema import db as schema_db
    from nexgraph_engine.core.schema.db import APP_SCHEMA_VERSION

    pid = "4" * 36
    p = tmp_path / "app_v8.db"
    _make_v8_app_db(p, pid)

    orig_split = schema_db._split_statements

    def broken_split(sql: str) -> list[str]:
        stmts = orig_split(sql)
        if "luat_kien_truc" in sql:
            return [*stmts[:-1], "INSERT INTO bang_khong_ton_tai VALUES (1);"]
        return stmts

    monkeypatch.setattr(schema_db, "_split_statements", broken_split)
    with pytest.raises(sqlite3.OperationalError, match="bang_khong_ton_tai"):
        open_app_db(p)

    monkeypatch.setattr(schema_db, "_split_statements", orig_split)
    raw = sqlite3.connect(p)
    try:
        assert raw.execute("PRAGMA user_version").fetchone()[0] == 8
        assert raw.execute("SELECT name FROM sqlite_master WHERE name = 'luat_kien_truc'").fetchone() is None
        assert raw.execute("SELECT name FROM sqlite_master WHERE name = 'moc_vi_pham_kien_truc'").fetchone() is None
        assert raw.execute("SELECT name FROM sqlite_master WHERE name = 'hunk_da_doc'").fetchone() is None
    finally:
        raw.close()

    c9 = open_app_db(p)
    fresh = open_app_db(tmp_path / "fresh_app_v9.db")
    try:
        assert c9.execute("PRAGMA user_version").fetchone()[0] == APP_SCHEMA_VERSION == 9
        assert c9.execute("PRAGMA trusted_schema").fetchone()[0] == 0
        assert c9.execute("PRAGMA foreign_keys").fetchone()[0] == 1

        def shape(c):
            tbls = sorted(r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"))
            idxs = sorted(r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL"))
            return {t: [tuple(r)[1:] for r in c.execute(f"PRAGMA table_info({t})")] for t in tbls}, idxs

        assert shape(c9) == shape(fresh)
        assert c9.execute("SELECT body FROM ghi_chu_neo WHERE id = 'n-v8'").fetchone()[0] == "Ghi chú v8"

        c9.execute(
            "INSERT INTO luat_kien_truc (id, project_id, rule_set_hash, version, payload_json, created_at, updated_at)"
            " VALUES ('r1', ?, ?, 1, '{\"rules\":[]}', 1, 1)",
            (pid, "a" * 64),
        )
        c9.execute(
            "INSERT INTO moc_vi_pham_kien_truc (id, project_id, rule_set_hash, scope_digest, scope_json, violations_json, created_at, updated_at)"
            " VALUES ('b1', ?, ?, ?, '{}', '[]', 1, 1)",
            (pid, "a" * 64, "b" * 64),
        )
        c9.execute(
            "INSERT INTO hunk_da_doc (project_id, repo_key, base_sha, head_sha, file_path, hunk_digest, read_at)"
            " VALUES (?, 'origin/main', ?, ?, 'src/a.py', ?, 1)",
            (pid, "a" * 40, "b" * 40, "c" * 64),
        )
        c9.execute("DELETE FROM du_an_da_mo WHERE ma_du_an = ?", (pid,))
        assert c9.execute("SELECT count(*) FROM luat_kien_truc WHERE id = 'r1'").fetchone()[0] == 1
        assert c9.execute("SELECT count(*) FROM moc_vi_pham_kien_truc WHERE id = 'b1'").fetchone()[0] == 1
        assert c9.execute("SELECT count(*) FROM hunk_da_doc WHERE project_id = ?", (pid,)).fetchone()[0] == 1
    finally:
        c9.close()
        fresh.close()

    reopened = open_app_db(p)
    try:
        assert reopened.execute("PRAGMA user_version").fetchone()[0] == 9
    finally:
        reopened.close()


def _make_v1_vectors_db(path: Path) -> None:
    c1 = sqlite3.connect(path)
    c1.executescript(
        """
        PRAGMA user_version = 1;
        CREATE TABLE cau_hinh (khoa TEXT PRIMARY KEY, gia_tri TEXT NOT NULL);
        CREATE TABLE nut_vec (
            id_nut TEXT PRIMARY KEY,
            mo_hinh TEXT NOT NULL,
            chieu INTEGER NOT NULL CHECK (chieu BETWEEN 1 AND 4096),
            vec BLOB NOT NULL,
            ma_bam TEXT NOT NULL CHECK (length(ma_bam) = 64),
            cap_nhat_luc INTEGER NOT NULL
        );
        CREATE INDEX idx_nut_vec_mo_hinh ON nut_vec (mo_hinh);
        CREATE TABLE trang_thai_nhung (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            trang_thai TEXT NOT NULL DEFAULT 'idle' CHECK (trang_thai IN ('idle', 'running', 'done', 'error')),
            mo_hinh TEXT,
            da_nhung INTEGER NOT NULL DEFAULT 0,
            tong_nut INTEGER NOT NULL DEFAULT 0,
            lan_cuoi_nhung INTEGER NOT NULL DEFAULT 0,
            lan_cuoi_giu INTEGER NOT NULL DEFAULT 0,
            lan_cuoi_xoa INTEGER NOT NULL DEFAULT 0,
            cap_nhat_luc INTEGER NOT NULL DEFAULT 0,
            loi TEXT
        );
        INSERT INTO trang_thai_nhung (id) VALUES (1);
        """
    )
    c1.execute("INSERT INTO cau_hinh VALUES ('bat', '1'), ('mo_hinh', 'nomic-embed-text')")
    c1.execute(
        "INSERT INTO nut_vec (id_nut, mo_hinh, chieu, vec, ma_bam, cap_nhat_luc) VALUES (?, ?, ?, ?, ?, ?)",
        ("a.py::fn#function", "nomic-embed-text", 4, b"\x00" * 16, "a" * 64, 1000),
    )
    c1.commit()
    c1.close()


def test_vectors_v1_upgrades_to_v2_idempotently_and_rolls_back(tmp_path, monkeypatch):
    """M3.0: semantic/<pid>.db v1 → v2 thêm 4 cột provenance nullable, rollback khi lỗi, giữ nguyên vector cũ."""
    from nexgraph_engine.analysis.semantic_search import index as vec_index

    assert vec_index.VECTORS_SCHEMA_VERSION == 2

    v1_path = tmp_path / "vec_v1.db"
    _make_v1_vectors_db(v1_path)

    # Mô phỏng lỗi giữa giao dịch di trú -> rollback sạch về v1
    orig_cols = vec_index._VECTORS_V2_COLUMNS
    monkeypatch.setattr(vec_index, "_VECTORS_V2_COLUMNS", (*orig_cols[:2], ("bad col!", "TEXT INVALID SYNTAX")))
    with pytest.raises(sqlite3.OperationalError):
        vec_index.open_vectors_db(v1_path)

    raw = sqlite3.connect(v1_path)
    try:
        assert raw.execute("PRAGMA user_version").fetchone()[0] == 1
        assert [r[1] for r in raw.execute("PRAGMA table_info(nut_vec)")] == [
            "id_nut", "mo_hinh", "chieu", "vec", "ma_bam", "cap_nhat_luc",
        ]
    finally:
        raw.close()

    monkeypatch.setattr(vec_index, "_VECTORS_V2_COLUMNS", orig_cols)

    # Nâng cấp thành công qua open_vectors_db(path) và so khớp schema với DB tạo mới
    upgraded = vec_index.open_vectors_db(v1_path)
    fresh = vec_index.open_vectors_db(tmp_path / "vec_fresh.db", create=True)
    try:
        assert upgraded.execute("PRAGMA user_version").fetchone()[0] == 2
        assert upgraded.execute("PRAGMA trusted_schema").fetchone()[0] == 0
        assert upgraded.execute("PRAGMA foreign_keys").fetchone()[0] == 1
        assert fresh.execute("PRAGMA user_version").fetchone()[0] == 2
        assert [tuple(r)[1:] for r in upgraded.execute("PRAGMA table_info(nut_vec)")] == [
            tuple(r)[1:] for r in fresh.execute("PRAGMA table_info(nut_vec)")
        ]
        row = upgraded.execute(
            "SELECT id_nut, vec, line_start, line_end, file_hash, encoder_version FROM nut_vec"
        ).fetchone()
        assert tuple(row) == ("a.py::fn#function", b"\x00" * 16, None, None, None, None)
    finally:
        upgraded.close()
        fresh.close()

    # Mở lại với create=True trên DB v1 khác cũng phải chạy migration chứ không ghi đè user_version suông
    v1_create_path = tmp_path / "vec_v1_create.db"
    _make_v1_vectors_db(v1_create_path)
    upgraded2 = vec_index.open_vectors_db(v1_create_path, create=True)
    try:
        assert upgraded2.execute("PRAGMA user_version").fetchone()[0] == 2
        cols = {r[1] for r in upgraded2.execute("PRAGMA table_info(nut_vec)")}
        assert {"line_start", "line_end", "file_hash", "encoder_version"} <= cols
        assert upgraded2.execute("SELECT count(*) FROM nut_vec").fetchone()[0] == 1
    finally:
        upgraded2.close()

    # Mở lại lần 2 luỹ đẳng + từ chối version > 2
    again = vec_index.open_vectors_db(v1_path, create=True)
    try:
        assert again.execute("PRAGMA user_version").fetchone()[0] == 2
        again.execute("PRAGMA user_version = 3")
        again.commit()
    finally:
        again.close()
    with pytest.raises(RuntimeError, match="mới hơn"):
        vec_index.open_vectors_db(v1_path)
