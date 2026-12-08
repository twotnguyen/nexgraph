# Sơ đồ kiến trúc, UML và ERD hiện hành của NexGraph

Các tệp HTML/SVG độc lập trong thư mục này phản ánh kiến trúc và mã nguồn hiện hành (cập nhật 08/12/2026: **pipeline kết hợp**, runtime trợ lý AI duy nhất **Nex / OpenCode 2.4.1**, CSDL đồ thị **schema v8** và hệ ca sử dụng thống nhất **UC01–UC18**). Mở trực tiếp từng tệp bằng trình duyệt (dùng chung [`uml.css`](uml.css)).

| Tệp | Nội dung | Đối chiếu tài liệu |
|---|---|---|
| [`kien-truc.html`](kien-truc.html) | Kiến trúc tổng thể hệ thống (Electron + Monaco, Main bảo mật, sidecar Nex, engine 6 tầng, lưu trữ cục bộ) | [architecture.md](../../docs/srs/architecture.md) |
| [`uml-usecase.html`](uml-usecase.html) | Sơ đồ ca sử dụng tổng thể chuẩn UML cho toàn bộ **UC01–UC18** (F1–F16) | [SRS.md](../../docs/srs/SRS.md), [use-cases/](../../docs/srs/use-cases/UC01.md) |
| [`uml-lop-thiet-ke.html`](uml-lop-thiet-ke.html) | Sơ đồ lớp thiết kế (6 tầng Engine Python và các lớp điều phối Main / Nex / ApprovalGate / ProjectFs) | [module-boundaries.md](../../docs/module-boundaries.md) |
| [`uml-hd-lap-chi-muc.html`](uml-hd-lap-chi-muc.html) | Sơ đồ hoạt động lập chỉ mục theo pipeline kết hợp (rẽ nhánh `FULL_SUPPORT` / tương thích Graphify, nhánh hủy rollback) | [architecture.md](../../docs/srs/architecture.md) |
| [`uml-tt-sua-co-duyet.html`](uml-tt-sua-co-duyet.html) | Sơ đồ tuần tự chế độ Sửa có duyệt (tuân thủ ranh giới Electron sandbox, `resolveInside`, `Checkpoint`, LF/CRLF) | [ai-workbench.md](../../docs/ai-workbench.md), [UC15](../../docs/srs/use-cases/UC15.md) |
| [`erd-do-thi.html`](erd-do-thi.html) | Sơ đồ ERD CSDL đồ thị `.nexgraph/graph.db` (schema v8, 15 bảng + FTS5 + view) | [data-model.md](../../docs/srs/data-model.md), [graph.sql](../database/graph.sql) |

Các sơ đồ lịch sử của Sprint 2 (27/10/2026) đã được chuyển vào thư mục lưu trữ [`luu-tru/sprint-2/`](luu-tru/sprint-2/README.md).
