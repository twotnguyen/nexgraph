# Các Quyết định Kiến trúc Cốt lõi (ADR)

Thư mục này đồng bộ các ADR cốt lõi được dẫn chiếu trong lịch sử commit, mã nguồn và tài liệu SRS/Báo cáo của **NexGraph**.

| Mã | Ngày | Trạng thái | Quyết định |
|---|---|---|---|
| [ADR 0009](./0009-mvp-da-ngon-ngu-theo-graphify.md) | 2026-11-12 | accepted | MVP là các ngôn ngữ Graphify hỗ trợ mạnh (TS/JS + Python); Dart lùi về ưu tiên 3 |
| [ADR 0012](./0012-trinh-soan-thao-va-agent-sua-code-co-duyet.md) | 2026-11-15 | accepted | NexGraph là trình soạn thảo; agent tích hợp sửa code có duyệt từng thao tác |
| [ADR 0015](./0015-giu-electron-lam-ban-phat-hanh.md) | 2026-11-19 | accepted | Giữ Electron + Monaco làm bản phát hành; Code-OSS thành nhánh thử nghiệm |
| [ADR 0018](./0018-dua-toan-bo-graphify-vao-truoc-khi-nop.md) | 2026-11-20 | accepted | Đưa toàn bộ tính năng Graphify vào NexGraph trước khi nộp |
| [ADR 0022](./0022-agent-native-chuyen-sang-opencode.md) | 2026-11-26 | superseded-in-part by 0029 (2026-12-08): phần giữ pi dự phòng và giữ ACP Gemini/Antigravity song song bị thay; kiến trúc sidecar OpenCode (Nex) giữ và trở thành runtime duy nhất | Agent native chuyển từ pi sang OpenCode, chạy như sidecar |
| [ADR 0023](./0023-graphify-nguyen-ban-ghi-vao-nexgraph.md) | 2026-11-26 | superseded-in-part by 0030 (phần đường lập chỉ mục mặc định cho ngôn ngữ FULL_SUPPORT; giữ chế độ "Tương thích Graphify" và ngôn ngữ ngoài FULL_SUPPORT) | Graphify chạy nguyên bản là nguồn đồ thị; xuất vào `.nexgraph/`; SQLite là chỉ mục truy vấn; đóng gói theo gói mở rộng |
| [ADR 0024](./0024-giao-dien-do-thi-theo-graphify.md) | 2026-11-26 | accepted (chờ spike A dựng mẫu) | Giao diện đồ thị theo Graphify: dùng chính các trang HTML Graphify sinh ra, nhúng trong NexGraph |
| [ADR 0025](./0025-nhan-dien-nex-va-giay-phep.md) | 2026-11-26 | accepted | Nhận diện sản phẩm: agent native tên "Nex"; không hiển thị tên dự án nguồn; giữ đủ nghĩa vụ giấy phép |
| [ADR 0026](./0026-dong-bang-graphify-0-9-120-va-module-hoa.md) | 2026-11-26 | accepted (Tình duyệt 26/11/2026; nâng thử 0.9.120 xem mục "Kiểm chứng") | Đóng băng Graphify ở 0.9.120 đến hết bảo vệ; mã NexGraph chỉ gọi Graphify qua một cổng; cải cách cấu trúc repo theo module |
| [ADR 0027](./0027-ci-theo-tep-doi-va-dong-goi-sau-merge.md) | 2026-11-27 | accepted | CI của PR chỉ chạy phần bị ảnh hưởng; đóng gói chạy trên main, không chặn PR |
| [ADR 0028](./0028-quy-trinh-co-dinh-den-het-bao-ve.md) | 2026-11-28 | accepted | Quy trình cố định đến hết bảo vệ: Tình + Claude Code, đóng băng tính năng có cổng nghiệm thu |
| [ADR 0029](./0029-runtime-chi-con-nex.md) | 2026-12-08 | accepted | Runtime trợ lý AI chỉ còn Nex (OpenCode 2.4.1), gỡ hẳn Pi và Antigravity CLI |
| [ADR 0030](./0030-pipeline-ket-hop.md) | 2026-12-08 | accepted | Pipeline kết hợp: đường lập chỉ mục của nhóm làm mặc định cho ngôn ngữ hỗ trợ đầy đủ; Graphify làm thư viện lõi và chế độ tương thích |
