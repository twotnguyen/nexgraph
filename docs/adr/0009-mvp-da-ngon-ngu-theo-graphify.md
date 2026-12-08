---
status: accepted
date: 2026-11-12
supersedes: 0006
---
# MVP là các ngôn ngữ Graphify hỗ trợ mạnh (TS/JS + Python); Dart lùi về ưu tiên 3

Thay phần “Flutter là MVP” của ADR 0006. Phần còn hiệu lực của ADR 0006: extractor Dart bằng Tree-sitter (`tree-sitter-dart==0.1.0`) đã viết xong và vẫn giữ.

## Bối cảnh

- Mục tiêu của nhóm: NexGraph là **ứng dụng desktop dựng trên Graphify**, bổ sung tính năng từ các repo tham khảo khác (ADR 0008), có hỗ trợ Dart.
- Graphify mạnh nhất ở C#, TS/JS, Python, Go (đếm test upstream theo tên tệp ngày 2026-11-12: C# ~364, TS+JS ~370, Python ~200, **Dart 14**). Dart là chỗ Graphify yếu nhất, nên MVP Dart buộc nhóm tự viết gần hết phần phân tích.
- Phần việc lớn nhất còn lại của MVP Dart là Flutter sâu (cây widget, route, pubspec, receiver nhiều đoạn port từ gitnexus, ước 15–25 giờ) — đúng lúc sắp tới mốc alpha tuần 7.
- Nhóm có dự án thật cho từng ngôn ngữ: `ecommerce-backend-nestjs` (266 `.ts`), `Bot_Albion_TNC` (217 `.py`), `PowerTech` (103 `.cs` + 97 `.cshtml`).
- Tên đề tài đã đăng ký không nhắc Flutter → không phải đăng ký lại.

## Quyết định

| Ưu tiên | Ngôn ngữ | Mức |
|---|---|---|
| **1 (MVP, demo)** | **TypeScript/JavaScript + Python** | Bắt buộc trước demo: đồ thị, lời gọi xuyên tệp, kiến trúc, vùng ảnh hưởng, test liên quan |
| 2 | C# | Sau MVP; `.cshtml` chỉ ở mức Graphify đọc được, chưa kiểm |
| 3 | Dart | Giữ đúng mức đã làm (lớp, hàm, lời gọi, import, `TESTED_BY`). Flutter sâu (FL) thành hướng phát triển |
| Bỏ khỏi đồ án | HTML/CSS, Go, Java, … | Không có dự án thử hoặc Graphify không hỗ trợ |

Điều kiện tiên quyết: **sửa adapter `nexgraph_engine/index/generic.py`** để không mất lời gọi xuyên tệp (lỗi ghi ở `repo-reference/docs/11-graphify-trong-nexgraph.md` §5). Không sửa thì vùng ảnh hưởng của TS/Python gần như vô dụng.

## Hệ quả

- Spec: điểm nhấn §1, kịch bản demo §1.2, bảng ngôn ngữ §2, FL hạ khỏi “Bắt buộc” §4, §5.4, tab Flutter §5.9 thành tuỳ chọn, chương đánh giá §7 đo trên dự án TS/Python, lịch tuần 6–7, rủi ro §12.
- Kế hoạch con 6: thay “Flutter sâu” bằng “adapter Graphify + kiểm từng ngôn ngữ trên dự án thật”.
- Điểm khác biệt khi bảo vệ chuyển từ “Tree-sitter thay regex cho Dart” sang: **ứng dụng cho con người** (desktop, đồ thị đa cạnh trong SQLite, mũi tên có bằng chứng `file:dòng`, vùng ảnh hưởng theo Git, AI chỉ đọc) trên các ngôn ngữ phổ biến; Dart là phần nhóm tự viết thêm.
- Phải giải thích việc đổi trọng tâm với GVHD ở báo cáo tuần kế tiếp (báo cáo tuần 1–3 ghi “điểm nhấn Flutter”).
- Bảng xếp hạng repo đổi: gitnexus từ hạng A xuống B.
- Rủi ro mới: chất lượng Graphify trên dự án thật của nhóm chưa đo; sự đúng đắn phụ thuộc mã vendor nhóm không viết → phải có test hồi quy riêng của NexGraph cho từng ngôn ngữ ưu tiên 1.
