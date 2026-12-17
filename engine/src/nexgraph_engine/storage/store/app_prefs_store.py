"""Kho lưu trữ cá nhân trên `app.db` v6: tuỳ chọn thẻ (`tuy_chon_the`), báo cáo ghim (`bao_cao_ghim`), tiến độ học (`tien_do_hoc`)."""
from __future__ import annotations

import json
import sqlite3
import time
from typing import Any

DEFAULT_PROJECT_ID = "__default__"
PIN_KINDS = ("summary", "table", "diagram", "metrics", "evidence")
STUDY_STATUSES = ("chua_hoc", "dang_hoc", "da_hieu")

MAX_TAB_ID = 64
MAX_VIEW_ID = 64
MAX_PIN_TITLE = 255
MAX_STAGE_ID = 128


def _now_ms() -> int:
    return time.time_ns() // 1_000_000


def _has_table(conn: sqlite3.Connection, name: str) -> bool:
    return (
        conn.execute(
            "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?",
            (name,),
        ).fetchone()
        is not None
    )


def _validate_project_id(project_id: str, *, allow_default: bool = False) -> str:
    if not isinstance(project_id, str):
        raise ValueError("Mã dự án phải là chuỗi")
    if allow_default and project_id == DEFAULT_PROJECT_ID:
        return project_id
    if len(project_id) != 36 or any(ch.isspace() for ch in project_id):
        raise ValueError(f"Mã dự án không hợp lệ: {project_id!r}")
    return project_id


def _validate_non_empty_text(value: object, label: str, max_len: int) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{label} phải là chuỗi")
    cleaned = value.strip()
    if not 1 <= len(cleaned) <= max_len:
        raise ValueError(f"{label} phải dài 1 đến {max_len} ký tự")
    return cleaned


def _normalize_tab_items(items: object) -> list[dict[str, Any]]:
    if not isinstance(items, (list, tuple)):
        raise ValueError("Danh sách tuỳ chọn thẻ phải là mảng")
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in items:
        if not isinstance(raw, dict):
            raise ValueError("Mỗi phần tử tuỳ chọn thẻ phải là object")
        tab_id = _validate_non_empty_text(raw.get("id"), "Mã thẻ", MAX_TAB_ID)
        if tab_id in seen:
            raise ValueError(f"Trùng mã thẻ: {tab_id!r}")
        seen.add(tab_id)
        pinned = raw.get("pinned")
        hidden = raw.get("hidden")
        order = raw.get("order")
        if not isinstance(pinned, bool):
            raise ValueError(f"pinned của thẻ {tab_id!r} phải là boolean")
        if not isinstance(hidden, bool):
            raise ValueError(f"hidden của thẻ {tab_id!r} phải là boolean")
        if not isinstance(order, int) or isinstance(order, bool):
            raise ValueError(f"order của thẻ {tab_id!r} phải là số nguyên")
        out.append({"id": tab_id, "pinned": pinned, "hidden": hidden, "order": order})
    return out


class AppPrefsStore:
    """Đọc/ghi tuỳ chọn thẻ, báo cáo ghim và tiến độ học trên kết nối `app.db`."""

    def __init__(self, conn: sqlite3.Connection) -> None:
        self.conn = conn

    # --- Tuỳ chọn thẻ workspace (`tuy_chon_the`) -------------------------------------
    def get_tab_prefs(self, project_id: str) -> list[dict[str, Any]]:
        pid = _validate_project_id(project_id, allow_default=True)
        if not _has_table(self.conn, "tuy_chon_the"):
            return []
        row = self.conn.execute(
            "SELECT cau_hinh_json FROM tuy_chon_the WHERE ma_du_an = ?",
            (pid,),
        ).fetchone()
        if row is None:
            return []
        raw_items = json.loads(row[0])
        return [
            {
                "id": str(item["id"]),
                "pinned": bool(item["pinned"]),
                "hidden": bool(item["hidden"]),
                "order": int(item["order"]),
            }
            for item in raw_items
        ]

    def save_tab_prefs(self, project_id: str, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        pid = _validate_project_id(project_id, allow_default=True)
        normalized = _normalize_tab_items(items)
        payload = json.dumps(normalized, ensure_ascii=False, allow_nan=False)
        now_ms = _now_ms()
        self.conn.execute(
            "INSERT INTO tuy_chon_the (ma_du_an, cau_hinh_json, cap_nhat_luc) VALUES (?, ?, ?)"
            " ON CONFLICT (ma_du_an) DO UPDATE SET"
            " cau_hinh_json = excluded.cau_hinh_json, cap_nhat_luc = excluded.cap_nhat_luc",
            (pid, payload, now_ms),
        )
        self.conn.commit()
        return normalized

    # --- Báo cáo ghim (`bao_cao_ghim`) -----------------------------------------------
    def list_pins(self, project_id: str) -> list[dict[str, Any]]:
        pid = _validate_project_id(project_id)
        if not _has_table(self.conn, "bao_cao_ghim"):
            return []
        rows = self.conn.execute(
            "SELECT id, ma_du_an, view_id, tieu_de, loai, du_lieu_json, tao_luc"
            " FROM bao_cao_ghim WHERE ma_du_an = ? ORDER BY tao_luc DESC, id DESC",
            (pid,),
        ).fetchall()
        return [
            {
                "id": int(r[0]),
                "project_id": str(r[1]),
                "view_id": str(r[2]),
                "title": str(r[3]),
                "kind": str(r[4]),
                "data": json.loads(r[5]),
                "created_at": int(r[6]),
            }
            for r in rows
        ]

    def add_pin(
        self,
        project_id: str,
        view_id: str,
        title: str,
        kind: str,
        data: dict[str, Any],
    ) -> dict[str, Any]:
        pid = _validate_project_id(project_id)
        clean_view = _validate_non_empty_text(view_id, "view_id", MAX_VIEW_ID)
        clean_title = _validate_non_empty_text(title, "title", MAX_PIN_TITLE)
        if kind not in PIN_KINDS:
            raise ValueError(f"Loại ghim báo cáo không hợp lệ: {kind!r}")
        if not isinstance(data, dict):
            raise ValueError("Dữ liệu ghim báo cáo phải là object JSON")
        try:
            payload = json.dumps(data, ensure_ascii=False, allow_nan=False)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"Dữ liệu ghim báo cáo không tuần tự hoá JSON được: {exc}") from exc
        now_ms = _now_ms()
        cur = self.conn.execute(
            "INSERT INTO bao_cao_ghim (ma_du_an, view_id, tieu_de, loai, du_lieu_json, tao_luc)"
            " VALUES (?, ?, ?, ?, ?, ?)",
            (pid, clean_view, clean_title, kind, payload, now_ms),
        )
        pin_id = cur.lastrowid
        if pin_id is None:
            raise RuntimeError("SQLite không trả về id sau khi chèn bao_cao_ghim")
        self.conn.commit()
        return {
            "id": int(pin_id),
            "project_id": pid,
            "view_id": clean_view,
            "title": clean_title,
            "kind": kind,
            "data": json.loads(payload),
            "created_at": now_ms,
        }

    def delete_pin(self, project_id: str, pin_id: int) -> bool:
        pid = _validate_project_id(project_id)
        if not isinstance(pin_id, int) or isinstance(pin_id, bool) or pin_id < 1:
            raise ValueError(f"pin_id không hợp lệ: {pin_id!r}")
        if not _has_table(self.conn, "bao_cao_ghim"):
            return False
        cur = self.conn.execute(
            "DELETE FROM bao_cao_ghim WHERE id = ? AND ma_du_an = ?",
            (pin_id, pid),
        )
        self.conn.commit()
        return cur.rowcount == 1

    # --- Tiến độ học dự án (`tien_do_hoc`) -------------------------------------------
    def get_study_progress(self, project_id: str) -> list[dict[str, Any]]:
        pid = _validate_project_id(project_id)
        if not _has_table(self.conn, "tien_do_hoc"):
            return []
        rows = self.conn.execute(
            "SELECT ma_du_an, chang_id, trang_thai, diem_quiz, cap_nhat_luc"
            " FROM tien_do_hoc WHERE ma_du_an = ? ORDER BY chang_id",
            (pid,),
        ).fetchall()
        return [
            {
                "project_id": str(r[0]),
                "stage_id": str(r[1]),
                "status": str(r[2]),
                "quiz_score": int(r[3]) if r[3] is not None else None,
                "updated_at": int(r[4]),
            }
            for r in rows
        ]

    def save_study_progress(
        self,
        project_id: str,
        stage_id: str,
        status: str,
        quiz_score: int | None = None,
    ) -> dict[str, Any]:
        pid = _validate_project_id(project_id)
        clean_stage = _validate_non_empty_text(stage_id, "stage_id", MAX_STAGE_ID)
        if status not in STUDY_STATUSES:
            raise ValueError(f"Trạng thái học không hợp lệ: {status!r}")
        if quiz_score is not None and (
            not isinstance(quiz_score, int) or isinstance(quiz_score, bool) or not 0 <= quiz_score <= 100
        ):
            raise ValueError("quiz_score phải là số nguyên từ 0 đến 100 hoặc None")
        now_ms = _now_ms()
        self.conn.execute(
            "INSERT INTO tien_do_hoc (ma_du_an, chang_id, trang_thai, diem_quiz, cap_nhat_luc)"
            " VALUES (?, ?, ?, ?, ?)"
            " ON CONFLICT (ma_du_an, chang_id) DO UPDATE SET"
            " trang_thai = excluded.trang_thai, diem_quiz = excluded.diem_quiz, cap_nhat_luc = excluded.cap_nhat_luc",
            (pid, clean_stage, status, quiz_score, now_ms),
        )
        self.conn.commit()
        return {
            "project_id": pid,
            "stage_id": clean_stage,
            "status": status,
            "quiz_score": quiz_score,
            "updated_at": now_ms,
        }
