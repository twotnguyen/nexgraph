"""Mở CSDL SQLite của NexGraph (đồ thị theo project và cá nhân theo ứng dụng)."""
import sqlite3
import time
from contextlib import suppress
from importlib import resources
from pathlib import Path
from typing import Literal

GRAPH_SCHEMA_VERSION = 9
APP_SCHEMA_VERSION = 4
GLOBAL_SCHEMA_VERSION = 1  # <data_dir>/global.db (W8)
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
    if path.is_symlink():
        raise UnsafeDatabasePathError(f"Từ chối đường dẫn symlink không an toàn: {label or path}")


def validate_db_path(path: Path) -> None:
    """Chặn mở CSDL qua symlink trực tiếp, tệp phụ SQLite (-wal/-shm/-journal), hoặc thư mục `.nexgraph` là symlink."""
    db_path = Path(path)
    _reject_if_symlink(db_path)
    for suffix in _SQLITE_SIDECARS:
        _reject_if_symlink(db_path.with_name(db_path.name + suffix))
    for parent in db_path.parents:
        if parent.name == ".nexgraph":
            _reject_if_symlink(parent, ".nexgraph")
            # Kiểm tra mọi thành phần đường dẫn bên trong `.nexgraph/` tới tệp CSDL.
            cur = parent
            for part in db_path.relative_to(parent).parts:
                cur = cur / part
                _reject_if_symlink(cur, f".nexgraph/{cur.relative_to(parent).as_posix()}")
            break


def ensure_safe_nexgraph_path(root: Path, *parts: str) -> Path:
    """Trả `<root_resolved>/.nexgraph[/parts...]` sau khi xác nhận không có symlink hay thoát biên dự án (H-04)."""
    resolved_root = Path(root).resolve()
    nexgraph_dir = resolved_root / ".nexgraph"
    _reject_if_symlink(nexgraph_dir, ".nexgraph")
    if nexgraph_dir.exists() and not nexgraph_dir.is_dir():
        raise UnsafeDatabasePathError(f"Đường dẫn .nexgraph không phải thư mục hợp lệ: {nexgraph_dir}")
    current = nexgraph_dir
    for part in parts:
        if not part or part in (".", "..") or "/" in part or "\\" in part or "\x00" in part:
            raise UnsafeDatabasePathError(f"Thành phần đường dẫn không hợp lệ trong .nexgraph: {part!r}")
        current = current / part
        _reject_if_symlink(current, f".nexgraph/{'/'.join(parts)}")
    if current.exists():
        real_target = current.resolve()
        real_base = nexgraph_dir.resolve() if nexgraph_dir.exists() else nexgraph_dir
        if not real_target.is_relative_to(real_base):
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


def _migrate(conn: sqlite3.Connection, sql_name: Literal["graph", "app", "global"], target: int) -> None:
    """Nâng cấp từng bậc trong một giao dịch."""
    conn.isolation_level = None
    try:
        conn.execute("BEGIN IMMEDIATE")
        version = conn.execute("PRAGMA user_version").fetchone()[0]
        for v in range(version, target):
            prefix = {"app": "migrate_app", "global": "migrate_global"}.get(sql_name, "migrate")
            if sql_name == "graph" and v == 5:
                _widen_node_kinds(conn)
                _add_config_column(conn)
            if sql_name == "graph" and v == 7:
                _add_image_column(conn)
            script = resources.files("nexgraph_engine.core.schema").joinpath(f"{prefix}_{v}_to_{v + 1}.sql")
            for stmt in _split_statements(script.read_text(encoding="utf-8")):
                conn.execute(stmt)
        conn.execute("COMMIT")
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    finally:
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
