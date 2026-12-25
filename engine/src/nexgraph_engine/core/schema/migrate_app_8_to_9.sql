-- v8 → v9 (luỹ đẳng): thêm 3 bảng bền vững cho Mốc 4 (`luat_kien_truc`, `moc_vi_pham_kien_truc`, `hunk_da_doc`).
-- Không có khoá ngoại trỏ sang `du_an_da_mo` để dữ liệu bền vững qua rebuild `graph.db` hoặc gỡ/mở lại dự án.

CREATE TABLE IF NOT EXISTS luat_kien_truc (
    id            TEXT    NOT NULL PRIMARY KEY CHECK (length(trim(id)) BETWEEN 1 AND 128),
    project_id    TEXT    NOT NULL CHECK (length(project_id) = 36),
    rule_set_hash TEXT    NOT NULL CHECK (length(rule_set_hash) = 64 AND rule_set_hash NOT GLOB '*[^0-9a-f]*'),
    version       INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    payload_json  TEXT    NOT NULL CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
    created_at    INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at    INTEGER NOT NULL CHECK (updated_at >= 0)
);
CREATE INDEX IF NOT EXISTS idx_luat_kien_truc_project ON luat_kien_truc (project_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS moc_vi_pham_kien_truc (
    id              TEXT    NOT NULL PRIMARY KEY CHECK (length(trim(id)) BETWEEN 1 AND 128),
    project_id      TEXT    NOT NULL CHECK (length(project_id) = 36),
    rule_set_hash   TEXT    NOT NULL CHECK (length(rule_set_hash) = 64 AND rule_set_hash NOT GLOB '*[^0-9a-f]*'),
    scope_digest    TEXT    NOT NULL CHECK (length(scope_digest) = 64 AND scope_digest NOT GLOB '*[^0-9a-f]*'),
    scope_json      TEXT    NOT NULL CHECK (json_valid(scope_json) AND json_type(scope_json) = 'object'),
    violations_json TEXT    NOT NULL CHECK (json_valid(violations_json) AND json_type(violations_json) = 'array'),
    created_at      INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at      INTEGER NOT NULL CHECK (updated_at >= 0)
);
CREATE INDEX IF NOT EXISTS idx_moc_vi_pham_project ON moc_vi_pham_kien_truc (project_id, rule_set_hash, updated_at DESC);

CREATE TABLE IF NOT EXISTS hunk_da_doc (
    project_id  TEXT    NOT NULL CHECK (length(project_id) = 36),
    repo_key    TEXT    NOT NULL CHECK (length(trim(repo_key)) BETWEEN 1 AND 255),
    base_sha    TEXT    NOT NULL CHECK (length(base_sha) BETWEEN 40 AND 64),
    head_sha    TEXT    NOT NULL CHECK (length(head_sha) BETWEEN 40 AND 64),
    file_path   TEXT    NOT NULL CHECK (length(trim(file_path)) BETWEEN 1 AND 1024
                               AND file_path NOT LIKE '/%'
                               AND instr(file_path, char(92)) = 0),
    hunk_digest TEXT    NOT NULL CHECK (length(hunk_digest) = 64 AND hunk_digest NOT GLOB '*[^0-9a-f]*'),
    read_at     INTEGER NOT NULL CHECK (read_at >= 0),
    PRIMARY KEY (project_id, repo_key, base_sha, head_sha, file_path, hunk_digest)
);
CREATE INDEX IF NOT EXISTS idx_hunk_da_doc_pr ON hunk_da_doc (project_id, repo_key, base_sha, head_sha, read_at DESC);

PRAGMA user_version = 9;
