# Sơ đồ kiến trúc, UML 2.5.1 và ERD hiện hành của NexGraph

Các tệp HTML/SVG độc lập trong thư mục này phản ánh kiến trúc và mã nguồn hiện hành (cập nhật 09/12/2026: **pipeline kết hợp**, trợ lý AI **Nex**, CSDL đồ thị **schema v8 — 15 bảng**, CSDL ứng dụng **app.db v4 — 2 bảng**, đồ thị chung **global.db v1 — 2 bảng**, và hệ ca sử dụng thống nhất **UC01–UC18**). Tất cả dùng chung [`uml.css`](uml.css) với phông cục bộ ngoại tuyến, phong cách đơn sắc in ấn chuẩn UML 2.5.1 / ERD.

| Tệp | Nội dung | Đối chiếu tài liệu |
|---|---|---|
| [`kien-truc.html`](kien-truc.html) | Kiến trúc tổng thể hệ thống (Electron/React, Main bảo mật, sidecar Nex khởi động theo nhu cầu, engine 6 tầng, lưu trữ cục bộ) | [architecture.md](../../docs/srs/architecture.md) |
| [`uml-usecase.html`](uml-usecase.html) | Sơ đồ ca sử dụng tổng thể chuẩn UML 2.5.1 cho toàn bộ **UC01–UC18** (F1–F16), liên kết trực tiếp tác nhân–ca sử dụng | [SRS.md](../../docs/srs/SRS.md), [use-cases/](../../docs/srs/use-cases/UC01.md) |
| [`uml-lop-thiet-ke.html`](uml-lop-thiet-ke.html) | Sơ đồ lớp thiết kế 3 ngăn chuẩn UML 2.5.1 (18 lớp và giao diện thật trong `nexgraph_engine` và `apps/desktop/src/main`) | [module-boundaries.md](../../docs/module-boundaries.md) |
| [`uml-hd-lap-chi-muc.html`](uml-hd-lap-chi-muc.html) | Sơ đồ hoạt động lập chỉ mục theo pipeline kết hợp (nút quyết định chọn đường, nút hợp nhất Merge riêng biệt, nhánh hủy về đúng làn Giao diện) | [architecture.md](../../docs/srs/architecture.md) |
| [`uml-tt-sua-co-duyet.html`](uml-tt-sua-co-duyet.html) | Sơ đồ tuần tự chế độ Sửa có duyệt (thanh kích hoạt UML 2.5.1, chặn tệp nhạy cảm trước thẻ duyệt, kiểm tra SHA-256/mtime chống TOCTOU) | [ai-workbench.md](../../docs/ai-workbench.md), [UC15](../../docs/srs/use-cases/UC15.md) |
| [`erd-do-thi.html`](erd-do-thi.html) | Sơ đồ ERD CSDL đồ thị `.nexgraph/graph.db` (lược đồ v8, đủ 15 bảng quan hệ, đủ 14 khóa ngoại gồm tự tham chiếu `KHOI_KIEN_TRUC`, `LUONG.ma_nut_vao`, `BUOC_LUONG.ma_nut_goi` + FTS5 + view) | [data-model.md](../../docs/srs/data-model.md), [graph.sql](../database/graph.sql) |
| [`erd-app-global.html`](erd-app-global.html) | Sơ đồ ERD CSDL ứng dụng `app.db` (lược đồ v4, 2 bảng đang hoạt động) và đồ thị chung `global.db` (lược đồ v1, 2 bảng) | [data-model.md](../../docs/srs/data-model.md), [app.sql](../database/app.sql) |
