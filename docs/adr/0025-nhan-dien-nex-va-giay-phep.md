---
status: accepted
date: 2026-11-26
updated: 2026-12-10
amends: 0022, 0023, 0024
amended_by: 0030
---
# Nhận diện sản phẩm: agent native tên "Nex"; không hiển thị tên dự án nguồn; giữ đủ nghĩa vụ giấy phép

> **Cập nhật 2026-12-10:**
> 1. **Đồng bộ MCP ([ADR 0030](0030-pipeline-ket-hop.md)):** Trên đường lập chỉ mục mặc định (`FULL_SUPPORT`), các công cụ MCP đọc trực tiếp từ SQLite thay vì `graph.json` để thống nhất một hợp đồng; riêng 3 công cụ PR (`list_prs`, `get_pr_impact`, `triage_prs`) chuyển sang `analysis/prs/` cho cả hai đường (vá H-03).
> 2. **Ghi công giấy phép & học thuật:** Toàn bộ nghĩa vụ bản quyền/ghi công được giữ đầy đủ trong `LICENSE`, `NOTICE`, `THIRD_PARTY_LICENSES.md` và màn *Giấy phép mã nguồn mở* của phần mềm; báo cáo đồ án công khai minh bạch các nền tảng mã nguồn mở chủ chốt (Graphify, OpenCode, Monaco, code-review-graph, CodeRAG) kèm ranh giới phần tự phát triển.

Ngày 26/11/2026, nhóm chốt quy ước nhận diện sản phẩm: trợ lý AI tích hợp có tên hiển thị **Nex**; giao diện sản phẩm không dùng thương hiệu dự án thượng nguồn trong khi vẫn thực thi đầy đủ mọi nghĩa vụ giấy phép.

## Quyết định

1. **Trợ lý AI tích hợp tên Nex.** Mọi chỗ người dùng thấy (thanh chat, cài đặt, thông báo, tên phiên, prompt hệ thống) dùng "Nex". Tên "OpenCode" chỉ xuất hiện khi mô tả nhà cung cấp dịch vụ (*OpenCode Console* / tầng miễn phí trong hộp thoại đồng ý và danh sách nhà cung cấp) hoặc trong mục giấy phép mã nguồn mở.
2. **Nex chỉ nạp một máy chủ MCP: `nexgraph`.**
   - Ở đường lập chỉ mục mặc định ([ADR 0030](0030-pipeline-ket-hop.md)), toàn bộ 28 công cụ (29 với `--global`) phục vụ từ SQLite thống nhất.
   - Ở chế độ **Tương thích Graphify**, 11 công cụ trùng tên (`query_graph`, `get_node`, `get_section`, `get_neighbors`, `get_community`, `god_nodes`, `graph_stats`, `shortest_path`, và định dạng đầu ra tương thích; riêng 3 công cụ PR luôn chạy qua `analysis/prs/`) giữ đầu vào và văn bản tương đương bản gốc 0.9.120.
   - Phần mở rộng riêng của NexGraph (`get_evidence`, `get_impact`, `tests_for`, `review_status`, `get_flows`, `get_architecture`…) giữ ở các công cụ riêng.
3. **Không hiển thị tên thương hiệu nguồn trong giao diện người dùng và trang xuất ra:** tên thư mục (`.nexgraph/`), biến môi trường người dùng chỉnh, lệnh, tên công cụ, tiêu đề và chữ trong trang HTML/báo cáo/wiki xuất ra. Đổi nhãn thực hiện ở **lớp đầu ra** để giữ nguyên cấu trúc thư mục vendor.
4. **Nghĩa vụ giấy phép giữ nguyên (không thương lượng):**
   - Apache-2.0 §4: kèm bản giấy phép (`LICENSE`), giữ nội dung `NOTICE` ("Graphify — Copyright 2026 Safi Shamsi and the Graphify contributors"), giữ dòng bản quyền trong mã vendor, ghi chú đầy đủ các tệp đã sửa/kế thừa. MIT (OpenCode, Monaco, `LICENSE-MIT` của Graphify…): giữ dòng bản quyền và bản văn giấy phép.
   - Hiển thị tập trung tại màn *Giấy phép mã nguồn mở* của ứng dụng, `NOTICE`, `LICENSES/` và `THIRD_PARTY_LICENSES.md`.
   - Apache-2.0 §6 không cấp quyền dùng nhãn hiệu Graphify cho sản phẩm phái sinh, nên việc tách tên thương hiệu hiển thị là phù hợp.
5. **Không giấu tên tệp cấu hình thật:** đổi nhãn chỉ áp dụng cho thương hiệu hiển thị; tên tệp cấu hình chuẩn (ví dụ `.graphifyrc`) giữ nguyên văn trong tài liệu và gợi ý kỹ thuật.

## Hệ quả

- [ADR 0022](./0022-agent-native-chuyen-sang-opencode.md): bỏ MCP Graphify khỏi cấu hình trợ lý; tên hiển thị là Nex.
- [ADR 0024](./0024-giao-dien-do-thi-theo-graphify.md): lớp phục vụ `nxpage://` chuẩn hoá tiêu đề/nhãn trước khi hiển thị.
- Kiểm thử tự động quét chuỗi hiển thị của giao diện và trang xuất ra để bảo đảm nhất quán nhận diện sản phẩm.
