# Mô hình dữ liệu NexGraph

NexGraph sử dụng ba cơ sở dữ liệu SQLite riêng biệt theo phạm vi (**Graph v14**, **App v9**, **Global v2**) kết hợp với kho vector ngữ nghĩa riêng (`semantic` v2) và các kho dữ liệu trên đĩa của ứng dụng desktop và sidecar trợ lý AI **Nex** (OpenCode 2.6.7). Xem [kiến trúc](architecture.md) để theo dõi luồng dữ liệu giữa giao diện, tiến trình chính, engine Python và MCP, cùng hai sơ đồ ERD tại [`erd-do-thi.html`](../design/diagrams/erd-do-thi.html) và [`erd-app-global.html`](../design/diagrams/erd-app-global.html).

## 1. CSDL đồ thị theo từng dự án (Graph v14)

`graph.db` mặc định đặt tại `<project>/.nexgraph/graph.db` (kèm `.nexgraph/.gitignore` chứa `*` để tự tách khỏi Git của dự án). Nếu thư mục dự án không ghi được, danh bạ tự chuyển sang `<engine-data>/projects/<projectId>/graph.db`.

- **Phiên bản và nâng cấp:** `PRAGMA user_version = 14`, có chuỗi migration nguyên tử `1→2→…→14` trong giao dịch `BEGIN IMMEDIATE`. Yêu cầu SQLite ≥ 3.43 (hỗ trợ FTS5 `contentless_delete=1`).
- **Bảo mật khi mở CSDL (chống CSDL độc hại từ kho lạ):** Mọi kết nối SQLite đều chạy `PRAGMA trusted_schema = OFF` ngay khi mở để vô hiệu view/trigger độc, bật `PRAGMA foreign_keys = ON`, từ chối mọi đường dẫn có `.nexgraph/`, `graph.db` hoặc tệp phụ `-wal`/`-shm`/`-journal` là symlink (`validate_db_path`, `ensure_safe_nexgraph_path`), đồng thời kiểm định chặt `ma_du_an` (đúng định dạng UUID) và `ma_bam` (đúng 64 ký tự hex) khi đọc CSDL từ kho mã nguồn lạ.
- **Công bố nguyên tử:** Lượt lập chỉ mục đầy đủ dựng trên tệp SQLite tạm cùng thư mục; chỉ khi hoàn tất mới công bố bằng SQLite backup kèm khoá tệp liên tiến trình và `PRAGMA wal_checkpoint(TRUNCATE)`. Các truy vấn HTTP/MCP đang mở vẫn đọc snapshot hợp lệ trước đó.
- **Quy ước đơn vị thời gian:** Các cột dấu thời gian Unix trong `graph.db` (`tao_luc`, `bat_dau_luc`, `ket_thuc_luc`, `mtime`) lưu theo **giây (`s`)**; các cột thời gian trong `app.db` (`mo_lan_cuoi`, `cap_nhat_luc`, `tao_luc`) và `global.db` (`them_luc`) lưu theo **mili-giây (`ms`)**.

[Schema Graph v14](../engine/src/nexgraph_engine/core/schema/graph.sql) · [Mở DB & bảo mật H-04](../engine/src/nexgraph_engine/core/schema/db.py) · [Công bố SQLite](../engine/src/nexgraph_engine/storage/store/publication.py) · [Chọn nơi lưu](../engine/src/nexgraph_engine/storage/store/projects.py)

```mermaid
erDiagram
    DU_AN ||..o{ LAN_LAP_CHI_MUC : "có lượt lập chỉ mục"
    LAN_LAP_CHI_MUC ||..o{ TEP : "ghi tệp"
    TEP ||..o{ LOI_PHAN_TICH : "gặp lỗi"
    TEP |o..o{ NUT : "chứa ký hiệu"
    KHOI_KIEN_TRUC |o..o{ KHOI_KIEN_TRUC : "khối cha"
    KHOI_KIEN_TRUC |o..o{ NUT : "gán nút vào cụm"
    NUT ||..o{ CANH : "đầu nguồn"
    NUT ||..o{ CANH : "đầu đích"
    NUT ||--o{ SIEU_CANH_THANH_VIEN : "thành viên siêu cạnh"
    SIEU_CANH ||--o{ SIEU_CANH_THANH_VIEN : "gồm thành viên"
    TEP |o..o{ SIEU_CANH : "tệp khai báo"
    NUT ||..o{ THAM_CHIEU_CHUA_PHAN_GIAI : "phát sinh tham chiếu"
    NUT ||--o{ KIEU_BIEN : "khai báo kiểu"
    NUT ||..o| LUONG : "điểm vào"
    LUONG ||--o{ BUOC_LUONG : "danh sách bước"
    NUT ||..o{ BUOC_LUONG : "nút được thăm"
    NUT |o..o{ BUOC_LUONG : "nút gọi"
    TEP |o..o{ DB_BANG : "định nghĩa bảng"
    NUT |o..o{ DB_BANG : "nút bảng"
    DB_BANG ||--o{ DB_COT : "gồm cột"
    DB_BANG ||--o{ DB_CHI_MUC : "gồm chỉ mục"
    DB_COT ||--o{ DB_KHOA_NGOAI : "cột nguồn FK"
    DB_COT ||--o{ DB_KHOA_NGOAI : "cột đích FK"
    TEP |o..o{ DB_KHOA_NGOAI : "tệp khai báo FK"

    DU_AN {
        text ma_du_an PK
        text ten
        integer co_git
        integer phien_ban_schema
        integer tao_luc
    }
    LAN_LAP_CHI_MUC {
        integer ma_lan PK
        text ma_du_an FK
        text loai
        text trang_thai
        integer bat_dau_luc
        integer ket_thuc_luc
        integer so_tep_xu_ly
        integer so_tep_tong
        text commit_sha
        text thong_bao_loi
        text thu_muc_con
        text mau_bo_qua
        integer gom_tai_lieu
        integer gom_media
        integer gom_cau_hinh
        integer gom_anh
    }
    TEP {
        integer ma_tep PK
        text duong_dan_tuong_doi UK
        text ngon_ngu
        integer kich_thuoc
        integer mtime
        text ma_bam
        integer la_kiem_thu
        integer la_tep_sinh_tu_dong
        integer ma_lan FK
    }
    LOI_PHAN_TICH {
        integer ma_loi PK
        integer ma_tep FK
        text loai
        text chi_tiet
    }
    KHOI_KIEN_TRUC {
        integer ma_khoi PK
        text ten
        integer ma_khoi_cha FK
        real do_gan_ket
        text mo_ta
        text nguon_mo_ta
    }
    NUT {
        integer ma_nut PK
        text id_nut UK
        text loai_nut
        text nhan
        text ten_day_du
        integer dong_bat_dau
        integer dong_ket_thuc
        integer la_kiem_thu
        text nguon_goc
        text chu_ky
        text tai_lieu
        integer ma_tep FK
        integer ma_khoi FK
        text id_graphify
    }
    CANH {
        integer ma_canh PK
        integer ma_nut_nguon FK
        integer ma_nut_dich FK
        text loai_canh
        text loai_con
        text muc_tin_cay
        real diem_tin_cay
        text nguon_goc
        integer dong_bang_chung
        integer cot_bang_chung
        integer thu_tu_goi
        text nhan_dieu_khien
        text giai_thich
    }
    THAM_CHIEU_CHUA_PHAN_GIAI {
        integer ma_tc PK
        integer ma_nut_nguon FK
        text ten_tham_chieu
        text loai_tham_chieu
        integer dong
        integer cot
        text trang_thai
    }
    KIEU_BIEN {
        integer ma_nut PK,FK
        text ten PK
        text kieu
    }
    MOC_TEP {
        text duong_dan_tuong_doi PK
        text ma_bam
    }
    LUONG {
        integer ma_luong PK
        integer ma_nut_vao FK,UK
        text ten
        text loai_vao
        text mo_ta_vao
        integer so_buoc
        integer so_tep
        integer do_sau
        real diem
        integer bi_cat
    }
    BUOC_LUONG {
        integer ma_luong PK,FK
        integer thu_tu PK
        integer ma_nut FK
        integer do_sau
        integer ma_nut_goi FK
        integer dong_bang_chung
    }
    NHAN_CUM {
        text cum_id PK
        text ten
        text chu_ky_thanh_vien
        text nguon
        integer tao_luc
    }
    KY_UC {
        integer id PK
        text loai
        text noi_dung
        text node_ids_json
        text ket_qua
        integer tao_luc
        text nguon
        text valid_from_commit
        integer invalid_at
        integer expired_at
        integer superseded_by FK
        text trang_thai
    }
    SIEU_CANH {
        integer ma_sieu_canh PK
        text id_sieu_canh UK
        text nhan
        text loai_quan_he
        text muc_tin_cay
        real diem_tin_cay
        text nguon_goc
        text giai_thich
        integer ma_tep FK
    }
    SIEU_CANH_THANH_VIEN {
        integer ma_sieu_canh PK,FK
        integer ma_nut PK,FK
        integer thu_tu
    }
    ANH_CHUP_KIEN_TRUC {
        integer ma_anh_chup PK
        text commit_sha
        integer tao_luc
        text kien_truc_json
    }
    BO_NHO_DEM_NGU_NGHIA {
        text khoa PK
        text ket_qua_json
        integer tao_luc
    }
    DB_BANG {
        integer ma_bang PK
        integer ma_nut FK
        text schema_ten
        text ten_bang
        text ten_day_du UK
        text loai
        text nguon
        text mo_ta
        integer ma_tep FK
        integer dong_bat_dau
        integer dong_ket_thuc
        text xung_dot_json
    }
    DB_COT {
        integer ma_cot PK
        integer ma_bang FK
        text ten_cot
        text kieu_du_lieu
        integer is_pk
        integer is_fk
        integer is_unique
        integer is_nullable
        text mac_dinh
        integer thu_tu
    }
    DB_KHOA_NGOAI {
        integer ma_fk PK
        integer ma_cot_nguon FK
        integer ma_cot_dich FK
        text ten_rang_buoc
        text on_delete
        text on_update
        integer ma_tep FK
        integer dong
    }
    DB_CHI_MUC {
        integer ma_chi_muc PK
        integer ma_bang FK
        text ten_chi_muc
        integer is_unique
        text cot_json
    }
```

### 11 góc nhìn CSDL trong ứng dụng

Thẻ **Cơ sở dữ liệu** đọc trực tiếp các bảng `db_*` của Graph v11 qua API/IPC và chia thành 11 chế độ: `physical` (ERD vật lý), `conceptual` (ERD khái niệm), `uml`, `dependency` (thứ tự phụ thuộc), `cascade` (xoá dây chuyền), `crud` (ma trận CRUD), `flows` (luồng truy cập + Sequence), `dfd` (DFD mức 0/1/2), `relational` (lược đồ quan hệ), `dictionary` (từ điển dữ liệu) và `stats` (thống kê). Mọi chế độ áp `SourcePolicy` ở engine trước khi trả dữ liệu; Mermaid/CSV/HTML/SVG/SQL/Markdown/DOCX đều xuất qua cùng nguồn đã lọc. Chú thích người dùng tự nhập (mô tả bảng/cột, nhãn quan hệ, tên DFD) không nằm trong `graph.db` mà ở `app.db` (`chu_thich_db`), nên lập chỉ mục lại không xoá chúng. DFD đánh số tiến trình `1.0, 2.0…` (mức 2: `1.1…`) theo thứ tự engine trả và kho `D1, D2…` theo tên bảng; `dfd_label` (khoá là id tiến trình hoặc id tác nhân) đổi tên hiển thị, `dfd_actor` (khoá là id tiến trình mức 1) gán tiến trình đó cho một tác nhân riêng. Bản xuất Mermaid DFD cho người dùng áp cùng số hiệu và chú thích (`analysis/export/db_dfd_display.py`); lời gọi dành cho mô hình thì không. PNG không qua engine: main chụp ở 2× (`export:png`), ERD sau khi thu vừa khung, DFD và sơ đồ tuần tự từ một lớp phủ tạm chứa trọn SVG (cạnh dài nhất tối đa 12000 px). Lần xuất đầu tiên của một dự án hỏi thư mục lưu và nhớ ở `prefs` (`exportDir:<project_id>`).

### Tóm tắt 23 bảng, 1 bảng ảo FTS5 và 2 view của Graph v11

- **Lõi cấu trúc (v1–v2):** `du_an` (trigger RB23 bảo đảm tối đa 1 hàng), `lan_lap_chi_muc` (chỉ mục duy nhất một lượt đang chạy RB19; mở rộng dần qua v2–v8 gồm `thu_muc_con`, `mau_bo_qua`, `gom_tai_lieu`, `gom_media`, `gom_cau_hinh`, `gom_anh`), `tep` (đường dẫn tương đối `/`, SHA-256 64 ký tự hex), `loi_phan_tich`, `khoi_kien_truc` (trigger đệ quy `WITH RECURSIVE` chống chu trình RB20), `nut` (22 loại `NodeKind`, có `id_graphify`), `canh` (16 loại `EdgeType` gồm `HTTP_CALLS`/`HANDLES`: `CONTAINS`, `DEFINES`, `CALLS`, `IMPORTS`, `INHERITS`, `IMPLEMENTS`, `REFERENCES`, `USES_TYPE`, `TESTED_BY`, `DOCUMENTS`, `DEPENDS_ON`, `SEMANTIC_RELATED`, `COMPOSES`, `NAVIGATES_TO`, `HTTP_CALLS`, `HANDLES`; ràng buộc bằng chứng dòng RB12 & RB22, duy nhất theo `(nguồn, đích, loại, dòng, cột)` với `ifnull(..., -1)`), `tham_chieu_chua_phan_giai`, `kieu_bien`, `moc_tep` (mốc SHA-256 cho dự án không có Git).
- **Truy vấn & luồng (v1, v5):** Bảng ảo `nut_fts` (FTS5 `content=''`, `contentless_delete=1`, đồng bộ xoá bằng trigger `trg_nut_fts_xoa`), `luong` và `buoc_luong` (lưu chuỗi bước BFS từ điểm vào kèm điểm criticality 0..1; các cột tổng hợp `so_buoc`, `so_tep`, `do_sau` được tính và ghi trọn gói mỗi lần dựng luồng). Hai khung nhìn dẫn xuất `v_khoi_cap` và `v_canh_bang_chung` nằm trong DDL thiết kế để chuẩn hoá thuộc tính suy ra; lớp truy vấn runtime dùng câu lệnh `JOIN` trực tiếp trên các bảng gốc.
- **Ngữ nghĩa, bộ nhớ và hình ảnh (v6–v8):**
  - **v6** ([`migrate_5_to_6.sql`](../engine/src/nexgraph_engine/core/schema/migrate_5_to_6.sql)): nới rộng `CHECK (loai_nut)` thêm 5 loại (`type`, `variable`, `table`, `resource`, `config_key`) và thêm cột `lan_lap_chi_muc.gom_cau_hinh`.
  - **v7** ([`migrate_6_to_7.sql`](../engine/src/nexgraph_engine/core/schema/migrate_6_to_7.sql)): thêm `nhan_cum` (tên cụm do người dùng hoặc AI đặt, khoá theo chữ ký SHA-256 của tập thành viên), `ky_uc` (bộ nhớ neo vào nút và đánh giá câu trả lời; `loai` ∈ `danh_gia|lesson|decision|incident|owner`, `nguon` ∈ `nguoi_dung|tro_ly|mcp`), và `bo_nho_dem_ngu_nghia` (cache phản hồi phân tích ngữ nghĩa theo khoá SHA-256). Lưu ý thiết kế: `ky_uc.node_ids_json` cố ý lưu mảng ID nút dạng JSON thay vì khoá ngoại cứng `ON DELETE CASCADE` sang `nut` để ký ức/bài học không bị xoá mất khi nút bị đổi tên hoặc xoá ở lần lập chỉ mục sau; khi truy vấn, lớp `memory` kiểm tra tồn tại và trả trường `missing_node_ids` (và `source_filter` tra đường dẫn tệp từ bảng `nut`/`tep`, tương thích cả định dạng ID đường nhóm lẫn đường Graphify).
  - **v8** ([`migrate_7_to_8.sql`](../engine/src/nexgraph_engine/core/schema/migrate_7_to_8.sql)): thêm cột `lan_lap_chi_muc.gom_anh` tách tuỳ chọn lập chỉ mục ảnh cục bộ khỏi audio/video (`gom_media`).
  - **v9** ([`migrate_8_to_9.sql`](../engine/src/nexgraph_engine/core/schema/migrate_8_to_9.sql)): thêm 4 bảng chuẩn hoá cho phân tích lược đồ CSDL (`db_bang`, `db_cot`, `db_khoa_ngoai`, `db_chi_muc`) cùng các chỉ mục phụ trợ; lưu bảng/view/collection từ đa nguồn (`sql`, `prisma`, `orm`, `sqlite`, `postgres`), cột + ràng buộc PK/FK/UQ/NN, khoá ngoại `ON DELETE`/`ON UPDATE` mức cột, chỉ mục, và ghi nhận xung đột đa nguồn (`xung_dot_json`). Các bảng này liên kết sang nút `NodeKind.TABLE` (`ma_nut`, `ON DELETE SET NULL`) và `tep` (`ma_tep`, `ON DELETE CASCADE`) để dựng vết `DB ↔ Code`.
  - **v10** ([`migrate_9_to_10.sql`](../engine/src/nexgraph_engine/core/schema/migrate_9_to_10.sql)): đánh chỉ mục `nut.id_graphify`, dựng lại `canh` với `HTTP_CALLS`/`HANDLES`, `thu_tu_goi`, `nhan_dieu_khien` và `giai_thich`, thêm siêu cạnh chuẩn hoá 3NF (`sieu_canh`, `sieu_canh_thanh_vien` + trigger RB39 dọn siêu cạnh mồ côi), bảng `anh_chup_kien_truc` cho ảnh chụp cấu trúc theo lượt lập chỉ mục, và mở rộng `ky_uc` hai trục thời gian.
  - **v11** (hàm `_add_v11_schema` trong [`db.py`](../engine/src/nexgraph_engine/core/schema/db.py), luỹ đẳng): thêm bảng `db_enum` (tên enum và giá trị), ba cột cho `db_cot` (`mo_ta` từ `///` hoặc `COMMENT ON COLUMN`, `ten_enum`, `nguon_mac_dinh` ∈ `db|app`) và `du_an.phien_ban_phan_tich_db`. Cột này ghi [`DB_ANALYZER_REVISION`](../engine/src/nexgraph_engine/indexing/db/revision.py) (hiện tại `= 7`) của lần dựng lược đồ gần nhất; `NULL` hoặc nhỏ hơn hằng hiện tại nghĩa là lược đồ dựng bằng bộ phân tích cũ và giao diện mời lập chỉ mục lại. Từ M5, bộ trích xuất lược đồ CSDL (`indexing/db/orm_extractors.py`) mở rộng thêm 6 bộ phân giải ORM/migration: `orm_jvm` (JPA/Hibernate, Room → `nguon='orm'`), `orm_go` (GORM → `nguon='orm'`), `orm_php` (Eloquent `nguon='orm'`, Laravel migration `Schema::create`/`Schema::table` `nguon='sql'`), `orm_swift` (SwiftData, CoreData `NSManagedObject`/`.xcdatamodeld`, Vapor Fluent → `nguon='orm'`), `orm_ruby` (ActiveRecord `nguon='orm'`, `db/schema.rb`/migration `nguon='sql'`) và `orm_rust` (Diesel, SQLx → `nguon='orm'`). **Quy ước:** thay đổi nào làm kết quả trích xuất lược đồ hoặc cạnh mã↔bảng khác đi trên cùng mã nguồn thì phải tăng `DB_ANALYZER_REVISION`.
  - **v12** ([`migrate_11_to_12.sql`](../engine/src/nexgraph_engine/core/schema/migrate_11_to_12.sql)): thêm cột `resolution_inputs_digest` (SHA-256 64 ký tự hex) trên `lan_lap_chi_muc` để theo dõi cấu hình phân giải (không làm bẩn `moc_tep`).
  - **v13** ([`migrate_12_to_13.sql`](../engine/src/nexgraph_engine/core/schema/migrate_12_to_13.sql)): thêm hai bảng vết chạy runtime tách theo `run_id` (`vet_chay_lan`, `vet_chay_quan_sat` hỗ trợ `nexgraph_json`, `coverage_py`, `istanbul`, `v8`, `cpu_profile`, `pprof`, `har`, `otlp`), bổ sung cột `sieu_canh_thanh_vien.vai_tro` và `ky_uc.valid_at` cho truy vấn bộ nhớ hai trục thời gian (`as_of × known_at`).
  - **v14** ([`migrate_13_to_14.sql`](../engine/src/nexgraph_engine/core/schema/migrate_13_to_14.sql)): bổ sung định dạng `'playwright_trace'` cho `vet_chay_lan.dinh_dang` và thêm bảng `vet_chay_http_quan_sat` (`uq_vchttp_entry`, `idx_vchttp_lan`, `idx_vchttp_route`) đối chiếu HTTP runtime thực tế (HAR / Playwright Trace, kiểm `path_pattern` bắt đầu `/`, không chứa `?`/`#`, lọc toàn bộ bí mật/cookie/query trong bộ nhớ trước khi lưu).

[GraphStore](../engine/src/nexgraph_engine/storage/store/graph_store.py) · [Tạo ID](../engine/src/nexgraph_engine/core/ids.py) · [Tìm kiếm FTS5](../engine/src/nexgraph_engine/storage/store/search.py) · [Phân giải tham chiếu](../engine/src/nexgraph_engine/indexing/index/resolver.py) · [Kiến trúc](../engine/src/nexgraph_engine/analysis/arch/builder.py) · [Luồng](../engine/src/nexgraph_engine/analysis/flows/build.py) · [Mốc tệp](../engine/src/nexgraph_engine/analysis/changes/baseline.py) · [Kiểm thử lược đồ](../engine/tests/core/test_schema.py)

## 2. CSDL đồ thị chung nhiều dự án (Global v2)

`<engine-data>/global.db` lưu danh sách thành viên và **cạnh liên repo** cho tính năng **Graph chung** (chỉ tham chiếu theo `(ma_du_an, id_nut)`, không nhân bản nút từ từng `graph.db`). Mỗi lần một thành viên lập chỉ mục xong, engine tính lại toàn bộ `canh_lien_repo`; gỡ thành viên sẽ xoá dây chuyền (`ON DELETE CASCADE`) các cạnh liên quan.

```mermaid
erDiagram
    DU_AN_CHUNG ||--o{ CANH_LIEN_REPO : "dự án nguồn"
    DU_AN_CHUNG ||--o{ CANH_LIEN_REPO : "dự án đích"

    DU_AN_CHUNG {
        text ma_du_an PK
        integer them_luc
    }
    CANH_LIEN_REPO {
        integer ma_canh PK
        text du_an_nguon FK
        text id_nut_nguon
        text du_an_dich FK
        text id_nut_dich
        text loai_canh
        text loai_con
        text muc_tin_cay
        real diem_tin_cay
        text tep_bang_chung
        integer dong_bang_chung
    }
```

`loai_canh` thuộc `CALLS | REFERENCES | HTTP_CALLS`, `loai_con` thuộc `member_call | import_symbol | same_type_as | http_route`, `muc_tin_cay` thuộc `INFERRED | AMBIGUOUS`. [Schema Global v2](../engine/src/nexgraph_engine/core/schema/global.sql) · [GlobalStore](../engine/src/nexgraph_engine/analysis/global_graph/store.py) · [Route Global](../engine/src/nexgraph_engine/interfaces/api/routes_global.py)

## 3. CSDL ứng dụng (App v9 — 12 bảng đang hoạt động)

`<engine-data>/app.db` sử dụng lược đồ **App v9** (`PRAGMA user_version = 9`), đồng bộ từng byte giữa bản thiết kế [`design/database/app.sql`](../design/database/app.sql) và bản chạy thực tế [`engine/src/nexgraph_engine/core/schema/app.sql`](../engine/src/nexgraph_engine/core/schema/app.sql), với các hàm di trú luỹ đẳng tới v9 trong [`db.py`](../engine/src/nexgraph_engine/core/schema/db.py) và lớp đọc/ghi [`AppPrefsStore`](../engine/src/nexgraph_engine/storage/store/app_prefs_store.py).

### Danh sách 12 bảng của `app.sql` (v9)

| Bảng trong `app.sql` (v8) | Trạng thái lúc chạy | Vai trò và ràng buộc chính |
| --- | --- | --- |
| **`du_an_da_mo`** | **Đang dùng** | Danh bạ dự án đã mở: UUID `ma_du_an` (`length = 36`), đường dẫn tuyệt đối (`RB24`), tên (`1..255`), nơi lưu (`trong_du_an` \| `thu_muc_app`), `mo_lan_cuoi` (ms), cờ gỡ mềm `da_go` (`0\|1`). |
| **`ai_theo_du_an`** | **Đang dùng** | Bật/tắt **phân tích ngữ nghĩa** theo từng dự án (`bat` ∈ `0\|1`, `kieu_ket_noi` ∈ `direct\|app` hoặc `NULL`, `ten_model` ≤ 200). Khoá ngoại `ON DELETE CASCADE` tới `du_an_da_mo`; khoá API không lưu tại đây. |
| **`chu_thich_db`** | **Đang dùng** (`v4 → v5`) | Chú thích người dùng tự nhập ở thẻ Cơ sở dữ liệu, khoá `(ma_du_an, loai, khoa)` với `loai` ∈ `column_desc\|table_desc\|relation_label\|dfd_label\|dfd_actor`. Không có khoá ngoại sang `du_an_da_mo` để chú thích sống qua việc gỡ rồi mở lại dự án. |
| **`tuy_chon_the`** | **Đang dùng** (`v5 → v6`) | Thứ tự, trạng thái ghim và ẩn thẻ workspace theo từng dự án hoặc cấu hình mặc định: `ma_du_an` (`ma_du_an = '__default__' OR length(ma_du_an) = 36`), `cau_hinh_json` (`json_valid(cau_hinh_json) AND json_type(cau_hinh_json) = 'array'`), `cap_nhat_luc >= 0`. |
| **`bao_cao_ghim`** | **Đang dùng** (`v5 → v6`) | Các lát cắt góc nhìn được ghim cho gói xuất tổng hợp HTML/DOCX/PDF (`PinnedReportBundle`): `ma_du_an` (`length = 36`), `view_id` (`length(trim(view_id)) BETWEEN 1 AND 64`), `tieu_de` (`1..255`), `loai` ∈ `summary\|table\|diagram\|metrics\|evidence`, `du_lieu_json` (`json_valid`), `tao_luc >= 0`, kèm chỉ mục `idx_bao_cao_ghim_du_an (ma_du_an, tao_luc DESC)`. |
| **`tien_do_hoc`** | **Đang dùng** (`v5 → v6`) | Tiến độ học dự án và điểm quiz theo chặng `(ma_du_an, chang_id)` (`length(trim(chang_id)) BETWEEN 1 AND 128`): `trang_thai` ∈ `chua_hoc\|dang_hoc\|da_hieu`, `diem_quiz` (`NULL` hoặc `BETWEEN 0 AND 100`), `cap_nhat_luc >= 0`. |
| **`lo_trinh_hoc`** | **Đang dùng** (`v6 → v7`) | Lộ trình học bền vững theo `(project_id, id)`, giữ `payload_json`, `revision`, `user_edited_at` không mất khi rebuild `graph.db`. |
| **`so_dieu_tra`** | **Đang dùng** (`v6 → v7`) | Sổ điều tra bền vững (`status` ∈ `open\|inconclusive\|verified\|closed`), lưu `payload_json` và `version` độc lập với `graph.db`. |
| **`ghi_chu_neo`** | **Đang dùng** (`v7 → v8`) | Ghi chú neo theo dòng mã (`rel_path`, `line`, `content_digest` SHA-256, `shared` mặc định `0`, `rebind_status` ∈ `bound\|ambiguous\|unbound`, `author` ∈ `user\|nex_pinned`). |
| **`luat_kien_truc`** | **Đang dùng** (`v8 → v9`) | Bộ luật kiến trúc tuỳ biến theo dự án (`rule_set_hash` 64 hex, `version >= 1`, `payload_json` JSON object). Không đặt khoá ngoại sang `du_an_da_mo`. |
| **`moc_vi_pham_kien_truc`** | **Đang dùng** (`v8 → v9`) | Baseline vi phạm luật kiến trúc theo `(project_id, rule_set_hash, scope_digest)` gồm `scope_json` và `violations_json`. Không đặt khoá ngoại sang `du_an_da_mo`. |
| **`hunk_da_doc`** | **Đang dùng** (`v8 → v9`) | Trạng thái hunk đã đọc trong PR diff tour, khoá chính `(project_id, repo_key, base_sha, head_sha, file_path, hunk_digest)`, kiểm `file_path` tương đối POSIX (`NOT LIKE '/%'`, không `\`). Không đặt khoá ngoại sang `du_an_da_mo`. |

> **Lưu ý thiết kế và lịch sử nâng cấp:** Sáu bảng chết từ Sprint 2 (`ket_noi_ai`, `dong_y_gui_du_lieu`, `phien_chat`, `tin_nhan`, `trich_dan`, `doan_ma_da_gui`) đã được gỡ sạch ở migration `v3 → v4`. Các bảng cá nhân hoá và review (`chu_thich_db`, `tuy_chon_the`, `bao_cao_ghim`, `tien_do_hoc`, `lo_trinh_hoc`, `so_dieu_tra`, `ghi_chu_neo`, `luat_kien_truc`, `moc_vi_pham_kien_truc`, `hunk_da_doc`) cố ý không đặt khoá ngoại tới `du_an_da_mo` để không mất dữ liệu khi rebuild `graph.db` hoặc người dùng gỡ rồi mở lại dự án. Hiện [`design/database/kiem_thu.py`](../design/database/kiem_thu.py) bao phủ đầy đủ lược đồ `graph.sql` (v14), `app.sql` (v9) và `global.sql` (v2).

```mermaid
erDiagram
    DU_AN_DA_MO ||--o| AI_THEO_DU_AN : "cấu hình phân tích ngữ nghĩa (ma_du_an, CASCADE)"

    DU_AN_DA_MO {
        text ma_du_an PK
        text duong_dan_tuyet_doi UK
        text ten
        text noi_luu
        integer mo_lan_cuoi
        integer da_go
    }
    AI_THEO_DU_AN {
        text ma_du_an PK,FK
        integer bat
        text kieu_ket_noi
        text ten_model
    }
    CHU_THICH_DB {
        text ma_du_an PK
        text loai PK
        text khoa PK
        text gia_tri
        integer cap_nhat_luc
    }
    TUY_CHON_THE {
        text ma_du_an PK
        text cau_hinh_json
        integer cap_nhat_luc
    }
    BAO_CAO_GHIM {
        integer id PK
        text ma_du_an
        text view_id
        text tieu_de
        text loai
        text du_lieu_json
        integer tao_luc
    }
    TIEN_DO_HOC {
        text ma_du_an PK
        text chang_id PK
        text trang_thai
        integer diem_quiz
        integer cap_nhat_luc
    }
```

[App v9](../engine/src/nexgraph_engine/core/schema/app.sql) · [AppPrefsStore](../engine/src/nexgraph_engine/storage/store/app_prefs_store.py) · [ERD App & Global](../design/diagrams/erd-app-global.html) · [Kiểm thử ràng buộc SQL](../design/database/kiem_thu.py) · [Danh bạ dự án](../engine/src/nexgraph_engine/storage/store/projects.py)

## 4. Các kho dữ liệu trên đĩa (thực tế khi ứng dụng chạy)

Gốc dữ liệu của ứng dụng desktop là `<userData>` (`app.getPath('userData')`, có thể đổi bằng `NEXGRAPH_USER_DATA_DIR` khi kiểm thử). Thư mục dữ liệu engine `<engine-data>` mặc định đặt tại `<userData>/engine-data` (có thể đổi bằng `NEXGRAPH_DATA_DIR`).

| Kho trên đĩa | Phạm vi & định dạng | Dữ liệu lưu và cách dùng hiện tại |
| --- | --- | --- |
| `<project>/.nexgraph/graph.db` | Theo dự án · SQLite v14 (WAL) | **Nguồn sự thật** của đồ thị tri thức (nút, cạnh, siêu cạnh, bằng chứng, cụm, luồng, FTS5, ký ức hai trục thời gian, vết chạy runtime & HTTP quan sát, lược đồ DB). Dự phòng đặt tại `<engine-data>/projects/<projectId>/graph.db` nếu thư mục dự án chỉ đọc. Kèm `.nexgraph/.gitignore` (`*`). |
| `<project>/.nexgraph/graph.json`, `graph.html`, `<project>-callflow.html`, `GRAPH_TREE.html`, `nex-*.html` | Theo dự án · JSON & HTML tĩnh | Các trang Sơ đồ, luồng gọi, Cây và dữ liệu đồ thị phục vụ thẻ **Sơ đồ** (phục vụ nội bộ qua giao thức `nxpage://<projectId>/` kèm thư viện JS đóng gói sẵn `_libs/`, không gọi CDN ngoài). Trên đường lập chỉ mục mặc định, engine dựng nguyên tử đủ 4 tệp từ SQLite qua cầu nối `build_nx` sau lập chỉ mục và dựng lại nền qua `PageRebuilder` (debounce `1,5 s`) sau `refresh`. Các sơ đồ Mermaid `nex-*.html` do `"Nhờ Nex vẽ thêm"` ghim sẽ ghi vào `.nexgraph/` hoặc thư mục dự phòng `<dataDir>/pages/<projectId>/nex-*.html` nếu `.nexgraph/` chỉ đọc hoặc không an toàn. [Xuất trang](../engine/src/nexgraph_engine/analysis/export/run.py) · [Dựng lại nền](../engine/src/nexgraph_engine/pipeline/pages.py) · [Phục vụ trang](../apps/desktop/src/main/features/graph-pages/pages.ts) · [Ghim sơ đồ Nex](../apps/desktop/src/main/features/graph-pages/pin-diagram.ts) |
| `<dataDir>/pages/<projectId>/nex-*.html` | Theo dự án · HTML tĩnh dự phòng | Nơi lưu dự phòng cho sơ đồ Mermaid do Nex tạo (`^nex-[a-z0-9-]+\.html$`) khi `<project>/.nexgraph/` chỉ đọc hoặc bị từ chối vì symlink/containment; vẫn phục vụ qua `nxpage://<projectId>/nex-*.html` với CSP chặt và lọc nội dung trước khi lưu. [Ghim sơ đồ Nex](../apps/desktop/src/main/features/graph-pages/pin-diagram.ts) |
| `<engine-data>/app.db` | Theo máy · SQLite App v9 | Danh bạ dự án (`du_an_da_mo`), phân tích ngữ nghĩa (`ai_theo_du_an`), chú thích thẻ CSDL (`chu_thich_db`), tuỳ chọn thẻ (`tuy_chon_the`), mục ghim báo cáo (`bao_cao_ghim`), tiến độ học (`tien_do_hoc`), lộ trình học (`lo_trinh_hoc`), sổ điều tra (`so_dieu_tra`), ghi chú neo dòng (`ghi_chu_neo`), luật & baseline kiến trúc (`luat_kien_truc`, `moc_vi_pham_kien_truc`) và tiến độ đọc hunk PR (`hunk_da_doc`). |
| `<engine-data>/global.db` | Theo máy · SQLite Global v2 | Danh sách thành viên và cạnh liên repo của **Graph chung** (`du_an_chung`, `canh_lien_repo`). |
| `<userData>/nex/` và `opencode.db` | Theo máy / dự án · Thư mục cô lập (`0700`) + SQLite (`0600`) | Môi trường `HOME`/`XDG_*`/`OPENCODE_CONFIG_DIR` riêng cho sidecar **Nex (OpenCode 2.6.7)**: `opencode.json` (không chứa API key thật, chỉ tham chiếu `{env:…}`), `nexgraph-instructions.md`, plugin `plugins/nexgraph-read-alias.js` và `plugins/nexgraph-shell-env.js`, tệp PID `pids/*.json` để dọn tiến trình mồ côi, và CSDL `$XDG_DATA_HOME/opencode/opencode.db` (quyền tệp `0600` trên POSIX) lưu phiên hội thoại bền vững (truy xuất qua `ocId`) cùng token OAuth do OpenCode tự quản lý. [NexSidecar](../apps/desktop/src/main/features/agent/nex/sidecar.ts) |
| `<engine-data>/agent/sessions/<scopeId>/` | Theo dự án + tài khoản · JSONL & Checkpoint | Lịch sử hội thoại riêng của NexGraph: `index.json` (tiêu đề, phiên đang chọn, model, ánh xạ `ocId` tới `opencode.db`), tệp hội thoại `_<id>.jsonl`, `tasks/*.json`, và thư mục `checkpoints/` lưu bản sao tệp trước/sau của từng tác vụ Sửa để **Hoàn tác** không cần Git. `scopeId` là SHA-256 của `(projectId, realRoot, provider, baseUrl, account)`. [SessionStore](../apps/desktop/src/main/features/agent/session-store.ts) · [CheckpointStore](../apps/desktop/src/main/features/agent/checkpoints.ts) |
| `<userData>/ai-key.json`, `<userData>/index-source-secrets.json`, `<userData>/mcp-keys.json` | Theo máy · Mã hoá qua OS `safeStorage` | `ai-key.json` giữ bản mã API key nhà cung cấp AI; `index-source-secrets.json` giữ bản mã DSN PostgreSQL của nguồn bổ sung (đi kèm cấu hình không nhạy cảm tại `index-sources.json` và `index-options.json`); giải mã chỉ trong tiến trình chính để bơm env cho sidecar/job, không gửi plaintext xuống renderer và không ghi vào `opencode.db`. `mcp-keys.json` giữ khoá MCP HTTP theo dự án. Trên Linux, nếu kho khoá chỉ có `basic_text` không mã hoá thì từ chối lưu bí mật. [SecretStore](../apps/desktop/src/main/platform/settings.ts) · [Tài khoản](../apps/desktop/src/main/features/agent/accounts.ts) · [Nguồn lập chỉ mục](../apps/desktop/src/main/features/indexing/ipc.ts) · [MCP HTTP](../apps/desktop/src/main/features/integrations/mcp-http.ts) |
| `<userData>/prefs.json` | Theo máy · JSON | Cấu hình người dùng: nhà cung cấp tuỳ chỉnh, model đang chọn, cổng MCP HTTP, thư mục xuất nhớ theo dự án, tuỳ chọn giao diện/ngôn ngữ. Trạng thái đồng ý gửi mã (`NexConsentStore`) giữ trong bộ nhớ theo `(projectId, realRoot, provider, baseUrl, accountId, freeTier)` và thu hồi khi đăng xuất. [Prefs](../apps/desktop/src/main/platform/prefs.ts) · [Consent](../apps/desktop/src/main/features/agent/nex/destination.ts) |
| `<engine-data>/sources/<projectId>/`, `<engine-data>/clones/` | Theo dự án / máy · Tệp nguồn ngoài | Nội dung tải về từ URL (trang web, PDF…) kèm `.urls.json`, hiện trong đồ thị dưới tiền tố `sources/` mà không ghi vào thư mục dự án; `clones/` chứa kho Git nhân bản từ URL (tối đa 2 GB). [Sources](../engine/src/nexgraph_engine/indexing/sources/__init__.py) |
| `<engine-data>/transcripts/<projectId>/<sha>.txt` | Theo dự án · Cache văn bản | Bản chép lời audio/video (faster-whisper) đặt theo SHA-256 của tệp gốc; cùng thư mục dữ liệu engine còn có `logs/refresh.log` và `projects/<id>/last_query_stamp` cho `hook-guard`. [Chép lời](../engine/src/nexgraph_engine/indexing/docs/media.py) · [JobManager](../engine/src/nexgraph_engine/pipeline/job_manager.py) |
| `<engine-data>/semantic/<projectId>.db` | Theo dự án · SQLite riêng `user_version=2` (WAL, `trusted_schema=OFF`, `foreign_keys=ON`) | Kho vector tìm kiếm ngữ nghĩa opt-in (H2), **không nằm trong `graph.db`**: `nut_vec(id_nut PK, mo_hinh, chieu, vec BLOB float32 chuẩn hoá, ma_bam, cap_nhat_luc)` kèm metadata provenance/chunk ở v2, `cau_hinh(khoa, gia_tri)` (`bat`, `mo_hinh`, `trong_so`) và `trang_thai_nhung` (tiến độ + `lan_cuoi_nhung/giu/xoa`). Tên tệp theo `project_id`; xoá thư mục này là dọn sạch vector. Vector gắn với `id_nut` ổn định nên refresh tăng dần chỉ nhúng lại nút đổi `ma_bam`; nút bị xoá thì vector bị xoá kèm khi nhúng. [Mô-đun](../engine/src/nexgraph_engine/analysis/semantic_search/index.py) |
| `<engine-data>/models/embeddings/multilingual-e5-small/` | Theo máy · Tệp model ONNX + tokenizer | Model embedding tải theo yêu cầu (MIT) gồm `model.onnx` (INT8 ~118 MB), `tokenizer.json`, `config.json`; kiểm SHA-256 từng tệp khi tải và khi kiểm trạng thái, không đóng gói trong bộ cài. Có thể đổi gốc bằng `NEXGRAPH_EMBEDDING_MODELS_DIR`. [Danh mục & hash](../engine/src/nexgraph_engine/analysis/semantic_search/catalog.py) |
| `<userData>/debug-adapters/` | Theo máy · Adapter gỡ lỗi | `js-debug` và `debugpy` tải về theo SHA-256 cố định khi người dùng kích hoạt gỡ lỗi DAP lần đầu. [Debug adapters](../apps/desktop/src/main/features/debug/adapters.ts) |

## 5. Di động dữ liệu và lưu ý bảo mật

- `graph.db` đặt trong `.nexgraph/` có thể di chuyển cùng thư mục dự án. Khi mở lại ở vị trí mới, danh bạ kiểm tra an toàn đường dẫn (chặn symlink, bật `PRAGMA trusted_schema = OFF`, kiểm tra định dạng UUID) trước khi đọc hoặc cập nhật đường dẫn trong `app.db`.
- Dữ liệu cá nhân (lịch sử hội thoại JSONL, `opencode.db`, kho khoá `safeStorage`, `prefs.json`, nguồn URL và cache bản chép lời) luôn nằm trong thư mục dữ liệu ứng dụng trên máy người dùng, tách hoàn toàn khỏi `.nexgraph/` của dự án. Lưu ý: bản mã `safeStorage` bảo vệ khoá API, còn lịch sử hội thoại JSONL trên đĩa là văn bản cục bộ thuộc hồ sơ người dùng.
- Khi sao lưu thủ công các tệp SQLite, cần đóng ứng dụng/engine trước hoặc dùng cơ chế SQLite backup để không làm lệch tệp WAL. [Kiểm thử lược đồ](../engine/tests/core/test_schema.py)
