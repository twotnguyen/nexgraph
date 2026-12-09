---
status: accepted
date: 2026-11-15
---
# NexGraph là trình soạn thảo; agent tích hợp sửa code có duyệt từng thao tác

NexGraph không chỉ để xem đồ thị: người dùng mở, sửa, lưu tệp ngay trong app (F13, Monaco) và gọi agent tích hợp để hỏi về luồng hoặc cùng sửa code (F14). Agent có hai chế độ: **Hỏi** (mặc định, chỉ 9 tool đồ thị + đọc tệp) và **Sửa** (thêm `edit`, `write`, `bash`; mỗi lần gọi phải được người dùng duyệt, `edit`/`write` có xem trước diff). Quyết định này **thay phần "chỉ đọc tuyệt đối" của ADR 0004**; quy tắc "không vẽ mũi tên theo lời AI, chỉ nối bằng cạnh thật" của ADR 0004 giữ nguyên. Giữ nền Electron + React + engine Python (ADR 0002); không fork trình soạn thảo khác.

## Considered Options
- Fork Wu (Rust/GPUI, GPL-3.0) và viết NexGraph vào trong: có editor native nhưng phải viết lại mọi màn đồ thị, ước lượng 10–15 tuần so với 5 tuần còn lại, cả dự án thành GPL-3.0, nhóm chưa viết Rust. Giữ làm hướng phát triển sau đồ án; engine và tool MCP dùng lại được.
- Dùng Wu nguyên bản, NexGraph chạy bên cạnh qua MCP: gần như không tốn công nhưng là hai app rời, không đạt mục tiêu.
- Giữ AI chỉ đọc: không đáp ứng yêu cầu "agent cùng code dự án".

## Consequences
- Cổng duyệt là hàng rào duy nhất trước `bash` (không có sandbox). Không trả lời được (cửa sổ đóng, mất kênh, quá hạn) thì **từ chối**; không có lựa chọn "luôn cho phép"; đường dẫn ngoài gốc dự án bị chặn luôn. Ở chế độ Hỏi, tool ghi không được đăng ký và cổng duyệt vẫn chặn (hai lớp).
- Mọi thao tác ghi tệp (editor và agent) đi qua Electron main, kiểm đường dẫn sau `realpath`, ghi kiểu tạm-rồi-đổi-tên.
- Sau khi người dùng hoặc agent sửa tệp, vùng ảnh hưởng hiện qua đường đi sẵn có (bộ theo dõi tệp → `/refresh` → panel Thay đổi). NexGraph không tự commit; hoàn tác bằng Git của người dùng.
- Điểm khác biệt số 4 của sản phẩm đổi từ "AI chỉ đọc" thành "agent sửa code dựa trên đồ thị, có duyệt và có vùng ảnh hưởng".
- Kịch bản demo bước 4 đổi thành: nhờ agent sửa một hàm → duyệt diff → vùng ảnh hưởng và test liên quan hiện ra.
- Chi tiết: `docs/superpowers/specs/2026-11-15-nexgraph-editor-agent-design.md`.
