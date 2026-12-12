"""Kiểm thử API HTTP `GET /v1/projects/{project_id}/advisor/signals`, scope và `X-NexGraph-Audience: model`."""
from __future__ import annotations

import json
from pathlib import Path


def _write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def test_advisor_signals_endpoint_vi_en_and_scopes(api, copy_fixture) -> None:
    pid = api.open(copy_fixture("bookstore_app"))["project_id"]
    assert api.index(pid)["state"] == "done"

    r_vi = api.get(f"/v1/projects/{pid}/advisor/signals")
    assert r_vi.status_code == 200, r_vi.text
    body_vi = r_vi.json()
    expected_keys = {
        "project_id",
        "scope",
        "lang",
        "index_commit",
        "indexed_at",
        "health",
        "baseline_suggestions",
        "signals",
        "context_summary",
    }
    assert set(body_vi) == expected_keys
    assert body_vi["project_id"] == pid
    assert body_vi["scope"] == "all"
    assert body_vi["lang"] == "vi"
    assert body_vi["indexed_at"] is not None
    assert 0 <= body_vi["health"]["overall_score"] <= 100
    assert set(body_vi["health"]["axes"]) == {"architecture", "modularity", "database", "testing"}
    assert set(body_vi["health"]["metrics"]) == {
        "god_nodes", "cycles", "isolated_nodes", "layer_violations", "test_gaps", "db_issues",
    }

    r_en = api.get(f"/v1/projects/{pid}/advisor/signals?lang=en")
    assert r_en.status_code == 200, r_en.text
    body_en = r_en.json()
    assert body_en["lang"] == "en"
    assert body_en["health"] == body_vi["health"]
    if body_vi["baseline_suggestions"]:
        assert body_vi["baseline_suggestions"][0]["title"] != body_en["baseline_suggestions"][0]["title"]

    # Lỗi tham số.
    bad_lang = api.get(f"/v1/projects/{pid}/advisor/signals?lang=fr")
    assert bad_lang.status_code == 400 and bad_lang.json()["error"]["code"] == "bad_param"

    bad_scope = api.get(f"/v1/projects/{pid}/advisor/signals?scope=dir:../secret")
    assert bad_scope.status_code == 400 and bad_scope.json()["error"]["code"] == "bad_param"

    unknown_com = api.get(f"/v1/projects/{pid}/advisor/signals?scope=com:999999")
    assert unknown_com.status_code == 404 and unknown_com.json()["error"]["code"] == "unknown_scope"


def test_advisor_signals_model_audience_hides_blocked_files_nodes_and_tables(api, tmp_path: Path) -> None:
    root = tmp_path / "advisor_model_guard"
    _write(
        root,
        "src/controllers/orders.py",
        "from src.services.orders_svc import create_order\n"
        "def handle_order():\n"
        "    return create_order()\n",
    )
    _write(
        root,
        "src/services/orders_svc.py",
        "from secrets.credentials import read_secret_token\n"
        "def create_order():\n"
        "    return read_secret_token()\n",
    )
    _write(
        root,
        "secrets/credentials.py",
        "from src.services.orders_svc import create_order\n"
        "def read_secret_token():\n"
        "    return create_order()\n\n"
        "def orphaned_secret_key():\n"
        "    return 'xyz'\n",
    )
    _write(
        root,
        "db/public.sql",
        "CREATE TABLE public.orders (id uuid PRIMARY KEY, customer_id uuid);\n",
    )
    _write(
        root,
        "db/private_keys.sql",
        "CREATE TABLE vault.api_keys (secret_hash text, order_id uuid REFERENCES public.orders(id) ON DELETE CASCADE);\n",
    )

    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    # Thêm .gitignore sau khi index để xác minh lọc động trên CSDL cũ.
    _write(root, ".gitignore", "db/private_keys.sql\n")

    # Người dùng thường vẫn thấy đủ bảng/vòng lặp.
    r_user = api.get(f"/v1/projects/{pid}/advisor/signals?lang=en")
    assert r_user.status_code == 200, r_user.text
    assert r_user.json()["signals"]["db_stats"]["tables"] == 2
    assert r_user.json()["health"]["metrics"]["cycles"] >= 1

    # Audience = model: ẩn hoàn toàn secrets/credentials.py và db/private_keys.sql (vault.api_keys)!
    hdr = {"X-NexGraph-Audience": "model"}
    r_model = api.get(f"/v1/projects/{pid}/advisor/signals?lang=en", headers=hdr)
    assert r_model.status_code == 200, r_model.text
    body = r_model.json()
    dump = json.dumps(body, ensure_ascii=False)
    for forbidden in (
        "secrets/credentials.py",
        "credentials",
        "read_secret_token",
        "orphaned_secret_key",
        "private_keys",
        "vault.api_keys",
        "api_keys",
    ):
        assert forbidden not in dump
    assert body["signals"]["db_stats"]["tables"] == 1
    assert body["health"]["metrics"]["cycles"] == 0
    assert body["health"]["axes"]["database"] is not None

    # Hỏi thẳng scope nằm trong thư mục bị chặn dưới audience = model -> 403 protected_source.
    r_blocked_dir = api.get(f"/v1/projects/{pid}/advisor/signals?scope=dir:secrets", headers=hdr)
    assert r_blocked_dir.status_code == 403
    assert r_blocked_dir.json()["error"]["code"] == "protected_source"

    # Hỏi scope thư mục hợp lệ dưới audience = model -> 200 và không rò rỉ vùng chặn.
    r_ok_dir = api.get(f"/v1/projects/{pid}/advisor/signals?scope=dir:src/controllers&lang=en", headers=hdr)
    assert r_ok_dir.status_code == 200, r_ok_dir.text
    assert r_ok_dir.json()["scope"] == "dir:src/controllers"
    assert "credentials" not in json.dumps(r_ok_dir.json(), ensure_ascii=False)


def test_advisor_signals_auth_host_and_404(api, copy_fixture) -> None:
    pid = api.open(copy_fixture("bookstore_app"))["project_id"]
    assert api.index(pid)["state"] == "done"
    url = f"/v1/projects/{pid}/advisor/signals"
    assert api.client.get(url).status_code == 401
    assert api.client.get(url, headers={**api.headers, "Host": "evil.com"}).status_code == 403
    assert api.get("/v1/projects/nope/advisor/signals").status_code == 404
