# Cài đặt và chạy NexGraph

Tài liệu này hướng dẫn phát triển và đóng gói từ mã nguồn. Quy trình phát hành bộ cài ở [runbook phát hành](release/runbook.md). Cách chạy test ở [hướng dẫn kiểm thử](testing.md).

## Chạy Electron từ checkout sạch

Cần Git, Node.js 22.19.0 trở lên (khuyến nghị Node.js 24), pnpm `11.24.0` theo `package.json` và uv trong `PATH`. Kiểm bằng `git --version`, `node --version`, `pnpm --version` và `uv --version` trong terminal sẽ dùng để chạy dự án. Kho `twotnguyen/nexgraph` đang công khai trên GitHub. Với máy mới, clone repo trước bằng `git clone https://github.com/twotnguyen/nexgraph.git` rồi `cd nexgraph`. Thực hiện các lệnh sau từ thư mục gốc repo trong PowerShell trên Windows hoặc terminal trên macOS.

```sh
pnpm run setup:dev
pnpm dev
```

`setup:dev` đồng bộ Python 3.12 và dependency từ `engine/uv.lock`, thử nạp CLI engine, cài dependency JavaScript từ `pnpm-lock.yaml` rồi tải binary Electron bằng `install-electron`. Lần đầu cần kết nối mạng để tải các phụ thuộc. `pnpm dev` tự khởi động engine qua uv. Khi thấy **Engine: sẵn sàng**, chọn **Mở thư mục…** và chọn bản sao dự án. Dự án nhỏ được lập chỉ mục tự động, dự án vượt ngưỡng hiển thị lựa chọn phạm vi. Khi hoàn tất, bấm **Bắt đầu khám phá** để mở không gian làm việc. Dự án gần đây đã có chỉ mục mở thẳng vào không gian làm việc. Lập chỉ mục và khám phá graph dùng được khi chưa cấu hình AI. [Chi tiết bước tải Electron](https://www.electronjs.org/docs/latest/tutorial/installation#binary-download-step)

- Nếu gặp `Electron uninstall`, chạy lại `pnpm run setup:dev` và kiểm phần tải binary. Nếu máy mới cài uv, mở lại terminal rồi thử `uv --version` trong chính terminal dùng để chạy `pnpm dev`.
- Nếu Windows báo Application Control khi nạp Python, dùng bản Python 3.12 đã được cho phép trên máy. Đặt `$env:UV_PYTHON` thành đường dẫn đầy đủ đến `python.exe` đó, rồi chạy lại cả hai lệnh trong cùng phiên PowerShell.

Với checkout đã có, sau khi thay đổi được hợp nhất và nhánh `main` cục bộ sạch, chạy `git pull --ff-only`, rồi chạy lại hai lệnh trên. Dependency được tái tạo từ các lockfile, dữ liệu gần đây và khóa AI được lưu riêng trên từng máy.

Trong không gian làm việc, cây bên trái duyệt tệp trong dự án, kể cả tệp cấu hình và tài liệu ngoài chỉ mục. Các thẻ ở giữa hiển thị Monaco hoặc sơ đồ, trợ lý AI nằm bên phải. `Ctrl+L` hoặc `⌘L` bật/tắt trợ lý và `Ctrl+S` hoặc `⌘S` lưu tệp đang mở. Nút **← Tổng quan** mở số liệu, tùy chọn index, Git hook và tích hợp MCP. Cổng Vite in ra terminal phục vụ renderer Electron, thao tác đầy đủ trong cửa sổ NexGraph.

Từ gốc kho, kiểm tra mã bằng

```sh
uv run --project engine --locked pytest engine/tests -q
pnpm --filter @nexgraph/desktop typecheck
pnpm --filter @nexgraph/desktop test
```

## Đóng gói Electron

Chạy trên hệ điều hành cần đóng gói, sau khi cài phụ thuộc như trên:

```sh
cd engine
uv sync --locked --extra media
uv run --locked --extra media pyinstaller packaging/nexgraph-engine.spec --noconfirm
cd ..
node apps/desktop/scripts/fetch-whisper-model.mjs
pnpm --filter @nexgraph/desktop run package
pnpm --filter @nexgraph/desktop run smoke:packaged
```

Bộ cài nằm ở `apps/desktop/dist/`, với tên `NexGraph-<version>-macos-<arch>.dmg` hoặc `NexGraph-<version>-windows-<arch>.exe`. Lệnh `smoke:packaged` ở trên dùng app đã giải nén để kiểm nhanh khi phát triển. Xem [runbook phát hành](release/runbook.md) khi tạo tag Release.

- **Engine có chép lời offline (H1):** PyInstaller phải cài extra `media` (gói `faster-whisper` cùng `ctranslate2`, `onnxruntime`, `tokenizers`, `av`); thiếu extra thì spec dừng ngay với thông báo. Engine đóng gói nhận thư mục model qua `NEXGRAPH_WHISPER_DIR` (launcher Electron đặt thành `<resources>/models/whisper`).
- **Model Whisper small INT8 đóng kèm:** `node apps/desktop/scripts/fetch-whisper-model.mjs` tải đủ 4 tệp (`model.bin` ~484 MB, `config.json`, `tokenizer.json`, `vocabulary.txt`) từ `Systran/faster-whisper-small` theo revision ghim vào `apps/desktop/build-resources/whisper/small/`, kiểm SHA-256 từng tệp theo `apps/desktop/whisper-small.json` (sai hash thì xoá tệp và thoát khác 0). Chạy lại thì bỏ qua tệp đã đúng hash nên rẻ; `pnpm --filter @nexgraph/desktop run package` cũng tự gọi bước này. Model không nằm trong git (`.gitignore`); `check-installer.mjs` kiểm đủ `models/whisper/small/*` khớp hash trong bản cài.
- **Dung lượng và ưu tiên model:** bộ cài macOS arm64 sau H1 nặng **844,4 MiB** (`885.468.811 B`, trước H1 là `366,2 MiB` / `383.993.471 B`), vẫn dưới trần `< 2 GiB` của `check-installer.mjs`. Model người dùng tải trong `<userData>/models/whisper/` (và `<dataDir>/models/whisper/`) được `media.py` ưu tiên trước bản đóng sẵn; thiếu bất kỳ tệp nào trong bộ thì model không được coi là đã cài.
- **Tương thích PyAV:** extra `media` ghim đúng `av==18.1.1` vì `faster-whisper` 1.2.1 còn truyền `metadata_errors` mà PyAV 19 đã bỏ. **Không dùng wheel PyPI nguyên bản** (mọi bản 12–18 đều đóng kèm `libx264`/`libx265` GPL); bước build LGPL-only bên dưới cài wheel cùng version 18.1.1 đè lên venv engine trước PyInstaller. Gỡ ghim khi nâng `faster-whisper` có bản vá tương thích PyAV 19.
- **Build PyAV LGPL-only (không GPL) — bắt buộc trước khi đóng gói:** `tools/ci/build-av-lgpl.mjs` dựng FFmpeg 8.1.3 từ mã nguồn với `--disable-gpl --disable-nonfree --disable-version3 --disable-libx264 --disable-libx265 --disable-autodetect` (không thư viện codec ngoài) rồi tạo wheel `av 18.1.1` cho macOS arm64 (build PyAV từ sdist + delocate) và Windows x64 (cross-build mingw-w64, thay DLL FFmpeg trong wheel PyAV chính thức — giữ `.pyd` ABI). Trên macOS: `brew install nasm pkg-config mingw-w64`, rồi `node tools/ci/build-av-lgpl.mjs --targets macos-arm64,windows-x64` (`engine/build/av-lgpl/wheels/`) và `node tools/ci/build-av-lgpl.mjs --install engine/.venv`; sau đó `uv run --no-sync --extra media pyinstaller …`. CI: job `build-av-lgpl` (macos-latest, chỉ tag `v*`/`workflow_dispatch`) tải artifact `av-lgpl-wheels`; job `package` hai OS tải artifact, cài đè wheel vào `.venv` rồi mới PyInstaller. Test Windows qua SSH đã xác nhận wheel đóng gói self-contained: `av 18.1.1`, `ffmpeg 8.1.3`, 488 codec nội bộ (có mp3/aac/h264/hevc/opus; **không** có `libx264`/`libx265`), giải mã `hello.mp3` 116 frame / 66.184 mẫu.
- **Giấy phép native (trạng thái cuối 2026-12-18):** wheel trong bộ cài chỉ còn PyAV **BSD-3-Clause** + FFmpeg 8.1.3 **LGPL-2.1-or-later** (7 thư viện tự khai `LGPL version 2.1 or later`; không x264/x265/postproc, không codec lib ngoài) + `libwinpthread-1.dll` (MIT/BSD, chỉ Windows). Toàn văn LGPL-2.1, winpthreads và bảng tệp ở mục **PyAV/FFmpeg** trong [`THIRD_PARTY_LICENSES.md`](../THIRD_PARTY_LICENSES.md); `check-installer.mjs` kiểm manifest có đủ thông báo và quét thư viện native engine, **FAIL** nếu có `libx264`/`libx265`/`libpostproc` hoặc `libavcodec` tự khai GPL (không phải LGPL). Khảo sát 24 bản PyAV 11.x–18.x (42 wheel cp312/mac arm64/win x64) không bản nào không-GPL.

## Cài đặt tài khoản AI

NexGraph tích hợp duy nhất runtime **Nex** (OpenCode `2.5.1`, chạy sidecar cục bộ trong `<userData>/nex/` với cấu hình tách biệt khỏi thư mục người dùng). Trong khung trợ lý hoặc **Cài đặt → Tài khoản AI**, bạn có thể dùng ngay **model miễn phí mặc định của OpenCode** mà không cần nhập API key, hoặc kết nối nhà cung cấp khác (OpenAI, Anthropic, Google, OpenCode, Ollama cục bộ, nhà cung cấp HTTPS tuỳ chỉnh). Dùng **Kiểm tra kết nối** trước khi kích hoạt. Xem chi tiết tại [hướng dẫn trợ lý AI](ai-workbench.md).

- **Gói miễn phí OpenCode:** dùng được ngay mà không cần API key; khi gateway trả lỗi hạn mức (429) cho lượt ẩn danh, hãy đăng nhập tài khoản OpenCode Console miễn phí trong **Cài đặt → Tài khoản AI** để dùng theo quota tài khoản. Lưu ý riêng tư: prompt và đoạn mã ngữ cảnh được gửi tới dịch vụ miễn phí của OpenCode, nhà cung cấp này có thể ghi nhận dữ liệu để huấn luyện hoặc cải thiện mô hình. Nếu làm việc với mã nguồn nội bộ nhạy cảm, chuyển sang API key trả phí hoặc Ollama cục bộ.
- **Nhà cung cấp tuỳ chỉnh & Ollama:** Base URL custom mặc định bắt buộc **HTTPS** và qua bộ lọc chặn IP nội bộ (SSRF). Kết nối **Ollama cục bộ** có luồng riêng cho loopback (`127.0.0.1` / `localhost`). Cờ `NEXGRAPH_ALLOW_HTTP_PROVIDER=1` chỉ dùng để thử `fake-llm.mjs` khi chạy từ mã nguồn (`pnpm dev`, chưa đóng gói) — bị vô hiệu trên bộ cài phát hành.
- **Lưu khoá & phiên hội thoại:** API key lưu mã hoá qua Electron `safeStorage` (Keychain macOS / DPAPI Windows) tại `<userData>/ai-key.json` (không lộ sang renderer hay biến môi trường shell của sidecar; riêng chuỗi kết nối nguồn PostgreSQL nếu có lưu tại `<userData>/index-source-secrets.json`). Tài khoản OAuth và phiên OpenCode lưu trong `$XDG_DATA_HOME/opencode/opencode.db` (dưới `<userData>/nex/data/opencode/opencode.db`, thư mục quyền `0700`, tệp `0600` trên POSIX). Lịch sử hội thoại lưu JSONL tại `<engine-data>/agent/sessions/<scopeId>/_<id>.jsonl`, kèm mã `ocId` để nối tiếp hoặc rẽ nhánh phiên qua `opencode.db`.
- **Đồng ý và quyền công cụ:** Lần gửi đầu cho mỗi bộ `(dự án, định danh nhà cung cấp + tài khoản, đích gửi)` hệ thống tự ghi nhận đồng ý cho đúng đích đang chọn tại thời điểm gửi (không còn hộp thoại đồng ý riêng), rồi đọc lại cấu hình một lần nữa — nếu nhà cung cấp/model đã đổi trong lúc ghi nhận thì lượt gửi dừng lại và câu hỏi được giữ nguyên để gửi lại. **Hỏi** và **Kế hoạch** chỉ đọc (chỉ gọi công cụ tra cứu đồ thị MCP của NexGraph). Trong **Sửa → Quyền & giới hạn**, mặc định là duyệt từng thay đổi và **tắt quyền chạy lệnh** (`allowCommands = false`); đường dẫn ghi được kiểm tra bằng `resolveInside`/`isProtectedRel` (chặn `.env`, `.git/hooks`, symlink treo) và plugin `nexgraph-shell-env.js` lọc sạch bí mật khỏi biến môi trường lệnh con. Quyền chạy lệnh tự đặt lại về tắt khi đóng dự án.
- **Trình soạn thảo Monaco:** giữ nguyên CRLF/BOM khi lưu, giữ bản nháp khi tệp trên đĩa đổi từ ngoài, và mở chỉ đọc cho tệp vượt 5 MiB hoặc không phải UTF-8.

## Git hook cập nhật sau commit

Trong **Tổng quan dự án → Tự cập nhật theo Git**, NexGraph thêm khối giữa `# >>> nexgraph >>>` và `# <<< nexgraph <<<` vào thư mục hook Git thật sự có hiệu lực (hỗ trợ 4 hook `post-commit`, `post-checkout`, `post-merge`, `post-rewrite`): tôn trọng `core.hooksPath` (kể cả Husky 9 với `<hooksPath>/_`), worktree có `.git` là tệp và dự án nằm trong thư mục con. Khối gọi `nexgraph-engine refresh` ở nền. Có thể gỡ qua giao diện hoặc xóa đúng khối đó bằng tay; khi nhiều worktree dùng chung thư mục hook, NexGraph chỉ gỡ khối của chính dự án đó. `core.hooksPath` trỏ **ra ngoài kho** thì NexGraph từ chối ghi (`unsupported_hook_path`, trạng thái `outside_repo`). Hook có sẵn cần shebang shell tương thích (`sh`, `bash`, `dash`, `ksh` hoặc `zsh`). NexGraph giữ nguyên hook có interpreter khác. [Mã hook phía app](../apps/desktop/src/main/features/integrations/git-hook.ts) · [Tương đương graphify](../engine/src/graphify/hooks.py)

## Tích hợp trợ lý AI ngoài NexGraph

Ghi `.mcp.json` (Claude Code), `.cursor/mcp.json` (Cursor), `.vscode/mcp.json` (VS Code), `opencode.json` (OpenCode), `.codex/config.toml` (Codex) sau khi bạn xem trước và xác nhận. Chỉ thêm mục `nexgraph`; tệp không phân tích được (JSON hỏng hoặc có chú thích `//`, TOML đã có sẵn) thì không ghi, dùng nút "Sao chép cấu hình".

### Dò AI agent đã cài (W4.3)

Hộp thoại **Tích hợp trợ lý AI** tự dò 5 agent phổ biến — Claude Code, Codex CLI, Gemini CLI, Cursor, OpenCode — và hiện mỗi agent ở một trong các trạng thái **Đã cài · Đã nối NexGraph**, **Đã cài · Chưa nối** hoặc **Không thấy** (lỗi quyền truy cập được coi là **Không rõ**). Agent đã cài nhưng chưa nối có nút **Nối NexGraph** ở phạm vi dự án; nút **Dò lại** bỏ qua cache ngắn 30 giây.

- Việc dò chỉ kiểm tra `PATH` (Windows thử thêm `PATHEXT`) và sự tồn tại của thư mục cấu hình: **không chạy binary, không đọc tệp token hay cấu hình bí mật**. Thư mục cấu hình là symlink thì không đi theo; binary CLI dạng symlink hợp lệ (`~/.local/bin/claude`, `~/.local/bin/codex`) vẫn được nhận.
- `nexgraphConfigured` chỉ đọc đúng tệp cấu hình MCP mà NexGraph tự ghi (qua `isMcpConfigured`), không đọc `auth.json`, `oauth_creds.json`, `.env` hay `settings.json` của Claude. Kết quả dò là dữ liệu gợi ý; không có gì được ghi cho tới khi bạn bấm **Nối NexGraph** hoặc **Ghi các tệp này**.
- Kiểu agent dùng chung `RuntimeAgentDef` nằm ở `packages/contracts/src/runtime-agents.ts` (danh mục cụ thể ở `apps/desktop/src/main/features/integrations/runtime-agents.ts`); IPC `integrations:detect-agents` trả `{ id, ten, installed, binaryPath?, configDir?, nexgraphConfigured }`. Chi tiết và test: [`ai-workbench.md`](ai-workbench.md) mục 6b.

### Duyệt server MCP project-scope trong Claude Code (A4-F2)

NexGraph ghi `.mcp.json` ở **gốc dự án** (`mcpServers.nexgraph`, `type: stdio`). Claude Code coi server trong tệp này là **project-scope** và để trạng thái **⏸ Pending approval** cho tới khi người dùng duyệt — cấu hình đúng vẫn chưa chạy, đây không phải lỗi NexGraph.

1. Mở terminal tại thư mục dự án, chạy `claude`.
2. Gõ `/mcp`, chọn `nexgraph`, bấm duyệt (**Approve**). Quyết định lưu theo máy trong `~/.claude.json`; `.mcp.json` không bị sửa.
3. Kiểm: `/mcp` hiện `nexgraph` ở trạng thái connected; hỏi thử một tool như `graph_stats`.
4. Nếu đã lỡ từ chối: chạy `claude mcp reset-project-choices` trong thư mục dự án rồi duyệt lại, hoặc mở `/mcp` và đổi lựa chọn.

Khi kiểm tự động bằng `claude --mcp-config <tệp> --strict-mcp-config`, bước duyệt bị bỏ qua — đừng lấy kết quả đó thay cho việc kiểm luồng người dùng thật.

### 21 nền tảng, gỡ và hook nhắc dùng graph (W5, 2026-11-21)

Hộp thoại có 21 trợ lý. Mỗi trợ lý ghi tối đa bốn phần, mỗi phần có xem trước:

- **cấu hình MCP**: ngoài 5 tệp ở trên còn có `.gemini/settings.json` (`mcpServers`) và `.kiro/settings/mcp.json` (`mcpServers`);
- **quy tắc hỏi graph trước**:
  - khối marker trong `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `CODEBUDDY.md` hoặc `.github/copilot-instructions.md`;
  - hoặc tệp riêng `.cursor/rules/nexgraph.mdc`, `.kiro/steering/nexgraph.md`, `.windsurf/rules/nexgraph.md`, `.agents/rules/nexgraph.md`;
- **skill**: `<thư mục của trợ lý>/skills/nexgraph/SKILL.md`;
- **hook**:
  - Claude Code và CodeBuddy: `PreToolUse` trong `.claude/settings.json` và `.codebuddy/settings.json`;
  - Gemini CLI: `BeforeTool` trong `.gemini/settings.json`;
  - OpenCode và Kilo: plugin `.opencode/plugins/nexgraph.js` và `.kilo/plugins/nexgraph.js`, Kilo đăng ký thêm trong `.kilo/kilo.json`.

Nút **Gỡ…** xem trước rồi thực hiện:

- chỉ bỏ mục, khối hoặc hook của NexGraph, phần còn lại của tệp giữ nguyên;
- tệp Markdown, skill, plugin chỉ còn phần của NexGraph thì bị xoá, kèm các thư mục cha trở nên rỗng (dừng ở gốc dự án);
- tệp JSON (`.mcp.json`, `settings.json`, `kilo.json`…) còn rỗng thì giữ lại dạng `{}`, vì không phân biệt được với tệp `{}` có sẵn của người dùng;
- trong `hooks`, chỉ bỏ từng lệnh `hook-guard` của NexGraph; lệnh khác cùng nhóm matcher được giữ;
- skill không có frontmatter `name: nexgraph` thì không bị xoá.

`AGENTS.md` và `.agents/skills/nexgraph/` dùng chung cho nhiều trợ lý.

Hook gọi `nexgraph-engine hook-guard read|search|gemini --project <dự án> --data-dir <thư mục app> [--strict]`:

- **Khi nào nhắc:** lệnh trả `additionalContext` khi graph còn mới mà trong 30 phút qua chưa có lần gọi MCP `query_graph` hoặc `get_context`. "Còn mới" nghĩa là HEAD trùng commit đã index và tệp đích không đổi sau lần index.
- **Tem thời gian:** ghi ở `<thư mục app>/projects/<id>/last_query_stamp`.
- **Chế độ nghiêm (strict):** chỉ có ở Claude Code và CodeBuddy. Chặn lần `Read` đầu tiên mỗi phiên khi chưa hỏi graph. Grep, Glob và Bash chỉ được nhắc, không bị chặn.
- **Bỏ qua:** tệp trong `.nexgraph/`, và `file_path`/`path` (của Read, Grep, Glob) nằm ngoài dự án.
- **Không bao giờ chặn nhầm:** mọi lỗi, kể cả stdin hỏng hay tham số sai, đều cho lệnh thoát 0 và không in gì.

### Skill và khối quy tắc

Nội dung skill và khối quy tắc sinh từ cùng nguồn với phần "Quy tắc dùng đồ thị NexGraph" trong app (gồm danh sách tool chỉ đọc của MCP). Hai mục lẻ "Skill nexgraph (Claude Code)" và "Khối nexgraph trong AGENTS.md" trước đây nay là phần skill của **Claude Code** và phần quy tắc của **Agent Skills (AGENTS.md)**.

- **SKILL.md:** frontmatter `name`/`description` + quy tắc. Tệp đã có cùng nội dung → "Đã cài"; khác → **không ghi đè**, hiện nội dung để ghép tay.
- **Khối marker:** chèn hoặc thay khối giữa `<!-- nexgraph:start -->` và `<!-- nexgraph:end -->`. Phần ngoài khối giữ nguyên từng byte, khối dùng kiểu xuống dòng của tệp (CRLF hoặc LF); chưa có tệp thì tạo tệp chỉ gồm khối.
- Tệp JSON có BOM vẫn đọc được (BOM bị bỏ khi ghi lại).
- Mọi đường dẫn đều được kiểm symlink: symlink (kể cả symlink treo) trỏ ra ngoài dự án bị chặn và không ghi gì.

### Đối chiếu nguồn chính thức (2026-11-13; hàng Codex tra ngày 2026-11-15)

| Client | Cấu hình được NexGraph ghi | Nguồn |
|---|---|---|
| Claude Code | `.mcp.json`, `mcpServers.nexgraph`, `type: stdio`, `command` và `args`; skill: `.claude/skills/nexgraph/SKILL.md` | [Project scope và stdio](https://code.claude.com/docs/en/mcp) |
| Cursor | `.cursor/mcp.json`, `mcpServers.nexgraph`, `type: stdio`, `command` và `args` | [MCP](https://cursor.com/docs/mcp), [vị trí tệp](https://cursor.com/help/customization/mcp) |
| VS Code | `.vscode/mcp.json`, `servers.nexgraph`, `type: stdio`, `command` và `args` | [Editor-managed configuration](https://code.visualstudio.com/docs/agents/reference/mcp-configuration#_editor-managed-configuration-for-local-harness-compatibility) |
| OpenCode | `opencode.json` hoặc tệp `opencode.json(c)` có sẵn, `mcp.servers.nexgraph`, `type: local`, `command` là mảng | [JSON schema chính thức](https://opencode.ai/config.json), [MCP](https://opencode.ai/docs/mcp-servers/) |
| Codex | `.codex/config.toml` của dự án (tạo khi chưa có), `[mcp_servers.nexgraph]`, `command` và `args`, định dạng TOML | [Model Context Protocol](https://learn.chatgpt.com/docs/extend/mcp), [config.toml](https://learn.chatgpt.com/docs/config-file/config-advanced) (tra 2026-11-15) |

Codex (tài liệu OpenAI tra ngày 2026-11-15): MCP cấu hình bằng bảng `[mcp_servers.<tên>]` với `command`, `args` (stdio); Codex đọc thêm `.codex/config.toml` của dự án nhưng **chỉ khi dự án được đánh dấu tin cậy trong Codex** — cấu hình dự án không được tin cậy sẽ bị bỏ qua, kể cả layer `.codex/`. NexGraph không bao giờ ghi `~/.codex/config.toml` toàn cục. Nếu `.codex/config.toml` đã có trong dự án, NexGraph không phân tích/sửa TOML: sao chép mục `[mcp_servers.nexgraph]` rồi dán vào tệp dự án hoặc tệp toàn cục bằng tay.

NexGraph tạo mục `mcp.servers.nexgraph` theo OpenCode V2. Nếu tệp hiện có đặt các server trực tiếp dưới `mcp` theo V1, NexGraph dùng cùng cấu trúc. Khi dự án đã có cấu hình trong `.opencode/`, NexGraph ưu tiên tệp đó theo thứ tự của OpenCode. Sau khi xác nhận ghi cấu hình, chạy `opencode mcp list` từ thư mục dự án. Nếu OpenCode đang khởi động và hiện `pending` hoặc chưa liệt kê server, đợi vài giây rồi chạy lại.

Mọi mục MCP do NexGraph sinh đều kèm `env` (`environment` với OpenCode) đặt `PYTHONPATH` và `PYTHONHOME` rỗng cùng `PYTHONNOUSERSITE=1`; Codex dùng bảng `[mcp_servers.nexgraph.env]`. Nhờ vậy server không thừa hưởng gói Python của shell cha và không hỏng `import pydantic_core` (A4-F3). Cấu hình cũ thiếu `env` được báo **Cập nhật** khi mở lại hộp thoại tích hợp.

VS Code đánh dấu Local harness/editor-managed là deprecated; `.vscode/mcp.json` vẫn là cấu hình hợp lệ của editor và có thể forward sang Copilot. Copilot native dùng `.mcp.json`/`mcpServers`; không đồng nhất hai schema. Chọn Claude Code trong NexGraph nếu cần xuất dạng workspace-root `.mcp.json` rồi đối chiếu hướng dẫn Copilot.

Đây là đối chiếu schema. Để nghiệm thu runtime, mở một dự án đã lập chỉ mục bằng client cần dùng và gọi tool NexGraph như `graph_stats`. JSONC có chú thích vẫn chỉ sao chép cấu hình để ghép tay: không ghi lại làm mất chú thích.

## Tìm kiếm ngữ nghĩa cục bộ (H2, tắt mặc định)

- **Tắt theo từng dự án:** công tắc nằm trong **Tuỳ chọn index** (Cài đặt dự án). Chưa bật thì tìm kiếm y như cũ (FTS5) và bộ chọn Ngữ nghĩa/Kết hợp trong SearchPanel bị khoá kèm gợi ý. Không có telemetry, không gửi mã ra mạng; model chỉ tải khi người dùng bấm **Tải model ngữ nghĩa** (hoặc gọi API tương ứng), không đóng gói sẵn trong bộ cài.
- **Model:** `multilingual-e5-small` ONNX INT8 (MIT, nguồn gốc `intfloat/multilingual-e5-small`, bản ONNX `Xenova/multilingual-e5-small` ghim revision + SHA-256 trong `engine/src/nexgraph_engine/analysis/semantic_search/catalog.py`), ~129 MiB, 384 chiều, hỗ trợ tiếng Việt và tiếng Anh. Tệp lưu tại `<engine-data>/models/embeddings/multilingual-e5-small/` (đổi gốc bằng `NEXGRAPH_EMBEDDING_MODELS_DIR`); tải có kiểm hash từng tệp, sai hash thì xoá và báo lỗi; huỷ được giữa chừng.
- **Dung lượng bộ cài:** `onnxruntime` (MIT) và `tokenizers` (Apache-2.0) đã nằm trong engine đóng gói từ H1 (qua `faster-whisper`), nên H2 không thêm model vào bộ cài; trần `< 2 GiB` vẫn giữ. Kích thước `.dmg` sau H2 ghi trong báo cáo.
- **Vector & vận hành:** vector lưu ở `<engine-data>/semantic/<projectId>.db` (SQLite riêng, `trusted_schema=OFF`); không đổi schema `graph.db` v11. Nhúng tăng dần sau index/refresh (chỉ nút đổi hash); tắt công tắc thì ẩn vector (giữ lại để bật lại nhanh). Tắt hẳn và xoá vector: xoá tệp trong `<engine-data>/semantic/`. Chi tiết: [`architecture.md`](architecture.md) mục 3.1 và [`data-model.md`](data-model.md) mục 4.

## Giới hạn đã biết

- **Index bỏ thư mục ẩn theo mặc định.** `discover()` không lập chỉ mục `.storybook`, `.vitepress`, `.agents`, `.claude`, `.git`, `node_modules`… trừ khi bạn chọn rõ trong **Tuỳ chọn index** (hoặc thêm vào mẫu bỏ qua/nguồn bổ sung). Bảng **Duyệt tệp** vẫn hiện các thư mục này vì đọc đĩa, không đọc graph — không phải lỗi (MIN-36-4).
- **Tài liệu có tên nhạy cảm bị từ chối qua MCP.** `get_section` không trả nội dung cho tệp như `secret.md`, `kubeconfig`, `service-account`, `gcp-*.json`; UI **Đọc mục** vẫn hiện bản đã che secret (#52). Đây là thiết kế bảo mật, không phải lỗi cấu hình.
- **Thư mục không đọc được:** engine báo `unreadable_paths`/`unreadable_count` trong kết quả lập chỉ mục (#52), nhưng giao diện chưa hiển thị cảnh báo; kiểm bằng log engine nếu nghi thiếu tệp.
- **MCP qua HTTP** chỉ nghe `127.0.0.1` và yêu cầu key; không mở ra mạng LAN.
- **Nguồn dữ liệu bổ sung (W11):** nguồn lược đồ PostgreSQL cần gói `psycopg` (chỉ có sẵn khi chạy từ môi trường phát triển/cài tuỳ chọn, không đóng gói sẵn trong binary PyInstaller); nguồn SCIP đọc tệp JSON xuất từ bộ lập chỉ mục SCIP (không tự giải mã định dạng protobuf nhị phân `.scip`); các công cụ ngoài (`gh`, `gws`, `yt-dlp`) cần cài riêng trên máy. Chép lời audio/video dùng `faster-whisper` + model `small` INT8 đóng sẵn trong bộ cài (không cần cài riêng, chạy offline); các model khác (`tiny`, `base`, `medium`, `large-v3`) tải theo yêu cầu trong phần tuỳ chọn index.
- **Cập nhật tự động trên Windows (SEC-07):** vì bộ cài Windows chưa ký số Authenticode, ứng dụng chỉ thông báo khi có phiên bản mới và mở trang GitHub Releases trên trình duyệt để người dùng tự tải và kiểm tra SHA-256 (không tự chạy `quitAndInstall` bộ cài chưa ký).
