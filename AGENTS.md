# NexGraph — Hướng dẫn phát triển cho Agent

> *Lưu ý đồng bộ:* khi sửa các quy tắc dùng chung (Git, kiểm thử, CI, bảo mật, giấy phép, ranh giới module), nhớ đồng bộ giữa tệp này và `AGENTS.md` ở gốc workspace.

**NexGraph** là ứng dụng desktop local-first (Electron + Monaco, macOS arm64 & Windows x64) biến thư mục mã nguồn thành đồ thị tri thức SQLite, tích hợp Engine Python 6 tầng, MCP và trợ lý AI **Nex** (OpenCode 2.6.7).

Giao tiếp với người dùng bằng tiếng Việt, giữ thuật ngữ kỹ thuật tiếng Anh. Tài liệu kỹ thuật sống nằm trong `docs/` (`architecture.md`, `data-model.md`, `module-boundaries.md`, `ai-workbench.md`, `testing.md`, `install-notes.md`, `release/runbook.md`) — chỉ cập nhật tài liệu bị ảnh hưởng khi đổi kiến trúc, schema, hợp đồng API/MCP, bảo mật hoặc CI/phát hành.

## Luồng Git & Kiểm thử

1. **Làm việc thẳng trên `main`** (chỉ tạo nhánh riêng khi làm thay đổi rủi ro lớn cần cô lập).
2. **Commit cục bộ trước — chỉ `git push` khi người dùng bảo `"push"`:**
   - Làm xong việc → chạy test nhanh phần vừa sửa + typecheck/lint cơ bản → commit cục bộ và báo tóm tắt kết quả để người dùng kiểm tra/chạy thử.
   - Khi người dùng nói **`"push"`**: chạy đủ bộ kiểm thử dưới đây rồi `git push`.
   - **Gắn tag phát hành (`v*`):** luôn chờ người dùng duyệt riêng (xem `docs/release/runbook.md`).
3. **An toàn Git:** luôn `git add` từng đường dẫn cụ thể (**cấm `git add -A` / `git add .`**); commit theo Conventional Commits, **không thêm `Co-Authored-By`**; trên Windows giữ nguyên EOL gốc của tệp để tránh diff CRLF toàn tệp (không phá `.gitattributes` `-text` của `apps/desktop/resources/graph-pages/**`).
4. **Chạy & kiểm thử ứng dụng thực tế (Full màn hình + `cua-driver`):**
   - Không tự mở app kiểm UI với các thay đổi thuần backend/CLI trừ khi người dùng yêu cầu.
   - **Bắt buộc chạy ở chế độ toàn màn hình (Full screen / Maximized):** mỗi khi chạy và kiểm thử ứng dụng desktop, luôn đặt cửa sổ ứng dụng ở chế độ toàn màn hình trước khi kiểm tra (chỉ thu nhỏ tạm thời khi kiểm responsive như `1024×700`, sau đó trả về toàn màn hình).
   - **Bắt buộc dùng `cua-driver` để quan sát trực quan từng chức năng + giao diện:** khi kiểm thử từng chức năng và giao diện, phải dùng `cua-driver` (MCP hoặc CLI, mặc định `delivery_mode: "background"`, dùng `get_window_state` có chụp ảnh màn hình + `zoom` khi cần; có thể phối hợp thêm CDP `browser_*` để đọc DOM/CSS chi tiết) để trực tiếp quan sát hiển thị thực tế của từng màn hình/trạng thái. Nếu phát hiện lỗi hiển thị, tràn/cắt chữ, đè thành phần, tương phản kém, hiệu ứng/spinner đứng yên hay vấn đề UI/UX phải can thiệp sửa ngay và quan sát xác minh lại trước khi báo hoàn tất.
5. **CI GitHub Actions (`.github/workflows/ci.yml`):** push `main` tự hủy lượt cũ (`cancel-in-progress: true`) và chạy nhanh (`lint`, `module-rules`, `engine`×2, `desktop` 2 OS × 2 phần, `audit`); Push `main` chỉ chạy bước nặng của phần bị đổi so với lượt xanh gần nhất. `package` chỉ chạy khi push tag `v*` hoặc chạy tay `workflow_dispatch`; `e2e` thêm lịch Chủ nhật, và kịch bản `@critical` (macOS + Windows) chặn `release`.

**Viết test ở giai đoạn phát triển nhanh:**
- Vẫn viết test cho logic, dữ liệu, hợp đồng IPC/API/MCP và bảo mật.
- Không viết test chỉ để khoá câu chữ, bố cục hay CSS; giao diện còn đổi liên tục.
- Bỏ hoặc đổi một tính năng, bước hay hộp thoại thì xoá hoặc sửa luôn test của nó trong cùng commit. Không giữ lại hành vi cũ chỉ để test xanh.

## Hàng rào kỹ thuật & Bảo mật (giữ cứng)

- **Kho public:** tuyệt đối không đưa đường dẫn máy cá nhân, API key/bí mật hay tài liệu nội bộ vào repo.
- **Giấy phép sạch Apache-2.0 (`node tools/ci/check-licenses.mjs`):** cấm tuyệt đối phụ thuộc/chép mã `AGPL`, `GPL` (không có linking exception), `SSPL`, `PolyForm NC` và mã không có `LICENSE`. Khi sửa mã vendor `engine/src/graphify/`, giữ ghi công và dòng `# Modified by NexGraph contributors, 2026` theo Apache-2.0 §4b.
- **Ranh giới module & hợp đồng:** giữ xanh `pnpm rules:strict` (Engine 6 tầng + cổng `adapters/graphify`, Desktop 3 tầng, 0 vòng phụ thuộc) và `ipc-channels.test.ts` (thêm kênh IPC nhớ cập nhật mock `installNexgraph` trong `apps/desktop/src/renderer/src/test-utils.ts`). Dịch tiếng Anh là tùy chọn (`CHECK_I18N=1`), không chặn khi thêm UI tiếng Việt mới. Trần bộ cài là **`< 2 GiB`** (`apps/desktop/scripts/check-installer.mjs`).
- **Bảo mật lõi Nex & SQLite:** không telemetry; cấm giả danh client/mượn OAuth; Hỏi/Kế hoạch chỉ đọc + chặn `nexgraph_remember`; Sửa luôn qua cổng duyệt + chặn `.env`/`.git/hooks`/symlink (`resolveInside`/`isProtectedRel`) + chống TOCTOU; `allowCommands` tắt mặc định + lọc env bí mật (`nexgraph-shell-env.js`); mọi kết nối SQLite bật `PRAGMA trusted_schema = OFF`; API key mã hóa trong OS `safeStorage`; trang `nxpage://` không gọi CDN ngoài.
- **Cô lập khi chạy app thử:** luôn đặt `NEXGRAPH_DATA_DIR` và `NEXGRAPH_USER_DATA_DIR` tạm kèm xóa `PYTHONPATH`/`PYTHONHOME` (`$env:PYTHONPATH = $null; $env:PYTHONHOME = $null` trên PowerShell; `env -u PYTHONPATH -u PYTHONHOME` trên macOS/Linux); không dùng NexGraph mở chính thư mục mã nguồn `nexgraph/`.

## Lệnh kiểm thử nhanh

Dự án hỗ trợ phát triển song song trên cả **Windows x64 (PowerShell 5.1)** và **macOS arm64 / Linux (`zsh`/`bash`)** — chọn đúng bộ lệnh theo OS đang chạy và giữ nguyên EOL gốc khi sửa tệp.

- **Khi đang code:** `pnpm test:quick` (chọn test theo diff; máy yếu đặt `QUICK_WORKERS=2`). Trước khi push: `pnpm test:full`.
- **Engine (trong `engine/`):**
  - **Windows (PowerShell):** đặt `$env:PYTHONPATH = $null; $env:PYTHONHOME = $null; $env:UV_LINK_MODE = 'copy'` trước khi chạy:
    - 1 tệp: `uv run --locked pytest tests/<đường-dẫn> -q`
    - Full: `uv run --locked pytest -q -n auto`
    - SQLite: `uv run --locked python -X utf8 ../design/database/kiem_thu.py`
  - **macOS / Linux:**
    - 1 tệp: `env -u PYTHONPATH uv run --locked pytest tests/<đường-dẫn> -q`
    - Full: `env -u PYTHONPATH uv run --locked pytest -q -n auto`
    - SQLite: `env -u PYTHONPATH uv run --locked python -X utf8 ../design/database/kiem_thu.py`
- **Desktop & toàn repo (tại gốc repo):**
  - **Windows (PowerShell):** đặt `$env:PYTHONPATH = $null; $env:PYTHONHOME = $null`:
    - 1 tệp: `pnpm --filter @nexgraph/desktop test <tên-tệp>`
    - Full: `pnpm test` · `pnpm typecheck` · `pnpm lint` · `pnpm rules:strict` · `node tools/ci/check-licenses.mjs`
    - Tùy chọn: `pnpm --dir apps/desktop e2e` · `$env:CHECK_I18N='1'; pnpm --filter @nexgraph/desktop test keys`
  - **macOS / Linux:**
    - 1 tệp: `env -u PYTHONPATH pnpm --filter @nexgraph/desktop test <tên-tệp>`
    - Full: `env -u PYTHONPATH pnpm test` · `pnpm typecheck` · `pnpm lint` · `pnpm rules:strict` · `node tools/ci/check-licenses.mjs`
    - Tùy chọn: `pnpm --dir apps/desktop e2e` · `CHECK_I18N=1 pnpm --filter @nexgraph/desktop test keys`
