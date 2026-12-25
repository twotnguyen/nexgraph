"""Ma trận CRUD (PR-C2): chữ cái C/R/U/D từ dòng bằng chứng, `W` khi không phân loại được, SourcePolicy, giới hạn."""
from __future__ import annotations

import os
import re
from pathlib import Path

import pytest

from nexgraph_engine.analysis.db import crud_matrix
from nexgraph_engine.analysis.db.crud_matrix import get_crud_matrix
from nexgraph_engine.analysis.export.db_crud_csv import export_crud_csv, render_crud_csv
from nexgraph_engine.indexing.db.code_links import classify_write_ops, classify_write_ops_for_table

SCHEMA_SQL = """
CREATE TABLE "public"."Order" ("id" TEXT PRIMARY KEY);
CREATE TABLE "public"."product_variants" ("id" TEXT PRIMARY KEY);
CREATE TABLE "public"."categories" ("id" TEXT PRIMARY KEY);
CREATE TABLE "public"."users" ("id" TEXT PRIMARY KEY);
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

  async softDelete() {
    return this.prisma.order
      .updateMany({ data: { deletedAt: new Date() } });
  }

  async purge() {
    return this.prisma.productVariant.deleteMany({});
  }

  async raw(conn: any) {
    await conn.query("SELECT id FROM categories WHERE id = 1");
    await conn.query("INSERT INTO categories (id) VALUES (1)");
  }

  async unknown(ctx: any) {
    ctx.SaveChanges(Order);
  }
}
"""

ORDER_SPEC_TS = """\
describe('orders', () => {
  it('creates', async () => {
    await tx.order.create({ data: {} });
  });
});
"""


def _build(tmp_path: Path, index_project, files: dict[str, str] | None = None, schema: str | None = None):
    root = tmp_path / "app"
    (root / "db").mkdir(parents=True)
    (root / "src").mkdir(parents=True)
    (root / "db" / "001_schema.sql").write_text(schema or SCHEMA_SQL, encoding="utf-8")
    for rel, text in (files if files is not None else {"src/order.service.ts": ORDER_SERVICE_TS}).items():
        (root / rel).write_text(text, encoding="utf-8")
    store, res, _ = index_project(root)
    assert res.state == "hoan_tat"
    return store, root


def _matrix(store, root, **kwargs):
    """Hầu hết test kiểm hàng cấp hàm (nhãn hàng = tên hàm); nhóm theo tệp/khối có test riêng."""
    kwargs.setdefault("group", "function")
    return get_crud_matrix(store, root, **kwargs)


def _cells(matrix: dict) -> dict[tuple[str, str], list[str]]:
    """{(nhãn hàng, nhãn bảng): các thao tác}."""
    names = {t["id"]: t["label"] for t in matrix["tables"]}
    return {(r["label"], names[tid]): c["ops"] for r in matrix["rows"] for tid, c in r["cells"].items()}


def test_classify_write_ops_maps_operations_to_c_u_d_and_leaves_unknown_empty():
    assert classify_write_ops("await this.prisma.order.create({ data })") == ("C",)
    assert classify_write_ops("  .updateMany({ where })") == ("U",)
    assert classify_write_ops("tx.order.deleteMany({})") == ("D",)
    assert classify_write_ops("prisma.order.upsert({})") == ("U",)
    assert classify_write_ops("repo.save(entity)") == ("C",)
    assert classify_write_ops("Product.objects.bulk_create(items)") == ("C",)
    assert classify_write_ops("await ctx.Orders.AddAsync(o)") == ("C",)
    assert classify_write_ops("ctx.Orders.Remove(o)") == ("D",)
    assert classify_write_ops('conn.execute("INSERT INTO orders (id) VALUES (?)")') == ("C",)
    assert classify_write_ops("UPDATE orders SET status = 'x'") == ("U",)
    assert classify_write_ops("DELETE FROM orders WHERE id = 1") == ("D",)
    assert classify_write_ops("TRUNCATE TABLE orders") == ("D",)
    # Không nhận ra thì rỗng (người gọi ghi `W`), kể cả khi là thao tác ghi thật nhưng không rõ loại.
    assert classify_write_ops("ctx.SaveChanges(Order)") == ()
    assert classify_write_ops("const a = await prisma.order.findMany({})") == ()
    # Một dòng làm nhiều việc thì liệt kê đủ, theo thứ tự C, U, D.
    assert classify_write_ops("await repo.delete(id); await repo.save(x);") == ("C", "D")


def test_matrix_classifies_real_indexed_code_with_evidence_lines(tmp_path: Path, index_project):
    store, root = _build(tmp_path, index_project)
    matrix = _matrix(store, root)

    assert matrix["status"] == "ready" and matrix["truncated"] is False
    cells = _cells(matrix)
    assert cells[("list", "Order")] == ["R"]
    assert cells[("create", "Order")] == ["C"]
    # Xoá mềm bằng `updateMany` ở dòng sau của chuỗi gọi: ma trận phản ánh đúng mã, nên là U chứ không phải D.
    assert cells[("softDelete", "Order")] == ["U"]
    assert cells[("purge", "product_variants")] == ["D"]
    # Một hàm vừa đọc vừa ghi cùng bảng: gộp thành một ô, theo thứ tự C, R.
    assert cells[("raw", "categories")] == ["C", "R"]

    create = next(r for r in matrix["rows"] if r["label"] == "create")
    assert create["file"] == "src/order.service.ts" and create["block"] is None
    ref = create["cells"]["db:public.Order"]["refs"][0]
    assert (ref["file"], ref["line"], ref["op"], ref["source"]) == ("src/order.service.ts", 9, "C", "prisma")
    assert create["cells"]["db:public.Order"]["ref_count"] == 1
    # Cột là mọi bảng được phép, kể cả bảng chưa có mã truy cập (`users`).
    assert {t["label"] for t in matrix["tables"]} == {"Order", "product_variants", "categories", "users"}
    assert matrix["stats"]["tables_covered"] == 3
    assert matrix["stats"]["tables"] == 4


def test_unclassifiable_write_is_w_not_a_guess(tmp_path: Path, index_project):
    store, root = _build(tmp_path, index_project)
    matrix = _matrix(store, root)

    assert _cells(matrix)[("unknown", "Order")] == ["W"]
    assert matrix["stats"]["unclassified_writes"] == 1
    cell = next(r for r in matrix["rows"] if r["label"] == "unknown")["cells"]["db:public.Order"]
    assert cell["refs"][0]["op"] == "W"


def test_test_code_is_skipped_and_counted(tmp_path: Path, index_project):
    store, root = _build(
        tmp_path, index_project, {"src/order.service.ts": ORDER_SERVICE_TS, "src/order.service.spec.ts": ORDER_SPEC_TS}
    )
    matrix = _matrix(store, root)

    assert all(r["file"] != "src/order.service.spec.ts" for r in matrix["rows"])
    assert matrix["stats"]["test_refs_skipped"] >= 1


def test_source_policy_hides_blocked_files_and_blocked_tables(tmp_path: Path, index_project):
    store, root = _build(tmp_path, index_project)

    blocked_code = _matrix(store, root, keep_file=lambda rel: rel != "src/order.service.ts")
    assert blocked_code["status"] == "empty" and blocked_code["rows"] == []
    assert "order.service" not in str(blocked_code)

    blocked_schema = _matrix(store, root, keep_file=lambda rel: rel != "db/001_schema.sql")
    assert blocked_schema["tables"] == [] and blocked_schema["rows"] == []
    assert "Order" not in str(blocked_schema)


def test_unreadable_evidence_file_falls_back_to_w_but_keeps_reads(tmp_path: Path, index_project):
    store, root = _build(tmp_path, index_project)
    (root / "src" / "order.service.ts").unlink()

    cells = _cells(_matrix(store, root))
    assert cells[("list", "Order")] == ["R"]
    assert cells[("create", "Order")] == ["W"]
    assert cells[("purge", "product_variants")] == ["W"]


def test_symlinked_evidence_file_is_never_read(tmp_path: Path, index_project):
    store, root = _build(tmp_path, index_project)
    outside = tmp_path / "outside.ts"
    outside.write_text("\n" * 8 + "tx.order.delete({ id })\n", encoding="utf-8")
    (root / "src" / "order.service.ts").unlink()
    try:
        os.symlink(outside, root / "src" / "order.service.ts")
    except (OSError, NotImplementedError):
        pytest.skip("hệ điều hành không cho tạo symlink")

    # Dòng 9 của tệp ngoài gốc dự án là `delete`; nếu bị đọc thì ô `create` sẽ thành D.
    assert _cells(_matrix(store, root))[("create", "Order")] == ["W"]


def test_matrix_is_empty_without_links_or_without_tables(tmp_path: Path, index_project):
    store, root = _build(tmp_path, index_project, {"src/plain.ts": "export const x = 1\n"})
    matrix = _matrix(store, root)
    assert matrix["status"] == "empty" and matrix["rows"] == []
    assert len(matrix["tables"]) == 4 and matrix["stats"]["tables_covered"] == 0

    bare = tmp_path / "bare"
    bare.mkdir()
    (bare / "main.py").write_text("def main():\n    return 1\n", encoding="utf-8")
    store2, res, _ = index_project(bare)
    assert res.state == "hoan_tat"
    assert _matrix(store2, bare)["tables"] == []


def test_rows_are_capped_and_flagged_truncated(tmp_path: Path, index_project, monkeypatch):
    store, root = _build(tmp_path, index_project)
    monkeypatch.setattr(crud_matrix, "MAX_ROWS", 2)

    matrix = _matrix(store, root)
    assert matrix["truncated"] is True and len(matrix["rows"]) == 2
    assert matrix["stats"]["rows"] == 2


def test_group_by_file_merges_functions_and_keeps_evidence(tmp_path: Path, index_project):
    store, root = _build(tmp_path, index_project)
    matrix = get_crud_matrix(store, root, group="file")

    assert matrix["group"] == "file" and len(matrix["rows"]) == 1
    row = matrix["rows"][0]
    assert (row["id"], row["kind"], row["file"], row["label"]) == (
        "file:src/order.service.ts",
        "file",
        "src/order.service.ts",
        "src/order.service.ts",
    )
    assert row["members"] >= 5
    # Gộp mọi hàm của tệp: Order vừa đọc, tạo, sửa (xoá mềm) và ghi chung (SaveChanges), theo thứ tự C, R, U, W.
    order = row["cells"]["db:public.Order"]
    assert order["ops"] == ["C", "R", "U", "W"]
    assert order["ref_count"] == 4
    assert row["cells"]["db:public.product_variants"]["ops"] == ["D"]
    assert row["cells"]["db:public.categories"]["ops"] == ["C", "R"]


def test_group_by_block_collects_files_without_a_block_into_one_row(tmp_path: Path, index_project):
    store, root = _build(tmp_path, index_project)
    matrix = get_crud_matrix(store, root, group="block")

    assert matrix["group"] == "block" and len(matrix["rows"]) == 1
    row = matrix["rows"][0]
    assert row["kind"] == "block" and row["id"] == f"block:{row['label']}" and row["file"] is None
    assert row["cells"]["db:public.Order"]["ops"] == ["C", "R", "U", "W"]


def test_crud_csv_has_bom_one_column_per_covered_table_and_neutralises_formulas(tmp_path: Path, index_project):
    store, root = _build(tmp_path, index_project)
    matrix = get_crud_matrix(store, root, group="file")

    text = render_crud_csv(matrix)
    assert text.startswith("\ufeff")
    lines = text.lstrip("\ufeff").split("\r\n")
    assert set(lines[0].split(",")) == {
        "Hàng", "Tệp", "Khối kiến trúc", "public.Order", "public.product_variants", "public.categories",
    }
    # `users` không có mã truy cập nên không có cột.
    assert "public.users" not in lines[0]
    assert "src/order.service.ts" in lines[1]

    evil = {
        "tables": [{"id": "t", "full_name": "=cmd", "covered": True}],
        "rows": [{"label": "@x", "file": "-y", "block": None, "cells": {"t": {"ops": ["C", "U"]}}}],
    }
    body = render_crud_csv(evil, lang="en").lstrip("\ufeff").split("\r\n")
    assert body[0] == "Row,File,Architecture block,'=cmd"
    assert body[1] == "'@x,'-y,,CU"

    # Liên kết chỉ khớp theo tên (điểm 0,5) mang dấu `~` như trên màn hình; neo vào ORM/SQL (0,8) thì không.
    weak = {
        "tables": [{"id": "a", "full_name": "public.a", "covered": True}, {"id": "b", "full_name": "public.b", "covered": True}],
        "rows": [{"label": "x", "file": "x.ts", "block": None, "cells": {"a": {"ops": ["R"], "score": 0.5}, "b": {"ops": ["C"], "score": 0.8}}}],
    }
    assert render_crud_csv(weak).lstrip("﻿").split("\r\n")[1] == "x,x.ts,,R~,C"

    out = tmp_path / "out"
    out.mkdir()
    result = export_crud_csv(matrix, "Shop App", out_dir=out)
    written = Path(result["files"][0])
    assert written.name == "shop-app-crud-matrix.csv" and result["format"] == "csv" and result["tables"] == 3
    raw = written.read_bytes()
    assert raw.startswith(b"\xef\xbb\xbf") and b"\r\r" not in raw


MIXED_SCHEMA = """
CREATE TABLE "public"."cart" ("id" TEXT PRIMARY KEY);
CREATE TABLE "public"."vendor" ("id" TEXT PRIMARY KEY);
"""

MIXED_SERVICE_TS = """\
export class MixedOps {
  async run() {
    await this.prisma.cart.delete(); await this.prisma.vendor.create();
  }

  async reversed() {
    await this.prisma.vendor.create(); await this.prisma.cart.delete();
  }

  async raw(conn: any) {
    await conn.query("INSERT INTO cart (id) VALUES (1); DELETE FROM vendor WHERE id = 1");
  }
}
"""


def test_f4_classify_write_ops_for_table_keeps_each_table_own_operation():
    line = "await cart.delete(); await vendor.create();"
    assert classify_write_ops_for_table(line, "cart") == ("D",)
    assert classify_write_ops_for_table(line, "vendor") == ("C",)
    reversed_line = "await vendor.create(); await cart.delete();"
    assert classify_write_ops_for_table(reversed_line, "cart") == ("D",)
    assert classify_write_ops_for_table(reversed_line, "vendor") == ("C",)
    # Receiver generic tin theo cạnh; receiver nêu bảng khác bị loại.
    assert classify_write_ops_for_table("await this.client.delete();", "cart") == ("D",)
    assert classify_write_ops_for_table("await this.prisma.vendor.create();", "cart") == ()
    # SQL thô so đúng bảng trong câu lệnh.
    sql = 'db.query("INSERT INTO cart (id) VALUES (1); DELETE FROM vendor WHERE id = 1")'
    assert classify_write_ops_for_table(sql, "cart") == ("C",)
    assert classify_write_ops_for_table(sql, "vendor") == ("D",)
    # Chuỗi gọi xuống dòng vẫn thuộc bảng của cạnh đang xét.
    assert classify_write_ops_for_table("      .updateMany({ data: {} })", "vendor") == ("U",)
    # Nhiều thao tác cùng bảng trên một dòng gộp đủ chữ cái.
    assert classify_write_ops_for_table("await cart.delete(); await cart.update({});", "cart") == ("U", "D")
    # Không có bằng chứng cho bảng này thì để người gọi hiển thị W.
    assert classify_write_ops_for_table("await other.save();", "cart") == ()


def test_f4_crud_matrix_scopes_same_line_operations_to_their_table(tmp_path: Path, index_project):
    store, root = _build(
        tmp_path, index_project, {"src/mixed.service.ts": MIXED_SERVICE_TS}, schema=MIXED_SCHEMA,
    )
    matrix = _matrix(store, root)
    cells = _cells(matrix)
    assert cells[("run", "cart")] == ["D"], cells
    assert cells[("run", "vendor")] == ["C"], cells
    assert cells[("reversed", "cart")] == ["D"], cells
    assert cells[("reversed", "vendor")] == ["C"], cells
    assert cells[("raw", "cart")] == ["C"], cells
    assert cells[("raw", "vendor")] == ["D"], cells
    # CSV dùng chung ma trận nên cũng tách đúng bảng.
    csv = render_crud_csv(matrix, lang="vi")
    assert "cart" in csv and "vendor" in csv


F4_DELEGATE_SCHEMA = """
CREATE TABLE "public"."cart" ("id" TEXT PRIMARY KEY);
CREATE TABLE "public"."vendor" ("id" TEXT PRIMARY KEY);
"""

F4_BASE_TS = """\
export class PrismaBaseService {
  protected readonly model: string;
  constructor(protected readonly prismaService: any, model?: string) { this.model = model ?? this.model; }
  get client() { return this.prismaService[this.model]; }
}
"""

F4_DELEGATE_TS = """\
import { Controller, Post } from '@nestjs/common';
export const MODELS = { cart: 'cart', vendor: 'vendor' } as const;

@Controller('mixed')
export class MixedController extends PrismaBaseService {
  constructor(p: any) { super(p, MODELS.cart); }

  @Post('/mixed')
  async mixed() {
    return this.runMixed();
  }

  async runMixed() {
    await Promise.all([this.client.delete({}), prisma.vendor.create({})]);
  }

  @Post('/reversed')
  async reversed() {
    return this.runReversed();
  }

  async runReversed() {
    await Promise.all([prisma.vendor.create({}), this.client.delete({})]);
  }
}
"""


@pytest.mark.parametrize("receiver", ["this.client.delete", "this.client\n    .delete"])
def test_f4_delegate_operation_not_attributed_to_explicit_other_table(tmp_path: Path, index_project, receiver):
    store, root = _build(
        tmp_path, index_project,
        {"src/base.ts": F4_BASE_TS, "src/mixed.controller.ts": F4_DELEGATE_TS.replace("this.client.delete", receiver)},
        schema=F4_DELEGATE_SCHEMA,
    )
    line = "await Promise.all([this.client.delete({}), prisma.vendor.create({})])"
    assert classify_write_ops_for_table(line, "vendor", edge_score=0.8) == ("C",)
    assert classify_write_ops_for_table(line, "cart", edge_score=0.6) == ("D",)
    reversed_line = "await Promise.all([prisma.vendor.create({}), this.client.delete({})])"
    assert classify_write_ops_for_table(reversed_line, "vendor", edge_score=0.8) == ("C",)
    assert classify_write_ops_for_table(reversed_line, "cart", edge_score=0.6) == ("D",)
    # Thiếu bằng chứng edge delegate (không có điểm thấp) thì không lan generic sang bảng khác.
    assert classify_write_ops_for_table(line, "vendor", edge_score=None) == ("C",)
    assert classify_write_ops_for_table(line, "cart", edge_score=0.8) == ()

    matrix = _matrix(store, root)
    cells = _cells(matrix)
    assert cells[("runMixed", "cart")] == ["D"], cells
    assert cells[("runMixed", "vendor")] == ["C"], cells
    assert cells[("runReversed", "cart")] == ["D"], cells
    assert cells[("runReversed", "vendor")] == ["C"], cells
    csv = render_crud_csv(matrix, lang="vi")
    assert csv.splitlines()[0].endswith(",public.cart,public.vendor")
    assert [row.split(",")[-2:] for row in csv.splitlines()[1:]] == [["D~", "C"], ["D~", "C"]]

    # CRUD/CSV ở trên; Sequence/DFD/Mermaid dùng chung kết quả thao tác theo bảng.
    from nexgraph_engine.analysis.db.access_flows import get_access_flow, list_access_flows
    from nexgraph_engine.analysis.db.dfd import build_dfd
    from nexgraph_engine.analysis.export.db_flow_mermaid import render_dfd_mermaid, render_sequence_mermaid

    listing = list_access_flows(store, root)
    flows = {f["name"]: f for f in listing["flows"]}
    assert {"mixed", "reversed"} <= set(flows), flows
    for name in ("mixed", "reversed"):
        detail = get_access_flow(store, root, flows[name]["id"])
        assert detail is not None
        writes = {
            str(message["table_label"]): message["ops"]
            for message in detail["messages"] if message["kind"] == "write"
        }
        assert writes == {"cart": ["D"], "vendor": ["C"]}, (name, writes)
        sequence = render_sequence_mermaid(detail, lang="vi")
        for participant, label in re.findall(r"participant (P\d+) as CSDL: (\w+)", sequence):
            op = {"cart": "D", "vendor": "C"}[label]
            assert re.search(rf"->>{participant}: [^(]+\({op}\)", sequence)
        assert sequence.count("as CSDL: ") == 2
    dfd = build_dfd(store, root)
    ops_by_store = {(item["store"], item["direction"]): item["ops"] for item in dfd["flows"]}
    assert ops_by_store[("db:public.cart", "write")] == ["D"], ops_by_store
    assert ops_by_store[("db:public.vendor", "write")] == ["C"], ops_by_store
    mermaid = render_dfd_mermaid(dfd, lang="vi")
    for label, op in (("cart", "D"), ("vendor", "C")):
        node = re.search(rf'(S\d+)\[\("public\.{label}"\)\]', mermaid)
        assert node and re.search(rf'-->\|"[^"(]+\({op}\)[^"]*"\| {node[1]}', mermaid)


def test_f4_bare_receiver_is_not_a_delegate():
    assert classify_write_ops_for_table("this.client.delete({}), vendor.create({})", "vendor", edge_score=0.5) == ("C",)


def test_g026_e04_operation_source_schema_boundary_ddl_warning_dynamic_and_transaction(tmp_path: Path, index_project):
    """E04: giữ ranh giới schema, cảnh báo DDL hỏng cục bộ, gắn nhãn SQL động, transaction và cột."""
    schema_sql = """\
CREATE TABLE public.orders (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL
);
CREATE TABL broken_mid (id TEXT PRIMARY KEY);
CREATE TABLE billing.orders (
    id TEXT PRIMARY KEY,
    total INT NOT NULL
);
CREATE TABLE public.audit_log (
    id TEXT PRIMARY KEY,
    action TEXT NOT NULL
);
"""
    service_ts = """\
export class CheckoutService {
  async process(prisma: any, conn: any, tableName: string) {
    await prisma.$transaction(async (tx: any) => {
      await tx.order.findMany({ where: { id: '1' } });
      await conn.query("UPDATE public.orders SET status = 'paid' WHERE id = '1'");
      await conn.query("INSERT INTO public.audit_log (id, action) VALUES ('a1', 'paid')");
    });
    await conn.query("SELECT id, total FROM billing.orders");
    await conn.query(`SELECT * FROM ${tableName}`);
  }
}
"""
    store, root = _build(
        tmp_path,
        index_project,
        {"src/checkout.service.ts": service_ts},
        schema=schema_sql,
    )
    matrix = _matrix(store, root)
    assert matrix["status"] == "ready"

    # 1. DDL hỏng một phần vẫn giữ bảng hợp lệ xung quanh + ghi nhận ddl_warnings.
    table_full_names = {t["full_name"] for t in matrix["tables"]}
    assert {"public.orders", "billing.orders", "public.audit_log"} <= table_full_names
    assert matrix["ddl_warnings"], "Phải có cảnh báo DDL cho câu lệnh hỏng"
    assert matrix["ddl_warnings"][0]["file"] == "db/001_schema.sql"
    assert matrix["ddl_warnings"][0]["partial_recovered"] is True

    # 2. Giữ ranh giới schema: `public.orders` vs `billing.orders` không gộp thành một.
    row = next(r for r in matrix["rows"] if r["label"] == "process")
    assert set(row["cells"]) == {"db:public.orders", "db:billing.orders", "db:public.audit_log"}
    pub_cell = row["cells"]["db:public.orders"]
    bill_cell = row["cells"]["db:billing.orders"]
    assert pub_cell["ops"] == ["R", "U"]
    assert bill_cell["ops"] == ["R"]

    # 3. Nguồn thao tác (`source`), cột (`column`), ranh giới transaction và schema_ambiguous.
    prisma_ref = next(r for r in pub_cell["refs"] if r["line"] == 4)
    assert prisma_ref["source"] == "prisma"
    assert prisma_ref["schema_ambiguous"] is True
    assert prisma_ref["schema_candidates"] == ["billing.orders", "public.orders"]
    assert prisma_ref["transaction"] is not None
    assert prisma_ref["transaction"]["kind"] == "transaction"
    assert prisma_ref["transaction"]["line_start"] == 3

    sql_update_ref = next(r for r in pub_cell["refs"] if r["line"] == 5)
    assert sql_update_ref["source"] == "sql"
    assert sql_update_ref["column"] == "status"
    assert sql_update_ref.get("schema_ambiguous") is None
    assert sql_update_ref["transaction"] is not None

    bill_ref = next(r for r in bill_cell["refs"] if r["line"] == 8)
    assert bill_ref["source"] == "sql"
    assert bill_ref.get("schema_ambiguous") is None

    # 4. SQL động chưa rõ bảng đích được đếm ở `unresolved_dynamic_count` thay vì bịa đọc/ghi.
    assert matrix["unresolved_dynamic_count"] == 1

    # 5. SourcePolicy: ẩn tệp DDL/mã bị chặn khỏi cảnh báo và SQL động.
    hidden_ddl = _matrix(store, root, keep_file=lambda p: p != "db/001_schema.sql")
    assert "ddl_warnings" not in hidden_ddl
    hidden_code = _matrix(store, root, keep_file=lambda p: p != "src/checkout.service.ts")
    assert "unresolved_dynamic_count" not in hidden_code
