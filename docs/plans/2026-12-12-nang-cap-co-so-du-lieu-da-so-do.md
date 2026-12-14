# Kế hoạch nâng cấp thẻ Cơ sở dữ liệu: từ 1 sơ đồ ERD thành bộ 9 góc nhìn cho sinh viên

- **Ngày lập kế hoạch:** 2026-12-12
- **Nhánh gốc tham chiếu:** `main` (`7bcaf42`)
- **Tiếp nối:** PR-3 của kế hoạch 2026-12-11 (đã hoàn thành: SQLite v9, canvas ERD, DB↔Code, chẩn đoán, xuất offline). Tệp kế hoạch cũ đã bị xoá ở `7bcaf42`, xem lại bằng `git show 7bcaf42^:docs/plans/2026-12-11-nang-cap-ux-kien-truc-database-ai-advisor.md`.
- **Trạng thái:** đã qua 4 lần tự rà soát. **PR-0 (#202, mục 10.6), PR-A (#203, mục 10.7), PR-B (#204, mục 10.8), PR-C1 (#205, kèm sửa giao diện #206, mục 10.9) và PR-C2 (#207, mục 10.10) và PR-D (#208, mục 10.11) đã merge; PR-E (#211, mục 10.12) cùng hai sửa giao diện #209 và #210 đã merge; PR-F (#212, mục 10.13) đo lại cổng 10.5 và đóng các việc nhỏ; #213 (mục 10.14) sửa độ phủ mẫu "dịch vụ nền dùng chung"; PR-G (mục 10.15) đóng nốt mọi việc còn lại: DFD ba mức, luật chuẩn hoá 2NF/3NF, bỏ qua schema nền tảng, mẫu liên kết mã qua biến/hằng/thuộc tính, đo dự án trên 1000 luồng và kiểm Mermaid bằng bộ phân tích thật**. Mọi hạng mục của kế hoạch đã xong; những gì cố ý không làm được liệt kê ở cuối mục 10.15. Số liệu ở mục 4.4 và 10 đo trên `graph.db` và mã nguồn thật của 2 dự án mẫu (chỉ đọc).

---

## 1. Hiện trạng và vấn đề

Bấm thẻ **Cơ sở dữ liệu** hiện chỉ mở một chế độ duy nhất: canvas ERD vật lý (bảng + cột + FK) dựng bằng React Flow và ELK, kèm Inspector, Chẩn đoán và xuất HTML/SVG/Mermaid/SQL.

| Thành phần | Vị trí | Ghi chú |
|---|---|---|
| Khung và toolbar | [DatabaseView.tsx](../../apps/desktop/src/renderer/src/features/database/DatabaseView.tsx) (825 dòng) | Một tệp gánh tải dữ liệu, toolbar, canvas, toast xuất, zero-state |
| Bố cục | [dbElkLayout.ts](../../apps/desktop/src/renderer/src/features/database/dbElkLayout.ts) | ELK phân cấp theo schema |
| Dữ liệu | `window.nexgraph.database.{schema,tableUsage,diagnostics,export}` | Kênh `db:*` ở [ipc.ts](../../apps/desktop/src/main/features/database/ipc.ts) |
| Engine | [analysis/db/service.py](../../engine/src/nexgraph_engine/analysis/db/service.py), [routes_db.py](../../engine/src/nexgraph_engine/interfaces/api/routes_db.py), [export/db_html.py](../../engine/src/nexgraph_engine/analysis/export/db_html.py) | `get_db_schema`, `get_table_usage` (kèm `delete_impact`), `get_db_diagnostics` (6 luật) |
| Lưu trữ | `db_bang`, `db_cot`, `db_khoa_ngoai`, `db_chi_muc`, cạnh `REFERENCES` có `loai_con` ∈ `orm_model`, `reads_table`, `writes_table`, `migrates_table` | `loai_con` là TEXT tự do (≤ 50 ký tự), không có CHECK danh sách |

Vấn đề với người học:

1. Chỉ có một cách nhìn (ERD vật lý). Sinh viên học CSDL cần phân biệt ERD khái niệm, lược đồ quan hệ, từ điển dữ liệu, CRUD matrix, DFD, sequence diagram, và hiện không có thẻ nào dùng được cho báo cáo đồ án.
2. Dữ liệu cấu trúc (FK, cột, chỉ mục) **đã có sẵn** trong v9, chỉ thiếu lớp trình bày. Dữ liệu DB↔Code (đọc/ghi, luồng chạm bảng) **có nhưng gần như rỗng** do lỗi nhận diện hiện tại (mục 10), nên các góc nhìn dựa trên mã nguồn cần sửa engine trước.
3. Ở ảnh chụp (20 bảng), chữ trong bảng gần như không đọc được khi vừa khung; sơ đồ nhỏ so với vùng trống.

---

## 2. Nghiên cứu nguồn tham khảo

Đã đọc: trang chủ [diagramdesign.dev](https://diagramdesign.dev/), README, `SKILL.md` (v2.6) và `references/style-guide.md` của [cathrynlavery/diagram-design](https://github.com/cathrynlavery/diagram-design).

**Đã đọc thêm ở lần rà soát 3:** `type-er.md`, `type-db-schema.md`, `type-dependency.md`, `type-sequence.md`, `type-data-flow.md`, `type-heatmap.md`, `type-tree.md`, `layout-budget.md`, `primitives-core.md`. Chưa đọc: các `type-*.md` còn lại (không liên quan thẻ này).

**Ngân sách theo từng loại (từ `layout-budget.md` và các tệp type):**

| Loại | Giới hạn của diagram-design | Ghi chú |
|---|---|---|
| ER | tối đa **8 thực thể** | Cardinality dạng **nhãn chữ** (`1`, `N`, `0..1`, `1..*`) đặt cách mép 10-12 px, **không dùng ký hiệu chân chim**; "không dành cho schema vật lý" |
| Database schema | **5 bảng**, 8 cột/bảng, 6 FK | Mỗi FK nối đúng hàng cột; nhãn `ON DELETE ...` trên cạnh |
| Dependency | 9 nút / **14 cạnh**, 4 hạng, 1 vòng | Vòng vẽ bằng cạnh nét đứt `5,4` màu nhấn nhãn `CYCLE`; huy hiệu fan-in `N in` |
| Sequence | **5 lifeline, 12 thông điệp**, 1 fragment | Vượt thì tách "tổng quan + chi tiết" |
| Data flow | 4 làn × 6 bước | Đúng 1 bước/nút/mũi tên nhấn |
| Heatmap | 3-7 hàng, 3-8 cột (tệp tự mâu thuẫn: "tối đa 6 × 5") | Một dải màu mực + đúng 1 ô nhấn |
| Tree | độ sâu 4, rộng 5 mỗi cấp | |
| Chung | 9 nút / 12 mũi tên; góc nối vuông bo r=8 (tối thiểu r=6) | |

**Hệ quả cho thiết kế:** các ngân sách này viết cho sơ đồ biên tập tĩnh. Dự án mẫu có 20 bảng, dự án khác có 100 bảng, nên không thể ép canvas tương tác vào 5-8 thực thể. Chính sách của plan: **(a)** khung nhìn **tập trung** (một bảng gốc + độ sâu, hoặc một luồng) và **bản xuất "Diagram Paper"** tuân ngân sách của diagram-design; **(b)** chế độ khám phá toàn bộ cho phép vượt, kèm thông báo "đang hiển thị N/M bảng". Xem lại bảng giới hạn ở mục 3.4.

### 2.1. Điều rút ra được

- Đây là skill sinh HTML + SVG tĩnh, **54 loại sơ đồ**, giấy phép **MIT** (© 2025 Cathryn Lavery). Nó không phải thư viện để import; giá trị nằm ở luật thiết kế và phân loại sơ đồ.
- Triết lý: "xoá là nước đi tốt nhất". Ngân sách mỗi sơ đồ: tối đa 9 nút, 12 mũi tên, 2 điểm nhấn, 2 chú thích.
- Lưới 4 px; bo góc 4/6/8; viền 0,8/1/1,2 px; không đổ bóng; một màu nhấn duy nhất.
- 6 luật nối dây: góc vuông bo r=8, nhãn mũi tên tối đa 14 ký tự IN HOA trên nền che, không chồng nét, điểm gắn cách đều, không đi xuyên hộp khác.
- Token (sáng/tối): `paper #f5f5f5/#2d3142`, `ink #2d3142/#f5f5f5`, `muted #4f5d75/#bfc0c0`, `accent #bf4520/#f08a59`, `link #2e5aa8/#739fdf`. Chữ: Instrument Serif (tiêu đề), Geist (tên nút), Geist Mono (kiểu dữ liệu).
- Loại sơ đồ liên quan trực tiếp tới CSDL: **ER / data model**, **Database schema**, **Dependency graph**, **Sequence**, **Data flow**, **UML class**, **Heatmap**, **Tree**, **Bar chart/Treemap**, **Swimlane**, **State machine**.

### 2.2. Ràng buộc giấy phép

- MIT cho phép dùng lại, **với điều kiện giữ nguyên thông báo bản quyền khi sao chép mã/mẫu/markup đáng kể**.
- Cài đặt lại ý tưởng và luật thiết kế bằng mã của chính dự án thì không phải sao chép biểu thức, nhưng nên ghi công.
- Hiện `THIRD_PARTY_LICENSES.md` và `NOTICE` **chưa nhắc diagram-design**, dù `db_html.py` đã ghi "theo chuẩn `diagram-design` (MIT)". Plan này thêm một mục ghi công (xem PR-A).
- Không dùng tên/thương hiệu diagram-design như của mình; chỉ ghi "lấy cảm hứng từ".

---

## 3. Đề xuất: 9 góc nhìn

Chọn theo hai tiêu chí: (a) sinh viên thực sự cần trong môn CSDL, Phân tích thiết kế hệ thống, đồ án tốt nghiệp; (b) dựng được từ dữ liệu NexGraph đã có, không bịa.

| # | Góc nhìn (nhãn tiếng Việt) | Loại diagram-design | Sinh viên dùng để | Dữ liệu nguồn | Mới/Có sẵn | Pha |
|---|---|---|---|---|---|---|
| 1 | **ERD vật lý** | Database schema | Xem bảng, cột, kiểu, khoá, FK | `db_*` | Có sẵn, giữ nguyên | - |
| 2 | **ERD khái niệm** | ER / data model | Vẽ ERD đúng kiểu giáo trình: chỉ thực thể + quan hệ (1-1, 1-N, N-N) + bản số | `db_*` + suy luận bản số | Mới | 1 |
| 3 | **Lược đồ quan hệ** | (bảng/văn bản) | Viết `SinhVien(**MaSV**, HoTen, #MaLop)` cho báo cáo | `db_*` | Mới | 1 |
| 4 | **Từ điển dữ liệu** | (bảng) | Bảng mô tả cột: kiểu, NULL, khoá, mặc định, mô tả | `db_*` | Mới | 1 |
| 5 | **Phụ thuộc và thứ tự** | Dependency graph | Biết bảng nào tạo trước/xoá trước, phát hiện vòng FK, bảng "trung tâm" | `db_khoa_ngoai` | Mới (đã có Tarjan SCC ở `_find_fk_cycles`; còn phải ngưng tụ SCC thành đồ thị không vòng để xếp hạng topo) | 2 |
| 6 | **Xoá dây chuyền** | Tree | Thấy cây `CASCADE / RESTRICT / SET NULL` khi xoá một bản ghi | `delete_impact` | Mới (dữ liệu đã có) | 2 |
| 7 | **Ma trận CRUD** | Heatmap | Bảng module/hàm × bảng với C, R, U, D; bài tập kinh điển | cạnh `REFERENCES` + dòng bằng chứng | Mới | 2 |
| 8 | **Luồng truy cập dữ liệu** | Sequence | Từ API → controller → service → repository → bảng | `luong` + `buoc_luong` + `REFERENCES` | Mới | 3 |
| 9 | **Sơ đồ luồng dữ liệu (DFD)** | Data flow | Tác nhân ngoài → tiến trình → kho dữ liệu | luồng nhóm theo khối kiến trúc + bảng | Mới | 3 |

Cân nhắc nhưng **chưa đưa vào** (ghi để quyết định sau):

- **Thống kê** (Bar/Treemap: bảng nhiều cột nhất, fan-in FK, bảng mồ côi). Giá trị vừa phải; có thể gộp thành thanh tóm tắt ở trang Từ điển. Đề xuất làm sau nếu còn thời gian.
- **UML class từ model ORM**: đã có `uml.css` trong `design/`, nhưng trùng nhiều với ERD khái niệm; để Pha 4.
- **Chuẩn hoá 1NF/2NF/3NF**: heuristic dễ cho cảnh báo giả khi không có dữ liệu thật. Nếu làm thì đưa vào **luật chẩn đoán mức `info`** (cột `phone1, phone2`, cột kiểu JSON/danh sách), không làm thành sơ đồ.
- **State machine cho cột `status`/enum**: schema không chứa chuyển trạng thái; bỏ.
- **Timeline migration**: cần lịch sử Git/migration, vượt phạm vi.

### 3.1. Quy tắc suy luận (để không bịa dữ liệu)

- **Bản số ERD khái niệm:** FK `NOT NULL` → phía con "1..1" tới cha; FK nullable → "0..1"; cột FK có `UNIQUE` hoặc là PK → quan hệ 1-1; bảng có đúng 2 FK trỏ tới 2 bảng khác nhau và mọi cột còn lại chỉ là cột kiểm toán (`id` thay thế, `createdAt`, `updatedAt`, `deletedAt`, `createdBy`, `updatedBy`) → **bảng trung gian**, vẽ thành một quan hệ N-N; bảng có thêm cột nghiệp vụ (ví dụ `status`, `quantity`) vẫn là thực thể thường vì mang dữ liệu riêng (ví dụ `OrderItem`, `UserSystemRole` ở dự án mẫu). Mọi suy luận gắn nhãn "suy ra" khi chưa chắc.
- **CRUD:** engine chỉ lưu `reads_table` / `writes_table` / `migrates_table`. C/U/D chi tiết tính **lúc truy vấn** bằng luật R6 (mục 10.3) trên **dòng bằng chứng**, đọc qua `read_contained_text`, nên **không đổi schema v9**. Ô ghi mà không khớp nhóm C/U/D nào hiển thị `W` (ghi chung) thay vì đoán. Lưu ý: bản thân các cạnh đọc/ghi chỉ có sau PR-0 và lập chỉ mục lại (mục 10).
- **Độ tin cậy:** hiển thị `EXTRACTED` / `INFERRED` có sẵn trên cạnh; mọi thứ suy ra từ heuristic được gắn nhãn "suy ra".

### 3.2. Thuật toán cho hai góc nhìn khó nhất (đã đối chiếu với mã hiện tại)

Điểm cần biết: `analysis/flows/build.py::load_adjacency` chỉ nạp cạnh `CALLS` giữa nút `function`/`method` không phải test. **Bảng không nằm trong luồng**; liên kết hàm→bảng là cạnh `REFERENCES` riêng (do `indexing/db/code_links.py` tạo, nguồn là hàm/lớp bao quanh dòng, `loai_con` ∈ `orm_model|reads_table|writes_table|migrates_table`, bằng chứng ở `dong_bang_chung`). Vì vậy:

**Luồng truy cập dữ liệu (Sequence):**
1. Với mỗi `luong` (điểm vào `loai_vao`), lấy `buoc_luong` theo `thu_tu` (đã có `ma_nut_goi` là bên gọi).
2. Với mỗi `ma_nut` ở bước, truy `canh` `REFERENCES` tới nút `loai_nut='table'` (loại tệp bị `keep_file` chặn). Chỉ giữ luồng có ≥ 1 bảng.
3. Lifeline = nhóm theo tệp/lớp của từng bước (từ `ten_day_du`), cộng một lifeline cuối "CSDL: <bảng>". Thông điệp = cạnh gọi; thông điệp cuối là `loai_con` đã Việt hoá (đọc / ghi / di trú).
4. Giới hạn hiển thị theo `type-sequence.md`: tối đa **5 lifeline** và **12 thông điệp** mỗi sơ đồ; vượt thì thu gọn các bước trung gian cùng tệp thành một mũi tên có nhãn "N bước", hoặc tách thành sơ đồ tổng quan + chi tiết.

**DFD:**
- **Tác nhân ngoài** suy từ `luong.loai_vao`: `route` → "Máy khách HTTP", `cli` → "Người dùng dòng lệnh", `event` → "Nguồn sự kiện", `main`/`root` → "Người dùng". Gắn nhãn "suy ra từ loại điểm vào"; không đặt tên tác nhân nghiệp vụ (Khách hàng, Admin...) vì dữ liệu không có.
- **Tiến trình** = khối kiến trúc của nút điểm vào (`nut.ma_khoi` → `khoi_kien_truc.ten`; cột này nullable nên cần nhánh rơi về bên dưới); luồng cùng khối gộp thành một tiến trình.
- **Kho dữ liệu** = bảng. Hướng mũi tên: `reads_table` → kho đến tiến trình; `writes_table`/`migrates_table` → tiến trình đến kho.
- Dự án không có khối kiến trúc: rơi về nhóm theo thư mục cấp 1 của tệp.

### 3.3. Hợp đồng mẫu (rút gọn)

```jsonc
// GET /database/crud-matrix
{ "status": "ready" | "empty",
  "tables": [{ "id": "db:public.Order", "label": "Order" }],
  "rows":   [{ "id": "src/apps/orders/orders.service.ts", "kind": "file", "block": "<tên khối>",
               "cells": { "db:public.Order": { "ops": ["C","U"], "confidence": "INFERRED",
                          "refs": [{ "file": "src/apps/orders/orders.service.ts", "line": 129, "op": "C" }] } } }],
  "truncated": false }

// GET /database/conceptual
{ "entities": [{ "id": "db:public.Order", "label": "Order", "key": ["id"] }],
  "relationships": [{ "from": "db:public.Order", "to": "db:public.User",
                      "from_card": "0..*", "to_card": "1..1", "inferred": false,
                      "via": "userID" }],
  "junctions": [{ "table": "db:public.ProductCategory", "joins": ["db:public.Product", "db:public.Category"] }] }
```

### 3.4. Giới hạn kích thước (chống treo UI)

| Góc nhìn | Giới hạn mặc định | Khi vượt |
|---|---|---|
| ERD khái niệm / Phụ thuộc / Cây xoá, **chế độ khám phá** | 150 bảng | Yêu cầu lọc schema hoặc chọn bảng gốc + độ sâu; hiện số bảng bị ẩn |
| Cùng các mode trên, **bản xuất Diagram Paper** | 8 thực thể (ER), 9 nút / 14 cạnh (Phụ thuộc), độ sâu 4 (Cây) | Tự chọn tập con quanh bảng đang chọn; chú thích "N/M bảng"; tách thành nhiều sơ đồ khi cần |
| Ma trận CRUD, khám phá | 200 hàng × 60 cột | Nhóm hàng theo khối kiến trúc, cột theo schema; `truncated: true` kèm thông báo |
| Ma trận CRUD, bản xuất | 7 hàng × 8 cột | Theo ngân sách heatmap; một ô nhấn |
| Sequence | **5 lifeline, 12 thông điệp** | Thu gọn bước (xem 3.2); tách "tổng quan + chi tiết"; danh sách luồng phân trang 20 luồng |
| DFD | 4 làn (tiến trình), 6 bước | Gộp theo khối cấp trên |
| Từ điển / Lược đồ quan hệ | Không giới hạn dựng | Ảo hoá danh sách (chỉ dựng dòng đang thấy) |

---

## 4. Thiết kế giao diện

### 4.1. Thanh chọn góc nhìn

Khi bấm thẻ **Cơ sở dữ liệu**, thêm một hàng **thanh chế độ** ngay dưới thanh thẻ chính và trên toolbar hiện tại. ERD vật lý vẫn là mặc định để không đổi thói quen.

```
┌ Kiến trúc │ Bản đồ │ Luồng │ [Cơ sở dữ liệu] │ Graph │ Báo cáo │ Nâng cấp ┐
├──────────────────────────────────────────────────────────────────────────────┤
│ CẤU TRÚC            │ HÀNH VI & MÃ NGUỒN         │ TÀI LIỆU                    │
│ ◉ ERD vật lý        │ ○ Ma trận CRUD             │ ○ Từ điển dữ liệu           │
│ ○ ERD khái niệm     │ ○ Luồng truy cập dữ liệu   │ ○ Lược đồ quan hệ           │
│ ○ Phụ thuộc         │ ○ Luồng dữ liệu (DFD)      │                             │
│ ○ Xoá dây chuyền    │                            │                             │
├──────────────────────────────────────────────────────────────────────────────┤
│ toolbar riêng của góc nhìn (tìm kiếm, lọc schema, Diagram Paper, Xuất…)      │
├──────────────────────────────────────────────────────────────────────────────┤
│ vùng sơ đồ                                                                   │
```

- Ba nhóm giúp sinh viên tìm đúng thứ cần; mỗi mục có biểu tượng và tooltip một câu ("Dùng khi: viết báo cáo, vẽ ERD theo giáo trình").
- Dùng `role="tablist"` và điều hướng bằng phím mũi tên (cùng mẫu với [WorkspaceTabBar](../../apps/desktop/src/renderer/src/app/screens/workspace/WorkspaceTabBar.tsx)).
- Ghi nhớ lựa chọn theo dự án ở `localStorage` (`nexgraph.db.mode:<projectId>`), như cách đang lưu `paperMode`.
- Dự án chưa có bảng: giữ nguyên zero-state hiện tại, ẩn thanh chế độ.
- **Phương án thay thế** (nếu không thích thanh ngang): màn "Thư viện sơ đồ" dạng lưới thẻ có ảnh xem trước nhỏ. Đẹp hơn cho người mới nhưng thêm một cú bấm; đề xuất thanh ngang trước, thư viện làm sau nếu cần.

### 4.2. Cấu trúc mã renderer

Tách `DatabaseView.tsx` (825 dòng) để mỗi góc nhìn độc lập, không làm phình tệp:

```
features/database/
  DatabaseView.tsx          # vỏ: tải dữ liệu, thanh chế độ, trạng thái chung, toast xuất
  DbModeBar.tsx             # thanh chọn góc nhìn
  dbModes.ts                # danh sách chế độ: id, nhóm, nhãn i18n, biểu tượng, khả năng (tìm kiếm? xuất?)
  modes/
    PhysicalErdMode.tsx     # chuyển phần canvas hiện tại vào đây, không đổi hành vi
    ConceptualErdMode.tsx
    RelationalSchemaMode.tsx
    DataDictionaryMode.tsx
    DependencyMode.tsx
    CascadeTreeMode.tsx
    CrudMatrixMode.tsx
    AccessFlowMode.tsx
    DfdMode.tsx
  lib/
    cardinality.ts          # suy luận bản số, nhận diện bảng trung gian
    topoOrder.ts            # thứ tự tạo bảng, hạng, vòng
    tokens.ts               # token màu/chữ theo diagram-design, dùng chung các mode
```

- Dùng lại ELK ([dbElkLayout.ts](../../apps/desktop/src/renderer/src/features/database/dbElkLayout.ts)) cho ERD khái niệm, Phụ thuộc, Cây xoá và DFD; Sequence tự dựng SVG vì bố cục là lưới thời gian đơn giản.
- Mỗi mode được bọc `ErrorBoundary` (đã có ở `shared/ui`), lỗi một mode không làm sập thẻ.
- Quy tắc dependency-cruiser: mọi thứ nằm trong `features/database/`, chỉ import `shared/` và `i18n/`; không import `features/` khác.

### 4.3. Phong cách diagram-design

- Gom token vào `lib/tokens.ts` và biến CSS `--db-*` (đã có trong [database.css](../../apps/desktop/src/renderer/src/features/database/database.css)); giữ **Diagram Paper** làm giao diện sáng.
- Tuân ngân sách: mỗi sơ đồ chỉ 1-2 điểm nhấn (bảng đang chọn, đường CASCADE). Khi > 9 bảng: không ép, mà **lọc theo schema / theo bảng gốc + độ sâu** (đã có bộ lọc schema).
- Tuân 6 luật nối dây cho các sơ đồ mới; ELK dùng `elk.edgeRouting=ORTHOGONAL`.
- Gợi ý nhỏ cho chính ERD hiện tại (không thuộc pha nào): nút **"Vừa đọc được"** zoom về ngưỡng chữ đọc được rồi cuộn tới bảng đang chọn, vì ở 20 bảng thì vừa khung làm chữ quá nhỏ.

### 4.4. Phác thảo từng góc nhìn

Số liệu trong các phác thảo lấy từ `graph.db` thật của dự án mẫu `ecommerce-backend-nestjs` (20 bảng, 26 FK; đọc ở chế độ chỉ đọc), trừ ma trận CRUD, luồng truy cập và DFD, vốn lấy từ bản thử PR-0 ở mục 10. Toolbar chung (tìm kiếm, lọc schema, Diagram Paper, Xuất) giữ ở trên; dưới đây chỉ là phần riêng của từng mode.

**ERD khái niệm** (nhãn bản số bằng chữ theo `type-er.md`; bảng trung gian thu thành đường N-N):

```
┌─ ENTITY ──────┐ 1        0..*  ┌─ ENTITY ─────┐  N        N  ┌─ ENTITY ──────┐
│ User          ├────── đặt ─────┤ Order        │              │ Category      │
│ # id          │                │ # id         │              │ # id          │
│ email         │                │ → userID     │   Product ───┤ (qua ProductCategory)
└───────────────┘                └──────────────┘              └───────────────┘
 Bảng trung gian nhận diện được: ProductCategory (categoryID, productID) và
 RolePermission (roleID, permissionID + cột kiểm toán createdAt, createdBy).
 UserSystemRole, UserVendorRole có cột riêng nên vẫn là thực thể.
```

**Lược đồ quan hệ** (văn bản, sao chép được vào báo cáo):

```
Order(id, orderNumber, #userID, status, subtotal, …, paymentMethod)  ← khoá chính gạch chân, # là khoá ngoại
CartItem(id, #cartID, #productVariantID, …)
ProductCategory(#productID, #categoryID)                              ← [bảng trung gian]
[Sao chép tất cả]  [Xuất Markdown]
```

**Từ điển dữ liệu** (danh sách bảng bên trái, bảng cột bên phải):

```
│ Bảng (20)      │ Order — 19 cột · 1 FK · nguồn: prisma/migrations/<…>_init/migration.sql │
│ ▸ Cart         │ Cột        │ Kiểu                  │ NULL │ Khoá       │ Mặc định  │
│ ▾ Order        │ id         │ TEXT                  │  ✗   │ PK         │           │
│   OrderItem    │ userID     │ TEXT                  │  ✗   │ FK→User.id │           │
│   …            │ status     │ "public"."OrderStatus"│  ✗   │            │ 'pending' │
│                │ currency   │ TEXT                  │  ✗   │            │ 'VND'     │
```

**Phụ thuộc và thứ tự** (hạng 0 ở trên = tạo trước; huy hiệu fan-in; vòng nét đứt nhãn `CYCLE`):

```
Hạng 0   [User 5 in]  [Role 3 in]  [Category 2 in]  [Permission]  [Promotion]
Hạng 1   [Vendor 3 in]  [Order 4 in]  [Cart 1 in]  [UserSystemRole]  [RolePermission]
Hạng 2   [Product 3 in]  [Payment]  [OrderAddress]  [OrderPromotion]  [UserVendorRole]
Hạng 3   [ProductVariant 3 in]  [ProductCategory]
Hạng 4   [OrderItem]  [CartItem]  [ProductImage]
Category.parentID tự tham chiếu → không tính là vòng. Dự án không có vòng FK.
5 hạng > ngân sách 4 hạng của bản xuất → bản xuất tách theo bảng đang chọn.  [Sao chép thứ tự]
```

**Xoá dây chuyền** (chọn bảng gốc; cây theo `delete_impact`):

```
Xoá 1 bản ghi Product
├─ RESTRICT ✋ ProductVariant.productID   (chặn xoá)
├─ RESTRICT ✋ ProductCategory.productID  (chặn xoá)
└─ SET NULL → ProductImage.productID
Kết luận: không xoá được khi còn biến thể/danh mục

Xoá 1 bản ghi Cart
└─ CASCADE → CartItem.cartID   (CASCADE duy nhất của dự án)
```

**Ma trận CRUD** (một dải màu mực; ô bấm được mở `tệp:dòng`):

```
                       Order  OrderItem  Payment  Product  ProductVariant  User
orders.service.ts      C U    D          C        ·        U               R
payments.service.ts    R U    ·          C R U    ·        ·               ·
products.service.ts    ·      ·          ·        C U      C R U           ·
(Product không có D: mã có dấu hiệu xoá mềm, `deletedProduct = await tx.product.updateMany(` ở
 products.service.ts:319, nên ma trận ghi U. Ma trận phản ánh đúng mã, không đoán ý định.)
Nhóm hàng theo: [Tệp ▾] Khối kiến trúc · Hàm        [Xuất CSV]
```

**Luồng truy cập dữ liệu** (≤ 5 lifeline, ≤ 12 thông điệp):

```
Chọn luồng: [<route tạo đơn> ▾]  (ước lượng 26 luồng chạm bảng; tên luồng thật lấy từ `luong`)
Controller      OrdersService        CSDL: Order     CSDL: Payment   CSDL: ProductVariant
    │ ─────────────▶│                     │               │                │
    │               │ ── tạo (C) ────────▶│               │                │
    │               │ ── tạo (C) ────────────────────────▶│                │
    │               │ ── cập nhật (U) ────────────────────────────────────▶│
    │◀──────────────│                     │               │                │
 (5 lifeline = đúng ngân sách; các thao tác lấy từ orders.service.ts trong bản thử)
```

**DFD** (tác nhân suy ra từ loại điểm vào; tiến trình theo khối kiến trúc):

```
[Máy khách HTTP] ──▶ (khối orders)   ──ghi──▶ ═ Order ═, ═ Payment ═, ═ ProductVariant ═
                            ◀──đọc── ═ User ═
[Máy khách HTTP] ──▶ (khối payments) ──ghi──▶ ═ Payment ═, ═ Order ═
 (157/169 điểm vào là route → tác nhân "Máy khách HTTP"; tên tiến trình = tên khối kiến trúc thật)
```

---

## 5. Thiết kế engine và hợp đồng

### 5.1. Nguyên tắc

- **Không đổi schema SQLite** (giữ v9). Mọi thứ suy ra lúc truy vấn từ bảng sẵn có; cạnh `loai_con` vẫn tương thích.
- Mọi endpoint mới nhận `keep_file` và đi qua `SourcePolicy` (`X-NexGraph-Audience: model`), đọc tệp qua `read_contained_text` (chống symlink, giới hạn kích thước).
- **Không thêm công cụ MCP** trong đợt này để không làm lệch con số "29/30 công cụ" ở README, `architecture.md` và các test đếm. Nếu cần cho Nex, làm PR riêng cập nhật đồng bộ.
- Tuân 6 tầng `import-linter`: logic mới đặt ở `analysis/db/`, route ở `interfaces/api/routes_db.py`.

### 5.2. Endpoint mới (đều `GET /v1/projects/{id}/database/...`)

| Endpoint | Hàm engine (tệp mới trong `analysis/db/`) | Trả về |
|---|---|---|
| `/database/conceptual` | `conceptual.py::get_conceptual_model` | Thực thể, quan hệ kèm bản số, bảng trung gian đã gộp thành N-N, cờ `inferred` |
| `/database/dependency-order` | `dependency.py::get_dependency_order` | Hạng topo, thứ tự tạo bảng, thứ tự xoá, các SCC (vòng), fan-in/fan-out |
| `/database/crud-matrix` | `crud_matrix.py::get_crud_matrix` | Hàng (tệp/khối kiến trúc/hàm), cột (bảng), ô `{C,R,U,D}` kèm tệp:dòng và độ tin cậy |
| `/database/access-flows` | `access_flows.py::get_access_flows` | Danh sách luồng chạm bảng; mỗi luồng gồm lifeline (lớp/tệp) và thông điệp có thứ tự |
| `/database/dfd` | `dfd.py::get_dfd` | Tác nhân ngoài, tiến trình (theo khối), kho dữ liệu, luồng có hướng đọc/ghi |
| `/database/dictionary` | `dictionary.py::get_data_dictionary` | Mỗi bảng: cột, kiểu, NULL, khoá, mặc định, mô tả, chỉ mục |

Lược đồ quan hệ và Cây xoá dây chuyền **không cần endpoint mới**: dùng `db:schema` và `db:table-usage` (đã có `delete_impact`).

### 5.3. Hợp đồng và IPC

- Thêm kiểu vào [db-types.ts](../../packages/contracts/src/db-types.ts): `DbConceptualModel`, `DbDependencyOrder`, `DbCrudMatrix`, `DbAccessFlow`, `DbDfd`, `DbDataDictionary`; mở rộng `DbExportFormat` thêm `'markdown' | 'csv'` (từ điển dữ liệu, ma trận CRUD) và `'plantuml'` hoặc `'mermaid-seq'` (Sequence).
- Chuỗi nối đủ 4 lớp, thiếu lớp nào là gãy: (1) route engine trong `routes_db.py` (prefix hiện có là `/v1/projects/{project_id}/database`); (2) phương thức mới trong [`EngineApi`](../../apps/desktop/src/main/platform/engine/api.ts) cạnh `dbSchema`/`dbDiagnostics`; (3) kênh IPC trong [ipc.ts](../../apps/desktop/src/main/features/database/ipc.ts) qua `on(...)`: `db:conceptual`, `db:dependency-order`, `db:crud-matrix`, `db:access-flows`, `db:dfd`, `db:dictionary`; (4) nhóm `database` trong `preload/index.ts` và kiểu trong `contracts/src/api.ts`.
- Cập nhật mock `installNexgraph` trong `renderer/src/test-utils.ts`. `apps/desktop/test/ipc-channels.test.ts` kiểm tra tổng quát không trùng/mất kênh (không có danh sách `db:*` cố định), nên chỉ cần chạy nó để xác nhận, không phải sửa.
- Xuất mới (`export/db_html.py` hoặc tệp con `db_docs.py`): `markdown` (từ điển + lược đồ quan hệ), `csv` (CRUD matrix), `mermaid` sequence. Đường ghi tệp tiếp tục đi qua `resolveDbExportDir` (chặn symlink).

---

## 6. Lộ trình chia PR

| PR | Nội dung | Phụ thuộc | Rủi ro |
|---|---|---|---|
| **PR-A (nền)** | Pha 0 + tách `DatabaseView` thành vỏ + `modes/PhysicalErdMode`; thanh chế độ; `dbModes.ts`; `tokens.ts`; ghi công MIT; **không đổi hành vi ERD** | Không | Thấp; test hiện có phải xanh nguyên vẹn |
| **PR-B (Pha 1)** | ERD khái niệm, Lược đồ quan hệ, Từ điển dữ liệu + xuất Markdown | PR-A | Thấp; chủ yếu trình bày |
| **PR-0 (mới, chặn PR-C2/D)** | Sửa độ phủ liên kết DB↔Code trong `indexing/db/code_links.py` (mục 10); thêm test hồi quy; **cần lập chỉ mục lại** dự án để thấy hiệu quả | Không | Trung bình: đổi nhận diện tăng cạnh `REFERENCES`, có thể sinh dương tính giả |
| **PR-C1 (Pha 2a)** | Phụ thuộc và thứ tự, Cây xoá dây chuyền (chỉ dùng FK) | PR-A | Thấp |
| **PR-C2 (Pha 2b)** | Ma trận CRUD + xuất CSV | PR-A, **PR-0** | Trung bình: phân loại C/U/D bằng từ khoá |
| **PR-D (Pha 3)** | Luồng truy cập dữ liệu (Sequence), DFD + xuất Mermaid sequence | PR-A, **PR-0**, PR-C2 | Cao nhất: hiện 0 luồng chạm bảng; ước lượng sau PR-0 là 26/169 và 5/36 (mục 10.3) |
| **PR-E (tuỳ chọn)** | Thống kê, UML class, luật chuẩn hoá `info`, nút "Vừa đọc được" | PR-B | Thấp |

**Ước lượng công sức** (một kỹ sư quen codebase, gồm test và i18n; ước lượng thô, chưa đo):

| PR | Cỡ | Ghi chú |
|---|---|---|
| PR-A | 2-3 ngày | **Đã làm xong** (mục 10.7); phần lớn là di chuyển mã và giữ test cũ xanh |
| PR-0 | 2-3 ngày | **Đã làm xong** (mục 10.6); parser Prisma đã tự xử lý `@@map` nên không phải nối thêm |
| PR-B | 3-4 ngày | **Đã làm xong** (mục 10.8); bản số + bảng trung gian là phần khó nhất |
| PR-C1 | 2 ngày | **Đã làm xong** (mục 10.9); bộ phát hiện vòng `fk_cycle` cũ (Tarjan, chạy trên bản ghi trong store) chỉ trả danh sách vòng nên viết `dependency.py` mới trên đồ thị `get_db_schema` (có hạng, fan-in/out) và đối chiếu hai bên bằng test |
| PR-C2 | 2-3 ngày | CRUD matrix và hiệu năng nhóm hàng |
| PR-D | 5-7 ngày | Có điều kiện dừng ở dưới |
| PR-E | 2-4 ngày | Tuỳ chọn |
| **Tổng** | **18-26 ngày** | Không tính PR-E: 16-22 ngày; PR-0 chạy song song có thể rút ngắn lịch |

**Điều kiện dừng/đi tiếp:** xem mục 10.5. Số đo hiện tại là **0 luồng chạm bảng** vì lỗi độ phủ trong `code_links.py` (mục 10.2); bản thử PR-0 nâng ước lượng lên 26/169 và 5/36 (mục 10.3), nên PR-0 là điều kiện tiên quyết cho PR-C2 và PR-D. **PR-0: 2-3 ngày** (mục 10.4).

PR-B, PR-C1 và PR-0 làm song song được sau PR-A (khác tệp). Thứ tự khuyến nghị: **PR-A → PR-B → PR-C1** (đều chỉ cần FK, giá trị tức thì cho sinh viên), **PR-0 chạy song song**; PR-C2 và PR-D chỉ bắt đầu khi PR-0 qua cổng đo ở mục 10.5.

### Pha 0 (đầu PR-A): ghi luật nguồn vào mã

- Việc đọc `type-er.md`, `type-db-schema.md`, `type-dependency.md`, `type-sequence.md`, `type-data-flow.md`, `type-heatmap.md`, `type-tree.md`, `layout-budget.md`, `primitives-core.md` đã xong ở lần rà soát 3 (xem mục 2.1).
- Ghi luật cấu trúc từng loại vào đầu mỗi `modes/*.tsx` (chú thích ngắn).
- Nếu sao chép bất kỳ markup/mẫu nào: thêm đoạn MIT đầy đủ vào `THIRD_PARTY_LICENSES.md`.

---

## 7. Ràng buộc bắt buộc (giữ xanh CI)

1. **i18n:** mọi chuỗi mới truyền vào `tr()/msg()` phải có bản tiếng Anh trong `uiEn-*.ts` (`i18n/keys.test.ts`). Nhãn chế độ, tooltip, tiêu đề cột đều đi qua `tr`.
2. **Dependency-cruiser:** thư mục `features/database/` không import `app/` hay `features/` khác; preload chỉ dùng `@nexgraph/contracts`.
3. **`import-linter`:** `analysis/db/*` không import ngược lên `pipeline`/`interfaces`.
4. **SourcePolicy:** endpoint mới lọc theo `keep_file`; thử với tệp `.env`/bí mật không lộ ra ma trận CRUD hay luồng.
5. **CSS guardrails:** giữ `.report-view td.mono { word-break: normal; }` và `@media (max-width: 1100px) { .tabs { flex-wrap: wrap; } }` ([layout-css.test.ts](../../apps/desktop/src/renderer/src/app/screens/layout-css.test.ts)); thanh chế độ cũng phải xuống dòng khi hẹp.
6. **Số liệu tài liệu:** không đổi 29/30 MCP, 19 bảng v9, 12/14 job CI. Khi xong, cập nhật `docs/architecture.md` (nút "Phân tích" trong sơ đồ mermaid, hiện ghi "Database ERD & DB↔Code", và câu mô tả thẻ Cơ sở dữ liệu ở danh sách renderer) và dòng `engine/` trong bảng cấu trúc của `README.md`. Tài liệu hiện không có mục riêng cho Database.
7. **Hiệu năng:** dự án 200+ bảng không được treo UI; dựng ELK trong `useEffect` có hủy (`alive`) như hiện tại, mode nặng tải lười (`React.lazy`).

---

## 8. Kiểm thử và nghiệm thu

**Engine** (`engine/tests/analysis/test_db_analysis.py` + tệp mới `test_db_views.py`):

- Bản số: FK not-null → 1..1, nullable → 0..1, unique → 1-1, bảng trung gian → N-N; bảng có 3 FK thì **không** coi là trung gian.
- Thứ tự topo đúng trên đồ thị có vòng (trả SCC, không lặp vô hạn); tự tham chiếu không tính là vòng.
- CRUD: dòng `prisma.order.create` → C; `.update` → U; `.delete` → D; không nhận ra → `W`; không đọc tệp ngoài gốc dự án (symlink bị từ chối).
- Access flows và DFD chỉ chứa luồng chạm bảng; dự án không có luồng trả danh sách rỗng và trạng thái `empty`, không lỗi.
- Tệp bị `SourcePolicy` chặn không xuất hiện ở bất kỳ endpoint mới nào.

**Renderer** (Vitest + Testing Library, theo mẫu [DatabaseView.test.tsx](../../apps/desktop/src/renderer/src/features/database/DatabaseView.test.tsx)):

- Thanh chế độ: mặc định ERD vật lý, đổi chế độ bằng chuột và phím mũi tên, ghi nhớ theo dự án.
- Mỗi mode có test trạng thái: đang tải, lỗi, rỗng, có dữ liệu.
- Hồi quy: toàn bộ test ERD cũ chạy nguyên vẹn sau khi tách vỏ (tiêu chí nghiệm thu của PR-A).

**E2E** (Playwright, `apps/desktop/e2e/views-and-search.spec.ts`): mở dự án mẫu có Prisma, bấm Cơ sở dữ liệu, chuyển qua từng góc nhìn, xuất một tệp Markdown.

**Thủ công, bằng dự án thật:** dùng chính dự án trong ảnh (`ecommerce-backend-nestjs`, 20 bảng, 26 FK, 1 CASCADE) làm kịch bản: kiểm bảng trung gian `ProductCategory`/`RolePermission` hiện thành N-N ở ERD khái niệm; kiểm Ma trận CRUD có hàng cho các service NestJS.

**Nghiệm thu theo từng góc nhìn** (mỗi dòng phải đúng trên dự án mẫu 20 bảng trong ảnh):

| Góc nhìn | Đạt khi |
|---|---|
| ERD khái niệm | Bảng trung gian hiện là 1 đường N-N, không hiện thành thực thể; FK nullable có bản số `0..1`; có chú thích "suy ra" khi dùng heuristic |
| Lược đồ quan hệ | Mỗi bảng một dòng `Bang(PK, cot, #FK)`; khoá chính in đậm/gạch chân; sao chép được cả khối; xuất Markdown |
| Từ điển dữ liệu | Đủ cột: tên, kiểu, NULL, khoá, mặc định, mô tả; tìm kiếm và lọc theo bảng; xuất Markdown và CSV |
| Phụ thuộc | 5 hạng khớp phác thảo 4.4 (User, Role, Category, Permission, Promotion ở hạng 0; OrderItem, CartItem, ProductImage ở hạng 4); `Category.parentID` không bị báo vòng; bấm bảng chuyển sang ERD vật lý đúng bảng đó. Vòng FK (dự án mẫu không có) kiểm bằng fixture trong test engine |
| Xoá dây chuyền | Chọn bảng gốc thấy cây CASCADE/RESTRICT/SET NULL khớp `delete_impact`; `Product` cho 2 RESTRICT + 1 SET NULL, `Cart` cho 1 CASCADE tới `CartItem` (phác thảo 4.4) |
| Ma trận CRUD | ≥ 18/20 bảng có ít nhất một ô; 3 hàng mẫu ở phác thảo 4.4 khớp; bấm ô mở đúng `tệp:dòng`; ô `W` khi không phân loại được; xuất CSV |
| Luồng truy cập dữ liệu | Chọn luồng, thấy ≥ 1 mũi tên tới bảng, tôn trọng giới hạn 3.4; xuất Mermaid sequence |
| DFD | Tác nhân suy ra có nhãn; hướng mũi tên đọc/ghi khớp `loai_con` |

**Chất lượng chung cho mọi góc nhìn mới:**

- **Khả năng truy cập:** thanh chế độ và ma trận điều hướng được bằng bàn phím; ô CRUD có `aria-label` ("OrderService ghi vào Order: C, U"); không dùng màu làm tín hiệu duy nhất (kèm chữ C/R/U/D hoặc kiểu nét); độ tương phản theo bảng token (chữ ≥ 4,5:1).
- **Giao diện:** hỗ trợ cả nền tối và Diagram Paper; thanh chế độ xuống dòng khi cửa sổ < 1100 px.
- **Xuất:** mỗi góc nhìn có ít nhất một đường xuất hoặc sao chép nội dung.

**Tiêu chí nghiệm thu chung:** 9 chế độ truy cập được từ thanh chế độ; ERD vật lý không đổi hành vi; `pnpm typecheck`, `pnpm test`, `pnpm lint`, `pnpm rules:strict` và `uv run pytest engine/tests` xanh; mỗi chế độ có ít nhất một đường xuất hoặc sao chép nội dung phục vụ báo cáo.

---

## 9. Rủi ro và câu hỏi mở

| # | Vấn đề | Ảnh hưởng | Đề xuất |
|---|---|---|---|
| 1 | Phân loại C/U/D bằng từ khoá có thể sai với ORM lạ hoặc truy vấn thô | Ma trận CRUD gây hiểu nhầm | Hiển thị độ tin cậy, ô không chắc dùng `W`; cho bấm vào ô để mở đúng dòng mã |
| 2 | Dự án không dùng ORM/không có luồng → Sequence và DFD rỗng | Hai chế độ vô dụng ở dự án nhỏ | Trạng thái rỗng giải thích lý do và gợi ý cách có dữ liệu (mục vẫn hiện, không ẩn, để người dùng biết tính năng tồn tại); cổng đi/dừng ở mục 10.5 chặn việc làm khi dữ liệu quá thưa |
| 3 | Suy luận bản số sai khi FK được khai báo ở tầng ứng dụng thay vì CSDL | ERD khái niệm thiếu quan hệ | Nhãn "suy ra", ghi chú nguồn; không vẽ quan hệ khi không có FK |
| 4 | Sinh viên mong ERD kiểu **Chen** (hình thoi, elip thuộc tính) hoặc chân chim | Notation khác giáo trình | Theo `type-er.md`: **nhãn cardinality bằng chữ** (`1`, `N`, `0..1`, `1..*`) trên đường nối; thêm Chen hoặc chân chim ở PR-E nếu có nhu cầu |
| 5 | Tách `DatabaseView` đụng nhiều test | PR-A dễ vỡ | Làm PR-A riêng, không thêm tính năng, đảm bảo test cũ xanh trước |
| 6 | ~~Bản đọc diagram-design chưa đủ~~ | Đã đọc 9 tệp liên quan ở lần rà soát 3 | Đã xử lý; xem mục 2.1 |
| 7 | **Độ phủ liên kết DB↔Code của engine quá thấp** (xem mục 10) | CRUD, Sequence, DFD rỗng trên chính dự án mẫu | PR-0 sửa độ phủ trước PR-C2/D (bản thử: 1/20 → 18/20 bảng, độ chính xác 79/80); cổng đi/dừng ở mục 10.5 |

**Cần bạn quyết định trước khi bắt đầu:**

1. Thanh chế độ ngang (đề xuất) hay màn "Thư viện sơ đồ" dạng lưới thẻ?
2. Có đưa **Thống kê** và **UML class** vào đợt đầu, hay để PR-E?
3. Ngôn ngữ nhãn trong sơ đồ xuất: theo `lang` đã có (vi/en) là đủ?
4. Có đồng ý mở **PR-0** (sửa lỗi nhận diện DB↔Code có sẵn trong engine) chạy song song với PR-A/B không? Nó còn sửa luôn tab Inspector "Đọc/Ghi" hiện đang gần như rỗng, kể cả khi bỏ Sequence/DFD.

---

## 10. Kết quả đo dữ liệu thật và PR-0 (độ phủ liên kết DB↔Code)

### 10.1. Số đo (lần rà soát 3, đọc `graph.db` ở chế độ chỉ đọc, không sửa dữ liệu)

Truy vấn: đếm `luong` có ít nhất một bước (`buoc_luong.ma_nut`) là nguồn của cạnh `REFERENCES` tới nút `loai_nut = 'table'`.

| Dự án | Bảng | Luồng | Luồng chạm bảng | `REFERENCES` theo `loai_con` |
|---|---|---|---|---|
| `ecommerce-backend-nestjs` (dự án trong ảnh) | 20 | 169 (157 route) | **0** | `orm_model` 20, `writes_table` **1**, `reads_table` **0**, (null) 17 |
| `VoDong_PharmaAssis` | 100 | 36 (4 route) | **0** | `orm_model` 2, `writes_table` 1, `reads_table` 0, (null) 230 |
| `demo_ecommerce_prisma`, `filmvodong`, `XIANGQI` | không đo được | | | `graph.db` chưa có bảng `db_bang` (lập trước v9; cần lập chỉ mục lại) |

Mới có **2/5** dự án đo được, nhưng cả hai cùng cho kết quả 0. Cạnh `(null)` đã được giải thích: **toàn bộ** là cạnh bảng→bảng (17 và 230), tức FK được biểu diễn trên đồ thị, không phải liên kết mã→bảng bị thiếu phân loại.

### 10.2. Nguyên nhân gốc (đã xác minh bằng cách chạy các regex hiện có)

Trong [`indexing/db/code_links.py`](../../engine/src/nexgraph_engine/indexing/db/code_links.py):

1. **`\b` sau dấu `(`.** `_READ_HINT_RE` và `_WRITE_HINT_RE` kết thúc bằng `\b` sau các mẫu như `\.findMany\(`. `\b` chỉ khớp nếu ký tự kế tiếp là ký tự chữ-số, nên `findMany({`, `findFirst(` xuống dòng, `create({ data })` **không khớp**; chỉ `create(data)` khớp. Đã thử: 4/5 dòng mẫu kiểu Prisma không nhận ra.
2. **So khớp tên bảng phân biệt hoa thường.** `_build_table_patterns` dựng regex không có cờ `IGNORECASE`, trong khi Prisma truy cập bằng accessor chữ thường đầu (`this.prisma.userSystemRole`) còn bảng là `UserSystemRole`. Đã thử: không khớp.
3. **Từ khoá và tên bảng phải cùng một dòng** (`_scan_file_table_refs` quét từng dòng). Chuỗi gọi nhiều dòng (`this.prisma.order\n  .findMany(...)`) bị bỏ sót.
4. **Không ánh xạ tên model Prisma sang tên bảng SQL.** `VoDong_PharmaAssis` có bảng `products`, `product_variants` (số nhiều, snake_case từ migration SQL) nhưng mã gọi `prisma.product`, `prisma.productVariant`.

Hệ quả: tab Inspector "Đọc/Ghi" hiện cũng gần như rỗng trên dự án mẫu. Đây là lỗi có sẵn của engine, **chưa được sửa trong phiên này**.

### 10.3. Bản thử PR-0 đã kiểm chứng (scratchpad, không sửa repo)

Đã viết và chạy bản thử luật nhận diện mới trên mã nguồn thật của 2 dự án, rồi đánh giá tay một mẫu ngẫu nhiên 40 kết quả mỗi dự án. Luật cuối cùng:

| # | Luật | Sửa nguyên nhân |
|---|---|---|
| R1 | Chuỗi truy cập ORM: `(?:\.|\b)<tên>(?:Repository|Repo|Model)?\s*\.\s*<thao tác>\s*\(` — không có `\b` sau `(` | 1, 2 |
| R2 | Biến thể tên bảng: nguyên gốc, chữ thường đầu (`userSystemRole`), snake_case, và với bảng snake/số nhiều: camelCase số ít (`product_variants` → `productVariant`) | 2, 4 |
| R3 | Chuỗi gọi 2 dòng: dòng trước kết thúc bằng `.<tên>`, dòng này bắt đầu bằng `.<thao tác>(` | 3 |
| R4 | SQL thô: từ khoá **viết HOA, phân biệt hoa thường** (`INSERT INTO`, `UPDATE`, `DELETE FROM`, `FROM`, `JOIN`) + tên bảng có thể kèm schema và dấu nháy | Loại dương tính giả từ câu tiếng Anh |
| R5 | Bỏ qua dòng comment (`//`, `#`, `*`, `/*`) | Loại dương tính giả từ comment |
| R6 | Thao tác theo nhóm: C = `create|createMany|insert*|save|AddAsync|bulk_create`; U = `update*|upsert|increment|decrement|bulk_update`; D = `delete*|remove|destroy|softDelete`; R = `find*|count|aggregate|groupBy|createQueryBuilder` | Phân loại CRUD |

Kết quả:

| Chỉ số | `ecommerce-backend-nestjs` | `VoDong_PharmaAssis` |
|---|---|---|
| Bảng có ≥ 1 liên kết đọc/ghi: **cũ → mới** | **1/20 → 18/20** | **1/100 → 19/100** |
| Độ phủ so với accessor thực sự xuất hiện trong mã (grep `prisma|prismaService|tx.<model>.<op>(`) | 18/18 | 19/19 |
| Độ chính xác (mẫu 40, chấm tay) | 40/40 | 39/40 (sai: `users.find(` trên một mảng JS) |
| Phân bố thao tác | R 34, C 23, U 22, D 10 | R 19, C 14, U 12, D 3 |
| Luồng chạm bảng (ước lượng, xem dưới) | **26/169** | **5/36** |

- Bảng không phủ (`Cart`, `Vendor`; 81 bảng của PharmaAssis) **đúng là không được mã truy cập trực tiếp qua ORM**, nên con số thấp ở PharmaAssis phản ánh dự án (phần lớn mã DB nằm trong `prisma/seed*.ts`), không phải lỗi bỏ sót.
- **Ước lượng luồng:** ánh xạ mỗi kết quả vào hàm/phương thức hẹp nhất chứa nó trong `graph.db` hiện có, rồi đếm `luong` có bước đi qua các hàm đó. Đây là ước lượng: số thật chỉ biết sau khi lập chỉ mục lại.
- **Dương tính giả còn lại đã biết:** biến cục bộ trùng tên bảng số nhiều (`users.find(`). Đề xuất trong PR-0: với khớp chỉ dựa trên tên số nhiều mà không có tiền tố `prisma.`, `tx.`, `this.`, `Repository`, gắn độ tin cậy `INFERRED` thấp hơn (0,5) thay vì loại hẳn.

### 10.4. PR-0: phạm vi

- Thay `_READ_HINT_RE`, `_WRITE_HINT_RE` và `_build_table_patterns` trong `code_links.py` bằng luật R1-R6. `_scan_file_table_refs` thêm R3 (nhìn 1 dòng trước) và R5.
- Ánh xạ tên: `prisma_parser.py` đã xử lý `@@map` và gán `ParsedTable.model_name`, builder đã gộp `model_name` khi bảng đến từ SQL; PR-0 chỉ dùng lại `model_name` và dùng R2 làm phương án dự phòng.
- **Giữ nguyên** các `loai_con` hiện có (`reads_table`, `writes_table`, `migrates_table`): C/U/D chi tiết vẫn tính lúc truy vấn như mục 3.1, để không đổi hợp đồng và không đổi schema v9.
- Test hồi quy trong `engine/tests/indexing/test_db_code_links.py` (cạnh `test_db_schema.py`, cùng fixture `index_project`): các dòng mẫu đã dùng ở bản thử (Prisma 1 dòng, nhiều dòng, accessor `tx.`, `this.prismaService.`, TypeORM `orderRepository.save(`, SQL thô) và các ca âm tính (`'should update category'`, `// update order status`, `users.find(`).
- Ghi chú phát hành: dự án đã lập chỉ mục phải **lập chỉ mục lại**.
- Công sức dự kiến: **2-3 ngày**.

### 10.5. Cổng đi/dừng: trạng thái theo số đo hiện tại

| Cổng | Ngưỡng | Ước lượng sau PR-0 | Trạng thái |
|---|---|---|---|
| Đi PR-C2 (CRUD) | ≥ 50% bảng của `ecommerce-backend-nestjs` có liên kết đọc/ghi | 18/20 = 90% | **Dự kiến đạt** |
| Đi Sequence | ≥ 3 luồng chạm bảng ở ≥ 2 dự án | 26 và 5 | **Dự kiến đạt** (trên 2 dự án; dự án thứ 3 cần lập chỉ mục lại) |
| Đi DFD | Đạt cổng Sequence **và** ≥ 70% luồng chạm bảng có điểm vào thuộc khối kiến trúc, tính **gộp** các dự án | 26/26 và 3/5 → 29/31 = 94% | **Dự kiến đạt**; riêng PharmaAssis 60%, nên giữ nhánh rơi về thư mục cấp 1 |
| Dừng | Nếu đo lại sau PR-0 không đạt | | Bỏ Sequence và DFD, chuyển sang PR-E; PR-A, B, C1 không bị ảnh hưởng |

Cổng vẫn phải **đo lại sau khi PR-0 được merge và lập chỉ mục lại**; các con số trên là ước lượng từ bản thử. **Đã đo lại ở mục 10.13: cả ba cổng đạt.**

### 10.6. Kết quả PR-0 đã triển khai (nhánh `feat/db-code-link-coverage`)

**Thay đổi:** [`code_links.py`](../../engine/src/nexgraph_engine/indexing/db/code_links.py) và test mới [`test_db_code_links.py`](../../engine/tests/indexing/test_db_code_links.py). Không đổi schema v9, không đổi `loai_con`, không đổi API.

| Hạng mục | Cách làm trong mã |
|---|---|
| Đường A (accessor ORM) | `_ACCESS_RE` tìm `<ident>.<op>(` rồi tra `_TableIndex` bằng từ điển (O(số dòng), thay cho vòng lặp dòng × bảng). Có neo (sau dấu `.` hoặc hậu tố `Repository/Repo/Model`) → điểm 0,8 và nhận mọi biến thể tên; không neo → chỉ nhận tên nguyên gốc, điểm 0,5 |
| Chuỗi gọi nhiều dòng | `_TAIL_IDENT_RE` (dòng trước) + `_HEAD_OP_RE` (dòng này bắt đầu bằng `.op(`) |
| Biến thể tên | `UserSystemRole` → `userSystemRole`; `product_variants` → `productVariant`, `categories` → `category` (số ít đơn giản) |
| SQL thô | Từ khoá đứng **sát** tên bảng (`INSERT INTO x`, `UPDATE x SET`, `DELETE FROM x`, `CREATE TABLE x`); `FROM/JOIN` viết thường chỉ nhận khi có `SELECT` cùng dòng; `FROM/JOIN` viết HOA nhận riêng (SQL nhiều dòng) |
| Đường B (cũ) | Giữ cho `objects.filter`, `ToList`, `op.create_table`...; đã bỏ `\b` sau `(` |
| Dương tính giả | Bỏ qua dòng comment (`//`, `#`, `*`, `/*`, `--`); bỏ dòng dài hơn 2000 ký tự (file minify); mỗi (nguồn, bảng, dòng) chỉ phát **một** cạnh, tránh đụng ràng buộc duy nhất `uq_canh` (không chứa `loai_con`) |

**Kiểm chứng:**

- 4 test mới (3 đỏ trước khi sửa, 4 xanh sau): Prisma/TypeORM với tham số object, accessor chữ thường đầu, số ít/số nhiều, chuỗi gọi nhiều dòng, SQL một dòng và nhiều dòng, các ca âm tính (comment, tên test, câu tiếng Anh, `this.userService.extended.findFirst(`), và điểm tin cậy neo so với không neo.
- `ruff` và `mypy` sạch trên tệp đã sửa.
- Toàn bộ `tests/indexing/test_db_schema.py` (gồm test lập chỉ mục đầy đủ + `refresh_project`) vẫn xanh.
- Suite engine đầy đủ (trừ e2e), chạy trên Windows: **1672 đạt, 33 bỏ qua, 12 lỗi**. Cùng đúng 12 test đó lỗi trên `main` sạch (HEAD `7bcaf42`) nên không do PR-0: 3 test `test_graphify_import.py` và `test_pipeline_state_markers_reject_symlinks` (Windows không cấp quyền symlink, `WinError 1314`), `test_failed_graphify_index_does_not_overwrite_live_html` (thư mục staging không được dọn trên Windows), và 7 test `test_check_version_script.py` (so khớp tag/phiên bản).
- **Lập chỉ mục lại thật** trên **bản sao** của 2 dự án (trong thư mục tạm; dự án gốc không bị chạm):

| Chỉ số | `ecommerce-backend-nestjs` | `VoDong_PharmaAssis` |
|---|---|---|
| Bảng có ≥ 1 liên kết đọc/ghi | 1/20 → **18/20** | 1/100 → **19/100** |
| Cạnh `reads_table` / `writes_table` | 0 / 1 → **34 / 57** | 0 / 1 → **19 / 29** |
| Cạnh điểm tin cậy ≤ 0,5 | 0 | 1 (`users.find(` trong `seed.ts`, đúng ca không neo đã biết) |
| **Luồng chạm bảng** | 0 → **38/169** (ước lượng trước: 26) | 0 → **5/36** (ước lượng trước: 5) |
| Điểm vào của luồng chạm bảng có khối kiến trúc | 38/38 | 3/5 |
| `integrity_check` / `foreign_key_check` | ok / 0 lỗi | ok / 0 lỗi |

**Cổng đi/dừng (mục 10.5) theo số đo thật:** CRUD 18/20 = 90% (≥ 50%: **đạt**); Sequence 38 và 5 luồng ở 2 dự án (≥ 3 ở ≥ 2 dự án: **đạt**); DFD (38+3)/(38+5) = 95% (≥ 70%: **đạt**). Dự án thứ 3 vẫn cần lập chỉ mục lại để xác nhận độ tổng quát.

**Còn lại / hạn chế đã biết:**

- Dự án đã lập chỉ mục phải **lập chỉ mục lại** để có cạnh mới.
- `users.find(` trên mảng JS vẫn tạo cạnh điểm 0,5; PR-C2/D nên lọc theo điểm khi hiển thị (đề xuất ngưỡng ≥ 0,8 mặc định, có công tắc hiện cạnh yếu).
- Chỉ phủ kiểu truy cập có accessor hoặc SQL sát tên bảng; Query Builder tách nhiều dòng (`.from('x')` ở dòng riêng), C# `_context.Orders.Add(` và `session.add(obj)` chưa được phủ ngoài đường B cũ.
- 12 test lỗi trên máy Windows cục bộ (liệt kê ở phần Kiểm chứng) cũng lỗi y hệt trên `main`; kết quả CI trên runner thật là nguồn xác nhận cuối.

### 10.7. Kết quả PR-A (nhánh `feat/db-mode-shell`)

**Mục tiêu:** dựng nền cho 9 góc nhìn mà **không đổi giao diện hay hành vi ERD**. Vì mới có một chế độ nên thanh chọn tự ẩn; người dùng chỉ thấy thanh khi PR-B thêm chế độ thứ hai.

| Hạng mục | Cách làm |
|---|---|
| Vỏ | [`DatabaseView.tsx`](../../apps/desktop/src/renderer/src/features/database/DatabaseView.tsx) giữ tải dữ liệu, các trạng thái trống/lỗi/cần lập chỉ mục lại, toolbar, xuất, Inspector và state chung; 825 → 710 dòng |
| ERD vật lý | Canvas, bố cục ELK, kéo thả, chú giải chuyển nguyên vào [`modes/PhysicalErdMode.tsx`](../../apps/desktop/src/renderer/src/features/database/modes/PhysicalErdMode.tsx); `expandedTables` ở lại vỏ để không mất khi dữ liệu tải lại |
| Đăng ký chế độ | [`dbModes.ts`](../../apps/desktop/src/renderer/src/features/database/dbModes.ts): chỉ khai báo chế độ **đã có mã** (hiện là `physical`); mỗi PR sau thêm mục của mình, nhãn và gợi ý "Dùng khi:" theo ngôn ngữ; ghi nhớ theo dự án ở `nexgraph.db.mode:<projectId>` |
| Thanh chọn | [`DbModeBar.tsx`](../../apps/desktop/src/renderer/src/features/database/DbModeBar.tsx): `tablist`, 3 nhóm, mũi tên/Home/End, xuống dòng khi hẹp; vùng nội dung là `tabpanel` khi có ≥ 2 chế độ |
| Token | [`lib/tokens.ts`](../../apps/desktop/src/renderer/src/features/database/lib/tokens.ts) + `DbMarkerDefs.tsx`: id đầu mũi tên và biến màu dùng chung, `DbFkEdge` hết chuỗi lặp |
| Ghi công | Mục `diagram-design` (MIT, nguyên văn) trong `THIRD_PARTY_LICENSES.md` |

**Quyết định mở mục 9, dùng phương án đề xuất:** (1) thanh ngang; (2) Thống kê và UML để PR-E; (3) nhãn theo `lang` đã có. Sửa lại được ở PR sau mà không phải làm lại nền.

**Khác với plan:** `dbModes.ts` không liệt kê sẵn 8 chế độ chưa làm (tránh nhãn và chuỗi dịch cho thứ chưa có) và chưa có cờ khả năng (`search`, `fit`); cả hai thêm cùng chế độ đầu tiên cần đến chúng.

**Kiểm chứng:** `DatabaseView.test.tsx` cũ chạy nguyên vẹn (không sửa dòng nào); thêm `dbModes.test.ts`, `DbModeBar.test.tsx`, `dbModeBar.css.test.ts` và `DatabaseView.modes.test.tsx` (mô phỏng chế độ thứ hai để kiểm đường nối thật: thanh hiện, tabpanel, ghi nhớ theo dự án, đổi dự án); bỏ dòng lưu chế độ thì test đỏ đúng chỗ. `typecheck`, `biome --error-on-warnings`, `rules:strict` sạch. Test dài của ERD chạy 1,6 giây trên nhánh so với 1,7 giây trên `main`. Cả bộ desktop trên Windows: 13 test lỗi ở 7 file (symlink và đường dẫn Windows trong tiến trình chính) lỗi y hệt trên `main` sạch; 4 file khác chỉ hết giờ 5 giây khi chạy song song cả bộ và xanh khi chạy riêng.

### 10.8. Kết quả PR-B (nhánh `feat/db-conceptual-docs`)

**Mục tiêu:** thêm ba góc nhìn chỉ cần khoá ngoại: ERD khái niệm, Lược đồ quan hệ, Từ điển dữ liệu, kèm xuất Markdown. Đây là PR đầu tiên người dùng **thấy** thanh chọn (4 chế độ, hai nhóm Cấu trúc và Tài liệu).

| Lớp | Cách làm |
|---|---|
| Engine | [`analysis/db/conceptual.py`](../../engine/src/nexgraph_engine/analysis/db/conceptual.py) (bản số, bảng trung gian), [`dictionary.py`](../../engine/src/nexgraph_engine/analysis/db/dictionary.py), [`export/db_docs.py`](../../engine/src/nexgraph_engine/analysis/export/db_docs.py) (Markdown). Cả ba là **hàm thuần trên kết quả `get_db_schema`**, nên `SourcePolicy` áp sẵn và không đổi schema v9 |
| API | `GET /database/conceptual`, `GET /database/dictionary`; `POST /database/export-html` nhận thêm `format: "markdown"` và **lần đầu chuyển `lang` xuống bộ xuất** (trước đó `lang` bị nhận rồi bỏ) |
| Nối 4 lớp | Hợp đồng (`db-types.ts`, `api.ts`), `EngineApi`, kênh `db:conceptual` và `db:dictionary`, preload, mock `installNexgraph` |
| Renderer | `modes/ConceptualErdMode`, `RelationalSchemaMode`, `DataDictionaryMode`; tải lười bằng `React.lazy` trong `ErrorBoundary` + `Suspense`; `lib/conceptualView`, `conceptualLayout`, `relationalSchema`, `useDbData` là hàm thuần có test riêng |

**Quy tắc suy luận đã cài (và test):** FK `NOT NULL` → `1..1`, có cột cho phép NULL → `0..1`; cột FK là cả khoá chính, `UNIQUE`, hoặc trùng đúng một chỉ mục duy nhất → 1-1, còn lại `0..*`; khoá chính ghép chỉ *chứa* FK vẫn là 1-N; khoá ngoại ghép (nhiều cột cùng tên ràng buộc) là **một** quan hệ. Hai FK bị bộ phân tích gán cùng tên nhưng khác cột (ví dụ `senderID`, `receiverID` cùng trỏ `User`) không bị dính thành khoá ghép.

**Khác với plan (đều có lý do):**

1. **Bảng trung gian chặt hơn mục 3.1.** Ngoài "đúng 2 FK tới 2 bảng khác nhau, cột còn lại chỉ là cột kiểm toán hoặc `id` thay thế", PR-B thêm: (a) không bảng nào khác tham chiếu nó, vì gộp thành đường N-N sẽ làm mất cạnh đó; (b) cả hai FK đều `NOT NULL`, vì FK tuỳ chọn đổi nghĩa của N-N. Không thoả thì giữ là thực thể: mất tiện lợi chứ không mất thông tin. Quan hệ N-N luôn `inferred: true` và hiện nhãn "suy ra".
2. **Logic ở engine, không ở `lib/cardinality.ts` của renderer** (mục 4.2 và 5.2 của plan mâu thuẫn nhau; theo 5.2). Lợi: `SourcePolicy` tự áp, và Markdown dùng chung cùng mã.
3. **Không có cột "Mô tả" trong Từ điển**: engine không lưu mô tả theo cột, nên chỉ hiện mô tả cấp bảng khi nguồn có; không đoán nội dung.
4. **Thực thể không có dòng khoá ngoại**; khoá chính gạch chân (không dùng `#` như phác thảo, vì `#` đã là ký hiệu khoá ngoại ở Lược đồ quan hệ). Cột khoá ngoại thể hiện bằng đường quan hệ.
5. **Giới hạn 150 thực thể** cài bằng lọc: có thực thể đang chọn thì lấy vùng lân cận theo chiều rộng, ngược lại lấy bảng nhiều quan hệ nhất, kèm thông báo "Đang hiện N/M". Chưa có ô "bảng gốc + độ sâu" riêng; chọn một thực thể đã làm việc đó.
6. **Chưa ảo hoá danh sách**: Lược đồ quan hệ dùng `content-visibility: auto`; Từ điển chỉ dựng cột của một bảng. Đo lại khi có dự án thật trên 200 bảng.
7. **"Xuất sơ đồ" chỉ ở ERD vật lý.** Bốn định dạng cũ (HTML, SVG, Mermaid, SQL) xuất ERD vật lý, nên ở các chế độ khác menu chỉ còn **Markdown** để không xuất nhầm sơ đồ khác với cái đang xem. Bản xuất Diagram Paper cho ERD khái niệm (ngân sách 8 thực thể) để PR sau.
8. Đường quan hệ ở ERD khái niệm **chưa bấm chọn được** (chọn thực thể mở Inspector); chi tiết nằm ở tooltip của đường.
9. Dữ liệu khái niệm được tải riêng bởi từng chế độ cần nó (ERD khái niệm và nhãn bảng trung gian của Lược đồ quan hệ). Lược đồ quan hệ vẫn hiện đủ nếu lần tải này lỗi, chỉ thiếu nhãn.

**Kiểm chứng:** engine `test_db_views.py` (27 test: bản số, 1-1 qua khoá chính/duy nhất/chỉ mục, khoá ghép, tự tham chiếu, các luật bảng trung gian, từ điển, Markdown vi/en, thoát `|`) và 2 test API mới (đầu-cuối từ SQL thật; `SourcePolicy` ẩn bảng bị chặn khỏi cả hai endpoint lẫn Markdown; dự án không có bảng trả `empty`). Renderer: 3 tệp test hàm thuần, `ConceptualParts.test.tsx` (nút và đường), `DatabaseView.docs.test.tsx` (14 test qua vỏ thật, gồm menu xuất theo từng góc nhìn), cộng IPC. `DatabaseView.test.tsx` cũ vẫn **không sửa dòng nào**. Kiểm đột biến: phá luật "bảng được tham chiếu" hoặc luôn `1..1` ở engine làm đúng test liên quan đỏ; để chế độ tài liệu hiện nút canvas hoặc sao chép sai nội dung làm đúng test đỏ.

**Cả bộ test trên Windows cục bộ:** engine 1701 đạt, 12 lỗi (3 `test_graphify_import`, 2 `test_pr2b_reliability_and_locks`, 7 `test_check_version_script`), đúng danh sách đã lỗi trên `main` sạch (symlink, thư mục staging, tag/phiên bản). Desktop 2129 đạt, 18 lỗi ở 11 file: 7 file lỗi vì Windows không cho tạo symlink (13 test, lỗi y hệt trên `main` sạch), 4 file (`git-history`, `git-permalink`, `DatabaseView`, `ImageViewer`) chỉ hết giờ 5 giây khi cả bộ chạy song song và xanh khi chạy riêng (60/60). CI trên runner thật là xác nhận cuối.

**Chưa kiểm bằng mắt:** chưa mở giao diện Electron thật; bố cục canvas ERD khái niệm, vị trí nhãn bản số và độ đọc ở dự án lớn mới kiểm bằng test và typecheck. Cần mở thử tab Cơ sở dữ liệu trên một dự án có bảng trung gian.

### 10.9. Kết quả PR-C1 (nhánh `feat/db-dependency-cascade`)

**Mục tiêu:** thêm hai góc nhìn chỉ cần khoá ngoại: **Phụ thuộc và thứ tự** (bảng nào tạo trước, xoá trước, bảng trung tâm, vòng khoá ngoại) và **Xoá dây chuyền** (xoá một bản ghi thì dữ liệu liên quan ra sao). Thanh chọn có 6 chế độ, cả hai nằm nhóm Cấu trúc.

| Lớp | Cách làm |
|---|---|
| Engine | [`analysis/db/dependency.py`](../../engine/src/nexgraph_engine/analysis/db/dependency.py): `build_dependency_order` là **hàm thuần trên kết quả `get_db_schema`** (như PR-B), nên `SourcePolicy` áp sẵn, không đổi schema v9, không thêm công cụ MCP. Tarjan lặp (không đệ quy) cho 3000 bảng nối chuỗi và vòng 2000 bảng |
| API | `GET /database/dependency-order`. **Không có endpoint cho cây xoá**: `delete_impact` của `GET /database/table/{id}/usage` được bổ sung (cộng thêm, không phá bản cũ) `parent_id` và `on_delete` cho mỗi mục, đủ để dựng cây ở renderer |
| Nối 4 lớp | Hợp đồng (`DbDependencyOrder`, `DbDeleteImpactItem`, `DbCascadeImpactItem`), `EngineApi.dbDependencyOrder`, kênh `db:dependency-order`, preload, mock `installNexgraph` |
| Renderer | `modes/DependencyMode` (canvas), `modes/CascadeTreeMode` (HTML, không canvas), `DependencyNode`/`DependencyEdge`; hàm thuần có test riêng: `lib/dependencyView` (lọc, giới hạn, văn bản sao chép), `lib/dependencyLayout` (bố cục dải), `lib/cascadeTree` (dựng cây, kết luận, văn bản) |

**Quy tắc đã cài (và test):**

- Cạnh đi từ bảng con (giữ khoá ngoại) tới bảng cha. **Hạng** = 1 + hạng lớn nhất của các bảng cha; hạng 0 = tạo trước. Các bảng trong một vòng dùng chung hạng.
- **Tự tham chiếu không phải vòng** và không ảnh hưởng hạng (đánh dấu `↺`). Vòng là thành phần liên thông mạnh từ 2 bảng trở lên; hiện nét đứt màu cảnh báo kèm chữ `CYCLE`, và thông báo nêu cách xử lý (tạo bảng trước, thêm ràng buộc bằng `ALTER TABLE`).
- **View không tham gia** (`stats.views_skipped`). Khoá ngoại trỏ tới bảng không có trong lược đồ bị bỏ qua. `fan_in`/`fan_out` đếm số bảng *khác*, không đếm số khoá ngoại.
- Nhiều khoá ngoại giữa một cặp bảng gộp thành một cạnh: gộp tên cột, các hành vi ON DELETE xếp mạnh nhất trước (CASCADE, SET NULL, SET DEFAULT, RESTRICT, NO ACTION, lạ để cuối).
- **Cây xoá** dựng từ `delete_impact` của engine, cùng nguồn với tab "Cột & Mô phỏng Xoá" của Inspector, nên không có luật xoá thứ hai ở renderer. Chỉ CASCADE mở rộng tiếp; bảng gặp lại ở nhánh khác thành nút `repeated` ("đã hiện ở nhánh trên") để cây không phình ra. RESTRICT/NO ACTION (chặn xoá) và SET NULL/SET DEFAULT là lá. Kết luận ưu tiên: chặn xoá > kéo theo xoá > đặt NULL > không ảnh hưởng.
- Hành vi hiển thị bằng **chữ** (`CASCADE`, `RESTRICT ✕ chặn xoá`, `SET NULL`), không chỉ màu.

**Khác với plan (đều có lý do):**

1. **Bố cục dải tự viết, không dùng ELK.** Mục 4.4 phác thảo "mỗi hạng một dải"; ELK layered không đảm bảo hạng = hàng, trong khi hạng là thông tin chính của góc nhìn. Bố cục tự viết xếp mỗi hạng một dải, sắp trong dải theo trọng tâm của bảng cha, xuống dòng khi quá 8 bảng/dòng. Hệ quả: chế độ này không phụ thuộc worker ELK.
2. **Cây xoá không có endpoint riêng** (mục 5.2 dự kiến `/database/cascade-tree`): dùng lại `delete_impact` kèm `parent_id` và `on_delete`; ít bề mặt API hơn và luôn khớp Inspector.
3. **Endpoint đặt tên `dependency-order`** (không phải `dependencies`): trả cả thứ tự tạo, thứ tự xoá và vòng, không chỉ danh sách cạnh.
4. **Nhảy sang ERD vật lý bằng nháy đúp hoặc nút "Xem trong ERD vật lý"**, không phải một cú bấm: bấm một lần đã dành cho chọn bảng và mở Inspector. Tắt `zoomOnDoubleClick` để nháy đúp không đồng thời phóng to sơ đồ (test bắt được lỗi này).
5. **Hạng giữ nguyên khi lọc**: tính trên toàn lược đồ rồi mới lọc, để lọc theo schema hay từ khoá không làm bảng "nhảy hạng". Dải rỗng không vẽ.
6. **Giới hạn 150 bảng bằng vùng lân cận**: vượt thì có bảng đang chọn lấy vùng lân cận theo chiều rộng, ngược lại lấy bảng nhiều bảng phụ thuộc nhất, kèm "Đang hiện N/M".
7. **Có danh sách thứ tự tạo bảng bằng nút** (`<details>` dưới sơ đồ) làm bản tương đương dùng được không cần canvas, và hai nút sao chép thứ tự tạo/xoá (văn bản đánh số, kèm dòng cảnh báo vòng).
8. Cạnh phụ thuộc **không tô màu CASCADE**: sơ đồ này nói về thứ tự, không nói về hành vi xoá; hành vi xoá nằm ở tooltip của cạnh và ở góc nhìn Xoá dây chuyền.
9. Bảng gốc mặc định của Xoá dây chuyền là bảng được **nhiều bảng khác trỏ tới nhất** khi chưa chọn gì (cây có nhiều thứ để xem nhất); nút `↳` cạnh mỗi nhánh đặt bảng con làm gốc mới để lần theo chuỗi.

**Kiểm chứng:** engine `test_db_dependency.py` (13 test thuần: hạng đường dài nhất, thứ tự tạo/xoá, tự tham chiếu, fan-in/out, cạnh gộp, vòng cùng bảng phụ thuộc vào vòng, nhiều vòng độc lập, view, khoá ngoại trỏ ngoài lược đồ, hành vi lạ, 3000 bảng nối chuỗi, vòng 2000 bảng), 2 test trong `test_db_analysis.py` (mục `delete_impact` mang `parent_id`/`on_delete`; hạng trên lược đồ thật khớp chẩn đoán `fk_cycle` cũ) và 1 test API đầu-cuối (SQL thật, `SourcePolicy` ẩn bảng `billing.secrets` khỏi bảng và `fan_in`, dự án rỗng trả `empty`). Renderer: 3 tệp test hàm thuần (32 test), `DependencyParts.test.tsx` (nút, cạnh, dải), `DatabaseView.deps.test.tsx` (19 test qua vỏ thật: dải và huy hiệu, danh sách, chọn và nhảy sang ERD, sao chép và lỗi clipboard, vòng, không có khoá ngoại, vượt 150 bảng, lọc hết, lỗi và thử lại; cây xoá: bảng gốc mặc định, đổi gốc, RESTRICT, sao chép, lỗi), cộng IPC. `DatabaseView.test.tsx` cũ vẫn **không sửa dòng nào**; chỉ `DatabaseView.docs.test.tsx` đổi một kỳ vọng (4 → 6 chế độ). `typecheck`, `biome --error-on-warnings`, `rules:strict`, `ruff`, `mypy`, kiểm tra i18n (`CHECK_I18N=1`) sạch.

**Kiểm đột biến:** engine: hạng lấy `min` thay `max` (3 test đỏ), đếm tự tham chiếu thành cạnh (3 đỏ), không loại view (1 đỏ), `fan_in` đếm khoá ngoại thay vì bảng (1 đỏ). Renderer: bảng gốc mặc định đảo chiều (6 đỏ), nút "thứ tự tạo" sao chép thứ tự xoá (1 đỏ), vòng không khép về bảng đầu (1 đỏ), để nháy đúp phóng to (1 đỏ), cạnh vòng không nét đứt (1 đỏ). Mọi đột biến đã hoàn nguyên và so sánh nguyên văn với bản gốc.

**Cả bộ test trên Windows cục bộ:** engine 1725 đạt, 12 lỗi (3 `test_graphify_import`, 2 `test_pr2b_reliability_and_locks`, 7 `test_check_version_script`), đúng danh sách đã lỗi trên `main` sạch. Desktop 2192 đạt, 15 lỗi ở 9 file: 7 file lỗi vì Windows không cho tạo symlink (13 test, lỗi y hệt trên `main` sạch) và 2 file (`DatabaseView.test.tsx`, `git-history.test.ts`) chỉ hết giờ 5 giây khi cả bộ chạy song song, chạy riêng đều xanh (9/9). CI trên runner thật là xác nhận cuối.

**Đã kiểm bằng app Electron thật** (sau khi merge #205): dựng dự án SQL mẫu 13 bảng (chuỗi CASCADE 5 tầng, RESTRICT, NO ACTION, SET NULL, tự tham chiếu, một vòng `cycle_a` ⇄ `cycle_b`), mở bằng Playwright `_electron` rồi chụp từng góc nhìn. Số đo khớp: 13 bảng, 5 dải, 13 cạnh; cây xoá của `orders` có 5 CASCADE và 2 chặn xoá, đúng bằng tab "Cột & Xoá" của Inspector. Lần chụp đầu thấy bốn vấn đề, đã sửa ở nhánh `fix/db-dependency-visual-polish`:

1. **Sơ đồ co thành hình thu nhỏ khi Inspector mở** (cả ERD vật lý từ #196, ERD khái niệm và Phụ thuộc). Inspector là cột anh em trong flex nên khung vẽ đã tự hẹp, nhưng `AutoFit` còn trừ thêm 360px nên sơ đồ bị nén vào góc khung. Bỏ phần trừ thêm ở cả ba chế độ; test hồi quy `DatabaseView.fit.test.tsx` (cài lại lỗi thì test đỏ).
2. **Vòng `cycle_a` ⇄ `cycle_b`: hai đầu mũi tên chạm nhau** trong khe 24px. Bảng cùng một vòng nay luôn đứng liền nhau với khe 72px, và vòng từ ba bảng đi vòng phía trên thay vì cắt qua bảng ở giữa.
3. **Chữ trên sơ đồ nhỏ** khi vừa khung: khe giữa các dải giảm 72 → 56px, chữ bảng 12 → 13px.
4. **Thanh Phụ thuộc chiếm quá nhiều chỗ**: thông báo vòng thu về một dòng (mở ra để đọc cách xử lý), bảng đang chọn có hàng riêng. Cây xoá: nút `↳` bị rớt xuống dòng riêng khi khung hẹp, nay nằm cuối mỗi dòng.

**Còn tồn tại (không thuộc PR này):** ở cửa sổ 1000×700 mà mở cả cây tệp, khung Trợ lý AI và Inspector thì khung vẽ gần hết chỗ, vì thanh công cụ của tab Cơ sở dữ liệu chiếm ba hàng cho mọi chế độ; bố cục ELK của ERD vật lý cho 13 bảng ra sơ đồ rộng nên chữ nhỏ khi vừa khung.

### 10.10. Kết quả PR-C2 (nhánh `feat/db-crud-matrix`)

**Mục tiêu:** thêm góc nhìn **Ma trận CRUD**: hàng là nơi truy cập dữ liệu (tệp, khối kiến trúc hoặc hàm), cột là bảng, ô ghi `C`/`R`/`U`/`D` cho biết mã nguồn tạo, đọc, sửa hay xoá dữ liệu của bảng đó; bấm một ô thấy đúng dòng mã làm bằng chứng; xuất CSV để dán vào báo cáo. Thanh chọn có 7 chế độ; nhóm **Hành vi & mã nguồn** xuất hiện lần đầu (PR-D sẽ thêm vào cùng nhóm).

| Lớp | Cách làm |
|---|---|
| Engine | [`analysis/db/crud_matrix.py`](../../engine/src/nexgraph_engine/analysis/db/crud_matrix.py): `get_crud_matrix(store, root, keep_file=, group=)` đọc cạnh `REFERENCES` loại `reads_table`/`writes_table` mà PR-0 đã sinh, rồi **suy chữ cái C/U/D từ chính dòng bằng chứng** (`dong_bang_chung`) ở lúc truy vấn. Không đổi schema v9, không thêm công cụ MCP, không phải lập chỉ mục lại. `classify_write_ops` nằm cạnh các regex của PR-0 trong `indexing/db/code_links.py` |
| Xuất | [`analysis/export/db_crud_csv.py`](../../engine/src/nexgraph_engine/analysis/export/db_crud_csv.py): UTF-8 có BOM (Excel đọc đúng tiếng Việt), CRLF, tiêu đề song ngữ theo `lang` |
| API | `GET /database/crud-matrix?group=file\|block\|function` (mặc định `file`; giá trị lạ trả 400). CSV đi qua **đường xuất sẵn có** `POST /database/export-html` với `format: "csv"` và `group`, nên giữ nguyên kiểm tra thư mục đích `NEXGRAPH_EXPORT_ROOT` |
| Nối 4 lớp | Hợp đồng (`DbCrudMatrix`, `DbCrudRow`, `DbCrudCell`, `DbCrudGroup`; `DbExportFormat` thêm `'csv'`), `EngineApi.dbCrudMatrix`, kênh `db:crud-matrix`, preload, mock `installNexgraph` |
| Renderer | `modes/CrudMatrixMode` (bảng HTML, **không canvas**, không phụ thuộc ELK), `lib/crudView` (hàm thuần: lọc, giới hạn, nhãn đọc), mở rộng `useDbData` thêm loại `crudMatrix` và tham số nhóm |

**Quy tắc đã cài (và test):**

- **Chữ cái suy từ dòng mã, không đoán.** Đọc → `R`. Ghi → chữ cái của thao tác nhận ra được: `create`/`insert`/`save`/`bulk_create` → `C`; `update`/`upsert`/`increment` → `U`; `delete`/`remove`/`destroy`/`softDelete` → `D`; SQL `INSERT`/`UPDATE`/`DELETE`; EF Core `AddAsync`, `Remove`. `TRUNCATE` → `D`. Một dòng làm nhiều việc thì liệt kê đủ (`delete` và `save` cùng dòng → `C`, `D`); một hàm vừa đọc vừa ghi cùng bảng gộp thành một ô (`C R`). **Ghi mà không nhận ra thao tác thì hiện `W` (ghi chung)**, không bị gán đại cho `C`/`U`/`D`; `SaveChanges` cố ý không phân loại vì nó chỉ lưu thay đổi đã theo dõi. Tệp bằng chứng không đọc được (symlink, quá 1 MB, đã xoá) thì ô ghi rơi về `W`, ô đọc vẫn đúng.
- **Đọc tệp bằng `read_contained_text`** nên symlink hoặc đường dẫn ra ngoài gốc dự án không bao giờ bị đọc.
- **`SourcePolicy` áp ở engine**: tệp bị chặn mất cả hàng, bảng bị chặn mất cả cột (cùng cách các góc nhìn khác, kể cả khi gọi với `X-NexGraph-Audience: model`).
- **Mã kiểm thử không tính** (`la_kiem_thu`): ma trận nói về hành vi của ứng dụng, không phải của test; số liên kết bị bỏ qua hiện thành ghi chú (`stats.test_refs_skipped`). `orm_model` và `migrates_table` cũng không vào ma trận (khai báo mô hình và di trú không phải truy cập dữ liệu).
- **Ô yếu không bị giấu mà bị đánh dấu**: liên kết điểm dưới 0,8 (chỉ khớp theo tên, chưa neo vào ORM/SQL) hiện viền đứt, dấu `~` trên mặt ô, câu "chắc chắn thấp" trong nhãn đọc cho trình đọc màn hình, và dấu `~` sau chữ cái trong CSV (`R~`). Điểm của ô gộp là điểm thấp nhất của các liên kết tạo nên nó.
- **Gộp hàng do engine làm** (`group`): `file` gộp mọi hàm của một tệp, `block` gộp theo khối kiến trúc (tệp chưa thuộc khối nào vào một hàng riêng), `function` giữ nguyên. Ô gộp lấy hợp các chữ cái, tổng số dòng bằng chứng, tối đa 12 dòng mỗi ô.
- **CSV chống "CSV injection"**: ô bắt đầu bằng `=`, `+`, `-`, `@`, tab hoặc CR bị thêm `'` ở đầu. Chỉ bảng có mã truy cập mới có cột.
- Giới hạn: engine trả tối đa 3000 hàng (kèm `truncated`); giao diện vẽ 200 hàng × 60 cột và nói rõ còn ẩn bao nhiêu. Bảng chưa có mã nào truy cập mặc định ẩn, có công tắc "Hiện cả bảng chưa có mã truy cập".

**Khác với plan (đều có lý do):**

1. **Ô yếu đánh dấu chứ không ẩn mặc định** (mục 10.6 từng đề xuất ngưỡng ≥ 0,8 kèm công tắc). Ẩn mặc định làm màn hình và CSV lệch nhau, hoặc phải thêm tham số lọc xuyên cả 4 lớp; mà bỏ sót một truy cập thật là lỗi tệ hơn cho bài tập CRUD so với một ô đánh dấu rõ "suy ra từ tên". Nếu thực tế cho thấy ô yếu nhiều, thêm công tắc lọc là việc nhỏ vì điểm đã nằm sẵn trong dữ liệu.
2. **Gộp hàng ở engine, không ở renderer** (bảng ước lượng ở mục 6 chỉ ghi "hiệu năng nhóm hàng"): một cài đặt dùng chung cho màn hình và CSV nên hai bên không thể lệch, và renderer không phải gộp hàng nghìn hàm.
3. **Không có endpoint xuất CSV riêng**: dùng lại `export-html` (thêm `format: "csv"` và `group`), nên không có đường ghi tệp thứ hai cần bảo vệ.
4. **Vỏ `DatabaseView` giữ trạng thái nhóm hàng** (`crudGroup`) để lệnh xuất CSV xuất đúng cách gộp đang xem.
5. **Chữ cái thứ năm `W` (ghi chung)** ngoài CRUD, để không ép thao tác chưa rõ thành `C`/`U`/`D`.

**Kiểm chứng:** engine `test_db_crud_matrix.py` (12 test: phân loại theo bảng thao tác, phân loại trên mã thật đã lập chỉ mục gồm đọc/tạo/xoá mềm/xoá cứng/SQL thô, ghi không nhận ra → `W`, mã kiểm thử bị bỏ và được đếm, `SourcePolicy`, tệp không đọc được, symlink (bỏ qua trên Windows), dự án rỗng, giới hạn hàng và `truncated`, gộp theo tệp và theo khối, CSV: BOM, cột, chống công thức, dấu `~`, ghi tệp) và 1 test API đầu-cuối (`?group=`, 400 khi nhóm sai, CSV qua `export-html` trong và ngoài `NEXGRAPH_EXPORT_ROOT`, `SourcePolicy` với header audience model, dự án rỗng). Renderer: `lib/crudView.test.ts` (hàm thuần), `DatabaseView.crud.test.tsx` (11 test qua vỏ thật: cột và nhãn ô, bấm ô mở dòng mã và mở tệp tại dòng đó, ô yếu, đổi nhóm tải lại đúng nhóm và xuất CSV đúng nhóm, công tắc bảng chưa phủ, lọc từ thanh công cụ và mở Inspector, trạng thái rỗng, lỗi và thử lại, giới hạn 200 hàng, ghi chú, lọc hết), cộng IPC. `DatabaseView.test.tsx` cũ **không sửa dòng nào**; `DatabaseView.docs.test.tsx` đổi kỳ vọng 6 → 7 chế độ và 2 → 3 nhóm. `typecheck`, `biome --error-on-warnings`, `rules:strict`, `ruff`, `mypy`, kiểm tra i18n (`CHECK_I18N=1`) sạch.

**Kiểm đột biến:** engine (8): `updateMany` thành `D`, giữ mã kiểm thử, bỏ lọc `SourcePolicy`, ghi lạ thành `C` thay vì `W`, gộp hàng không hợp các chữ cái, CSV không chống công thức, không đọc dòng bằng chứng, CSV có cả cột bảng chưa phủ: cả 8 đều làm test đỏ. Renderer (9): không truyền nhóm hàng khi tải, bỏ lọc theo thanh công cụ, `W` không tính là ghi, CSV không gửi nhóm đang xem, bỏ dấu ô yếu, bỏ giới hạn 200 hàng, giữ hàng không chạm cột nào, bấm lại ô không đóng chi tiết, bảng chưa phủ luôn hiện: cả 9 đều làm test đỏ. Mọi đột biến đã hoàn nguyên và chạy lại xanh.

**Cả bộ test trên Windows cục bộ:** engine 1737 đạt, 12 lỗi (3 `test_graphify_import`, 2 `test_pr2b_reliability_and_locks`, 7 `test_check_version_script`), đúng danh sách đã lỗi trên `main` sạch. Desktop 2218 đạt, 18 lỗi ở 10 file: 14 lỗi ở 7 file do Windows không cho tạo symlink (`EPERM`, như trên `main` sạch) và 4 lỗi ở 3 file (`DatabaseView.test.tsx`, `git-history.test.ts`, `git-permalink.test.ts`) chỉ hết giờ 5 giây khi cả bộ chạy song song với bộ test engine; chạy riêng cả ba file đều xanh (55/55). CI trên runner thật là xác nhận cuối.

**Đã kiểm bằng app Electron thật** (trước khi mở PR): dựng dự án mẫu 13 bảng kèm `orders_service.py`, `billing_service.py` (SQL thô), `catalog.ts` (kiểu Prisma, có `updateMany` và `ctx.SaveChanges(...)`) và một test; mở bằng Playwright `_electron`, vào tab Cơ sở dữ liệu → Ma trận CRUD, chụp từng bước. Số đo khớp mã: theo tệp 3 hàng × 9 bảng có mã truy cập (4 bảng chưa phủ), 10 ô; theo hàm 11 hàng; `orders` bị `orders_service.py` ghi `C R U`, `categories` bị `catalog.ts` xoá `D`, `audit_log` hiện `W` kèm ghi chú "1 thao tác ghi chưa phân loại được", test bị bỏ qua và đếm (1). CSV ghi ra đúng thư mục xuất, bắt đầu bằng BOM, một cột mỗi bảng có mã truy cập. Lần chụp đầu thấy hai vấn đề, đã sửa trong PR này:

1. **Mở chi tiết ô thì bảng bị bóp còn một hàng**: khối cuộn của bảng là phần tử flex co lại khi có thêm khối chi tiết bên dưới. Nay các khối giữ chiều cao tự nhiên và cả vùng tài liệu cuộn; khối bảng tự giới hạn `min(70vh, 640px)`.
2. **Ô `C R U` xuống dòng thành 3 hàng** ở cột hẹp: ô không xuống dòng và cột có chiều rộng tối thiểu.

Mở Inspector ở cửa sổ 1600×1000 và thu cửa sổ về 1000×700: bảng vẫn đọc được và cuộn ngang được. 6 lỗi console đều là cảnh báo nạp phông `data:` của app, không liên quan ma trận.

**Chưa kiểm:** chưa đo lại độ phủ trên hai dự án mẫu thật của mục 10.1 (cổng 10.5 vẫn là "dự kiến đạt": 18/20 bảng); chưa thử ma trận với dự án thật có hàng nghìn hàm.

### 10.11. Kết quả PR-D (nhánh `feat/db-access-flows`)

**Mục tiêu:** thêm hai góc nhìn vào nhóm **Hành vi & mã nguồn**: **Luồng truy cập dữ liệu** (sơ đồ tuần tự: một điểm vào đi qua những hàm nào rồi tạo/đọc/sửa/xoá bảng nào, bấm mũi tên mở đúng dòng mã) và **Luồng dữ liệu (DFD)** (tác nhân → tiến trình → kho dữ liệu, mũi tên theo đọc/ghi). Cả hai xuất được Mermaid. Thanh chọn nay có 9 chế độ.

| Lớp | Cách làm |
|---|---|
| Engine | [`analysis/db/access_flows.py`](../../engine/src/nexgraph_engine/analysis/db/access_flows.py): ghép **luồng gọi hàm có sẵn** (`luong`, `buoc_luong`) với cạnh `REFERENCES` (`reads_table`, `writes_table`, `migrates_table`) của PR-0, nên không đổi schema v9, không thêm công cụ MCP, không phải lập chỉ mục lại. [`analysis/db/dfd.py`](../../engine/src/nexgraph_engine/analysis/db/dfd.py) gộp các luồng đó thành tác nhân/tiến trình/kho |
| Xuất | [`analysis/export/db_flow_mermaid.py`](../../engine/src/nexgraph_engine/analysis/export/db_flow_mermaid.py): `sequenceDiagram` cho một luồng, `flowchart LR` cho DFD |
| API | `GET /database/access-flows`, `GET /database/access-flows/{flow_id}?full=`, `GET /database/dfd`. Xuất đi qua **đường sẵn có** `POST /database/export-html` với `format: "mermaid-seq"` (kèm `flow_id`, `full`) hoặc `"mermaid-dfd"`, nên giữ kiểm tra thư mục đích `NEXGRAPH_EXPORT_ROOT` |
| Nối 4 lớp | Hợp đồng (`DbAccessFlowList/Detail`, `DbSequenceLifeline/Message`, `DbDfd*`; `DbExportFormat` thêm 2 giá trị; `DbExportOptions` thêm `flow_id`, `full`), `EngineApi.dbAccessFlows/dbAccessFlow/dbDfd`, kênh `db:access-flows`, `db:access-flow`, `db:dfd`, preload, mock `installNexgraph` |
| Renderer | `modes/AccessFlowMode` (danh sách + sơ đồ), `modes/DfdMode`, `SequenceDiagram` (SVG), hàm thuần `lib/flowView`, `lib/sequenceLayout`, `lib/dfdView`; `useDbData` thêm loại `accessFlows`, `accessFlow`, `dfd` và tham số thứ hai |

**Quy tắc đã cài (và test):**

- **Chỉ luồng thật sự chạm bảng mới vào danh sách.** Luồng một bước (route không gọi gì) engine không tạo; luồng không chạm bảng nào được **đếm** ("N luồng khác không chạm bảng nào") chứ không liệt kê. Hai trạng thái rỗng có lời giải thích riêng: `no_flows` (chưa có luồng, gợi ý lập chỉ mục lại) và `no_links` (có luồng nhưng không hàm nào đọc/ghi bảng, gợi ý Ma trận CRUD).
- **Chữ cái C/R/U/D suy từ dòng bằng chứng** như PR-C2 (`classify_write_ops`); di trú không có chữ cái; ghi không nhận ra → `W`. Đọc dòng qua `read_contained_text`.
- **Sơ đồ tuần tự gọn theo mặc định:** tối đa **5 lifeline** và **12 thông điệp**. Khi quá chỗ: các lifeline CSDL gộp thành một (tên bảng chuyển sang nhãn mũi tên), lifeline lớp giữa ít truy cập nhất bị bỏ và các lời gọi qua nó thu thành "+N bước ẩn" trên mũi tên, phần cuối luồng bị cắt kèm số thông điệp còn lại. Mọi cắt bớt đều được nói trên giao diện; nút **Hiện đủ** gọi lại engine với `full=true` (không giới hạn lifeline, tối đa 60 bước). Mermaid xuất đúng chế độ đang xem.
- **`SourcePolicy` áp ở engine**: bước dưới một hàm bị chặn biến mất cả nhánh, bảng bị chặn mất khỏi luồng, kể cả khi gọi với `X-NexGraph-Audience: model`. Luồng chỉ còn bước không chạm bảng thì trả 404 `unknown_flow` như luồng không tồn tại.
- **Liên kết yếu được đánh dấu, không giấu:** điểm dưới 0,8 hiện dấu `~` ở mũi tên, ở đường nối DFD và trong Mermaid.
- **DFD: tác nhân là loại điểm vào, ghi rõ "suy ra"** (Máy khách HTTP, Người dùng dòng lệnh…), không phải tên nghiệp vụ. Tiến trình là **khối kiến trúc** của điểm vào; nếu chưa thuộc khối nào thì rơi về thư mục cấp đầu, rồi về "(gốc dự án)". Tên khối do engine sinh nên không ổn định giữa các lần lập chỉ mục; giao diện ghi nguồn gốc ("khối kiến trúc" / "thư mục"). DFD **chỉ tính truy cập đi qua một luồng**; mã chạy ngoài luồng (script, seed) chỉ có ở Ma trận CRUD, và giao diện nói điều này.
- **Giới hạn:** danh sách tối đa 1000 luồng (có `truncated`), giao diện phân trang 20; DFD vẽ tối đa 12 tiến trình × 24 kho và nói còn ẩn bao nhiêu.
- **Mermaid an toàn:** nhãn lấy từ mã nguồn bị thoát `# ; < > " %` bằng một lần thay duy nhất (không thể chèn câu lệnh), xuống dòng bị làm phẳng; tên tệp theo `<tên>-flow-<id>.mmd` và `<tên>-dfd.mmd`.
- **Trợ năng:** sơ đồ có `role` + nhãn tóm tắt và **bản chữ tương đương** (`<details>` liệt kê từng thông điệp / từng tiến trình kèm nút mở mã); tiến trình và kho trong DFD điều khiển được bằng bàn phím.

**Khác với plan (đều có lý do):**

1. **Tên định dạng xuất `mermaid-seq` / `mermaid-dfd`** và hai tuỳ chọn `flow_id`, `full` trên đường `export-html` sẵn có, thay vì thêm endpoint ghi tệp thứ hai.
2. **Danh sách luồng + sơ đồ một luồng tải riêng** (`access-flows` rồi `access-flows/{id}`): danh sách không mang theo hàng nghìn thông điệp; khung sơ đồ có lỗi/tải riêng nên danh sách vẫn dùng được khi một luồng hỏng.
3. **DFD không có cấp độ chi tiết**: chỉ một mức, 12 tiến trình × 24 kho, thay vì cây DFD nhiều cấp mà mục 3 gợi ý; DFD cần cho đồ án thường là mức ngữ cảnh/mức 1. ~~Chưa làm~~ **Đã làm ở mục 10.15**: mức 0 (ngữ cảnh), mức 1 và mức 2 (chia một tiến trình thành các điểm vào).
4. **Sơ đồ co theo bề rộng khung nhưng không dưới 80%**, hẹp hơn thì cuộn ngang (phát hiện khi chạy app thật, xem dưới).
5. **Lỗi mã luồng không hợp lệ** ở IPC là `UserError('bad_param')` để bản tiếng Anh dịch được (test `ipc-errors` bắt được lúc đầu).

**Kiểm chứng:** engine `test_db_access_flows.py` (20 test: chuỗi gọi, thông điệp và chữ cái CRUD, luồng đọc, chỉ bảng bị chạm, luồng lạ/không chạm bảng → `None`, `SourcePolicy`, dự án rỗng, chuỗi dài bị gọn đúng giới hạn, cắt thông điệp, lifeline CSDL gộp, `W` dự phòng, liên kết yếu, thứ tự và giới hạn danh sách, tiến trình rơi về thư mục/gốc, hướng DFD, Mermaid không chèn được câu lệnh, `cap_dfd`, ghi tệp) và 1 test API đầu-cuối (3 endpoint, 404 `unknown_flow`, 400 khi mã luồng không phải số, thư mục đích ngoài gốc xuất, `SourcePolicy` với header `model`, dự án rỗng). Desktop: `DatabaseView.flows.test.tsx` (29 test: danh sách, tự chọn luồng đầu, đổi luồng, mở mã từ mũi tên và bản chữ, Hiện gọn/đủ, ghi chú cắt bớt, lọc loại/từ khoá/bảng, phân trang, Inspector, hai trạng thái rỗng, lỗi + thử lại, đổi dự án; DFD: nhãn "suy ra", hướng và chữ cái đường nối, chọn tiến trình làm mờ phần còn lại, bàn phím, giới hạn 12 tiến trình, tên "(gốc dự án)", rỗng/lỗi, xuất Mermaid và thông báo), `lib/flowView`, `lib/sequenceLayout`, `lib/dfdView` (12 test: kể cả tổng kho trước khi cắt, hướng mũi tên và độ lệch ±6px của cặp đọc+ghi), `db-export-ipc` (+2) và test đếm chế độ ở `DatabaseView.docs.test.tsx` (9 chế độ).

**Kiểm đột biến:** engine (17): bước dưới nút bị chặn vẫn hiện, không giữ tổ tiên của bước chạm bảng, di trú có chữ cái, `SourcePolicy` không chặn bước, không gộp lifeline CSDL, không cắt 12 thông điệp, không đếm bước ẩn, ngưỡng liên kết yếu, danh sách không cắt, không sắp theo độ quan trọng, đếm ghi sai, hướng DFD đảo, tiến trình không rơi về thư mục, Mermaid không thoát nhãn, DFD Mermaid không giới hạn tiến trình / đọc-ghi cùng hướng, `mermaid-seq` không cần `flow_id`: cả 17 đều làm test đỏ. Renderer (12): lọc luồng theo bảng, hướng mũi tên đọc, tổng kho, dấu `~`, IPC nhận mã luồng bất kỳ, hook bỏ tham số thứ ba, xuất mất `flow_id`, trang không kẹp, chọn lại luồng khi bị lọc mất, mất lời "suy ra", nhãn dài không cắt, lifeline CSDL gộp không nhận ra: cả 12 đều làm test đỏ. Ba đột biến đầu tiên **sống sót** và dẫn tới sửa: thứ tự danh sách chưa được test (thêm test đặt điểm rõ ràng), nhận biết lifeline gộp theo "số bảng > 1" thay vì theo id `D` (sửa mã, test lifeline một bảng), và một điều kiện loại mã kiểm thử trong truy vấn của PR-D hoá ra thừa vì đồ thị luồng đã loại nút kiểm thử (gỡ điều kiện).

**Cả bộ test trên Windows cục bộ:** engine 1988 đạt, 22 lỗi: 12 lỗi quen thuộc (3 `test_graphify_import`, 2 `test_pr2b_reliability_and_locks`, 7 `test_check_version_script`) và 10 lỗi chỉ hết giờ khi chạy song song với bản build + app thật (6 `test_ast_search`, `test_export_api_static_site`, 2 `test_mcp`, `test_prs_review`); chạy riêng 60/60 đều xanh. Desktop 2413 đạt, 18 lỗi ở 11 file: 16 lỗi ở 9 file do Windows không cho tạo symlink (`EPERM`, không liên quan PR) và 2 lỗi (`DatabaseView.test.tsx`, `nex-sidecar.test.ts`) chỉ hết giờ khi chạy song song; chạy riêng đều xanh. `pnpm typecheck`, `pnpm lint` (Biome `--error-on-warnings`, ruff, mypy), `pnpm rules:strict`, `check-licenses`, `CHECK_I18N=1 … keys plural` đều xanh.

**Đã kiểm bằng app Electron thật** (dữ liệu tạm, không mở thư mục mã nguồn): dự án mẫu 13 bảng kèm 5 route FastAPI (`create_order`, `get_orders`, `cancel`, `do_checkout`, `do_refund`) đi qua `*_service.py` → `*_repo.py` có SQL thô, và một lệnh `main`. Số đo khớp mã: **6 luồng chạm 7 bảng**, 1 luồng không chạm bảng (`health`) được đếm; `do_checkout` gọn = 4 lifeline (`app`, `billing_service`, `billing_repo`, `CSDL`) / 9 thông điệp, "Hiện đủ" = 7 lifeline; `create_order` ra `đọc (R) customers`, `tạo (C) orders`, `tạo (C) order_items`; bấm mũi tên mở `orders_repo.py` trong trình soạn thảo; lọc theo loại điểm vào và tìm "refund" đúng; xuất Mermaid ra `shop-demo-flow-3.mmd` và `shop-demo-dfd.mmd` đúng cú pháp. DFD: 2 tiến trình, 7 kho, tác nhân "Máy khách HTTP" và "Người dùng" đều ghi "suy ra từ loại điểm vào". Lỗi giao diện thấy được và đã sửa:

1. Nút "Hiện đủ" xuống dòng thành hai hàng (nay không xuống dòng).
2. Cửa sổ 1600×1000 có mở Trợ lý AI: sơ đồ tuần tự cắt mất lifeline CSDL và DFD cắt cột kho dữ liệu. Nay cột hẹp hơn (tuần tự 188→168px, DFD khoảng cách cột 128→104px), sơ đồ co theo khung (không dưới 80%) nên cả bốn lifeline và cả ba cột thấy ngay.
3. Chữ cái đọc/ghi của DFD dồn lên nhau gần tiến trình; nay đặt ở khoảng 3/4 đường cong phía kho, nơi các đường đã toả ra.
4. Sơ đồ tuần tự có thanh cuộn dọc riêng lồng trong vùng cuộn của trang; nay chỉ trang cuộn dọc, sơ đồ chỉ cuộn ngang.

6 lỗi console đều là cảnh báo nạp phông `data:` của app, không liên quan.

**Chưa kiểm / còn lại:** (a) thông báo xuất (toast) **không tự tắt** và nằm đè lên thanh chọn chế độ cho tới khi bấm ×; hành vi có từ trước (thấy lại khi tự động hoá), chưa đổi trong PR này. (b) Chưa thử với dự án thật có hàng nghìn luồng (giới hạn 1000 luồng và phân trang mới được test bằng dữ liệu giả). (c) DFD vẫn một mức; nếu sinh viên cần cây DFD nhiều cấp thì thêm sau. (d) Cổng 10.5 (độ phủ liên kết trên hai dự án mẫu thật) vẫn chưa đo lại.

### 10.12. Kết quả PR-E (nhánh `feat/db-stats-uml`)

**Mục tiêu:** bốn việc nhỏ của PR cuối (tuỳ chọn): **Thống kê** (thêm vào nhóm Tài liệu), **UML class** (thêm vào nhóm Cấu trúc, ngay sau ERD khái niệm), hai **luật chuẩn hoá mức `info`** trong Chẩn đoán, và nút **"Vừa đọc được"** trên các sơ đồ canvas. Thanh chọn nay có **11 chế độ**. Không thêm endpoint, kênh IPC hay công cụ MCP, không đổi schema SQLite, không phải lập chỉ mục lại.

| Lớp | Cách làm |
|---|---|
| Engine | [`analysis/db/normalization.py`](../../engine/src/nexgraph_engine/analysis/db/normalization.py): hai luật `repeating_columns` và `non_atomic_column`, nối vào `get_db_diagnostics` (`service.py`). `advisor/signals.py` **loại hai luật này** khỏi bộ tín hiệu (hằng `NORMALIZATION_RULES`) nên điểm CSDL, số vấn đề, độ ưu tiên gợi ý của advisor **không đổi** |
| Hợp đồng | `DbDiagnosticRule` thêm 2 giá trị; không kênh IPC mới nên mock `installNexgraph` không đổi |
| Thống kê | `lib/statsView.ts` (hàm thuần) + `modes/StatsMode.tsx`; tính hoàn toàn ở renderer từ `schema` mà vỏ đã tải, **không gọi thêm engine** |
| UML class | `modes/UmlClassMode.tsx`, `UmlClassNode.tsx`, `lib/umlLayout.ts`. **Dùng chung mô hình khái niệm** của PR-B (thực thể, quan hệ, bản số, bảng trung gian N-N), tra kiểu cột từ `schema`. Phần tải, lọc, giới hạn 150, bố cục ELK và kéo thả nút được tách thành hook `lib/useConceptualCanvas.ts` dùng chung với ERD khái niệm (`ConceptualErdMode` chuyển sang dùng hook, hành vi không đổi); `ConceptualRelEdge` có cờ `notation` (`erd` | `uml`) |
| Vừa đọc được | `ReadableTrigger.tsx` (cùng kiểu `FitTrigger`) + `lib/readableView.ts` (hàm thuần); nút ở vỏ `DatabaseView`, hiện cùng "Vừa khung" ở mọi chế độ canvas (ERD vật lý, ERD khái niệm, UML class, Phụ thuộc) |

**Quy tắc đã cài (và test):**

- **Luật chuẩn hoá là gợi ý học tập, không phải lỗi.** `repeating_columns`: từ hai cột cùng tên gốc (từ 3 chữ cái, không phân biệt hoa thường) và chỉ khác số thứ tự 1-2 chữ số (`phone1, phone2`, `address_1, address_2`); `sha256, sha512` không tính vì số quá dài. `non_atomic_column`: kiểu JSON/JSONB, mảng (`text[]`, `Array<…>`, `simple-array`), `hstore`, `SET(…)`. Mỗi nhóm một chẩn đoán, mức `info`, lời giải thích nói rõ "theo tên/kiểu cột, không phải lỗi" và **khi nào giữ nguyên vẫn hợp lý**. Bỏ qua view và collection (tài liệu lồng nhau là thiết kế bình thường). `SourcePolicy` áp như các luật khác (bảng bị chặn không sinh gợi ý).
- **Advisor không bị ảnh hưởng.** Nếu không loại, mỗi dự án có cột JSON sẽ tự nhiên bị tính thêm "vấn đề CSDL", đổi điểm và có thể bật gợi ý "schema_evolution" (≥ 2 vấn đề) hay nâng lên P1 (≥ 5). Test `test_advisor_does_not_count_normalization_hints_as_database_issues` giữ điều này.
- **Thống kê tính trên bảng đang lọc.** Bảng đứng riêng nghĩa là "không nối với bảng nào *trong phạm vi đang xem*" (ghi rõ ở tiêu đề và chú thích), vì lọc hẹp có thể làm một bảng trông đứng riêng. Số bảng khác nhau trỏ tới (fan-in) và đi tới (fan-out) đếm theo **bảng** (khoá ngoại ghép chỉ tính một lần), tự tham chiếu không tính; view chỉ vào tổng quan chứ không vào xếp hạng; mỗi bảng xếp hạng tối đa 10 dòng kèm "Hiện N/M bảng" khi cắt. Thanh ngang HTML một màu mực, bảng đang chọn dùng màu nhấn; bấm tên bảng mở Inspector.
- **UML class không bịa ra thứ CSDL không có.** Tên lớp = tên bảng; thuộc tính = cột kèm kiểu (`+ id : uuid {PK}`); khoá ngoại **không lặp thành thuộc tính** mà là đường kết hợp (như ERD khái niệm); kiểu `unknown` để trống; **không có ngăn phương thức** và chú giải nói thẳng điều đó. Bội số theo ký pháp UML: `1`, `0..1`, `*`. Tiền kiểu `«table»` / `«view»`. Bảng trung gian N-N vẫn thu thành một đường nét đứt "suy ra". Mỗi lớp tối đa 8 thuộc tính rồi "+ N thuộc tính nữa". Giới hạn 150 lớp và xem vùng lân cận của lớp đang chọn giống ERD khái niệm.
- **"Vừa đọc được" khác "Vừa khung"**: phóng tới ít nhất **0,9** (nếu đang phóng to hơn thì giữ, trần 2) rồi đưa **bảng đang chọn** vào giữa khung; chưa chọn thì lấy **bảng nhiều quan hệ nhất** (hoà thì bảng đứng trước); khung nhóm schema không bao giờ là đích. Tính theo **toạ độ tuyệt đối** vì bảng nằm trong nhóm schema có toạ độ tương đối. Chỉ phản ứng khi bấm nút (đổi sang chế độ canvas khác không tự phóng).

**Khác với plan (đều có lý do):**

1. **Thống kê không dùng engine**: mọi số liệu suy ra được từ `schema` đã có, nên không thêm endpoint. Đổi lại phạm vi là bảng đang lọc, không phải toàn dự án (đã ghi rõ trên giao diện).
2. **UML class ngang hàng ERD khái niệm về dữ liệu**, chỉ khác cách vẽ. Plan ở mục 3 đã ghi "trùng nhiều với ERD khái niệm"; lợi ích thật là kiểu dữ liệu từng cột, tiền kiểu và ký pháp bội số của UML. Chưa có xuất Mermaid `classDiagram`.
3. **Luật chuẩn hoá chỉ có hai luật** (nhóm cột lặp, cột nhiều giá trị). Các luật khó hơn (phụ thuộc hàm riêng phần cho 2NF, bắc cầu cho 3NF) cần dữ liệu thật hoặc suy luận về nghiệp vụ nên không làm bằng heuristic để khỏi gợi ý sai. ~~Chưa làm~~ **Đã làm ở mục 10.15** theo dạng chỉ gợi ý `info`, đòi hai bằng chứng độc lập (khoá ngoại và tiền tố cột trùng thuộc tính của bảng đích), không suy luận nghiệp vụ.
4. **Thanh chú giải UML được rút gọn** sau khi chạy app thật (gộp ba chú thích bản số thành một, câu chữ ngắn hơn) vì bản đầu chiếm quá nhiều chỗ của khung vẽ.

**Kiểm chứng:** engine `test_db_normalization.py` (6 test: nhóm cột lặp cần hai số khác nhau và tên gốc thật; các tên trông giống nhưng không tính như `sha256, sha512, a1, a2, id1, id2, phone01`; kiểu JSON/mảng/tập không bắt nhầm `text`, `subset`; mỗi nhóm một chẩn đoán `info`, bỏ view và collection; qua `get_db_diagnostics` và `SourcePolicy`; advisor không đếm) và `test_db_analysis.py` (+1 luật trong fixture). Desktop: `lib/readableView`, `ReadableTrigger`, `lib/statsView`, `lib/umlLayout`, `UmlParts`, `DatabaseView.statsuml.test.tsx` (13 test: tổng quan, xếp hạng, chọn bảng, lọc và trạng thái rỗng, lớp UML và kiểu cột, giới hạn 150 và kéo lớp liền kề vào, lỗi + thử lại, nút Vừa đọc được ở ba chế độ canvas và vắng mặt ở chế độ tài liệu, gợi ý `info` trong Chẩn đoán), cộng cập nhật `DatabaseView.docs.test.tsx` và `dbModes.test.ts` (11 chế độ). Tổng cộng 54 test renderer và 6 test engine mới.

**Kiểm đột biến:** 31 đột biến (9 engine, 22 renderer): số thứ tự dài vẫn là nhóm lặp, một cột cũng là nhóm lặp, view bị gợi ý, mảng `[]` không bắt, tên gốc quá ngắn, hoa thường, gợi ý không vào chẩn đoán, advisor vẫn đếm, sai mức độ; phóng thu nhỏ, bỏ qua bảng chọn, khung nhóm làm đích, phóng ngay khi gắn, toạ độ tương đối, tự tham chiếu vào fan-in, xếp hạng giữ giá trị 0, view tính vào bảng, khoá ngoại ghép đếm đôi, trung bình chia cho cả view, bản số UML không đổi (hai kiểu), dây UML dùng ký pháp ERD, không dùng kiểu cột, in `unknown`, không cắt 8 dòng, nút hiện ở chế độ tài liệu, UML không nhận `readableSeq`, Thống kê thành chế độ canvas, mất giới hạn 150 khi chọn, tra kiểu bằng bảng rỗng, không cắt top 10. **Lần đầu 1 đột biến sống sót** (mất việc lấy lân cận khi vượt 150 lớp): đó là khoảng trống test có từ PR-B ở ERD khái niệm, nay hook dùng chung có test cho UML (150 lớp, chọn lớp kéo `Zx` đang bị ẩn vào, đẩy lớp cuối ra) nên bị bắt.

**Cả bộ test trên Windows cục bộ:** engine 2004 đạt, 12 lỗi quen thuộc (3 `test_graphify_import`, 2 `test_pr2b_reliability_and_locks`, 7 `test_check_version_script`). Desktop 2464 đạt, 20 lỗi: 16 lỗi quen thuộc do Windows không cho tạo symlink (EPERM) ở 9 tệp, và 4 lỗi chỉ hết giờ khi chạy song song (`DatabaseView.test` 1, `git-history` 1, `git-permalink` 2); chạy riêng 55/55 đều xanh. `pnpm typecheck`, `pnpm lint` (Biome `--error-on-warnings`, ruff, mypy), `pnpm rules:strict` (0 vi phạm) và `check-licenses` xanh; `CHECK_I18N=1` các test `keys`, `plural` xanh.

**Đã kiểm bằng app Electron thật** (dữ liệu tạm, không mở thư mục mã nguồn): dự án mẫu 16 bảng, thêm bảng `contacts` (`phone1, phone2, address_1, address_2`, cột `JSON`, cột `TEXT[]`) và hai bảng không khoá chính. Thống kê ra **16 bảng, 45 cột, 15 khoá ngoại, 2,8 cột/bảng, 2 bảng không khoá chính, 2 bảng đứng riêng**, khớp lược đồ; `contacts` (8 cột) đứng đầu, `customers` và `orders` được tham chiếu nhiều nhất. UML class vẽ 15 lớp (`order_items` thu thành đường N-N), bản số chỉ có `1`, `0..1`, `*`, kiểu cột đúng (`+id : INTEGER {PK}`, `+tags : TEXT[]`). "Vừa khung" cho zoom **0,37** (16 bảng, chữ vài pixel), "Vừa đọc được" đưa zoom lên **0,9** và đặt `shipment_items` (đang chọn) hoặc `payments` (UML) vào giữa; chưa chọn thì tới bảng nhiều quan hệ nhất. Chẩn đoán liệt kê `nhóm cột lặp «phone»`, `«address»` và "cột chứa nhiều giá trị (JSON hoặc mảng)" ở cuối danh sách. 6 lỗi console đều là cảnh báo nạp phông `data:` của app, không liên quan.

**Chưa kiểm / còn lại:** (a) chưa thử với lược đồ NestJS/Prisma thật; luật chuẩn hoá dựa vào tên và kiểu cột nên kết quả phụ thuộc cách engine đọc kiểu của từng nguồn (SQL, Prisma, ORM). (b) Chưa có xuất Mermaid `classDiagram` cho UML. (c) Thanh chú giải UML vẫn xuống khoảng bốn dòng khi mở Inspector (cửa sổ 1600×1000 có Trợ lý AI), lấy bớt chiều cao khung vẽ. (d) Thông báo xuất vẫn không tự tắt (có từ trước, xem 10.11).

### 10.13. Kết quả PR-F (nhánh `feat/db-plan-closeout`): đo lại cổng và đóng các việc còn thiếu

**Mục tiêu:** sau khi PR-0 đến PR-E đã merge, PR này (1) đo lại cổng đi/dừng của mục 10.5 trên dự án thật, (2) thử các tính năng trên lược đồ NestJS/Prisma và Supabase thật, (3) đóng các việc nhỏ mà 10.11 và 10.12 còn ghi: thông báo xuất không tự tắt, thiếu đường sao chép cho UML và Thống kê, chú giải UML còn quá cao. Chỉ sửa renderer; không đổi engine, API, kênh IPC hay dữ liệu.

**Đo lại cổng 10.5** (engine ở `main` sau PR-E; mỗi dự án được sao chép sang thư mục tạm, bỏ `node_modules`/`.git`/`dist`, lập chỉ mục vào `graph.db` tạm, không ghi gì vào dự án gốc):

| Dự án | Bảng | Bảng có liên kết mã | Luồng | Luồng chạm bảng | Điểm vào thuộc khối kiến trúc |
|---|---|---|---|---|---|
| `ecommerce-backend-nestjs` | 20 | 18 (90%) | 169 | 38 | 38/38 |
| `VoDong_PharmaAssis` | 100 | 19 (19%) | 36 | 5 | 3/5 (60%) |
| `demo_ecommerce_prisma` | 19 | 2 (11%) | 150 | 2 | 2/2 |
| Dự án thứ ba (Supabase/Postgres) | 79 | 56 (71%) | 325 | 211 | 211/211 |
| `filmvodong` | 0 | không có CSDL (giao diện Vite) | 1 | 0 | |
| `XIANGQI` | 0 | không có lược đồ SQL/ORM được nhận ra | 58 | 0 | |

- **CRUD (≥ 50% bảng của `ecommerce-backend-nestjs`): 18/20 = 90%, đạt**, đúng bằng số đo ở 10.6.
- **Sequence (≥ 3 luồng chạm bảng ở ≥ 2 dự án): 38, 5 và 211 luồng ở ba dự án, đạt.** Dự án thứ ba mà 10.6 còn thiếu nay đã có (Supabase, lập chỉ mục lần đầu).
- **DFD (≥ 70% luồng chạm bảng có điểm vào thuộc khối): gộp 254/256 = 99%, đạt**; riêng PharmaAssis vẫn 60% nên giữ nhánh rơi về thư mục cấp 1.
- **Hai kết quả thấp, không làm hỏng cổng nhưng đáng biết.** `demo_ecommerce_prisma` chỉ nối được 2/19 bảng vì các dịch vụ kế thừa `PrismaBaseService<'cartItem'>` và gọi `this.client.findUnique(...)`, trong đó `client` trả về `prismaService[this.model]`: tên model nằm ở tham số kiểu và đối số `super(...)` chứ không nằm ở chỗ gọi, nên bộ nhận diện dựa trên `<đối tượng>.<model>.<thao tác>` không thấy. Đây là mẫu "dịch vụ nền dùng chung" rất phổ biến ở NestJS; chưa làm trong PR này vì cần thêm một luật nhận diện riêng cho engine. `VoDong_PharmaAssis` chỉ chạm 19/100 bảng; chưa điều tra xem phần còn lại là bảng thật sự không được mã dùng hay là mẫu truy cập chưa được nhận ra.

**Luật chuẩn hoá `info` (mục 10.12) trên lược đồ thật:** bốn dự án có lược đồ cho 2, 4, 2 và 16 gợi ý, **toàn bộ là `non_atomic_column`** (cột JSON/JSONB như `metadata`, `audit` hay tải trọng thanh toán) và **không có gợi ý `repeating_columns` nào**, nên không thấy dương tính giả. Một hạn chế: ở dự án Supabase, ít nhất 9 trong 16 gợi ý là bảng của schema `auth` do nền tảng quản lý, người dùng không sửa được. Gợi ý chỉ ở mức `info` và lọc bỏ được bằng bộ lọc schema, nên giữ nguyên; nếu gây phiền thì có thể bỏ qua các schema do nền tảng quản lý ở một PR sau.

**Việc đã làm (chỉ renderer):**

| Việc | Cách làm |
|---|---|
| Xuất UML thành Mermaid | `lib/umlMermaid.ts`: `classDiagram`, lớp `<<table>>`/`<<view>>`, thuộc tính `+kiểu tên` (khoá chính thêm `PK`), đường nối `Cha "1" -- "*" Con : cột` và N-N nét đứt `A "*" .. "*" B`. In **đủ cột** (canvas cắt 8 dòng chỉ để đọc được), đúng các lớp đang hiện sau lọc. Định danh được làm sạch cho Mermaid (`NUMERIC(10,2)` thành `NUMERIC_10_2`, `TEXT[]` thành `TEXT_array`), tên gốc giữ làm nhãn; trùng tên khác schema được tách; đường nối tới lớp bị lọc bỏ qua. Nút **Sao chép Mermaid** nằm trong chú giải UML |
| Sao chép Thống kê | `lib/statsMarkdown.ts` + `lib/statsSections.ts` (một bộ tiêu đề, ghi chú, câu "trống" dùng chung cho màn hình và Markdown): bảng chỉ số, mỗi thẻ một đề mục, giữ giới hạn top 10 kèm "Hiện x/y bảng.". Nút **Sao chép Markdown** ở đầu góc nhìn, theo phạm vi đang lọc |
| Thông báo xuất tự tắt | Thông báo thành công và thông tin tự tắt sau **10 giây**; **thông báo lỗi không tự tắt**; rê chuột hoặc đưa tiêu điểm bàn phím vào thì tạm dừng, rời ra thì chạy lại, nên kịp bấm "Mở thư mục" hay "Sao chép nội dung" |
| Chú giải UML gọn hơn | Bỏ câu thừa, giải thích bội số chuyển sang tooltip, nhãn nút tự đổi thành "Đã sao chép Mermaid" thay vì thêm một dòng trạng thái |
| **Sửa lỗi có sẵn:** menu Xuất bị Inspector che | Thanh công cụ có `z-index: 6` còn Inspector `8`, mà menu Xuất nằm trong thanh công cụ, nên khi Inspector đang mở (đã chọn một bảng) thì menu hiện sau Inspector và **không bấm được**. Nay thanh công cụ là `20` (vẫn thấp hơn thông báo `35`). Lỗi này lộ ra khi chạy app thật để thử thông báo tự tắt |

**Khác với plan (đều có lý do):** (1) Mermaid `classDiagram` là **sao chép vào clipboard**, không ghi tệp qua menu xuất như `erDiagram`: toàn bộ dữ liệu đã có ở renderer nên không cần kênh IPC hay endpoint mới. (2) Chưa chạy bộ phân tích Mermaid thật trên kết quả: bản nhúng trong repo không có, và việc nạp thư viện Mermaid từ mạng để thử bị từ chối trong môi trường làm việc; cú pháp bám đúng tài liệu Mermaid (`class A["nhãn"] {…}`, `A "1" -- "*" B : nhãn`, `..` cho nét đứt) nhưng **chưa được máy xác nhận**; nếu dán vào Mermaid mà lỗi thì sửa ở `umlMermaid.ts` kèm test.

**Kiểm chứng:** `lib/umlMermaid.test.ts` (15 test: làm sạch kiểu và tên, bản số cha/con đúng phía, N-N nét đứt, đủ cột, kiểu chưa biết, tên lạ/trùng/bắt đầu bằng số, nháy kép, nhãn có dấu hai chấm, đường nối tới lớp bị lọc), `lib/statsMarkdown.test.ts` (8 test: bảng chỉ số, xếp hạng, danh sách, thẻ rỗng, cắt top 10, escape `|`), `DatabaseView.statsuml.test.tsx` (+11 test: sao chép Markdown/Mermaid, theo phạm vi lọc, clipboard bị chặn; thông báo tự tắt, dừng khi rê chuột và khi có tiêu điểm, lỗi không tự tắt, thông báo sau không kẹt ở trạng thái tạm dừng) và `dbModeBar.css.test.ts` (+3 test thứ tự chồng lớp). **Kiểm đột biến: 29 đột biến (28 logic và 1 CSS), bắt được hết.**

**Cả bộ test trên Windows cục bộ:** desktop 2502 đạt, 26 lỗi: 16 lỗi quen thuộc do Windows không cho tạo symlink (EPERM; chạy riêng vẫn lỗi như cũ) và 10 lỗi hết giờ chỉ khi chạy song song toàn bộ (9 tệp, `DatabaseView.test` và các test git; chạy riêng 111/111 xanh). Engine không đổi nên giữ kết quả 10.12 (2004 đạt, 12 lỗi quen thuộc của Windows). `pnpm typecheck`, `pnpm lint` (Biome `--error-on-warnings`, ruff, mypy), `pnpm rules:strict` (0 vi phạm) và `CHECK_I18N=1` các test `keys`, `plural` xanh.

**Đã kiểm bằng app Electron thật** (dữ liệu tạm, không mở thư mục mã nguồn): Sao chép Mermaid ra 89 dòng bắt đầu bằng `classDiagram`; Sao chép Markdown của Thống kê ra 81 dòng; thông báo xuất **tự tắt sau 10,2 giây**, rê chuột 12 giây thì **vẫn còn**, rời chuột thì tắt sau 10,2 giây; menu Xuất bấm được khi Inspector đang mở (trước khi sửa thì bị che). Chú giải UML cao **67px (2 dòng) khi không mở Inspector và 90px (3 dòng) khi mở Inspector và Trợ lý AI**, trước đó 112px (4 dòng). 6 lỗi console đều là cảnh báo nạp phông `data:` có sẵn.

**Còn lại sau PR này:** (a) ~~luật nhận diện mẫu "dịch vụ nền dùng chung" (`PrismaBaseService<'model'>`)~~ **đã làm ở mục 10.14**: `demo_ecommerce_prisma` 2/19 → 19/19 bảng và `ecommerce-backend-nestjs` 18/20 → 20/20; Supabase và PharmaAssis giữ nguyên; (b) kiểm cú pháp Mermaid bằng bộ phân tích thật; (c) chưa thử dự án có hơn 1000 luồng (lớn nhất đã thử: 325 luồng); (d) DFD nhiều cấp và luật chuẩn hoá 2NF/3NF vẫn chưa làm theo đúng quyết định ở 10.11 và 10.12 (cần thêm dữ liệu thật hay suy luận nghiệp vụ, heuristic dễ gợi ý sai); (e) có thể bỏ qua các schema do nền tảng quản lý (như `auth` của Supabase) khỏi luật chuẩn hoá. **Cả (b) đến (e) và việc điều tra `VoDong_PharmaAssis` đã xong ở mục 10.15.**

### 10.14. Kết quả sửa độ phủ mẫu "dịch vụ nền dùng chung" (nhánh `feat/db-link-shared-base-service`)

**Mục tiêu:** đóng việc "Còn lại (a)" của 10.13: `demo_ecommerce_prisma` chỉ nối 2/19 bảng vì các dịch vụ kế thừa `PrismaBaseService<'cartItem'>` rồi gọi `this.client.findUnique(...)`, tên model nằm ở khai báo lớp chứ không ở chỗ gọi. Chỉ sửa engine ([`code_links.py`](../../engine/src/nexgraph_engine/indexing/db/code_links.py)); không đổi schema v9, `loai_con`, API hay renderer. Dự án đã lập chỉ mục phải **lập chỉ mục lại** để có cạnh mới.

| Bước | Cách làm trong mã |
|---|---|
| Thu dữ kiện lớp | Khi quét mỗi tệp TS/JS, `_collect_class_facts` ghi cho từng lớp: lớp nền (`extends X`), **model** (tham số kiểu đầu tiên là một chuỗi đơn `<'cartItem'>`, hoặc đối số thứ hai là chuỗi đơn của `super(prismaService, 'cartItem')`), các getter trả về `...[this.<trường>]`, thành viên do chính lớp khai báo, và các lời gọi `this.<accessor>.<thao tác>(` (kể cả khi `.thao_tác(` xuống dòng). Phạm vi lớp lấy từ nút `class` của đồ thị (RB22), không tự đếm ngoặc |
| Tìm getter delegate | Getter của lớp nền có thân chứa `[this.<trường>]` (vd `get client() { return this.prismaService[this.model]; }`, `get extended() { return this.prismaService.extended[this.model]; }`) là accessor. Tên **không** hard-code: dự án mẫu có cả `client` lẫn `extended`, và `extended` mới là accessor dùng nhiều nhất. Đi ngược chuỗi kế thừa tối đa 6 bậc |
| Gán model | Sau khi đã quét xong mọi tệp (lớp nền có thể nằm sau lớp con), mỗi lời gọi `this.<getter>.<thao tác>(` trong lớp khai báo model được nối tới bảng ứng với model đó bằng đúng bảng tra tên của đường A (`'cartItem'` ↔ `CartItem`, `'productVariant'` ↔ `product_variants`); đọc/ghi phân loại bằng `_READ_OPS`/`_WRITE_OPS` như các luật có sẵn nên CRUD (`classify_write_ops`) dùng lại được |
| Độ tin cậy | `INFERRED`, điểm **0,6** khi lớp nền có trong dự án và có getter delegate (bằng chứng cấu trúc); **0,5** khi lớp nền nằm ngoài dự án (thư viện) và chỉ đoán theo tên quen thuộc `client`/`delegate`. Cả hai dưới ngưỡng 0,8 nên màn hình CRUD và Sequence đánh dấu `~` ("suy ra từ tên, chắc chắn thấp") |
| Không đoán | Không nối khi: lớp không kế thừa; model không ứng với bảng nào; tham số kiểu là hợp (`'a' \| 'b'`) hoặc tham số chưa gán (`<K>`); hai nơi khai báo hai model khác nhau; lớp nền **có trong dự án nhưng không có getter delegate** (`this.client` là thứ khác, vd HTTP client); lớp tự khai báo `client` (tham số `private readonly client: HttpClient`, hay `this.client = ...`); accessor không phải getter của lớp nền; thao tác không phải đọc/ghi (`$transaction`, `get`, `toString`); lời gọi nằm ngoài lớp khai báo model; dòng comment |

**Đo trước/sau** (cùng bộ đo `measure.py` của 10.13; mỗi dự án được sao chép sang thư mục tạm, bỏ `node_modules`/`.git`/`dist`, lập chỉ mục vào `graph.db` tạm; "trước" chạy với `code_links.py` của `main`, "sau" với nhánh này):

| Dự án | Bảng có liên kết mã | Cạnh đọc / ghi | Luồng chạm bảng | Điểm vào thuộc khối kiến trúc |
|---|---|---|---|---|
| `demo_ecommerce_prisma` | 2/19 (11%) → **19/19 (100%)** | 0 / 5 → **78 / 76** | 3/173 → **141/173** | 3/3 → 141/141 |
| `ecommerce-backend-nestjs` | 18/20 → **20/20** | 34 / 57 → **121 / 108** | 38/169 → **144/169** | 38/38 → 144/144 |
| Dự án Supabase/Postgres | 56/79 → 56/79 | 373 / 222, không đổi | 211/325, không đổi | 211/211 |
| `VoDong_PharmaAssis` | 19/100 → 19/100 | 19 / 29, không đổi | 5/36, không đổi | 3/5 |

Hai dự án không dùng mẫu này (Supabase, PharmaAssis) **giữ nguyên từng con số**, nên luật không sinh cạnh ngoài ý muốn. **Độ chính xác trên hai dự án có mẫu:** mọi cạnh điểm 0,6 (149 ở `demo_ecommerce_prisma`, 138 ở `ecommerce-backend-nestjs`) được soát bằng script: dòng bằng chứng đều là `this.client.<op>(` hoặc `this.extended.<op>(`, nằm đúng dịch vụ của bảng tương ứng; không có cạnh sai.

**Kiểm chứng:** [`test_db_code_links_shared_service.py`](../../engine/tests/indexing/test_db_code_links_shared_service.py) (14 test): khớp (kiểu tham số + `super(...)`, cả getter `client` và `extended`, `'cartItem'` ↔ `CartItem`, `"Cart"` viết hoa đầu ↔ `Cart`, `'productVariant'` ↔ `product_variants`, chuỗi gọi xuống dòng, lớp nền ngoài dự án, chuỗi kế thừa 2 bậc, điểm 0,6/0,5 và mức `INFERRED`) và không khớp (lớp không kế thừa, `this.client` là HTTP client dạng tham số/gán/trường, lớp nền trong dự án không có getter delegate hoặc getter không trả `[this.<trường>]`, accessor không phải getter của lớp nền, model không xác định/hợp/chưa gán/mâu thuẫn, thao tác không phải đọc/ghi, comment, lời gọi ngoài lớp). 8 đột biến (tắt luật, luôn đoán, không bao giờ đoán, bỏ kiểm thành viên của lớp, đổi điểm, nới điều kiện getter, bỏ kiểm mâu thuẫn model, nới tham số kiểu): bắt được hết; một đột biến sống sót ở lần đầu (getter bất kỳ) nên thêm test getter không trả `[this.<trường>]`. `ruff`, `mypy` (250 tệp) và `rules:strict` phần engine (0 hợp đồng vỡ) sạch.

**Còn lại / hạn chế:**

- ~~Model phải là chuỗi hằng viết thẳng~~ **Đã mở rộng ở mục 10.15** (hằng, enum, `Prisma.ModelName.X`, trường của lớp). Phần còn lại: model truyền bằng biến hay hằng (`super(prismaService, MODELS.cart)`), tham số kiểu chưa gán (`class A<K> extends Base<K>`, lớp trung gian không biết model) hay hợp chuỗi thì không nối; lớp con `extends A<'cart'>` thì nối được (đi ngược chuỗi kế thừa để tìm getter).
- Lớp nền ngoài dự án chỉ đoán theo tên `client`/`delegate` (điểm 0,5). Một lớp kế thừa lớp thư viện không phải ORM mà có tham số kiểu trùng tên bảng và gọi `this.client.delete(...)` vẫn có thể bị nối nhầm; đã được điểm thấp nhất để hiển thị `~`.
- ~~Getter delegate được nhận qua dạng `[this.<trường>]`; lớp nền gán `this.client = prisma[model]` trong constructor chưa được nhận.~~ **Đã làm ở mục 10.15.**
- `VoDong_PharmaAssis` vẫn chỉ chạm 19/100 bảng; việc điều tra phần còn lại (bảng thật sự không dùng hay còn mẫu truy cập khác) vẫn để mở như ở 10.13. **Đã điều tra ở mục 10.15: không phải lỗi của engine.**

### 10.15. Kết quả PR-G (nhánh `feat/db-plan-final`): hoàn tất các việc còn lại của kế hoạch

**Mục tiêu:** đóng toàn bộ danh sách "Còn lại" của 10.13 và 10.14 trong một PR: điều tra độ phủ của `VoDong_PharmaAssis`, mở rộng nhận diện liên kết mã–bảng, bỏ qua schema nền tảng khỏi luật chuẩn hoá, thêm luật 2NF/3NF, DFD nhiều cấp, thử dự án trên 1000 luồng và kiểm cú pháp Mermaid bằng bộ phân tích thật. Dự án đã lập chỉ mục cần **lập chỉ mục lại** để có cạnh liên kết mới; schema SQLite v9 không đổi.

#### a) `VoDong_PharmaAssis` chỉ nối 19/100 bảng: không phải lỗi của engine

Đếm ngược từ mã: phần mềm phía sau (`backend/src`, 23 tệp `.ts` gồm các mô-đun `auth`, `products`, `roles`, `users`) chỉ dùng **19 model Prisma khác nhau**, và engine nối đúng 19 bảng ấy. `schema.prisma` có **100 `model`**; 81 bảng còn lại có trong lược đồ nhưng **chưa có dòng mã nào dùng**. Kết luận: độ phủ 19% phản ánh dự án (lược đồ đi trước mã), không phải mẫu truy cập bị bỏ sót. Không đổi mã engine cho việc này.

#### b) Liên kết mã–bảng: model qua hằng/enum và delegate gán trong constructor

Mở rộng luật "dịch vụ nền dùng chung" của 10.14 ([`code_links.py`](../../engine/src/nexgraph_engine/indexing/db/code_links.py)). Tên model nay có thể đến từ:

| Dạng khai báo | Ví dụ |
|---|---|
| Tham số kiểu / đối số `super(...)` là chuỗi (đã có ở 10.14) | `extends Base<'cart'>`, `super(prisma, 'cart')` |
| Hằng cùng tệp hoặc hằng duy nhất trong dự án | `super(prisma, CART_MODEL)` |
| Thành viên tĩnh, thuộc tính đối tượng, thành viên enum | `Models.CART`, `MODELS.cart`, `ModelName.Cart` |
| `Prisma.ModelName.X` | `super(prisma, Prisma.ModelName.Cart)` |
| Trường chuỗi của lớp mà getter nền dùng làm chỉ mục | `get client() { return this.prisma[this.model] }` với `model = 'cart'` hoặc `private readonly model = CART` |
| Delegate gán trong constructor thay vì getter | `this.client = this.prisma[this.model]` hay `this.client = prisma[model]` |

Không đoán khi hằng trùng tên ở nhiều tệp mà không tra được duy nhất, khi giá trị tính lúc chạy (`getModel()`), hoặc khi lớp nền có trong dự án mà không có delegate. Điểm vẫn là `INFERRED` 0,6 (0,5 khi lớp nền ngoài dự án) nên giao diện vẫn đánh dấu `~`.

**Đo lại bốn dự án thật** (cùng cách đo 10.13; không dự án nào tụt):

| Dự án | Bảng có liên kết mã | Luồng chạm bảng |
|---|---|---|
| `demo_ecommerce_prisma` | 19/19 | 141/173 |
| `ecommerce-backend-nestjs` | 20/20 | 144/169 |
| Dự án Supabase/Postgres | 56/79 | 211/325 |
| `VoDong_PharmaAssis` | 19/100 | 5/36 |

**Kiểm chứng:** [`test_db_code_links_shared_service.py`](../../engine/tests/indexing/test_db_code_links_shared_service.py) từ 14 lên **24 test** (mỗi dạng ở bảng trên có ca khớp; các ca không khớp: hằng định nghĩa ở hai tệp nên mơ hồ, biểu thức không phân giải được, trường chuỗi không phải trường mà getter nền dùng làm chỉ mục, thuộc tính constructor không lấy từ `[model]`, lớp tự gán delegate của riêng nó). **Đột biến: 12/12 đều làm test đỏ.**

#### c) Chuẩn hoá: bỏ qua schema nền tảng và thêm luật 2NF/3NF

[`normalization.py`](../../engine/src/nexgraph_engine/analysis/db/normalization.py) nay có **4 luật** (`NORMALIZATION_RULES`), tất cả ở mức `info`:

| Luật | Bằng chứng |
|---|---|
| `repeating_columns` (1NF) | như 10.12 |
| `non_atomic_column` (1NF) | như 10.12 |
| `partial_dependency` (2NF) | khoá ngoại nằm trong **khoá chính ghép** (từ hai cột trở lên) |
| `transitive_dependency` (3NF) | khoá ngoại không thuộc khoá chính ghép |

Cả hai luật chỉ báo khi có **đủ hai bằng chứng**: tên cột bắt đầu bằng gốc của khoá ngoại ở ranh giới từ (`customer_name`, `customerName`; `username` không tính là "user" + "name") **và** phần còn lại trùng tên một cột không phải khoá của bảng đích (loại các cột chung như `id`, `created_at`, `updated_at`, `deleted_at`, `created_by`, `updated_by`). Chỉ giống tên mà không có khoá ngoại thì không báo. Câu chẩn đoán nói thẳng đây có thể là **bản chụp cố ý** (giá hay tên tại thời điểm đặt hàng) để người học tự quyết, và không tính vào điểm CSDL hay số vấn đề của advisor.

**Schema nền tảng:** `platform_managed_schemas(tables)` loại các schema do dịch vụ quản lý khỏi mọi luật chuẩn hoá: `information_schema`, `pgbouncer`, tiền tố `supabase_`, `pgsodium`, `graphql`, `pg_`, `_realtime`, `_analytics`; và các tên chung chỉ khi có **bảng đặc trưng** (`auth` cần `users` cùng một trong `sessions`/`refresh_tokens`/`identities`/`audit_log_entries`/`mfa_factors`/`instances`; `storage` cần `buckets`+`objects`; `realtime` cần `subscription`; `vault` cần `secrets`). Nhờ vậy một dự án có schema tên `auth` của riêng mình vẫn được xét.

**Trên 4 lược đồ thật:** 0 gợi ý 2NF/3NF (không có dương tính giả); gợi ý 1NF của nestjs 2, PharmaAssis 4, prisma 2; dự án Supabase **16 → 7** vì 9 gợi ý của schema `auth` bị bỏ.

**Kiểm chứng:** `test_db_normalization.py` 6 → **18 test**. **Đột biến: 13/13 bị bắt** (có đột biến sống sót ở lần đầu, đã thêm test cho tới khi bắt hết).

#### d) DFD nhiều cấp

| Mức | Nội dung | API |
|---|---|---|
| 0 (ngữ cảnh) | một tiến trình `proc:system` ("Hệ thống") và một kho `db:*` ("Cơ sở dữ liệu (N bảng)"); tác nhân ngoài như cũ; hai đường nối theo hướng đọc và ghi, chữ cái C/R/U/D gộp | `GET .../dfd?level=0` |
| 1 (mặc định) | tiến trình theo khối kiến trúc, như PR-D | `GET .../dfd` |
| 2 | một tiến trình của mức 1 chia thành **điểm vào** (`proc:entry:<mã luồng>`), kèm `file` và `line` để mở mã; kho là các bảng mà những điểm vào đó chạm | `GET .../dfd?level=2&process=<id mức 1>` |

Kết quả có thêm `level` và `parent` (mức 2: tiến trình cha). Lỗi: `level` ngoài 0/1/2, mức 2 thiếu `process`, hoặc `process` kèm mức khác 2 → 400 `bad_param`; tiến trình không có (hoặc bị `SourcePolicy` chặn hết) → 404 `unknown_process`. Mức 0 và 1 áp dụng `SourcePolicy` như trước, `stats.stores` vẫn là số bảng thật nên không lộ bảng của tệp bị chặn. Xuất Mermaid: định dạng `mermaid-dfd` nhận thêm `dfd_level` và `process_id`; tên tệp thêm hậu tố (`-dfd-level0.mmd`, `-dfd-level2-<tiến trình>.mmd`) để các mức không ghi đè nhau.

**Giao diện:** ba nút **Mức 0 · Ngữ cảnh / Mức 1 · Tiến trình / Mức 2 · Điểm vào**; mức 2 chỉ mở khi đã chọn một tiến trình ở mức 1 (nút **Chia nhỏ thành điểm vào (mức 2)** trong khung chi tiết). Mức 0 là bản chỉ đọc: tiến trình và kho không bấm được, bộ lọc bảng của thanh công cụ không áp dụng (ghi rõ trong chú thích). Mức 2 có đường dẫn **Về mức 1 › tên tiến trình** và nút mở mã đúng `tệp:dòng` của điểm vào; giới hạn vẽ 30 điểm vào (mức 1 vẫn 12 tiến trình × 24 kho) và vẫn nói rõ còn ẩn bao nhiêu. Tiến trình của mức 2 biến mất (lập chỉ mục lại) thì tự về mức 1; đổi dự án thì trở về mức 1; menu Xuất gửi đúng mức đang xem. Không thêm kênh IPC: `db:dfd` nhận thêm hai đối số tuỳ chọn và được kiểm tra ở tiến trình chính (`ipc-channels.test.ts` giữ xanh, mock `installNexgraph` cập nhật hình dạng `DbDfd`).

**Kiểm chứng:** engine `test_db_dfd_levels.py` (11 test: ba mức, mức 2 cô lập tiến trình khác, tiến trình lạ/bị chặn, `SourcePolicy`, mức không hợp lệ, dự án rỗng, Mermaid mức 0/2 và làm sạch nhãn, tên tệp theo mức) + các ca mới của `test_api_db.py` (mức, 400/404, xuất theo mức, `SourcePolicy` ở mức 0); renderer `modes/DfdMode.test.tsx` (7 test), `DatabaseView.flows.test.tsx` (+6 cho DFD, +1 cho 1000 luồng), `lib/dfdView.test.ts` (+7), IPC `db-export-ipc.test.ts` (+2) và `engine-api.test.ts` (+1). **Đột biến: engine 20/20, renderer và IPC 23/23** (hai đột biến sống sót ở lần đầu chỉ bị bắt sau khi thêm `DfdMode.test.tsx`).

#### e) Dự án trên 1000 luồng

Không dự án thật nào có quá 325 luồng, nên sinh dự án NestJS + Prisma tổng hợp trong thư mục tạm (mỗi mô-đun một controller và một service gọi `this.prisma.<model>.<thao tác>`), lập chỉ mục bằng engine thật rồi đo (bộ nhớ là đỉnh khi phân tích, không tính lập chỉ mục):

| Dự án | Lập chỉ mục | Danh sách luồng | 1 sơ đồ tuần tự | Ma trận CRUD | DFD mức 0 / 1 / 2 |
|---|---|---|---|---|---|
| 80 mô-đun × 20 route = **1600 luồng**, 80 bảng | 12,3 s | 0,11 s, 3,6 MB; trả **1000/1600**, `truncated: true` | 0,07 s | 0,31 s | 0,30 / 0,33 / 0,08 s |
| 150 mô-đun × 20 route = **3000 luồng**, 150 bảng | 22,0 s | 0,21 s, 5,1 MB | 0,18 s | 0,66 s | 0,57 / 0,57 / 0,20 s |

Giới hạn 1000 luồng của danh sách (xếp theo độ quan trọng) hoạt động đúng. DFD mức 1 của dự án 80 mô-đun có 80 tiến trình, 80 kho và 160 đường nối; Mermaid vẫn bị cắt còn 64 dòng như thiết kế. Phía giao diện: danh sách luồng phân trang 20 luồng mỗi trang nên 1000 luồng không thành 1000 nút trong DOM; thêm test `DatabaseView.flows.test.tsx` (1000 luồng: 20 mục mỗi trang, "Trang 1/50", ghi chú "Engine chỉ trả 1000 luồng quan trọng nhất", chuyển trang, tìm theo tên thu còn 11 luồng).

#### f) Kiểm Mermaid bằng bộ phân tích thật

Cài `mermaid` 12.4.1 (giấy phép MIT) cùng `jsdom` bằng npm vào **thư mục tạm ngoài repo** (không thêm phụ thuộc, không đổi lockfile; kiểm một lần, không đưa vào CI) rồi gọi `mermaid.parse` trong `jsdom` với `securityLevel: 'strict'`. Kiểm hai nhóm:

- **`classDiagram` của UML:** các ca khó (từ khoá, tên lạ, kiểu, nhãn, bản số, N-N, tự tham chiếu, trùng tên, nhiều lớp). Lần chạy đầu **11 trong 14 nhóm ca bị bộ phân tích từ chối**; thử từng phần tử riêng lẻ để tìm nguyên nhân, sửa, rồi chạy lại: **141/141 ca hợp lệ**.
- **Mermaid của engine:** 44 đoạn (tuần tự gọn/đủ, DFD mức 0/1/2, ERD; tiếng Việt và tiếng Anh; dự án mẫu và dự án 150 mô-đun) **44/44 hợp lệ**, kể cả các đầu ra mới của DFD.

Bốn lỗi thật của `umlMermaid.ts` mà bản dán vào Mermaid sẽ gặp (PR-F đã ghi là chưa xác nhận bằng máy):

| Lỗi | Sửa |
|---|---|
| Bảng tên đúng từ khoá của ngữ pháp (`note`, `link`, `click`, `callback`, `cssClass`, `href`, `call`, `style`, `classDef`, `namespace`, `class`, `classDiagram`, `accTitle`, `accDescr`, và `o`) làm vỡ cả sơ đồ; từng từ được thử ở vị trí khai báo, đầu và cuối đường nối. Phân biệt hoa thường: `Note` dùng được | thêm `_` vào định danh, giữ tên gốc làm nhãn (`class note_["note"] {`) |
| Chấm phẩy trong nhãn đường nối là lỗi từ vựng (dấu ngăn câu lệnh) | đổi thành `,` |
| `classDiagram` đứng một mình (không có lớp nào) là lỗi cú pháp, mà nút Sao chép vẫn bấm được khi lọc hết lớp | trả `classDiagram` + `direction TB` |
| Mọi chữ không phải ASCII bị đổi thành `_` nên cột `tên_khách` thành `t_n_kh_ch` | giữ chữ Latin có dấu (Latin-1, Latin Extended-A/B, Latin Extended Additional); **thử từng ký tự trong 654 chữ của các khoảng này, bộ phân tích nhận hết**; chuẩn hoá NFC trước. Chữ ngoài các khoảng (CJK, số La Mã, chữ Latin toàn chiều rộng: bộ phân tích từ chối 259 mã Latin khác) vẫn rơi về `_` |

`umlMermaid.test.ts` từ 15 lên **24 test** ghi lại từng ràng buộc trên; **đột biến 12/12 bị bắt** (ba đột biến sống sót ở lần đầu đã thêm test). Việc kiểm là thủ công một lần với Mermaid 12.4.1; bản Mermaid mới có thể đổi ngữ pháp, nên các test đơn vị giữ lại các ràng buộc đã biết thay vì thêm phụ thuộc nặng vào repo.

#### g) Kết quả chạy toàn bộ

| Cổng | Kết quả |
|---|---|
| Engine (`pytest -n auto`) | **2059 đạt**, 35 bỏ qua, 12 lỗi: đúng 12 lỗi đã có sẵn trên Windows (`test_graphify_import` ×3, `test_check_version_script` ×7, `test_pr2b_reliability_and_locks` ×2), tên trùng khớp với lần chạy trước |
| Desktop (`vitest`) | **2540 đạt**, 54 bỏ qua, 21 lỗi ở 14 tệp; tên của cả 21 đã đỏ ở lần chạy trước khi sửa (liên kết tượng trưng không tạo được trên Windows, git, LSP, trang `nxpage://`), không có tệp nào của thẻ Cơ sở dữ liệu. `DatabaseView.test`, `ImageViewer.test` và `git-merge-driver` đỏ khi chạy song song nhưng **đạt khi chạy riêng** |
| Kiểu và lint | `pnpm typecheck` sạch; Biome sạch (626 tệp); `ruff` và `mypy` (250 tệp) sạch |
| Ranh giới và giấy phép | `pnpm rules:strict` 0 vi phạm; `check-licenses.mjs` 0 vi phạm; `ipc-channels.test.ts` xanh; kiểm khoá dịch `CHECK_I18N=1` (31 test) xanh |
| App thật (Electron, dữ liệu tạm cô lập) | ba mức DFD chuyển được; mức 0 chỉ đọc (Inspector không mở khi bấm kho); mức 1 → chọn tiến trình → mức 2 ra 5 điểm vào kèm `src/app.py:24`; **Về mức 1** hoạt động; xuất ba tệp `.mmd` (`-dfd-level0`, `-dfd`, `-dfd-level2-…`) đúng theo mức đang xem; console chỉ còn 6 cảnh báo font `data:` đã có từ PR-E |

**Kiểm đột biến của PR:** liên kết mã 12/12, chuẩn hoá 13/13, DFD engine 20/20, renderer và IPC 23/23, UML Mermaid 12/12; mọi đột biến sống sót ở lần đầu đều đã được thêm test.

#### Còn lại / hạn chế

- **Liên kết mã:** model tính lúc chạy (`getModel()`, tham số hàm) hoặc hằng trùng tên ở nhiều tệp mà không tra duy nhất được thì vẫn không nối (cố ý, để không nối sai). Dự án Supabase còn 23/79 bảng không có mã nào chạm tới theo các mẫu đã biết, chưa điều tra từng bảng.
- **DFD:** mức 2 là mức chi tiết nhất (điểm vào); không có mức theo từng hàm. Mức 2 xin tiến trình bằng id của mức 1 nên đổi lập chỉ mục có thể làm id đổi (giao diện tự về mức 1).
- **Chuẩn hoá 2NF/3NF** vẫn là heuristic ở mức `info`: cần khoá ngoại và tiền tố cột trùng thuộc tính bảng đích, nên không bắt được trường hợp thiếu khoá ngoại hay đặt tên khác; không thay cho phân tích phụ thuộc hàm với dữ liệu thật.
- **Dự án trên 1000 luồng** chỉ đo trên dự án tổng hợp (chưa có dự án thật lớn như vậy); danh sách vẫn giới hạn 1000 luồng quan trọng nhất theo thiết kế.
- **Mermaid:** kiểm một lần với 12.4.1, không có kiểm tự động bằng bộ phân tích thật trong CI.
