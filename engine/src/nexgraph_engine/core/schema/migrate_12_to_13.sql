-- v12 → v13 (M3): lưu vết chạy tách theo run_id (`vet_chay_lan`, `vet_chay_quan_sat` - G029 F04/F05).
-- Hai cột mới `sieu_canh_thanh_vien.vai_tro` (G022 B11) và `ky_uc.valid_at` (G030 H07)
-- do `_add_v13_columns` thêm luỹ đẳng trước khi chạy tập lệnh này.

CREATE TABLE IF NOT EXISTS vet_chay_lan (
    ma_lan_chay        INTEGER PRIMARY KEY,
    run_id             TEXT    NOT NULL UNIQUE CHECK (length(trim(run_id)) BETWEEN 1 AND 128),
    dinh_dang          TEXT    NOT NULL CHECK (dinh_dang IN
                           ('nexgraph_json', 'coverage_py', 'istanbul', 'v8', 'cpu_profile', 'pprof', 'har', 'otlp')),
    loai_tin_hieu      TEXT    NOT NULL CHECK (loai_tin_hieu IN
                           ('call_count', 'line_coverage', 'cpu_sample', 'http_request', 'span')),
    source_fingerprint TEXT    NOT NULL CHECK (length(source_fingerprint) = 64
                                               AND source_fingerprint NOT GLOB '*[^0-9a-f]*'),
    commit_sha         TEXT    CHECK (commit_sha IS NULL OR length(commit_sha) BETWEEN 40 AND 64),
    nap_luc            INTEGER NOT NULL CHECK (nap_luc >= 0)
);

CREATE TABLE IF NOT EXISTS vet_chay_quan_sat (
    ma_quan_sat   INTEGER PRIMARY KEY,
    ma_lan_chay   INTEGER NOT NULL REFERENCES vet_chay_lan (ma_lan_chay) ON DELETE CASCADE,
    ma_nut_nguon  INTEGER REFERENCES nut (ma_nut) ON DELETE CASCADE,
    ma_nut_dich   INTEGER REFERENCES nut (ma_nut) ON DELETE CASCADE,
    ma_tep        INTEGER REFERENCES tep (ma_tep) ON DELETE CASCADE,
    dong          INTEGER CHECK (dong IS NULL OR dong >= 1),
    cot           INTEGER CHECK (cot IS NULL OR cot >= 0),
    loai_tin_hieu TEXT    NOT NULL CHECK (loai_tin_hieu IN
                      ('call_count', 'line_coverage', 'cpu_sample', 'http_request', 'span')),
    don_vi        TEXT    NOT NULL CHECK (length(trim(don_vi)) BETWEEN 1 AND 32),
    so_luong      REAL    NOT NULL CHECK (so_luong >= 0),
    CHECK (cot IS NULL OR dong IS NOT NULL),
    CHECK (ma_tep IS NOT NULL OR ma_nut_nguon IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_vcqs_lan_chay ON vet_chay_quan_sat (ma_lan_chay);
CREATE INDEX IF NOT EXISTS idx_vcqs_nguon ON vet_chay_quan_sat (ma_nut_nguon);
CREATE INDEX IF NOT EXISTS idx_vcqs_dich ON vet_chay_quan_sat (ma_nut_dich);
CREATE INDEX IF NOT EXISTS idx_vcqs_tep ON vet_chay_quan_sat (ma_tep, dong);

UPDATE du_an SET phien_ban_schema = 13;
PRAGMA user_version = 13;
