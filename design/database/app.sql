-- NexGraph: CSDL cá nhân (thư mục dữ liệu của ứng dụng, app.db).
-- Lược đồ v9: 12 bảng (du_an_da_mo, ai_theo_du_an, chu_thich_db, tuy_chon_the, bao_cao_ghim, tien_do_hoc, lo_trinh_hoc, so_dieu_tra, ghi_chu_neo, luat_kien_truc, moc_vi_pham_kien_truc, hunk_da_doc).
-- Mỗi kết nối phải chạy: PRAGMA foreign_keys = ON;
-- Khóa API / OAuth token KHÔNG nằm trong CSDL này (Electron giữ trong kho khóa hệ điều hành).

PRAGMA user_version = 9;

-- 1. DU_AN_DA_MO ----------------------------------------------------------
CREATE TABLE du_an_da_mo (
    ma_du_an            TEXT    NOT NULL PRIMARY KEY CHECK (length(ma_du_an) = 36),
    duong_dan_tuyet_doi TEXT    NOT NULL UNIQUE CHECK (length(duong_dan_tuyet_doi) <= 2048
                            AND (duong_dan_tuyet_doi GLOB '/*'
                                 OR duong_dan_tuyet_doi GLOB '[A-Za-z]:[/\]*'
                                 OR duong_dan_tuyet_doi GLOB '[\][\]*')),               -- RB24
    ten                 TEXT    NOT NULL CHECK (length(ten) BETWEEN 1 AND 255),
    noi_luu             TEXT    NOT NULL CHECK (noi_luu IN ('trong_du_an', 'thu_muc_app')), -- RB24
    mo_lan_cuoi         INTEGER NOT NULL,
    da_go               INTEGER NOT NULL DEFAULT 0 CHECK (da_go IN (0, 1))
);

-- 2. AI_THEO_DU_AN --------------------------------------------------------
-- AI theo dự án (W9), mặc định tắt. Khoá/secret không nằm ở đây (main giữ trong SecretStore).
CREATE TABLE ai_theo_du_an (
    ma_du_an     TEXT    NOT NULL PRIMARY KEY REFERENCES du_an_da_mo (ma_du_an) ON DELETE CASCADE,
    bat          INTEGER NOT NULL DEFAULT 0 CHECK (bat IN (0, 1)),
    kieu_ket_noi TEXT    CHECK (kieu_ket_noi IS NULL OR kieu_ket_noi IN ('direct', 'app')),
    ten_model    TEXT    CHECK (ten_model IS NULL OR length(ten_model) <= 200)
);

-- 3. CHU_THICH_DB (v5) ----------------------------------------------------
-- Chú thích người dùng tự nhập cho thẻ Cơ sở dữ liệu (mô tả cột/bảng, nhãn quan hệ, tên tiến trình/tác nhân DFD).
-- Giữ ở app.db: không mất khi lập chỉ mục lại, không ghi vào thư mục dự án. Không có khoá ngoại tới du_an_da_mo
-- để chú thích còn nguyên khi người dùng gỡ dự án khỏi danh sách rồi mở lại.
CREATE TABLE chu_thich_db (
    ma_du_an     TEXT    NOT NULL CHECK (length(ma_du_an) = 36),
    loai         TEXT    NOT NULL CHECK (loai IN ('column_desc', 'table_desc', 'relation_label', 'dfd_label', 'dfd_actor')),
    khoa         TEXT    NOT NULL CHECK (length(trim(khoa)) BETWEEN 1 AND 512),
    gia_tri      TEXT    NOT NULL CHECK (length(trim(gia_tri)) BETWEEN 1 AND 2000),
    cap_nhat_luc INTEGER NOT NULL,
    PRIMARY KEY (ma_du_an, loai, khoa)
);

-- 4. TUY_CHON_THE (v6) ----------------------------------------------------
-- Thứ tự, ghim và ẩn thẻ workspace theo dự án hoặc cấu hình mặc định ('__default__').
-- Không có khoá ngoại tới du_an_da_mo để giữ cấu hình khi gỡ rồi mở lại dự án.
CREATE TABLE tuy_chon_the (
    ma_du_an      TEXT    NOT NULL PRIMARY KEY CHECK (ma_du_an = '__default__' OR length(ma_du_an) = 36),
    cau_hinh_json TEXT    NOT NULL CHECK (json_valid(cau_hinh_json) AND json_type(cau_hinh_json) = 'array'),
    cap_nhat_luc  INTEGER NOT NULL CHECK (cap_nhat_luc >= 0)
);

-- 5. BAO_CAO_GHIM (v6) ----------------------------------------------------
-- Các lát cắt view người dùng "Ghim vào Báo cáo" để tổng hợp xuất HTML/DOCX/PDF.
CREATE TABLE bao_cao_ghim (
    id           INTEGER PRIMARY KEY,
    ma_du_an     TEXT    NOT NULL CHECK (length(ma_du_an) = 36),
    view_id      TEXT    NOT NULL CHECK (length(trim(view_id)) BETWEEN 1 AND 64),
    tieu_de      TEXT    NOT NULL CHECK (length(trim(tieu_de)) BETWEEN 1 AND 255),
    loai         TEXT    NOT NULL CHECK (loai IN ('summary', 'table', 'diagram', 'metrics', 'evidence')),
    du_lieu_json TEXT    NOT NULL CHECK (json_valid(du_lieu_json)),
    tao_luc      INTEGER NOT NULL CHECK (tao_luc >= 0)
);
CREATE INDEX idx_bao_cao_ghim_du_an ON bao_cao_ghim (ma_du_an, tao_luc DESC);

-- 6. TIEN_DO_HOC (v6) -----------------------------------------------------
-- Tiến độ học dự án và điểm quiz theo từng chặng (M4), không mất khi lập chỉ mục lại.
CREATE TABLE tien_do_hoc (
    ma_du_an     TEXT    NOT NULL CHECK (length(ma_du_an) = 36),
    chang_id     TEXT    NOT NULL CHECK (length(trim(chang_id)) BETWEEN 1 AND 128),
    trang_thai   TEXT    NOT NULL CHECK (trang_thai IN ('chua_hoc', 'dang_hoc', 'da_hieu')),
    diem_quiz    INTEGER CHECK (diem_quiz IS NULL OR diem_quiz BETWEEN 0 AND 100),
    cap_nhat_luc INTEGER NOT NULL CHECK (cap_nhat_luc >= 0),
    PRIMARY KEY (ma_du_an, chang_id)
);

-- 7. LO_TRINH_HOC (v7 - G017 H02) ----------------------------------------
-- Lộ trình khám phá bền vững theo dự án (đường đi, viewport, bộ lọc, neo ổn định, ghi chú).
-- Không có khoá ngoại tới du_an_da_mo để giữ nguyên lộ trình khi gỡ/mở lại dự án hoặc rebuild graph.db.
CREATE TABLE lo_trinh_hoc (
    id             TEXT    NOT NULL PRIMARY KEY CHECK (length(trim(id)) BETWEEN 1 AND 128),
    project_id     TEXT    NOT NULL CHECK (length(project_id) = 36),
    title          TEXT    NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 255),
    payload_json   TEXT    NOT NULL CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
    revision       INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
    updated_at     INTEGER NOT NULL CHECK (updated_at >= 0),
    user_edited_at INTEGER NOT NULL CHECK (user_edited_at >= 0)
);
CREATE INDEX idx_lo_trinh_hoc_project ON lo_trinh_hoc (project_id, updated_at DESC);

-- 8. SO_DIEU_TRA (v7 - G018 H09) -----------------------------------------
-- Sổ điều tra giả thuyết, bằng chứng ủng hộ/phản bác và lịch sử hiệu đính theo dự án.
-- Không có khoá ngoại tới du_an_da_mo để giữ nguyên sổ khi gỡ/mở lại dự án hoặc rebuild graph.db.
CREATE TABLE so_dieu_tra (
    id           TEXT    NOT NULL PRIMARY KEY CHECK (length(trim(id)) BETWEEN 1 AND 128),
    project_id   TEXT    NOT NULL CHECK (length(project_id) = 36),
    title        TEXT    NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 255),
    status       TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'inconclusive', 'verified', 'closed')),
    payload_json TEXT    NOT NULL CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
    version      INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    updated_at   INTEGER NOT NULL CHECK (updated_at >= 0),
    created_at   INTEGER NOT NULL CHECK (created_at >= 0)
);
CREATE INDEX idx_so_dieu_tra_project ON so_dieu_tra (project_id, updated_at DESC);

-- 9. GHI_CHU_NEO (v8 - G030 H06) -----------------------------------------
-- Ghi chú/chú giải cạnh dòng mã và câu trả lời được ghim bền vững theo dự án, giữ qua rebuild graph.db.
-- Không có khoá ngoại tới du_an_da_mo để giữ nguyên ghi chú khi gỡ/mở lại dự án.
CREATE TABLE ghi_chu_neo (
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
CREATE INDEX idx_ghi_chu_neo_project ON ghi_chu_neo (project_id, rel_path, line);

-- 10. LUAT_KIEN_TRUC (v9 - G035 B09) -------------------------------------
-- Tập luật kiến trúc bền vững theo dự án (tách cứng khỏi luật AST trong .nexgraph/rules/).
-- Không có khoá ngoại tới du_an_da_mo để giữ nguyên luật khi gỡ/mở lại dự án hoặc rebuild graph.db.
CREATE TABLE luat_kien_truc (
    id            TEXT    NOT NULL PRIMARY KEY CHECK (length(trim(id)) BETWEEN 1 AND 128),
    project_id    TEXT    NOT NULL CHECK (length(project_id) = 36),
    rule_set_hash TEXT    NOT NULL CHECK (length(rule_set_hash) = 64 AND rule_set_hash NOT GLOB '*[^0-9a-f]*'),
    version       INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    payload_json  TEXT    NOT NULL CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
    created_at    INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at    INTEGER NOT NULL CHECK (updated_at >= 0)
);
CREATE INDEX idx_luat_kien_truc_project ON luat_kien_truc (project_id, updated_at DESC);

-- 11. MOC_VI_PHAM_KIEN_TRUC (v9 - G035 B10) -----------------------------
-- Mốc vi phạm kiến trúc (baseline đủ cấp file, folder, block) gắn project_id, rule_set_hash và scope_digest.
-- Không có khoá ngoại tới du_an_da_mo để giữ nguyên baseline khi gỡ/mở lại dự án hoặc rebuild graph.db.
CREATE TABLE moc_vi_pham_kien_truc (
    id              TEXT    NOT NULL PRIMARY KEY CHECK (length(trim(id)) BETWEEN 1 AND 128),
    project_id      TEXT    NOT NULL CHECK (length(project_id) = 36),
    rule_set_hash   TEXT    NOT NULL CHECK (length(rule_set_hash) = 64 AND rule_set_hash NOT GLOB '*[^0-9a-f]*'),
    scope_digest    TEXT    NOT NULL CHECK (length(scope_digest) = 64 AND scope_digest NOT GLOB '*[^0-9a-f]*'),
    scope_json      TEXT    NOT NULL CHECK (json_valid(scope_json) AND json_type(scope_json) = 'object'),
    violations_json TEXT    NOT NULL CHECK (json_valid(violations_json) AND json_type(violations_json) = 'array'),
    created_at      INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at      INTEGER NOT NULL CHECK (updated_at >= 0)
);
CREATE INDEX idx_moc_vi_pham_project ON moc_vi_pham_kien_truc (project_id, rule_set_hash, updated_at DESC);

-- 12. HUNK_DA_DOC (v9 - G038 G11) ----------------------------------------
-- Trạng thái hunk PR đã đọc gắn theo dự án, repo, cặp base_sha/head_sha, đường dẫn tương đối và hunk_digest.
-- Không có khoá ngoại tới du_an_da_mo để giữ nguyên dấu đã đọc khi gỡ/mở lại dự án hoặc rebuild graph.db.
CREATE TABLE hunk_da_doc (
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
CREATE INDEX idx_hunk_da_doc_pr ON hunk_da_doc (project_id, repo_key, base_sha, head_sha, read_at DESC);
