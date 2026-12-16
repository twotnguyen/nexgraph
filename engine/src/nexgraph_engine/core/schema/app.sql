-- NexGraph: CSDL cá nhân (thư mục dữ liệu của ứng dụng, app.db).
-- Lược đồ v4: chỉ giữ 2 bảng đang dùng thật (du_an_da_mo, ai_theo_du_an).
-- Mỗi kết nối phải chạy: PRAGMA foreign_keys = ON;
-- Khóa API / OAuth token KHÔNG nằm trong CSDL này (Electron giữ trong kho khóa hệ điều hành).

PRAGMA user_version = 5;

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
