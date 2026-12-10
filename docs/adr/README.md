# Các Quyết định Kiến trúc Cốt lõi (ADR)

Thư mục này đồng bộ các ADR cốt lõi (cập nhật 2026-12-10) được dẫn chiếu trong lịch sử commit, mã nguồn và tài liệu đặc tả của **NexGraph**.

| Mã | Ngày | Trạng thái | Quyết định |
|---|---|---|---|
| [ADR 0009](./0009-mvp-da-ngon-ngu-theo-graphify.md) | 2026-11-12 | accepted (amended by 0012, 0018, 0026, 0030) | MVP ưu tiên TS/JS + Python; tập `FULL_SUPPORT` gồm TS/JS/Python/C#/Dart |
| [ADR 0012](./0012-trinh-soan-thao-va-agent-sua-code-co-duyet.md) | 2026-11-15 | accepted (amended by 0016, 0022, 0029) | NexGraph là trình soạn thảo; trợ lý AI sửa code có duyệt từng thao tác |
| [ADR 0015](./0015-giu-electron-lam-ban-phat-hanh.md) | 2026-11-19 | accepted (amended by 0026, 0029) | Giữ Electron + Monaco làm bản phát hành (thử nghiệm Code-OSS đã gỡ hẳn 08/12) |
| [ADR 0018](./0018-dua-toan-bo-graphify-vao-truoc-khi-nop.md) | 2026-11-20 | superseded-in-part by 0026, 0029, 0030 | Đưa toàn bộ năng lực Graphify vào NexGraph (đóng băng 0.9.120; tương đương áp dụng cho chế độ Tương thích Graphify) |
| [ADR 0022](./0022-agent-native-chuyen-sang-opencode.md) | 2026-11-26 | superseded-in-part by 0029 | Trợ lý AI tích hợp chuyển sang sidecar OpenCode (nay là runtime duy nhất **Nex**) |
| [ADR 0023](./0023-graphify-nguyen-ban-ghi-vao-nexgraph.md) | 2026-11-26 | superseded-in-part by 0030 | Pipeline Graphify xuất vào `.nexgraph/` và nạp SQLite (nay giữ cho chế độ Tương thích Graphify và ngôn ngữ ngoài `FULL_SUPPORT`) |
| [ADR 0024](./0024-giao-dien-do-thi-theo-graphify.md) | 2026-11-26 | accepted (updated 2026-12-10) | Giao diện Sơ đồ ngoại tuyến (`nxpage://`) chạy song song với Kiến trúc (React Flow + ELK) và Bản đồ (Sigma.js) |
| [ADR 0025](./0025-nhan-dien-nex-va-giay-phep.md) | 2026-11-26 | accepted (updated 2026-12-10, amended by 0030) | Nhận diện sản phẩm: trợ lý tên **Nex**; không hiển thị tên dự án nguồn trên UI; giữ đủ nghĩa vụ giấy phép |
| [ADR 0026](./0026-dong-bang-graphify-0-9-120-va-module-hoa.md) | 2026-11-26 | accepted (updated 2026-12-10, amended by 0027, 0028, 0030) | Đóng băng Graphify ở `0.9.120`; gọi qua cổng `adapters/graphify/`; tổ chức repo theo module |
| [ADR 0027](./0027-ci-theo-tep-doi-va-dong-goi-sau-merge.md) | 2026-11-27 | accepted (updated 2026-12-10) | CI của PR chạy chọn lọc theo tệp đổi (`changes.mjs`); đóng gói và E2E chạy trên `main` |
| [ADR 0028](./0028-quy-trinh-co-dinh-den-het-bao-ve.md) | 2026-11-28 | accepted (updated 2026-12-10) | Quy trình phát triển, đóng băng tính năng có cổng nghiệm thu và luồng Git/CI đến hết bảo vệ |
| [ADR 0029](./0029-runtime-chi-con-nex.md) | 2026-12-08 | accepted (updated 2026-12-10) | Runtime trợ lý AI chỉ còn **Nex** (OpenCode 2.4.1), gỡ hẳn Pi và Antigravity CLI |
| [ADR 0030](./0030-pipeline-ket-hop.md) | 2026-12-08 | accepted (updated 2026-12-10) | Pipeline kết hợp: đường lập chỉ mục của nhóm làm mặc định cho `FULL_SUPPORT`; Graphify làm thư viện lõi và chế độ tương thích |
