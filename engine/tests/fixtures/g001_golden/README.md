# Fixture G001

Tập chuẩn nhỏ cho G001: `demo.py` có A→B→C (hai lần gọi ở hai dòng khác nhau)→D;
`other.py` có hàm `C` trùng tên và một lời gọi qua tham số hàm (đích động).

- Hai lời gọi `C()` trong `B()` nằm ở dòng 9 và 10 (khác cột); bộ trích xuất vendor gộp còn một cạnh, flow chỉ còn một bước.
- `call_through_param(C)` gọi tham số `C`, không được resolve thành hàm `other.C` theo trùng tên.
