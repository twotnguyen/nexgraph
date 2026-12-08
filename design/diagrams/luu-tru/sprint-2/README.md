# Lưu trữ sơ đồ lịch sử — Sprint 2 (27/10/2026)

> **Lưu ý:** Toàn bộ các sơ đồ trong thư mục này là **tư liệu lịch sử của Sprint 2 (tuần 2, 27/10/2026)**, được giữ lại để đối chiếu tiến trình thiết kế ban đầu và báo cáo tuần 2. Chúng **không phản ánh kiến trúc, CSDL hoặc hệ đánh số ca sử dụng hiện hành** của NexGraph.

Các khác biệt chính so với bản hiện hành:

- `usecase.html` dùng danh sách 11 ca sử dụng ban đầu (`UC01–UC11`), trước khi bổ sung F10–F16 thành hệ thống nhất **`UC01–UC18`**.
- `erd-ca-nhan.html`, `uml-lop-thuc-the.html` và `uml-tt-uc07.html` mô tả thiết kế ban đầu lưu hội thoại và kết nối AI trong 6 bảng của `app.db`; ứng dụng hiện tại dùng runtime **Nex (OpenCode 2.4.1)**, lịch sử JSONL riêng kèm `opencode.db` và `safeStorage` (xem [mô hình dữ liệu hiện hành](../../../../docs/srs/data-model.md)).
- Các sơ đồ hoạt động/tuần tự `uml-hd-uc*` và `uml-tt-uc*` phản ánh luồng trước khi bổ sung chế độ Sửa có duyệt, pipeline kết hợp và máy chủ MCP 28 công cụ.

**Sơ đồ hiện hành** nằm ở thư mục cha [`design/diagrams/`](../../README.md):

- [`kien-truc.html`](../../kien-truc.html) — Kiến trúc tổng thể hiện hành
- [`uml-usecase.html`](../../uml-usecase.html) — Sơ đồ ca sử dụng tổng thể (thống nhất `UC01–UC18`)
- [`uml-lop-thiet-ke.html`](../../uml-lop-thiet-ke.html) — Sơ đồ lớp thiết kế theo ranh giới module
- [`uml-hd-lap-chi-muc.html`](../../uml-hd-lap-chi-muc.html) — Sơ đồ hoạt động lập chỉ mục (pipeline kết hợp)
- [`uml-tt-sua-co-duyet.html`](../../uml-tt-sua-co-duyet.html) — Sơ đồ tuần tự chế độ Sửa có duyệt (Nex)
- [`erd-do-thi.html`](../../erd-do-thi.html) — Sơ đồ ERD CSDL đồ thị `graph.db` lược đồ v8
