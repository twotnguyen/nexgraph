"""Kiểm thử API HTTP cho `/overview`, `/api/routes`, `/api/route-sequence` và `/api/routes/export`."""
from __future__ import annotations

import json
import time
from pathlib import Path

import pytest
import yaml
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.testclient import TestClient

from nexgraph_engine.analysis.query.model_view import MODEL_AUDIENCE_HEADER
from nexgraph_engine.interfaces.api import routes_api_catalog, routes_projects
from nexgraph_engine.interfaces.api.errors import ApiError, error_response
from nexgraph_engine.interfaces.api.services import Services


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
    app.include_router(routes_api_catalog.router)
    return app


class _CatalogApi:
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
def catalog_api(tmp_path: Path):
    services = Services(tmp_path / "appdata")
    app = _build_test_app(services)
    client = TestClient(app)
    yield _CatalogApi(client)
    services.shutdown()


def _create_nestjs_shop(root: Path) -> None:
    _write(
        root,
        "package.json",
        json.dumps({"name": "shop-api", "dependencies": {"@nestjs/common": "^10.0.0"}}),
    )
    _write(
        root,
        "db/schema.sql",
        "CREATE TABLE public.orders (id uuid PRIMARY KEY, total int);\n",
    )
    _write(
        root,
        "src/orders/dto/order.dto.ts",
        "export class CreateOrderDto { total: number; }\nexport class OrderResponseDto { id: string; }\n",
    )
    _write(root, "src/orders/auth.guard.ts", "export class JwtAuthGuard {}\n")
    _write(
        root,
        "src/orders/orders.repository.ts",
        (
            "export class OrdersRepository {\n"
            "  saveOrder(dto: any) {\n"
            "    return prisma.orders.create({ data: dto });\n"
            "  }\n"
            "  findById(id: string) {\n"
            "    return prisma.orders.findUnique({ where: { id } });\n"
            "  }\n"
            "}\n"
        ),
    )
    _write(
        root,
        "src/orders/orders.service.ts",
        (
            "import { OrdersRepository } from './orders.repository';\n"
            "import { CreateOrderDto, OrderResponseDto } from './dto/order.dto';\n\n"
            "export class OrdersService {\n"
            "  constructor(private readonly repo: OrdersRepository) {}\n"
            "  create(dto: CreateOrderDto): OrderResponseDto {\n"
            "    return this.repo.saveOrder(dto);\n"
            "  }\n"
            "  getOne(id: string): OrderResponseDto {\n"
            "    return this.repo.findById(id);\n"
            "  }\n"
            "}\n"
        ),
    )
    _write(
        root,
        "src/orders/orders.controller.ts",
        (
            "import { OrdersService } from './orders.service';\n"
            "import { CreateOrderDto, OrderResponseDto } from './dto/order.dto';\n"
            "import { JwtAuthGuard } from './auth.guard';\n\n"
            "@Controller('api/orders')\n"
            "@UseGuards(JwtAuthGuard)\n"
            "export class OrdersController {\n"
            "  constructor(private readonly ordersService: OrdersService) {}\n\n"
            "  @Post()\n"
            "  createOrder(@Body() body: CreateOrderDto): Promise<OrderResponseDto> {\n"
            "    return this.ordersService.create(body);\n"
            "  }\n\n"
            "  @Get(':id')\n"
            "  getOrder(@Param('id') id: string): Promise<OrderResponseDto> {\n"
            "    return this.ordersService.getOne(id);\n"
            "  }\n"
            "}\n"
        ),
    )
    _write(
        root,
        "src/health/health.controller.ts",
        (
            "export class HealthService {\n"
            "  ping() { return { ok: true }; }\n"
            "}\n\n"
            "@Controller('api/health')\n"
            "export class HealthController {\n"
            "  constructor(private readonly svc: HealthService) {}\n"
            "  @Get()\n"
            "  check() {\n"
            "    return this.svc.ping();\n"
            "  }\n"
            "}\n"
        ),
    )
    _write(
        root,
        "web/client.ts",
        (
            "export async function submitOrder() {\n"
            "  return fetch('/api/orders', { method: 'POST' });\n"
            "}\n"
            "export async function checkLegacy() {\n"
            "  return fetch('/api/legacy/status');\n"
            "}\n"
        ),
    )


def test_overview_routes_sequence_and_export_endpoints(catalog_api: _CatalogApi, tmp_path: Path) -> None:
    root = tmp_path / "shop_api"
    _create_nestjs_shop(root)
    pid = catalog_api.open_and_index(root)

    # 1. GET /overview (vi & en + validation)
    r_vi = catalog_api.client.get(f"/v1/projects/{pid}/overview")
    assert r_vi.status_code == 200, r_vi.text
    ov_vi = r_vi.json()
    assert ov_vi["project_id"] == pid
    assert ov_vi["identity"]["project_type"] == "backend"
    assert ov_vi["metrics"]["routes"] == 3
    assert ov_vi["metrics"]["tables"] == 1
    assert len(ov_vi["start_here"]["central_files"]) >= 1
    assert any(c["id"] == "api" and c["count"] == 3 for c in ov_vi["preview_cards"])

    r_en = catalog_api.client.get(f"/v1/projects/{pid}/overview", params={"lang": "en"})
    assert r_en.status_code == 200, r_en.text
    assert r_en.json()["metrics"]["health_scope_note"] != ov_vi["metrics"]["health_scope_note"]

    r_bad_lang = catalog_api.client.get(f"/v1/projects/{pid}/overview", params={"lang": "fr"})
    assert r_bad_lang.status_code == 400 and r_bad_lang.json()["error"]["code"] == "bad_param"
    assert catalog_api.client.get("/v1/projects/missing-id/overview").status_code == 404

    # 2. GET /api/routes + filters (method, module, q)
    r_all = catalog_api.client.get(f"/v1/projects/{pid}/api/routes")
    assert r_all.status_code == 200, r_all.text
    all_body = r_all.json()
    assert all_body["stats"]["total_routes"] == 3
    assert all_body["stats"]["unmatched_calls"] == 1

    r_post = catalog_api.client.get(f"/v1/projects/{pid}/api/routes", params={"method": "post"})
    assert r_post.status_code == 200
    assert len(r_post.json()["routes"]) == 1
    post_route = r_post.json()["routes"][0]
    assert post_route["path"] == "/api/orders"
    assert "#" in post_route["id"] and "/" in post_route["id"]

    r_mod = catalog_api.client.get(f"/v1/projects/{pid}/api/routes", params={"module": "HealthController"})
    assert r_mod.status_code == 200
    assert len(r_mod.json()["routes"]) == 1
    health_route = r_mod.json()["routes"][0]
    assert health_route["tables_touched"] == []

    r_q = catalog_api.client.get(f"/v1/projects/{pid}/api/routes", params={"q": "createOrder"})
    assert r_q.status_code == 200
    assert [r["id"] for r in r_q.json()["routes"]] == [post_route["id"]]

    # 3. GET /api/route-sequence (route_id có `/` và `#route`, 0-table route, và 404)
    r_seq_post = catalog_api.client.get(
        f"/v1/projects/{pid}/api/route-sequence",
        params={"route_id": post_route["id"], "full": "true"},
    )
    assert r_seq_post.status_code == 200, r_seq_post.text
    seq_post = r_seq_post.json()
    assert seq_post["route"]["id"] == post_route["id"]
    assert seq_post["detail"]["compact"] is False
    assert seq_post["detail"]["stats"]["tables"] == 1

    r_seq_zero = catalog_api.client.get(
        f"/v1/projects/{pid}/api/route-sequence",
        params={"route_id": health_route["id"]},
    )
    assert r_seq_zero.status_code == 200, r_seq_zero.text
    seq_zero = r_seq_zero.json()
    assert seq_zero["detail"]["stats"]["tables"] == 0
    assert seq_zero["detail"]["flow"]["tables"] == []
    assert len(seq_zero["detail"]["lifelines"]) >= 2

    r_seq_missing = catalog_api.client.get(
        f"/v1/projects/{pid}/api/route-sequence",
        params={"route_id": "missing.ts::__route__GET__/nope#route"},
    )
    assert r_seq_missing.status_code == 404
    assert r_seq_missing.json()["error"]["code"] == "not_found"

    # 4. GET /api/routes/export (openapi & markdown + filter + validation)
    r_oa = catalog_api.client.get(
        f"/v1/projects/{pid}/api/routes/export",
        params={"format": "openapi", "module": "OrdersController"},
    )
    assert r_oa.status_code == 200, r_oa.text
    oa_body = r_oa.json()
    assert oa_body["format"] == "openapi"
    assert oa_body["filename"].endswith("-openapi.yaml")
    oa_doc = yaml.safe_load(oa_body["content"])
    assert oa_doc["openapi"] == "3.0.3"
    assert "/api/orders" in oa_doc["paths"]
    assert "/api/health" not in oa_doc["paths"]

    r_md = catalog_api.client.get(f"/v1/projects/{pid}/api/routes/export", params={"format": "markdown"})
    assert r_md.status_code == 200, r_md.text
    md_body = r_md.json()
    assert md_body["format"] == "markdown"
    assert md_body["filename"].endswith("-api-routes.md")
    assert "# API Routes Catalog" in md_body["content"]
    assert "/api/health" in md_body["content"]

    r_bad_fmt = catalog_api.client.get(f"/v1/projects/{pid}/api/routes/export", params={"format": "xml"})
    assert r_bad_fmt.status_code == 400 and r_bad_fmt.json()["error"]["code"] == "bad_param"


def test_route_sequence_full_toggle_on_deep_chain(catalog_api: _CatalogApi, tmp_path: Path) -> None:
    root = tmp_path / "deep_fastapi"
    _write(root, "db/schema.sql", "CREATE TABLE public.items (id int PRIMARY KEY);\n")
    _write(
        root,
        "src/app.py",
        (
            "from fastapi import FastAPI\n"
            "from src.s0 import step0\n\n"
            "app = FastAPI()\n\n"
            "@app.get('/items/list')\n"
            "def get_items():\n"
            "    return step0()\n"
        ),
    )
    for i in range(6):
        if i < 5:
            _write(
                root,
                f"src/s{i}.py",
                f"from src.s{i + 1} import step{i + 1}\n\ndef step{i}():\n    return step{i + 1}()\n",
            )
        else:
            _write(
                root,
                f"src/s{i}.py",
                "def step5(conn=None):\n    return conn.execute('SELECT id FROM items')\n",
            )

    pid = catalog_api.open_and_index(root)
    routes = catalog_api.client.get(f"/v1/projects/{pid}/api/routes").json()["routes"]
    assert len(routes) == 1
    rid = routes[0]["id"]

    compact = catalog_api.client.get(f"/v1/projects/{pid}/api/route-sequence", params={"route_id": rid}).json()
    full = catalog_api.client.get(
        f"/v1/projects/{pid}/api/route-sequence",
        params={"route_id": rid, "full": "true"},
    ).json()
    assert compact["detail"]["compact"] is True
    assert full["detail"]["compact"] is False
    assert len(full["detail"]["lifelines"]) > len(compact["detail"]["lifelines"])


def test_model_audience_redacts_env_and_excluded_routes_handlers_clients(
    catalog_api: _CatalogApi, tmp_path: Path
) -> None:
    root = tmp_path / "policy_api"
    _write(root, ".env", "API_SECRET=super-secret-value\n")
    _write(root, "db/schema.sql", "CREATE TABLE public.users (id uuid PRIMARY KEY);\n")
    _write(
        root,
        "src/public_routes.py",
        (
            "from fastapi import FastAPI\n"
            "from src.public_repo import list_users_repo\n\n"
            "app = FastAPI()\n\n"
            "@app.get('/users')\n"
            "def list_users():\n"
            "    return list_users_repo()\n"
        ),
    )
    _write(
        root,
        "src/public_repo.py",
        "def list_users_repo(conn=None):\n    return conn.execute('SELECT id FROM users')\n",
    )
    _write(
        root,
        "src/excluded_handler.py",
        (
            "from src.public_routes import app\n\n"
            "@app.get('/internal-metrics')\n"
            "def secret_metrics():\n"
            "    return {'ok': True}\n"
        ),
    )
    _write(
        root,
        "secrets/credentials_routes.py",
        (
            "from fastapi import FastAPI\n\n"
            "app = FastAPI()\n\n"
            "@app.get('/vault-keys')\n"
            "def read_vault():\n"
            "    return 'secret'\n"
        ),
    )
    _write(
        root,
        "client/excluded_client.py",
        "import httpx\n\ndef call_users_hidden():\n    return httpx.get('/users')\n",
    )
    _write(
        root,
        "client/public_client.py",
        "import httpx\n\ndef call_users_public():\n    return httpx.get('/users')\n",
    )

    pid = catalog_api.open_and_index(root)

    # Thêm .gitignore sau khi index để kiểm chứng SourcePolicy lọc động trên đồ thị đã lưu
    _write(
        root,
        ".gitignore",
        ".env\nsrc/excluded_handler.py\nclient/excluded_client.py\n",
    )

    # Người dùng thường vẫn thấy đầy đủ routes (trừ .env không có route)
    user_routes = catalog_api.client.get(f"/v1/projects/{pid}/api/routes").json()
    user_paths = {r["path"] for r in user_routes["routes"]}
    assert "/users" in user_paths
    assert "/internal-metrics" in user_paths

    # Audience = model phải ẩn hoàn toàn .env, excluded_handler, excluded_client và secrets/credentials_routes
    hdr = {MODEL_AUDIENCE_HEADER: "model"}

    ov_model = catalog_api.client.get(f"/v1/projects/{pid}/overview", headers=hdr)
    assert ov_model.status_code == 200, ov_model.text
    ov_dump = json.dumps(ov_model.json(), ensure_ascii=False)
    for forbidden in (".env", "excluded_handler", "excluded_client", "credentials_routes", "API_SECRET"):
        assert forbidden not in ov_dump

    routes_model = catalog_api.client.get(f"/v1/projects/{pid}/api/routes", headers=hdr)
    assert routes_model.status_code == 200, routes_model.text
    routes_dump = json.dumps(routes_model.json(), ensure_ascii=False)
    for forbidden in (
        ".env",
        "excluded_handler",
        "excluded_client",
        "credentials_routes",
        "/internal-metrics",
        "/vault-keys",
        "call_users_hidden",
    ):
        assert forbidden not in routes_dump

    visible_routes = routes_model.json()["routes"]
    assert [r["path"] for r in visible_routes] == ["/users"]
    assert [c["file"] for c in visible_routes[0]["clients"]] == ["client/public_client.py"]

    # Route sequence của route công khai không được chứa client bị loại
    seq_model = catalog_api.client.get(
        f"/v1/projects/{pid}/api/route-sequence",
        params={"route_id": visible_routes[0]["id"]},
        headers=hdr,
    )
    assert seq_model.status_code == 200, seq_model.text
    seq_dump = json.dumps(seq_model.json(), ensure_ascii=False)
    assert "excluded_client" not in seq_dump
    assert seq_model.json()["detail"]["stats"]["steps_filtered"] >= 1

    # Route sequence trực tiếp vào route nằm trong tệp bị loại bị chặn (403 protected_source)
    secret_route = next(r for r in user_routes["routes"] if r["path"] == "/internal-metrics")
    seq_blocked = catalog_api.client.get(
        f"/v1/projects/{pid}/api/route-sequence",
        params={"route_id": secret_route["id"]},
        headers=hdr,
    )
    assert seq_blocked.status_code == 403
    assert seq_blocked.json()["error"]["code"] == "protected_source"

    # Export (OpenAPI & Markdown) cho model cũng không rò rỉ route/handler/client bị loại
    for fmt in ("openapi", "markdown"):
        exp = catalog_api.client.get(
            f"/v1/projects/{pid}/api/routes/export",
            params={"format": fmt},
            headers=hdr,
        )
        assert exp.status_code == 200, exp.text
        content = exp.json()["content"]
        for forbidden in ("/internal-metrics", "/vault-keys", "excluded_handler", "excluded_client", "credentials_routes"):
            assert forbidden not in content
