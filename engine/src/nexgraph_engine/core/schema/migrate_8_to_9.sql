-- v9: lược đồ cơ sở dữ liệu (Database Schema / ERD) trích xuất từ SQL DDL, Prisma, ORM, SQLite, PostgreSQL.
CREATE TABLE IF NOT EXISTS db_bang (
    ma_bang       INTEGER PRIMARY KEY,
    ma_nut        INTEGER REFERENCES nut (ma_nut) ON DELETE SET NULL,
    schema_ten    TEXT    NOT NULL DEFAULT 'public' CHECK (length(trim(schema_ten)) BETWEEN 1 AND 128),
    ten_bang      TEXT    NOT NULL CHECK (length(trim(ten_bang)) BETWEEN 1 AND 255),
    ten_day_du    TEXT    NOT NULL UNIQUE CHECK (length(trim(ten_day_du)) BETWEEN 1 AND 384),
    loai          TEXT    NOT NULL CHECK (loai IN ('table', 'view', 'collection')),
    nguon         TEXT    NOT NULL CHECK (nguon IN ('sql', 'prisma', 'orm', 'sqlite', 'postgres')),
    mo_ta         TEXT,
    ma_tep        INTEGER REFERENCES tep (ma_tep) ON DELETE CASCADE,
    dong_bat_dau  INTEGER CHECK (dong_bat_dau IS NULL OR dong_bat_dau >= 1),
    dong_ket_thuc INTEGER CHECK (dong_ket_thuc IS NULL OR dong_bat_dau IS NULL OR dong_ket_thuc >= dong_bat_dau),
    xung_dot_json TEXT    CHECK (xung_dot_json IS NULL OR (json_valid(xung_dot_json) AND json_type(xung_dot_json) = 'array'))
);
CREATE INDEX IF NOT EXISTS idx_db_bang_tep ON db_bang (ma_tep);
CREATE INDEX IF NOT EXISTS idx_db_bang_nut ON db_bang (ma_nut);
CREATE TABLE IF NOT EXISTS db_cot (
    ma_cot       INTEGER PRIMARY KEY,
    ma_bang      INTEGER NOT NULL REFERENCES db_bang (ma_bang) ON DELETE CASCADE,
    ten_cot      TEXT    NOT NULL CHECK (length(trim(ten_cot)) BETWEEN 1 AND 255),
    kieu_du_lieu TEXT    NOT NULL DEFAULT 'unknown',
    is_pk        INTEGER NOT NULL DEFAULT 0 CHECK (is_pk IN (0, 1)),
    is_fk        INTEGER NOT NULL DEFAULT 0 CHECK (is_fk IN (0, 1)),
    is_unique    INTEGER NOT NULL DEFAULT 0 CHECK (is_unique IN (0, 1)),
    is_nullable  INTEGER NOT NULL DEFAULT 1 CHECK (is_nullable IN (0, 1)),
    mac_dinh     TEXT,
    thu_tu       INTEGER NOT NULL DEFAULT 0 CHECK (thu_tu >= 0),
    UNIQUE (ma_bang, ten_cot)
);
CREATE INDEX IF NOT EXISTS idx_db_cot_bang ON db_cot (ma_bang, thu_tu);
CREATE TABLE IF NOT EXISTS db_khoa_ngoai (
    ma_fk         INTEGER PRIMARY KEY,
    ma_cot_nguon  INTEGER NOT NULL REFERENCES db_cot (ma_cot) ON DELETE CASCADE,
    ma_cot_dich   INTEGER NOT NULL REFERENCES db_cot (ma_cot) ON DELETE CASCADE,
    ten_rang_buoc TEXT,
    on_delete     TEXT    NOT NULL DEFAULT 'NO ACTION' CHECK (on_delete IN ('CASCADE', 'RESTRICT', 'SET NULL', 'NO ACTION', 'SET DEFAULT')),
    on_update     TEXT    NOT NULL DEFAULT 'NO ACTION' CHECK (on_update IN ('CASCADE', 'RESTRICT', 'SET NULL', 'NO ACTION', 'SET DEFAULT')),
    ma_tep        INTEGER REFERENCES tep (ma_tep) ON DELETE CASCADE,
    dong          INTEGER CHECK (dong IS NULL OR dong >= 1)
);
CREATE INDEX IF NOT EXISTS idx_db_fk_nguon ON db_khoa_ngoai (ma_cot_nguon);
CREATE INDEX IF NOT EXISTS idx_db_fk_dich ON db_khoa_ngoai (ma_cot_dich);
CREATE TABLE IF NOT EXISTS db_chi_muc (
    ma_chi_muc  INTEGER PRIMARY KEY,
    ma_bang     INTEGER NOT NULL REFERENCES db_bang (ma_bang) ON DELETE CASCADE,
    ten_chi_muc TEXT    NOT NULL CHECK (length(trim(ten_chi_muc)) BETWEEN 1 AND 255),
    is_unique   INTEGER NOT NULL DEFAULT 0 CHECK (is_unique IN (0, 1)),
    cot_json    TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(cot_json) AND json_type(cot_json) = 'array')
);
CREATE INDEX IF NOT EXISTS idx_db_chi_muc_bang ON db_chi_muc (ma_bang);
UPDATE du_an SET phien_ban_schema = 9;
PRAGMA user_version = 9;
