# Kiến trúc NexGraph

Tài liệu mô tả kiến trúc hiện hành của NexGraph (Electron + Monaco, Engine Python 6 tầng, runtime AI duy nhất Nex), bổ sung cho [mô hình dữ liệu](data-model.md), [trợ lý AI](ai-workbench.md) và [ranh giới module](module-boundaries.md).

## 1. Thành phần và ranh giới tiến trình

```mermaid
flowchart LR
    Person["Người dùng"]
    ExtAgent["Trợ lý AI bên ngoài (MCP)"]
    Provider["Nhà cung cấp AI (OpenCode Console / API key / OAuth / Ollama)"]
    Repo[("Thư mục mã nguồn và Git")]

    subgraph Electron["Ứng dụng desktop NexGraph (Electron + Monaco)"]
        React["Renderer React<br/>WorkspaceScreen (5 custom hook + useMainTabPrefs + ErrorBoundary)<br/>ViewShell & 16 thẻ góc nhìn phẳng (Tổng quan · Kiến trúc · Sơ đồ · API · C4 · Tech stack · Hạ tầng · Màn hình · Bản đồ · Luồng · CSDL · Graph · Lịch sử · Học dự án · Báo cáo · Nâng cấp)"]
        Preload["Preload & NexGraphApi"]
        Main["Electron Main (platform & features)<br/>EngineSupervisor · project-fs · nxpage:// (offline, nex-*.html) · PDF (printToPDF)<br/>AccountService · AgentService · AdvisorService · ApprovalGate · CheckpointStore"]
        DevTools["Công cụ phát triển (F16)<br/>LSP · Terminal · Git · DAP<br/>Cộng tác LAN · Extension"]
        React -->|"NexGraphApi"| Preload
        Preload <-->|"IPC kiểm soát kênh"| Main
        Main --> DevTools
    end

    subgraph NexSidecar["Sidecar trợ lý AI duy nhất: Nex (OpenCode 2.6.7)"]
        Nex["opencode serve (127.0.0.1, Basic Auth)<br/>chỉ nạp MCP NexGraph (--file-guard strict)<br/>plugins: nexgraph-read-alias · nexgraph-shell-env · nexgraph-subagent-guard"]
    end

    subgraph Python["Bộ phân tích nexgraph-engine (6 tầng một chiều)"]
        API["FastAPI /v1 (127.0.0.1 + Bearer + Host guard)"]
        Pipeline["Pipeline kết hợp<br/>Đường nhóm mặc định (mọi ngôn ngữ + bộ phân giải M5) · Tương thích Graphify<br/>JobManager · RefreshService · PageRebuilder"]
        Analysis["Phân tích: Tổng quan · Kiến trúc & Luật kiến trúc · C4 · API/Routes · Tech stack · Hạ tầng · Màn hình UI<br/>Database ERD & DB↔Code · AI Upgrade Advisor · Luồng · Impact · Changes & Doc drift · Lịch sử Git · Học dự án<br/>Bản đồ · Chẩn đoán & Taint · Báo cáo & Mã thừa/Trùng lặp · PR triage & Diff tour · Ngữ nghĩa · Xuất (17 định dạng & I04/I05)"]
        Storage["SQLite Graph v14 · App v9 · Global v2 · Semantic v2 (PRAGMA trusted_schema = OFF)<br/>GraphStore · DbStore · AppPrefsStore · FTS5 · Publication"]
        MCP["FastMCP (47 công cụ · 48 với --global · 1 ở chế độ compact · 6 tài nguyên)"]
        API --> Pipeline
        API --> Analysis
        MCP --> Analysis
        Pipeline --> Storage
        Analysis --> Storage
    end

    Graph[(".nexgraph/graph.db + trang HTML/graph.json + nex-*.html")]
    Registry[("app.db (v9) · global.db (v2) · semantic/*.db (v2)")]
    HostData[("safeStorage · prefs.json · pages/nex-*.html · JSONL · opencode.db")]

    Person --> React
    Main <-->|"HTTP Bearer & SSE (loopback)"| API
    Main <-->|"Đọc/ghi an toàn (O_NOFOLLOW) · watcher · Git hook"| Repo
    Main <-->|"HTTP Basic + SSE (loopback) · duyệt thao tác"| Nex
    Nex -->|"MCP stdio qua SourcePolicy"| MCP
    Nex -->|"Yêu cầu mô hình sau đồng ý"| Provider
    Main <--> HostData
    ExtAgent <-->|"stdio hoặc Streamable HTTP (X-API-Key)"| MCP
    Pipeline -->|"Đọc mã nguồn"| Repo
    Storage -->|"Công bố nguyên tử"| Graph
    Analysis -->|"Đọc bằng chứng & Git diff"| Repo
    API --> Registry
```

- **Renderer React, `ViewShell` & Monaco:** `WorkspaceScreen.tsx` (463 dòng, `< 500 dòng`) tách trách nhiệm thành 5 custom hook (`useWorkspaceProject`, `useWorkspaceGraph`, `useWorkspaceEditorTabs`, `useWorkspaceDockAndTasks`, `useWorkspaceCommands`), cùng `useMainTabPrefs` (`workspaceTabsStore.tsx`) và các component con trong `screens/workspace/`, bọc [`ErrorBoundary`](../apps/desktop/src/renderer/src/shared/ui/ErrorBoundary.tsx) cho từng vùng giao diện. App đã gỡ bỏ hoàn toàn `PersonaToggle` (`shared/lib/persona.ts`) để dùng chung một bộ góc nhìn phẳng gồm 16 thẻ chính (`overview`, `arch`, `c4`, `pages`, `api`, `stack`, `infra`, `screens`, `map`, `flows`, `database`, `graph`, `report`, `history`, `study`, `upgrades`) — bổ sung các thẻ mới `project-overview`, `api`, `c4`, `stack`, `infra`, `screens`, `history`, `study` — với trình quản lý thẻ kéo sắp xếp, ghim/ẩn qua menu `»` (`createPortal`) lưu bền trong `app.db` (`tuy_chon_the`). Các góc nhìn dùng chung [`ViewShell`](../apps/desktop/src/renderer/src/shared/ui/ViewShell.tsx) (7 thành phần xuất: `ViewShell`, `SummaryStrip`, `ConfidenceBadge`, `ViewActionBar`, `CrossLinkMenu`, `EvidenceDrawer`, `EmptyStateGuide`, cùng `breakablePath`) theo 5 nguyên tắc UX chung (3 lớp Tóm tắt → Chi tiết → Bằng chứng; liên kết chéo; thanh hành động chuẩn; nhãn độ tin cậy `EXTRACTED`/`INFERRED`/`AMBIGUOUS`/`AI`; trạng thái rỗng có hướng dẫn), dùng chung [`SequenceDiagram`](../apps/desktop/src/renderer/src/shared/ui/sequence/SequenceDiagram.tsx) (`shared/ui/sequence/`) giữa Database và API, [`PinnedReportBundle`](../apps/desktop/src/renderer/src/features/report/PinnedReportBundle.tsx) (xuất gói báo cáo HTML/DOCX và PDF qua `printToPDF`), cùng hai hành động Nex trực tiếp trên mỗi góc nhìn (`"Hỏi Nex về view này"` ở chế độ `Ask` và `"Nhờ Nex vẽ thêm"` ghim trang `nex-*.html` qua `nxpage://`). Trình soạn thảo Monaco giải phóng đầy đủ listener `stopDiagnostics` trong `dispose()` để tránh rò rỉ bộ nhớ. [WorkspaceScreen](../apps/desktop/src/renderer/src/app/screens/WorkspaceScreen.tsx) · [ViewShell](../apps/desktop/src/renderer/src/shared/ui/ViewShell.tsx) · [Monaco](../apps/desktop/src/renderer/src/features/editor/monaco.ts)
- **Electron Main & bảo mật nền tảng:** Cửa sổ bật `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, không expose preload chính vào `<webview>` trang đồ thị. Mọi thao tác đường dẫn tệp dùng `resolveInside`/`isProtectedRel` và ghi chống TOCTOU (`O_NOFOLLOW`, đối chiếu inode/hash, giữ LF/CRLF/BOM) trong [`project-fs.ts`](../apps/desktop/src/main/platform/project-fs.ts). Riêng tiến trình Main sở hữu toàn bộ cổng duyệt thao tác (`ApprovalGate`), ngữ cảnh `@approval.preview`, lưu vết và hoàn tác chọn lọc theo hunk (`CheckpointStore`, `hunk-rollback.ts` qua `assertCodeRollbackAllowed`: chặn cứng ở chế độ `ask`/`plan`, chỉ cho phép ở `edit` sau khi duyệt và bảo toàn preview khi có xung đột/lỗi). Các trang đồ thị trong `.nexgraph/` — gồm cả trang `nex-*.html` do `"Nhờ Nex vẽ thêm"` sinh ra sau khi làm sạch Mermaid (`pin-diagram.ts`, dự phòng lưu tại `<dataDir>/pages/<projectId>/`) — phục vụ qua giao thức `nxpage://<projectId>/` với toàn bộ thư viện JS (`vis-network`, `d3`, `mermaid`) đóng gói cục bộ dưới `_libs/`, **không còn host CDN ngoài trong `PAGE_CSP`**, `injectCsp()` bỏ qua chú thích HTML `<!-- <head> -->` và gắn thêm HTTP header `Content-Security-Policy`. Xuất báo cáo PDF (`exportReportPdf`) làm sạch HTML, chặn JS/mạng ngoài và kết xuất qua `BrowserWindow.webContents.printToPDF` trong partition cô lập. Trên bản đóng gói (`app.isPackaged`), cập nhật Windows chỉ tự cài khi thoát nếu bộ cài đã ký số (`autoInstallOnAppQuit = isSigned`), và các cờ ghi đè QA/binary như `NEX_OPENCODE_BIN` bị vô hiệu hoá. [Main](../apps/desktop/src/main/index.ts) · [Preload](../apps/desktop/src/preload/index.ts) · [Trang đồ thị](../apps/desktop/src/main/features/graph-pages/pages.ts) · [Ghim sơ đồ Nex](../apps/desktop/src/main/features/graph-pages/pin-diagram.ts) · [Xuất PDF](../apps/desktop/src/main/features/export/pdf-report.ts) · [Updater](../apps/desktop/src/main/app/update/updater.ts)
- **Sidecar Nex duy nhất (OpenCode 2.6.7):** NexGraph chỉ vận hành một runtime trợ lý AI là **Nex** (đã gỡ Pi và Antigravity CLI). `NexSidecar` khởi chạy binary OpenCode đã ghim SHA-256 ở `127.0.0.1:<random>` với mật khẩu Basic Auth mới mỗi lần chạy, thư mục `HOME`/`XDG_*`/`OPENCODE_CONFIG_DIR` cô lập dưới `<userData>/nex/`, sao lưu một lần `opencode.db` trước khi nâng cấp migration (`backupOpencodeDbOnVersionChange`), và gỡ 14 plugin dư thừa/không có gate (gồm `opencode.tool.cross-session`, `opencode.browser`). Trong phiên chat chính, `question` đi qua `Form.Service`/`FormBridge` (`approval_granting=false`) và `subagent` chỉ mở tác tử con chỉ đọc `nexgraph_reader` với hàng rào cô lập 3 tầng (`nexgraph-subagent-guard.js`, `subagent_depth=1`, `steps=8`, Main từ chối `permission.asked` từ phiên con và lan truyền `stopTree`). `NexClient` giao tiếp HTTP/SSE (không bao giờ log body `/api/credential`, `/api/provider`, `/api/model`). `NexSession` chờ MCP sẵn sàng (`waitForMcpReady()`), thực thi chính sách công cụ (`setActiveToolsByName` qua `PATCH /api/session/:id`), xác minh đường dẫn qua `resolveInside`/`isProtectedRel`, kiểm `gate.checkCommand` cho mọi yêu cầu `shell` (`allowCommands` tắt mặc định) và nhúng plugin `plugins/nexgraph-shell-env.js` (`ctx.shell.hook("create.before")`) lọc sạch biến môi trường bí mật khỏi tiến trình shell con. [NexSidecar](../apps/desktop/src/main/features/agent/nex/sidecar.ts) · [NexClient](../apps/desktop/src/main/features/agent/nex/client.ts) · [NexSession](../apps/desktop/src/main/features/agent/nex/session.ts) · [Shell Env Plugin](../apps/desktop/src/main/features/agent/nex/shell-env-plugin.ts)
- **Engine Python 6 tầng, bộ phân giải M5 & MCP:** Kiểm soát phụ thuộc một chiều tự động bằng `import-linter` (`interfaces → pipeline → analysis → indexing → storage → core`, cộng cổng duy nhất `adapters/graphify/`). Tầng `indexing/` bổ sung bộ phân giải đa ngôn ngữ M5 cho route HTTP (`indexing/routes/lang_{jvm,go,php,swift,ruby,rust}.py`), ORM/lược đồ CSDL (`indexing/db/orm_{jvm,go,php,swift,ruby,rust}.py`), điều hướng UI (`indexing/cross_layer/ui_navigation_resolver.py`) và bộ quét manifest/lockfile (`indexing/sources/manifests.py`). Tầng `analysis/` bổ sung các gói `overview`, `routes` (gồm `observed_diff.py`), `c4`, `stack` (gồm `release_manifest.py`), `infra`, `screens` (gồm `design_tokens.py`), `history`, `study`, `diagnostics`, `taint`, `semantic_search`, `export` (17 định dạng gồm `handout`/`pdf`/`gexf`, cổng chất lượng 4 nhóm I04 `quality_gate.py`, xuất bản ngoại tuyến 7 định dạng I05 `offline_formats.py`), cùng các mô-đun đánh giá/rà soát M4–M5 (`arch/{arch_rules.py,atlas.py}`, `report/{clones.py,bundle_export.py}`, `verify/{taint_delta.py,doc_drift.py}`, `prs/hunk_triage.py`, `query/{ast_rewrite.py,tabular.py,eval_summary.py}` với xem trước tái cấu trúc và đọc bảng/SQLite chỉ đọc qua `PRAGMA trusted_schema = OFF`, và `global_graph/contracts.py`). API HTTP nghe `127.0.0.1` với Host guard và Bearer token ≥ 32 ký tự so bằng `hmac.compare_digest`. Máy chủ MCP cung cấp **47 công cụ** mặc định (**48** khi bật `--global`, **1** công cụ `nexgraph_explore` ở chế độ `compact`; trong đó 46/47 công cụ chỉ đọc — gồm `+inspect_tabular_file`, `+batch_query`, `+search_tools`, `check_arch_rules`, `dead_code`, `get_diagnostics`, `trace_taint` cùng các mở rộng `ast_search(mode='rewrite_preview')`, `verify_changes`, `triage_prs`, `get_pr_impact`, `get_impact`, `get_architecture_delta`, `git_hotspots` — và `remember` ghi vào bảng `ky_uc` của `.nexgraph/graph.db`, không ghi tệp dự án) và **6 tài nguyên** (`nexgraph://…`). Toàn bộ 6 mục mở rộng có điều kiện M5 đã vượt điều kiện kiểm chứng: `+search_tools` (`G041`), `explore_tuned` (`G040`, `TUNING_APPROVED = True`), Atlas 3D & xuất WebM thuần Apache-2.0 (`G045`), `question`/`FormBridge` (`G049`), `subagent` chỉ đọc 3 tầng (`G050`), và `faster-whisper` `small` INT8 ngoại tuyến (`G051`). Với dự án dựng bằng đường mặc định, MCP luôn đi nhánh SQLite thống nhất khớp `SERVER_INSTRUCTIONS`; các công cụ PR (`list_prs`, `get_pr_impact`, `triage_prs`) chạy qua `analysis/prs/` với `cwd = root`, kiểm `repo` khớp remote của dự án và chèn `--`. [FastAPI](../engine/src/nexgraph_engine/interfaces/api/app.py) · [MCP server](../engine/src/nexgraph_engine/interfaces/mcp/server.py) · [Ranh giới module](module-boundaries.md)

## 2. Công cụ phát triển tích hợp (F16)

Sáu phân hệ phát triển chạy trong tiến trình chính Electron, dùng chung dịch vụ tệp và cơ chế dọn tiến trình con; renderer mở thẻ và giao tiếp qua IPC.

| Nhóm | Mô-đun chính | Cơ chế chạy và giới hạn bảo mật |
|---|---|---|
| LSP | [quản lý LSP](../apps/desktop/src/main/features/lsp/manager.ts), [kết nối](../apps/desktop/src/main/features/lsp/connection.ts) | `typescript-language-server` và `pyright` chạy qua stdio, đóng gói trong `asarUnpack`; cung cấp `definition`, `references`, `callHierarchy`, `hover`, `completion`. |
| Terminal | [quản lý terminal](../apps/desktop/src/main/features/terminal/manager.ts) | `node-pty` với shell mặc định hệ điều hành; mỗi dự án một phiên, đóng thẻ thì dừng tiến trình con. Không phải OS sandbox. |
| Git | [kho Git](../apps/desktop/src/main/features/git/repo.ts), [lịch sử](../apps/desktop/src/main/features/git/history.ts), [hunk](../apps/desktop/src/main/features/git/hunks.ts), [thao tác](../apps/desktop/src/main/features/git/operations.ts), [worktree](../apps/desktop/src/main/features/git/worktree.ts), [permalink](../apps/desktop/src/main/features/git/permalink.ts) | Gọi `git` CLI cục bộ; thao tác ghi yêu cầu xác nhận từ người dùng. |
| Gỡ lỗi | [quản lý gỡ lỗi](../apps/desktop/src/main/features/debug/manager.ts), [DAP client](../apps/desktop/src/main/features/debug/dap-client.ts), [adapter](../apps/desktop/src/main/features/debug/adapters.ts), [cấu hình chạy](../apps/desktop/src/main/features/debug/launch-config.ts) | DAP trên stdio; `js-debug` và `debugpy` tải lần đầu theo SHA-256 cố định. |
| Cộng tác LAN | [hub](../apps/desktop/src/main/features/collab/hub.ts) | Tắt mặc định; chỉ nghe địa chỉ IPv4 LAN, xác thực mã mời 22 ký tự qua header `Authorization: Bearer` / `X-NexGraph-Token` hoặc tin nhắn đầu `{ type: 'auth', token }` (từ chối `?token=` trên URL), khoá IP sau 5 lần sai và đóng phiên sau 20 lần sai. Chỉ dùng trong mạng LAN tin cậy vì dùng `ws://`. |
| Extension | [registry](../apps/desktop/src/main/features/extensions/registry.ts) | Chỉ khai báo JSON theme và lệnh; không nạp mã Node tuỳ ý, không có marketplace. |

Mọi nhóm công cụ trong bảng trên dùng chung `platform/project-fs.ts` và cơ chế dọn tiến trình con khi đóng dự án/ứng dụng.

## 3. Pipeline kết hợp: lập chỉ mục, cập nhật tăng dần và vùng ảnh hưởng

```mermaid
sequenceDiagram
    actor User as Người dùng
    participant UI as Renderer React
    participant Main as Electron Main
    participant API as FastAPI /v1 & SSE
    participant Pipe as JobManager & RefreshService
    participant Engine as Đường nhóm (mặc định) / Graphify (tương thích)
    participant DB as SQLite graph.db & .nexgraph/

    User->>UI: Chọn thư mục và tùy chọn lập chỉ mục
    UI->>Main: Mở dự án & yêu cầu lập chỉ mục (graphifyCompat?)
    Main->>API: POST /v1/projects & POST /v1/projects/{id}/index
    API->>Pipe: Xếp job dưới khoá ghi dự án, trả HTTP 202
    Pipe->>Engine: Mặc định đường nhóm ghi trực tiếp SQLite; Graphify chỉ khi bật Tương thích hoặc ép chế độ
    alt Mặc định (auto): mọi ngôn ngữ dùng đường nhóm ghi trực tiếp SQLite
        Engine->>DB: Pha 1 (cấu trúc + line_end AST) & Pha 2 (resolver, builtin, TESTED_BY, cụm, luồng) trên staging
        Engine->>DB: Công bố SQLite nguyên tử; bộ trang dựng staging, chuyển theo thế hệ + pages.json khi đủ 4 tệp
    else Bật Tương thích Graphify (graphify_compat) hoặc NEXGRAPH_PIPELINE=graphify
        Engine->>DB: Pipeline Graphify 0.9.120 qua adapters/graphify/ → nạp graph.db nguyên tử (lưu exclude); bộ trang công bố theo thế hệ + pages.json khi staging đủ 4 tệp
    end
    API-->>Main: SSE job_progress & graph_updated
    Main-->>UI: Mở không gian làm việc (Sơ đồ, Kiến trúc, Luồng, Cơ sở dữ liệu, Nâng cấp, Tìm kiếm)
    User->>UI: Lưu chỉnh sửa trong Monaco (hoặc sửa trên đĩa)
    Main->>API: POST /v1/projects/{id}/refresh
    API->>Pipe: Đối chiếu mã băm tệp thật (loại ZERO_SHA) và phân giải gia tăng
    Pipe->>DB: Cập nhật SQLite (< 1 s ở tầng L) và hẹn PageRebuilder (debounce 1,5 s) dựng lại trang nền
    UI->>Main: Mở Vùng ảnh hưởng
    Main->>API: GET /v1/projects/{id}/changes
    API->>DB: So Git HEAD hoặc moc_tep → ánh xạ nút → lan ngược phụ thuộc & test liên quan
    API-->>Main: JSON changed_files, changed_nodes, impacted, tests, test_gaps
    Main-->>UI: Hiển thị Vùng ảnh hưởng
```

- **Định tuyến pipeline kết hợp:** Ở chế độ `auto` mặc định, **mọi ngôn ngữ chạy đường lập chỉ mục của nhóm ghi trực tiếp SQLite v11** (`prefers_legacy_for_auto` luôn trả `True` tại [`pipeline_state.py`](../engine/src/nexgraph_engine/indexing/index/pipeline_state.py)); SQLite là nguồn sự thật duy nhất, không sinh tiến trình con `graph.json`. Pipeline Graphify đóng băng `0.9.120` chỉ chạy khi người dùng bật **"Tương thích Graphify"** (`graphify_compat: true`), khi có mốc `graphify-compat`, hoặc khi `NEXGRAPH_PIPELINE=graphify` — và vẫn giữ hệ ID Graphify riêng. Biến môi trường `NEXGRAPH_PIPELINE` ép được cả hai chiều khi kiểm thử; refresh từ chối trộn hai hệ ID khi đường đã dựng khác đường kỳ vọng (`pipeline_mismatch`). [Chọn chế độ](../engine/src/nexgraph_engine/pipeline/mode.py) · [Điều phối job](../engine/src/nexgraph_engine/pipeline/job_manager.py)
- **Không trộn định dạng ID nút giữa hai đường:** Đường nhóm dùng định dạng `<path>::<sym>#<kind>`, còn đường Graphify dùng `<gid>#<kind>`. Nếu mở dự án đã lập chỉ mục bằng đường khác, engine trả `stale = true` kèm `pipeline_mismatch = true` để đề nghị dựng lại, và `POST /refresh` trả `status: "skipped", reason: "pipeline_mismatch"`.
- **Dựng trang Sơ đồ từ SQLite và bảo toàn ngưỡng cập nhật `< 2 s`:** Cuối mỗi job đường nhóm, `write_pipeline_pages` gọi cầu nối `build_nx` một lần từ SQLite để ghi nguyên tử đủ 4 tệp trong `.nexgraph/` (`graph.json`, `graph.html`, `<project>-callflow.html`, `GRAPH_TREE.html`). Bộ trang mới được dựng trọn trong staging và công bố theo thế hệ qua `pages.json` nguyên tử trên cả đường nhóm lẫn đường Graphify; lỗi dựng/công bố giữ nguyên bộ hoàn chỉnh gần nhất kèm mốc `.pages.stale` (desktop cảnh báo), còn SQLite vẫn phục vụ dữ liệu mới. Bản sao `graph.json` cấp ngoài khi chưa cập nhật được giữ mốc `.graph.json.stale`: MCP dựng view tương đương từ SQLite (hoặc báo lỗi rõ ràng nếu không xác thực được SQLite), không trả kết quả âm giả từ JSON cũ. Sau `POST /refresh`, `PageRebuilder` dựng lại các trang ở nền với debounce `1,5 s` nên trên bộ cài đóng gói macOS `v0.2.0-alpha.8` thao tác cập nhật 1 tệp tầng L đạt **`792,5 ms`** (`< 2 s`) và RAM đỉnh toàn cây lúc lập chỉ mục đạt **`1.251,0 MiB`** (`1,22 GiB < 2 GiB`); trên Windows 11 (đơn luồng `IS_WINDOWS -> workers=1` ở `legacy_indexer.py:126-127`), RAM đỉnh tầng L chỉ **`462,0 MiB`**. Trang callflow HTML xuất ra được hậu xử lý đặt Mermaid `securityLevel: 'strict'`, `htmlLabels: false` và chèn CSP meta chống XSS lưu trữ. [Xuất trang](../engine/src/nexgraph_engine/analysis/export/run.py) · [Dựng trang nền](../engine/src/nexgraph_engine/pipeline/pages.py)
- **Độ chính xác và độ mới đã khắc phục:** `generic.py` tính `line_end` thực từ AST (giúp `GET /changes` nhận đúng hàm lá) và khôi phục lời gọi trần tới hàm trùng tên builtin đa ngôn ngữ (như `hash`) khi hàm đó được khai báo hoặc import trong dự án mà không sửa mã vendor; `real_file_records` lọc bỏ bản ghi ảo `ZERO_SHA` để loại bỏ cảnh báo "Graph cũ" giả trên dự án JS/TS có import gói ngoài; `exclude` được lưu đủ ở cả hai đường; `incremental.py` bảo toàn cạnh chiều vào trên đường Graphify. [Generic indexer](../engine/src/nexgraph_engine/indexing/index/generic.py) · [Source state](../engine/src/nexgraph_engine/indexing/index/source_state.py) · [Refresh](../engine/src/nexgraph_engine/pipeline/refresh_service.py) · [Impact](../engine/src/nexgraph_engine/analysis/impact/analyze.py)

### 3.1. Tìm kiếm ngữ nghĩa cục bộ — opt-in theo dự án (H2)

- **Tắt mặc định, không đổi hành vi cũ:** chưa bật thì không tạo kho vector, mọi lời gọi `mode=keyword` (mặc định của API/MCP/UI) đi đúng đường FTS5 + RRF như trước; `mode=semantic|hybrid` trả `400 semantic_disabled` rõ ràng. Bật/tắt theo từng dự án qua `GET/PUT /v1/projects/{id}/semantic-search`, lưu trong kho vector riêng.
- **Model và kho vector:** `analysis/semantic_search/` (tầng Phân tích) dùng `onnxruntime` CPU + `tokenizers` với model đa ngôn ngữ **multilingual-e5-small ONNX INT8** (MIT, 384 chiều, ~129 MiB) tải theo yêu cầu khi người dùng bấm (kiểm SHA-256 từng tệp, host tin cậy, ghi nguyên tử) vào `<engine-data>/models/embeddings/`; **không đóng gói sẵn trong bộ cài**. Vector float32 đã chuẩn hoá nằm ở SQLite riêng `<engine-data>/semantic/<projectId>.db` (mọi kết nối bật `trusted_schema=OFF`, `foreign_keys=ON`), không đổi schema `graph.db` (vẫn v11).
- **Văn bản nhúng & cập nhật tăng dần:** tên đầy đủ + chữ ký + docstring + ngữ cảnh đầu tệp + thân hàm ngắn, chỉ đọc qua `SourcePolicy` (không nhúng tệp nhạy cảm/tests/nút cấu trúc). Sau index/refresh, chỉ nút đổi hash mới được nhúng lại; vector của nút mất hoặc không còn hợp lệ bị xoá; tắt tính năng thì ẩn vector (giữ lại để bật lại nhanh) và chuyển kết quả về `keyword`.
- **Vòng đời encoder ONNX:** `OnnxEncoder` giữ session/tokenizer trong cache tiến trình; sau **60 s rảnh** (đổi bằng `NEXGRAPH_SEMANTIC_ENCODER_IDLE_SECONDS`) timer tự đóng session, xoá khỏi cache và gọi `malloc_zone_pressure_relief`/`malloc_trim`; `SemanticSearchService.shutdown()` cũng xoá cache. Timer huỷ khi đang encode nên không cắt ngang truy vấn/nhúng; session được nạp lại khi có truy vấn kế tiếp.
- **Hợp nhất RRF:** `build_context()` và `explore()` thêm danh sách `"vector"` vào `rrf()` với trọng số cấu hình (`trong_so`, mặc định `1.0`); `mode=semantic` chỉ dùng vector, `mode=hybrid` trộn FTS5 (any-term) + vector. API `GET /search`, `POST /context`, `POST /explore`; MCP `search`, `find`, `get_context`, `nexgraph_explore` nhận tham số `mode` mặc định `keyword`. UI `SearchPanel` có bộ chọn Từ khoá / Ngữ nghĩa / Kết hợp (khoá kèm gợi ý khi chưa bật); Cài đặt dự án có công tắc, tải model, tiến độ nhúng và số nút.

## 4. Tài khoản AI, đồng ý gửi dữ liệu và duyệt thao tác (Nex)

```mermaid
sequenceDiagram
    actor User as Người dùng
    participant UI as Renderer (Cài đặt & Panel AI)
    participant Main as Electron Main (AccountService · AgentService · ApprovalGate)
    participant Nex as Sidecar Nex (OpenCode 2.6.7)
    participant MCP as MCP Server (SourcePolicy · --file-guard strict)
    participant Model as Nhà cung cấp AI

    User->>UI: Chọn model miễn phí OpenCode hoặc cấu hình API key / OAuth / Ollama
    UI->>Main: IPC cấu hình tài khoản (API key lưu safeStorage)
    Main-->>UI: Trạng thái kết nối & danh mục model động
    User->>UI: Gửi câu hỏi hoặc yêu cầu sửa (có thể kèm ảnh)
    UI->>Main: IPC agent:prompt (projectId, mode, context, images)
    Main->>Main: Kiểm tra NexConsentStore theo (project, provider, baseUrl, accountId, freeTier)
    alt Chưa có đồng ý
        Main->>Main: Tự ghi đồng ý cho đích vừa đọc & đọc lại cấu hình
        opt Đích đổi trong lúc ghi nhận
            Main-->>UI: Dừng lượt, giữ nguyên câu hỏi (ai_provider_changed)
        end
    end
    opt Đã đồng ý
        Main->>Nex: waitForMcpReady() → mở/tiếp tục phiên (ocId) & POST /api/session/:id/prompt
        Nex->>Model: Gửi ngữ cảnh (kèm files ảnh nếu có)
        opt Mô hình gọi công cụ đọc đồ thị / tệp
            Model-->>Nex: Gọi nexgraph_* hoặc bí danh read
            Nex->>MCP: Tra đồ thị / đọc tệp đã lọc bí mật
            MCP-->>Nex: Kết quả kèm vị trí tệp:dòng
            Nex->>Model: Trả kết quả công cụ
        end
        opt Chế độ Sửa đề xuất edit / write
            Nex->>Main: SSE permission.asked (edit/write)
            Main->>Main: resolveInside & isProtectedRel (chặn .env, .git/hooks, dangling symlink) & chụp bản trước
            Main-->>UI: Thẻ duyệt + diff trước/sau
            User->>UI: Duyệt thay đổi hoặc Từ chối
            UI->>Main: IPC trả quyết định duyệt
            Main->>Main: Kiểm lại SHA-256/mtime (chống TOCTOU) & kiểm bản nháp Monaco
            Main-->>Nex: POST /permission/:req/reply (once | reject)
            Nex->>Nex: Nếu duyệt: thực thi thao tác ghi tệp trên đĩa
            Nex-->>Main: SSE session.execution.succeeded
            Main->>Main: finalizeApprovedEdits(): khôi phục CRLF/BOM, lưu Checkpoint & gọi /refresh
        end
        opt Yêu cầu shell (chỉ khi bật allowCommands) hoặc webfetch / websearch
            Nex->>Main: SSE permission.asked (shell / web)
            Main->>Main: gate.checkCommand (từ chối ngay nếu allowCommands = false)
            Main-->>UI: Thẻ duyệt nguyên văn lệnh / URL
            User->>UI: Cho phép hoặc Từ chối
            UI->>Main: IPC trả quyết định
            Main-->>Nex: Phản hồi quyền (shell chạy qua plugin nexgraph-shell-env.js đã lọc sạch env)
        end
        Nex-->>Main: SSE session.step.ended (tokens ContextRing) & phản hồi
        Main->>Main: verifyCitations() & ghi JSONL + ocId (SessionStore)
        Main-->>UI: Hiển thị phản hồi, trích dẫn đã xác minh & ContextRing
    end
```

[AgentService](../apps/desktop/src/main/features/agent/session.ts) · [NexSession](../apps/desktop/src/main/features/agent/nex/session.ts) · [ApprovalGate](../apps/desktop/src/main/features/agent/approval.ts) · [Consent](../apps/desktop/src/main/features/agent/nex/destination.ts) · [Gọi không tool](../apps/desktop/src/main/features/agent/nex/generate.ts) · [Kiểm trích dẫn](../apps/desktop/src/main/features/agent/citations.ts)

## 5. Kiểm chứng và ranh giới tự động

- Push lên `main` chạy kiểm tra nhanh (`lint`, `module-rules`, `engine` × 2, `desktop` × 2, `audit`); push tag `v*` hoặc chạy tay `workflow_dispatch` chạy đủ `e2e` (macOS + Windows) và `package` (đóng gói + smoke bộ cài thật). [Workflow CI](../.github/workflows/ci.yml) · [Kiểm thử](testing.md) · [Kiểm thử công bố](../engine/tests/pipeline/test_published_index.py)

## 6. Mô hình đe dọa (Threat Model)

Ứng dụng chạy cục bộ với quyền của người dùng hệ thống; mô hình này liệt kê các bề mặt bị tin cậy một phần (nội dung kho mã, mô hình AI, trang xuất trong dự án) và kiểm soát đã triển khai cho từng bề mặt.

| Bề mặt | Đe dọa điển hình | Kiểm soát đã triển khai |
|---|---|---|
| Kho mã mở trong app (gồm repo của bên thứ ba) | Tệp bí mật (`.env`, `.git/hooks`, khoá) bị lập chỉ mục hoặc gửi vào prompt; đường dẫn symlink/hardlink thoát khỏi gốc dự án khi đọc/ghi; clone URL độc hại (SSRF vào mạng nội bộ) | `SourcePolicy` lọc tệp nhạy cảm khỏi lập chỉ mục, suy luận ngữ nghĩa và đầu ra cho mô hình; mọi đường đọc/ghi qua `resolveInside`/`isProtectedRel` kèm kiểm tra tại điểm thao tác (chống TOCTOU); clone chỉ nhận URL GitHub/GitLab công khai; trang `nxpage://` phục vụ theo thư mục thật đã `realpath` neo trong gốc, ngoài gốc thì không đọc |
| Nội dung repo đưa vào LLM (prompt injection) | Chú thích/tài liệu trong mã ra lệnh cho mô hình bỏ qua ràng buộc, bịa trích dẫn hoặc tự khẳng định đã kiểm chứng | Nội dung không tin cậy được bọc vùng riêng trước khi vào prompt; trích dẫn của mô hình phải đối chiếu SQLite (citations không khớp bị đánh dấu chưa kiểm chứng, gạch bỏ, không tô đồ thị); chế độ Hỏi/Kế hoạch chỉ đọc và chặn ghi bộ nhớ; chế độ Sửa luôn qua cổng duyệt thao tác |
| Gửi mã nguồn ra ngoài khi phân tích ngữ nghĩa | Thân hàm và hằng chuỗi bí mật bị gửi lên API cloud; endpoint giả danh loopback để lách máy nội bộ | Ngữ nghĩa mã nguồn tắt mặc định theo dự án và cần đồng ý riêng; chế độ `cloud_skeleton` chỉ gửi khung khai báo (đã cắt thân hàm và chuỗi bí mật), chế độ `local_full` cứng chối mọi endpoint không phải loopback (`127.0.0.1`/`localhost`/`::1`) |
| Tìm kiếm ngữ nghĩa cục bộ (H2) | Model giả/hỏng tải về; mã nguồn rời máy khi tìm kiếm; bật ngầm khi chưa đồng ý | Tắt mặc định theo dự án, chỉ bật khi người dùng chọn; model chỉ tải qua HTTPS từ host tin cậy, kiểm SHA-256 từng tệp (sai thì xoá), suy luận ONNX CPU 100% cục bộ và không gọi mạng sau khi tải; văn bản nhúng lọc qua `SourcePolicy`; kho vector SQLite riêng bật `trusted_schema = OFF` |
| Bí mật và khoá API | Key bị lộ qua renderer, engine, tiến trình con hoặc nhật ký | Key mã hoá bằng kho khoá hệ điều hành, không bao giờ ở dạng rõ trên đĩa và không về renderer; đường gọi trực tiếp chỉ trao key trong tiến trình main; shell do người dùng bật tường minh mới chạy và lọc biến môi trường bí mật; không telemetry |
| Sidecar engine và IPC | Trang/tiến trình khác gọi engine cục bộ không xác thực; renderer giả mạo tham số IPC | Engine phục vụ loopback kèm token xác thực; đầu ra cho mô hình đi qua lớp masking nguồn được bảo vệ riêng; preload dùng `contextBridge` (tin cậy cách ly, sandbox), handler chính kiểm tham số trước khi chuyển xuống engine |
| Trang xuất nhúng (`<webview>` `nxpage://`) | Trang trong `.nexgraph/` gọi mạng ngoài/CDN, điều hướng sang dự án khác, đánh cắp cầu nối chọn nút | Partition riêng không lưu đĩa, CSP chặt, mọi request ngoài scheme bị chặn, tài nguyên phục vụ cục bộ; chỉ khung chính đã đăng ký của đúng dự án mới nhận cầu nối, tin trễ từ trang cũ bị loại khi chủ đã đổi |
| Nhập runtime trace tùy chọn (W4.4) | Tệp trace quá lớn hoặc JSON lồng sâu; đường dẫn trong trace thoát gốc dự án/symlink; trường token, mật khẩu bị ghi lại; vô tình nạp khi chưa đồng ý | Chỉ `import_runtime_trace(..., opt_in=True)` tường minh mới nạp — không có caller tự động trong index/refresh, CLI, API hay UI; trần 32 MiB và độ sâu JSON 64; `_resolve_trace_path`/`_norm_rel` chặn `..`, đường dẫn tuyệt đối ngoài root và symlink; trường có tên dạng bí mật (token, secret, password, apiKey, cookie, credential…) bị bỏ trước khi xử lý; kiểm bằng `engine/tests/indexing/test_runtime_trace_security.py` |
| CSDL SQLite của dự án | Schema độc hại trong tệp graph leo thang qua thực thi SQL của ứng dụng xem | Mọi kết nối đều bật `PRAGMA trusted_schema = OFF`; engine đọc bản đã công bố qua đường riêng, ghi qua khoá ghi của dự án |
| Cập nhật phần mềm | Bộ cài/bản cập nhật chưa ký bị thay thế (đặc biệt trên Windows) | Tự cài đặt trên Windows chỉ mở khi bản hiện tại đã ký xác thực (fail-closed); chưa ký thì chỉ mở trang phát hành để người dùng tự quyết; kiểm tra dung lượng trống trước khi tải |

Chênh lệch còn lại (ngoài phạm vi kiểm soát trên): người dùng tự mở terminal/sửa tệp bằng quyền hệ thống của mình là hành động chủ ý; khi bật chế độ cloud tự nguyện, khung mã (chữ ký/docstring) vẫn rời máy theo đúng lựa chọn hiển thị trước lúc gửi; tiến trình trợ lý Nex (OpenCode đóng gói) được tin cậy ở mức tiến trình con cục bộ và bị chặn bởi cổng duyệt thao tác + ranh giới thư mục của app.
