"""Kiểm thử hồ sơ tổng quan dự án (`analysis/overview/profile.py`)."""
from __future__ import annotations

import contextlib
import json
import os
from pathlib import Path

from nexgraph_engine.analysis.overview.profile import MAX_LOC_FILE_BYTES, build_overview
from nexgraph_engine.analysis.query.source_policy import SourcePolicy


def _write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def test_build_overview_backend_fastapi_metrics_and_identity(tmp_path: Path, index_project) -> None:
    root = tmp_path / "shop_api"
    _write(root, "pyproject.toml", '[project]\nname = "shop"\ndependencies = ["fastapi>=0.110"]\n')
    _write(root, "db/schema.sql", "CREATE TABLE public.orders (id uuid PRIMARY KEY);\n")
    _write(
        root,
        "src/app.py",
        (
            "from fastapi import FastAPI\n"
            "from src.service import create_order\n\n"
            "app = FastAPI()\n\n"
            "@app.post('/orders')\n"
            "def post_order(body):\n"
            "    return create_order(body)\n"
        ),
    )
    _write(
        root,
        "src/service.py",
        (
            "from src.repo import insert_order\n\n"
            "def create_order(body):\n"
            "    return insert_order(body)\n"
        ),
    )
    _write(
        root,
        "src/repo.py",
        (
            "def insert_order(body, conn=None):\n"
            "    return conn.execute('INSERT INTO orders (id) VALUES (?)', body)\n"
        ),
    )
    _write(root, "tests/test_orders.py", "def test_create():\n    assert 1 == 1\n")
    _write(root, "README.md", "# Shop API\nSome docs\n")

    store, _, _ = index_project(root)
    ov = build_overview(store, root, project_id="11111111-1111-1111-1111-111111111111", lang="vi")

    ident = ov["identity"]
    assert ident["project_type"] == "backend"
    assert "FastAPI" in ident["frameworks"]
    assert ident["arch_pattern"]["pattern"]
    assert ident["arch_pattern"]["label"]
    assert ident["arch_pattern"]["confidence"] in ("high", "medium", "low")
    assert ident["arch_pattern"]["summary"]

    langs = {item["language"]: item for item in ident["languages"]}
    assert "python" in langs
    assert langs["python"]["loc"] > 0
    assert "markdown" not in langs
    assert round(sum(item["pct"] for item in ident["languages"]), 1) == 100.0

    metrics = ov["metrics"]
    assert metrics["files"] >= 4
    assert metrics["loc"] >= 15
    assert metrics["functions"] >= 3
    assert metrics["routes"] >= 1
    assert metrics["tables"] >= 1
    assert metrics["tests"] >= 1
    assert 0 <= metrics["health_score"] <= 100
    assert metrics["health_grade"] in ("A", "B", "C", "D", "F")
    assert "5" in metrics["health_scope_note"]

    start = ov["start_here"]
    assert len(start["entry_points"]) >= 1
    assert 1 <= len(start["central_files"]) <= 5
    assert isinstance(start["recommended_tour_available"], bool)

    card_ids = [c["id"] for c in ov["preview_cards"]]
    assert card_ids == [
        "arch", "api", "database", "flows", "map", "graph", "report",
        "upgrades", "c4", "stack", "infra", "screens", "history", "study",
    ]
    api_card = next(c for c in ov["preview_cards"] if c["id"] == "api")
    assert api_card["count"] >= 1 and api_card["status"] == "ready"
    db_card = next(c for c in ov["preview_cards"] if c["id"] == "database")
    assert db_card["count"] >= 1 and db_card["status"] == "ready"

    assert ov["confidence"] in ("EXTRACTED", "INFERRED")
    assert isinstance(ov["evidence"], list) and len(ov["evidence"]) >= 1
    assert all("file" in e and "line" in e and "label" in e for e in ov["evidence"])


def test_build_overview_project_types_web_mobile_desktop_cli_monorepo_empty(tmp_path: Path, index_project) -> None:
    # Monorepo
    mono = tmp_path / "mono"
    _write(mono, "package.json", json.dumps({"name": "mono", "workspaces": ["apps/*"], "dependencies": {"react": "^19.0.0"}}))
    _write(mono, "apps/web/src/index.ts", "export const x = 1;\n")
    s_mono, _, _ = index_project(mono)
    assert build_overview(s_mono, mono)["identity"]["project_type"] == "monorepo"

    # Desktop (Electron)
    desk = tmp_path / "desk"
    _write(desk, "package.json", json.dumps({"name": "desk", "dependencies": {"electron": "^32.0.0", "react": "^19.0.0"}}))
    _write(desk, "src/main/index.ts", "export function boot() { return 1 }\n")
    s_desk, _, _ = index_project(desk)
    assert build_overview(s_desk, desk)["identity"]["project_type"] == "desktop"

    # Mobile (Flutter)
    mob = tmp_path / "mob"
    _write(mob, "pubspec.yaml", "name: app\ndependencies:\n  flutter:\n    sdk: flutter\n")
    _write(mob, "lib/main.dart", "void main() {}\n")
    s_mob, _, _ = index_project(mob)
    assert build_overview(s_mob, mob)["identity"]["project_type"] == "mobile"

    # Web (React)
    web = tmp_path / "web"
    _write(web, "package.json", json.dumps({"name": "web", "dependencies": {"react": "^19.0.0"}}))
    _write(web, "src/App.tsx", "export function App() { return null }\n")
    s_web, _, _ = index_project(web)
    assert build_overview(s_web, web)["identity"]["project_type"] == "web"

    # CLI
    cli = tmp_path / "cli_app"
    _write(cli, "pyproject.toml", '[project]\nname = "tool"\n[project.scripts]\ntool = "tool:main"\n')
    _write(cli, "src/tool.py", "def main():\n    return 0\n")
    s_cli, _, _ = index_project(cli)
    assert build_overview(s_cli, cli)["identity"]["project_type"] == "cli"

    # Empty
    empty = tmp_path / "empty_proj"
    empty.mkdir()
    s_empty, _, _ = index_project(empty)
    ov_empty = build_overview(s_empty, empty, lang="en")
    assert ov_empty["identity"]["project_type"] == "unknown"
    assert ov_empty["metrics"]["loc"] == 0


def test_build_overview_respects_source_policy_symlinks_oversized_and_unicode_paths(tmp_path: Path, index_project) -> None:
    root = tmp_path / "Nhóm 8_Lê Tuấn Lộc"
    _write(root, "src/main.py", "def run():\n    return 1\n")
    _write(root, "secrets/credentials.py", "def leak_secret():\n    return 'super-secret'\n")
    # Vượt MAX_LOC_FILE_BYTES với rất nhiều dòng nhưng AST chỉ là một chuỗi: tránh hàng trăm nghìn câu lệnh
    # làm bộ trích xuất đệ quy rất chậm khi chạy pytest có coverage (CI workflow_dispatch/tag).
    _write(root, "src/huge.py", 'x = """\n' + "a\n" * (MAX_LOC_FILE_BYTES // 2 + 16) + '"""\n')
    outside = tmp_path / "outside.py"
    outside.write_text("def outside():\n    return 42\n", encoding="utf-8")
    with contextlib.suppress(OSError):
        os.symlink(outside, root / "src/linked.py")

    store, _, _ = index_project(root)
    policy = SourcePolicy(root, store.last_exclude())
    ov = build_overview(store, root, keep_file=policy.allows, lang="en")
    dumped = json.dumps(ov, ensure_ascii=False)
    assert "credentials" not in dumped
    assert "secrets/" not in dumped
    assert "outside" not in dumped
    # Huge file exceeds MAX_LOC_FILE_BYTES so its LOC is skipped (main.py has 2 lines)
    assert ov["metrics"]["loc"] < 50


def test_build_overview_ignores_client_only_http_calls_in_routes_metric_and_project_type(
    tmp_path: Path, index_project
) -> None:
    """Client-only HTTP_CALLS route nodes (0 HANDLES edges) must not count as server routes or classify CLI/lib as backend."""
    root = tmp_path / "cli_with_http_client"
    _write(root, "pyproject.toml", '[project]\nname = "fetcher"\n[project.scripts]\nfetcher = "fetcher:main"\n')
    _write(
        root,
        "src/fetcher.py",
        (
            "import httpx\n\n"
            "def main():\n"
            "    return httpx.get('https://api.example.com/v1/status')\n"
        ),
    )

    store, _, _ = index_project(root)
    # Confirm http_linker created a client-only route node with HTTP_CALLS and 0 HANDLES edges
    route_count = store.conn.execute("SELECT count(*) FROM nut WHERE loai_nut = 'route'").fetchone()[0]
    handles_count = store.conn.execute("SELECT count(*) FROM canh WHERE loai_canh = 'HANDLES'").fetchone()[0]
    assert route_count >= 1 and handles_count == 0

    ov = build_overview(store, root, lang="en")
    assert ov["metrics"]["routes"] == 0
    assert ov["identity"]["project_type"] == "cli"
    assert ov["identity"]["project_type"] != "backend"
    api_card = next(c for c in ov["preview_cards"] if c["id"] == "api")
    assert api_card["count"] == 0 and api_card["status"] == "empty"


def test_two_groups_share_entry(tmp_path: Path, index_project) -> None:
    """Hai nhóm chức năng cùng gọi một dịch vụ dùng chung giữ nguyên canonical node_id, không suy diễn DB theo tên."""
    root = tmp_path / "shared_service_api"
    _write(root, "pyproject.toml", '[project]\nname = "shop"\ndependencies = ["fastapi>=0.110"]\n')
    _write(
        root,
        "db/schema.sql",
        (
            "CREATE TABLE public.audit_logs (id uuid PRIMARY KEY);\n"
            "CREATE TABLE public.billing_accounts (id uuid PRIMARY KEY);\n"
        ),
    )
    _write(
        root,
        "src/shared/audit.py",
        (
            "def record_audit(event, conn=None):\n"
            "    return conn.execute('INSERT INTO audit_logs (id) VALUES (?)', event)\n"
        ),
    )
    _write(
        root,
        "src/orders/controller.py",
        (
            "from fastapi import FastAPI\n"
            "from src.shared.audit import record_audit\n\n"
            "app = FastAPI()\n\n"
            "@app.post('/orders')\n"
            "def create_order(body):\n"
            "    return record_audit(body)\n"
        ),
    )
    _write(
        root,
        "src/billing/controller.py",
        (
            "from fastapi import FastAPI\n"
            "from src.shared.audit import record_audit\n\n"
            "app = FastAPI()\n\n"
            "@app.post('/billing')\n"
            "def charge_billing(body):\n"
            "    return record_audit(body)\n"
        ),
    )
    _write(
        root,
        "secrets/credentials.py",
        "def read_master_key():\n    return 'secret'\n",
    )

    store, _, _ = index_project(root)
    policy = SourcePolicy(root, store.last_exclude())
    ov = build_overview(store, root, keep_file=policy.allows, lang="en")
    dumped = json.dumps(ov, ensure_ascii=False)
    assert "secrets/" not in dumped
    assert "credentials" not in dumped
    assert "read_master_key" not in dumped

    groups = {g["id"]: g for g in ov["feature_groups"]}
    assert "feature:orders" in groups and "feature:billing" in groups
    orders_g = groups["feature:orders"]
    billing_g = groups["feature:billing"]
    assert orders_g["rationale"] and billing_g["rationale"]

    shared_canonical = "src/shared/audit.py::record_audit#function"
    orders_ids = [n["node_id"] for n in orders_g["nodes"]]
    billing_ids = [n["node_id"] for n in billing_g["nodes"]]
    # Khử trùng lặp trong từng nhóm, giữ nguyên canonical node_id ở cả hai nhóm
    assert len(orders_ids) == len(set(orders_ids))
    assert len(billing_ids) == len(set(billing_ids))
    assert shared_canonical in orders_ids
    assert shared_canonical in billing_ids
    assert shared_canonical in orders_g["shared_node_ids"]
    assert shared_canonical in billing_g["shared_node_ids"]
    assert any(x["group_id"] == "feature:billing" for x in orders_g["cross_references"])
    assert any(x["group_id"] == "feature:orders" for x in billing_g["cross_references"])

    # Không bao giờ suy diễn bảng DB theo tên service khi không có cạnh REFERENCES thật
    billing_table_names = {t["name"] for t in billing_g["tables"]}
    assert "billing_accounts" not in billing_table_names
    assert ov["ungrouped_overview"] is None


def test_build_overview_monorepo_balanced_budget(tmp_path: Path, index_project) -> None:
    """Monorepo phân bổ ngân sách điểm vào cân đối giữa các gói lớn/nhỏ để gói nhỏ không bị bỏ đói."""
    root = tmp_path / "mono_balanced"
    _write(
        root,
        "package.json",
        json.dumps({"name": "mono", "workspaces": ["apps/*", "packages/*"]}),
    )
    _write(
        root,
        "apps/big_api/pyproject.toml",
        '[project]\nname = "big_api"\ndependencies = ["fastapi>=0.110"]\n',
    )
    big_lines = [
        "from fastapi import FastAPI\napp = FastAPI()\n",
        "def helper():\n    return 1\n",
    ]
    for i in range(18):
        big_lines.append(f"@app.get('/items/{i}')\ndef route_{i}():\n    return helper()\n")
    _write(root, "apps/big_api/src/routes.py", "\n".join(big_lines))
    _write(
        root,
        "apps/admin/src/routes.py",
        (
            "from fastapi import FastAPI\napp = FastAPI()\n"
            "def audit():\n    return 1\n"
            "@app.get('/admin/users')\ndef list_users():\n    return audit()\n"
        ),
    )
    _write(
        root,
        "packages/billing/src/routes.py",
        (
            "from fastapi import FastAPI\napp = FastAPI()\n"
            "def calc():\n    return 1\n"
            "@app.post('/pay')\ndef pay():\n    return calc()\n"
        ),
    )
    _write(root, "apps/big_api/secrets/credentials.py", "def leak():\n    return 'top-secret'\n")

    store, _, _ = index_project(root)
    policy = SourcePolicy(root, store.last_exclude())
    ov = build_overview(store, root, keep_file=policy.allows, lang="en")
    assert ov["identity"]["project_type"] == "monorepo"

    entries = ov["start_here"]["entry_points"]
    assert len(entries) <= 12
    entry_pkgs = {
        "/".join(str(ep["file"]).split("/")[:2])
        for ep in entries
        if ep.get("file") and "/" in str(ep["file"])
    }
    assert {"apps/big_api", "apps/admin", "packages/billing"} <= entry_pkgs
    budgets = ov["start_here"]["package_budgets"]
    assert all(budgets[p]["allocated"] >= 1 for p in ("apps/big_api", "apps/admin", "packages/billing"))
    assert "secrets/" not in json.dumps(ov, ensure_ascii=False)


def test_build_overview_library_public_api_and_ungrouped_overview_fallback(
    tmp_path: Path, index_project
) -> None:
    """Thư viện không có route ưu tiên ký hiệu public và trả về `ungrouped_overview` với tệp + cạnh thật."""
    root = tmp_path / "py_lib"
    _write(root, "pyproject.toml", '[project]\nname = "mylib"\nversion = "0.1.0"\n')
    _write(
        root,
        "src/mylib/__init__.py",
        "from src.mylib.core import parse_document\n\ndef entry_export(x):\n    return parse_document(x)\n",
    )
    _write(
        root,
        "src/mylib/core.py",
        (
            "def _private_detail(x):\n    return x\n\n"
            "def parse_document(x):\n    return _private_detail(x)\n"
        ),
    )
    _write(root, "secrets/credentials.py", "def secret_token():\n    return 'abc'\n")

    store, _, _ = index_project(root)
    policy = SourcePolicy(root, store.last_exclude())
    ov = build_overview(store, root, keep_file=policy.allows, lang="en")
    dumped = json.dumps(ov, ensure_ascii=False)
    assert "secrets/" not in dumped
    assert "credentials" not in dumped
    assert "secret_token" not in dumped

    assert ov["identity"]["project_type"] == "library"
    assert ov["feature_groups"] == []
    ungrouped = ov["ungrouped_overview"]
    assert ungrouped is not None
    assert ungrouped["reason"]
    file_paths = {f["file"] for f in ungrouped["files"]}
    assert "src/mylib/__init__.py" in file_paths
    assert "src/mylib/core.py" in file_paths
    assert "secrets/credentials.py" not in file_paths
    assert ungrouped["total_edges"] >= 1
    assert any(
        e["source_file"] == "src/mylib/__init__.py" and e["target_file"] == "src/mylib/core.py"
        for e in ungrouped["edges"]
    )
    # Ưu tiên ký hiệu public exported (không bắt đầu bằng '_')
    ep_labels = [ep["label"].removesuffix("()") for ep in ov["start_here"]["entry_points"]]
    assert any(lbl in ("entry_export", "parse_document") for lbl in ep_labels)
    assert not ep_labels[0].startswith("_")

    # Goal-based reading_orders đi kèm overview tôn trọng SourcePolicy
    for goal_key in ("learn", "debug", "modify"):
        assert goal_key in ov["reading_orders"]
        assert all("secrets/" not in str(it.get("file") or "") for it in ov["reading_orders"][goal_key])


def test_a02_overview_reading_order_ranks_public_api_above_private_helpers(tmp_path: Path, index_project) -> None:
    """A02: overview reading_orders['learn'] và entry_points đặt hàm/lớp public trên helper '_' và dunder."""
    root = tmp_path / "markitdown_overview"
    _write(root, "pyproject.toml", '[project]\nname = "docconv"\nversion = "0.1.0"\n')
    _write(
        root,
        "src/docconv/__init__.py",
        (
            "from src.docconv.core import DocConverter, _convert_picture_to_markdown\n\n"
            "def main():\n"
            "    return DocConverter().convert('a.txt')\n"
        ),
    )
    _write(
        root,
        "src/docconv/core.py",
        (
            "def _convert_picture_to_markdown(img):\n"
            "    return 'md'\n\n"
            "class DocConverter:\n"
            "    def __unicode__(self):\n"
            "        return 'DocConverter'\n\n"
            "    def _private_step(self, x):\n"
            "        return x\n\n"
            "    def convert(self, x):\n"
            "        return self._private_step(x)\n"
        ),
    )
    store, _, _ = index_project(root)
    ov = build_overview(store, root, lang="en")
    learn_labels = [
        it["label"].removesuffix("()").rsplit(".", 1)[-1]
        for it in ov["reading_orders"]["learn"]
        if it["kind"] != "file"
    ]
    assert "main" in learn_labels
    assert "convert" in learn_labels or "DocConverter" in learn_labels
    pub_idx = min(learn_labels.index(lbl) for lbl in ("main", "DocConverter", "convert") if lbl in learn_labels)
    for priv in ("_convert_picture_to_markdown", "__unicode__", "_private_step"):
        if priv in learn_labels:
            assert pub_idx < learn_labels.index(priv), learn_labels
