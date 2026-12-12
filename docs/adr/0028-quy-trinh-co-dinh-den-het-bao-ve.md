---
status: accepted
date: 2026-11-28
updated: 2026-12-10
---
# Quy trình cố định đến hết bảo vệ: đóng băng tính năng có cổng nghiệm thu và luồng Git/CI

Ngày 28/11/2026, nhóm chốt quy trình cố định đến hết bảo vệ đồ án (10/01/2027), chỉ điều chỉnh tại mục **Cập nhật** khi có lý do đo được (§5).

## Quyết định

### 1. Luồng một thay đổi trong `nexgraph/`

Nhánh `<type>/<mảng>-<mô-tả>` → kiểm thử/lint ở máy → tự review diff (thêm review độc lập nếu thay đổi lớn/bảo mật) → rebase `origin/main` → PR (mô tả có bằng chứng review và test) → xanh đủ **6 check bắt buộc** (`lint`, `module-rules`, `engine`×2, `desktop`×2) cộng **`e2e` và `package` nếu được kích hoạt** → squash merge (ruleset `main-guard`, tắt `strict`, 0 duyệt) → kiểm CI `main` trên commit merge xanh đủ **11/11 job thực thi chính** (8 job lõi chặn `release` + `changes` + `e2e`×2 macOS & Windows, tổng **12 job** kể cả `audit` báo cáo; tag `v*` chạy **14 job**).

### 2. Đóng băng tính năng có cổng nghiệm thu

Cổng nghiệm thu gồm ba hạng mục thực hiện trực tiếp trên bộ cài phát hành từ `main`:

1. Cài và chạy kịch bản demo trên **Windows 11 thật** (ghi biên bản tại [docs/release/acceptance/](../release/acceptance/)).
2. Chạy trợ lý AI **Nex** với **nhà cung cấp AI thật** ở cả chế độ Hỏi và Sửa có duyệt.
3. **Diễn tập 3 lượt** [docs/demo-script.md](../demo-script.md) và quay video dự phòng.

Khi cổng chưa qua, chỉ merge: sửa lỗi (ưu tiên lỗi do nghiệm thu tìm ra), kiểm thử, CI, tài liệu và số liệu đánh giá. Tính năng mới, đổi kiến trúc hay tái cấu trúc lớn chỉ làm khi có xác nhận rõ cho từng đợt.

### 3. Test chập chờn

- Chạy lại một job đỏ được phép tối đa **1 lần**, và chỉ khi lỗi không thuộc diff, kèm ghi nhận run id vào PR.
- Test chập chờn lặp lại lần thứ hai phải sửa gốc bằng PR riêng; không nới timeout toàn cục.

### 4. Ba chốt chặn phát hành và an toàn

1. **Gắn tag phát hành (`v*`):** yêu cầu phê duyệt riêng và CI `main` xanh đủ `10/10` job thực thi.
2. **Đóng băng tính năng (§2):** mọi ngoại lệ kiến trúc hoặc tính năng mới phải được duyệt rõ trước khi thực hiện.
3. **Ngoại lệ CI/xung đột:** dừng xử lý tự động ngay khi gặp CI đỏ kéo dài, xung đột phức tạp hoặc thao tác thay đổi ruleset.

### 5. Đổi quy trình

Chỉ đổi quy trình khi có lý do đo được và cập nhật trực tiếp tại mục **Cập nhật** bên dưới.

## Cập nhật

- **07/12/2026:** Tắt `strict_required_status_checks_policy` trên `main-guard` (giữ chặn push thẳng `main`, squash-only và 6 check bắt buộc); thu hẹp `tools/ci/changes.mjs` chỉ kích hoạt `desktop` cho tệp ảnh trong `docs/` và `design/`; gom tài liệu/giấy phép/benchmark/sơ đồ cùng đợt vào một PR `docs/`.
- **09/12/2026 (Ngoại lệ §2 — đợt Gói C):** Mở đợt nâng cấp toàn diện Waves 1–5 + `#182` (gỡ phụ thuộc AGPL `tree-sitter-pascal` + cổng `check-licenses.mjs`, vá bảo mật `SEC-01..10`, sửa lỗi lõi Engine/Desktop/GUI-01..08, nâng `app.db` v4, tái cấu trúc `build_server()` & `AgentPanel`, vẽ lại UML 2.5.1/ERD) — PR #177–#182, CI `main` xanh `11/11` (run `48215373581`).
- **10/12/2026:** Chuẩn hoá quy trình kiểm thử, review diff bắt buộc và tự động hoá luồng nhánh → PR → CI → squash merge kèm 3 chốt chặn trên; tiếp tục duyệt ngoại lệ §2 cho đợt nâng cấp chuẩn bảo vệ (`v0.2.0-alpha.8`: vá lỗi thoát sạch Windows, lọc `context_filter`/`demote_docs` nhánh SQLite, sửa lỗi Python `test_gaps`, đồng bộ tài liệu và 4 sơ đồ UML/ERD).
