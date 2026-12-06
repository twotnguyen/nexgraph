# NexGraph

NexGraph là ứng dụng desktop cho Windows và macOS dùng để lập chỉ mục thư mục mã nguồn cục bộ, khám phá kiến trúc, tìm ký hiệu và xem vùng ảnh hưởng khi sửa mã. Đề tài ưu tiên **TypeScript/JavaScript và Python**. Đồ thị dẫn đến vị trí mã nguồn, hỗ trợ truy vết luồng thực thi và cung cấp ngữ cảnh cho trợ lý AI qua MCP.

Ứng dụng có trình soạn thảo tích hợp và trợ lý AI **Nex**: runtime chạy như tiến trình đi kèm thứ hai (cạnh engine), được nạp sẵn MCP của NexGraph, đăng nhập ChatGPT, Claude, GitHub Copilot, OpenRouter, Ollama hoặc API tương thích OpenAI. Runtime Pi giữ làm dự phòng; Gemini qua tài khoản Google dùng Antigravity CLI chính thức qua ACP. **Hỏi** và **Kế hoạch** chỉ đọc. **Sửa** hỗ trợ duyệt từng thay đổi hoặc tự động trong phiên đã cấp quyền; quyền chạy lệnh build/test được bật riêng. Hội thoại, kết quả công cụ và checkpoint được lưu để mở lại và tiếp tục. Các chức năng đồ thị cục bộ hoạt động khi chưa cấu hình AI.

## Bắt đầu

Cần Git, Node.js 22.19.0 trở lên (khuyến nghị Node.js 24), pnpm `11.24.0` và uv trong `PATH`. Với checkout mới, chạy từ thư mục gốc repo.

```sh
git clone https://github.com/twotnguyen/nexgraph.git
cd nexgraph
pnpm run setup:dev
pnpm dev
```

Nếu đã clone repo, sau khi nhóm hợp nhất thay đổi, chạy `git pull --ff-only` từ nhánh `main`, rồi chạy lại `pnpm run setup:dev` và `pnpm dev`. Bộ cài theo phiên bản tải ở [Releases](https://github.com/twotnguyen/nexgraph/releases).

Mở thư mục mã nguồn trong cửa sổ NexGraph. Dự án nhỏ được quét và lập chỉ mục tự động. Khi hoàn tất, bấm **Bắt đầu khám phá**. Cây tệp nằm bên trái, các thẻ mã nguồn và sơ đồ ở giữa, trợ lý AI ở bên phải. Mở dự án gần đây đã có chỉ mục sẽ vào thẳng không gian làm việc. Nút **← Tổng quan** mở thống kê, tùy chọn lập chỉ mục, Git hook và tích hợp MCP.

- [Cài và nghiệm thu bản phát hành, ảnh giao diện](docs/release/README.md)
- [Cài đặt và chạy từ mã nguồn trên Windows/macOS](docs/install-notes.md)
- [Demo nhanh với mẫu Python và kịch bản bảo vệ trên NestJS](docs/demo-script.md)
- [Danh sách kiểm trên Windows](docs/windows-checklist.md)
- [Trợ lý AI: tài khoản, ngữ cảnh, quyền thực thi, lịch sử và hoàn tác](docs/ai-workbench.md)

**NexGraph Electron/Monaco** là bản dùng để bàn giao và bảo vệ (bản ổn định 0.1.2, bản thử nghiệm mới nhất **0.2.0-alpha.5**). Bộ cài có engine và runtime trợ lý Nex đi kèm. Lệnh `pnpm dev` khởi động cùng giao diện và chạy engine từ mã nguồn. Tích hợp **Code-OSS** là bản thử nghiệm, dùng chung engine và có quy trình build riêng. [Quy trình build Code-OSS](labs/shell/README.md)

## Đặc tả và trạng thái

- [Đặc tả hiện hành](docs/srs/SRS.md) ghi phạm vi và tiêu chí nghiệm thu.
- [Ma trận truy vết F1–F15](docs/srs/traceability.md) liên kết yêu cầu với use case, thao tác, kiểm thử và bằng chứng.
- [Kiến trúc và luồng xử lý](docs/srs/architecture.md), [ERD và lưu trữ hiện hành](docs/srs/data-model.md), [ranh giới module và luật phụ thuộc](docs/module-boundaries.md).
- [Thiết kế CSDL lúc lập kế hoạch](docs/srs/csdl/) (phân tích chức năng, tân từ, chuẩn hoá); SQL thiết kế hiện hành ở [`design/database/`](design/database/).

CI chạy setup từ checkout sạch rồi kiểm trên Windows và macOS. Job đóng gói mở ứng dụng từ chính bộ cài sẽ tải lên, lập chỉ mục dự án mẫu bằng engine đi kèm và kiểm đọc, ghi tệp cùng trợ lý giả lập. Biên bản nghiệm thu ghi riêng lần cài và chạy trên máy đích. [Workflow](.github/workflows/ci.yml) · [Biên bản thử editor và agent](docs/benchmarks/2026-11-15-editor-agent.md)

## Cấu trúc repo

| Đường dẫn | Vai trò |
|---|---|
| [`engine/`](engine/) | Python 3.12, FastAPI, SQLite, lập chỉ mục (pipeline Graphify 0.9.120 đóng băng + Dart), truy vấn đồ thị và MCP (28 công cụ, 6 tài nguyên) |
| [`apps/desktop/`](apps/desktop/) | Electron, React, Monaco, editor, công cụ phát triển và trợ lý AI Nex |
| [`packages/contracts/`](packages/contracts/) | Hợp đồng kiểu TypeScript dùng chung giữa main, preload và renderer |
| [`tools/`](tools/) | Script kiểm tra luật module, CI chọn lọc, đo hiệu năng và đánh giá độ đúng |
| [`labs/extension/`](labs/extension/) | Adapter Code-OSS, webview đồ thị và tích hợp editor của workbench |
| [`labs/shell/`](labs/shell/) | Cấu hình, patch và quy trình build Code-OSS theo commit ghim |
| [`docs/`](docs/) | Đặc tả, use case, sơ đồ, tài liệu chạy và biên bản kiểm thử |

## Giấy phép

Apache-2.0. Xem [LICENSE](LICENSE), [NOTICE](NOTICE) và [thông tin mã bên thứ ba](THIRD_PARTY_LICENSES.md).
