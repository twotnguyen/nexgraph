"""Mở CSDL SQLite của NexGraph (đồ thị theo project và cá nhân theo ứng dụng)."""
import sqlite3
import time
from contextlib import suppress
from importlib import resources
from pathlib import Path
from typing import Literal

from nexgraph_engine.core.paths import is_reparse_or_symlink

GRAPH_SCHEMA_VERSION = 14
APP_SCHEMA_VERSION = 9
GLOBAL_SCHEMA_VERSION = 2  # <data_dir>/global.db (W8 + W2.6 HTTP_CALLS)
MIN_SQLITE = (3, 43, 0)  # FTS5 contentless_delete


class SchemaVersionError(RuntimeError):
    """CSDL do phiên bản NexGraph mới hơn tạo ra."""


class SchemaOutdatedError(RuntimeError):
    """CSDL cũ hơn ứng dụng và đang mở chỉ đọc nên không nâng cấp được."""


class UnsupportedSqliteError(RuntimeError):
    """SQLite của Python đang chạy quá cũ."""


class UnsafeDatabasePathError(ValueError):
    """Đường dẫn CSDL hoặc `.nexgraph/` là symlink hay thoát khỏi dự án (H-04)."""


_SQLITE_SIDECARS = ("-wal", "-shm", "-journal")


def _reject_if_symlink(path: Path, label: str | None = None) -> None:
    if is_reparse_or_symlink(path):
        raise UnsafeDatabasePathError(f"Từ chối đường dẫn symlink/junction không an toàn: {label or path}")


def validate_db_path(path: Path) -> None:
    """Chặn mở CSDL qua symlink/junction trực tiếp, tệp phụ SQLite (-wal/-shm/-journal), hoặc `.nexgraph` là symlink/junction."""
    db_path = Path(path)
    _reject_if_symlink(db_path)
    for suffix in _SQLITE_SIDECARS:
        _reject_if_symlink(db_path.with_name(db_path.name + suffix))
    for parent in db_path.parents:
        if parent.name == ".nexgraph":
            _reject_if_symlink(parent, ".nexgraph")
            if parent.exists():
                parent_root = parent.parent.resolve()
                if not parent.resolve().is_relative_to(parent_root):
                    raise UnsafeDatabasePathError(f"Thư mục .nexgraph thoát ra ngoài dự án: {parent}")
            # Kiểm tra mọi thành phần đường dẫn bên trong `.nexgraph/` tới tệp CSDL.
            cur = parent
            for part in db_path.relative_to(parent).parts:
                cur = cur / part
                _reject_if_symlink(cur, f".nexgraph/{cur.relative_to(parent).as_posix()}")
            break


def ensure_safe_nexgraph_path(root: Path, *parts: str) -> Path:
    """Trả `<root_resolved>/.nexgraph[/parts...]` sau khi xác nhận không có symlink/junction hay thoát biên dự án (H-04)."""
    resolved_root = Path(root).resolve()
    nexgraph_dir = resolved_root / ".nexgraph"
    _reject_if_symlink(nexgraph_dir, ".nexgraph")
    if nexgraph_dir.exists():
        if not nexgraph_dir.is_dir():
            raise UnsafeDatabasePathError(f"Đường dẫn .nexgraph không phải thư mục hợp lệ: {nexgraph_dir}")
        if not nexgraph_dir.resolve().is_relative_to(resolved_root):
            raise UnsafeDatabasePathError(f"Đường dẫn .nexgraph thoát ra ngoài dự án: {nexgraph_dir}")
    current = nexgraph_dir
    for part in parts:
        if not part or part in (".", "..") or "/" in part or "\\" in part or "\x00" in part:
            raise UnsafeDatabasePathError(f"Thành phần đường dẫn không hợp lệ trong .nexgraph: {part!r}")
        current = current / part
        _reject_if_symlink(current, f".nexgraph/{'/'.join(parts)}")
    if current.exists():
        real_target = current.resolve()
        real_base = nexgraph_dir.resolve() if nexgraph_dir.exists() else nexgraph_dir
        if not real_target.is_relative_to(real_base) or not real_target.is_relative_to(resolved_root):
            raise UnsafeDatabasePathError(f"Đường dẫn thoát ra ngoài .nexgraph: {current}")
    return current


def connect_sqlite(target: str | Path, *, uri: bool = False) -> sqlite3.Connection:
    """Mở kết nối SQLite và đặt ngay `PRAGMA trusted_schema = OFF` để vô hiệu view/trigger độc (H-04)."""
    conn = sqlite3.connect(target, uri=uri) if uri else sqlite3.connect(target)
    try:
        conn.execute("PRAGMA trusted_schema = OFF")
    except BaseException:
        conn.close()
        raise
    return conn


def load_sql(name: Literal["graph", "app", "global"]) -> str:
    return resources.files("nexgraph_engine.core.schema").joinpath(f"{name}.sql").read_text(encoding="utf-8")


def _has_table(conn: sqlite3.Connection, name: str) -> bool:
    return (
        conn.execute("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?", (name,)).fetchone()
        is not None
    )


def _run_migration_step(conn: sqlite3.Connection, sql_name: Literal["graph", "app", "global"], v: int) -> None:
    prefix = {"app": "migrate_app", "global": "migrate_global"}.get(sql_name, "migrate")
    if sql_name == "app" and v == 5:
        _migrate_app_5_to_6(conn)
        return
    if sql_name == "graph" and v == 5:
        _widen_node_kinds(conn)
        _add_config_column(conn)
    if sql_name == "graph" and v == 7:
        _add_image_column(conn)
    if sql_name == "graph" and v == 10:
        _add_v11_schema(conn)
        return
    if sql_name == "graph" and v == 11:
        _add_v12_schema(conn)
    if sql_name == "graph" and v == 12:
        _add_v13_columns(conn)
    if sql_name == "graph" and v == 9:
        _add_v10_columns(conn)
        if not all(_has_table(conn, tbl) for tbl in ("nut", "canh", "tham_chieu_chua_phan_giai")):
            # CSDL rút gọn (vd. test di trú schema cũ không có bảng đồ thị cốt lõi): giữ tương thích như _widen_node_kinds.
            if _has_table(conn, "ky_uc"):
                conn.execute("CREATE INDEX IF NOT EXISTS idx_ky_uc_trang_thai ON ky_uc (trang_thai, tao_luc)")
            conn.execute(
                "CREATE TABLE IF NOT EXISTS anh_chup_kien_truc ("
                "ma_anh_chup INTEGER PRIMARY KEY, "
                "commit_sha TEXT NOT NULL CHECK (length(commit_sha) BETWEEN 40 AND 64), "
                "tao_luc INTEGER NOT NULL, "
                "kien_truc_json TEXT NOT NULL CHECK (json_valid(kien_truc_json)))"
            )
            conn.execute("CREATE INDEX IF NOT EXISTS idx_anh_chup_sha ON anh_chup_kien_truc (commit_sha, tao_luc DESC)")
            conn.execute("UPDATE du_an SET phien_ban_schema = 10")
            conn.execute("PRAGMA user_version = 10")
            return
    script = resources.files("nexgraph_engine.core.schema").joinpath(f"{prefix}_{v}_to_{v + 1}.sql")
    for stmt in _split_statements(script.read_text(encoding="utf-8")):
        conn.execute(stmt)


_GRAPH_FK_OFF_STEPS = frozenset({9, 13})


def _migrate(conn: sqlite3.Connection, sql_name: Literal["graph", "app", "global"], target: int) -> None:
    """Nâng cấp từng bậc trong giao dịch (bật PRAGMA foreign_keys = OFF ngoài giao dịch khi tái tạo bảng ở v9→v10, v13→v14)."""
    conn.isolation_level = None
    fk_disabled = False
    try:
        version = conn.execute("PRAGMA user_version").fetchone()[0]
        if version >= target:
            return
        v = version
        while v < target:
            if sql_name == "graph" and v in _GRAPH_FK_OFF_STEPS:
                # SQLite chỉ cho phép đổi PRAGMA foreign_keys ngoài giao dịch (quy trình tái tạo bảng 12 bước).
                conn.execute("PRAGMA foreign_keys = OFF")
                fk_disabled = True
                conn.execute("BEGIN IMMEDIATE")
                actual = conn.execute("PRAGMA user_version").fetchone()[0]
                if actual == v:
                    _run_migration_step(conn, sql_name, v)
                    fk_violations = conn.execute("PRAGMA foreign_key_check").fetchall()
                    if fk_violations:
                        raise sqlite3.IntegrityError(
                            f"Vi phạm khoá ngoại sau di trú v{v}→v{v + 1}: {fk_violations[:3]}"
                        )
                conn.execute("COMMIT")
                conn.execute("PRAGMA foreign_keys = ON")
                fk_disabled = False
                v = conn.execute("PRAGMA user_version").fetchone()[0]
            else:
                conn.execute("BEGIN IMMEDIATE")
                actual = conn.execute("PRAGMA user_version").fetchone()[0]
                while actual < target and not (sql_name == "graph" and actual in _GRAPH_FK_OFF_STEPS):
                    _run_migration_step(conn, sql_name, actual)
                    actual += 1
                conn.execute("COMMIT")
                v = conn.execute("PRAGMA user_version").fetchone()[0]
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    finally:
        if fk_disabled:
            with suppress(sqlite3.Error):
                conn.execute("PRAGMA foreign_keys = ON")
        with suppress(sqlite3.ProgrammingError):
            conn.isolation_level = "DEFERRED"


_V5_KINDS = "'route', 'document', 'concept'))"
_V6_KINDS = "'route', 'document', 'concept', 'type', 'variable', 'table', 'resource', 'config_key'))"


def _widen_node_kinds(conn: sqlite3.Connection) -> None:
    """v5 → v6: thêm giá trị vào CHECK (loai_nut IN ...) của bảng nut tại chỗ.

    Cách SQLite cho phép với thay đổi không đụng dữ liệu trên đĩa (nới CHECK): sửa câu SQL trong sqlite_schema
    rồi tăng schema_version (https://www.sqlite.org/lang_altertable.html, mục "otherwise").
    """
    row = conn.execute("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'nut'").fetchone()
    if row is None:  # CSDL rút gọn không có bảng nut: không có gì để nới
        return
    sql = row[0]
    if _V6_KINDS in sql:
        return
    if sql.count(_V5_KINDS) != 1:
        raise sqlite3.DatabaseError("Không nhận ra ràng buộc loai_nut của schema v5")
    version = conn.execute("PRAGMA schema_version").fetchone()[0]
    conn.execute("PRAGMA writable_schema = ON")
    try:
        conn.execute("UPDATE sqlite_schema SET sql = ? WHERE type = 'table' AND name = 'nut'",
                     (sql.replace(_V5_KINDS, _V6_KINDS),))
        conn.execute(f"PRAGMA schema_version = {int(version) + 1}")
    finally:
        conn.execute("PRAGMA writable_schema = OFF")


def _add_config_column(conn: sqlite3.Connection) -> None:
    cols = {r[1] for r in conn.execute("PRAGMA table_info(lan_lap_chi_muc)")}
    if cols and "gom_cau_hinh" not in cols:
        conn.execute("ALTER TABLE lan_lap_chi_muc ADD COLUMN gom_cau_hinh INTEGER NOT NULL DEFAULT 0"
                     " CHECK (gom_cau_hinh IN (0, 1))")


def _add_image_column(conn: sqlite3.Connection) -> None:
    """v7 → v8: cờ "gồm ảnh" tách khỏi `gom_media` (E10). Bỏ qua nếu cột đã có (CSDL dựng từ graph.sql mới)."""
    cols = {r[1] for r in conn.execute("PRAGMA table_info(lan_lap_chi_muc)")}
    if cols and "gom_anh" not in cols:
        conn.execute("ALTER TABLE lan_lap_chi_muc ADD COLUMN gom_anh INTEGER NOT NULL DEFAULT 0"
                     " CHECK (gom_anh IN (0, 1))")


def _add_v10_columns(conn: sqlite3.Connection) -> None:
    """v9 → v10: thêm `nut.id_graphify` và 5 cột hai trục thời gian của `ky_uc` một cách luỹ đẳng."""
    nut_cols = {r[1] for r in conn.execute("PRAGMA table_info(nut)")}
    if nut_cols and "id_graphify" not in nut_cols:
        conn.execute(
            "ALTER TABLE nut ADD COLUMN id_graphify TEXT"
            " CHECK (id_graphify IS NULL OR length(id_graphify) BETWEEN 1 AND 512)"
        )
    ky_uc_cols = {r[1] for r in conn.execute("PRAGMA table_info(ky_uc)")}
    if ky_uc_cols:
        additions = (
            ("valid_from_commit",
             "TEXT CHECK (valid_from_commit IS NULL OR length(valid_from_commit) BETWEEN 40 AND 64)"),
            ("invalid_at", "INTEGER"),
            ("expired_at", "INTEGER"),
            ("superseded_by", "INTEGER REFERENCES ky_uc (id) ON DELETE SET NULL"),
            ("trang_thai",
             "TEXT NOT NULL DEFAULT 'hieu_luc' CHECK (trang_thai IN ('hieu_luc', 'can_ra_lai', 'het_hieu_luc'))"),
        )
        for col, ddl in additions:
            if col not in ky_uc_cols:
                conn.execute(f"ALTER TABLE ky_uc ADD COLUMN {col} {ddl}")


_V11_DB_COT_COLUMNS = (
    ("mo_ta", "TEXT CHECK (mo_ta IS NULL OR length(mo_ta) <= 2000)"),
    ("ten_enum", "TEXT CHECK (ten_enum IS NULL OR length(trim(ten_enum)) BETWEEN 1 AND 255)"),
    ("nguon_mac_dinh", "TEXT CHECK (nguon_mac_dinh IS NULL OR nguon_mac_dinh IN ('db', 'app'))"),
)


def _add_v11_schema(conn: sqlite3.Connection) -> None:
    """v10 → v11 (luỹ đẳng): phiên bản bộ phân tích CSDL ở `du_an`, mô tả/enum/nguồn mặc định ở `db_cot`, bảng `db_enum`.

    Cột mới để NULL nên chỉ mục cũ được báo "dựng bằng bộ phân tích cũ" cho tới lần lập chỉ mục lại kế tiếp.
    """
    du_an_cols = {r[1] for r in conn.execute("PRAGMA table_info(du_an)")}
    if du_an_cols and "phien_ban_phan_tich_db" not in du_an_cols:
        conn.execute(
            "ALTER TABLE du_an ADD COLUMN phien_ban_phan_tich_db INTEGER"
            " CHECK (phien_ban_phan_tich_db IS NULL OR phien_ban_phan_tich_db >= 1)"
        )
    db_cot_cols = {r[1] for r in conn.execute("PRAGMA table_info(db_cot)")}
    if db_cot_cols:
        for col, ddl in _V11_DB_COT_COLUMNS:
            if col not in db_cot_cols:
                conn.execute(f"ALTER TABLE db_cot ADD COLUMN {col} {ddl}")
    conn.execute(
        "CREATE TABLE IF NOT EXISTS db_enum ("
        "ma_enum INTEGER PRIMARY KEY, "
        "schema_ten TEXT NOT NULL DEFAULT 'public' CHECK (length(trim(schema_ten)) BETWEEN 1 AND 128), "
        "ten TEXT NOT NULL CHECK (length(trim(ten)) BETWEEN 1 AND 255), "
        "gia_tri_json TEXT NOT NULL CHECK (json_valid(gia_tri_json) AND json_type(gia_tri_json) = 'array'), "
        "ma_tep INTEGER REFERENCES tep (ma_tep) ON DELETE CASCADE, "
        "dong_bat_dau INTEGER CHECK (dong_bat_dau IS NULL OR dong_bat_dau >= 1), "
        "UNIQUE (schema_ten, ten))"
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_db_enum_tep ON db_enum (ma_tep)")
    if du_an_cols:
        conn.execute("UPDATE du_an SET phien_ban_schema = 11")
    conn.execute("PRAGMA user_version = 11")


def _add_v12_schema(conn: sqlite3.Connection) -> None:
    """v11 → v12 (luỹ đẳng): thêm `resolution_inputs_digest` trên `lan_lap_chi_muc` (G004 / A04)."""
    cols = {r[1] for r in conn.execute("PRAGMA table_info(lan_lap_chi_muc)")}
    if cols and "resolution_inputs_digest" not in cols:
        conn.execute(
            "ALTER TABLE lan_lap_chi_muc ADD COLUMN resolution_inputs_digest TEXT"
            " CHECK (resolution_inputs_digest IS NULL OR (length(resolution_inputs_digest) = 64"
            " AND resolution_inputs_digest NOT GLOB '*[^0-9a-f]*'))"
        )


def _add_v13_columns(conn: sqlite3.Connection) -> None:
    """v12 → v13 (luỹ đẳng): thêm `sieu_canh_thanh_vien.vai_tro` (G022 B11) và `ky_uc.valid_at` (G030 H07)."""
    sctv_cols = {r[1] for r in conn.execute("PRAGMA table_info(sieu_canh_thanh_vien)")}
    if sctv_cols and "vai_tro" not in sctv_cols:
        conn.execute(
            "ALTER TABLE sieu_canh_thanh_vien ADD COLUMN vai_tro TEXT"
            " CHECK (vai_tro IS NULL OR length(vai_tro) <= 64)"
        )
    ky_uc_cols = {r[1] for r in conn.execute("PRAGMA table_info(ky_uc)")}
    if ky_uc_cols and "valid_at" not in ky_uc_cols:
        conn.execute("ALTER TABLE ky_uc ADD COLUMN valid_at INTEGER")


def _migrate_app_5_to_6(conn: sqlite3.Connection) -> None:
    """v5 → v6 (luỹ đẳng): thêm bảng tuỳ chọn thẻ (`tuy_chon_the`), báo cáo ghim (`bao_cao_ghim`) và tiến độ học (`tien_do_hoc`)."""
    conn.execute(
        "CREATE TABLE IF NOT EXISTS tuy_chon_the ("
        "ma_du_an TEXT NOT NULL PRIMARY KEY CHECK (ma_du_an = '__default__' OR length(ma_du_an) = 36), "
        "cau_hinh_json TEXT NOT NULL CHECK (json_valid(cau_hinh_json) AND json_type(cau_hinh_json) = 'array'), "
        "cap_nhat_luc INTEGER NOT NULL CHECK (cap_nhat_luc >= 0))"
    )
    conn.execute(
        "CREATE TABLE IF NOT EXISTS bao_cao_ghim ("
        "id INTEGER PRIMARY KEY, "
        "ma_du_an TEXT NOT NULL CHECK (length(ma_du_an) = 36), "
        "view_id TEXT NOT NULL CHECK (length(trim(view_id)) BETWEEN 1 AND 64), "
        "tieu_de TEXT NOT NULL CHECK (length(trim(tieu_de)) BETWEEN 1 AND 255), "
        "loai TEXT NOT NULL CHECK (loai IN ('summary', 'table', 'diagram', 'metrics', 'evidence')), "
        "du_lieu_json TEXT NOT NULL CHECK (json_valid(du_lieu_json)), "
        "tao_luc INTEGER NOT NULL CHECK (tao_luc >= 0))"
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_bao_cao_ghim_du_an ON bao_cao_ghim (ma_du_an, tao_luc DESC)")
    conn.execute(
        "CREATE TABLE IF NOT EXISTS tien_do_hoc ("
        "ma_du_an TEXT NOT NULL CHECK (length(ma_du_an) = 36), "
        "chang_id TEXT NOT NULL CHECK (length(trim(chang_id)) BETWEEN 1 AND 128), "
        "trang_thai TEXT NOT NULL CHECK (trang_thai IN ('chua_hoc', 'dang_hoc', 'da_hieu')), "
        "diem_quiz INTEGER CHECK (diem_quiz IS NULL OR diem_quiz BETWEEN 0 AND 100), "
        "cap_nhat_luc INTEGER NOT NULL CHECK (cap_nhat_luc >= 0), "
        "PRIMARY KEY (ma_du_an, chang_id))"
    )
    conn.execute("PRAGMA user_version = 6")


def _create_schema(conn: sqlite3.Connection, sql_name: Literal["graph", "app", "global"]) -> None:
    """Tạo schema trong một giao dịch: trọn vẹn hoặc không, chỉ fsync một lần (tự commit từng lệnh chậm ~1 s trên Windows).

    BEGIN IMMEDIATE rồi đọc lại user_version để hai tiến trình cùng mở CSDL mới không cùng tạo schema.
    Lỗi thì rollback và đóng kết nối để không giữ khoá ghi.
    """
    conn.isolation_level = None
    try:
        conn.execute("BEGIN IMMEDIATE")
        if conn.execute("PRAGMA user_version").fetchone()[0] == 0:
            for stmt in _split_statements(load_sql(sql_name)):
                conn.execute(stmt)
        conn.execute("COMMIT")
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        conn.close()
        raise
    finally:
        with suppress(sqlite3.ProgrammingError):  # đã đóng
            conn.isolation_level = "DEFERRED"


WAL_RETRY_SECONDS = 5.0  # FLAKY-SCHEMA: `journal_mode = WAL` không dùng busy_timeout khi kết nối khác đang giữ khoá
WAL_RETRY_DELAY_SECONDS = 0.02
# Hạn 5 s trên chỉ cho riêng bước `journal_mode`. Khi CSDL bị khoá vĩnh viễn, lần mở đầu tiên còn chờ
# `BEGIN IMMEDIATE` của `_create_schema` (busy_timeout 5 s) rồi ~5 s ghi schema trước khi tới đây, nên
# tổng thời gian tới lỗi `database is locked` là ~10 s (đo 10,13 s — review-58 Minor 2). Vẫn hữu hạn.


def _is_locked_error(exc: BaseException) -> bool:
    """SQLite báo bận/khoá (khác lỗi thật như CSDL hỏng hay đầy đĩa)."""
    if not isinstance(exc, sqlite3.OperationalError):
        return False
    text = str(exc).lower()
    return "locked" in text or "busy" in text


def _enable_wal(conn: sqlite3.Connection) -> None:
    """Bật WAL, thử lại khi SQLite báo bận.

    `PRAGMA journal_mode = WAL` cần khoá độc quyền; nếu kết nối khác đang mở/đọc — app và MCP mở CSDL
    lần đầu cùng lúc là tình huống thật — SQLite trả SQLITE_BUSY ngay chứ không chờ `busy_timeout`
    (CI Windows PR #53 đỏ đúng ở đây). Thử lại có giới hạn là cách SQLite khuyến nghị.
    """
    deadline = time.monotonic() + WAL_RETRY_SECONDS
    while True:
        try:
            conn.execute("PRAGMA journal_mode = WAL")
            return
        except sqlite3.OperationalError as exc:
            if not _is_locked_error(exc) or time.monotonic() >= deadline:
                raise
            time.sleep(WAL_RETRY_DELAY_SECONDS)


def _split_statements(sql: str) -> list[str]:
    out, buf = [], ""
    for line in sql.splitlines(keepends=True):
        if line.lstrip().startswith("--"):
            continue
        buf += line
        if sqlite3.complete_statement(buf):
            out.append(buf.strip())
            buf = ""
    return out


def _open(
    path: Path, sql_name: Literal["graph", "app", "global"], *, read_only: bool, wal: bool, current: int
) -> sqlite3.Connection:
    if sqlite3.sqlite_version_info < MIN_SQLITE:
        raise UnsupportedSqliteError(
            f"SQLite {sqlite3.sqlite_version} quá cũ, cần >= {'.'.join(map(str, MIN_SQLITE))}"
        )
    validate_db_path(path)
    if read_only:
        conn = connect_sqlite(f"{path.resolve().as_uri()}?mode=ro", uri=True)
    else:
        path.parent.mkdir(parents=True, exist_ok=True)
        conn = connect_sqlite(path)
    try:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA busy_timeout = 5000")
        conn.execute("PRAGMA foreign_keys = ON")
        if read_only:
            # Một truy vấn HTTP/MCP có thể đọc nhiều bảng khi graph mới được công bố.
            conn.execute("BEGIN")
        version = conn.execute("PRAGMA user_version").fetchone()[0]
        if version > current:
            raise SchemaVersionError(f"CSDL phiên bản {version}, ứng dụng chỉ hỗ trợ đến {current}")
        if 0 < version < current:
            if read_only and sql_name == "graph":
                raise SchemaOutdatedError(f"CSDL phiên bản {version} cũ hơn {current}. Mở dự án bằng ứng dụng để nâng cấp")
            if not read_only:
                _migrate(conn, sql_name, current)
        if version == 0 and not read_only:
            _create_schema(conn, sql_name)
        if wal and not read_only:
            _enable_wal(conn)
    except BaseException:
        conn.close()
        raise
    return conn


def open_graph_db(path: Path, *, read_only: bool = False) -> sqlite3.Connection:
    return _open(path, "graph", read_only=read_only, wal=True, current=GRAPH_SCHEMA_VERSION)


def open_app_db(path: Path, *, read_only: bool = False) -> sqlite3.Connection:
    return _open(path, "app", read_only=read_only, wal=True, current=APP_SCHEMA_VERSION)


def open_global_db(path: Path, *, read_only: bool = False) -> sqlite3.Connection:
    return _open(path, "global", read_only=read_only, wal=True, current=GLOBAL_SCHEMA_VERSION)
