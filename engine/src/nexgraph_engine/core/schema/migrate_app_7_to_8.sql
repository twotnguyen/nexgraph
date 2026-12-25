-- v7 → v8 (luỹ đẳng): thêm bảng ghi chú neo theo dòng mã (`ghi_chu_neo`, G030 H06).
-- Không có khoá ngoại trỏ sang `du_an_da_mo` để ghi chú bền vững qua rebuild `graph.db` hoặc gỡ/mở lại dự án.

CREATE TABLE IF NOT EXISTS ghi_chu_neo (
    id             TEXT    NOT NULL PRIMARY KEY CHECK (length(trim(id)) BETWEEN 1 AND 128),
    project_id     TEXT    NOT NULL CHECK (length(project_id) = 36),
    rel_path       TEXT    NOT NULL CHECK (length(trim(rel_path)) BETWEEN 1 AND 1024
                               AND rel_path NOT LIKE '/%'
                               AND instr(rel_path, char(92)) = 0),
    line           INTEGER NOT NULL CHECK (line >= 1),
    node_id        TEXT,
    content_digest TEXT    NOT NULL CHECK (length(content_digest) = 64
                               AND content_digest NOT GLOB '*[^0-9a-f]*'),
    body           TEXT    NOT NULL CHECK (length(trim(body)) BETWEEN 1 AND 8000),
    shared         INTEGER NOT NULL DEFAULT 0 CHECK (shared IN (0, 1)),
    rebind_status  TEXT    NOT NULL DEFAULT 'bound' CHECK (rebind_status IN ('bound', 'ambiguous', 'unbound')),
    author         TEXT    NOT NULL CHECK (author IN ('user', 'nex_pinned')),
    created_at     INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at     INTEGER NOT NULL CHECK (updated_at >= 0)
);
CREATE INDEX IF NOT EXISTS idx_ghi_chu_neo_project ON ghi_chu_neo (project_id, rel_path, line);

PRAGMA user_version = 8;
