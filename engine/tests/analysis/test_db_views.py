"""Kiểm thử các góc nhìn tài liệu của thẻ Cơ sở dữ liệu: ERD khái niệm (bản số, bảng trung gian) và Từ điển dữ liệu.

Hai hàm xây dựng là hàm thuần trên hợp đồng `DbSchemaGraph` (kết quả `get_db_schema`) nên test dựng thẳng dict hợp đồng,
không cần chỉ mục dự án; phần tích hợp (SourcePolicy, HTTP) nằm ở `interfaces/test_api_db.py`.
"""
from __future__ import annotations

from typing import Any

from nexgraph_engine.analysis.db.conceptual import build_conceptual_model
from nexgraph_engine.analysis.db.dictionary import build_data_dictionary
from nexgraph_engine.analysis.export.db_docs import render_db_markdown
from nexgraph_engine.analysis.export.db_html import export_db_schema


def col(
    name: str,
    data_type: str = "text",
    *,
    pk: bool = False,
    fk: bool = False,
    unique: bool = False,
    nullable: bool | None = None,
    default: str | None = None,
) -> dict[str, Any]:
    return {
        "name": name,
        "data_type": data_type,
        "is_pk": pk,
        "is_fk": fk,
        "is_unique": unique,
        # Khoá chính mặc định NOT NULL; các cột còn lại mặc định cho phép NULL như `DbColumnRecord`.
        "is_nullable": (not pk) if nullable is None else nullable,
        "default_value": default,
    }


def table(
    full_name: str,
    columns: list[dict[str, Any]],
    *,
    kind: str = "table",
    indexes: list[dict[str, Any]] | None = None,
    description: str | None = None,
) -> dict[str, Any]:
    schema, _, name = full_name.rpartition(".")
    cols = [{**c, "id": f"db:{full_name}.{c['name']}", "order": i} for i, c in enumerate(columns)]
    return {
        "id": f"db:{full_name}",
        "node_id": None,
        "schema": schema or "public",
        "name": name,
        "full_name": full_name,
        "kind": kind,
        "source": "sql",
        "file": "db/schema.sql",
        "line_start": 1,
        "line_end": 2,
        "description": description,
        "columns": cols,
        "indexes": indexes or [],
        "has_cascade_in": False,
    }


def fk(
    src: str,
    src_col: str,
    dst: str,
    dst_col: str = "id",
    *,
    on_delete: str = "NO ACTION",
    constraint: str | None = None,
) -> dict[str, Any]:
    return {
        "id": f"fk:{src}.{src_col}->{dst}.{dst_col}",
        "source_table_id": f"db:{src}",
        "source_column_id": f"db:{src}.{src_col}",
        "source_column_name": src_col,
        "target_table_id": f"db:{dst}",
        "target_column_id": f"db:{dst}.{dst_col}",
        "target_column_name": dst_col,
        "constraint_name": constraint,
        "on_delete": on_delete,
        "on_update": "NO ACTION",
        "file": "db/schema.sql",
        "line": 3,
    }


def schema_of(tables: list[dict[str, Any]], relations: list[dict[str, Any]], status: str = "ready") -> dict[str, Any]:
    return {"status": status, "schemas": ["public"], "tables": tables, "relations": relations, "stats": {}}


def _shop() -> dict[str, Any]:
    """User 1-N Order, Order N-N Product (qua ProductCategory kiểu trung gian), OrderItem có cột riêng."""
    tables = [
        table("public.User", [col("id", pk=True), col("email", unique=True, nullable=False)]),
        table(
            "public.Order",
            [col("id", pk=True), col("userID", fk=True, nullable=False), col("couponID", fk=True), col("status")],
        ),
        table("public.Coupon", [col("id", pk=True), col("code")]),
        table("public.Product", [col("id", pk=True), col("name")]),
        table("public.Category", [col("id", pk=True), col("name")]),
        table(
            "public.ProductCategory",
            [col("productID", fk=True, nullable=False), col("categoryID", fk=True, nullable=False)],
        ),
        table(
            "public.OrderItem",
            [
                col("id", pk=True),
                col("orderID", fk=True, nullable=False),
                col("productID", fk=True, nullable=False),
                col("quantity", "int", nullable=False),
            ],
        ),
    ]
    rels = [
        fk("public.Order", "userID", "public.User", on_delete="RESTRICT"),
        fk("public.Order", "couponID", "public.Coupon", on_delete="SET NULL"),
        fk("public.ProductCategory", "productID", "public.Product", on_delete="CASCADE"),
        fk("public.ProductCategory", "categoryID", "public.Category", on_delete="CASCADE"),
        fk("public.OrderItem", "orderID", "public.Order", on_delete="CASCADE"),
        fk("public.OrderItem", "productID", "public.Product"),
    ]
    return schema_of(tables, rels)


def _rel(model: dict[str, Any], src: str, dst: str) -> list[dict[str, Any]]:
    return [r for r in model["relationships"] if r["from"] == f"db:{src}" and r["to"] == f"db:{dst}"]


# --------------------------------------------------------------------------------------------------
# ERD khái niệm: bản số
# --------------------------------------------------------------------------------------------------


def test_not_null_fk_is_exactly_one_parent_and_nullable_fk_is_optional():
    model = build_conceptual_model(_shop())
    (order_user,) = _rel(model, "public.Order", "public.User")
    # Mỗi Order có đúng 1 User; một User có 0..* Order.
    assert order_user["from_card"] == "0..*"
    assert order_user["to_card"] == "1..1"
    assert order_user["kind"] == "one_to_many"
    assert order_user["via"] == "userID"
    assert order_user["inferred"] is False

    (order_coupon,) = _rel(model, "public.Order", "public.Coupon")
    assert order_coupon["to_card"] == "0..1"
    assert order_coupon["from_card"] == "0..*"


def test_unique_fk_column_or_whole_primary_key_makes_one_to_one():
    tables = [
        table("public.User", [col("id", pk=True)]),
        table("public.Profile", [col("id", pk=True), col("userID", fk=True, unique=True, nullable=False)]),
        table("public.Passport", [col("userID", fk=True, pk=True)]),
        # Khoá chính ghép chứa FK: một User vẫn có nhiều dòng -> không phải 1-1 (cột `role` giữ nó là thực thể).
        table("public.Membership", [col("userID", fk=True, pk=True), col("clubID", pk=True), col("role")]),
        table("public.Club", [col("id", pk=True)]),
    ]
    rels = [
        fk("public.Profile", "userID", "public.User"),
        fk("public.Passport", "userID", "public.User"),
        fk("public.Membership", "userID", "public.User"),
        fk("public.Membership", "clubID", "public.Club"),
    ]
    model = build_conceptual_model(schema_of(tables, rels))

    (profile,) = _rel(model, "public.Profile", "public.User")
    assert (profile["from_card"], profile["to_card"], profile["kind"]) == ("0..1", "1..1", "one_to_one")
    (passport,) = _rel(model, "public.Passport", "public.User")
    assert passport["kind"] == "one_to_one"
    (membership,) = _rel(model, "public.Membership", "public.User")
    assert (membership["from_card"], membership["kind"]) == ("0..*", "one_to_many")


def test_unique_index_on_exactly_the_fk_columns_makes_one_to_one():
    tables = [
        table("public.User", [col("id", pk=True)]),
        table(
            "public.Wallet",
            [col("id", pk=True), col("userID", fk=True, nullable=False)],
            indexes=[{"name": "uq_wallet_user", "columns": ["userID"], "is_unique": True}],
        ),
        table(
            "public.Device",
            [col("id", pk=True), col("userID", fk=True, nullable=False), col("kind")],
            # Chỉ mục duy nhất trên (userID, kind) không đủ để nói 1-1 với User.
            indexes=[{"name": "uq_device", "columns": ["userID", "kind"], "is_unique": True}],
        ),
    ]
    rels = [fk("public.Wallet", "userID", "public.User"), fk("public.Device", "userID", "public.User")]
    model = build_conceptual_model(schema_of(tables, rels))
    assert _rel(model, "public.Wallet", "public.User")[0]["kind"] == "one_to_one"
    assert _rel(model, "public.Device", "public.User")[0]["kind"] == "one_to_many"


def test_composite_foreign_key_is_one_relationship_not_one_per_column():
    tables = [
        table("public.Branch", [col("bank", pk=True), col("code", pk=True)]),
        table(
            "public.Account",
            [col("id", pk=True), col("bank", fk=True, nullable=False), col("branch", fk=True, nullable=False)],
        ),
    ]
    rels = [
        fk("public.Account", "bank", "public.Branch", "bank", constraint="fk_account_branch"),
        fk("public.Account", "branch", "public.Branch", "code", constraint="fk_account_branch"),
    ]
    model = build_conceptual_model(schema_of(tables, rels))
    (only,) = _rel(model, "public.Account", "public.Branch")
    assert only["via"] == "bank, branch"
    assert only["to_card"] == "1..1"


def test_composite_foreign_key_is_optional_when_any_column_is_nullable():
    tables = [
        table("public.Branch", [col("bank", pk=True), col("code", pk=True)]),
        table(
            "public.Account",
            [col("id", pk=True), col("bank", fk=True, nullable=False), col("branch", fk=True, nullable=True)],
        ),
    ]
    rels = [
        fk("public.Account", "bank", "public.Branch", "bank", constraint="fk_x"),
        fk("public.Account", "branch", "public.Branch", "code", constraint="fk_x"),
    ]
    (only,) = _rel(build_conceptual_model(schema_of(tables, rels)), "public.Account", "public.Branch")
    assert only["to_card"] == "0..1"


def test_two_foreign_keys_between_the_same_tables_keep_distinct_relationships():
    tables = [
        table("public.User", [col("id", pk=True)]),
        table(
            "public.Message",
            [col("id", pk=True), col("senderID", fk=True, nullable=False), col("receiverID", fk=True, nullable=False)],
        ),
    ]
    rels = [fk("public.Message", "senderID", "public.User"), fk("public.Message", "receiverID", "public.User")]
    model = build_conceptual_model(schema_of(tables, rels))
    both = _rel(model, "public.Message", "public.User")
    assert {r["via"] for r in both} == {"senderID", "receiverID"}
    assert len({r["id"] for r in model["relationships"]}) == len(model["relationships"])


def test_self_reference_is_flagged_and_never_a_junction():
    tables = [table("public.Category", [col("id", pk=True), col("parentID", fk=True)])]
    model = build_conceptual_model(schema_of(tables, [fk("public.Category", "parentID", "public.Category")]))
    (rel,) = model["relationships"]
    assert rel["self_reference"] is True
    assert rel["to_card"] == "0..1"
    assert model["junctions"] == []
    assert [e["id"] for e in model["entities"]] == ["db:public.Category"]


# --------------------------------------------------------------------------------------------------
# ERD khái niệm: bảng trung gian
# --------------------------------------------------------------------------------------------------


def test_pure_join_table_collapses_into_one_many_to_many_relationship():
    model = build_conceptual_model(_shop())
    assert [j["table"] for j in model["junctions"]] == ["db:public.ProductCategory"]
    junction = model["junctions"][0]
    assert junction["joins"] == ["db:public.Product", "db:public.Category"]
    assert junction["via"] == ["productID", "categoryID"]

    ids = {e["id"] for e in model["entities"]}
    assert "db:public.ProductCategory" not in ids
    assert {"db:public.Product", "db:public.Category"} <= ids
    # Hai FK của bảng trung gian không còn là quan hệ riêng.
    assert not [r for r in model["relationships"] if "db:public.ProductCategory" in (r["from"], r["to"])]

    (nn,) = _rel(model, "public.Product", "public.Category")
    assert nn["kind"] == "many_to_many"
    assert (nn["from_card"], nn["to_card"]) == ("0..*", "0..*")
    assert nn["junction"] == "db:public.ProductCategory"
    assert nn["via"] == "ProductCategory"
    assert nn["inferred"] is True


def test_audit_columns_and_a_surrogate_id_do_not_stop_a_join_table():
    tables = [
        table("public.Role", [col("id", pk=True)]),
        table("public.Permission", [col("id", pk=True)]),
        table(
            "public.RolePermission",
            [
                col("id", pk=True),
                col("roleID", fk=True, nullable=False),
                col("permissionID", fk=True, nullable=False),
                col("createdAt", "timestamp"),
                col("created_by"),
                col("Updated_At", "timestamp"),
                col("deletedAt", "timestamp"),
            ],
        ),
    ]
    rels = [fk("public.RolePermission", "roleID", "public.Role"), fk("public.RolePermission", "permissionID", "public.Permission")]
    model = build_conceptual_model(schema_of(tables, rels))
    assert [j["table"] for j in model["junctions"]] == ["db:public.RolePermission"]


def test_table_with_its_own_business_column_stays_an_entity():
    model = build_conceptual_model(_shop())
    assert "db:public.OrderItem" in {e["id"] for e in model["entities"]}
    assert len(_rel(model, "public.OrderItem", "public.Order")) == 1
    assert len(_rel(model, "public.OrderItem", "public.Product")) == 1


def test_three_foreign_keys_is_not_a_junction():
    tables = [
        table("public.A", [col("id", pk=True)]),
        table("public.B", [col("id", pk=True)]),
        table("public.C", [col("id", pk=True)]),
        table(
            "public.Link",
            [col("aID", fk=True, nullable=False), col("bID", fk=True, nullable=False), col("cID", fk=True, nullable=False)],
        ),
    ]
    rels = [fk("public.Link", "aID", "public.A"), fk("public.Link", "bID", "public.B"), fk("public.Link", "cID", "public.C")]
    model = build_conceptual_model(schema_of(tables, rels))
    assert model["junctions"] == []
    assert "db:public.Link" in {e["id"] for e in model["entities"]}


def test_two_foreign_keys_to_the_same_table_is_not_a_junction():
    tables = [
        table("public.User", [col("id", pk=True)]),
        table("public.Friendship", [col("aID", fk=True, nullable=False), col("bID", fk=True, nullable=False)]),
    ]
    rels = [fk("public.Friendship", "aID", "public.User"), fk("public.Friendship", "bID", "public.User")]
    model = build_conceptual_model(schema_of(tables, rels))
    assert model["junctions"] == []


def test_join_table_that_other_tables_reference_or_with_nullable_fk_stays_an_entity():
    tables = [
        table("public.A", [col("id", pk=True)]),
        table("public.B", [col("id", pk=True)]),
        table("public.AB", [col("aID", fk=True, pk=True), col("bID", fk=True, pk=True)]),
        # Bảng khác tham chiếu AB -> nếu gộp thành N-N thì mất cạnh này.
        table("public.AuditAB", [col("id", pk=True), col("abA", fk=True)]),
        table("public.C", [col("id", pk=True)]),
        table("public.D", [col("id", pk=True)]),
        table("public.CD", [col("cID", fk=True, nullable=False), col("dID", fk=True, nullable=True)]),
    ]
    rels = [
        fk("public.AB", "aID", "public.A"),
        fk("public.AB", "bID", "public.B"),
        fk("public.AuditAB", "abA", "public.AB", "aID"),
        fk("public.CD", "cID", "public.C"),
        fk("public.CD", "dID", "public.D"),
    ]
    model = build_conceptual_model(schema_of(tables, rels))
    assert model["junctions"] == []
    assert {"db:public.AB", "db:public.CD"} <= {e["id"] for e in model["entities"]}


# --------------------------------------------------------------------------------------------------
# ERD khái niệm: thực thể, thống kê, trạng thái rỗng
# --------------------------------------------------------------------------------------------------


def test_entities_expose_keys_and_non_key_attributes_without_foreign_key_columns():
    model = build_conceptual_model(_shop())
    order = next(e for e in model["entities"] if e["id"] == "db:public.Order")
    assert order["label"] == "Order"
    assert order["schema"] == "public"
    assert order["key"] == ["id"]
    # userID/couponID là khoá ngoại: thể hiện bằng quan hệ, không lặp thành thuộc tính.
    assert order["attributes"] == ["status"]


def test_views_become_entities_without_keys():
    tables = [table("public.v_sales", [col("total")], kind="view")]
    model = build_conceptual_model(schema_of(tables, []))
    (entity,) = model["entities"]
    assert entity["kind"] == "view"
    assert entity["key"] == []


def test_stats_count_what_is_drawn():
    model = build_conceptual_model(_shop())
    assert model["stats"] == {
        "entities": 6,  # 7 bảng, trừ 1 bảng trung gian
        "relationships": 5,  # Order-User, Order-Coupon, OrderItem-Order, OrderItem-Product và 1 quan hệ N-N
        "junctions": 1,
        "inferred": 1,
    }


def test_empty_schema_passes_status_through_without_error():
    for status in ("empty", "needs_reindex"):
        model = build_conceptual_model(schema_of([], [], status=status))
        assert model["status"] == status
        assert model["entities"] == [] and model["relationships"] == [] and model["junctions"] == []


def test_result_is_deterministic():
    assert build_conceptual_model(_shop()) == build_conceptual_model(_shop())


# --------------------------------------------------------------------------------------------------
# Từ điển dữ liệu
# --------------------------------------------------------------------------------------------------


def test_data_dictionary_resolves_keys_references_and_reverse_references():
    dictionary = build_data_dictionary(_shop())
    assert dictionary["status"] == "ready"
    by_id = {t["id"]: t for t in dictionary["tables"]}

    order = by_id["db:public.Order"]
    assert order["primary_key"] == ["id"]
    cols = {c["name"]: c for c in order["columns"]}
    assert cols["id"]["key"] == "PK"
    assert cols["userID"]["key"] == "FK"
    assert cols["userID"]["references"] == {
        "table_id": "db:public.User",
        "table": "User",
        "column": "id",
        "on_delete": "RESTRICT",
    }
    assert cols["couponID"]["references"]["on_delete"] == "SET NULL"
    assert cols["status"]["key"] == "" and cols["status"]["references"] is None

    # Bảng bị tham chiếu liệt kê ngược để người đọc thấy ai phụ thuộc vào nó.
    user = by_id["db:public.User"]
    assert user["referenced_by"] == [{"table_id": "db:public.Order", "table": "Order", "column": "userID", "on_delete": "RESTRICT"}]
    assert order["foreign_key_count"] == 2


def test_data_dictionary_labels_columns_that_are_both_primary_and_foreign_key():
    tables = [
        table("public.User", [col("id", pk=True)]),
        table("public.Passport", [col("userID", fk=True, pk=True)]),
    ]
    dictionary = build_data_dictionary(schema_of(tables, [fk("public.Passport", "userID", "public.User")]))
    passport = next(t for t in dictionary["tables"] if t["name"] == "Passport")
    assert passport["columns"][0]["key"] == "PK, FK"


def test_data_dictionary_keeps_column_order_defaults_nullability_and_indexes():
    tables = [
        table(
            "public.Order",
            [col("id", "uuid", pk=True), col("status", "text", nullable=False, default="'pending'"), col("note")],
            indexes=[{"name": "idx_status", "columns": ["status"], "is_unique": False}],
            description="Đơn hàng",
        )
    ]
    (entry,) = build_data_dictionary(schema_of(tables, []))["tables"]
    assert [c["name"] for c in entry["columns"]] == ["id", "status", "note"]
    status = entry["columns"][1]
    assert status["nullable"] is False and status["default"] == "'pending'" and status["data_type"] == "text"
    assert entry["columns"][2]["nullable"] is True and entry["columns"][2]["default"] is None
    assert entry["indexes"] == [{"name": "idx_status", "columns": ["status"], "is_unique": False}]
    assert entry["description"] == "Đơn hàng"
    assert entry["source_file"] == "db/schema.sql"


def test_data_dictionary_on_empty_schema():
    out = build_data_dictionary(schema_of([], [], status="empty"))
    assert out["status"] == "empty" and out["tables"] == [] and out["stats"] == {"tables": 0, "columns": 0}


# --------------------------------------------------------------------------------------------------
# Xuất Markdown (Lược đồ quan hệ + Từ điển dữ liệu)
# --------------------------------------------------------------------------------------------------


def test_markdown_relational_schema_marks_keys_and_junction_tables():
    md = render_db_markdown(_shop(), "Shop", lang="vi")
    assert md.startswith("# ")
    assert "Shop" in md.splitlines()[0]
    # Khoá chính in đậm, khoá ngoại có #, vừa PK vừa FK thì cả hai.
    assert "Order(**id**, #userID, #couponID, status)" in md
    assert "OrderItem(**id**, #orderID, #productID, quantity)" in md
    line = next(l for l in md.splitlines() if l.startswith("- ProductCategory("))
    assert line.startswith("- ProductCategory(#productID, #categoryID)")
    assert "bảng trung gian" in line


def test_markdown_data_dictionary_has_a_row_per_column_and_escapes_pipes():
    tables = [
        table(
            "public.Odd",
            [col("id", pk=True), col("expr", "text", default="a | b\nc")],
            description="Dòng 1\nDòng 2",
        )
    ]
    md = render_db_markdown(schema_of(tables, []), "Demo", lang="vi")
    assert "### Odd" in md
    assert "| id | text | Không | PK |" in md
    assert "a \\| b c" in md  # dấu | được thoát, xuống dòng thành khoảng trắng
    assert "Dòng 1 Dòng 2" in md


def test_markdown_english_headings():
    md = render_db_markdown(_shop(), "Shop", lang="en")
    assert "Relational schema" in md and "Data dictionary" in md
    assert "junction table" in md
    assert "Lược đồ quan hệ" not in md


def test_markdown_for_empty_schema_still_renders_a_document():
    md = render_db_markdown(schema_of([], [], status="empty"), "Empty", lang="vi")
    assert md.startswith("# ") and "Không có bảng" in md


def test_export_db_schema_writes_markdown_file(tmp_path):
    res = export_db_schema(_shop(), "My Shop", fmt="markdown", out_dir=tmp_path, lang="vi")
    assert res["format"] == "markdown"
    path = tmp_path / "my-shop-db-schema.md"
    assert res["files"] == [str(path)] and path.is_file()
    assert path.read_text(encoding="utf-8") == res["content"]
    assert res["tables"] == 7
