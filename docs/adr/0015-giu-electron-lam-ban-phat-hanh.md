---
status: accepted
date: 2026-11-19
---
# Giữ Electron + Monaco làm bản phát hành; Code-OSS thành nhánh thử nghiệm

NexGraph 0.1.0 (Alpha 29/11) phát hành từ `apps/desktop`: Electron tự dựng, editor Monaco, workbench ba cột (cây tệp | editor/sơ đồ | trợ lý). Chọn vì mốc Alpha đã gần, toàn bộ tính năng mới (agent sửa có duyệt, checkpoint, lịch sử phiên, đăng nhập ChatGPT/Google, smoke bộ cài, CI sáu job) đã xong và xanh trên `apps/desktop`, còn bản Code-OSS chưa kiểm Windows, chưa có bộ cài, chưa có CI.

Quyết định này **thay** ADR 0014. `apps/extension` và `apps/shell` (nay `labs/extension`, `labs/shell`, ADR 0026) giữ lại làm lớp thử nghiệm tích hợp Code-OSS, không nằm trong đường phát hành và không bắt buộc nghiệm thu trước 29/11. ADR 0012, 0013 và phần engine sidecar của ADR 0002 giữ nguyên.

## Hệ quả
- Các nhóm kiểm của ADR 0014 (Windows, `.dmg`/`.exe`, CI, smoke đóng gói trên Code-OSS) bị hoãn; mã `apps/extension` vẫn import từ `apps/desktop`, nên đổi `apps/desktop` có thể làm hỏng nó mà CI không báo.
- Báo cáo và demo dùng giao diện Electron; gọi editor là "trình soạn thảo Monaco tích hợp".
- Spec `2026-11-17-nexgraph-code-oss-design.md` chuyển thành tài liệu tham khảo.

## Còn phải làm
- Chạy vodong qua checklist Windows (`nexgraph/docs/windows-checklist.md`) trên máy thật.
- ADR riêng cho chạy lệnh trên máy người dùng và đăng nhập Google qua Antigravity CLI (chưa có).

## Cập nhật 2026-11-24
- Bản Alpha phát hành thật là **v0.2.0-alpha.1** (pre-release, tag → `e754e7c`, 24/11), không phải 0.1.0. Các bản 0.1.0 (20/11), 0.1.1 (20/11, ký ad-hoc macOS) và 0.1.2 (21/11) là bản phát hành sớm trên cùng `apps/desktop`; mục **Latest** trên GitHub vẫn là v0.1.2.
- ADR riêng cho chạy lệnh và đăng nhập Google đã có: `ADR 0016`, `ADR 0017`.
- Checklist Windows trên máy thật vẫn chưa có kết quả ghi lại; bộ cài chưa ký số bị Windows Code Integrity chặn trên máy thử 18/11.
