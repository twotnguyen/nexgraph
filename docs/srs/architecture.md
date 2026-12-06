# Kiến trúc NexGraph

Tài liệu mô tả mã tại mốc `d26ea62` (origin/main, 03/12/2026; bản thử nghiệm mới nhất **0.2.0-alpha.5**) và bổ sung cho [SRS](SRS.md), [mô hình dữ liệu](data-model.md) và [ranh giới module](../module-boundaries.md). Các thiết kế ở Sprint 2 phản ánh thời điểm lập kế hoạch. Sơ đồ dưới đây lấy điểm vào, hợp đồng và chỗ lưu dữ liệu từ mã hiện hành. [Bản phát hành Electron độc lập và Monaco](../release/README.md) là bản bàn giao chính; Code-OSS là bản xem trước tích hợp (`labs/`).

## Thành phần và ranh giới tiến trình

```mermaid
flowchart LR
    Person["Người dùng"]
    ExtAgent["Agent ngoài dùng MCP"]
    Provider["Nhà cung cấp mô hình đã chọn"]
    Repo[("Thư mục nguồn và Git")]

    subgraph Electron["Electron và Monaco · Bản bàn giao chính"]
        React["Renderer React<br/>Không gian dự án, đồ thị và sidebar"]
        Monaco["Monaco tích hợp"]
        Preload["Preload và NexGraphApi"]
        Main["Electron main<br/>Đăng ký IPC và quản lý tiến trình"]
        DevTools["Công cụ phát triển (F16)<br/>LSP · terminal · Git · DAP<br/>cộng tác LAN · extension"]
        React --> Monaco
        React -->|"NexGraphApi"| Preload
        Preload <-->|"IPC giới hạn kênh"| Main
        Main --> DevTools
    end

    subgraph Hosted["Code-OSS · Bản xem trước tích hợp"]
        Webview["Webview dùng lại giao diện React"]
        Editor["Editor của Code-OSS"]
        Bridge["Extension host<br/>Bộ chuyển tiếp tương thích IPC"]
        Webview <-->|"postMessage theo kênh"| Bridge
        Bridge -->|"Mở tệp và chọn dòng"| Editor
    end

    subgraph Shared["Mô-đun TypeScript dùng lại ở hai nền"]
        Services["EngineSupervisor, EngineApi,<br/>watcher, thao tác tệp và tích hợp"]
        Account["AccountService"]
        Agent["AgentService · Nex (mặc định)<br/>Pi (dự phòng) · Cổng duyệt"]
        Services --> Account
        Services --> Agent
        Agent --> Account
    end

    subgraph NexSidecar["Sidecar trợ lý Nex (OpenCode 2.4.1)"]
        Nex["Tiến trình Nex<br/>chỉ nạp MCP NexGraph<br/>--file-guard strict"]
    end

    subgraph Python["Các điểm vào nexgraph-engine (6 tầng, ADR 0026)"]
        API["FastAPI serve /v1"]
        Index["Điều phối pipeline Graphify 0.9.120<br/>(đóng băng) và legacy_indexer"]
        Query["Truy vấn đồ thị, flow,<br/>kiến trúc, impact và export"]
        MCP["FastMCP (28 công cụ, 6 tài nguyên)"]
        API --> Index
        API --> Query
        MCP --> Query
    end

    Graph[("graph.json + graph.db theo dự án")]
    Registry[("app.db danh bạ dự án")]
    HostData[("Cấu hình, bí mật và credential của host")]

    Person --> React
    Person --> Webview
    Main --> Services
    Bridge --> Services
    Services <-->|"HTTP Bearer và SSE trên loopback"| API
    Services <-->|"Đọc, lưu, theo dõi và Git hook"| Repo
    Agent <-->|"HTTP loopback + duyệt thao tác"| Nex
    Nex -->|"MCP stdio qua SourcePolicy"| MCP
    Nex -->|"Yêu cầu mô hình sau đồng ý"| Provider
    Agent -->|"Dự phòng (Pi) gọi đồ thị / mô hình"| API
    Account <--> HostData
    ExtAgent <-->|"stdio hoặc Streamable HTTP loopback"| MCP
    Index -->|"Đọc mã và cập nhật chỉ mục"| Graph
    Index --> Repo
    Query -->|"Truy vấn"| Graph
    Query -->|"Đọc bằng chứng và Git diff"| Repo
    API --> Registry
```

- **Electron** dựng renderer React và Monaco. Cửa sổ bật `contextIsolation`, tắt `nodeIntegration` và bật sandbox của renderer. `preload` công bố `NexGraphApi`. Main được tổ chức theo tính năng (`main/features/<x>`), quản lý tiến trình engine, sidecar Nex, token, thao tác tệp, watcher, thiết lập MCP và agent; tiến trình con chạy dưới allowlist biến môi trường (`platform/process-env.ts`). Mở/lưu tệp dùng gốc tra theo `projectId` và các kiểm tra đường dẫn của dịch vụ tệp. [Main](../../apps/desktop/src/main/index.ts) · [Preload](../../apps/desktop/src/preload/index.ts) · [IPC](../../apps/desktop/src/main/ipc.ts) · [Dịch vụ tệp](../../apps/desktop/src/main/platform/project-fs.ts) · [Luật module](../module-boundaries.md)
- **Code-OSS** dùng extension host với lớp tương thích `electron`, dùng lại mô-đun main và renderer. Webview gọi các kênh đã đăng ký qua `postMessage`. Editor của nền mở mã và chọn dòng. Code-OSS, extension và Python engine có quy trình đóng gói riêng ở `labs/shell`. [Extension](../../labs/extension/src/extension.ts) · [Lớp tương thích](../../labs/extension/src/electron-host.ts) · [Quy trình build shell](../../labs/shell/README.md)
- **HTTP nội bộ** chạy tại `127.0.0.1`. Engine báo cổng đang nghe và phục vụ `/v1` với Host hợp lệ và Bearer token. SSE truyền tiến độ và thông báo đồ thị thay đổi. Renderer cũng đọc `/v1/jobs/{id}` qua host để tiếp tục theo dõi nếu mất sự kiện. CLI `refresh` là điểm vào cập nhật độc lập mà Git hook có thể gọi. [CLI engine](../../engine/src/nexgraph_engine/interfaces/cli.py) · [FastAPI](../../engine/src/nexgraph_engine/interfaces/api/app.py) · [SSE](../../engine/src/nexgraph_engine/interfaces/api/routes_events.py) · [Git hook](../../apps/desktop/src/main/features/integrations/git-hook.ts)
- **Sidecar Nex và MCP:** NexGraph chạy tiến trình phụ thứ hai **Nex** (OpenCode 2.4.1, đóng gói kèm bộ cài) chỉ nạp MCP server của NexGraph (28 công cụ, 29 khi bật `--global`, và 6 tài nguyên). Nex đọc/tìm tệp dự án qua `read_file`/`grep`/`glob` của engine để mọi dữ liệu gửi lên mô hình đều đi qua `SourcePolicy` và che bí mật, kèm `--file-guard strict` yêu cầu tra đồ thị trước khi đọc tệp thô. Runtime **Pi** được giữ làm dự phòng. Agent ngoài kết nối cùng MCP server qua stdio hoặc Streamable HTTP tại `127.0.0.1` (`X-API-Key`). [Nex sidecar](../../apps/desktop/src/main/features/agent/nex/sidecar.ts) · [Nex session](../../apps/desktop/src/main/features/agent/nex/session.ts) · [MCP server](../../engine/src/nexgraph_engine/interfaces/mcp/server.py) · [MCP HTTP phía host](../../apps/desktop/src/main/features/integrations/mcp-http.ts) · [Registry](../../engine/src/nexgraph_engine/storage/store/projects.py)

## Công cụ phát triển tích hợp (F16, ADR 0020)

Sáu nhóm dưới đây chạy trong tiến trình chính của Electron, cùng tiến trình với dịch vụ tệp và watcher; renderer chỉ mở thẻ và gửi lệnh qua IPC. Mỗi nhóm có lớp quản lý riêng và test riêng.

| Nhóm | Lớp quản lý | Cách chạy |
|---|---|---|
| LSP | [quản lý LSP](../../apps/desktop/src/main/features/lsp/manager.ts), [kết nối](../../apps/desktop/src/main/features/lsp/connection.ts) | `typescript-language-server` và `pyright` là tiến trình con (stdio), đóng gói trong `asarUnpack`; khai báo `callHierarchy`, `definition`, `references`, `hover`, `completion` |
| Terminal | [quản lý terminal](../../apps/desktop/src/main/features/terminal/manager.ts) | `node-pty` với shell mặc định của máy; mỗi dự án một phiên, đóng thẻ thì kill tiến trình con |
| Git | [kho Git](../../apps/desktop/src/main/features/git/repo.ts), [lịch sử](../../apps/desktop/src/main/features/git/history.ts), [hunk](../../apps/desktop/src/main/features/git/hunks.ts), [thao tác](../../apps/desktop/src/main/features/git/operations.ts), [worktree](../../apps/desktop/src/main/features/git/worktree.ts), [permalink](../../apps/desktop/src/main/features/git/permalink.ts) | Gọi `git` CLI của máy; thao tác ghi chỉ chạy khi người dùng xác nhận |
| Gỡ lỗi | [quản lý gỡ lỗi](../../apps/desktop/src/main/features/debug/manager.ts), [DAP client](../../apps/desktop/src/main/features/debug/dap-client.ts), [adapter](../../apps/desktop/src/main/features/debug/adapters.ts), [cấu hình chạy](../../apps/desktop/src/main/features/debug/launch-config.ts) | DAP trên stdio; js-debug và debugpy tải về lần đầu |
| Cộng tác LAN | [hub](../../apps/desktop/src/main/features/collab/hub.ts) | WebSocket trong LAN, mã tham gia, không qua máy chủ ngoài |
| Extension | [registry](../../apps/desktop/src/main/features/extensions/registry.ts) | Khai báo theme và lệnh (`insertText`/`runCommands`); không nạp mã Node tuỳ ý |

Trạng thái dùng chung của nhóm này nằm trong bộ nhớ tiến trình chính (không vào CSDL), trừ lịch sử phiên chat của agent. Các giới hạn (không marketplace, LSP chỉ TS/JS + Python, terminal không phải sandbox, cộng tác LAN cần mạng tin cậy) ghi ở [UC18](use-cases/UC18.md).

## Mở dự án, lập chỉ mục và xem vùng ảnh hưởng

```mermaid
sequenceDiagram
    actor User as Người dùng
    participant UI as Renderer hoặc webview
    participant Host as IPC và dịch vụ host
    participant API as HTTP API và SSE
    participant Job as Indexer hoặc RefreshService
    participant Disk as Thư mục dự án
    participant Stage as SQLite dựng chỉ mục
    participant DB as SQLite ứng dụng và đồ thị

    User->>UI: Chọn thư mục và tùy chọn lập chỉ mục
    UI->>Host: Mở dự án và yêu cầu lập chỉ mục
    Host->>API: POST /v1/projects
    API->>DB: Mở danh bạ và lưu dự án
    Host->>API: POST /v1/projects/{id}/index
    API->>Job: Tạo job theo dự án
    API-->>Host: HTTP 202 và job ID
    Job->>Disk: Khám phá rồi phân tích từng tệp
    Job->>Stage: Ghi cấu trúc, ký hiệu và tham chiếu chờ
    API-->>Host: SSE tiến độ cấu trúc và phân giải
    Host->>API: GET /v1/jobs/{id} lấy tiến độ hiện tại
    Host-->>UI: Sự kiện tiến độ
    Job->>Stage: Phân giải quan hệ, dựng flow, cụm và mốc tệp
    alt Hoàn tất và công bố
        Job->>DB: Commit toàn bộ chỉ mục mới bằng SQLite backup
        API-->>Host: SSE hoàn tất và đồ thị đã đổi
        Host-->>UI: Cho mở đồ thị vừa công bố
    else Hủy hoặc lỗi
        Job->>Stage: Dọn dữ liệu đang dựng
        API-->>Host: Trạng thái job bị hủy hoặc lỗi
        Host-->>UI: Giữ quyền mở đồ thị trước đó nếu có
    end
    User->>Disk: Lưu thay đổi vào tệp
    Disk-->>Host: Sự kiện watcher đã bật
    Host->>API: POST /v1/projects/{id}/refresh
    API->>Job: Đối chiếu tệp và phân giải phần bị tác động
    Job->>DB: Cập nhật đồ thị theo tệp
    UI->>Host: Mở Thay đổi và vùng ảnh hưởng
    Host->>API: GET /v1/projects/{id}/changes
    API->>Disk: So với Git HEAD hoặc mốc chỉ mục
    API->>DB: Ánh xạ vùng dòng và lan ngược quan hệ
    API-->>Host: JSON tệp đổi, ký hiệu, ảnh hưởng, test và khoảng trống
    Host-->>UI: Hiển thị Thay đổi và vùng ảnh hưởng
```

Từ ADR 0023 và ADR 0026, **đường lập chỉ mục mặc định** chạy pipeline Graphify vendor đóng băng **0.9.120** qua cổng duy nhất `adapters/graphify/` để dựng `.nexgraph/graph.json` (gom cụm Leiden bằng `graspologic-native`, lùi về Louvain khi thiếu), rồi nạp vào SQLite `graph.db` qua `graphify_import` và bổ sung chỉ mục FTS5, luồng thực thi, tài liệu/media tùy chọn. Bộ trích xuất cũ (`NEXGRAPH_PIPELINE=legacy`, gồm extractor Tree-sitter Dart và bộ phân giải 2 lượt) được giữ song song để đối chiếu và phục vụ các dự án lập chỉ mục trước đó; `RefreshService` tự động đi đúng đường đã dựng `graph.db` (#143). [Cổng Graphify](../../engine/src/nexgraph_engine/adapters/graphify/) · [Nhập đồ thị](../../engine/src/nexgraph_engine/indexing/graphify_import/importer.py) · [Điều phối refresh](../../engine/src/nexgraph_engine/pipeline/refresh_service.py) · [Legacy indexer](../../engine/src/nexgraph_engine/pipeline/legacy_indexer.py) · [Nguồn Graphify](../../engine/third_party/graphify/UPSTREAM.md) · [Cụm](../../engine/src/nexgraph_engine/analysis/arch/communities.py) · [Flow](../../engine/src/nexgraph_engine/analysis/flows/build.py)

Trên Windows, engine mặc định trích xuất tuần tự để có tiến độ ngay khi đọc được tệp đầu. `NEXGRAPH_INDEX_WORKERS` cho phép thử nhiều tiến trình khi dự án có đủ tệp mã nguồn và tắt media. Khi tiến trình con không trả kết quả trong giới hạn chờ hoặc thoát đột ngột, engine tiếp tục tuần tự từ tệp đầu tiên chưa ghi. [Chính sách worker](../../engine/src/nexgraph_engine/pipeline/legacy_indexer.py) · [Kiểm thử phục hồi](../../engine/tests/pipeline/test_indexer.py)

Mỗi dự án dùng một khóa ghi chung cho lập chỉ mục đầy đủ, refresh, gom cụm và Git hook. HTTP và MCP tiếp tục đọc `graph.db` trong giao dịch chỉ đọc khi bản mới đang dựng. Lần đầu chỉ hiển thị tiến độ cho tới khi có bản công bố. Khi engine dừng giữa chừng, lần dựng kế tiếp dọn tệp tạm dưới khóa rồi bắt đầu lại. Truy vấn mã vẫn đọc tệp hiện tại trên đĩa và có thể báo dữ liệu chỉ mục cũ hơn nội dung tệp. [Công bố SQLite](../../engine/src/nexgraph_engine/storage/store/publication.py) · [Cổng đọc HTTP](../../engine/src/nexgraph_engine/interfaces/api/routes_graph.py)

Refresh đối chiếu trạng thái và mã băm tệp. Khi ký hiệu thêm, mất hoặc trở nên mơ hồ, một số tệp phụ thuộc cũng được phân tích lại. Changes lấy Git diff khi có thể, dùng mốc full index khi thiếu Git hoặc HEAD. Impact nối vùng dòng với ký hiệu rồi lan ngược các quan hệ phụ thuộc có trọng số để tìm nút bị ảnh hưởng và test liên quan. Xem thay đổi và cập nhật đồ thị là hai tác vụ riêng. Route Changes có thể yêu cầu refresh trước khi tính kết quả. [Refresh](../../engine/src/nexgraph_engine/pipeline/legacy_refresh.py) · [Nguồn diff](../../engine/src/nexgraph_engine/analysis/changes/model.py) · [Impact](../../engine/src/nexgraph_engine/analysis/impact/analyze.py) · [Route Changes](../../engine/src/nexgraph_engine/interfaces/api/routes_changes.py)

## Tài khoản, đồng ý gửi dữ liệu và duyệt thao tác

```mermaid
sequenceDiagram
    actor User as Người dùng
    participant UI as Cài đặt và panel AI
    participant Host as AccountService và AgentService
    participant Nex as Sidecar Nex (hoặc Pi dự phòng)
    participant MCP as MCP / EngineApi và graph
    participant Model as Nhà cung cấp AI

    User->>UI: Chọn tài khoản, mô hình và xác thực
    UI->>Host: Cấu hình API key, nhà cung cấp tuỳ chỉnh hoặc OAuth
    Host-->>UI: Trạng thái tài khoản và xác thực
    User->>UI: Hỏi hoặc yêu cầu sửa
    UI->>Host: Gửi lời nhắc theo projectId
    Host->>Host: Kiểm tra đồng ý cho dự án và host
    alt Chưa có đồng ý
        Host-->>UI: Yêu cầu đồng ý
        User->>UI: Xác nhận hoặc hủy
        opt Đã xác nhận
            UI->>Host: Lưu đồng ý và gửi lại lời nhắc
        end
    end
    opt Có đồng ý và lời nhắc đang hoạt động
        Host->>Nex: Mở phiên theo chế độ (Hỏi / Kế hoạch / Sửa)
        Nex->>Model: Gửi lời nhắc và ngữ cảnh
        opt Mô hình yêu cầu công cụ đọc đồ thị hoặc tệp
            Model-->>Nex: Gọi công cụ MCP (SourcePolicy + --file-guard strict)
            Nex->>MCP: Tìm kiếm, lấy ngữ cảnh hoặc đọc tệp đã lọc bí mật
            MCP-->>Nex: Kết quả cùng vị trí nguồn
            Nex->>Model: Trả kết quả công cụ
        end
        opt Chế độ Sửa có yêu cầu edit, patch hoặc write
            Nex->>Host: Yêu cầu quyền ghi tệp
            Host-->>UI: Bản xem trước diff chờ duyệt
            User->>UI: Duyệt thay đổi hoặc Từ chối
            UI->>Host: Trả quyết định
            Host-->>Nex: Cho thực hiện hoặc từ chối (kèm giữ CRLF)
        end
        opt Chế độ Sửa (đã bật công tắc chạy lệnh) hoặc truy cập web
            Nex->>Host: Yêu cầu duyệt lệnh / URL tìm kiếm
            Host-->>UI: Lệnh, tham số, cwd hoặc URL cần duyệt
            User->>UI: Cho phép hoặc từ chối
            UI->>Host: Trả quyết định
            Host-->>Nex: Cho chạy hoặc chặn
        end
        Nex-->>Host: Sự kiện và lời đáp
        Host-->>UI: Hiện lời đáp và trích dẫn đã xác minh
    end
```

Chế độ Hỏi và Kế hoạch chỉ cho đọc tệp (qua MCP của engine có `SourcePolicy` và che bí mật) và tra cứu đồ thị. Chế độ Sửa cấp thêm thao tác ghi (`edit`/`patch`/`write`) và chạy lệnh khi bật công tắc riêng; mọi thao tác ghi đều dựng diff chờ duyệt, kiểm lại trạng thái tệp và giữ nguyên định dạng xuống dòng (CRLF/LF). Mọi truy cập web (`webfetch`/`websearch`) của Nex đều phải duyệt ở mọi chế độ. Quyền gửi dữ liệu gắn với dự án, nhà cung cấp và URL đích; các request LLM trực tiếp từ engine đi qua lớp chống SSRF (`url_guard.py`) và chặn chuyển hướng mang header xác thực. [Nex session](../../apps/desktop/src/main/features/agent/nex/session.ts) · [Phiên Pi dự phòng](../../apps/desktop/src/main/features/agent/session.ts) · [Cổng duyệt](../../apps/desktop/src/main/features/agent/approval.ts) · [Công cụ chạy lệnh](../../apps/desktop/src/main/features/agent/process-tools.ts) · [Phạm vi tệp](../../apps/desktop/src/main/features/agent/file-scope.ts) · [Tài khoản và consent](../../apps/desktop/src/main/features/agent/accounts.ts) · [Lọc dữ liệu đồ thị](../../engine/src/nexgraph_engine/analysis/query/model_view.py)

## Phạm vi đã có và phần cần kiểm chứng

- CI của Electron chạy engine test, desktop test, dựng bộ cài và smoke bản đã giải nén trên macOS/Windows. Kết quả từ máy đích và provider thật cần ghi riêng theo [hướng dẫn bàn giao](../release/README.md). Code-OSS có mã build riêng. Khi xét chuyển thành bản chính, cần CI và smoke độc lập trên hai hệ điều hành, engine kèm bản dựng và biên bản kiểm các luồng người dùng tương ứng. [Workflow](../../.github/workflows/ci.yml) · [Build Code-OSS](../../labs/shell/README.md) · [Windows checklist](../windows-checklist.md)
- Test tích hợp kiểm tra HTTP và MCP tiếp tục đọc đồ thị đã công bố khi lần dựng mới bị hủy, lỗi hoặc engine bị ngắt. [Kiểm thử công bố](../../engine/tests/pipeline/test_published_index.py)
