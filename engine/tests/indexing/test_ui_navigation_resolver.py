"""Kiểm thử bộ phân giải UI & điều hướng đa framework (M3-A): React Router, Next.js, Vue Router, Flutter, Android, SwiftUI."""
from __future__ import annotations

import hashlib
import json
import sqlite3
import time
from pathlib import Path

from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind, Origin
from nexgraph_engine.indexing.cross_layer.ui_navigation_resolver import resolve_ui_navigation
from nexgraph_engine.indexing.graphify_ids import compute_id_graphify
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node


def _seed_files(
    root: Path,
    files: dict[str, tuple[str, str]],
) -> tuple[sqlite3.Connection, GraphStore, int]:
    """Tạo tệp trên đĩa và ghi các bản ghi `tep` + nút `FILE` vào `graph.db`."""
    conn = open_graph_db(root / ".nexgraph-test.db")
    store = GraphStore(conn)
    store.init_project("ui_nav_test", has_git=False)
    run_id = store.begin_run(files_total=len(files), kind="day_du")

    now = int(time.time())
    file_nodes: list[Node] = []
    for rel, (lang, content) in sorted(files.items()):
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8")
        raw = content.encode("utf-8")
        store.add_file(
            run_id,
            FileRec(
                rel_path=rel,
                language=lang,
                size=len(raw),
                mtime=now,
                sha256=hashlib.sha256(raw).hexdigest(),
                is_test=False,
            ),
        )
        fid = file_node_id(rel)
        file_nodes.append(
            Node(
                id=fid,
                kind=NodeKind.FILE,
                label=rel.rsplit("/", 1)[-1],
                qualified_name=rel,
                file=rel,
                origin=Origin.AST,
                id_graphify=compute_id_graphify(rel, rel, NodeKind.FILE),
            )
        )
    store.add_nodes(file_nodes)
    store.set_run_state(run_id, "hoan_tat", files_done=len(files), files_total=len(files))
    store.commit()
    return conn, store, run_id


def _add_ast_symbol(
    store: GraphStore,
    rel: str,
    name: str,
    kind: NodeKind,
    line_start: int,
    line_end: int,
) -> str:
    nid = node_id(rel, name, kind)
    store.add_nodes(
        [
            Node(
                id=nid,
                kind=kind,
                label=name,
                qualified_name=name,
                file=rel,
                line_start=line_start,
                line_end=line_end,
                origin=Origin.AST,
                id_graphify=compute_id_graphify(rel, name, kind),
            )
        ]
    )
    store.add_edges([Edge(source=file_node_id(rel), target=nid, type=EdgeType.DEFINES, origin=Origin.AST)])
    return nid


def _screens(conn: sqlite3.Connection) -> list[tuple[str, str, str, str | None, int, int]]:
    rows = conn.execute(
        """
        SELECT n.id_nut, n.nhan, t.duong_dan_tuong_doi, n.tai_lieu, n.dong_bat_dau, n.dong_ket_thuc
        FROM nut n
        JOIN tep t ON t.ma_tep = n.ma_tep
        WHERE n.loai_nut = 'screen'
        ORDER BY t.duong_dan_tuong_doi, n.nhan
        """
    ).fetchall()
    return [(str(r[0]), str(r[1]), str(r[2]), r[3], int(r[4]), int(r[5])) for r in rows]


def _edges(conn: sqlite3.Connection, edge_type: EdgeType) -> list[tuple[str, str, str, str | None, int]]:
    rows = conn.execute(
        """
        SELECT ns.nhan, nt.nhan, nt.loai_nut, c.loai_con, c.dong_bang_chung
        FROM canh c
        JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon
        JOIN nut nt ON nt.ma_nut = c.ma_nut_dich
        WHERE c.loai_canh = ?
        ORDER BY ns.nhan, nt.nhan, c.dong_bang_chung
        """,
        (edge_type.value,),
    ).fetchall()
    return [(str(r[0]), str(r[1]), str(r[2]), r[3], int(r[4])) for r in rows]


def _assert_sqlite_invariants(conn: sqlite3.Connection) -> None:
    """Xác minh mọi hàng `nut` và `canh` đều thoả RB10/RB11/RB12/RB22 và không ghi lỗi vào `loi_phan_tich`."""
    bad_screens = conn.execute(
        "SELECT id_nut FROM nut WHERE loai_nut IN ('screen', 'widget')"
        " AND (ma_tep IS NULL OR dong_bat_dau IS NULL OR dong_ket_thuc IS NULL"
        "      OR dong_bat_dau < 1 OR dong_ket_thuc < dong_bat_dau)"
    ).fetchall()
    assert bad_screens == []

    bad_edges = conn.execute(
        "SELECT c.ma_canh FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " WHERE c.loai_canh IN ('COMPOSES', 'NAVIGATES_TO', 'REFERENCES')"
        "   AND (c.dong_bang_chung IS NULL OR c.dong_bang_chung < 1"
        "        OR (ns.dong_bat_dau IS NOT NULL AND (c.dong_bang_chung < ns.dong_bat_dau OR c.dong_bang_chung > ns.dong_ket_thuc)))"
    ).fetchall()
    assert bad_edges == []

    errors = conn.execute("SELECT chi_tiet FROM loi_phan_tich").fetchall()
    assert errors == []


def test_react_router_jsx_create_browser_router_and_navigation(tmp_path: Path) -> None:
    files = {
        "src/pages/HomePage.tsx": (
            "typescript",
            "\n".join(
                [
                    "import { Link, useNavigate } from 'react-router-dom';",
                    "import { TourCard } from '../components/TourCard';",
                    "export function HomePage() {",
                    "  const navigate = useNavigate();",
                    "  const openTour = () => navigate('/tours/42');",
                    "  return (",
                    "    <div>",
                    "      <TourCard />",
                    "      <Link to=\"/settings\">Settings</Link>",
                    "    </div>",
                    "  );",
                    "}",
                ]
            ),
        ),
        "src/pages/TourDetailPage.tsx": (
            "typescript",
            "export function TourDetailPage() {\n  return <main>Tour</main>;\n}\n",
        ),
        "src/pages/SettingsPage.tsx": (
            "typescript",
            "export function SettingsPage() {\n  return <main>Settings</main>;\n}\n",
        ),
        "src/components/TourCard.tsx": (
            "typescript",
            "export function TourCard() {\n  return <div>Card</div>;\n}\n",
        ),
        "src/routes/AppRouter.tsx": (
            "typescript",
            "\n".join(
                [
                    "import { createBrowserRouter, Route, Routes } from 'react-router-dom';",
                    "import { HomePage } from '../pages/HomePage';",
                    "import { TourDetailPage } from '../pages/TourDetailPage';",
                    "import { SettingsPage } from '../pages/SettingsPage';",
                    "export const router = createBrowserRouter([",
                    "  { path: '/', element: <HomePage /> },",
                    "  { path: '/tours/:id', element: <TourDetailPage /> },",
                    "]);",
                    "export function LegacyRoutes() {",
                    "  return (",
                    "    <Routes>",
                    "      <Route path=\"/settings\" element={<SettingsPage />} />",
                    "    </Routes>",
                    "  );",
                    "}",
                ]
            ),
        ),
    }
    conn, store, _ = _seed_files(tmp_path, files)
    _add_ast_symbol(store, "src/pages/HomePage.tsx", "HomePage", NodeKind.FUNCTION, 3, 12)
    _add_ast_symbol(store, "src/pages/TourDetailPage.tsx", "TourDetailPage", NodeKind.FUNCTION, 1, 3)
    _add_ast_symbol(store, "src/pages/SettingsPage.tsx", "SettingsPage", NodeKind.FUNCTION, 1, 3)
    _add_ast_symbol(store, "src/components/TourCard.tsx", "TourCard", NodeKind.FUNCTION, 1, 3)

    added = resolve_ui_navigation(conn, tmp_path)
    assert added > 0
    _assert_sqlite_invariants(conn)

    screens = _screens(conn)
    screen_names = {s[1] for s in screens}
    assert {"HomePage", "TourDetailPage", "SettingsPage"}.issubset(screen_names)

    home_meta = json.loads(next(s[3] for s in screens if s[1] == "HomePage") or "{}")
    assert home_meta["route_path"] == "/"
    assert home_meta["framework"] == "react_router"

    nav_edges = _edges(conn, EdgeType.NAVIGATES_TO)
    assert any(src == "HomePage" and dst == "TourDetailPage" for src, dst, _, _, _ in nav_edges)
    assert any(src == "HomePage" and dst == "SettingsPage" for src, dst, _, _, _ in nav_edges)

    comp_edges = _edges(conn, EdgeType.COMPOSES)
    assert any(src == "HomePage" and dst == "TourCard" and kind == "widget" for src, dst, kind, _, _ in comp_edges)


def test_nextjs_app_and_pages_router_links_and_push(tmp_path: Path) -> None:
    files = {
        "src/app/(marketing)/pricing/page.tsx": (
            "typescript",
            "\n".join(
                [
                    "import Link from 'next/link';",
                    "import { useRouter } from 'next/navigation';",
                    "export default function PricingPage() {",
                    "  const router = useRouter();",
                    "  const goCheckout = () => router.push('/checkout');",
                    "  return <Link href=\"/docs\">Docs</Link>;",
                    "}",
                ]
            ),
        ),
        "src/app/checkout/page.tsx": (
            "typescript",
            "export default function CheckoutPage() {\n  return <section>Pay</section>;\n}\n",
        ),
        "pages/docs.tsx": (
            "typescript",
            "export default function DocsPage() {\n  return <article>Docs</article>;\n}\n",
        ),
        "pages/api/health.ts": (
            "typescript",
            "export default function handler() { return null; }\n",
        ),
    }
    conn, store, _ = _seed_files(tmp_path, files)
    _add_ast_symbol(store, "src/app/(marketing)/pricing/page.tsx", "PricingPage", NodeKind.FUNCTION, 3, 7)
    _add_ast_symbol(store, "src/app/checkout/page.tsx", "CheckoutPage", NodeKind.FUNCTION, 1, 3)
    _add_ast_symbol(store, "pages/docs.tsx", "DocsPage", NodeKind.FUNCTION, 1, 3)

    added = resolve_ui_navigation(store, tmp_path)
    assert added > 0
    _assert_sqlite_invariants(conn)

    screens = _screens(conn)
    screen_names = {s[1] for s in screens}
    assert {"PricingPage", "CheckoutPage", "DocsPage"}.issubset(screen_names)
    assert "handler" not in screen_names  # pages/api/* không phải màn hình UI

    pricing_meta = json.loads(next(s[3] for s in screens if s[1] == "PricingPage") or "{}")
    assert pricing_meta["route_path"] == "/pricing"
    assert pricing_meta["framework"] == "nextjs"

    nav_edges = _edges(conn, EdgeType.NAVIGATES_TO)
    assert any(src == "PricingPage" and dst == "CheckoutPage" for src, dst, _, _, _ in nav_edges)
    assert any(src == "PricingPage" and dst == "DocsPage" for src, dst, _, _, _ in nav_edges)


def test_vue_router_and_sfc_template_script(tmp_path: Path) -> None:
    files = {
        "src/components/UserBadge.vue": (
            "vue",
            "<template><span class=\"badge\">User</span></template>\n<script setup lang=\"ts\">\n</script>\n",
        ),
        "src/views/HomeView.vue": (
            "vue",
            "\n".join(
                [
                    "<template>",
                    "  <div>",
                    "    <user-badge />",
                    "    <router-link to=\"/profile/42\">Profile</router-link>",
                    "  </div>",
                    "</template>",
                    "<script setup lang=\"ts\">",
                    "import { useRouter } from 'vue-router';",
                    "import UserBadge from '../components/UserBadge.vue';",
                    "const router = useRouter();",
                    "function openAbout() {",
                    "  router.push({ name: 'about' });",
                    "}",
                    "</script>",
                ]
            ),
        ),
        "src/views/ProfileView.vue": (
            "vue",
            "<template><section>Profile</section></template>\n<script setup lang=\"ts\"></script>\n",
        ),
        "src/views/AboutView.vue": (
            "vue",
            "<template><section>About</section></template>\n<script setup lang=\"ts\"></script>\n",
        ),
        "src/router/index.ts": (
            "typescript",
            "\n".join(
                [
                    "import { createRouter, createWebHistory } from 'vue-router';",
                    "import HomeView from '../views/HomeView.vue';",
                    "import ProfileView from '../views/ProfileView.vue';",
                    "export const router = createRouter({",
                    "  history: createWebHistory(),",
                    "  routes: [",
                    "    { path: '/', name: 'home', component: HomeView },",
                    "    { path: '/profile/:id', name: 'profile', component: ProfileView },",
                    "    { path: '/about', name: 'about', component: () => import('../views/AboutView.vue') },",
                    "  ],",
                    "});",
                ]
            ),
        ),
    }
    conn, _, _ = _seed_files(tmp_path, files)
    added = resolve_ui_navigation(conn, tmp_path)
    assert added > 0
    _assert_sqlite_invariants(conn)

    screens = _screens(conn)
    screen_names = {s[1] for s in screens}
    assert {"HomeView", "ProfileView", "AboutView"}.issubset(screen_names)

    about_meta = json.loads(next(s[3] for s in screens if s[1] == "AboutView") or "{}")
    assert about_meta["route_path"] == "/about"
    assert about_meta["framework"] == "vue_router"

    nav_edges = _edges(conn, EdgeType.NAVIGATES_TO)
    assert any(src == "HomeView" and dst == "ProfileView" for src, dst, _, _, _ in nav_edges)
    assert any(src == "HomeView" and dst == "AboutView" for src, dst, _, _, _ in nav_edges)

    comp_edges = _edges(conn, EdgeType.COMPOSES)
    assert any(src == "HomeView" and dst == "UserBadge" and kind == "widget" for src, dst, kind, _, _ in comp_edges)


def test_flutter_gorouter_navigator_and_getx(tmp_path: Path) -> None:
    files = {
        "lib/widgets/song_tile.dart": (
            "dart",
            "class SongTile extends StatelessWidget {\n  const SongTile({super.key});\n}\n",
        ),
        "lib/screens/home_screen.dart": (
            "dart",
            "\n".join(
                [
                    "import 'package:flutter/material.dart';",
                    "import 'package:go_router/go_router.dart';",
                    "import '../widgets/song_tile.dart';",
                    "import 'player_screen.dart';",
                    "class HomeScreen extends StatelessWidget {",
                    "  const HomeScreen({super.key});",
                    "  void openPlayer(BuildContext context) {",
                    "    context.push('/player');",
                    "  }",
                    "  void openAlbum(BuildContext context) {",
                    "    Navigator.push(context, MaterialPageRoute(builder: (_) => const AlbumScreen()));",
                    "  }",
                    "  void openSettings(BuildContext context) {",
                    "    Navigator.pushNamed(context, '/settings');",
                    "  }",
                    "  void openProfile() {",
                    "    Get.toNamed('/profile');",
                    "  }",
                    "  Widget build(BuildContext context) => const SongTile();",
                    "}",
                ]
            ),
        ),
        "lib/screens/player_screen.dart": (
            "dart",
            "class PlayerScreen extends StatelessWidget {\n  const PlayerScreen({super.key});\n}\n",
        ),
        "lib/screens/album_screen.dart": (
            "dart",
            "class AlbumScreen extends StatelessWidget {\n  const AlbumScreen({super.key});\n}\n",
        ),
        "lib/screens/settings_screen.dart": (
            "dart",
            "class SettingsScreen extends StatelessWidget {\n  const SettingsScreen({super.key});\n}\n",
        ),
        "lib/screens/profile_screen.dart": (
            "dart",
            "class ProfileScreen extends StatelessWidget {\n  const ProfileScreen({super.key});\n}\n",
        ),
        "lib/core/router.dart": (
            "dart",
            "\n".join(
                [
                    "final appRouter = GoRouter(routes: [",
                    "  GoRoute(path: '/home', builder: (context, state) => const HomeScreen()),",
                    "  GoRoute(",
                    "    path: '/player',",
                    "    pageBuilder: (context, state) => CustomTransitionPage(child: const PlayerScreen()),",
                    "  ),",
                    "]);",
                    "final matRoutes = {",
                    "  '/settings': (ctx) => const SettingsScreen(),",
                    "};",
                    "final getPages = [",
                    "  GetPage(name: '/profile', page: () => const ProfileScreen()),",
                    "];",
                ]
            ),
        ),
    }
    conn, store, _ = _seed_files(tmp_path, files)
    _add_ast_symbol(store, "lib/widgets/song_tile.dart", "SongTile", NodeKind.WIDGET, 1, 3)
    _add_ast_symbol(store, "lib/screens/home_screen.dart", "HomeScreen", NodeKind.WIDGET, 5, 20)
    _add_ast_symbol(store, "lib/screens/player_screen.dart", "PlayerScreen", NodeKind.WIDGET, 1, 3)
    _add_ast_symbol(store, "lib/screens/album_screen.dart", "AlbumScreen", NodeKind.WIDGET, 1, 3)
    _add_ast_symbol(store, "lib/screens/settings_screen.dart", "SettingsScreen", NodeKind.WIDGET, 1, 3)
    _add_ast_symbol(store, "lib/screens/profile_screen.dart", "ProfileScreen", NodeKind.WIDGET, 1, 3)

    added = resolve_ui_navigation(conn, tmp_path)
    assert added > 0
    _assert_sqlite_invariants(conn)

    screens = _screens(conn)
    screen_names = {s[1] for s in screens}
    assert {"HomeScreen", "PlayerScreen", "AlbumScreen", "SettingsScreen", "ProfileScreen"}.issubset(screen_names)

    nav_edges = _edges(conn, EdgeType.NAVIGATES_TO)
    assert any(src == "HomeScreen" and dst == "PlayerScreen" for src, dst, _, _, _ in nav_edges)
    assert any(src == "HomeScreen" and dst == "AlbumScreen" for src, dst, _, _, _ in nav_edges)
    assert any(src == "HomeScreen" and dst == "SettingsScreen" for src, dst, _, _, _ in nav_edges)
    assert any(src == "HomeScreen" and dst == "ProfileScreen" for src, dst, _, _, _ in nav_edges)

    comp_edges = _edges(conn, EdgeType.COMPOSES)
    assert any(src == "HomeScreen" and dst == "SongTile" and kind == "widget" for src, dst, kind, _, _ in comp_edges)


def test_flutter_goroute_long_builder_body_resolves_screen_name(tmp_path: Path) -> None:
    """Builder nhiều nhánh trước `return` (dài hơn cửa sổ regex) vẫn phải ra tên màn hình, không phải route."""
    branches = "\n".join(f"      if (extra is Type{i}) {{ artist = Artist.fromType{i}(extra); }}" for i in range(12))
    files = {
        "lib/screens/artist_detail_screen.dart": (
            "dart",
            "class ArtistDetailScreen extends StatelessWidget {\n  const ArtistDetailScreen({super.key});\n}\n",
        ),
        "lib/core/router.dart": (
            "dart",
            "\n".join(
                [
                    "import '../screens/artist_detail_screen.dart';",
                    "final appRouter = GoRouter(routes: [",
                    "  GoRoute(",
                    "    path: '/artist/:id',",
                    "    builder: (context, state) {",
                    "      final extra = state.extra;",
                    "      final Artist artist;",
                    branches,
                    "      return ArtistDetailScreen(artist: artist);",
                    "    },",
                    "  ),",
                    "]);",
                ]
            ),
        ),
    }
    conn, store, _ = _seed_files(tmp_path, files)
    _add_ast_symbol(store, "lib/screens/artist_detail_screen.dart", "ArtistDetailScreen", NodeKind.WIDGET, 1, 3)
    resolve_ui_navigation(conn, tmp_path)
    names = {s[1] for s in _screens(conn)}
    assert "ArtistDetailScreen" in names
    assert not any(n.startswith("/artist") for n in names)


def test_android_compose_navhost_and_navigation_xml(tmp_path: Path) -> None:
    files = {
        "app/src/main/java/com/demo/ui/HomeScreen.kt": (
            "kotlin",
            "\n".join(
                [
                    "@Composable",
                    "fun HomeScreen(navController: NavController) {",
                    "  HeaderCard()",
                    "  navController.navigate(\"detail/42\")",
                    "}",
                ]
            ),
        ),
        "app/src/main/java/com/demo/ui/DetailScreen.kt": (
            "kotlin",
            "@Composable\nfun DetailScreen(id: String) {\n}\n",
        ),
        "app/src/main/java/com/demo/ui/HeaderCard.kt": (
            "kotlin",
            "@Composable\nfun HeaderCard() {\n}\n",
        ),
        "app/src/main/java/com/demo/ui/AppNavHost.kt": (
            "kotlin",
            "\n".join(
                [
                    "@Composable",
                    "fun AppNavHost(navController: NavHostController) {",
                    "  NavHost(navController = navController, startDestination = \"home\") {",
                    "    composable(\"home\") {",
                    "      HomeScreen(navController)",
                    "    }",
                    "    composable(\"detail/{id}\") {",
                    "      DetailScreen(\"0\")",
                    "    }",
                    "  }",
                    "}",
                ]
            ),
        ),
        "app/src/main/java/com/demo/LegacyHomeFragment.java": (
            "java",
            "public class LegacyHomeFragment {}\n",
        ),
        "app/src/main/java/com/demo/LegacyDetailFragment.java": (
            "java",
            "public class LegacyDetailFragment {}\n",
        ),
        "app/src/main/res/navigation/nav_graph.xml": (
            "xml",
            "\n".join(
                [
                    "<navigation xmlns:android=\"http://schemas.android.com/apk/res/android\"",
                    "    xmlns:app=\"http://schemas.android.com/apk/res-auto\"",
                    "    app:startDestination=\"@id/legacyHomeFragment\">",
                    "  <fragment android:id=\"@+id/legacyHomeFragment\"",
                    "      android:name=\"com.demo.LegacyHomeFragment\">",
                    "    <action android:id=\"@+id/action_home_to_detail\"",
                    "        app:destination=\"@id/legacyDetailFragment\" />",
                    "  </fragment>",
                    "  <fragment android:id=\"@+id/legacyDetailFragment\"",
                    "      android:name=\"com.demo.LegacyDetailFragment\" />",
                    "</navigation>",
                ]
            ),
        ),
    }
    conn, store, _ = _seed_files(tmp_path, files)
    _add_ast_symbol(store, "app/src/main/java/com/demo/ui/HomeScreen.kt", "HomeScreen", NodeKind.FUNCTION, 1, 5)
    _add_ast_symbol(store, "app/src/main/java/com/demo/ui/DetailScreen.kt", "DetailScreen", NodeKind.FUNCTION, 1, 3)
    _add_ast_symbol(store, "app/src/main/java/com/demo/ui/HeaderCard.kt", "HeaderCard", NodeKind.FUNCTION, 1, 3)
    _add_ast_symbol(store, "app/src/main/java/com/demo/LegacyHomeFragment.java", "LegacyHomeFragment", NodeKind.CLASS, 1, 1)
    _add_ast_symbol(store, "app/src/main/java/com/demo/LegacyDetailFragment.java", "LegacyDetailFragment", NodeKind.CLASS, 1, 1)

    added = resolve_ui_navigation(conn, tmp_path)
    assert added > 0
    _assert_sqlite_invariants(conn)

    screens = _screens(conn)
    screen_names = {s[1] for s in screens}
    assert {"HomeScreen", "DetailScreen", "LegacyHomeFragment", "LegacyDetailFragment"}.issubset(screen_names)

    nav_edges = _edges(conn, EdgeType.NAVIGATES_TO)
    assert any(src == "HomeScreen" and dst == "DetailScreen" for src, dst, _, _, _ in nav_edges)
    assert any(src == "LegacyHomeFragment" and dst == "LegacyDetailFragment" for src, dst, _, _, _ in nav_edges)

    comp_edges = _edges(conn, EdgeType.COMPOSES)
    assert any(src == "HomeScreen" and dst == "HeaderCard" and kind == "widget" for src, dst, kind, _, _ in comp_edges)


def test_swiftui_navigation_stack_and_destination(tmp_path: Path) -> None:
    files = {
        "Sources/Views/BadgeView.swift": (
            "swift",
            "struct BadgeView: View {\n  var body: some View { EmptyView() }\n}\n",
        ),
        "Sources/Views/DetailView.swift": (
            "swift",
            "struct DetailView: View {\n  var body: some View { EmptyView() }\n}\n",
        ),
        "Sources/Views/EditView.swift": (
            "swift",
            "struct EditView: View {\n  var body: some View { EmptyView() }\n}\n",
        ),
        "Sources/Views/ContentView.swift": (
            "swift",
            "\n".join(
                [
                    "import SwiftUI",
                    "struct ContentView: View {",
                    "  var body: some View {",
                    "    NavigationStack {",
                    "      BadgeView()",
                    "      NavigationLink(\"Details\") {",
                    "        DetailView()",
                    "      }",
                    "      .navigationDestination(for: String.self) { _ in",
                    "        EditView()",
                    "      }",
                    "    }",
                    "  }",
                    "}",
                ]
            ),
        ),
    }
    conn, store, _ = _seed_files(tmp_path, files)
    _add_ast_symbol(store, "Sources/Views/BadgeView.swift", "BadgeView", NodeKind.CLASS, 1, 3)
    _add_ast_symbol(store, "Sources/Views/DetailView.swift", "DetailView", NodeKind.CLASS, 1, 3)
    _add_ast_symbol(store, "Sources/Views/EditView.swift", "EditView", NodeKind.CLASS, 1, 3)
    _add_ast_symbol(store, "Sources/Views/ContentView.swift", "ContentView", NodeKind.CLASS, 2, 14)

    added = resolve_ui_navigation(conn, tmp_path)
    assert added > 0
    _assert_sqlite_invariants(conn)

    screens = _screens(conn)
    screen_names = {s[1] for s in screens}
    assert {"ContentView", "DetailView", "EditView"}.issubset(screen_names)

    nav_edges = _edges(conn, EdgeType.NAVIGATES_TO)
    assert any(src == "ContentView" and dst == "DetailView" for src, dst, _, _, _ in nav_edges)
    assert any(src == "ContentView" and dst == "EditView" for src, dst, _, _, _ in nav_edges)

    comp_edges = _edges(conn, EdgeType.COMPOSES)
    assert any(src == "ContentView" and dst == "BadgeView" and kind == "widget" for src, dst, kind, _, _ in comp_edges)


def test_windows_unicode_paths_idempotency_and_symlink_safety(tmp_path: Path) -> None:
    from nexgraph_engine.core.schema.hash import compute_snapshot_hash

    proj = tmp_path / "Nhóm 8_LeTuanLoc_LamHuynhDinhKhang"
    proj.mkdir()
    secret_outside = tmp_path / "outside.tsx"
    secret_outside.write_text("export function SecretPage() { return <Link to=\"/leak\" />; }\n", encoding="utf-8")

    files = {
        "Ứng dụng/src/pages/TrangChu.tsx": (
            "typescript",
            "import { Link } from 'react-router-dom';\nexport function TrangChu() {\n  return <Link to=\"/chi-tiet\">Chi tiết</Link>;\n}\n",
        ),
        "Ứng dụng/src/pages/ChiTiet.tsx": (
            "typescript",
            "export function ChiTiet() {\n  return <div />;\n}\n",
        ),
        "Ứng dụng/src/App.tsx": (
            "typescript",
            "import { Routes, Route } from 'react-router-dom';\nimport { TrangChu } from './pages/TrangChu';\nimport { ChiTiet } from './pages/ChiTiet';\nexport function App() {\n  return <Routes><Route path=\"/\" element={<TrangChu />} /><Route path=\"/chi-tiet\" element={<ChiTiet />} /></Routes>;\n}\n",
        ),
    }
    conn, store, run_id = _seed_files(proj, files)
    # Thêm một bản ghi symlink giả lập nếu hệ điều hành cho phép (nếu không thì thử path traversal)
    bad_rel = "../outside.tsx"
    try:
        sym_path = proj / "link.tsx"
        sym_path.symlink_to(secret_outside)
        store.add_file(
            run_id,
            FileRec("link.tsx", "typescript", 10, 1, "0" * 64, False),
        )
        store.add_nodes([
            Node(id=file_node_id("link.tsx"), kind=NodeKind.FILE, label="link.tsx", qualified_name="link.tsx", file="link.tsx", origin=Origin.AST, id_graphify="link")
        ])
    except OSError:
        pass

    resolve_ui_navigation(conn, proj, files_by_lang={"typescript": [*files.keys(), bad_rel, "link.tsx"]})
    _assert_sqlite_invariants(conn)

    screens = _screens(conn)
    assert {"TrangChu", "ChiTiet"}.issubset({s[1] for s in screens})
    assert "SecretPage" not in {s[1] for s in screens}

    h1 = compute_snapshot_hash(conn)
    # Chạy lại lần 2 phải tất định & idempotent hoàn toàn
    resolve_ui_navigation(conn, proj)
    _assert_sqlite_invariants(conn)
    h2 = compute_snapshot_hash(conn)
    assert h1 == h2
