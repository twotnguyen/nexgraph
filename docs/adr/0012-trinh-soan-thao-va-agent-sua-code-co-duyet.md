---
status: accepted
date: 2026-11-15
amended_by: 0016, 0022, 0029
---
# NexGraph là trình soạn thảo; agent tích hợp sửa code có duyệt từng thao tác

> **Cập nhật 2026-12-12:** Trợ lý AI tích hợp nay là **Nex** (sidecar OpenCode 2.4.1, [ADR 0029](0029-runtime-chi-con-nex.md)) với **3 chế độ** (**Hỏi / Kế hoạch / Sửa**), **29 công cụ MCP** (30 với `--global`), công tắc chạy lệnh `shell` riêng mặc định tắt và checkpoint hoàn tác không cần Git. Chi tiết vận hành tại [docs/ai-workbench.md](../ai-workbench.md).

NexGraph không chỉ để xem đồ thị: người dùng mở, sửa, lưu tệp ngay trong app (F13, Monaco) và gọi trợ lý tích hợp để hỏi về luồng hoặc cùng sửa code (F14). Ở mốc thiết kế ban đầu, trợ lý có hai chế độ: **Hỏi** (mặc định, chỉ đọc) và **Sửa** (thêm `edit`, `write`, `bash`; mỗi lần gọi phải được người dùng duyệt, `edit`/`write` có xem trước diff). Quyết định này **thay phần "chỉ đọc tuyệt đối" ban đầu**; quy tắc "không vẽ mũi tên theo lời AI, chỉ nối bằng cạnh thật" giữ nguyên. Giữ nền Electron + React + engine Python; không fork trình soạn thảo khác.

## Phương án đã cân nhắc
- Fork Wu (Rust/GPUI, GPL-3.0) và viết NexGraph vào trong: có editor native nhưng phải viết lại mọi màn đồ thị, ước lượng 10–15 tuần so với thời gian còn lại, cả dự án thành GPL-3.0, nhóm chưa viết Rust. Giữ làm hướng phát triển sau đồ án; engine và công cụ MCP dùng lại được.
- Dùng Wu nguyên bản, NexGraph chạy bên cạnh qua MCP: gần như không tốn công nhưng là hai app rời, không đạt mục tiêu.
- Giữ AI chỉ đọc: không đáp ứng yêu cầu "trợ lý cùng sửa code dự án".

## Hệ quả
- Cổng duyệt là hàng rào bắt buộc trước thao tác ghi và chạy lệnh. Không trả lời được (cửa sổ đóng, mất kênh, quá hạn) thì **từ chối**; không có lựa chọn "luôn cho phép" cho lệnh shell; đường dẫn ngoài gốc dự án, `.env` và `.git/hooks/*` bị chặn luôn. Ở chế độ Hỏi và Kế hoạch, tool ghi không được bật và cổng duyệt vẫn chặn (hai lớp).
- Mọi thao tác ghi tệp của editor đi qua Electron main (kiểm đường dẫn sau `realpath`, ghi tạm-rồi-đổi-tên); mọi thao tác sửa của Nex đi qua vòng kiểm chứng TOCTOU, xác nhận duyệt tại main, hậu xử lý CRLF/BOM và lưu checkpoint hoàn tác.
- Sau khi người dùng hoặc trợ lý sửa tệp, vùng ảnh hưởng hiện qua đường đi sẵn có (bộ theo dõi tệp → `/refresh` → bảng Thay đổi). NexGraph không tự commit; hoàn tác được ngay bằng checkpoint hoặc bằng Git của người dùng.
- Điểm khác biệt số 4 của sản phẩm đổi thành "trợ lý AI sửa code dựa trên đồ thị, có duyệt từng diff, checkpoint hoàn tác và vùng ảnh hưởng".
- Chi tiết hiện hành: xem [docs/srs/SRS.md](../srs/SRS.md) và [docs/ai-workbench.md](../ai-workbench.md).
