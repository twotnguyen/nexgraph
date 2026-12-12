"""W2.6 — Chuẩn hoá tuyến HTTP, trích client/server (0 USD, tất định) và nối `HTTP_CALLS`/`HANDLES` trong SQLite."""
from __future__ import annotations

import threading
from pathlib import Path

import pytest

from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.indexing.routes import (
    canonicalize_path,
    canonicalize_route,
    extract_client_http_calls,
    extract_server_http_routes,
    join_route_prefix,
)
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("/api/orders/:id", "/api/orders/{}"),
        ("/api/orders/{orderId}", "/api/orders/{}"),
        ("/api/orders/<int:id>", "/api/orders/{}"),
        ("/api/orders/${order.id}", "/api/orders/{}"),
        ("/api/orders/$id/items", "/api/orders/{}/items"),
        ("https://api.example.com/v1/users/42?expand=true#top", "/v1/users/42"),
        ("${API_BASE}/v1/books/:slug/", "/v1/books/{}"),
        ("/api/v1//orders///:id/", "/api/v1/orders/{}"),
        ("/health", "/health"),
        # Các mẫu phải bị TỪ CHỐI (local path, tài sản tĩnh, quá rộng)
        ("./config.json", None),
        ("../schema.json", None),
        ("/assets/logo.png", None),
        ("/locales/vi.json", None),
        ("/", None),
        ("/{}", None),
        ("/{}/{}", None),
        ("/:id", None),
        ("mailto:test@example.com", None),
    ],
)
def test_canonicalize_path_rules(raw: str, expected: str | None):
    assert canonicalize_path(raw) == expected


def test_canonicalize_route_key_and_join_prefix():
    r = canonicalize_route("post", "/api/orders/:id/cancel")
    assert r is not None
    assert (r.method, r.path, r.key) == ("POST", "/api/orders/{}/cancel", "__route__POST__/api/orders/{}/cancel")
    assert join_route_prefix("api/orders", ":id") == "/api/orders/:id"
    assert join_route_prefix("/api/v1/", "/health") == "/api/v1/health"
    assert join_route_prefix("users", "") == "/users"


def test_client_http_allowlist_and_constant_folding():
    ts_code = (
        "const API_BASE = '/api/v1';\n"
        "export async function loadOrder(id: string) {\n"
        "  await fetch(`${API_BASE}/orders/${id}`, { method: 'POST' });\n"
        "  await axios.get(API_BASE + '/orders/' + id);\n"
        "  await fetch('./local-fixture.json');\n"
        "  await unknownHelper('/api/v1/secret');\n"
        "}\n"
    )
    ts_calls = extract_client_http_calls("web/orders.ts", ts_code, "typescript")
    assert {(c.method, c.route_key) for c in ts_calls} == {
        ("POST", "__route__POST__/api/v1/orders/{}"),
        ("GET", "__route__GET__/api/v1/orders/{}"),
    }

    py_code = (
        "BASE = '/api/v2'\n"
        "def sync(uid):\n"
        "    requests.delete(f'{BASE}/users/{uid}')\n"
        "    httpx.post('/api/v2/audit')\n"
    )
    py_calls = extract_client_http_calls("cli/sync.py", py_code, "python")
    assert {(c.method, c.route_key) for c in py_calls} == {
        ("DELETE", "__route__DELETE__/api/v2/users/{}"),
        ("POST", "__route__POST__/api/v2/audit"),
    }

    dart_code = (
        "const apiBase = '/api/v1';\n"
        "Future<void> ping(String id) async {\n"
        "  await dio.get('$apiBase/orders/$id');\n"
        "  await http.post(Uri.parse('$apiBase/orders'));\n"
        "}\n"
    )
    dart_calls = extract_client_http_calls("lib/api.dart", dart_code, "dart")
    assert {(c.method, c.route_key) for c in dart_calls} == {
        ("GET", "__route__GET__/api/v1/orders/{}"),
        ("POST", "__route__POST__/api/v1/orders"),
    }


def test_server_http_routes_nestjs_express_fastapi_go_aspnet_openapi():
    nest = (
        "@Controller('api/orders')\n"
        "export class OrdersController {\n"
        "  @Get(':id')\n"
        "  getOrder(id: string) { return id; }\n"
        "  @Post()\n"
        "  createOrder() { return {}; }\n"
        "}\n"
    )
    assert {(h.method, h.route_key, h.handler_name) for h in extract_server_http_routes("orders.controller.ts", nest, "typescript")} == {
        ("GET", "__route__GET__/api/orders/{}", "getOrder"),
        ("POST", "__route__POST__/api/orders", "createOrder"),
    }

    fastapi = (
        "router = APIRouter(prefix='/v1/books')\n"
        "@router.get('/{book_id}')\n"
        "def read_book(book_id: int):\n"
        "    return book_id\n"
    )
    assert {(h.method, h.route_key, h.handler_name) for h in extract_server_http_routes("books.py", fastapi, "python")} == {
        ("GET", "__route__GET__/v1/books/{}", "read_book"),
    }

    go_src = 'package main\nfunc routes(r *gin.Engine) { r.GET("/v1/ping", handlePing) }\n'
    assert {(h.method, h.route_key, h.handler_name) for h in extract_server_http_routes("main.go", go_src, "go")} == {
        ("GET", "__route__GET__/v1/ping", "handlePing"),
    }

    aspnet = (
        '[Route("api/[controller]")]\n'
        "public class InvoicesController {\n"
        '    [HttpGet("{id}")]\n'
        "    public string GetById(int id) => \"ok\";\n"
        "}\n"
    )
    assert {(h.method, h.route_key, h.handler_name) for h in extract_server_http_routes("InvoicesController.cs", aspnet, "csharp")} == {
        ("GET", "__route__GET__/api/invoices/{}", "GetById"),
    }

    openapi = '{"openapi":"3.0.0","paths":{"/v1/status":{"get":{"operationId":"getStatus"}}}}'
    assert {(h.method, h.route_key, h.handler_name) for h in extract_server_http_routes("openapi.json", openapi, "json")} == {
        ("GET", "__route__GET__/v1/status", "getStatus"),
    }


def test_monorepo_http_linker_connects_client_and_server_via_shared_route_node(tmp_path: Path):
    root = tmp_path / "monorepo_http"
    (root / "backend").mkdir(parents=True)
    (root / "frontend").mkdir(parents=True)

    (root / "backend" / "orders.controller.ts").write_text(
        "@Controller('api/orders')\n"
        "export class OrdersController {\n"
        "  @Get(':id')\n"
        "  getOrder(id: string) {\n"
        "    return { id };\n"
        "  }\n"
        "}\n",
        encoding="utf-8",
    )
    (root / "frontend" / "ordersApi.ts").write_text(
        "const API = '/api/orders';\n"
        "export async function fetchOrder(orderId: string) {\n"
        "  return fetch(`${API}/${orderId}`);\n"
        "}\n",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "graph.db")
    store = GraphStore(conn)
    try:
        store.init_project("monorepo_http", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat", res

        routes = conn.execute(
            "SELECT id_nut, ten_day_du, nhan FROM nut WHERE loai_nut = 'route'"
        ).fetchall()
        assert len(routes) == 1
        route_id, route_qname, route_label = routes[0][0], routes[0][1], routes[0][2]
        assert route_qname == "__route__GET__/api/orders/{}"
        assert route_label == "GET /api/orders/{}"

        http_calls = [
            (str(r[0]), str(r[1]), str(r[2]))
            for r in conn.execute(
                "SELECT ns.id_nut, nd.id_nut, c.muc_tin_cay FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                " WHERE c.loai_canh = 'HTTP_CALLS'"
            )
        ]
        handles = [
            (str(r[0]), str(r[1]))
            for r in conn.execute(
                "SELECT ns.id_nut, nd.id_nut FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                " WHERE c.loai_canh = 'HANDLES'"
            )
        ]
        assert ("frontend/ordersApi.ts::fetchOrder#function", route_id, "EXTRACTED") in http_calls
        assert ("backend/orders.controller.ts::OrdersController.getOrder#method", route_id) in handles
    finally:
        conn.close()
