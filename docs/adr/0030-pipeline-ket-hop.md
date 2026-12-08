---
status: accepted
date: 2026-12-08
supersedes: một phần 0023 (đường mặc định cho ngôn ngữ hỗ trợ đầy đủ; giữ chế độ tương thích Graphify)
amends: 0018, 0023
---
# Pipeline kết hợp: đường lập chỉ mục của nhóm làm mặc định cho ngôn ngữ hỗ trợ đầy đủ; Graphify làm thư viện lõi và chế độ tương thích

Ngày 08/12/2026, sau ba bản đánh giá hội đồng giả lập, Tình chốt quyết định Q3 trong `kế hoạch nâng cấp sau đánh giá` và duyệt **Điểm kiểm tra 3** sau khi phép đo đối chứng P0 xác nhận độ đúng trên TS/JS của đường nhóm không thua kém Graphify. Toàn bộ Luồng P (P1–P7) đã được triển khai trên nhánh `perf/engine-pipeline-ket-hop` (`6adaf36`) và đo lại kiểm chứng ở P7.

> **Lưu ý quy trình (ADR 0028 §3):** Quyết định này đổi kiến trúc đường lập chỉ mục khi các mục cổng nghiệm thu (`[ACC-win]`, `[ACC-ai]`, `[ACC-demo]`, `[ACC-mac]`) chưa qua; Tình đã duyệt ngoại lệ ngày 08/12/2026. Toàn bộ nghiệm thu đã làm trên `0.2.0-alpha.6` sẽ thực hiện lại trên bản phát hành mới (Luồng A).

## Bối cảnh

Sau [ADR 0023](./0023-graphify-nguyen-ban-ghi-vao-nexgraph.md), NexGraph chuyển sang chạy trọn pipeline Graphify 0.9.120 nguyên bản làm mặc định rồi nạp `graph.json` vào `.nexgraph/graph.db`. Qua kiểm thử và ba bản đánh giá hội đồng, cách này bộc lộ bốn vấn đề lớn:

1. **Hồi quy NFR tầng L nặng:** Trên `open-design` (`b4ec3109`, ~5.672 tệp mã nguồn), đường Graphify trượt ngưỡng cập nhật 1 tệp (`32,21 s` so với ngưỡng `< 2 s`; cập nhật khi không đổi gì mất tới `215,04 s`), tiêu tốn RAM sát/vượt trần (`1,96–2,42 GB` khi lập chỉ mục và `1,94 GB` ngay cả khi chỉ cập nhật 1 tệp do phải nạp/ghi lại `graph.json` `109,86 MB`), và phân mảnh thành `4.048` **cụm liên kết** (trung vị chỉ `15` nút/cụm).
2. **Đóng góp mã lõi bị đánh giá thấp:** Dù bộ lập chỉ mục, bộ phân giải liên tệp (`resolver.py`), CSDL SQLite, Vùng ảnh hưởng, Luồng, MCP và Bản đồ kiến trúc do nhóm tự thiết kế, việc chạy trọn pipeline vendor làm mặc định khiến phần lớn đường lập chỉ mục chạy trong mã vendor.
3. **Các lỗi ảnh hưởng trực tiếp tới chức năng Bắt buộc:**
   - Lỗi lọc builtin gộp đa ngôn ngữ (`_LANGUAGE_BUILTIN_GLOBALS` trong vendor) làm mất lời gọi tới hàm trùng tên builtin Python như `hash()` trên TS/JS.
   - Lỗi "Graph cũ" (`stale = true`) báo giả vĩnh viễn (`36` tệp trên `open-design`; tái hiện tối thiểu bằng dynamic `import('express')` / `import('./missing.js')`) vì bản ghi không tồn tại trên đĩa được chèn vào bảng `tep`.
   - MCP chạy hai nhánh (`graph.json` và SQLite) với hợp đồng lệch `SERVER_INSTRUCTIONS`, cùng lỗ hổng **H-03** ở 3 công cụ MCP về PR (`graphify_view.py` gọi `gh` thiếu `cwd`, nhận `repo` tuỳ ý, thiếu `--`).
   - Ba lỗi đường nhập/cập nhật: `exclude` không lưu khi nạp `graph.json`, `memory.source_filter` tách chuỗi `::` hỏng với ID dạng `<gid>#<kind>`, và mất cạnh chiều vào khi cập nhật tăng dần trên đường Graphify.
4. **Phát hiện bổ sung từ phép đo P0:** Đường nhóm (`legacy`) tại `34d679a` ước lượng `line_end` của nút chỉ từ bằng chứng cạnh đi ra (`generic.py:124-137`), khiến hàm lá mang `line_end = line_start` và làm `GET /changes` trả rỗng khi sửa thân hàm lá; đồng thời đường nhóm mất toàn bộ lời gọi trần tới `hash()` kể cả từ hàm cấp cao. Cả hai phải được sửa triệt để trước khi bật đường nhóm làm mặc định.

## Quyết định

Chuyển sang kiến trúc **pipeline kết hợp** (Q3), trong đó **SQLite (`.nexgraph/graph.db`) trở lại là nguồn sự thật cho các ngôn ngữ hỗ trợ đầy đủ**, còn Graphify giữ vai trò thư viện phân tích AST từng tệp, vẽ trang/xuất tệp và là đường chạy trọn pipeline cho ngôn ngữ ngoài `FULL_SUPPORT` hoặc khi bật chế độ tương thích:

1. **Định tuyến tự động và tuỳ chọn "Tương thích Graphify" (P1):**
   - Dự án có ít nhất một tệp thuộc tập ngôn ngữ hỗ trợ đầy đủ (`FULL_SUPPORT`: TypeScript, JavaScript, Python, C#, Dart — `indexing/index/discovery.py`) → **mặc định chạy đường lập chỉ mục của nhóm**.
   - Dự án chỉ chứa ngôn ngữ ngoài `FULL_SUPPORT` (ví dụ Go, Rust, Java thuần) → **tự động chạy trọn pipeline Graphify**.
   - Thêm tuỳ chọn lập chỉ mục **"Tương thích Graphify"** (`graphify_compat` / `graphifyCompat` qua API và hộp thoại Tuỳ chọn lập chỉ mục trên desktop) để người dùng chủ động chạy trọn pipeline Graphify khi cần; biến môi trường `NEXGRAPH_PIPELINE` (`legacy`/`graphify`) vẫn ép được cả hai chiều.
   - **Không bao giờ trộn nút/cạnh giữa hai đường** (do quy ước ID khác nhau: `<path>::<sym>#<kind>` vs `<gid>#<kind>`). Dự án đã lập chỉ mục bằng đường khác trước đó sẽ hiện `stale = true`, `pipeline_mismatch = true` ("Graph cũ") kèm đề nghị dựng lại; `POST /refresh` trả `skipped/pipeline_mismatch`.
2. **Dựng trang Sơ đồ, luồng gọi, trang Cây và `graph.json` từ SQLite (P2 & P3):**
   - Sau mỗi job lập chỉ mục đường nhóm, `analysis/export/run.py:write_pipeline_pages` gọi cầu nối `build_nx` một lần từ SQLite để ghi nguyên tử đủ 4 tệp trong `.nexgraph/`: `graph.json`, `graph.html`, `<project>-callflow.html` và `GRAPH_TREE.html` (nếu dựng cây lỗi thì xoá bản cũ để giao diện ẩn sạch thẻ Cây).
   - Sau `POST /refresh` trên đường nhóm, việc dựng lại trang chạy bất đồng bộ qua `pipeline/pages.py` (`PageRebuilder`, debounce `1,5 s`, chỉ đọc CSDL) để **không chặn ngưỡng cập nhật `< 2 s`**.
3. **Thống nhất hợp đồng MCP và vá bảo mật H-03 (P4):**
   - Dự án dựng bằng đường nhóm (`built_with_legacy`) luôn truy vấn nhánh SQLite (bỏ qua `graph.json`), bảo đảm một hợp đồng duy nhất khớp `SERVER_INSTRUCTIONS`.
   - Cả 3 công cụ MCP về PR (`list_prs`, `get_pr_impact`, `triage_prs`) chuyển sang `analysis/prs/` của nhóm cho **cả hai đường**: chạy `gh` với `cwd = root`, kiểm tra `repo` phải khớp remote của dự án, kiểm tên nhánh `base`, và chèn `--` trước tham số người dùng.
4. **Sửa triệt để lỗi độ đúng, độ mới và `line_end` mà không sửa mã vendor (P5 + ADR 0026):**
   - **Không sửa dòng nào trong `engine/src/graphify/`** (giữ nguyên ADR 0026).
   - Tính `line_end` thực từ AST (TS/JS/Python/C#) trong `indexing/index/generic.py` để `GET /changes` nhận đúng nút thay đổi kể cả với hàm lá.
   - Khôi phục lời gọi trần tới hàm trùng tên `_LANGUAGE_BUILTIN_GLOBALS` (như `hash`) trong `generic.py` khi tên đó được khai báo hoặc import trong chính dự án (cả phương thức lớp lẫn hàm cấp cao).
   - Lọc bản ghi ảo `ZERO_SHA` trong `real_file_records` (`indexing/index/source_state.py`) để chấm dứt "Graph cũ" giả trên cả hai đường.
   - Lưu `exclude` khi nạp `graph.json` (`importer.py` → `begin_run`), tra `memory.source_filter` qua bảng `nut`/`tep` (hỗ trợ cả hai dạng ID), và giữ cạnh chiều vào (`A→B`) khi cập nhật tăng dần trên đường Graphify (`incremental.py`).
5. **Giới hạn phạm vi F10 "tương đương Graphify":**
   - Yêu cầu tương đương từng định dạng/tệp đầu ra với Graphify CLI (F10 trong ADR 0018/0023) từ nay **chỉ áp dụng cho chế độ "Tương thích Graphify"**. Ở đường mặc định, NexGraph cung cấp trọn bộ chức năng sản phẩm (Kiến trúc, Sơ đồ, Cây, Luồng, Bản đồ toàn cảnh, Báo cáo, Vùng ảnh hưởng, MCP, xuất 9 định dạng) trên dữ liệu SQLite.

## Bằng chứng thực nghiệm (P0 trước sửa và P7 sau sửa)

### 1. Điểm kiểm tra 3 (P0 tại `34d679a` — giữ nguyên sau sửa tại P7 `6adaf36`)

Đo bằng `tools/eval/eval_score.py` trên `ecommerce-backend-nestjs` (`d11f4ef`, 12 tệp TS — đúng kho ứng với `labels-nestjs.csv`) và `Bot_Albion_TNC` (`b82be711`, 9 tệp Python + 3 tệp TS/TSX):

| Tập dữ liệu (khớp dòng) | Đường nhóm P0 / **P7 mặc định** (Micro-F1 / Macro-F1, 5 loại) | Đường Graphify P0 (Micro-F1 / Macro-F1, 5 loại) | Chênh lệch `Δ` (`nhóm − Graphify`) | Kết luận |
| --- | :---: | :---: | :---: | --- |
| `ecommerce-backend-nestjs` (12 TS) | **0,9662 / 0,8740** (`call` F1 **0,9888**) | 0,9637 / 0,8717 (`call` F1 0,9773) | **`+0,0025` / `+0,0023`** | **ĐẠT** (khớp cặp: `Δ = 0,0000`) |
| `Bot_Albion_TNC` TS/TSX (3 tệp) | **1,0000 / 1,0000** (`18/0/0`) | 0,9474 / 0,9167 (`2 fp` callback) | **`+0,0526` / `+0,0833`** | **ĐẠT** |
| **Gộp toàn bộ TS/TSX (15 tệp)** | **0,9689 / 0,8741** | 0,9623 / 0,8679 | **`+0,0066` / `+0,0062`** | **ĐẠT Điểm kiểm tra 3** (`≥ −0,05`) |
| `Bot_Albion_TNC` toàn bộ (9 Py + 3 TS) | **0,9662** / 0,8431 (`test_file` Macro **0,9777**) | 0,9591 / **0,9184** (`test_file` Macro 0,9809) | `+0,0071` / `-0,0753` | Micro hơn; Macro kém do `test` mức symbol Python (`0,4615` vs `0,7500`) và 2 `import` theo `sys.path` |

### 2. Hiệu năng tầng L trên `open-design` (`b4ec3109`, M3 Pro 18 GB) và Phụ lục A

| Chỉ tiêu | Ngưỡng NFR | P0 mặc định cũ (`graphify`, `34d679a`) | **P7 mặc định mới (`6adaf36`)** | Cải thiện |
| --- | --- | ---: | ---: | --- |
| Lập chỉ mục lần đầu (`index`) | ≤ 600 s (nội bộ ≤ 300 s) | 280,07 s | **87,97 s** *(gồm dựng đủ 4 trang P2/P3)* | **3,18× nhanh hơn** |
| Cập nhật 1 tệp (`refresh`, 3 lần, trung vị) | **< 2 s** | 32,21 s (TRƯỢT) | **0,55 s** (`545,1 ms`, **ĐẠT**) | **59,1× nhanh hơn** |
| Cập nhật không đổi gì (`refresh` no-op) | — | 215,04 s | **0,16 s** (`163,5 ms`) | **1.315× nhanh hơn** |
| Mở lại (`reopen`, trung vị) | < 5 s | 222,3 ms | **200,5 ms** (**ĐẠT**) | Tương đương |
| RAM đỉnh tổng cây tiến trình lúc `index` (`ps` 0,3 s) | **< 2 GB** | 1.964,6 MB *(2,2–2,42 GB ở các lần đo trước)* | **1.498,7 MB** (1,46 GB, **ĐẠT**) | Dưới cả mục tiêu nội bộ ≤ 1,5 GB |
| RAM đỉnh tổng cây lúc `refresh` / dựng trang nền | < 2 GB | 1.944,1 MB | **412,4 MB / 425,0 MB** (**ĐẠT**) | **4,7× nhẹ hơn** |
| "Graph cũ" (`stale`) sau index & refresh | `false` | `true` (36 tệp ảo) | **`false` (0 tệp)** | Hết lỗi giả |
| Quy mô & cụm liên kết | — | 6.627 tệp · 108.441 nút · 228.225 cạnh · 4.048 cụm | **5.644 tệp · 45.580 nút · 167.418 cạnh (+301 `CALLS`) · 67 cụm** | Cụm gọn, `graph.json` nhỏ hơn **11,4×** (`9,68 MB`) |
| Phụ lục A bản 3 (8 mẫu) | 8/8 | Mất lời gọi `hash()` trong phương thức; dynamic `import` báo `stale = true (2)` | **8/8 ĐẠT**: khôi phục đủ `hash()` (`a2`: `8/8`), sửa `line_end` hàm lá (`GET /changes` trả đủ `impacted`/`tests` trên 5/5 mẫu), `stale = false (0)` ở cả mặc định và `graphify_compat` | Khắc phục hoàn toàn |

### Bằng chứng lưu trữ
- Đo đối chứng P0 trước sửa (Điểm kiểm tra 3): `evidence/tuan-10/pipeline-ket-hop/README.md` cùng 33 tệp JSON thô (`phu-luc-a.json`, `open-design-{legacy,graphify}.json`, `accuracy-*.json`, `details-*.json`, `structural-small-projects.json`).
- Đo kiểm chứng P7 sau sửa (`6adaf36`): `evidence/tuan-10/pipeline-ket-hop/p7-sau-sua.md` cùng các tệp JSON thô tiền tố `p7-*.json`.

## Đã cân nhắc và loại

- **Tiếp tục giữ Graphify nguyên bản làm mặc định cho mọi ngôn ngữ (ADR 0023):** không giải quyết được nút thắt `graph.json` ~110 MB khi cập nhật tầng L (`32,2 s` và `~2 GB` RAM mỗi lần refresh) và để mã vendor chiếm trọn đường lập chỉ mục chính.
- **Chỉ chuyển dự án tầng L (theo ngưỡng số tệp) sang đường nhóm:** dự phòng cho trường hợp Điểm kiểm tra 3 không đạt; sẽ duy trì hai định dạng ID nút khác nhau theo kích thước dự án, gây phức tạp khi dự án lớn dần vượt ngưỡng. Do Điểm kiểm tra 3 ĐẠT rõ ràng (`legacy` bằng hoặc cao hơn Graphify trên mọi chỉ số TS/JS), không cần phương án phân nhánh theo số tệp.
- **Sửa trực tiếp `_LANGUAGE_BUILTIN_GLOBALS` trong `engine/src/graphify/`:** vi phạm ADR 0026; chỉ giữ làm phương án xin ngoại lệ nếu lớp nhóm không xử lý được, thực tế P5 đã khắc phục trọn vẹn ngay trong `indexing/index/generic.py` với `0` dòng thay đổi trong mã vendor.

## Rủi ro và phương án quay về

1. **Độ đúng Python ở mức `test` symbol và `import` theo `sys.path` con:** Trên `Bot_Albion_TNC`, đường nhóm hiện thấp hơn Graphify ở `test` mức symbol Python (`0,4615` vs `0,7500`, còn `test_file` cùng đạt `1,0000`) và bỏ sót 2 `import` có gốc `sys.path` nằm trong thư mục con `bot/`. Có thể cải thiện tiếp ở resolver Python hoặc chuyển dự án sang "Tương thích Graphify" khi cần.
2. **Tỉ lệ dòng mã vendor trong repo chưa giảm:** `engine/src/graphify/` (~107.000 dòng) vẫn nằm trong repo để phục vụ parse từng tệp, xuất trang và chế độ tương thích. Báo cáo cuối cần khai báo minh bạch vai trò mới của từng lớp mã.
3. **Đồng bộ trang Sơ đồ sau `refresh` có độ trễ debounce `1,5 s`:** Người dùng bấm mở ngay thẻ Sơ đồ trong vòng 1–2 giây sau khi lưu tệp trên dự án rất lớn có thể thấy bản vẽ trước đó cho tới khi `PageRebuilder` ghi xong nguyên tử.
4. **Phương án quay về:** Người dùng hoặc nhà phát triển có thể ép quay lại pipeline Graphify bất cứ lúc nào bằng tuỳ chọn "Tương thích Graphify" trong hộp thoại lập chỉ mục hoặc biến môi trường `NEXGRAPH_PIPELINE=graphify`; ở mức git, nhánh `perf/engine-pipeline-ket-hop` squash thành một commit trên `main` nên hoàn nguyên được bằng `git revert`.

## Tài liệu đồng bộ kèm quyết định

1. [docs/adr/0023-graphify-nguyen-ban-ghi-vao-nexgraph.md](./0023-graphify-nguyen-ban-ghi-vao-nexgraph.md) — đánh dấu bị thay một phần bởi ADR 0030 (`superseded-in-part by 0030`), giữ nguyên lịch sử quyết định cũ.
2. `docs/superpowers/specs/2026-10-18-nexgraph-desktop-design.md` — cập nhật §5.2 (kiến trúc engine pipeline kết hợp), §5.5 (chọn đường, dựng trang từ SQLite, debounce refresh, phát hiện lệch đường), và §6.1 (cập nhật kết quả đo tầng L sau P7 và phạm vi áp dụng của đường mặc định so với chế độ tương thích).
3. `docs/project/nhat-ky.md` — ghi nhận hoàn tất Luồng P (P1–P7) và chốt ADR 0030.
