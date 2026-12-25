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


def test_request_keeps_method_and_scope(tmp_path: Path):
    """E02: Khớp literal method (`POST /orders/42` -> `POST /orders/:id`), giữ GET riêng và không ghép nhầm GET<->POST."""
    root = tmp_path / "method_scope_http"
    (root / "server").mkdir(parents=True)
    (root / "client").mkdir(parents=True)

    (root / "server" / "orders.controller.ts").write_text(
        "@Controller('orders')\n"
        "export class OrdersController {\n"
        "  @Post(':id')\n"
        "  updateOrder(id: string) { return { id, total: '100' }; }\n"
        "  @Get(':id')\n"
        "  getOrder(id: string) { return { id, total: 100 }; }\n"
        "}\n",
        encoding="utf-8",
    )
    (root / "client" / "checkout.ts").write_text(
        "export async function submitOrder() {\n"
        "  return fetch('/orders/42', {\n"
        "    headers: { 'x-csrf': '1' },\n"
        "    method: 'POST',\n"
        "    body: JSON.stringify({ total: 100 }),\n"
        "  });\n"
        "}\n"
        "export async function loadOrder() {\n"
        "  return axios({ headers: { accept: 'application/json' }, url: '/orders/42', method: 'GET' });\n"
        "}\n",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "graph.db")
    store = GraphStore(conn)
    try:
        store.init_project("method_scope_http", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat", res

        routes = {
            str(r[1]): str(r[0])
            for r in conn.execute("SELECT id_nut, ten_day_du FROM nut WHERE loai_nut = 'route'")
        }
        assert "__route__POST__/orders/{}" in routes
        assert "__route__GET__/orders/{}" in routes
        assert "__route__POST__/orders/42" not in routes  # đã gộp vào POST /orders/{}

        http_calls = {
            (str(r[0]), str(r[1]))
            for r in conn.execute(
                "SELECT ns.id_nut, nd.id_nut FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                " WHERE c.loai_canh = 'HTTP_CALLS'"
            )
        }
        assert ("client/checkout.ts::submitOrder#function", routes["__route__POST__/orders/{}"]) in http_calls
        assert ("client/checkout.ts::submitOrder#function", routes["__route__GET__/orders/{}"]) not in http_calls
        assert ("client/checkout.ts::loadOrder#function", routes["__route__GET__/orders/{}"]) in http_calls
        assert ("client/checkout.ts::loadOrder#function", routes["__route__POST__/orders/{}"]) not in http_calls
    finally:
        conn.close()


def test_g025_e03_six_channels_namespace_isolation_and_one_way_events(tmp_path: Path):
    """E03: Phân biệt đủ 6 loại kênh, không ghép chéo 2 namespace/package/hệ thống trùng tên, event một chiều không có response edge."""
    from nexgraph_engine.analysis.query.source_policy import SourcePolicy
    from nexgraph_engine.indexing.cross_layer.channel_linker import CHANNEL_TYPES, extract_cross_service_channels

    root = tmp_path / "e03_channels"
    files = {
        # 1 & 2: IPC invoke vs IPC event (cùng tên channel 'orders:save' không được ghép chéo!)
        "desktop/preload.ts": (
            "export function saveOrder(dto: unknown) { return ipcRenderer.invoke('orders:save', dto); }\n"
            "export function notifyOrder(id: string) { ipcRenderer.send('orders:save', id); }\n"
            "export function emitUnlinked() { ipcRenderer.send('orders:orphan', 1); }\n"
        ),
        "desktop/main.ts": (
            "ipcMain.handle('orders:save', async (_ev, dto) => ({ ok: true, dto }));\n"
            "ipcMain.on('orders:save', (_ev, id) => console.log(id));\n"
        ),
        # 3: GraphQL query vs mutation (cùng tên field 'orders' không ghép chéo!)
        "web/queries.ts": (
            "export const Q = gql`query GetOrders { orders { id } }`;\n"
            "export const M = gql`mutation MutateOrders { orders(input: {}) { id } }`;\n"
        ),
        "api/orders.resolver.ts": (
            "export class OrdersResolver {\n"
            "  @Query('orders')\n"
            "  getOrders() { return []; }\n"
            "}\n"
        ),
        # 4: gRPC hai package khác nhau cùng service/method name
        "proto/billing.proto": "syntax = \"proto3\";\npackage billing.v1;\nservice OrderService { rpc GetOrder(Req) returns (Res); }\n",
        "proto/shipping.proto": "syntax = \"proto3\";\npackage shipping.v1;\nservice OrderService { rpc GetOrder(Req) returns (Res); }\n",
        "services/billing/grpc.server.ts": (
            "const opts = { package: 'billing.v1' };\n"
            "export class BillingGrpc {\n"
            "  @GrpcMethod('OrderService', 'GetOrder')\n"
            "  getOrder() { return {}; }\n"
            "}\n"
        ),
        "services/billing/grpc.client.ts": (
            "const opts = { package: 'billing.v1' };\n"
            "export function callBilling() {\n"
            "  const svc = client.getService<OrderService>('OrderService');\n"
            "  return svc.GetOrder({});\n"
            "}\n"
        ),
        "services/shipping/grpc.server.ts": (
            "const opts = { package: 'shipping.v1' };\n"
            "export class ShippingGrpc {\n"
            "  @GrpcMethod('OrderService', 'GetOrder')\n"
            "  getOrder() { return {}; }\n"
            "}\n"
        ),
        # 5: Queue / Topic hai namespace & hai hệ thống trùng tên topic 'orders'
        "services/orders/kafka_prod.ts": (
            "import { Kafka } from 'kafkajs';\n"
            "export async function publishOrder() {\n"
            "  await producer.send({ topic: 'orders', namespace: 'prod-a', messages: [] });\n"
            "}\n"
        ),
        "services/billing/kafka_cons.ts": (
            "import { Kafka } from 'kafkajs';\n"
            "export async function consumeOrder() {\n"
            "  await consumer.subscribe({ topic: 'orders', namespace: 'prod-a' });\n"
            "}\n"
        ),
        "services/analytics/rmq_cons.ts": (
            "import * as amqp from 'amqplib';\n"
            "export async function consumeAnalytics() {\n"
            "  await consumer.subscribe({ topic: 'orders', namespace: 'prod-b' });\n"
            "}\n"
        ),
        # 6: WebSocket hai connection/namespace trùng tên event 'ping'
        "ws/chat.gateway.ts": (
            "@WebSocketGateway({ namespace: '/chat' })\n"
            "export class ChatGateway {\n"
            "  @SubscribeMessage('ping')\n"
            "  onPing() {}\n"
            "}\n"
        ),
        "ws/chat.client.ts": (
            "const sock = io('/chat');\n"
            "export function sendChatPing() { sock.emit('ping', { ok: true }); }\n"
        ),
        "ws/admin.gateway.ts": (
            "@WebSocketGateway({ namespace: '/admin' })\n"
            "export class AdminGateway {\n"
            "  @SubscribeMessage('ping')\n"
            "  onAdminPing() {}\n"
            "}\n"
        ),
        "secret/hidden_ipc.ts": (
            "export function secretCall() { return ipcRenderer.invoke('secret:key'); }\n"
        ),
    }
    for rel, content in files.items():
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8")
    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")

    conn = open_graph_db(tmp_path / "graph.db")
    store = GraphStore(conn)
    try:
        store.init_project("e03_channels", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat", res

        keep = SourcePolicy(root, store.last_exclude()).allows
        view = extract_cross_service_channels(store, root, keep_file=keep)
        assert view["view"] == "cross_service"
        assert [p["channel_type"] for p in view["protocol_status"]] == list(CHANNEL_TYPES)

        linked = view["channels"]
        unlinked = view["unlinked_channels"]

        # 1. ipc_invoke vs ipc_event tách riêng dù cùng tên 'orders:save'
        inv = next(c for c in linked if c["channel_type"] == "ipc_invoke" and c["ipc_channel"] == "orders:save")
        evt = next(c for c in linked if c["channel_type"] == "ipc_event" and c["ipc_channel"] == "orders:save")
        assert inv["one_way"] is False and inv["has_response_edge"] is True
        assert evt["one_way"] is True and evt["has_response_edge"] is False
        assert any(c.get("ipc_channel") == "orders:orphan" for c in unlinked)

        # 3. GraphQL query 'orders' linked; mutation 'orders' unlinked (không ghép chéo query<->mutation)
        assert any(c["channel_type"] == "graphql" and c["graphql_operation_type"] == "query" and c["graphql_field"] == "orders" for c in linked)
        assert any(c["channel_type"] == "graphql" and c["graphql_operation_type"] == "mutation" and c["graphql_field"] == "orders" for c in unlinked)

        # 4. gRPC billing.v1 linked; shipping.v1 giữ riêng (unlinked, không nhận client của billing.v1)
        billing_grpc = next(c for c in linked if c["channel_type"] == "grpc" and c["grpc_package"] == "billing.v1")
        assert billing_grpc["grpc_service"] == "OrderService" and billing_grpc["grpc_method"] == "GetOrder"
        assert any(c["channel_type"] == "grpc" and c["grpc_package"] == "shipping.v1" for c in unlinked)

        # 5. queue_topic prod-a linked (one_way=True, has_response_edge=False); prod-b giữ riêng trong unlinked
        kafka_a = next(c for c in linked if c["channel_type"] == "queue_topic" and c["namespace"] == "prod-a")
        assert kafka_a["queue_topic"] == "orders"
        assert kafka_a["one_way"] is True and kafka_a["has_response_edge"] is False
        assert any(c["channel_type"] == "queue_topic" and c["namespace"] == "prod-b" for c in unlinked)

        # 6. WebSocket /chat linked; /admin không ghép nhầm với client của /chat
        ws_chat = next(c for c in linked if c["channel_type"] == "websocket" and c["ws_connection"] == "/chat")
        assert ws_chat["ws_event"] == "ping"
        assert ws_chat["one_way"] is True and ws_chat["has_response_edge"] is False
        assert any(c["channel_type"] == "websocket" and c["ws_connection"] == "/admin" for c in unlinked)

        # SourcePolicy chặn secret/hidden_ipc.ts
        assert all("secret:key" not in c["key_label"] for c in linked + unlinked)
    finally:
        conn.close()
