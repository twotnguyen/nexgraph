-- v13 → v14 (M5 - G043 E11): thêm 'playwright_trace' vào vet_chay_lan.dinh_dang
-- và thêm bảng vet_chay_http_quan_sat kèm chỉ mục duy nhất uq_vchttp_entry.
-- Chạy dưới PRAGMA foreign_keys = OFF (do db.py quản lý ngoài giao dịch) rồi kiểm PRAGMA foreign_key_check trước COMMIT.

CREATE TABLE vet_chay_lan_v14 (
    ma_lan_chay        INTEGER PRIMARY KEY,
    run_id             TEXT    NOT NULL UNIQUE CHECK (length(trim(run_id)) BETWEEN 1 AND 128),
    dinh_dang          TEXT    NOT NULL CHECK (dinh_dang IN
                           ('nexgraph_json', 'coverage_py', 'istanbul', 'v8', 'cpu_profile', 'pprof', 'har', 'otlp', 'playwright_trace')),
    loai_tin_hieu      TEXT    NOT NULL CHECK (loai_tin_hieu IN
                           ('call_count', 'line_coverage', 'cpu_sample', 'http_request', 'span')),
    source_fingerprint TEXT    NOT NULL CHECK (length(source_fingerprint) = 64
                                               AND source_fingerprint NOT GLOB '*[^0-9a-f]*'),
    commit_sha         TEXT    CHECK (commit_sha IS NULL OR length(commit_sha) BETWEEN 40 AND 64),
    nap_luc            INTEGER NOT NULL CHECK (nap_luc >= 0)
);
INSERT INTO vet_chay_lan_v14 (
    ma_lan_chay, run_id, dinh_dang, loai_tin_hieu, source_fingerprint, commit_sha, nap_luc
)
SELECT
    ma_lan_chay, run_id, dinh_dang, loai_tin_hieu, source_fingerprint, commit_sha, nap_luc
FROM vet_chay_lan;
DROP TABLE vet_chay_lan;
ALTER TABLE vet_chay_lan_v14 RENAME TO vet_chay_lan;

-- 25. VET_CHAY_HTTP_QUAN_SAT (v14 - G043 E11) -------------------------------
CREATE TABLE IF NOT EXISTS vet_chay_http_quan_sat (
    ma_http_qs    INTEGER PRIMARY KEY,
    ma_lan_chay   INTEGER NOT NULL REFERENCES vet_chay_lan (ma_lan_chay) ON DELETE CASCADE,
    method        TEXT    NOT NULL CHECK (method IN ('GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS','ALL')),
    path_pattern  TEXT    NOT NULL CHECK (length(trim(path_pattern)) BETWEEN 1 AND 512
                                          AND instr(path_pattern, '?') = 0
                                          AND instr(path_pattern, '#') = 0
                                          AND substr(path_pattern, 1, 1) = '/'),
    status_code   INTEGER CHECK (status_code IS NULL OR status_code BETWEEN 100 AND 599),
    so_luong      INTEGER NOT NULL CHECK (so_luong >= 1),
    ma_nut_route  INTEGER REFERENCES nut (ma_nut) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_vchttp_entry
    ON vet_chay_http_quan_sat (ma_lan_chay, method, path_pattern, ifnull(status_code, -1));
CREATE INDEX IF NOT EXISTS idx_vchttp_lan ON vet_chay_http_quan_sat (ma_lan_chay);
CREATE INDEX IF NOT EXISTS idx_vchttp_route ON vet_chay_http_quan_sat (ma_nut_route);

UPDATE du_an SET phien_ban_schema = 14;
PRAGMA user_version = 14;
