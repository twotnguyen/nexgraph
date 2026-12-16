"""Enum của lược đồ: đọc từ Prisma và SQL, gắn vào cột, trả qua `get_db_schema`."""
from __future__ import annotations

from nexgraph_engine.analysis.db.service import get_db_schema
from nexgraph_engine.indexing.db.prisma_parser import parse_prisma_texts
from nexgraph_engine.indexing.db.sql_ddl import parse_sql_text


def _enums(extraction):
    return {e.name: list(e.values) for e in extraction.enums.values()}


def test_prisma_enum_uses_mapped_names_and_values():
    ex = parse_prisma_texts([("schema.prisma", """
enum OrderStatus {
  PENDING @map("pending")
  PAID // đã trả
  @@map("order_status")
}
model Order {
  id     String      @id
  status OrderStatus @default(PENDING)
}
""")])
    assert _enums(ex) == {"order_status": ["pending", "PAID"]}
    status = next(c for t in ex.tables.values() for c in t.columns if c.name == "status")
    assert status.enum_name == "order_status"


def test_sql_create_alter_and_column_type():
    ex = parse_sql_text('''
CREATE TYPE "public"."OrderStatus" AS ENUM ('pending', 'paid');
ALTER TYPE "public"."OrderStatus" ADD VALUE 'refunded';
CREATE TABLE "Order" ("id" TEXT PRIMARY KEY, "status" "public"."OrderStatus" NOT NULL, "note" TEXT);
''')
    assert _enums(ex) == {"OrderStatus": ["pending", "paid", "refunded"]}
    cols = {c.name: c for t in ex.tables.values() for c in t.columns}
    assert (cols["status"].data_type, cols["status"].enum_name) == ("OrderStatus", "OrderStatus")
    assert cols["note"].enum_name is None


def test_sql_drop_type_removes_enum():
    ex = parse_sql_text("CREATE TYPE mood AS ENUM ('ok', 'bad'); DROP TYPE mood;")
    assert _enums(ex) == {}


def test_enum_is_persisted_and_served(tmp_path, index_project):
    root = tmp_path / "app"
    (root / "db").mkdir(parents=True)
    (root / "db" / "001.sql").write_text(
        "CREATE TYPE mood AS ENUM ('ok', 'bad');\nCREATE TABLE person (id int PRIMARY KEY, current_mood mood);\n", encoding="utf-8"
    )
    store, result, _ = index_project(root)
    assert result.state == "hoan_tat"
    schema = get_db_schema(store, root)
    assert [(e["name"], e["values"], e["file"]) for e in schema["enums"]] == [("mood", ["ok", "bad"], "db/001.sql")]
    column = next(c for t in schema["tables"] for c in t["columns"] if c["name"] == "current_mood")
    assert column["enum"] == "mood"
    hidden = get_db_schema(store, root, keep_file=lambda _path: False)
    assert hidden["enums"] == []
