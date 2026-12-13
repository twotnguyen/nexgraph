"""Gợi ý chuẩn hoá 1NF/2NF/3NF (PR-E, PR-G): nhóm cột lặp, cột nhiều giá trị, cột chép từ bảng đích khoá ngoại; mức `info`, không tính vào điểm advisor."""
from __future__ import annotations

from pathlib import Path

from nexgraph_engine.analysis.advisor import collect_advisor_signals
from nexgraph_engine.analysis.db.normalization import (
    NORMALIZATION_RULES,
    _non_atomic_columns,
    _repeating_groups,
    normalization_hints,
    platform_managed_schemas,
)
from nexgraph_engine.analysis.db.service import get_db_diagnostics
from nexgraph_engine.storage.store.db_store import DbColumnRecord, DbForeignKeyRecord, DbTableRecord


def _table(name: str, columns: list[tuple[str, str]], kind: str = "table") -> DbTableRecord:
    return DbTableRecord(
        schema="public",
        name=name,
        full_name=f"public.{name}",
        kind=kind,
        source="sql",
        file="db/schema.sql",
        line_start=3,
        columns=tuple(DbColumnRecord(n, t, order=i) for i, (n, t) in enumerate(columns)),
    )


def test_repeating_groups_need_two_distinct_numbers_and_a_real_base_name() -> None:
    users = _table(
        "users",
        [
            ("id", "uuid"),
            ("phone1", "text"),
            ("phone2", "text"),
            ("address_line_1", "text"),
            ("address_line_2", "text"),
            ("address_line_3", "text"),
            ("Email_1", "text"),
            ("email_2", "text"),
        ],
    )
    assert _repeating_groups(users) == [
        ("address_line", ["address_line_1", "address_line_2", "address_line_3"]),
        ("email", ["Email_1", "email_2"]),
        ("phone", ["phone1", "phone2"]),
    ]


def test_repeating_groups_ignore_lookalikes() -> None:
    lookalikes = _table(
        "digests",
        [
            ("sha256", "text"),  # số quá dài, không phải số thứ tự: hai thuật toán khác nhau, không phải nhóm lặp
            ("sha512", "text"),
            ("utf8", "text"),  # chỉ một cột
            ("a1", "text"),  # tên gốc quá ngắn
            ("a2", "text"),
            ("id1", "text"),
            ("id2", "text"),
            ("phone1", "text"),  # chỉ một cột của nhóm
            ("phone01", "text"),  # cùng số 1: vẫn chỉ một số thứ tự khác nhau
            ("level_one", "text"),
        ],
    )
    assert _repeating_groups(lookalikes) == []


def test_non_atomic_types_cover_json_arrays_and_sets_but_not_plain_text() -> None:
    events = _table(
        "events",
        [
            ("id", "uuid"),
            ("payload", "jsonb"),
            ("meta", "JSON"),
            ("tags", "text[]"),
            ("roles", "Array<String>"),
            ("flags", "simple-array"),
            ("opts", "SET('a','b')"),
            ("title", "varchar(80)"),
            ("body", "text"),
            ("settings", "unknown"),
            ("subset", "integer"),  # chứa chữ "set" nhưng không phải kiểu tập
        ],
    )
    assert _non_atomic_columns(events) == [
        ("payload", "jsonb"),
        ("meta", "JSON"),
        ("tags", "text[]"),
        ("roles", "Array<String>"),
        ("flags", "simple-array"),
        ("opts", "SET('a','b')"),
    ]


def test_hints_are_info_one_per_group_or_table_and_skip_views_and_collections() -> None:
    wide = _table(
        "contacts",
        [("id", "uuid"), ("phone1", "text"), ("phone2", "text"), ("tags", "text[]"), ("extra", "jsonb")],
    )
    hints = normalization_hints([wide, _table("v_wide", wide.columns and [(c.name, c.data_type) for c in wide.columns], "view"),
                                 _table("docs", [("a1", "jsonb"), ("a2", "jsonb")], "collection")])
    assert [h["id"] for h in hints] == [
        "diag:repeating_columns:public.contacts.phone",
        "diag:non_atomic_column:public.contacts",
    ]
    assert {h["severity"] for h in hints} == {"info"}
    assert {h["rule"] for h in hints} == {"repeating_columns", "non_atomic_column"}
    group, atomic = hints
    assert group["table_id"] == atomic["table_id"] == "db:public.contacts"
    assert group["column_name"] == "phone1" and "`phone1`, `phone2`" in group["detail"]
    assert atomic["column_name"] == "tags" and "`tags` (text[])" in atomic["detail"] and "`extra` (jsonb)" in atomic["detail"]
    assert "2 cột" in atomic["title"]
    assert group["file"] == "db/schema.sql" and group["line"] == 3
    # Nói rõ đây là gợi ý theo tên/kiểu cột, không phải lỗi.
    assert "không phải lỗi" in group["detail"] and "không phải lỗi" in atomic["detail"]


SCHEMA = """\
CREATE TABLE public.accounts (id uuid PRIMARY KEY, email text NOT NULL);
CREATE TABLE public.contacts (
    id uuid PRIMARY KEY,
    account_id uuid NOT NULL REFERENCES public.accounts(id),
    phone1 text,
    phone2 text,
    account_email text,
    prefs jsonb
);
CREATE INDEX contacts_account_idx ON public.contacts (account_id);
"""


def _project(tmp_path: Path) -> Path:
    root = tmp_path / "norm_app"
    (root / "db").mkdir(parents=True)
    (root / "db" / "schema.sql").write_text(SCHEMA, encoding="utf-8")
    return root


def test_diagnostics_report_hints_but_block_them_with_the_source_policy(tmp_path: Path, index_project) -> None:
    root = _project(tmp_path)
    store, _, _ = index_project(root)

    found = {d["rule"]: d for d in get_db_diagnostics(store, root) if d["rule"] in NORMALIZATION_RULES}
    assert set(found) == {"repeating_columns", "non_atomic_column", "transitive_dependency"}
    assert found["repeating_columns"]["table_id"] == "db:public.contacts"
    assert found["non_atomic_column"]["column_name"] == "prefs"
    assert found["transitive_dependency"]["table_id"] == "db:public.contacts"
    assert found["transitive_dependency"]["column_name"] == "account_email"

    hidden = get_db_diagnostics(store, root, keep_file=lambda rel: rel != "db/schema.sql")
    assert hidden == []


def test_advisor_does_not_count_normalization_hints_as_database_issues(tmp_path: Path, index_project) -> None:
    root = _project(tmp_path)
    store, _, _ = index_project(root)

    everything = get_db_diagnostics(store, root)
    teaching = [d for d in everything if d["rule"] in NORMALIZATION_RULES]
    assert teaching, "dự án mẫu phải có gợi ý chuẩn hoá để phép so sánh có nghĩa"

    signals = collect_advisor_signals(store, root, project_id="p", scope="all", lang="vi")
    assert signals["health"]["metrics"]["db_issues"] == len(everything) - len(teaching)
    assert not [d for d in signals["signals"]["db_diagnostics"] if d["rule"] in NORMALIZATION_RULES]


# ---- 2NF/3NF: bảng chép lại thuộc tính của bảng đích khoá ngoại -------------------------------------------------------


def _t(
    name: str,
    columns: list[str],
    *,
    pk: tuple[str, ...] = ("id",),
    fk: tuple[str, ...] = (),
    schema: str = "public",
    kind: str = "table",
) -> DbTableRecord:
    return DbTableRecord(
        schema=schema,
        name=name,
        full_name=f"{schema}.{name}",
        kind=kind,
        source="sql",
        file="db/schema.sql",
        line_start=5,
        columns=tuple(
            DbColumnRecord(c, "text", is_pk=c in pk, is_fk=c in fk, order=i) for i, c in enumerate(columns)
        ),
    )


def _fkey(source: str, column: str, target: str, schema: str = "public") -> DbForeignKeyRecord:
    return DbForeignKeyRecord(f"{schema}.{source}", column, f"{schema}.{target}", "id", file="db/schema.sql", line=9)


CUSTOMERS = _t("customers", ["id", "name", "email", "created_at"])


def _rules(hints: list[dict]) -> dict[str, dict]:
    return {h["id"]: h for h in hints}


def test_transitive_dependency_needs_a_foreign_key_and_a_matching_column() -> None:
    orders = _t(
        "orders",
        ["id", "customer_id", "customer_name", "customer_email", "total"],
        fk=("customer_id",),
    )
    hints = normalization_hints([orders, CUSTOMERS], [_fkey("orders", "customer_id", "customers")])

    assert [h["rule"] for h in hints] == ["transitive_dependency"]
    hint = hints[0]
    assert hint["id"] == "diag:transitive_dependency:public.orders.customer_id"
    assert hint["severity"] == "info" and hint["table_id"] == "db:public.orders"
    assert hint["column_name"] == "customer_name" and hint["file"] == "db/schema.sql" and hint["line"] == 9
    assert "2 thuộc tính của public.customers" in hint["title"]
    assert "`customer_name` (như `public.customers.name`)" in hint["detail"]
    assert "`customer_email` (như `public.customers.email`)" in hint["detail"]
    assert "3NF" in hint["detail"] and "không phải lỗi" in hint["detail"] and "bản sao chụp có chủ đích" in hint["detail"]
    assert "total" not in hint["detail"]


def test_partial_dependency_when_the_foreign_key_is_part_of_a_composite_key() -> None:
    items = _t(
        "order_items",
        ["order_id", "product_id", "product_name", "product_price", "quantity"],
        pk=("order_id", "product_id"),
        fk=("order_id", "product_id"),
    )
    products = _t("products", ["id", "name", "price"])
    orders = _t("orders", ["id", "note"])
    fks = [_fkey("order_items", "order_id", "orders"), _fkey("order_items", "product_id", "products")]
    hints = normalization_hints([items, products, orders], fks)

    assert [h["id"] for h in hints] == ["diag:partial_dependency:public.order_items.product_id"]
    assert hints[0]["rule"] == "partial_dependency" and "2NF" in hints[0]["detail"]
    assert "`order_id`, `product_id`" in hints[0]["detail"]  # nêu khoá chính ghép
    assert hints[0]["column_name"] == "product_name"


def test_surrogate_key_junction_is_transitive_not_partial() -> None:
    items = _t("order_items", ["id", "product_id", "product_name"], fk=("product_id",))
    products = _t("products", ["id", "name"])
    hints = normalization_hints([items, products], [_fkey("order_items", "product_id", "products")])

    assert [h["rule"] for h in hints] == ["transitive_dependency"]


def test_no_hint_without_both_pieces_of_evidence() -> None:
    fk = ("customer_id",)
    # Có khoá ngoại và tên cột có gốc, nhưng bảng đích không có cột \`name\`.
    no_target_column = _t("orders", ["id", "customer_id", "customer_name"], fk=fk)
    only_email = _t("customers", ["id", "email"])
    assert normalization_hints([no_target_column, only_email], [_fkey("orders", "customer_id", "customers")]) == []

    # Có cả hai bảng và cột trùng tên, nhưng không có khoá ngoại nối chúng.
    no_fk = _t("orders", ["id", "customer_id", "customer_name"])
    assert normalization_hints([no_fk, CUSTOMERS], []) == []

    # Chỉ giống tên: \`username\` không phải "user" + "name" (ranh giới từ), \`customer_created_at\` là cột kiểm toán chung.
    lookalike = _t("posts", ["id", "user_id", "username", "customer_id", "customer_created_at"], fk=("user_id", "customer_id"))
    users = _t("users", ["id", "name"])
    assert (
        normalization_hints(
            [lookalike, users, CUSTOMERS],
            [_fkey("posts", "user_id", "users"), _fkey("posts", "customer_id", "customers")],
        )
        == []
    )


def test_camel_case_columns_and_two_foreign_keys_to_the_same_table() -> None:
    messages = _t(
        "messages",
        ["id", "senderId", "senderName", "receiverId", "receiver_name", "body"],
        fk=("senderId", "receiverId"),
    )
    users = _t("users", ["id", "name"])
    fks = [_fkey("messages", "senderId", "users"), _fkey("messages", "receiverId", "users")]
    hints = _rules(normalization_hints([messages, users], fks))

    assert set(hints) == {
        "diag:transitive_dependency:public.messages.senderId",
        "diag:transitive_dependency:public.messages.receiverId",
    }
    assert hints["diag:transitive_dependency:public.messages.senderId"]["column_name"] == "senderName"
    assert hints["diag:transitive_dependency:public.messages.receiverId"]["column_name"] == "receiver_name"


def test_views_and_collections_do_not_get_dependency_hints() -> None:
    view = _t("orders_v", ["id", "customer_id", "customer_name"], fk=("customer_id",), kind="view")
    assert normalization_hints([view, CUSTOMERS], [_fkey("orders_v", "customer_id", "customers")]) == []


def test_hints_without_foreign_keys_stay_first_normal_form_only() -> None:
    orders = _t("orders", ["id", "customer_id", "customer_name"], fk=("customer_id",))
    assert normalization_hints([orders, CUSTOMERS]) == []


# ---- schema do nền tảng quản lý ----------------------------------------------------------------------------------------


def _jsonb(schema: str, name: str) -> DbTableRecord:
    """Bảng có một cột JSONB: luôn bị luật non_atomic_column gợi ý, nên dùng để thấy bảng nào bị bỏ qua."""
    return DbTableRecord(
        schema=schema,
        name=name,
        full_name=f"{schema}.{name}",
        kind="table",
        source="sql",
        file="db/schema.sql",
        line_start=1,
        columns=(DbColumnRecord("id", "uuid", order=0), DbColumnRecord("meta", "jsonb", order=1)),
    )


def test_platform_managed_schemas_are_skipped_but_the_users_own_are_not() -> None:
    supabase = [_jsonb("auth", n) for n in ("users", "sessions", "identities")]
    supabase += [_jsonb("storage", n) for n in ("buckets", "objects")]
    supabase += [_jsonb("supabase_migrations", "schema_migrations"), _jsonb("pgsodium", "key"), _jsonb("information_schema", "tables")]
    mine = [_jsonb("public", "profiles")]

    skipped = platform_managed_schemas(supabase + mine)
    assert skipped == {"auth", "storage", "supabase_migrations", "pgsodium", "information_schema"}
    assert [h["table_id"] for h in normalization_hints(supabase + mine)] == ["db:public.profiles"]


def test_a_generic_schema_name_needs_the_platform_signature_tables() -> None:
    # \`auth\` chỉ có một bảng \`users\`, không có bảng đặc trưng nào: đây là schema của chính người dùng, nên vẫn được gợi ý.
    own_auth = [_jsonb("auth", "users"), _jsonb("auth", "roles")]
    assert platform_managed_schemas(own_auth) == frozenset()
    assert {h["table_id"] for h in normalization_hints(own_auth)} == {"db:auth.users", "db:auth.roles"}

    # \`storage\` thiếu \`objects\`, \`vault\` thiếu \`secrets\`: cũng không coi là của nền tảng.
    assert platform_managed_schemas([_jsonb("storage", "buckets"), _jsonb("vault", "items")]) == frozenset()
    assert platform_managed_schemas([_jsonb("vault", "secrets"), _jsonb("realtime", "subscription")]) == {"vault", "realtime"}


def test_dependency_hints_skip_tables_in_platform_schemas() -> None:
    users = _t("users", ["id", "name"], schema="auth")
    sessions = _t("sessions", ["id", "user_id", "user_name"], fk=("user_id",), schema="auth")
    fks = [_fkey("sessions", "user_id", "users", schema="auth")]
    # \`auth\` với \`users\` + \`sessions\` có đủ chữ ký của nền tảng.
    assert normalization_hints([users, sessions], fks) == []


def test_foreign_key_outside_a_composite_key_is_transitive() -> None:
    lines = _t(
        "shipment_lines",
        ["shipment_id", "line_no", "customer_id", "customer_name"],
        pk=("shipment_id", "line_no"),
        fk=("customer_id",),
    )
    hints = normalization_hints([lines, CUSTOMERS], [_fkey("shipment_lines", "customer_id", "customers")])

    assert [h["rule"] for h in hints] == ["transitive_dependency"]


def test_the_same_foreign_key_listed_twice_gives_one_hint() -> None:
    orders = _t("orders", ["id", "customer_id", "customer_name"], fk=("customer_id",))
    twice = [_fkey("orders", "customer_id", "customers")] * 2

    assert len(normalization_hints([orders, CUSTOMERS], twice)) == 1
