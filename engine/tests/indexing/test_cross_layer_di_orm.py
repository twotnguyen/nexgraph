"""2C — Liên kết tĩnh xuyên tầng: NestJS constructor DI, Config keys (không lộ giá trị bí mật), và SQL/ORM tables."""
from __future__ import annotations

import threading
from pathlib import Path

from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.indexing.cross_layer.di_resolver import extract_ts_nestjs_di_bindings
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore


def test_extract_ts_nestjs_di_bindings_handles_modifiers_and_decorators():
    src = (
        b"export class OrdersController {\n"
        b"  private readonly helper: HelperService;\n"
        b"  constructor(\n"
        b"    private readonly ordersService: OrdersService,\n"
        b"    @Inject('AUDIT') protected auditSvc: Readonly<AuditService>,\n"
        b"    private count: number,\n"
        b"  ) {}\n"
        b"}\n"
    )
    bindings = extract_ts_nestjs_di_bindings("src/orders.controller.ts", src)
    assert bindings == {
        "OrdersController": {
            "helper": "HelperService",
            "ordersService": "OrdersService",
            "auditSvc": "AuditService",
        }
    }


def test_nestjs_di_config_keys_and_orm_tables_end_to_end(tmp_path: Path):
    root = tmp_path / "nestjs_cross_layer"
    (root / "src").mkdir(parents=True)
    secret_val = "super-secret-db-password-never-store"
    (root / ".env").write_text(f"DATABASE_URL=postgres://user:{secret_val}@localhost/app\n", encoding="utf-8")
    (root / "config.yaml").write_text("redis:\n  host: localhost\n", encoding="utf-8")
    (root / "schema.sql").write_text(
        "CREATE TABLE orders (\n"
        "  id UUID PRIMARY KEY,\n"
        "  total INTEGER NOT NULL\n"
        ");\n",
        encoding="utf-8",
    )
    (root / "src" / "orders.service.ts").write_text(
        "export class OrdersService {\n"
        "  findAll() {\n"
        "    const dsn = process.env.DATABASE_URL;\n"
        "    const rows = prisma.orders.findMany();\n"
        "    return [dsn, rows];\n"
        "  }\n"
        "}\n",
        encoding="utf-8",
    )
    (root / "src" / "orders.entity.ts").write_text(
        "@Entity('orders')\n"
        "export class OrderEntity {\n"
        "  id: string;\n"
        "}\n",
        encoding="utf-8",
    )
    (root / "src" / "orders.controller.ts").write_text(
        "import { OrdersService } from './orders.service';\n\n"
        "@Controller('orders')\n"
        "export class OrdersController {\n"
        "  constructor(private readonly ordersService: OrdersService) {}\n\n"
        "  @Get()\n"
        "  list() {\n"
        "    return this.ordersService.findAll();\n"
        "  }\n"
        "}\n",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "graph.db")
    store = GraphStore(conn)
    try:
        store.init_project("nestjs_cross_layer", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat", res

        # 1) NestJS DI: `this.ordersService.findAll()` nối đúng sang `OrdersService.findAll`
        di_calls = [
            (str(r[0]), str(r[1]))
            for r in conn.execute(
                "SELECT ns.id_nut, nd.id_nut FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                " WHERE c.loai_canh = 'CALLS'"
            )
        ]
        assert (
            "src/orders.controller.ts::OrdersController.list#method",
            "src/orders.service.ts::OrdersService.findAll#method",
        ) in di_calls

        # 2) Config key `DATABASE_URL` được nối REFERENCES từ `OrdersService.findAll` mà TUYỆT ĐỐI không lưu giá trị bí mật
        cfg_edges = [
            (str(r[0]), str(r[1]), r[2])
            for r in conn.execute(
                "SELECT ns.id_nut, nd.ten_day_du, c.loai_con FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                " WHERE c.loai_canh = 'REFERENCES' AND nd.loai_nut = 'config_key'"
            )
        ]
        assert ("src/orders.service.ts::OrdersService.findAll#method", "DATABASE_URL", "config.key_read") in cfg_edges
        # Kiểm bảo mật cứng: giá trị mật khẩu từ `.env` không tồn tại ở bất kỳ cột văn bản nào trong SQLite
        all_nut_text = " ".join(
            str(x)
            for row in conn.execute("SELECT id_nut, nhan, ten_day_du, chu_ky, tai_lieu FROM nut")
            for x in row
            if x is not None
        )
        assert secret_val not in all_nut_text

        # 3) SQL table `orders` được nối USES_TYPE từ `OrderEntity` và REFERENCES từ `OrdersService.findAll`
        orm_edges = {
            (str(r[0]), str(r[1]), str(r[2]))
            for r in conn.execute(
                "SELECT ns.id_nut, c.loai_canh, c.loai_con FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                " WHERE nd.loai_nut = 'table'"
            )
        }
        assert ("src/orders.entity.ts::OrderEntity#class", "USES_TYPE", "orm.entity_table") in orm_edges
        # PR-0 (remote): code_links chạy trước và phát reads_table cho SQL thô; cạnh orm.query_table
        # trùng (nguồn, đích, loại, dòng) bị dedup ở tầng store nên chỉ còn subtype chuẩn reads_table.
        assert ("src/orders.service.ts::OrdersService.findAll#method", "REFERENCES", "reads_table") in orm_edges
    finally:
        conn.close()
