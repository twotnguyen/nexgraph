-- global v1 → v2: mở rộng canh_lien_repo cho HTTP_CALLS (loai_con = 'http_route', muc_tin_cay IN ('INFERRED', 'AMBIGUOUS')).
CREATE TABLE canh_lien_repo_v2 (
    ma_canh         INTEGER PRIMARY KEY,
    du_an_nguon     TEXT    NOT NULL REFERENCES du_an_chung (ma_du_an) ON DELETE CASCADE,
    id_nut_nguon    TEXT    NOT NULL CHECK (length(id_nut_nguon) BETWEEN 1 AND 2048),
    du_an_dich      TEXT    NOT NULL REFERENCES du_an_chung (ma_du_an) ON DELETE CASCADE,
    id_nut_dich     TEXT    NOT NULL CHECK (length(id_nut_dich) BETWEEN 1 AND 2048),
    loai_canh       TEXT    NOT NULL CHECK (loai_canh IN ('CALLS', 'REFERENCES', 'HTTP_CALLS')),
    loai_con        TEXT    NOT NULL CHECK (loai_con IN ('member_call', 'import_symbol', 'same_type_as', 'http_route')),
    muc_tin_cay     TEXT    NOT NULL DEFAULT 'INFERRED' CHECK (muc_tin_cay IN ('INFERRED', 'AMBIGUOUS')),
    diem_tin_cay    REAL    NOT NULL CHECK (diem_tin_cay BETWEEN 0 AND 1),
    tep_bang_chung  TEXT,
    dong_bang_chung INTEGER CHECK (dong_bang_chung IS NULL OR dong_bang_chung >= 1),
    CHECK (du_an_nguon <> du_an_dich),
    UNIQUE (du_an_nguon, id_nut_nguon, du_an_dich, id_nut_dich, loai_canh)
);
INSERT INTO canh_lien_repo_v2 (
    ma_canh, du_an_nguon, id_nut_nguon, du_an_dich, id_nut_dich,
    loai_canh, loai_con, muc_tin_cay, diem_tin_cay, tep_bang_chung, dong_bang_chung
)
SELECT
    ma_canh, du_an_nguon, id_nut_nguon, du_an_dich, id_nut_dich,
    loai_canh, loai_con, muc_tin_cay, diem_tin_cay, tep_bang_chung, dong_bang_chung
FROM canh_lien_repo;
DROP TABLE canh_lien_repo;
ALTER TABLE canh_lien_repo_v2 RENAME TO canh_lien_repo;
CREATE INDEX idx_clr_dich ON canh_lien_repo (du_an_dich, id_nut_dich);
PRAGMA user_version = 2;
