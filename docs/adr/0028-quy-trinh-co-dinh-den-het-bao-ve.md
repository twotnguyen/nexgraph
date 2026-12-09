---
status: accepted
date: 2026-11-28
updated: 2026-12-09
---
# ADR 0028 — Quy trình phát triển cố định, đóng băng tính năng có cổng nghiệm thu và kỷ luật CI

> Bản đồng bộ tóm lược từ kho tài liệu quản trị đồ án để phục vụ truy vết commit/PR.

## Quyết định cốt lõi

1. **Luồng thay đổi chuẩn trên `nexgraph`:** Mọi thay đổi đi qua nhánh cục bộ `<type>/<mảng>-<mô-tả>` tách từ `origin/main` → chạy kiểm thử liên quan ở máy → mở PR kèm bằng chứng review và kiểm thử → 6 check bắt buộc xanh (`lint`, `module-rules`, `engine` và `desktop` × macOS/Windows) → squash merge (quy tắc `main-guard`, không push thẳng `main`).
2. **Cổng nghiệm thu & đóng băng tính năng (§3):** Ba điều kiện cổng trên bộ cài phát hành thật gồm: (i) cài đặt và chạy kịch bản demo trên Windows thật, (ii) chạy trợ lý Nex với nhà cung cấp AI thật ở cả chế độ Hỏi và Sửa, (iii) diễn tập đủ 3 lượt kịch bản trình diễn và quay video dự phòng. Khi cổng chưa đóng, ưu tiên sửa lỗi, kiểm thử, CI, bảo mật, tài liệu và số liệu đánh giá; thay đổi phạm vi/tái cấu trúc sâu chỉ thực hiện khi nhóm thống nhất và ghi rõ lý do vào nhật ký.
3. **Kỷ luật kiểm thử chập chờn (§4):** Chỉ chạy lại job đỏ tối đa 1 lần khi lỗi không thuộc diff; ghi mã `[FLAKY-*]` kèm run id vào backlog và PR; lặp lần hai phải sửa gốc bằng PR riêng, không nới timeout toàn cục.
4. **Cập nhật 07/12/2026:** Tắt `strict` trên `main-guard` để các PR đã xanh merge tuần tự không phải chạy lại CI dây chuyền; thu hẹp `tools/ci/changes.mjs` bỏ qua job `desktop` nặng với tệp tài liệu/sơ đồ không phải ảnh trong `docs/` và `design/`; gom tài liệu cùng đợt vào một PR `docs/`.
5. **Ngoại lệ 09/12/2026:** Mở đợt nâng cấp sửa lỗi toàn diện (pháp lý AGPL/NOTICE, bảo mật, lỗi lõi Engine/Desktop/GUI, tái cấu trúc Gói C, đồng bộ bằng chứng và vẽ lại UML/ERD) theo kế hoạch thẩm định chéo trước mốc phát hành `v0.2.0-alpha.8` và `v0.2.0`.
