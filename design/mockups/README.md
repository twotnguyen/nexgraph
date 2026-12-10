# Mockup giao diện NexGraph

> **Tài liệu lưu trữ thiết kế Sprint 1:** Các mockup HTML tĩnh trong thư mục này được dựng ở tuần 1 để chốt bố cục và design token ban đầu; giao diện chạy thực tế nằm trong `apps/desktop/src/renderer/`.

Mockup HTML tĩnh, bấm thử được, không framework. Mở `index.html` bằng trình duyệt (cần mạng để tải font Be Vietnam Pro và JetBrains Mono từ Google Fonts; không có mạng thì dùng font hệ thống).

| Tệp | Màn hình |
|---|---|
| `projects.html` | Dự án |
| `indexing.html` | Đang lập chỉ mục |
| `workspace.html` | Không gian làm việc |
| `flows.html` | Thẻ Luồng (Flows) |
| `map.html` | Thẻ Bản đồ (WebGL Map) |
| `settings.html` | Cài đặt |

`workspace.html` nhận trạng thái qua hash URL:

| Tham số | Giá trị | Mặc định |
|---|---|---|
| `view` | `arch` · `graph` · `flutter` · `code` | `arch` |
| `side` | `explorer` · `search` · `changes` · `tour` | `explorer` |
| `chat` | `0` ẩn khung chat | hiện |
| `insp` | `0` ẩn inspector ở thẻ Graph | hiện |

Dữ liệu giả: app Flutter `bookstore_app` (128 tệp Dart, 412 nút, 1.036 cạnh). Design token nằm ở `shared.css`. Quy tắc thiết kế: spec §5.9.

## Quyết định

Bố cục, hành vi và token đã chốt với người dùng (P1) trong tuần 1 và đã đưa vào báo cáo tuần 1:

- Bố cục kiểu VS Code: activity bar (Explorer, Search, Changes, Tour), vùng giữa có thẻ Kiến trúc / Graph / Flutter / tệp mã, chat AI ở cột phải, thu gọn bằng `Ctrl/Cmd+L`, inspector nổi khi chọn nút.
- Mũi tên kiến trúc chỉ vẽ khi có cạnh thật; chip trích dẫn dạng `path:start–end`, trích dẫn không hợp lệ bị gạch và gắn nhãn "chưa xác minh".
- Màu chỉ mang ý nghĩa (token định nghĩa trong `shared.css` và đã đồng bộ vào `apps/desktop/src/renderer/src/styles.css`).

**Trạng thái:** Mockup tuần 1 đã hoàn thành vai trò chốt thiết kế nền tảng cho phiên bản ứng dụng desktop hiện hành.
