"""Kiểm thử `AppPrefsStore` trên `app.db` v6: tuỳ chọn thẻ, báo cáo ghim, tiến độ học và di trú v5 → v6."""
from __future__ import annotations

import sqlite3
import uuid

import pytest

from nexgraph_engine.core.schema.db import APP_SCHEMA_VERSION, open_app_db
from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore, DEFAULT_PROJECT_ID
from nexgraph_engine.storage.store.projects import ProjectRegistry


def _pid() -> str:
    return str(uuid.uuid4())


def _create_v5_app_db(path) -> str:
    pid = _pid()
    conn = sqlite3.connect(path)
    conn.executescript(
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
    conn.execute("INSERT INTO du_an_da_mo VALUES (?, '/repo/demo', 'demo', 'trong_du_an', 1000, 0)", (pid,))
    conn.execute("INSERT INTO chu_thich_db VALUES (?, 'table_desc', 'public.orders', 'Đơn hàng', 1000)", (pid,))
    conn.commit()
    conn.close()
    return pid


def test_tab_prefs_crud_scoping_and_default(tmp_path):
    conn = open_app_db(tmp_path / "app.db")
    try:
        store = AppPrefsStore(conn)
        p1, p2 = _pid(), _pid()
        assert store.get_tab_prefs(p1) == []
        assert store.get_tab_prefs(DEFAULT_PROJECT_ID) == []

        items = [
            {"id": "overview", "pinned": True, "hidden": False, "order": 0},
            {"id": "api", "pinned": False, "hidden": True, "order": 1},
        ]
        saved = store.save_tab_prefs(p1, items)
        assert saved == items
        assert store.get_tab_prefs(p1) == items
        assert store.get_tab_prefs(p2) == []

        default_items = [{"id": "arch", "pinned": True, "hidden": False, "order": 0}]
        store.save_tab_prefs(DEFAULT_PROJECT_ID, default_items)
        assert store.get_tab_prefs(DEFAULT_PROJECT_ID) == default_items
        assert store.get_tab_prefs(p1) == items

        updated = [{"id": "api", "pinned": True, "hidden": False, "order": 0}]
        store.save_tab_prefs(p1, updated)
        assert store.get_tab_prefs(p1) == updated
    finally:
        conn.close()


@pytest.mark.parametrize(
    ("pid", "items"),
    [
        ("short", []),
        ("a" * 36, "not-a-list"),
        ("a" * 36, [{"id": "  ", "pinned": False, "hidden": False, "order": 0}]),
        ("a" * 36, [{"id": "arch", "pinned": False, "hidden": False, "order": 0}, {"id": "arch", "pinned": True, "hidden": False, "order": 1}]),
        ("a" * 36, [{"id": "arch", "pinned": 1, "hidden": False, "order": 0}]),
        ("a" * 36, [{"id": "arch", "pinned": False, "hidden": "no", "order": 0}]),
        ("a" * 36, [{"id": "arch", "pinned": False, "hidden": False, "order": True}]),
    ],
)
def test_tab_prefs_rejects_invalid_input(tmp_path, pid, items):
    conn = open_app_db(tmp_path / "app.db")
    try:
        store = AppPrefsStore(conn)
        with pytest.raises(ValueError):
            store.save_tab_prefs(pid, items)  # type: ignore[arg-type]
    finally:
        conn.close()


def test_pins_crud_ordering_scoping_and_validation(tmp_path):
    conn = open_app_db(tmp_path / "app.db")
    try:
        store = AppPrefsStore(conn)
        p1, p2 = _pid(), _pid()
        assert store.list_pins(p1) == []

        pin1 = store.add_pin(p1, "overview", "Tóm tắt dự án", "summary", {"files": 12})
        pin2 = store.add_pin(p1, "api", "Danh mục API", "table", {"rows": [{"path": "/orders"}]})
        pin_other = store.add_pin(p2, "c4", "C4", "diagram", {"mermaid": "graph TD; A-->B"})

        assert pin1["project_id"] == p1 and pin1["kind"] == "summary" and pin1["created_at"] > 0
        assert [p["id"] for p in store.list_pins(p1)] == [pin2["id"], pin1["id"]]
        assert [p["id"] for p in store.list_pins(p2)] == [pin_other["id"]]

        # Không thể xoá ghim của dự án khác
        assert store.delete_pin(p1, pin_other["id"]) is False
        assert len(store.list_pins(p2)) == 1

        assert store.delete_pin(p1, pin1["id"]) is True
        assert store.delete_pin(p1, pin1["id"]) is False
        assert [p["id"] for p in store.list_pins(p1)] == [pin2["id"]]

        for bad_args in [
            (DEFAULT_PROJECT_ID, "api", "Title", "table", {}),
            (p1, "   ", "Title", "table", {}),
            (p1, "api", "   ", "table", {}),
            (p1, "api", "Title", "chart", {}),
            (p1, "api", "Title", "table", ["not-dict"]),
        ]:
            with pytest.raises(ValueError):
                store.add_pin(*bad_args)  # type: ignore[arg-type]

        with pytest.raises(ValueError):
            store.delete_pin(p1, 0)
    finally:
        conn.close()


def test_study_progress_crud_and_validation(tmp_path):
    conn = open_app_db(tmp_path / "app.db")
    try:
        store = AppPrefsStore(conn)
        p1, p2 = _pid(), _pid()
        assert store.get_study_progress(p1) == []

        r1 = store.save_study_progress(p1, "stage-1", "dang_hoc", None)
        assert r1["status"] == "dang_hoc" and r1["quiz_score"] is None and r1["updated_at"] >= 0
        store.save_study_progress(p1, "stage-2", "da_hieu", 100)
        store.save_study_progress(p1, "stage-1", "da_hieu", 85)
        store.save_study_progress(p2, "stage-1", "chua_hoc", 0)

        p1_rows = store.get_study_progress(p1)
        assert [(r["stage_id"], r["status"], r["quiz_score"]) for r in p1_rows] == [
            ("stage-1", "da_hieu", 85),
            ("stage-2", "da_hieu", 100),
        ]
        assert [(r["stage_id"], r["status"], r["quiz_score"]) for r in store.get_study_progress(p2)] == [
            ("stage-1", "chua_hoc", 0),
        ]

        for bad in [
            ("short", "stage-1", "chua_hoc", None),
            (p1, "  ", "chua_hoc", None),
            (p1, "stage-1", "invalid", None),
            (p1, "stage-1", "da_hieu", -1),
            (p1, "stage-1", "da_hieu", 101),
            (p1, "stage-1", "da_hieu", True),
        ]:
            with pytest.raises(ValueError):
                store.save_study_progress(*bad)  # type: ignore[arg-type]
    finally:
        conn.close()


def test_store_works_without_row_factory_and_handles_readonly_v5(tmp_path):
    v5_db = tmp_path / "v5.db"
    pid = _create_v5_app_db(v5_db)

    # Kết nối chỉ đọc trước khi nâng cấp: trả về danh sách rỗng an toàn.
    ro = open_app_db(v5_db, read_only=True)
    try:
        ro_store = AppPrefsStore(ro)
        assert ro_store.get_tab_prefs(pid) == []
        assert ro_store.list_pins(pid) == []
        assert ro_store.get_study_progress(pid) == []
    finally:
        ro.close()

    # Mở đọc-ghi để nâng cấp v5 → v6 rồi kiểm tra với kết nối thuần không đặt row_factory.
    upgraded = open_app_db(v5_db)
    assert upgraded.execute("PRAGMA user_version").fetchone()[0] == APP_SCHEMA_VERSION == 6
    upgraded.close()

    raw = sqlite3.connect(v5_db)
    try:
        raw.execute("PRAGMA trusted_schema = OFF")
        raw.execute("PRAGMA foreign_keys = ON")
        store = AppPrefsStore(raw)
        store.save_tab_prefs(pid, [{"id": "arch", "pinned": True, "hidden": False, "order": 0}])
        pin = store.add_pin(pid, "overview", "Tổng quan", "metrics", {"loc": 100})
        store.save_study_progress(pid, "stage-0", "da_hieu", 90)
        assert len(store.get_tab_prefs(pid)) == 1
        assert store.list_pins(pid)[0]["id"] == pin["id"]
        assert store.get_study_progress(pid)[0]["quiz_score"] == 90
    finally:
        raw.close()


def test_prefs_pins_and_progress_survive_project_remove_and_reopen(tmp_path):
    appdata = tmp_path / "appdata"
    root = tmp_path / "repo"
    root.mkdir()
    reg = ProjectRegistry(appdata)
    info = reg.open_project(root)
    pid = info.project_id

    conn = open_app_db(appdata / "app.db")
    try:
        store = AppPrefsStore(conn)
        store.save_tab_prefs(pid, [{"id": "api", "pinned": True, "hidden": False, "order": 0}])
        store.add_pin(pid, "api", "Endpoints", "table", {"count": 4})
        store.save_study_progress(pid, "intro", "da_hieu", 100)
    finally:
        conn.close()

    assert reg.remove(pid) is True
    assert reg.open_project(root).project_id == pid

    conn2 = open_app_db(appdata / "app.db", read_only=True)
    try:
        store2 = AppPrefsStore(conn2)
        assert store2.get_tab_prefs(pid)[0]["id"] == "api"
        assert store2.list_pins(pid)[0]["title"] == "Endpoints"
        assert store2.get_study_progress(pid)[0]["quiz_score"] == 100
    finally:
        conn2.close()
