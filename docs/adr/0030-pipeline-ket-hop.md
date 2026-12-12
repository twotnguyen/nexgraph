---
status: accepted
date: 2026-12-08
updated: 2026-12-10
supersedes: một phần 0023 (đường mặc định cho ngôn ngữ hỗ trợ đầy đủ; giữ chế độ tương thích Graphify)
amends: 0018, 0023
---
# Pipeline kết hợp: đường lập chỉ mục của nhóm làm mặc định cho ngôn ngữ hỗ trợ đầy đủ; Graphify làm thư viện lõi và chế độ tương thích

> **Trạng thái triển khai (10–12/12/2026):** Toàn bộ Luồng P đã merge lên `main` ở PR #169 (`0df2c02`), đo xác nhận trên bộ cài chính thức **`v0.2.0-alpha.8`** (`46910255`) đạt **15/15 chỉ tiêu NFR trên macOS** (E5: `TS-L` index `99,24 s`, refresh `792,5 ms`, RAM đỉnh toàn cây `1.251,0 MiB / 1,22 GiB`, `stale = false`) và **13/15 NFR trên Windows 11 i3-9100** (RAM TS-L `462,0 MiB`, khớp 100% quy mô đồ thị macOS); PR #178/#180 tiếp tục vá ổn định `PageRebuilder` (`_ManualTimer`) cùng khoá ghi và dự án chỉ đọc. (Số liệu `v0.2.0-alpha.7` bên dưới giữ làm mốc đối chiếu lịch sử.)

Ngày 08/12/2026, sau khi phép đo đối chứng P0 xác nhận độ đúng trên TS/JS của đường lập chỉ mục do nhóm xây dựng không thua kém Graphify, toàn bộ Luồng P (P1–P7) đã được triển khai và kiểm chứng (PR #169).

## Bối cảnh

Sau [ADR 0023](./0023-graphify-nguyen-ban-ghi-vao-nexgraph.md), việc chạy trọn pipeline Graphify 0.9.120 nguyên bản làm mặc định rồi nạp `graph.json` vào `.nexgraph/graph.db` bộc lộ bốn vấn đề lớn:

1. **Hồi quy NFR tầng L nặng:** Trên `open-design` (`b4ec3109`, ~5.672 tệp mã nguồn), đường Graphify trượt ngưỡng cập nhật 1 tệp (`32,21 s` so với ngưỡng `< 2 s`; cập nhật no-op mất `215,04 s`), RAM đỉnh chạm/vượt `2 GB` (`1,96–2,42 GB` khi index và `1,94 GB` khi chỉ refresh 1 tệp do phải đọc/ghi `graph.json` `109,86 MB`), và phân mảnh thành `4.048` cụm liên kết.
2. **Đóng góp mã lõi:** Dù bộ lập chỉ mục, bộ phân giải liên tệp (`resolver.py`), CSDL SQLite, Vùng ảnh hưởng, Luồng, MCP và Kiến trúc do nhóm thiết kế, việc chạy trọn pipeline vendor làm mặc định khiến đường lập chỉ mục chính đi trong mã vendor.
3. **Lỗi ảnh hưởng chức năng Bắt buộc:**
   - Bộ lọc builtin gộp đa ngôn ngữ (`_LANGUAGE_BUILTIN_GLOBALS`) làm mất lời gọi tới hàm trùng tên builtin Python như `hash()` trên TS/JS.
   - Cảnh báo "Graph cũ" (`stale = true`) giả vĩnh viễn trên dynamic import do chèn bản ghi không tồn tại trên đĩa vào bảng `tep`.
   - MCP có hai nhánh (`graph.json` và SQLite) lệch hợp đồng, cùng lỗ hổng **H-03** ở 3 công cụ PR (`gh` thiếu `cwd`, nhận `repo` tuỳ ý, thiếu `--`).
   - `exclude` không lưu khi nạp `graph.json`, `memory.source_filter` hỏng với ID `<gid>#<kind>`, và mất cạnh chiều vào khi cập nhật tăng dần trên đường Graphify.
4. **Phát hiện bổ sung từ phép đo P0:** Đường nhóm cũ ước lượng `line_end` chỉ từ cạnh đi ra nên hàm lá mang `line_end = line_start`, làm `GET /changes` trả rỗng khi sửa thân hàm lá.

## Quyết định

Chuyển sang kiến trúc **pipeline kết hợp**, trong đó **SQLite (`.nexgraph/graph.db`) trở lại là nguồn sự thật cho các ngôn ngữ hỗ trợ đầy đủ**, còn Graphify giữ vai trò thư viện phân tích AST từng tệp, vẽ trang/xuất tệp và là đường chạy trọn pipeline cho ngôn ngữ ngoài `FULL_SUPPORT` hoặc khi bật chế độ tương thích:

1. **Định tuyến tự động và tuỳ chọn "Tương thích Graphify" (P1):**
   - Trong chế độ `auto` mặc định (`indexing/index/pipeline_state.py:124-193`): dự án có `pubspec.yaml` ở gốc (Dart/Flutter), không có mã ngoài, hoặc tệp thuộc tập ngôn ngữ hỗ trợ đầy đủ (`FULL_SUPPORT`: TypeScript, JavaScript, Python, C#, Dart — `indexing/index/discovery.py`) **chiếm đa số (`≥ 50%`)** → **mặc định chạy đường lập chỉ mục của nhóm**.
   - Dự án có ngôn ngữ ngoài `FULL_SUPPORT` chiếm đa số (`> 50%`, ví dụ Go, Rust, Java) → **tự động chạy trọn pipeline Graphify**.
   - Thêm tuỳ chọn lập chỉ mục **"Tương thích Graphify"** (`graphify_compat` / `graphifyCompat`) qua API và hộp thoại Tuỳ chọn lập chỉ mục; biến môi trường `NEXGRAPH_PIPELINE` (`legacy`/`graphify`) vẫn ép được cả hai chiều.
   - **Không bao giờ trộn nút/cạnh giữa hai đường** (do quy ước ID khác nhau: `<path>::<sym>#<kind>` vs `<gid>#<kind>`). Dự án lệch đường lập chỉ mục báo `stale = true`, `pipeline_mismatch = true` kèm đề nghị dựng lại; `POST /refresh` trả `skipped/pipeline_mismatch`.
2. **Dựng trang Sơ đồ, luồng gọi, trang Cây và `graph.json` từ SQLite (P2 & P3):**
   - Sau mỗi job lập chỉ mục đường nhóm, `analysis/export/run.py:write_pipeline_pages` gọi cầu nối `build_nx` một lần từ SQLite để ghi nguyên tử đủ 4 tệp trong `.nexgraph/`: `graph.json`, `graph.html`, `<project>-callflow.html` và `GRAPH_TREE.html`.
   - Sau `POST /refresh` trên đường nhóm, dựng lại trang chạy bất đồng bộ qua `pipeline/pages.py` (`PageRebuilder`, debounce `1,5 s`, chỉ đọc CSDL) để **không chặn ngưỡng cập nhật `< 2 s`**.
3. **Thống nhất hợp đồng MCP và vá bảo mật H-03 (P4):**
   - Dự án dựng bằng đường nhóm (`built_with_legacy`) luôn truy vấn nhánh SQLite, bảo đảm một hợp đồng duy nhất khớp `SERVER_INSTRUCTIONS`.
   - Cả 3 công cụ MCP về PR (`list_prs`, `get_pr_impact`, `triage_prs`) chuyển sang `analysis/prs/` của nhóm cho **cả hai đường**: chạy `gh` với `cwd = root`, xác minh `repo` khớp remote dự án, kiểm tên nhánh `base`, và chèn `--` trước tham số người dùng.
4. **Sửa lỗi độ đúng, độ mới và `line_end` không chạm mã vendor (P5 + ADR 0026):**
   - Tính `line_end` thực từ AST (TS/JS/Python/C#) trong `indexing/index/generic.py`.
   - Khôi phục lời gọi trần tới hàm trùng tên `_LANGUAGE_BUILTIN_GLOBALS` (như `hash`) trong `generic.py` khi khai báo/import trong dự án.
   - Lọc bản ghi ảo `ZERO_SHA` trong `real_file_records` (`indexing/index/source_state.py`).
   - Lưu `exclude` khi nạp `graph.json`, tra `memory.source_filter` qua bảng `nut`/`tep`, và giữ cạnh chiều vào khi cập nhật tăng dần trên đường Graphify.
5. **Phạm vi F10 "tương đương Graphify":**
   - Tiêu chí tương đương từng định dạng/tệp đầu ra với Graphify CLI (F10) chỉ áp dụng cho chế độ **"Tương thích Graphify"**. Ở đường mặc định, NexGraph cung cấp trọn bộ chức năng sản phẩm trên dữ liệu SQLite.

## Bằng chứng thực nghiệm (P0 trước sửa và P7 sau sửa)

### 1. Đối chiếu độ đúng (P0 `34d679a` và P7 `6adaf36`)

Dữ liệu thô: [p7-accuracy-summary.json](../benchmarks/data/p7-accuracy-summary.json) · tổng hợp: [2026-12-danh-gia.md](../benchmarks/2026-12-danh-gia.md).

| Tập dữ liệu (khớp dòng) | Đường nhóm P0 / **P7 mặc định** (Micro-F1 / Macro-F1, 5 loại) | Đường Graphify P0 (Micro-F1 / Macro-F1, 5 loại) | Chênh lệch `Δ` (`nhóm − Graphify`) | Kết luận |
| --- | :---: | :---: | :---: | --- |
| `ecommerce-backend-nestjs` (12 TS) | **0,9662 / 0,8740** (`call` F1 **0,9888**) | 0,9637 / 0,8717 (`call` F1 0,9773) | **`+0,0025` / `+0,0023`** | **ĐẠT** (khớp cặp: `Δ = 0,0000`) |
| `Bot_Albion_TNC` TS/TSX (3 tệp) | **1,0000 / 1,0000** (`18/0/0`) | 0,9474 / 0,9167 (`2 fp` callback) | **`+0,0526` / `+0,0833`** | **ĐẠT** |
| **Gộp toàn bộ TS/TSX (15 tệp)** | **0,9689 / 0,8741** | 0,9623 / 0,8679 | **`+0,0066` / `+0,0062`** | **ĐẠT** (`≥ −0,05`) |
| `Bot_Albion_TNC` toàn bộ (9 Py + 3 TS) | **0,9662** / 0,8431 (`test_file` Macro **0,9777**) | 0,9591 / **0,9184** (`test_file` Macro 0,9809) | `+0,0071` / `-0,0753` | Micro hơn; Macro kém do `test` mức symbol Python (`0,4615` vs `0,7500`) và 2 `import` theo `sys.path` |

### 2. Hiệu năng tầng L trên `open-design` (`b4ec3109`, M3 Pro 18 GB)

| Chỉ tiêu | Ngưỡng NFR | P0 mặc định cũ (`graphify`, `34d679a`) | **P7 mặc định mới (`6adaf36`, dev)** | **E5 bộ cài `v0.2.0-alpha.7`** |
| --- | --- | ---: | ---: | ---: |
| Lập chỉ mục lần đầu (`index`) | ≤ 600 s | 280,07 s | **87,97 s** | **93,65 s** |
| Cập nhật 1 tệp (`refresh`, trung vị) | **< 2 s** | 32,21 s (TRƯỢT) | **545,1 ms** (**ĐẠT**) | **586,2 ms** (**ĐẠT**) |
| Cập nhật không đổi gì (`refresh` no-op) | — | 215,04 s | **163,5 ms** | **193,5 ms** |
| Mở lại (`reopen` API, trung vị) | < 5 s | 222,3 ms | **200,5 ms** (**ĐẠT**) | **259,5 ms** *(lạnh PyInstaller: 638,9 ms)* |
| RAM đỉnh tổng cây lúc `index` | **< 2 GB** | 1.964,6 MB *(2,2–2,42 GB)* | **1.498,7 MB** (`1,46 GB`) | **1.217,4 MB** (`1,19 GB`) |
| RAM đỉnh tổng cây lúc `refresh` | < 2 GB | 1.944,1 MB | **412,4 MB** *(trang nền: 425 MB)* | **144,1 MB** *(trang nền: 327,1 MB)* |
| Cờ "Graph cũ" (`stale`) sau index & refresh | `false` | `true` (36 tệp ảo) | **`false` (0 tệp)** | **`false` (0 tệp)** |
| Quy mô & cụm liên kết | — | 6.627 tệp · 108.441 nút · 228.225 cạnh · 4.048 cụm | **5.644 tệp · 45.580 nút · 167.418 cạnh · 67 cụm** | Khớp P7 100% |

## Đã cân nhắc và loại

- **Giữ Graphify nguyên bản làm mặc định cho mọi ngôn ngữ (ADR 0023):** không giải quyết được nút thắt `graph.json` ~110 MB khi cập nhật tầng L (`32,2 s` và `~2 GB` RAM).
- **Phân nhánh đường lập chỉ mục theo số lượng tệp:** tạo hai định dạng ID khác nhau khi dự án vượt ngưỡng; không cần thiết khi đường nhóm đạt hoặc vượt Graphify trên TS/JS.
- **Sửa trực tiếp `_LANGUAGE_BUILTIN_GLOBALS` trong `engine/src/graphify/`:** vi phạm [ADR 0026](./0026-dong-bang-graphify-0-9-120-va-module-hoa.md).

## Rủi ro và phương án quay về

1. **Độ đúng Python mức `test` symbol và `sys.path` con:** đường nhóm thấp hơn Graphify ở `test` mức symbol Python (`0,4615` vs `0,7500`, trong khi `test_file` đạt `1,0000`); có thể bật "Tương thích Graphify" hoặc cải thiện resolver ở các phiên bản sau.
2. **Độ trễ debounce `1,5 s` cho trang Sơ đồ sau `refresh`:** cập nhật trang diễn ra bất đồng bộ để bảo vệ ngưỡng `< 2 s`.
3. **Phương án quay về:** Người dùng có thể bật tuỳ chọn "Tương thích Graphify" hoặc đặt `NEXGRAPH_PIPELINE=graphify`.

## Tài liệu đồng bộ liên quan

1. [ADR 0023](./0023-graphify-nguyen-ban-ghi-vao-nexgraph.md) — đánh dấu bị thay một phần bởi ADR 0030.
2. [docs/srs/architecture.md](../srs/architecture.md) và [docs/srs/SRS.md](../srs/SRS.md) — cập nhật kiến trúc pipeline kết hợp và kết quả đo E5.
3. [docs/benchmarks/2026-12-danh-gia.md](../benchmarks/2026-12-danh-gia.md) — tổng hợp đầy đủ số liệu P0, P7, E3 và E5.
