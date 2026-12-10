# Biên bản nghiệm thu bộ cài `v0.2.0-alpha.8` (macOS arm64 & Windows 11 x64)

> **Trạng thái (cập nhật 2026-12-10):** Bản phát hành `v0.2.0-alpha.8` (`46910255`) đã xuất bản và nghiệm thu đầy đủ trên cả macOS arm64 lẫn Windows 11 x64 — xem biên bản chính thức tại [`2026-12-10-alpha8-macos-windows.md`](2026-12-10-alpha8-macos-windows.md). Tệp này giữ làm mẫu checklist gốc.

## 1. Thông tin phát hành

- **Tag / Commit:** [`v0.2.0-alpha.8`](https://github.com/twotnguyen/nexgraph/releases/tag/v0.2.0-alpha.8) (`469102550672e134916aefd0ae2c332d8835c41f`)
- **Workflow CI Release:** [`48562638686`](https://github.com/twotnguyen/nexgraph/actions/runs/48562638686) (**14/14 job xanh**, gồm `version-check`, `audit` 0 CVE, `lint`, `module-rules`, `engine`×2, `desktop`×2, `e2e`×2 macOS + Windows 6/6 kịch bản, `package`×2, `release`)
- **SHA-256 macOS arm64 (`.dmg`, `333,47 MiB` / `349,67 MB`):** `920e4a56d6951d7befc80fbd81867053f9fe9e601c43e8129bebb4e0a10345c7`
- **SHA-256 Windows x64 (`.exe`, `319,29 MiB` / `334,80 MB`):** `92992f4c0f43a5cb52c69c8be2f19a84073d3b162d7efc9da409086dd0d1cd05`
- **Tệp đo hiệu năng E5 tương ứng:** [`perf-alpha8-macos-2026-12-10.json`](../../benchmarks/data/perf-alpha8-macos-2026-12-10.json) và [`perf-alpha8-windows-2026-12-10.json`](../../benchmarks/data/perf-alpha8-windows-2026-12-10.json) trong `docs/benchmarks/data/`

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
