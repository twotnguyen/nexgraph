"""Kiểm thử góc nhìn "Phụ thuộc và thứ tự": hạng topo, thứ tự tạo/xoá, vòng khoá ngoại, fan-in/fan-out.

`build_dependency_order` là hàm thuần trên hợp đồng `DbSchemaGraph` nên test dựng thẳng dict hợp đồng; phần tích hợp với
engine thật (fixture thương mại, chẩn đoán `fk_cycle`, SourcePolicy, HTTP) nằm ở `test_db_analysis.py` và `test_api_db.py`.
"""
from __future__ import annotations

from typing import Any

from nexgraph_engine.analysis.db.dependency import build_dependency_order


def table(full_name: str, *, kind: str = "table") -> dict[str, Any]:
    schema, _, name = full_name.rpartition(".")
    return {
        "id": f"db:{full_name}",
        "schema": schema or "public",
        "name": name,
        "full_name": full_name,
        "kind": kind,
        "columns": [],
        "indexes": [],
    }


def fk(src: str, col: str, dst: str, *, on_delete: str = "NO ACTION") -> dict[str, Any]:
    return {
        "id": f"fk:{src}.{col}->{dst}.id",
        "source_table_id": f"db:{src}",
        "source_column_name": col,
        "target_table_id": f"db:{dst}",
        "target_column_name": "id",
        "constraint_name": None,
        "on_delete": on_delete,
    }


def schema_of(tables: list[dict[str, Any]], relations: list[dict[str, Any]], status: str = "ready") -> dict[str, Any]:
    return {"status": status, "schemas": ["public"], "tables": tables, "relations": relations}


def by_label(result: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {t["label"]: t for t in result["tables"]}


def labels(result: dict[str, Any], ids: list[str]) -> list[str]:
    names = {t["id"]: t["label"] for t in result["tables"]}
    return [names[i] for i in ids]


def shop() -> dict[str, Any]:
    """Cửa hàng nhỏ giống phác thảo trong plan: có tự tham chiếu (Category.parentID) và bảng phụ thuộc hai nhánh."""
    return schema_of(
        [table(n) for n in ("User", "Category", "Order", "Product", "ProductVariant", "OrderItem")],
        [
            fk("Category", "parentID", "Category"),
            fk("Order", "userID", "User"),
            fk("Product", "categoryID", "Category"),
            fk("ProductVariant", "productID", "Product", on_delete="RESTRICT"),
            fk("OrderItem", "orderID", "Order", on_delete="CASCADE"),
            fk("OrderItem", "variantID", "ProductVariant"),
        ],
    )


def test_rank_is_longest_path_from_tables_that_depend_on_nothing():
    result = build_dependency_order(shop())
    ranks = {label: row["rank"] for label, row in by_label(result).items()}
    # OrderItem phụ thuộc Order (hạng 1) và ProductVariant (hạng 2) nên lấy đường dài hơn: hạng 3, không phải 2.
    assert ranks == {"Category": 0, "User": 0, "Order": 1, "Product": 1, "ProductVariant": 2, "OrderItem": 3}
    assert [labels(result, rank) for rank in result["ranks"]] == [
        ["Category", "User"],
        ["Order", "Product"],
        ["ProductVariant"],
        ["OrderItem"],
    ]


def test_create_order_is_parents_first_and_drop_order_is_children_first():
    result = build_dependency_order(shop())
    assert labels(result, result["create_order"]) == ["Category", "User", "Order", "Product", "ProductVariant", "OrderItem"]
    assert labels(result, result["drop_order"]) == ["OrderItem", "ProductVariant", "Order", "Product", "Category", "User"]
    position = {t: i for i, t in enumerate(result["create_order"])}
    for edge in result["edges"]:
        # Mọi khoá ngoại: bảng cha (to) được tạo trước bảng con (from).
        assert position[edge["to"]] < position[edge["from"]]


def test_self_reference_is_not_a_cycle_and_does_not_change_rank():
    result = build_dependency_order(shop())
    category = by_label(result)["Category"]
    assert category["self_reference"] is True
    assert (category["in_cycle"], category["cycle"], category["rank"]) == (False, None, 0)
    assert result["cycles"] == []
    assert result["stats"]["self_references"] == 1
    assert all(e["from"] != e["to"] for e in result["edges"])


def test_fan_in_and_fan_out_count_distinct_other_tables():
    rows = by_label(build_dependency_order(shop()))
    assert (rows["User"]["fan_in"], rows["User"]["fan_out"]) == (1, 0)
    assert (rows["OrderItem"]["fan_in"], rows["OrderItem"]["fan_out"]) == (0, 2)
    # Category được Product tham chiếu và tự tham chiếu: tự thân không tính.
    assert (rows["Category"]["fan_in"], rows["Category"]["fan_out"]) == (1, 0)


def test_two_foreign_keys_between_one_pair_are_one_edge_and_count_once_in_fan_in():
    result = build_dependency_order(
        schema_of(
            [table("User"), table("Message")],
            [
                fk("Message", "receiverID", "User", on_delete="RESTRICT"),
                fk("Message", "senderID", "User", on_delete="CASCADE"),
                fk("Message", "senderID", "User", on_delete="CASCADE"),
            ],
        )
    )
    assert result["edges"] == [
        {
            "id": "dep:db:Message>db:User",
            "from": "db:Message",
            "to": "db:User",
            "columns": ["receiverID", "senderID"],
            # Hành vi mạnh nhất đứng đầu để góc nhìn tô đúng cạnh CASCADE.
            "on_delete": ["CASCADE", "RESTRICT"],
            "in_cycle": False,
        }
    ]
    assert by_label(result)["User"]["fan_in"] == 1
    assert result["stats"]["edges"] == 1


def test_foreign_key_cycle_shares_one_rank_and_is_reported():
    # E <- A -> B -> C -> A là vòng; D phụ thuộc vào vòng; A còn phụ thuộc E ngoài vòng.
    result = build_dependency_order(
        schema_of(
            [table(n) for n in "ABCDE"],
            [
                fk("A", "bID", "B"),
                fk("B", "cID", "C"),
                fk("C", "aID", "A"),
                fk("A", "eID", "E"),
                fk("D", "aID", "A"),
            ],
        )
    )
    rows = by_label(result)
    assert {n: rows[n]["rank"] for n in "ABCDE"} == {"E": 0, "A": 1, "B": 1, "C": 1, "D": 2}
    assert [labels(result, c) for c in result["cycles"]] == [["A", "B", "C"]]
    assert {n: (rows[n]["in_cycle"], rows[n]["cycle"]) for n in "ABCDE"} == {
        "A": (True, 0),
        "B": (True, 0),
        "C": (True, 0),
        "D": (False, None),
        "E": (False, None),
    }
    flagged = {(e["from"], e["to"]): e["in_cycle"] for e in result["edges"]}
    assert flagged == {
        ("db:A", "db:B"): True,
        ("db:B", "db:C"): True,
        ("db:C", "db:A"): True,
        ("db:A", "db:E"): False,
        ("db:D", "db:A"): False,
    }
    assert result["stats"]["cycles"] == 1


def test_independent_cycles_are_reported_separately_and_sorted():
    result = build_dependency_order(
        schema_of(
            [table(n) for n in ("Z1", "Z2", "A1", "A2")],
            [fk("Z1", "x", "Z2"), fk("Z2", "x", "Z1"), fk("A1", "x", "A2"), fk("A2", "x", "A1")],
        )
    )
    assert [labels(result, c) for c in result["cycles"]] == [["A1", "A2"], ["Z1", "Z2"]]
    rows = by_label(result)
    assert (rows["A1"]["cycle"], rows["Z1"]["cycle"]) == (0, 1)
    assert result["stats"]["ranks"] == 1


def test_views_do_not_take_part_in_the_order():
    result = build_dependency_order(
        schema_of(
            [table("User"), table("Order"), table("ActiveUsers", kind="view")],
            [fk("Order", "userID", "User"), fk("ActiveUsers", "userID", "User")],
        )
    )
    assert sorted(by_label(result)) == ["Order", "User"]
    assert by_label(result)["User"]["fan_in"] == 1
    assert result["stats"]["views_skipped"] == 1
    assert [e["from"] for e in result["edges"]] == ["db:Order"]


def test_foreign_keys_to_tables_missing_from_the_schema_are_ignored():
    # Bảng bị SourcePolicy chặn không có mặt trong `tables` nhưng khoá ngoại tới nó có thể còn sót: không được lộ và không được lỗi.
    result = build_dependency_order(
        schema_of([table("Order")], [fk("Order", "secretID", "Secret"), fk("Ghost", "orderID", "Order")])
    )
    assert result["edges"] == []
    assert (by_label(result)["Order"]["fan_in"], by_label(result)["Order"]["fan_out"]) == (0, 0)
    assert "Secret" not in str(result) and "Ghost" not in str(result)


def test_empty_and_status_are_passed_through():
    for status in ("empty", "needs_reindex"):
        result = build_dependency_order(schema_of([], [], status=status))
        assert result["status"] == status
        assert (result["tables"], result["edges"], result["ranks"], result["cycles"]) == ([], [], [], [])
        assert result["create_order"] == result["drop_order"] == []
        assert result["stats"] == {"tables": 0, "edges": 0, "ranks": 0, "cycles": 0, "self_references": 0, "views_skipped": 0}


def test_unknown_referential_action_does_not_break_the_view():
    result = build_dependency_order(
        schema_of([table("A"), table("B")], [fk("B", "aID", "A", on_delete="WEIRD"), fk("B", "a2ID", "A", on_delete="CASCADE")])
    )
    assert result["edges"][0]["on_delete"] == ["CASCADE", "WEIRD"]


def test_a_very_long_dependency_chain_does_not_overflow_the_stack():
    n = 3000
    tables = [table(f"T{i:04d}") for i in range(n)]
    relations = [fk(f"T{i:04d}", "parentID", f"T{i - 1:04d}") for i in range(1, n)]
    result = build_dependency_order(schema_of(tables, relations))
    assert result["stats"]["ranks"] == n
    assert by_label(result)["T2999"]["rank"] == n - 1
    assert result["cycles"] == []


def test_a_very_long_cycle_is_one_component():
    n = 2000
    tables = [table(f"T{i:04d}") for i in range(n)]
    relations = [fk(f"T{i:04d}", "nextID", f"T{(i + 1) % n:04d}") for i in range(n)]
    result = build_dependency_order(schema_of(tables, relations))
    assert [len(c) for c in result["cycles"]] == [n]
    assert result["stats"]["ranks"] == 1
