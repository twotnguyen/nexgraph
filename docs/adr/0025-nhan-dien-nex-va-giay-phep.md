---
status: accepted
date: 2026-11-26
amends: 0022, 0023, 0024
---
# Nhận diện sản phẩm: agent native tên "Nex"; không hiển thị tên dự án nguồn; giữ đủ nghĩa vụ giấy phép

Tình yêu cầu ngày 26/11/2026: agent native tên **Nex**; NexGraph dùng mã nguồn mở nhưng không nhắc tới Graphify trong sản phẩm.

## Quyết định

1. **Agent native tên Nex.** Mọi chỗ người dùng thấy (thanh chat, cài đặt, thông báo, tên phiên, prompt hệ thống, tên skill) dùng "Nex". Không dùng tên OpenCode trong giao diện; "OpenCode Zen" chỉ xuất hiện như tên một nhà cung cấp dịch vụ trong danh sách đăng nhập, giống ChatGPT hay Copilot.
2. **Nex chỉ nạp một MCP: `nexgraph`, nhưng 11 tool trùng tên phải chạy đúng như bản gốc.** So sánh chạy thật ngày 26/11 (`.bot/lead-run-2026-11-23/research/so-sanh-11-tool-mcp-2026-11-26.md`) cho thấy cùng tên nhưng chỉ `shortest_path` ra cùng kết quả; 10 tool kia khác đầu vào, định dạng, thuật toán (cộng đồng 1.018 vs 35 khối, thứ hạng god nodes) và `query_graph` của NexGraph trả JSON lớn gấp ~25 lần ngân sách. Vì vậy:
   - `query_graph`, `get_node`, `get_section`, `get_neighbors`, `get_community`, `god_nodes`, `graph_stats`, `shortest_path`, `list_prs`, `get_pr_impact`, `triage_prs` trong MCP `nexgraph` **gọi thẳng hàm của mã vendor** (`_query_graph_text`, `_resolve_single_node`, `_neighbor_lines`, `analyze.god_nodes`, `_shortest_path_text`, `prs.*`…) trên đồ thị nạp từ `.nexgraph/graph.json`; giữ đầu vào (nhãn hoặc id), tham số và văn bản đầu ra như bản gốc. Không viết lại thuật toán.
   - Đồ thị networkx nạp lười trong engine, giữ theo lần dựng, nhả sau khi rảnh; dự án rất lớn (~370k nút) tốn khoảng 1,1 GB khi đang dùng.
   - Phần NexGraph thêm (bằng chứng tệp:dòng, độ mới, vùng ảnh hưởng có điểm, test liên quan, xung đột PR…) giữ ở các tool riêng của NexGraph (`get_evidence`, `get_impact`, `tests_for`, `review_status`…), không trộn vào 11 tool trên.
   - Nghiệm thu: test so khớp từng tool với `graphify.serve` trên cùng `graph.json` (đầu ra giống hệt sau khi đổi tên hiển thị).
   - Skill/plugin Graphify cho agent được viết lại thành skill của Nex, gọi tool `nexgraph`. (Thực hiện 27/11/2026 dưới dạng tệp chỉ dẫn hệ thống của Nex, xem ADR 0022 mục "Thực hiện".)
3. **Không hiển thị tên nguồn trong sản phẩm:** giao diện, tên thư mục (`.nexgraph/`), biến môi trường người dùng chỉnh, lệnh, tên tool, tiêu đề và chữ trong các trang HTML/báo cáo/wiki xuất ra, tài liệu hướng dẫn người dùng. Mã vendor giữ nguyên trong gói nội bộ; đổi tên ở **lớp đầu ra** (bộ lọc khi phục vụ trang HTML, hậu xử lý báo cáo/wiki, chuỗi trong skill) để vẫn nâng phiên bản được bằng cách thay thư mục vendor.
4. **Nghĩa vụ giấy phép giữ nguyên (không thương lượng):**
   - Apache-2.0 §4: kèm bản giấy phép, giữ nội dung tệp `NOTICE` ("Graphify — Copyright 2026 Safi Shamsi and the Graphify contributors"), giữ dòng bản quyền trong mã vendor, ghi chú các tệp đã sửa. MIT (OpenCode, `LICENSE-MIT` của Graphify): giữ dòng bản quyền và giấy phép.
   - Đặt ở **một chỗ duy nhất**: màn "Giấy phép mã nguồn mở" (Giới thiệu → Giấy phép) và `THIRD_PARTY_LICENSES.md` trong bộ cài và repo. Đây là ngoại lệ duy nhất trong sản phẩm.
   - Apache-2.0 §6 không cho dùng tên/nhãn hiệu Graphify cho sản phẩm khác, nên việc không đặt tên đó trong giao diện là phù hợp.
5. **Báo cáo đồ án và tài liệu nộp trường vẫn trích dẫn nguồn** (Graphify, OpenCode và các repo tham khảo) ở mục tài liệu tham khảo và phần công nghệ sử dụng, kèm phần nào nhóm tự làm. Bỏ trích dẫn trong báo cáo học thuật là đạo văn. Kiểm 26/11: 6 báo cáo tuần trong `bao-cao/tuan-01..06` **chưa có chữ "Graphify" nào** (textutil + grep, 0 lần), nên báo cáo cuối kỳ phải bổ sung mục nguồn mở đã dùng.

- **Không giấu đường dẫn và tên tệp thật** (bổ sung 26/11): đổi tên chỉ áp cho tên thương hiệu hiển thị. Tên tệp/thư mục mà người dùng phải tạo hoặc mở (ví dụ `.graphifyrc`) giữ nguyên văn trong gợi ý giao diện; test quét tên nguồn có ngoại lệ hẹp đúng token tệp đó.

## Hệ quả

- ADR 0022: bỏ MCP Graphify khỏi cấu hình agent; tên hiển thị là Nex.
- ADR 0024: lớp phục vụ trang HTML thay tiêu đề/nhãn mang tên nguồn trước khi hiển thị; tệp trong `.nexgraph/` được hậu xử lý tương tự.
- Thêm kiểm tra tự động: quét chuỗi hiển thị của app, trang HTML/báo cáo xuất ra và tài liệu người dùng, không được chứa tên nguồn (trừ màn giấy phép và `THIRD_PARTY_LICENSES.md`).
- Lịch sử git, ADR, tài liệu kỹ thuật nội bộ của repo giữ nguyên (không viết lại lịch sử).
