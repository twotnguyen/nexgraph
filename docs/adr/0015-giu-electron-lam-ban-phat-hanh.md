---
status: accepted
date: 2026-11-19
amended_by: 0026, 0029
---
# Giữ Electron + Monaco làm bản phát hành; Code-OSS thành nhánh thử nghiệm

> **Cập nhật 2026-12-12:** Thư mục thử nghiệm Code-OSS (từng chuyển vào thư mục thử nghiệm riêng ở ADR 0026) **đã bị gỡ hẳn ngày 08/12/2026 (PR #174)**; harness Pi và Antigravity CLI cũng đã bị gỡ để chỉ giữ **Nex** ([ADR 0029](0029-runtime-chi-con-nex.md)); CI `main` hiện chạy **12 job** (11 job thực thi chính gồm `e2e` macOS + Windows và `audit` báo cáo; tag `v*` chạy **14 job**) và bản phát hành công khai mới nhất là **v0.2.0-alpha.8** (`46910255`).

NexGraph phát hành từ `apps/desktop`: Electron tự dựng, trình soạn thảo Monaco, không gian làm việc ba cột (cây tệp | trình soạn thảo/sơ đồ | trợ lý AI). Chọn vì mốc Alpha đã gần, toàn bộ tính năng mới (trợ lý sửa có duyệt, checkpoint, lịch sử phiên, smoke bộ cài, CI đa nền tảng) đã xong và xanh trên `apps/desktop`, còn nhánh thử nghiệm Code-OSS chưa kiểm Windows, chưa có bộ cài, chưa có CI.

Quyết định này **thay** hướng chuyển sang nền Code-OSS (ADR 0014). Lớp thử nghiệm tích hợp Code-OSS không nằm trong đường phát hành và đã bị gỡ hẳn ngày 08/12/2026 (PR #174). [ADR 0012](0012-trinh-soan-thao-va-agent-sua-code-co-duyet.md) và phần engine sidecar giữ nguyên.

## Hệ quả
- Các nhóm kiểm cho Code-OSS bị bỏ hẳn sau khi gỡ nhánh thử nghiệm.
- Báo cáo và demo dùng giao diện Electron; gọi trình soạn thảo là "trình soạn thảo Monaco tích hợp".
- Tài liệu kiểm tra Windows nằm tại [windows-checklist.md](../windows-checklist.md).

## Cập nhật 2026-11-24
- Bản Alpha phát hành thật là **v0.2.0-alpha.1** (pre-release, tag → `e754e7c`, 24/11), không phải 0.1.0. Các bản 0.1.0 (20/11), 0.1.1 (20/11, ký ad-hoc macOS) và 0.1.2 (21/11) là bản phát hành sớm trên cùng `apps/desktop`; mục **Latest** trên GitHub là v0.1.2 cho tới khi phát hành v0.2.0.
- Checklist Windows trên máy thật tiếp tục là cổng nghiệm thu bắt buộc trước khi bảo vệ (xem [ADR 0028](0028-quy-trinh-co-dinh-den-het-bao-ve.md)).
