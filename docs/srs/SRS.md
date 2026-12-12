# Đặc tả yêu cầu phần mềm NexGraph

Đặc tả này mô tả phạm vi bàn giao NexGraph **0.2.0-alpha.8** (hướng tới **0.2.0**, bản ổn định trước đó: **0.1.2**, đồng bộ mã nguồn `main` ngày 12/12/2026 với Graph v9, MCP 29/30 công cụ, nhận diện mẫu kiến trúc, thẻ CSDL ERD và thẻ Nâng cấp Advisor) dùng **pipeline lập chỉ mục kết hợp** và runtime trợ lý AI duy nhất **Nex (OpenCode 2.4.1)**. Dùng tài liệu này cùng [ma trận truy vết](traceability.md) và [các quyết định kiến trúc (ADR)](../adr/README.md) để phát triển và nghiệm thu. Mỗi yêu cầu tách tiêu chí cần đạt khỏi bằng chứng đã có. Thiết kế CSDL lúc lập kế hoạch (Sprint 2) nằm ở [csdl/](csdl/).

## Mục tiêu và đối tượng

- **Đọc hiểu dự án lạ.** Lập trình viên tìm được định nghĩa, lần từ kiến trúc đến tệp và đọc luồng thực thi có chứng cứ trong mã.
- **Đánh giá thay đổi.** Người đang sửa mã tìm được phần phụ thuộc bị ảnh hưởng và các bài kiểm thử liên quan mà phân tích tĩnh nhận diện được.
- **Cung cấp ngữ cảnh cho AI.** Trợ lý trong app (**Nex**) và client MCP tra cứu đồ thị theo phạm vi dự án. Người dùng kiểm chứng được vị trí trích dẫn và xem trước thao tác ghi do AI đề xuất.

## Phạm vi và cách triển khai

| Hạng mục | Phạm vi |
|---|---|
| Nền tảng | NexGraph Electron độc lập với trình soạn thảo Monaco tích hợp (bản thử nghiệm mới nhất **0.2.0-alpha.8**, bản ổn định trước đó **0.1.2**), hỗ trợ **macOS Apple silicon (arm64) và Windows x64**; Mac Intel và Windows ARM ngoài phạm vi. Bộ cài đóng kèm engine Python và binary Nex công khai ở [GitHub Releases](https://github.com/twotnguyen/nexgraph/releases). Người dùng chọn đúng kiến trúc theo [hướng dẫn phát hành](../release/README.md). |
| Ngôn ngữ MVP | TypeScript, JavaScript và Python. Đánh giá trên ca sử dụng thực tế và báo giới hạn phân tích tĩnh. |
| Pipeline và ngôn ngữ bổ sung | **Pipeline kết hợp:** dự án mà nhóm 5 ngôn ngữ hỗ trợ đầy đủ (`FULL_SUPPORT`: TypeScript, JavaScript, Python, C#, Dart) chiếm ưu thế mặc định chạy đường lập chỉ mục hai pha của nhóm (Dart dùng bộ phân tích Tree-sitter riêng, 4 ngôn ngữ còn lại kết hợp bộ trích xuất cơ sở + pha hậu xử lý/phân giải liên tệp; SQLite làm nguồn sự thật, dựng nguyên tử 4 trang Sơ đồ/Cây/luồng gọi/`graph.json` kể cả khi kho chỉ đọc qua `app_dir`). Dự án chủ yếu chứa ngôn ngữ ngoài tập đó (~40 ngôn ngữ ở mức đồ thị chung), hoặc khi người dùng bật tuỳ chọn **"Tương thích Graphify"**, chạy pipeline Graphify đóng băng 0.9.120 rồi nạp vào SQLite. Phân tích Flutter chuyên sâu thuộc hướng phát triển. Bảng [phần mở rộng thực tế](../../engine/src/nexgraph_engine/indexing/index/discovery.py) là tham chiếu khi cập nhật mức hỗ trợ. |
| Phạm vi đồ thị | Một thư mục dự án cục bộ hoặc nhân bản từ URL Git, có thể giới hạn ở thư mục con, mẫu bỏ qua, tệp cấu hình, **ảnh cục bộ (`include_images`, nối xuyên suốt từ Desktop UI/Contracts sang Engine)** và tài liệu/media tuỳ chọn. Nguồn bổ sung PostgreSQL yêu cầu cài gói tuỳ chọn `psycopg` trong môi trường phát triển/cài nguồn (không đóng gói sẵn trong binary PyInstaller; hiển thị hướng dẫn rõ nếu chưa cài), còn nguồn SCIP đọc tệp JSON xuất từ bộ lập chỉ mục SCIP (không giải mã trực tiếp tệp protobuf nhị phân `.scip`). Hỗ trợ đồ thị chung nhiều dự án cục bộ (`global.db`) và xem PR cục bộ qua `gh`. Dùng Git khi có commit phù hợp, nếu thiếu thì dùng mốc lập chỉ mục. |
| Dịch vụ AI | Runtime trợ lý AI tích hợp duy nhất **Nex** (sidecar OpenCode 2.4.1 đóng kèm, ghim SHA-256, khởi động theo nhu cầu *lazy-start* để không chiếm RAM khi chỉ đọc mã) hỗ trợ model miễn phí mặc định OpenCode Console (kèm cảnh báo quyền riêng tư), khoá API lưu trong `safeStorage`, tài khoản OAuth, Ollama cục bộ và endpoint OpenAI-compatible tuỳ chỉnh. Phiên chat lưu dạng JSONL riêng của NexGraph trong thư mục dữ liệu ứng dụng, tách theo dự án và tài khoản, gắn ánh xạ `ocId` tới `opencode.db` (tệp quyền `0o600`, thư mục `0o700`) để tiếp tục và tách nhánh phiên. CSDL ứng dụng `app.db` dùng **lược đồ v4** (chỉ giữ 2 bảng đang hoạt động `du_an_da_mo` và `ai_theo_du_an`). |
| Hướng mở rộng | Ứng dụng web, máy chủ hoặc tài khoản NexGraph, phân tích liên dịch vụ qua HTTP/API, phân tích Flutter chuyên sâu và ký số bộ cài chính thức. |

## Yêu cầu chức năng

Chi tiết thao tác, hậu điều kiện, lỗi và bằng chứng theo từng mục có trong [ma trận truy vết](traceability.md) và 18 đặc tả [UC01–UC18](use-cases/UC01.md). Điều kiện cần xác nhận trên bản cài được ghi trong [kịch bản demo](../demo-script.md) và [checklist Windows](../windows-checklist.md).

Hệ đánh số ca sử dụng thống nhất duy nhất **UC01–UC18** trên toàn bộ tài liệu và sơ đồ. Phân loại ưu tiên theo MoSCoW (khớp 100% với Bảng 3.1 Báo cáo cuối):
- **Bắt buộc (*Must have*):** `F1–F4`, `F6`, `F8`, `F10`, `F11`, `F13`, `F14` *(F13 trình soạn thảo và F14 trợ lý sửa mã có duyệt được bổ sung vào nhóm bắt buộc theo [ADR 0012](../adr/0012-trinh-soan-thao-va-agent-sua-code-co-duyet.md) để khép kín luồng xem–sửa–vùng ảnh hưởng)*.
- **Nên có (*Should have*):** `F5`, `F7`, `F12`, `F15`, `F16` *(F15 tích hợp 21 nền tảng trợ lý ngoài và F16 bộ công cụ phát triển tích hợp)*.
- **Có thể có (*Could have*):** `F9`.

| Mã | Chức năng | Ưu tiên MoSCoW | Ca sử dụng | Kết quả người dùng cần nhận được |
|---|---|---|---|---|
| F1 | Mở dự án và lập chỉ mục | Bắt buộc | [UC01](use-cases/UC01.md) | Quét sơ bộ, chọn phạm vi, tùy chọn ảnh (`include_images`) hoặc chế độ **Tương thích Graphify**, hiển thị tiến độ, hủy an toàn và mở lại chỉ mục đã có. |
| F2 | Kiến trúc | Bắt buộc | [UC02](use-cases/UC02.md) | Xem các khối (≤ 12 khối mỗi cấp), đi sâu, mở bằng chứng tệp:dòng của quan hệ giữa khối; nhận diện mô hình kiến trúc (`GET /v1/projects/{project_id}/architecture/pattern`), phân tầng thực tế, vi phạm chiều phụ thuộc và lọc khối theo tầng. |
| F3 | Graph và xem mã | Bắt buộc | [UC03](use-cases/UC03.md), [UC05](use-cases/UC05.md) | Duyệt nút lân cận, xem loại quan hệ, nguồn và mở đúng vị trí mã liên quan. |
| F4 | Tìm kiếm | Bắt buộc | [UC04](use-cases/UC04.md) | Tìm theo ký hiệu hoặc từ khóa qua FTS5 (trả rỗng an toàn với truy vấn chỉ chứa ký tự đặc biệt). Hỏi đồ thị cục bộ trả về các nút, quan hệ và giới hạn kết quả. |
| F5 | Hỏi AI có trích dẫn | Nên có | [UC07](use-cases/UC07.md), [UC08](use-cases/UC08.md) | Cấu hình nhà cung cấp (hoặc dùng model miễn phí mặc định), hỏi về dự án, kiểm tra vị trí trích dẫn và mở mã hoặc tô lộ trình theo các cạnh thật. |
| F6 | Thay đổi và vùng ảnh hưởng | Bắt buộc | [UC06](use-cases/UC06.md) | Nhận diện thay đổi (gồm cả tệp bị xóa), lần quan hệ phụ thuộc (kể cả hàm trùng tên builtin TS/JS và hàm lá), xem kiểm thử liên quan và hàm chưa có kiểm thử. |
| F7 | Tham quan | Nên có | [UC09](use-cases/UC09.md) | Sinh lộ trình đọc 5–10 bước tất định từ đồ thị để người mới đi qua điểm vào và thành phần quan trọng mà không cần AI. |
| F8 | MCP | Bắt buộc | [UC10](use-cases/UC10.md) | Client ngoài truy vấn đồ thị qua stdio hoặc Streamable HTTP cục bộ có khóa (29 công cụ tiêu chuẩn / 30 với `--global`, gồm 28 công cụ chỉ đọc — bổ sung `get_arch_pattern` — và `remember` ghi bộ nhớ `ky_uc`; 6 tài nguyên). |
| F9 | Xuất đồ thị | Có thể có | [UC11](use-cases/UC11.md) | Chọn phạm vi và định dạng (9 định dạng tệp đồ thị, PNG, đẩy Neo4j/FalkorDB và xuất lược đồ Database ERD độc lập offline dạng HTML/SVG/Mermaid/SQL DDL qua `POST /v1/projects/{project_id}/database/export-html`), nhận kết quả và thông báo nếu dữ liệu bị giới hạn. |
| F10 | Tổng quan, báo cáo, CSDL, cố vấn nâng cấp và tài liệu | Bắt buộc | [UC17](use-cases/UC17.md) | Xem thống kê, báo cáo, lập chỉ mục tài liệu/ảnh (`include_images`)/cấu hình/URL/media, khám phá thẻ **Cơ sở dữ liệu (ERD)** từ SQL DDL, Prisma, ORM (Drizzle, TypeORM, Sequelize/Knex, Mongoose, SQLAlchemy, Django, Alembic, EF Core, Drift/sqflite), SQLite chỉ đọc và PostgreSQL (`psycopg` tuỳ chọn) qua `GET /v1/projects/{project_id}/database/{schema,table/{table_id}/usage,diagnostics}` (lưu ở `graph.db` v9 với 4 bảng `db_bang`, `db_cot`, `db_khoa_ngoai`, `db_chi_muc`), và dùng thẻ **Nâng cấp (AI Upgrade Advisor)** qua `GET /v1/projects/{project_id}/advisor/signals` (tôn trọng `SourcePolicy` với `X-NexGraph-Audience: model`) kết hợp chấm điểm sức khỏe 4 trục, gợi ý nền 3 cấp độ ngoại tuyến, tổng hợp AI có consent + kiểm chứng trích dẫn và chuyển nhanh sang Nex chế độ Kế hoạch/Sửa. |
| F11 | Luồng | Bắt buộc | [UC12](use-cases/UC12.md) | Tìm điểm vào, xếp hạng criticality, phát từng bước, xem caller và mở mã từ cạnh lời gọi có bằng chứng. |
| F12 | Bản đồ toàn cảnh | Nên có | [UC13](use-cases/UC13.md) | Xem đồ thị cấp tệp/khối bằng WebGL (hiển thị nhãn rõ ràng và điều khiển phóng/thu/vừa khung), cảnh báo vòng phụ thuộc, đi sâu theo phạm vi và hướng sang Kiến trúc khi WebGL không khả dụng. |
| F13 | Trình soạn thảo | Bắt buộc | [UC14](use-cases/UC14.md) | Mở đúng vị trí trong Monaco, sửa/lưu giữ nguyên LF/CRLF/BOM và xử lý xung đột khi tệp thay đổi ngoài ứng dụng. |
| F14 | Trợ lý Hỏi, Kế hoạch và Sửa có duyệt | Bắt buộc | [UC15](use-cases/UC15.md) | Hỏi và Kế hoạch chỉ dùng công cụ đọc (chặn ghi `nexgraph_remember` ở chế độ chỉ đọc); Sửa chặn tệp nhạy cảm trước khi mở thẻ duyệt, hiển thị diff, chống TOCTOU bằng SHA-256/mtime, chờ duyệt từng đề xuất ghi tệp (hoặc tự động trong phiên cho tệp thường, luôn duyệt tay tệp nhạy cảm), có checkpoint hoàn tác và nút dừng. Quyền chạy lệnh (`allowCommands`) tắt mặc định; khi bật, mỗi lệnh phải duyệt riêng và cô lập `HOME`/lọc sạch biến bí mật khỏi env tiến trình con. |
| F15 | Tích hợp trợ lý AI bên ngoài | Nên có | [UC16](use-cases/UC16.md) | Xem trước, áp dụng và gỡ cấu hình MCP, quy tắc, skill và hook nhắc dùng graph cho 21 nền tảng (Codex, Claude Code, Cursor, VS Code, OpenCode…), giữ nguyên cấu hình sẵn có. |
| F16 | Công cụ phát triển tích hợp | Nên có | [UC18](use-cases/UC18.md) | Editor có LSP TypeScript/Python, terminal tích hợp, giao diện Git (nhánh, lịch sử, hunk, stash, worktree), gỡ lỗi DAP Node/Python, cộng tác LAN (xác thực qua header/tin nhắn đầu, từ chối Origin lạ, không đặt token trên URL) và extension khai báo theme/lệnh. Ngoại lệ mở rộng phạm vi được đặc tả riêng tại [UC18](use-cases/UC18.md). |

### Tác nhân và ca sử dụng (hệ thống nhất UC01–UC18)

```mermaid
flowchart LR
    Developer["Lập trình viên"]
    Provider["Nhà cung cấp mô hình AI"]
    Client["Trợ lý AI bên ngoài (MCP)"]
    subgraph NexGraph["Hệ thống NexGraph"]
        Explore(["UC01–UC05, UC09, UC12–UC13, UC17<br/>Lập chỉ mục, khám phá kiến trúc, đồ thị, luồng, bản đồ và báo cáo"])
        Edit(["UC06, UC14<br/>Soạn thảo mã và phân tích vùng ảnh hưởng"])
        Agent(["UC07–UC08, UC15<br/>Cấu hình tài khoản, Hỏi/Kế hoạch và Sửa có duyệt (Nex)"])
        Export(["UC11<br/>Xuất sơ đồ và dữ liệu đồ thị"])
        Integrate(["UC16<br/>Xem trước và cài tích hợp 21 trợ lý AI ngoài"])
        MCP(["UC10<br/>Truy vấn đồ thị và ghi nhớ qua MCP"])
        Tools(["UC18<br/>LSP, terminal, Git, gỡ lỗi DAP, cộng tác LAN, extension"])
    end
    Developer --- Explore
    Developer --- Edit
    Developer --- Agent
    Developer --- Export
    Developer --- Integrate
    Developer --- Tools
    Provider --- Agent
    Client --- MCP
```

## Yêu cầu phi chức năng

### Độ tin cậy và an toàn dữ liệu

- Cạnh quan hệ dùng để giải thích phải có căn cứ từ cây cú pháp hoặc bộ phân giải; cạnh suy luận bởi phân tích ngữ nghĩa (`Origin.LLM`) hiển thị khác biệt để không lẫn với cạnh thật. Khi đồ thị chưa xong, đã cũ (`stale`), lệch đường lập chỉ mục (`pipeline_mismatch`) hoặc bị cắt, giao diện hiển thị trạng thái tương ứng.
- Hủy hoặc lỗi khi dựng lại giữ nguyên bản đồ thị hoàn tất gần nhất nhờ công bố SQLite nguyên tử (staging + backup + khoá ghi). Các giao dịch đọc HTTP và MCP tiếp tục đọc snapshot hợp lệ. Xem [kiến trúc](architecture.md).
- Chế độ **Hỏi** và **Kế hoạch** chỉ có công cụ đọc mã qua `SourcePolicy` và tra cứu đồ thị. Chế độ **Sửa** mặc định duyệt từng thao tác `edit`/`write` (hoặc chế độ **Tự động trong phiên này** cho tệp không nhạy cảm, không tự giữ khi mở lại dự án), kiểm tra phạm vi qua `resolveInside`/`isProtectedRel` (chặn `.env`, `.git/hooks/*`, symlink lơ lửng), kiểm tra lại phiên bản tệp chống TOCTOU và giữ nguyên LF/CRLF. Chạy lệnh build/test tắt mặc định (`allowCommands = false`); khi bật, mỗi lệnh đều phải duyệt riêng và plugin `nexgraph-shell-env.js` lọc sạch biến bí mật của sidecar khỏi môi trường lệnh.
- Renderer bọc `ErrorBoundary` cho từng vùng giao diện để lỗi cục bộ không làm trắng toàn cửa sổ. Khi dịch vụ AI gặp lỗi hoặc mất mạng, toàn bộ chức năng đồ thị cục bộ vẫn hoạt động bình thường.

### Bảo mật và riêng tư

- Tệp mã nguồn của dự án chỉ thay đổi khi người dùng lưu trong Monaco hoặc duyệt thao tác ghi ở chế độ Sửa. Dữ liệu đồ thị nằm trong `.nexgraph/` của dự án; dữ liệu cá nhân (hội thoại, `opencode.db`, kho khoá, cấu hình) nằm trong thư mục dữ liệu ứng dụng.
- API engine chỉ nghe `127.0.0.1`, xác thực `Host` và Bearer token ≥ 32 ký tự so sánh hằng thời gian; MCP HTTP dùng khoá riêng; mọi kết nối SQLite bật `PRAGMA trusted_schema = OFF` và từ chối `.nexgraph/` là symlink; 3 công cụ MCP về PR chạy `gh` với `cwd` là gốc dự án, kiểm `repo` khớp remote và chèn `--`.
- Trang đồ thị nhúng phục vụ qua giao thức `nxpage://` với 100% thư viện JS đóng gói cục bộ (không còn host CDN ngoài trong `PAGE_CSP`), chèn CSP bỏ qua chú thích HTML và đặt thêm HTTP header `Content-Security-Policy`; trang callflow HTML xuất ra dùng Mermaid `securityLevel: 'strict'`, tắt `htmlLabels` và kèm CSP meta.
- Cộng tác LAN tắt mặc định, truyền mã mời 22 ký tự qua header `Authorization: Bearer` / `X-NexGraph-Token` hoặc tin nhắn xác thực đầu tiên (từ chối `?token=` trên URL) và cảnh báo chỉ dùng trong mạng LAN tin cậy.
- Trên bản đóng gói (`app.isPackaged`), tự cài cập nhật khi thoát Windows (`autoInstallOnAppQuit`) chỉ bật khi bộ cài đã ký số; các biến môi trường ghi đè binary/QA (`NEX_OPENCODE_BIN`, `NEXGRAPH_ALLOW_HTTP_PROVIDER`…) bị vô hiệu hoá.
- Luồng gửi mã cho AI yêu cầu đồng ý theo `(dự án, nhà cung cấp, điểm đến, tài khoản)`, tự thu hồi khi đăng xuất và hiển thị cảnh báo quyền riêng tư rõ ràng khi dùng tầng miễn phí OpenCode. Chi tiết lưu trữ khoá `safeStorage` và dữ liệu trên đĩa ở [mô hình dữ liệu](data-model.md).

### Hiệu năng và khả dụng

| Tình huống | Tiêu chí |
|---|---|
| Dự án nhỏ đến 1.000 tệp (Tầng S) | Mục tiêu bắt buộc: lập chỉ mục dưới 60 giây, mở lại dưới 3 giây. Đo đầu cuối trên bản cài từ lúc mở đến khi có thể dùng đồ thị. |
| Dự án lớn 5.000–15.000 tệp (Tầng L) | Mục tiêu đánh giá trên đường mặc định kết hợp: lập chỉ mục lần đầu trong 10 phút, mở lại dưới 5 giây, cập nhật 1 tệp dưới 2 giây, RAM đỉnh cả cây tiến trình dưới 2 GB. Chế độ **Tương thích Graphify** không cam kết ngưỡng cập nhật `< 2 s` và RAM `< 2 GB` ở tầng L do phải đọc/ghi toàn bộ `graph.json`. |
| Dự án rất lớn (> 15.000 tệp, Tầng XL) | Không đặt mục tiêu; đo và báo cáo thời gian lập chỉ mục, cập nhật và bộ nhớ cả cây tiến trình. |
| Giao diện và đường dẫn | Hỗ trợ song ngữ Tiếng Việt (mặc định) và Tiếng Anh (đổi trực tiếp trong Cài đặt). Thử bàn phím, đường dẫn có dấu/khoảng trắng và phương án thay thế khi WebGL không khả dụng. |
| Đóng gói | Bộ cài Electron theo kiến trúc (`macos-arm64`, `windows-x64`) dưới 500 MB mỗi tệp cài (`.dmg`, `.exe`), CI báo lỗi khi vượt. Bộ cài chưa ký số có hướng dẫn mở ở [hướng dẫn phát hành](../release/README.md). |

Sau khi chuyển sang **pipeline kết hợp** (đường nhóm làm mặc định cho 5 ngôn ngữ hỗ trợ đầy đủ, dựng lại trang Sơ đồ bất đồng bộ với debounce `1,5 s`), phép đo chính thức **E5** ngày 10/12/2026 trên tệp thực thi đóng gói của bộ cài **`v0.2.0-alpha.8`** (commit `46910255`) cho kết quả:
- **macOS arm64 — Đạt đủ 15/15 chỉ tiêu NFR** (Apple M3 Pro 12C / 18 GB, dữ liệu thô [`docs/benchmarks/data/perf-alpha8-macos-2026-12-10.json`](../benchmarks/data/perf-alpha8-macos-2026-12-10.json)):
  - **Tầng S:** `TS-S` (280 tệp) lập chỉ mục **`2,09 s`**, mở lại API **`35,58 ms`** (lạnh **`435,31 ms`**), cập nhật 1 tệp **`43,51 ms`**; `PY-S` (125 tệp) lập chỉ mục **`3,75 s`**, mở lại API **`25,49 ms`** (lạnh **`398,53 ms`**), cập nhật 1 tệp **`38,48 ms`**.
  - **Tầng L (`open-design`, 5.644 tệp):** lập chỉ mục lần đầu **`99,24 s`** (gồm dựng đủ 4 trang ngoại tuyến), mở lại API **`389,14 ms`** (lạnh **`761,07 ms`**), cập nhật 1 tệp **`792,46 ms`** (`< 2 s`), RAM đỉnh cả cây tiến trình **`1.251,0 MiB`** (`1,22 GiB < 2 GiB`) và `stale = false`.
- **Windows 11 x64 — Đạt 13/15 chỉ tiêu NFR** (Intel Core i3-9100 4C/4T, 15,9 GB, dữ liệu thô [`docs/benchmarks/data/perf-alpha8-windows-2026-12-10.json`](../benchmarks/data/perf-alpha8-windows-2026-12-10.json)): khớp 100% quy mô đồ thị macOS, `TS-S` index `24,38 s` / refresh `281,20 ms`, `PY-S` index `16,10 s` / refresh `428,74 ms`, `TS-L` mở lại API `1.982,47 ms` và RAM đỉnh cây chỉ **`462,0 MiB`** (`< 2.048 MiB`), đủ 4 trang & `stale = false`; riêng 2 mục thời gian tầng L vượt ngưỡng (`index` `2.016,92 s`, `refresh` `4.469,98 ms`) do `IS_WINDOWS -> workers=1` (`pipeline/legacy_indexer.py:126-127`) + Windows Defender trên NTFS.
- **Bộ cài đóng gói (`v0.2.0-alpha.8`):** macOS arm64 **`333,47 MiB`** (`349,67 MB`) và Windows x64 **`319,29 MiB`** (`334,80 MB`), đều dưới ngưỡng `500 MB`. Xem biên bản 2 OS tại [`docs/release/acceptance/2026-12-10-alpha8-macos-windows.md`](../release/acceptance/2026-12-10-alpha8-macos-windows.md) và tổng hợp tại [`docs/benchmarks/2026-12-danh-gia.md`](../benchmarks/2026-12-danh-gia.md).

## Điều kiện nghiệm thu

1. Với [bản cài Electron mới nhất (hiện 0.2.0-alpha.8)](../release/README.md), chạy mạch mở dự án → Kiến trúc/Sơ đồ/Tìm kiếm → Luồng → mở mã trong Monaco → sửa → xem Vùng ảnh hưởng.
2. Kiểm luồng lỗi trên bản cài gồm mất mạng, không có Git, dự án lớn chọn thư mục con, dự án lệch pipeline (`pipeline_mismatch`) và ngôn ngữ ở mức đồ thị chung.
3. Kiểm trợ lý AI **Nex** ở chế độ Hỏi/Kế hoạch/Sửa với model miễn phí OpenCode (gồm hộp đồng ý cảnh báo quyền riêng tư) và một nhà cung cấp dự phòng: mở trích dẫn, Duyệt, Từ chối, Dừng, hoàn tác checkpoint, `allowCommands` tắt thì shell bị chặn, mở lại phiên vẫn nhớ ngữ cảnh, phân tích ngữ nghĩa và gợi ý commit hoạt động. Kiểm MCP bằng client thật.
4. Chạy ba lượt [kịch bản bảo vệ](../demo-script.md) trên bản cài, ghi thời gian và quay video dự phòng; hoàn tất duyệt nhãn độ đúng và khảo sát người dùng.

Xem [kiến trúc](architecture.md), [mô hình dữ liệu](data-model.md) và [ma trận truy vết](traceability.md) để xác định đường chạy, hợp đồng và bằng chứng cho từng chức năng.
