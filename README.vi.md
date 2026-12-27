<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="design/logo/nexgraph-logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="design/logo/nexgraph-logo-light.svg">
  <img alt="NexGraph — Kết nối mã nguồn. Khám phá tri thức." src="design/logo/nexgraph-logo-light.svg" width="420">
</picture>

<h3>Connecting Code. Revealing Knowledge.</h3>

<p>
  <strong>Ứng dụng desktop phân tích mã nguồn local-first</strong> — biến thư mục mã nguồn thành đồ thị tri thức SQLite tương tác với 16 góc nhìn kiến trúc &amp; phân tích, Bàn làm việc Cơ sở dữ liệu ngoại tuyến 11 chế độ, môi trường IDE Monaco tích hợp và trợ lý AI <strong>Nex</strong> có cổng duyệt bảo mật chạy trên giao thức MCP.
</p>

<p>
  <a href="https://github.com/twotnguyen/nexgraph/actions/workflows/ci.yml"><img src="https://github.com/twotnguyen/nexgraph/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/twotnguyen/nexgraph/releases"><img src="https://img.shields.io/github/v/release/twotnguyen/nexgraph?include_prereleases&label=release&color=4a6cff" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-1fc7b6.svg" alt="Apache-2.0 License"></a>
  <img src="https://img.shields.io/badge/platforms-Windows%20x64%20%7C%20macOS%20arm64-6c5ce7.svg" alt="Platforms">
  <img src="https://img.shields.io/badge/MCP-47%20Tools%20%C2%B7%206%20Resources-c04df2.svg" alt="MCP Server">
  <img src="https://img.shields.io/badge/telemetry-none-22c55e.svg" alt="Zero Telemetry">
</p>

<p>
  <a href="README.md">English</a> · <strong>Tiếng Việt</strong>
</p>

<p>
  <a href="#vì-sao-chọn-nexgraph">Vì sao chọn NexGraph</a> ·
  <a href="#tính-năng-nổi-bật">Tính năng</a> ·
  <a href="#hình-ảnh-thực-tế">Hình ảnh</a> ·
  <a href="#kiến-trúc">Kiến trúc</a> ·
  <a href="#bảo-mật--quyền-riêng-tư">Bảo mật</a> ·
  <a href="#bắt-đầu-nhanh">Bắt đầu</a> ·
  <a href="#tích-hợp-mcp">MCP</a> ·
  <a href="#tài-liệu-kỹ-thuật">Tài liệu</a>
</p>

<br>

<img src="docs/assets/hero-knowledge-graph.png" alt="NexGraph Desktop — Đồ thị tri thức ngoại tuyến 2.737 nút, 6.179 cạnh và 10 cộng đồng Leiden" width="100%">

<sub><i>Đồ thị tri thức tương tác ngoại tuyến (giao thức nội bộ <code>nxpage://</code>, không CDN ngoài) chạy trực tiếp trong NexGraph Desktop cùng Cây tệp và Trợ lý AI Nex.</i></sub>

</div>

---

## Vì sao chọn NexGraph?

Đọc hiểu một dự án lạ hoặc hệ thống lớn thường buộc lập trình viên mở rời rạc hàng trăm tệp, phỏng đoán vùng ảnh hưởng mỗi khi sửa bảng CSDL hay dịch vụ, hoặc tốn lượng lớn token để đẩy mã thô lên LLM.

**NexGraph** giải quyết bài toán này **100% cục bộ ngay trên máy của bạn**:

- **Local-First & Không Telemetry:** Toàn bộ lập chỉ mục, truy vấn SQLite, sơ đồ kiến trúc, C4, ERD/DFD cơ sở dữ liệu, lần luồng thực thi và vùng ảnh hưởng đều chạy ngoại tuyến trên máy — không đẩy mã lên cloud, mọi tính năng đồ thị & IDE hoạt động đầy đủ ngay cả khi không cấu hình AI.
- **Cấu trúc tất định trước AI:** Bộ phân tích Tree-sitter, SCIP và SQL/ORM trích xuất chính xác ký hiệu, cạnh gọi hàm, tuyến HTTP và khóa ngoại vào SQLite (`Graph v14`) kèm nhãn độ tin cậy minh bạch (`EXTRACTED`, `INFERRED`, `AMBIGUOUS`, `AI`).
- **Một không gian làm việc thống nhất:** Khám phá kiến trúc, kiểm toán CSDL 11 chế độ, đối chiếu tiến hóa Git, biên tập mã trên Monaco (LSP/DAP/Terminal) và làm việc cùng AI trên cùng một cửa sổ đồng bộ hai chiều.
- **Trợ lý AI có căn cứ & Hệ sinh thái MCP mở:** Truy vấn đồ thị tri thức qua **47 công cụ MCP** (48 ở chế độ đa kho `--global`) từ trợ lý **Nex** đóng kèm (OpenCode 2.6.7) hoặc kết nối trực tiếp với Claude Code, Cursor, VS Code, Codex CLI, Gemini CLI và OpenCode.

---

## Tính năng nổi bật

### 1. 16 Góc nhìn Phân tích Thống nhất (`ViewShell`)

Mọi thẻ phân tích dùng chung kiến trúc UX 3 lớp (**Tóm tắt → Chi tiết → Bằng chứng**), liên kết chéo thẳng tới từng dòng mã nguồn, hỗ trợ ghim, ẩn và kéo thả sắp xếp:

| Nhóm | Góc nhìn & Khả năng |
|---|---|
| **Tổng quan & Kiến trúc** | **Tổng quan** (8 KPI, điểm Sức khỏe kiến trúc 5 chiều ngoại tuyến, bản đồ chức năng xuyên 3 tầng), **Kiến trúc** (sơ đồ khối ELK phủ thay đổi Git trực tiếp, So sánh mô hình, Ma trận ghép nối DSM, Luật kiến trúc & Baseline), **Kiến trúc C4** (Context, Container, Sequence, Deployment) |
| **Đồ thị, Bản đồ & Sơ đồ** | **Sơ đồ (`nxpage://`)** (đồ thị Force/Fermat 0-CDN, Cây cộng đồng, Luồng gọi, Wiki cục bộ ngoại tuyến, Kế hoạch & Đối sánh sơ đồ), **Bản đồ** (WebGL2 Sigma, **Atlas 2D & 3D 9 tầng** kèm xuất video `.webm`), **Graph** (chế độ Tập trung 3 cột & neo hai chiều với Nex), **Xem chung Đa kho** (đồ thị WebGL2 liên repo & Hợp đồng liên repo) |
| **API, Công nghệ & Hạ tầng** | **API** (danh mục endpoint, handler, middleware, DTO, bảng DB, kênh liên dịch vụ, đối chiếu HAR/Playwright), **Tech stack** (phụ thuộc, giấy phép, Tech Radar, Release Manifest), **Hạ tầng & Cấu hình** (container, pipeline, biến môi trường, ghi chú bảo mật), **Màn hình** (storyboard màn hình UI, luồng điều hướng, Design Tokens) |
| **Luồng, Lịch sử & Báo cáo** | **Luồng** (khám phá luồng thực thi, `FlowPlayer` chạy từng bước, nhập vết chạy runtime, Taint Slice), **Lịch sử** (timeline commit, hotspot, bus factor, change coupling, **So sánh 2 mốc kiến trúc 3 cột**, trí nhớ 2 trục, bài học), **Báo cáo** (đo mức tiết kiệm token, mã chết, clone AST, sai lệch tài liệu, 20 lựa chọn xuất gồm 7 định dạng ngoại tuyến + Cổng I04 & gói HTML/DOCX/PDF), **Học dự án** (lộ trình làm quen & sổ điều tra), **Nâng cấp** (sức khỏe 4 trục & cố vấn), **Pull request** (phân loại PR GitHub, ma trận xung đột & tour đọc diff) |

### 2. Bàn làm việc Cơ sở dữ liệu Ngoại tuyến (11 Chế độ — Không cần kết nối DB thật)

Trích xuất lược đồ tĩnh trực tiếp từ SQL DDL (PostgreSQL, MySQL, SQLite, SQL Server, Oracle) và mã nguồn ORM (Prisma, TypeORM, SQLAlchemy, Django, Mongoose, EF Core, Hibernate/JPA, GORM, Eloquent, ActiveRecord, Diesel/SeaORM, Drift) — **không cần bật máy chủ cơ sở dữ liệu**:

- **Mô hình hóa trực quan:** ERD Vật lý, ERD Khái niệm (ký hiệu Chân chim & Chen kèm sửa nhãn quan hệ trực tiếp), Sơ đồ lớp UML, Phụ thuộc giữa các bảng.
- **Tác động & Luồng dữ liệu:** **Cây Xoá dây chuyền** (`CASCADE` / `RESTRICT` / `SET NULL` + tự phát hiện xoá mềm `deleted_at`), **Ma trận CRUD**, **Luồng truy cập (Sequence)**, **Sơ đồ DFD (Mức 0, 1, 2)** kèm trình biên tập tương tác, **Từ điển dữ liệu**.
- **Kiểm toán & Xuất báo cáo:** **Chẩn đoán Schema theo 10 luật** kèm gợi ý SQL/ORM sửa lỗi, **Truy vết DB↔Code (E04)** (cột, transaction, SQL động), và **9 định dạng xuất** (Mermaid, DBML, SQL, Graphviz DOT, JSON, PNG, SVG, Markdown, Word `.docx`).

### 3. Môi trường IDE Tích hợp & Trình xem tệp

- **Trình soạn thảo Monaco (`0.57.0`)**: Tích hợp LSP (`typescript-language-server`, `pyright`), Git Blame từng dòng, Dấu trang, Chia đôi, MultiBuffer, chế độ Vim và **Chia đôi `Giải mã` (`0-LLM`)** — bản sao ngữ nghĩa giải thích mã tiếng Việt/tiếng Anh tất định đồng bộ theo từng dòng mà không tốn LLM.
- **Công cụ phát triển (F16)**: Terminal tích hợp (`xterm.js` + `node-pty` + Bộ chọn tác vụ), Git (stage/unstage, Diff kèm ảnh hưởng tại con trỏ, stash, worktree, giải xung đột merge, review PR), Trình gỡ lỗi DAP (`js-debug`, `debugpy` + Truy vết Traceback), **Rule Studio (`ast-grep`)**, **Kiểm chứng Thay đổi 4 lớp**, **Cộng tác LAN (Yjs, tắt mặc định)** và Extension khai báo JSON.
- **Trình xem tệp đa định dạng**: Markdown (hỗ trợ Mermaid ngoại tuyến), Ảnh (SVG/PNG/WebP…), Bảng dữ liệu (CSV/TSV) và **Trình xem SQLite ngoài chỉ đọc** (`PRAGMA trusted_schema = OFF`).
- **Cá nhân hóa**: 10 chủ đề màu (6 tối + 4 sáng), 4 bộ phím tắt nền (NexGraph, VS Code, JetBrains, Sublime Text), 182 lệnh trong Bảng lệnh (`Ctrl+Shift+P` / `⌘⇧P`) và giao diện song ngữ (**Tiếng Việt** / **English**).

### 4. Trợ lý AI Nex & Độ phủ Ngôn ngữ

- **Sidecar đóng kèm (`OpenCode 2.6.7`, ghim SHA-256):** Chạy cô lập trong `<userData>/nex/`, chỉ nạp MCP cục bộ của NexGraph (`--file-guard strict`, `SourcePolicy`). Dùng ngay model miễn phí mặc định OpenCode Console, hoặc kết nối API key mã hóa trong OS `safeStorage` (OpenAI, Anthropic, Google, OpenRouter…), OAuth, **Ollama cục bộ**, endpoint HTTPS tương thích OpenAI, kèm thu âm **Voice Draft ngoại tuyến** (`faster-whisper` small INT8).
- **Chống ảo giác & Minh bạch ngữ cảnh:** Chip trích dẫn `file:line` bấm nhảy thẳng dòng mã, ngăn **Kiểm chứng nhận định (`ClaimDrawer`)** tự tách nhận định và cảnh báo điểm phản chứng, cùng **Vòng ngữ cảnh 8 lớp** hiển thị rõ lượng token từng thành phần.
- **Cơ chế phân quyền an toàn:** **Hỏi** và **Kế hoạch** hoàn toàn chỉ đọc (gồm cả tác tử con `nexgraph_reader` cô lập 3 tầng). Chế độ **Sửa** luôn qua cổng duyệt diff (`ApprovalGate`) kèm **hoàn tác chọn lọc theo từng hunk** (`CheckpointStore`, bảo toàn `CRLF`/`BOM` và chống TOCTOU).

<details>
<summary><strong>Danh sách Ngôn ngữ hỗ trợ (~40 ngôn ngữ qua Tree-sitter, SCIP &amp; Pipeline kết hợp)</strong></summary>

| Nhóm | Ngôn ngữ | Khả năng phân tích |
|---|---|---|
| **Pipeline kết hợp cốt lõi** | TypeScript, JavaScript, Python, C#, Dart (Flutter) | Trích xuất AST/kiểu/lời gọi ghi trực tiếp SQLite, tuyến HTTP, lược đồ ORM/SQL, màn hình UI, luồng, vùng ảnh hưởng, taint & structural delta |
| **Bộ phân giải chuyên sâu M5** | Java, Kotlin, Go, PHP, Swift, Ruby, Rust | Bộ trích xuất chuyên biệt cho tuyến HTTP, lược đồ ORM/CSDL, điều hướng UI và phân tích manifest/lockfile |
| **Mở rộng (~40 ngôn ngữ)** | C, C++, Scala, Groovy, Lua, Zig, Elixir, Objective-C, Julia, OCaml, Common Lisp, Fortran, Verilog, Bash, PowerShell, SQL, HCL/Terraform, Solidity, VB.NET, Markdown, YAML, JSON, Robot Framework, tài liệu PDF/DOCX/XLSX | Trích xuất Tree-sitter tương thích Graphify, gom cụm cộng đồng (Leiden/Louvain), tìm kiếm FTS5 và liên kết tài liệu |

</details>

---

## Hình ảnh thực tế

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/showcase-overview.png" alt="Tổng quan dự án và Bản đồ chức năng xuyên 3 tầng">
      <p align="center"><sub><b>Tổng quan &amp; Chức năng xuyên tầng</b> — Điểm sức khỏe kiến trúc ngoại tuyến, độ phủ chỉ mục, phân bố ngôn ngữ và truy vết chức năng tới bảng DB.</sub></p>
    </td>
    <td width="50%">
      <img src="docs/assets/showcase-arch-delta.png" alt="So sánh 2 mốc Kiến trúc 3 cột">
      <p align="center"><sub><b>So sánh 2 mốc Kiến trúc 3 cột</b> — Đối chiếu <code>Trước | Thay đổi | Sau</code> giữa 2 mốc Git, phát hiện vòng phụ thuộc mới và biến động ký hiệu trong ~1,5 giây.</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/assets/showcase-database-cascade.png" alt="Bàn làm việc Cơ sở dữ liệu — Cây Xoá dây chuyền">
      <p align="center"><sub><b>Bàn làm việc CSDL Ngoại tuyến (11 chế độ)</b> — Phân tích xoá dây chuyền tĩnh (<code>CASCADE</code> / <code>RESTRICT</code> / <code>SET NULL</code> + phát hiện xoá mềm) không cần bật DB.</sub></p>
    </td>
    <td width="50%">
      <img src="docs/assets/showcase-nex-ai.png" alt="Monaco IDE và Trợ lý AI Nex kèm Kiểm chứng nhận định">
      <p align="center"><sub><b>Monaco IDE &amp; Trợ lý AI Nex</b> — Chip trích dẫn <code>tệp:dòng</code> bấm nhảy mã, ngăn Kiểm chứng nhận định và minh bạch ngữ cảnh 8 lớp.</sub></p>
    </td>
  </tr>
</table>

---

## Kiến trúc

NexGraph kiểm soát ranh giới phụ thuộc tự động trong CI (`pnpm rules:strict`) với **0 vòng phụ thuộc**, tách chặt giữa **Desktop 3 tầng** và **Engine Python 6 tầng một chiều**:

```mermaid
flowchart LR
    User["Lập trình viên"]
    ExtAI["Trợ lý AI ngoài (Claude Code, Cursor, VS Code, Codex, Gemini)"]
    Repo[("Thư mục mã nguồn & Git cục bộ")]

    subgraph Desktop["NexGraph Desktop (Electron + React + Monaco)"]
        Renderer["Renderer (React 19, TypeScript, Vite)<br/>16 thẻ ViewShell · Monaco IDE · xterm.js · Webview nxpage:// · Giao diện Nex"]
        Main["Electron Main & Preload (Cổng bảo mật IPC)<br/>project-fs (O_NOFOLLOW) · safeStorage · nxpage:// (0-CDN) · ApprovalGate<br/>LSP · DAP · node-pty · Git CLI · Cộng tác LAN (Yjs)"]
        Renderer <-->|"Preload IPC kiểm soát kiểu"| Main
    end

    subgraph Sidecar["Runtime AI Cô lập (Tuỳ chọn)"]
        Nex["Sidecar Nex (OpenCode 2.6.7, ghim SHA-256)<br/>127.0.0.1 Basic Auth · nexgraph-shell-env · nexgraph-subagent-guard"]
    end

    subgraph Engine["nexgraph-engine (Python 3.12 · 6 Tầng một chiều)"]
        API["FastAPI /v1 (127.0.0.1 + Bearer + Host Guard)"]
        MCP["FastMCP (47 Công cụ · 48 --global · 6 Tài nguyên)"]
        Core["Pipeline kết hợp (Tree-sitter + SCIP + Bộ phân giải M5)<br/>Phân tích (Kiến trúc, C4, CSDL, Luồng, Impact, Lịch sử, Xuất)"]
        DB[("SQLite (PRAGMA trusted_schema = OFF)<br/>Graph v14 · App v9 · Global v2 · Semantic v2")]
        API --> Core --> DB
        MCP --> Core
    end

    User --> Renderer
    Main <-->|"HTTP Bearer / SSE"| API
    Main <-->|"HTTP Basic / SSE + ApprovalGate"| Nex
    Nex -->|"MCP stdio (--file-guard strict)"| MCP
    ExtAI <-->|"MCP stdio / Streamable HTTP (X-API-Key)"| MCP
    Main <--> Repo
    Core -->|"Đọc mã nguồn & Git chỉ đọc"| Repo
```

Xem chi tiết tại [docs/architecture.md](docs/architecture.md), [docs/data-model.md](docs/data-model.md) và [docs/module-boundaries.md](docs/module-boundaries.md).

---

## Bảo mật & Quyền riêng tư

| Tầng | Cam kết mặc định |
|---|---|
| **Không Telemetry** | Không thu thập thống kê hay đồng bộ ngầm lên cloud. Mã nguồn chỉ rời máy khi người dùng chủ động gửi câu hỏi tới nhà cung cấp AI đã chọn. |
| **Gia cố SQLite** | Mọi kết nối bật `PRAGMA trusted_schema = OFF` và `PRAGMA foreign_keys = ON`, từ chối tệp DB/WAL dạng symlink và kiểm định chặt UUID/hash khi mở kho lạ. |
| **Tệp tin & Chống TOCTOU** | Mọi truy cập tệp qua `resolveInside` / `isProtectedRel` (`O_NOFOLLOW`), chặn `.env*`, `.git/hooks/*`, tệp khoá và symlink lơ lửng; ghi tệp kiểm lại inode/hash và giữ nguyên `LF`/`CRLF`/`BOM`. |
| **CSP `nxpage://` 0-CDN** | Trang đồ thị nhúng đóng gói sẵn `vis-network`, `d3`, `mermaid` cục bộ trong `_libs/`, kèm tiêu đề `Content-Security-Policy` chặn mọi gọi mạng và CDN ngoài. |
| **Cô lập AI & Bí mật** | API key mã hoá bằng OS `safeStorage` (Windows DPAPI / macOS Keychain). Quyền chạy lệnh (`allowCommands`) **tắt mặc định**, duyệt từng lệnh và lọc sạch env bí mật qua `nexgraph-shell-env.js`. |
| **Chuỗi cung ứng Apache-2.0 sạch** | Kiểm tra tự động trên CI (`check-licenses.mjs`), gồm pipeline build FFmpeg/PyAV thuần LGPL (`build-av-lgpl.mjs`), không phụ thuộc GPL/AGPL/SSPL. |

---

## Bắt đầu nhanh

### Cách 1 — Tải bộ cài đóng gói sẵn

Tải bộ cài mới nhất cho **Windows x64 (`.exe`)** hoặc **macOS arm64 (`.dmg`)** tại **[GitHub Releases](https://github.com/twotnguyen/nexgraph/releases)**.

### Cách 2 — Chạy từ mã nguồn

**Yêu cầu môi trường:**
- **Git**
- **Node.js** `>= 22.19.0` (khuyến nghị Node.js 24)
- **pnpm** `11.24.0`
- **uv** (tự quản lý Python `3.12` và phụ thuộc cho Engine)

```bash
git clone https://github.com/twotnguyen/nexgraph.git
cd nexgraph
pnpm run setup:dev
pnpm dev
```

Khi thanh trạng thái báo **Engine: sẵn sàng**, bấm **Mở thư mục…** (hoặc kéo thả thư mục dự án vào cửa sổ) để lập chỉ mục và khám phá. Mọi góc nhìn kiến trúc, CSDL và IDE hoạt động ngay mà không cần tài khoản AI.

> **Xử lý sự cố & Đóng gói bộ cài:** Xem [docs/install-notes.md](docs/install-notes.md).

---

## Tích hợp MCP

NexGraph tích hợp máy chủ MCP (**47 công cụ** cho từng dự án, **48** khi bật `--global`, **1** công cụ gọn với `--compact-tools` và **6** tài nguyên `nexgraph://`) để trợ lý AI bên ngoài truy vấn trực tiếp đồ thị tri thức SQLite thay vì đọc quét tệp thô.

Trong ứng dụng, mở **Tổng quan dự án → Tích hợp trợ lý AI** để tự dò và kết nối chỉ bằng 1 cú nhấp cho **Claude Code, Cursor, VS Code, Codex CLI, Gemini CLI, OpenCode** và hơn 15 trợ lý khác — hoặc cấu hình stdio thủ công:

```json
{
  "mcpServers": {
    "nexgraph": {
      "command": "nexgraph-engine",
      "args": [
        "mcp",
        "--project", "/duong-dan/toi/du-an",
        "--data-dir", "/duong-dan/toi/nexgraph-data"
      ]
    }
  }
}
```

Dùng `--global --data-dir /duong-dan/toi/nexgraph-data` cho chế độ đa kho, hoặc bật **MCP qua HTTP (`127.0.0.1` + `X-API-Key`)** ngay trên màn hình Tổng quan dự án. Chi tiết tại [docs/install-notes.md](docs/install-notes.md) và [docs/ai-workbench.md](docs/ai-workbench.md).

---

## Phát triển & Kiểm thử

```bash
# Chạy nhanh kiểm thử theo diff trong lúc code
pnpm test:quick

# Chạy trọn bộ cổng kiểm thử (Engine pytest + ràng buộc SQLite + Desktop Vitest + typecheck + lint + rules + licenses)
pnpm test:full

# Từng cổng kiểm tra riêng lẻ
pnpm typecheck                       # Kiểm tra kiểu TypeScript (node, web, test)
pnpm lint                            # Ruff + Mypy (Python) & Biome --error-on-warnings (TS)
pnpm rules:strict                    # import-linter (6 tầng Engine) + dependency-cruiser (3 tầng Desktop)
node tools/ci/check-licenses.mjs     # Kiểm giấy phép (0 vi phạm AGPL/GPL/SSPL/PolyForm)

# Chạy trực tiếp pytest Engine và kiểm tra ràng buộc lược đồ SQLite
uv run --project engine --locked pytest engine/tests -q -n auto
uv run --project engine --locked python -X utf8 design/database/kiem_thu.py

# Kiểm thử E2E Electron bằng Playwright
pnpm --dir apps/desktop e2e --grep @critical
```

> Trên Windows PowerShell 5.1, xóa `PYTHONPATH` / `PYTHONHOME` (`$env:PYTHONPATH = $null; $env:PYTHONHOME = $null`) nếu máy cài nhiều bản Python. Xem thêm [docs/testing.md](docs/testing.md).

---

## Cấu trúc kho mã nguồn

| Đường dẫn | Vai trò |
|---|---|
| [`engine/`](engine/) | Python 3.12 · FastAPI · SQLite **Graph v14** (27 bảng/FTS), **App v9** (12 bảng), **Global v2** (2 bảng), **Semantic v2** · Pipeline kết hợp Tree-sitter/SCIP/M5 · Bộ phân tích CSDL 11 chế độ · Máy chủ FastMCP (47 công cụ · 48 `--global` · 6 tài nguyên) |
| [`apps/desktop/`](apps/desktop/) | Electron 44 · React 19 · Vite · Monaco 0.57 · 16 thẻ `ViewShell` · LSP/DAP/Git/Terminal/Cộng tác LAN/Extension · Trình xem `nxpage://` ngoại tuyến · Sidecar Nex (OpenCode 2.6.7) |
| [`packages/contracts/`](packages/contracts/) | Hợp đồng kiểu TypeScript dùng chung giữa Main, Preload và Renderer |
| [`design/`](design/) | Đặc tả lược đồ SQLite, bộ kiểm thử ràng buộc (`kiem_thu.py`), sơ đồ ERD/UML và bộ logo vector |
| [`tools/`](tools/) | Luật ranh giới module, kiểm giấy phép, build PyAV LGPL, bộ chạy test theo diff, tập eval và CI action |
| [`examples/`](examples/) | Extension khai báo JSON mẫu ([`examples/extension-sample/`](examples/extension-sample/)) |
| [`docs/`](docs/) | Tài liệu kỹ thuật sống về kiến trúc, mô hình dữ liệu, bảo mật AI, kiểm thử, cài đặt và phát hành |

---

## Tài liệu kỹ thuật

| Tài liệu | Nội dung |
|---|---|
| [Kiến trúc và luồng xử lý](docs/architecture.md) | Desktop 3 tầng + Engine Python 6 tầng, `ViewShell`, công cụ phát triển F16 và cô lập sidecar Nex |
| [Mô hình dữ liệu SQLite](docs/data-model.md) | Lược đồ Graph v14, App v9, Global v2, Semantic v2, công bố nguyên tử và bảo mật CSDL |
| [Ranh giới module](docs/module-boundaries.md) | Luật phụ thuộc tự động `import-linter` và `dependency-cruiser` |
| [Trợ lý AI Nex](docs/ai-workbench.md) | Nhà cung cấp AI, cơ chế đồng ý, bảo vệ chỉ đọc, `ApprovalGate`, hoàn tác hunk và lọc env shell |
| [Cài đặt, MCP & Git hook](docs/install-notes.md) | Thiết lập dev, đóng gói PyInstaller/Whisper/PyAV LGPL, nối MCP ngoài và Git hook |
| [Kiểm thử và CI](docs/testing.md) | Lệnh kiểm thử nhanh/đầy đủ, phân vùng E2E `@critical` và luồng GitHub Actions |
| [Quy trình phát hành](docs/release/runbook.md) | Gắn tag phiên bản, đóng gói/ký số đa nền tảng và nghiệm thu bộ cài |

---

## Đóng góp, Ghi công & Giấy phép

Mọi đóng góp, báo lỗi và đề xuất tính năng đều được hoan nghênh qua [GitHub Issues](https://github.com/twotnguyen/nexgraph/issues) và Pull Request. Trước khi mở PR, vui lòng chạy `pnpm test:full` để đảm bảo toàn bộ kiểm thử, kiểu, lint, ranh giới module và giấy phép đều đạt.

NexGraph trân trọng ghi nhận cộng đồng mã nguồn mở — bao gồm [Graphify](engine/third_party/graphify/UPSTREAM.md), [Monaco Editor](https://github.com/microsoft/monaco-editor), [OpenCode](https://github.com/anomalyco/opencode), [Tree-sitter](https://tree-sitter.github.io/), [ELK (`elkjs`)](https://github.com/kieler/elkjs), [Sigma.js](https://www.sigmajs.org/), [React Flow](https://reactflow.dev/) cùng các dự án được liệt kê đầy đủ trong [NOTICE](NOTICE) và [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).

Phát hành theo giấy phép **Apache License, Version 2.0**. Xem [LICENSE](LICENSE), [NOTICE](NOTICE), [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md), [LICENSES/EPL-2.0.txt](LICENSES/EPL-2.0.txt) và [LICENSES/MPL-2.0.txt](LICENSES/MPL-2.0.txt).
