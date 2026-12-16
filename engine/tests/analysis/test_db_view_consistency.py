"""Bảng thông tin (`get_table_usage`), Ma trận CRUD và Luồng truy cập phải cùng một tập hàm chạm bảng.

Hồi quy cho lỗi thật: bộ nối chéo tầng (`config_orm_linker`) khớp `UPDATE\\s+<bảng>` không phân biệt hoa thường trên cả dòng
chú thích (`// update order status = confirmed`), và bảng thông tin gộp mọi cạnh `REFERENCES` lạ vào "điểm đọc".
"""
from __future__ import annotations

from pathlib import Path

from nexgraph_engine.analysis.db.crud_matrix import get_crud_matrix
from nexgraph_engine.analysis.db.service import get_db_schema, get_table_usage

SCHEMA_SQL = """
CREATE TABLE "public"."Order" ("id" TEXT PRIMARY KEY, "status" TEXT);
CREATE TABLE "public"."Payment" ("id" TEXT PRIMARY KEY, "orderId" TEXT REFERENCES "public"."Order"("id"));
"""

# Hai đoạn lấy theo dạng mã thật đã gây lỗi (dịch vụ NestJS + Prisma).
ORDERS_SERVICE_TS = """\
export class OrdersService {
  async createOrder(tx: any, paymentMethod: string, newOrder: any) {
    const created = await tx.order.create({ data: {} });

    // 9. NẾU COD → update order status = confirmed
    if (paymentMethod === 'cod') {
      return tx.order.update({ where: { id: created.id }, data: { status: 'confirmed' } });
    }
    return created;
  }

  /*
   * Ghi chú dài: select * from Order where ... (chỉ là văn xuôi)
   * update order set status
   */
  async getOrder(id: string) {
    return this.prisma.order.findUnique({ where: { id } });
  }
}
"""

PAYMENTS_SERVICE_TS = """\
export class PaymentsService {
  constructor(private readonly prismaService: any) {}

  // (Đánh dấu succeeded + update order status = confirmed)
  async markAsSucceeded(id: string) {
    return this.prismaService.$transaction(async (tx: any) => {
      await tx.payment.update({ where: { id }, data: {} });
    });
  }

  // (Cron job: cancel tất cả payment quá hạn 24h + update order cancelled)
  async cancelExpiredPayments() {
    return this.prismaService.payment.findMany({});
  }
}
"""


def _build(tmp_path: Path, index_project):
    root = tmp_path / "app"
    (root / "db").mkdir(parents=True)
    (root / "src").mkdir(parents=True)
    (root / "db" / "001_schema.sql").write_text(SCHEMA_SQL, encoding="utf-8")
    (root / "src" / "orders.service.ts").write_text(ORDERS_SERVICE_TS, encoding="utf-8")
    (root / "src" / "payments.service.ts").write_text(PAYMENTS_SERVICE_TS, encoding="utf-8")
    store, res, _ = index_project(root)
    assert res.state == "hoan_tat"
    return store, root


def _comment_lines(root: Path) -> set[tuple[str, int]]:
    out: set[tuple[str, int]] = set()
    for rel in ("src/orders.service.ts", "src/payments.service.ts"):
        for i, line in enumerate((root / rel).read_text(encoding="utf-8").splitlines(), 1):
            s = line.strip()
            if s.startswith(("//", "/*", "*")):
                out.add((rel, i))
    return out


def test_usage_never_cites_comment_lines(tmp_path, index_project):
    store, root = _build(tmp_path, index_project)
    comments = _comment_lines(root)
    for table_id in ("db:public.Order", "db:public.Payment"):
        usage = get_table_usage(store, root, table_id)
        assert usage is not None
        for item in (*usage["readers"], *usage["writers"]):
            assert (item["file"], item["line"]) not in comments, item


def test_no_graph_edge_on_comment_lines(tmp_path, index_project):
    store, root = _build(tmp_path, index_project)
    comments = _comment_lines(root)
    rows = store.conn.execute(
        "SELECT t.duong_dan_tuong_doi, c.dong_bang_chung, c.loai_con FROM canh c"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " LEFT JOIN tep t ON t.ma_tep = ns.ma_tep WHERE nd.loai_nut = 'table'"
    ).fetchall()
    hits = [(r[0], r[1], r[2]) for r in rows if (r[0], r[1]) in comments]
    assert hits == []


def test_usage_and_crud_agree_per_table(tmp_path, index_project):
    store, root = _build(tmp_path, index_project)
    matrix = get_crud_matrix(store, root, group="function")
    schema = get_db_schema(store, root)
    for table in schema["tables"]:
        tid = table["id"]
        usage = get_table_usage(store, root, tid)
        assert usage is not None
        from_usage = {i["node_id"] for i in (*usage["readers"], *usage["writers"])}
        from_crud = {row["id"] for row in matrix["rows"] if tid in row["cells"]}
        assert from_usage == from_crud, tid


def test_real_calls_after_comment_still_linked(tmp_path, index_project):
    store, root = _build(tmp_path, index_project)
    usage = get_table_usage(store, root, "db:public.Order")
    assert usage is not None
    writers = {(i["label"], i["line"]) for i in usage["writers"]}
    readers = {i["label"] for i in usage["readers"]}
    assert ("createOrder", 3) in writers  # tx.order.create
    assert ("createOrder", 7) in writers  # tx.order.update ngay sau dòng chú thích
    assert "getOrder" in readers
    assert "markAsSucceeded" not in readers | {label for label, _ in writers}
