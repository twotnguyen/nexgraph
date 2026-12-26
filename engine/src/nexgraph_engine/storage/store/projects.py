"""Đăng ký project đã mở (CSDL cá nhân app.db) và chọn nơi lưu đồ thị (spec §5.10)."""
from __future__ import annotations

import logging
import sqlite3
import time
import uuid
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from nexgraph_engine.core.ids import is_valid_uuid
from nexgraph_engine.core.schema.db import (
    SchemaOutdatedError,
    SchemaVersionError,
    UnsafeDatabasePathError,
    connect_sqlite,
    ensure_safe_nexgraph_path,
    open_app_db,
    open_graph_db,
    validate_db_path,
)
from nexgraph_engine.storage.store.graph_store import GraphStore

NEXGRAPH_DIR = ".nexgraph"
logger = logging.getLogger(__name__)

# Loại chú thích người dùng tự nhập cho thẻ Cơ sở dữ liệu (khớp CHECK của `chu_thich_db.loai`).
DB_ANNOTATION_KINDS = ("column_desc", "table_desc", "relation_label", "dfd_label", "dfd_actor")
DB_ANNOTATION_MAX_KEY = 512
DB_ANNOTATION_MAX_VALUE = 2000


class ProjectPathError(ValueError):
    """Đường dẫn không phải một thư mục tồn tại."""


class ProjectGraphUnreadable(RuntimeError):
    """graph.db có nhưng không đọc được: không được im lặng coi là dự án mới (ENG-07/M3)."""


@dataclass(frozen=True)
class ProjectInfo:
    project_id: str
    path: Path
    name: str
    is_git: bool
    storage: Literal["in_project", "app_dir"]
    graph_db: Path
    last_opened: int


class ProjectRegistry:
    def __init__(self, app_data_dir: Path, *, read_only: bool = False) -> None:
        self.app_data_dir = Path(app_data_dir)
        self._app_db = self.app_data_dir / "app.db"
        self._read_only = read_only
        if not read_only:
            open_app_db(self._app_db).close()  # tạo sẵn

    def open_project(self, path: Path) -> ProjectInfo:
        if self._read_only:
            raise RuntimeError("Danh bạ dự án đang mở chỉ đọc")
        root = Path(path).expanduser()
        if not root.is_dir():
            raise ProjectPathError(f"Không phải thư mục: {root}")
        root = root.resolve()
        try:
            ensure_safe_nexgraph_path(root)
            in_project_db = ensure_safe_nexgraph_path(root, "graph.db")
            validate_db_path(in_project_db)
            ensure_safe_nexgraph_path(root, ".gitignore")
        except UnsafeDatabasePathError as exc:
            raise ProjectPathError(str(exc)) from exc
        if in_project_db.exists() and not in_project_db.is_file():
            raise ProjectPathError(f"Đường dẫn graph.db không phải tệp hợp lệ: {in_project_db}")

        known_id = self._id_for_path(root)
        if in_project_db.exists():
            # Index đi theo project: lấy id trong CSDL kể cả khi registry chưa biết đường dẫn này (đã đổi tên/di chuyển).
            project_id = self._read_id(in_project_db) or known_id or str(uuid.uuid4())
            graph_db, storage = in_project_db, "in_project"
        else:
            project_id = known_id or str(uuid.uuid4())
            app_db = self._app_dir_db(project_id)
            if known_id and app_db.exists():
                graph_db, storage = app_db, "app_dir"
            else:
                graph_db, storage = self._create_storage(root, project_id, in_project_db)
        self._assert_id_not_hijacking(project_id, root, graph_db)
        is_git = (root / ".git").exists()
        try:
            conn = open_graph_db(graph_db)
            try:
                # Lần mở đồng thời có thể đã ghi id khác vào graph.db: dùng id thật trong CSDL.
                project_id = GraphStore(conn).init_project(root.name, is_git, project_id)
            finally:
                conn.close()
        except (ProjectPathError, ProjectGraphUnreadable, SchemaVersionError):
            raise
        except UnsafeDatabasePathError as exc:
            raise ProjectPathError(str(exc)) from exc
        except (sqlite3.Error, ValueError) as exc:
            raise ProjectGraphUnreadable(
                f"Không đọc/khởi tạo được CSDL đồ thị {graph_db} ({type(exc).__name__}: {exc})") from exc
        self._assert_id_not_hijacking(project_id, root, graph_db)
        return self._remember(project_id, root, storage, graph_db, is_git)

    def list_projects(self) -> list[ProjectInfo]:
        conn = open_app_db(self._app_db, read_only=True)
        try:
            visible = self._visible(conn)
            rows = conn.execute(f"SELECT * FROM du_an_da_mo WHERE {visible} ORDER BY mo_lan_cuoi DESC, rowid DESC").fetchall()
        finally:
            conn.close()
        return [self._info(r) for r in rows]

    def get(self, project_id: str) -> ProjectInfo | None:
        if not is_valid_uuid(project_id):
            return None
        conn = open_app_db(self._app_db, read_only=True)
        try:
            visible = self._visible(conn)
            row = conn.execute(f"SELECT * FROM du_an_da_mo WHERE ma_du_an = ? AND {visible}", (project_id,)).fetchone()
        finally:
            conn.close()
        return self._info(row) if row else None

    def remove(self, project_id: str) -> bool:
        """Gỡ đăng ký khỏi ứng dụng, giữ đồ thị và ID để mở lại cùng đường dẫn."""
        if self._read_only:
            raise RuntimeError("Danh bạ dự án đang mở chỉ đọc")
        conn = self._conn()
        try:
            result = conn.execute("UPDATE du_an_da_mo SET da_go = 1 WHERE ma_du_an = ? AND da_go = 0", (project_id,))
            conn.commit()
            return result.rowcount == 1
        finally:
            conn.close()

    # --- AI theo dự án (W9): mặc định tắt -------------------------------------------
    def ai_settings(self, project_id: str) -> dict:
        conn = open_app_db(self._app_db, read_only=True)
        try:
            row = conn.execute("SELECT bat, kieu_ket_noi, ten_model FROM ai_theo_du_an WHERE ma_du_an = ?",
                               (project_id,)).fetchone()
        finally:
            conn.close()
        if row is None:
            return {"enabled": False, "transport": None, "model": None}
        return {"enabled": bool(row["bat"]), "transport": row["kieu_ket_noi"], "model": row["ten_model"]}

    def set_ai_settings(self, project_id: str, *, enabled: bool, transport: str | None, model: str | None) -> dict:
        conn = self._conn()
        try:
            conn.execute("INSERT INTO ai_theo_du_an (ma_du_an, bat, kieu_ket_noi, ten_model) VALUES (?, ?, ?, ?)"
                         " ON CONFLICT (ma_du_an) DO UPDATE SET bat = excluded.bat, kieu_ket_noi = excluded.kieu_ket_noi,"
                         " ten_model = excluded.ten_model", (project_id, int(enabled), transport, model))
            conn.commit()
        finally:
            conn.close()
        return self.ai_settings(project_id)

    # --- chú thích của thẻ Cơ sở dữ liệu (app.db v5) --------------------------------
    def db_annotations(self, project_id: str) -> list[dict]:
        conn = open_app_db(self._app_db, read_only=True)
        try:
            if conn.execute("PRAGMA user_version").fetchone()[0] < 5:
                return []  # kho AppData cũ mở chỉ đọc trước khi desktop nâng cấp
            rows = conn.execute(
                "SELECT loai, khoa, gia_tri, cap_nhat_luc FROM chu_thich_db WHERE ma_du_an = ? ORDER BY loai, khoa",
                (project_id,),
            ).fetchall()
        finally:
            conn.close()
        return [{"kind": r["loai"], "key": r["khoa"], "value": r["gia_tri"], "updated_at": r["cap_nhat_luc"]} for r in rows]

    def set_db_annotation(self, project_id: str, kind: str, key: str, value: str) -> list[dict]:
        """Ghi một chú thích; giá trị rỗng = xoá. Ném `ValueError` khi loại, khoá hoặc độ dài không hợp lệ."""
        if kind not in DB_ANNOTATION_KINDS:
            raise ValueError(f"Loại chú thích không hợp lệ: {kind!r}")
        key, value = key.strip(), value.strip()
        if not 0 < len(key) <= DB_ANNOTATION_MAX_KEY:
            raise ValueError(f"Khoá chú thích phải dài 1 đến {DB_ANNOTATION_MAX_KEY} ký tự")
        if len(value) > DB_ANNOTATION_MAX_VALUE:
            raise ValueError(f"Chú thích dài quá {DB_ANNOTATION_MAX_VALUE} ký tự")
        conn = self._conn()
        try:
            if value:
                conn.execute(
                    "INSERT INTO chu_thich_db (ma_du_an, loai, khoa, gia_tri, cap_nhat_luc) VALUES (?, ?, ?, ?, ?)"
                    " ON CONFLICT (ma_du_an, loai, khoa) DO UPDATE SET gia_tri = excluded.gia_tri, cap_nhat_luc = excluded.cap_nhat_luc",
                    (project_id, kind, key, value, int(time.time())),
                )
            else:
                conn.execute("DELETE FROM chu_thich_db WHERE ma_du_an = ? AND loai = ? AND khoa = ?", (project_id, kind, key))
            conn.commit()
        finally:
            conn.close()
        return self.db_annotations(project_id)

    # --- nội bộ -------------------------------------------------------------------
    def _conn(self) -> sqlite3.Connection:
        return open_app_db(self._app_db, read_only=self._read_only)

    @staticmethod
    def _visible(conn: sqlite3.Connection) -> str:
        # MCP có thể mở kho AppData cũ ở chế độ chỉ đọc trước khi desktop nâng cấp.
        return "da_go = 0" if conn.execute("PRAGMA user_version").fetchone()[0] >= 2 else "1"

    def _app_dir_db(self, project_id: str) -> Path:
        if not is_valid_uuid(project_id):
            raise ProjectPathError(f"Mã dự án không phải UUID hợp lệ: {project_id!r}")
        return self.app_data_dir / "projects" / project_id / "graph.db"

    def _path_for_id(self, project_id: str) -> Path | None:
        conn = open_app_db(self._app_db, read_only=True)
        try:
            row = conn.execute("SELECT duong_dan_tuyet_doi FROM du_an_da_mo WHERE ma_du_an = ?",
                               (project_id,)).fetchone()
        finally:
            conn.close()
        return Path(row["duong_dan_tuyet_doi"]) if row else None

    def _assert_id_not_hijacking(self, project_id: str, root: Path, graph_db: Path) -> None:
        """Chặn repo lạ giả `ma_du_an` trùng một dự án khác vẫn còn tồn tại trên đĩa (ON CONFLICT hijack, H-04)."""
        existing = self._path_for_id(project_id)
        if existing is None or not existing.exists():
            return
        try:
            existing_resolved = existing.resolve()
        except OSError:
            existing_resolved = existing
        if existing_resolved != root:
            raise ProjectGraphUnreadable(
                f"Mã dự án {project_id} trong {graph_db} trùng với dự án khác đang tồn tại: {existing_resolved}"
            )

    def _id_for_path(self, root: Path) -> str | None:
        conn = open_app_db(self._app_db, read_only=True)
        try:
            row = conn.execute("SELECT ma_du_an FROM du_an_da_mo WHERE duong_dan_tuyet_doi = ?", (str(root),)).fetchone()
        finally:
            conn.close()
        return row["ma_du_an"] if row else None

    @staticmethod
    def _read_id(graph_db: Path) -> str | None:
        try:
            validate_db_path(graph_db)
            try:
                conn = open_graph_db(graph_db, read_only=True)
            except SchemaOutdatedError:
                conn = connect_sqlite(f"{graph_db.resolve().as_uri()}?mode=ro", uri=True)
                conn.row_factory = sqlite3.Row
            try:
                row = conn.execute("SELECT ma_du_an FROM du_an").fetchone()
            finally:
                conn.close()
        except (UnsafeDatabasePathError, SchemaVersionError):
            raise
        except sqlite3.OperationalError as exc:
            if "no such table" in str(exc).lower():
                # Tệp rỗng: engine bị kill sau khi tạo tệp, trước khi có schema — mở lại tạo schema mới.
                return None
            logger.warning("Không đọc được mã dự án trong %s", graph_db, exc_info=True)
            raise ProjectGraphUnreadable(
                f"Không đọc được CSDL đồ thị {graph_db} ({type(exc).__name__}: {exc})") from exc
        except Exception as exc:
            # Tệp có nhưng không đọc được (hỏng, khoá): báo lỗi thay vì sinh ID mới khiến người dùng
            # tưởng đang mở một dự án mới và mất liên kết với đồ thị cũ (ENG-07/M3).
            logger.warning("Không đọc được mã dự án trong %s", graph_db, exc_info=True)
            raise ProjectGraphUnreadable(
                f"Không đọc được CSDL đồ thị {graph_db} ({type(exc).__name__}: {exc})") from exc
        if not row:
            return None
        pid = row["ma_du_an"]
        if not is_valid_uuid(pid):
            raise ProjectGraphUnreadable(
                f"Mã dự án trong CSDL đồ thị {graph_db} không phải UUID hợp lệ: {pid!r}"
            )
        return pid

    def _create_storage(self, root: Path, project_id: str, in_project_db: Path) -> tuple[Path, str]:
        created_dir = False
        nexgraph_dir: Path | None = None
        try:
            nexgraph_dir = ensure_safe_nexgraph_path(root)
            existed = nexgraph_dir.exists()
            nexgraph_dir.mkdir(exist_ok=True)
            created_dir = not existed
            ignore = ensure_safe_nexgraph_path(root, ".gitignore")
            if not ignore.exists():
                ignore.write_text("*\n", encoding="utf-8")
            open_graph_db(in_project_db).close()
            return in_project_db, "in_project"
        except (OSError, sqlite3.OperationalError):
            for suffix in ("", "-wal", "-shm", "-journal"):
                with suppress(OSError):
                    in_project_db.with_name(in_project_db.name + suffix).unlink(missing_ok=True)
            if created_dir and nexgraph_dir is not None:
                with suppress(OSError):
                    (nexgraph_dir / ".gitignore").unlink(missing_ok=True)
                    nexgraph_dir.rmdir()
            return self._app_dir_db(project_id), "app_dir"

    def _remember(self, project_id: str, root: Path, storage: str, graph_db: Path, is_git: bool) -> ProjectInfo:
        now = time.time_ns() // 1_000_000
        conn = self._conn()
        try:
            conn.execute("DELETE FROM du_an_da_mo WHERE duong_dan_tuyet_doi = ? AND ma_du_an <> ?", (str(root), project_id))
            conn.execute(
                "INSERT INTO du_an_da_mo (ma_du_an, duong_dan_tuyet_doi, ten, noi_luu, mo_lan_cuoi) VALUES (?, ?, ?, ?, ?)"
                " ON CONFLICT (ma_du_an) DO UPDATE SET duong_dan_tuyet_doi = excluded.duong_dan_tuyet_doi,"
                " ten = excluded.ten, noi_luu = excluded.noi_luu, mo_lan_cuoi = excluded.mo_lan_cuoi, da_go = 0",
                (project_id, str(root), root.name[:255] or "project",
                 "trong_du_an" if storage == "in_project" else "thu_muc_app", now),
            )
            conn.commit()
        finally:
            conn.close()
        return ProjectInfo(project_id, root, root.name, is_git, storage, graph_db, now)  # type: ignore[arg-type]

    def _info(self, r: sqlite3.Row) -> ProjectInfo:
        root = Path(r["duong_dan_tuyet_doi"])
        in_project = r["noi_luu"] == "trong_du_an"
        graph_db = root / NEXGRAPH_DIR / "graph.db" if in_project else self._app_dir_db(r["ma_du_an"])
        return ProjectInfo(r["ma_du_an"], root, r["ten"], (root / ".git").exists(),
                           "in_project" if in_project else "app_dir", graph_db, r["mo_lan_cuoi"])


class ProjectNotIndexed(RuntimeError):
    pass


def resolve_graph_db(project: Path, data_dir: Path | None) -> Path:
    """Tìm CSDL đồ thị mà app đã tạo; không tạo mới (MCP không được ghi)."""
    root = project.resolve()
    try:
        ensure_safe_nexgraph_path(root)
        in_project = ensure_safe_nexgraph_path(root, "graph.db")
        validate_db_path(in_project)
    except UnsafeDatabasePathError as exc:
        raise ProjectPathError(str(exc)) from exc
    if in_project.is_file():
        return in_project
    if data_dir is not None and (data_dir / "app.db").is_file():
        for info in ProjectRegistry(data_dir, read_only=True).list_projects():
            if info.path.resolve() == root and info.graph_db.is_file():
                try:
                    validate_db_path(info.graph_db)
                except UnsafeDatabasePathError as exc:
                    raise ProjectPathError(str(exc)) from exc
                return info.graph_db
    raise ProjectNotIndexed(f"Dự án chưa được lập chỉ mục trong NexGraph: {root}")
