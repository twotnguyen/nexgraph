"""Tính mã băm tất định cho lược đồ SQLite và ảnh chụp đồ thị (W1.2).

`compute_schema_hash()` băm định nghĩa chuẩn hóa của `graph.sql`.
`compute_snapshot_hash(conn)` băm toàn bộ nội dung cấu trúc (`tep`, `nut`, `canh`) theo thứ tự
tất định, bỏ qua các cột biến thiên theo thời gian hoặc lần chạy (`tao_luc`, `mtime`, `ma_lan`,
khóa tự tăng `ma_tep`/`ma_nut`/`ma_canh`/`ma_khoi`) để hai lần lập chỉ mục giống nhau trên cùng
mã nguồn luôn cho cùng một SHA-256 từng byte.
"""
from __future__ import annotations

import hashlib
import json
import sqlite3
from importlib import resources


def _canonical_sql(text: str) -> str:
    """Chuẩn hóa kết thúc dòng về LF để mã băm lược đồ đồng nhất giữa macOS/Linux/Windows."""
    return text.replace("\r\n", "\n").replace("\r", "\n")


def compute_schema_hash() -> str:
    """SHA-256 (hex 64 ký tự) của tệp lược đồ `graph.sql` hiện hành."""
    sql = resources.files("nexgraph_engine.core.schema").joinpath("graph.sql").read_text(encoding="utf-8")
    return hashlib.sha256(_canonical_sql(sql).encode("utf-8")).hexdigest()


def _feed_record(hasher: hashlib._Hash, section: str, row: tuple[object, ...]) -> None:
    line = json.dumps([section, *row], ensure_ascii=False, separators=(",", ":"))
    hasher.update(line.encode("utf-8"))
    hasher.update(b"\n")


def compute_snapshot_hash(
    conn: sqlite3.Connection,
    *,
    include_files: bool = True,
    include_unresolved: bool = False,
) -> str:
    """SHA-256 tất định của đồ thị trong `conn`, bỏ qua mốc thời gian, `mtime`, `ma_lan` và khóa tự tăng.

    Thứ tự sắp xếp:
    - `tep`: theo `duong_dan_tuong_doi`
    - `nut`: theo `id_nut`
    - `canh`: theo `(nguon_id, dich_id, loai_canh, dong_bang_chung, cot_bang_chung, loai_con)`
    - `tham_chieu_chua_phan_giai` (khi `include_unresolved=True`): theo `(nguon_id, loai_tham_chieu, ten_tham_chieu, dong, cot)`
    """
    hasher = hashlib.sha256()
    hasher.update(b"nexgraph-snapshot-v1\n")

    if include_files:
        for row in conn.execute(
            "SELECT duong_dan_tuong_doi, ngon_ngu, kich_thuoc, ma_bam, la_kiem_thu, la_tep_sinh_tu_dong"
            " FROM tep"
            " ORDER BY duong_dan_tuong_doi ASC"
        ):
            _feed_record(
                hasher,
                "F",
                (row[0], row[1], int(row[2]), row[3], int(row[4]), int(row[5])),
            )

    for row in conn.execute(
        "SELECT n.id_nut, n.loai_nut, n.nhan, n.ten_day_du, n.dong_bat_dau, n.dong_ket_thuc,"
        " n.la_kiem_thu, n.nguon_goc, n.chu_ky, n.tai_lieu, t.duong_dan_tuong_doi"
        " FROM nut n"
        " LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        " ORDER BY n.id_nut ASC"
    ):
        _feed_record(
            hasher,
            "N",
            (
                row[0],
                row[1],
                row[2],
                row[3],
                row[4],
                row[5],
                int(row[6]),
                row[7],
                row[8],
                row[9],
                row[10],
            ),
        )

    for row in conn.execute(
        "SELECT ns.id_nut, nd.id_nut, c.loai_canh, c.loai_con, c.muc_tin_cay,"
        " round(c.diem_tin_cay, 6), c.nguon_goc, c.dong_bang_chung, c.cot_bang_chung"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " ORDER BY ns.id_nut ASC, nd.id_nut ASC, c.loai_canh ASC,"
        " ifnull(c.dong_bang_chung, -1) ASC, ifnull(c.cot_bang_chung, -1) ASC,"
        " ifnull(c.loai_con, '') ASC"
    ):
        _feed_record(
            hasher,
            "E",
            (
                row[0],
                row[1],
                row[2],
                row[3],
                row[4],
                float(row[5]),
                row[6],
                row[7],
                row[8],
            ),
        )

    if include_unresolved:
        for row in conn.execute(
            "SELECT n.id_nut, r.ten_tham_chieu, r.loai_tham_chieu, r.dong, r.cot, r.trang_thai"
            " FROM tham_chieu_chua_phan_giai r"
            " JOIN nut n ON n.ma_nut = r.ma_nut_nguon"
            " ORDER BY n.id_nut ASC, r.loai_tham_chieu ASC, r.ten_tham_chieu ASC, r.dong ASC, r.cot ASC"
        ):
            _feed_record(hasher, "R", (row[0], row[1], row[2], int(row[3]), int(row[4]), row[5]))

    return hasher.hexdigest()
