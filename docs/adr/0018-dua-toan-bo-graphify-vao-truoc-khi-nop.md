---
status: accepted
date: 2026-11-20
---
# Đưa toàn bộ tính năng Graphify vào NexGraph trước khi nộp

Rà soát ngày 2026-11-20 đối chiếu ghi chú nghiên cứu Graphify 0.9.112 (`~/Documents/CODE/nexgraph/graphify/docs/RESEARCH_NOTES.md`) và bản sao docs.graphify.com (`~/Documents/CODE/nexgraph/docs-graphify-com/`) với code NexGraph (`9c17931`). Kết quả: NexGraph mới có F10 đợt 1 và mục 6a. Phần còn thiếu gồm:

- chỉ index 7 ngôn ngữ, trong khi Graphify nhận khoảng 40 họ ngôn ngữ;
- chưa có tính năng LLM;
- chưa có clone/URL, graph chung nhiều repo, bộ nhớ làm việc, PR, nguồn bổ sung;
- MCP thiếu `get_section` và resource;
- git hook mới cài `post-commit`;
- tích hợp trợ lý AI được 5/21 nền tảng;
- bản vendor cũ hơn upstream 20 phiên bản.

Người dùng quyết định đưa toàn bộ vào ngay. Quyết định này **đảo** phần "F10 đợt 2 lùi sau khi nộp" của ADR 0011, **bổ sung** ADR 0010 và **sửa** ADR 0004 ở một điểm.

## Quyết định

- **Phạm vi:** mọi tính năng người dùng thấy được của Graphify mã nguồn mở (CLI, MCP, skill), cộng bản cục bộ của bốn tính năng cloud: review PR cục bộ, Memory neo vào node, tool MCP `get_callers`/`tests_for`, chọn test bị ảnh hưởng. Phần cloud còn lại (formal verification, bot tự post review, gói/hạn mức, Insights) nằm ngoài phạm vi.
- **Ưu tiên hơn F14:** làm trong 21/11–18/12. F14 (Sửa + cổng duyệt) chỉ còn sửa lỗi và nghiệm thu chen vào khoảng trống.
- **Nâng vendor 0.9.92 → 0.9.112 trước tiên.** Bản vendor chưa có file nào bị sửa nên chép đè được; sau đó đo lại số node/cạnh.
- **LLM theo hai đường, người dùng chọn theo dự án:**
  - (A) Electron main gọi model bằng tài khoản AI đã kết nối qua pi (ChatGPT, Google, API key, Ollama, provider tuỳ chỉnh). Engine chia khối, đưa prompt, kiểm và ghi kết quả; key không xuống engine.
  - (B) Engine tự gọi API tương thích OpenAI bằng `base_url`/key/model do main truyền trong thân request, chỉ giữ trong bộ nhớ khi job chạy.

  Cả hai đường mặc định tắt và phải qua hộp thoại đồng ý có ước tính token. Không bao giờ để Graphify tự dò `claude-cli`.
- **Sửa ADR 0004 ở một điểm:** tool MCP `remember` được ghi, nhưng **chỉ ghi vào CSDL của NexGraph** (bảng bộ nhớ), không ghi tệp của dự án. Mọi tool MCP khác vẫn chỉ đọc.
- **Bỏ `hook-guard` khỏi danh sách "không làm"** của spec F10 §2: làm bản nhắc agent hỏi graph trước, luôn fail-open.

## Hệ quả

- Kế hoạch tổng: `docs/superpowers/plans/2026-11-20-nexgraph-graphify-day-du.md` (W0–W12). Spec F10 §2, §3, §4.3 đã sửa.
- Lịch 4 tuần của editor + agent đổi; nội dung dòng 8 phiếu BM03 (GVHD đánh giá tuần 8) đổi theo, phải báo GVHD.
- Thứ tự cắt khi trễ: nguồn bổ sung nâng cao → cạnh liên repo → triage LLM và xung đột PR → `images`/`deep`/`dedup` → Memory tay → rút 21 nền tảng còn 8. Không cắt: nâng vendor, đủ ngôn ngữ, truy vấn/MCP, LLM cho tài liệu và đặt tên cụm.
- Schema đồ thị lên v6, CSDL app lên v3. Bản cài thêm `pyyaml`. Công cụ ngoài (`gh`, `git`, `gws`, `yt-dlp`, faster-whisper) vẫn không đóng gói.
- Số node/cạnh của các corpus kiểm thử sẽ đổi sau khi nâng vendor; các số đo cũ trong báo cáo phải ghi rõ phiên bản.

## Rủi ro đã biết

- 4 tuần cho 12 workstream là sát. F14 chưa nghiệm thu với nhà cung cấp thật có thể trôi qua hạn nộp.
- Đường A phụ thuộc pi gọi model không kèm tool; điều khoản dùng ChatGPT OAuth/Antigravity cho việc trích xuất hàng loạt chưa được đọc (cùng rủi ro ở ADR 0013, 0017).
- Phân giải lời gọi liên tệp cho các ngôn ngữ mới có thể kém Graphify vì NexGraph trích xuất từng tệp. W2 có spike đo trước khi chọn cách.

## Cập nhật 2026-11-24
- Thực tế W0–W12 đã vào `main` đến 21/11 (báo cáo tuần 6, mục 4.1), sớm hơn lịch 4 tuần 21/11–18/12. Phần lớn tính năng mới mới có kiểm thử tự động, chưa thử với dịch vụ thật (PR GitHub thật, nhà cung cấp mô hình thật, 21 nền tảng trợ lý AI).
- Từ 22/11 dự án đóng băng tính năng (`thiết kế đội bot §5.7`); thời gian tới 20/12 dành cho sửa lỗi, nghiệm thu, nợ kỹ thuật, số liệu chương đánh giá và báo cáo.
- Vendor đang ở 0.9.112; upstream đã lên 0.9.118 (review 24/11: `.bot/lead-run-2026-11-23/research/repo-review/G1-loi-phan-tich.md`). Nâng lên là việc sửa độ đúng/hiệu năng, không phải tính năng mới.
