---
status: accepted
date: 2026-11-12
supersedes: 0006
amended_by: 0012, 0018, 0026, 0030
---
# MVP là các ngôn ngữ Graphify hỗ trợ mạnh (TS/JS + Python); Dart lùi về ưu tiên 3

> **Cập nhật 2026-12-10:** Tập ngôn ngữ hỗ trợ đầy đủ (`FULL_SUPPORT`) hiện gồm 5 ngôn ngữ (`TypeScript`, `JavaScript`, `Python`, `C#`, `Dart`, chạy mặc định trên đường lập chỉ mục của nhóm theo [ADR 0030](0030-pipeline-ket-hop.md)); các ngôn ngữ khác (~40 ngôn ngữ, gồm Go/Java/Rust…) được hỗ trợ qua chế độ tương thích Graphify ([ADR 0018](0018-dua-toan-bo-graphify-vao-truoc-khi-nop.md)). Đường dẫn `generic.py` sau [ADR 0026](0026-dong-bang-graphify-0-9-120-va-module-hoa.md) là `engine/src/nexgraph_engine/indexing/index/generic.py`. Trợ lý AI nay có 3 chế độ Hỏi/Kế hoạch/Sửa có duyệt ([ADR 0012](0012-trinh-soan-thao-va-agent-sua-code-co-duyet.md), [ADR 0029](0029-runtime-chi-con-nex.md)).

Thay phần “Flutter là MVP” của ADR 0006. Phần còn hiệu lực của ADR 0006: extractor Dart bằng Tree-sitter (`tree-sitter-dart==0.1.0`) đã viết xong và vẫn giữ.

## Bối cảnh

- Mục tiêu của nhóm: NexGraph là **ứng dụng desktop dựng trên Graphify**, bổ sung tính năng từ các giải pháp mã nguồn mở tương tự, có hỗ trợ Dart.
- Graphify mạnh nhất ở C#, TS/JS, Python, Go (đếm test upstream theo tên tệp ngày 2026-11-12: C# ~364, TS+JS ~370, Python ~200, **Dart 14**). Dart là chỗ Graphify yếu nhất, nên MVP Dart buộc nhóm tự viết gần hết phần phân tích.
- Phần việc lớn nhất còn lại của MVP Dart là Flutter sâu (cây widget, route, pubspec, receiver nhiều đoạn, ước 15–25 giờ) — đúng lúc sắp tới mốc alpha tuần 7.
- Nhóm có dự án thật cho từng ngôn ngữ ưu tiên: backend TypeScript NestJS (`ecommerce-backend-nestjs`), bot Python (`Bot_Albion_TNC`) và ứng dụng C#/ASP.NET (103 `.cs` + 97 `.cshtml`).
- Tên đề tài đã đăng ký không giới hạn ở Flutter → không phải đăng ký lại.

## Quyết định

| Ưu tiên | Ngôn ngữ | Mức |
|---|---|---|
| **1 (MVP, demo)** | **TypeScript/JavaScript + Python** | Bắt buộc trước demo: đồ thị, lời gọi xuyên tệp, kiến trúc, vùng ảnh hưởng, test liên quan |
| 2 | C# | Sau MVP; `.cshtml` chỉ ở mức Graphify đọc được, chưa kiểm |
| 3 | Dart | Giữ đúng mức đã làm (lớp, hàm, lời gọi, import, `TESTED_BY`). Flutter sâu (FL) thành hướng phát triển |
| Mở rộng sau | HTML/CSS, Go, Java, … | Sau đó đã bổ sung qua chế độ tương thích Graphify ([ADR 0018](0018-dua-toan-bo-graphify-vao-truoc-khi-nop.md)) |

Điều kiện tiên quyết: **sửa adapter `generic.py`** (nay tại `engine/src/nexgraph_engine/indexing/index/generic.py`) để không mất lời gọi xuyên tệp. Không sửa thì vùng ảnh hưởng của TS/Python gần như vô dụng.

## Hệ quả

- Đặc tả SRS, kịch bản demo, bảng ngôn ngữ, mục đánh giá và kiểm thử ưu tiên đo trên dự án TS/JS và Python; Flutter sâu hạ xuống hướng phát triển.
- Điểm khác biệt khi bảo vệ chuyển từ “Tree-sitter thay regex cho Dart” sang: **ứng dụng cho con người** (desktop, đồ thị đa cạnh trong SQLite, mũi tên có bằng chứng `file:dòng`, vùng ảnh hưởng theo Git, trợ lý AI có trích dẫn kiểm chứng) trên các ngôn ngữ phổ biến; Dart là phần nhóm tự viết thêm.
- Rủi ro mới: chất lượng phân tích trên dự án thật phải có bộ test hồi quy riêng của NexGraph cho từng ngôn ngữ ưu tiên 1.
