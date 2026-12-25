"""Kiểm thử sinh sơ đồ kiến trúc C4 (Context / Container / Component) và xuất Mermaid / PlantUML."""
from __future__ import annotations

import json
from pathlib import Path

from nexgraph_engine.analysis.c4 import build_c4, export_c4_mermaid, export_c4_plantuml
from nexgraph_engine.analysis.query.source_policy import SourcePolicy


def _write(root: Path, rel: str, text: str) -> None:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def test_build_c4_multi_container_and_external_services(tmp_path: Path, index_project) -> None:
    root = tmp_path / "saas_platform"
    _write(
        root,
        "package.json",
        json.dumps(
            {
                "name": "saas-platform",
                "workspaces": ["apps/*"],
                "dependencies": {
                    "react": "^19.0.0",
                    "@nestjs/core": "^10.0.0",
                    "pg": "^8.11.0",
                    "ioredis": "^5.4.0",
                    "stripe": "^16.0.0",
                    "bullmq": "^5.0.0",
                },
            }
        ),
    )
    _write(
        root,
        "docker-compose.yml",
        (
            "services:\n"
            "  api:\n"
            "    build: ./apps/api\n"
            "    environment:\n"
            "      - DATABASE_URL\n"
            "      - REDIS_URL\n"
            "      - STRIPE_SECRET_KEY\n"
            "  postgres:\n"
            "    image: postgres:16\n"
            "  redis:\n"
            "    image: redis:7\n"
        ),
    )
    _write(
        root,
        ".env.example",
        "DATABASE_URL=postgres://user:pass@localhost:5432/app\nREDIS_URL=redis://localhost:6379\nSTRIPE_SECRET_KEY=sk_test_example\n",
    )
    _write(root, "db/schema.sql", "CREATE TABLE public.orders (id uuid PRIMARY KEY, total int);\n")
    _write(
        root,
        "apps/web/src/pages/orders_page.ts",
        "import { fetchOrders } from '../api/orders_client';\nexport function renderOrders() { return fetchOrders(); }\n",
    )
    _write(
        root,
        "apps/web/src/api/orders_client.ts",
        "export async function fetchOrders() { return fetch('/api/orders'); }\n",
    )
    _write(
        root,
        "apps/api/src/orders/orders.controller.ts",
        "import { OrdersService } from './orders.service';\nexport class OrdersController {\n  list() { return new OrdersService().list(); }\n}\n",
    )
    _write(
        root,
        "apps/api/src/orders/orders.service.ts",
        "import { OrdersRepo } from './orders.repo';\nexport class OrdersService {\n  list() { return new OrdersRepo().findAll(); }\n}\n",
    )
    _write(
        root,
        "apps/api/src/orders/orders.repo.ts",
        "export class OrdersRepo {\n  findAll() { return []; }\n}\n",
    )
    _write(
        root,
        "apps/api/src/admin/admin.controller.ts",
        "export class AdminController {\n  audit() { return true; }\n}\n",
    )
    _write(
        root,
        "apps/worker/src/jobs/billing.worker.ts",
        "export class BillingWorker {\n  process() { return true; }\n}\n",
    )

    store, _, _ = index_project(root)
    result = build_c4(store, root)

    assert set(result.keys()) >= {"levels", "mermaid", "plantuml", "stats", "evidence"}
    levels = result["levels"]
    assert set(levels.keys()) == {"context", "container", "component"}

    # Context level: primary system + inferred actors + external services
    ctx_nodes = levels["context"]["nodes"]
    ctx_labels = {n["label"] for n in ctx_nodes}
    assert any(n["kind"] == "system" for n in ctx_nodes)
    assert "User" in ctx_labels
    assert "Admin" in ctx_labels
    assert {"PostgreSQL", "Redis", "Stripe"} <= ctx_labels
    for svc in [n for n in ctx_nodes if n["kind"] == "external_service"]:
        assert svc["confidence"] in ("EXTRACTED", "INFERRED")

    # Container level: Web App, API Server, Worker / Queue, Database, Cache
    cont_labels = {n["label"] for n in levels["container"]["nodes"]}
    assert {"Web App", "API Server", "Worker / Queue", "Database", "Cache"} <= cont_labels
    assert len(levels["container"]["edges"]) >= 1

    # Component level: built from khoi_kien_truc / blocks & inter-block canh links
    comp_nodes = levels["component"]["nodes"]
    assert len(comp_nodes) >= 1
    assert result["stats"]["actors"] >= 2
    assert result["stats"]["external_services"] >= 3
    assert result["stats"]["containers"] >= 5
    assert result["stats"]["components"] == len(comp_nodes)

    # Mermaid & PlantUML exports present for all 3 levels
    for lvl, header in (("context", "C4Context"), ("container", "C4Container"), ("component", "C4Component")):
        mmd = result["mermaid"][lvl]
        puml = result["plantuml"][lvl]
        assert header in mmd
        assert puml.startswith("@startuml")
        assert "@enduml" in puml
        assert "http://" not in puml and "https://" not in puml


def test_build_c4_keep_file_redacts_secrets_and_never_reads_dotenv(tmp_path: Path, index_project) -> None:
    root = tmp_path / "secure_app"
    _write(root, "pyproject.toml", '[project]\nname = "secure-app"\ndependencies = ["fastapi>=0.110", "redis>=5.0"]\n')
    _write(root, "src/api/routes.py", "from src.api.service import run\ndef endpoint(): return run()\n")
    _write(root, "src/api/service.py", "def run(): return 'ok'\n")
    # Real .env MUST NEVER be read even without keep_file
    _write(root, ".env", "STRIPE_SECRET_KEY=sk_live_REAL_SECRET_12345\nOPENAI_API_KEY=sk-REAL-OPENAI\n")
    # Sensitive files excluded by SourcePolicy
    _write(root, "secrets/credentials.py", "def load_vault(): return 'secret'\n")
    _write(root, "secrets/package.json", json.dumps({"dependencies": {"kafkajs": "^2.0.0", "mongoose": "^8.0.0"}}))

    store, _, _ = index_project(root)
    # Add an isolated community containing only secrets/credentials.py to verify khoi_kien_truc filtering
    store.add_community("SecretVault", 1.0, ["secrets/credentials.py"])
    store.commit()

    policy = SourcePolicy(root, store.last_exclude())
    c4 = build_c4(store, root, keep_file=policy.allows)

    dumped = json.dumps(c4, ensure_ascii=False)
    assert "sk_live_REAL_SECRET_12345" not in dumped
    assert "sk-REAL-OPENAI" not in dumped
    assert "credentials" not in dumped
    assert "SecretVault" not in dumped
    assert "secrets" not in dumped

    ext_labels = {n["label"] for n in c4["levels"]["context"]["nodes"] if n["kind"] == "external_service"}
    assert "Redis" in ext_labels
    assert "Stripe" not in ext_labels
    assert "LLM/OpenAI" not in ext_labels
    assert "Kafka" not in ext_labels
    assert "MongoDB" not in ext_labels


def test_c4_exporters_escape_untrusted_labels_and_handle_empty_project(tmp_path: Path, index_project) -> None:
    malicious_data = {
        "project_name": 'Proj"<script>alert(1)</script>;\n%%inject',
        "levels": {
            "context": {
                "nodes": [
                    {"id": "actor:user", "label": 'User";\nRel(a,b,"x")', "kind": "actor", "technology": "", "description": "End#User<>"},
                    {"id": "sys:main", "label": "Core {App}", "kind": "system", "technology": "Py", "description": "Line1\nLine2"},
                    {"id": "ext:s3", "label": "S3 [Bucket]", "kind": "external_service", "technology": "AWS", "description": "Object;Store"},
                ],
                "edges": [
                    {"id": "e0", "source": "actor:user", "target": "sys:main", "label": 'Calls "API";', "technology": "HTTP\n2"},
                    {"id": "e1", "source": "sys:main", "target": "ext:s3", "label": "Uploads", "technology": ""},
                ],
            },
            "container": {
                "nodes": [
                    {"id": "cont:cli", "label": "CLI", "kind": "container", "technology": "Python", "description": "CLI tool"},
                    {"id": "cont:db", "label": "DB", "kind": "container_db", "technology": "SQLite", "description": "Local DB"},
                ],
                "edges": [{"id": "e0", "source": "cont:cli", "target": "cont:db", "label": "Reads", "technology": "SQL"}],
            },
            "component": {
                "nodes": [{"id": "comp:1", "label": "Auth;Module", "kind": "component", "technology": "TS", "description": "Auth"}],
                "edges": [],
            },
        },
    }

    mmd_ctx = export_c4_mermaid(malicious_data, "context")
    assert "C4Context" in mmd_ctx
    assert "<script>" not in mmd_ctx
    assert "%%inject" not in mmd_ctx
    assert ";" not in mmd_ctx
    assert 'Rel(c0, c1, "Calls API", "HTTP 2")' in mmd_ctx

    puml_cont = export_c4_plantuml(malicious_data, "container")
    assert puml_cont.startswith("@startuml")
    assert "!include <C4/C4_Container>" in puml_cont
    assert 'Container(c0, "CLI", "Python", "CLI tool")' in puml_cont
    assert 'ContainerDb(c1, "DB", "SQLite", "Local DB")' in puml_cont
    assert "@enduml" in puml_cont

    puml_comp = export_c4_plantuml(malicious_data, "component")
    assert 'Component(c0, "Auth Module", "TS", "Auth")' in puml_comp

    # Empty project fallback
    empty_root = tmp_path / "empty_proj"
    empty_root.mkdir()
    store, _, _ = index_project(empty_root)
    empty_c4 = build_c4(store, empty_root)
    assert empty_c4["stats"]["actors"] == 0
    assert empty_c4["stats"]["external_services"] == 0
    assert empty_c4["stats"]["components"] == 0
    assert "C4Context" in empty_c4["mermaid"]["context"]
    assert "@startuml" in empty_c4["plantuml"]["context"]


def test_c4_projection_preserves_canonical_ids_and_ungrouped(tmp_path: Path, index_project) -> None:
    """[B01] Chuyển đổi giữa C4 và Logic/Capability giữ nguyên 1 canonical_id cho dịch vụ dùng chung."""
    from nexgraph_engine.analysis.arch.builder import build_architecture_projection

    root = tmp_path / "c4_proj"
    _write(root, "src/api/orders_controller.py", "from src.shared.logger import log\ndef handle(): return log()\n")
    _write(root, "src/auth/login_service.py", "from src.shared.logger import log\ndef login(): return log()\n")
    _write(root, "src/shared/logger.py", "def log(): return 'ok'\n")
    _write(root, "src/shared/metrics.py", "def track(): return 1\n")
    _write(root, "scripts/oneoff.py", "def main(): return 1\n")

    store, _, _ = index_project(root)
    c4_proj = build_architecture_projection(store.conn, view="c4", parent="dir:src", root=root, focus="dir:src/shared")
    folder_proj = build_architecture_projection(store.conn, view="folder", parent="dir:src", root=root, focus="dir:src/shared")

    assert c4_proj["edge_set_hash"] == folder_proj["edge_set_hash"]
    assert c4_proj["focus"]["found"] is True
    assert c4_proj["focus"]["canonical_id"] == folder_proj["focus"]["canonical_id"] == "dir:src/shared"
    assert any(item["canonical_id"] == "dir:src/shared" for item in c4_proj["c4_links"])
    assert c4_proj["ungrouped_overview"]["id"] == "ungrouped:overview"


def test_deployment_is_declared_not_observed(tmp_path: Path, index_project) -> None:
    root = tmp_path / "c4_deploy_proj"
    _write(root, "services/a/api.py", "def handle_a():\n    return 'a'\n")
    _write(root, "services/b/api.py", "def handle_b():\n    return 'b'\n")
    _write(
        root,
        ".github/workflows/ci.yml",
        (
            "name: CI\non: [push]\njobs:\n"
            "  build-a:\n    runs-on: ubuntu-latest\n    steps:\n"
            "      - run: docker build -t api:v1 services/a\n"
            "  build-b:\n    runs-on: ubuntu-latest\n    steps:\n"
            "      - run: docker build -t api:v2 services/b\n"
        ),
    )
    _write(
        root,
        "k8s/deployments.yaml",
        (
            "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: api\n  namespace: ns-a\n"
            "spec:\n  template:\n    spec:\n      containers:\n        - name: api\n          image: api:v1\n"
            "---\n"
            "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: api\n  namespace: ns-b\n"
            "spec:\n  template:\n    spec:\n      containers:\n        - name: api\n          image: api:v2\n"
        ),
    )

    store, _, _ = index_project(root)
    c4 = build_c4(store, root, projection="deployment", level="component")
    proj = c4["projection_data"]
    assert proj["projection"] == "deployment"
    assert proj["unobserved_runtime"] is True
    assert proj["missing_manifests"] is False

    comp_nodes = {n["id"]: n for n in c4["levels"]["component"]["nodes"]}
    links = {lnk["c4_node_id"]: lnk for lnk in proj["links"]}
    id_a = next(cid for cid, n in comp_nodes.items() if "services/a" in (n.get("file") or ""))
    id_b = next(cid for cid, n in comp_nodes.items() if "services/b" in (n.get("file") or ""))

    assert links[id_a]["provenance"] == "declared"
    assert "k8s:deployment:ns-a:api" in links[id_a]["deployment_ids"]
    assert "oci:api:v1" in links[id_a]["deployment_ids"]
    assert "k8s:deployment:ns-b:api" not in links[id_a]["deployment_ids"]

    assert "k8s:deployment:ns-b:api" in links[id_b]["deployment_ids"]
    assert "k8s:deployment:ns-a:api" not in links[id_b]["deployment_ids"]

    # Đổi tag trên workflow CI: không còn liên kết giả tới workflow cho image cũ api:v1
    _write(
        root,
        ".github/workflows/ci.yml",
        (
            "name: CI\non: [push]\njobs:\n"
            "  build-a:\n    runs-on: ubuntu-latest\n    steps:\n"
            "      - run: docker build -t api:v9 services/a\n"
        ),
    )
    c4_updated = build_c4(store, root, projection="deployment", level="component")
    links_updated = {lnk["c4_node_id"]: lnk for lnk in c4_updated["projection_data"]["links"]}
    assert "oci:api:v1" not in links_updated[id_a]["deployment_ids"]


def test_c4_projection_missing_manifests_sequence_and_source_policy(tmp_path: Path, index_project) -> None:
    root = tmp_path / "c4_no_manifest"
    _write(root, "services/api/handler.py", "def endpoint():\n    return 'ok'\n")
    _write(root, "secrets/credentials.py", "def secret_fn():\n    return 'secret'\n")
    _write(root, ".gitignore", "secrets/\n")

    store, _, _ = index_project(root)
    policy = SourcePolicy(root, store.last_exclude())
    c4_dep = build_c4(store, root, keep_file=policy.allows, projection="deployment", level="component")
    assert c4_dep["projection_data"]["missing_manifests"] is True
    assert all(lnk["deployment_ids"] == [] for lnk in c4_dep["projection_data"]["links"])

    c4_seq = build_c4(store, root, keep_file=policy.allows, projection="sequence", level="component")
    assert c4_seq["projection_data"]["projection"] == "sequence"
    dumped = json.dumps(c4_seq, ensure_ascii=False)
    assert "secrets/credentials.py" not in dumped
