---
status: superseded-in-part by 0029 (2026-12-08): phần giữ pi dự phòng và giữ ACP Gemini/Antigravity song song bị thay; kiến trúc sidecar OpenCode (Nex) giữ và trở thành runtime duy nhất
date: 2026-11-26
supersedes: 0013 (phần harness pi)
---
# Agent native chuyển từ pi sang OpenCode, chạy như sidecar

> **Cập nhật 08/12/2026 ([ADR 0029](./0029-runtime-chi-con-nex.md)):** Sau spike R0 (Điểm kiểm tra 0–1 ĐẠT), phần giữ **pi** làm runtime dự phòng và giữ song song ACP Gemini/Antigravity trong quyết định này bị thay thế: NexGraph chỉ còn một runtime **trợ lý AI** duy nhất là **Nex** (sidecar OpenCode 2.4.1), bổ sung lưu/tiếp tục/tách nhánh phiên bền vững trên SQLite, gọi mô hình không tool cho phân tích ngữ nghĩa/gợi ý commit, ảnh đính kèm, `ContextRing`, lọc biến môi trường `shell` và model miễn phí mặc định kèm cảnh báo quyền riêng tư. Nội dung dưới đây lưu giữ lịch sử quyết định ngày 2026-11-26.

Ngày 26/11/2026, nhóm đánh giá lại runtime pi (`@earendil-works/pi-coding-agent` 1.5.2) thấy quá cơ bản, phải tự bổ sung nhiều thành phần. Hai ứng viên được khảo sát là OpenCode 2.4.1 và Oh My Pi 19.2.0 (đều MIT).

## Quyết định

- Trợ lý AI tích hợp của NexGraph là **OpenCode**, chạy như **sidecar thứ hai** (bên cạnh engine Python): Electron main khởi động CLI OpenCode biên dịch sẵn (`opencode serve`), gọi qua client HTTP, cấu hình và dữ liệu nằm trong thư mục dữ liệu của NexGraph (không dùng chung `~/.config/opencode` của người dùng).
- Đăng nhập nhà cung cấp dùng hệ provider của OpenCode: ChatGPT (OAuth `auth.openai.com`), GitHub Copilot (device flow), Claude qua Claude Agent SDK chính thức, OpenCode Console (tên cũ Zen), GitLab, OpenRouter, Ollama, LM Studio, vLLM, Bedrock, Azure, Vertex, xAI… và custom provider OpenAI-compatible.
- Duyệt thao tác: permission `ask` của OpenCode cho sửa tệp và chạy lệnh được chuyển thành hộp duyệt diff/lệnh của NexGraph; mặc định không có `allow` cho ghi và lệnh.
- Trợ lý được nạp sẵn MCP `nexgraph` và chỉ dẫn hệ thống của Nex. **Theo [ADR 0025](./0025-nhan-dien-nex-va-giay-phep.md):** không nạp MCP Graphify gốc vì 11 công cụ trùng tên/chức năng với MCP NexGraph; tên hiển thị là **Nex**.
- **Thực hiện 27/11/2026 (PR #96, nhánh `feat/desktop-nex-system-prompt`):**
  - Tệp `nexgraph-instructions.md` nằm trong thư mục cấu hình, khai qua `instructions` của `opencode.json` để OpenCode luôn nối vào system prompt.
  - Gỡ các plugin tool trùng lặp của OpenCode (`plugins: ["-<id>"]`) và `deny` cùng nhóm, giữ công cụ đọc/tìm đi qua chính sách nguồn của engine (`nexgraph_read_file`, `nexgraph_grep`, `nexgraph_glob`), công cụ `edit`/`write`/`shell` qua cổng duyệt, đọc tài nguyên MCP (`nexgraph`) và các công cụ `nexgraph_*`.
  - Phần định tuyến từng công cụ đồ thị giữ ở `SERVER_INSTRUCTIONS` của engine, OpenCode đưa vào khối `<mcp_instructions>`.
- **Web (27/11/2026, PR #97):** mở lại `webfetch` và `websearch` (nhà cung cấp Exa, không cần key). Mỗi lần gọi là một yêu cầu duyệt riêng (`WebApprovalRequest`, hiện nguyên URL hoặc câu tìm), ở mọi chế độ và kể cả policy `auto`.
- **Đọc tệp qua chính sách nguồn (27/11/2026, PR #101 và #103):** gỡ `read`/`grep`/`glob` gốc của OpenCode (đọc thẳng đĩa) và định tuyến qua `nexgraph_read_file`/`nexgraph_grep`/`nexgraph_glob` của engine (`SourcePolicy`, che secret, từ chối regex lượng từ lồng nhau). MCP của Nex chạy `--file-guard strict`: lần đầu đọc/tìm tệp thô khi chưa tra đồ thị bị từ chối một lần.

## Lý do

- OpenCode có kiến trúc Electron + sidecar CLI + client HTTP tương đồng với mô hình sidecar engine Python của NexGraph.
- Hệ provider, OAuth, Ollama cục bộ và MCP đa dạng; đường Claude đi qua SDK chính thức.
- Mô hình server + nhiều phiên phù hợp với nhiều cửa sổ và lưu bền vững trên SQLite.

## Đã cân nhắc và loại

- **Oh My Pi:** nhiều tính năng nhưng SDK chỉ chạy trên Bun (≥ 1.4.4), không nhúng được trực tiếp vào Electron/Node.
- **Giữ pi:** thiếu skill, MCP đầy đủ, provider rộng và phụ thuộc các gói có lỗ hổng prod (xem [ADR 0029](./0029-runtime-chi-con-nex.md)).

## Kết quả spike A2 (26/11)

- `opencode serve` cô lập bằng `HOME`/`XDG_*`/`OPENCODE_CONFIG_DIR`, Basic Auth `OPENCODE_SERVER_PASSWORD`; sẵn sàng 0,25–0,33 s; RAM ~150 MB rỗi.
- Provider OpenAI-compatible tuỳ chỉnh chạy thật, gọi tool `nexgraph_*` thành công. Permission `edit` phát SSE `permission.asked` kèm diff, trả lời qua API.
- Binary darwin-arm64 ~229 MiB cài (~240 MB); windows-x64 đóng gói cùng bộ cài trong ngưỡng `< 500 MB`.
- Lưu ý bảo mật: `GET /api/provider/<id>` trả apiKey nguyên văn → main tuyệt đối không log hoặc chuyển tiếp phản hồi này ra renderer.

## Hệ quả và rủi ro

- Bộ cài lõi nặng thêm khoảng 230 MB mỗi nền tảng (binary OpenCode).
- Cần kiểm chứng sidecar OpenCode trên cả CI Windows và máy Windows 11 thật.
- Ghi công đầy đủ trong `THIRD_PARTY_LICENSES.md` và `NOTICE` (OpenCode MIT).
