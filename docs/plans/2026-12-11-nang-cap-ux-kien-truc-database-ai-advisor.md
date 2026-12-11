# Kế hoạch nâng cấp NexGraph: UX Toàn màn hình, Nhận diện Mô hình Code, Phân tích Database Schema (ERD) & AI Upgrade Advisor

- **Ngày lập kế hoạch:** 2026-12-11
- **Nhánh gốc tham chiếu:** `main` (`c54f57b`)
- **Mục tiêu:** Đặc tả kỹ thuật chi tiết, có thể giao trực tiếp cho kỹ sư triển khai thành PR trên Git mà không phải tự đoán kiến trúc, vị trí file, hợp đồng kiểu dữ liệu, migration CSDL hay điểm móc nối với hạ tầng Nex/Engine/IPC hiện có.

---

## Mục lục

1. [Tóm tắt phạm vi & Lộ trình chia PR](#1-tóm-tắt-phạm-vi--lộ-trình-chia-pr)
2. [Ràng buộc kiến trúc & Quy chuẩn bắt buộc của Repo](#2-ràng-buộc-kiến-trúc--quy-chuẩn-bắt-buộc-của-repo)
3. [Hạng mục P0: Chống crash Engine khi Windows chặn `_binding.pyd`](#3-hạng-mục-p0-chống-crash-engine-khi-windows-chặn-_bindingpyd)
4. [Hạng mục 1: Nâng cấp Màn hình Chào / Dự án (`ProjectsScreen`) toàn màn hình chuyên nghiệp](#4-hạng-mục-1-nâng-cấp-màn-hình-chào--dự-án-projectsscreen-toàn-màn-hình-chuyên-nghiệp)
5. [Hạng mục 2: Phát hiện & Hiển thị Mô hình Code (Architecture Pattern Detection)](#5-hạng-mục-2-phát-hiện--hiển-thị-mô-hình-code-architecture-pattern-detection)
6. [Hạng mục 3: Phân tích Database & Sơ đồ Schema kiểu `diagram-design` + Tính năng DB mở rộng](#6-hạng-mục-3-phân-tích-database--sơ-đồ-schema-kiểu-diagram-design--tính-năng-db-mở-rộng)
7. [Hạng mục 4: Gợi ý Nâng cấp Dự án theo Góc nhìn AI theo Từng Cấp độ](#7-hạng-mục-4-gợi-ý-nâng-cấp-dự-án-theo-góc-nhìn-ai-theo-từng-cấp-độ)
8. [Điểm tích hợp Workspace, Tiêu chuẩn UX & Checklist nghiệm thu PR](#8-điểm-tích-hợp-workspace-tiêu-chuẩn-ux--checklist-nghiệm-thu-pr)

---

## 1. Tóm tắt phạm vi & Lộ trình chia PR

Để chia người làm song song và giảm xung đột khi merge vào `main`, khuyến nghị tách thành **5 PR độc lập** theo đúng thứ tự phụ thuộc:

| Thứ tự / PR | Hạng mục | Phạm vi chính | Phụ thuộc |
|---|---|---|---|
| **PR-0 (P0 Blocker)** | Chống crash engine khi Windows Smart App Control chặn `_binding.pyd` | `engine` (`indexing/dart`, `indexing/index`, `interfaces/selftest`) | Không |
| **PR-1** | Nâng cấp trang Chào / Dự án (Ảnh 1) toàn màn hình, hỗ trợ Drag & Drop, Search/Filter | `apps/desktop` (`preload`, `ProjectsScreen`, `projects.css`, `i18n`, `App.tsx`) | Không (làm song song được) |
| **PR-2** | Phát hiện & hiển thị mô hình kiến trúc code khi mở dự án | `engine` (`analysis/arch`, `interfaces/api`, `interfaces/mcp`), `packages/contracts`, `apps/desktop` (`overview`, `workspace`, `architecture`) | Không (làm song song được) |
| **PR-3** | Đọc, phân tích Database & Canvas ERD kiểu `diagram-design` (Ảnh 2) + DB-to-Code | `engine` (`core/schema` v9, `indexing/db`, `analysis/db`, `analysis/export`, `interfaces/api`), `packages/contracts`, `apps/desktop` (`features/database`) | Nên tách riêng vì nâng schema SQLite v8→v9 |
| **PR-4** | Gợi ý nâng cấp dự án theo góc nhìn AI theo 3 cấp độ | `engine` (`analysis/advisor`, `interfaces/api`), `packages/contracts`, `apps/desktop` (`main/features/advisor`, `renderer/features/advisor`, `agent`) | Hưởng lợi từ PR-2 & PR-3 (có fallback nếu chưa có) |

---

## 2. Ràng buộc kiến trúc & Quy chuẩn bắt buộc của Repo

Mọi PR **bắt buộc** giữ xanh toàn bộ kiểm tra tự động hiện có của repo (`docs/module-boundaries.md`):

1. **Engine 6 tầng (`engine/pyproject.toml` → `[tool.importlinter]`):**
   - Chiều import một hướng: `interfaces` → `pipeline` → `analysis` → `indexing` → `storage` → `core`.
   - Không có vòng import giữa các subpackage trong cùng tầng (`engine/tests/repo/test_package_cycles.py`).
   - Chỉ `nexgraph_engine.adapters.graphify` được phép `import graphify` (`graphify-gateway`).
2. **Desktop 3 tầng (`apps/desktop/.dependency-cruiser.cjs`):**
   - Renderer: `app/` → `features/<x>/` → `shared/` + `i18n/`. Tuyệt đối không để `shared/` hoặc `features/` import ngược lên `app/`, và không tạo vòng giữa các `features/` (nếu cần dùng chung, đặt ở `shared/`).
   - Main: `app/` và `features/<x>/` dùng `platform/`, `platform/` không import ngược `features/`.
   - Preload chỉ dùng `@nexgraph/contracts`.
   - Mọi kênh IPC mới đăng ký ở `main/features/<x>/ipc.ts` qua `ctx.on` hoặc `ctx.onTrusted`, gọi trong `preload/index.ts`, khai báo kiểu ở `packages/contracts/src/api.ts`, và **cập nhật mock mặc định trong `apps/desktop/src/renderer/src/test-utils.ts`** (`installNexgraph`) để không làm gãy các test màn hình khác. Hợp đồng kênh được khoá bởi `apps/desktop/test/ipc-channels.test.ts`.
3. **Đa ngôn ngữ i18n (`apps/desktop/src/renderer/src/i18n/keys.test.ts`):**
   - **Mọi** chuỗi truyền vào `tr('...')` / `msg('...')` hoặc thêm vào `viStrings` (`strings.ts`) **phải có bản tiếng Anh** trong `uiEn` (`i18n/uiEn-*.ts` hoặc `strings.ts`).
4. **Bảo mật & `SourcePolicy`:**
   - Endpoint phục vụ AI/model phải đi qua `SourcePolicy` / `ModelGraph` (`X-NexGraph-Audience: model`) để loại trừ tệp nhạy cảm.
   - Đọc file `.sql`/`.prisma`/`.sqlite`/ORM trong dự án phải đi qua `safe_project_path` / `_resolve_contained`, chặn symlink và giới hạn kích thước tệp.
5. **CSS Guardrails (`apps/desktop/src/renderer/src/app/screens/layout-css.test.ts`):**
   - Giữ nguyên `.report-view td.mono { word-break: normal; }` và `@media (max-width: 1100px) { .tabs { flex-wrap: wrap; } }`.
   - Dùng biến màu từ `styles.css` (`--color-bg`, `--color-surface`, `--panel`, `--panel-raised`, `--color-text`, `--color-muted`, `--color-border`, `--blue`, `--teal`, `--violet`, `--green`, `--amber`, `--color-error-red`).

---

## 3. Hạng mục P0: Chống crash Engine khi Windows chặn `_binding.pyd`

### 3.1. Nguyên nhân gốc & Phạm vi thực tế
Khi kiểm tra môi trường thực tế `engine/.venv` trên Windows có **Application Control / Smart App Control**, đã xác nhận **7 gói** bị chặn nạp `_binding.pyd` với `ImportError: DLL load failed while importing _binding: An Application Control policy has blocked this file.`:
- `tree_sitter_dart` (gây crash ngay lúc khởi động engine vì `indexing/dart/extractor.py:13` import ở **top-level**, kéo theo chuỗi `interfaces/api/app.py` → `routes_changes.py` → `pipeline/job_manager.py` → `pipeline/legacy_indexer.py` → `indexing/dart/extractor.py`)
- `tree_sitter_commonlisp`, `tree_sitter_dm`, `tree_sitter_fortran`, `tree_sitter_ocaml`, `tree_sitter_scala`, `tree_sitter_vb_dotnet` (có thể gây lỗi khi quét/lập chỉ mục repo đa ngôn ngữ nếu không bắt `ImportError`/`OSError`).

### 3.2. Thiết kế sửa lỗi
1. **`engine/src/nexgraph_engine/indexing/dart/extractor.py`:**
   - Xoá `import tree_sitter_dart` và `from tree_sitter import ...` ở top-level (dòng 13–14); chuyển vào `if TYPE_CHECKING:` cho type hint `TsNode`.
   - Viết `_parser()` thực hiện lazy import `tree_sitter` và `tree_sitter_dart`.
   - Trong `extract_dart(...)`: bọc lời gọi `_parser()` bằng `try ... except (ImportError, OSError) as exc:` → trả về `FileExtraction(errors=[("extract", f"Không nạp được bộ phân tích Dart (bị chính sách hệ điều hành chặn hoặc thiếu thư viện): {exc}")])`. Không ném exception làm sập toàn tiến trình hay dừng các tệp ngôn ngữ khác.
2. **`engine/src/nexgraph_engine/indexing/index/discovery.py` & `generic.py` & `indexing/db/`:**
   - Trong `generic.py` (tại điểm gọi `extract(...)` và `_get_extractor`): bắt `(ImportError, OSError)` theo từng tệp ngôn ngữ ngoài `FULL_SUPPORT`, ghi lỗi mức tệp vào `loi_phan_tich` (loại `'extract'`), vẫn tạo nút `file` và tiếp tục lập chỉ mục phần còn lại của dự án.
   - Mọi extractor mới (như `tree_sitter_sql` cho Hạng mục 3) **bắt buộc dùng lazy import** bên trong hàm phân tích, kèm regex/tokenizer fallback khi `_binding.pyd` bị chặn.
3. **`engine/src/nexgraph_engine/interfaces/selftest.py`:**
   - Giữ cơ chế liệt kê `grammars` / `missing_grammars`, bổ sung `blocked_grammars` (nếu thông báo lỗi chứa `Application Control` / `DLL load failed`) để phục vụ chẩn đoán nhanh.

### 3.3. Kiểm thử PR-0
- `engine/tests/indexing/test_dart_extractor_lazy_import.py`:
  - Giả lập `builtins.__import__` ném `ImportError("DLL load failed while importing _binding: An Application Control policy has blocked this file.")` cho `tree_sitter_dart`.
  - Assert `import nexgraph_engine.interfaces.api.app` thành công.
  - Assert `extract_dart(...)` trả `FileExtraction` có `errors` hợp lệ và không raise.
  - Assert `generic.py` không sập job khi một ngôn ngữ như `fortran`/`scala` bị `ImportError` lúc extract.

---

## 4. Hạng mục 1: Nâng cấp Màn hình Chào / Dự án (`ProjectsScreen`) toàn màn hình chuyên nghiệp

### 4.1. Vấn đề hiện tại (Ảnh 1)
- `.welcome` (`welcome.css:22`) bị kẹt trong cột `max-width: 640px` giữa màn hình trống trải.
- Khi Engine chưa sẵn sàng hoặc gặp lỗi, người dùng chỉ thấy dòng mờ `Engine chưa sẵn sàng, vui lòng đợi…` mà không có thanh trạng thái chi tiết hoặc nút thao tác phục hồi ngay tại chỗ.
- Danh sách dự án gần đây thiếu ô tìm kiếm/lọc, thiếu thông tin ngữ cảnh, chưa hỗ trợ kéo-thả thư mục.

### 4.2. Thiết kế UX mới: Fullscreen Dual-Zone Hub

**Nguyên tắc CSS tách biệt:** Tạo class riêng `.projects-hub` trong `projects.css` thay thế phần layout hẹp cho `ProjectsScreen` (vẫn giữ `.welcome-page` cho `ProjectOverviewScreen`, `IndexingScreen`, `LargeProjectScreen` để không vỡ giao diện các màn kia).

```
┌────────────────────────────────────────────────────────────────────────────────────────┐
│ HERO HEADER (toàn chiều rộng, padding 20px 32px, border-bottom 1px)                    │
│  [Logo 40px]  Chào mừng đến NexGraph / Chào mừng trở lại NexGraph                      │
│               "Biến mã nguồn thành đồ thị để khám phá kiến trúc, DB và AI nâng cấp"   │
│  Phải: [● Engine: Sẵn sàng v0.2.0] [Git ✓] [Nex AI: Đã kết nối / Kết nối AI →]        │
├─────────────────────────────────┬──────────────────────────────────────────────────────┤
│ CỘT TRÁI (340px–380px)          │ CỘT PHẢI (1fr — chiếm phần lớn không gian)           │
│                                 │                                                      │
│ 1. KHỞI TẠO DỰ ÁN               │ 1. THANH CÔNG CỤ DỰ ÁN                               │
│  ┌───────────────────────────┐  │  [🔍 Tìm dự án theo tên hoặc đường dẫn…  Ctrl+F]     │
│  │ 📁 Mở thư mục…   Ctrl+K O │  │  Lọc: (Tất cả · N) (Đã index · N) (Chưa index · N)   │
│  │ Hoặc kéo & thả thư mục    │  │  Sắp xếp: [Gần đây ▾ | Tên A-Z]                      │
│  └───────────────────────────┘  │                                                      │
│  • 🌐 Mở từ URL… (GitHub/GitLab)│ 2. DỰ ÁN GẦN ĐÂY (Card Grid 2 cột responsive)        │
│    (Form clone inline mượt)     │  ┌───────────────────────┐ ┌──────────────────────┐ │
│  • ⚙️ Cài đặt        Ctrl+,     │  │ ● nexgraph            │ │ ○ shop-backend       │ │
│                                 │  │   d:/hoc_tap/nexgraph │ │   d:/work/shop-api   │ │
│ 2. TRẠNG THÁI ENGINE (khi lỗi/  │  │   Đã index · 11/12    │ │   Chưa lập chỉ mục   │ │
│    đang khởi động)              │  │   [Mở]      [⊕]  [×] │ │   [Quét ngay] [⊕][×] │ │
│  Alert Card rõ ràng + nút       │  └───────────────────────┘ └──────────────────────┘ │
│  [Khởi động lại engine]         │  *(Khi danh sách trống: Empty Guide 3 bước trực quan │
│                                 │    + CTA lớn "Mở thư mục dự án đầu tiên")*          │
│ 3. TỔNG QUAN NĂNG LỰC           │                                                      │
│  • Kiến trúc & Mô hình code     │ 3. GRAPH CHUNG (MULTI-REPO HUB)                      │
│  • Sơ đồ Database ERD           │  Region `aria-labelledby="global-heading"`           │
│  • Gợi ý Nâng cấp AI theo cấp   │  Checklist thành viên + nút [Xem chung (N đã chọn)]  │
│  • Trợ lý Nex & Phím tắt Ctrl+K │                                                      │
└─────────────────────────────────┴──────────────────────────────────────────────────────┘
```

### 4.3. Chi tiết kỹ thuật & Bảo toàn tương thích
1. **Drag & Drop an toàn với Electron 44 (`contextIsolation: true`):**
   - Trong Electron hiện đại, thuộc tính `File.path` trên DOM `File` đã bị ẩn; **bắt buộc** dùng `webUtils.getPathForFile(file)` của Electron trong `apps/desktop/src/preload/index.ts`:
     - Thêm `project.pathForFile(file: File): string` (gọi `webUtils.getPathForFile(file)` ở preload, khai báo trong `packages/contracts/src/api.ts`).
     - Khi user thả vào `.projects-hub`, gọi `pathForFile(dt.files[0])` rồi gọi `window.nexgraph.project.open(path)` (main `ProjectRegistry.open_project` đã có sẵn kiểm tra `is_dir()` và trả mã lỗi `bad_path` nếu kéo nhầm tệp).
   - Hiển thị lớp phủ dropzone trực quan (`data-dragging="true"`) khi kéo thư mục vào cửa sổ.
2. **Engine Readiness & Quick Status (`App.tsx` → `ProjectsScreen`):**
   - `App.tsx` truyền thêm `engineStatus={status}` và `onRestartEngine={() => void window.nexgraph.engine.restart()}` cho `ProjectsScreen` (giữ prop `engineReady` để test cũ gọi `<ProjectsScreen engineReady ... />` không gãy).
   - Khi `engineStatus.state === 'error'`, hiển thị alert banner ngay trong cột trái với thông điệp lỗi tóm tắt và nút `Khởi động lại engine`.
   - Khi `engineReady`, đọc nhẹ `engine.tools()` và `ai.getSettings()` (bắt lỗi im lặng nếu mock không trả) để hiển thị pill Git / Nex AI.
3. **Search, Filter & Sort cho Dự án gần đây:**
   - Dùng `fuzzy` / lọc không dấu theo `project.name` và `project.path` từ `apps/desktop/src/renderer/src/shared/lib/fuzzy.ts`.
   - Bộ lọc trạng thái: `all` / `indexed` (`last_indexed_at != null`) / `unindexed`.
   - Giữ đúng accessible role/name mà `ProjectsScreen.test.tsx` đang kiểm tra:
     - Nút `Mở thư mục…`, `Mở từ URL…`, `Cài đặt`
     - Heading `Dự án gần đây`, vùng `Graph chung` (`role="region"`), `<time dateTime=...>`, `Chưa lập chỉ mục`
     - Nút `Thêm {name} vào graph chung`, `Gỡ {name} khỏi danh sách`, `Gỡ {name} khỏi graph chung`, dialog `Gỡ dự án khỏi danh sách`.

### 4.4. Tệp sửa / tạo (PR-1)
- **Contracts & Preload:** `packages/contracts/src/api.ts`, `apps/desktop/src/preload/index.ts`, `apps/desktop/src/renderer/src/test-utils.ts` (`pathForFile`).
- **Renderer:**
  - `apps/desktop/src/renderer/src/App.tsx`
  - `apps/desktop/src/renderer/src/app/screens/ProjectsScreen.tsx`
  - `apps/desktop/src/renderer/src/app/screens/projects.css`
  - `apps/desktop/src/renderer/src/app/screens/projects/ProjectCard.tsx`, `SystemReadinessBar.tsx`, `ProjectsEmptyGuide.tsx`
  - `apps/desktop/src/renderer/src/i18n/strings.ts`, `uiEn-screens.ts`
- **Tests:** giữ xanh 100% `ProjectsScreen.test.tsx` + thêm test cho search/filter, drag-drop (`pathForFile`), engine error restart banner, empty guide.

---

## 5. Hạng mục 2: Phát hiện & Hiển thị Mô hình Code (Architecture Pattern Detection)

### 5.1. Nghiên cứu vị trí hiển thị tối ưu dựa trên luồng ứng dụng
Theo `apps/desktop/src/renderer/src/App.tsx`:
- Dự án mới mở: `ScanStep` → `IndexingScreen` → `"Bắt đầu khám phá"` (vào `WorkspaceScreen`) hoặc `"Quay lại"` (vào `ProjectOverviewScreen`).
- Dự án **đã lập chỉ mục** (`last_indexed_at != null`, dòng 188): **vào thẳng `WorkspaceScreen`**, bỏ qua màn Tổng quan!

Do đó, đặt hiển thị ở **3 điểm chạm liên thông nhau** để người dùng luôn thấy ngay khi mở dự án thành công dù vào theo đường nào:

1. **`WorkspaceHeader.tsx` (Điểm chạm tức thì khi vào Workspace):**
   - Ngay bên cạnh đường dẫn dự án (`.ws-path`), hiển thị **Architecture Pattern Chip** gọn (VD: `◫ Feature-based Modular` hoặc `◫ MVC` hoặc `◫ Clean Architecture`), kèm tooltip mô hình phụ nếu có.
   - Bấm vào chip mở **Architecture Pattern Popover**:
     - Tên mô hình chính + % độ tin cậy + tóm tắt 1-2 câu lý do.
     - Tag framework/kiến trúc phụ (VD: `Monorepo`, `Electron IPC`, `FastAPI`).
     - Bảng **Phân tầng thực tế** (tầng, số tệp, dòng chảy `A → B` và số cảnh báo vi phạm chiều phụ thuộc nếu có).
     - Nút nhanh: `"Mở bản đồ Kiến trúc"` (chuyển sang tab `arch`) & `"Hỏi Nex về kiến trúc"`.
2. **`ProjectOverviewScreen.tsx` (Điểm chạm tổng hợp khi xem Tổng quan dự án):**
   - Thêm **Architecture Identity Card** ngay dưới khối `Tình trạng đồ thị` (3 KPI):
     - Hiện tên mô hình lớn, độ tin cậy, tag công nghệ, và **Layer Stack Pills** (bấm vào từng tầng để vào thẳng `Workspace` tab `arch` với tầng đó được chọn/tô sáng).
3. **`ArchitectureCanvas.tsx` (Tương tác sâu trên sơ đồ khối):**
   - Thêm thanh **Lọc theo tầng mô hình** gọn ngay dưới `.breadcrumb`: bấm một tầng (VD `Interfaces`, `Analysis`, `Storage` hoặc `Controller`, `Service`, `Repository`) sẽ **tô sáng (highlight)** các `ArchBlock` chứa các tệp thuộc tầng đó và làm mờ nhẹ các khối còn lại.

### 5.2. Engine: Phân loại Mô hình Code (`analysis/arch/pattern.py`)

**Vị trí module:** `engine/src/nexgraph_engine/analysis/arch/pattern.py` (tầng `analysis`, chỉ import `storage` & `core` — kiểm tra bằng `pnpm rules:strict`).

#### Thuật toán chấm điểm kết hợp 4 tín hiệu thực tế (Deterministic, chạy <50ms trên SQLite):
1. **Tín hiệu Cấu trúc Thư mục (`tep.duong_dan_tuong_doi`):** ánh xạ phân đoạn thư mục vào các vai trò chuẩn:
   - `presentation`: `views`, `templates`, `pages`, `screens`, `widgets`, `ui`, `renderer`, `components`, `controllers`, `routes`, `routers`, `api`, `interfaces`, `handlers`
   - `application`: `services`, `usecases`, `use_cases`, `application`, `pipeline`, `workflows`, `handlers`
   - `domain`: `domain`, `entities`, `models`, `schemas`, `core`
   - `data`: `repositories`, `repo`, `dal`, `dao`, `storage`, `store`, `db`, `database`, `infrastructure`, `adapters`, `prisma`, `migrations`
   - `feature_slices`: nhận diện mẫu `features/<tên>/`, `modules/<tên>/`, `domains/<tên>/` có ≥ 2 slice lặp lại cấu trúc tương tự.
2. **Tín hiệu Tên & Loại Nút (`nut.loai_nut`, `nut.nhan`):**
   - Đếm mật độ hậu tố `*Controller`, `*Service`, `*Repository`, `*Dao`, `*ViewModel`, `*Bloc`, `*Cubit`, `*Provider`, `*UseCase`, `*Entity`, `*Router`, `NodeKind.ROUTE`, `NodeKind.SCREEN`, `NodeKind.WIDGET`, `NodeKind.TABLE`.
3. **Tín hiệu Chiều Phụ thuộc Thực tế (`canh` với `loai_canh IN ('IMPORTS', 'CALLS')`):**
   - Xây ma trận luồng cạnh giữa các vai trò tầng.
   - Phân biệt chính xác:
     - **Clean / Hexagonal Architecture**: có `domain` + `application` + `infrastructure`/`adapters`, đồng thời cạnh từ `infrastructure`/`application` hướng vào `domain`, tỉ lệ cạnh từ `domain` ra `infrastructure` ≈ 0 (nếu có cạnh ngược → ghi nhận là `is_violation = True`).
     - **Layered (N-Tier)**: luồng đi xuôi `Presentation/Controllers → Services/Application → Repositories/Data → Core`.
     - **MVC / MVT**: tồn tại `models` + `views`/`templates` + `controllers` (hoặc Django `models` + `views` + `urls`).
     - **MVVM / State-Driven UI**: `views`/`screens`/`widgets` + `viewmodels`/`bloc`/`cubit`/`providers`/`stores`.
     - **Feature-based Modular**: ≥ 40% tệp mã nguồn nằm trong `features/*` hoặc `modules/*` và các cạnh nội bộ slice > cạnh chéo slice.
4. **Tín hiệu Manifest & Multi-Process (`package.json`, `pnpm-workspace.yaml`, `pyproject.toml`, `pubspec.yaml`, `*.csproj`, `go.mod`, `Cargo.toml`):**
   - Bổ sung `secondary_tags` và `frameworks` (VD: `Monorepo`, `Electron Main/Preload/Renderer`, `React`, `FastAPI`, `NestJS`, `Flutter`, `Django`, `Spring Boot`).
   - Hỗ trợ dự án nhỏ/phi chuẩn: nếu điểm khớp cao nhất < ngưỡng tối thiểu, trả `primary_id: "modular_flat"` / `"script_or_library"` với `confidence: "low"` thay vì đoán bừa!

#### Hợp đồng JSON (`packages/contracts/src/graph-types.ts`):
```ts
export type ArchPatternConfidence = 'high' | 'medium' | 'low'

export interface ArchLayerSummary {
  id: string
  label: string
  role: string
  files: number
  symbols: number
  sample_paths: string[]
  block_ids: string[]
}

export interface ArchLayerFlow {
  from_layer: string
  to_layer: string
  edge_count: number
  is_violation: boolean
}

export interface ArchPattern {
  primary_id: string
  primary_name: string
  confidence: ArchPatternConfidence
  score: number
  summary: string
  secondary_tags: string[]
  frameworks: string[]
  layers: ArchLayerSummary[]
  layer_flows: ArchLayerFlow[]
  violations_count: number
  evidence: { label: string; path: string; reason: string }[]
}
```

### 5.3. API, MCP & IPC (PR-2)
- **Engine:**
  - `engine/src/nexgraph_engine/analysis/arch/pattern.py` (`detect_arch_pattern(conn, root, lang="vi")`)
  - `engine/src/nexgraph_engine/interfaces/api/routes_arch.py`: `GET /v1/projects/{project_id}/architecture/pattern?lang=vi|en` (qua `model_payload` để tôn trọng `SourcePolicy`).
  - `engine/src/nexgraph_engine/interfaces/mcp/tools_graph.py`: thêm tool `get_arch_pattern`.
- **Desktop:**
  - `packages/contracts/src/graph-types.ts`, `packages/contracts/src/api.ts`
  - `apps/desktop/src/main/platform/engine/api.ts`, `apps/desktop/src/main/features/graph/ipc.ts` (`graph:arch-pattern`)
  - `apps/desktop/src/preload/index.ts`, `apps/desktop/src/renderer/src/test-utils.ts`
  - `apps/desktop/src/renderer/src/features/architecture/ArchPatternBadge.tsx`, `ArchPatternCard.tsx`, `ArchitectureCanvas.tsx`
  - `apps/desktop/src/renderer/src/app/screens/ProjectOverviewScreen.tsx`, `WorkspaceHeader.tsx`, `WorkspaceScreen.tsx`
- **Kiểm thử:** `engine/tests/analysis/test_arch_pattern.py`, `engine/tests/interfaces/test_api_arch_pattern.py`, cập nhật `ProjectOverviewScreen.test.tsx`, `WorkspaceScreen.test.tsx`, `ArchPatternBadge.test.tsx`.

---

## 6. Hạng mục 3: Phân tích Database & Sơ đồ Schema kiểu `diagram-design` + Tính năng DB mở rộng

### 6.1. Đặc tả thiết kế thị giác tham chiếu `cathrynlavery/diagram-design` (Ảnh 2)
Bám sát mẫu `skills/diagram-design/assets/example-db-schema.html` trong `cathrynlavery/diagram-design` và Ảnh 2:

1. **Ngôn ngữ tạo hình Editorial Precision:**
   - Viền mảnh `1px solid`, `border-radius: 6px`, hệ khoảng cách `4px`, bỏ shadow nặng, font chữ rõ nét: monospace cho tên bảng `schema.table`, tên cột, kiểu dữ liệu, tên index và nhãn ràng buộc; sans-serif gọn cho chữ chú giải.
   - **Thẩm mỹ 2 chế độ:** mặc định ăn theo theme của NexGraph (Light/Dark), kèm nút gạt tức thì **"Diagram Paper (Sáng sắc nét)"** tái hiện đúng nền trắng ngà + nét mảnh tương phản cao như Ảnh 2 để đọc/chụp báo cáo.
2. **`DbTableNode` (Node bảng tùy biến trong React Flow):**
   - **Header (`34px`):** tên `schema.table` bên trái, badge `TABLE` / `VIEW` / `MODEL` bên phải. Nếu bảng có bất kỳ khóa ngoại `ON DELETE CASCADE` trỏ tới (`has_cascade_in = true`, giống `public.order_items` trong Ảnh 2), header mang tint cảnh báo đỏ nhạt tinh tế.
   - **Rows (`26px` / dòng cột):**
     - Trái: tên cột (`id`, `customer_id`, `email`...).
     - Giữa: Constraint Chips (`PK`, `FK`, `UQ`, `NN`).
     - Phải: kiểu dữ liệu (`uuid`, `text`, `numeric(12,2)`, `timestamptz`).
     - **Handle theo từng dòng cột:** gắn cặp `<Handle>` trái và phải ở đúng tọa độ `top = HEADER_H + rowIndex * ROW_H + ROW_H / 2` cho mọi cột (và fallback handle ở header khi cột bị thu gọn), giúp đường nối FK **chỉ thẳng từ dòng cột FK sang dòng cột PK/UQ**!
     - Nếu bảng > 8 cột (khi chế độ thu gọn bật), hiển thị hàng `+ N more columns` bấm để bung/thu gọn ngay và tự tính lại bố cục.
   - **Footer `INDEXES` (nếu có index):** vạch ngăn `1px`, tiêu đề nhỏ `INDEXES`, mỗi index 1 dòng `20px`.
3. **`DbSchemaGroupNode` (Khung nhóm Schema):**
   - Nhóm các bảng thuộc cùng `schema` (hoặc bounded context không phải `public` mặc định, VD `BILLING` bao quanh `billing.invoices` trong Ảnh 2; nếu có ≥ 2 schema thì nhóm tất cả theo schema).
   - Viền `1px dashed`, nền nhạt, nhãn schema chữ in hoa mono ở góc trên trái.
4. **`DbFkEdge` (Đường nối vuông góc Column-to-Column):**
   - Tuyến vuông góc bo góc nhẹ (`roundedPath`), tự chọn handle trái/phải theo vị trí tương đối giữa bảng nguồn và bảng đích để đường không đi xuyên qua thân bảng.
   - Mã hóa màu hành vi xóa (`ON DELETE`) giống hệt Ảnh 2:
     - **`ON DELETE CASCADE`:** nét màu đỏ san hô (`--color-error-red` / `#d9483b`), dày `1.8px`, badge chữ đỏ `ON DELETE CASCADE`.
     - **`ON DELETE RESTRICT` / `NO ACTION`:** nét mảnh màu trung tính (`1.4px`), badge chữ xám `ON DELETE RESTRICT`.
     - **`ON DELETE SET NULL` / `SET DEFAULT`:** nét đứt (`stroke-dasharray: 5 3`), màu hổ phách (`--amber`).
5. **`DbLegendBar` (Thanh chú giải đáy canvas):**
   - `□ Table` · `┄ Schema group` · `PK Constraint chip` · `─── Foreign key (column-to-column)` · `─── Destructive delete (CASCADE)` (kèm `┄ ON DELETE SET NULL`).

### 6.2. Bố cục ELK phân cấp với kích thước động (`features/database/dbElkLayout.ts`)
Không dùng lại nguyên bản `elkLayoutService.ts` (vì file đó fix cứng `BOX_W × BOX_H` phẳng). Tạo `dbElkLayout.ts` chạy qua `elk.worker.ts` với:
1. **Tính kích thước chính xác trước khi chạy ELK:**
   - `tableWidth = clamp(max(headerLen, maxColName + chips + typeLen), 250, 360)`
   - `tableHeight = HEADER_H + visibleCols.length * ROW_H + (collapsedCount > 0 ? MORE_ROW_H : 0) + (indexes.length > 0 ? INDEX_HEADER_H + indexes.length * INDEX_ROW_H : 0)`
2. **Compound Schema Group Nodes trong ELK:**
   - Với mỗi schema có nhóm, tạo node cha `group:<schema>` với `layoutOptions: { 'elk.padding': '[top=40,left=24,bottom=24,right=24]' }` chứa `children` là các bảng thuộc schema đó; đặt `'elk.hierarchyHandling': 'INCLUDE_CHILDREN'` ở root.
3. **Fallback khi nhiều FK giữa cùng 2 bảng:** tách offset kênh đường đi (port offset / parallel edge spacing `'elk.spacing.edgeEdge': '18'`) để các nhãn `ON DELETE ...` không đè lên nhau.

### 6.3. Engine: Trích xuất đa nguồn + SQLite Schema v9 + DB-to-Code Lineage

#### A. Nâng cấp SQLite `graph.db` từ v8 → v9 (`core/schema/`)
- **`engine/src/nexgraph_engine/core/schema/graph.sql`:** đặt `PRAGMA user_version = 9;` và thêm 4 bảng:
  ```sql
  CREATE TABLE db_bang (
      ma_bang       INTEGER PRIMARY KEY,
      ma_nut        INTEGER REFERENCES nut (ma_nut) ON DELETE SET NULL,
      schema_ten    TEXT    NOT NULL DEFAULT 'public',
      ten_bang      TEXT    NOT NULL,
      ten_day_du    TEXT    NOT NULL UNIQUE,
      loai          TEXT    NOT NULL CHECK (loai IN ('table', 'view', 'collection')),
      nguon         TEXT    NOT NULL CHECK (nguon IN ('sql', 'prisma', 'orm', 'sqlite', 'postgres')),
      mo_ta         TEXT,
      ma_tep        INTEGER REFERENCES tep (ma_tep) ON DELETE CASCADE,
      dong_bat_dau  INTEGER,
      dong_ket_thuc INTEGER
  );
  CREATE TABLE db_cot (
      ma_cot       INTEGER PRIMARY KEY,
      ma_bang      INTEGER NOT NULL REFERENCES db_bang (ma_bang) ON DELETE CASCADE,
      ten_cot      TEXT    NOT NULL,
      kieu_du_lieu TEXT    NOT NULL DEFAULT 'unknown',
      is_pk        INTEGER NOT NULL DEFAULT 0 CHECK (is_pk IN (0, 1)),
      is_fk        INTEGER NOT NULL DEFAULT 0 CHECK (is_fk IN (0, 1)),
      is_unique    INTEGER NOT NULL DEFAULT 0 CHECK (is_unique IN (0, 1)),
      is_nullable  INTEGER NOT NULL DEFAULT 1 CHECK (is_nullable IN (0, 1)),
      mac_dinh     TEXT,
      thu_tu       INTEGER NOT NULL DEFAULT 0,
      UNIQUE (ma_bang, ten_cot)
  );
  CREATE TABLE db_khoa_ngoai (
      ma_fk         INTEGER PRIMARY KEY,
      ma_cot_nguon  INTEGER NOT NULL REFERENCES db_cot (ma_cot) ON DELETE CASCADE,
      ma_cot_dich   INTEGER NOT NULL REFERENCES db_cot (ma_cot) ON DELETE CASCADE,
      ten_rang_buoc TEXT,
      on_delete     TEXT    NOT NULL DEFAULT 'NO ACTION',
      on_update     TEXT    NOT NULL DEFAULT 'NO ACTION',
      ma_tep        INTEGER REFERENCES tep (ma_tep) ON DELETE CASCADE,
      dong          INTEGER
  );
  CREATE TABLE db_chi_muc (
      ma_chi_muc INTEGER PRIMARY KEY,
      ma_bang    INTEGER NOT NULL REFERENCES db_bang (ma_bang) ON DELETE CASCADE,
      ten_chi_muc TEXT   NOT NULL,
      is_unique  INTEGER NOT NULL DEFAULT 0 CHECK (is_unique IN (0, 1)),
      cot_json   TEXT    NOT NULL DEFAULT '[]'
  );
  ```
- **`engine/src/nexgraph_engine/core/schema/migrate_8_to_9.sql`:** tạo 4 bảng trên bằng `CREATE TABLE IF NOT EXISTS`, cập nhật `UPDATE du_an SET phien_ban_schema = 9; PRAGMA user_version = 9;`.
- **`engine/src/nexgraph_engine/core/schema/db.py`:** đặt `GRAPH_SCHEMA_VERSION = 9`.
- **Lưu ý tương thích dự án cũ v8:** `ProjectRegistry.open_project` mở `graph.db` với `read_only=False`, tự động chạy `_migrate` v8→v9 ngay khi mở dự án. Trong `routes_db.py`, nếu `db_bang` rỗng trong khi dự án đã có tệp `.sql`/`.prisma` hoặc ORM trong `tep`, trả `status: 'needs_reindex'` để UI hiện nút **"Index lại để phân tích Database Schema"**. Cập nhật các test ghim version cũ (`engine/tests/core/test_schema.py`, `tests/storage/test_h04_db_security.py`, `tests/interfaces/test_api_errors.py`, `tests/analysis/test_semantic.py`).

#### B. Pipeline trích xuất Schema (`engine/src/nexgraph_engine/indexing/db/`)
1. **Phát hiện tệp (`indexing/index/discovery.py`):**
   - Bổ sung `.prisma` (ngôn ngữ `'prisma'`) vào `discovery.py` để các tệp Prisma schema luôn được phát hiện và lập chỉ mục mặc định.
   - Bổ sung danh sách tệp `.sqlite` / `.sqlite3` / `.db` (ngoài `.nexgraph/`) làm nguồn tùy chọn chỉ đọc trong `discovery` / `db/sqlite_introspect.py`.
2. **Các bộ phân tích (`indexing/db/`):**
   - `sql_ddl.py`: đọc `.sql` DDL & thư mục migrations (sắp xếp theo tên phiên bản để áp `CREATE TABLE` → `ALTER TABLE ADD COLUMN / ADD CONSTRAINT` → `CREATE INDEX` → `CREATE VIEW`). Dùng lazy import `tree_sitter_sql` + SQL DDL parser fallback để chịu được trường hợp `tree_sitter_sql` bị chặn.
   - `orm_extractors.py`:
     - **Prisma:** `model`, `@@map`, `@@schema`, `@id`, `@unique`, `@relation(fields, references, onDelete)`, `@@index`.
     - **TS/JS:** Drizzle (`pgTable`/`mysqlTable`/`sqliteTable`, `.references(..., { onDelete })`), TypeORM (`@Entity`, `@Column`, `@PrimaryGeneratedColumn`, `@ManyToOne`, `@JoinColumn`, `@Index`), Sequelize/Knex.
     - **Python:** SQLAlchemy (`__tablename__`, `Column`/`mapped_column`, `ForeignKey(..., ondelete=...)`, `Index`), Django (`models.Model`, `ForeignKey(..., on_delete=...)`), Alembic (`op.create_table`, `op.create_foreign_key`).
     - **C# / Dart:** EF Core (`[Table]`, `DbSet<>`, `[Key]`, `HasForeignKey`, `OnDelete`), Drift (`extends Table`).
   - `sqlite_introspect.py`: mở tệp SQLite trong dự án qua `safe_project_path` + URI `?mode=ro` + `PRAGMA trusted_schema = OFF`, đọc `sqlite_master`, `table_xinfo`, `foreign_key_list`, `index_list`, `index_info`.
   - `postgres_schema.py` (mở rộng `extra_sources.py`): nâng cấp `introspect_postgres(dsn)` lấy đủ cột, kiểu, PK/UQ/NN, FK + `delete_rule`, và index.
   - `code_links.py`: nối cạnh `REFERENCES` từ nút class/function/method/route trong code tới `NodeKind.TABLE` (`subtype='orm_model' | 'reads_table' | 'writes_table' | 'migrates_table'`).
3. **Gắn vào Pipeline (`pipeline/`):** gọi bước tổng hợp DB schema trước khi `publish_stage` trong cả `legacy_indexer.py` và pipeline Graphify, và hỗ trợ cập nhật khi `refresh` chạm tệp SQL/ORM/Prisma.

#### C. API Engine & Tính năng DB mở rộng (`analysis/db/` + `interfaces/api/routes_db.py`)
1. `GET /v1/projects/{pid}/database/schema` → `DbSchemaGraph`
2. `GET /v1/projects/{pid}/database/table/{table_id}/usage` → `DbTableUsage` (ORM models, readers, writers, tests, **Cascade Delete Impact Simulation**)
3. `GET /v1/projects/{pid}/database/diagnostics` → `DbDiagnostic[]` (FK thiếu index, chuỗi `ON DELETE CASCADE` ≥ 2 bậc, bảng thiếu PK, bảng chưa được code tham chiếu, chu trình FK, xung đột SQL vs ORM)
4. `POST /v1/projects/{pid}/database/export-html` → xuất tệp HTML/SVG self-contained theo đúng chuẩn `cathrynlavery/diagram-design` (cùng tùy chọn xuất Mermaid `erDiagram` / SQL DDL).

#### D. Hợp đồng TypeScript (`packages/contracts/src/db-types.ts`)
```ts
export type DbTableKind = 'table' | 'view' | 'collection'
export type DbSourceKind = 'sql' | 'prisma' | 'orm' | 'sqlite' | 'postgres'
export type DbReferentialAction = 'CASCADE' | 'RESTRICT' | 'SET NULL' | 'NO ACTION' | 'SET DEFAULT'

export interface DbColumn {
  id: string
  name: string
  data_type: string
  is_pk: boolean
  is_fk: boolean
  is_unique: boolean
  is_nullable: boolean
  default_value: string | null
  order: number
}

export interface DbIndex {
  name: string
  columns: string[]
  is_unique: boolean
}

export interface DbTable {
  id: string                 // `db:<schema>.<table>`
  node_id: string | null     // id nút `NodeKind.TABLE` trong `nut` để mở Graph / Impact
  schema: string
  name: string
  full_name: string
  kind: DbTableKind
  source: DbSourceKind
  file: string | null
  line_start: number | null
  line_end: number | null
  description: string | null
  columns: DbColumn[]
  indexes: DbIndex[]
  has_cascade_in: boolean
}

export interface DbRelation {
  id: string
  source_table_id: string
  source_column_id: string
  source_column_name: string
  target_table_id: string
  target_column_id: string
  target_column_name: string
  constraint_name: string | null
  on_delete: DbReferentialAction
  on_update: DbReferentialAction
  file: string | null
  line: number | null
}

export interface DbSchemaGraph {
  status: 'ready' | 'empty' | 'needs_reindex'
  schemas: string[]
  tables: DbTable[]
  relations: DbRelation[]
  stats: {
    tables: number
    views: number
    columns: number
    foreign_keys: number
    cascade_edges: number
    sources_detected: DbSourceKind[]
  }
}

export interface DbDiagnostic {
  id: string
  severity: 'error' | 'warning' | 'info'
  rule: 'missing_fk_index' | 'deep_cascade_chain' | 'missing_primary_key' | 'unused_table' | 'fk_cycle' | 'schema_conflict'
  title: string
  detail: string
  table_id: string
  column_name?: string
  file: string | null
  line: number | null
}

export interface DbTableUsage {
  table: DbTable
  orm_models: { node_id: string; label: string; file: string | null; line: number | null }[]
  readers: { node_id: string; label: string; file: string | null; line: number | null }[]
  writers: { node_id: string; label: string; file: string | null; line: number | null }[]
  tests: { node_id: string; label: string; file: string | null; line: number | null }[]
  delete_impact: {
    cascades_to: { table_id: string; full_name: string; depth: number; via_column: string }[]
    blocked_by: { table_id: string; full_name: string; via_column: string }[]
    nullifies: { table_id: string; full_name: string; via_column: string }[]
  }
}
```

### 6.4. Desktop UI (`features/database/`) & Kiểm thử (PR-3)
- Thêm tab chính **`Cơ sở dữ liệu` (`database`)** vào `WorkspaceTab`, `MAIN_TABS`, `VIEW_TONE` (`'green'`), icon `database`, `ProjectOverviewScreen` (card xem kèm số bảng), `CommandPalette` (`view.database`).
- `DbTableInspector`: Drawer bên phải khi click bảng/FK với 3 tab con: **Cột & Mô phỏng Xóa (`CASCADE`/`RESTRICT`)**, **Mã nguồn & Ảnh hưởng (`DB ↔ Code`)**, **Chẩn đoán Schema**.
- Kiểm thử: `test_db_schema.py`, `test_db_analysis.py`, `test_api_db.py`, `test_schema.py` (v8→v9), `DatabaseView.test.tsx`.

---

## 7. Hạng mục 4: Gợi ý Nâng cấp Dự án theo Góc nhìn AI theo Từng Cấp độ

### 7.1. Kiến trúc Hybrid: Tín hiệu Thật từ Đồ thị + AI Synthesis qua `AccountService.generateOneShot()`
Để đảm bảo gợi ý có cơ sở dữ liệu thật, không bịa đường dẫn, và tận dụng hạ tầng Nex sẵn có:

1. **Lớp 1 — Engine Signal Aggregator (`engine/src/nexgraph_engine/analysis/advisor/signals.py`):**
   - Thu thập toàn bộ chỉ số định lượng từ `graph.db` (tôn trọng `ModelGraph` / `SourcePolicy` khi `for_model=True`):
     - `arch_pattern` (Hạng mục 2): số vi phạm chiều phụ thuộc tầng, độ gắn kết cộng đồng (`cohesion`).
     - `report` metrics: `god_nodes` (`degree` cao), `cycles` (vòng import), `gaps.isolated`, `ambiguous_edges`, `surprising` connections.
     - `test_gaps`: các nút trung tâm / entrypoints của `flows` chưa có cạnh `TESTED_BY`.
     - `code_hotspots`: tệp/hàm kích thước lớn (`line_end - line_start`), độ sâu callflow lớn.
     - `db_diagnostics` (Hạng mục 3): FK thiếu index, chuỗi cascade sâu, bảng cô lập.
   - Tính **Health Score (0–100)** theo 4 trục (`architecture`, `modularity`, `database`, `testing`) và sinh sẵn **Baseline Suggestions (tất định)** chia vào 3 cấp độ để người dùng **dùng được ngay cả khi offline / chưa kết nối AI**.

2. **Lớp 2 — AI Deep Synthesis ở Main (`apps/desktop/src/main/features/advisor/service.ts`):**
   - **Tái sử dụng `AccountService.generateOneShot({ system, user, signal })`** (cùng cơ chế `semantic-models.ts:28` đã ổn định — tự động hỗ trợ OpenCode miễn phí, API key, OAuth, Ollama và Custom Provider, chạy 1 lượt không tool ghi file!).
   - Main lấy `AdvisorSignals` + context pack giới hạn từ `api().forModel()` (đảm bảo **không bao giờ rò rỉ tệp loại trừ trong `SourcePolicy`**), yêu cầu AI trả về JSON theo 3 cấp độ.
   - **Xác thực Citations chống bịa đặt:** đối chiếu mọi `file:line` và `node_id` trong phản hồi AI với đồ thị qua `api().locate` / `api().getNode` (tương tự `main/features/agent/citations.ts`); giữ cờ `verified: boolean` trên mỗi evidence chip.
   - **Lưu trữ bền (`<userData>/advisor/<project_id>.json`):** lưu bản phân tích gần nhất kèm `commit_sha` / `indexed_at` và trạng thái người dùng đánh dấu (`open` | `done` | `dismissed`) để không tốn lại token khi mở lại tab.

### 7.2. Phân loại 3 Cấp độ Nâng cấp rõ ràng
- **Cấp độ 1 — Nền tảng & Vệ sinh mã nguồn (Quick Wins · Rủi ro thấp):** xử lý điểm cô lập, test gap cho entrypoint/hàm quan trọng, sửa lỗi parse, bổ sung index cho khóa ngoại DB bị thiếu.
- **Cấp độ 2 — Cấu trúc, Coupling & Hiệu năng (Structural · Trung bình):** gỡ vòng import (`cycles`), tách God Node có degree cao, sửa các chỗ gọi vượt tầng kiến trúc, tối ưu chuỗi `ON DELETE CASCADE` sâu.
- **Cấp độ 3 — Kiến trúc, Bảo mật & Mở rộng dài hạn (Strategic · Chuyên sâu):** tái cấu trúc ranh giới domain/module (theo mô hình phát hiện ở Hạng mục 2), tách dịch vụ/worker cho luồng nặng, chuẩn hóa schema & chiến lược mở rộng dài hạn.

### 7.3. Hợp đồng TypeScript (`packages/contracts/src/advisor-types.ts`)
```ts
export type UpgradeTier = 1 | 2 | 3
export type UpgradePriority = 'P0' | 'P1' | 'P2'
export type UpgradeEffort = 'S' | 'M' | 'L'
export type UpgradeStatus = 'open' | 'done' | 'dismissed'

export interface UpgradeEvidence {
  label: string
  node_id?: string | null
  file?: string | null
  line?: number | null
  verified: boolean
}

export interface UpgradeSuggestion {
  id: string
  tier: UpgradeTier
  source: 'graph_rule' | 'ai_nex'
  category: 'architecture' | 'modularity' | 'database' | 'testing' | 'performance' | 'security'
  priority: UpgradePriority
  effort: UpgradeEffort
  title: string
  problem: string
  recommendation: string
  steps: string[]
  expected_impact: string
  evidence: UpgradeEvidence[]
  status: UpgradeStatus
}

export interface AdvisorHealth {
  overall_score: number
  axes: {
    architecture: number
    modularity: number
    database: number | null   // null nếu dự án không có DB
    testing: number
  }
  metrics: {
    god_nodes: number
    cycles: number
    isolated_nodes: number
    layer_violations: number
    test_gaps: number
    db_issues: number
  }
}

export interface AdvisorReport {
  project_id: string
  scope: string               // 'all' | 'com:<id>' | 'dir:<path>'
  index_commit: string | null
  indexed_at: number | null
  generated_at: number
  model_label: string | null
  stale_against_graph: boolean
  health: AdvisorHealth
  suggestions: UpgradeSuggestion[]
}
```

### 7.4. Giao diện & Tích hợp 1-Click với Nex Agent (`features/advisor/`)
- Thêm tab **`Nâng cấp` (`upgrades`)** trên `WorkspaceTabBar` (tone `'violet'`, icon `spark`) và thẻ mở nhanh trên `ProjectOverviewScreen.tsx` + banner dẫn từ `ReportView.tsx`.
- **Nối trực tiếp với `AgentPanel` qua `askNex` mở rộng:**
  - Hiện tại `useWorkspaceDockAndTasks.ts:70` có `askNex(text)` chỉ truyền `{ text, nonce }`. Mở rộng nhẹ thành `askNex(text, { mode?: AgentMode })` và `AgentPanel` chuyển sang chế độ tương ứng (`ask` / `plan` / `edit`) khi nhận request.
  - Bổ sung `AgentContextItem` trong `packages/contracts/src/agent-types.ts`:
    `| { kind: 'database'; tableId: string; label?: string }`
    `| { kind: 'advisor'; suggestionId: string; label?: string }`
  - Trên mỗi thẻ đề xuất ở `UpgradeAdvisorView.tsx`:
    - Bấm evidence chip → mở đúng `file:line` trong Monaco hoặc nhảy tới nút/bảng DB.
    - Bấm **`Lập kế hoạch với Nex`** → mở `AgentPanel` chế độ `plan` với prompt chi tiết của gợi ý đó.
    - Bấm **`Nhờ Nex thực hiện`** → mở `AgentPanel` chế độ `edit` (vẫn qua duyệt diff + checkpoint hoàn tác an toàn của NexGraph).

### 7.5. Kiểm thử PR-4
- `engine/tests/analysis/test_advisor_signals.py` & `test_api_advisor.py` (gồm test `SourcePolicy` với `for_model`).
- `apps/desktop/test/advisor-service.test.ts` (mock `AccountService.generateOneShot`, test JSON fallback, test citation verification, test abort & persistence).
- `apps/desktop/src/renderer/src/features/advisor/UpgradeAdvisorView.test.tsx`.

---

## 8. Điểm tích hợp Workspace, Tiêu chuẩn UX & Checklist nghiệm thu PR

### 8.1. Danh sách chính xác các tệp cần cập nhật đồng bộ khi thêm Tab Workspace (`database`, `upgrades`)
Để không sót chỗ nào làm gãy build/test khi thêm 2 tab chính:
1. `apps/desktop/src/renderer/src/shared/lib/workspaceTab.ts` (`WorkspaceTab`)
2. `apps/desktop/src/renderer/src/shared/ui/icons.tsx` (`PATHS` thêm icon `database`, cập nhật `VIEW_TONE`)
3. `apps/desktop/src/renderer/src/app/screens/workspace/types.ts` (`Tab`, `MAIN_TABS`, `tabLabels`)
4. `apps/desktop/src/renderer/src/app/screens/workspace/WorkspaceTabBar.tsx` & `workspace.css` (kiểm tra chiều rộng tab & giữ nguyên rule `@media (max-width: 1100px)` của `layout-css.test.ts`)
5. `apps/desktop/src/renderer/src/app/screens/workspace/WorkspaceMainViews.tsx`
6. `apps/desktop/src/renderer/src/app/screens/workspace/useWorkspaceCommands.ts` & `shared/lib/commands.ts` (`view.database`, `view.upgrades`, `host.onCommand`)
7. `apps/desktop/src/renderer/src/app/screens/ProjectOverviewScreen.tsx` (thẻ ở mục `Xem`)
8. `apps/desktop/src/renderer/src/i18n/strings.ts` & `uiEn-*.ts` (kiểm bằng `keys.test.ts`)
9. `apps/desktop/src/renderer/src/test-utils.ts` (mock đầy đủ API mới trong `installNexgraph`)

### 8.2. Tiêu chuẩn UX xuyên suốt
- **Zero Dead-End:** Mọi trạng thái trống (chưa có dự án, chưa có bảng DB, graph v8 cũ cần reindex, chưa cấu hình AI, engine lỗi DLL) đều giải thích ngắn gọn + có nút hành động 1-click.
- **Tối ưu hiệu năng:** Bố cục ELK chạy trong Web Worker; hỗ trợ thu gọn cột bảng lớn; tôn trọng `prefers-reduced-motion`.
- **Khả năng tiếp cận & Theme:** Đủ `aria-label`, điều hướng phím (`Escape`, `Tab`), kiểm tra hiển thị trên cả `light`, `dark`, `wu-light`, `wu-dark`.

### 8.3. Lệnh nghiệm thu bắt buộc trước khi merge PR
```sh
# 1. Luật ranh giới module (6 tầng engine + 3 tầng desktop + 0 vòng phụ thuộc)
pnpm rules:strict

# 2. Engine Python: test, lint, typecheck
uv run --project engine --locked pytest
pnpm lint:engine

# 3. Desktop: unit test (gồm ipc-channels, keys.test, layout-css, screens), typecheck, lint
pnpm test
pnpm typecheck
pnpm lint:desktop

# 4. Build production bundle
pnpm --filter @nexgraph/desktop build
```
