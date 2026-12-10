# Biên bản nghiệm thu bộ cài `v0.2.0-alpha.8` (macOS arm64 & Windows 11 x64)

> **Trạng thái:** Mẫu chuẩn bị sẵn cho Wave 6 (chờ phát hành tag `v0.2.0-alpha.8` sau khi hoàn tất toàn bộ bản vá Wave 1–5).

## 1. Thông tin phát hành

- **Tag / Commit:** `v0.2.0-alpha.8` (`TBD`)
- **Workflow CI Release:** `TBD` (job `release` chờ `version-check`, `lint` gồm Ruff/Mypy/Biome/`check-licenses.mjs`, `module-rules`, `engine`×2, `desktop`×2, `package`×2; đồng thời kiểm `e2e` trên `macos-latest` xanh trên `main`)
- **SHA-256 macOS arm64 (`.dmg`):** `TBD`
- **SHA-256 Windows x64 (`.exe`):** `TBD`
- **Tệp đo hiệu năng E5 tương ứng:** `perf-alpha8-2026-12.json` trong `docs/benchmarks/data/` *(chờ chạy sau khi gắn tag)*

## 2. Nghiệm thu Windows 11 thật

| Hạng mục | Kết quả | Ghi chú / Bằng chứng |
|---|---|---|
| Cài đặt bộ cài `.exe` & khởi động sạch | `[ ]` Chờ chạy | |
| Lập chỉ mục dự án mẫu & đường dẫn Unicode có dấu | `[ ]` Chờ chạy | |
| 5 góc nhìn (Kiến trúc, Graph, Sơ đồ offline, Luồng, Bản đồ WebGL có nhãn) | `[ ]` Chờ chạy | |
| Trợ lý AI Nex (Hỏi có trích dẫn xác minh + Sửa có duyệt diff trên tệp CRLF) | `[ ]` Chờ chạy | |
| Trình cập nhật trong ứng dụng (nút mặc định mở trang phát hành, không tự chạy NSIS chưa ký) | `[ ]` Chờ chạy | |
| Đóng cửa sổ bằng nút `X` hệ thống (0 tiến trình `nexgraph-engine`/`opencode` sót) | `[ ]` Chờ chạy | |

## 3. Nghiệm thu macOS arm64 & Kiểm chứng GUI-01..08

| Hạng mục | Kết quả | Ghi chú |
|---|---|---|
| GUI-01: Không trùng thẻ `Xem trước`, nút thêm tệp AI hoạt động | `[ ]` Chờ chạy | |
| GUI-02: Thẻ Bản đồ WebGL có spinner, nhãn tệp rõ, nút `+`/`-`/`Vừa` | `[ ]` Chờ chạy | |
| GUI-03: Drawer thẻ Graph không che cắt nút | `[ ]` Chờ chạy | |
| GUI-04: Sơ đồ Luồng gọi không lộ Mermaid thô & tự vừa khung | `[ ]` Chờ chạy | |
| GUI-05: Bảng Gỡ lỗi hàng `ATTACH` đọc/gõ được ô Địa chỉ | `[ ]` Chờ chạy | |
| GUI-06: Lazy-start sidecar AI (0 `opencode serve` nhàn rỗi trước khi mở AI) & giữ thẻ khi về Tổng quan | `[ ]` Chờ chạy | |
| GUI-07: Màn Giấy phép render Markdown sạch & Báo cáo định dạng rõ | `[ ]` Chờ chạy | |
| GUI-08: Không lặp nhãn `Tối Tối`, không còn `Chọn qua showInfo`, Việt hoá đầy đủ | `[ ]` Chờ chạy | |
