"""Phiên bản bộ phân tích cơ sở dữ liệu (`indexing/db/`).

QUY ƯỚC: mọi thay đổi làm đổi kết quả phân tích CSDL (parser SQL/Prisma/ORM, luật nối mã↔bảng trong `code_links.py`,
cách gộp nguồn) phải TĂNG hằng này. Giá trị được ghi vào `du_an.phien_ban_phan_tich_db` ở cuối `build_database_schema`;
thẻ Cơ sở dữ liệu so với giá trị hiện tại để báo người dùng "dữ liệu được phân tích bằng phiên bản cũ, hãy lập chỉ mục lại".

Lịch sử:
- 1: lần đầu ghi phiên bản (v11): enum, mô tả cột, nguồn mặc định, bỏ dòng chú thích ở bộ nối chéo tầng.
- 2: M5a bổ sung bộ trích xuất JPA/Room cho Java & Kotlin (`orm_jvm.py`) và liên kết DB↔Code `.kt`/`.kts`.
- 3: M5b bổ sung bộ trích xuất GORM cho Go (`orm_go.py`) và liên kết DB↔Code `.go` + GORM.
- 4: M5c bổ sung bộ trích xuất Eloquent & migration Laravel (`orm_php.py`) và liên kết DB↔Code `.php` + Eloquent.
- 5: M5d bổ sung bộ trích xuất SwiftData/CoreData/Fluent (`orm_swift.py`) và liên kết DB↔Code `.swift` + `.xcdatamodeld`.
- 6: M5e bổ sung bộ trích xuất ActiveRecord/`db/schema.rb` (`orm_ruby.py`) và liên kết DB↔Code `.rb` + ActiveRecord.
- 7: M5f bổ sung bộ trích xuất Diesel & SQLx (`orm_rust.py`) và liên kết DB↔Code `.rs` + Diesel/SQLx.
"""
from __future__ import annotations

DB_ANALYZER_REVISION = 7
