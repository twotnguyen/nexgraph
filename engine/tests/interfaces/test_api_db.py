"""Kiểm thử API HTTP cho 4 endpoint `/v1/projects/{pid}/database/*`, `SourcePolicy` và `NEXGRAPH_EXPORT_ROOT`."""
from __future__ import annotations

from pathlib import Path


def _create_sample_project(root: Path) -> None:
    (root / "db").mkdir(parents=True)
    (root / "src").mkdir(parents=True)
    (root / ".gitignore").write_text("db/secret_schema.sql\n", encoding="utf-8")
    (root / "db" / "schema.sql").write_text(
        """
        CREATE TABLE public.customers (
            id uuid PRIMARY KEY,
            email text NOT NULL UNIQUE
        );
        CREATE TABLE public.orders (
            id uuid PRIMARY KEY,
            customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE RESTRICT
        );
        CREATE TABLE public.order_items (
            id uuid PRIMARY KEY,
            order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE
        );
        CREATE INDEX idx_orders_customer ON public.orders (customer_id);
        """,
        encoding="utf-8",
    )
    (root / "src" / "orders.py").write_text(
        """
def get_order_items(conn, oid):
    return conn.execute("SELECT id FROM order_items WHERE order_id = ?", (oid,)).fetchall()

def insert_order(conn, oid, cid):
    conn.execute("INSERT INTO orders (id, customer_id) VALUES (?, ?)", (oid, cid))
""",
        encoding="utf-8",
    )


def test_api_database_endpoints_and_export_root_guard(api, tmp_path: Path, monkeypatch):
    repo = tmp_path / "shop_api"
    _create_sample_project(repo)
    proj = api.open(repo)
    pid = proj["project_id"]
    assert api.index(pid)["state"] == "done"

    # 1. GET /database/schema
    r_schema = api.get(f"/v1/projects/{pid}/database/schema")
    assert r_schema.status_code == 200, r_schema.text
    schema = r_schema.json()
    assert schema["status"] == "ready"
    assert schema["stats"]["tables"] == 3
    assert schema["stats"]["foreign_keys"] == 2
    assert schema["stats"]["cascade_edges"] == 1

    # 2. GET /database/table/{table_id}/usage (cả dạng thường lẫn URL-encoded từ `encodeURIComponent`)
    r_usage = api.get(f"/v1/projects/{pid}/database/table/db:public.orders/usage")
    assert r_usage.status_code == 200, r_usage.text
    usage = r_usage.json()
    assert usage["table"]["full_name"] == "public.orders"
    assert any(w["label"] == "insert_order" for w in usage["writers"])
    assert [c["full_name"] for c in usage["delete_impact"]["cascades_to"]] == ["public.order_items"]

    r_usage_enc = api.get(f"/v1/projects/{pid}/database/table/db%3Apublic.orders/usage")
    assert r_usage_enc.status_code == 200, r_usage_enc.text
    assert r_usage_enc.json()["table"]["id"] == "db:public.orders"

    r_missing = api.get(f"/v1/projects/{pid}/database/table/db:public.nonexistent/usage")
    assert r_missing.status_code == 404
    assert r_missing.json()["error"]["code"] == "unknown_table"

    # 3. GET /database/diagnostics
    r_diag = api.get(f"/v1/projects/{pid}/database/diagnostics")
    assert r_diag.status_code == 200, r_diag.text
    diags = r_diag.json()
    assert any(d["rule"] == "missing_fk_index" and d["table_id"] == "db:public.order_items" for d in diags)

    # 4. POST /database/export-html (cả ghi ra thư mục và kiểm NEXGRAPH_EXPORT_ROOT)
    allowed_dir = tmp_path / "allowed_exports"
    allowed_dir.mkdir()
    outside_dir = tmp_path / "outside_exports"
    outside_dir.mkdir()
    monkeypatch.setenv("NEXGRAPH_EXPORT_ROOT", str(allowed_dir))

    r_exp = api.post(
        f"/v1/projects/{pid}/database/export-html",
        json={"format": "html", "theme": "light", "out_dir": str(allowed_dir)},
    )
    assert r_exp.status_code == 200, r_exp.text
    exp_body = r_exp.json()
    assert exp_body["format"] == "html" and len(exp_body["files"]) == 1
    assert exp_body["path"] == exp_body["files"][0]
    assert exp_body["bytes"] == len(exp_body["content"].encode("utf-8"))
    assert exp_body["tables"] == 3
    assert Path(exp_body["path"]).is_file()
    assert "fonts.googleapis.com" not in exp_body["content"]

    r_exp_bad = api.post(
        f"/v1/projects/{pid}/database/export-html",
        json={"format": "svg", "theme": "dark", "out_dir": str(outside_dir)},
    )
    assert r_exp_bad.status_code == 400
    assert r_exp_bad.json()["error"]["code"] == "bad_path"

    # Không truyền out_dir -> trả content trực tiếp không ghi tệp
    r_mmd = api.post(f"/v1/projects/{pid}/database/export-html", json={"format": "mermaid"})
    assert r_mmd.status_code == 200
    assert r_mmd.json()["files"] == [] and "erDiagram" in r_mmd.json()["content"]


def test_api_database_respects_source_policy_for_model_audience(api, tmp_path: Path):
    repo = tmp_path / "policy_repo"
    (repo / "db").mkdir(parents=True)
    (repo / "db" / "public.sql").write_text(
        "CREATE TABLE public.items (id uuid PRIMARY KEY);", encoding="utf-8"
    )
    (repo / "db" / "private_billing.sql").write_text(
        "CREATE TABLE billing.secrets (id uuid PRIMARY KEY, item_id uuid REFERENCES public.items(id) ON DELETE CASCADE);",
        encoding="utf-8",
    )
    proj = api.open(repo)
    pid = proj["project_id"]
    assert api.index(pid)["state"] == "done"

    # Thêm `.gitignore` sau khi index (giống kịch bản kiểm định SourcePolicy trên CSDL đã index sẵn).
    (repo / ".gitignore").write_text("db/private_billing.sql\n", encoding="utf-8")

    # Người dùng thường vẫn thấy cả 2 bảng.
    r_user = api.get(f"/v1/projects/{pid}/database/schema")
    assert r_user.status_code == 200
    assert {t["full_name"] for t in r_user.json()["tables"]} == {"public.items", "billing.secrets"}

    # Audience = model phải ẩn hoàn toàn `billing.secrets` ở schema, usage và diagnostics!
    hdr = {"X-NexGraph-Audience": "model"}
    r_model = api.get(f"/v1/projects/{pid}/database/schema", headers=hdr)
    assert r_model.status_code == 200
    assert [t["full_name"] for t in r_model.json()["tables"]] == ["public.items"]
    assert r_model.json()["relations"] == []

    r_model_usage = api.get(f"/v1/projects/{pid}/database/table/db:billing.secrets/usage", headers=hdr)
    assert r_model_usage.status_code == 403
    assert r_model_usage.json()["error"]["code"] == "protected_source"

    r_model_diag = api.get(f"/v1/projects/{pid}/database/diagnostics", headers=hdr)
    assert r_model_diag.status_code == 200
    assert all(d["table_id"] != "db:billing.secrets" for d in r_model_diag.json())
