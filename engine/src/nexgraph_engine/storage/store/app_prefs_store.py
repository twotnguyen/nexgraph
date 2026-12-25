"""Kho lưu trữ cá nhân trên `app.db` v7: tuỳ chọn thẻ (`tuy_chon_the`), báo cáo ghim (`bao_cao_ghim`), tiến độ học (`tien_do_hoc`) và lộ trình học (`lo_trinh_hoc`)."""
from __future__ import annotations

import json
import sqlite3
import time
import uuid
from typing import Any

DEFAULT_PROJECT_ID = "__default__"
PIN_KINDS = ("summary", "table", "diagram", "metrics", "evidence")
STUDY_STATUSES = ("chua_hoc", "dang_hoc", "da_hieu")

MAX_TAB_ID = 64
MAX_VIEW_ID = 64
MAX_PIN_TITLE = 255
MAX_STAGE_ID = 128
MAX_TRAIL_ID = 128
MAX_TRAIL_TITLE = 255


class TrailConflictError(ValueError):
    """Xung đột phiên bản hoặc chỉnh sửa mới hơn trên `lo_trinh_hoc`."""

    def __init__(self, message: str, *, existing: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.existing = existing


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

    # --- Lộ trình học bền vững (`lo_trinh_hoc`, G017 H02) --------------------------------
    @staticmethod
    def _normalize_trail_payload(raw: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(raw, dict):
            raise ValueError("Payload lộ trình phải là object")
        raw_steps = raw.get("steps") or []
        if not isinstance(raw_steps, list):
            raise ValueError("Danh sách bước lộ trình phải là mảng")
        steps: list[dict[str, Any]] = []
        for idx, item in enumerate(raw_steps, start=1):
            if not isinstance(item, dict):
                raise ValueError("Mỗi bước lộ trình phải là object")
            step_copy = dict(item)
            step_copy.setdefault("step_id", str(item.get("step_id") or f"step-{idx}"))
            step_copy["order"] = int(item.get("order") or idx)
            steps.append(step_copy)

        raw_path = raw.get("path")
        if raw_path is None:
            path_list = [str(s.get("node_id") or s.get("step_id") or s["order"]) for s in steps]
        elif isinstance(raw_path, list):
            path_list = [str(p) for p in raw_path]
        else:
            raise ValueError("path của lộ trình phải là mảng")

        viewport = raw.get("viewport") or {}
        if not isinstance(viewport, dict):
            raise ValueError("viewport phải là object")
        filters = raw.get("filters") or {}
        if not isinstance(filters, dict):
            raise ValueError("filters phải là object")

        raw_anchors = raw.get("anchors") or []
        if not isinstance(raw_anchors, list):
            raise ValueError("anchors phải là mảng")
        anchors = [dict(a) for a in raw_anchors if isinstance(a, dict)]

        notes = raw.get("notes")
        if notes is None:
            notes_str = ""
        elif isinstance(notes, str):
            notes_str = notes
        else:
            raise ValueError("notes phải là chuỗi")

        current_step = raw.get("current_step", 0)
        if isinstance(current_step, bool) or not isinstance(current_step, int) or current_step < 0:
            raise ValueError("current_step phải là số nguyên >= 0")

        return {
            "steps": steps,
            "current_step": current_step,
            "path": path_list,
            "viewport": dict(viewport),
            "filters": dict(filters),
            "anchors": anchors,
            "notes": notes_str,
        }

    @staticmethod
    def _trail_from_row(row: sqlite3.Row | tuple[Any, ...]) -> dict[str, Any]:
        payload = json.loads(row[3])
        return {
            "id": str(row[0]),
            "project_id": str(row[1]),
            "title": str(row[2]),
            "steps": list(payload.get("steps") or []),
            "current_step": int(payload.get("current_step") or 0),
            "path": list(payload.get("path") or []),
            "viewport": dict(payload.get("viewport") or {}),
            "filters": dict(payload.get("filters") or {}),
            "anchors": list(payload.get("anchors") or []),
            "notes": str(payload.get("notes") or ""),
            "revision": int(row[4]),
            "updated_at": int(row[5]),
            "user_edited_at": int(row[6]),
        }

    @staticmethod
    def _merge_preserving_user_edits(
        existing: dict[str, Any],
        incoming: dict[str, Any],
    ) -> dict[str, Any]:
        """Khi khôi phục/rebind tự động mà DB có chỉnh sửa người dùng mới hơn, giữ nguyên tiêu đề & ghi chú."""
        existing_steps_by_id = {
            str(s.get("step_id")): s
            for s in existing.get("steps") or []
            if isinstance(s, dict) and s.get("step_id")
        }
        merged_steps: list[dict[str, Any]] = []
        for idx, step in enumerate(incoming.get("steps") or []):
            sid = str(step.get("step_id") or "")
            old_step = existing_steps_by_id.get(sid)
            if old_step is None and idx < len(existing.get("steps") or []):
                old_step = existing["steps"][idx]
            merged = dict(step)
            if isinstance(old_step, dict):
                if "notes" in old_step and old_step.get("notes") is not None:
                    merged["notes"] = old_step["notes"]
                if isinstance(old_step.get("title"), str) and old_step["title"].strip():
                    merged["title"] = old_step["title"]
            merged_steps.append(merged)

        return {
            "steps": merged_steps,
            "current_step": existing.get("current_step", incoming.get("current_step", 0)),
            "path": incoming.get("path") or existing.get("path") or [],
            "viewport": existing.get("viewport") or incoming.get("viewport") or {},
            "filters": existing.get("filters") or incoming.get("filters") or {},
            "anchors": incoming.get("anchors") or existing.get("anchors") or [],
            "notes": existing.get("notes", ""),
        }

    def list_trails(self, project_id: str) -> list[dict[str, Any]]:
        pid = _validate_project_id(project_id)
        if not _has_table(self.conn, "lo_trinh_hoc"):
            return []
        rows = self.conn.execute(
            "SELECT id, project_id, title, payload_json, revision, updated_at, user_edited_at"
            " FROM lo_trinh_hoc WHERE project_id = ? ORDER BY updated_at DESC, id ASC",
            (pid,),
        ).fetchall()
        return [self._trail_from_row(r) for r in rows]

    def get_trail(self, project_id: str, trail_id: str) -> dict[str, Any] | None:
        pid = _validate_project_id(project_id)
        clean_id = _validate_non_empty_text(trail_id, "trail_id", MAX_TRAIL_ID)
        if not _has_table(self.conn, "lo_trinh_hoc"):
            return None
        row = self.conn.execute(
            "SELECT id, project_id, title, payload_json, revision, updated_at, user_edited_at"
            " FROM lo_trinh_hoc WHERE id = ? AND project_id = ?",
            (clean_id, pid),
        ).fetchone()
        return self._trail_from_row(row) if row is not None else None

    def save_trail(
        self,
        project_id: str,
        trail: dict[str, Any],
        *,
        expected_revision: int | None = None,
        base_user_edited_at: int | None = None,
        is_user_edit: bool = True,
    ) -> dict[str, Any]:
        pid = _validate_project_id(project_id)
        if not isinstance(trail, dict):
            raise ValueError("Lộ trình phải là object")
        raw_id = trail.get("id")
        clean_id = (
            _validate_non_empty_text(raw_id, "trail_id", MAX_TRAIL_ID)
            if raw_id is not None
            else f"trail-{uuid.uuid4().hex[:12]}"
        )
        clean_title = _validate_non_empty_text(trail.get("title"), "title", MAX_TRAIL_TITLE)
        normalized = self._normalize_trail_payload(trail)

        row = self.conn.execute(
            "SELECT id, project_id, title, payload_json, revision, updated_at, user_edited_at"
            " FROM lo_trinh_hoc WHERE id = ?",
            (clean_id,),
        ).fetchone()
        now_ms = _now_ms()

        if row is not None:
            if str(row[1]) != pid:
                raise ValueError(f"Lộ trình {clean_id!r} thuộc về dự án khác")
            existing = self._trail_from_row(row)
            existing_rev = existing["revision"]
            existing_user_edited_at = existing["user_edited_at"]

            if expected_revision is not None and existing_rev != expected_revision:
                raise TrailConflictError(
                    f"Lộ trình đã thay đổi (revision={existing_rev}, expected={expected_revision})",
                    existing=existing,
                )

            if is_user_edit:
                if base_user_edited_at is not None and existing_user_edited_at > base_user_edited_at:
                    raise TrailConflictError(
                        "Không thể ghi đè chỉnh sửa mới hơn của người dùng",
                        existing=existing,
                    )
                next_user_edited_at = max(now_ms, existing_user_edited_at)
                if isinstance(trail.get("user_edited_at"), int) and not isinstance(trail.get("user_edited_at"), bool):
                    next_user_edited_at = max(next_user_edited_at, int(trail["user_edited_at"]))
            else:
                if base_user_edited_at is None or existing_user_edited_at > base_user_edited_at:
                    clean_title = existing["title"]
                    normalized = self._merge_preserving_user_edits(existing, normalized)
                next_user_edited_at = existing_user_edited_at

            next_rev = existing_rev + 1
            payload_str = json.dumps(normalized, ensure_ascii=False, allow_nan=False)
            self.conn.execute(
                "UPDATE lo_trinh_hoc SET title = ?, payload_json = ?, revision = ?, updated_at = ?, user_edited_at = ?"
                " WHERE id = ? AND project_id = ?",
                (clean_title, payload_str, next_rev, now_ms, next_user_edited_at, clean_id, pid),
            )
            self.conn.commit()
            return self._trail_from_row(
                (clean_id, pid, clean_title, payload_str, next_rev, now_ms, next_user_edited_at)
            )

        if expected_revision is not None and expected_revision > 0:
            raise TrailConflictError(f"Không tìm thấy lộ trình {clean_id!r} để cập nhật", existing=None)

        raw_user_ts = trail.get("user_edited_at")
        if isinstance(raw_user_ts, int) and not isinstance(raw_user_ts, bool) and raw_user_ts >= 0:
            user_edited_at = raw_user_ts
        else:
            user_edited_at = now_ms
        payload_str = json.dumps(normalized, ensure_ascii=False, allow_nan=False)
        self.conn.execute(
            "INSERT INTO lo_trinh_hoc (id, project_id, title, payload_json, revision, updated_at, user_edited_at)"
            " VALUES (?, ?, ?, ?, 1, ?, ?)",
            (clean_id, pid, clean_title, payload_str, now_ms, user_edited_at),
        )
        self.conn.commit()
        return self._trail_from_row(
            (clean_id, pid, clean_title, payload_str, 1, now_ms, user_edited_at)
        )

    def delete_trail(self, project_id: str, trail_id: str) -> bool:
        pid = _validate_project_id(project_id)
        clean_id = _validate_non_empty_text(trail_id, "trail_id", MAX_TRAIL_ID)
        if not _has_table(self.conn, "lo_trinh_hoc"):
            return False
        cur = self.conn.execute(
            "DELETE FROM lo_trinh_hoc WHERE id = ? AND project_id = ?",
            (clean_id, pid),
        )
        self.conn.commit()
        return cur.rowcount == 1
