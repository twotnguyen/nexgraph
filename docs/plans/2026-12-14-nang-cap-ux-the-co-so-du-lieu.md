# Kế hoạch nâng cấp trải nghiệm thẻ Cơ sở dữ liệu (dùng thực tế)

- **Ngày lập:** 2026-12-14
- **Nhánh gốc:** `origin/main` (`45a67e8f`). Mỗi PR tách nhánh từ `origin/main` mới nhất, **không** tách từ `main` cục bộ (lịch sử `main` từng bị viết lại).
- **Tiếp nối:** [2026-12-12-nang-cap-co-so-du-lieu-da-so-do.md](2026-12-12-nang-cap-co-so-du-lieu-da-so-do.md) (đủ 11 góc nhìn, PR-0 đến PR-G đã merge).
- **Giới hạn số PR:** **4 PR**, gom theo tầng để mỗi PR tự kiểm thử được và không giẫm tệp của nhau. Nếu cần ít hơn, gộp PR-3 và PR-4 thành một (xem mục 7).
- **Trạng thái:** kế hoạch, chưa triển khai. Đã tự rà soát 2 lần (mục 11); lần 2 có đo lại bằng engine thật.

---

## 1. Nguồn của kế hoạch: một buổi dùng thử thật

Ngày 2026-12-14 chạy `pnpm dev` (mã ở `9a1ac318`, dữ liệu tạm cô lập qua `NEXGRAPH_USER_DATA_DIR`/`NEXGRAPH_DATA_DIR`), mở `ecommerce-backend-nestjs` (20 bảng, NestJS + Prisma, PostgreSQL) và dùng đủ 11 chế độ như một sinh viên làm đồ án. Màn hình laptop **1456×819**, mở cây tệp bên trái và Trợ lý AI bên phải, vì đó là bố cục mặc định của app.

### 1.1. Đính chính sau khi đối chiếu

Lúc dùng thử, Ma trận CRUD, Luồng truy cập và DFD **thiếu rất nhiều thao tác** (luồng `signUp` báo "0 ghi", hàng `roles.service.ts` trống, chỉ 38 luồng chạm bảng). Đối chiếu thì thấy:

- `graph.db` của dự án nằm trong `<dự án>/.nexgraph/graph.db`, lập chỉ mục lúc **2026-12-13 22:42**, tức **trước** #213 (2026-12-14 00:22, nối mã qua dịch vụ nền dùng chung) và PR-G.
- Mục 10.14 của kế hoạch cũ đã đo chính dự án này sau #213: **20/20 bảng, 144/169 luồng chạm bảng, 121 đọc / 108 ghi**. Số liệu thấy trên giao diện (18 bảng, 38 luồng) đúng bằng số **trước** #213.
- App mở lại chỉ mục cũ mà **không báo gì**. Engine chỉ so commit git và tệp đổi (`analysis/changes/freshness.py`), không biết bộ phân tích CSDL đã đổi luật.

**Kết luận:** lỗi chính không nằm ở độ chính xác của engine hiện tại mà ở chỗ **người dùng không biết dữ liệu mình đang xem được dựng bằng bộ phân tích cũ**. Đây là hạng mục P0 số 1 (mục 3, A1). Ngày "13 thg 12" ở màn hình chào là ngày lập chỉ mục thật, không phải lỗi múi giờ (bỏ khỏi danh sách lỗi).

### 1.2. Đo lại bằng engine hiện tại (đã làm khi lập kế hoạch)

Chép `ecommerce-backend-nestjs` sang thư mục tạm (bỏ `node_modules`, `.git`, `dist`, `.nexgraph`, `logs`), lập chỉ mục bằng API engine thật (`create_app` + `POST /v1/projects/{id}/index`, mã `9a1ac318`, 23,3 s), rồi gọi các endpoint của thẻ:

| Phép đo | Chỉ mục cũ (thấy trên app) | Engine hiện tại |
|---|---|---|
| Luồng chạm bảng / tổng | 38 / 169 | **144 / 169** |
| Bảng có mã truy cập | 18 / 20 | **20 / 20** |
| Cạnh đọc / ghi | 34 / 57 | **121 / 108** |
| Luồng `signUp` (`POST sign-up`) | 2 đọc · **0 ghi** | 3 đọc · **1 ghi** (User) |
| Hàm chạm bảng Order trong Ma trận CRUD (gộp theo Hàm) | | 13 hàm, đủ C/R/U, khớp mã nguồn |
| Tên tiến trình DFD mức 1 | "src 6", "src 5", "src" | **vẫn** `src 6`, `apps`, `src 5`, `src 3`, `src`, `vendors`, `payments`, `src 2` → **E6 là lỗi thật** |

**Lỗi thật tìm thêm được (A2):** bảng thông tin của Order liệt kê `createOrder` (`orders.service.ts:237`) và `PaymentsService` (`payments.service.ts:131`, `:157`) là **"điểm đọc"**, nhưng cả ba dòng đều là **dòng chú thích** (`// 9. NẾU COD → update order status = confirmed`, `// (Đánh dấu succeeded + update order status …)`). Ma trận CRUD đã loại các dòng này nên hai góc nhìn ra số khác nhau (bảng thông tin: 17 điểm đọc; CRUD: không có R cho `createOrder`). Nguyên nhân: `get_table_usage` → `_collect_table_code_refs` đọc thẳng cạnh `REFERENCES` (`reads_table`), còn CRUD đi qua bước phân loại thao tác. Đã thử, xác nhận bằng mã nguồn thật.

### 1.3. Những gì người dùng làm tốt được ngay

Phụ thuộc (hạng tạo bảng, tô đỏ cạnh khi chọn, "Sao chép thứ tự tạo/xoá"), Lược đồ quan hệ, câu kết luận của Xoá dây chuyền, gợi ý "Dùng khi:", chú thích ở mọi sơ đồ, làm mờ bảng không liên quan khi chọn. **Giữ nguyên các hành vi này**; mọi thay đổi bên dưới không được làm hỏng chúng (có test hiện tại bảo vệ).

---

## 2. Mục tiêu và tiêu chí thành công

| Mục tiêu | Đo bằng | Ngưỡng nghiệm thu |
|---|---|---|
| Không bao giờ hiển thị dữ liệu cũ mà không cảnh báo | Mở dự án lập chỉ mục bằng bản phân tích cũ hơn | Có dải cảnh báo kèm nút "Lập chỉ mục lại" ở mọi chế độ |
| Khung sơ đồ đủ lớn trên laptop | Chiều cao vùng vẽ ở 1456×819, mở cả cây tệp và Trợ lý AI | Từ ~430 px lên **≥ 560 px**; chế độ toàn khung ≥ 760 px |
| Không mất ngữ cảnh | Chọn bảng, phóng to, mở mã, quay lại thẻ | Giữ nguyên chế độ, bảng đang chọn, thẻ con của bảng thông tin và khung nhìn |
| Chọn bảng không làm nhảy sơ đồ | Phóng "Vừa đọc được" rồi bấm một bảng | Mức phóng không đổi; bảng được đưa vào tầm nhìn nếu bị che |
| Tài liệu dùng được cho báo cáo | Từ điển dữ liệu, DFD, xuất | Có cột Mô tả, giá trị enum, tên tiến trình có nghĩa, xuất PNG và DOCX |
| Phản hồi rõ khi bấm | Ô CRUD, nút Sao chép | Chi tiết hiện ngay trong tầm nhìn; sao chép không làm xê dịch bố cục |

---

## 3. Danh mục hạng mục (đánh số để tham chiếu từ PR)

Ký hiệu tầng: **E** engine (Python), **C** hợp đồng `packages/contracts`, **M** tiến trình chính/IPC, **R** renderer.

### A. Độ tin cậy dữ liệu (P0)

| # | Vấn đề quan sát | Giải pháp | Tầng |
|---|---|---|---|
| A1 | Chỉ mục dựng bằng bộ phân tích CSDL cũ, app không báo | Thêm hằng `DB_ANALYZER_REVISION` (số nguyên, bắt đầu từ `1`) ở `indexing/db/__init__.py`. **Ghi ở bảng `du_an`** (cột mới `phien_ban_phan_tich_db`, mục 4.1) **ở cuối `build_database_schema`**, không ghi theo lần lập chỉ mục: lập chỉ mục tăng dần (`pipeline/refresh.py:498`, `legacy_refresh.py:275`) chỉ dựng lại lược đồ CSDL khi tệp CSDL đổi, nên nếu ghi theo lần chạy thì một lần refresh không đụng CSDL sẽ xoá cảnh báo dù dữ liệu vẫn cũ. `get_db_schema` trả thêm `analyzer: { built: int \| null, current: int, outdated: bool }` (`built = NULL` với chỉ mục dựng trước PR-1). Renderer hiện dải cảnh báo ở đầu thẻ: "Dữ liệu CSDL được phân tích bằng phiên bản cũ. Lập chỉ mục lại để có kết quả mới nhất" + nút **Lập chỉ mục lại**. Nút gọi `onReindex` mà `WorkspaceScreen` đã có (`WorkspaceScreen.tsx:189`, có `guardLeave` hỏi khi còn tệp chưa lưu), truyền xuống qua `WorkspaceMainViews` → `DatabaseView` dưới dạng props (không import `app/` từ feature). Dải cảnh báo đóng được trong phiên, không đóng vĩnh viễn. **Quy ước:** mọi PR đổi luật trong `indexing/db/` (parser, `code_links.py`) phải tăng hằng; ghi quy ước ở đầu tệp, ở `docs/data-model.md` và thêm một test khoá giá trị hằng kèm chú thích "tăng khi đổi luật" để người rà soát thấy | E C R |
| A2 | Bảng thông tin coi **dòng chú thích** là điểm đọc (đã tái hiện, mục 1.2) nên lệch với Ma trận CRUD | Sửa ở gốc: trong `code_links.py`, luật nào sinh cạnh `reads_table`/`writes_table` từ một dòng phải bỏ dòng chú thích (`//`, `/* … */`, `*` đầu dòng trong khối JSDoc, `#` với Python) như các luật dịch vụ nền đã làm (mục 10.14 kế hoạch cũ: "dòng comment" nằm trong danh sách không nối). Sau đó `get_table_usage` và CRUD cùng ra một tập hàm. Test hồi quy dùng đúng hai đoạn mã thật ở mục 1.2. Tăng `DB_ANALYZER_REVISION` | E |
| A3 | Ba góc nhìn hành vi phải nhất quán | Thêm test bất biến trên dự án mẫu tổng hợp: với mỗi bảng, tập hàm ở `readers ∪ writers` của `get_table_usage` **bằng** tập hàng chạm bảng đó trong `get_crud_matrix(group="function")`, và mọi bảng xuất hiện trong luồng của `list_access_flows` đều có ít nhất một hàng CRUD. Giữ test này để các luật sau không làm lệch lại | E |

### B. Không gian làm việc và ngữ cảnh (P0)

| # | Vấn đề quan sát | Giải pháp | Tầng |
|---|---|---|---|
| B1 | 4 hàng công cụ trên khung (~190 px): dải tab tệp, thanh chế độ 2 hàng, hàng tìm kiếm + schema, hàng nút | **Một hàng duy nhất:** nút chọn chế độ dạng menu thả xuống có nhóm (Cấu trúc / Hành vi & mã nguồn / Tài liệu, mỗi mục kèm câu "Dùng khi:"), 3 chế độ dùng gần nhất hiện dạng tab nhanh bên cạnh; ô tìm kiếm thu gọn thành biểu tượng khi hẹp; các nút phụ (Nền giấy, Vừa khung, Vừa đọc được) gom vào menu "Hiển thị". Giữ phím mũi tên giữa các chế độ và `role="tablist"` cho tab nhanh | R |
| B2 | Dải tab tệp của trình soạn (`orders.service.ts`) vẫn hiện trên thẻ CSDL | **Đã điều tra: là chủ ý.** `WorkspaceTabBar.tsx:205` chỉ hiện hàng thẻ tài liệu khi có tài liệu đang mở (giống VS Code), và đó là lối quay về tệp vừa mở. **Không đổi.** Chế độ toàn khung (B3) tạm ẩn hàng này | — |
| B3 | Không có chế độ toàn khung | Nút **Toàn khung** (phím `F`, `Esc` để thoát) ẩn cây tệp, Trợ lý AI và thanh thẻ chính tạm thời cho riêng vùng CSDL; trạng thái không lưu sang lần mở sau | R |
| B4 | Mở bảng thông tin làm khung hẹp lại ~300 px | Bảng thông tin **nổi đè** lên phần phải của khung (không đẩy khung), kéo đổi rộng được (280–560 px, lưu theo máy), có nút thu nhỏ thành dải 40 px. Trên chế độ tài liệu (không phải canvas) giữ kiểu cột như hiện tại | R |
| B5 | Chọn bảng làm sơ đồ thu về toàn cảnh | Nguyên nhân đã xác định: `shared/ui/AutoFit.tsx` gọi lại `fitView` mỗi khi khung đổi cỡ, và mở bảng thông tin làm khung đổi cỡ. Thêm tuỳ chọn `refit: 'always' \| 'until-user-moves'` cho `AutoFit` (mặc định `always` để không đổi các thẻ khác); các chế độ canvas của CSDL dùng `until-user-moves` (đánh dấu khi có `onMoveStart` do người dùng). Khi chọn bảng mà bảng nằm ngoài tầm nhìn hoặc bị bảng thông tin che, gọi `setCenter` mềm thay vì `fitView`. Kết hợp B4 thì khung không đổi cỡ nữa | R |
| B6 | Rời thẻ rồi quay lại là mất hết trạng thái | `DatabaseView` bị gỡ khi đổi thẻ (`WorkspaceMainViews.tsx:126`). Thêm `features/database/lib/dbSession.ts`: bộ nhớ theo dự án (Map trong module, sống suốt phiên) giữ chế độ, bảng/quan hệ đang chọn, bảng thông tin mở/đóng + thẻ con, ô tìm kiếm, bộ lọc schema, khung nhìn (`x,y,zoom`) **theo từng chế độ canvas**, nhóm CRUD + ô đang chọn, luồng đang xem, mức DFD. Đồng thời giữ bản đệm dữ liệu `schema/diagnostics` theo `(projectId, revision)` để quay lại không phải tải lại. Giới hạn bộ nhớ: giữ tối đa 5 dự án gần nhất (LRU), bỏ bản đệm dữ liệu (không bỏ lựa chọn) khi vượt. Đổi `revision` thì bỏ bộ đệm dữ liệu nhưng giữ lựa chọn nếu bảng còn tồn tại | R |
| B7 | Bấm vào dòng mã là chuyển hẳn sang trình soạn | **Giữ hành vi mở mã** (dùng chung với mọi thẻ khác). Workbench chưa có cơ chế "mở từ đâu" (đã tìm `openedFrom/returnTo/backTo` trong `app/screens`: không có), nên **không** thêm nút quay lại ở đợt này. Bấm thẻ Cơ sở dữ liệu là về đúng chỗ cũ nhờ B6; test của B6 phủ kịch bản này | R (qua B6) |

### C. Hiển thị dữ liệu đúng cách (P1)

| # | Vấn đề quan sát | Giải pháp | Tầng |
|---|---|---|---|
| C1 | Kiểu enum hiện `"public"."OrderStatus"`, bị cắt | Engine chuẩn hoá kiểu khi đọc từ migration SQL: bỏ dấu ngoặc kép và schema mặc định, đánh dấu cột enum (`DbColumn.enum: string \| null`). Renderer hiện `OrderStatus` kèm chip `enum`; rê chuột thấy danh sách giá trị | E C R |
| C2 | Không thấy giá trị enum ở đâu | **Hiện trạng đã kiểm:** `prisma_parser.py` chỉ gom **tên** enum (`enums: set[str]`, dòng 117–141) để khỏi nhầm với quan hệ; `sql_ddl.py` không đọc `CREATE TYPE`; `orm_ts.py`/`orm_python.py` không đọc enum. **Phạm vi đợt này:** (1) Prisma: ghi thêm giá trị của khối `enum X { a b @map("…") }` (bỏ dòng chú thích, giữ thứ tự); (2) SQL: luật mới cho `CREATE TYPE [schema.]"X" AS ENUM ('a', 'b')` (đúng dạng mà migration Prisma sinh ra cho PostgreSQL); (3) gộp hai nguồn theo `(schema, tên)`, nguồn SQL thắng khi giá trị khác nhau và ghi vào `xung_dot_json` của bảng dùng enum. Lưu ở bảng mới `db_enum` (mục 4.1). **Ngoài phạm vi:** enum TypeORM/SQLAlchemy/Drizzle (ghi ở mục 10). `get_db_schema` trả `enums: DbEnum[]`. Hiện ở: Từ điển dữ liệu (cột "Giá trị cho phép"), UML (lớp `«enumeration»`), bảng thông tin (tooltip), Thống kê (số enum) | E C R |
| C3 | Từ điển dữ liệu thiếu cột Mô tả | Hai nguồn: (a) **từ mã nguồn**, phạm vi đợt này: Prisma `///` ngay trên trường và trên `model` (hiện `_strip_line_comment` bỏ hết chú thích, phải giữ riêng `///` trước khi bỏ), SQL `COMMENT ON COLUMN` (mở rộng `_handle_comment_table` đang chỉ đọc `COMMENT ON TABLE`); lưu vào cột mới `db_cot.mo_ta`. TypeORM `comment:` để ngoài phạm vi. (b) **người dùng tự nhập**: ô sửa ngay trong Từ điển dữ liệu, lưu ở `app.db` (bảng `chu_thich_db`, mục 4.2) nên **không mất khi lập chỉ mục lại** và không ghi vào thư mục dự án. Mô tả người dùng nhập ưu tiên hơn mô tả từ mã; có biểu tượng phân biệt hai nguồn ("từ mã" / "bạn nhập"). **Chú thích mồ côi:** khoá là `schema.bảng.cột`; khi bảng/cột không còn sau lập chỉ mục lại, chú thích không bị xoá mà hiện ở cuối Từ điển trong mục "Chú thích không còn khớp (N)", cho xoá hoặc gán sang cột khác. Xuất Markdown/DOCX dùng mô tả đã gộp | E C M R |
| C4 | Mặc định thiếu `@default(cuid())`, `@updatedAt` | Parser Prisma ghi mặc định mức ứng dụng vào `mac_dinh` dạng `cuid()`/`uuid()`/`now()`/`@updatedAt`; Từ điển hiện thêm nhãn "(ứng dụng)" để phân biệt với mặc định của CSDL | E R |
| C5 | UML dùng kiểu SQL (`TEXT`, `DECIMAL(65,30)`) | Ánh xạ kiểu SQL → kiểu khái niệm (`string`, `int`, `decimal`, `bool`, `datetime`, `json`, `bytes`, tên enum). Có công tắc "Kiểu: Khái niệm / SQL" (mặc định Khái niệm). Áp dụng cả cho Mermaid `classDiagram` | R |
| C6 | ERD khái niệm còn thuộc tính kỹ thuật, nhãn quan hệ là tên cột | Mặc định ẩn cột kiểm toán (`createdAt/By`, `updatedAt/By`, `deletedAt`, `created_at`…) với công tắc "Hiện thuộc tính kỹ thuật". Nhãn quan hệ: suy ra động từ đơn giản từ bản số ("có" cho 1–N theo hướng cha → con), người dùng sửa được (lưu qua `chu_thich_db`, loại `relation_label`). Thêm lựa chọn ký hiệu **Chen** (hình chữ nhật thực thể, hình thoi quan hệ, bản số chữ) bên cạnh ký hiệu hiện tại; mặc định giữ ký hiệu hiện tại | R (+ M cho nhãn) |
| C7 | ERD vật lý: nhãn `ON DELETE RESTRICT` lặp, huy hiệu `TABLE` thừa, nút phóng đè thẻ, chữ "React Flow" chồng chú thích | Chỉ ghi nhãn cạnh khi khác mặc định (CASCADE, SET NULL, SET DEFAULT); bỏ huy hiệu `TABLE` (chỉ hiện `VIEW`/`COLLECTION`); đặt `Controls` ở góc trên phải; bật `proOptions.hideAttribution` (giấy phép MIT cho phép, ghi công React Flow đã có trong `THIRD_PARTY_LICENSES.md`, kiểm lại trước khi tắt) | R |
| C8 | Đường nối gom trục chung nên khó lần | Rê chuột lên bảng: tô sáng cạnh và bảng nối trực tiếp, làm mờ phần còn lại (dùng lại cách của chế độ Phụ thuộc) | R |

### D. Chẩn đoán dùng được (P1)

| # | Vấn đề quan sát | Giải pháp | Tầng |
|---|---|---|---|
| D1 | 55 vấn đề là danh sách phẳng, thẻ cao ~150 px | Nhóm theo luật, tiêu đề nhóm có số lượng và mức độ, thu gọn/mở rộng; mặc định mở nhóm nặng nhất. Bộ lọc mức độ (Lỗi/Cảnh báo/Gợi ý) và ô lọc theo bảng. Mỗi mục rút còn 1 dòng (bảng.cột + câu ngắn), bấm để mở chi tiết | R |
| D2 | Không có cách sửa | Engine trả thêm `fix?: { kind: 'prisma' \| 'sql'; snippet: string }` cho các luật sửa được bằng một dòng: `missing_fk_index` (`@@index([userID])` nếu nguồn là Prisma, `CREATE INDEX ... ON ...` nếu SQL), `missing_primary_key` (gợi ý `id`), `fk_cycle`/`deep_cascade_chain` không có `fix`. Nút **Sao chép cách sửa** từng mục và **Sao chép tất cả** cho cả nhóm | E C R |
| D3 | Mã luật `missing_fk_index` tràn ngang | Thay bằng tên nhóm tiếng Việt; mã luật chỉ hiện trong tooltip | R |
| D4 | Không thấy vấn đề trên sơ đồ | Huy hiệu số vấn đề ở góc thẻ bảng (ERD vật lý, khái niệm, UML); bấm huy hiệu mở bảng thông tin ở thẻ Chẩn đoán | R |

### E. Ma trận CRUD, Luồng, DFD (P1)

| # | Vấn đề quan sát | Giải pháp | Tầng |
|---|---|---|---|
| E1 | Bấm ô CRUD không thấy gì (chi tiết ở dưới bảng, ngoài màn hình) | Chi tiết mở trong **bảng bên phải** (dùng lại khung bảng thông tin) hoặc ô nổi cạnh ô vừa bấm; Esc để đóng | R |
| E2 | Hai thanh cuộn lồng nhau; chỉ thấy ~7 cột | Một vùng cuộn duy nhất; cố định cột "Tệp/Khối/Hàm" bên trái và hàng tiêu đề; rút gọn đường dẫn thành tên tệp (đầy đủ ở tooltip); nút **Xoay trục** (hàng = bảng) | R |
| E3 | Bảng thông tin liệt kê `createOrder` 3 lần, không rõ C/U/D | Gộp theo hàm, kèm chip thao tác (`C U`) và số dòng; bấm mở danh sách dòng | R |
| E4 | Danh sách luồng không có method/path | Hiện `detail` (ví dụ `POST /sign-up`) ngay dưới tên luồng; lọc nhanh theo method | R |
| E5 | Sơ đồ tuần tự cuộn ngang trong ô nhỏ, tên lifeline bị cắt | Nút **Mở rộng** (dùng toàn khung B3); phóng to/thu nhỏ; tên lifeline xuống dòng tối đa 2 dòng thay vì cắt | R |
| E6 | DFD đặt tên tiến trình theo khối kiến trúc: đo lại bằng engine hiện tại vẫn ra `src 6`, `apps`, `src 5`, `src 3`, `src`, `vendors`, `payments`, `src 2` (mục 1.2) | Engine (`analysis/db/dfd.py::_process_of`): **mặc định gom tiến trình theo thư mục tính năng** của điểm vào, không theo khối: lấy đường dẫn các tệp điểm vào, bỏ tiền tố chung dài nhất tính theo thư mục (`src/apps/`), lấy đoạn kế tiếp (`orders`, `payments`, `auth`); tệp nằm ngay ở tiền tố chung thì về tiến trình "Gốc". Chỉ dùng tên khối khi khối có tên **không** chung, tức không khớp `^(src\|app\|apps\|lib\|server\|backend)( \d+)?$`, "Khác" hay "Cụm quanh …", **và** mọi điểm vào của khối cùng một thư mục tính năng (tránh gom hai module vào một khối do community detection). `DbDfdProcess.source` thêm `'module'`; `id` mới dạng `proc:module:<thư mục>` (mức 2 vẫn nhận id cũ `proc:block:`/`proc:dir:` và trả 404 như đã thiết kế, giao diện tự về mức 1). Renderer: đánh số tiến trình `1.0, 2.0…` theo thứ tự hiển thị (mức 2: `1.1, 1.2…`), kho dữ liệu `D1 \| Category` theo thứ tự tên bảng; xuất Mermaid DFD dùng cùng số hiệu | E C R |
| E7 | Tác nhân chỉ là "Máy khách HTTP"/"Nguồn sự kiện"; không đổi tên được | Cho đổi tên tác nhân và tiến trình ngay trên sơ đồ (nhấp đúp), lưu qua `chu_thich_db` (loại `dfd_label`); xuất Mermaid DFD dùng tên đã đổi. Cho **tách** một tác nhân thành nhiều (ví dụ "Khách hàng", "Người bán", "Quản trị") bằng cách gán từng tiến trình mức 1 cho một tác nhân (lưu cùng nơi) | M R |
| E8 | "Mức 2 · Điểm vào" bị vô hiệu không lý do | Tooltip "Chọn một tiến trình ở mức 1 để chia nhỏ" và làm nổi nút **Chia nhỏ** khi đã chọn | R |
| E9 | Xoá dây chuyền: chọn bảng gốc khó; nút `↳` không nhãn; bỏ qua xoá mềm | Danh sách chọn có ô tìm và nhãn "có CASCADE"; mặc định chọn bảng có chuỗi CASCADE dài nhất; `↳` có nhãn "Xem bảng này". Engine trả `soft_delete_columns` khi bảng có `deletedAt`/`deleted_at`/`is_deleted`; renderer ghi chú "Ứng dụng có thể xoá mềm, ON DELETE chỉ áp dụng khi xoá thật" | E C R |

### F. Xuất và sao chép (P1)

| # | Vấn đề quan sát | Giải pháp | Tầng |
|---|---|---|---|
| F1 | Không có PNG | Xuất PNG của khung đang xem bằng kênh có sẵn `export:png` (`capturePage(rect)`), tỉ lệ 2× để in rõ; tự tạm ẩn các nút điều khiển trong lúc chụp; tên tệp `<dự án>-<chế độ>.png`. Với sơ đồ lớn hơn khung: chụp sau khi `fitView` tạm thời rồi trả lại khung nhìn cũ | R (M nếu cần thêm tham số tỉ lệ) |
| F2 | Không có DOCX | Engine `analysis/export/db_docx.py` dựng OOXML **bằng `zipfile` của thư viện chuẩn, không thêm phụ thuộc**: trang bìa ngắn, Lược đồ quan hệ, Từ điển dữ liệu (kèm mô tả đã gộp và giá trị enum), Thống kê, Chẩn đoán. Kiểu bảng dùng style dựng sẵn của Word. Định dạng xuất mới `docx` trong `DbExportFormat`. Kiểm thử mở lại bằng cách giải nén và đối chiếu XML (không cần Word) | E C R |
| F3 | Ba lối vào xuất, tên nút đổi qua lại | Một nút **Xuất** cố định trong thanh công cụ CSDL; menu chia hai nhóm "Sơ đồ đang xem" (PNG/SVG/HTML/Mermaid theo chế độ) và "Tài liệu cả CSDL" (DOCX/Markdown/SQL/CSV). Nút "Xuất..." trên thanh tiêu đề không đổi (thuộc workbench) | R |
| F4 | Lần đầu xuất ghi thẳng vào Downloads | Lần xuất đầu tiên của mỗi dự án mở hộp thoại chọn nơi lưu (mặc định Downloads), các lần sau dùng thư mục đã chọn như hiện tại; thông báo xuất có nút "Mở thư mục" và "Đổi thư mục" | M R |
| F5 | "Sao chép Markdown" làm nút nhảy hàng | Phản hồi tại chỗ: nhãn nút đổi thành "✓ Đã sao chép" trong 2 giây, giữ nguyên độ rộng (`min-width` bằng nhãn dài nhất); áp dụng cho mọi nút sao chép của thẻ (dùng chung một hook `useCopyFeedback`) | R |

### G. Trau chuốt (P2)

| # | Giải pháp | Tầng |
|---|---|---|
| G1 | Tìm kiếm: chip ghi "4/20 khớp"; tô sáng cột khớp trên thẻ bảng và trong Từ điển; ẩn ô tìm ở chế độ không dùng tới (Thống kê, DFD mức 0) | R |
| G2 | Ẩn nhóm chip schema khi chỉ có một schema | R |
| G3 | Thống kê: thêm số enum, số chỉ mục, tỉ lệ khoá ngoại có chỉ mục, tóm tắt Chẩn đoán theo nhóm; bỏ ô "View" và "Bảng đứng riêng" khi bằng 0 (gom vào một dòng chú thích) | R |
| G4 | Nền giấy: xem trước dạng trang A4 (khung trang + lề) thay vì chỉ đổi nền | R |
| G5 | Bảng thông tin: đổi "Cột & Xóa" thành hai thẻ "Cột" và "Mô phỏng xoá" | R |

---

## 4. Thay đổi lưu trữ và hợp đồng

### 4.1. `graph.db` v10 → v11 (PR-1)

Thêm theo kiểu luỹ đẳng như `_add_v10_columns`:

```sql
ALTER TABLE du_an ADD COLUMN phien_ban_phan_tich_db INTEGER;                    -- A1, NULL = dựng trước PR-1; ghi ở cuối build_database_schema
ALTER TABLE db_cot ADD COLUMN mo_ta TEXT CHECK (mo_ta IS NULL OR length(mo_ta) <= 2000);  -- C3a
ALTER TABLE db_cot ADD COLUMN ten_enum TEXT;                                      -- C1, tên enum đã chuẩn hoá
CREATE TABLE db_enum (                                                            -- C2
    ma_enum      INTEGER PRIMARY KEY,
    schema_ten   TEXT NOT NULL DEFAULT 'public',
    ten          TEXT NOT NULL CHECK (length(trim(ten)) BETWEEN 1 AND 255),
    gia_tri_json TEXT NOT NULL CHECK (json_valid(gia_tri_json) AND json_type(gia_tri_json) = 'array'),
    ma_tep       INTEGER REFERENCES tep (ma_tep) ON DELETE CASCADE,
    dong_bat_dau INTEGER CHECK (dong_bat_dau IS NULL OR dong_bat_dau >= 1),
    UNIQUE (schema_ten, ten)
);
```

- `GRAPH_SCHEMA_VERSION = 11`, thêm `_add_v11_columns`; `graph.sql` (bản dựng mới) cập nhật tương ứng.
- Mở `graph.db` v10 cũ: di trú được, các cột mới để `NULL` nên A1 báo "cần lập chỉ mục lại".
- Cập nhật `docs/data-model.md` (số bảng, các cột mới, quy ước `DB_ANALYZER_REVISION`), `design/database/kiem_thu.py` (kiểm v11) và mọi nơi ghi cứng số phiên bản/số bảng (tìm `GRAPH_SCHEMA_VERSION`, "19 bảng", "v10" trong tài liệu và test).

### 4.2. `app.db` v4 → v5 (PR-1)

```sql
CREATE TABLE chu_thich_db (
    ma_du_an     TEXT NOT NULL,
    loai         TEXT NOT NULL CHECK (loai IN ('column_desc', 'table_desc', 'relation_label', 'dfd_label', 'dfd_actor')),
    khoa         TEXT NOT NULL CHECK (length(khoa) BETWEEN 1 AND 512),   -- vd "public.Order.status", "proc:module:orders"
    gia_tri      TEXT NOT NULL CHECK (length(gia_tri) <= 2000),
    cap_nhat_luc INTEGER NOT NULL,
    PRIMARY KEY (ma_du_an, loai, khoa)
);
```

Giữ ở `app.db` (thư mục dữ liệu của app) để: không mất khi lập chỉ mục lại, không ghi vào thư mục dự án của người dùng, không lẫn vào git. Giá trị rỗng = xoá dòng.

### 4.3. API engine (PR-1)

| Endpoint | Thay đổi |
|---|---|
| `GET .../database/schema` | thêm `analyzer`, `enums`, `DbColumn.enum`, `DbColumn.description`, `DbColumn.default_origin: 'db' \| 'app' \| null` |
| `GET .../database/diagnostics` | thêm `fix` tuỳ chọn |
| `GET .../database/dfd` | tiến trình `source: 'module'`; nhãn theo thư mục tính năng (E6) |
| `GET .../database/table-usage` | thêm `soft_delete_columns` (E9) |
| `GET/PUT .../database/annotations` | **mới**; PUT nhận `{ loai, khoa, gia_tri }`, kiểm độ dài và `loai` ở engine; trả toàn bộ chú thích của dự án |
| `POST .../database/export` | định dạng mới `docx`; Markdown/DOCX dùng mô tả đã gộp |

Mọi endpoint giữ lọc `SourcePolicy` (`keep_file`): mô tả và enum của tệp bị chặn không lộ ra.

### 4.4. Hợp đồng và IPC

- `packages/contracts/src/db-types.ts`: các trường ở 4.3, `DbEnum`, `DbAnnotation`, `DbExportFormat` thêm `'docx'`.
- Kênh IPC mới: `db:annotations:get`, `db:annotations:set` (kiểm tham số ở tiến trình chính, giới hạn độ dài như engine). Cập nhật `ipc-channels.test.ts` và mock `installNexgraph` trong `apps/desktop/src/renderer/src/test-utils.ts`.
- Không thêm kênh cho PNG (dùng `export:png` có sẵn); nếu cần tỉ lệ 2× thì thêm tham số tuỳ chọn và kiểm ở tiến trình chính.

---

## 5. Lộ trình 4 PR

| PR | Nhánh | Hạng mục | Phụ thuộc | Cỡ ước lượng | Rủi ro |
|---|---|---|---|---|---|
| **PR-1: Dữ liệu và hợp đồng** | `feat/db-ux-data` | A1, A2, A3, C1, C2, C3a, C4, D2, E6, E9 (phần engine), F2 (engine), mục 4 trọn vẹn; renderer chỉ thêm **dải cảnh báo A1** và hiển thị tối thiểu các trường mới (để test hợp đồng end-to-end) | Không | 4–5 ngày | Trung bình: di trú v11 + app v5; đổi nhãn DFD làm đổi `id` tiến trình (mức 2 tự về mức 1 như đã thiết kế) |
| **PR-2: Vỏ và không gian làm việc** | `feat/db-ux-shell` | B1, B3, B4, B5, B6 (kèm kịch bản B7), F3, F5, G1, G2, G5 | Không (làm song song PR-1 được: khác tệp, chỉ đụng renderer) | 4–5 ngày | Trung bình: `DatabaseView.tsx` (990 dòng) và `database.css` (2978 dòng) đổi nhiều; `AutoFit` dùng chung nên chỉ thêm tuỳ chọn, không đổi mặc định |
| **PR-3: Góc nhìn cấu trúc và tài liệu** | `feat/db-ux-structure` | C1–C3 (giao diện), C3b (ô sửa mô tả), C5, C6, C7, C8, D1, D3, D4, E9 (giao diện), G3, G4 | PR-1 (trường mới), PR-2 (khung bảng thông tin, `dbSession`) | 4–5 ngày | Thấp–trung bình: chủ yếu trình bày; ký hiệu Chen là phần mới nhất |
| **PR-4: Hành vi, DFD và xuất** | `feat/db-ux-behavior-export` | E1–E5, E6–E8 (giao diện + đổi tên), F1, F2 (giao diện), F4; đo lại A2 trên app thật; cập nhật tài liệu | PR-1, PR-2 | 4–5 ngày | Trung bình: chụp PNG phụ thuộc kích thước cửa sổ; đổi tên tác nhân phải đi tới Mermaid |
| **Tổng** | | | | **16–20 ngày** | |

**Thứ tự:** PR-1 và PR-2 song song → PR-3 và PR-4 song song (khác chế độ, khác tệp `modes/*`; điểm chạm chung duy nhất là `DatabaseView.tsx` nên PR nào merge sau phải rebase).

**Ranh giới tệp để tránh xung đột:**

| Tệp/thư mục | PR-1 | PR-2 | PR-3 | PR-4 |
|---|---|---|---|---|
| `engine/**`, `packages/contracts/**`, `apps/desktop/src/main/**` | ✔ | | | (F4 nhỏ) |
| `DatabaseView.tsx`, `DbModeBar.tsx`, `dbModes.ts`, `lib/dbSession.ts`, `shared/ui/AutoFit.tsx` | dải cảnh báo | ✔ | | |
| `DbTableInspector.tsx` | | khung nổi, G5 | thẻ Chẩn đoán, enum | E3 |
| `modes/PhysicalErdMode`, `ConceptualErdMode`, `UmlClassMode`, `DataDictionaryMode`, `StatsMode`, `CascadeTreeMode`, `RelationalSchemaMode` | | | ✔ | |
| `modes/CrudMatrixMode`, `AccessFlowMode`, `DfdMode`, `SequenceDiagram.tsx` | | | | ✔ |
| `database.css` | | phần vỏ | phần cấu trúc | phần hành vi |

---

## 6. Chi tiết từng PR

### PR-1: Dữ liệu và hợp đồng (`feat/db-ux-data`)

1. **Sửa A2 trước** (bỏ dòng chú thích khỏi luật sinh `reads_table`/`writes_table`) + test bất biến A3. Số đo gốc đã có ở mục 1.2; script đo (gọi `create_app` + `POST /index` trên bản sao trong thư mục tạm) giữ ở thư mục tạm, không đưa vào repo, chạy lại sau khi sửa và ghi kết quả vào mục 9.
2. **Di trú** v11 và app v5 (mục 4.1, 4.2) + `kiem_thu.py`.
3. **`DB_ANALYZER_REVISION`** + ghi vào `du_an` ở cuối `build_database_schema` (cả lập chỉ mục đầy đủ lẫn hai đường refresh) + `analyzer` trong `get_db_schema`.
4. **Parser:** enum (giá trị enum Prisma, SQL `CREATE TYPE … AS ENUM`), mô tả (Prisma `///`, SQL `COMMENT ON COLUMN`), mặc định mức ứng dụng (Prisma). Chuẩn hoá kiểu enum từ migration SQL.
5. **Chẩn đoán:** trường `fix` cho `missing_fk_index`, `missing_primary_key`.
6. **DFD:** đặt tên theo thư mục tính năng (E6); test với ba dạng cây thư mục: NestJS `src/apps/<module>`, `src/modules/<module>`, Express phẳng `routes/<x>.js`; và trường hợp khối kiến trúc có tên thật thì **giữ tên khối**.
7. **Xoá mềm:** `soft_delete_columns` trong `table-usage`.
8. **Chú thích:** `GET/PUT annotations` + IPC + mock.
9. **DOCX:** `db_docx.py` + định dạng `docx`.
10. **Renderer tối thiểu:** dải cảnh báo A1 trong `DatabaseView`; prop mới `onReindex?: () => void` truyền từ `WorkspaceScreen` (đã có `guardLeave`) qua `WorkspaceMainViews`; không có prop thì dải cảnh báo chỉ hiện chữ, không có nút.

**Kiểm thử engine:**

- `test_db_schema_v11_migration.py`: mở `graph.db` v10 mẫu → v11, cột mới `NULL`, `analyzer.outdated = true`; lập chỉ mục mới → `outdated = false`; **refresh tăng dần chỉ sửa tệp `.ts` không liên quan CSDL trên chỉ mục cũ → vẫn `outdated = true`** (bảo vệ quyết định ghi ở `du_an`); refresh có sửa `schema.prisma` → `outdated = false`.
- `test_db_code_links_comments.py` (A2): hai đoạn mã thật ở mục 1.2 không sinh cạnh; `//`, `/* */` nhiều dòng, `*` trong JSDoc, `#` Python; lời gọi thật ngay sau dòng chú thích vẫn được nối.
- `test_db_view_consistency.py` (A3): bất biến readers∪writers = hàng CRUD theo hàm, trên fixture NestJS + Prisma có dịch vụ nền dùng chung.
- `test_db_enums.py`: Prisma có `@map` và chú thích trong khối; `CREATE TYPE "public"."OrderStatus" AS ENUM (...)` như migration Prisma; gộp hai nguồn trùng và khác giá trị (ghi xung đột); enum trùng tên ở hai schema; enum không dùng; cột kiểu `"public"."X"` → `enum = "X"`.
- `test_db_descriptions.py`: `///` một dòng, nhiều dòng, trên model; `COMMENT ON COLUMN`; mô tả dài hơn 2000 ký tự bị cắt; tệp bị `SourcePolicy` chặn không lộ mô tả.
- `test_db_diagnostics_fix.py`: snippet Prisma vs SQL theo `nguon` của bảng; cột ghép.
- `test_db_dfd_module_names.py`: ba cây thư mục ở bước 6; cây giống hệt `ecommerce-backend-nestjs` (`src/apps/{auth,orders,payments,vendors,…}`, khối do community detection tên `src N`/`apps`) phải ra tên module, **không còn** `src N`; khối có tên thật và chỉ chứa một module thì giữ tên khối; khối tên thật nhưng trộn hai module thì tách theo module; tiến trình mức 2 mở được bằng id mới; id cũ `proc:block:…` trả 404.
- `test_db_annotations_api.py`: PUT/GET, giá trị rỗng xoá, `loai` lạ → 400, quá dài → 400, dự án lạ → 404.
- `test_db_docx.py`: giải nén, kiểm `[Content_Types].xml`, `word/document.xml` có đủ bảng; ký tự tiếng Việt và ký tự XML đặc biệt (`<`, `&`) được thoát đúng.
- **Đột biến:** tối thiểu cho A1 (không ghi phiên bản, so sánh sai), enum (bỏ chuẩn hoá ngoặc kép), DFD (luôn dùng tên khối/luôn dùng thư mục), annotations (bỏ kiểm `loai`).

**Kiểm thử desktop:** `ipc-channels.test.ts`, test IPC annotations ở tiến trình chính, `DatabaseView.test.tsx` thêm ca dải cảnh báo A1 hiện/ẩn và nút lập chỉ mục lại.

### PR-2: Vỏ và không gian làm việc (`feat/db-ux-shell`)

1. **`lib/dbSession.ts`** (B6) + test đơn vị: lưu/khôi phục theo dự án, bỏ bảng không còn tồn tại, đổi `revision`.
2. **Thanh công cụ một hàng** (B1): `DbModeBar` thành nút chọn chế độ có nhóm + tab nhanh 3 chế độ gần nhất; menu "Hiển thị"; giữ `aria` và phím mũi tên; giữ test `DbModeBar.test.tsx`, `dbModeBar.css.test.ts` (sửa cho cấu trúc mới, không xoá ca bảo vệ hành vi).
3. **Toàn khung** (B3) với `F`/`Esc`; không bắt phím khi tiêu điểm ở ô nhập.
4. **Bảng thông tin nổi** (B4) kéo đổi rộng, thu nhỏ; lưu độ rộng trong `localStorage`.
5. **`AutoFit` tuỳ chọn `refit`** (B5) + `setCenter` khi chọn bảng bị che.
6. **Nút Xuất hợp nhất** (F3), **`useCopyFeedback`** (F5), **G1, G2, G5**.
7. **Truy cập bằng bàn phím và trình đọc màn hình:** menu chọn chế độ đóng bằng `Esc` và trả tiêu điểm về nút; bảng thông tin nổi có `role="complementary"` + nhãn, tay kéo đổi rộng điều khiển được bằng phím mũi tên (`role="separator"`, `aria-valuenow`); toàn khung báo qua vùng `aria-live`. Kiểm cả giao diện **Sáng và Tối**.

**Kiểm thử:** `DatabaseView.session.test.tsx` mới (chọn bảng → gỡ → gắn lại → còn chọn; khung nhìn theo chế độ; bảng bị xoá sau lập chỉ mục lại thì bỏ chọn); `DatabaseView.fit.test.tsx` thêm ca "chọn bảng không gọi `fitView`"; `AutoFit` test cho cả hai giá trị `refit`; test phím `F`/`Esc`; test sao chép không đổi số hàng của thanh công cụ. **Đo bằng app thật:** chiều cao vùng vẽ ở 1456×819 trước/sau, ghi vào mục 9.

### PR-3: Góc nhìn cấu trúc và tài liệu (`feat/db-ux-structure`)

1. **Enum và mô tả** trên ERD vật lý, bảng thông tin, Từ điển (cột "Mô tả", "Giá trị cho phép"), UML (`«enumeration»`).
2. **Sửa mô tả tại chỗ** (C3b) trong Từ điển: nhấp đúp hoặc nút bút; Enter lưu, Esc huỷ; báo lỗi khi lưu thất bại và giữ nội dung đang gõ.
3. **UML kiểu khái niệm** (C5) + Mermaid.
4. **ERD khái niệm** (C6): ẩn cột kiểm toán, nhãn động từ sửa được, ký hiệu Chen.
5. **ERD vật lý gọn** (C7) + **tô sáng khi rê chuột** (C8) + **huy hiệu chẩn đoán** (D4).
6. **Chẩn đoán nhóm theo luật** (D1, D3) + sao chép cách sửa (D2).
7. **Xoá dây chuyền** (E9) và **Thống kê** (G3), **Nền giấy A4** (G4).

**Kiểm thử:** cập nhật `ConceptualParts.test.tsx`, `UmlParts.test.tsx`, `umlMermaid.test.ts` (kiểu khái niệm vẫn qua ràng buộc Mermaid đã biết), `DatabaseView.docs.test.tsx` (mô tả, enum, sửa và lưu), `DatabaseView.statsuml.test.tsx`; test mới cho nhóm Chẩn đoán và sao chép cách sửa; `lib/conceptualView.test.ts` cho ẩn cột kiểm toán và nhãn động từ.

### PR-4: Hành vi, DFD và xuất (`feat/db-ux-behavior-export`)

1. **CRUD** (E1, E2): chi tiết ở bảng bên phải, một vùng cuộn, cột/tiêu đề cố định, xoay trục.
2. **Bảng thông tin readers/writers gộp theo hàm** (E3).
3. **Luồng** (E4, E5): method/path trong danh sách, sơ đồ tuần tự mở rộng và phóng.
4. **DFD** (E6–E8): số hiệu tiến trình/kho, đổi tên và tách tác nhân, gợi ý mức 2; Mermaid dùng tên đã đổi.
5. **PNG** (F1), **DOCX** trong menu (F2), **hộp thoại lần đầu** (F4).
6. **Đo lại A2 trên app thật** sau khi cả 4 PR vào, ghi mục 9.
7. **Tài liệu:** `docs/architecture.md` (mô tả thẻ CSDL), `docs/data-model.md` (đã sửa ở PR-1, kiểm lại), README nếu có ghi số định dạng xuất.

**Kiểm thử:** `DatabaseView.crud.test.tsx` (chi tiết trong tầm nhìn, xoay trục, cột cố định), `DatabaseView.flows.test.tsx` (method/path, mở rộng), `modes/DfdMode.test.tsx` (số hiệu, đổi tên, tách tác nhân, Mermaid theo tên mới), test PNG (gọi `export:png` với vùng đúng, ẩn/hiện điều khiển), test hộp thoại lần đầu ở tiến trình chính.

---

## 7. Phương án gộp nếu cần ít PR hơn

- **3 PR:** gộp PR-3 và PR-4 thành "Góc nhìn và xuất" (8–10 ngày, một PR rất lớn, khó rà soát). Chỉ nên gộp nếu làm tuần tự một người.
- **Không khuyến nghị** gộp PR-1 vào PR-2: di trú dữ liệu và đổi vỏ giao diện có rủi ro khác nhau, gộp lại thì khó khoanh vùng khi CI đỏ.

---

## 8. Ràng buộc bắt buộc (giữ xanh CI)

1. **i18n:** mọi chuỗi mới qua `tr()/msg()`; bản tiếng Anh tuỳ chọn (`CHECK_I18N=1`), không chặn.
2. **Ranh giới module:** `pnpm rules:strict` xanh; `features/database/` không import `app/` hay feature khác (nút "Lập chỉ mục lại" nhận qua props từ workspace); `analysis/db/*` không import `interfaces`/`pipeline`.
3. **IPC:** kênh mới cập nhật `ipc-channels.test.ts` và mock `installNexgraph`.
4. **Bảo mật SQLite:** kết nối mới (`app.db` v5) giữ `PRAGMA trusted_schema = OFF`; chú thích là dữ liệu người dùng nhập, luôn gắn tham số (không nối chuỗi SQL), kiểm độ dài ở cả tiến trình chính và engine.
5. **`SourcePolicy`:** mô tả, enum, `fix` và DOCX không lộ nội dung của tệp bị chặn.
6. **Giấy phép:** không thêm phụ thuộc (DOCX dựng bằng `zipfile`; PNG dùng `capturePage`). Nếu tắt chữ "React Flow", kiểm `THIRD_PARTY_LICENSES.md` đã ghi công React Flow (MIT).
7. **Trang `nxpage://`** không gọi CDN ngoài (DOCX/PNG không nhúng phông từ mạng).
8. **Hiệu năng:** một dự án 100 bảng và dự án tổng hợp 150 mô-đun của PR-G không chậm hơn quá 10% ở `get_db_schema` và DFD mức 1.
9. **Cô lập khi chạy thử:** luôn đặt `NEXGRAPH_DATA_DIR`, `NEXGRAPH_USER_DATA_DIR` tạm; lưu ý `graph.db` nằm ở `<dự án>/.nexgraph/` nên **lập chỉ mục lại trên bản sao của dự án**, không trên thư mục thật của người dùng.

---

## 9. Nghiệm thu (điền khi làm)

| Phép đo | Trước | Sau |
|---|---|---|
| Chiều cao vùng vẽ ERD, 1456×819, cây tệp + Trợ lý AI mở | ~430 px (đo bằng ảnh chụp) | Đo bằng app thật 2026-12-17 (`bcd59c89`): **628 px** ở khung nhìn 1456×819 (≈ 592 px nếu đo trên ảnh chụp như cột Trước). Đạt mục tiêu ≥ 560 px |
| Như trên, mở bảng thông tin | ~430 × 470 px | Đo bằng app thật 2026-12-17: bảng thông tin nổi đè, bề rộng khung vẽ giữ nguyên (778 px), cao 606 px (chú giải xuống dòng lấy 22 px) |
| Như trên, toàn khung | không có | Đo bằng app thật 2026-12-17: **714 px** ở khung nhìn 1456×819. **Chưa đạt** mục tiêu ≥ 760 px |
| Bảng Order: hàm ở bảng thông tin (đọc ∪ ghi) / hàng CRUD theo hàm | 13 hàm + 3 dòng chú thích bị tính là "đọc" (`createOrder@237`, `PaymentsService@131,157`) / 13 hàm | PR-1 (đã đo): 13 hàm / 13 hàm, cùng một tập, 0 dòng chú thích |
| Luồng `signUp`: số ghi | 0 (chỉ mục cũ) · 1 (engine hiện tại, đã đo) | PR-1 (đã đo): 1 |
| Luồng chạm bảng / cạnh đọc / cạnh ghi | 144/169 · 121 · 108 (engine hiện tại, đã đo) | PR-1 (đã đo): 144/169 · 121 · 108 |
| Tiến trình DFD mức 1 có tên chung | 6/8 (`src 6`, `apps`, `src 5`, `src 3`, `src`, `src 2`) | PR-1 (đã đo): 0/22 (`products`, `orders`, `payments`, `users`…) |
| Mở chỉ mục cũ: có cảnh báo | không | PR-1: engine trả `analyzer.outdated`, có test; dải nhắc đã nối ở giao diện, chưa thử bằng app thật |
| Kịch bản "chọn bảng → mở mã → quay lại" giữ trạng thái | không | PR-2: có test tự động (`DatabaseView.session.test.tsx`: gỡ rồi gắn lại thẻ); chưa thử bằng app thật |
| Enum và mô tả cột ở Từ điển, sửa mô tả tại chỗ | không hiện enum, không sửa được | PR-3: có test tự động (lưu, `Esc` huỷ, lưu lỗi giữ chữ đang gõ, chú thích mồ côi); chưa thử bằng app thật |
| Danh sách chẩn đoán | một danh sách phẳng, tên luật là mã | PR-3: nhóm theo luật, lọc theo mức và theo bảng, sao chép cách sửa; có test tự động; chưa thử bằng app thật |
| Ký hiệu Chen, trang A4 ở Nền giấy | không có | PR-3: có (logic Chen có test); hình vẽ chưa xem bằng app thật |
| Ma trận CRUD: xem dòng mã của một ô, đọc bảng nhiều tệp | chi tiết nằm dưới bảng, đường dẫn dài, một trục | PR-4: chi tiết ở bên phải (`Esc` đóng), cột tên tệp ghim, nút Xoay trục, hàm đọc/ghi ở bảng thông tin gộp theo hàm; có test tự động; chưa thử bằng app thật |
| Luồng: nhận ra endpoint, đọc sơ đồ tuần tự | chỉ tên hàm, sơ đồ cố định | PR-4: method + đường dẫn, lọc theo method, Mở rộng, phóng to/thu nhỏ, tên lifeline 2 dòng; có test tự động; chưa thử bằng app thật |
| DFD: số hiệu, đổi tên tác nhân, Mermaid mang tên mới | không | PR-4: có test giao diện và test API xuất Mermaid; chưa thử bằng app thật |
| Xuất PNG, nơi lưu lần đầu | không có PNG ở thẻ này, lần đầu tự ghi vào `.nexgraph` | PR-4: PNG 2× sau `fitView` tạm, lần đầu hỏi thư mục, thông báo có "Đổi thư mục"; thử bằng app thật 2026-12-17 (hộp thoại lưu trả lời bằng script): ERD vật lý đúng (1708×1252, đủ sơ đồ, khung nhìn trả về như cũ); DFD và sơ đồ tuần tự ban đầu bị cắt theo vùng cuộn, đã sửa bằng lớp phủ chứa trọn SVG và thử lại: DFD 1719×1940 đủ 12 tiến trình, tuần tự "Hiện đủ" 2160×996 đủ 6 lifeline |

**Kịch bản dùng thử cuối (bằng app thật, dữ liệu tạm):** mở dự án lập chỉ mục bằng bản cũ → thấy cảnh báo → lập chỉ mục lại → ERD: "Vừa đọc được", chọn Order (không nhảy), mở mã, quay lại (còn nguyên) → Từ điển: thấy enum, sửa mô tả cột `status`, lập chỉ mục lại, mô tả vẫn còn → Chẩn đoán: sao chép tất cả cách sửa của nhóm khoá ngoại thiếu chỉ mục → DFD: tên tiến trình là tên module, đổi "Máy khách HTTP" thành "Khách hàng", xuất Mermaid thấy tên mới → xuất PNG ERD và DOCX tài liệu, mở DOCX bằng Word/LibreOffice.

---

## 10. Rủi ro và ngoài phạm vi

| Rủi ro | Giảm thiểu |
|---|---|
| Di trú v11 trên `graph.db` lớn | Chỉ `ALTER TABLE ADD COLUMN` và `CREATE TABLE`, không tái tạo bảng; đo thời gian trên dự án 100 bảng |
| Đặt tên DFD theo thư mục sai với cấu trúc lạ | Chỉ dùng khi tên khối là tên chung; có đổi tên thủ công (E7) làm lối thoát |
| Ký hiệu Chen rối với 20+ thực thể | Ký hiệu hiện tại vẫn là mặc định; Chen kèm cảnh báo khi vượt 12 thực thể và gợi ý lọc |
| Chụp PNG ra ảnh mờ hay thiếu phần | Tỉ lệ 2×, chụp sau `fitView` tạm; test kích thước vùng chụp |
| PR-2 đổi nhiều CSS dễ vỡ bố cục chỗ khác | Chỉ đụng lớp `db-*`; chụp ảnh so sánh 4 chế độ ở 1456×819 và 1920×1080 trước khi mở PR |

**Ngoài phạm vi đợt này:** để Nex tự đề xuất mô tả cột (có thể làm sau trên nền `chu_thich_db`); chỉnh sửa lược đồ trực tiếp trên ERD; đồng bộ chú thích ngược vào `schema.prisma`; nút "Quay lại Cơ sở dữ liệu" (workbench chưa có cơ chế "mở từ đâu", B7); enum của TypeORM/SQLAlchemy/Drizzle và `comment:` của TypeORM (C2, C3); thay đổi hàng thẻ tài liệu của workbench (B2).

**Hoàn tác:** di trú v11 và app v5 chỉ thêm cột/bảng, nhưng engine từ chối CSDL có `user_version` mới hơn mình (`core/schema/db.py:327`, `SchemaVersionError`), nên **bản app cũ không mở được `graph.db` v11**. Nếu phải lùi PR-1: xoá `<dự án>/.nexgraph/graph.db` rồi lập chỉ mục lại (đồ thị dựng lại được từ mã nguồn); `app.db` v5 nằm ở thư mục dữ liệu của app nên cần ghi rõ cách lùi trong mô tả PR-1 (chú thích người dùng nhập sẽ mất nếu xoá `app.db`). Đây là lý do PR-1 phải merge riêng, trước, và qua CI đủ. Mỗi PR merge kiểu squash nên lùi được từng PR độc lập (PR-3/PR-4 lùi không ảnh hưởng PR-1/PR-2).

---

## 11. Tự chấm kế hoạch

| Tiêu chí | Lần 1 | Lần 2 | Đã sửa gì |
|---|---|---|---|
| Dựa trên bằng chứng | 6 | 9,5 | Lần 1 còn suy đoán về độ chính xác CRUD. Lần 2 đã lập chỉ mục lại bản sao và đo bằng API thật (mục 1.2): xác nhận `signUp` 1 ghi, 144/169 luồng; tìm ra lỗi thật về dòng chú thích (A2) và xác nhận E6 |
| Khả thi về kỹ thuật | 7 | 9 | Lần 1 ghi phiên bản theo lần lập chỉ mục, sẽ sai với refresh tăng dần (refresh chỉ dựng lại CSDL khi tệp CSDL đổi); lần 2 chuyển sang `du_an` + test riêng. Thu hẹp C2/C3 đúng với parser hiện có (chỉ Prisma biết tên enum; chưa parser nào đọc giá trị enum/mô tả cột) |
| Không còn việc "điều tra sau" | 6 | 9 | B2 đã điều tra (là chủ ý, không đổi), B7 đã kiểm (không có cơ chế, chuyển sang B6), nút lập chỉ mục lại đã tìm được nguồn (`WorkspaceScreen.tsx:189`) |
| Kiểm thử và nghiệm thu đo được | 8 | 9 | Thêm test bất biến giữa ba góc nhìn, test refresh không xoá cảnh báo, test dòng chú thích; mục 9 có số "trước" đo thật |
| Giới hạn số PR và ranh giới | 9 | 9 | 4 PR, bảng ranh giới tệp, phương án gộp 3 PR |
| Trải nghiệm người dùng | 8 | 9 | Thêm chú thích mồ côi, bàn phím/trình đọc màn hình, giao diện Sáng/Tối, hoàn tác |
| **Tổng** | **~7,3** | **~9,1** | |

**Điểm còn trừ (chấp nhận):** ước lượng ngày công là ước lượng thô; ký hiệu Chen (C6) và tách tác nhân DFD (E7) là phần mới nhất, chưa có nguyên mẫu nên có thể phải thu hẹp khi làm; chụp PNG (F1) phụ thuộc kích thước cửa sổ thật.
