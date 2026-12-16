"""Kiểm thử API HTTP cho 4 endpoint `/v1/projects/{pid}/database/*`, `SourcePolicy` và `NEXGRAPH_EXPORT_ROOT`."""
from __future__ import annotations

import re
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


def test_api_database_conceptual_dictionary_and_markdown_export(api, tmp_path: Path, monkeypatch):
    repo = tmp_path / "docs_repo"
    (repo / "db").mkdir(parents=True)
    (repo / "db" / "schema.sql").write_text(
        """
        CREATE TABLE public.users (
            id uuid PRIMARY KEY,
            email text NOT NULL UNIQUE
        );
        CREATE TABLE public.orders (
            id uuid PRIMARY KEY,
            user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
            coupon_id uuid
        );
        CREATE TABLE public.products (id uuid PRIMARY KEY, title text NOT NULL);
        CREATE TABLE public.categories (id uuid PRIMARY KEY, title text NOT NULL);
        CREATE TABLE public.product_categories (
            product_id uuid NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
            category_id uuid NOT NULL REFERENCES public.categories(id) ON DELETE CASCADE,
            created_at timestamp
        );
        """,
        encoding="utf-8",
    )
    pid = api.open(repo)["project_id"]
    assert api.index(pid)["state"] == "done"

    r_concept = api.get(f"/v1/projects/{pid}/database/conceptual")
    assert r_concept.status_code == 200, r_concept.text
    model = r_concept.json()
    assert model["status"] == "ready"
    assert [j["table"] for j in model["junctions"]] == ["db:public.product_categories"]
    assert "db:public.product_categories" not in {e["id"] for e in model["entities"]}
    by_kind = {r["kind"] for r in model["relationships"]}
    assert by_kind == {"one_to_many", "many_to_many"}
    order_user = next(r for r in model["relationships"] if r["from"] == "db:public.orders")
    assert (order_user["from_card"], order_user["to_card"], order_user["via"]) == ("0..*", "1..1", "user_id")
    assert order_user["inferred"] is False
    nn = next(r for r in model["relationships"] if r["kind"] == "many_to_many")
    assert nn["inferred"] is True and nn["junction"] == "db:public.product_categories"

    r_dict = api.get(f"/v1/projects/{pid}/database/dictionary")
    assert r_dict.status_code == 200, r_dict.text
    dictionary = r_dict.json()
    orders = next(t for t in dictionary["tables"] if t["full_name"] == "public.orders")
    user_col = next(c for c in orders["columns"] if c["name"] == "user_id")
    assert user_col["key"] == "FK" and user_col["nullable"] is False
    assert user_col["references"]["table"] == "users" and user_col["references"]["on_delete"] == "RESTRICT"
    assert dictionary["stats"]["tables"] == 5

    # Xuất Markdown: ghi tệp .md trong thư mục cho phép và trả nội dung kèm lược đồ quan hệ.
    allowed = tmp_path / "md_exports"
    allowed.mkdir()
    monkeypatch.setenv("NEXGRAPH_EXPORT_ROOT", str(allowed))
    r_md = api.post(
        f"/v1/projects/{pid}/database/export-html",
        json={"format": "markdown", "out_dir": str(allowed), "lang": "en"},
    )
    assert r_md.status_code == 200, r_md.text
    body = r_md.json()
    assert body["format"] == "markdown" and body["path"].endswith(".md")
    assert Path(body["path"]).is_file()
    assert "Relational schema" in body["content"] and "Data dictionary" in body["content"]
    assert "junction table" in body["content"]

    r_bad = api.post(f"/v1/projects/{pid}/database/export-html", json={"format": "pdf"})
    assert r_bad.status_code == 400  # định dạng ngoài danh sách bị chặn ở lớp xác thực, không tới bộ xuất


def test_api_database_new_views_hide_protected_sources_and_handle_empty_projects(api, tmp_path: Path):
    repo = tmp_path / "views_policy_repo"
    (repo / "db").mkdir(parents=True)
    (repo / "db" / "public.sql").write_text("CREATE TABLE public.items (id uuid PRIMARY KEY);", encoding="utf-8")
    (repo / "db" / "private_billing.sql").write_text(
        "CREATE TABLE billing.secrets (id uuid PRIMARY KEY, item_id uuid NOT NULL REFERENCES public.items(id));",
        encoding="utf-8",
    )
    pid = api.open(repo)["project_id"]
    assert api.index(pid)["state"] == "done"
    (repo / ".gitignore").write_text("db/private_billing.sql\n", encoding="utf-8")

    hdr = {"X-NexGraph-Audience": "model"}
    user_model = api.get(f"/v1/projects/{pid}/database/conceptual").json()
    assert {e["full_name"] for e in user_model["entities"]} == {"public.items", "billing.secrets"}

    model = api.get(f"/v1/projects/{pid}/database/conceptual", headers=hdr).json()
    assert [e["full_name"] for e in model["entities"]] == ["public.items"]
    assert model["relationships"] == []

    dictionary = api.get(f"/v1/projects/{pid}/database/dictionary", headers=hdr).json()
    assert [t["full_name"] for t in dictionary["tables"]] == ["public.items"]
    assert dictionary["tables"][0]["referenced_by"] == []

    export = api.post(f"/v1/projects/{pid}/database/export-html", json={"format": "markdown"}, headers=hdr).json()
    assert "secrets" not in export["content"] and "billing" not in export["content"]

    empty = tmp_path / "no_db_repo"
    empty.mkdir()
    (empty / "app.py").write_text("def main():\n    return 1\n", encoding="utf-8")
    epid = api.open(empty)["project_id"]
    assert api.index(epid)["state"] == "done"
    for path in ("conceptual", "dictionary"):
        body = api.get(f"/v1/projects/{epid}/database/{path}").json()
        assert body["status"] == "empty"
        assert body.get("entities", body.get("tables")) == []


def test_api_database_dependency_order_and_delete_tree_data(api, tmp_path: Path):
    repo = tmp_path / "dependency_repo"
    (repo / "db").mkdir(parents=True)
    (repo / "db" / "schema.sql").write_text(
        """
        CREATE TABLE public.users (id uuid PRIMARY KEY);
        CREATE TABLE public.orders (
            id uuid PRIMARY KEY,
            user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT
        );
        CREATE TABLE public.order_items (
            id uuid PRIMARY KEY,
            order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE
        );
        CREATE TABLE public.audit_logs (
            id uuid PRIMARY KEY,
            order_id uuid REFERENCES public.orders(id) ON DELETE SET NULL
        );
        """,
        encoding="utf-8",
    )
    (repo / "db" / "private_billing.sql").write_text(
        "CREATE TABLE billing.secrets (id uuid PRIMARY KEY, order_id uuid NOT NULL REFERENCES public.orders(id));",
        encoding="utf-8",
    )
    pid = api.open(repo)["project_id"]
    assert api.index(pid)["state"] == "done"

    r = api.get(f"/v1/projects/{pid}/database/dependency-order")
    assert r.status_code == 200, r.text
    order = r.json()
    assert order["status"] == "ready"
    assert [t["full_name"] for t in order["tables"] if t["rank"] == 0] == ["public.users"]
    rank = {t["full_name"]: t["rank"] for t in order["tables"]}
    assert rank == {
        "public.users": 0,
        "public.orders": 1,
        "public.audit_logs": 2,
        "public.order_items": 2,
        "billing.secrets": 2,
    }
    names = {t["id"]: t["full_name"] for t in order["tables"]}
    create = [names[i] for i in order["create_order"]]
    assert create.index("public.users") < create.index("public.orders") < create.index("public.order_items")
    assert [names[i] for i in order["drop_order"]][-1] == "public.users"
    assert order["cycles"] == []

    # Dữ liệu cây xoá dây chuyền khi xoá một đơn hàng: CASCADE tới order_items, SET NULL ở audit_logs, bảng khác chặn bằng NO ACTION.
    usage = api.get(f"/v1/projects/{pid}/database/table/db:public.orders/usage").json()["delete_impact"]
    assert [(x["full_name"], x["parent_id"], x["on_delete"]) for x in usage["cascades_to"]] == [
        ("public.order_items", "db:public.orders", "CASCADE")
    ]
    assert {(x["full_name"], x["on_delete"]) for x in usage["blocked_by"]} == {("billing.secrets", "NO ACTION")}
    assert [(x["full_name"], x["on_delete"]) for x in usage["nullifies"]] == [("public.audit_logs", "SET NULL")]

    # SourcePolicy: bảng thuộc nguồn bị chặn không xuất hiện ở thứ tự, cạnh, hạng hay fan-in.
    (repo / ".gitignore").write_text("db/private_billing.sql\n", encoding="utf-8")
    hidden = api.get(f"/v1/projects/{pid}/database/dependency-order", headers={"X-NexGraph-Audience": "model"}).json()
    assert "billing" not in str(hidden) and "secrets" not in str(hidden)
    assert {t["full_name"] for t in hidden["tables"]} == {
        "public.users",
        "public.orders",
        "public.order_items",
        "public.audit_logs",
    }
    assert {t["full_name"]: t["fan_in"] for t in hidden["tables"]}["public.orders"] == 2

    empty = tmp_path / "no_db_repo_dep"
    empty.mkdir()
    (empty / "app.py").write_text("def main():\n    return 1\n", encoding="utf-8")
    epid = api.open(empty)["project_id"]
    assert api.index(epid)["state"] == "done"
    body = api.get(f"/v1/projects/{epid}/database/dependency-order").json()
    assert body["status"] == "empty" and body["tables"] == [] and body["create_order"] == []


def test_api_database_crud_matrix_reads_evidence_and_hides_protected_sources(api, tmp_path: Path, monkeypatch):
    repo = tmp_path / "crud_repo"
    (repo / "db").mkdir(parents=True)
    (repo / "src").mkdir(parents=True)
    (repo / "db" / "schema.sql").write_text(
        "CREATE TABLE public.orders (id uuid PRIMARY KEY);\nCREATE TABLE public.users (id uuid PRIMARY KEY);\n",
        encoding="utf-8",
    )
    (repo / "src" / "orders.ts").write_text(
        "export class OrdersService {\n"
        "  async place(data: any) {\n"
        "    return this.prisma.order.create({ data });\n"
        "  }\n"
        "  async list() {\n"
        "    return this.prisma.order.findMany({});\n"
        "  }\n"
        "}\n",
        encoding="utf-8",
    )
    (repo / "src" / "private_users.ts").write_text(
        "export function purge(prisma: any) {\n  return prisma.users.deleteMany({});\n}\n", encoding="utf-8"
    )
    pid = api.open(repo)["project_id"]
    assert api.index(pid)["state"] == "done"

    r = api.get(f"/v1/projects/{pid}/database/crud-matrix?group=function")
    assert r.status_code == 200, r.text
    matrix = r.json()
    assert matrix["status"] == "ready" and matrix["group"] == "function"
    ops = {(row["label"], tid): cell["ops"] for row in matrix["rows"] for tid, cell in row["cells"].items()}
    assert ops[("place", "db:public.orders")] == ["C"]
    assert ops[("list", "db:public.orders")] == ["R"]
    assert ops[("purge", "db:public.users")] == ["D"]

    # Mặc định gộp theo tệp; nhóm lạ bị từ chối ở ranh giới API.
    by_file = api.get(f"/v1/projects/{pid}/database/crud-matrix").json()
    assert by_file["group"] == "file"
    assert {row["label"]: row["cells"]["db:public.orders"]["ops"] for row in by_file["rows"] if "db:public.orders" in row["cells"]} == {
        "src/orders.ts": ["C", "R"]
    }
    assert api.get(f"/v1/projects/{pid}/database/crud-matrix?group=nonsense").status_code == 400

    # Xuất CSV đi qua cùng đường xuất với thư mục gốc bị chặn như các định dạng khác.
    allowed = tmp_path / "csv_exports"
    allowed.mkdir()
    monkeypatch.setenv("NEXGRAPH_EXPORT_ROOT", str(allowed))
    exp = api.post(
        f"/v1/projects/{pid}/database/export-html",
        json={"format": "csv", "group": "file", "out_dir": str(allowed), "lang": "en"},
    )
    assert exp.status_code == 200, exp.text
    body = exp.json()
    assert body["format"] == "csv" and Path(body["path"]).name.endswith("-crud-matrix.csv")
    assert body["content"].lstrip("\ufeff").splitlines()[0].startswith("Row,File,Architecture block,")
    assert body["tables"] == 2
    outside = tmp_path / "csv_outside"
    outside.mkdir()
    bad = api.post(f"/v1/projects/{pid}/database/export-html", json={"format": "csv", "out_dir": str(outside)})
    assert bad.status_code == 400 and bad.json()["error"]["code"] == "bad_path"

    # SourcePolicy: tệp mã bị chặn không còn làm hàng, và không để lại dấu vết ở bảng nào.
    (repo / ".gitignore").write_text("src/private_users.ts\n", encoding="utf-8")
    hidden = api.get(
        f"/v1/projects/{pid}/database/crud-matrix?group=function", headers={"X-NexGraph-Audience": "model"}
    ).json()
    assert "private_users" not in str(hidden) and "purge" not in str(hidden)
    assert {row["label"] for row in hidden["rows"]} == {"place", "list"}

    empty = tmp_path / "no_db_repo_crud"
    empty.mkdir()
    (empty / "app.py").write_text("def main():\n    return 1\n", encoding="utf-8")
    epid = api.open(empty)["project_id"]
    assert api.index(epid)["state"] == "done"
    body = api.get(f"/v1/projects/{epid}/database/crud-matrix").json()
    assert body["status"] == "empty" and body["tables"] == [] and body["rows"] == []


def test_api_database_access_flows_dfd_and_mermaid_export(api, tmp_path: Path, monkeypatch):
    repo = tmp_path / "flows_repo"
    (repo / "db").mkdir(parents=True)
    (repo / "src").mkdir(parents=True)
    (repo / "db" / "schema.sql").write_text(
        "CREATE TABLE public.orders (id uuid PRIMARY KEY);\nCREATE TABLE public.customers (id uuid PRIMARY KEY);\n",
        encoding="utf-8",
    )
    (repo / "src" / "app.py").write_text(
        "from fastapi import FastAPI\nfrom service import place\nfrom private_repo import purge_customers\n\n"
        "app = FastAPI()\n\n\n"
        "@app.post('/orders')\ndef place_order(body):\n    return place(body)\n\n\n"
        "@app.delete('/customers')\ndef drop_customers():\n    return purge_customers()\n",
        encoding="utf-8",
    )
    (repo / "src" / "service.py").write_text(
        "from repo import insert_order\n\n\ndef place(body):\n    return insert_order(body)\n", encoding="utf-8"
    )
    (repo / "src" / "repo.py").write_text(
        "def insert_order(conn, body):\n    conn.execute(\"INSERT INTO orders (id) VALUES (?)\", body)\n", encoding="utf-8"
    )
    (repo / "src" / "private_repo.py").write_text(
        "def purge_customers(conn=None):\n    conn.execute(\"DELETE FROM customers\")\n", encoding="utf-8"
    )
    pid = api.open(repo)["project_id"]
    assert api.index(pid)["state"] == "done"
    base = f"/v1/projects/{pid}/database"

    listing = api.get(f"{base}/access-flows").json()
    assert listing["status"] == "ready"
    flows = {f["name"]: f for f in listing["flows"]}
    assert set(flows) == {"place_order", "drop_customers"}
    assert flows["drop_customers"]["writes"] == 1 and flows["drop_customers"]["tables"] == ["db:public.customers"]

    detail = api.get(f"{base}/access-flows/{flows['place_order']['id']}")
    assert detail.status_code == 200, detail.text
    body = detail.json()
    assert [m["kind"] for m in body["messages"]] == ["call", "call", "write"]
    assert body["messages"][-1]["ops"] == ["C"] and body["messages"][-1]["table_label"] == "orders"
    assert body["compact"] is True
    assert api.get(f"{base}/access-flows/{flows['place_order']['id']}?full=true").json()["compact"] is False

    missing = api.get(f"{base}/access-flows/99999")
    assert missing.status_code == 404 and missing.json()["error"]["code"] == "unknown_flow"
    assert api.get(f"{base}/access-flows/abc").status_code == 400

    dfd = api.get(f"{base}/dfd").json()
    assert dfd["status"] == "ready" and [e["kind"] for e in dfd["externals"]] == ["route"]
    assert {(f["store"], f["direction"]) for f in dfd["flows"]} == {("db:public.orders", "write"), ("db:public.customers", "write")}

    # DFD nhiều cấp: mức 0 là ngữ cảnh, mức 2 chia nhỏ một tiến trình thành điểm vào; tham số sai bị từ chối.
    assert dfd["level"] == 1 and dfd["parent"] is None
    context = api.get(f"{base}/dfd?level=0").json()
    assert context["level"] == 0 and [p["id"] for p in context["processes"]] == ["proc:system"]
    assert [s["kind"] for s in context["stores"]] == ["database"] and context["stats"]["stores"] == 2
    parent_id = dfd["processes"][0]["id"]
    split = api.get(f"{base}/dfd", params={"level": 2, "process": parent_id}).json()
    assert split["level"] == 2 and split["parent"]["id"] == parent_id
    assert {p["label"] for p in split["processes"]} == {"place_order", "drop_customers"}
    assert api.get(f"{base}/dfd?level=3").status_code == 400
    assert api.get(f"{base}/dfd?level=2").status_code == 400
    assert api.get(f"{base}/dfd", params={"process": parent_id}).status_code == 400
    no_process = api.get(f"{base}/dfd", params={"level": 2, "process": "proc:block:nope"})
    assert no_process.status_code == 404 and no_process.json()["error"]["code"] == "unknown_process"

    # Xuất Mermaid đi qua cùng đường xuất, cùng thư mục gốc bị chặn.
    allowed = tmp_path / "mmd_exports"
    allowed.mkdir()
    monkeypatch.setenv("NEXGRAPH_EXPORT_ROOT", str(allowed))
    seq = api.post(
        f"{base}/export-html",
        json={"format": "mermaid-seq", "flow_id": flows["place_order"]["id"], "out_dir": str(allowed), "lang": "en"},
    )
    assert seq.status_code == 200, seq.text
    out = seq.json()
    assert out["format"] == "mermaid-seq" and Path(out["path"]).suffix == ".mmd" and Path(out["path"]).is_file()
    assert out["content"].startswith("sequenceDiagram\n") and "create (C)" in out["content"]
    fdiag = api.post(f"{base}/export-html", json={"format": "mermaid-dfd", "out_dir": str(allowed)}).json()
    assert fdiag["content"].startswith("flowchart LR\n") and fdiag["tables"] == 2
    level0 = api.post(f"{base}/export-html", json={"format": "mermaid-dfd", "dfd_level": 0, "out_dir": str(allowed), "lang": "en"}).json()
    assert "Database (2 tables)" in level0["content"] and Path(level0["path"]).name.endswith("-dfd-level0.mmd")
    level2 = api.post(
        f"{base}/export-html",
        json={"format": "mermaid-dfd", "dfd_level": 2, "process_id": parent_id, "out_dir": str(allowed), "lang": "en"},
    ).json()
    assert re.search(r'\(\["1\.\d+ place_order"\]\)', level2["content"]), level2["content"]
    assert "-dfd-level2-" in Path(level2["path"]).name
    assert '(["1.0 ' in fdiag["content"] and '[("D1 | ' in fdiag["content"]
    # Tên tiến trình và tác nhân người dùng đặt đi vào bản xuất Mermaid.
    for kind, value in (("dfd_label", "Bán hàng"), ("dfd_actor", "Khách hàng")):
        saved = api.client.put(f"{base}/annotations", headers=api.headers, json={"kind": kind, "key": parent_id, "value": value})
        assert saved.status_code == 200, saved.text
    renamed = api.post(f"{base}/export-html", json={"format": "mermaid-dfd", "out_dir": str(allowed)}).json()
    assert "Bán hàng" in renamed["content"] and '["Khách hàng"]' in renamed["content"]
    assert api.post(f"{base}/export-html", json={"format": "mermaid-dfd", "dfd_level": 2, "out_dir": str(allowed)}).status_code == 400
    assert api.post(f"{base}/export-html", json={"format": "mermaid-seq", "out_dir": str(allowed)}).status_code == 400
    unknown = api.post(f"{base}/export-html", json={"format": "mermaid-seq", "flow_id": 99999, "out_dir": str(allowed)})
    assert unknown.status_code == 404 and unknown.json()["error"]["code"] == "unknown_flow"
    outside = tmp_path / "mmd_outside"
    outside.mkdir()
    bad = api.post(f"{base}/export-html", json={"format": "mermaid-dfd", "out_dir": str(outside)})
    assert bad.status_code == 400 and bad.json()["error"]["code"] == "bad_path"

    # SourcePolicy: tệp mã bị chặn không để lại luồng, thông điệp, kho dữ liệu hay nội dung xuất nào.
    (repo / ".gitignore").write_text("src/private_repo.py\n", encoding="utf-8")
    model = {"X-NexGraph-Audience": "model"}
    hidden = api.get(f"{base}/access-flows", headers=model).json()
    assert {f["name"] for f in hidden["flows"]} == {"place_order"}
    assert "customers" not in str(hidden) and "private_repo" not in str(hidden)
    assert api.get(f"{base}/access-flows/{flows['drop_customers']['id']}", headers=model).status_code == 404
    hidden_dfd = api.get(f"{base}/dfd", headers=model).json()
    assert "customers" not in str(hidden_dfd) and "private_repo" not in str(hidden_dfd)
    # Mức 0 không có tên bảng, nhưng số bảng vẫn phải bỏ bảng của tệp bị chặn.
    assert api.get(f"{base}/dfd?level=0", headers=model).json()["stats"]["stores"] == 1
    hidden_export = api.post(f"{base}/export-html", json={"format": "mermaid-dfd", "out_dir": str(allowed)}, headers=model).json()
    assert "customers" not in hidden_export["content"] and hidden_export["tables"] == 1

    empty = tmp_path / "no_flows_repo"
    empty.mkdir()
    (empty / "util.py").write_text("def helper():\n    return 1\n", encoding="utf-8")
    epid = api.open(empty)["project_id"]
    assert api.index(epid)["state"] == "done"
    assert api.get(f"/v1/projects/{epid}/database/access-flows").json()["status"] == "empty"
    assert api.get(f"/v1/projects/{epid}/database/dfd").json()["status"] == "empty"
