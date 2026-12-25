"""Kiểm thử G026 C11 (`analysis/flows/motifs.py`): so chuỗi hành động dùng chung và điểm phân kỳ."""
from __future__ import annotations

from pathlib import Path

import pytest

from nexgraph_engine.analysis.flows.motifs import compare_flow_motifs, find_shared_motifs_for_flow
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.core.errors import ApiError

SCHEMA_SQL = """\
CREATE TABLE public.orders (
    id uuid PRIMARY KEY,
    status text NOT NULL
);
CREATE TABLE billing.orders (
    id uuid PRIMARY KEY,
    total int NOT NULL
);
CREATE TABLE public.audit_log (
    id uuid PRIMARY KEY,
    event text NOT NULL
);
"""

APP_PY = """\
from fastapi import FastAPI
from service import confirm_order_flow, view_order_flow, billing_read_flow

app = FastAPI()


@app.post('/orders/confirm')
def confirm_order(conn, oid):
    return confirm_order_flow(conn, oid)


@app.get('/orders/view')
def view_order(conn, oid):
    return view_order_flow(conn, oid)


@app.get('/billing/orders')
def view_billing_order(conn, oid):
    return billing_read_flow(conn, oid)
"""

SERVICE_PY = """\
from repo import read_public_order, update_public_order_status, insert_audit, read_billing_order
from utils.logger import log_step


def confirm_order_flow(conn, oid):
    log_step(oid)
    order = read_public_order(conn, oid)
    update_public_order_status(conn, oid)
    insert_audit(conn, oid)
    return order


def view_order_flow(conn, oid):
    log_step(oid)
    return read_public_order(conn, oid)


def billing_read_flow(conn, oid):
    return read_billing_order(conn, oid)
"""

REPO_PY = """\
def read_public_order(conn, oid):
    return conn.execute("SELECT id, status FROM public.orders WHERE id = ?", (oid,)).fetchall()


def update_public_order_status(conn, oid):
    conn.execute("UPDATE public.orders SET status = 'confirmed' WHERE id = ?", (oid,))


def insert_audit(conn, oid):
    conn.execute("INSERT INTO public.audit_log (id, event) VALUES (?, 'confirmed')", (oid,))


def read_billing_order(conn, oid):
    return conn.execute("SELECT id, total FROM billing.orders WHERE id = ?", (oid,)).fetchall()
"""

UTILS_LOGGER_PY = """\
def log_step(item):
    return str(item)
"""


def _build_motif_project(tmp_path: Path, index_project):
    root = tmp_path / "motif_app"
    for sub in ("db", "src/utils"):
        (root / sub).mkdir(parents=True)
    (root / "db" / "schema.sql").write_text(SCHEMA_SQL, encoding="utf-8")
    (root / "src" / "app.py").write_text(APP_PY, encoding="utf-8")
    (root / "src" / "service.py").write_text(SERVICE_PY, encoding="utf-8")
    (root / "src" / "repo.py").write_text(REPO_PY, encoding="utf-8")
    (root / "src" / "utils" / "logger.py").write_text(UTILS_LOGGER_PY, encoding="utf-8")
    store, res, _ = index_project(root)
    assert res.state == "hoan_tat"
    return store, root


def _flow_ids(store) -> dict[str, int]:
    rows = store.conn.execute("SELECT ma_luong, ten FROM luong").fetchall()
    return {str(r["ten"]): int(r["ma_luong"]) for r in rows}


def test_shared_read_diverges_at_write(tmp_path: Path, index_project):
    """Hai luồng cùng đọc `public.orders`; A đổi `status` và ghi `audit_log`, B chỉ đọc; không lẫn `billing.orders`."""
    store, root = _build_motif_project(tmp_path, index_project)
    ids = _flow_ids(store)
    calls_before = store.conn.execute("SELECT count(*) FROM canh WHERE loai_canh = 'CALLS'").fetchone()[0]

    res = compare_flow_motifs(
        store,
        ids["confirm_order"],
        ids["view_order"],
        root=root,
        exclude_utilities=True,
    )
    assert res["flow_a_name"] == "confirm_order"
    assert res["flow_b_name"] == "view_order"

    # Không tự tạo cạnh CALLS mới chỉ vì hai chuỗi giống nhau.
    calls_after = store.conn.execute("SELECT count(*) FROM canh WHERE loai_canh = 'CALLS'").fetchone()[0]
    assert calls_after == calls_before

    # Đoạn dùng chung dừng trước thao tác ghi, luôn mang cờ `inferred_similarity_only = True`.
    assert len(res["shared_subsequences"]) >= 1
    db_shared = [
        s for s in res["shared_subsequences"] if "db:public.orders" in s["shared_objects"]
    ]
    assert len(db_shared) == 1
    sub = db_shared[0]
    assert sub["inferred_similarity_only"] is True
    assert [st["op"] for st in sub["shared_steps"]] == ["read"]
    assert "db:billing.orders" not in sub["shared_objects"]
    assert all(st["object_id"] != "db:billing.orders" for st in res["steps_a"] + res["steps_b"])

    # Điểm phân kỳ đầu tiên chỉ đúng chỗ A đổi `status` trên `public.orders`, sau đó tới `audit_log`.
    first_div = res["first_divergence"]
    assert first_div is not None
    assert first_div["step_a"]["object_id"] == "db:public.orders"
    assert first_div["step_a"]["op"] == "update"
    assert first_div["step_b"] is None
    assert "status" in first_div["reason"]
    assert any(
        d["step_a"] and d["step_a"]["object_id"] == "db:public.audit_log" and d["step_a"]["op"] == "create"
        for d in res["divergences"]
    )


def test_label_rename_without_changing_id_does_not_split_or_merge(tmp_path: Path, index_project):
    """Đổi nhãn hiển thị của bảng không đổi định danh thì không tách đoạn chung, và không gộp hai schema."""
    store, root = _build_motif_project(tmp_path, index_project)
    ids = _flow_ids(store)

    # Đổi tên hiển thị `db_bang.ten_bang` của `public.orders` thành `DonHangHienThi` nhưng giữ nguyên `ten_day_du`.
    store.conn.execute("UPDATE db_bang SET ten_bang = 'DonHangHienThi' WHERE ten_day_du = 'public.orders'")
    same_schema = compare_flow_motifs(
        store, ids["confirm_order"], ids["view_order"], root=root, exclude_utilities=True
    )
    assert any("db:public.orders" in s["shared_objects"] for s in same_schema["shared_subsequences"])

    # Hai bảng cùng nhãn hiển thị (`orders`) ở hai schema khác nhau (`public.orders` vs `billing.orders`) KHÔNG được gộp.
    store.conn.execute("UPDATE db_bang SET ten_bang = 'orders' WHERE ten_day_du IN ('public.orders', 'billing.orders')")
    cross_schema = compare_flow_motifs(
        store, ids["view_order"], ids["view_billing_order"], root=root, exclude_utilities=True
    )
    assert cross_schema["shared_subsequences"] == []


def test_utility_filtering_caps_and_source_policy(tmp_path: Path, index_project):
    store, root = _build_motif_project(tmp_path, index_project)
    ids = _flow_ids(store)

    with_util = compare_flow_motifs(store, ids["confirm_order"], ids["view_order"], root=root, exclude_utilities=False)
    assert any(st["is_utility"] for st in with_util["steps_a"])

    no_util = compare_flow_motifs(store, ids["confirm_order"], ids["view_order"], root=root, exclude_utilities=True)
    assert all(not st["is_utility"] for st in no_util["steps_a"])

    # Giới hạn max_steps / max_pairs tránh bùng nổ tổ hợp.
    capped = compare_flow_motifs(
        store, ids["confirm_order"], ids["view_order"], root=root, max_steps=1, max_pairs=1
    )
    assert capped["truncated"] is True
    assert len(capped["steps_a"]) <= 1 and len(capped["steps_b"]) <= 1
    assert capped["limits"] == {"max_steps": 1, "max_pairs": 1}

    # SourcePolicy: ẩn bước ở tệp bị chặn; từ chối nếu entry của luồng bị chặn.
    (root / ".gitignore").write_text("src/repo.py\n", encoding="utf-8")
    policy = SourcePolicy(root, store.last_exclude())
    hidden_repo = compare_flow_motifs(store, ids["confirm_order"], ids["view_order"], root=root, source=policy)
    assert all("orders" not in str(st.get("object_id")) for st in hidden_repo["steps_a"])

    (root / ".gitignore").write_text("src/app.py\n", encoding="utf-8")
    policy_app = SourcePolicy(root, store.last_exclude())
    with pytest.raises(ApiError) as exc_info:
        compare_flow_motifs(store, ids["confirm_order"], ids["view_order"], root=root, source=policy_app)
    assert exc_info.value.code == "protected_source"

    with pytest.raises(ApiError):
        compare_flow_motifs(store, 999999, ids["view_order"], root=root)


def test_find_shared_motifs_for_flow_caps_candidate_pairs(tmp_path: Path, index_project):
    store, root = _build_motif_project(tmp_path, index_project)
    ids = _flow_ids(store)
    found = find_shared_motifs_for_flow(
        store,
        ids["confirm_order"],
        root=root,
        exclude_utilities=True,
        max_pairs=1,
    )
    assert found["flow_id"] == ids["confirm_order"]
    assert len(found["comparisons"]) <= 1
    assert found["limits"]["max_pairs"] == 1
