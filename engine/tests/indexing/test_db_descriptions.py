"""Mô tả bảng/cột từ mã nguồn (`///`, `COMMENT ON`) và nguồn của giá trị mặc định (CSDL hay ORM)."""
from __future__ import annotations

from nexgraph_engine.analysis.db.service import get_db_schema
from nexgraph_engine.indexing.db.prisma_parser import parse_prisma_texts
from nexgraph_engine.indexing.db.sql_ddl import parse_sql_text


def _columns(extraction):
    return {c.name: c for t in extraction.tables.values() for c in t.columns}


def test_prisma_triple_slash_is_description_and_double_slash_is_not():
    ex = parse_prisma_texts([("schema.prisma", """
/// Đơn hàng của khách
model Order {
  id    String @id
  /// Tổng tiền sau giảm giá
  total Int
  // ghi chú nội bộ cho lập trình viên
  note  String
}
""")])
    table = next(iter(ex.tables.values()))
    assert table.description == "Đơn hàng của khách"
    cols = _columns(ex)
    assert cols["total"].description == "Tổng tiền sau giảm giá"
    assert cols["note"].description is None
    assert cols["id"].description is None


def test_sql_comment_on_column():
    ex = parse_sql_text("""
CREATE TABLE person (id int PRIMARY KEY, email text);
COMMENT ON COLUMN person.email IS 'Email đăng nhập, không phân biệt hoa thường';
""")
    assert _columns(ex)["email"].description == "Email đăng nhập, không phân biệt hoa thường"


def test_prisma_default_origin():
    ex = parse_prisma_texts([("schema.prisma", """
model T {
  id        String   @id @default(cuid())
  seq       Int      @default(autoincrement())
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
  name      String
}
""")])
    cols = _columns(ex)
    assert {n: c.default_origin for n, c in cols.items()} == {
        "id": "app", "seq": "db", "createdAt": "db", "updatedAt": "app", "name": None,
    }


def test_migration_and_prisma_merge_and_descriptions_hide_for_model(tmp_path, index_project):
    root = tmp_path / "app"
    (root / "prisma" / "migrations" / "001_init").mkdir(parents=True)
    (root / "prisma" / "migrations" / "001_init" / "migration.sql").write_text(
        'CREATE TABLE "Order" ("id" TEXT PRIMARY KEY, "total" INTEGER NOT NULL);\n', encoding="utf-8"
    )
    (root / "prisma" / "schema.prisma").write_text(
        'model Order {\n  id    String @id @default(cuid())\n  /// Tổng tiền sau giảm giá\n  total Int\n}\n', encoding="utf-8"
    )
    store, result, _ = index_project(root)
    assert result.state == "hoan_tat"

    def total(schema):
        return next(c for t in schema["tables"] for c in t["columns"] if c["name"] == "total")

    assert total(get_db_schema(store, root))["description"] == "Tổng tiền sau giảm giá"
    # Mô tả gộp từ schema.prisma vào bảng của migration.sql: chặn schema.prisma thì mô tả không được lộ cho mô hình AI.
    filtered = get_db_schema(store, root, keep_file=lambda p: not p.endswith(".prisma"))
    assert filtered["tables"], "bảng từ migration.sql vẫn hiện"
    assert total(filtered)["description"] is None
