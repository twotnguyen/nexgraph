# Trợ lý AI trong không gian làm việc NexGraph

NexGraph sử dụng **Nex** (sidecar **OpenCode 2.6.7**, giấy phép MIT, đóng gói sẵn cùng bộ cài và ghim SHA-256 trong [`apps/desktop/nex-runtime.json`](../apps/desktop/nex-runtime.json)) làm **runtime trợ lý AI duy nhất**. Các runtime cũ (Pi và Antigravity CLI / Gemini ACP) đã được gỡ bỏ hoàn toàn để thống nhất mô hình bảo mật, lưu trữ phiên và trải nghiệm cấu hình.

Trong không gian làm việc ba cột của NexGraph: cây tệp nằm bên trái, trình soạn thảo Monaco và các thẻ sơ đồ ở giữa, trợ lý AI nằm bên phải. Sidecar Nex chạy cô lập trong thư mục riêng `<userData>/nex/` (`HOME`, `XDG_*`, `OPENCODE_CONFIG_DIR`), chỉ nạp máy chủ MCP cục bộ của NexGraph với chính sách nguồn `SourcePolicy` và `--file-guard strict`.

Khi cả ba cột hiển thị cạnh nhau, kéo hai vạch chia để chỉnh độ rộng thanh bên và Nex; vùng giữa tự co giãn. Có thể dùng `Tab` để chọn vạch, `←` / `→` để chỉnh và `Home` / `End` để đặt độ rộng nhỏ nhất / lớn nhất. NexGraph nhớ độ rộng đã chọn.

## Chạy từ mã nguồn

Cần Git, Node.js từ 22.19.0 (khuyến nghị Node.js 24), pnpm `11.24.0` và uv. Từ thư mục gốc checkout:

```sh
pnpm run setup:dev
pnpm dev
```

Đợi **Engine: sẵn sàng**, mở thư mục và hoàn tất lập chỉ mục. Cây tệp, tìm kiếm, Tổng quan, Kiến trúc, API, Kiến trúc C4, Tech stack, Hạ tầng, Màn hình, Sơ đồ, Luồng, Cơ sở dữ liệu, Lịch sử, Học dự án và Vùng ảnh hưởng hoạt động hoàn toàn cục bộ ngay cả khi chưa kết nối tài khoản AI. Hướng dẫn cài đặt và xử lý lỗi môi trường nằm ở [install-notes.md](install-notes.md).

## 1. Kết nối nhà cung cấp AI và model miễn phí mặc định

Khi người dùng chưa đăng nhập hoặc chưa thêm khoá API nào, NexGraph chọn mặc định tầng **model miễn phí của OpenCode** (*OpenCode Console*, đọc danh sách động qua `GET /api/model` và `GET /api/model/default`, ưu tiên `opencode/big-pickle` và đọc đúng bảng giá `cost` dạng mảng của `2.6.7`) chạy trực tiếp bằng chính binary OpenCode 2.6.7 chính thức — không dùng bất kỳ cơ chế giả danh client nào.

Lần đầu mở Nex, đợi ứng dụng nạp danh sách model. Không cần vào Cài đặt để nhập khoá hoặc đăng nhập; ở lần gửi đầu tới một đích mới, hệ thống tự ghi nhận đồng ý cho đúng đích đó rồi đọc lại cấu hình trước khi gửi (không còn hộp thoại xác nhận riêng). Bộ chọn **Mô hình AI** trong khung chat liệt kê mọi model miễn phí có trong danh mục OpenCode hiện tại. Nếu Big Pickle không còn trong danh sách, Nex chọn một model miễn phí khác do OpenCode cung cấp.

Để thêm hoặc đổi nhà cung cấp, mở **Kết nối** trong khung trợ lý hoặc **Cài đặt → Tài khoản AI**, xác thực, chọn **Model**, chạy **Kiểm tra kết nối** rồi kích hoạt.

| Phương thức | Cách kết nối | Ghi chú và giới hạn |
| --- | --- | --- |
| **OpenCode · Miễn phí (mặc định)** | Không cần API key; chọn sẵn khi chưa cấu hình tài khoản nào. Khi gateway giới hạn lượt ẩn danh (429), đăng nhập Console miễn phí trong Cài đặt → Tài khoản AI để dùng theo quota tài khoản | Chạy trực tiếp qua binary OpenCode 2.6.7. Có hạn mức theo chính sách dịch vụ và **không dành cho mã nguồn bí mật** (xem cảnh báo quyền riêng tư bên dưới). Luôn chuẩn bị thêm một nhà cung cấp dự phòng khi cần độ ổn định cao. |
| **API key** (Anthropic, OpenAI, Gemini API, OpenRouter, OpenCode Console…) | **Cài đặt → Tài khoản AI → API key nhà cung cấp** | Khoá API được mã hoá trong kho khoá hệ điều hành (`safeStorage`) và chỉ bơm qua biến môi trường khi khởi chạy sidecar; **không ghi vào bảng `credential` dạng bản rõ của `opencode.db`**. |
| **Đăng nhập OAuth** (ChatGPT, GitHub Copilot, OpenCode Console, OpenCode Go…) | **Cài đặt → Tài khoản AI → Tài khoản đăng nhập** | Hỗ trợ trình duyệt, mã thiết bị và dán mã hoàn tất (`completeOAuth` cho luồng `chatgpt-token-sharing`). Token OAuth do OpenCode tự quản lý và xoay vòng trong `$XDG_DATA_HOME/opencode/opencode.db` (quyền tệp `0600` trên POSIX). |
| **Ollama cục bộ** | Tự khám phá tại `http://localhost:11434` (qua `/api/tags` và `/api/show`) | Không cần API key; tự đọc cửa sổ ngữ cảnh, hỗ trợ tool và ảnh từ máy chủ Ollama đang chạy. |
| **Nhà cung cấp tuỳ chỉnh (OpenAI-compatible)** | **Cài đặt → Tài khoản AI → Nhà cung cấp tuỳ chỉnh** | Nhập Base URL (mặc định yêu cầu HTTPS và qua lớp chặn SSRF; `NEXGRAPH_ALLOW_HTTP_PROVIDER=1` chỉ dùng khi phát triển chưa đóng gói), model và API key nếu có. |

### Đồng ý gửi dữ liệu (Consent) và minh bạch quyền riêng tư

- **Đồng ý theo định danh tài khoản (`provider + account`):** Khi gửi tới một đích chưa có đồng ý, hệ thống tự ghi nhận đồng ý cho đúng đích vừa đọc từ cấu hình hiện tại rồi đọc lại cấu hình một lần nữa trước khi gửi; nếu nhà cung cấp/model/phiên đã đổi trong lúc ghi nhận thì lượt gửi dừng lại, câu hỏi được giữ nguyên và không gửi tới nơi mới. `NexConsentStore` lưu trạng thái đồng ý theo bộ `(projectId, realRoot, provider, baseUrl, accountId, freeTier)` nên hai tài khoản khác nhau của cùng nhà cung cấp (hoặc tầng miễn phí và tài khoản trả phí) không dùng chung quyền đồng ý. Đăng xuất hoặc đổi/xoá khoá sẽ tự động thu hồi toàn bộ đồng ý của nhà cung cấp đó (`revokeProvider`).
- **Minh bạch cho tầng miễn phí OpenCode:** Khi sử dụng model miễn phí (`opencode/*`), yêu cầu được gửi tới dịch vụ miễn phí của **OpenCode** (*OpenCode Console*), chịu Terms of Use và Privacy Policy của OpenCode cùng nhà cung cấp model thượng nguồn; **không gửi mã nguồn bí mật lên model miễn phí** (vì `big-pickle` và đa số model `*-free` có thể thu thập dữ liệu để cải thiện mô hình). Cảnh báo này nằm ở mô tả nhà cung cấp trong **Cài đặt → Tài khoản AI** thay vì hộp thoại riêng lúc gửi.
- **Bảo vệ bí mật trong lớp giao tiếp:** `NexClient` không bao giờ ghi log phần thân phản hồi của `/api/credential`, `/api/provider`, `/api/model`, và lọc bỏ các trường `settings`, `headers`, `body` khi nạp danh mục model (chỉ giữ `providerID`, `id`, `name`, `limit`, `capabilities`, `cost`).

## 2. Chế độ làm việc, phạm vi tệp và cổng duyệt bảo mật

| Chế độ | Quyền và hành vi |
| --- | --- |
| **Hỏi** | Chỉ đọc mã nguồn (qua `SourcePolicy`) và tra cứu đồ thị MCP. Mọi thao tác ghi tệp, chạy lệnh và công cụ ghi bộ nhớ `nexgraph_remember` (`SEC-05`) đều bị chặn. |
| **Kế hoạch** | Cùng quyền chỉ đọc như **Hỏi** (chặn ghi tệp, chạy lệnh và `nexgraph_remember`); yêu cầu lập kế hoạch kèm tệp liên quan và kiểm thử dự kiến trước khi sửa. |
| **Sửa** | Mở công cụ `edit`/`write` đi qua cổng duyệt (`ApprovalGate`) và `CheckpointStore`, cùng `nexgraph_remember` ở mức `ask`. Quyền chạy lệnh (`shell`) là công tắc riêng và **tắt mặc định**. |

### Chính sách đọc tệp và tra đồ thị trước

Nex gỡ 14 plugin công cụ/tính năng nền dư thừa hoặc không có cổng quyền của OpenCode 2.6.7 (`opencode.tool.automation`, `opencode.tools`, `opencode.tools.mcp-events`, `opencode.tool.skill`, `opencode.tool.image-generate`, `opencode.tool.video-generate`, `opencode.tool.read`, `opencode.tool.grep`, `opencode.tool.glob`, `opencode.tool.classify`, `opencode.tool.session-interrupt`, `opencode.tool.cross-session`, `opencode.browser`, `opencode.warming`) thông qua `NEX_REMOVED_PLUGINS` (`nex/config.ts`), đặt `warming: false` và luật `deny`. Trong phiên chat chính, công cụ `question` đi qua `Form.Service`/`FormBridge` (`approval_granting=false`, tách biệt hoàn toàn với `ApprovalGate`), còn `subagent` chỉ mở duy nhất tác tử con chỉ đọc `nexgraph_reader` với hàng rào cô lập 3 tầng (Tầng 1: cấu hình gỡ `general`/`explore`, `subagent_depth=1`, `steps=8`; Tầng 2: plugin `nexgraph-subagent-guard.js` lọc sạch tool ghi/lệnh/mạng/remember/question/subagent khỏi `session.context` và ép `deny` ở `permission.evaluate`; Tầng 3: `NexSession` từ chối mọi `permission.asked`/`form.created` từ phiên con và lan truyền `abort` `stopTree`). Ngoài ra, `NexSidecar` tự động sao lưu một lần `opencode.db` (kèm `-wal`/`-shm`, giữ tối đa 3 bản gần nhất) trước khi nâng cấp phiên bản runtime chạy migration mới (`backupOpencodeDbOnVersionChange`). Thay vào đó, Nex đọc và tìm tệp qua `nexgraph_read_file`, `nexgraph_grep`, `nexgraph_glob` của engine cùng bí danh `read` (`plugins/nexgraph-read-alias.js` gọi lại `nexgraph_read_file` để tương thích yêu cầu tool của tầng miễn phí mà vẫn đi qua `SourcePolicy`):

- Chặn tệp có tên nhạy cảm (`.env*`, tệp khoá, `credentials*`, kubeconfig…), tệp trong `.gitignore`, mẫu **Loại khỏi AI** của Tuỳ chọn lập chỉ mục và các thư mục phụ thuộc/hệ thống (`node_modules`, `.git`, `.nexgraph`).
- Không đi theo symlink ra ngoài gốc dự án (`O_NOFOLLOW`, `realpath` so gốc).
- Với nguồn gửi model, `read_code` che các mẫu bí mật đã nhận diện trong tài liệu và cấu hình. `grep`, `ast_search` và luật AST trong review PR khớp trên bản đã che. Mã nguồn được giữ nguyên để đối chiếu, nên cần loại tệp có chứa bí mật.
- Với tệp chữ, các truy vấn trên kiểm đích và handle ngay khi đọc, tối đa 5 MiB mỗi tệp. Nếu nguồn bị loại hoặc bị tráo, truy vấn đọc từ chối và truy vấn tìm bỏ qua tệp đó. Review PR lọc cả tên cũ và mới của tệp đổi tên trước khi tính ảnh hưởng và đếm test thiếu. Lỗi GitHub CLI gửi model chỉ có thông báo chung.
- Mỗi truy vấn mới xét lại quyền nguồn. Đổi quyền không xoá nội dung đã chia sẻ trong lịch sử hội thoại. Để tiếp tục với ngữ cảnh trống, mở hội thoại mới.
- **Tra đồ thị trước (`--file-guard strict`):** Lần đầu trong phiên Nex đọc hoặc tìm tệp thô khi chưa gọi công cụ đồ thị và đồ thị còn mới, engine từ chối một lần kèm lời nhắc gọi `query_graph`/`get_context`/`search`/`find`; lần gọi kế tiếp được phép.
- **5 công cụ MCP chỉ đọc mở rộng cho các góc nhìn phân tích (tổng 40 công cụ · 41 với `--global`):** Máy chủ MCP bổ sung `list_routes` (danh mục HTTP endpoint kèm handler/middleware/DTO/DB/client), `route_sequence` (sơ đồ tuần tự end-to-end của một endpoint), `tech_stack` (manifest/lockfile, phụ thuộc, giấy phép, `unused_declared`, Tech Radar), `list_screens` (storyboard màn hình UI, điều hướng, state, API gọi tới) và `git_hotspots` (lịch sử Git, hotspot tần suất × độ phức tạp, bus factor, change coupling, ảnh chụp kiến trúc). Cả 5 công cụ đều gắn `READ_ONLY` và lọc qua `SourcePolicy`, giữ nguyên tính chỉ đọc của chế độ **Hỏi** và **Kế hoạch**.

### Bảo vệ ghi tệp và phòng chống thoát biên thư mục

Mặc định ở chế độ **Duyệt từng thay đổi**: mỗi đề xuất `edit` hoặc `write` hiển thị đường dẫn và diff trước/sau để người dùng chọn **Duyệt thay đổi** hoặc **Từ chối**. Tuỳ chọn **Tự động trong phiên này** bỏ qua bước bấm duyệt từng thao tác ghi tệp trong phạm vi đã cấp (vẫn bắt buộc duyệt tay với tệp cấu hình nhạy cảm như `.vscode/tasks.json`, `.husky/**`, `.github/workflows/**`, `package.json`, và không tự bật lại khi mở lại dự án).

- Kiểm tra phạm vi tệp sửa (`assertEditable` và đường dẫn đề xuất trong `NexSession`) dùng chung `resolveInside` và `isProtectedRel` của [`platform/project-fs.ts`](../apps/desktop/src/main/platform/project-fs.ts): chặn tuyệt đối `.env*`, `.git/hooks/*`, `.npmrc`, tệp khoá và mọi **symlink lơ lửng (dangling symlink)** trỏ ra ngoài thư mục dự án.
- Tệp đang có bản nháp Monaco chưa lưu được bảo vệ khỏi thao tác ghi hoặc hoàn tác của AI; khi tệp trên đĩa thay đổi trong lúc chờ duyệt, NexGraph kiểm tra lại phiên bản (chống TOCTOU) và báo xung đột thay vì ghi đè.
- Định dạng kết thúc dòng gốc (LF/CRLF) được giữ nguyên khi áp dụng bản vá.
- Danh sách công cụ đang bật/tắt trên giao diện (`setActiveToolsByName`) được đồng bộ thực tế xuống phiên OpenCode qua `PATCH /api/session/:id` (cập nhật mảng `permissions`).

### Chạy lệnh shell và lọc sạch biến môi trường sidecar

- Công tắc **Cho phép chạy lệnh build/test (`allowCommands`)** luôn **tắt mặc định** và không tự bật lại khi đóng/mở dự án.
- Mọi yêu cầu `shell` từ OpenCode đều đi qua `gate.checkCommand`: khi `allowCommands` đang tắt, yêu cầu bị từ chối ngay; khi bật, mỗi lệnh đều hiện thẻ duyệt riêng (kể cả khi đang bật **Tự động trong phiên này**) với câu lệnh, thư mục chạy và vỏ lệnh phù hợp hệ điều hành (không viết cứng `/bin/sh`).
- **Lọc sạch biến môi trường bí mật:** Plugin cục bộ `plugins/nexgraph-shell-env.js` (đăng ký `ctx.shell.hook("create.before")`, sinh bởi [`shell-env-plugin.ts`](../apps/desktop/src/main/features/agent/nex/shell-env-plugin.ts)) xoá sạch khỏi môi trường tiến trình shell con toàn bộ các biến bí mật do NexGraph bơm vào sidecar (`NEXGRAPH_NEX_PROVIDER_API_KEY`, `NEXGRAPH_NEX_PROVIDER_BASE_URL`, `OPENCODE_SERVER_PASSWORD`, `OPENCODE_PASSWORD`, cùng các biến khoá API nhà cung cấp).
- **Giới hạn mô hình mối đe doạ:** Cơ chế lọc env ngăn tiến trình shell con đọc bí mật từ môi trường của chính nó, nhưng tiến trình lệnh vẫn chạy dưới quyền tài khoản hệ điều hành hiện tại (không phải máy ảo hay OS sandbox). Không bật `allowCommands` và không duyệt lệnh lạ trên kho mã nguồn không tin cậy.

### Truy cập web (`webfetch`, `websearch`)

Nex có thể tìm kiếm web (mặc định qua Exa) hoặc mở URL để tra tài liệu. Mọi yêu cầu `webfetch`/`websearch` đều bắt buộc hiển thị hộp duyệt kèm nguyên văn câu tìm hoặc URL ở cả ba chế độ (kể cả khi đã bật **Tự động trong phiên này**), vì nội dung truy vấn đi ra ngoài máy.

## 3. Ngữ cảnh, góc nhìn UI, ảnh đính kèm và vòng ngữ cảnh (`ContextRing`)

- **Ngữ cảnh mã & đồ thị:** Mỗi lượt nhận tối đa 12 mục ngữ cảnh (tổng giới hạn 32.000 ký tự, có đánh dấu nếu cắt bớt) từ tệp đang mở, vùng dòng đang chọn, đối tượng sơ đồ hoặc góc nhìn đang xem, tuân thủ cùng `SourcePolicy`. Dự án đang mở không tự nạp cấu hình `.opencode` hay `CLAUDE.md` vào sidecar (`OPENCODE_DISABLE_PROJECT_CONFIG=1`, `OPENCODE_DISABLE_CLAUDE_CODE=1`).
- **"Hỏi Nex về view này" (`kind: 'view'`):** Mỗi góc nhìn `ViewShell` có nút **Hỏi Nex** (`askNexAboutView` trong `useWorkspaceDockAndTasks.ts`) đính kèm một `AgentContextItem` loại `view` (`viewId`, `title`, `summary`, tuỳ chọn `filters` và tối đa 20 `entityIds`) và luôn ép phiên sang chế độ **Hỏi** (`mode: 'ask'`, chỉ đọc, vẫn chặn ghi `edit`/`write`, shell và `nexgraph_remember`). Lớp [`context.ts`](../apps/desktop/src/main/features/agent/context.ts) kiểm tra định danh `viewId`, độ dài và từ chối mọi trường `text` thô trong mục `view` để không lách qua `SourcePolicy`.
- **"Nhờ Nex vẽ thêm" (`nxpage://` offline):** Nút **Nhờ Nex vẽ** mở Nex ở chế độ **Hỏi** với yêu cầu sinh sơ đồ Mermaid (` ```mermaid `). Khi người dùng ghim sơ đồ (`graph-pages:pin-diagram` trong [`pin-diagram.ts`](../apps/desktop/src/main/features/graph-pages/pin-diagram.ts)), main tạo tên tệp khớp `^nex-[a-z0-9-]+\.html$`, làm sạch nguồn Mermaid trong vòng lặp bất động (loại bỏ `<script>`, `<iframe>`, `on*=`, `javascript:`, `vbscript:`, `data:text/html`, `http://`/`https://`), escape HTML vào `<pre class="mermaid">`, nạp `/_libs/mermaid-11.min.js` đóng gói cục bộ với `securityLevel: 'strict'`, `htmlLabels: false` và CSP chặt (`default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:`), ghi nguyên tử vào `.nexgraph/` (hoặc thư mục dự phòng `<dataDir>/pages/<projectId>/nex-*.html`) để hiển thị offline qua `nxpage://<projectId>/nex-*.html`.
- **Ảnh đính kèm:** Cấu hình model của Nex khai báo `capabilities.input: ['text', 'image']` (khi model hỗ trợ vision) và gửi ảnh đính kèm qua trường `files: [{ uri: 'data:<mime>;base64,...', name }]` của `POST /api/session/:id/prompt` (base64 chuẩn, tối đa 24 MiB, kiểm byte giải mã trong [`images.ts`](../apps/desktop/src/main/features/agent/images.ts)).
- **Vòng context (`ContextRing`):** Hiển thị tỷ lệ đầy của cửa sổ ngữ cảnh theo từng bước (chuyển vàng từ 75%, đỏ từ 90%, rê chuột xem `x / y token (z%)`). Số liệu lấy từ sự kiện SSE `session.step.ended` (`input + output + reasoning + cache.read + cache.write`) và khi mở lại phiên cũ đọc từ tin nhắn `assistant` gần nhất (`GET /api/session/:id/message?type=assistant&order=desc&limit=1`), chia cho `model.limit.context` trả về từ `GET /api/model` — không dùng tổng tích luỹ cả phiên.
- **Tin nhắn đã lưu (`/saved`):** Lưu tối đa 50 mẫu câu hỏi trên máy (khoá `nexgraph.agent.savedPrompts`), dùng chung giữa các dự án.

### 3.1. Tìm kiếm ngữ nghĩa cục bộ (H2, opt-in) cho Nex/MCP

- Các tool đọc nhận tham số `mode: "keyword" | "semantic" | "hybrid"`, **mặc định `keyword`** để giữ nguyên hợp đồng cũ: `search`, `find`, `get_context`, `nexgraph_explore`. Khi dự án chưa bật hoặc chưa tải model, `mode` ngữ nghĩa trả lỗi tool rõ ràng (`semantic_disabled`); `mode` mặc định không bao giờ tự đổi sang ngữ nghĩa.
- Muốn Nex dùng ngữ nghĩa: bật **Tìm kiếm ngữ nghĩa cục bộ** trong Cài đặt dự án, tải model (MIT, ~129 MiB, kiểm SHA-256), chờ nhúng xong; sau đó gọi `nexgraph_explore(query=..., mode="hybrid")` hoặc `get_context(question=..., mode="semantic")`. Kết quả hybrid xếp hạng RRF giữa FTS5 và cosine vector; mục có `reasons` chứa `vector`. Engine hoàn toàn cục bộ (ONNX CPU), không gọi mạng sau khi tải model.
- Tắt mặc định theo dự án; vector lưu ở `<engine-data>/semantic/<projectId>.db`, chỉ nhúng lại nút đổi hash sau refresh; tắt tính năng thì không dùng vector nữa và bộ chọn trong SearchPanel quay về **Từ khoá**. Chi tiết kiến trúc: [`architecture.md`](architecture.md) mục 3.1; dữ liệu: [`data-model.md`](data-model.md) mục 4.

## 4. Lịch sử phiên, tiếp tục sau khởi động lại và tách nhánh

- **Kho JSONL riêng + ánh xạ `ocId`:** `SessionStore` ghi lịch sử hội thoại theo định dạng JSONL riêng của NexGraph (`NexGraphSessionLog`) dưới `<engine-data>/agent/sessions/<scopeId>/` (`index.json` + `_<id>.jsonl`), tách biệt theo SHA-256 của `(projectId, realRoot, provider, baseUrl, account)`. Mỗi phiên lưu kèm mã `ocId` trỏ tới phiên bền vững trong CSDL SQLite `$XDG_DATA_HOME/opencode/opencode.db` của sidecar.
- **Checkpoint của tác vụ** chỉ được xem và hoàn tác trong hội thoại đang chọn, từ cửa sổ sở hữu phiên. Muốn xem lại tác vụ cũ, chuyển về hội thoại đã tạo tác vụ đó trước.
- **Tiếp tục phiên và tách nhánh (`fork`):** Do `opencode.db` bền vững trên đĩa, khi mở lại phiên hoặc sau khi sidecar khởi động lại (dù đổi cổng và mật khẩu), Nex tiếp tục đúng phiên `ocId` (`GET /api/session/:ocId`) mà không mất ngữ cảnh; chỉ phát lại lịch sử JSONL khi phiên không còn trên sidecar (`404`). Thao tác tách nhánh gọi thẳng `POST /api/session/:id/fork`.
- **Di trú phiên cũ:** Các tệp lịch sử JSONL cũ từ phiên bản trước trên máy người dùng được chuyển đổi một lần khi mở; tệp bị hỏng cấu trúc được giữ nguyên và mở ở chế độ chỉ đọc để tránh mất dữ liệu.

## 5. Gọi mô hình không công cụ (Phân tích ngữ nghĩa & Gợi ý commit)

Các tác vụ sinh văn bản một lượt không cần vòng agent (như **Phân tích ngữ nghĩa** tài liệu/ảnh/đặt tên cụm/xếp hạng PR và **Gợi ý thông điệp commit Git**) được điều phối qua [`nex/generate.ts`](../apps/desktop/src/main/features/agent/nex/generate.ts):

- Với nhà cung cấp trả phí, nhà cung cấp tuỳ chỉnh và Ollama: gọi `POST /api/experimental/generate/text` (không tạo phiên DB, không gửi danh sách tool, có bước khởi động ấm danh mục model).
- Với model miễn phí `opencode/*` (khi chưa đăng nhập): do cổng miễn phí yêu cầu cấu trúc phiên tiêu chuẩn, NexGraph tạo một phiên tạm với quyền đọc/shell chỉ khai báo cấu trúc, gọi `POST /api/session/:id/generate` đúng một lượt (**không thực thi bất kỳ tool nào**, không lưu lịch sử) rồi xoá phiên tạm ngay bằng `DELETE /api/session/:id`.

## 6. Sửa mã, Checkpoint hoàn tác và tác vụ dài

- **Xem thay đổi & Hoàn tác:** `CheckpointStore` lưu bản sao tệp trước và sau các thao tác ghi của từng tác vụ trong thư mục `checkpoints/` của phiên (giới hạn 32 MiB, bỏ qua tệp bí mật, nhị phân và thư mục phụ thuộc), cho phép xem diff và **Hoàn tác** theo tác vụ mà không cần Git. Nếu người dùng đã chỉnh sửa tiếp tệp đó, hoàn tác giữ nguyên bản hiện tại và báo xung đột.
- **Tác vụ dài & nén ngữ cảnh:** Không có trần lượt/phút/token riêng của tác vụ — giới hạn duy nhất là cửa sổ ngữ cảnh của model. Khi ngữ cảnh chạm ngưỡng, OpenCode tự động tóm tắt (`compaction.auto: true`) rồi tiếp tục lượt; app nhận các sự kiện `session.compaction.started/ended/failed` và báo **Đang tóm tắt ngữ cảnh để tiếp tục…** / **Đã tóm tắt ngữ cảnh.**. Nút **Dừng** gọi `POST /api/session/:id/interrupt`, từ chối các yêu cầu duyệt đang chờ và dừng tiến trình con. Thông báo hệ thống + âm thanh khi hoàn tất/chờ duyệt có thể bật/tắt trong **Cài đặt → Trợ lý AI → Khi trợ lý xong**.
- **Chi phí:** Hiển thị ước tính theo bảng giá model nếu có; model miễn phí hiển thị `0`, còn tài khoản gói cước, Ollama cục bộ hoặc endpoint tuỳ chỉnh không khai báo giá hiển thị **Chi phí: chưa xác định**.

## 6b. Tích hợp trợ lý AI ngoài NexGraph: dò agent đã cài (W4.3)

Hộp thoại **Tích hợp trợ lý AI** dò sẵn các agent phổ biến — Claude Code, Codex CLI, Gemini CLI, Cursor, OpenCode — thay vì bắt người dùng tự chọn. Mỗi dòng hiện **Đã cài · Đã nối NexGraph**, **Đã cài · Chưa nối** hoặc **Không thấy** (lỗi quyền truy cập được coi là **Không rõ**, không ném lỗi lên UI); agent đã cài nhưng chưa nối có nút **Nối NexGraph** gọi đúng luồng `mcp:apply` ở phạm vi dự án, và nút **Dò lại** bỏ qua cache ngắn 30 giây.

- Kiểu dùng chung `RuntimeAgentDef` / `DetectedAgent` nằm ở [`packages/contracts/src/runtime-agents.ts`](../packages/contracts/src/runtime-agents.ts) (tên lệnh CLI, thư mục cấu hình theo OS `~`/`%USERPROFILE%`/`%APPDATA%`, loại tích hợp hỗ trợ); danh mục 5 agent cụ thể ở [`runtime-agents.ts`](../apps/desktop/src/main/features/integrations/runtime-agents.ts).
- **Không chạy binary, không spawn tiến trình:** chỉ duyệt từng thư mục trong `PATH` (trên Windows thử thêm `PATHEXT`), kiểm tệp thường và quyền thực thi. Symlink CLI hợp lệ (như `~/.local/bin/claude`, `~/.local/bin/codex`) được `stat` để biết là tệp thực thi; **thư mục cấu hình là symlink thì không đi theo** và không báo lỗi.
- **Không đọc token/cấu hình bí mật:** việc dò thư mục cấu hình chỉ kiểm tồn tại. `nexgraphConfigured` dùng `isMcpConfigured()` trong [`integrations.ts`](../apps/desktop/src/main/features/integrations/integrations.ts) để chỉ đọc đúng tệp cấu hình MCP mà NexGraph tự ghi (`.mcp.json`, `.cursor/mcp.json`, `opencode.json`, `.gemini/settings.json`…), không đọc `auth.json`, `oauth_creds.json`, `.env` hay `settings.json` của Claude.
- IPC `integrations:detect-agents` (preload: `window.nexgraph.integrations.detectAgents(projectId, { refresh })`) trả `DetectedAgent[]` gồm `id`, `ten`, `installed`, `binaryPath?`, `configDir?`, `nexgraphConfigured`; kết quả cache 30 giây và có timeout để lỗi hệ tệp không treo UI. Kiểm bằng [`detect-agents.test.ts`](../apps/desktop/test/detect-agents.test.ts) (PATH/PATHEXT giả, symlink, quyền, timeout, cache, spy `child_process`, spy `readFileSync`).

## 7. Xử lý lỗi thường gặp và kiểm thử

- **`401/403`:** Kiểm tra lại API key, phiên đăng nhập OAuth hoặc quyền dùng model đã chọn.
- **`429` (`provider.free-limit` hoặc hết hạn mức):** Tầng miễn phí OpenCode có hạn mức theo thời điểm; thử lại sau, chuyển sang model miễn phí khác trong danh sách hoặc chọn nhà cung cấp dự phòng (API key, OAuth, Ollama).
- **Đích nhận thay đổi (`ai_provider_changed`):** Đăng xuất, đổi tài khoản hoặc đổi Base URL làm consent cũ hết hiệu lực. Lần gửi tiếp theo tự ghi nhận đồng ý cho đích mới (sau khi đọc lại cấu hình); nếu đích đổi ngay trong lúc ghi nhận/gửi thì lượt đó dừng lại và câu hỏi được giữ nguyên.
- **Tệp bị chặn hoặc xung đột checkpoint:** Không cho phép ghi `.env`/`.git/hooks`/đường dẫn ngoài dự án; khi có xung đột chỉnh sửa, đối chiếu diff thủ công thay vì ghi đè.

Các tệp kiểm thử tự động chính cho runtime Nex và bảo mật trợ lý AI:

- [`apps/desktop/test/nex-session.test.ts`](../apps/desktop/test/nex-session.test.ts), [`nex-r2e-security-and-bugs.test.ts`](../apps/desktop/test/nex-r2e-security-and-bugs.test.ts) (H-01 `allowCommands` & lọc env shell, H-02 `resolveInside`/`isProtectedRel`, ảnh đính kèm, `ContextRing`, `setActiveToolsByName`)
- [`apps/desktop/test/nex-sidecar.test.ts`](../apps/desktop/test/nex-sidecar.test.ts), [`nex-client.test.ts`](../apps/desktop/test/nex-client.test.ts), [`nex-config.test.ts`](../apps/desktop/test/nex-config.test.ts), [`nex-generate.test.ts`](../apps/desktop/test/nex-generate.test.ts)
- [`apps/desktop/test/nex-accounts.test.ts`](../apps/desktop/test/nex-accounts.test.ts), [`nex-consent-ipc.test.ts`](../apps/desktop/test/nex-consent-ipc.test.ts), [`nex-destination.test.ts`](../apps/desktop/test/nex-destination.test.ts)
- [`apps/desktop/test/agent-session.test.ts`](../apps/desktop/test/agent-session.test.ts), [`agent-session-store.test.ts`](../apps/desktop/test/agent-session-store.test.ts), [`agent-approval.test.ts`](../apps/desktop/test/agent-approval.test.ts) và smoke bản đóng gói [`apps/desktop/src/main/app/smoke-desktop.ts`](../apps/desktop/src/main/app/smoke-desktop.ts)
