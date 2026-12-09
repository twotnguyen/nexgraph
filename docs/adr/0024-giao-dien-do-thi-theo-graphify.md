---
status: accepted (chờ spike A dựng mẫu)
date: 2026-11-26
amends: 0002 (phần canvas), 0011 (bản đồ toàn cảnh)
---
# Giao diện đồ thị theo Graphify: dùng chính các trang HTML Graphify sinh ra, nhúng trong NexGraph

Tình yêu cầu ngày 26/11/2026: giao diện và cấu trúc đồ thị của NexGraph giống Graphify; các trang HTML Graphify xuất ra đẹp, muốn giao diện như vậy.

Lead đã xem bằng chrome-devtools-mcp (`graph.html` của repo graphify, 23.099 nút): nền tối, đồ thị lực vis-network tô màu theo cộng đồng; cột phải có Light/Dark/System, ô tìm nút, Node info (cộng đồng, số thành viên, bậc, danh sách láng giềng tô màu), danh sách cộng đồng có checkbox và số đếm; nhấn một nút thì phóng to, tô cạnh láng giềng. Đồ thị trên 5.000 nút được gộp thành đồ thị cộng đồng (ở đây 1.024 nút / 4.327 cạnh).

## Quyết định

- Các màn đồ thị của NexGraph **hiển thị đúng tệp HTML do mã Graphify gốc sinh ra** trong `.nexgraph/` (không viết lại giao diện giả lập):
  - **Đồ thị**: `graph.html`; **Cây**: `GRAPH_TREE.html`; **Luồng gọi / Kiến trúc**: `<project>-callflow.html`; **Báo cáo**: `GRAPH_REPORT.md`; **Wiki**: `wiki/`.
- Nhúng trong khung cô lập (partition riêng, sandbox, không Node, CSP, chặn điều hướng và mạng).
- **Chạy offline không sửa mã Graphify:** main chặn yêu cầu tới `unpkg.com/vis-network@9.1.6`, `cdn.jsdelivr.net/npm/mermaid@11`, `d3js.org` và trả bản đóng gói sẵn trong app (giải luôn MIN-P1a).
- **Cầu nối NexGraph:** một script nhỏ nạp vào khung nghe sự kiện chọn nút của trang Graphify, gửi `postMessage` (id nút, `source_file`, `source_location`) lên NexGraph để có các hành động thêm: Mở mã đúng dòng, Vùng ảnh hưởng, Hỏi agent. Chủ đề sáng/tối đồng bộ bằng `applyTheme()` có sẵn trong trang.
- Các màn chỉ NexGraph có (khám phá lân cận mức ký hiệu khi đồ thị lớn bị gộp, vùng ảnh hưởng, trình phát luồng) dùng **cùng ngôn ngữ hình ảnh**: vis-network, bảng màu cộng đồng và bố cục cột phải lấy từ `graph.html`.

## Kết quả spike A3 (26/11, `.bot/lead-run-2026-11-23/research/spikeA3-giao-dien-graphify.md`)

- App Electron mẫu chạy thật, 0 request mạng ngoài (vis-network 9.1.6 khớp SRI, d3 7.9.2, mermaid 11.17.2 trả từ app); không sửa mã Graphify.
- Cầu nối: vis-network 9.1.6 `selectNodes()` không phát sự kiện `selectNode` → bọc `window.showInfo` của trang (preload + `webFrame.executeJavaScript`), không hook sự kiện vis.
- `graph.html` không có `source_location`; NexGraph tra từ `graph.json`/`graph.db`. Đồ thị > 5.000 nút bị gộp theo cộng đồng → nút gộp không có `source_file`; cần màn đi sâu vào cộng đồng dựng từ `graph.json`.
- Số đo: `graph.html` 1,37 MB mở 794 ms, renderer 231 MB; 3 tab cùng sống 988 MB → chỉ giữ tab đang xem. Bản không gộp 23k nút (25,4 MB HTML) 16,3 s / 1,12 GB → không dùng.
- CSP đặt bằng `<meta>` chèn lúc phục vụ; ảnh `<webview>` phải chụp cửa sổ (`screencapture -l`).
- Rủi ro: Graphify đổi URL CDN/SRI → trang trắng; thêm test khói 3 URL mỗi lần nâng Graphify.

## Hệ quả

- Bỏ dần React Flow + ELK cho thẻ Graph và sigma cho bản đồ toàn cảnh, thay bằng trang Graphify; ghi công vis-network (Apache-2.0/MIT), D3 (ISC), Mermaid (MIT).
- Chữ trong trang Graphify là tiếng Anh; phần NexGraph thêm vào theo i18n của app.
- Trang Graphify phải dựng lại sau mỗi lần cập nhật đồ thị; cần đo thời gian dựng HTML trên dự án lớn.
