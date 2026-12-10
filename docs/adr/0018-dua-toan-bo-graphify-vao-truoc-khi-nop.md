---
status: superseded-in-part by 0026, 0029, 0030 (2026-12-08): vendor đã nâng & đóng băng 0.9.120, đường LLM A đổi từ pi sang Nex, tiêu chí tương đương từng tệp thu về chế độ Tương thích Graphify
date: 2026-11-20
---
# Đưa toàn bộ tính năng Graphify vào NexGraph trước khi nộp

> **Cập nhật 2026-12-10:** W0–W12 đã hoàn tất từ 21/11. Sau đó 3 mảng chính được cập nhật: (1) vendor nâng và đóng băng ở **0.9.120** (`16127eb`, [ADR 0026](0026-dong-bang-graphify-0-9-120-va-module-hoa.md)); (2) đường LLM A đổi từ `pi` sang **Nex** (`generate/text` & `session/:id/generate`, [ADR 0029](0029-runtime-chi-con-nex.md)); (3) tiêu chí F10 tương đương Graphify thu về chế độ **"Tương thích Graphify"** ([ADR 0030](0030-pipeline-ket-hop.md)). Schema hiện tại là Graph **v8**, App **v4**, Global **v1**.

Rà soát ngày 2026-11-20 đối chiếu tài liệu nghiên cứu Graphify 0.9.112 và tài liệu công khai của Graphify với mã nguồn NexGraph (`9c17931`). Kết quả: NexGraph mới có F10 đợt 1. Phần còn thiếu gồm:

- chỉ lập chỉ mục 7 ngôn ngữ, trong khi Graphify nhận khoảng 40 họ ngôn ngữ;
- chưa có tính năng phân tích ngữ nghĩa bằng LLM;
- chưa có clone/URL, đồ thị chung nhiều repo, bộ nhớ làm việc, PR, nguồn bổ sung;
- MCP thiếu `get_section` và tài nguyên;
- Git hook mới cài `post-commit`;
- tích hợp trợ lý AI mới hỗ trợ 5/21 nền tảng;
- bản vendor cũ hơn upstream 20 phiên bản.

Nhóm quyết định đưa toàn bộ vào trước khi nộp.

## Quyết định

- **Phạm vi:** mọi tính năng người dùng thấy được của Graphify mã nguồn mở (CLI, MCP, skill), cộng bản cục bộ của bốn tính năng cloud: review PR cục bộ, bộ nhớ neo vào nút, công cụ MCP `get_callers`/`tests_for`, chọn test bị ảnh hưởng. Phần cloud còn lại (formal verification, bot tự post review, gói/hạn mức, Insights) nằm ngoài phạm vi.
- **Nâng vendor 0.9.92 → 0.9.112 trước tiên** (sau đó nâng và đóng băng ở 0.9.120 theo [ADR 0026](0026-dong-bang-graphify-0-9-120-va-module-hoa.md)).
- **LLM theo hai đường, người dùng chọn theo dự án:**
  - (A) Electron main gọi model qua tài khoản AI đã kết nối (ban đầu qua pi, từ 08/12/2026 chuyển sang **Nex** theo [ADR 0029](0029-runtime-chi-con-nex.md)). Engine chia khối, đưa prompt, kiểm và ghi kết quả; key không xuống engine.
  - (B) Engine tự gọi API tương thích OpenAI bằng `base_url`/key/model do main truyền trong thân request, chỉ giữ trong bộ nhớ khi job chạy.

  Cả hai đường mặc định tắt và phải qua hộp thoại đồng ý có ước tính token. Không bao giờ để Graphify tự dò `claude-cli`.
- **Mở rộng quy tắc MCP ở một điểm:** công cụ MCP `remember` được ghi, nhưng **chỉ ghi vào CSDL của NexGraph** (bảng bộ nhớ), không ghi tệp của dự án (và bị chặn ở chế độ Hỏi/Kế hoạch theo `SEC-05`). Mọi công cụ MCP khác vẫn chỉ đọc.
- **Bổ sung `hook-guard`:** nhắc trợ lý tra đồ thị trước, luôn fail-open.

## Hệ quả

- Triển khai theo 13 mảng W0–W12; schema đồ thị nâng lên v6 (nay v8), CSDL app lên v3 (nay v4). Công cụ ngoài (`gh`, `git`, `gws`, `yt-dlp`, faster-whisper) không đóng gói trong bộ cài.
- Số nút/cạnh của các corpus kiểm thử thay đổi sau khi nâng vendor; các số đo cũ trong báo cáo phải ghi rõ phiên bản.

## Cập nhật 2026-11-24
- Thực tế W0–W12 đã vào `main` đến 21/11. Phần lớn tính năng mới ban đầu chỉ có kiểm thử tự động, sau đó được kiểm chứng tiếp ở giai đoạn đóng băng tính năng ([ADR 0028](0028-quy-trinh-co-dinh-den-het-bao-ve.md)).
- Vendor sau đó đã nâng lên và đóng băng ở **0.9.120** theo [ADR 0026](0026-dong-bang-graphify-0-9-120-va-module-hoa.md).
