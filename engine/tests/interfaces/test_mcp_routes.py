"""Kiểm thử MCP tools `list_routes` và `route_sequence` (M1-INT) và router `routes_api_catalog` trong `create_app`."""
from __future__ import annotations

import json
from pathlib import Path

import anyio
from mcp.shared.memory import create_connected_server_and_client_session

from nexgraph_engine.interfaces.api.app import create_app
from nexgraph_engine.interfaces.mcp.server import build_server
from support import call, payload


def _write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def _seed_project(root: Path) -> None:
    _write(
        root,
        "package.json",
        json.dumps({"name": "shop-api", "dependencies": {"@nestjs/common": "^10.0.0"}}),
    )
    _write(root, "db/schema.sql", "CREATE TABLE public.orders (id uuid PRIMARY KEY, total int);\n")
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
            "}\n"
        ),
    )
    _write(
        root,
        "src/orders/orders.controller.ts",
        (
            "import { Controller, Post, UseGuards, Body } from '@nestjs/common';\n"
            "import { OrdersService } from './orders.service';\n"
            "import { JwtAuthGuard } from './auth.guard';\n"
            "import { CreateOrderDto, OrderResponseDto } from './dto/order.dto';\n\n"
            "@Controller('orders')\n"
            "export class OrdersController {\n"
            "  constructor(private readonly service: OrdersService) {}\n\n"
            "  @Post()\n"
            "  @UseGuards(JwtAuthGuard)\n"
            "  createOrder(@Body() dto: CreateOrderDto): OrderResponseDto {\n"
            "    return this.service.create(dto);\n"
            "  }\n"
            "}\n"
        ),
    )
    _write(
        root,
        "src/health/health.controller.ts",
        (
            "import { Controller, Get } from '@nestjs/common';\n\n"
            "@Controller('health')\n"
            "export class HealthController {\n"
            "  @Get('ping')\n"
            "  ping() {\n"
            "    return { ok: true };\n"
            "  }\n"
            "}\n"
        ),
    )
    _write(
        root,
        "web/orders_client.ts",
        (
            "export async function submitOrder(payload: unknown) {\n"
            "  return fetch('/orders', { method: 'POST', body: JSON.stringify(payload) });\n"
            "}\n"
        ),
    )
    _write(
        root,
        "secret/admin.controller.ts",
        (
            "import { Controller, Get } from '@nestjs/common';\n\n"
            "@Controller('secret-admin')\n"
            "export class SecretAdminController {\n"
            "  @Get('keys')\n"
            "  listKeys() {\n"
            "    return [];\n"
            "  }\n"
            "}\n"
        ),
    )


def _list_tools(server) -> dict[str, object]:
    async def run():
        async with create_connected_server_and_client_session(server._mcp_server) as client:
            return {t.name: t for t in (await client.list_tools()).tools}

    return anyio.run(run)


def test_mcp_list_routes_and_route_sequence_read_only_and_source_policy(api, tmp_path: Path):
    root = tmp_path / "shop"
    _seed_project(root)
    opened = api.open(root)
    pid = opened["project_id"]
    assert api.index(pid)["state"] == "done"

    # Thêm .gitignore sau khi index để kiểm SourcePolicy chặn route từ tệp nhạy cảm ở tầng MCP.
    _write(root, ".gitignore", "secret/\n")

    server = build_server(root, tmp_path / "appdata")
    tools = _list_tools(server)
    assert tools["list_routes"].annotations.readOnlyHint is True
    assert tools["route_sequence"].annotations.readOnlyHint is True

    # 1. list_routes không lọc: thấy POST /orders và GET /health/ping, nhưng không lộ secret/admin.controller.ts.
    catalog = payload(call(server, "list_routes", {}))
    paths = {(r["method"], r["path"]) for r in catalog["routes"]}
    assert ("POST", "/orders") in paths
    assert ("GET", "/health/ping") in paths
    assert not any("secret" in (r.get("file") or "") for r in catalog["routes"])

    # 2. Lọc theo method + module + query.
    only_post = payload(call(server, "list_routes", {"method": "POST", "module": "OrdersController"}))
    assert len(only_post["routes"]) == 1
    post_route = only_post["routes"][0]
    assert post_route["path"] == "/orders"
    assert "JwtAuthGuard" in post_route["middlewares"]
    assert "CreateOrderDto" in post_route["input_dto"]
    assert "OrderResponseDto" in post_route["output_dto"]
    assert any(t["name"] == "orders" for t in post_route["tables_touched"])
    assert len(post_route["clients"]) >= 1

    # 3. route_sequence cho route có DB + client.
    seq_post = payload(call(server, "route_sequence", {"route_id": post_route["id"], "full": True}))
    assert seq_post["route"]["path"] == "/orders"
    assert seq_post["detail"]["stats"]["tables"] >= 1
    assert "sequenceDiagram" in seq_post["mermaid"]

    # 4. route_sequence cho route chạm 0 bảng DB (GET /health/ping).
    health_route = next(r for r in catalog["routes"] if r["path"] == "/health/ping")
    seq_health = payload(call(server, "route_sequence", {"route_id": health_route["id"]}))
    assert seq_health["detail"]["stats"]["tables"] == 0
    assert seq_health["detail"]["flow"]["tables"] == []
    assert len(seq_health["detail"]["lifelines"]) >= 2

    # 5. SourcePolicy chặn route thuộc secret/ khi hỏi trực tiếp route_sequence.
    secret_route_id = "secret/admin.controller.ts::__route__GET__/secret-admin/keys#route"
    denied = call(server, "route_sequence", {"route_id": secret_route_id})
    assert denied.isError is True

    # 6. route_id không tồn tại trả lỗi sạch.
    missing = call(server, "route_sequence", {"route_id": "missing.ts::__route__GET__/none#route"})
    assert missing.isError is True


def test_create_app_mounts_overview_and_api_catalog_routes(tmp_path: Path):
    from fastapi.testclient import TestClient

    app = create_app("tok", {"testserver"}, data_dir=tmp_path / "data")
    client = TestClient(app)
    headers = {"Authorization": "Bearer tok"}
    # Dự án không tồn tại -> 404 (chứng tỏ router đã được mount và đi qua Guard, không phải 404 route missing mặc định)
    for url, params in [
        ("/v1/projects/missing-pid/overview", None),
        ("/v1/projects/missing-pid/api/routes", None),
        ("/v1/projects/missing-pid/api/route-sequence", {"route_id": "r1"}),
        ("/v1/projects/missing-pid/api/routes/export", None),
    ]:
        resp = client.get(url, headers=headers, params=params)
        assert resp.status_code == 404
        assert resp.json()["error"]["code"] == "unknown_project"


def test_list_routes_disambiguates_duplicate_handlers_and_exposes_revision(api, tmp_path: Path):
    import subprocess

    root = tmp_path / "dup_handlers"
    _write(
        root,
        "src/v1/orders.controller.ts",
        (
            "import { Controller, Post } from '@nestjs/common';\n\n"
            "@Controller('orders')\n"
            "export class OrdersController {\n"
            "  @Post(':id/confirm-payment')\n"
            "  confirmPayment() {\n"
            "    return { v: 1 };\n"
            "  }\n"
            "}\n"
        ),
    )
    _write(
        root,
        "src/v2/orders.controller.ts",
        (
            "import { Controller, Post } from '@nestjs/common';\n\n"
            "@Controller('orders')\n"
            "export class OrdersController {\n"
            "  @Post(':id/confirm-payment')\n"
            "  confirmPayment() {\n"
            "    return { v: 2 };\n"
            "  }\n"
            "}\n"
        ),
    )

    # 1. Without git -> revision is None, and both handlers are retained distinctly by file.
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    server = build_server(root, tmp_path / "appdata")
    catalog = payload(call(server, "list_routes", {}))
    assert catalog["revision"] is None
    matches = [r for r in catalog["routes"] if r["handler"] and r["handler"]["label"].startswith("confirmPayment")]
    assert len(matches) == 2
    assert {r["file"] for r in matches} == {"src/v1/orders.controller.ts", "src/v2/orders.controller.ts"}
    assert len({(r["id"], r["handler_id"], r["file"], r["line"]) for r in matches}) == 2
    assert all(r["revision"] is None for r in matches)

    # 2. With git commit -> revision equals HEAD commit SHA.
    try:
        subprocess.run(["git", "init"], cwd=root, check=True, capture_output=True)
        subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=root, check=True, capture_output=True)
        subprocess.run(["git", "config", "user.name", "Test"], cwd=root, check=True, capture_output=True)
        subprocess.run(["git", "add", "."], cwd=root, check=True, capture_output=True)
        subprocess.run(["git", "commit", "-m", "init"], cwd=root, check=True, capture_output=True)
        head_sha = subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=root, check=True, capture_output=True, text=True
        ).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return

    catalog_git = payload(call(server, "list_routes", {}))
    assert catalog_git["revision"] == head_sha
    assert all(r["revision"] == head_sha for r in catalog_git["routes"])
