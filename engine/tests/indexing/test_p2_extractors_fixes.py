"""Phase 2 (E3) regression tests for indexing/{routes,db,cross_layer,docs} P0/P1 fixes."""
from __future__ import annotations

import json
import sqlite3
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest

import graphify.transcribe as gt
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType
from nexgraph_engine.indexing.cross_layer.channel_linker import extract_cross_service_channels
from nexgraph_engine.indexing.cross_layer.di_resolver import extract_ts_nestjs_di_bindings
from nexgraph_engine.indexing.cross_layer.http_linker import _strip_dot_slash
from nexgraph_engine.indexing.db.builder import merge_extractions
from nexgraph_engine.indexing.db.orm_extractors import extract_orm_files, parse_prisma_texts
from nexgraph_engine.indexing.db.sql_ddl import extract_sql_files, parse_sql_text
from nexgraph_engine.indexing.db.sqlite_introspect import introspect_sqlite_file
from nexgraph_engine.indexing.docs import media
from nexgraph_engine.indexing.docs.extract import extract_document
from nexgraph_engine.indexing.docs.secrets import redact_doc_secrets
from nexgraph_engine.indexing.routes.canonical import canonicalize_path, is_external_http_url
from nexgraph_engine.indexing.routes.client_http import extract_client_http_calls
from nexgraph_engine.indexing.routes.lang_go import extract_go_server_routes
from nexgraph_engine.indexing.routes.lang_jvm import extract_jvm_client_calls, extract_jvm_server_routes
from nexgraph_engine.indexing.routes.lang_ruby import extract_ruby_server_routes
from nexgraph_engine.indexing.routes.lang_rust import extract_rust_server_routes
from nexgraph_engine.indexing.routes.server_http import extract_python_project_routes, extract_server_http_routes
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore


# ── 1. Docs: Whisper local_files_only + cancel, Markdown links, Secrets ─────────────────────────


def test_whisper_defaults_to_local_files_only_and_checks_cancel_before_load(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv(media.WHISPER_ALLOW_DOWNLOAD_ENV, raising=False)
    calls: list[dict[str, object]] = []

    class FakeWhisperWithLocalFlag:
        def __init__(self, model_ref: str, device: str = "cpu", compute_type: str = "int8", local_files_only: bool = False):
            calls.append({"model_ref": model_ref, "local_files_only": local_files_only})

        def transcribe(self, path: str, beam_size: int = 5, initial_prompt: str | None = None):
            return iter([SimpleNamespace(text="hello")]), SimpleNamespace(language="en")

    monkeypatch.setattr(gt, "_get_whisper", lambda: FakeWhisperWithLocalFlag)
    audio = tmp_path / "clip.wav"
    audio.write_bytes(b"RIFF")

    # Cancel already set -> must abort BEFORE instantiating WhisperModel
    cancel = threading.Event()
    cancel.set()
    with pytest.raises(media.TranscriptCancelled):
        media.transcript_for(audio, "1" * 64, tmp_path / "tr", cancel=cancel)
    assert calls == []

    # Default -> local_files_only=True
    txt = media.transcript_for(audio, "2" * 64, tmp_path / "tr")
    assert txt == "hello"
    assert calls[-1]["local_files_only"] is True

    # Explicit opt-in -> local_files_only=False
    txt2 = media.transcript_for(audio, "3" * 64, tmp_path / "tr", allow_download=True)
    assert txt2 == "hello"
    assert calls[-1]["local_files_only"] is False


def test_markdown_relative_links_become_import_edges_and_skip_code_blocks(tmp_path: Path) -> None:
    root = tmp_path / "md_links"
    (root / "docs").mkdir(parents=True)
    (root / "README.md").write_text(
        "# Home\n\n"
        "See [Architecture](./docs/arch.md#overview) and [Guide][g].\n"
        "Ignore ![logo](./logo.png), [ext](https://example.com/x.md), and `[fake](./docs/nope.md)`.\n"
        "```md\n"
        "[in-fence](./docs/nope.md)\n"
        "```\n\n"
        "[g]: docs/guide.md\n",
        encoding="utf-8",
    )
    (root / "docs" / "arch.md").write_text("# Arch\n\nBack to [Home](../README.md).\n", encoding="utf-8")
    (root / "docs" / "guide.md").write_text("# Guide\n\nDetails.\n", encoding="utf-8")

    # Direct extraction check — emits EdgeType.REFERENCES (never IMPORTS cycles in health.py)
    ext = extract_document("README.md", (root / "README.md").read_text(encoding="utf-8"), file_id="README.md#file")
    ref_names = {r.name for r in ext.refs if r.type == EdgeType.REFERENCES}
    assert "./docs/arch.md" in ref_names
    assert "docs/guide.md" in ref_names
    assert "./docs/nope.md" not in ref_names
    assert "./logo.png" not in ref_names
    assert not any(r.type == EdgeType.IMPORTS for r in ext.refs)

    # End-to-end check: bidirectional .md links must NOT produce circular IMPORTS edges
    conn = open_graph_db(tmp_path / "g.db")
    store = GraphStore(conn)
    try:
        store.init_project("md_links", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event(), include_docs=True).run()
        assert res.state == "hoan_tat"
        md_imports = {
            (str(r[0]), str(r[1]))
            for r in conn.execute(
                "SELECT a.id_nut, b.id_nut FROM canh c"
                " JOIN nut a ON a.ma_nut = c.ma_nut_nguon"
                " JOIN nut b ON b.ma_nut = c.ma_nut_dich"
                " WHERE c.loai_canh = 'IMPORTS'"
            )
        }
        md_refs = {
            (str(r[0]), str(r[1]), str(r[2]))
            for r in conn.execute(
                "SELECT a.id_nut, b.id_nut, c.loai_con FROM canh c"
                " JOIN nut a ON a.ma_nut = c.ma_nut_nguon"
                " JOIN nut b ON b.ma_nut = c.ma_nut_dich"
                " WHERE c.loai_canh = 'REFERENCES'"
            )
        }
        assert ("README.md#file", "docs/arch.md#file", "doc.link") in md_refs
        assert ("README.md#file", "docs/guide.md#file", "doc.link") in md_refs
        assert ("docs/arch.md#file", "README.md#file", "doc.link") in md_refs
        assert ("README.md#file", "docs/arch.md#file") not in md_imports
        assert ("docs/arch.md#file", "README.md#file") not in md_imports
    finally:
        conn.close()


def test_secrets_redacts_all_caps_hex_key_but_keeps_constants() -> None:
    text = "API_KEY=ABCDEF1234567890ABCDEF1234567890\nMAX_TOKENS=BUDGET\n"
    redacted = redact_doc_secrets(text)
    assert "ABCDEF1234567890ABCDEF1234567890" not in redacted
    assert "API_KEY=[redacted]" in redacted
    assert "MAX_TOKENS=BUDGET" in redacted


# ── 2. Routes & HTTP Linker ─────────────────────────────────────────────────────────────────────


def test_canonical_leading_dynamic_placeholder_and_external_url_detection() -> None:
    assert canonicalize_path("{}/api/users") == "/api/users"
    assert canonicalize_path("{base}/v1/orders/:id") == "/v1/orders/{}"
    assert canonicalize_path("%s/v1/items") == "/v1/items"
    assert is_external_http_url("https://api.github.com/repos/a/b") is True
    assert is_external_http_url("http://localhost:3000/api/users") is False
    assert is_external_http_url("http://127.0.0.1:8080/health") is False
    assert is_external_http_url("/api/users") is False
    assert _strip_dot_slash("./.github/workflows") == ".github/workflows"


def test_chi_ktor_actix_axum_fiber_jaxrs_and_ruby_crlf_routes() -> None:
    # Chi `{param}` route group must NOT pop on the same line
    chi_src = (
        'package main\n'
        'import "github.com/go-chi/chi/v5"\n'
        'func routes(r chi.Router) {\n'
        '    r.Route("/users/{id}", func(r chi.Router) {\n'
        '        r.Get("/posts", listPosts)\n'
        '    })\n'
        '}\n'
    )
    chi_routes = extract_go_server_routes(chi_src)
    assert any(r.method == "GET" and r.canon_path == "/users/{}/posts" for r in chi_routes)

    # Fiber recognition & `All`
    fiber_src = (
        'package main\n'
        'import "github.com/gofiber/fiber/v2"\n'
        'func main() {\n'
        '    app := fiber.New()\n'
        '    app.All("/health", healthCheck)\n'
        '}\n'
    )
    fiber_routes = extract_go_server_routes(fiber_src)
    assert any(r.framework == "fiber" and r.method == "ANY" and r.canon_path == "/health" for r in fiber_routes)

    # Ktor `{param}` route group must NOT pop on the same line
    ktor_src = (
        'import io.ktor.server.routing.*\n'
        'fun Routing.userRoutes() {\n'
        '    route("/users/{id}") {\n'
        '        get("/posts") { }\n'
        '    }\n'
        '}\n'
    )
    ktor_routes = extract_jvm_server_routes(ktor_src, "kotlin")
    assert any(r.method == "GET" and r.canon_path == "/users/{}/posts" for r in ktor_routes)

    # JAX-RS server routes & NOT Retrofit client
    jaxrs_src = (
        'import jakarta.ws.rs.*;\n'
        '@Path("/api/books")\n'
        'public class BookResource {\n'
        '    @GET\n'
        '    @Path("/{id}")\n'
        '    public Book getBook(String id) { return null; }\n'
        '}\n'
    )
    jaxrs_routes = extract_jvm_server_routes(jaxrs_src, "java")
    assert any(r.framework == "jaxrs" and r.method == "GET" and r.canon_path == "/api/books/{}" for r in jaxrs_routes)
    assert extract_jvm_client_calls(jaxrs_src, "java") == []

    # Actix `#[route(..., method="POST")]` (no stray space!) & Axum `.merge(...)`
    rust_src = (
        'use actix_web::route;\n'
        '#[route("/items", method="POST")]\n'
        'async fn create_item() {}\n'
    )
    actix_routes = extract_rust_server_routes("src/main.rs", rust_src)
    assert any(r.method == "POST" and r.canon_path == "/items" for r in actix_routes)

    axum_src = (
        'use axum::{Router, routing::get};\n'
        'fn sub() -> Router { Router::new().route("/ping", get(ping)) }\n'
        'fn app() -> Router { Router::new().merge(sub()) }\n'
    )
    axum_routes = extract_rust_server_routes("src/main.rs", axum_src)
    assert any(r.method == "GET" and r.canon_path == "/ping" for r in axum_routes)

    # Ruby CRLF offsets
    rb_src = 'Rails.application.routes.draw do\r\n  get "/orders", to: "orders#index"\r\nend\r\n'
    rb_routes = extract_ruby_server_routes("config/routes.rb", rb_src)
    assert any(r.method == "GET" and r.canon_path == "/orders" for r in rb_routes)


def test_server_and_client_http_comments_hono_fastapi_aiohttp_ky_and_uri_https() -> None:
    # TS: comments stripped, `api.get` NOT treated as Express server route, Hono chain + NestJS object @Controller supported
    ts_src = (
        "// app.get('/commented-out', handler);\n"
        "export async function clientCall() { return api.get('/client-only'); }\n"
        "const hono = new Hono();\n"
        "hono.get('/v1/a', fnA).post('/v1/b', fnB);\n"
        "@Controller({ path: 'accounts' })\n"
        "export class AccountsController {\n"
        "  @Get(':id')\n"
        "  findOne() {}\n"
        "}\n"
    )
    ts_routes = extract_server_http_routes("src/app.ts", ts_src, "typescript")
    paths = {(r.method, r.canon_path) for r in ts_routes}
    assert ("GET", "/v1/a") in paths
    assert ("POST", "/v1/b") in paths
    assert ("GET", "/accounts/{}") in paths
    assert ("GET", "/commented-out") not in paths
    assert ("GET", "/client-only") not in paths

    # Python: docstrings stripped, cross-file `include_router(prefix='/api')`, `add_api_route`, `aiohttp`
    py_files = [
        (
            "routes/users.py",
            '"""Example:\n@app.post("/add_episode")\n"""\n'
            "router = APIRouter(prefix='/users')\n"
            "@router.get('/{uid}')\n"
            "def get_user(uid: int): return uid\n"
            "router.add_api_route('/export', export_users, methods=['POST'])\n",
        ),
        (
            "app.py",
            "from routes.users import router as users_router\n"
            "app.include_router(users_router, prefix='/api')\n",
        ),
        (
            "aio.py",
            "from aiohttp import web\n"
            "app.add_routes([web.get('/aio/ping', handle_ping)])\n",
        ),
    ]
    py_routes = extract_python_project_routes(py_files)
    py_keys = {(r.method, r.canon_path) for r in py_routes}
    assert ("GET", "/api/users/{}") in py_keys
    assert ("POST", "/api/users/export") in py_keys
    assert ("GET", "/aio/ping") in py_keys
    assert ("POST", "/add_episode") not in py_keys

    # Client: `ky.create({ prefixUrl })`, nested `fetch` options, dynamic base URL, Dart `Uri.https`
    ts_client = (
        "const api = ky.create({ prefixUrl: '/api/v1' });\n"
        "export function run(baseUrl: string) {\n"
        "  api.post('orders');\n"
        "  fetch(`${baseUrl}/api/v1/items`, { headers: { Authorization: 'x' }, method: 'DELETE' });\n"
        "  fetch('https://api.github.com/repos/a/b');\n"
        "}\n"
    )
    calls = extract_client_http_calls("web/client.ts", ts_client, "typescript")
    by_key = {(c.method, c.canon_path): c for c in calls}
    assert ("POST", "/api/v1/orders") in by_key
    assert ("DELETE", "/api/v1/items") in by_key
    assert by_key[("GET", "/repos/a/b")].is_external is True

    dart_calls = extract_client_http_calls(
        "lib/api.dart",
        "Future<void> f() async { await http.get(Uri.https('api.example.com', '/v1/orders')); }\n",
        "dart",
    )
    assert any(c.method == "GET" and c.canon_path == "/v1/orders" for c in dart_calls)


def test_http_linker_links_nextjs_routes_and_skips_external_and_test_routes(tmp_path: Path) -> None:
    root = tmp_path / "next_app"
    (root / "app" / "api" / "orders").mkdir(parents=True)
    (root / "components").mkdir(parents=True)
    (root / "tests").mkdir(parents=True)
    (root / "package.json").write_text('{"dependencies":{"next":"15.0.0"}}', encoding="utf-8")
    (root / "app" / "api" / "orders" / "route.ts").write_text(
        "export async function GET() { return new Response('ok'); }\n",
        encoding="utf-8",
    )
    (root / "components" / "Orders.tsx").write_text(
        "export async function loadOrders() {\n"
        "  await fetch('/api/orders');\n"
        "  await fetch('https://api.github.com/repos/org/repo');\n"
        "}\n",
        encoding="utf-8",
    )
    (root / "tests" / "fake.test.ts").write_text(
        "app.get('/should-not-exist', () => {});\n",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "g.db")
    store = GraphStore(conn)
    try:
        store.init_project("next_app", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat"

        routes = {
            str(r[1]): str(r[0])
            for r in conn.execute("SELECT id_nut, ten_day_du FROM nut WHERE loai_nut = 'route'")
        }
        assert "__route__GET__/api/orders" in routes
        # External https:// URL and test-file route must NOT mint local `#route` nodes
        assert "__route__GET__/repos/org/repo" not in routes
        assert "__route__GET__/should-not-exist" not in routes

        http_calls = {
            (str(r[0]), str(r[1]))
            for r in conn.execute(
                "SELECT ns.id_nut, nd.id_nut FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                " WHERE c.loai_canh = 'HTTP_CALLS'"
            )
        }
        assert ("components/Orders.tsx::loadOrders#function", routes["__route__GET__/api/orders"]) in http_calls
    finally:
        conn.close()


# ── 3. DB / ERD Extractors & Code Links ─────────────────────────────────────────────────────────


def test_sql_ddl_quoted_keyword_pk_out_of_order_alter_drop_rename_and_down_sql(tmp_path: Path) -> None:
    root = tmp_path / "sql_fixes"
    (root / "migrations").mkdir(parents=True)
    # Out-of-order ALTER before CREATE
    (root / "migrations" / "001_alter_first.sql").write_text(
        "ALTER TABLE orders ADD CONSTRAINT fk_ord_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;\n",
        encoding="utf-8",
    )
    (root / "migrations" / "002_tables.sql").write_text(
        "CREATE TABLE settings (`key` TEXT PRIMARY KEY, \"index\" INT NOT NULL);\n"
        "CREATE TABLE users (id INT PRIMARY KEY);\n"
        "CREATE TABLE orders (id INT PRIMARY KEY, user_id INT NOT NULL);\n"
        "CREATE TABLE obsolete_tbl (id INT PRIMARY KEY);\n"
        "DROP TABLE obsolete_tbl;\n"
        "ALTER TABLE settings RENAME TO app_settings;\n",
        encoding="utf-8",
    )
    (root / "migrations" / "003_cleanup.down.sql").write_text(
        "CREATE TABLE resurrected_from_down (id INT PRIMARY KEY);\n",
        encoding="utf-8",
    )

    ext = extract_sql_files(
        root,
        [
            "migrations/001_alter_first.sql",
            "migrations/002_tables.sql",
            "migrations/003_cleanup.down.sql",
        ],
    )
    assert "public.app_settings" in ext.tables
    assert "public.obsolete_tbl" not in ext.tables
    assert "public.resurrected_from_down" not in ext.tables
    app_settings = ext.tables["public.app_settings"]
    key_col = app_settings.get_column("key")
    idx_col = app_settings.get_column("index")
    assert key_col is not None and key_col.is_pk is True
    assert idx_col is not None
    assert any(fk.source_table == "public.orders" and fk.target_table == "public.users" for fk in ext.foreign_keys)


def test_sqlite_fts5_shadow_filtered_and_main_merged_into_public(tmp_path: Path) -> None:
    db_file = tmp_path / "app.sqlite"
    c = sqlite3.connect(db_file)
    c.execute("CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL)")
    c.execute("CREATE VIRTUAL TABLE docs_fts USING fts5(title, body)")
    c.commit()
    c.close()

    sqlite_ext = introspect_sqlite_file(tmp_path, "app.sqlite")
    assert "main.users" in sqlite_ext.tables
    assert not any("docs_fts" in name for name in sqlite_ext.tables)

    sql_ext = parse_sql_text("CREATE TABLE users (id INT PRIMARY KEY, email TEXT NOT NULL);", rel_path="schema.sql")
    merged = merge_extractions([sql_ext, sqlite_ext])
    assert list(merged.tables) == ["public.users"]


def test_prisma_enum_arrays_and_unsupported_types() -> None:
    schema = (
        "enum Role { ADMIN USER }\n"
        "model User {\n"
        "  id Int @id\n"
        "  roles Role[]\n"
        '  embedding Unsupported("vector(1536)")?\n'
        "  posts Post[]\n"
        "}\n"
        "model Post {\n"
        "  id Int @id\n"
        "  userId Int\n"
        "  user User @relation(fields: [userId], references: [id])\n"
        "}\n"
    )
    ext = parse_prisma_texts([("prisma/schema.prisma", schema)])
    user = ext.tables["public.user"]
    col_names = {c.name for c in user.columns}
    assert "roles" in col_names
    assert "embedding" in col_names
    assert "posts" not in col_names
    roles_col = user.get_column("roles")
    assert roles_col is not None and roles_col.enum_name == "Role"


def test_orm_ts_multiline_decorators_drizzle_crossfile_spread_and_mongoose_gate(tmp_path: Path) -> None:
    (tmp_path / "users.entity.ts").write_text(
        "@Entity('users')\n"
        "export class UserEntity {\n"
        "  @PrimaryGeneratedColumn('uuid')\n"
        "  id: string;\n\n"
        "  @Column({\n"
        "    type: 'varchar',\n"
        "    nullable: true,\n"
        "  })\n"
        "  email: string;\n"
        "}\n",
        encoding="utf-8",
    )
    (tmp_path / "orders.entity.ts").write_text(
        "@Entity('orders')\n"
        "export class OrderEntity {\n"
        "  @PrimaryGeneratedColumn('uuid')\n"
        "  id: string;\n\n"
        "  @ManyToOne(() => UserEntity, { onDelete: 'CASCADE' })\n"
        "  @JoinColumn({\n"
        "    name: 'user_id',\n"
        "  })\n"
        "  user: UserEntity;\n"
        "}\n",
        encoding="utf-8",
    )
    (tmp_path / "drizzle_a.ts").write_text(
        "const timestamps = { createdAt: timestamp('created_at').notNull() };\n"
        "export const accounts = pgTable('accounts', {\n"
        "  id: serial('id').primaryKey(),\n"
        "  ...timestamps,\n"
        "});\n",
        encoding="utf-8",
    )
    (tmp_path / "drizzle_b.ts").write_text(
        "export const invoices = pgTable('invoices', {\n"
        "  id: serial('id').primaryKey(),\n"
        "  accountId: integer('account_id').notNull().references(() => accounts.id),\n"
        "}, (t) => [primaryKey({ columns: [t.id] })]);\n",
        encoding="utf-8",
    )
    (tmp_path / "zod_fake.ts").write_text(
        "import { z } from 'zod';\n"
        "const userSchema = new Schema({ id: String });\n",
        encoding="utf-8",
    )
    (tmp_path / "inline_sql.go").write_text(
        'package db\n'
        'const ddl = `CREATE TABLE scip_symbols (id INTEGER PRIMARY KEY, symbol TEXT NOT NULL)`;\n',
        encoding="utf-8",
    )

    ext = extract_orm_files(
        tmp_path,
        ["users.entity.ts", "orders.entity.ts", "drizzle_a.ts", "drizzle_b.ts", "zod_fake.ts", "inline_sql.go"],
    )
    users = ext.tables["public.users"]
    assert users.get_column("email") is not None and users.get_column("email").is_nullable is True  # type: ignore[union-attr]
    assert users.get_column("type") is None  # NO phantom column from multi-line decorator!

    accounts = ext.tables["public.accounts"]
    assert accounts.get_column("created_at") is not None
    assert "public.scip_symbols" in ext.tables
    assert "mongo.users" not in ext.tables  # zod_fake must NOT create Mongoose collection!

    fk_pairs = {(fk.source_table, fk.source_column, fk.target_table) for fk in ext.foreign_keys}
    assert ("public.orders", "user_id", "public.users") in fk_pairs
    assert ("public.invoices", "account_id", "public.accounts") in fk_pairs


def test_orm_python_sa2_django_alembic_efcore_and_jvm_nullability(tmp_path: Path) -> None:
    (tmp_path / "sa2.py").write_text(
        "class Item(Base):\n"
        "    __tablename__ = 'items'\n"
        "    id: Mapped[int] = mapped_column(primary_key=True)\n"
        "    title: Mapped[str]\n"
        "    owner_id: Mapped[int] = mapped_column()\n"
        "    __table_args__ = (ForeignKeyConstraint(['owner_id'], ['owners.id']),)\n",
        encoding="utf-8",
    )
    (tmp_path / "django_models.py").write_text(
        "class BaseModel(models.Model):\n"
        "    class Meta:\n"
        "        abstract = True\n"
        "class Owner(BaseModel):\n"
        "    name = models.CharField(max_length=100)\n"
        "    class Meta:\n"
        "        db_table = 'owners'\n",
        encoding="utf-8",
    )
    (tmp_path / "alembic_mig.py").write_text(
        "def upgrade():\n"
        "    op.create_table('kept_tbl', sa.Column('id', sa.Integer(), primary_key=True))\n"
        "def downgrade():\n"
        "    op.create_table('dropped_in_upgrade', sa.Column('id', sa.Integer(), primary_key=True))\n",
        encoding="utf-8",
    )
    (tmp_path / "AppDbContext.cs").write_text(
        "public class AppDbContext : DbContext { public DbSet<Customer> Customers { get; set; } }\n",
        encoding="utf-8",
    )
    (tmp_path / "Customer.cs").write_text(
        "public class Customer { public int Id { get; set; } public string Name { get; set; } }\n",
        encoding="utf-8",
    )
    (tmp_path / "Order.java").write_text(
        "@Entity @Table(name = \"jpa_orders\")\n"
        "public class JpaOrder {\n"
        "  @Id private Long id;\n"
        "  @ManyToOne private Customer customer;\n"
        "}\n",
        encoding="utf-8",
    )

    ext = extract_orm_files(
        tmp_path,
        ["sa2.py", "django_models.py", "alembic_mig.py", "AppDbContext.cs", "Customer.cs", "Order.java"],
    )
    items = ext.tables["public.items"]
    assert items.get_column("id") is not None and items.get_column("id").data_type == "integer"  # type: ignore[union-attr]
    assert items.get_column("title") is not None and items.get_column("title").data_type == "varchar"  # type: ignore[union-attr]
    assert items.get_column("owner_id") is not None and items.get_column("owner_id").is_fk is True  # type: ignore[union-attr]
    assert "public.owners" in ext.tables
    assert "public.kept_tbl" in ext.tables
    assert "public.dropped_in_upgrade" not in ext.tables
    assert "public.customers" in ext.tables
    jpa_order = ext.tables["public.jpa_orders"]
    assert jpa_order.get_column("customer_id") is not None and jpa_order.get_column("customer_id").is_nullable is True  # type: ignore[union-attr]


def test_sqlalchemy2_code_links_emit_reads_and_writes(tmp_path: Path) -> None:
    root = tmp_path / "sa2_links"
    root.mkdir()
    (root / "models.py").write_text(
        "class Article(Base):\n"
        "    __tablename__ = 'articles'\n"
        "    id: Mapped[int] = mapped_column(primary_key=True)\n"
        "    title: Mapped[str]\n",
        encoding="utf-8",
    )
    (root / "repo.py").write_text(
        "from sqlalchemy import select, delete\n"
        "from models import Article\n"
        "def list_articles(session):\n"
        "    return session.scalars(select(Article)).all()\n"
        "def create_article(session, title):\n"
        "    session.add(Article(title=title))\n",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "g.db")
    store = GraphStore(conn)
    try:
        store.init_project("sa2_links", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat"
        table_edges = {
            (str(r[0]), str(r[1]))
            for r in conn.execute(
                "SELECT ns.id_nut, c.loai_con FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                " WHERE nd.loai_nut = 'table' AND c.loai_canh = 'REFERENCES'"
            )
        }
        assert ("repo.py::list_articles#function", "reads_table") in table_edges
        assert ("repo.py::create_article#function", "writes_table") in table_edges
    finally:
        conn.close()


# ── 4. Cross-Layer: Config/ORM, Channels, Frameworks, DI, UI Nav ────────────────────────────────


def test_config_orm_no_virtual_nguon_file_and_no_import_sql_fp(tmp_path: Path) -> None:
    root = tmp_path / "cfg_clean"
    root.mkdir()
    (root / ".env").write_text("SECRET_KEY=top-secret-never-stored\n", encoding="utf-8")
    (root / "schema.sql").write_text("CREATE TABLE users (id INT PRIMARY KEY);\n", encoding="utf-8")
    (root / "users.py").write_text("def helper(): return 1\n", encoding="utf-8")
    (root / "app.py").write_text(
        "from users import helper\n"
        "import os\n"
        "def run():\n"
        "    return os.getenv('SECRET_KEY') or helper()\n",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "g.db")
    store = GraphStore(conn)
    try:
        store.init_project("cfg_clean", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat"

        tep_paths = {str(r[0]) for r in conn.execute("SELECT duong_dan_tuong_doi FROM tep")}
        assert "nguon://config_keys" not in tep_paths

        # Python `from users import helper` must NOT emit a false `orm.query_table` edge to table `users`
        orm_query_edges = conn.execute(
            "SELECT c.ma_canh FROM canh c WHERE c.loai_con = 'orm.query_table'"
        ).fetchall()
        assert orm_query_edges == []
    finally:
        conn.close()


def test_tauri_listen_graphql_decorator_nestjs_nested_module_solidjs_gate_and_di_union(tmp_path: Path) -> None:
    # DI union `null | OrdersService`
    bindings = extract_ts_nestjs_di_bindings(
        "src/ctrl.ts",
        b"export class Ctrl { constructor(private svc: null | OrdersService) {} }\n",
    )
    assert bindings == {"Ctrl": {"svc": "OrdersService"}}

    # SolidJS project must NOT emit Next.js routes; NestJS nested `@Module({ imports: [ConfigModule.forRoot({ ... })] })` keeps controllers!
    root = tmp_path / "solid_and_nest"
    (root / "app" / "api" / "ping").mkdir(parents=True)
    (root / "nest").mkdir(parents=True)
    (root / "tauri").mkdir(parents=True)
    (root / "package.json").write_text('{"dependencies":{"solid-js":"1.9.0"}}', encoding="utf-8")
    (root / "app" / "api" / "ping" / "route.ts").write_text(
        "export async function GET() { return new Response('ok'); }\n",
        encoding="utf-8",
    )
    (root / "nest" / "users.controller.ts").write_text("export class UsersController {}\n", encoding="utf-8")
    (root / "nest" / "app.module.ts").write_text(
        "import { UsersController } from './users.controller';\n"
        "@Module({\n"
        "  imports: [ConfigModule.forRoot({ isGlobal: true })],\n"
        "  controllers: [UsersController],\n"
        "})\n"
        "export class AppModule {}\n",
        encoding="utf-8",
    )
    (root / "tauri" / "events.ts").write_text(
        "import { emit, listen } from '@tauri-apps/api/event';\n"
        "export function sendEvt() { emit('sync:done', { ok: true }); }\n"
        "export function recvEvt() { listen('sync:done', () => {}); }\n",
        encoding="utf-8",
    )
    (root / "tauri" / "gql.ts").write_text(
        "import { Query } from '@nestjs/graphql';\n"
        "export const Q = gql`{ users { id } }`;\n"
        "export class UsersResolver {\n"
        "  @Query(() => [User])\n"
        "  users() { return []; }\n"
        "}\n",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "g.db")
    store = GraphStore(conn)
    try:
        store.init_project("solid_and_nest", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat"

        # SolidJS must NOT have Next.js routes
        next_edges = conn.execute("SELECT ma_canh FROM canh WHERE loai_con LIKE 'framework.nextjs.%'").fetchall()
        assert next_edges == []

        # NestJS `@Module` nested `{ isGlobal: true }` must NOT truncate `controllers: [UsersController]`
        nest_mod_targets = {
            str(r[0])
            for r in conn.execute(
                "SELECT nt.nhan FROM canh c JOIN nut nt ON nt.ma_nut = c.ma_nut_dich"
                " WHERE c.loai_con = 'framework.nestjs.module'"
            )
        }
        assert "UsersController" in nest_mod_targets

        # Tauri `emit` <-> `listen` and GraphQL shorthand + `@Query(() => [User])` both link!
        view = extract_cross_service_channels(store, root)
        linked = view["channels"]
        assert any(c["channel_type"] == "ipc_event" and c.get("ipc_channel") == "sync:done" for c in linked)
        assert any(c["channel_type"] == "graphql" and c.get("graphql_field") == "users" for c in linked)
    finally:
        conn.close()


def test_ui_nav_rejects_ts_generics_navigate_props_and_resolves_nested_routes(tmp_path: Path) -> None:
    root = tmp_path / "ui_fixes"
    (root / "src").mkdir(parents=True)
    (root / "lib").mkdir(parents=True)
    (root / "package.json").write_text('{"dependencies":{"react":"18.3.0","react-router-dom":"6.26.0"}}', encoding="utf-8")
    (root / "src" / "User.ts").write_text("export interface User { id: string; }\n", encoding="utf-8")
    (root / "src" / "UsersPage.tsx").write_text(
        "import { useState } from 'react';\n"
        "import type { User } from './User';\n"
        "export interface Props { title: string; }\n"
        "export function UsersPage(props: Props) {\n"
        "  const [u] = useState<User>(null as any);\n"
        "  return <div>{props.title}</div>;\n"
        "}\n",
        encoding="utf-8",
    )
    (root / "src" / "Router.tsx").write_text(
        "import { Routes, Route, Navigate } from 'react-router-dom';\n"
        "import { UsersPage } from './UsersPage';\n"
        "export function AppRouter() {\n"
        "  return (\n"
        "    <Routes>\n"
        "      <Route path=\"/admin\">\n"
        "        <Route path=\"users\" element={<UsersPage title=\"hi\" />} />\n"
        "      </Route>\n"
        "      <Route path=\"*\" element={<Navigate to=\"/admin/users\" />} />\n"
        "    </Routes>\n"
        "  );\n"
        "}\n",
        encoding="utf-8",
    )
    (root / "lib" / "router.dart").write_text(
        "class UsersScreen {}\n"
        "class DetailsScreen {}\n"
        "final router = GoRouter(routes: [\n"
        "  GoRoute(path: '/users', builder: (_, __) => UsersScreen(), routes: [\n"
        "    GoRoute(path: 'details', builder: (_, __) => DetailsScreen()),\n"
        "  ]),\n"
        "]);\n",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "g.db")
    store = GraphStore(conn)
    try:
        store.init_project("ui_fixes", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat"

        screens = {
            str(r[0]): json.loads(str(r[1]) or "{}")
            for r in conn.execute("SELECT nhan, tai_lieu FROM nut WHERE loai_nut = 'screen'")
        }
        widgets = {str(r[0]) for r in conn.execute("SELECT nhan FROM nut WHERE loai_nut = 'widget'")}

        assert "Navigate" not in screens
        assert "Props" not in screens
        assert "User" not in widgets  # `useState<User>` is a TS generic, NOT a JSX widget!
        assert screens["UsersPage"]["route_path"] == "/admin/users"
        assert screens["DetailsScreen"]["route_path"] == "/users/details"
    finally:
        conn.close()


def test_nestjs_multimethod_controller_and_retrofit_path_param() -> None:
    nest_src = (
        "@Controller('orders')\n"
        "export class OrdersController {\n"
        "  @Get('health')\n"
        "  health() {\n"
        "    return { ok: true };\n"
        "  }\n"
        "  @Post(':id')\n"
        "  create() {\n"
        "    return {};\n"
        "  }\n"
        "}\n"
    )
    nest_routes = extract_server_http_routes("src/orders.controller.ts", nest_src, "typescript")
    assert {(r.method, r.canon_path, r.handler_name) for r in nest_routes} == {
        ("GET", "/orders/health", "health"),
        ("POST", "/orders/{}", "create"),
    }

    retrofit_src = (
        "import retrofit2.http.GET\n"
        "import retrofit2.http.Path\n"
        "interface OrderApi {\n"
        '    @GET("/api/orders/{id}")\n'
        '    suspend fun getOrder(@Path("id") id: String): OrderDto\n'
        "}\n"
    )
    retro_calls = extract_jvm_client_calls(retrofit_src, "kotlin")
    assert {(c.method, c.route_key, c.library) for c in retro_calls} == {
        ("GET", "__route__GET__/api/orders/{}", "retrofit"),
    }


def test_multiline_regexes_linear_time_on_large_comment_only_files() -> None:
    import time

    big_py = ("# " + ("x" * 185) + "\n") * 4000
    t0 = time.monotonic()
    assert extract_client_http_calls("big.py", big_py, "python") == []
    assert extract_server_http_routes("big.py", big_py, "python") == []
    assert time.monotonic() - t0 < 2.0


def test_p3c_polish_hono_multiline_fastapi_drizzle_gate_unquoted_key_and_go_inline_sql(tmp_path: Path) -> None:
    # 1. Anonymous chained `new Hono<...>()` with multi-line handler body
    hono_src = (
        'import { Hono } from "hono"\n'
        'export default new Hono<{ Bindings: Env }>()\n'
        '  .get("/health", (c) => c.text("ok"))\n'
        '  /** JSDoc comment */\n'
        '  .post("/exchange", async (c) => {\n'
        '    const x = { a: 1 }\n'
        '    return c.json(x)\n'
        '  })\n'
        '  .delete("/items/:id", (c) => c.text("deleted", 200))\n'
    )
    hono_routes = extract_server_http_routes("services/legacy/src/api.ts", hono_src, "typescript")
    assert {(r.method, r.canon_path, r.framework) for r in hono_routes} == {
        ("GET", "/health", "hono"),
        ("POST", "/exchange", "hono"),
        ("DELETE", "/items/{}", "hono"),
    }

    # 2. Multi-line Black-formatted FastAPI `@router.post(\n    "/scan", ...\n)`
    py_src = (
        'router = APIRouter(prefix="/documents")\n'
        '@router.post(\n'
        '    "/scan",\n'
        '    response_model=ScanResponse,\n'
        '    dependencies=[Depends(auth)],\n'
        ')\n'
        'async def scan_for_new_documents():\n'
        '    return {"ok": True}\n'
    )
    py_routes = extract_server_http_routes("lightrag/api/document_routes.py", py_src, "python")
    assert {(r.method, r.canon_path, r.handler_name) for r in py_routes} == {
        ("POST", "/documents/scan", "scan_for_new_documents"),
    }

    # 3. Drizzle `.table("name", {` gate: reject non-Drizzle UI/CLI helpers without drizzle-orm import or pgSchema
    (tmp_path / "fake_table.ts").write_text(
        'const ui = { table: (name: string, opts: any) => opts };\n'
        'export const widget = ui.table("summary", { title: text("title") });\n',
        encoding="utf-8",
    )
    (tmp_path / "real_schema.ts").write_text(
        'const appSchema = pgSchema("app");\n'
        'export const users = appSchema.table("users", { id: serial("id").primaryKey() });\n',
        encoding="utf-8",
    )
    # 4. Go inline SQLite `CREATE TABLE` after a comment containing an apostrophe (`// doesn't exist`)
    (tmp_path / "convert.go").write_text(
        'package main\n'
        '// create dir if it doesn\'t exist\n'
        'func initDB() {\n'
        '  stmts := []string{\n'
        '    `CREATE TABLE documents (\n'
        '      id INTEGER PRIMARY KEY,\n'
        '      relative_path TEXT NOT NULL UNIQUE\n'
        '    );`,\n'
        '    `CREATE TABLE chunks (\n'
        '      id INTEGER PRIMARY KEY,\n'
        '      document_id INTEGER NOT NULL,\n'
        '      FOREIGN KEY (document_id) REFERENCES documents(id)\n'
        '    );`,\n'
        '  }\n'
        '  _ = stmts\n'
        '}\n',
        encoding="utf-8",
    )
    orm_ext = extract_orm_files(tmp_path, ["fake_table.ts", "real_schema.ts", "convert.go"])
    assert "public.summary" not in orm_ext.tables
    assert "app.users" in orm_ext.tables
    assert {"public.documents", "public.chunks"} <= set(orm_ext.tables)
    assert any(fk.source_table == "public.chunks" and fk.target_table == "public.documents" for fk in orm_ext.foreign_keys)

    # 5. Unquoted `key TEXT PRIMARY KEY` kept, while MySQL `KEY idx_email (email)` still skipped
    sql_ext = parse_sql_text(
        "CREATE TABLE document (\n"
        "  key TEXT PRIMARY KEY,\n"
        "  email TEXT NOT NULL,\n"
        "  KEY idx_email (email)\n"
        ");\n",
        rel_path="schema.sql",
    )
    doc_tbl = sql_ext.tables["public.document"]
    assert [c.name for c in doc_tbl.columns] == ["key", "email"]
    key_col = doc_tbl.get_column("key")
    assert key_col is not None and key_col.is_pk is True and key_col.data_type.lower() == "text"
