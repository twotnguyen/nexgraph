"""Kiểm thử danh mục API routes (`analysis/routes/catalog.py`) và xuất OpenAPI/Markdown (`analysis/export/openapi_draft.py`)."""
from __future__ import annotations

import json
from pathlib import Path

import yaml

from nexgraph_engine.analysis.export.openapi_draft import export_openapi_yaml, export_routes_markdown
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.analysis.routes.catalog import (
    COMPACT_LIFELINES,
    list_routes,
    route_sequence,
)


def _write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def _make_nestjs_project(root: Path) -> None:
    _write(
        root,
        "db/schema.sql",
        "CREATE TABLE public.orders (id uuid PRIMARY KEY, total int);\n"
        "CREATE TABLE public.audit_log (id uuid PRIMARY KEY);\n",
    )
    _write(
        root,
        "src/orders/dto/order.dto.ts",
        "export class CreateOrderDto { total: number; }\nexport class OrderResponseDto { id: string; }\n",
    )
    _write(
        root,
        "src/orders/auth.guard.ts",
        "export class JwtAuthGuard {}\n",
    )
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
        "web/api_client.ts",
        (
            "export async function submitOrder(payload: unknown) {\n"
            "  return fetch('/api/orders', { method: 'POST' });\n"
            "}\n"
            "export async function pingLegacy() {\n"
            "  return fetch('/api/legacy/ping');\n"
            "}\n"
        ),
    )


def test_list_routes_nestjs_with_dtos_guards_tables_clients_and_filters(tmp_path: Path, index_project) -> None:
    root = tmp_path / "nest_shop"
    _make_nestjs_project(root)
    store, _, _ = index_project(root)

    catalog = list_routes(store, root)
    assert catalog["stats"]["total_routes"] == 2
    assert catalog["stats"]["matched_routes"] == 1
    assert catalog["stats"]["orphan_routes"] == 1
    assert catalog["stats"]["unmatched_calls"] == 1
    assert catalog["stats"]["methods_breakdown"] == {"GET": 1, "POST": 1}
    assert "NestJS" in catalog["supported_frameworks"]

    by_key = {r["route_key"]: r for r in catalog["routes"]}
    post_route = by_key["__route__POST__/api/orders"]
    assert post_route["method"] == "POST"
    assert post_route["path"] == "/api/orders"
    assert post_route["controller_or_module"] == "OrdersController"
    assert post_route["handler"]["label"].startswith("createOrder")
    assert "JwtAuthGuard" in post_route["middlewares"]
    assert "CreateOrderDto" in post_route["input_dto"]
    assert "OrderResponseDto" in post_route["output_dto"]
    assert any(t["name"] == "orders" for t in post_route["tables_touched"])
    assert len(post_route["clients"]) == 1
    assert post_route["clients"][0]["file"] == "web/api_client.ts"

    get_route = by_key["__route__GET__/api/orders/{}"]
    assert get_route["clients"] == []
    assert any(t["name"] == "orders" for t in get_route["tables_touched"])

    assert len(catalog["unmatched_client_calls"]) == 1
    unmatched = catalog["unmatched_client_calls"][0]
    assert unmatched["method"] == "GET"
    assert unmatched["path"] == "/api/legacy/ping"
    assert unmatched["file"] == "web/api_client.ts"

    # Bộ lọc method / module / q
    only_get = list_routes(store, root, method="get")
    assert len(only_get["routes"]) == 1 and only_get["routes"][0]["method"] == "GET"
    by_q = list_routes(store, root, q="createOrder")
    assert len(by_q["routes"]) == 1 and by_q["routes"][0]["method"] == "POST"
    by_mod = list_routes(store, root, module="OrdersController")
    assert len(by_mod["routes"]) == 2


def test_route_sequence_supports_zero_db_tables_and_client_trace(tmp_path: Path, index_project) -> None:
    """Blocker 4: route chạm 0 bảng DB vẫn phải dựng được sequence diagram Client -> Route -> Handler -> Service."""
    root = tmp_path / "fastapi_zero_db"
    _write(
        root,
        "src/health_service.py",
        "def check_status():\n    return {'ok': True}\n",
    )
    _write(
        root,
        "src/app.py",
        (
            "from fastapi import FastAPI, Depends\n"
            "from src.health_service import check_status\n\n"
            "app = FastAPI()\n\n"
            "def verify_token():\n"
            "    return True\n\n"
            "@app.get('/health')\n"
            "def health(auth=Depends(verify_token)):\n"
            "    return check_status()\n"
        ),
    )
    _write(
        root,
        "client/probe.py",
        (
            "import httpx\n\n"
            "def poll_health():\n"
            "    return httpx.get('/health')\n"
        ),
    )

    store, _, _ = index_project(root)
    catalog = list_routes(store, root)
    assert catalog["stats"]["total_routes"] == 1
    route_item = catalog["routes"][0]
    assert route_item["tables_touched"] == []
    assert "verify_token" in route_item["middlewares"]

    seq = route_sequence(store, root, route_item["id"])
    assert seq is not None
    assert seq["route"]["method"] == "GET"
    assert seq["route"]["path"] == "/health"

    detail = seq["detail"]
    assert detail["flow"]["id"] == 0
    assert detail["flow"]["kind"] == "http"
    assert detail["flow"]["tables"] == []
    assert detail["stats"]["tables"] == 0
    assert len(detail["lifelines"]) >= 3  # Client, Route, Handler/Service
    assert all(life["kind"] == "code" for life in detail["lifelines"])
    assert any(m["kind"] == "call" and m["label"] == "GET /health" for m in detail["messages"])
    assert any(m["kind"] == "call" and "check_status" in m["label"] for m in detail["messages"])
    assert seq["mermaid"].startswith("sequenceDiagram\n")
    assert route_sequence(store, root, "nonexistent::route#route") is None


def test_route_sequence_compact_limit_and_full_mode(tmp_path: Path, index_project) -> None:
    root = tmp_path / "deep_chain"
    _write(root, "db/schema.sql", "CREATE TABLE public.items (id int PRIMARY KEY);\n")
    _write(
        root,
        "src/app.py",
        (
            "from fastapi import FastAPI\n"
            "from src.s0 import step0\n\n"
            "app = FastAPI()\n\n"
            "@app.get('/items')\n"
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

    store, _, _ = index_project(root)
    rid = list_routes(store, root)["routes"][0]["id"]

    compact = route_sequence(store, root, rid, full=False)
    assert compact is not None
    assert compact["detail"]["compact"] is True
    assert len(compact["detail"]["lifelines"]) <= COMPACT_LIFELINES
    assert compact["detail"]["stats"]["lifelines_shown"] == len(compact["detail"]["lifelines"])

    full = route_sequence(store, root, rid, full=True)
    assert full is not None
    assert full["detail"]["compact"] is False
    assert len(full["detail"]["lifelines"]) > COMPACT_LIFELINES
    assert full["detail"]["stats"]["tables"] == 1


def test_routes_respect_source_policy_and_unicode_paths(tmp_path: Path, index_project) -> None:
    root = tmp_path / "Nhóm 8_Lê Tuấn Lộc"
    _write(root, "db/schema.sql", "CREATE TABLE public.users (id uuid PRIMARY KEY);\n")
    _write(root, "secrets/credentials_routes.py", "from fastapi import FastAPI\napp = FastAPI()\n@app.get('/secret-admin')\ndef admin_secret():\n    return 1\n")
    _write(root, "src/public_api.py", "from fastapi import FastAPI\nfrom src.repo import get_users\napp = FastAPI()\n@app.get('/users')\ndef list_users():\n    return get_users()\n")
    _write(root, "src/repo.py", "def get_users(conn=None):\n    return conn.execute('SELECT id FROM users')\n")
    _write(root, "secrets/credentials_client.py", "import httpx\ndef call_users():\n    return httpx.get('/users')\n")

    store, _, _ = index_project(root)
    policy = SourcePolicy(root, store.last_exclude())
    catalog = list_routes(store, root, keep_file=policy.allows)
    dumped = json.dumps(catalog, ensure_ascii=False)
    assert "/secret-admin" not in dumped
    assert "credentials_client" not in dumped
    assert len(catalog["routes"]) == 1
    assert catalog["routes"][0]["path"] == "/users"
    assert catalog["routes"][0]["clients"] == []

    # Chặn repo.py -> route /users vẫn hiển thị (0 bảng), không bị rơi như access_flows
    no_repo = route_sequence(store, root, catalog["routes"][0]["id"], keep_file=lambda p: p != "src/repo.py")
    assert no_repo is not None
    assert no_repo["detail"]["stats"]["tables"] == 0
    assert no_repo["detail"]["stats"]["steps_filtered"] >= 1


def test_export_openapi_yaml_and_markdown(tmp_path: Path, index_project) -> None:
    root = tmp_path / "openapi_proj"
    _make_nestjs_project(root)
    store, _, _ = index_project(root)
    catalog = list_routes(store, root)

    yaml_text = export_openapi_yaml(catalog, title="Shop API", version="1.2.3")
    doc = yaml.safe_load(yaml_text)
    assert doc["openapi"] == "3.0.3"
    assert doc["info"]["title"] == "Shop API"
    assert doc["info"]["version"] == "1.2.3"
    assert "/api/orders" in doc["paths"]
    assert "/api/orders/{id}" in doc["paths"]
    get_op = doc["paths"]["/api/orders/{id}"]["get"]
    assert get_op["parameters"][0]["name"] == "id"
    assert get_op["parameters"][0]["in"] == "path"
    assert "CreateOrderDto" in doc["components"]["schemas"]
    assert "OrderResponseDto" in doc["components"]["schemas"]

    md_text = export_routes_markdown(catalog)
    assert "# API Routes Catalog" in md_text
    assert "| POST | `/api/orders` |" in md_text
    assert "OrdersController" in md_text
    assert "/api/legacy/ping" in md_text


def test_list_routes_excludes_injected_services_from_input_dto_and_openapi(tmp_path: Path, index_project) -> None:
    """DI-injected service/repository fields in kieu_bien (e.g. AuthService) must not pollute input_dto or OpenAPI schemas."""
    root = tmp_path / "nestjs_di_dto"
    _write(
        root,
        "src/auth/dto/login.dto.ts",
        "export class LoginDto { email: string; }\nexport class CreateUserRequest { name: string; }\n",
    )
    _write(
        root,
        "src/auth/auth.service.ts",
        "export class AuthService {\n  login(dto: any) { return dto; }\n}\n",
    )
    _write(
        root,
        "src/auth/auth.controller.ts",
        (
            "import { AuthService } from './auth.service';\n"
            "import { LoginDto, CreateUserRequest } from './dto/login.dto';\n\n"
            "@Controller('auth')\n"
            "export class AuthController {\n"
            "  constructor(\n"
            "    private readonly authService: AuthService,\n"
            "  ) {}\n\n"
            "  @Post('login')\n"
            "  login(@Body() dto: LoginDto) {\n"
            "    return this.authService.login(dto);\n"
            "  }\n\n"
            "  @Post('register')\n"
            "  register(@Body() req: CreateUserRequest) {\n"
            "    return this.authService.login(req);\n"
            "  }\n"
            "}\n"
        ),
    )

    store, _, _ = index_project(root)
    # Also simulate di_resolver writing AuthService binding directly onto handler method nodes
    login_row = store.conn.execute("SELECT id_nut FROM nut WHERE nhan LIKE 'login%'").fetchone()
    assert login_row is not None
    store.add_bindings({str(login_row[0]): {"authService": "AuthService", "repo": "UsersRepository"}})

    catalog = list_routes(store, root)
    by_path = {r["path"]: r for r in catalog["routes"]}
    login_route = by_path["/auth/login"]
    register_route = by_path["/auth/register"]

    assert "LoginDto" in login_route["input_dto"]
    assert "AuthService" not in login_route["input_dto"]
    assert "UsersRepository" not in login_route["input_dto"]
    assert "CreateUserRequest" in register_route["input_dto"]
    assert "AuthService" not in register_route["input_dto"]

    doc = yaml.safe_load(export_openapi_yaml(catalog))
    schemas = doc.get("components", {}).get("schemas", {})
    assert "LoginDto" in schemas
    assert "CreateUserRequest" in schemas
    assert "AuthService" not in schemas
    assert "UsersRepository" not in schemas


def test_list_routes_attaches_nestjs_global_guards(tmp_path: Path, index_project) -> None:
    """Guard toàn cục (APP_GUARD, useGlobalGuards) hiện trên mọi route NestJS kèm nhãn `(global)`."""
    root = tmp_path / "nestjs_global_guards"
    _write(
        root,
        "src/app.module.ts",
        (
            "import { Module } from '@nestjs/common';\n"
            "import { APP_GUARD } from '@nestjs/core';\n"
            "@Module({\n"
            "  providers: [\n"
            "    { provide: APP_GUARD, useClass: ThrottlerGuard },\n"
            "    {\n      provide: APP_GUARD,\n      useClass: AuthGuard,\n    },\n"
            "  ],\n"
            "})\n"
            "export class AppModule {}\n"
        ),
    )
    _write(
        root,
        "src/main.ts",
        "async function bootstrap() {\n  const app = await NestFactory.create(AppModule);\n"
        "  app.useGlobalGuards(new RolesGuard(), new AuthGuard());\n}\nbootstrap();\n",
    )
    _write(
        root,
        "src/health.controller.ts",
        (
            "import { Controller, Get } from '@nestjs/common';\n"
            "@Controller('health')\n"
            "export class HealthController {\n"
            "  @Get()\n"
            "  check() {\n    return { ok: true };\n  }\n"
            "}\n"
        ),
    )
    store, _, _ = index_project(root)
    res = list_routes(store, root)
    route = next(r for r in res["routes"] if r["path"] == "/health")
    assert route["middlewares"] == ["ThrottlerGuard (global)", "AuthGuard (global)", "RolesGuard (global)"]


def test_g025_e02_direct_vs_one_hop_consumers_and_dto_type_drift_vs_uninferable(tmp_path: Path, index_project) -> None:
    """E02: Tách consumer trực tiếp vs 1-hop, bắt lệch kiểu DTO (`total: number -> string`) và phân biệt `type_uninferable`."""
    root = tmp_path / "g025_e02_drift"
    _write(
        root,
        "server/dto/order.dto.ts",
        (
            "export class CreateOrderDto { total: number; }\n"
            "export class OrderResponseDto { id: string; total: string; }\n"
        ),
    )
    _write(
        root,
        "server/orders.controller.ts",
        (
            "import { CreateOrderDto, OrderResponseDto } from './dto/order.dto';\n"
            "@Controller('orders')\n"
            "export class OrdersController {\n"
            "  @Post(':id')\n"
            "  updateOrder(@Body() body: CreateOrderDto): Promise<OrderResponseDto> {\n"
            "    return { id: '42', total: String(body.total) } as any;\n"
            "  }\n"
            "  @Get(':id')\n"
            "  getOrder(@Param('id') id: string): Promise<OrderResponseDto> {\n"
            "    return { id, total: '10' } as any;\n"
            "  }\n"
            "}\n"
        ),
    )
    _write(
        root,
        "client/ordersApi.ts",
        (
            "export interface OrderClientResponse { id: string; total: number; }\n"
            "export async function submitOrder(payload: any): Promise<OrderClientResponse> {\n"
            "  const res = await fetch('/orders/42', {\n"
            "    headers: { 'Content-Type': 'application/json' },\n"
            "    method: 'POST',\n"
            "    body: JSON.stringify(payload),\n"
            "  });\n"
            "  const data: OrderClientResponse = await res.json();\n"
            "  return data;\n"
            "}\n"
            "export async function fetchOrderUntyped() {\n"
            "  const res = await fetch('/orders/42');\n"
            "  const raw: any = await res.json();\n"
            "  return raw;\n"
            "}\n"
        ),
    )
    _write(
        root,
        "client/CheckoutScreen.tsx",
        (
            "import { submitOrder } from './ordersApi';\n"
            "export function CheckoutScreen() {\n"
            "  function onPay() {\n"
            "    return submitOrder({ total: 100 });\n"
            "  }\n"
            "  return <button onClick={onPay}>Pay</button>;\n"
            "}\n"
        ),
    )

    store, _, _ = index_project(root)

    # Mặc định drift=False không đổi key cũ của list_routes / route_sequence
    plain = list_routes(store, root)
    assert "drift" not in plain

    with_drift = list_routes(store, root, drift=True)
    post_route = next(r for r in with_drift["routes"] if r["method"] == "POST" and r["path"] == "/orders/{}")
    get_route = next(r for r in with_drift["routes"] if r["method"] == "GET" and r["path"] == "/orders/{}")

    # Direct vs 1-hop consumers trên POST /orders/{}
    assert {c["label"].removesuffix("()") for c in post_route["direct_consumers"]} == {"submitOrder"}
    assert all(c["hop_kind"] == "direct" for c in post_route["direct_consumers"])
    assert any(
        c["hop_kind"] == "one_hop" and c["via_symbol"] and "submitOrder" in c["via_symbol"]
        for c in post_route["indirect_consumers"]
    )
    # GET /orders/{} chỉ nối với fetchOrderUntyped, không nhận nhầm submitOrder
    assert {c["label"].removesuffix("()") for c in get_route["direct_consumers"]} == {"fetchOrderUntyped"}

    # Lệch kiểu DTO: response total: number -> string
    total_drift = next(
        d for d in post_route["drifts"]
        if d["field"] == "total" and d["location"] == "response" and d["drift_kind"] == "type_changed"
    )
    assert total_drift["expected_type"] == "number"
    assert total_drift["actual_type"] == "string"
    assert with_drift["drift"]["routes_with_drift"] >= 1

    # GET dùng `const raw: any = await res.json()` -> báo type_uninferable, không nhầm thành type_changed
    assert any(d["drift_kind"] == "type_uninferable" for d in get_route["drifts"])
    assert not any(d["drift_kind"] == "type_changed" for d in get_route["drifts"])

    # route_sequence(include_contract=True) trả hợp đồng đầy đủ
    seq_plain = route_sequence(store, root, post_route["id"])
    assert seq_plain is not None and "contract" not in seq_plain
    seq_contract = route_sequence(store, root, post_route["id"], include_contract=True)
    assert seq_contract is not None and "contract" in seq_contract
    contract = seq_contract["contract"]
    assert contract["method"] == "POST"
    assert contract["pattern"] == "/orders/{}"
    assert any(f["name"] == "total" and f["type"] == "string" for f in contract["output_dto_fields"])
    assert any(d["drift_kind"] == "type_changed" and d["field"] == "total" for d in contract["drifts"])
