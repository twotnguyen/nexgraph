"""Kiểm thử phân tích Database Schema: status/SourcePolicy, usage + cascade delete impact, 6 luật chẩn đoán, và xuất offline diagram-design."""
from __future__ import annotations

import xml.etree.ElementTree as ET
from pathlib import Path

import pytest

from nexgraph_engine.analysis.db.dependency import build_dependency_order
from nexgraph_engine.analysis.db.service import (
    ProtectedTableError,
    get_db_diagnostics,
    get_db_schema,
    get_table_usage,
)
from nexgraph_engine.analysis.export.db_html import export_db_schema
from nexgraph_engine.storage.store.db_store import (
    DbColumnRecord,
    DbConflictRecord,
    DbForeignKeyRecord,
    DbIndexRecord,
    DbStore,
    DbTableRecord,
)


def _seed_commerce_schema(store) -> None:
    tables = [
        DbTableRecord(
            schema="public",
            name="customers",
            full_name="public.customers",
            kind="table",
            source="sql",
            file="db/schema.sql",
            line_start=1,
            line_end=5,
            columns=(
                DbColumnRecord("id", "uuid", is_pk=True, is_nullable=False, order=0),
                DbColumnRecord("email", "text", is_unique=True, is_nullable=False, order=1),
            ),
        ),
        DbTableRecord(
            schema="public",
            name="orders",
            full_name="public.orders",
            kind="table",
            source="sql",
            file="db/schema.sql",
            line_start=7,
            line_end=15,
            columns=(
                DbColumnRecord("id", "uuid", is_pk=True, is_nullable=False, order=0),
                DbColumnRecord("customer_id", "uuid", is_fk=True, is_nullable=False, order=1),
            ),
            indexes=(DbIndexRecord("idx_orders_customer", ("customer_id",), False),),
            conflicts=(DbConflictRecord("orm", "src/models.py", 12, "Xung đột kiểu cột total"),),
        ),
        DbTableRecord(
            schema="public",
            name="order_items",
            full_name="public.order_items",
            kind="table",
            source="sql",
            file="db/schema.sql",
            line_start=17,
            line_end=24,
            columns=(
                DbColumnRecord("id", "uuid", is_pk=True, is_nullable=False, order=0),
                DbColumnRecord("order_id", "uuid", is_fk=True, is_nullable=False, order=1),
            ),
        ),
        DbTableRecord(
            schema="billing",
            name="invoices",
            full_name="billing.invoices",
            kind="table",
            source="sql",
            file="db/billing.sql",
            line_start=1,
            line_end=8,
            columns=(
                DbColumnRecord("id", "uuid", is_pk=True, is_nullable=False, order=0),
                DbColumnRecord("order_id", "uuid", is_fk=True, is_nullable=False, order=1),
                DbColumnRecord("reviewer_id", "uuid", is_fk=True, is_nullable=True, order=2),
            ),
        ),
        DbTableRecord(
            schema="public",
            name="audit_nopk",
            full_name="public.audit_nopk",
            kind="table",
            source="sql",
            file="db/schema.sql",
            line_start=26,
            line_end=30,
            columns=(DbColumnRecord("payload", "jsonb", is_nullable=True, order=0),),
        ),
        DbTableRecord(
            schema="public",
            name="cycle_a",
            full_name="public.cycle_a",
            kind="table",
            source="sql",
            file="db/schema.sql",
            line_start=32,
            line_end=36,
            columns=(
                DbColumnRecord("id", "integer", is_pk=True, is_nullable=False, order=0),
                DbColumnRecord("b_id", "integer", is_fk=True, is_nullable=True, order=1),
            ),
        ),
        DbTableRecord(
            schema="public",
            name="cycle_b",
            full_name="public.cycle_b",
            kind="table",
            source="sql",
            file="db/schema.sql",
            line_start=38,
            line_end=42,
            columns=(
                DbColumnRecord("id", "integer", is_pk=True, is_nullable=False, order=0),
                DbColumnRecord("a_id", "integer", is_fk=True, is_nullable=True, order=1),
            ),
        ),
    ]
    fks = [
        # customers <-CASCADE- orders <-CASCADE- order_items (độ sâu cascade 2!)
        DbForeignKeyRecord("public.orders", "customer_id", "public.customers", "id", on_delete="CASCADE", file="db/schema.sql", line=9),
        DbForeignKeyRecord("public.order_items", "order_id", "public.orders", "id", on_delete="CASCADE", file="db/schema.sql", line=19),
        # billing.invoices -RESTRICT-> public.orders (cùng neo vào orders.id để test ±8px multi-FK!)
        DbForeignKeyRecord("billing.invoices", "order_id", "public.orders", "id", on_delete="RESTRICT", file="db/billing.sql", line=4),
        # billing.invoices -SET NULL-> public.customers
        DbForeignKeyRecord("billing.invoices", "reviewer_id", "public.customers", "id", on_delete="SET NULL", file="db/billing.sql", line=5),
        # Chu trình FK + chu trình CASCADE (kiểm tra mô phỏng xoá không lặp vô hạn)
        DbForeignKeyRecord("public.cycle_a", "b_id", "public.cycle_b", "id", on_delete="CASCADE", file="db/schema.sql", line=34),
        DbForeignKeyRecord("public.cycle_b", "a_id", "public.cycle_a", "id", on_delete="CASCADE", file="db/schema.sql", line=40),
    ]
    DbStore(store.conn).replace_all(tables, fks)
    store.commit()


def test_schema_status_empty_and_needs_reindex(tmp_path: Path, index_project):
    empty_root = tmp_path / "no_db"
    empty_root.mkdir()
    (empty_root / "app.py").write_text("def hello():\n    return 1\n", encoding="utf-8")
    store, _, _ = index_project(empty_root)
    schema = get_db_schema(store, empty_root)
    assert schema["status"] == "empty"
    assert schema["tables"] == []

    # Dự án cũ v8 có tệp `.sql` trong `tep` nhưng `db_bang` trống -> trả `needs_reindex`.
    old_root = tmp_path / "v8_style"
    old_root.mkdir()
    (old_root / "init.sql").write_text("CREATE TABLE public.users (id int PRIMARY KEY);", encoding="utf-8")
    store2, _, _ = index_project(old_root)
    DbStore(store2.conn).clear()
    store2.commit()
    schema2 = get_db_schema(store2, old_root)
    assert schema2["status"] == "needs_reindex"


def test_diagnostics_all_six_rules_and_delete_impact_cycle_safety(tmp_path: Path, index_project):
    root = tmp_path / "diag_repo"
    (root / "db").mkdir(parents=True)
    (root / "db" / "schema.sql").write_text("-- placeholder\n", encoding="utf-8")
    (root / "db" / "billing.sql").write_text("-- placeholder\n", encoding="utf-8")
    store, _, _ = index_project(root)
    _seed_commerce_schema(store)

    schema = get_db_schema(store, root)
    assert schema["status"] == "ready"
    assert schema["schemas"] == ["public", "billing"]
    by_id = {t["id"]: t for t in schema["tables"]}
    assert by_id["db:public.order_items"]["has_cascade_in"] is True
    assert by_id["db:public.customers"]["has_cascade_in"] is False

    # Kiểm tra mô phỏng xoá: xoá `customers` cascade tới `orders` (depth 1) + `order_items` (depth 2),
    # bị chặn bởi `billing.invoices` (RESTRICT vào orders) và nullifies `billing.invoices.reviewer_id`.
    usage_cust = get_table_usage(store, root, "db:public.customers")
    assert usage_cust is not None
    impact = usage_cust["delete_impact"]
    assert [(x["full_name"], x["depth"]) for x in impact["cascades_to"]] == [
        ("public.orders", 1),
        ("public.order_items", 2),
    ]
    assert [x["full_name"] for x in impact["blocked_by"]] == ["billing.invoices"]
    assert [(x["full_name"], x["via_column"]) for x in impact["nullifies"]] == [("billing.invoices", "reviewer_id")]

    # Chu trình CASCADE `cycle_a <-> cycle_b` phải dừng sạch không lặp vô hạn.
    usage_cyc = get_table_usage(store, root, "db:public.cycle_a")
    assert usage_cyc is not None
    assert [x["full_name"] for x in usage_cyc["delete_impact"]["cascades_to"]] == ["public.cycle_b"]

    # Đủ 6 luật chẩn đoán, cộng gợi ý chuẩn hoá 1NF (cột `payload` kiểu jsonb của `audit_nopk`).
    diags = get_db_diagnostics(store, root)
    rules_found = {d["rule"] for d in diags}
    assert rules_found == {
        "missing_fk_index",
        "deep_cascade_chain",
        "missing_primary_key",
        "unused_table",
        "fk_cycle",
        "schema_conflict",
        "non_atomic_column",
    }
    # `orders.customer_id` đã có index nên KHÔNG bị báo `missing_fk_index`; `order_items.order_id` bị báo.
    missing_idx_cols = {(d["table_id"], d.get("column_name")) for d in diags if d["rule"] == "missing_fk_index"}
    assert ("db:public.orders", "customer_id") not in missing_idx_cols
    assert ("db:public.order_items", "order_id") in missing_idx_cols

    # Kiểm lọc SourcePolicy (`keep_file`): chặn `db/billing.sql` -> ẩn `billing.invoices` và chặn truy vấn usage của nó.
    def keep(rel: str) -> bool:
        return rel != "db/billing.sql"
    filtered = get_db_schema(store, root, keep_file=keep)
    assert all(t["schema"] != "billing" for t in filtered["tables"])
    assert all(r["source_table_id"] != "db:billing.invoices" for r in filtered["relations"])
    with pytest.raises(ProtectedTableError):
        get_table_usage(store, root, "db:billing.invoices", keep_file=keep)


def test_offline_diagram_design_export_all_formats(tmp_path: Path, index_project):
    root = tmp_path / "exp_repo"
    (root / "db").mkdir(parents=True)
    (root / "db" / "schema.sql").write_text("-- placeholder\n", encoding="utf-8")
    (root / "db" / "billing.sql").write_text("-- placeholder\n", encoding="utf-8")
    store, _, _ = index_project(root)
    _seed_commerce_schema(store)
    schema = get_db_schema(store, root)

    out_dir = tmp_path / "exports"
    out_dir.mkdir()

    for theme, expected_accent in (("light", "#bf4520"), ("dark", "#f08a59")):
        res_html = export_db_schema(schema, "Commerce App", fmt="html", theme=theme, out_dir=out_dir)
        html_text = res_html["content"]
        assert len(res_html["files"]) == 1 and Path(res_html["files"][0]).is_file()
        # 100% offline: 0 Google Fonts, 0 <link>, 0 @import, 0 URL mạng ngoài (chỉ giữ xmlns SVG chuẩn)
        assert "fonts.googleapis.com" not in html_text
        assert "<link" not in html_text
        assert "@import" not in html_text
        assert "https://" not in html_text
        assert "http://" not in html_text.replace('xmlns="http://www.w3.org/2000/svg"', "")
        assert expected_accent in html_text
        assert "ON DELETE CASCADE" in html_text
        assert "ON DELETE RESTRICT" in html_text
        assert "ON DELETE SET NULL" in html_text
        assert "BILLING" in html_text
        assert "INDEXES" in html_text
        assert "rgba(" not in html_text
        assert "fill-opacity=" in html_text

        res_svg = export_db_schema(schema, "Commerce App", fmt="svg", theme=theme)
        svg_text = res_svg["content"]
        assert svg_text.startswith('<?xml version="1.0" encoding="UTF-8"?>')
        assert "rgba(" not in svg_text
        assert f'id="commerce-app-{theme}-arrow-accent"' in svg_text
        root_el = ET.fromstring(svg_text)
        assert root_el.tag.endswith("svg")

    res_mmd = export_db_schema(schema, "Commerce App", fmt="mermaid")
    assert res_mmd["content"].startswith("erDiagram")
    assert "ON DELETE CASCADE" in res_mmd["content"]

    res_sql = export_db_schema(schema, "Commerce App", fmt="sql")
    assert "CREATE TABLE public.orders" in res_sql["content"]
    assert "ON DELETE CASCADE" in res_sql["content"]
    assert "CREATE INDEX idx_orders_customer" in res_sql["content"]


def test_delete_impact_entries_carry_their_parent_table_and_action(tmp_path: Path, index_project):
    """Cây "Xoá dây chuyền" dựng từ `parent_id`: mỗi khoá ngoại chỉ có một bảng cha nên cây luôn xác định."""
    root = tmp_path / "impact_tree_repo"
    (root / "db").mkdir(parents=True)
    (root / "db" / "schema.sql").write_text("-- placeholder\n", encoding="utf-8")
    (root / "db" / "billing.sql").write_text("-- placeholder\n", encoding="utf-8")
    store, _, _ = index_project(root)
    _seed_commerce_schema(store)

    impact = get_table_usage(store, root, "db:public.customers")["delete_impact"]
    assert [(x["full_name"], x["parent_id"], x["on_delete"]) for x in impact["cascades_to"]] == [
        ("public.orders", "db:public.customers", "CASCADE"),
        ("public.order_items", "db:public.orders", "CASCADE"),
    ]
    # `billing.invoices.order_id` RESTRICT vào `orders` (bảng con của một nhánh CASCADE), không phải vào bảng gốc.
    assert [(x["full_name"], x["via_column"], x["parent_id"], x["on_delete"]) for x in impact["blocked_by"]] == [
        ("billing.invoices", "order_id", "db:public.orders", "RESTRICT")
    ]
    assert [(x["full_name"], x["via_column"], x["parent_id"], x["on_delete"]) for x in impact["nullifies"]] == [
        ("billing.invoices", "reviewer_id", "db:public.customers", "SET NULL")
    ]


def test_dependency_order_on_real_schema_agrees_with_fk_cycle_diagnostic(tmp_path: Path, index_project):
    root = tmp_path / "dependency_repo"
    (root / "db").mkdir(parents=True)
    (root / "db" / "schema.sql").write_text("-- placeholder\n", encoding="utf-8")
    (root / "db" / "billing.sql").write_text("-- placeholder\n", encoding="utf-8")
    store, _, _ = index_project(root)
    _seed_commerce_schema(store)

    order = build_dependency_order(get_db_schema(store, root))
    rank = {t["full_name"]: t["rank"] for t in order["tables"]}
    assert rank == {
        "public.audit_nopk": 0,
        "public.customers": 0,
        # Vòng cycle_a <-> cycle_b không phụ thuộc bảng nào ngoài vòng nên ở hạng 0.
        "public.cycle_a": 0,
        "public.cycle_b": 0,
        "public.orders": 1,
        "billing.invoices": 2,
        "public.order_items": 2,
    }
    # Hai thuật toán độc lập (Tarjan đệ quy của chẩn đoán, Tarjan lặp của góc nhìn) phải cho cùng các bảng trong vòng.
    cycle_tables = {
        t["full_name"]
        for cycle in order["cycles"]
        for t in order["tables"]
        if t["id"] in cycle
    }
    diagnosed = {
        part
        for d in get_db_diagnostics(store, root)
        if d["rule"] == "fk_cycle"
        for part in d["id"].removeprefix("diag:fk_cycle:").split(",")
    }
    assert cycle_tables == diagnosed == {"public.cycle_a", "public.cycle_b"}
