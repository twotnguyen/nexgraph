# Nghiệm thu bộ cài v0.2.0-alpha.3 trên Windows (02/12/2026)

Máy: PC Windows 11 23H2 (10.0.22631), điều khiển qua `ssh win`; app chạy trong phiên tương tác bằng `schtasks /IT` (`C:\ng-test\launch.ps1`, `run-app.cmd`), hồ sơ thử `C:\ng-test\user-data` và `engine-data`, CDP 9333 chuyển về Mac qua SSH. Dự án demo: `C:\ng-test\Dự án demo\ecommerce` (đường dẫn có dấu và khoảng trắng).

| Bước | Kết quả | Ảnh |
|---|---|---|
| Bản cũ đang cài | `0.2.0-alpha.2`, engine `v0.2.0a2` | — |
| Tải bộ cài từ GitHub Release | 350.598.192 byte, sha256 `73E2AE93B1B4…D6C3` khớp Release | — |
| Cài im lặng `setup.exe /S` đè lên alpha.2 | 95 s; app `0.2.0-alpha.3`, engine `v0.2.0a3`, dự án gần đây còn nguyên | 01 |
| Lập chỉ mục lại bằng engine alpha.3 | ~160 s; **2.033 nút, 5.226 quan hệ** (macOS 2.032: tệp `string-util.service.ts` còn sửa dở từ lần thử 29/11) | 02–03 |
| Kiến trúc | Vẫn có `src → __(graphify-external) 45` (lỗi đã biết, sửa ở PR #116) | 04 |
| Luồng | 170 luồng; tìm `signIn` → `.signIn()` ROUTE `Post('sign-in')`, 8 bước · 4 tệp | 05, 11 |
| Bản đồ, Báo cáo, Cây | Mở được | 06, 08, 10 |
| Sơ đồ | Vẽ sau vài giây; chân trang `2032 nodes · 5228 edges · 9 communities`, danh sách communities trống (chưa điều tra) | 09 |
| Graph | **Lỗi** giống macOS: "Không có nút .#repository" (sửa ở PR #122) | 07 |
| Vùng thay đổi so với HEAD | `graph.changes` thấy `string-util.service.ts` (M) và các nút đổi | — |
| Hỏi AI thật qua Nex (`cockpit-tools` · `gpt-6-luna`, cổng 53145 chuyển ngược từ Mac; bản cài cần `NEXGRAPH_ALLOW_HTTP_PROVIDER=1` cho provider HTTP) | Hộp đồng ý gửi dữ liệu → **Hoàn tất 29 s, 6 công cụ, 5/5 trích dẫn đã xác minh**, 12.803 token vào | 12 |
| Bấm chip `auth.service.ts:111–125` | Mở Monaco đúng tệp, con trỏ 111:1, tô vùng trích dẫn | 13 |

Dọn sau khi thử: xoá provider (kèm key) khỏi hồ sơ thử, tắt app; không còn tiến trình nào chạy từ `C:\Program Files\NexGraph`.

Chưa làm được qua SSH: cập nhật tự động alpha.2 → alpha.3 (trình cập nhật tắt khi dùng hồ sơ thử và hỏi bằng hộp thoại hệ thống), đóng app bằng cửa sổ (lệnh từ phiên SSH không chạm cửa sổ của phiên tương tác), chế độ Sửa (lỗi công cụ `patch` đã biết; kiểm lại sau khi #118, #121 vào bản cài).
