---
status: superseded-in-part by 0029 (2026-12-08): phần giữ pi dự phòng và giữ ACP Gemini/Antigravity song song bị thay; kiến trúc sidecar OpenCode (Nex) giữ và trở thành runtime duy nhất
date: 2026-11-26
supersedes: 0013 (phần harness pi)
---
# Agent native chuyển từ pi sang OpenCode, chạy như sidecar

> **Cập nhật 08/12/2026 ([ADR 0029](./0029-runtime-chi-con-nex.md)):** Sau spike R0 (Điểm kiểm tra 0–1 ĐẠT), phần giữ **pi** làm runtime dự phòng và giữ song song ACP Gemini/Antigravity trong quyết định này bị thay thế: NexGraph chỉ còn một runtime **trợ lý AI** duy nhất là **Nex** (sidecar OpenCode 2.4.1), bổ sung lưu/tiếp tục/tách nhánh phiên bền vững trên SQLite, gọi mô hình không tool cho phân tích ngữ nghĩa/gợi ý commit, ảnh đính kèm, `ContextRing`, lọc biến môi trường `shell` và model miễn phí mặc định kèm cảnh báo quyền riêng tư. Nội dung dưới đây lưu giữ lịch sử quyết định ngày 2026-11-26.

Tình yêu cầu ngày 26/11/2026: pi (`@earendil-works/pi-coding-agent` 1.5.2) quá cơ bản, phải tự thêm nhiều thứ. Hai ứng viên trong `DACN-CNTT/Agents-native/`: OpenCode 2.4.1 và Oh My Pi 19.2.0, đều MIT.

## Quyết định

- Agent native của NexGraph là **OpenCode**, chạy như **sidecar thứ hai** (bên cạnh engine Python): Electron main khởi động CLI OpenCode biên dịch sẵn (`opencode serve`), gọi qua client HTTP, cấu hình và dữ liệu nằm trong thư mục dữ liệu của NexGraph (không dùng chung `~/.config/opencode` của người dùng).
- Đăng nhập nhà cung cấp dùng hệ provider của OpenCode: ChatGPT (OAuth `auth.openai.com`), GitHub Copilot (device flow), Claude qua Claude Agent SDK chính thức, OpenCode Zen, GitLab, OpenRouter, Ollama, LM Studio, vLLM, Bedrock, Azure, Vertex, xAI… và custom provider OpenAI-compatible (vd. cockpit-tools).
- Duyệt thao tác: permission `ask` của OpenCode cho sửa tệp và chạy lệnh được chuyển thành hộp duyệt diff/lệnh của NexGraph; mặc định không có `allow` cho ghi và lệnh.
- Agent được nạp sẵn: MCP NexGraph (25 tool) và skill của Nex (viết lại từ skill/plugin guard của Graphify, gọi tool `nexgraph`). **Sửa theo ADR 0025:** không nạp MCP Graphify gốc vì 11 tool của nó trùng tên và chức năng với MCP NexGraph; agent tên hiển thị là **Nex**.
- **Thực hiện 27/11/2026 (PR #96, nhánh `feat/desktop-nex-system-prompt`):** tới #95, sidecar chỉ ghi MCP và quyền, nên Nex chạy với prompt gốc của OpenCode. Đo trên binary 2.4.1 cho thấy model nhận 39 tool, trong đó 14 tool có sẵn của OpenCode mà app tự từ chối. "Skill của Nex" được làm thành **tệp chỉ dẫn hệ thống**:
  - tệp `nexgraph-instructions.md` nằm trong thư mục cấu hình, khai qua `instructions` của `opencode.json`;
  - OpenCode luôn nối tệp này vào system prompt, không cần model tự gọi skill.
  Cùng thay đổi đó:
  - gỡ 10 plugin tool có sẵn (`plugins: ["-<id>"]`) và `deny` cùng nhóm, để model chỉ thấy `read`, `glob`, `grep`, `edit`, `write`, `shell`, hai tool đọc resource MCP (`opencode_list_mcp_resources`, `opencode_read_mcp_resource`, chỉ mở cho server `nexgraph`, thay cho resource `graphify://…` mà Graphify cấp cho agent kết nối vào) và 25 tool `nexgraph_*`;
  - phần định tuyến từng tool đồ thị giữ ở `SERVER_INSTRUCTIONS` của engine, OpenCode đưa vào khối `<mcp_instructions>`.
  Đo lại bằng `scripts/nex/probe_system_prompt.ts` mỗi khi nâng OpenCode.
- **Web (27/11/2026, Tình quyết, PR #97, nhánh `feat/desktop-nex-web`):** mở lại `webfetch` và `websearch`. Mỗi lần gọi là một yêu cầu duyệt riêng (`WebApprovalRequest`, hiện nguyên URL hoặc câu tìm), ở mọi chế độ và kể cả policy `auto`, vì URL hay câu tìm có thể mang dữ liệu dự án ra ngoài. Nhà cung cấp tìm kiếm chọn sẵn là Exa (`websearch.provider`, chạy không cần key): không chọn thì OpenCode mở form chọn nhà cung cấp mà app không vẽ được. Đo trên binary thật: 35 tool, mỗi lần gọi web phát đúng một `permission.asked`, không có form.
- **Đọc tệp qua chính sách nguồn (27/11/2026, Tình đồng ý, PR #101 và #103):** gỡ `read`/`grep`/`glob` của OpenCode (đọc thẳng đĩa, `rg --hidden --no-config`, nên thấy `.env`, khoá, tệp `.gitignore`, mẫu loại trừ AI). Nex dùng `nexgraph_read_file`/`nexgraph_grep`/`nexgraph_glob` của engine: qua `SourcePolicy`, che secret trong tài liệu và cấu hình, `grep` tìm trên bản đã che, từ chối regex lượng từ lồng nhau. MCP của Nex chạy `--file-guard strict`: lần đầu đọc/tìm tệp thô khi chưa tra đồ thị bị từ chối một lần (tương đương `graphify hook-guard --strict`). Hệ quả: dự án chưa lập chỉ mục thì Nex không đọc được tệp; `shell` vẫn đọc được nhưng luôn cần duyệt.
- pi giữ làm runtime dự phòng tới khi OpenCode qua nghiệm thu trên bộ cài macOS và CI Windows; ACP Gemini/Antigravity giữ nguyên.

## Lý do

- OpenCode có **app desktop Electron chính thức** (`packages/desktop`) dùng đúng kiến trúc Electron + sidecar CLI + client HTTP mà NexGraph đang dùng cho engine.
- Graphify hỗ trợ OpenCode chính thức; Tình đã cài thật trên máy này (11/11 tool MCP, `docs/OPENCODE_SETUP.md` trong `CODE/nexgraph/graphify`).
- Provider và đăng nhập rộng; đường Claude đi qua SDK chính thức thay vì mượn client ID như pi (rủi ro ADR 0013).
- Mô hình server + nhiều phiên hợp với nhiều cửa sổ (lỗi chủ phiên ở #49).

## Đã cân nhắc và loại

- **Oh My Pi:** nhiều tính năng hơn (phân tầng duyệt read/write/exec, LSP, bộ nhớ, Python REPL), nhưng SDK chỉ chạy trên Bun (≥ 1.4.4) nên không nhúng được vào Electron/Node như pi; phải dùng giao thức RPC JSONL riêng, không có app desktop mẫu, phát hành rất dày.
- **Giữ pi:** thiếu skill, MCP, subagent, provider; Tình không chọn.

## Kết quả spike A2 (26/11, `.bot/lead-run-2026-11-23/research/spikeA2-opencode-sidecar.md`)

- `opencode serve` cô lập bằng `HOME`/`XDG_*`/`OPENCODE_CONFIG_DIR`, Basic Auth `OPENCODE_SERVER_PASSWORD`; sẵn sàng 0,25–0,33 s; RAM 150 MB rỗi, ~440 MB sau khi nạp 2 MCP, 406–730 MB khi chạy agent.
- MCP nexgraph 25 tool + graphify 11 tool đều kết nối; skill + plugin Graphify (`graphify install --platform opencode`, cần đổi `HOME`) được nạp và model tự gọi.
- Provider OpenAI-compatible tuỳ chỉnh chạy thật, gọi tool nexgraph thành công. Permission `edit` phát SSE `permission.asked` kèm diff, trả lời qua API.
- Đăng nhập: `/api/integration` có ChatGPT OAuth, Copilot device, Claude Agent, OpenCode device, xAI, GitLab…
- Binary darwin-arm64 110 MiB nén / 229 MiB cài; có windows-x64 (126 MiB nén).
- Lưu ý: cấu hình dùng khoá v2 (`mcp.servers`, `permissions`, `providers`); `GET /api/provider/<id>` trả apiKey nguyên văn → main không được log/chuyển tiếp phản hồi này; MCP engine nhận `--project/--data-dir`, không có `--db`.

## Hệ quả và rủi ro

- Bộ cài lõi nặng thêm khoảng 230 MB mỗi nền tảng (binary OpenCode).
- Phải kiểm Windows (CI và máy thật) cho sidecar OpenCode.
- Điều khoản đăng nhập gói đăng ký: dùng đúng luồng chính thức OpenCode cung cấp; ghi cảnh báo trong màn Tài khoản AI như ADR 0013.
- Ghi `THIRD_PARTY_LICENSES.md` (OpenCode MIT).
