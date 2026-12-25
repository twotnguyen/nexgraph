"""Kiểm thử phân tích Màn hình, Cây Component, Quản lý Trạng thái và Luồng Người dùng (`analysis/screens/builder.py`)."""
from __future__ import annotations

import json
from pathlib import Path

from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.analysis.screens import (
    component_tree,
    list_screens,
    state_management,
    user_journeys,
)
from nexgraph_engine.analysis.screens.builder import MAX_TREE_DEPTH
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node


def _ensure_nodes(store: GraphStore, nodes: list[Node]) -> None:
    missing = [n for n in nodes if store.get_node(n.id) is None]
    if missing:
        store.add_nodes(missing)


def _write(root: Path, rel: str, text: str) -> None:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def test_list_screens_react_router_and_explicit_screen_nodes(tmp_path: Path, index_project) -> None:
    root = tmp_path / "react_shop"
    _write(
        root,
        "src/store/cartSlice.ts",
        (
            "import { createSlice } from '@reduxjs/toolkit';\n"
            "export const cartSlice = createSlice({\n"
            "  name: 'cart',\n"
            "  initialState: { items: [] },\n"
            "  reducers: { addItem: (state, action) => { state.items.push(action.payload); } },\n"
            "});\n"
        ),
    )
    _write(
        root,
        "src/services/ordersApi.ts",
        (
            "export async function fetchOrderDetail(id: string) {\n"
            "  return fetch(`/api/orders/${id}`);\n"
            "}\n"
        ),
    )
    _write(
        root,
        "src/screens/OrdersScreen.tsx",
        (
            "import React from 'react';\n"
            "import { useSelector } from 'react-redux';\n"
            "export function OrdersScreen() {\n"
            "  const items = useSelector((s: any) => s.cart.items);\n"
            "  return <div>{items.length}</div>;\n"
            "}\n"
        ),
    )
    _write(
        root,
        "src/screens/OrderDetailScreen.tsx",
        (
            "import React from 'react';\n"
            "import { fetchOrderDetail } from '../services/ordersApi';\n"
            "export function OrderDetailScreen() {\n"
            "  fetchOrderDetail('1');\n"
            "  return <section>Detail</section>;\n"
            "}\n"
        ),
    )
    _write(
        root,
        "src/App.tsx",
        (
            "import { Route, Routes } from 'react-router-dom';\n"
            "import { OrdersScreen } from './screens/OrdersScreen';\n"
            "import { OrderDetailScreen } from './screens/OrderDetailScreen';\n"
            "export function App() {\n"
            "  return (\n"
            "    <Routes>\n"
            "      <Route path='/orders' element={<OrdersScreen />} />\n"
            "      <Route path='/orders/:id' element={<OrderDetailScreen />} />\n"
            "    </Routes>\n"
            "  );\n"
            "}\n"
        ),
    )

    store, _, _ = index_project(root)
    orders_id = node_id("src/screens/OrdersScreen.tsx", "OrdersScreen", NodeKind.SCREEN)
    detail_id = node_id("src/screens/OrderDetailScreen.tsx", "OrderDetailScreen", NodeKind.SCREEN)
    _ensure_nodes(store, [
        Node(
            id=orders_id,
            kind=NodeKind.SCREEN,
            label="OrdersScreen",
            qualified_name="OrdersScreen",
            file="src/screens/OrdersScreen.tsx",
            line_start=3,
            line_end=6,
            origin=Origin.RESOLVER,
            signature="route=/orders framework=React Router",
        ),
        Node(
            id=detail_id,
            kind=NodeKind.SCREEN,
            label="OrderDetailScreen",
            qualified_name="OrderDetailScreen",
            file="src/screens/OrderDetailScreen.tsx",
            line_start=3,
            line_end=6,
            origin=Origin.RESOLVER,
            signature="route=/orders/:id framework=React Router",
        ),
    ])
    store.add_edges([
        Edge(
            source=orders_id,
            target=detail_id,
            type=EdgeType.NAVIGATES_TO,
            subtype="react_router.link",
            confidence=Confidence.EXTRACTED,
            confidence_score=0.95,
            origin=Origin.RESOLVER,
            line=5,
        )
    ])
    store.commit()

    res = list_screens(store, root)
    assert set(res.keys()) >= {"screens", "edges", "stats", "evidence"}
    assert res["stats"]["total_screens"] >= 2
    assert res["stats"]["routes_count"] >= 2
    assert res["stats"]["nav_edges"] == 1
    assert "React Router" in res["stats"]["frameworks"]

    by_name = {s["name"]: s for s in res["screens"]}
    assert "OrdersScreen" in by_name
    assert "OrderDetailScreen" in by_name
    orders_s = by_name["OrdersScreen"]
    assert orders_s["route_path"] == "/orders"
    assert orders_s["params"] == []
    assert orders_s["framework"] == "React Router"
    assert orders_s["file"] == "src/screens/OrdersScreen.tsx"
    assert len(orders_s["navigates_to"]) == 1
    assert orders_s["navigates_to"][0]["name"] == "OrderDetailScreen"
    assert any("cart" in st["name"].lower() for st in orders_s["state_used"])

    detail_s = by_name["OrderDetailScreen"]
    assert detail_s["route_path"] == "/orders/:id"
    assert detail_s["params"] == ["id"]
    assert any("/api/orders" in a["path"] for a in detail_s["apis_called"])


def test_flutter_screens_widgets_bloc_and_journeys(tmp_path: Path, index_project) -> None:
    root = tmp_path / "flutter_music"
    _write(
        root,
        "lib/bloc/player_bloc.dart",
        (
            "class PlayerBloc extends Bloc<PlayerEvent, PlayerState> {\n"
            "  void playTrack(String id) {\n"
            "    emit(PlayingState(id));\n"
            "  }\n"
            "}\n"
        ),
    )
    _write(
        root,
        "lib/widgets/track_tile.dart",
        (
            "class TrackTile extends StatelessWidget {\n"
            "  final String title;\n"
            "  final VoidCallback onTap;\n"
            "  const TrackTile({super.key, required this.title, required this.onTap});\n"
            "  Widget build(BuildContext context) {\n"
            "    return ListTile();\n"
            "  }\n"
            "}\n"
        ),
    )
    _write(
        root,
        "lib/screens/playlist_screen.dart",
        (
            "import '../widgets/track_tile.dart';\n"
            "import '../bloc/player_bloc.dart';\n"
            "class PlaylistScreen extends StatefulWidget {\n"
            "  final String playlistId;\n"
            "  const PlaylistScreen({super.key, required this.playlistId});\n"
            "  void onSelectTrack() {\n"
            "    context.read<PlayerBloc>().add(PlayEvent());\n"
            "  }\n"
            "  Widget build(BuildContext context) {\n"
            "    return BlocBuilder<PlayerBloc, PlayerState>(\n"
            "      builder: (ctx, state) => TrackTile(title: 'Song', onTap: onSelectTrack),\n"
            "    );\n"
            "  }\n"
            "}\n"
        ),
    )
    _write(
        root,
        "lib/routes.dart",
        (
            "import 'screens/playlist_screen.dart';\n"
            "final router = GoRouter(routes: [\n"
            "  GoRoute(path: '/playlists/:playlistId', builder: (ctx, st) => PlaylistScreen(playlistId: '1')),\n"
            "]);\n"
        ),
    )

    store, _, _ = index_project(root)
    scr = list_screens(store, root)
    by_name = {s["name"]: s for s in scr["screens"]}
    assert "PlaylistScreen" in by_name
    pl = by_name["PlaylistScreen"]
    assert pl["route_path"] == "/playlists/:playlistId"
    assert pl["params"] == ["playlistId"]
    assert "Flutter" in pl["framework"]

    tree = component_tree(store, root)
    assert tree["stats"]["total_components"] >= 2
    assert tree["stats"]["total_loc"] >= 10
    assert tree["stats"]["max_depth"] >= 2
    flat_by_name = {it["name"]: it for it in tree["flat_items"]}
    assert flat_by_name["TrackTile"]["usages_count"] >= 1
    assert set(flat_by_name["TrackTile"]["props"]) >= {"title", "onTap"}
    assert flat_by_name["TrackTile"]["parent_id"] == flat_by_name["PlaylistScreen"]["id"]

    st = state_management(store, root)
    assert st["stats"]["total_stores"] >= 1
    bloc = next(s for s in st["stores"] if s["name"] == "PlayerBloc")
    assert bloc["library"] == "Flutter BLoC"
    assert len(bloc["readers"]) >= 1
    assert len(bloc["writers"]) >= 1
    assert st["stats"]["total_event_flows"] >= 1
    flow = st["event_flows"][0]
    assert flow["state_name"] == "PlayerBloc"
    assert flow["screen_name"] == "PlaylistScreen"
    assert flow["rerender_target"] == "PlaylistScreen"


def test_vue_component_tree_props_loc_and_cycle_safety(tmp_path: Path, index_project) -> None:
    root = tmp_path / "vue_portal"
    _write(
        root,
        "src/stores/userStore.ts",
        (
            "import { defineStore } from 'pinia';\n"
            "export const useUserStore = defineStore('user', {\n"
            "  state: () => ({ name: '' }),\n"
            "});\n"
        ),
    )
    _write(
        root,
        "src/components/BadgeCard.tsx",
        (
            "interface BadgeProps { label: string; count: number; }\n"
            "export function BadgeCard(props: BadgeProps) {\n"
            "  return <span>{props.label}:{props.count}</span>;\n"
            "}\n"
        ),
    )
    _write(
        root,
        "src/pages/UsersPage.vue",
        (
            "<script setup lang='ts'>\n"
            "import { storeToRefs } from 'pinia';\n"
            "import { useUserStore } from '../stores/userStore';\n"
            "const props = defineProps<{ orgId: string; active?: boolean }>();\n"
            "const store = useUserStore();\n"
            "const { name } = storeToRefs(store);\n"
            "</script>\n"
            "<template><BadgeCard label='Org' :count='1' /></template>\n"
        ),
    )
    _write(
        root,
        "src/router/index.ts",
        (
            "import { createRouter } from 'vue-router';\n"
            "export const router = createRouter({\n"
            "  routes: [\n"
            "    { path: '/orgs/:orgId/users', component: () => import('../pages/UsersPage.vue') },\n"
            "  ],\n"
            "});\n"
        ),
    )

    store, _, _ = index_project(root)
    # Add cyclic COMPOSES edges between two widget nodes to prove cycle-safe tree building
    w_a = node_id("src/components/BadgeCard.tsx", "BadgeCard", NodeKind.WIDGET)
    w_b = node_id("src/pages/UsersPage.vue", "UsersPage", NodeKind.SCREEN)
    _ensure_nodes(store, [
        Node(
            id=w_a,
            kind=NodeKind.WIDGET,
            label="BadgeCard",
            qualified_name="BadgeCard",
            file="src/components/BadgeCard.tsx",
            line_start=2,
            line_end=4,
            origin=Origin.RESOLVER,
        ),
        Node(
            id=w_b,
            kind=NodeKind.SCREEN,
            label="UsersPage",
            qualified_name="UsersPage",
            file="src/pages/UsersPage.vue",
            line_start=1,
            line_end=8,
            origin=Origin.RESOLVER,
            signature="route=/orgs/:orgId/users framework=Vue Router",
        ),
    ])
    store.add_edges([
        Edge(source=w_b, target=w_a, type=EdgeType.COMPOSES, origin=Origin.RESOLVER, line=8),
        Edge(source=w_a, target=w_b, type=EdgeType.COMPOSES, origin=Origin.RESOLVER, line=3),
    ])
    store.commit()

    scr = list_screens(store, root)
    vue_screen = next(s for s in scr["screens"] if s["name"] == "UsersPage")
    assert vue_screen["route_path"] == "/orgs/:orgId/users"
    assert vue_screen["params"] == ["orgId"]
    assert vue_screen["framework"] == "Vue Router"

    tree = component_tree(store, root)
    assert tree["stats"]["total_components"] >= 2
    assert tree["stats"]["max_depth"] >= 2
    assert len(tree["roots"]) >= 1
    by_id = {it["id"]: it for it in tree["flat_items"]}
    assert by_id[w_a]["props"] == ["label", "count"]
    assert by_id[w_a]["loc"] == 3
    assert set(by_id[w_b]["props"]) >= {"orgId", "active"}

    st = state_management(store, root)
    pinia = next(s for s in st["stores"] if s["name"] == "useUserStore")
    assert pinia["library"] == "Pinia"
    assert len(pinia["readers"]) >= 1


def test_state_management_multiple_frameworks_and_event_flows(tmp_path: Path, index_project) -> None:
    root = tmp_path / "state_multi"
    _write(
        root,
        "src/state/cartSlice.ts",
        (
            "import { createSlice } from '@reduxjs/toolkit';\n"
            "export const cartSlice = createSlice({\n"
            "  name: 'cart',\n"
            "  initialState: { count: 0 },\n"
            "  reducers: {\n"
            "    checkout: (state) => { state.count = 0; },\n"
            "  },\n"
            "});\n"
        ),
    )
    _write(
        root,
        "src/state/useFilterStore.ts",
        (
            "import { create } from 'zustand';\n"
            "export const useFilterStore = create((set) => ({ query: '' }));\n"
        ),
    )
    _write(
        root,
        "src/api/checkout.ts",
        "export async function postCheckout() { return fetch('/api/checkout', { method: 'POST' }); }\n",
    )
    _write(
        root,
        "src/screens/CartScreen.tsx",
        (
            "import React from 'react';\n"
            "import { useSelector, useDispatch } from 'react-redux';\n"
            "import { postCheckout } from '../api/checkout';\n"
            "import { useFilterStore } from '../state/useFilterStore';\n"
            "export function CartScreen() {\n"
            "  const dispatch = useDispatch();\n"
            "  const cart = useSelector((s: any) => s.cart);\n"
            "  const q = useFilterStore((s: any) => s.query);\n"
            "  function handleCheckout() {\n"
            "    postCheckout();\n"
            "    dispatch(checkout());\n"
            "  }\n"
            "  return <button onClick={handleCheckout}>{cart.count}{q}</button>;\n"
            "}\n"
        ),
    )

    store, _, _ = index_project(root)
    cart_id = node_id("src/screens/CartScreen.tsx", "CartScreen", NodeKind.SCREEN)
    store.add_nodes([
        Node(
            id=cart_id,
            kind=NodeKind.SCREEN,
            label="CartScreen",
            qualified_name="CartScreen",
            file="src/screens/CartScreen.tsx",
            line_start=5,
            line_end=14,
            origin=Origin.RESOLVER,
            signature="route=/cart framework=React",
        )
    ])
    store.commit()

    st = state_management(store, root)
    libs = {s["library"] for s in st["stores"]}
    assert {"Redux Toolkit", "Zustand"} <= libs
    assert st["stats"]["total_event_flows"] >= 1
    ev = next(f for f in st["event_flows"] if f["state_name"] == "cartSlice")
    assert ev["trigger_label"] == "onClick"
    assert ev["screen_name"] == "CartScreen"
    assert ev["handler_name"] == "handleCheckout"
    assert ev["api_label"] == "POST /api/checkout"
    assert ev["rerender_target"] == "CartScreen"


def test_user_journeys_screen_navigate_api_handler_db(tmp_path: Path, index_project) -> None:
    root = tmp_path / "fullstack_journey"
    _write(
        root,
        "db/schema.sql",
        "CREATE TABLE public.orders (id uuid PRIMARY KEY, total int);\n",
    )
    _write(
        root,
        "server/orders.repo.ts",
        "export class OrdersRepo { create() { return prisma.orders.create({ data: {} }); } }\n",
    )
    _write(
        root,
        "server/orders.service.ts",
        (
            "import { OrdersRepo } from './orders.repo';\n"
            "export class OrdersService {\n"
            "  constructor(private readonly repo: OrdersRepo) {}\n"
            "  createOrder() { return this.repo.create(); }\n"
            "}\n"
        ),
    )
    _write(
        root,
        "server/orders.controller.ts",
        (
            "import { OrdersService } from './orders.service';\n"
            "@Controller('api/orders')\n"
            "export class OrdersController {\n"
            "  constructor(private readonly svc: OrdersService) {}\n"
            "  @Post()\n"
            "  submitOrder() { return this.svc.createOrder(); }\n"
            "}\n"
        ),
    )
    _write(
        root,
        "web/HomeScreen.tsx",
        "export function HomeScreen() { return <div>Home</div>; }\n",
    )
    _write(
        root,
        "web/CheckoutScreen.tsx",
        (
            "export function CheckoutScreen() {\n"
            "  fetch('/api/orders', { method: 'POST' });\n"
            "  return <button>Pay</button>;\n"
            "}\n"
        ),
    )

    store, _, _ = index_project(root)
    home_id = node_id("web/HomeScreen.tsx", "HomeScreen", NodeKind.SCREEN)
    checkout_id = node_id("web/CheckoutScreen.tsx", "CheckoutScreen", NodeKind.SCREEN)
    store.add_nodes([
        Node(
            id=home_id,
            kind=NodeKind.SCREEN,
            label="HomeScreen",
            qualified_name="HomeScreen",
            file="web/HomeScreen.tsx",
            line_start=1,
            line_end=1,
            origin=Origin.RESOLVER,
            signature="route=/ framework=React",
        ),
        Node(
            id=checkout_id,
            kind=NodeKind.SCREEN,
            label="CheckoutScreen",
            qualified_name="CheckoutScreen",
            file="web/CheckoutScreen.tsx",
            line_start=1,
            line_end=4,
            origin=Origin.RESOLVER,
            signature="route=/checkout framework=React",
        ),
    ])
    store.add_edges([
        Edge(
            source=home_id,
            target=checkout_id,
            type=EdgeType.NAVIGATES_TO,
            subtype="react_router.link",
            confidence=Confidence.EXTRACTED,
            confidence_score=0.95,
            origin=Origin.RESOLVER,
            line=1,
        )
    ])
    store.commit()

    res_vi = user_journeys(store, root, lang="vi")
    assert res_vi["stats"]["total_journeys"] >= 2
    assert res_vi["stats"]["screens_covered"] >= 2
    assert res_vi["stats"]["apis_covered"] >= 1
    assert res_vi["stats"]["tables_covered"] >= 1

    full_chain = next(j for j in res_vi["journeys"] if j["entry_screen"] == "HomeScreen" and j["tables_touched"])
    assert "orders" in full_chain["tables_touched"]
    kinds = [st["kind"] for st in full_chain["steps"]]
    assert kinds == ["screen", "navigate", "api", "handler", "db"]
    assert [st["order"] for st in full_chain["steps"]] == [1, 2, 3, 4, 5]
    assert full_chain["steps"][-1]["target_tab"] == "database"

    res_en = user_journeys(store, root, lang="en")
    en_chain = next(j for j in res_en["journeys"] if j["entry_screen"] == "HomeScreen" and j["tables_touched"])
    assert en_chain["steps"][-1]["detail"] != full_chain["steps"][-1]["detail"]


def test_empty_backend_only_project_and_source_policy_redaction(tmp_path: Path, index_project) -> None:
    backend = tmp_path / "backend_only"
    _write(backend, "db/schema.sql", "CREATE TABLE public.users (id int PRIMARY KEY);\n")
    _write(
        backend,
        "src/users.controller.ts",
        "@Controller('api/users')\nexport class UsersController { @Get() list() { return []; } }\n",
    )
    b_store, _, _ = index_project(backend)
    assert list_screens(b_store, backend)["screens"] == []
    assert component_tree(b_store, backend)["flat_items"] == []
    assert state_management(b_store, backend)["stores"] == []
    assert user_journeys(b_store, backend)["journeys"] == []

    # SourcePolicy redaction test
    secured = tmp_path / "secured_ui"
    _write(secured, ".env", "SECRET_TOKEN=SHOULD_NEVER_LEAK\n")
    _write(secured, "src/screens/PublicScreen.tsx", "export function PublicScreen() { return <main>OK</main>; }\n")
    _write(
        secured,
        "src/screens/SecretAdminScreen.tsx",
        (
            "export function SecretAdminScreen() {\n"
            "  fetch('/api/admin/audit', { method: 'POST' });\n"
            "  return <div>SecretAdmin</div>;\n"
            "}\n"
        ),
    )
    _write(
        secured,
        "src/store/secretSlice.ts",
        "import { createSlice } from '@reduxjs/toolkit';\nexport const secretSlice = createSlice({ name: 'secret', initialState: {}, reducers: {} });\n",
    )
    _write(secured, "server/secret_admin.controller.ts", "@Controller('api/admin/audit')\nexport class AuditCtrl { @Post() run() {} }\n")

    s_store, _, _ = index_project(secured)
    pub_id = node_id("src/screens/PublicScreen.tsx", "PublicScreen", NodeKind.SCREEN)
    sec_id = node_id("src/screens/SecretAdminScreen.tsx", "SecretAdminScreen", NodeKind.SCREEN)
    s_store.add_nodes([
        Node(id=pub_id, kind=NodeKind.SCREEN, label="PublicScreen", qualified_name="PublicScreen", file="src/screens/PublicScreen.tsx", line_start=1, line_end=1, origin=Origin.RESOLVER, signature="route=/public"),
        Node(id=sec_id, kind=NodeKind.SCREEN, label="SecretAdminScreen", qualified_name="SecretAdminScreen", file="src/screens/SecretAdminScreen.tsx", line_start=1, line_end=4, origin=Origin.RESOLVER, signature="route=/secret-admin"),
    ])
    s_store.add_edges([
        Edge(source=pub_id, target=sec_id, type=EdgeType.NAVIGATES_TO, origin=Origin.RESOLVER, line=1)
    ])
    s_store.commit()

    _write(secured, ".gitignore", ".env\nsrc/screens/SecretAdminScreen.tsx\nsrc/store/secretSlice.ts\n")
    keep = SourcePolicy(secured).allows

    scr = list_screens(s_store, secured, keep_file=keep)
    assert [s["name"] for s in scr["screens"]] == ["PublicScreen"]
    assert scr["edges"] == []
    assert scr["screens"][0]["navigates_to"] == []

    tree = component_tree(s_store, secured, keep_file=keep)
    assert [it["name"] for it in tree["flat_items"]] == ["PublicScreen"]

    st = state_management(s_store, secured, keep_file=keep)
    assert st["stores"] == []

    jrn = user_journeys(s_store, secured, keep_file=keep)
    assert jrn["journeys"] == []


def test_list_screens_parses_m3a_doc_json_and_raw_signature_route(tmp_path: Path, index_project) -> None:
    root = tmp_path / "m3a_compat"
    _write(root, "src/pages/CheckoutPage.tsx", "export function CheckoutPage() { return <div>Checkout</div>; }\n")
    store, _, _ = index_project(root)
    scr_id = node_id("src/pages/CheckoutPage.tsx", "CheckoutPage", NodeKind.SCREEN)
    store.add_nodes([
        Node(
            id=scr_id,
            kind=NodeKind.SCREEN,
            label="CheckoutPage",
            qualified_name="CheckoutPage",
            file="src/pages/CheckoutPage.tsx",
            line_start=1,
            line_end=1,
            origin=Origin.RESOLVER,
            signature="/checkout/:step",
            doc='{"framework": "react_router", "route_path": "/checkout/:step", "screen": "CheckoutPage"}',
        )
    ])
    store.commit()

    res = list_screens(store, root)
    assert len(res["screens"]) == 1
    item = res["screens"][0]
    assert item["route_path"] == "/checkout/:step"
    assert item["params"] == ["step"]
    assert item["framework"] == "React Router"


def test_component_tree_deep_chain_no_recursion_error_and_self_loc(tmp_path: Path) -> None:
    root = tmp_path / "deep_widgets"
    root.mkdir()
    conn = open_graph_db(tmp_path / "deep.db")
    try:
        store = GraphStore(conn)
        store.init_project("deep_widgets", has_git=False)
        run_id = store.begin_run(files_total=1)
        rel = "lib/widgets/chain.dart"
        _write(root, rel, "class W0 extends StatelessWidget {}\n")
        store.add_file(
            run_id,
            FileRec(rel_path=rel, language="dart", size=35, mtime=1, sha256="a" * 64, is_test=False),
        )
        fid = file_node_id(rel)
        nodes: list[Node] = [
            Node(id=fid, kind=NodeKind.FILE, label="chain.dart", qualified_name=rel, file=rel),
        ]
        edges: list[Edge] = []
        widget_ids: list[str] = []
        for idx in range(1200):
            wid = node_id(rel, f"Widget{idx:04d}", NodeKind.WIDGET)
            widget_ids.append(wid)
            nodes.append(
                Node(
                    id=wid,
                    kind=NodeKind.WIDGET,
                    label=f"Widget{idx:04d}",
                    qualified_name=f"Widget{idx:04d}",
                    file=rel,
                    line_start=idx + 1,
                    line_end=idx + 5,
                    origin=Origin.AST,
                )
            )
            edges.append(Edge(source=fid, target=wid, type=EdgeType.DEFINES, origin=Origin.AST))
        for idx, (prev_id, next_id) in enumerate(zip(widget_ids, widget_ids[1:], strict=False)):
            edges.append(Edge(source=prev_id, target=next_id, type=EdgeType.COMPOSES, origin=Origin.RESOLVER, line=idx + 1))
        store.add_nodes(nodes)
        store.add_edges(edges)
        store.set_run_state(run_id, "hoan_tat", files_done=1, files_total=1)

        tree = component_tree(store, root)
        assert tree["stats"]["total_components"] == 1200
        assert tree["stats"]["max_depth"] == MAX_TREE_DEPTH
        assert len(tree["roots"]) == 1
        assert tree["roots"][0]["self_loc"] == 5
        assert all(item["self_loc"] == item["loc"] for item in tree["flat_items"][:20])
    finally:
        conn.close()


def test_vite_react_router_pages_dir_not_falsely_tagged_nextjs(tmp_path: Path, index_project) -> None:
    root = tmp_path / "vite_travel"
    _write(
        root,
        "package.json",
        json.dumps({
            "name": "vite-travel",
            "dependencies": {"react": "^18.2.0", "react-router-dom": "^6.22.0"},
            "devDependencies": {"vite": "^5.0.0"},
        }),
    )
    _write(
        root,
        "src/pages/Home.tsx",
        "export function Home() { return <main>Travel Home</main>; }\n",
    )
    _write(
        root,
        "src/pages/HelperModal.tsx",
        "export function HelperModal() { return <div>Modal</div>; }\n",
    )
    _write(
        root,
        "src/App.tsx",
        (
            "import { BrowserRouter, Routes, Route } from 'react-router-dom';\n"
            "import { Home } from './pages/Home';\n"
            "export function App() {\n"
            "  return <BrowserRouter><Routes><Route path='/' element={<Home />} /></Routes></BrowserRouter>;\n"
            "}\n"
        ),
    )

    store, _, _ = index_project(root)
    scr = list_screens(store, root)
    names = {s["name"]: s for s in scr["screens"]}
    assert "Home" in names
    assert names["Home"]["framework"] != "Next.js"
    assert names["Home"]["framework"] == "React Router"
    assert "HelperModal" not in names

    tree = component_tree(store, root)
    for it in tree["flat_items"]:
        assert it["framework"] != "Next.js"
        assert "self_loc" in it


def test_state_used_react_file_level_hook_import_and_flutter_state_companion(tmp_path: Path, index_project) -> None:
    root = tmp_path / "hooks_and_flutter_state"
    # 1. React screen importing useAuthStore at top of file, with SCREEN span not mentioning it inline
    _write(
        root,
        "src/hooks/useAuthStore.ts",
        (
            "import { create } from 'zustand';\n"
            "export const useAuthStore = create((set) => ({ user: null, login: () => set({ user: 'a' }) }));\n"
        ),
    )
    _write(
        root,
        "src/screens/ProfileScreen.tsx",
        (
            "import React from 'react';\n"
            "import { useAuthStore } from '../hooks/useAuthStore';\n"
            "function HeaderBanner() { return useAuthStore((s: any) => s.user); }\n"
            "export function ProfileScreen() {\n"
            "  return <section><HeaderBanner /></section>;\n"
            "}\n"
        ),
    )
    # 2. Flutter StatefulWidget + separate _MusicScreenState companion class
    _write(
        root,
        "lib/bloc/music_bloc.dart",
        (
            "class MusicBloc extends Bloc<MusicEvent, MusicState> {\n"
            "  void togglePlay() { emit(Playing()); }\n"
            "}\n"
        ),
    )
    _write(
        root,
        "lib/screens/music_screen.dart",
        (
            "import '../bloc/music_bloc.dart';\n"
            "class MusicScreen extends StatefulWidget {\n"
            "  @override\n"
            "  State<MusicScreen> createState() => _MusicScreenState();\n"
            "}\n"
            "class _MusicScreenState extends State<MusicScreen> {\n"
            "  void onPlayPressed() {\n"
            "    context.read<MusicBloc>().add(TogglePlayEvent());\n"
            "  }\n"
            "  @override\n"
            "  Widget build(BuildContext context) {\n"
            "    final state = context.watch<MusicBloc>();\n"
            "    return Text('$state');\n"
            "  }\n"
            "}\n"
        ),
    )

    store, _, _ = index_project(root)
    prof_id = node_id("src/screens/ProfileScreen.tsx", "ProfileScreen", NodeKind.SCREEN)
    music_id = node_id("lib/screens/music_screen.dart", "MusicScreen", NodeKind.SCREEN)
    _ensure_nodes(store, [
        Node(
            id=prof_id,
            kind=NodeKind.SCREEN,
            label="ProfileScreen",
            qualified_name="ProfileScreen",
            file="src/screens/ProfileScreen.tsx",
            line_start=4,
            line_end=6,
            origin=Origin.RESOLVER,
            signature="/profile",
        ),
        Node(
            id=music_id,
            kind=NodeKind.SCREEN,
            label="MusicScreen",
            qualified_name="MusicScreen",
            file="lib/screens/music_screen.dart",
            line_start=2,
            line_end=5,
            origin=Origin.RESOLVER,
            signature="/music",
        ),
    ])
    store.commit()

    scr = list_screens(store, root)
    by_name = {s["name"]: s for s in scr["screens"]}
    assert any(st["name"] == "useAuthStore" for st in by_name["ProfileScreen"]["state_used"])
    assert any(st["name"] == "MusicBloc" for st in by_name["MusicScreen"]["state_used"])

    st = state_management(store, root)
    stores_by_name = {s["name"]: s for s in st["stores"]}
    assert len(stores_by_name["useAuthStore"]["readers"]) >= 1
    assert len(stores_by_name["MusicBloc"]["readers"]) >= 1
    assert len(stores_by_name["MusicBloc"]["writers"]) >= 1
    music_ev = next(ev for ev in st["event_flows"] if ev["state_name"] == "MusicBloc")
    assert music_ev["screen_name"] == "MusicScreen"


def test_riverpod_writers_found_via_provider_variable(tmp_path: Path, index_project) -> None:
    """Màn hình ghi qua `ref.read(xProvider.notifier).m()` phải được nhận là writer của Notifier;
    `build` của chính màn hình không được tính là hành động."""
    root = tmp_path / "rp_app"
    _write(root, "pubspec.yaml", "name: rp_app\ndependencies:\n  flutter_riverpod: ^2.5.0\n")
    _write(
        root,
        "lib/providers/follow_provider.dart",
        (
            "import 'package:flutter_riverpod/flutter_riverpod.dart';\n\n"
            "class ArtistFollowNotifier extends Notifier<bool> {\n"
            "  @override\n"
            "  bool build() => false;\n\n"
            "  void toggleFollow(String id) {\n"
            "    state = !state;\n"
            "  }\n"
            "}\n\n"
            "final artistFollowProvider = NotifierProvider<ArtistFollowNotifier, bool>(\n"
            "  ArtistFollowNotifier.new,\n"
            ");\n"
        ),
    )
    _write(
        root,
        "lib/screens/artist_screen.dart",
        (
            "import 'package:flutter/material.dart';\n"
            "import 'package:flutter_riverpod/flutter_riverpod.dart';\n"
            "import '../providers/follow_provider.dart';\n\n"
            "class ArtistScreen extends ConsumerWidget {\n"
            "  const ArtistScreen({super.key});\n\n"
            "  @override\n"
            "  Widget build(BuildContext context, WidgetRef ref) {\n"
            "    final following = ref.watch(artistFollowProvider);\n"
            "    return ElevatedButton(\n"
            "      onPressed: () => ref.read(artistFollowProvider.notifier).toggleFollow('a1'),\n"
            "      child: Text(following ? 'Unfollow' : 'Follow'),\n"
            "    );\n"
            "  }\n"
            "}\n"
        ),
    )
    store, _, _ = index_project(root)
    st = state_management(store, root)
    notifier = next(s for s in st["stores"] if s["name"] == "ArtistFollowNotifier")
    assert notifier["library"] == "Riverpod"
    assert {(w["name"], w["action"]) for w in notifier["writers"]} == {("ArtistScreen", "toggleFollow")}
    assert "build" not in notifier["actions"]
    assert any(r["file"] == "lib/screens/artist_screen.dart" for r in notifier["readers"])


def test_g025_e01_svelte_props_state_events_and_dynamic_unresolved_navigation(tmp_path: Path, index_project) -> None:
    """E01: Trích props/state/events từ Svelte markup & phát hiện điều hướng động/chưa giải không đoán bừa đích."""
    root = tmp_path / "g025_e01_svelte_react"
    _write(
        root,
        "src/stores/cartStore.ts",
        "import { writable } from 'svelte/store';\nexport const cartStore = writable({ total: 0 });\n",
    )
    _write(
        root,
        "src/routes/checkout/+page.svelte",
        (
            "<script lang=\"ts\">\n"
            "  import { goto } from '$app/navigation';\n"
            "  import { cartStore } from '../../stores/cartStore';\n"
            "  export let orderId: string;\n"
            "  export let canSubmit: boolean = true;\n"
            "  function submitOrder() {\n"
            "    fetch('/orders/42', { method: 'POST' });\n"
            "    goto('/orders/42');\n"
            "  }\n"
            "</script>\n"
            "<main>\n"
            "  {#if canSubmit}\n"
            "    <button on:click={submitOrder}>Pay {$cartStore.total}</button>\n"
            "  {/if}\n"
            "</main>\n"
        ),
    )
    _write(
        root,
        "src/routes/orders/[id]/+page.svelte",
        "<script lang=\"ts\">\n  export let id: string;\n</script>\n<section>Order {id}</section>\n",
    )
    _write(
        root,
        "src/screens/DynamicNavScreen.tsx",
        (
            "import { useNavigate } from 'react-router-dom';\n"
            "export function DynamicNavScreen({ nextRoute }: { nextRoute: string }) {\n"
            "  const navigate = useNavigate();\n"
            "  function handleDynamic() {\n"
            "    navigate(nextRoute);\n"
            "    navigate('/does-not-exist');\n"
            "  }\n"
            "  return <button onClick={handleDynamic}>Go</button>;\n"
            "}\n"
        ),
    )
    _write(
        root,
        "src/App.tsx",
        (
            "import { Route, Routes } from 'react-router-dom';\n"
            "import { DynamicNavScreen } from './screens/DynamicNavScreen';\n"
            "export function App() {\n"
            "  return <Routes><Route path='/dynamic' element={<DynamicNavScreen nextRoute='/orders/42' />} /></Routes>;\n"
            "}\n"
        ),
    )
    _write(
        root,
        "server/orders.controller.ts",
        "@Controller('orders')\nexport class OrdersController {\n  @Post(':id')\n  updateOrder() { return { ok: true }; }\n}\n",
    )

    store, _, _ = index_project(root)

    # Mặc định không truyền sections/include_events giữ nguyên tương thích ngược (không thêm key mới).
    plain = list_screens(store, root)
    checkout_plain = next(s for s in plain["screens"] if s["route_path"] == "/checkout")
    assert "props_detail" not in checkout_plain
    assert "events" not in checkout_plain

    # Truyền sections='props', include_events=True trích đủ props, state, events Svelte markup & điều hướng động/chưa giải.
    enriched = list_screens(store, root, sections="props", include_events=True)
    by_route = {s["route_path"]: s for s in enriched["screens"] if s["route_path"]}
    assert "/checkout" in by_route
    assert "/orders/{}" in by_route
    checkout = by_route["/checkout"]
    assert checkout["framework"] == "SvelteKit"
    assert {"orderId", "canSubmit"} <= set(checkout["props"])
    prop_by_name = {p["name"]: p for p in checkout["props_detail"]}
    assert prop_by_name["orderId"]["required"] is True
    assert prop_by_name["canSubmit"]["required"] is False
    assert any(st["name"] == "cartStore" for st in checkout["state_used"])
    assert "canSubmit" in checkout["render_conditions"]
    assert any(
        ev["scope_kind"] == "svelte_markup"
        and ev["event_type"] == "click"
        and ev["handler"] == "submitOrder"
        and ev["conditional"] == "canSubmit"
        for ev in checkout["events"]
    )
    # goto('/orders/42') khớp màn /orders/{}, không tạo màn giả.
    assert any(dst["route_path"] == "/orders/{}" for dst in checkout["navigates_to"])

    dyn = next(s for s in enriched["screens"] if s["name"] == "DynamicNavScreen")
    assert dyn["navigates_to"] == []
    reasons = {u["expression"]: u["reason"] for u in dyn["unresolved_navigation"]}
    assert reasons.get("nextRoute") == "dynamic_target"
    assert reasons.get("/does-not-exist") == "unresolved"
    # Đảm bảo không đoán hay bịa thêm màn hình giả cho '/does-not-exist' hay 'nextRoute'.
    assert all(s["route_path"] != "/does-not-exist" and s["name"] != "nextRoute" for s in enriched["screens"])
    # SourcePolicy: nếu ẩn DynamicNavScreen.tsx thì không rò ra bất kỳ trường nào.
    policy_keep = SourcePolicy(root, ["src/screens/DynamicNavScreen.tsx"]).allows
    filtered = list_screens(store, root, keep_file=policy_keep, sections="props", include_events=True)
    assert all(s["name"] != "DynamicNavScreen" for s in filtered["screens"])


def test_http_screens_components_include_events_toggle_and_source_policy(api, tmp_path: Path) -> None:
    """GET /screens/components?include_events=true trả props_detail/events/render_conditions và tôn trọng SourcePolicy."""
    root = tmp_path / "http_components_events"
    _write(
        root,
        "src/components/PayButton.svelte",
        (
            "<script lang=\"ts\">\n"
            "  export let disabled: boolean = false;\n"
            "  function submitPay() { return true; }\n"
            "</script>\n"
            "{#if !disabled}\n"
            "  <button on:click={submitPay}>Pay</button>\n"
            "{/if}\n"
        ),
    )
    _write(
        root,
        "src/components/SecretBanner.svelte",
        "<button on:click={() => {}}>SecretToken</button>\n",
    )
    _write(root, ".gitignore", "src/components/SecretBanner.svelte\n")

    opened = api.open(root)
    pid = opened["project_id"]
    assert api.index(pid)["state"] == "done"

    default_resp = api.get(f"/v1/projects/{pid}/screens/components")
    assert default_resp.status_code == 200, default_resp.text
    default_pay = next(it for it in default_resp.json()["flat_items"] if it["name"] == "PayButton")
    assert "disabled" in default_pay["props"]
    assert "events" not in default_pay
    assert "props_detail" not in default_pay

    ext_resp = api.get(
        f"/v1/projects/{pid}/screens/components",
        params={"include_events": "true"},
        headers={"X-NexGraph-Audience": "model"},
    )
    assert ext_resp.status_code == 200, ext_resp.text
    ext_items = ext_resp.json()["flat_items"]
    assert all(it["name"] != "SecretBanner" for it in ext_items)
    ext_pay = next(it for it in ext_items if it["name"] == "PayButton")
    assert ext_pay["props_detail"][0]["name"] == "disabled"
    assert ext_pay["render_conditions"] == ["!disabled"]
    assert any(
        ev["scope_kind"] == "svelte_markup" and ev["handler"] == "submitPay" and ev["conditional"] == "!disabled"
        for ev in ext_pay["events"]
    )
