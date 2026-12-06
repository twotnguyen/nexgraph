"""Sinh cạnh TESTED_BY (nút được kiểm thử -> test) từ cạnh CALLS trong tệp kiểm thử,
và (với tệp kiểm thử không có cạnh CALLS như *.spec.ts dùng callback ẩn danh) suy từ cạnh IMPORTS."""
from __future__ import annotations

from nexgraph_engine.storage.store.graph_store import GraphStore

_IMPORT_SCORE = 0.6
# Cùng tên với graphify_import.mapping.EXTERNAL_FILE; giữ cục bộ để không tạo vòng package `index ↔ graphify_import`.
_EXTERNAL_FILE = "__(graphify-external)"
_NON_TESTABLE_KINDS = "('directory', 'repository', 'concept')"

_CALL_FILES = (
    "CREATE TEMP TABLE _tb_call_files AS"
    " SELECT DISTINCT s.ma_tep FROM canh c"
    " JOIN nut s ON s.ma_nut = c.ma_nut_nguon"
    " JOIN nut d ON d.ma_nut = c.ma_nut_dich"
    " WHERE c.loai_canh = 'CALLS' AND s.la_kiem_thu = 1 AND d.la_kiem_thu = 0 AND s.ma_tep IS NOT NULL"
)

_SYMBOL_IMPORTS = (
    "CREATE TEMP TABLE _tb_sym_imp AS"
    " SELECT DISTINCT s.ma_nut AS test, d.ma_tep AS target_file"
    " FROM canh c"
    " JOIN nut s ON s.ma_nut = c.ma_nut_nguon"
    " JOIN tep ts ON ts.ma_tep = s.ma_tep"
    " JOIN nut d ON d.ma_nut = c.ma_nut_dich"
    " JOIN tep td ON td.ma_tep = d.ma_tep"
    " WHERE c.loai_canh = 'IMPORTS' AND s.loai_nut = 'file' AND s.la_kiem_thu = 1"
    " AND d.la_kiem_thu = 0 AND d.loai_nut != 'file'"
    f" AND d.loai_nut NOT IN {_NON_TESTABLE_KINDS} AND td.duong_dan_tuong_doi != ?"
    " AND NOT EXISTS (SELECT 1 FROM temp._tb_call_files cf WHERE cf.ma_tep = s.ma_tep)"
    " AND (ts.ngon_ngu IN ('typescript', 'javascript')"
    "   OR NOT EXISTS (SELECT 1 FROM nut x WHERE x.ma_tep = s.ma_tep AND x.loai_nut != 'file'))"
)

_DESIRED = (
    "CREATE TEMP TABLE _tb AS"
    " SELECT c.ma_nut_dich AS tested, c.ma_nut_nguon AS test,"
    " 'direct' AS sub, max(c.diem_tin_cay) AS score"
    " FROM canh c JOIN nut s ON s.ma_nut = c.ma_nut_nguon JOIN nut d ON d.ma_nut = c.ma_nut_dich"
    " WHERE c.loai_canh = 'CALLS' AND s.la_kiem_thu = 1 AND d.la_kiem_thu = 0"
    " GROUP BY 1, 2"
    " UNION ALL"
    " SELECT DISTINCT c.ma_nut_dich AS tested, c.ma_nut_nguon AS test,"
    f" 'import' AS sub, {_IMPORT_SCORE} AS score"
    " FROM canh c"
    " JOIN nut s ON s.ma_nut = c.ma_nut_nguon"
    " JOIN tep ts ON ts.ma_tep = s.ma_tep"
    " JOIN nut d ON d.ma_nut = c.ma_nut_dich"
    " JOIN tep td ON td.ma_tep = d.ma_tep"
    " WHERE c.loai_canh = 'IMPORTS' AND s.loai_nut = 'file' AND s.la_kiem_thu = 1"
    " AND d.la_kiem_thu = 0"
    f" AND d.loai_nut NOT IN {_NON_TESTABLE_KINDS} AND td.duong_dan_tuong_doi != ?"
    " AND NOT EXISTS (SELECT 1 FROM temp._tb_call_files cf WHERE cf.ma_tep = s.ma_tep)"
    " AND (ts.ngon_ngu IN ('typescript', 'javascript')"
    "   OR NOT EXISTS (SELECT 1 FROM nut x WHERE x.ma_tep = s.ma_tep AND x.loai_nut != 'file'))"
    " AND (d.loai_nut != 'file' OR NOT EXISTS ("
    "   SELECT 1 FROM temp._tb_sym_imp si WHERE si.test = s.ma_nut AND si.target_file = d.ma_tep))"
)


def derive_tested_by(store: GraphStore) -> int:
    """Đồng bộ tập cạnh TESTED_BY với các cạnh CALLS hiện có (và fallback IMPORTS cho tệp test không có CALLS),
    thêm cái thiếu, bỏ cái thừa, giữ nguyên `ma_canh`. Trả về số cạnh TESTED_BY sau khi đồng bộ.
    """
    c = store.conn
    c.execute("DROP TABLE IF EXISTS temp._tb")
    c.execute("DROP TABLE IF EXISTS temp._tb_sym_imp")
    c.execute("DROP TABLE IF EXISTS temp._tb_call_files")
    c.execute(_CALL_FILES)
    c.execute("CREATE UNIQUE INDEX temp._tb_cf_pk ON _tb_call_files (ma_tep)")
    c.execute(_SYMBOL_IMPORTS, (_EXTERNAL_FILE,))
    c.execute("CREATE UNIQUE INDEX temp._tb_si_pk ON _tb_sym_imp (test, target_file)")
    c.execute(_DESIRED, (_EXTERNAL_FILE,))
    # Không có chỉ mục thì DELETE/UPDATE quét cả bảng tạm cho từng cạnh TESTED_BY hiện có: 41 s + 41 s ở 62.000 cạnh (hermes-agent, H6).
    c.execute("CREATE UNIQUE INDEX temp._tb_key ON _tb (tested, test)")
    c.execute(
        "DELETE FROM canh WHERE loai_canh = 'TESTED_BY' AND NOT EXISTS ("
        " SELECT 1 FROM temp._tb t WHERE t.tested = canh.ma_nut_nguon AND t.test = canh.ma_nut_dich)")
    c.execute(
        "UPDATE canh SET"
        " diem_tin_cay = (SELECT t.score FROM temp._tb t"
        " WHERE t.tested = canh.ma_nut_nguon AND t.test = canh.ma_nut_dich),"
        " loai_con = (SELECT t.sub FROM temp._tb t"
        " WHERE t.tested = canh.ma_nut_nguon AND t.test = canh.ma_nut_dich)"
        " WHERE loai_canh = 'TESTED_BY'")
    c.execute(
        "INSERT INTO canh (ma_nut_nguon, ma_nut_dich, loai_canh, loai_con, muc_tin_cay, diem_tin_cay, nguon_goc)"
        " SELECT t.tested, t.test, 'TESTED_BY', t.sub, 'INFERRED', t.score, 'resolver' FROM temp._tb t"
        " WHERE NOT EXISTS (SELECT 1 FROM canh x WHERE x.loai_canh = 'TESTED_BY'"
        " AND x.ma_nut_nguon = t.tested AND x.ma_nut_dich = t.test)")
    c.execute("DROP TABLE temp._tb")
    c.execute("DROP TABLE temp._tb_sym_imp")
    c.execute("DROP TABLE temp._tb_call_files")
    store.commit()
    return c.execute("SELECT count(*) FROM canh WHERE loai_canh = 'TESTED_BY'").fetchone()[0]
