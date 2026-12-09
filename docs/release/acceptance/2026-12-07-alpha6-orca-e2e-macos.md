# Biên bản kiểm thử toàn diện NexGraph `v0.2.0-alpha.6` qua `orca computer`

- **Ngày thực hiện:** 2026-12-07
- **Phiên bản kiểm thử:** `NexGraph-0.2.0-alpha.6-macos-arm64.dmg` (GitHub Release `v0.2.0-alpha.6`, commit `76409693359a9835ef7ac48fccac63eb68a68066`)
- **SHA-256 DMG:** `35de174583c185b3ea99c02633023a7219e1b93b133fc39fa03a479bec1bd16a` (`372.806.045` byte — khớp tuyệt đối `.build.json`)
- **Môi trường:** macOS arm64, `orca computer` v1.0.0 (`orca-computer-use-macos`, chế độ nền `background`, không chiếm chuột/bàn phím người dùng), hồ sơ cô lập (`NEXGRAPH_USER_DATA_DIR`, `NEXGRAPH_DATA_DIR`, `--use-mock-keychain`, không chạm `/Applications/NexGraph.app` và dữ liệu người dùng thật).
- **Dữ liệu kiểm thử (6 bản sao cô lập):**
  1. `Đồ án/flow app` (đường dẫn Unicode có dấu + dấu cách, kho Git có commit đầu)
  2. `ecommerce` (`ecommerce-backend-nestjs` tại `d11f4ef`, 287 tệp)
  3. `polyglot` (đa ngôn ngữ mức chung: C/C++/Go/Java/Kotlin/PHP/Ruby/Rust/Swift)
  4. `docs_app` (mã nguồn + tài liệu `.md`, `.html`, `.docx`, `.xlsx`, `.yaml`, `.png`)
  5. `global_ts_app` và `global_ts_lib` (kiểm thử W8 Graph chung liên kho)
- **Tổng ảnh chụp kiểm chứng:** 36 ảnh trong ``hinh/``.

---

## 1. Tóm tắt kết quả

| Hạng mục | Kết quả | Tóm lược ngắn |
|---|---|---|
| Cài đặt, khởi động, nhận engine đóng gói | **Đạt** | `Engine: sẵn sàng (v0.2.0a6)` ngay từ DMG đóng gói |
| **F1** Lập chỉ mục, mở lại `< 3 s`, hủy giữa chừng, Unicode | **Đạt (có 2 lỗi nhỏ UI/freshness)** | Mở lại `0,52 s`; `ecommerce` 287 tệp ~`7 s`; hủy giữa chừng giữ nguyên đồ thị cũ |
| **F2** Bản đồ Kiến trúc, drill-down, Bằng chứng, Gom cụm lại | **Đạt** | React Flow khối/mũi tên rõ, double-click vào `src`, popover `tệp:dòng`, `Gom cụm lại` sạch |
| **F3** Tab Graph cục bộ & Inspector | **Đạt** | `UserInfo` 114 liên kết, hiện trực tiếp `TESTED_BY → (2)` (PR #155) và ô Ghi nhớ |
| **F4** Tìm symbol & Hỏi graph (không dùng AI) | **Đạt** | `signIn` mở Monaco đúng dòng; `zzz_khong_co` báo rỗng; `Hỏi graph` trả đúng chuỗi trên `polyglot` |
| **F5 / F14** Trợ lý AI ba chế độ (Hỏi / Kế hoạch / Sửa có duyệt + Mất kết nối) | **Đạt (cần lưu ý runtime Nex vs Pi)** | Chế độ Hỏi + xác minh trích dẫn + chặn chip giả + Tô luồng + Hữu ích; Kế hoạch chặn ghi; Sửa có duyệt (`Từ chối` giữ nguyên đĩa, `Duyệt thay đổi` ghi `# NexGraph demo` + `Hoàn tác` + Vùng ảnh hưởng); mất kết nối báo lỗi sạch và đồ thị dùng offline bình thường |
| **F6** Vùng ảnh hưởng + **Test liên quan** (PR #155) | **Đạt** | Sửa `string-util.service.ts` thấy `StringUtilService`, danh sách hàm bị ảnh hưởng và `order.service.spec.ts`… ở mục `Test liên quan` |
| **F7** Tham quan dự án (Guided Tour) | **Đạt** | 7 bước cho `ecommerce`, bước 7 hiển thị `37 tệp kiểm thử, 53 hàm và lớp đã có test trỏ tới` |
| **F8 / F15** MCP (stdio, HTTP, 21 nền tảng tích hợp) | **Đạt** | Sao chép cấu hình MCP, bật/tắt `MCP qua HTTP` (`http://127.0.0.1:53590/mcp` + `X-API-Key`), hộp thoại 21 nền tảng đầy đủ |
| **F9** Xuất đồ thị | **Đạt (một phần nền)** | Mở hộp thoại đủ 12 định dạng (`HTML`, `Obsidian`, `Wiki`, `SVG`, `GraphML`, `Cypher`, `JSON`, `Markdown`, `PNG`, `Neo4j`, `FalkorDB`); chưa nhấn hộp thoại chọn thư mục gốc OS vì `orca computer` nền chặn `NSOpenPanel` |
| **F10** Graphify parity (Sơ đồ, Cây, Báo cáo, Tài liệu) | **Đạt có lỗi** | `Sơ đồ` (3 tab con Đồ thị/Cây/Luồng gọi), `docs_app` đọc thẳng mục `Cài đặt` từ `docs/huong-dan.docx:3–4`; nhưng tab `Cây` cấp trên dẫn vào màn `Chưa mở tệp`, và bảng `Cộng đồng` trong `Báo cáo` có số liệu nhỏ bất thường |
| **F11** Tab Luồng (Flows) | **Đạt** | `.signIn()` 8 bước · 4 tệp, đầy đủ thanh phát từng bước `0,5×/1×/2×` và khung xem mã |
| **F12** Bản đồ toàn cảnh (WebGL Sigma) | **Đạt** | Hiển thị đủ `287 nút cho 287 tệp`, bộ lọc `IMPORTS / CALLS` và thanh trọng số |
| **F13** Monaco Editor, sửa/lưu, Tìm trong tệp, Git diff | **Đạt** | Gõ thật + `Cmd+S` lưu ra đĩa, Tìm trong tệp `22 kết quả trong 4 tệp`, Git hiện `+2 −0` & diff theo khối |
| **F16** Bảng lệnh, Cài đặt, Theme Sáng↔Tối, Ngôn ngữ | **Đạt có giới hạn nền** | `Cmd+Shift+P` và đổi `NexGraph Sáng` ↔ `NexGraph Tối` đạt; đổi `<select>` ngôn ngữ trong Cài đặt bị macOS chặn popup trong nền (chưa thử foreground) |
| **W8** Graph chung liên kho & **W10** Bộ nhớ | **Đạt (có lỗi khả năng tiếp cận UI)** | `Xem chung` ghép `global_ts_lib` + `global_ts_app` với `1 cạnh liên repo` (`checkout() → .add()`); W10 lưu ghi nhớ trên Inspector; nhưng nút thêm vào Graph chung ẩn `display: none` khi không hover |
| Đóng ứng dụng & không sót tiến trình phụ | **Đạt** | Đóng sạch bằng tín hiệu `SIGTERM` (`exit code 0`), 0 tiến trình mồ côi (`nexgraph-engine`, `tsserver`, `pyright` đều thoát sạch) |

---

## 2. Bảng chi tiết từng kịch bản & bằng chứng ảnh

| Mã | Kịch bản kiểm thử | Kết quả | Quan sát thực tế | Ảnh minh chứng |
|---|---|---|---|---|
| **M0** | Khởi động bản đóng gói DMG `v0.2.0-alpha.6` | **Đạt** | Engine sẵn sàng `v0.2.0a6`, cửa sổ mở sạch | ``01-welcome.png`` |
| **F1-4** | Lập chỉ mục `Đồ án/flow app` (đường dẫn Unicode + khoảng trắng) | **Đạt*** | `5 tệp · 19 nút · 34 quan hệ` (*xem lỗi #1, #2) | ``02-flow-app-indexed.png``, ``03-flow-app-overview.png`` |
| **F1-5** | Mở lại `flow app` đã lập chỉ mục (`< 3 s`) | **Đạt** | `0,52 s` (mở thẳng vào Không gian làm việc) | — |
| **F1-ec** | Lập chỉ mục `ecommerce-backend-nestjs` (287 tệp) | **Đạt*** | `~7 s`, `287 tệp · 2.032 nút · 5.348 quan hệ` (*xem lỗi #1, #2, #3) | ``04-ecommerce-overview.png`` |
| **F1-7** | Hủy lập chỉ mục giữa chừng (`ecommerce`) & mở lại đồ thị cũ | **Đạt** | Hiện `Đã hủy lập chỉ mục: ecommerce`, thông báo đồ thị trước vẫn khả dụng, nút `Mở đồ thị hiện có` vào thẳng Workspace | ``04b-ecommerce-after-cancel.png`` |
| **F1-pg** | Lập chỉ mục `polyglot` (đa ngôn ngữ mức chung) | **Đạt*** | `1,28 s`, `18 tệp · 42 nút · 34 quan hệ`, liệt kê `c, cpp, external, go, java, kotlin, php, ruby, rust, swift` | ``05-polyglot-overview.png`` |
| **F10-docs** | Lập chỉ mục `docs_app` + bật **Gồm tài liệu** trong Tuỳ chọn index | **Đạt** | Tăng từ `9 nút / 8 quan hệ` lên `7 tệp · 22 nút · 24 quan hệ`; sau re-index bộ đếm hiện đúng `7 / 7` và hết cảnh báo graph cũ | ``06-docs-app-overview.png``, ``07-welcome-all-indexed.png`` |
| **F2-1,2** | Tab **Kiến trúc**: khối, mũi tên, double-click drill-down `src`, popover **Bằng chứng** | **Đạt** | Drill-down `src` thấy `apps (187 tệp)`, `common (67 tệp)`, breadcrumb `Dự án > src`; bấm cạnh mở popover `test/app.e2e-spec.ts:5 IMPORTS` | ``08-ecommerce-arch.png``, ``08b-ecommerce-arch-drill-src.png``, ``09-ecommerce-evidence.png`` |
| **F10-recluster** | **Gom cụm lại** trên Tổng quan `polyglot` | **Đạt** | Chạy hoàn tất không lỗi, không đọc lại mã nguồn | — |
| **F11** | Tab **Luồng** (`signIn` trên `ecommerce`) | **Đạt** | `.signIn() ROUTE Post('sign-in') auth.controller.ts` · `8 bước · 4 tệp`, thanh phát `Đầu/Trước/Phát/Sau/Cuối`, `0,5×/1×/2×`, xem mã | ``10-ecommerce-flows.png`` |
| **F12** | Tab **Bản đồ** toàn cảnh (WebGL Sigma) | **Đạt** | Vẽ đủ `287 nút cho 287 tệp`, bộ lọc `IMPORTS`/`CALLS`, thanh `Trọng số tối thiểu` | ``11-ecommerce-map.png`` |
| **F3** | Tab **Graph** cục bộ + Inspector (`UserInfo`) | **Đạt** | `114 liên kết`: `← REFERENCES (69)`, `← IMPORTS (42)`, `TESTED_BY → (2)`, `REFERENCES → (1)` + khung **Ghi nhớ** | ``12-ecommerce-graph.png`` |
| **F10-sodo / cây** | Tab **Sơ đồ** (3 tab con) & tab **Cây** cấp trên | **Có lỗi** | `Sơ đồ` nạp đủ `graph.html`, `GRAPH_TREE.html`, `ecommerce-callflow.html`; tab `Cây` cấp trên hiện màn hình `Chưa mở tệp` (*xem lỗi #4*) | ``12b-ecommerce-tree.png`` |
| **F10-baocao** | Tab **Báo cáo** đồ thị (`ecommerce`) | **Có lỗi nhỏ** | Đủ mục (Node trung tâm, Cộng đồng, Kết nối bất ngờ, Câu hỏi gợi ý, Bài học, Vòng import, Độ mới, Lỗ hổng, Mức giảm token); bảng Cộng đồng báo số node `1–3` (*xem lỗi #5*) | ``13-ecommerce-report.png`` |
| **F4-1..4** | **Tìm symbol** (`signIn`, `zzz_khong_co`) & **Hỏi graph** (`main calls helper`, `helper`) | **Đạt** | `signIn` mở Monaco (`sign.dto.ts:7`); `zzz_khong_co` báo rỗng; `Hỏi graph` trả `3 node, 1 cạnh liên quan` trên `polyglot` | ``14-search-ask-graph.png`` |
| **F7** | **Tham quan** dự án (`ecommerce`) | **Đạt** | 7 bước hướng dẫn; bước 7 hiển thị `37 tệp kiểm thử, 53 hàm và lớp đã có test trỏ tới` | ``15-tour.png`` |
| **F13 + F6** | Sửa thật `string-util.service.ts` trong Monaco + `Cmd+S` + **Vùng ảnh hưởng** + **Test liên quan** | **Đạt** | Lưu ra đĩa `930 → 953 byte`; Vùng ảnh hưởng hiện `StringUtilService`, các hàm gọi (`auth.service.ts`, `orders.service.ts`…) và `Test liên quan` (`order.service.spec.ts`, `permissions.service.spec.ts`…) | ``16-editor-impact-testedby.png`` |
| **F13-search / Git** | **Tìm trong tệp** (`signIn`) & panel **Git** diff | **Đạt** | Tìm trong tệp trả `22 kết quả trong 4 tệp`; Git phát hiện `+2 −0 M string-util.service.ts` và mở diff khối có `Stage khối` | ``16b-git-diff.png`` |
| **F16** | **Bảng lệnh** (`Cmd+Shift+P`), **Cài đặt** (`Cmd+,`), đổi theme Sáng↔Tối | **Đạt*** | Bảng lệnh mở mượt; đổi `NexGraph Sáng` ↔ `NexGraph Tối` qua Bảng lệnh đạt (*xem lỗi #8 và giới hạn nền `<select>`*) | ``17-settings.png``, ``17b-theme-light.png`` |
| **F5-setup** | Cấu hình nhà cung cấp tuỳ chỉnh `http://127.0.0.1:8787/v1` (`fake`) + **Kiểm tra kết nối** | **Đạt** | Tự chọn `fake (local-fake)`, bấm `Kiểm tra kết nối` báo **`Kết nối được`** | ``17c-ai-provider-connected.png`` |
| **F5-ask / cite** | Trợ lý AI **Hỏi**: xác minh trích dẫn, chặn chip giả, mở Monaco, **Tô luồng trên graph**, **Hữu ích** | **Đạt** | Hộp thoại quyền riêng tư lần đầu hiện đúng; chip thật (`service.py:1–2`, `app.py:8–9`, `repo.py:1–2`) bấm mở Monaco đúng dòng; chip giả (`khong-co.ts:1–2`) gạch ngang đỏ `chưa xác minh`; `Tô luồng trên graph` tô luồng `login() → login_user() → find_user()`; `Hữu ích` lưu đánh giá | ``18-ai-ask-citations.png``, ``18b-ai-citations-verified.png``, ``18c-ai-pi-ask-flow-highlight.png`` |
| **F14-plan** | Trợ lý AI **Kế hoạch** (`NEXGRAPH_SMOKE_PLAN_WRITE`) | **Đạt** | Chỉ đọc; chặn công cụ ghi, tệp cấm không được tạo trên đĩa | — |
| **F14-edit** | Trợ lý AI **Sửa có duyệt** (`NEXGRAPH_DEMO_EDIT`): cảnh báo lần đầu, `Từ chối`, `Duyệt thay đổi`, Checkpoint `Hoàn tác`, Vùng ảnh hưởng | **Đạt (trên Pi)*** | Alert bảo vệ lần đầu hiện đúng; ApprovalCard hiện diff `service.py`; `Từ chối` giữ nguyên đĩa; `Duyệt thay đổi` ghi `# NexGraph demo`, hiện nút `Hoàn tác` + tô đồ thị `ĐÃ ĐỔI` / `ẢNH HƯỞNG` / `TEST` (*xem mục 3 lỗi #6 về runtime Nex*) | ``19-ai-edit-approval.png``, ``19-ai-edit-nex-detail.png``, ``19b-ai-edit-approved-impact.png`` |
| **F5-offline** | Đứt luồng SSE (`NEXGRAPH_CUT`) & **Mất kết nối AI** (tắt `fake-llm`) | **Đạt** | Báo `Không kết nối được tới nhà cung cấp AI. Đang thử lại 2/2 sau 2 giây.` + `Chi tiết kỹ thuật`; **Kiến trúc** & **Vùng ảnh hưởng** vẫn hoạt động offline | ``20-ai-offline-error.png`` |
| **W10 / F10-docs** | **Bộ nhớ** (`Thêm ghi nhớ`) & **Đọc mục** trên `docs_app` | **Đạt** | Lưu ghi chú `Bài học: Ghi chu kiem thu Orca E2E` trên `AuthService`; `Đọc mục` trích đúng `## Cài đặt — Chạy helper trước.` từ `docs/huong-dan.docx:3–4` | ``21-docs-redaction-memory.png``, ``21b-docs-read-section.png`` |
| **W8-global** | **Graph chung** liên kho (`global_ts_lib` + `global_ts_app`) | **Đạt*** | Gộp 2 dự án, hiện `1 cạnh liên repo` nối `checkout()` (`cart.ts`) → `.add()` (`Calculator`), có nút `Xuất graph.json gộp` (*xem lỗi #7*) | ``22a-welcome-global-chips.png``, ``22-global-graph.png`` |
| **F8 / F15 / F9** | **MCP** (sao chép cấu hình + `MCP qua HTTP`), **Tích hợp 21 nền tảng**, **Xuất đồ thị** | **Đạt** | `MCP qua HTTP` lên `http://127.0.0.1:53590/mcp` + `X-API-Key` rồi tắt sạch; hộp thoại tích hợp đủ 21 trợ lý kèm preview `.mcp.json`/`CLAUDE.md`; hộp thoại Xuất đủ 12 định dạng | ``23-integrations-mcp.png``, ``23b-export-modal.png`` |
| **Quit** | Thoát ứng dụng sạch, không sót tiến trình phụ | **Đạt** | Trước khi thoát có 11 tiến trình (`NexGraph`, 3 Helpers, `nexgraph-engine`, `typescript-language-server`, 2× `tsserver`, `typingsInstaller`, 2× `pyright`); sau `SIGTERM` về **0 tiến trình**, mã thoát `0` (*xem lỗi #10*) | — |

---

## 3. Các lỗi và điểm cần cải thiện phát hiện được trên `v0.2.0-alpha.6`

### Nhóm A — Lỗi chức năng / dữ liệu cần ưu tiên sửa trước hoặc ngay sau bảo vệ

1. **Cảnh báo giả `"Graph cũ hơn mã nguồn"` ngay lập tức sau khi vừa lập chỉ mục lần đầu** (``03-flow-app-overview.png``, ``04-ecommerce-overview.png``, ``05-polyglot-overview.png``):
   - Xảy ra trên **tất cả 5 dự án vừa lập chỉ mục lần đầu** (`flow app`, `ecommerce`, `polyglot`, `global_ts_app`, `global_ts_lib`) dù chưa hề sửa tệp nào.
   - Đáng chú ý: khi bấm **Index lại** (`docs_app` có bật `Gồm tài liệu`, ``06-docs-app-overview.png``), cảnh báo biến mất. Nghi ngờ do ghi artifact `.nexgraph/` lần đầu hoặc lệch mốc `mtime`/freshness ngay khi tạo đồ thị mới.
2. **Rò tên ngôn ngữ nội bộ `external` vào mục `"Ngôn ngữ ở mức chung"` và đếm thừa tệp** (``03-flow-app-overview.png``, ``04-ecommerce-overview.png``, ``05-polyglot-overview.png``):
   - Tổng quan dự án liệt kê `external` trong chuỗi ngôn ngữ mức chung (và `flow app` đếm `5 tệp` thay vì 4 tệp thật vì tính cả bucket `EXTERNAL_FILE`), trong khi tab **Kiến trúc** đã dịch đẹp thành `Thư viện ngoài`.
3. **Bộ đếm tiến độ `"Đọc cấu trúc: 4 / 4"` bị giữ trạng thái cũ trên màn hình lập chỉ mục lần đầu**:
   - Sau khi lập chỉ mục `flow app` (4 tệp → `4 / 4`), khi mở và lập chỉ mục lần đầu `ecommerce` (287 tệp), `polyglot` (18 tệp), `docs_app` (lần 1), `global_ts_app` (2 tệp), `global_ts_lib` (3 tệp), màn hình tiến độ vẫn hiển thị `Đọc cấu trúc: 4 / 4` (chỉ cập nhật đúng `7 / 7` khi bấm **Index lại** ở `docs_app`).
4. **Tab `Cây` cấp trên không mở cây phân cấp đồ thị như mô tả ở Tổng quan** (``12b-ecommerce-tree.png``):
   - Màn Tổng quan mô tả nút `Cây` là *"Thư mục → tệp → lớp → hàm"*, nhưng khi bấm tab `Cây` trên thanh không gian làm việc, vùng giữa hiển thị màn rỗng *"Chưa mở tệp — Chọn một tệp trong cây bên trái để xem và chỉnh sửa mã"* (trong khi cây đồ thị thật nằm trong tab con `Sơ đồ → Cây`, trỏ tới `GRAPH_TREE.html`).
5. **Bảng `Cộng đồng (9)` trong tab Báo cáo đồ thị trên `ecommerce` hiển thị `Số node` rất nhỏ (`1`–`3`) và `Độ gắn kết 0.05–0.50`** (``13-ecommerce-report.png``):
   - Trên dự án 2.032 nút, 8/9 cộng đồng hiện `Số node = 1` và `Community 7` chỉ `3` nút — cần kiểm tra lại cách trích xuất hoặc lọc danh sách cộng đồng khi dựng bảng Báo cáo.
6. **Khác biệt hành vi giữa runtime mặc định `Nex` và `Pi` khi đứt luồng SSE (`NEXGRAPH_CUT`) & bộ đếm lượt (`0/30 lượt`)** (``18-ai-ask-citations.png``, ``19-ai-edit-nex-detail.png``):
   - Trên runtime `Nex`, thanh trạng thái luôn hiện `0/30 lượt` kể cả sau khi đã gọi 2–4 công cụ (trên `Pi` hiển thị đúng `3/30`, `5/30`); khi cắt luồng SSE giữa chừng (`NEXGRAPH_CUT`), `Nex` treo ở trạng thái `Đang tra đồ thị…` quá 25 s thay vì báo lỗi thân thiện nhanh như `Pi`. *(Lưu ý: kịch bản `NEXGRAPH_DEMO_EDIT` trong `fake-llm.mjs` cố định tên/schema công cụ của `Pi`, nên không phải lỗi duyệt sửa của `Nex` mà cần kiểm tra lại trên `Nex` với LLM thật ở cổng nghiệm thu AI thật.)*

### Nhóm B — Lỗi UX, khả năng tiếp cận (accessibility), thẩm mỹ & tài nguyên

7. **Nút thêm dự án vào `GRAPH CHUNG` (`button.recent-join`) bị ẩn `display: none` khi không hover** (``07-welcome-all-indexed.png``):
   - Dòng hướng dẫn ghi *"Bấm nút đồ thị cạnh một dự án gần đây để thêm"*, nhưng khi không di chuột vào dòng thì hoàn toàn không thấy nút nào — gây khó khám phá với người dùng mới và cản trở người dùng bàn phím/trình đọc màn hình.
8. **Chuỗi nhãn tham chiếu nội bộ (`Wu Light`, `Wu Dark`, `Bên trái (kiểu Wu)`) còn lộ trong UI Cài đặt và Bảng lệnh chọn chủ đề màu**:
   - Nên đổi sang tên thương hiệu trung lập trước buổi bảo vệ đồ án để đồng nhất với quy ước đặt tên tài liệu/sản phẩm.
9. **Các chi tiết thẩm mỹ & điều hướng nhỏ**:
   - Phụ đề màn Chào mừng bị cắt dấu ba chấm `"Biến mã nguồn thành đồ thị để khám phá kiến trúc, luồng và vùn..."` (``01-welcome.png``, ``07-welcome-all-indexed.png``).
   - Nút gạt (toggle switch) trong Cài đặt có phần nút tròn hơi bị khuyết mép phải (``17-settings.png``).
   - Trong tab **Luồng**, danh sách `Các bước trong luồng` ở cột phải hơi cắt chữ ở mép phải (`.getUserRoleType(`, `.getUserPermission`) (``10-ecommerce-flows.png``).
   - Nhúng `graph.html` trong tab **Sơ đồ** vẫn hiển thị tiếng Anh (`Light/Dark/System`, `Search nodes...`, `NODE INFO`, `COMMUNITIES`) khi giao diện đang ở tiếng Việt (``18-ai-ask-citations.png``).
   - Phím `Escape` chưa đóng hộp thoại **Tích hợp trợ lý AI** (phải bấm nút `×`), và sau khi bấm `Mở đồ thị hiện có` từ màn hình hủy lập chỉ mục, nút quay lại ở Workspace trở về `← Tiến độ lập chỉ mục` thay vì `← Tổng quan`.
   - Hộp thoại `window.confirm` gốc macOS (khi rời dự án có tệp chưa lưu hoặc chuyển sang chế độ Sửa lần đầu) có nội dung tiếng Việt nhưng 2 nút bấm là tiếng Anh `Cancel / OK`.
10. **Tiến trình LSP (`tsserver`, `pyright`) tích lũy khi chuyển qua lại nhiều dự án trong cùng một phiên**:
    - Sau khi mở lần lượt `ecommerce`, `flow app`, `docs_app`, máy chạy đồng thời `typescript-language-server` + 2× `tsserver` + `typingsInstaller` + 2× `pyright` (~550 MB RSS) cho đến khi thoát hẳn ứng dụng (khi thoát ứng dụng thì tất cả dọn sạch về 0).

---

## 4. Giới hạn của chế độ nền `orca computer` (macOS)

Các mục sau bị `orca computer` chủ động chặn trong chế độ nền (nhằm không cướp cửa sổ/con trỏ của người dùng) nên chưa bấm trực tiếp ở chế độ foreground:
- Hộp thoại hệ điều hành `NSOpenPanel` (`Mở thư mục…`, `Chọn thư mục và xuất` trong hộp thoại Xuất đồ thị).
- Native `<select>` / popup menu trên macOS (đổi `Ngôn ngữ giao diện` VI↔EN trong Cài đặt; đổi chủ đề màu đã kiểm chứng đầy đủ qua Bảng lệnh `Cmd+Shift+P`).
- Phím tắt hệ thống `Cmd+Q` (`system_shortcut_blocked`; đóng sạch ứng dụng đã kiểm chứng qua `SIGTERM` thoát với mã `0`).
- **Ghi chú cổng nghiệm thu ADR 0028:** Kết quả trên xác nhận bản đóng gói **macOS arm64** với **mock LLM cục bộ**; vẫn còn cần chạy kiểm chứng trên **Windows thật** và **nhà cung cấp AI thật** (cùng diễn tập demo 5 phút) để đóng cổng nghiệm thu.
