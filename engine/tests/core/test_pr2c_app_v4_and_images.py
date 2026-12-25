"""Hồi quy cho PR 2C (`refactor/db-app-v4-and-images`):
- app.sql v4 (xoá 6 bảng chết + 8 trigger, giữ du_an_da_mo + ai_theo_du_an) & migration v3 → v4
- kiem_thu.py chạy sạch với đầy đủ bảng graph.sql (luong, buoc_luong, nhan_cum, ky_uc, bo_nho_dem_ngu_nghia) & global.sql
- include_images qua API & contracts (`packages/contracts/src/graph-types.ts`)
- Thông báo thân thiện khi thiếu gói tuỳ chọn `psycopg`
"""
from __future__ import annotations

import base64
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

from nexgraph_engine.core.schema.db import APP_SCHEMA_VERSION, load_sql, open_app_db, open_graph_db
from nexgraph_engine.indexing.index import extra_sources

REPO_ROOT = Path(__file__).resolve().parents[3]
# PNG 1x1 tối giản hợp lệ.
TINY_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
)


def _wait_index(api, job_id: str, timeout: float = 30.0) -> dict:
    end = time.time() + timeout
    while time.time() < end:
        job = api.get(f"/v1/jobs/{job_id}").json()
        if job["state"] in ("done", "error", "cancelled"):
            return job
        time.sleep(0.02)
    raise AssertionError(f"job timeout: {job_id}")


def test_app_v3_migrates_to_v4_preserving_data_and_matching_fresh_schema(tmp_path):
    """Nâng cấp từ alpha.7 (app.db v3 có đủ 6 bảng chết + 8 trigger + dữ liệu thật) lên v4."""
    v3_path = tmp_path / "alpha7_v3.db"
    pid = "a" * 36
    c3 = sqlite3.connect(v3_path)
    c3.executescript(
        """
        PRAGMA foreign_keys = ON;
        PRAGMA user_version = 3;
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
        CREATE TABLE ket_noi_ai (
            ma_ket_noi INTEGER PRIMARY KEY,
            loai TEXT NOT NULL,
            ten_hien_thi TEXT NOT NULL
        );
        CREATE UNIQUE INDEX uq_ket_noi_mac_dinh ON ket_noi_ai (ma_ket_noi);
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
        CREATE TABLE trich_dan (
            ma_trich_dan INTEGER PRIMARY KEY,
            ma_tin INTEGER NOT NULL REFERENCES tin_nhan (ma_tin) ON DELETE CASCADE
        );
        CREATE TABLE doan_ma_da_gui (
            ma_doan INTEGER PRIMARY KEY,
            ma_tin INTEGER NOT NULL REFERENCES tin_nhan (ma_tin) ON DELETE CASCADE
        );
        CREATE TRIGGER trg_tin_nhan_lien_tuc BEFORE INSERT ON tin_nhan BEGIN SELECT 1; END;
        CREATE TRIGGER trg_trich_dan_vai_tro_i BEFORE INSERT ON trich_dan BEGIN SELECT 1; END;
        CREATE TRIGGER trg_trich_dan_vai_tro_u BEFORE UPDATE OF ma_tin ON trich_dan BEGIN SELECT 1; END;
        CREATE TRIGGER trg_doan_vai_tro_i BEFORE INSERT ON doan_ma_da_gui BEGIN SELECT 1; END;
        CREATE TRIGGER trg_doan_vai_tro_u BEFORE UPDATE OF ma_tin ON doan_ma_da_gui BEGIN SELECT 1; END;
        CREATE TRIGGER trg_tin_nhan_vai_tro_u BEFORE UPDATE OF vai_tro ON tin_nhan BEGIN SELECT 1; END;
        CREATE TRIGGER trg_doan_dong_y_i BEFORE INSERT ON doan_ma_da_gui BEGIN SELECT 1; END;
        CREATE TRIGGER trg_doan_dong_y_u BEFORE UPDATE OF ma_tin ON doan_ma_da_gui BEGIN SELECT 1; END;
        CREATE TABLE ai_theo_du_an (
            ma_du_an     TEXT    NOT NULL PRIMARY KEY REFERENCES du_an_da_mo (ma_du_an) ON DELETE CASCADE,
            bat          INTEGER NOT NULL DEFAULT 0 CHECK (bat IN (0, 1)),
            kieu_ket_noi TEXT    CHECK (kieu_ket_noi IS NULL OR kieu_ket_noi IN ('direct', 'app')),
            ten_model    TEXT    CHECK (ten_model IS NULL OR length(ten_model) <= 200)
        );
        """
    )
    c3.execute("INSERT INTO du_an_da_mo VALUES (?, '/repo/demo', 'demo', 'trong_du_an', 1234, 0)", (pid,))
    c3.execute("INSERT INTO ai_theo_du_an VALUES (?, 1, 'app', 'claude-sonnet')", (pid,))
    c3.execute("INSERT INTO ket_noi_ai VALUES (1, 'acp', 'Old')")
    c3.execute("INSERT INTO dong_y_gui_du_lieu VALUES (?, 1, 1234)", (pid,))
    c3.execute("INSERT INTO phien_chat VALUES (1, ?, 1)", (pid,))
    c3.execute("INSERT INTO tin_nhan VALUES (1, 1, 1, 'nguoi_dung')")
    c3.execute("INSERT INTO trich_dan VALUES (1, 1)")
    c3.execute("INSERT INTO doan_ma_da_gui VALUES (1, 1)")
    c3.commit()
    c3.close()

    c4 = open_app_db(v3_path)
    fresh = open_app_db(tmp_path / "fresh_v4.db")
    try:
        assert c4.execute("PRAGMA user_version").fetchone()[0] == APP_SCHEMA_VERSION == 9
        assert [tuple(r) for r in c4.execute("SELECT ma_du_an, ten FROM du_an_da_mo")] == [(pid, "demo")]
        assert [tuple(r) for r in c4.execute("SELECT ma_du_an, bat, kieu_ket_noi, ten_model FROM ai_theo_du_an")] == [
            (pid, 1, "app", "claude-sonnet")
        ]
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
        assert sorted(
            tuple(r)
            for r in c4.execute(
                "SELECT type, name FROM sqlite_master WHERE type IN ('trigger', 'index') AND sql IS NOT NULL"
            ).fetchall()
        ) == [
            ("index", "idx_bao_cao_ghim_du_an"),
            ("index", "idx_ghi_chu_neo_project"),
            ("index", "idx_hunk_da_doc_pr"),
            ("index", "idx_lo_trinh_hoc_project"),
            ("index", "idx_luat_kien_truc_project"),
            ("index", "idx_moc_vi_pham_project"),
            ("index", "idx_so_dieu_tra_project"),
        ]
        assert c4.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert c4.execute("PRAGMA foreign_key_check").fetchall() == []
        # Schema sau nâng cấp khớp tuyệt đối với app.sql v6 mới tinh.
        assert sorted(r[0] for r in c4.execute("SELECT type || ':' || name FROM sqlite_master WHERE sql IS NOT NULL")) == sorted(
            r[0] for r in fresh.execute("SELECT type || ':' || name FROM sqlite_master WHERE sql IS NOT NULL")
        )
    finally:
        c4.close()
        fresh.close()


def test_app_sql_design_and_engine_are_byte_identical_and_v4():
    design_app = REPO_ROOT / "design" / "database" / "app.sql"
    engine_sql = load_sql("app")
    assert design_app.read_text(encoding="utf-8") == engine_sql
    assert "PRAGMA user_version = 9;" in engine_sql
    for dead in ("ket_noi_ai", "dong_y_gui_du_lieu", "phien_chat", "tin_nhan", "trich_dan", "doan_ma_da_gui"):
        assert dead not in engine_sql


def test_design_kiem_thu_script_passes_all_checks():
    script = REPO_ROOT / "design" / "database" / "kiem_thu.py"
    proc = subprocess.run([sys.executable, "-X", "utf8", str(script)], capture_output=True, encoding="utf-8", check=False)
    assert proc.returncode == 0, (proc.stdout or "") + "\n" + (proc.stderr or "")
    assert "lỗi 0." in proc.stdout
    assert "== Graph chung ==" in proc.stdout


def test_contracts_index_options_declares_include_images():
    contracts = (REPO_ROOT / "packages" / "contracts" / "src" / "graph-types.ts").read_text(encoding="utf-8")
    assert "includeImages?: boolean" in contracts


def test_api_index_handles_include_images_and_persists_flag(api, tmp_path):
    root = tmp_path / "img_proj"
    root.mkdir()
    (root / "app.py").write_text("def run():\n    return 1\n", encoding="utf-8")
    (root / "diagram.png").write_bytes(TINY_PNG)

    opened = api.open(root)
    pid = opened["project_id"]

    r = api.post(f"/v1/projects/{pid}/index", json={"include_images": True})
    assert r.status_code == 202, r.text
    job = _wait_index(api, r.json()["job_id"])
    assert job["state"] == "done", job

    info = api.app.state.services.registry.get(pid)
    conn = open_graph_db(info.graph_db, read_only=True)
    try:
        files = {row[0] for row in conn.execute("SELECT duong_dan_tuong_doi FROM tep")}
        assert "diagram.png" in files
        gom_anh = conn.execute("SELECT gom_anh FROM lan_lap_chi_muc ORDER BY ma_lan DESC LIMIT 1").fetchone()[0]
        assert gom_anh == 1
    finally:
        conn.close()

    # Lần index lại không truyền include_images (None) phải giữ cờ gom_anh = 1.
    r2 = api.post(f"/v1/projects/{pid}/index", json={})
    assert r2.status_code == 202
    assert _wait_index(api, r2.json()["job_id"])["state"] == "done"
    conn = open_graph_db(info.graph_db, read_only=True)
    try:
        files = {row[0] for row in conn.execute("SELECT duong_dan_tuong_doi FROM tep")}
        assert "diagram.png" in files
    finally:
        conn.close()


def test_missing_psycopg_reports_friendly_error_and_tools_flag(api, tmp_path, monkeypatch):
    def missing_psycopg(_dsn):
        raise ImportError("No module named 'psycopg'")

    monkeypatch.setattr(extra_sources, "introspect_postgres", missing_psycopg)

    tools = api.get("/v1/tools").json()
    assert isinstance(tools.get("psycopg"), bool)

    root = tmp_path / "pg_missing_proj"
    root.mkdir()
    (root / "main.py").write_text("def start():\n    return True\n", encoding="utf-8")

    pid = api.open(root)["project_id"]
    secret_pw = "super-secret-pg-pass"
    r = api.post(
        f"/v1/projects/{pid}/index",
        json={"sources": {"postgres_dsn": f"postgresql://user:{secret_pw}@localhost/db"}},
    )
    assert r.status_code == 202, r.text
    job = _wait_index(api, r.json()["job_id"])
    assert job["state"] == "done", job

    info = api.app.state.services.registry.get(pid)
    conn = open_graph_db(info.graph_db, read_only=True)
    try:
        row = conn.execute(
            "SELECT l.chi_tiet FROM loi_phan_tich l JOIN tep t ON t.ma_tep = l.ma_tep"
            " WHERE t.duong_dan_tuong_doi = 'nguon://postgres'"
        ).fetchone()
        assert row is not None
        msg = row[0]
        assert "psycopg" in msg and "PostgreSQL" in msg
        assert "ImportError" not in msg and secret_pw not in msg
    finally:
        conn.close()
