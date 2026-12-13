"""Gợi ý chuẩn hoá 1NF (PR-E): nhóm cột lặp và cột nhiều giá trị, mức `info`, không tính vào điểm advisor."""
from __future__ import annotations

from pathlib import Path

from nexgraph_engine.analysis.advisor import collect_advisor_signals
from nexgraph_engine.analysis.db.normalization import (
    NORMALIZATION_RULES,
    _non_atomic_columns,
    _repeating_groups,
    normalization_hints,
)
from nexgraph_engine.analysis.db.service import get_db_diagnostics
from nexgraph_engine.storage.store.db_store import DbColumnRecord, DbTableRecord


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
    assert {h["rule"] for h in hints} == NORMALIZATION_RULES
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
    assert set(found) == NORMALIZATION_RULES
    assert found["repeating_columns"]["table_id"] == "db:public.contacts"
    assert found["non_atomic_column"]["column_name"] == "prefs"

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
