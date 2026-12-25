-- v6 → v7 (luỹ đẳng): thêm bảng lộ trình học bền vững (`lo_trinh_hoc`, G017 H02)
-- và sổ điều tra (`so_dieu_tra`, G018 H09). Không có khoá ngoại trỏ sang `du_an_da_mo`
-- để dữ liệu học và điều tra còn nguyên khi gỡ/mở lại dự án hoặc rebuild `graph.db`.

CREATE TABLE IF NOT EXISTS lo_trinh_hoc (
    id             TEXT    NOT NULL PRIMARY KEY CHECK (length(trim(id)) BETWEEN 1 AND 128),
    project_id     TEXT    NOT NULL CHECK (length(project_id) = 36),
    title          TEXT    NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 255),
    payload_json   TEXT    NOT NULL CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
    revision       INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
    updated_at     INTEGER NOT NULL CHECK (updated_at >= 0),
    user_edited_at INTEGER NOT NULL CHECK (user_edited_at >= 0)
);
CREATE INDEX IF NOT EXISTS idx_lo_trinh_hoc_project ON lo_trinh_hoc (project_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS so_dieu_tra (
    id           TEXT    NOT NULL PRIMARY KEY CHECK (length(trim(id)) BETWEEN 1 AND 128),
    project_id   TEXT    NOT NULL CHECK (length(project_id) = 36),
    title        TEXT    NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 255),
    status       TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'inconclusive', 'verified', 'closed')),
    payload_json TEXT    NOT NULL CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
    version      INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    updated_at   INTEGER NOT NULL CHECK (updated_at >= 0),
    created_at   INTEGER NOT NULL CHECK (created_at >= 0)
);
CREATE INDEX IF NOT EXISTS idx_so_dieu_tra_project ON so_dieu_tra (project_id, updated_at DESC);

PRAGMA user_version = 7;
