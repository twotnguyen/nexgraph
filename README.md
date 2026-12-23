# NexGraph

NexGraph là ứng dụng desktop local-first (Windows x64 & macOS arm64) biến thư mục mã nguồn thành đồ thị tri thức SQLite để khám phá kiến trúc, tìm ký hiệu, lần luồng thực thi, phân tích lược đồ CSDL (ERD), xem vùng ảnh hưởng khi sửa mã, và làm việc cùng trợ lý AI **Nex** tích hợp trình soạn thảo Monaco.

- **Ngôn ngữ phân tích:** hỗ trợ đầy đủ 5 ngôn ngữ cốt lõi (TypeScript/JavaScript, Python, C#, Dart) trên pipeline kết hợp ghi trực tiếp SQLite, bộ phân giải chuyên sâu M5 (tuyến HTTP, ORM/CSDL, điều hướng UI) cho **Java/Kotlin, Go, PHP, Swift, Ruby, Rust**, và ~40 ngôn ngữ ở chế độ tương thích Graphify.
- **Không gian làm việc thống nhất:** 16 thẻ góc nhìn phẳng dùng chung một khung `ViewShell` 3 lớp (`Tổng quan`, `Kiến trúc`, `Sơ đồ`, `API`, `Kiến trúc C4`, `Tech stack`, `Hạ tầng`, `Màn hình`, `Bản đồ`, `Luồng`, `Cơ sở dữ liệu`, `Graph`, `Lịch sử`, `Học dự án`, `Báo cáo`, `Nâng cấp` — kèm `Pull request` khi có PR GitHub), hỗ trợ ghim/ẩn/sắp xếp thẻ và xuất gói báo cáo HTML/DOCX/PDF.
- **Trợ lý AI Nex:** chạy trên sidecar **OpenCode 2.6.7** đóng kèm, nạp sẵn máy chủ MCP của NexGraph (`--file-guard strict`, `SourcePolicy`). Hỗ trợ model miễn phí mặc định OpenCode Console, API key (`safeStorage`), OAuth, Ollama cục bộ và endpoint OpenAI-compatible. **Hỏi** và **Kế hoạch** chỉ đọc; **Sửa** duyệt từng diff kèm checkpoint hoàn tác; quyền chạy lệnh `shell` tắt mặc định và lọc sạch biến môi trường bí mật. Mọi tính năng đồ thị cục bộ hoạt động đầy đủ khi không kết nối AI.

## Bắt đầu

Cần Git, Node.js ≥ 22.19 (khuyến nghị Node.js 24), `pnpm` 11.24.0 và `uv` trong `PATH`.

```sh
git clone https://github.com/twotnguyen/nexgraph.git
cd nexgraph
pnpm run setup:dev
pnpm dev
```

Bộ cài đóng gói sẵn tải ở [GitHub Releases](https://github.com/twotnguyen/nexgraph/releases).

## Tài liệu kỹ thuật

- [Kiến trúc và luồng xử lý](docs/architecture.md)
- [Mô hình dữ liệu SQLite (Graph v11, App v6, Global v2)](docs/data-model.md)
- [Ranh giới module và luật phụ thuộc](docs/module-boundaries.md)
- [Cài đặt, cấu hình MCP & Git hook](docs/install-notes.md)
- [Trợ lý AI Nex: tài khoản, quyền, ngữ cảnh và hoàn tác](docs/ai-workbench.md)
- [Kiểm thử và CI](docs/testing.md)
- [Quy trình phát hành bộ cài](docs/release/runbook.md)

## Cấu trúc repo

| Đường dẫn | Vai trò |
|---|---|
| [`engine/`](engine/) | Python 3.12, FastAPI, SQLite Graph v11 (23 bảng), App v6 (6 bảng), Global v2 (2 bảng), pipeline kết hợp, truy vấn đồ thị, 11 góc nhìn CSDL (ERD, CRUD, luồng, DFD…), Advisor và MCP (40 công cụ · 41 với `--global`, 6 tài nguyên) |
| [`apps/desktop/`](apps/desktop/) | Electron, React, Monaco, công cụ phát triển (LSP/Terminal/Git/DAP/LAN/Extension), trang đồ thị offline (`nxpage://`) và sidecar Nex |
| [`packages/contracts/`](packages/contracts/) | Hợp đồng kiểu TypeScript dùng chung giữa main, preload và renderer |
| [`tools/`](tools/) | Script kiểm tra luật module, giấy phép, phiên bản và CI |
| [`design/`](design/) | Lược đồ SQL thiết kế, bộ kiểm thử ràng buộc CSDL (`kiem_thu.py`), sơ đồ UML/ERD và logo |
| [`docs/`](docs/) | Tài liệu kỹ thuật cốt lõi của sản phẩm |

## Giấy phép

Apache-2.0. Xem [LICENSE](LICENSE), [NOTICE](NOTICE), [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md), [LICENSES/EPL-2.0.txt](LICENSES/EPL-2.0.txt) và [LICENSES/MPL-2.0.txt](LICENSES/MPL-2.0.txt).
