-- v4 → v5: chú thích người dùng cho thẻ Cơ sở dữ liệu (xem app.sql mục 3).
CREATE TABLE IF NOT EXISTS chu_thich_db (
    ma_du_an     TEXT    NOT NULL CHECK (length(ma_du_an) = 36),
    loai         TEXT    NOT NULL CHECK (loai IN ('column_desc', 'table_desc', 'relation_label', 'dfd_label', 'dfd_actor')),
    khoa         TEXT    NOT NULL CHECK (length(trim(khoa)) BETWEEN 1 AND 512),
    gia_tri      TEXT    NOT NULL CHECK (length(trim(gia_tri)) BETWEEN 1 AND 2000),
    cap_nhat_luc INTEGER NOT NULL,
    PRIMARY KEY (ma_du_an, loai, khoa)
);

PRAGMA user_version = 5;
