---
status: accepted
date: 2026-11-26
updated: 2026-12-10
amends: 0002 (phần canvas), 0011 (bản đồ toàn cảnh)
---
# Giao diện đồ thị theo Graphify: dùng chính các trang HTML Graphify sinh ra, nhúng trong NexGraph

> **Cập nhật 2026-12-10:** Thẻ **Sơ đồ** (`GraphPagesView`) đã triển khai hoàn chỉnh qua giao thức nội bộ `nxpage://` với **0 CDN ngoài** (đóng gói duy nhất một bản `mermaid-11.min.js` cùng `vis-network`/`d3` tại `/_libs/`, PR #172 & #180). Trên thực tế, thay vì bỏ React Flow + ELK và Sigma như dự kiến ở mục Hệ quả bên dưới, NexGraph giữ chạy **song song cả ba lớp hiển thị** theo mục đích: `ArchitectureCanvas`/`GraphCanvas` (React Flow + ELK), `SigmaView` (WebGL toàn cảnh có nút camera & ngưỡng nhãn, GUI-02) và `GraphPagesView` (3 trang HTML tĩnh `graph.html`, `GRAPH_TREE.html`, `*-callflow.html` dựng từ SQLite theo [ADR 0030](0030-pipeline-ket-hop.md)).

Ngày 26/11/2026, nhóm quyết định nhúng trực tiếp các trang đồ thị HTML ngoại tuyến vào NexGraph với cầu nối tương tác sang trình soạn thảo, vùng ảnh hưởng và trợ lý AI.

## Quyết định

- Các màn đồ thị ngoại tuyến của NexGraph hiển thị các tệp HTML sinh trong `.nexgraph/`:
  - **Đồ thị**: `graph.html`; **Cây**: `GRAPH_TREE.html`; **Luồng gọi**: `<project>-callflow.html`; **Báo cáo**: `GRAPH_REPORT.md`; **Wiki**: `wiki/`.
- Nhúng trong khung cô lập (partition riêng, sandbox, không Node, CSP chặt, chặn điều hướng và mạng ngoài).
- **Chạy hoàn toàn offline:** main chặn yêu cầu mạng ngoài và phục vụ thư viện đóng gói sẵn (`vis-network` 9.1.6, `d3` 7.9.2, `mermaid` 11.17.2) qua giao thức `nxpage://` tại `/_libs/`.
- **Cầu nối NexGraph:** script cầu nối nghe sự kiện chọn nút của trang HTML, gửi `postMessage` (`id`, `source_file`, `source_location`) lên NexGraph để mở mã đúng dòng, xem vùng ảnh hưởng hoặc hỏi Nex; đồng bộ chủ đề sáng/tối qua `applyTheme()`.

## Kết quả spike A3 (26/11)

- Ứng dụng Electron chạy thật với 0 request mạng ngoài (`vis-network` 9.1.6 khớp SRI, `d3` 7.9.2, `mermaid` 11.17.2 trả từ gói nội bộ).
- Cầu nối bọc `window.showInfo` của trang để bắt thao tác chọn nút ổn định trên `vis-network` 9.1.6.
- Đồ thị > 5.000 nút được gộp theo cộng đồng để tránh treo trình duyệt; bản không gộp 23k nút tốn 16,3 s / 1,12 GB nên không dùng.
- Số đo trên `graph.html` 1,37 MB: mở 794 ms, renderer 231 MB; chỉ giữ tab đang xem để tiết kiệm RAM.

## Hệ quả

- Ghi công đầy đủ `vis-network` (Apache-2.0/MIT), `d3` (ISC) và `mermaid` (MIT) trong `THIRD_PARTY_LICENSES.md`.
- Phần giao diện NexGraph và các thành phần tương tác được Việt hoá và đồng bộ theo chủ đề ứng dụng.
- Trang HTML được dựng lại bất đồng bộ sau mỗi lần cập nhật đồ thị (`PageRebuilder`, debounce `1,5 s`, xem [ADR 0030](./0030-pipeline-ket-hop.md)).
