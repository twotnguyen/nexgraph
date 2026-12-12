# NexGraph

NexGraph là ứng dụng desktop cho Windows và macOS dùng để lập chỉ mục thư mục mã nguồn cục bộ, khám phá kiến trúc, tìm ký hiệu và xem vùng ảnh hưởng khi sửa mã. Đề tài ưu tiên **TypeScript/JavaScript và Python** (cùng C# và Dart trong tập hỗ trợ đầy đủ, và ~40 ngôn ngữ ở mức đồ thị chung). Đồ thị dẫn tới vị trí mã nguồn cụ thể, hỗ trợ truy vết luồng thực thi và cung cấp ngữ cảnh cho trợ lý AI qua MCP.

Ứng dụng tích hợp trình soạn thảo Monaco và runtime trợ lý AI duy nhất **Nex** (sidecar **OpenCode 2.4.1** đóng kèm, nạp sẵn máy chủ MCP của NexGraph với `--file-guard strict` và `SourcePolicy`). Nex mặc định dùng được ngay tầng model miễn phí OpenCode Console (kèm cảnh báo quyền riêng tư trong hộp thoại đồng ý), đồng thời hỗ trợ API key lưu trong `safeStorage`, OAuth (ChatGPT, GitHub Copilot, OpenCode…), Ollama cục bộ và nhà cung cấp OpenAI-compatible tuỳ chỉnh. **Hỏi** và **Kế hoạch** chỉ đọc; **Sửa** hỗ trợ duyệt từng diff (hoặc tự động trong phiên cho tệp thường, luôn chặn `.env`/`.git/hooks`/symlink ngoài dự án) kèm checkpoint hoàn tác; quyền chạy lệnh `shell` tắt mặc định và lọc sạch biến môi trường bí mật khỏi tiến trình con. Mọi chức năng đồ thị cục bộ hoạt động bình thường khi chưa kết nối AI.

## Bắt đầu

Cần Git, Node.js 22.19.0 trở lên (khuyến nghị Node.js 24), pnpm `11.24.0` và uv trong `PATH`. Với checkout mới, chạy từ thư mục gốc repo:

```sh
git clone https://github.com/twotnguyen/nexgraph.git
cd nexgraph
pnpm run setup:dev
pnpm dev
```

Nếu đã clone repo, sau khi thay đổi được hợp nhất, chạy `git pull --ff-only` từ nhánh `main`, rồi chạy lại `pnpm run setup:dev` và `pnpm dev`. Bộ cài theo phiên bản tải ở [Releases](https://github.com/twotnguyen/nexgraph/releases).

Mở thư mục mã nguồn trong cửa sổ NexGraph. Dự án nhỏ được quét và lập chỉ mục tự động. Khi hoàn tất, bấm **Bắt đầu khám phá**. Cây tệp nằm bên trái, các thẻ mã nguồn và sơ đồ ở giữa, trợ lý AI ở bên phải. Mở dự án gần đây đã có chỉ mục sẽ vào thẳng không gian làm việc. Nút **← Tổng quan** mở thống kê, tùy chọn lập chỉ mục (gồm chế độ **Tương thích Graphify**), tự cập nhật theo Git và tích hợp MCP.

- [Cài và nghiệm thu bản phát hành, ảnh giao diện](docs/release/README.md)
- [Cài đặt và chạy từ mã nguồn trên Windows/macOS](docs/install-notes.md)
- [Demo nhanh với mẫu Python và kịch bản bảo vệ trên NestJS](docs/demo-script.md)
- [Danh sách kiểm trên Windows và macOS](docs/windows-checklist.md)
- [Trợ lý AI Nex: tài khoản, ngữ cảnh, quyền thực thi, lịch sử và hoàn tác](docs/ai-workbench.md)

**NexGraph Electron/Monaco** là bản dùng để bàn giao và bảo vệ (bản phát hành thử nghiệm mới nhất **0.2.0-alpha.8**, bản ổn định trước đó **0.1.2**; nhánh `main` tiếp tục bổ sung Graph v9 / ERD / nhận diện mẫu kiến trúc / Cố vấn nâng cấp). Bộ cài có engine Python và runtime trợ lý Nex đi kèm. Lệnh `pnpm dev` khởi động cùng giao diện và chạy engine từ mã nguồn.

## Đặc tả và thiết kế

- [Đặc tả hiện hành (SRS)](docs/srs/SRS.md) ghi phạm vi, hệ ca sử dụng thống nhất **UC01–UC18** và tiêu chí nghiệm thu.
- [Ma trận truy vết F1–F16](docs/srs/traceability.md) liên kết yêu cầu với ca sử dụng, kiểm thử và bằng chứng.
- [Kiến trúc và luồng xử lý](docs/srs/architecture.md), [mô hình dữ liệu SQLite v9 và các kho trên đĩa](docs/srs/data-model.md), [ranh giới module và luật phụ thuộc](docs/module-boundaries.md).
- [Sơ đồ kiến trúc, UML và ERD hiện hành](design/diagrams/README.md); [thiết kế CSDL giai đoạn Sprint 2](docs/srs/csdl/) và SQL thiết kế ở [`design/database/`](design/database/).

CI chạy kiểm tra tự động trên Windows và macOS (`lint`, `module-rules`, `engine`×2, `desktop`×2, `e2e`×2 macOS & Windows, `package`×2 đóng gói và chạy smoke ngay trên bộ cài thật với engine và Nex đi kèm; tổng **12 job** trên `main`, **14 job** trên tag `v*`). Biên bản nghiệm thu ghi riêng lần cài và chạy trên máy đích. [Workflow](.github/workflows/ci.yml) · [Biên bản thử editor và agent](docs/benchmarks/2026-11-15-editor-agent.md)

## Cấu trúc repo

| Đường dẫn | Vai trò |
|---|---|
| [`engine/`](engine/) | Python 3.12, FastAPI, SQLite v9 (19 bảng), pipeline kết hợp (đường nhóm mặc định cho TS/JS/Python/C#/Dart + chế độ tương thích Graphify 0.9.120), truy vấn đồ thị và MCP (29 công cụ, 30 với `--global`, 6 tài nguyên) |
| [`apps/desktop/`](apps/desktop/) | Electron, React, Monaco, công cụ phát triển tích hợp (F16), trang đồ thị offline (`nxpage://`) và trợ lý AI Nex (OpenCode 2.4.1) |
| [`packages/contracts/`](packages/contracts/) | Hợp đồng kiểu TypeScript dùng chung giữa main, preload và renderer |
| [`tools/`](tools/) | Script kiểm tra luật module, CI chọn lọc, đo hiệu năng và đánh giá độ đúng |
| [`design/`](design/) | Lược đồ SQL thiết kế, bộ kiểm thử CSDL, sơ đồ UML/ERD, mockup và logo |
| [`docs/`](docs/) | Đặc tả SRS, UC01–UC18, hướng dẫn chạy, kế hoạch kiểm thử và biên bản đánh giá |

## Giấy phép

Apache-2.0. Xem [LICENSE](LICENSE), [NOTICE](NOTICE), [thông tin mã bên thứ ba](THIRD_PARTY_LICENSES.md), [LICENSES/EPL-2.0.txt](LICENSES/EPL-2.0.txt) và [LICENSES/MPL-2.0.txt](LICENSES/MPL-2.0.txt).
