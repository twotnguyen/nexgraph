---
status: accepted
date: 2026-11-26
updated: 2026-12-10
amends: 0001, 0018, 0023, 0025
amended_by: 0027, 0028, 0030
---
# Đóng băng Graphify ở 0.9.120 đến hết bảo vệ; mã NexGraph chỉ gọi Graphify qua một cổng; cải cách cấu trúc repo theo module

> **Cập nhật 2026-12-12:** Toàn bộ pha G và pha 0–4e đã hoàn tất từ 27/11 (13 PR #83–#95). Các cập nhật tiếp theo trên nền kiến trúc này: (1) nhánh thử nghiệm Code-OSS và job báo cáo tương ứng **đã bị gỡ hẳn ngày 08/12 (PR #174)**; (2) phụ thuộc AGPL-3.0 `tree-sitter-pascal` **đã bị gỡ ngày 09/12 (PR #177)** kèm cổng CI `tools/ci/check-licenses.mjs`; (3) `graph.sql` đã lên **v9** (19 bảng, bổ sung 4 bảng ERD) và `app.sql` đã lên **v4** (2 bảng), thêm luật `main-platform-khong-import-features` trong `.dependency-cruiser.cjs`; (4) ruleset `main-guard` giữ **6 check bắt buộc** trên PR (sau [ADR 0027](0027-ci-theo-tep-doi-va-dong-goi-sau-merge.md)), CI `main` chạy **12 job** (14 job trên tag `v*`). Nội dung dưới đây giữ nguyên bản quyết định và kiểm chứng 26–27/11.

Ngày 26/11/2026, nhóm rà soát cấu trúc thư mục để chuyển repo `nexgraph/` sang kiến trúc theo module, đồng thời chốt đóng băng phiên bản vendor Graphify tới hết đợt bảo vệ đồ án.

## Bối cảnh (số đo 26/11 trên `main` `e0d118d`)

**Graphify:**
- Vendor đang ở `0.9.112` (`c60eea0`). Upstream ra 8 bản trong 7 ngày (`0.9.112` → `0.9.120`).
- `0.9.115` vá **GHSA-g6c9-j4vm-mwq4**: khi lập chỉ mục repo lạ trên Windows, đường dẫn UNC trong `.sh` hoặc `gitdir:` có thể làm rò NetNTLMv2.
- `0.9.119–0.9.120` sửa phân giải lời gọi **Python** (tham số lambda, tham số hàm, import cục bộ trong hàm gán nhầm vào định nghĩa cùng tên ở mức module).
- Phân tích tĩnh: 101/101 tên mà `nexgraph_engine` import từ `graphify` giữ nguyên chữ ký từ `0.9.112` đến `0.9.120`; `LICENSE`, `LICENSE-MIT`, `NOTICE` không đổi.
- Graphify trước cải cách bị gọi rải rác tại **31 tệp ở 16 package** trong engine.

**Cấu trúc repo trước cải cách:**
- Desktop chia theo tầng kỹ thuật khiến một tính năng bị xé lẻ qua nhiều thư mục; `main/ipc.ts` dài 1.338 dòng với 73 import; `renderer/state/` trộn 57 tệp hook/store/tiện ích.
- Engine có 24 package ngang hàng và 5 vòng phụ thuộc (`index↔store`, `query↔store`, `index↔pipeline`, `index↔sources`, `flows↔query`).

## Quyết định

### A. Graphify

1. **Nâng một lần lên v0.9.120 (`16127eb30892f997d758efdd894e5e04264edbbb`), rồi đóng băng đến hết bảo vệ đồ án.** Mọi số đo thực nghiệm ghi rõ phiên bản đóng băng này.
2. **Sau khi đóng băng chỉ backport bản vá bảo mật** (theo GitHub Security Advisories hoặc kiểm toán bảo mật nội bộ). Mỗi tệp sửa có dòng đầu `# Modified by NexGraph contributors, 2026` (Apache-2.0 §4(b)) và được kê khai tại `engine/third_party/graphify/UPSTREAM.md`, `NOTICE` và `THIRD_PARTY_LICENSES.md`.
3. **Cổng duy nhất `engine/src/nexgraph_engine/adapters/graphify/`.** Chỉ package này được import `graphify`; phần còn lại của engine gọi qua cổng, nhóm theo năng lực (`extract`, `analysis`, `export`, `llm`, `security`, `ingest`, `serve`, `runner`).
4. **Test hợp đồng vendor & kiểm tra tự động:** pytest kiểm mọi tên cổng dùng từ `graphify` tồn tại và đúng chữ ký; `import-linter` chặn import `graphify` ngoài cổng.

### B. Cấu trúc repo theo module

```text
nexgraph/
├─ apps/desktop/            Electron app (main theo features, renderer theo features)
├─ engine/                  Python sidecar (chia tầng + adapters/graphify)
├─ packages/contracts/      @nexgraph/contracts: kiểu API engine + IPC dùng chung
├─ tools/                   Script CI, kiểm giấy phép, đo hiệu năng, đánh giá độ đúng
├─ docs/                    Tài liệu sản phẩm: srs, release, adr, benchmarks, hướng dẫn
└─ design/                  Lược đồ SQL thiết kế, kiểm thử CSDL, sơ đồ UML/ERD, mockup, logo
```

- **Desktop chia theo tính năng:** `src/main/{app,platform,features/<x>}` (mỗi feature có `register(ctx)` cho IPC) và `src/renderer/src/{app,features/<x>,shared/{ui,lib},i18n,styles}`.
- **Engine chia tầng:** `core` ← `storage` ← `indexing` ← `analysis` ← `pipeline` (điều phối) ← `interfaces` (`api`, `mcp`, `cli`, `hook_guard`). `adapters/graphify` chỉ phụ thuộc `core`. Gỡ toàn bộ 5 vòng phụ thuộc.
- **Luật phụ thuộc kiểm tự động trong CI (`pnpm rules:strict`):** `import-linter` (Python) và `dependency-cruiser` (TypeScript), chi tiết tại [docs/module-boundaries.md](../module-boundaries.md).

## Thực hiện pha G và pha 0–4e (27/11/2026)

**Đã xong toàn bộ** (13 PR #83–#95, `main` tại `85b8880`). Engine và desktop đều đạt **0 vi phạm** luật phụ thuộc. Các điều chỉnh kỹ thuật chính:
- **Pha 3b (renderer):** tách `shared/lib/workspaceTab.ts`, đổi tên `savedPromptsStore.ts` tránh xung đột hoa/thường trên macOS/Windows; thêm luật `renderer-shared-doc-lap` và `features-khong-import-app`.
- **Pha 4b (gỡ vòng engine):** chuyển `legacy_indexer` và `legacy_refresh` lên `pipeline/` để giữ nguyên ranh giới giao dịch; đồ thị trên 5 fixture × 2 chế độ giống hệt trước khi chuyển.
- **Pha 4c:** giữ điểm vào công khai `nexgraph_engine.cli` (module mỏng gọi `interfaces/cli.py`) cho desktop, Git hook và cấu hình MCP.
- **Pha 4d:** phân nhóm test theo kiến trúc (`core`, `storage`, `indexing`, `analysis`, `pipeline`, `adapters`, `interfaces`, `repo`, `e2e`).
- **Pha 4e:** bật `rules:strict` trong CI và gỡ vòng `main/features/git/repo.ts` ↔ `operations.ts`.

## Kiểm chứng nâng vendor 0.9.120 (PR #82, merge `399357e` ngày 27/11)

| Kiểm tra | Kết quả |
|---|---|
| Test engine (`pytest`) | **1.412 passed, 4 skipped** |
| Tương đương 11 công cụ MCP (`test_mcp_parity_graphify.py` + `test_mcp_graphify_view.py` + `test_vendor.py`) | **39 passed** |
| Test gốc Graphify (`-p conftest_known`) | **11.110 passed**, 224 skipped, 1 xfailed (2 test `test_serve_affected_seeds.py` do SDK `mcp` 1.30.0 kiểm schema trước handler, ghi nhận trong `KNOWN_FAILURES.txt`) |
| Đồ thị TypeScript (`apps/desktop/src`) | 3.749 nút, 11.344 cạnh (ổn định so với `0.9.112`) |
| Đồ thị Python (`nexgraph_engine`) | 2.070 nút; loại bỏ 10 cạnh gọi nhầm qua tham số/hàm cục bộ của `0.9.112` |

Lưu ý: sau đợt bảo mật `Gói C` (09/12/2026), tổng số tệp vendor có bản vá bảo mật đánh dấu `# Modified by NexGraph contributors, 2026` là **5 tệp** (`extract.py`, `detect.py`, `export.py`, `extractors/fortran.py`, `tree_html.py`), kê khai đầy đủ tại [UPSTREAM.md](../../engine/third_party/graphify/UPSTREAM.md), [NOTICE](../../NOTICE) và [THIRD_PARTY_LICENSES.md](../../THIRD_PARTY_LICENSES.md).
