"""Gợi ý cách sửa của chẩn đoán lược đồ: đúng cú pháp theo nguồn, và không sinh gợi ý từ tên không an toàn."""
from __future__ import annotations

from pathlib import Path

import pytest

from nexgraph_engine.analysis.db.fixes import missing_fk_index_fix, missing_primary_key_fix
from nexgraph_engine.analysis.db.service import get_db_diagnostics
from nexgraph_engine.storage.store.db_store import DbColumnRecord, DbTableRecord


def _table(name="orders", source="sql", file="db/schema.sql", columns=()) -> DbTableRecord:
    return DbTableRecord(
        schema="public", name=name, full_name=f"public.{name}", kind="table", source=source, file=file,
        columns=tuple(DbColumnRecord(name=c) for c in columns),
    )


@pytest.mark.parametrize(
    ("table", "column", "expected"),
    [
        (_table(), "user_id", ("sql", "CREATE INDEX idx_orders_user_id ON public.orders (user_id);")),
        (_table(name="Order"), "userID", ("sql", 'CREATE INDEX "idx_Order_userID" ON public."Order" ("userID");')),
        (_table(source="sqlite"), "user_id", ("sql", "CREATE INDEX idx_orders_user_id ON orders (user_id);")),
        (_table(source="prisma", file="schema.prisma"), "userID", ("prisma", "@@index([userID])")),
        (_table(file="prisma/migrations/2026_init/migration.sql"), "userID", ("prisma", "@@index([userID])")),
        (_table(source="orm", file="src/order.entity.ts"), "user_id", None),
        (_table(), "bad\nDROP TABLE users", None),
        (_table(source="prisma"), "x]) @@ignore", None),
    ],
)
def test_missing_fk_index_fix(table, column, expected):
    fix = missing_fk_index_fix(table, column)
    assert (None if fix is None else (fix["kind"], fix["snippet"])) == expected


def test_quote_in_identifier_stays_inside_the_identifier():
    fix = missing_fk_index_fix(_table(), 'a" ; DROP TABLE users; --')
    assert fix is not None
    assert '("a"" ; DROP TABLE users; --")' in fix["snippet"]


@pytest.mark.parametrize(
    ("table", "expected"),
    [
        (_table(columns=("name",)), "ALTER TABLE public.orders ADD COLUMN id BIGSERIAL PRIMARY KEY;"),
        (_table(columns=("ID", "name")), 'ALTER TABLE public.orders ADD PRIMARY KEY ("ID");'),
        (_table(source="prisma", columns=("name",)), "id String @id @default(cuid())"),
        (_table(source="sqlite", columns=("name",)), None),
        (_table(source="orm", columns=("name",)), None),
    ],
)
def test_missing_primary_key_fix(table, expected):
    fix = missing_primary_key_fix(table)
    assert (None if fix is None else fix["snippet"]) == expected


def test_diagnostics_carry_fix_only_for_fixable_rules(tmp_path: Path, index_project):
    root = tmp_path / "app"
    (root / "db").mkdir(parents=True)
    (root / "db" / "schema.sql").write_text(
        "CREATE TABLE users (id int PRIMARY KEY);\n"
        "CREATE TABLE orders (id int PRIMARY KEY, user_id int REFERENCES users(id));\n",
        encoding="utf-8",
    )
    store, _, _ = index_project(root)
    diags = get_db_diagnostics(store, root)
    by_rule = {d["rule"]: d for d in diags}
    assert by_rule["missing_fk_index"]["fix"] == {
        "kind": "sql", "snippet": "CREATE INDEX idx_orders_user_id ON public.orders (user_id);",
    }
    assert "fix" not in by_rule["unused_table"]
