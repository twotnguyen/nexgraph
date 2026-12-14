"""DFD nhiều cấp (PR-G): mức 0 ngữ cảnh, mức 1 theo khối kiến trúc, mức 2 chia nhỏ một tiến trình thành các điểm vào."""
from __future__ import annotations

from pathlib import Path

import pytest

from nexgraph_engine.analysis.db.dfd import DATABASE_STORE_ID, SYSTEM_PROCESS_ID, build_dfd, build_dfd_process
from nexgraph_engine.analysis.export.db_flow_mermaid import export_flow_mermaid, render_dfd_mermaid

SCHEMA_SQL = """\
CREATE TABLE public.customers (id uuid PRIMARY KEY, total int);
CREATE TABLE public.orders (id uuid PRIMARY KEY, customer_id uuid REFERENCES public.customers(id));
CREATE TABLE public.audit_log (id uuid PRIMARY KEY);
"""

APP_PY = """\
from fastapi import FastAPI
from service import place_order_service, list_orders_service
from repo import find_orders

app = FastAPI()


@app.post("/orders")
def place_order(body):
    return place_order_service(body)


@app.get("/orders")
def list_orders():
    return list_orders_service()


@app.get("/export")
def export_orders():
    return find_orders(None)
"""

SERVICE_PY = """\
from repo import insert_order, bump_customer, find_orders


def place_order_service(body):
    insert_order(body)
    bump_customer(body)
    return body


def list_orders_service():
    return find_orders()
"""

REPO_PY = """\
def insert_order(conn, body):
    conn.execute("INSERT INTO orders (id, customer_id) VALUES (?, ?)", body)


def bump_customer(conn, body):
    conn.execute("UPDATE customers SET total = 1 WHERE id = ?", body)


def find_orders(conn):
    return conn.execute("SELECT id FROM orders").fetchall()
"""

# Một điểm vào ở thư mục khác, chỉ xoá `audit_log`: cho tiến trình thứ hai ở mức 1.
JOBS_PY = """\
from fastapi import FastAPI

jobs = FastAPI()


@jobs.delete("/audit")
def purge_audit():
    return purge_rows(None)


def purge_rows(conn):
    conn.execute("DELETE FROM audit_log")
"""


def _project(tmp_path: Path) -> Path:
    root = tmp_path / "shop"
    for sub in ("db", "src", "jobs"):
        (root / sub).mkdir(parents=True)
    (root / "db" / "schema.sql").write_text(SCHEMA_SQL, encoding="utf-8")
    (root / "src" / "app.py").write_text(APP_PY, encoding="utf-8")
    (root / "src" / "service.py").write_text(SERVICE_PY, encoding="utf-8")
    (root / "src" / "repo.py").write_text(REPO_PY, encoding="utf-8")
    (root / "jobs" / "purge.py").write_text(JOBS_PY, encoding="utf-8")
    return root


def test_level_one_is_the_default_and_keeps_its_shape(tmp_path: Path, index_project) -> None:
    root = _project(tmp_path)
    store, _, _ = index_project(root)
    dfd = build_dfd(store, root)

    assert dfd["level"] == 1 and dfd["parent"] is None
    assert {p["source"] for p in dfd["processes"]} <= {"block", "directory", "root"}
    assert all(p["file"] is None and p["line"] is None for p in dfd["processes"])
    assert {s["full_name"] for s in dfd["stores"]} == {"public.orders", "public.customers", "public.audit_log"}


def test_level_zero_collapses_to_one_system_and_one_database(tmp_path: Path, index_project) -> None:
    root = _project(tmp_path)
    store, _, _ = index_project(root)
    level1 = build_dfd(store, root)
    dfd = build_dfd(store, root, level=0)

    assert (dfd["level"], dfd["parent"], dfd["status"]) == (0, None, "ready")
    (system,) = dfd["processes"]
    assert (system["id"], system["label"], system["source"]) == (SYSTEM_PROCESS_ID, "", "system")
    assert system["flows"] == level1["stats"]["flows_with_access"] and system["tables"] == 3
    (database,) = dfd["stores"]
    assert (database["id"], database["kind"], database["full_name"]) == (DATABASE_STORE_ID, "database", "")
    # `stats.stores` vẫn là số bảng thật: giao diện viết "Cơ sở dữ liệu (3 bảng)".
    assert dfd["stats"]["stores"] == 3 and dfd["stats"]["processes"] == 1
    # Mọi tác nhân ngoài nối vào hệ thống với đúng số luồng của nó.
    assert {(e["from"], e["to"]): e["flows"] for e in dfd["entries"]} == {(x["id"], SYSTEM_PROCESS_ID): x["flows"] for x in dfd["externals"]}
    # Hướng đọc/ghi giữ nguyên, chữ cái gộp theo hướng; mỗi hướng một đường nối.
    edges = {f["direction"]: f for f in dfd["flows"]}
    assert set(edges) == {"read", "write"}
    assert edges["read"]["ops"] == ["R"] and edges["read"]["id"] == f"{SYSTEM_PROCESS_ID}>{DATABASE_STORE_ID}:read"
    assert edges["write"]["ops"] == ["C", "U", "D"]
    assert edges["read"]["flows"] == 2 and edges["write"]["flows"] == 2


def test_level_two_splits_one_process_into_its_entry_points(tmp_path: Path, index_project) -> None:
    root = _project(tmp_path)
    store, _, _ = index_project(root)
    level1 = build_dfd(store, root)
    parent = next(p for p in level1["processes"] if p["flows"] == 3)

    dfd = build_dfd_process(store, root, parent["id"])
    assert dfd is not None
    assert dfd["level"] == 2 and dfd["parent"] == {"id": parent["id"], "label": parent["label"], "source": parent["source"]}
    # Mỗi điểm vào là một tiến trình, kèm tệp và dòng để mở mã; xếp theo số bảng chạm rồi theo tên.
    assert [p["label"] for p in dfd["processes"]] == ["place_order", "export_orders", "list_orders"]
    assert {p["source"] for p in dfd["processes"]} == {"entry"}
    assert all(p["id"].startswith("proc:entry:") and p["flows"] == 1 for p in dfd["processes"])
    assert {p["file"] for p in dfd["processes"]} == {"src/app.py"} and all(p["line"] and p["line"] > 0 for p in dfd["processes"])
    assert [p["tables"] for p in dfd["processes"]] == [2, 1, 1]
    # Kho là các bảng mà những điểm vào đó chạm; tiến trình khác (jobs) và bảng của nó không lẫn vào.
    assert {s["full_name"] for s in dfd["stores"]} == {"public.orders", "public.customers"}
    assert dfd["stats"]["flows_with_access"] == 3 and dfd["stats"]["stores"] == 2
    by_label = {p["label"]: p["id"] for p in dfd["processes"]}
    edges = {(f["process"], f["store"], f["direction"]): f["ops"] for f in dfd["flows"]}
    assert edges == {
        (by_label["place_order"], "db:public.orders", "write"): ["C"],
        (by_label["place_order"], "db:public.customers", "write"): ["U"],
        (by_label["list_orders"], "db:public.orders", "read"): ["R"],
        (by_label["export_orders"], "db:public.orders", "read"): ["R"],
    }
    assert {(e["from"], e["to"]) for e in dfd["entries"]} == {("ext:route", pid) for pid in by_label.values()}


def test_level_two_of_the_other_process_does_not_mix_with_the_first(tmp_path: Path, index_project) -> None:
    root = _project(tmp_path)
    store, _, _ = index_project(root)
    level1 = build_dfd(store, root)
    other = next(p for p in level1["processes"] if p["flows"] != 3)

    dfd = build_dfd_process(store, root, other["id"])
    assert dfd is not None and dfd["level"] == 2
    assert {s["full_name"] for s in dfd["stores"]} == {"public.audit_log"}
    assert all(p["file"] == "jobs/purge.py" for p in dfd["processes"])


def test_level_two_of_an_unknown_or_blocked_process_is_none(tmp_path: Path, index_project) -> None:
    root = _project(tmp_path)
    store, _, _ = index_project(root)
    parent = next(p for p in build_dfd(store, root)["processes"] if p["flows"] == 3)

    assert build_dfd_process(store, root, "proc:block:nope") is None
    assert build_dfd_process(store, root, "") is None
    # SourcePolicy: chặn `src/repo.py` (nơi duy nhất chạm bảng) thì tiến trình không còn truy cập nào để chia nhỏ.
    assert build_dfd_process(store, root, parent["id"], keep_file=lambda rel: rel != "src/repo.py") is None


def test_levels_zero_and_one_respect_the_source_policy(tmp_path: Path, index_project) -> None:
    root = _project(tmp_path)
    store, _, _ = index_project(root)

    def keep(rel: str) -> bool:
        return not rel.startswith("db/")  # bảng định nghĩa ở `db/` bị chặn: không còn kho nào

    for level in (0, 1):
        assert build_dfd(store, root, keep_file=keep, level=level)["status"] == "empty"


def test_only_levels_zero_and_one_are_built_without_a_process(tmp_path: Path, index_project) -> None:
    root = _project(tmp_path)
    store, _, _ = index_project(root)
    with pytest.raises(ValueError):
        build_dfd(store, root, level=2)


def test_empty_project_is_empty_at_level_zero_too(tmp_path: Path, index_project) -> None:
    root = tmp_path / "bare"
    root.mkdir()
    (root / "util.py").write_text("def helper():\n    return 1\n", encoding="utf-8")
    store, _, _ = index_project(root)
    dfd = build_dfd(store, root, level=0)

    assert dfd["status"] == "empty" and dfd["processes"] == [] and dfd["stores"] == []
    assert dfd["stats"]["stores"] == 0


# ---- Mermaid và tên tệp ---------------------------------------------------------------------------------------------


def test_level_zero_mermaid_names_the_system_and_counts_the_tables(tmp_path: Path, index_project) -> None:
    root = _project(tmp_path)
    store, _, _ = index_project(root)
    vi = render_dfd_mermaid(build_dfd(store, root, level=0))
    en = render_dfd_mermaid(build_dfd(store, root, level=0), lang="en")

    assert "mức 0" in vi and 'P0(["Hệ thống"])' in vi and 'S0[("Cơ sở dữ liệu (3 bảng)")]' in vi
    assert "level 0" in en and 'P0(["System"])' in en and 'S0[("Database (3 tables)")]' in en
    assert 'S0 -->|"read (R)"| P0' in en and 'S0 -->|"đọc (R)"| P0' in vi
    assert "E0 --> P0" in en


def test_level_two_mermaid_names_the_parent_and_each_entry_point(tmp_path: Path, index_project) -> None:
    root = _project(tmp_path)
    store, _, _ = index_project(root)
    parent = next(p for p in build_dfd(store, root)["processes"] if p["flows"] == 3)
    dfd = build_dfd_process(store, root, parent["id"])
    assert dfd is not None
    text = render_dfd_mermaid(dfd, lang="en")

    # Dòng chú thích được làm sạch như mọi nhãn: dấu nháy kép thành thực thể `#34;`.
    assert f"level 2 data flow diagram of #34;{parent['label']}#34;" in text.splitlines()[1]
    assert '(["place_order"])' in text and '(["list_orders"])' in text and '(["export_orders"])' in text
    # Nhãn từ mã nguồn vẫn được làm sạch ở mức 2.
    evil = {**dfd, "processes": [{**dfd["processes"][0], "label": 'a"b;c'}, *dfd["processes"][1:]]}
    assert 'a#34;b#59;c' in render_dfd_mermaid(evil)


def test_export_file_name_carries_the_level(tmp_path: Path) -> None:
    out = tmp_path / "out"
    out.mkdir()
    names = {
        variant: Path(export_flow_mermaid("flowchart LR\n", "My Shop", kind="mermaid-dfd", tables=1, out_dir=out, variant=variant)["path"]).name
        for variant in ("", "level0", "level2-orders")
    }

    assert names == {"": "my-shop-dfd.mmd", "level0": "my-shop-dfd-level0.mmd", "level2-orders": "my-shop-dfd-level2-orders.mmd"}
