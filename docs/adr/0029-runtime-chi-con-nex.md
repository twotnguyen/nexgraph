---
status: accepted
date: 2026-12-08
updated: 2026-12-10
supersedes: phần runtime của 0013 (harness pi), 0017 (Antigravity CLI / Gemini ACP) và 0022 (giữ pi dự phòng, giữ ACP song song)
---
# Runtime trợ lý AI chỉ còn Nex (OpenCode 2.4.1), gỡ hẳn Pi và Antigravity CLI

> **Trạng thái triển khai (09–10/12/2026):** R1 (PR #168 `d755361`) và R2 (PR #170 `b4d3efa`) đã hoàn tất và merge lên `main`; đợt Gói C 09/12 (PR #177, #179, #180, #182) bổ sung khởi chạy trì hoãn `opencode serve` (GUI-06), chặn `nexgraph_remember` ở Hỏi/Kế hoạch (`SEC-05`), tách `AgentPanel.tsx` xuống 217 LOC và sửa gốc race `session.execution.interrupted` sau `abort()`.

Ngày 08/12/2026, nhóm quyết định hợp nhất toàn bộ **trợ lý AI** về một runtime duy nhất là **Nex** (sidecar OpenCode 2.4.1, MIT), gỡ hẳn gói Pi (`@earendil-works/pi-coding-agent` 1.5.2) và đường Antigravity/Gemini ACP. Spike R0 (9 câu kiểm chứng) hoàn tất cùng ngày và đạt cả hai điểm kiểm tra.

## Bối cảnh

Sau các đợt phát triển trước, NexGraph từng duy trì ba runtime AI song song (`nex`, `pi`, `antigravity-cli`) với ba hạn chế chính:

1. **Rủi ro phụ thuộc & độ phức tạp bảo trì:** `pnpm audit --prod` báo 6 lỗ hổng ở nhánh production (1 critical, 3 high, 2 moderate) — toàn bộ chỉ xuất phát từ `@earendil-works/pi-coding-agent` (`cross-spawn@7.0.6`, `minimatch@11.0.3`). Trong khi đó `AgentService`, `SessionStore`, `AccountService` và lớp gọi mô hình phân tích ngữ nghĩa bị buộc chặt vào kiểu của Pi.
2. **Thiếu tính năng & lỗi bảo mật ở lớp nối Nex ban đầu:** `ocId` chỉ giữ trong RAM nên mất ngữ cảnh khi sidecar khởi động lại; ảnh đính kèm bị chặn vì `capabilities.input` thiếu `'image'`; `setActiveToolsByName` để rỗng; `ContextRing` chưa tính `reasoning`; lỗi bảo mật H-01 (`shell` bỏ qua `allowCommands` và kế thừa biến bí mật sidecar) và H-02 (chưa kiểm nhất quán `.env`/`.git/hooks`/symlink lơ lửng).
3. **Lợi thế của Nex (OpenCode 2.4.1):** Phiên SQLite bền vững (`opencode.db`), hệ nhà cung cấp đa dạng (API key, OAuth, Ollama cục bộ, custom OpenAI-compatible, tầng model miễn phí OpenCode Console), MCP `nexgraph` và plugin hook lọc biến môi trường chính thức.

## Quyết định

Hợp nhất runtime **trợ lý AI** về duy nhất **Nex** (binary OpenCode 2.4.1 đóng kèm, ghim SHA-256 trong `apps/desktop/nex-runtime.json`):

### 1. R1 — Gỡ Antigravity / Gemini ACP (PR #168)
- Gỡ hoàn toàn đường runtime Antigravity/Gemini ACP (~2.100 dòng) và các thành phần cài đặt liên quan.
- Quy đổi tự động cấu hình cũ `aiRuntime: 'antigravity-cli'` sang `'nex'`.

### 2. R2 — Gỡ Pi và hoàn thiện lớp nối Nex (PR #170)
- **Kiểu nội bộ:** Thay toàn bộ kiểu phiên/sự kiện/ngữ cảnh phụ thuộc Pi bằng kiểu nội bộ của NexGraph.
- **Lịch sử phiên, tiếp tục sau restart và tách nhánh:** `SessionStore` ghi lịch sử JSONL kèm ánh xạ `ocId` vào SQLite `$XDG_DATA_HOME/opencode/opencode.db` (`0o600`), giữ `ocId` qua restart sidecar và hỗ trợ tách nhánh qua `POST /api/session/:id/fork`.
- **Tài khoản, danh sách model & Consent:** Quản lý kết nối qua `/api/integration` và `/api/model`, hỗ trợ `opencode-go`, tự khám phá `ollama/*`. API key luôn lưu trong `safeStorage` (không ghi vào bảng `credential` plaintext của `opencode.db`); client tuyệt đối không log phản hồi chứa bí mật. Tầng model miễn phí đi kèm hộp thoại đồng ý minh bạch (`ConsentDialog`) gắn theo `(provider, account)` và cảnh báo không gửi mã nguồn bí mật.
- **Gọi mô hình không bật tool (phân tích ngữ nghĩa & gợi ý commit):**
  - Nhà cung cấp trả phí / custom / Ollama: gọi `POST /api/experimental/generate/text` (stateless, không tạo phiên DB, không gửi khoá `tools`).
  - Tầng miễn phí `opencode/*`: dùng phiên tạm qua `POST /api/session/:id/generate` (chạy 1 lượt không thực thi tool) rồi xoá phiên tạm.
- **Vá bảo mật & chức năng:**
  - **H-01 (`shell` & lọc env sidecar):** Mọi lệnh `shell` qua `gate.checkCommand` với `allowCommands` tắt mặc định; plugin cục bộ `plugins/nexgraph-shell-env.js` (`ctx.shell.hook("create.before", ...)`) xoá sạch `NEXGRAPH_NEX_PROVIDER_API_KEY`, `NEXGRAPH_NEX_PROVIDER_BASE_URL`, `OPENCODE_SERVER_PASSWORD`, `OPENCODE_PASSWORD` khỏi tiến trình con.
  - **H-02 (phạm vi tệp sửa):** Dùng chung `resolveInside`/`isProtectedRel` của `platform/project-fs.ts` (chặn `.env`, `.git/hooks/*`, symlink ngoài dự án).
  - **Ảnh đính kèm & `ContextRing` & `setActiveToolsByName`:** Bật `'image'` trong `capabilities.input` (base64 ≤ 20 MiB); tính `ContextRing` từ SSE `session.step.ended` (`input + output + reasoning + cache.read + cache.write`) chia `model.limit.context`; triển khai `setActiveToolsByName` qua `PATCH /api/session/:id`.
- **Gỡ gói Pi & cập nhật giấy phép:** Xoá `@earendil-works/pi-coding-agent` khỏi `apps/desktop/package.json` (`pnpm audit --prod` sạch lỗi high/critical); cập nhật smoke bộ cài sang Nex; cập nhật URL `https://github.com/anomalyco/opencode` trong `THIRD_PARTY_LICENSES.md` và `NOTICE`.

## Tổng hợp kết quả Spike R0 (9 hạng mục kiểm chứng trên binary OpenCode 2.4.1)

Toàn bộ kiểm chứng chạy trên binary `opencode v2.4.1` trong môi trường cô lập `env -i HOME=<tmp> XDG_*=<tmp>/* OPENCODE_DISABLE_AUTOUPDATE=1 OPENCODE_DISABLE_PROJECT_CONFIG=1`:

| # | Nội dung kiểm chứng | Kết luận | Tóm tắt bằng chứng |
|---|---|---|---|
| **1** | Phiên: liệt kê, đọc tin nhắn, tiếp tục sau restart, `fork` | **ĐẠT** | Lưu bền vững SQLite `$XDG_DATA_HOME/opencode/opencode.db`; sidecar #2 (port/password mới) tiếp tục đúng ngữ cảnh lượt trước; `POST /api/session/:id/fork` giữ nguyên phiên gốc. |
| **2** | Provider & đăng nhập (API key, OAuth, custom, Ollama) | **ĐẠT** | Live-reload không cần restart qua `Credential.Event.Switched`; xác nhận cột `value` trong `opencode.db` là JSON plaintext nên API key phải giữ trong `safeStorage`. |
| **3** | Danh sách model theo provider (gồm model miễn phí) | **ĐẠT** | `GET /api/model` trả danh sách model động (gồm tầng miễn phí khi chưa đăng nhập) kèm `limit.context` và `capabilities.input`. |
| **4** | Gọi model không bật tool | **ĐẠT** | `POST /api/experimental/generate/text` stateless (`hasToolsKey: false`) cho nhà cung cấp có key/Ollama; `POST /api/session/:id/generate` 1 lượt không chạy tool cho tầng miễn phí. |
| **5** | Gửi ảnh đính kèm | **ĐẠT** | `POST /api/session/:id/prompt` truyền nguyên vẹn `image_url` khi bật `'image'` trong `capabilities.input`. |
| **6** | Lượng token cho `ContextRing` | **ĐẠT** | Lấy theo từng bước từ SSE `session.step.ended` (không dùng tổng tích luỹ `session.usage.updated`). |
| **7** | Lọc env của công cụ `shell` (H-01) | **ĐẠT** | Plugin `ctx.shell.hook("create.before", ...)` lọc sạch 100% (`UNSET`) các biến bí mật khỏi cả tool `shell` lẫn `/api/session/:id/shell`. |
| **8** | Tầng miễn phí với cấu hình Nex + MCP `--file-guard strict` | **ĐẠT** | Thành công 16/17 lượt trên 3 model miễn phí; gọi thật MCP `nexgraph_*`; bí danh `read` đọc tệp hợp lệ và chặn `.env`; chặn `shell` an toàn. |
| **9** | Điều khoản OpenCode & giấy phép | **ĐẠT** | Binary 2.4.1 theo giấy phép MIT (`anomalyco/opencode`); tách rõ quyền riêng tư/hạn mức dịch vụ miễn phí OpenCode Console trong `ConsentDialog`. |

## Rủi ro và biện pháp kiểm soát

1. **Hạn mức & tính sẵn sàng tầng miễn phí:** Đọc danh sách model động từ `GET /api/model`, hỗ trợ đổi model ngay trên UI và luôn cho phép gắn API key / OAuth / Ollama cục bộ (đặc biệt khi trình diễn bảo vệ).
2. **Quyền riêng tư trên model miễn phí:** Minh bạch cảnh báo trong `ConsentDialog` (gắn theo provider + tài khoản), không gửi tệp bí mật (bị `SourcePolicy` chặn).
3. **Mô hình mối đe doạ cục bộ:** Giữ `allowCommands` tắt mặc định, API key trong `safeStorage` (không ghi vào `opencode.db`), không log endpoint chứa bí mật.

## Tài liệu đồng bộ liên quan

1. [ADR 0022](./0022-agent-native-chuyen-sang-opencode.md) — đánh dấu phần giữ Pi dự phòng và ACP song song bị thay thế bởi ADR 0029.
2. [docs/ai-workbench.md](../ai-workbench.md) — mô tả chi tiết vận hành trợ lý AI Nex, quyền thực thi, bảo mật và checkpoint hoàn tác.
3. [docs/srs/SRS.md](../srs/SRS.md) và [docs/srs/architecture.md](../srs/architecture.md) — cập nhật kiến trúc trợ lý AI duy nhất Nex.
