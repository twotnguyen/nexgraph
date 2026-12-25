"""Kiểm thử `AppPrefsStore` trên `app.db` v7: tuỳ chọn thẻ, báo cáo ghim, tiến độ học, lộ trình học (`lo_trinh_hoc`) và di trú v5 → v6 → v7."""
from __future__ import annotations

import sqlite3
import uuid

import pytest

from nexgraph_engine.core.schema.db import APP_SCHEMA_VERSION, load_sql, open_app_db
from nexgraph_engine.storage.store.app_prefs_store import (
    MAX_STAGE_ID,
    AppPrefsStore,
    ArchRuleConflictError,
    DEFAULT_PROJECT_ID,
    InvestigationConflictError,
    TrailConflictError,
)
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

    # Mở đọc-ghi để nâng cấp v5 → v9 rồi kiểm tra với kết nối thuần không đặt row_factory.
    upgraded = open_app_db(v5_db)
    assert upgraded.execute("PRAGMA user_version").fetchone()[0] == APP_SCHEMA_VERSION == 9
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


def _create_v6_app_db(path) -> str:
    pid = _pid()
    conn = sqlite3.connect(path)
    conn.executescript(
        """
        PRAGMA foreign_keys = ON;
        PRAGMA user_version = 6;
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
        CREATE TABLE tuy_chon_the (
            ma_du_an      TEXT    NOT NULL PRIMARY KEY CHECK (ma_du_an = '__default__' OR length(ma_du_an) = 36),
            cau_hinh_json TEXT    NOT NULL CHECK (json_valid(cau_hinh_json) AND json_type(cau_hinh_json) = 'array'),
            cap_nhat_luc  INTEGER NOT NULL CHECK (cap_nhat_luc >= 0)
        );
        CREATE TABLE bao_cao_ghim (
            id           INTEGER PRIMARY KEY,
            ma_du_an     TEXT    NOT NULL CHECK (length(ma_du_an) = 36),
            view_id      TEXT    NOT NULL CHECK (length(trim(view_id)) BETWEEN 1 AND 64),
            tieu_de      TEXT    NOT NULL CHECK (length(trim(tieu_de)) BETWEEN 1 AND 255),
            loai         TEXT    NOT NULL CHECK (loai IN ('summary', 'table', 'diagram', 'metrics', 'evidence')),
            du_lieu_json TEXT    NOT NULL CHECK (json_valid(du_lieu_json)),
            tao_luc      INTEGER NOT NULL CHECK (tao_luc >= 0)
        );
        CREATE INDEX idx_bao_cao_ghim_du_an ON bao_cao_ghim (ma_du_an, tao_luc DESC);
        CREATE TABLE tien_do_hoc (
            ma_du_an     TEXT    NOT NULL CHECK (length(ma_du_an) = 36),
            chang_id     TEXT    NOT NULL CHECK (length(trim(chang_id)) BETWEEN 1 AND 128),
            trang_thai   TEXT    NOT NULL CHECK (trang_thai IN ('chua_hoc', 'dang_hoc', 'da_hieu')),
            diem_quiz    INTEGER CHECK (diem_quiz IS NULL OR diem_quiz BETWEEN 0 AND 100),
            cap_nhat_luc INTEGER NOT NULL CHECK (cap_nhat_luc >= 0),
            PRIMARY KEY (ma_du_an, chang_id)
        );
        """
    )
    conn.execute("INSERT INTO du_an_da_mo VALUES (?, '/repo/v6', 'v6', 'trong_du_an', 100, 0)", (pid,))
    conn.execute("INSERT INTO tien_do_hoc VALUES (?, 'tong_quan', 'dang_hoc', 80, 100)", (pid,))
    conn.commit()
    conn.close()
    return pid


def test_app_v6_migrates_to_v7_matches_fresh_and_is_idempotent(tmp_path):
    v6_path = tmp_path / "v6.db"
    pid = _create_v6_app_db(v6_path)

    ro = open_app_db(v6_path, read_only=True)
    try:
        ro_store = AppPrefsStore(ro)
        assert ro_store.list_trails(pid) == []
        assert ro_store.get_trail(pid, "t1") is None
    finally:
        ro.close()

    upgraded = open_app_db(v6_path)
    fresh = open_app_db(tmp_path / "fresh_v7.db")
    try:
        assert upgraded.execute("PRAGMA user_version").fetchone()[0] == APP_SCHEMA_VERSION == 9
        assert upgraded.execute("PRAGMA trusted_schema").fetchone()[0] == 0
        assert upgraded.execute("PRAGMA foreign_keys").fetchone()[0] == 1
        assert upgraded.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert upgraded.execute("PRAGMA foreign_key_check").fetchall() == []
        assert [tuple(r) for r in upgraded.execute("SELECT ma_du_an, chang_id, trang_thai FROM tien_do_hoc")] == [
            (pid, "tong_quan", "dang_hoc")
        ]

        def shape(c):
            tables = sorted(
                r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
            )
            indexes = sorted(
                r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")
            )
            return {t: [tuple(r)[1:] for r in c.execute(f"PRAGMA table_info({t})")] for t in tables}, indexes

        assert shape(upgraded) == shape(fresh)
        sql_text = load_sql("app")
        assert "lo_trinh_hoc" in sql_text and "so_dieu_tra" in sql_text
    finally:
        upgraded.close()
        fresh.close()

    # Mở lại lần 2 không lỗi (luỹ đẳng)
    reopened = open_app_db(v6_path)
    try:
        assert reopened.execute("PRAGMA user_version").fetchone()[0] == 9
    finally:
        reopened.close()


def test_trails_crud_project_isolation_stage_limit_and_user_edit_guard(tmp_path):
    appdata = tmp_path / "appdata"
    reg = ProjectRegistry(appdata)
    root_a = tmp_path / "proj_a"
    root_b = tmp_path / "proj_b"
    root_a.mkdir()
    root_b.mkdir()
    p_a = reg.open_project(root_a).project_id
    p_b = reg.open_project(root_b).project_id

    conn = open_app_db(appdata / "app.db")
    try:
        store = AppPrefsStore(conn)
        assert MAX_STAGE_ID == 128

        # Hai dự án mở cùng tên bước giống nhau phải cô lập hoàn toàn theo project_id
        trail_a = store.save_trail(
            p_a,
            {
                "id": "trail-a",
                "title": "Đặt hàng",
                "steps": [
                    {"step_id": "s1", "order": 1, "title": "Bước 1", "file": "src/a.py", "name": "step_one", "notes": "Ghi chú A"},
                    {"step_id": "s2", "order": 2, "title": "Bước 2", "file": "src/b.py", "name": "step_two", "notes": ""},
                ],
                "current_step": 1,
                "path": ["s1", "s2"],
                "viewport": {"zoom": 1.25, "x": 10, "y": 20},
                "filters": {"kind": "all", "goal": "learn"},
                "anchors": [{"file": "src/a.py", "kind": "function", "name": "step_one", "content_digest": "abc"}],
                "notes": "Ghi chú chung A",
            },
        )
        trail_b = store.save_trail(
            p_b,
            {
                "id": "trail-b",
                "title": "Đặt hàng",
                "steps": [
                    {"step_id": "s1", "order": 1, "title": "Bước 1", "file": "src/a.py", "name": "step_one", "notes": "Ghi chú B"},
                ],
                "current_step": 0,
                "notes": "Ghi chú chung B",
            },
        )

        assert [t["id"] for t in store.list_trails(p_a)] == ["trail-a"]
        assert [t["id"] for t in store.list_trails(p_b)] == ["trail-b"]
        assert trail_b["project_id"] == p_b
        assert store.get_trail(p_a, "trail-b") is None
        assert store.delete_trail(p_a, "trail-b") is False

        # Không nhét JSON lộ trình vào tien_do_hoc.chang_id (giữ nguyên <= MAX_STAGE_ID = 128)
        store.save_study_progress(p_a, "tong_quan", "dang_hoc", 70)
        stage_ids = [r["stage_id"] for r in store.get_study_progress(p_a)]
        assert stage_ids == ["tong_quan"]
        assert all(len(sid) <= MAX_STAGE_ID and not sid.lstrip().startswith("{") for sid in stage_ids)

        # Không thể ghi đè lộ trình của dự án khác
        with pytest.raises(ValueError):
            store.save_trail(p_b, {"id": "trail-a", "title": "Hijack", "steps": []})

        # Bảo vệ chỉnh sửa người dùng mới hơn khi rebind/khôi phục tự động (is_user_edit=False)
        stale_base_ts = trail_a["user_edited_at"]
        user_updated = store.save_trail(
            p_a,
            {
                **trail_a,
                "title": "Đặt hàng (đã sửa tay)",
                "notes": "Ghi chú tay mới nhất",
                "steps": [
                    {**trail_a["steps"][0], "notes": "Ghi chú bước 1 mới"},
                    trail_a["steps"][1],
                ],
                "user_edited_at": stale_base_ts + 5000,
            },
            expected_revision=trail_a["revision"],
            is_user_edit=True,
        )
        assert user_updated["revision"] == 2

        # Một lần lưu tự động cũ (base_user_edited_at = stale_base_ts) cập nhật node_id mới nhưng KHÔNG được ghi đè ghi chú tay!
        auto_merged = store.save_trail(
            p_a,
            {
                "id": "trail-a",
                "title": "Tên cũ trước khi sửa",
                "notes": "Ghi chú cũ",
                "steps": [
                    {"step_id": "s1", "order": 1, "title": "Bước 1", "node_id": "src/a.py::step_one#function", "notes": "Ghi chú A"},
                    {"step_id": "s2", "order": 2, "title": "Bước 2", "node_id": "src/b.py::step_two#function", "notes": ""},
                ],
                "current_step": 0,
            },
            base_user_edited_at=stale_base_ts,
            is_user_edit=False,
        )
        assert auto_merged["title"] == "Đặt hàng (đã sửa tay)"
        assert auto_merged["notes"] == "Ghi chú tay mới nhất"
        assert auto_merged["steps"][0]["notes"] == "Ghi chú bước 1 mới"
        assert auto_merged["steps"][0]["node_id"] == "src/a.py::step_one#function"
        assert auto_merged["user_edited_at"] == user_updated["user_edited_at"]

        # Ghi tay dựa trên revision/user_edited_at cũ phải báo xung đột
        with pytest.raises(TrailConflictError):
            store.save_trail(
                p_a,
                {"id": "trail-a", "title": "Cũ", "steps": []},
                expected_revision=1,
                is_user_edit=True,
            )
        with pytest.raises(TrailConflictError):
            store.save_trail(
                p_a,
                {"id": "trail-a", "title": "Cũ", "steps": []},
                base_user_edited_at=stale_base_ts,
                is_user_edit=True,
            )
    finally:
        conn.close()

    # Gỡ dự án khỏi danh sách rồi mở lại vẫn giữ nguyên lộ trình
    assert reg.remove(p_a) is True
    assert reg.open_project(root_a).project_id == p_a
    conn2 = open_app_db(appdata / "app.db", read_only=True)
    try:
        store2 = AppPrefsStore(conn2)
        kept = store2.get_trail(p_a, "trail-a")
        assert kept is not None and kept["notes"] == "Ghi chú tay mới nhất"
        assert store2.get_trail(p_b, "trail-b") is not None
    finally:
        conn2.close()


def test_investigations_crud_revisions_optimistic_lock_and_isolation(tmp_path):
    appdata = tmp_path / "appdata"
    reg = ProjectRegistry(appdata)
    root_a = tmp_path / "inv_a"
    root_b = tmp_path / "inv_b"
    root_a.mkdir()
    root_b.mkdir()
    p_a = reg.open_project(root_a).project_id
    p_b = reg.open_project(root_b).project_id

    conn = open_app_db(appdata / "app.db")
    try:
        store = AppPrefsStore(conn)
        assert store.list_investigations(p_a) == []
        assert store.get_investigation(p_a, "missing") is None

        created = store.save_investigation(
            p_a,
            {
                "id": "inv-enroll",
                "title": "Dòng save có chứng minh đã ghi danh thành công không?",
                "question": "Dòng save có chứng minh đã ghi danh thành công không?",
                "hypothesis": "order.save() chỉ lưu đơn, chưa chứng minh ghi danh",
                "status": "open",
                "claims": [
                    {
                        "claim_id": "c-save",
                        "text": "Hàm lưu đơn bằng order.save()",
                        "role": "supporting",
                        "anchor_valid": True,
                        "claim_supported": True,
                        "citations": [{"file": "orders.py", "line": 2, "node_id": "orders.py::checkout#function"}],
                    },
                    {
                        "claim_id": "c-enroll",
                        "text": "Đã ghi danh thành công",
                        "role": "unknown",
                        "anchor_valid": True,
                        "claim_supported": False,
                        "citations": [{"file": "orders.py", "line": 2}],
                    },
                ],
                "evidence": [
                    {
                        "evidence_id": "ev-1",
                        "claim_id": "c-save",
                        "role": "supporting",
                        "file": "orders.py",
                        "line": 2,
                        "node_id": "orders.py::checkout#function",
                        "summary": "order.save()",
                    },
                    {
                        "evidence_id": "ev-2",
                        "claim_id": "c-enroll",
                        "role": "contradicting",
                        "file": "orders.py",
                        "line": 3,
                        "anchor": "orders.py:3",
                        "summary": "Chờ điều kiện PAID trước khi create_enrollment",
                    },
                ],
                "anchors": [{"file": "orders.py", "line": 2, "node_id": "orders.py::checkout#function"}],
            },
        )
        assert created["version"] == 1
        assert created["status"] == "open"
        assert created["revisions"] == []
        assert created["evidence"][1]["role"] == "contradicting"

        # Cô lập theo project_id: p_b không thấy hay xoá được sổ của p_a
        assert store.list_investigations(p_b) == []
        assert store.get_investigation(p_b, "inv-enroll") is None
        assert store.delete_investigation(p_b, "inv-enroll") is False
        with pytest.raises(ValueError):
            store.save_investigation(p_b, {"id": "inv-enroll", "title": "Hijack"})

        # Không được đóng trạng thái resolved/verified/closed khi thiếu bằng chứng ủng hộ hoặc còn phản bác/chưa rõ/câu hỏi mở
        for blocked_status in ("resolved", "verified", "closed"):
            with pytest.raises(ValueError):
                store.save_investigation(
                    p_a,
                    {**created, "status": blocked_status},
                    expected_version=1,
                )
        with pytest.raises(ValueError):
            store.save_investigation(
                p_a,
                {
                    "id": "inv-closed-empty",
                    "title": "Đóng khi chưa có bằng chứng",
                    "status": "closed",
                    "evidence": [],
                },
            )
        with pytest.raises(ValueError):
            store.save_investigation(
                p_a,
                {
                    "id": "inv-closed-open-q",
                    "title": "Đóng khi còn câu hỏi mở",
                    "status": "closed",
                    "evidence": [{"evidence_id": "e1", "role": "supporting", "file": "orders.py", "line": 2}],
                    "questions": [{"id": "q1", "text": "Còn mở", "open": True}],
                },
            )

        # Kiểm tra session_id lưu bền và từ chối giá trị không hợp lệ
        for bad_sid in ("", "   ", 123, "s" * 129):
            with pytest.raises(ValueError):
                store.save_investigation(
                    p_a,
                    {"id": "inv-bad-sid", "title": "Bad session", "session_id": bad_sid},
                )

        with_session = store.save_investigation(
            p_a,
            {"id": "inv-sess", "title": "Theo phiên A", "session_id": "session-alpha-1"},
        )
        assert with_session["session_id"] == "session-alpha-1"
        assert store.get_investigation(p_a, "inv-sess")["session_id"] == "session-alpha-1"
        assert any(
            it["id"] == "inv-sess" and it["session_id"] == "session-alpha-1"
            for it in store.list_investigations(p_a)
        )
        assert store.delete_investigation(p_a, "inv-sess") is True

        # Cập nhật hợp lệ sang inconclusive ghi lại cặp hiệu đính old <-> new
        updated = store.save_investigation(
            p_a,
            {
                **created,
                "status": "inconclusive",
                "notes": "Cần kiểm thêm nhánh PAID",
                "author": "reviewer",
            },
            expected_version=1,
        )
        assert updated["version"] == 2
        assert updated["status"] == "inconclusive"
        assert len(updated["revisions"]) == 1
        rev = updated["revisions"][0]
        assert rev["version"] == 2
        assert rev["author"] == "reviewer"
        assert rev["edited_at"] >= created["created_at"]
        assert rev["old"]["status"] == "open"
        assert rev["new"]["status"] == "inconclusive"
        assert rev["new"]["notes"] == "Cần kiểm thêm nhánh PAID"

        # Sửa dựa trên version cũ (1 != 2) phải ném InvestigationConflictError và giữ nguyên DB + bản nháp
        stale_draft = {**created, "title": "Bản nháp chưa lưu", "notes": "Draft giữ lại"}
        with pytest.raises(InvestigationConflictError) as exc_info:
            store.save_investigation(p_a, stale_draft, expected_version=1)
        assert exc_info.value.existing is not None
        assert exc_info.value.existing["version"] == 2
        assert exc_info.value.draft is not None
        assert exc_info.value.draft["title"] == "Bản nháp chưa lưu"
        assert store.get_investigation(p_a, "inv-enroll")["title"] == created["title"]

        # Đóng thành công sang resolved khi mọi nhận định/bằng chứng đều supporting
        resolved_inv = store.save_investigation(
            p_a,
            {
                "id": "inv-enroll",
                "title": created["title"],
                "question": created["question"],
                "status": "resolved",
                "claims": [
                    {
                        "claim_id": "c-save",
                        "text": "Hàm lưu đơn bằng order.save()",
                        "role": "supporting",
                        "anchor_valid": True,
                        "claim_supported": True,
                        "citations": [{"file": "orders.py", "line": 2}],
                    }
                ],
                "evidence": [
                    {
                        "evidence_id": "ev-1",
                        "role": "supporting",
                        "file": "orders.py",
                        "line": 2,
                    }
                ],
            },
            expected_version=2,
        )
        assert resolved_inv["version"] == 3
        assert resolved_inv["status"] == "resolved"
        assert len(resolved_inv["revisions"]) == 2
    finally:
        conn.close()

    # Bền qua gỡ/mở lại dự án
    assert reg.remove(p_a) is True
    assert reg.open_project(root_a).project_id == p_a
    ro = open_app_db(appdata / "app.db", read_only=True)
    try:
        ro_store = AppPrefsStore(ro)
        kept = ro_store.get_investigation(p_a, "inv-enroll")
        assert kept is not None
        assert kept["version"] == 3
        assert kept["status"] == "resolved"
        assert len(kept["revisions"]) == 2
    finally:
        ro.close()

    # Dữ liệu hoàn toàn nằm trong app.db, tách biệt hoàn toàn khỏi graph.db
    rw = open_app_db(appdata / "app.db")
    try:
        rw_store = AppPrefsStore(rw)
        assert rw_store.delete_investigation(p_a, "inv-enroll") is True
        assert rw_store.get_investigation(p_a, "inv-enroll") is None
    finally:
        rw.close()


def test_arch_rules_and_baselines_crud_validation_and_persistence(tmp_path):
    appdata = tmp_path / "appdata"
    reg = ProjectRegistry(appdata)
    root_a = tmp_path / "arch_a"
    root_b = tmp_path / "arch_b"
    root_a.mkdir()
    root_b.mkdir()
    p_a = reg.open_project(root_a).project_id
    p_b = reg.open_project(root_b).project_id

    conn = open_app_db(appdata / "app.db")
    try:
        store = AppPrefsStore(conn)
        assert store.get_arch_rules(p_a) is None
        assert store.list_arch_baselines(p_a) == []
        assert store.get_arch_baseline(p_a) is None

        rules_v1 = store.save_arch_rules(
            p_a,
            {
                "rules": [
                    {"id": "no-ui-db", "kind": "forbidden", "from": {"block": "UI"}, "to": {"block": "DB"}}
                ]
            },
        )
        assert rules_v1["project_id"] == p_a
        assert rules_v1["version"] == 1
        assert len(rules_v1["rule_set_hash"]) == 64
        assert store.get_arch_rules(p_a) == rules_v1
        assert store.get_arch_rules(p_b) is None
        assert store.delete_arch_rules(p_b, rules_v1["id"]) is False

        # Đổi luật -> tăng version và cập nhật rule_set_hash
        rules_v2 = store.save_arch_rules(
            p_a,
            {
                "rules": [
                    {"id": "no-ui-db", "kind": "forbidden", "from": {"block": "UI"}, "to": {"block": "DB"}},
                    {"id": "require-svc", "kind": "required", "module": {"path": "src/service/"}},
                ]
            },
            rule_id=rules_v1["id"],
            expected_version=1,
        )
        assert rules_v2["version"] == 2
        assert rules_v2["rule_set_hash"] != rules_v1["rule_set_hash"]

        with pytest.raises(ArchRuleConflictError):
            store.save_arch_rules(p_a, {"rules": []}, rule_id=rules_v1["id"], expected_version=1)
        with pytest.raises(ValueError):
            store.save_arch_rules(p_b, {"rules": []}, rule_id=rules_v1["id"])
        for bad_hash in ("short", "A" * 64, "g" * 64):
            with pytest.raises(ValueError):
                store.save_arch_rules(p_a, {"rules": []}, rule_set_hash=bad_hash)

        # Lưu mốc vi phạm đủ 3 cấp (file, folder, block)
        baseline = store.save_arch_baseline(
            p_a,
            {
                "id": "base-main",
                "rule_set_hash": rules_v2["rule_set_hash"],
                "scope": {"blocks": ["UI", "Service", "DB"]},
                "violations": [
                    {"granularity": "file", "stable_id": "src/ui/a.ts->src/db/x.ts"},
                    {"granularity": "folder", "stable_id": "src/ui->src/db"},
                    {"granularity": "block", "stable_id": "UI->DB"},
                ],
            },
        )
        assert baseline["project_id"] == p_a
        assert len(baseline["violations"]) == 3
        assert store.get_arch_baseline(p_a, "base-main") == baseline
        assert store.get_arch_baseline(p_a, rule_set_hash=rules_v2["rule_set_hash"], scope_digest=baseline["scope_digest"]) == baseline
        assert len(store.list_arch_baselines(p_a, rule_set_hash=rules_v2["rule_set_hash"])) == 1
        assert store.list_arch_baselines(p_b) == []

        for bad_baseline in (
            {"rule_set_hash": "BAD", "scope": {}, "violations": []},
            {"rule_set_hash": rules_v2["rule_set_hash"], "scope": [], "violations": []},
            {"rule_set_hash": rules_v2["rule_set_hash"], "scope": {}, "violations": "not-list"},
            {
                "rule_set_hash": rules_v2["rule_set_hash"],
                "scope": {},
                "violations": [{"granularity": "line", "stable_id": "x"}],
            },
            {
                "rule_set_hash": rules_v2["rule_set_hash"],
                "scope": {},
                "violations": [{"granularity": "file", "stable_id": "   "}],
            },
        ):
            with pytest.raises(ValueError):
                store.save_arch_baseline(p_a, bad_baseline)
    finally:
        conn.close()

    # Sống qua gỡ/mở lại dự án
    assert reg.remove(p_a) is True
    assert reg.open_project(root_a).project_id == p_a
    ro = open_app_db(appdata / "app.db", read_only=True)
    try:
        ro_store = AppPrefsStore(ro)
        assert ro_store.get_arch_rules(p_a)["version"] == 2
        assert ro_store.get_arch_baseline(p_a, "base-main") is not None
    finally:
        ro.close()

    rw = open_app_db(appdata / "app.db")
    try:
        assert AppPrefsStore(rw).delete_arch_rules(p_a) is True
        assert AppPrefsStore(rw).get_arch_rules(p_a) is None
    finally:
        rw.close()


def test_pr_read_hunks_crud_validation_idempotency_and_persistence(tmp_path):
    appdata = tmp_path / "appdata"
    reg = ProjectRegistry(appdata)
    root_a = tmp_path / "pr_a"
    root_b = tmp_path / "pr_b"
    root_a.mkdir()
    root_b.mkdir()
    p_a = reg.open_project(root_a).project_id
    p_b = reg.open_project(root_b).project_id

    base_sha = "a" * 40
    head_sha = "b" * 40
    head_sha_2 = "c" * 40
    digest_1 = "1" * 64
    digest_2 = "2" * 64

    conn = open_app_db(appdata / "app.db")
    try:
        store = AppPrefsStore(conn)
        assert store.list_read_pr_hunks(p_a) == []

        h1 = store.mark_pr_hunk_read(p_a, "owner/repo", base_sha, head_sha, "src/orders.ts", digest_1)
        h1_again = store.mark_pr_hunk_read(p_a, "owner/repo", base_sha, head_sha, "src/orders.ts", digest_1)
        assert h1["hunk_digest"] == digest_1
        assert h1_again["hunk_digest"] == digest_1 and h1_again["read_at"] >= h1["read_at"]
        assert len(store.list_read_pr_hunks(p_a, repo_key="owner/repo", base_sha=base_sha, head_sha=head_sha)) == 1

        store.mark_pr_hunk_read(p_a, "owner/repo", base_sha, head_sha, "src/auth.ts", digest_2)
        store.mark_pr_hunk_read(p_a, "owner/repo", base_sha, head_sha_2, "src/orders.ts", digest_1)
        assert len(store.list_read_pr_hunks(p_a, head_sha=head_sha)) == 2
        assert len(store.list_read_pr_hunks(p_a, file_path="src/orders.ts")) == 2
        assert store.list_read_pr_hunks(p_b) == []

        assert store.unmark_pr_hunk_read(p_b, "owner/repo", base_sha, head_sha, "src/orders.ts", digest_1) is False
        assert store.unmark_pr_hunk_read(p_a, "owner/repo", base_sha, head_sha, "src/orders.ts", digest_1) is True
        assert len(store.list_read_pr_hunks(p_a, head_sha=head_sha)) == 1

        for bad_call in (
            ("short", "owner/repo", base_sha, head_sha, "src/a.ts", digest_1),
            (p_a, "   ", base_sha, head_sha, "src/a.ts", digest_1),
            (p_a, "owner/repo", "short", head_sha, "src/a.ts", digest_1),
            (p_a, "owner/repo", base_sha, "Z" * 40, "src/a.ts", digest_1),
            (p_a, "owner/repo", base_sha, head_sha, "/abs/a.ts", digest_1),
            (p_a, "owner/repo", base_sha, head_sha, "src\\a.ts", digest_1),
            (p_a, "owner/repo", base_sha, head_sha, "../escape.ts", digest_1),
            (p_a, "owner/repo", base_sha, head_sha, "src/a.ts", "BAD"),
        ):
            with pytest.raises(ValueError):
                store.mark_pr_hunk_read(*bad_call)

        assert store.clear_read_pr_hunks(p_a, head_sha=head_sha) == 1
        assert len(store.list_read_pr_hunks(p_a)) == 1
    finally:
        conn.close()

    assert reg.remove(p_a) is True
    assert reg.open_project(root_a).project_id == p_a
    ro = open_app_db(appdata / "app.db", read_only=True)
    try:
        kept = AppPrefsStore(ro).list_read_pr_hunks(p_a)
        assert len(kept) == 1 and kept[0]["head_sha"] == head_sha_2
    finally:
        ro.close()
