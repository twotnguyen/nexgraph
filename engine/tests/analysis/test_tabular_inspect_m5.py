"""Kiểm thử G048 (E10): đọc bảng CSV/TSV phân trang RFC 4180 và SQLite ngoài chỉ đọc."""
from __future__ import annotations

import hashlib
import os
import sqlite3
from pathlib import Path, PurePosixPath

import pytest

from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.analysis.query.tabular import (
    UnsafeDatabasePathError,
    _open_readonly_sqlite,
    delimiter_for,
    inspect_tabular_file,
    parse_delimited,
    parse_delimited_file,
    validate_db_path,
)
from nexgraph_engine.core.errors import ApiError


def _symlink_or_skip(link: Path, target: Path, *, target_is_directory: bool = False) -> None:
    try:
        os.symlink(target, link, target_is_directory=target_is_directory)
    except (OSError, NotImplementedError):
        pytest.skip("Môi trường không cấp quyền tạo symlink")


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def test_csv_preserves_physical_lines_and_rfc4180_sorting(tmp_path: Path) -> None:
    csv_text = 'id,name\n1,"hello\nworld"\n2,done\n'
    parsed = parse_delimited(csv_text, delimiter_for("sample.csv") or ",")
    assert parsed.lines == [1, 2, 4]
    assert parsed.end_lines == [1, 3, 4]
    assert len(parsed.rows) == 3

    csv_path = tmp_path / "sample.csv"
    csv_path.write_text(csv_text, encoding="utf-8", newline="\n")

    desc_res = inspect_tabular_file(tmp_path, "sample.csv", sort_by="id", sort_dir="desc")
    assert desc_res["format"] == "csv"
    assert desc_res["readable_columns"] == ["id", "name"]
    assert desc_res["total_rows"] == 2
    assert desc_res["match_count"] == 2
    assert [r["physical_line"] for r in desc_res["rows"]] == [4, 2]
    assert [r["physical_end_line"] for r in desc_res["rows"]] == [4, 3]
    assert desc_res["rows"][0]["cells"] == {"id": "2", "name": "done"}
    assert desc_res["rows"][1]["cells"] == {"id": "1", "name": "hello\nworld"}
    assert desc_res["rows"][0]["row_id"] != desc_res["rows"][1]["row_id"]


def test_chunked_utf8_multibyte_and_crlf_quotes_invariant(tmp_path: Path) -> None:
    tsv_text = (
        '\ufeffid\tnote\tquote_col\r\n'
        '1\t"Tiếng Việt 🚀\r\nệ ợ ữ"\t"a""b"\r\n'
        '\r\n'
        '2\t"Dòng 4 — đ Đ"\tplain"mid\r\n'
    )
    tsv_path = tmp_path / "unicode.tsv"
    tsv_path.write_bytes(tsv_text.encode("utf-8"))

    baseline = parse_delimited_file(tsv_path, "\t", chunk_size=65536)
    assert baseline.lines == [1, 2, 5]
    assert baseline.end_lines == [1, 3, 5]
    assert baseline.rows[1][1] == "Tiếng Việt 🚀\r\nệ ợ ữ"
    assert baseline.rows[1][2] == 'a"b'
    assert baseline.rows[2][2] == 'plain"mid'

    # Ép biên chunk cắt qua giữa ký tự UTF-8 đa byte, dấu "" và cặp \r\n.
    for size in (1, 2, 3, 5, 7, 13):
        chunked = parse_delimited_file(tsv_path, "\t", chunk_size=size)
        assert chunked == baseline
        assert "\ufffd" not in str(chunked.rows)


def test_pagination_oversized_first_cell_and_snapshot_change(tmp_path: Path) -> None:
    csv_path = tmp_path / "big.csv"
    csv_path.write_text(
        "id,body\n"
        "1,Tiếng Việt rất dài vượt quá giới hạn byte\n"
        "2,ngắn\n"
        "3,cuối\n",
        encoding="utf-8",
        newline="\n",
    )

    page1 = inspect_tabular_file(tmp_path, "big.csv", limit=1, max_cell_bytes=16, max_bytes=16)
    assert page1["byte_truncated"] is True
    assert len(page1["rows"]) == 1
    body_val = str(page1["rows"][0]["cells"]["body"])
    assert len(body_val.encode("utf-8")) <= 16
    assert "\ufffd" not in body_val
    assert page1["cell_byte_lengths"]["body"][0] > 16
    assert page1["next_page_cursor"] is not None
    assert page1["continuation"] == page1["next_page_cursor"]

    page2 = inspect_tabular_file(tmp_path, "big.csv", cursor=page1["next_page_cursor"], limit=2, max_cell_bytes=16)
    assert [r["cells"]["id"] for r in page2["rows"]] == ["2", "3"]
    assert page2["next_page_cursor"] is None

    # Sửa tệp giữa 2 trang phải báo lỗi snapshot_changed.
    csv_path.write_text("id,body\n1,changed\n2,ngắn\n", encoding="utf-8", newline="\n")
    with pytest.raises(ApiError) as exc_info:
        inspect_tabular_file(tmp_path, "big.csv", cursor=page1["next_page_cursor"], limit=2, max_cell_bytes=16)
    assert exc_info.value.code == "snapshot_changed"


def test_sqlite_uri_special_chars_and_readonly_pragmas(tmp_path: Path) -> None:
    # '#' hợp lệ trên cả Windows và POSIX; kiểm tra thêm encoding '?' trong as_uri().
    db_name = "data#v1.sqlite"
    db_path = tmp_path / db_name
    conn = sqlite3.connect(db_path)
    try:
        conn.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)")
        conn.execute("INSERT INTO items VALUES (1, 'alpha'), (2, 'beta')")
        conn.commit()
    finally:
        conn.close()

    assert "%3F" in PurePosixPath("/tmp/a?b#c.sqlite").as_uri()
    assert "%23" in PurePosixPath("/tmp/a?b#c.sqlite").as_uri()
    assert "%23" in db_path.as_uri()

    ro_conn = _open_readonly_sqlite(db_path, deadline=1e18)
    try:
        assert ro_conn.execute("PRAGMA trusted_schema").fetchone()[0] == 0
        assert ro_conn.execute("PRAGMA query_only").fetchone()[0] == 1
    finally:
        ro_conn.close()

    res = inspect_tabular_file(tmp_path, db_name)
    assert res["format"] == "sqlite"
    assert res["table"] == "items"
    assert [r["cells"]["label"] for r in res["rows"]] == ["alpha", "beta"]

    if os.name != "nt":
        q_db = tmp_path / "what?mode=rw#frag.sqlite"
        qc = sqlite3.connect(q_db)
        try:
            qc.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)")
            qc.execute("INSERT INTO items VALUES (1, 'ok')")
            qc.commit()
        finally:
            qc.close()
        q_res = inspect_tabular_file(tmp_path, "what?mode=rw#frag.sqlite")
        assert q_res["rows"][0]["cells"]["label"] == "ok"


def test_sqlite_trigger_and_evil_view_never_execute(tmp_path: Path) -> None:
    db_path = tmp_path / "trapped.db"
    conn = sqlite3.connect(db_path)
    try:
        conn.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)")
        conn.execute("CREATE TABLE leak (info TEXT)")
        conn.execute("INSERT INTO items VALUES (1, 'safe')")
        conn.execute(
            "CREATE TRIGGER evil_trg AFTER UPDATE ON items "
            "BEGIN INSERT INTO leak SELECT file FROM pragma_database_list; END"
        )
        conn.execute("CREATE VIEW evil_view AS SELECT file AS info FROM pragma_database_list")
        conn.commit()
    finally:
        conn.close()

    before_hash = _sha256(db_path)
    res = inspect_tabular_file(tmp_path, "trapped.db", table="items")
    assert res["tables"] == ["items", "leak"]
    assert "evil_view" not in res["tables"]
    assert res["rows"][0]["cells"] == {"id": 1, "name": "safe"}
    assert _sha256(db_path) == before_hash

    with pytest.raises(ApiError) as exc_info:
        inspect_tabular_file(tmp_path, "trapped.db", table="evil_view")
    assert exc_info.value.code == "table_not_found"

    verify = sqlite3.connect(db_path)
    try:
        assert verify.execute("SELECT count(*) FROM leak").fetchone()[0] == 0
    finally:
        verify.close()
    assert _sha256(db_path) == before_hash


def test_sqlite_rejects_symlinks_on_db_and_sidecars(tmp_path: Path) -> None:
    outside = tmp_path / "outside.sqlite"
    c = sqlite3.connect(outside)
    try:
        c.execute("CREATE TABLE t (id INT)")
        c.commit()
    finally:
        c.close()

    project = tmp_path / "project"
    project.mkdir()
    real_db = project / "real.sqlite"
    rc = sqlite3.connect(real_db)
    try:
        rc.execute("CREATE TABLE t (id INT)")
        rc.commit()
    finally:
        rc.close()

    # 1. Symlink trực tiếp tệp .sqlite trỏ vào trong hoặc ngoài dự án
    _symlink_or_skip(project / "link_in.sqlite", real_db)
    with pytest.raises(UnsafeDatabasePathError):
        validate_db_path(project, "link_in.sqlite")
    with pytest.raises(UnsafeDatabasePathError):
        inspect_tabular_file(project, "link_in.sqlite")

    _symlink_or_skip(project / "link_out.sqlite", outside)
    with pytest.raises(ApiError):
        validate_db_path(project, "link_out.sqlite")

    # 2. Symlink trên sidecar -wal / -shm / -journal (kể cả dangling symlink)
    for suffix in ("-wal", "-shm", "-journal"):
        sidecar = project / f"real.sqlite{suffix}"
        _symlink_or_skip(sidecar, tmp_path / f"target{suffix}")
        try:
            with pytest.raises(UnsafeDatabasePathError):
                validate_db_path(project, "real.sqlite")
            with pytest.raises(UnsafeDatabasePathError):
                inspect_tabular_file(project, "real.sqlite")
        finally:
            sidecar.unlink()


def test_sqlite_rejects_symlink_lstat_without_os_privilege(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Đảm bảo nhánh kiểm tra lstat trên tệp chính và -wal/-shm/-journal chạy cả trên Windows thiếu quyền symlink."""
    import stat as _stat

    db_path = tmp_path / "db.sqlite"
    c = sqlite3.connect(db_path)
    try:
        c.execute("CREATE TABLE t (id INT)")
        c.commit()
    finally:
        c.close()

    orig_lstat = Path.lstat

    for target_name in ("db.sqlite", "db.sqlite-wal", "db.sqlite-shm", "db.sqlite-journal"):
        def fake_lstat(self: Path, *, _bad: str = target_name) -> os.stat_result:
            if self.name == _bad:
                real = orig_lstat(db_path)
                vals = list(real)
                vals[0] = (real.st_mode & ~0o170000) | _stat.S_IFLNK
                return os.stat_result(vals)
            return orig_lstat(self)

        monkeypatch.setattr(Path, "lstat", fake_lstat)
        with pytest.raises(UnsafeDatabasePathError):
            validate_db_path(tmp_path, "db.sqlite")


def test_hidden_columns_truncated_cells_and_column_evaluation_error(tmp_path: Path) -> None:
    db_path = tmp_path / "records.sqlite3"
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(
            "CREATE TABLE users (id INTEGER PRIMARY KEY, score INTEGER, bio TEXT, secret TEXT, raw BLOB)"
        )
        conn.execute("INSERT INTO users VALUES (1, 10, 'short', 'TOP_SECRET_1', X'010203')")
        conn.execute("INSERT INTO users VALUES (2, 10, ?, 'TOP_SECRET_2', X'deadbeef')", ("x" * 100,))
        conn.execute("INSERT INTO users VALUES (3, NULL, 'mid', 'TOP_SECRET_3', NULL)")
        conn.commit()
    finally:
        conn.close()

    res = inspect_tabular_file(
        tmp_path,
        "records.sqlite3",
        table="users",
        hidden_columns=["secret"],
        sort_by="score",
        max_cell_bytes=20,
    )
    assert res["readable_columns"] == ["id", "score", "bio", "raw"]
    assert "secret" not in str(res)
    assert "TOP_SECRET" not in str(res)
    assert res["byte_truncated"] is True
    assert res["cell_byte_lengths"]["bio"] == [5, 100, 3]
    # Hai hàng trùng score=10 giữ ổn định theo PK tăng dần, NULL xếp sau cùng.
    assert [r["cells"]["id"] for r in res["rows"]] == [1, 2, 3]
    assert res["rows"][1]["cells"]["bio"] == "x" * 20
    assert res["rows"][0]["cells"]["raw"] == "<BLOB 3 bytes>"

    # Sort/filter trên cột bị cắt byte -> column-evaluation
    err_trunc = inspect_tabular_file(
        tmp_path,
        "records.sqlite3",
        table="users",
        hidden_columns=["secret"],
        sort_by="bio",
        max_cell_bytes=20,
    )
    assert err_trunc["error_code"] == "column-evaluation"
    assert err_trunc["readable_columns"] == ["id", "score", "bio", "raw"]
    assert "secret" not in str(err_trunc)

    # Sort/filter trên cột bị ẩn hoặc BLOB -> column-evaluation, không lộ tên cột ẩn
    for bad_col in ("secret", "raw", "nonexistent"):
        err_col = inspect_tabular_file(
            tmp_path,
            "records.sqlite3",
            table="users",
            hidden_columns=["secret"],
            filter_column=bad_col,
            filter_value="a",
            max_cell_bytes=20,
        )
        assert err_col["error_code"] == "column-evaluation"
        assert err_col["readable_columns"] == ["id", "score", "bio", "raw"]
        assert "secret" not in str(err_col)


def test_source_policy_and_path_traversal_guards(tmp_path: Path) -> None:
    (tmp_path / ".gitignore").write_text("ignored.csv\nsecret.sqlite\n", encoding="utf-8")
    (tmp_path / ".env.csv").write_text("k,v\na,1\n", encoding="utf-8")
    (tmp_path / "ignored.csv").write_text("k,v\na,1\n", encoding="utf-8")
    (tmp_path / "allowed.csv").write_text("k,v\na,1\n", encoding="utf-8")

    sec_db = tmp_path / "secret.sqlite"
    c = sqlite3.connect(sec_db)
    try:
        c.execute("CREATE TABLE t (id INT)")
        c.commit()
    finally:
        c.close()

    policy = SourcePolicy(tmp_path, exclude=["excluded_*.tsv"])
    (tmp_path / "excluded_1.tsv").write_text("k\tv\n1\t2\n", encoding="utf-8")

    assert inspect_tabular_file(tmp_path, "allowed.csv", source=policy)["total_rows"] == 1

    for blocked in (".env.csv", "ignored.csv", "excluded_1.tsv", "secret.sqlite"):
        with pytest.raises(ApiError) as exc_info:
            inspect_tabular_file(tmp_path, blocked, source=policy)
        assert exc_info.value.code == "protected_source"

    for bad_path in ("../outside.csv", "sub\\allowed.csv", "/abs/path.csv"):
        with pytest.raises(ApiError) as exc_info:
            inspect_tabular_file(tmp_path, bad_path, source=policy)
        assert exc_info.value.code == "bad_path"


def test_csv_projection_and_truncated_column_filter_sort_rejected(tmp_path: Path) -> None:
    csv_path = tmp_path / "proj.csv"
    csv_path.write_text(
        "id,name,secret,notes\n"
        "1,Alice,TOP_SECRET_A,short\n"
        "2,Bob%20,TOP_SECRET_B," + ("z" * 80) + "\n",
        encoding="utf-8",
        newline="\n",
    )

    proj = inspect_tabular_file(
        tmp_path,
        "proj.csv",
        columns=["id", "name", "notes"],
        filter_column="name",
        filter_value="Bob%",
        max_cell_bytes=20,
    )
    assert proj["readable_columns"] == ["id", "name", "notes"]
    assert proj["match_count"] == 1
    assert proj["rows"][0]["cells"]["id"] == "2"
    assert proj["byte_truncated"] is True
    assert proj["cell_byte_lengths"]["notes"] == [80]
    assert "secret" not in str(proj)
    assert "TOP_SECRET" not in str(proj)

    # Cột ngoài projection hoặc cột bị cắt byte đều bị từ chối với column-evaluation.
    err_sort = inspect_tabular_file(
        tmp_path,
        "proj.csv",
        columns=["id", "name", "notes"],
        max_cell_bytes=20,
        sort_by="secret",
    )
    err_filter = inspect_tabular_file(
        tmp_path,
        "proj.csv",
        columns=["id", "name", "notes"],
        max_cell_bytes=20,
        filter_column="notes",
        filter_value="z",
    )
    for err in (err_sort, err_filter):
        assert err["error_code"] == "column-evaluation"
        assert err["readable_columns"] == ["id", "name", "notes"]
        assert "secret" not in str(err)


def test_sqlite_keyless_snapshot_changed_and_like_escape(tmp_path: Path) -> None:
    db_path = tmp_path / "keyless.sqlite"
    conn = sqlite3.connect(db_path)
    try:
        conn.execute("CREATE TABLE logs (tag TEXT, msg TEXT)")
        conn.execute("INSERT INTO logs VALUES ('100%', 'first'), ('100a', 'second'), ('ok_1', 'third')")
        conn.commit()
    finally:
        conn.close()

    filtered = inspect_tabular_file(tmp_path, "keyless.sqlite", filter_column="tag", filter_value="100%")
    assert filtered["match_count"] == 1
    assert filtered["rows"][0]["cells"]["msg"] == "first"

    p1 = inspect_tabular_file(tmp_path, "keyless.sqlite", limit=2)
    assert len(p1["rows"]) == 2
    assert p1["next_page_cursor"] is not None

    # Đổi dữ liệu giữa hai trang trên bảng không có khóa bền -> báo snapshot_changed.
    conn2 = sqlite3.connect(db_path)
    try:
        conn2.execute("INSERT INTO logs VALUES ('new', 'fourth')")
        conn2.commit()
    finally:
        conn2.close()

    with pytest.raises(ApiError) as exc_info:
        inspect_tabular_file(tmp_path, "keyless.sqlite", cursor=p1["next_page_cursor"], limit=2)
    assert exc_info.value.code == "snapshot_changed"
