-- v9 → v10: hợp nhất id_graphify, cạnh HTTP_CALLS/HANDLES + thu_tu_goi/nhan_dieu_khien/giai_thich,
-- siêu cạnh 3NF (sieu_canh, sieu_canh_thanh_vien + RB39), anh_chup_kien_truc và ky_uc hai trục thời gian.
-- Chạy dưới PRAGMA foreign_keys = OFF (do db.py quản lý ngoài giao dịch) rồi kiểm PRAGMA foreign_key_check trước COMMIT.

CREATE INDEX IF NOT EXISTS idx_nut_id_graphify ON nut (id_graphify);

-- Tái tạo bảng canh: giữ nguyên ma_canh, mọi dòng dữ liệu cũ, ràng buộc RB12/RB16, trigger RB22 và view v_canh_bang_chung.
DROP VIEW IF EXISTS v_canh_bang_chung;
DROP TRIGGER IF EXISTS trg_canh_bang_chung_i;
DROP TRIGGER IF EXISTS trg_canh_bang_chung_u;
DROP TRIGGER IF EXISTS trg_nut_khoang_dong_u;

CREATE TABLE canh_v10 (
    ma_canh         INTEGER PRIMARY KEY,
    ma_nut_nguon    INTEGER NOT NULL REFERENCES nut (ma_nut) ON DELETE CASCADE,
    ma_nut_dich     INTEGER NOT NULL REFERENCES nut (ma_nut) ON DELETE CASCADE,
    loai_canh       TEXT    NOT NULL CHECK (loai_canh IN
                        ('CONTAINS', 'DEFINES', 'CALLS', 'IMPORTS', 'INHERITS', 'IMPLEMENTS',
                         'REFERENCES', 'USES_TYPE', 'TESTED_BY', 'DOCUMENTS', 'DEPENDS_ON',
                         'SEMANTIC_RELATED', 'COMPOSES', 'NAVIGATES_TO', 'HTTP_CALLS', 'HANDLES')), -- RB7
    loai_con        TEXT    CHECK (loai_con IS NULL OR length(loai_con) <= 50),
    muc_tin_cay     TEXT    NOT NULL CHECK (muc_tin_cay IN
                        ('EXTRACTED', 'INFERRED', 'AMBIGUOUS')),                        -- RB7
    diem_tin_cay    REAL    NOT NULL CHECK (diem_tin_cay BETWEEN 0 AND 1),              -- RB7
    nguon_goc       TEXT    NOT NULL CHECK (nguon_goc IN ('ast', 'resolver', 'llm')),   -- RB7
    dong_bang_chung INTEGER CHECK (dong_bang_chung IS NULL OR dong_bang_chung >= 1),
    cot_bang_chung  INTEGER CHECK (cot_bang_chung IS NULL OR cot_bang_chung >= 0),
    thu_tu_goi      INTEGER CHECK (thu_tu_goi IS NULL OR thu_tu_goi >= 0),
    nhan_dieu_khien TEXT    CHECK (nhan_dieu_khien IS NULL OR nhan_dieu_khien IN
                        ('await', 'maybe', 'loop', 'await_loop', 'maybe_loop')),
    giai_thich      TEXT    CHECK (giai_thich IS NULL OR length(giai_thich) <= 2000),
    CHECK (cot_bang_chung IS NULL OR dong_bang_chung IS NOT NULL),                      -- RB12
    CHECK (loai_canh NOT IN ('CALLS', 'IMPORTS', 'INHERITS', 'IMPLEMENTS', 'REFERENCES',
                             'USES_TYPE', 'COMPOSES', 'NAVIGATES_TO', 'HTTP_CALLS', 'HANDLES')
           OR dong_bang_chung IS NOT NULL)                                              -- RB12
);
INSERT INTO canh_v10 (
    ma_canh, ma_nut_nguon, ma_nut_dich, loai_canh, loai_con,
    muc_tin_cay, diem_tin_cay, nguon_goc, dong_bang_chung, cot_bang_chung
)
SELECT
    ma_canh, ma_nut_nguon, ma_nut_dich, loai_canh, loai_con,
    muc_tin_cay, diem_tin_cay, nguon_goc, dong_bang_chung, cot_bang_chung
FROM canh;
DROP TABLE canh;
ALTER TABLE canh_v10 RENAME TO canh;

CREATE UNIQUE INDEX uq_canh ON canh (ma_nut_nguon, ma_nut_dich, loai_canh,
                                     ifnull(dong_bang_chung, -1), ifnull(cot_bang_chung, -1));
CREATE INDEX idx_canh_nguon ON canh (ma_nut_nguon, loai_canh);
CREATE INDEX idx_canh_dich  ON canh (ma_nut_dich, loai_canh);

CREATE TRIGGER trg_canh_bang_chung_i BEFORE INSERT ON canh
WHEN NEW.dong_bang_chung IS NOT NULL
BEGIN
    SELECT RAISE(ABORT, 'RB22: dong bang chung ngoai khoang dong cua nut nguon')
    FROM nut WHERE ma_nut = NEW.ma_nut_nguon AND dong_bat_dau IS NOT NULL
      AND (NEW.dong_bang_chung < dong_bat_dau OR NEW.dong_bang_chung > dong_ket_thuc);
END;
CREATE TRIGGER trg_canh_bang_chung_u BEFORE UPDATE OF dong_bang_chung, ma_nut_nguon ON canh
WHEN NEW.dong_bang_chung IS NOT NULL
BEGIN
    SELECT RAISE(ABORT, 'RB22: dong bang chung ngoai khoang dong cua nut nguon')
    FROM nut WHERE ma_nut = NEW.ma_nut_nguon AND dong_bat_dau IS NOT NULL
      AND (NEW.dong_bang_chung < dong_bat_dau OR NEW.dong_bang_chung > dong_ket_thuc);
END;
CREATE TRIGGER trg_nut_khoang_dong_u BEFORE UPDATE OF dong_bat_dau, dong_ket_thuc ON nut
WHEN NEW.dong_bat_dau IS NOT NULL
BEGIN
    SELECT RAISE(ABORT, 'RB22: khoang dong moi khong chua het bang chung cua cac canh xuat phat tu nut')
    FROM canh WHERE ma_nut_nguon = NEW.ma_nut AND dong_bang_chung IS NOT NULL
      AND (dong_bang_chung < NEW.dong_bat_dau OR dong_bang_chung > NEW.dong_ket_thuc);
END;

CREATE VIEW v_canh_bang_chung AS
SELECT c.ma_canh, c.loai_canh, c.ma_nut_nguon, c.ma_nut_dich,
       t.duong_dan_tuong_doi AS tep_bang_chung, c.dong_bang_chung, c.cot_bang_chung
FROM canh c
JOIN nut n ON n.ma_nut = c.ma_nut_nguon
LEFT JOIN tep t ON t.ma_tep = n.ma_tep;

-- Tái tạo bảng tham_chieu_chua_phan_giai: nới RB8 cho HTTP_CALLS và HANDLES, giữ nguyên ma_tc và idx_tc_duoi_ten.
CREATE TABLE tham_chieu_v10 (
    ma_tc           INTEGER PRIMARY KEY,
    ma_nut_nguon    INTEGER NOT NULL REFERENCES nut (ma_nut) ON DELETE CASCADE,
    ten_tham_chieu  TEXT    NOT NULL CHECK (length(ten_tham_chieu) BETWEEN 1 AND 500),
    loai_tham_chieu TEXT    NOT NULL CHECK (loai_tham_chieu IN
                        ('CONTAINS', 'DEFINES', 'CALLS', 'IMPORTS', 'INHERITS', 'IMPLEMENTS',
                         'REFERENCES', 'USES_TYPE', 'TESTED_BY', 'DOCUMENTS', 'DEPENDS_ON',
                         'SEMANTIC_RELATED', 'COMPOSES', 'NAVIGATES_TO', 'HTTP_CALLS', 'HANDLES')), -- RB8
    dong            INTEGER NOT NULL CHECK (dong >= 1),                                 -- RB8
    cot             INTEGER NOT NULL CHECK (cot >= 0),                                  -- RB8
    trang_thai      TEXT    NOT NULL DEFAULT 'cho' CHECK (trang_thai IN ('cho', 'that_bai')),
    UNIQUE (ma_nut_nguon, ten_tham_chieu, loai_tham_chieu, dong, cot)                   -- RB18
);
INSERT INTO tham_chieu_v10 (ma_tc, ma_nut_nguon, ten_tham_chieu, loai_tham_chieu, dong, cot, trang_thai)
SELECT ma_tc, ma_nut_nguon, ten_tham_chieu, loai_tham_chieu, dong, cot, trang_thai
FROM tham_chieu_chua_phan_giai;
DROP TABLE tham_chieu_chua_phan_giai;
ALTER TABLE tham_chieu_v10 RENAME TO tham_chieu_chua_phan_giai;

CREATE INDEX idx_tc_duoi_ten ON tham_chieu_chua_phan_giai (
    substr(ten_tham_chieu, length(rtrim(ten_tham_chieu, replace(ten_tham_chieu, '.', ''))) + 1))
    WHERE trang_thai = 'that_bai';

CREATE INDEX IF NOT EXISTS idx_ky_uc_trang_thai ON ky_uc (trang_thai, tao_luc);

-- 20. SIEU_CANH
CREATE TABLE IF NOT EXISTS sieu_canh (
    ma_sieu_canh  INTEGER PRIMARY KEY,
    id_sieu_canh  TEXT    NOT NULL UNIQUE CHECK (length(id_sieu_canh) BETWEEN 1 AND 512),  -- RB38
    nhan          TEXT    NOT NULL CHECK (length(trim(nhan)) BETWEEN 1 AND 255),
    loai_quan_he  TEXT    NOT NULL CHECK (length(trim(loai_quan_he)) BETWEEN 1 AND 100),
    muc_tin_cay   TEXT    NOT NULL CHECK (muc_tin_cay IN ('EXTRACTED', 'INFERRED', 'AMBIGUOUS')),
    diem_tin_cay  REAL    NOT NULL CHECK (diem_tin_cay BETWEEN 0 AND 1),
    nguon_goc     TEXT    NOT NULL CHECK (nguon_goc IN ('ast', 'resolver', 'llm')),
    giai_thich    TEXT    CHECK (giai_thich IS NULL OR length(giai_thich) <= 2000),
    ma_tep        INTEGER REFERENCES tep (ma_tep) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sieu_canh_tep ON sieu_canh (ma_tep);
CREATE INDEX IF NOT EXISTS idx_sieu_canh_nguon ON sieu_canh (nguon_goc);

-- 21. SIEU_CANH_THANH_VIEN + RB39
CREATE TABLE IF NOT EXISTS sieu_canh_thanh_vien (
    ma_sieu_canh INTEGER NOT NULL REFERENCES sieu_canh (ma_sieu_canh) ON DELETE CASCADE,
    ma_nut       INTEGER NOT NULL REFERENCES nut (ma_nut) ON DELETE CASCADE,
    thu_tu       INTEGER NOT NULL DEFAULT 0 CHECK (thu_tu >= 0),
    PRIMARY KEY (ma_sieu_canh, ma_nut)
);
CREATE INDEX IF NOT EXISTS idx_sctv_nut ON sieu_canh_thanh_vien (ma_nut);

CREATE TRIGGER IF NOT EXISTS trg_sieu_canh_don_mo_coi AFTER DELETE ON sieu_canh_thanh_vien
BEGIN
    DELETE FROM sieu_canh
    WHERE ma_sieu_canh = OLD.ma_sieu_canh
      AND NOT EXISTS (SELECT 1 FROM sieu_canh_thanh_vien WHERE ma_sieu_canh = OLD.ma_sieu_canh);
END;

-- 22. ANH_CHUP_KIEN_TRUC
CREATE TABLE IF NOT EXISTS anh_chup_kien_truc (
    ma_anh_chup    INTEGER PRIMARY KEY,
    commit_sha     TEXT    NOT NULL CHECK (length(commit_sha) BETWEEN 40 AND 64),
    tao_luc        INTEGER NOT NULL,
    kien_truc_json TEXT    NOT NULL CHECK (json_valid(kien_truc_json))
);
CREATE INDEX IF NOT EXISTS idx_anh_chup_sha ON anh_chup_kien_truc (commit_sha, tao_luc DESC);

UPDATE du_an SET phien_ban_schema = 10;
PRAGMA user_version = 10;
