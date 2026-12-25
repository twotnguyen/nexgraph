"""Hồi quy độ phủ liên kết DB↔Code (PR-0): accessor ORM (Prisma/TypeORM), chuỗi gọi nhiều dòng, SQL thô, ca âm tính."""
from __future__ import annotations

from pathlib import Path

SCHEMA_SQL = """
CREATE TABLE "public"."Order" (
    "id" TEXT PRIMARY KEY,
    "userID" TEXT NOT NULL
);
CREATE TABLE "public"."UserSystemRole" (
    "id" TEXT PRIMARY KEY
);
CREATE TABLE "public"."product_variants" (
    "id" TEXT PRIMARY KEY
);
CREATE TABLE "public"."categories" (
    "id" TEXT PRIMARY KEY
);
CREATE TABLE "public"."users" (
    "id" TEXT PRIMARY KEY
);
"""

ORDER_SERVICE_TS = """\
export class OrderService {
  async list() {
    return this.prisma.order.findMany({
      where: { id: 1 },
    });
  }

  async create(data: any) {
    return tx.order.create({ data });
  }

  async chained() {
    return this.prisma.order
      .updateMany({ data: {} });
  }

  async roles() {
    return this.prisma.userSystemRole.findFirst({ where: {} });
  }

  async variants() {
    return this.prisma.productVariant.deleteMany({});
  }

  async cats(repo: any) {
    return repo.categoryRepository.save({});
  }

  async raw(conn: any) {
    await conn.query("SELECT id FROM categories WHERE id = 1");
    await conn.query("INSERT INTO categories (id) VALUES (1)");
    await conn.query(`
      SELECT *
      FROM product_variants
    `);
  }
}
"""

NEGATIVE_TS = """\
// this.prisma.order.findMany({ comment only })
export function negatives(arr: string[], users: string[]) {
  /* tx.order.create({ block comment }) */
  const names = arr.map((n) => n);
  const found = users.find((u) => u === 'x');
  it('should update category', () => {});
  it('should resolve address from user profile', () => {});
  const msg = `update order status = confirmed`;
  return this.userService.extended.findFirst({});
}
"""


def _refs(store, table_label: str) -> set[tuple[str, str, int]]:
    rows = store.conn.execute(
        "SELECT c.loai_con, ns.nhan, c.dong_bang_chung FROM canh c"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " WHERE nd.loai_nut = 'table' AND nd.nhan = ? AND c.loai_canh = 'REFERENCES'"
        " AND c.loai_con IN ('reads_table', 'writes_table', 'migrates_table')",
        (table_label,),
    ).fetchall()
    return {(r["loai_con"], r["nhan"], r["dong_bang_chung"]) for r in rows}


def _build(tmp_path: Path, index_project, files: dict[str, str]):
    root = tmp_path / "app"
    (root / "db").mkdir(parents=True)
    (root / "src").mkdir(parents=True)
    (root / "db" / "001_schema.sql").write_text(SCHEMA_SQL, encoding="utf-8")
    for rel, text in files.items():
        (root / rel).write_text(text, encoding="utf-8")
    store, res, _ = index_project(root)
    assert res.state == "hoan_tat"
    return store


def test_prisma_style_calls_link_with_object_arguments_and_camel_case_accessors(tmp_path: Path, index_project):
    store = _build(tmp_path, index_project, {"src/order.service.ts": ORDER_SERVICE_TS})

    order = _refs(store, "Order")
    # `findMany({` (đọc), `create({ data })` (ghi): trước PR-0 cả hai đều bị bỏ sót vì `\b` sau `(`.
    assert ("reads_table", "list", 3) in order
    assert ("writes_table", "create", 9) in order
    # Chuỗi gọi nhiều dòng: `this.prisma.order` ở dòng trước, `.updateMany(` ở dòng sau.
    assert ("writes_table", "chained", 14) in order

    # Accessor chữ thường đầu (`userSystemRole`) khớp bảng `UserSystemRole`.
    assert ("reads_table", "roles", 18) in _refs(store, "UserSystemRole")
    # Model Prisma số ít camelCase (`productVariant`) khớp bảng SQL số nhiều snake_case (`product_variants`).
    assert ("writes_table", "variants", 22) in _refs(store, "product_variants")
    # Repository TypeORM (`categoryRepository.save(`) khớp bảng `categories` qua dạng số ít.
    assert ("writes_table", "cats", 26) in _refs(store, "categories")


def test_raw_sql_links_read_and_write_including_multiline_from(tmp_path: Path, index_project):
    store = _build(tmp_path, index_project, {"src/order.service.ts": ORDER_SERVICE_TS})

    cats = _refs(store, "categories")
    assert ("reads_table", "raw", 30) in cats
    assert ("writes_table", "raw", 31) in cats
    # `FROM product_variants` nằm riêng một dòng (SQL nhiều dòng, từ khoá viết hoa).
    assert ("reads_table", "raw", 34) in _refs(store, "product_variants")


def test_negative_cases_do_not_create_links(tmp_path: Path, index_project):
    store = _build(tmp_path, index_project, {"src/negatives.ts": NEGATIVE_TS})

    for label in ("Order", "UserSystemRole", "product_variants", "categories"):
        assert _refs(store, label) == set(), label

    # `users.find(` là mảng JS: chỉ được phép là liên kết độ tin cậy thấp, không bao giờ 0,8.
    rows = store.conn.execute(
        "SELECT c.diem_tin_cay FROM canh c JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " WHERE nd.loai_nut = 'table' AND nd.nhan = 'users' AND c.loai_canh = 'REFERENCES'"
        " AND c.loai_con IN ('reads_table', 'writes_table')"
    ).fetchall()
    assert all(r[0] <= 0.5 for r in rows)
    # `this.userService.extended.findFirst(` không phải truy cập bảng `users`.
    assert not any(r[0] > 0.5 for r in rows)


def test_anchored_accessor_has_higher_confidence_than_bare_identifier(tmp_path: Path, index_project):
    store = _build(
        tmp_path,
        index_project,
        {
            "src/a.ts": "export function a() {\n  return this.prisma.users.findMany({});\n}\n",
            "src/b.ts": "export function b(users: any[]) {\n  return users.find((u) => u);\n}\n",
        },
    )
    rows = store.conn.execute(
        "SELECT ns.nhan, c.diem_tin_cay FROM canh c"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " WHERE nd.loai_nut = 'table' AND nd.nhan = 'users' AND c.loai_canh = 'REFERENCES'"
        " AND c.loai_con = 'reads_table'"
    ).fetchall()
    scores = {r["nhan"]: r["diem_tin_cay"] for r in rows}
    assert scores["a"] >= 0.8
    assert scores.get("b", 0.5) <= 0.5


def test_g026_e04_config_orm_linker_preserves_schema_boundaries_and_skips_ambiguous_bare_tables(
    tmp_path: Path, index_project
):
    """E04: `config_orm_linker` phân biệt hai schema trùng tên `orders`, không đoán bừa khi chưa rõ schema."""
    from nexgraph_engine.indexing.cross_layer.config_orm_linker import link_config_and_orm

    root = tmp_path / "dual_schema"
    (root / "db").mkdir(parents=True)
    (root / "src").mkdir(parents=True)
    (root / "db" / "schema.sql").write_text(
        'CREATE TABLE "public"."orders" ("id" TEXT PRIMARY KEY);\n'
        'CREATE TABLE "billing"."orders" ("id" TEXT PRIMARY KEY);\n',
        encoding="utf-8",
    )
    (root / "src" / "repo.ts").write_text(
        "@Entity({ name: 'orders', schema: 'billing' })\n"
        "export class BillingOrderEntity {}\n\n"
        "export class OrderQueries {\n"
        "  async explicitBilling(conn: any) {\n"
        '    return conn.query("SELECT id FROM billing.orders");\n'
        "  }\n"
        "  async ambiguousBare(conn: any) {\n"
        '    return conn.query("SELECT id FROM orders");\n'
        "  }\n"
        "  async dynamicSql(conn: any, tbl: string) {\n"
        "    return conn.query(`SELECT id FROM ${tbl}`);\n"
        "  }\n"
        "}\n",
        encoding="utf-8",
    )
    store, res, _ = index_project(root)
    assert res.state == "hoan_tat"

    # Chạy lại riêng `link_config_and_orm` (xóa cạnh DB trước để tránh đụng `uq_canh` từ `code_links`).
    store.conn.execute("DELETE FROM canh WHERE loai_canh IN ('REFERENCES', 'USES_TYPE')")
    link_config_and_orm(store, root, ["src/repo.ts"])

    rows = store.conn.execute(
        "SELECT ns.nhan AS src, nd.ten_day_du AS dst, c.loai_con AS subtype"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " WHERE c.loai_con IN ('orm.entity_table', 'orm.query_table')"
    ).fetchall()
    linked = {(r["src"], r["dst"], r["subtype"]) for r in rows}
    assert ("BillingOrderEntity", "billing.orders", "orm.entity_table") in linked
    assert ("explicitBilling", "billing.orders", "orm.query_table") in linked
    # Không tự mặc định sang `public.orders` hoặc `billing.orders` cho câu lệnh bare `FROM orders` mơ hồ.
    assert not any(src == "ambiguousBare" for src, _, _ in linked)
    assert not any(src == "dynamicSql" for src, _, _ in linked)
