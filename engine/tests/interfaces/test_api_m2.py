"""Kiểm thử API HTTP cho các route M2 (`/c4`, `/stack`, `/infra`, `/architecture/compare`)."""
from __future__ import annotations

import json
import time
from pathlib import Path

import pytest
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.testclient import TestClient

from nexgraph_engine.analysis.query.model_view import MODEL_AUDIENCE_HEADER
from nexgraph_engine.interfaces.api import routes_m2, routes_projects
from nexgraph_engine.interfaces.api.errors import ApiError, error_response
from nexgraph_engine.interfaces.api.services import Services

_M2_ENDPOINTS = ("/c4", "/stack", "/infra", "/architecture/compare")


def _write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def _build_test_app(services: Services) -> FastAPI:
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    app.state.services = services

    @app.exception_handler(ApiError)
    async def _api_error(_: Request, exc: ApiError):
        return error_response(exc.status, exc.code, exc.message)

    @app.exception_handler(RequestValidationError)
    async def _validation(_: Request, exc: RequestValidationError):
        first = exc.errors()[0] if exc.errors() else {}
        where = ".".join(str(p) for p in first.get("loc", ())[1:]) or "request"
        return error_response(400, "bad_param", f"Tham số không hợp lệ ({where}): {first.get('msg', '')}")

    app.include_router(routes_projects.router)
    app.include_router(routes_m2.router)
    return app


class _M2Api:
    def __init__(self, client: TestClient) -> None:
        self.client = client

    def open_and_index(self, root: Path) -> str:
        opened = self.client.post("/v1/projects", json={"path": str(root)})
        assert opened.status_code == 200, opened.text
        pid = str(opened.json()["project_id"])
        started = self.client.post(f"/v1/projects/{pid}/index")
        assert started.status_code == 202, started.text
        job_id = started.json()["job_id"]
        deadline = time.time() + 30
        while time.time() < deadline:
            job = self.client.get(f"/v1/jobs/{job_id}").json()
            if job["state"] in ("done", "error", "cancelled"):
                assert job["state"] == "done", job
                return pid
            time.sleep(0.02)
        raise AssertionError("index job timed out")


@pytest.fixture
def m2_api(tmp_path: Path):
    services = Services(tmp_path / "appdata")
    app = _build_test_app(services)
    client = TestClient(app)
    yield _M2Api(client)
    services.shutdown()


def _create_fullstack_repo(root: Path) -> None:
    _write(
        root,
        "package.json",
        json.dumps({
            "name": "order-platform",
            "version": "1.0.0",
            "dependencies": {
                "@nestjs/common": "^10.0.0",
                "pg": "^8.11.0",
                "ioredis": "^5.3.0",
                "stripe": "^14.0.0",
            },
            "devDependencies": {
                "vitest": "^1.0.0",
            },
        }),
    )
    _write(
        root,
        ".env.example",
        "DATABASE_URL=postgres://localhost:5432/app\nREDIS_HOST=localhost\n",
    )
    _write(
        root,
        ".env",
        "DATABASE_URL=postgres://prod:REAL_DOTENV_SECRET@db/prod\nJWT_SECRET=DOTENV_JWT_SECRET\n",
    )
    _write(
        root,
        "Dockerfile",
        "FROM node:20-alpine\nEXPOSE 3000\nENV NODE_ENV=production\n",
    )
    _write(
        root,
        "docker-compose.yml",
        (
            "services:\n"
            "  api:\n"
            "    build: .\n"
            "    ports:\n"
            "      - '3000:3000'\n"
            "    environment:\n"
            "      COMPOSE_API_KEY: SUPER_SECRET_COMPOSE_VALUE\n"
            "      REDIS_HOST: redis\n"
            "  redis:\n"
            "    image: redis:7-alpine\n"
        ),
    )
    _write(
        root,
        "k8s/deploy.yaml",
        (
            "apiVersion: apps/v1\n"
            "kind: Deployment\n"
            "metadata:\n"
            "  name: order-api\n"
            "spec:\n"
            "  template:\n"
            "    spec:\n"
            "      containers:\n"
            "        - name: api\n"
            "          image: order-api:latest\n"
            "          ports:\n"
            "            - containerPort: 3000\n"
            "          env:\n"
            "            - name: K8S_DB_PASS\n"
            "              value: K8S_INLINE_SECRET_SHOULD_NOT_LEAK\n"
            "---\n"
            "apiVersion: v1\n"
            "kind: Secret\n"
            "metadata:\n"
            "  name: api-secret\n"
            "data:\n"
            "  K8S_SECRET_KEY: SzhzU2VjcmV0VmFsdWU=\n"
        ),
    )
    _write(
        root,
        ".github/workflows/ci.yml",
        (
            "name: CI\n"
            "on: [push]\n"
            "jobs:\n"
            "  test:\n"
            "    runs-on: ubuntu-latest\n"
            "    env:\n"
            "      CI_TOKEN: CI_SECRET_TOKEN_VALUE\n"
            "    steps:\n"
            "      - uses: actions/checkout@v4\n"
            "      - run: npm test\n"
        ),
    )
    _write(
        root,
        "src/domain/order.ts",
        (
            "import { OrderController } from '../presentation/order.controller';\n\n"
            "export class OrderEntity {\n"
            "  constructor(public readonly id: string) {}\n"
            "  describe() { return OrderController.name; }\n"
            "}\n"
        ),
    )
    _write(
        root,
        "src/application/order.service.ts",
        (
            "import { OrderEntity } from '../domain/order';\n"
            "import { OrderRepository } from '../infrastructure/order.repo';\n\n"
            "export class OrderService {\n"
            "  constructor(private readonly repo: OrderRepository) {}\n"
            "  create(id: string) {\n"
            "    const entity = new OrderEntity(id);\n"
            "    return this.repo.save(entity);\n"
            "  }\n"
            "}\n"
        ),
    )
    _write(
        root,
        "src/infrastructure/order.repo.ts",
        (
            "import pg from 'pg';\n"
            "import { OrderEntity } from '../domain/order';\n\n"
            "export class OrderRepository {\n"
            "  save(entity: OrderEntity) {\n"
            "    const url = process.env.DATABASE_URL;\n"
            "    const extra = process.env.MISSING_EXAMPLE_KEY;\n"
            "    return { pg, url, extra, id: entity.id };\n"
            "  }\n"
            "}\n"
        ),
    )
    _write(
        root,
        "src/presentation/order.controller.ts",
        (
            "import { OrderService } from '../application/order.service';\n\n"
            "export class OrderController {\n"
            "  constructor(private readonly svc: OrderService) {}\n"
            "  postOrder() { return this.svc.create('1'); }\n"
            "}\n"
        ),
    )


def test_m2_endpoints_normal_lang_and_secret_safety(m2_api: _M2Api, tmp_path: Path) -> None:
    root = tmp_path / "fullstack_repo"
    _create_fullstack_repo(root)
    pid = m2_api.open_and_index(root)

    # 1. GET /c4 (vi & en)
    r_c4_vi = m2_api.client.get(f"/v1/projects/{pid}/c4")
    assert r_c4_vi.status_code == 200, r_c4_vi.text
    c4_vi = r_c4_vi.json()
    assert set(c4_vi["levels"]) == {"context", "container", "component"}
    assert "C4Context" in c4_vi["mermaid"]["context"]
    assert "!include <C4/C4_Container>" in c4_vi["plantuml"]["container"]
    ctx_labels = {n["label"] for n in c4_vi["levels"]["context"]["nodes"]}
    assert {"PostgreSQL", "Redis"} <= ctx_labels
    assert c4_vi["stats"]["containers"] >= 1

    r_c4_en = m2_api.client.get(f"/v1/projects/{pid}/c4", params={"lang": "en"})
    assert r_c4_en.status_code == 200, r_c4_en.text
    sys_vi = next(n for n in c4_vi["levels"]["context"]["nodes"] if n["id"] == "sys:main")
    sys_en = next(n for n in r_c4_en.json()["levels"]["context"]["nodes"] if n["id"] == "sys:main")
    assert sys_vi["description"] != sys_en["description"]

    # 2. GET /stack
    r_stack = m2_api.client.get(f"/v1/projects/{pid}/stack", params={"lang": "en"})
    assert r_stack.status_code == 200, r_stack.text
    stack = r_stack.json()
    assert stack["stats"]["manifests_count"] == 1
    assert stack["stats"]["total_deps"] == 5
    deps_by_name = {d["name"]: d for d in stack["dependencies"]}
    assert deps_by_name["pg"]["import_files_count"] >= 1
    assert deps_by_name["pg"]["radar_ring"] in ("Adopt", "Trial", "Assess", "Hold")
    assert deps_by_name["stripe"]["unused_declared"] is True

    # 3. GET /infra (kiểm tra tuyệt đối không rò rỉ giá trị bí mật ở cả chế độ thường)
    r_infra = m2_api.client.get(f"/v1/projects/{pid}/infra")
    assert r_infra.status_code == 200, r_infra.text
    infra = r_infra.json()
    assert infra["stats"]["dockerfiles"] == 1
    assert infra["stats"]["compose_services"] == 2
    assert infra["stats"]["k8s_resources"] == 1  # Secret bị bỏ qua
    assert infra["stats"]["ci_pipelines"] == 1
    env_by_key = {e["key"]: e for e in infra["env_vars"]}
    assert env_by_key["DATABASE_URL"]["defined_in_example"] is True
    assert env_by_key["MISSING_EXAMPLE_KEY"]["missing_in_example"] is True
    assert "COMPOSE_API_KEY" in env_by_key
    assert "CI_TOKEN" in env_by_key
    assert "JWT_SECRET" not in env_by_key  # Chỉ có trong .env thật -> không bao giờ đọc
    assert "K8S_SECRET_KEY" not in env_by_key

    infra_dump = json.dumps(infra, ensure_ascii=False)
    for secret in (
        "REAL_DOTENV_SECRET",
        "DOTENV_JWT_SECRET",
        "SUPER_SECRET_COMPOSE_VALUE",
        "K8S_INLINE_SECRET_SHOULD_NOT_LEAK",
        "SzhzU2VjcmV0VmFsdWU=",
        "CI_SECRET_TOKEN_VALUE",
    ):
        assert secret not in infra_dump

    # 4. GET /architecture/compare (vi & en + phát hiện vi phạm)
    r_cmp_vi = m2_api.client.get(f"/v1/projects/{pid}/architecture/compare")
    assert r_cmp_vi.status_code == 200, r_cmp_vi.text
    cmp_vi = r_cmp_vi.json()
    assert cmp_vi["detected_pattern"]["id"]
    assert len(cmp_vi["canonical_layers"]) >= 1
    assert len(cmp_vi["violations"]) >= 1
    assert any(v["file"] == "src/domain/order.ts" for v in cmp_vi["violations"])

    r_cmp_en = m2_api.client.get(f"/v1/projects/{pid}/architecture/compare", params={"lang": "en"})
    assert r_cmp_en.status_code == 200, r_cmp_en.text
    cmp_en = r_cmp_en.json()
    assert cmp_en["violations"][0]["message"] != cmp_vi["violations"][0]["message"]


def test_m2_empty_project_and_validation_and_unknown_project(m2_api: _M2Api, tmp_path: Path) -> None:
    empty_root = tmp_path / "empty_proj"
    empty_root.mkdir()
    pid = m2_api.open_and_index(empty_root)

    for endpoint in _M2_ENDPOINTS:
        ok = m2_api.client.get(f"/v1/projects/{pid}{endpoint}")
        assert ok.status_code == 200, (endpoint, ok.text)

        bad_lang = m2_api.client.get(f"/v1/projects/{pid}{endpoint}", params={"lang": "fr"})
        assert bad_lang.status_code == 400
        assert bad_lang.json()["error"]["code"] == "bad_param"

        missing = m2_api.client.get(f"/v1/projects/unknown-project-id{endpoint}")
        assert missing.status_code == 404
        assert missing.json()["error"]["code"] == "unknown_project"

    assert m2_api.client.get(f"/v1/projects/{pid}/c4").json()["stats"]["containers"] == 0
    assert m2_api.client.get(f"/v1/projects/{pid}/stack").json()["dependencies"] == []
    assert m2_api.client.get(f"/v1/projects/{pid}/infra").json()["env_vars"] == []
    assert m2_api.client.get(f"/v1/projects/{pid}/architecture/compare").json()["violations"] == []


def test_m2_model_audience_redacts_excluded_and_env_files(m2_api: _M2Api, tmp_path: Path) -> None:
    root = tmp_path / "policy_m2"
    _write(
        root,
        "package.json",
        json.dumps({"name": "policy-app", "dependencies": {"express": "^4.18.0", "ioredis": "^5.3.0"}}),
    )
    _write(root, ".env.example", "PUBLIC_EXAMPLE_KEY=example\n")
    _write(root, ".env", "TOP_SECRET_ENV=NEVER_READ_THIS_VALUE\n")
    _write(
        root,
        "docker-compose.yml",
        "services:\n  api:\n    image: node:20\n    environment:\n      SECRET_TOKEN: COMPOSE_SECRET_123\n",
    )
    _write(
        root,
        "docker-compose.excluded.yml",
        "services:\n  hidden_svc:\n    image: alpine\n    environment:\n      HIDDEN_COMPOSE_KEY: VAL\n",
    )
    _write(
        root,
        "src/domain/model.ts",
        "export class DomainModel { run() { return process.env.PUBLIC_VAR; } }\n",
    )
    _write(
        root,
        "src/domain/excluded_leak.ts",
        (
            "import Redis from 'ioredis';\n"
            "import { PublicCtrl } from '../presentation/public.ctrl';\n"
            "export class ExcludedDomain {\n"
            "  call() { return { r: Redis, c: PublicCtrl, k: process.env.EXCLUDED_FILE_KEY }; }\n"
            "}\n"
        ),
    )
    _write(
        root,
        "src/application/use_case.ts",
        "import { DomainModel } from '../domain/model';\nexport class UseCase { run() { return new DomainModel().run(); } }\n",
    )
    _write(
        root,
        "src/infrastructure/repo.ts",
        "import { DomainModel } from '../domain/model';\nexport class Repo { load() { return new DomainModel(); } }\n",
    )
    _write(
        root,
        "src/presentation/public.ctrl.ts",
        "import { UseCase } from '../application/use_case';\nexport class PublicCtrl { u = new UseCase(); }\n",
    )
    _write(
        root,
        "secrets/credentials_helper.py",
        "import os\nSECRET_FROM_CREDS = os.getenv('CRED_SECRET_KEY')\n",
    )

    pid = m2_api.open_and_index(root)

    # Thêm .gitignore sau khi index để kiểm chứng SourcePolicy lọc động cả dữ liệu đã lưu trong graph.db
    _write(
        root,
        ".gitignore",
        ".env\nsrc/domain/excluded_leak.ts\ndocker-compose.excluded.yml\n",
    )

    # User thường thấy docker-compose.excluded.yml và excluded_leak.ts (nhưng không thấy giá trị bí mật)
    normal_infra = m2_api.client.get(f"/v1/projects/{pid}/infra").json()
    assert any(c["file"] == "docker-compose.excluded.yml" for c in normal_infra["containers"])
    normal_stack = m2_api.client.get(f"/v1/projects/{pid}/stack").json()
    normal_ioredis = next(d for d in normal_stack["dependencies"] if d["name"] == "ioredis")
    assert "src/domain/excluded_leak.ts" in normal_ioredis["importing_files"]
    normal_cmp = m2_api.client.get(f"/v1/projects/{pid}/architecture/compare").json()
    assert any(v["file"] == "src/domain/excluded_leak.ts" for v in normal_cmp["violations"])

    # Audience = model phải ẩn hoàn toàn .env, .env.example, excluded_leak.ts, docker-compose.excluded.yml, credentials_helper.py
    hdr = {MODEL_AUDIENCE_HEADER: "model"}
    forbidden_tokens = (
        ".env",
        "NEVER_READ_THIS_VALUE",
        "COMPOSE_SECRET_123",
        "excluded_leak",
        "docker-compose.excluded.yml",
        "HIDDEN_COMPOSE_KEY",
        "EXCLUDED_FILE_KEY",
        "credentials_helper",
        "CRED_SECRET_KEY",
    )

    for endpoint in _M2_ENDPOINTS:
        resp = m2_api.client.get(f"/v1/projects/{pid}{endpoint}", headers=hdr)
        assert resp.status_code == 200, (endpoint, resp.text)
        dump = json.dumps(resp.json(), ensure_ascii=False)
        for token in forbidden_tokens:
            assert token not in dump, (endpoint, token)

    model_stack = m2_api.client.get(f"/v1/projects/{pid}/stack", headers=hdr).json()
    ioredis_dep = next(d for d in model_stack["dependencies"] if d["name"] == "ioredis")
    assert ioredis_dep["import_files_count"] == 0
    assert ioredis_dep["importing_files"] == []

    model_cmp = m2_api.client.get(f"/v1/projects/{pid}/architecture/compare", headers=hdr).json()
    assert model_cmp["violations"] == []
