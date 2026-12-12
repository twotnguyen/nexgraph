"""Kiểm thử bộ phân giải tĩnh 5 framework (W4.4): NestJS, FastAPI, Express, Next.js App Router, Flutter."""
from __future__ import annotations

import threading
from pathlib import Path

from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.hash import compute_snapshot_hash
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore


def _edges_with_prefix(store: GraphStore, prefix: str) -> list[tuple[str, str, str, str]]:
    rows = store.conn.execute(
        """
        SELECT ns.nhan, nt.nhan, c.loai_canh, c.loai_con
        FROM canh c
        JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon
        JOIN nut nt ON nt.ma_nut = c.ma_nut_dich
        WHERE c.loai_con LIKE ?
        ORDER BY ns.nhan, nt.nhan, c.loai_canh, c.loai_con
        """,
        (f"{prefix}%",),
    ).fetchall()
    return [(str(r[0]), str(r[1]), str(r[2]), str(r[3])) for r in rows]


def test_nestjs_module_and_guards(tmp_path: Path) -> None:
    (tmp_path / "auth.guard.ts").write_text("export class AuthGuard {}\n", encoding="utf-8")
    (tmp_path / "users.service.ts").write_text("export class UsersService {}\n", encoding="utf-8")
    (tmp_path / "users.controller.ts").write_text(
        """
import { AuthGuard } from './auth.guard';
import { UsersService } from './users.service';

@Controller('users')
export class UsersController {
  constructor(private readonly svc: UsersService) {}

  @UseGuards(AuthGuard)
  @Get()
  list() {
    return [];
  }
}
""",
        encoding="utf-8",
    )
    (tmp_path / "users.module.ts").write_text(
        """
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

@Module({
  controllers: [UsersController],
  providers: [UsersService],
})
export class UsersModule {}
""",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "g.db")
    store = GraphStore(conn)
    store.init_project("framework_resolvers_test", has_git=False)
    Indexer(store, tmp_path, on_progress=lambda _e: None, cancel=threading.Event()).run()

    edges = _edges_with_prefix(store, "framework.nestjs.")
    assert any(s == "UsersModule" and t == "UsersController" and et == "REFERENCES" for s, t, et, _ in edges)
    assert any(s == "UsersModule" and t == "UsersService" and et == "REFERENCES" for s, t, et, _ in edges)
    assert any(t == "AuthGuard" and et == "USES_TYPE" and sub == "framework.nestjs.useguards" for _, t, et, sub in edges)


def test_fastapi_depends_and_include_router(tmp_path: Path) -> None:
    (tmp_path / "deps.py").write_text(
        "def get_current_user():\n    return {'id': 1}\n",
        encoding="utf-8",
    )
    (tmp_path / "routers.py").write_text(
        """
from deps import get_current_user

def get_profile(user=Depends(get_current_user)):
    return user
""",
        encoding="utf-8",
    )
    (tmp_path / "main.py").write_text(
        """
from routers import get_profile

def setup(app, auth_router):
    app.include_router(auth_router)
""",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "g.db")
    store = GraphStore(conn)
    store.init_project("framework_resolvers_test", has_git=False)
    Indexer(store, tmp_path, on_progress=lambda _e: None, cancel=threading.Event()).run()

    edges = _edges_with_prefix(store, "framework.fastapi.")
    assert any(
        s.removesuffix("()") == "get_profile"
        and t.removesuffix("()") == "get_current_user"
        and et == "CALLS"
        and sub == "framework.fastapi.depends"
        for s, t, et, sub in edges
    )


def test_express_middleware_chain(tmp_path: Path) -> None:
    (tmp_path / "routes.ts").write_text(
        """
function requireAuth(req: any, res: any, next: any) { next(); }
function validateBody(req: any, res: any, next: any) { next(); }
function createOrder(req: any, res: any) { res.json({ ok: true }); }

export function registerRoutes(router: any) {
  router.post('/orders', requireAuth, validateBody, createOrder);
}
""",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "g.db")
    store = GraphStore(conn)
    store.init_project("framework_resolvers_test", has_git=False)
    Indexer(store, tmp_path, on_progress=lambda _e: None, cancel=threading.Event()).run()

    edges = _edges_with_prefix(store, "framework.express.")
    assert any(t.removesuffix("()") == "requireAuth" and sub == "framework.express.middleware" for _, t, _, sub in edges)
    assert any(
        s.removesuffix("()") == "requireAuth"
        and t.removesuffix("()") == "validateBody"
        and sub == "framework.express.chain"
        for s, t, _, sub in edges
    )
    assert any(
        s.removesuffix("()") == "validateBody"
        and t.removesuffix("()") == "createOrder"
        and sub == "framework.express.chain"
        for s, t, _, sub in edges
    )


def test_nextjs_app_router_and_server_actions(tmp_path: Path) -> None:
    (tmp_path / "app" / "api" / "users" / "[id]").mkdir(parents=True)
    (tmp_path / "app" / "api" / "users" / "[id]" / "route.ts").write_text(
        """
export async function GET(req: Request) {
  return new Response('ok');
}
export async function DELETE(req: Request) {
  return new Response('deleted');
}
""",
        encoding="utf-8",
    )
    (tmp_path / "app" / "(marketing)" / "pricing").mkdir(parents=True)
    (tmp_path / "app" / "(marketing)" / "pricing" / "page.tsx").write_text(
        """
export default function PricingPage() {
  return null;
}
""",
        encoding="utf-8",
    )
    (tmp_path / "app" / "actions.ts").write_text(
        """'use server';
export async function submitOrder(formData: FormData) {
  return { ok: true };
}
""",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "g.db")
    store = GraphStore(conn)
    store.init_project("framework_resolvers_test", has_git=False)
    Indexer(store, tmp_path, on_progress=lambda _e: None, cancel=threading.Event()).run()

    edges = _edges_with_prefix(store, "framework.nextjs.")
    assert any(et == "HANDLES" and sub == "framework.nextjs.route" and "GET /api/users/{}" in t for _, t, et, sub in edges)
    assert any(et == "HANDLES" and sub == "framework.nextjs.route" and "DELETE /api/users/{}" in t for _, t, et, sub in edges)
    assert any(et == "HANDLES" and sub == "framework.nextjs.page" and "PAGE /pricing" in t for _, t, et, sub in edges)
    assert any(et == "HANDLES" and sub == "framework.nextjs.server_action" and "ACTION submitOrder" in t for _, t, et, sub in edges)

    # Đảm bảo tính tất định giữa 2 lần lập chỉ mục độc lập
    conn2 = open_graph_db(tmp_path / "g2.db")
    store2 = GraphStore(conn2)
    store2.init_project("framework_resolvers_test", has_git=False)
    Indexer(store2, tmp_path, on_progress=lambda _e: None, cancel=threading.Event()).run()
    assert compute_snapshot_hash(conn) == compute_snapshot_hash(conn2)


def test_flutter_gorouter_material_and_provider(tmp_path: Path) -> None:
    (tmp_path / "pubspec.yaml").write_text("name: demo_app\n", encoding="utf-8")
    (tmp_path / "lib").mkdir()
    (tmp_path / "lib" / "screens.dart").write_text(
        """
class HomeScreen {}
class SettingsScreen {}
class AuthBloc {}
""",
        encoding="utf-8",
    )
    (tmp_path / "lib" / "router.dart").write_text(
        """
import 'screens.dart';

Object buildRouter() {
  final r = GoRoute(
    path: '/home',
    builder: (context, state) => const HomeScreen(),
  );
  final routes = {
    '/settings': (ctx) => SettingsScreen(),
  };
  final p = BlocProvider<AuthBloc>(
    create: (_) => AuthBloc(),
  );
  return [r, routes, p];
}
""",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "g.db")
    store = GraphStore(conn)
    store.init_project("framework_resolvers_test", has_git=False)
    Indexer(store, tmp_path, on_progress=lambda _e: None, cancel=threading.Event()).run()

    edges = _edges_with_prefix(store, "framework.flutter.")
    assert any(t == "HomeScreen" and sub == "framework.flutter.goroute" for _, t, _, sub in edges)
    assert any(t == "SettingsScreen" and sub == "framework.flutter.material_route" for _, t, _, sub in edges)
    assert any(t == "AuthBloc" and sub == "framework.flutter.provider" for _, t, _, sub in edges)
