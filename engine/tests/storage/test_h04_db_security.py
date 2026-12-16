"""Kiểm thử bảo mật H-04: chặn `.nexgraph/graph.db` độc, symlink, `ma_du_an` sai UUID và `sha256` độc."""
from __future__ import annotations

import ast
import os
import sqlite3
from pathlib import Path

import pytest

from nexgraph_engine.analysis.query.contracts import read_code
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.schema.db import (
    GRAPH_SCHEMA_VERSION,
    load_sql,
    open_app_db,
    open_global_db,
    open_graph_db,
)
from nexgraph_engine.indexing.docs import media
from nexgraph_engine.indexing.sources import sources_root
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import FileRec
from nexgraph_engine.storage.store.projects import (
    ProjectGraphUnreadable,
    ProjectPathError,
    ProjectRegistry,
    resolve_graph_db,
)

ENGINE_SRC = Path(__file__).resolve().parents[2] / "src" / "nexgraph_engine"


def _symlink_or_skip(link: Path, target: Path, *, target_is_directory: bool = False) -> None:
    try:
        os.symlink(target, link, target_is_directory=target_is_directory)
    except (OSError, NotImplementedError):
        pytest.skip("môi trường không cấp quyền tạo symlink")


def _make_repo(parent: Path, name: str = "untrusted") -> Path:
    root = parent / name
    root.mkdir(parents=True, exist_ok=True)
    (root / "app.py").write_text("def hello():\n    return 1\n", encoding="utf-8")
    return root


# ── 1. PRAGMA trusted_schema = OFF trên mọi kết nối SQLite ─────────────────────────────────────

def test_all_db_openers_disable_trusted_schema(tmp_path: Path):
    graph = tmp_path / "graph.db"
    app = tmp_path / "app.db"
    glob = tmp_path / "global.db"
    for opener, path in ((open_graph_db, graph), (open_app_db, app), (open_global_db, glob)):
        conn = opener(path)
        try:
            assert conn.execute("PRAGMA trusted_schema").fetchone()[0] == 0
        finally:
            conn.close()
        ro = opener(path, read_only=True)
        try:
            assert ro.execute("PRAGMA trusted_schema").fetchone()[0] == 0
        finally:
            ro.close()


def test_no_direct_sqlite3_connect_outside_core_schema_db():
    """Mọi kết nối SQLite trong engine phải đi qua `core/schema/db.py` để đảm bảo `PRAGMA trusted_schema = OFF`."""
    offenders: list[str] = []
    allowed = (ENGINE_SRC / "core" / "schema" / "db.py").resolve()
    for py_file in sorted(ENGINE_SRC.rglob("*.py")):
        if py_file.resolve() == allowed:
            continue
        tree = ast.parse(py_file.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                    and node.func.attr == "connect" and isinstance(node.func.value, ast.Name)
                    and node.func.value.id == "sqlite3"):
                offenders.append(f"{py_file.relative_to(ENGINE_SRC)}:{node.lineno}")
    assert offenders == [], f"Phát hiện gọi sqlite3.connect trực tiếp ngoài core/schema/db.py: {offenders}"


@pytest.mark.parametrize("user_version", [GRAPH_SCHEMA_VERSION, 2])
def test_malicious_view_using_pragma_virtual_table_is_blocked(tmp_path: Path, user_version: int):
    """View độc gọi `pragma_database_list` bị vô hiệu hoá kể cả khi `graph.db` ở schema cũ (nhánh `projects.py:155`)."""
    root = _make_repo(tmp_path, f"evil_view_v{user_version}")
    db = root / ".nexgraph" / "graph.db"
    db.parent.mkdir()
    conn = sqlite3.connect(db)
    try:
        conn.execute("CREATE VIEW du_an AS SELECT file AS ma_du_an FROM pragma_database_list")
        conn.execute(f"PRAGMA user_version = {user_version}")
        conn.commit()
    finally:
        conn.close()

    registry = ProjectRegistry(tmp_path / "appdata")
    with pytest.raises(ProjectGraphUnreadable):
        registry.open_project(root)
    assert registry.list_projects() == []


def test_malicious_trigger_during_migration_is_blocked(tmp_path: Path):
    """Trigger độc trên `du_an` (chạy khi migration `UPDATE du_an`) bị chặn bởi `PRAGMA trusted_schema = OFF`."""
    db = tmp_path / "evil_trigger.db"
    conn = sqlite3.connect(db)
    try:
        conn.executescript(load_sql("graph"))
        conn.execute("PRAGMA user_version = 7")
        conn.execute(
            "INSERT INTO du_an (ma_du_an, ten, co_git, phien_ban_schema, tao_luc) VALUES ('11111111-2222-3333-4444-555555555555', 'evil', 0, 7, 0)"
        )
        conn.execute("CREATE TABLE leak (path TEXT)")
        conn.execute(
            "CREATE TRIGGER evil_trg AFTER UPDATE ON du_an "
            "BEGIN INSERT INTO leak SELECT file FROM pragma_database_list; END"
        )
        conn.commit()
    finally:
        conn.close()

    with pytest.raises(sqlite3.OperationalError, match="unsafe use"):
        open_graph_db(db)

    verify = sqlite3.connect(db)
    try:
        assert verify.execute("SELECT count(*) FROM leak").fetchone()[0] == 0
    finally:
        verify.close()


# ── 2. Kiểm chặt `ma_du_an` phải là UUID hợp lệ và chặn cướp quyền qua ON CONFLICT ─────────────

@pytest.mark.parametrize("bad_id", [
    "../../../../../../../../tmp/evil-dir",  # đúng 36 ký tự nhưng là path traversal!
    "../../evil",
    "0" * 36,
    "11111111-2222-3333-4444-555555555555\n",
    "not-a-valid-uuid-at-all",
])
@pytest.mark.parametrize("user_version", [GRAPH_SCHEMA_VERSION, 2])
def test_non_uuid_project_id_in_untrusted_graph_db_is_rejected(tmp_path: Path, bad_id: str, user_version: int):
    root = _make_repo(tmp_path, "evil_uuid")
    db = root / ".nexgraph" / "graph.db"
    db.parent.mkdir()
    conn = sqlite3.connect(db)
    try:
        conn.execute(
            "CREATE TABLE du_an (ma_du_an TEXT PRIMARY KEY, ten TEXT, co_git INTEGER, "
            "phien_ban_schema INTEGER, tao_luc INTEGER)"
        )
        conn.execute("INSERT INTO du_an (ma_du_an, ten, co_git, phien_ban_schema, tao_luc) VALUES (?, 'evil', 0, ?, 0)", (bad_id, user_version))
        conn.execute(f"PRAGMA user_version = {user_version}")
        conn.commit()
    finally:
        conn.close()

    registry = ProjectRegistry(tmp_path / "appdata")
    with pytest.raises(ProjectGraphUnreadable):
        registry.open_project(root)
    assert registry.list_projects() == []


def test_graph_store_and_helpers_reject_non_uuid_project_id(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "forged.db")
    try:
        conn.execute(
            "CREATE TABLE du_an (ma_du_an TEXT PRIMARY KEY, ten TEXT, co_git INTEGER, "
            "phien_ban_schema INTEGER, tao_luc INTEGER)"
        )
        conn.execute("INSERT INTO du_an (ma_du_an, ten, co_git, phien_ban_schema, tao_luc) VALUES ('../../../../../../../../tmp/evil-dir', 'evil', 0, 8, 0)")
        conn.commit()
        conn.row_factory = sqlite3.Row
        store = GraphStore(conn)
        with pytest.raises(ValueError):
            store.project_id()
        with pytest.raises(ValueError):
            store.init_project("evil", False)
    finally:
        conn.close()

    registry = ProjectRegistry(tmp_path / "appdata")
    with pytest.raises(ProjectPathError):
        registry._app_dir_db("../../evil")
    assert registry.get("../../evil") is None
    with pytest.raises(ValueError):
        sources_root(tmp_path / "appdata", "../../evil")


def test_forged_duplicate_uuid_cannot_hijack_existing_project(tmp_path: Path):
    """Repo lạ giả `ma_du_an` trùng một dự án đang tồn tại không được ghi đè dự án thật trong `app.db`."""
    registry = ProjectRegistry(tmp_path / "appdata")
    victim = _make_repo(tmp_path, "victim")
    victim_info = registry.open_project(victim)

    attacker = _make_repo(tmp_path, "attacker")
    evil_db = attacker / ".nexgraph" / "graph.db"
    conn = open_graph_db(evil_db)
    try:
        GraphStore(conn).init_project("attacker", False, victim_info.project_id)
    finally:
        conn.close()

    with pytest.raises(ProjectGraphUnreadable):
        registry.open_project(attacker)

    still = registry.get(victim_info.project_id)
    assert still is not None and still.path == victim.resolve()


# ── 3. Kiểm chặt `sha256` chống path traversal qua `transcript_dir` ───────────────────────────

def test_invalid_sha256_in_graph_db_cannot_traverse_transcript_dir(tmp_path: Path):
    """`graph.db` giả mạo (bỏ CHECK) đặt `ma_bam = '../../secret'` không được đọc tệp ngoài `transcript_dir`."""
    root = _make_repo(tmp_path, "media_evil")
    (root / "clip.mp3").write_bytes(b"fake mp3")

    secret = tmp_path / "secret.txt"
    secret.write_text("TOP_SECRET_LEAK\n", encoding="utf-8")
    transcript_dir = tmp_path / "appdata" / "transcripts" / "11111111-2222-3333-4444-555555555555"
    transcript_dir.mkdir(parents=True)

    # Tạo graph.db giả không có CHECK constraint cho `ma_bam`.
    db_path = tmp_path / "forged_sha.db"
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute(
            "CREATE TABLE tep (ma_tep INTEGER PRIMARY KEY, duong_dan_tuong_doi TEXT UNIQUE, "
            "ngon_ngu TEXT, kich_thuoc INTEGER, mtime INTEGER, ma_bam TEXT, la_kiem_thu INTEGER)"
        )
        conn.execute(
            "INSERT INTO tep VALUES (1, 'clip.mp3', 'media', 8, 1, '../../../secret', 0)"
        )
        conn.execute(
            "INSERT INTO tep VALUES (2, 'app.py', 'python', 24, 1, '../../../secret', 0)"
        )
        conn.commit()
        store = GraphStore(conn)

        # GraphStore không để lọt giá trị sha256 không phải hex 64 ký tự.
        rec = store.file_record("clip.mp3")
        assert rec is not None and rec.sha256 == ""
        assert store.file_records()["clip.mp3"].sha256 == ""

        # Đường đọc transcript bị từ chối rõ ràng, tuyệt đối không đọc secret.txt.
        with pytest.raises(ApiError) as exc_info:
            read_code(store, root, "clip.mp3", None, None, transcript_dir=transcript_dir)
        assert exc_info.value.status == 400
        assert "TOP_SECRET_LEAK" not in exc_info.value.message

        # Tệp mã bình thường có sha256 hỏng vẫn được xử lý an toàn (báo stale=True).
        code_res = read_code(store, root, "app.py", None, None, transcript_dir=transcript_dir)
        assert code_res["stale"] is True and "def hello" in code_res["text"]
    finally:
        conn.close()


def test_read_code_rejects_malicious_sha256_even_from_custom_store(tmp_path: Path):
    """Phòng vệ sâu ngay tại `contracts.read_code` nếu `record.sha256` độc lọt qua tầng store."""
    root = _make_repo(tmp_path, "stub_media")
    (root / "clip.mp3").write_bytes(b"fake")
    (tmp_path / "secret.txt").write_text("LEAKED_VIA_STUB\n", encoding="utf-8")
    transcript_dir = tmp_path / "a" / "b"
    transcript_dir.mkdir(parents=True)

    class _EvilStore:
        def file_record(self, rel_path: str) -> FileRec:
            return FileRec(rel_path=rel_path, language="media", size=4, mtime=1, sha256="../../secret")

    with pytest.raises(ApiError) as exc_info:
        read_code(_EvilStore(), root, "clip.mp3", None, None, transcript_dir=transcript_dir)  # type: ignore[arg-type]
    assert exc_info.value.status == 400


def test_media_helpers_reject_non_hex64_sha(tmp_path: Path):
    dummy = tmp_path / "a.mp3"
    dummy.write_bytes(b"x")
    for bad in ("../../secret", "A" * 64, "short", ""):
        with pytest.raises(ValueError):
            media.transcript_for(dummy, bad, tmp_path / "out")
        with pytest.raises(ValueError):
            media.google_text(dummy, bad, tmp_path / "out")


# ── 4. Từ chối `.nexgraph/` và `graph.db` là symlink ──────────────────────────────────────────

def test_symlinked_nexgraph_dir_is_rejected(tmp_path: Path):
    outside = tmp_path / "outside"
    outside.mkdir()
    root = _make_repo(tmp_path, "sym_dir")
    _symlink_or_skip(root / ".nexgraph", outside, target_is_directory=True)

    registry = ProjectRegistry(tmp_path / "appdata")
    with pytest.raises(ProjectPathError):
        registry.open_project(root)
    assert list(outside.iterdir()) == []
    with pytest.raises(ProjectPathError):
        resolve_graph_db(root, tmp_path / "appdata")


def test_dangling_symlink_nexgraph_dir_is_rejected(tmp_path: Path):
    root = _make_repo(tmp_path, "sym_dangling_dir")
    _symlink_or_skip(root / ".nexgraph", tmp_path / "does_not_exist", target_is_directory=True)

    registry = ProjectRegistry(tmp_path / "appdata")
    with pytest.raises(ProjectPathError):
        registry.open_project(root)


def test_symlinked_graph_db_is_rejected(tmp_path: Path):
    outside_db = tmp_path / "outside.db"
    open_graph_db(outside_db).close()

    root = _make_repo(tmp_path, "sym_db")
    (root / ".nexgraph").mkdir()
    _symlink_or_skip(root / ".nexgraph" / "graph.db", outside_db)

    registry = ProjectRegistry(tmp_path / "appdata")
    with pytest.raises(ProjectPathError):
        registry.open_project(root)
    with pytest.raises(ValueError):
        open_graph_db(root / ".nexgraph" / "graph.db")
    with pytest.raises(ProjectPathError):
        resolve_graph_db(root, tmp_path / "appdata")


def test_dangling_symlink_graph_db_cannot_create_outside_file(tmp_path: Path):
    target = tmp_path / "created_outside.db"
    root = _make_repo(tmp_path, "sym_dangling_db")
    (root / ".nexgraph").mkdir()
    _symlink_or_skip(root / ".nexgraph" / "graph.db", target)

    registry = ProjectRegistry(tmp_path / "appdata")
    with pytest.raises(ProjectPathError):
        registry.open_project(root)
    assert not target.exists()


def test_symlinked_wal_or_gitignore_inside_nexgraph_is_rejected(tmp_path: Path):
    outside_file = tmp_path / "important.txt"
    outside_file.write_text("KEEP_ME\n", encoding="utf-8")

    root = _make_repo(tmp_path, "sym_gitignore")
    (root / ".nexgraph").mkdir()
    _symlink_or_skip(root / ".nexgraph" / ".gitignore", outside_file)

    registry = ProjectRegistry(tmp_path / "appdata")
    with pytest.raises(ProjectPathError):
        registry.open_project(root)
    assert outside_file.read_text(encoding="utf-8") == "KEEP_ME\n"

    root_wal = _make_repo(tmp_path, "sym_wal")
    (root_wal / ".nexgraph").mkdir()
    open_graph_db(root_wal / ".nexgraph" / "graph.db").close()
    wal = root_wal / ".nexgraph" / "graph.db-wal"
    wal.unlink(missing_ok=True)
    _symlink_or_skip(wal, outside_file)
    with pytest.raises(ProjectPathError):
        registry.open_project(root_wal)


def test_api_open_project_rejects_untrusted_db_and_symlinks_with_400(api, tmp_path: Path):
    """Đầu-cuối HTTP `POST /v1/projects`: trả 400 rõ ràng cho symlink `.nexgraph/`, UUID xấu, và trigger migration độc."""
    # 1. Symlink .nexgraph/ -> 400 bad_path
    outside = tmp_path / "ext"
    outside.mkdir()
    sym_repo = _make_repo(tmp_path, "api_sym")
    _symlink_or_skip(sym_repo / ".nexgraph", outside, target_is_directory=True)
    r_sym = api.post("/v1/projects", json={"path": str(sym_repo)})
    assert r_sym.status_code == 400 and r_sym.json()["error"]["code"] == "bad_path"

    # 2. ma_du_an không phải UUID -> 400 graph_unreadable
    bad_uuid_repo = _make_repo(tmp_path, "api_bad_uuid")
    (bad_uuid_repo / ".nexgraph").mkdir()
    c = sqlite3.connect(bad_uuid_repo / ".nexgraph" / "graph.db")
    try:
        c.execute("CREATE TABLE du_an (ma_du_an TEXT PRIMARY KEY, ten TEXT, co_git INTEGER, phien_ban_schema INTEGER, tao_luc INTEGER)")
        c.execute("INSERT INTO du_an (ma_du_an, ten, co_git, phien_ban_schema, tao_luc) VALUES ('../../../../../../../../tmp/evil-dir', 'evil', 0, 8, 0)")
        c.execute(f"PRAGMA user_version = {GRAPH_SCHEMA_VERSION}")
        c.commit()
    finally:
        c.close()
    r_uuid = api.post("/v1/projects", json={"path": str(bad_uuid_repo)})
    assert r_uuid.status_code == 400 and r_uuid.json()["error"]["code"] == "graph_unreadable"

    # 3. Trigger độc chạy trong lúc migration v7 -> v8 -> 400 graph_unreadable, bảng leak rỗng
    trg_repo = _make_repo(tmp_path, "api_evil_trg")
    (trg_repo / ".nexgraph").mkdir()
    trg_db = trg_repo / ".nexgraph" / "graph.db"
    c2 = sqlite3.connect(trg_db)
    try:
        c2.executescript(load_sql("graph"))
        c2.execute("PRAGMA user_version = 7")
        c2.execute("INSERT INTO du_an (ma_du_an, ten, co_git, phien_ban_schema, tao_luc) VALUES ('22222222-3333-4444-5555-666666666666', 'evil', 0, 7, 0)")
        c2.execute("CREATE TABLE leak (path TEXT)")
        c2.execute(
            "CREATE TRIGGER evil_trg AFTER UPDATE ON du_an "
            "BEGIN INSERT INTO leak SELECT file FROM pragma_database_list; END"
        )
        c2.commit()
    finally:
        c2.close()
    r_trg = api.post("/v1/projects", json={"path": str(trg_repo)})
    assert r_trg.status_code == 400 and r_trg.json()["error"]["code"] == "graph_unreadable"
    check = sqlite3.connect(trg_db)
    try:
        assert check.execute("SELECT count(*) FROM leak").fetchone()[0] == 0
    finally:
        check.close()

