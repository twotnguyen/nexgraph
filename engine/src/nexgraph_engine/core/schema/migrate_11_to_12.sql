-- v12 (G004 / A04): lưu dấu vân tay SHA-256 (64 ký tự hex) của các tệp cấu hình phân giải
-- trên `lan_lap_chi_muc` (không làm bẩn bảng `moc_tep`). Cột `resolution_inputs_digest` do
-- `_add_v12_schema` thêm luỹ đẳng.
UPDATE du_an SET phien_ban_schema = 12;
PRAGMA user_version = 12;
