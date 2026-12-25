"""Kho lưu trữ cá nhân trên `app.db` v9: tuỳ chọn thẻ (`tuy_chon_the`), báo cáo ghim (`bao_cao_ghim`), tiến độ học (`tien_do_hoc`), lộ trình học (`lo_trinh_hoc`), sổ điều tra (`so_dieu_tra`), ghi chú neo (`ghi_chu_neo`), luật kiến trúc (`luat_kien_truc`), mốc vi phạm (`moc_vi_pham_kien_truc`) và hunk PR đã đọc (`hunk_da_doc`)."""
from __future__ import annotations

import hashlib
import json
from pathlib import PurePosixPath
import re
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
MAX_INVESTIGATION_ID = 128
MAX_INVESTIGATION_TITLE = 255
MAX_INVESTIGATION_SESSION_ID = 128
MAX_INVESTIGATION_REVISIONS = 200
MAX_ANNOTATION_ID = 128
MAX_ANNOTATION_REL_PATH = 1024
MAX_ANNOTATION_BODY = 8000
ANNOTATION_AUTHORS = ("user", "nex_pinned")
ANNOTATION_REBIND_STATUSES = ("bound", "ambiguous", "unbound")
MAX_ARCH_RULE_ID = 128
MAX_ARCH_BASELINE_ID = 128
MAX_PR_REPO_KEY = 255
MAX_PR_FILE_PATH = 1024
ARCH_BASELINE_GRANULARITIES = ("file", "folder", "block")
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
_GIT_SHA_RE = re.compile(r"^[0-9a-f]{40,64}$")
INVESTIGATION_ROLES = ("supporting", "contradicting", "unknown")
INVESTIGATION_STATUSES = ("open", "inconclusive", "resolved", "verified", "closed")
_DB_INVESTIGATION_STATUS_MAP = {
    "open": "open",
    "inconclusive": "inconclusive",
    "resolved": "verified",
    "verified": "verified",
    "closed": "closed",
}


class TrailConflictError(ValueError):
    """Xung đột phiên bản hoặc chỉnh sửa mới hơn trên `lo_trinh_hoc`."""

    def __init__(self, message: str, *, existing: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.existing = existing


class InvestigationConflictError(ValueError):
    """Xung đột phiên bản (`version`) khi cập nhật sổ điều tra `so_dieu_tra`."""

    def __init__(
        self,
        message: str,
        *,
        existing: dict[str, Any] | None = None,
        draft: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.existing = existing
        self.draft = draft


class ArchRuleConflictError(ValueError):
    """Xung đột phiên bản (`version`) khi cập nhật tập luật kiến trúc `luat_kien_truc`."""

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

    # --- Sổ điều tra bền vững (`so_dieu_tra`, G018 H09) -------------------------------
    @staticmethod
    def _parse_inv_anchor_str(raw_text: str) -> dict[str, Any]:
        text = raw_text.strip()
        if not text:
            raise ValueError("Neo điều tra không được rỗng")
        file_part, sep, line_part = text.rpartition(":")
        line_val: int | None = None
        file_val: str | None = text.replace("\\", "/")
        if sep and line_part.isdigit():
            line_val = max(1, int(line_part))
            file_val = file_part.replace("\\", "/").lstrip("/") or None
        return {
            "file": file_val,
            "line": line_val,
            "node_id": None,
            "anchor": text,
        }

    @staticmethod
    def _optional_pos_int(value: object, field_name: str) -> int | None:
        if value is None:
            return None
        if isinstance(value, bool) or not isinstance(value, int) or value < 1:
            raise ValueError(f"{field_name} của neo điều tra phải là số nguyên >= 1")
        return int(value)

    @staticmethod
    def _optional_clean_str(value: object, field_name: str, *, normalize_path: bool = False) -> str | None:
        if value is None:
            return None
        if not isinstance(value, str):
            raise ValueError(f"{field_name} của neo điều tra phải là chuỗi")
        cleaned = value.strip()
        if normalize_path:
            cleaned = cleaned.replace("\\", "/").lstrip("/")
        return cleaned or None

    @staticmethod
    def _normalize_inv_anchor(raw: object) -> dict[str, Any]:
        if isinstance(raw, str):
            return AppPrefsStore._parse_inv_anchor_str(raw)
        if not isinstance(raw, dict):
            raise ValueError("Neo điều tra phải là object hoặc chuỗi")

        out: dict[str, Any] = {
            "file": AppPrefsStore._optional_clean_str(raw.get("file"), "file", normalize_path=True),
            "line": AppPrefsStore._optional_pos_int(raw.get("line"), "line"),
            "node_id": AppPrefsStore._optional_clean_str(raw.get("node_id"), "node_id"),
        }
        end_line = AppPrefsStore._optional_pos_int(raw.get("end_line"), "end_line")
        if end_line is not None:
            out["end_line"] = end_line

        raw_anchor = raw.get("anchor")
        if isinstance(raw_anchor, dict):
            nested = AppPrefsStore._normalize_inv_anchor(raw_anchor)
            out["file"] = out["file"] or nested.get("file")
            if out["line"] is None:
                out["line"] = nested.get("line")
            out["node_id"] = out["node_id"] or nested.get("node_id")
            out["anchor"] = dict(raw_anchor)
        elif isinstance(raw_anchor, str):
            out["anchor"] = raw_anchor.strip() or None
        elif raw_anchor is not None:
            raise ValueError("anchor của neo điều tra phải là chuỗi hoặc object")
        elif out["file"] and out["line"] is not None:
            out["anchor"] = f"{out['file']}:{out['line']}"
        else:
            out["anchor"] = out["file"] or out["node_id"]

        for opt_key in ("label", "content_digest", "kind", "name"):
            if raw.get(opt_key) is not None:
                out[opt_key] = raw[opt_key]
        return out

    @staticmethod
    def _normalize_inv_claim(raw: object, idx: int) -> dict[str, Any]:
        if not isinstance(raw, dict):
            raise ValueError("Mỗi nhận định điều tra phải là object")
        cid = str(raw.get("claim_id") or raw.get("id") or f"claim-{idx}").strip()
        if not cid:
            raise ValueError("claim_id không được rỗng")
        text = str(raw.get("text") or raw.get("claim") or "").strip()
        role = str(raw.get("role") or raw.get("claim_role") or "unknown").strip()
        if role not in INVESTIGATION_ROLES:
            raise ValueError(f"Vai trò nhận định không hợp lệ: {role!r}")

        raw_cits = raw.get("citations") or []
        if not isinstance(raw_cits, list):
            raise ValueError("citations của nhận định phải là mảng")
        citations = [AppPrefsStore._normalize_inv_anchor(c) for c in raw_cits]

        raw_ev_ids = raw.get("evidence_ids") or []
        if not isinstance(raw_ev_ids, list):
            raise ValueError("evidence_ids của nhận định phải là mảng")
        evidence_ids = [str(eid).strip() for eid in raw_ev_ids if str(eid).strip()]

        anchor_valid = raw.get("anchor_valid")
        if anchor_valid is not None and not isinstance(anchor_valid, bool):
            raise ValueError("anchor_valid phải là boolean hoặc None")
        claim_supported = raw.get("claim_supported")
        if claim_supported is not None and not isinstance(claim_supported, bool):
            raise ValueError("claim_supported phải là boolean hoặc None")

        return {
            "claim_id": cid,
            "text": text,
            "role": role,
            "anchor_valid": anchor_valid,
            "claim_supported": claim_supported,
            "citations": citations,
            "evidence_ids": evidence_ids,
            "notes": str(raw.get("notes") or ""),
        }

    @staticmethod
    def _normalize_inv_evidence(raw: object, idx: int) -> dict[str, Any]:
        if not isinstance(raw, dict):
            raise ValueError("Mỗi bằng chứng điều tra phải là object")
        ev_id = str(raw.get("evidence_id") or raw.get("id") or f"ev-{idx}").strip()
        if not ev_id:
            raise ValueError("evidence_id không được rỗng")
        role = str(raw.get("role") or "unknown").strip()
        if role not in INVESTIGATION_ROLES:
            raise ValueError(f"Vai trò bằng chứng không hợp lệ: {role!r}")

        anchor_norm = AppPrefsStore._normalize_inv_anchor(raw)
        claim_id = raw.get("claim_id")
        clean_claim_id = str(claim_id).strip() if isinstance(claim_id, str) and claim_id.strip() else None
        summary = str(raw.get("summary") or raw.get("note") or raw.get("text") or "").strip()
        out: dict[str, Any] = {
            "evidence_id": ev_id,
            "claim_id": clean_claim_id,
            "role": role,
            "file": anchor_norm.get("file"),
            "line": anchor_norm.get("line"),
            "node_id": anchor_norm.get("node_id"),
            "anchor": anchor_norm.get("anchor"),
            "summary": summary,
        }
        if "end_line" in anchor_norm:
            out["end_line"] = anchor_norm["end_line"]
        if "label" in anchor_norm:
            out["label"] = anchor_norm["label"]
        return out

    @staticmethod
    def _normalize_inv_revisions(raw: object) -> list[dict[str, Any]]:
        if raw is None:
            return []
        if not isinstance(raw, list):
            raise ValueError("revisions phải là mảng")
        out: list[dict[str, Any]] = []
        for idx, item in enumerate(raw, start=1):
            if not isinstance(item, dict):
                raise ValueError("Mỗi mục hiệu đính phải là object")
            edited_at = item.get("edited_at", 0)
            if isinstance(edited_at, bool) or not isinstance(edited_at, int) or edited_at < 0:
                raise ValueError("edited_at của hiệu đính phải là số nguyên >= 0")
            author = str(item.get("author") or "user").strip() or "user"
            ver = item.get("version", idx)
            if isinstance(ver, bool) or not isinstance(ver, int) or ver < 1:
                ver = idx
            out.append({
                "version": ver,
                "old": item.get("old"),
                "new": item.get("new"),
                "edited_at": edited_at,
                "author": author,
            })
        return out[-MAX_INVESTIGATION_REVISIONS:]

    @staticmethod
    def _normalize_investigation_payload(
        raw: dict[str, Any],
        *,
        clean_title: str,
        public_status: str,
    ) -> dict[str, Any]:
        question = raw.get("question")
        question_str = clean_title if question is None else str(question).strip()
        if not question_str:
            question_str = clean_title

        hypothesis = raw.get("hypothesis")
        if hypothesis is None:
            hypothesis_str = ""
        elif isinstance(hypothesis, str):
            hypothesis_str = hypothesis.strip()
        else:
            raise ValueError("hypothesis phải là chuỗi")

        raw_claims = raw.get("claims") or []
        if not isinstance(raw_claims, list):
            raise ValueError("claims phải là mảng")
        claims = [AppPrefsStore._normalize_inv_claim(c, i) for i, c in enumerate(raw_claims, start=1)]

        raw_evidence = raw.get("evidence") or []
        if not isinstance(raw_evidence, list):
            raise ValueError("evidence phải là mảng")
        evidence = [AppPrefsStore._normalize_inv_evidence(e, i) for i, e in enumerate(raw_evidence, start=1)]

        raw_anchors = raw.get("anchors") or []
        if not isinstance(raw_anchors, list):
            raise ValueError("anchors phải là mảng")
        anchors = [AppPrefsStore._normalize_inv_anchor(a) for a in raw_anchors]

        revisions = AppPrefsStore._normalize_inv_revisions(raw.get("revisions"))

        shared = raw.get("shared", True)
        if not isinstance(shared, bool):
            raise ValueError("shared phải là boolean")

        notes = raw.get("notes")
        if notes is None:
            notes_str = ""
        elif isinstance(notes, str):
            notes_str = notes
        else:
            raise ValueError("notes phải là chuỗi")

        raw_session_id = raw.get("session_id")
        if raw_session_id is None:
            session_id_val: str | None = None
        elif isinstance(raw_session_id, str):
            session_id_val = _validate_non_empty_text(raw_session_id, "session_id", MAX_INVESTIGATION_SESSION_ID)
        else:
            raise ValueError("session_id phải là chuỗi")

        if public_status in ("resolved", "verified", "closed"):
            roles = [c["role"] for c in claims] + [e["role"] for e in evidence]
            sup_count = sum(1 for r in roles if r == "supporting")
            con_count = sum(1 for r in roles if r == "contradicting")
            unk_count = sum(1 for r in roles if r == "unknown")
            has_open_q = bool(raw.get("open_questions")) or any(
                isinstance(q, dict) and q.get("open", True)
                for q in (raw.get("questions") or [])
            )
            has_unproven_claim = any(c.get("claim_supported") is False for c in claims)
            if sup_count == 0 or con_count > 0 or unk_count > 0 or has_open_q or has_unproven_claim:
                raise ValueError(
                    "Không thể đóng trạng thái đã xác minh/kết thúc khi thiếu bằng chứng ủng hộ "
                    "hoặc còn câu hỏi mở, nhận định phản bác/chưa rõ"
                )

        return {
            "question": question_str,
            "hypothesis": hypothesis_str,
            "display_status": public_status,
            "claims": claims,
            "evidence": evidence,
            "anchors": anchors,
            "revisions": revisions,
            "shared": shared,
            "notes": notes_str,
            "session_id": session_id_val,
        }

    @staticmethod
    def _investigation_snapshot(
        *,
        title: str,
        question: str,
        hypothesis: str,
        status: str,
        claims: list[dict[str, Any]],
        evidence: list[dict[str, Any]],
        anchors: list[dict[str, Any]],
        notes: str,
    ) -> dict[str, Any]:
        return {
            "title": title,
            "question": question,
            "hypothesis": hypothesis,
            "status": status,
            "claims": claims,
            "evidence": evidence,
            "anchors": anchors,
            "notes": notes,
        }

    @staticmethod
    def _investigation_from_row(row: sqlite3.Row | tuple[Any, ...]) -> dict[str, Any]:
        payload = json.loads(row[4])
        db_status = str(row[3])
        display_status = payload.get("display_status")
        public_status = (
            "resolved"
            if db_status == "verified" and display_status == "resolved"
            else db_status
        )
        raw_sid = payload.get("session_id")
        session_id_out = str(raw_sid) if isinstance(raw_sid, str) and raw_sid.strip() else None
        return {
            "id": str(row[0]),
            "project_id": str(row[1]),
            "title": str(row[2]),
            "question": str(payload.get("question") or row[2]),
            "hypothesis": str(payload.get("hypothesis") or ""),
            "status": public_status,
            "claims": list(payload.get("claims") or []),
            "evidence": list(payload.get("evidence") or []),
            "anchors": list(payload.get("anchors") or []),
            "revisions": list(payload.get("revisions") or []),
            "shared": bool(payload.get("shared", True)),
            "notes": str(payload.get("notes") or ""),
            "session_id": session_id_out,
            "version": int(row[5]),
            "updated_at": int(row[6]),
            "created_at": int(row[7]),
        }

    def list_investigations(self, project_id: str) -> list[dict[str, Any]]:
        pid = _validate_project_id(project_id)
        if not _has_table(self.conn, "so_dieu_tra"):
            return []
        rows = self.conn.execute(
            "SELECT id, project_id, title, status, payload_json, version, updated_at, created_at"
            " FROM so_dieu_tra WHERE project_id = ? ORDER BY updated_at DESC, id ASC",
            (pid,),
        ).fetchall()
        return [self._investigation_from_row(r) for r in rows]

    def get_investigation(self, project_id: str, inv_id: str) -> dict[str, Any] | None:
        pid = _validate_project_id(project_id)
        clean_id = _validate_non_empty_text(inv_id, "inv_id", MAX_INVESTIGATION_ID)
        if not _has_table(self.conn, "so_dieu_tra"):
            return None
        row = self.conn.execute(
            "SELECT id, project_id, title, status, payload_json, version, updated_at, created_at"
            " FROM so_dieu_tra WHERE id = ? AND project_id = ?",
            (clean_id, pid),
        ).fetchone()
        return self._investigation_from_row(row) if row is not None else None

    def save_investigation(
        self,
        project_id: str,
        payload: dict[str, Any],
        *,
        expected_version: int | None = None,
    ) -> dict[str, Any]:
        pid = _validate_project_id(project_id)
        if not isinstance(payload, dict):
            raise ValueError("Payload sổ điều tra phải là object")

        raw_id = payload.get("id")
        clean_id = (
            _validate_non_empty_text(raw_id, "inv_id", MAX_INVESTIGATION_ID)
            if raw_id is not None
            else f"inv-{uuid.uuid4().hex[:12]}"
        )
        raw_title = payload.get("title")
        if raw_title is None and isinstance(payload.get("question"), str):
            raw_title = payload["question"].strip()[:MAX_INVESTIGATION_TITLE]
        clean_title = _validate_non_empty_text(raw_title, "title", MAX_INVESTIGATION_TITLE)

        public_status = str(payload.get("status") or "open").strip()
        if public_status not in INVESTIGATION_STATUSES:
            raise ValueError(f"Trạng thái điều tra không hợp lệ: {public_status!r}")
        db_status = _DB_INVESTIGATION_STATUS_MAP[public_status]

        if expected_version is not None and (
            isinstance(expected_version, bool)
            or not isinstance(expected_version, int)
            or expected_version < 0
        ):
            raise ValueError("expected_version phải là số nguyên >= 0")

        normalized = self._normalize_investigation_payload(
            payload,
            clean_title=clean_title,
            public_status=public_status,
        )
        author = str(payload.get("author") or "user").strip() or "user"
        draft_copy = {
            "id": clean_id,
            "project_id": pid,
            "title": clean_title,
            "question": normalized["question"],
            "hypothesis": normalized["hypothesis"],
            "status": public_status,
            "claims": normalized["claims"],
            "evidence": normalized["evidence"],
            "anchors": normalized["anchors"],
            "shared": normalized["shared"],
            "notes": normalized["notes"],
            "session_id": normalized["session_id"],
        }

        row = self.conn.execute(
            "SELECT id, project_id, title, status, payload_json, version, updated_at, created_at"
            " FROM so_dieu_tra WHERE id = ?",
            (clean_id,),
        ).fetchone()
        now_ms = _now_ms()

        if row is not None:
            if str(row[1]) != pid:
                raise ValueError(f"Sổ điều tra {clean_id!r} thuộc về dự án khác")
            existing = self._investigation_from_row(row)
            existing_ver = existing["version"]
            if expected_version is not None and existing_ver != expected_version:
                raise InvestigationConflictError(
                    f"Sổ điều tra đã thay đổi (version={existing_ver}, expected={expected_version})",
                    existing=existing,
                    draft=draft_copy,
                )

            next_ver = existing_ver + 1
            revisions = list(existing["revisions"])
            old_snap = self._investigation_snapshot(
                title=existing["title"],
                question=existing["question"],
                hypothesis=existing["hypothesis"],
                status=existing["status"],
                claims=existing["claims"],
                evidence=existing["evidence"],
                anchors=existing["anchors"],
                notes=existing["notes"],
            )
            new_snap = self._investigation_snapshot(
                title=clean_title,
                question=normalized["question"],
                hypothesis=normalized["hypothesis"],
                status=public_status,
                claims=normalized["claims"],
                evidence=normalized["evidence"],
                anchors=normalized["anchors"],
                notes=normalized["notes"],
            )
            if old_snap != new_snap:
                revisions.append({
                    "version": next_ver,
                    "old": old_snap,
                    "new": new_snap,
                    "edited_at": now_ms,
                    "author": author,
                })
            elif normalized["revisions"] and len(normalized["revisions"]) > len(revisions):
                revisions = normalized["revisions"]
            normalized["revisions"] = revisions[-MAX_INVESTIGATION_REVISIONS:]

            payload_str = json.dumps(normalized, ensure_ascii=False, allow_nan=False)
            created_at = existing["created_at"]
            self.conn.execute(
                "UPDATE so_dieu_tra SET title = ?, status = ?, payload_json = ?, version = ?, updated_at = ?"
                " WHERE id = ? AND project_id = ?",
                (clean_title, db_status, payload_str, next_ver, now_ms, clean_id, pid),
            )
            self.conn.commit()
            return self._investigation_from_row(
                (clean_id, pid, clean_title, db_status, payload_str, next_ver, now_ms, created_at)
            )

        if expected_version is not None and expected_version > 0:
            raise InvestigationConflictError(
                f"Không tìm thấy sổ điều tra {clean_id!r} để cập nhật",
                existing=None,
                draft=draft_copy,
            )

        payload_str = json.dumps(normalized, ensure_ascii=False, allow_nan=False)
        self.conn.execute(
            "INSERT INTO so_dieu_tra (id, project_id, title, status, payload_json, version, updated_at, created_at)"
            " VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
            (clean_id, pid, clean_title, db_status, payload_str, now_ms, now_ms),
        )
        self.conn.commit()
        return self._investigation_from_row(
            (clean_id, pid, clean_title, db_status, payload_str, 1, now_ms, now_ms)
        )

    def delete_investigation(self, project_id: str, inv_id: str) -> bool:
        pid = _validate_project_id(project_id)
        clean_id = _validate_non_empty_text(inv_id, "inv_id", MAX_INVESTIGATION_ID)
        if not _has_table(self.conn, "so_dieu_tra"):
            return False
        cur = self.conn.execute(
            "DELETE FROM so_dieu_tra WHERE id = ? AND project_id = ?",
            (clean_id, pid),
        )
        self.conn.commit()
        return cur.rowcount == 1

    # --- Ghi chú neo dòng bền vững (`ghi_chu_neo`, G030 H06) ---------------------------
    @staticmethod
    def _validate_annotation_rel_path(value: object) -> str:
        if not isinstance(value, str):
            raise ValueError("rel_path phải là chuỗi")
        cleaned = value.strip()
        if not cleaned or len(cleaned) > MAX_ANNOTATION_REL_PATH:
            raise ValueError(f"rel_path phải dài 1 đến {MAX_ANNOTATION_REL_PATH} ký tự")
        if cleaned.startswith("/") or "\\" in cleaned or "\x00" in cleaned:
            raise ValueError("rel_path phải là đường dẫn tương đối POSIX")
        parts = PurePosixPath(cleaned).parts
        if ".." in parts:
            raise ValueError("rel_path không được chứa '..'")
        return cleaned

    @staticmethod
    def _validate_annotation_digest(value: object, *, line_text: object = None) -> str:
        if value is not None:
            if not isinstance(value, str):
                raise ValueError("content_digest phải là chuỗi hex 64 ký tự")
            cleaned = value.strip().lower()
            if not _HEX64_RE.match(cleaned):
                raise ValueError("content_digest phải là SHA-256 hex 64 ký tự thường")
            return cleaned
        if isinstance(line_text, str):
            return hashlib.sha256(line_text.strip().encode("utf-8")).hexdigest()
        raise ValueError("Cần content_digest hoặc line_text")

    @staticmethod
    def _validate_annotation_shared(value: object, *, default: bool = False) -> bool:
        if value is None:
            return default
        if isinstance(value, bool):
            return value
        if isinstance(value, int) and value in (0, 1):
            return bool(value)
        raise ValueError("shared phải là boolean hoặc 0/1")

    @staticmethod
    def _annotation_from_row(row: sqlite3.Row | tuple[Any, ...]) -> dict[str, Any]:
        return {
            "id": str(row[0]),
            "project_id": str(row[1]),
            "rel_path": str(row[2]),
            "line": int(row[3]),
            "node_id": str(row[4]) if row[4] is not None else None,
            "content_digest": str(row[5]),
            "body": str(row[6]),
            "shared": bool(int(row[7])),
            "rebind_status": str(row[8]),
            "author": str(row[9]),
            "created_at": int(row[10]),
            "updated_at": int(row[11]),
        }

    def list_annotations(
        self,
        project_id: str,
        *,
        rel_path: str | None = None,
        node_id: str | None = None,
        shared_only: bool = False,
    ) -> list[dict[str, Any]]:
        pid = _validate_project_id(project_id)
        if not _has_table(self.conn, "ghi_chu_neo"):
            return []
        clauses = ["project_id = ?"]
        params: list[Any] = [pid]
        if rel_path is not None and rel_path.strip():
            clauses.append("rel_path = ?")
            params.append(self._validate_annotation_rel_path(rel_path))
        if node_id is not None and node_id.strip():
            clauses.append("node_id = ?")
            params.append(node_id.strip())
        if shared_only:
            clauses.append("shared = 1")
        sql = (
            "SELECT id, project_id, rel_path, line, node_id, content_digest, body,"
            " shared, rebind_status, author, created_at, updated_at"
            f" FROM ghi_chu_neo WHERE {' AND '.join(clauses)}"
            " ORDER BY rel_path ASC, line ASC, created_at ASC, id ASC"
        )
        return [self._annotation_from_row(r) for r in self.conn.execute(sql, params).fetchall()]

    def get_annotation(self, project_id: str, annotation_id: str) -> dict[str, Any] | None:
        pid = _validate_project_id(project_id)
        clean_id = _validate_non_empty_text(annotation_id, "annotation_id", MAX_ANNOTATION_ID)
        if not _has_table(self.conn, "ghi_chu_neo"):
            return None
        row = self.conn.execute(
            "SELECT id, project_id, rel_path, line, node_id, content_digest, body,"
            " shared, rebind_status, author, created_at, updated_at"
            " FROM ghi_chu_neo WHERE id = ? AND project_id = ?",
            (clean_id, pid),
        ).fetchone()
        return self._annotation_from_row(row) if row is not None else None

    def save_annotation(self, project_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        pid = _validate_project_id(project_id)
        if not isinstance(payload, dict):
            raise ValueError("Payload ghi chú neo phải là object")
        raw_id = payload.get("id")
        clean_id = (
            _validate_non_empty_text(raw_id, "annotation_id", MAX_ANNOTATION_ID)
            if raw_id is not None
            else f"ann-{uuid.uuid4().hex[:12]}"
        )
        rel_path = self._validate_annotation_rel_path(payload.get("rel_path"))
        line_val = payload.get("line")
        if isinstance(line_val, bool) or not isinstance(line_val, int) or line_val < 1:
            raise ValueError("line phải là số nguyên >= 1")
        raw_node_id = payload.get("node_id")
        node_id: str | None = None
        if raw_node_id is not None:
            if not isinstance(raw_node_id, str):
                raise ValueError("node_id phải là chuỗi hoặc None")
            node_id = raw_node_id.strip() or None
        digest = self._validate_annotation_digest(payload.get("content_digest"), line_text=payload.get("line_text"))
        body = _validate_non_empty_text(payload.get("body"), "body", MAX_ANNOTATION_BODY)
        shared = self._validate_annotation_shared(payload.get("shared"), default=False)
        rebind_status = str(payload.get("rebind_status") or "bound").strip()
        if rebind_status not in ANNOTATION_REBIND_STATUSES:
            raise ValueError(f"rebind_status không hợp lệ: {rebind_status!r}")
        author = str(payload.get("author") or "user").strip()
        if author not in ANNOTATION_AUTHORS:
            raise ValueError(f"author không hợp lệ: {author!r}")

        row = self.conn.execute(
            "SELECT id, project_id, created_at FROM ghi_chu_neo WHERE id = ?",
            (clean_id,),
        ).fetchone()
        now_ms = _now_ms()
        if row is not None:
            if str(row[1]) != pid:
                raise ValueError(f"Ghi chú neo {clean_id!r} thuộc về dự án khác")
            created_at = int(row[2])
            self.conn.execute(
                "UPDATE ghi_chu_neo SET rel_path = ?, line = ?, node_id = ?, content_digest = ?,"
                " body = ?, shared = ?, rebind_status = ?, author = ?, updated_at = ?"
                " WHERE id = ? AND project_id = ?",
                (rel_path, line_val, node_id, digest, body, int(shared), rebind_status, author, now_ms, clean_id, pid),
            )
        else:
            created_at = now_ms
            self.conn.execute(
                "INSERT INTO ghi_chu_neo"
                " (id, project_id, rel_path, line, node_id, content_digest, body,"
                "  shared, rebind_status, author, created_at, updated_at)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (clean_id, pid, rel_path, line_val, node_id, digest, body, int(shared),
                 rebind_status, author, created_at, now_ms),
            )
        self.conn.commit()
        return self._annotation_from_row(
            (clean_id, pid, rel_path, line_val, node_id, digest, body, int(shared),
             rebind_status, author, created_at, now_ms)
        )

    def update_annotation(self, project_id: str, annotation_id: str, patch: dict[str, Any]) -> dict[str, Any] | None:
        pid = _validate_project_id(project_id)
        clean_id = _validate_non_empty_text(annotation_id, "annotation_id", MAX_ANNOTATION_ID)
        existing = self.get_annotation(pid, clean_id)
        if existing is None:
            return None
        if not isinstance(patch, dict):
            raise ValueError("Patch ghi chú neo phải là object")
        merged = dict(existing)
        if "rel_path" in patch and patch["rel_path"] is not None:
            merged["rel_path"] = patch["rel_path"]
        if "line" in patch and patch["line"] is not None:
            merged["line"] = patch["line"]
        if "node_id" in patch:
            merged["node_id"] = patch["node_id"]
        if "content_digest" in patch and patch["content_digest"] is not None:
            merged["content_digest"] = patch["content_digest"]
        elif "line_text" in patch and patch["line_text"] is not None:
            merged["content_digest"] = None
            merged["line_text"] = patch["line_text"]
        if "body" in patch and patch["body"] is not None:
            merged["body"] = patch["body"]
        if "shared" in patch and patch["shared"] is not None:
            merged["shared"] = patch["shared"]
        if "rebind_status" in patch and patch["rebind_status"] is not None:
            merged["rebind_status"] = patch["rebind_status"]
        return self.save_annotation(pid, merged)

    def update_annotation_rebind(
        self,
        project_id: str,
        annotation_id: str,
        *,
        line: int,
        node_id: str | None,
        rebind_status: str,
        content_digest: str | None = None,
    ) -> dict[str, Any] | None:
        patch: dict[str, Any] = {
            "line": line,
            "node_id": node_id,
            "rebind_status": rebind_status,
        }
        if content_digest is not None:
            patch["content_digest"] = content_digest
        return self.update_annotation(project_id, annotation_id, patch)

    def delete_annotation(self, project_id: str, annotation_id: str) -> bool:
        pid = _validate_project_id(project_id)
        clean_id = _validate_non_empty_text(annotation_id, "annotation_id", MAX_ANNOTATION_ID)
        if not _has_table(self.conn, "ghi_chu_neo"):
            return False
        cur = self.conn.execute(
            "DELETE FROM ghi_chu_neo WHERE id = ? AND project_id = ?",
            (clean_id, pid),
        )
        self.conn.commit()
        return cur.rowcount == 1

    # --- Luật kiến trúc & mốc vi phạm (`luat_kien_truc`, `moc_vi_pham_kien_truc`, G035) ---
    @staticmethod
    def _validate_strict_hex64(value: object, label: str) -> str:
        if not isinstance(value, str) or not _HEX64_RE.match(value):
            raise ValueError(f"{label} phải là chuỗi SHA-256 hex thường 64 ký tự")
        return value

    @staticmethod
    def _validate_git_sha(value: object, label: str) -> str:
        if not isinstance(value, str) or not _GIT_SHA_RE.match(value):
            raise ValueError(f"{label} phải là Git SHA hex thường 40 đến 64 ký tự")
        return value

    @staticmethod
    def _validate_posix_rel_path(value: object, label: str = "file_path") -> str:
        if not isinstance(value, str):
            raise ValueError(f"{label} phải là chuỗi")
        cleaned = value.strip()
        if not cleaned or len(cleaned) > MAX_PR_FILE_PATH:
            raise ValueError(f"{label} phải dài 1 đến {MAX_PR_FILE_PATH} ký tự")
        if cleaned == "." or cleaned.startswith("/") or "\\" in cleaned or "\x00" in cleaned:
            raise ValueError(f"{label} phải là đường dẫn tương đối POSIX hợp lệ")
        parts = PurePosixPath(cleaned).parts
        if ".." in parts:
            raise ValueError(f"{label} không được chứa '..'")
        return cleaned

    @staticmethod
    def _canonical_json_digest(data: object) -> str:
        encoded = json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
        return hashlib.sha256(encoded.encode("utf-8")).hexdigest()

    @staticmethod
    def _arch_rules_from_row(row: sqlite3.Row | tuple[Any, ...]) -> dict[str, Any]:
        payload = json.loads(row[4])
        return {
            "id": str(row[0]),
            "project_id": str(row[1]),
            "rule_set_hash": str(row[2]),
            "version": int(row[3]),
            "payload": payload,
            "created_at": int(row[5]),
            "updated_at": int(row[6]),
        }

    def get_arch_rules(self, project_id: str, rule_id: str | None = None) -> dict[str, Any] | None:
        pid = _validate_project_id(project_id)
        if not _has_table(self.conn, "luat_kien_truc"):
            return None
        if rule_id is not None:
            clean_id = _validate_non_empty_text(rule_id, "rule_id", MAX_ARCH_RULE_ID)
            row = self.conn.execute(
                "SELECT id, project_id, rule_set_hash, version, payload_json, created_at, updated_at"
                " FROM luat_kien_truc WHERE id = ? AND project_id = ?",
                (clean_id, pid),
            ).fetchone()
        else:
            row = self.conn.execute(
                "SELECT id, project_id, rule_set_hash, version, payload_json, created_at, updated_at"
                " FROM luat_kien_truc WHERE project_id = ? ORDER BY updated_at DESC, id ASC LIMIT 1",
                (pid,),
            ).fetchone()
        return self._arch_rules_from_row(row) if row is not None else None

    def save_arch_rules(
        self,
        project_id: str,
        rule_set: dict[str, Any],
        *,
        rule_id: str | None = None,
        rule_set_hash: str | None = None,
        expected_version: int | None = None,
    ) -> dict[str, Any]:
        pid = _validate_project_id(project_id)
        if not isinstance(rule_set, dict):
            raise ValueError("Tập luật kiến trúc phải là object JSON")
        raw_id = rule_id if rule_id is not None else rule_set.get("id")
        clean_id = (
            _validate_non_empty_text(raw_id, "rule_id", MAX_ARCH_RULE_ID)
            if raw_id is not None
            else f"arch-rules-{pid}"
        )
        if expected_version is not None and (
            isinstance(expected_version, bool) or not isinstance(expected_version, int) or expected_version < 0
        ):
            raise ValueError("expected_version phải là số nguyên >= 0")

        nested_payload = rule_set.get("payload")
        raw_payload = nested_payload if isinstance(nested_payload, dict) else rule_set
        payload_dict = {
            k: v
            for k, v in raw_payload.items()
            if k not in {"id", "project_id", "rule_set_hash", "version", "created_at", "updated_at"}
        }
        try:
            payload_str = json.dumps(payload_dict, ensure_ascii=False, allow_nan=False)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"payload tập luật không tuần tự hoá JSON được: {exc}") from exc

        raw_hash = rule_set_hash if rule_set_hash is not None else rule_set.get("rule_set_hash")
        clean_hash = (
            self._validate_strict_hex64(raw_hash, "rule_set_hash")
            if raw_hash is not None
            else self._canonical_json_digest(payload_dict)
        )

        row = self.conn.execute(
            "SELECT id, project_id, rule_set_hash, version, payload_json, created_at, updated_at"
            " FROM luat_kien_truc WHERE id = ?",
            (clean_id,),
        ).fetchone()
        now_ms = _now_ms()

        if row is not None:
            if str(row[1]) != pid:
                raise ValueError(f"Tập luật kiến trúc {clean_id!r} thuộc về dự án khác")
            existing = self._arch_rules_from_row(row)
            if expected_version is not None and existing["version"] != expected_version:
                raise ArchRuleConflictError(
                    f"Tập luật đã thay đổi (version={existing['version']}, expected={expected_version})",
                    existing=existing,
                )
            next_ver = existing["version"] + 1
            created_at = existing["created_at"]
            self.conn.execute(
                "UPDATE luat_kien_truc SET rule_set_hash = ?, version = ?, payload_json = ?, updated_at = ?"
                " WHERE id = ? AND project_id = ?",
                (clean_hash, next_ver, payload_str, now_ms, clean_id, pid),
            )
            self.conn.commit()
            return self._arch_rules_from_row(
                (clean_id, pid, clean_hash, next_ver, payload_str, created_at, now_ms)
            )

        if expected_version is not None and expected_version > 0:
            raise ArchRuleConflictError(f"Không tìm thấy tập luật {clean_id!r} để cập nhật", existing=None)

        self.conn.execute(
            "INSERT INTO luat_kien_truc (id, project_id, rule_set_hash, version, payload_json, created_at, updated_at)"
            " VALUES (?, ?, ?, 1, ?, ?, ?)",
            (clean_id, pid, clean_hash, payload_str, now_ms, now_ms),
        )
        self.conn.commit()
        return self._arch_rules_from_row((clean_id, pid, clean_hash, 1, payload_str, now_ms, now_ms))

    def delete_arch_rules(self, project_id: str, rule_id: str | None = None) -> bool:
        pid = _validate_project_id(project_id)
        if not _has_table(self.conn, "luat_kien_truc"):
            return False
        if rule_id is not None:
            clean_id = _validate_non_empty_text(rule_id, "rule_id", MAX_ARCH_RULE_ID)
            cur = self.conn.execute(
                "DELETE FROM luat_kien_truc WHERE id = ? AND project_id = ?",
                (clean_id, pid),
            )
        else:
            cur = self.conn.execute("DELETE FROM luat_kien_truc WHERE project_id = ?", (pid,))
        self.conn.commit()
        return cur.rowcount > 0

    @staticmethod
    def _normalize_arch_baseline_violations(raw_violations: object) -> list[dict[str, Any]]:
        if not isinstance(raw_violations, list):
            raise ValueError("violations của mốc kiến trúc phải là mảng")
        out: list[dict[str, Any]] = []
        for idx, item in enumerate(raw_violations):
            if not isinstance(item, dict):
                raise ValueError(f"Mỗi vi phạm mốc kiến trúc (#{idx}) phải là object")
            granularity = item.get("granularity")
            if granularity not in ARCH_BASELINE_GRANULARITIES:
                raise ValueError(f"granularity vi phạm không hợp lệ: {granularity!r}")
            stable_id = _validate_non_empty_text(item.get("stable_id"), "stable_id", 1024)
            normalized = dict(item)
            normalized["granularity"] = granularity
            normalized["stable_id"] = stable_id
            out.append(normalized)
        return out

    @staticmethod
    def _arch_baseline_from_row(row: sqlite3.Row | tuple[Any, ...]) -> dict[str, Any]:
        return {
            "id": str(row[0]),
            "project_id": str(row[1]),
            "rule_set_hash": str(row[2]),
            "scope_digest": str(row[3]),
            "scope": json.loads(row[4]),
            "violations": json.loads(row[5]),
            "created_at": int(row[6]),
            "updated_at": int(row[7]),
        }

    def get_arch_baseline(
        self,
        project_id: str,
        baseline_id: str | None = None,
        *,
        rule_set_hash: str | None = None,
        scope_digest: str | None = None,
    ) -> dict[str, Any] | None:
        pid = _validate_project_id(project_id)
        if not _has_table(self.conn, "moc_vi_pham_kien_truc"):
            return None
        clauses = ["project_id = ?"]
        params: list[Any] = [pid]
        if baseline_id is not None:
            clauses.append("id = ?")
            params.append(_validate_non_empty_text(baseline_id, "baseline_id", MAX_ARCH_BASELINE_ID))
        if rule_set_hash is not None:
            clauses.append("rule_set_hash = ?")
            params.append(self._validate_strict_hex64(rule_set_hash, "rule_set_hash"))
        if scope_digest is not None:
            clauses.append("scope_digest = ?")
            params.append(self._validate_strict_hex64(scope_digest, "scope_digest"))
        sql = (
            "SELECT id, project_id, rule_set_hash, scope_digest, scope_json, violations_json, created_at, updated_at"
            f" FROM moc_vi_pham_kien_truc WHERE {' AND '.join(clauses)}"
            " ORDER BY updated_at DESC, id ASC LIMIT 1"
        )
        row = self.conn.execute(sql, params).fetchone()
        return self._arch_baseline_from_row(row) if row is not None else None

    def list_arch_baselines(
        self,
        project_id: str,
        *,
        rule_set_hash: str | None = None,
    ) -> list[dict[str, Any]]:
        pid = _validate_project_id(project_id)
        if not _has_table(self.conn, "moc_vi_pham_kien_truc"):
            return []
        clauses = ["project_id = ?"]
        params: list[Any] = [pid]
        if rule_set_hash is not None:
            clauses.append("rule_set_hash = ?")
            params.append(self._validate_strict_hex64(rule_set_hash, "rule_set_hash"))
        sql = (
            "SELECT id, project_id, rule_set_hash, scope_digest, scope_json, violations_json, created_at, updated_at"
            f" FROM moc_vi_pham_kien_truc WHERE {' AND '.join(clauses)}"
            " ORDER BY updated_at DESC, id ASC"
        )
        return [self._arch_baseline_from_row(r) for r in self.conn.execute(sql, params).fetchall()]

    def save_arch_baseline(self, project_id: str, baseline: dict[str, Any]) -> dict[str, Any]:
        pid = _validate_project_id(project_id)
        if not isinstance(baseline, dict):
            raise ValueError("Mốc vi phạm kiến trúc phải là object")
        raw_id = baseline.get("id")
        clean_id = (
            _validate_non_empty_text(raw_id, "baseline_id", MAX_ARCH_BASELINE_ID)
            if raw_id is not None
            else f"baseline-{uuid.uuid4().hex[:12]}"
        )
        clean_rule_hash = self._validate_strict_hex64(baseline.get("rule_set_hash"), "rule_set_hash")

        raw_scope = baseline.get("scope") if "scope" in baseline else baseline.get("scope_json")
        if raw_scope is None:
            raw_scope = {}
        if not isinstance(raw_scope, dict):
            raise ValueError("scope của mốc kiến trúc phải là object JSON")
        try:
            scope_str = json.dumps(raw_scope, ensure_ascii=False, allow_nan=False)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"scope không tuần tự hoá JSON được: {exc}") from exc

        raw_scope_digest = baseline.get("scope_digest")
        clean_scope_digest = (
            self._validate_strict_hex64(raw_scope_digest, "scope_digest")
            if raw_scope_digest is not None
            else self._canonical_json_digest(raw_scope)
        )

        raw_violations = baseline.get("violations") if "violations" in baseline else baseline.get("violations_json", [])
        violations = self._normalize_arch_baseline_violations(raw_violations)
        try:
            violations_str = json.dumps(violations, ensure_ascii=False, allow_nan=False)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"violations không tuần tự hoá JSON được: {exc}") from exc

        row = self.conn.execute(
            "SELECT id, project_id, created_at FROM moc_vi_pham_kien_truc WHERE id = ?",
            (clean_id,),
        ).fetchone()
        now_ms = _now_ms()
        if row is not None:
            if str(row[1]) != pid:
                raise ValueError(f"Mốc vi phạm {clean_id!r} thuộc về dự án khác")
            created_at = int(row[2])
            self.conn.execute(
                "UPDATE moc_vi_pham_kien_truc"
                " SET rule_set_hash = ?, scope_digest = ?, scope_json = ?, violations_json = ?, updated_at = ?"
                " WHERE id = ? AND project_id = ?",
                (clean_rule_hash, clean_scope_digest, scope_str, violations_str, now_ms, clean_id, pid),
            )
        else:
            created_at = now_ms
            self.conn.execute(
                "INSERT INTO moc_vi_pham_kien_truc"
                " (id, project_id, rule_set_hash, scope_digest, scope_json, violations_json, created_at, updated_at)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (clean_id, pid, clean_rule_hash, clean_scope_digest, scope_str, violations_str, created_at, now_ms),
            )
        self.conn.commit()
        return self._arch_baseline_from_row(
            (clean_id, pid, clean_rule_hash, clean_scope_digest, scope_str, violations_str, created_at, now_ms)
        )

    # --- Trạng thái hunk PR đã đọc (`hunk_da_doc`, G038 G11) -------------------------
    @staticmethod
    def _read_pr_hunk_from_row(row: sqlite3.Row | tuple[Any, ...]) -> dict[str, Any]:
        return {
            "project_id": str(row[0]),
            "repo_key": str(row[1]),
            "base_sha": str(row[2]),
            "head_sha": str(row[3]),
            "file_path": str(row[4]),
            "hunk_digest": str(row[5]),
            "read_at": int(row[6]),
        }

    def list_read_pr_hunks(
        self,
        project_id: str,
        *,
        repo_key: str | None = None,
        base_sha: str | None = None,
        head_sha: str | None = None,
        file_path: str | None = None,
    ) -> list[dict[str, Any]]:
        pid = _validate_project_id(project_id)
        if not _has_table(self.conn, "hunk_da_doc"):
            return []
        clauses = ["project_id = ?"]
        params: list[Any] = [pid]
        if repo_key is not None:
            clauses.append("repo_key = ?")
            params.append(_validate_non_empty_text(repo_key, "repo_key", MAX_PR_REPO_KEY))
        if base_sha is not None:
            clauses.append("base_sha = ?")
            params.append(self._validate_git_sha(base_sha, "base_sha"))
        if head_sha is not None:
            clauses.append("head_sha = ?")
            params.append(self._validate_git_sha(head_sha, "head_sha"))
        if file_path is not None:
            clauses.append("file_path = ?")
            params.append(self._validate_posix_rel_path(file_path, "file_path"))
        sql = (
            "SELECT project_id, repo_key, base_sha, head_sha, file_path, hunk_digest, read_at"
            f" FROM hunk_da_doc WHERE {' AND '.join(clauses)}"
            " ORDER BY read_at DESC, file_path ASC, hunk_digest ASC"
        )
        return [self._read_pr_hunk_from_row(r) for r in self.conn.execute(sql, params).fetchall()]

    def mark_pr_hunk_read(
        self,
        project_id: str,
        repo_key: str,
        base_sha: str,
        head_sha: str,
        file_path: str,
        hunk_digest: str,
    ) -> dict[str, Any]:
        pid = _validate_project_id(project_id)
        clean_repo = _validate_non_empty_text(repo_key, "repo_key", MAX_PR_REPO_KEY)
        clean_base = self._validate_git_sha(base_sha, "base_sha")
        clean_head = self._validate_git_sha(head_sha, "head_sha")
        clean_path = self._validate_posix_rel_path(file_path, "file_path")
        clean_digest = self._validate_strict_hex64(hunk_digest, "hunk_digest")
        now_ms = _now_ms()
        self.conn.execute(
            "INSERT INTO hunk_da_doc (project_id, repo_key, base_sha, head_sha, file_path, hunk_digest, read_at)"
            " VALUES (?, ?, ?, ?, ?, ?, ?)"
            " ON CONFLICT (project_id, repo_key, base_sha, head_sha, file_path, hunk_digest)"
            " DO UPDATE SET read_at = excluded.read_at",
            (pid, clean_repo, clean_base, clean_head, clean_path, clean_digest, now_ms),
        )
        self.conn.commit()
        return self._read_pr_hunk_from_row(
            (pid, clean_repo, clean_base, clean_head, clean_path, clean_digest, now_ms)
        )

    def unmark_pr_hunk_read(
        self,
        project_id: str,
        repo_key: str,
        base_sha: str,
        head_sha: str,
        file_path: str,
        hunk_digest: str,
    ) -> bool:
        pid = _validate_project_id(project_id)
        clean_repo = _validate_non_empty_text(repo_key, "repo_key", MAX_PR_REPO_KEY)
        clean_base = self._validate_git_sha(base_sha, "base_sha")
        clean_head = self._validate_git_sha(head_sha, "head_sha")
        clean_path = self._validate_posix_rel_path(file_path, "file_path")
        clean_digest = self._validate_strict_hex64(hunk_digest, "hunk_digest")
        if not _has_table(self.conn, "hunk_da_doc"):
            return False
        cur = self.conn.execute(
            "DELETE FROM hunk_da_doc"
            " WHERE project_id = ? AND repo_key = ? AND base_sha = ? AND head_sha = ?"
            " AND file_path = ? AND hunk_digest = ?",
            (pid, clean_repo, clean_base, clean_head, clean_path, clean_digest),
        )
        self.conn.commit()
        return cur.rowcount == 1

    def clear_read_pr_hunks(
        self,
        project_id: str,
        *,
        repo_key: str | None = None,
        base_sha: str | None = None,
        head_sha: str | None = None,
    ) -> int:
        pid = _validate_project_id(project_id)
        if not _has_table(self.conn, "hunk_da_doc"):
            return 0
        clauses = ["project_id = ?"]
        params: list[Any] = [pid]
        if repo_key is not None:
            clauses.append("repo_key = ?")
            params.append(_validate_non_empty_text(repo_key, "repo_key", MAX_PR_REPO_KEY))
        if base_sha is not None:
            clauses.append("base_sha = ?")
            params.append(self._validate_git_sha(base_sha, "base_sha"))
        if head_sha is not None:
            clauses.append("head_sha = ?")
            params.append(self._validate_git_sha(head_sha, "head_sha"))
        cur = self.conn.execute(f"DELETE FROM hunk_da_doc WHERE {' AND '.join(clauses)}", params)
        self.conn.commit()
        return int(cur.rowcount)
