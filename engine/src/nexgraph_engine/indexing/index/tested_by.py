"""Sinh cạnh TESTED_BY (nút được kiểm thử -> test) từ cạnh CALLS / khởi tạo `new Class()` trong tệp kiểm thử,
nhận diện attribute test C# (xUnit/MSTest/NUnit) và callback test JS/TS,
và (khi cặp `(tệp kiểm thử, tệp nguồn đích)` chưa có cạnh CALLS trực tiếp) suy từ cạnh IMPORTS."""
from __future__ import annotations

import re

from nexgraph_engine.storage.store.graph_store import GraphStore

_IMPORT_SCORE = 0.6
# Mã quy tắc nguồn gốc chuẩn hóa (W1.2: `loai_con = rule_id`, <= 50 ký tự).
RULE_TESTED_BY_DIRECT = "tested_by.direct"
RULE_TESTED_BY_IMPORT_FALLBACK = "tested_by.import_fallback"
# Cùng tên với graphify_import.mapping.EXTERNAL_FILE; giữ cục bộ để không tạo vòng package `index ↔ graphify_import`.
_EXTERNAL_FILE = "__(graphify-external)"
_NON_TESTABLE_KINDS = "('directory', 'repository', 'concept')"
_IMPORT_FALLBACK_LANGS = "('typescript', 'javascript', 'python', 'dart', 'csharp')"

CSHARP_TEST_ATTRS = frozenset({
    "Fact",
    "Theory",
    "TestMethod",
    "DataTestMethod",
    "TestCase",
    "TestCaseSource",
})
_CSHARP_TEST_ATTR_NAMES = CSHARP_TEST_ATTRS | {f"{name}Attribute" for name in CSHARP_TEST_ATTRS}
CSHARP_TEST_ATTR_RE = re.compile(
    r"\[\s*(?:[A-Za-z_]\w*\.)*"
    r"(?:Fact|Theory|TestMethod|DataTestMethod|TestCase|TestCaseSource)(?:Attribute)?"
    r"\s*(?:\(|\]|,)"
)
_JS_TS_ARROW_TEST_RE = re.compile(
    r"\b(?:it|test)\s*(?:\.\s*(?:only|skip|each|todo|concurrent)(?:\s*\([^;{}]*?\))?)?\s*"
    r"\(\s*(?:(['\"`])(?:\\.|(?!\1)[^\n])*\1|[^,)\n]+)\s*,\s*"
    r"(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::\s*[^=>{;\n]+)?=>",
)

_DIRECT_CALL_PREDICATE = (
    "(c.loai_canh = 'CALLS'"
    " OR (c.loai_canh = 'REFERENCES' AND c.loai_con IN ('instantiates', 'graphify.instantiates')))"
)

_CALL_PAIRS = (
    "CREATE TEMP TABLE _tb_call_pairs AS"
    " SELECT DISTINCT s.ma_tep AS test_file, d.ma_tep AS target_file FROM canh c"
    " JOIN nut s ON s.ma_nut = c.ma_nut_nguon"
    " JOIN nut d ON d.ma_nut = c.ma_nut_dich"
    f" WHERE {_DIRECT_CALL_PREDICATE} AND s.la_kiem_thu = 1 AND d.la_kiem_thu = 0"
    " AND s.ma_tep IS NOT NULL AND d.ma_tep IS NOT NULL"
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
    " AND NOT EXISTS (SELECT 1 FROM temp._tb_call_pairs cp"
    "   WHERE cp.test_file = s.ma_tep AND cp.target_file = d.ma_tep)"
    f" AND (ts.ngon_ngu IN {_IMPORT_FALLBACK_LANGS}"
    "   OR NOT EXISTS (SELECT 1 FROM nut x WHERE x.ma_tep = s.ma_tep AND x.loai_nut != 'file'))"
)

_DESIRED = (
    "CREATE TEMP TABLE _tb AS"
    " SELECT c.ma_nut_dich AS tested, c.ma_nut_nguon AS test,"
    f" '{RULE_TESTED_BY_DIRECT}' AS sub, max(c.diem_tin_cay) AS score"
    " FROM canh c JOIN nut s ON s.ma_nut = c.ma_nut_nguon JOIN nut d ON d.ma_nut = c.ma_nut_dich"
    f" WHERE {_DIRECT_CALL_PREDICATE} AND s.la_kiem_thu = 1 AND d.la_kiem_thu = 0"
    " GROUP BY 1, 2"
    " UNION ALL"
    " SELECT DISTINCT c.ma_nut_dich AS tested, c.ma_nut_nguon AS test,"
    f" '{RULE_TESTED_BY_IMPORT_FALLBACK}' AS sub, {_IMPORT_SCORE} AS score"
    " FROM canh c"
    " JOIN nut s ON s.ma_nut = c.ma_nut_nguon"
    " JOIN tep ts ON ts.ma_tep = s.ma_tep"
    " JOIN nut d ON d.ma_nut = c.ma_nut_dich"
    " JOIN tep td ON td.ma_tep = d.ma_tep"
    " WHERE c.loai_canh = 'IMPORTS' AND s.loai_nut = 'file' AND s.la_kiem_thu = 1"
    " AND d.la_kiem_thu = 0"
    f" AND d.loai_nut NOT IN {_NON_TESTABLE_KINDS} AND td.duong_dan_tuong_doi != ?"
    " AND NOT EXISTS (SELECT 1 FROM temp._tb_call_pairs cp"
    "   WHERE cp.test_file = s.ma_tep AND cp.target_file = d.ma_tep)"
    f" AND (ts.ngon_ngu IN {_IMPORT_FALLBACK_LANGS}"
    "   OR NOT EXISTS (SELECT 1 FROM nut x WHERE x.ma_tep = s.ma_tep AND x.loai_nut != 'file'))"
    " AND (d.loai_nut != 'file' OR NOT EXISTS ("
    "   SELECT 1 FROM temp._tb_sym_imp si WHERE si.test = s.ma_nut AND si.target_file = d.ma_tep))"
)


def is_csharp_test_signature(signature: str | None) -> bool:
    """True khi chữ ký/attribute C# mang `[Fact]`, `[Theory]`, `[TestMethod]`, `[DataTestMethod]`, `[TestCase]`, `[TestCaseSource]`."""
    return bool(signature and CSHARP_TEST_ATTR_RE.search(signature))


def is_js_ts_arrow_test_snippet(text: str | None) -> bool:
    """True khi đoạn mã JS/TS chứa `it("...", () => ...)` hoặc `test("...", () => ...)`."""
    return bool(text and _JS_TS_ARROW_TEST_RE.search(text))


def _mark_csharp_attribute_tests(store: GraphStore) -> None:
    """Đánh dấu `la_kiem_thu = 1` cho phương thức/hàm C# mang attribute test xUnit/MSTest/NUnit
    ngay cả khi tên tệp không theo hậu tố `*Test.cs`/`*Tests.cs`."""
    c = store.conn
    cs_rows = c.execute(
        "SELECT n.ma_nut, n.chu_ky FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.ngon_ngu = 'csharp' AND n.la_kiem_thu = 0 AND n.loai_nut IN ('method', 'function')"
    ).fetchall()
    if not cs_rows:
        return
    pks_to_mark: set[int] = {
        int(r[0]) for r in cs_rows if is_csharp_test_signature(r[1])
    }
    attr_marks = ",".join("?" * len(_CSHARP_TEST_ATTR_NAMES))
    for r in c.execute(
        "SELECT DISTINCT n.ma_nut FROM nut n"
        " JOIN tep t ON t.ma_tep = n.ma_tep"
        " JOIN canh c ON c.ma_nut_nguon = n.ma_nut"
        " JOIN nut d ON d.ma_nut = c.ma_nut_dich"
        f" WHERE t.ngon_ngu = 'csharp' AND n.la_kiem_thu = 0 AND n.loai_nut IN ('method', 'function')"
        f" AND c.loai_canh = 'REFERENCES' AND d.nhan IN ({attr_marks})",
        tuple(sorted(_CSHARP_TEST_ATTR_NAMES)),
    ):
        pks_to_mark.add(int(r[0]))
    if not pks_to_mark:
        return
    pk_list = sorted(pks_to_mark)
    for start in range(0, len(pk_list), 400):
        chunk = pk_list[start:start + 400]
        marks = ",".join("?" * len(chunk))
        c.execute(f"UPDATE nut SET la_kiem_thu = 1 WHERE ma_nut IN ({marks})", chunk)


def derive_tested_by(store: GraphStore) -> int:
    """Đồng bộ tập cạnh TESTED_BY với các cạnh CALLS hiện có (và fallback IMPORTS theo từng cặp
    `(tệp test, tệp nguồn đích)` chưa có CALLS), thêm cái thiếu, bỏ cái thừa, giữ nguyên `ma_canh`.
    Trả về số cạnh TESTED_BY sau khi đồng bộ.
    """
    _mark_csharp_attribute_tests(store)
    c = store.conn
    c.execute("DROP TABLE IF EXISTS temp._tb")
    c.execute("DROP TABLE IF EXISTS temp._tb_sym_imp")
    c.execute("DROP TABLE IF EXISTS temp._tb_call_pairs")
    c.execute(_CALL_PAIRS)
    c.execute("CREATE UNIQUE INDEX temp._tb_cp_pk ON _tb_call_pairs (test_file, target_file)")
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
    c.execute("DROP TABLE temp._tb_call_pairs")
    store.commit()
    return c.execute("SELECT count(*) FROM canh WHERE loai_canh = 'TESTED_BY'").fetchone()[0]
