-- v3 → v4: dọn sạch 6 bảng chết và 8 trigger đi kèm (giữ nguyên du_an_da_mo và ai_theo_du_an).
-- Xoá trigger trước rồi xoá bảng theo thứ tự con → cha để an toàn với PRAGMA foreign_keys = ON.
DROP TRIGGER IF EXISTS trg_doan_dong_y_u;
DROP TRIGGER IF EXISTS trg_doan_dong_y_i;
DROP TRIGGER IF EXISTS trg_tin_nhan_vai_tro_u;
DROP TRIGGER IF EXISTS trg_doan_vai_tro_u;
DROP TRIGGER IF EXISTS trg_doan_vai_tro_i;
DROP TRIGGER IF EXISTS trg_trich_dan_vai_tro_u;
DROP TRIGGER IF EXISTS trg_trich_dan_vai_tro_i;
DROP TRIGGER IF EXISTS trg_tin_nhan_lien_tuc;

DROP TABLE IF EXISTS doan_ma_da_gui;
DROP TABLE IF EXISTS trich_dan;
DROP TABLE IF EXISTS tin_nhan;
DROP TABLE IF EXISTS phien_chat;
DROP TABLE IF EXISTS dong_y_gui_du_lieu;
DROP TABLE IF EXISTS ket_noi_ai;

PRAGMA user_version = 4;
