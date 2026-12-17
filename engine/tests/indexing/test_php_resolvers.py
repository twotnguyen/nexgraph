"""Kiểm thử bộ phân giải PHP / Laravel (M5c): Laravel routes, Eloquent ORM, migrations, Blade & DB↔Code."""
from __future__ import annotations

import contextlib
import threading
from pathlib import Path

from nexgraph_engine.analysis.db.service import get_db_schema, get_table_usage
from nexgraph_engine.analysis.overview.profile import build_overview
from nexgraph_engine.analysis.routes.catalog import list_routes, route_sequence
from nexgraph_engine.analysis.screens.builder import component_tree, list_screens
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.hash import compute_snapshot_hash
from nexgraph_engine.indexing.db.code_links import classify_write_ops_for_table
from nexgraph_engine.indexing.db.orm_extractors import extract_orm_files, extract_orm_text
from nexgraph_engine.indexing.db.revision import DB_ANALYZER_REVISION
from nexgraph_engine.indexing.routes import extract_server_http_routes
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore


def test_laravel_routes_groups_prefixes_resources_and_controllers() -> None:
    api_php = """\
<?php

use App\\Http\\Controllers\\AuthController;
use App\\Http\\Controllers\\OrderController;
use App\\Http\\Controllers\\PostController;
use App\\Http\\Controllers\\ShowProfileController;
use App\\Http\\Controllers\\UserController;
use Illuminate\\Support\\Facades\\Route;

// Route::get('/commented', [UserController::class, 'ignored']);
/* Route::post('/block-comment', [UserController::class, 'ignored']); */

Route::post('/login', [AuthController::class, 'login']);
Route::get('/profile', ShowProfileController::class);
Route::get('/health', function () {
    return ['status' => 'ok'];
});

Route::prefix('/api')->middleware(['auth:sanctum'])->group(function () {
    Route::get('/users', [UserController::class, 'index']);
    Route::post('/users', [UserController::class, 'store']);
    Route::get('/users/{id}', [UserController::class, 'show']);
    Route::put('/users/{id}', [UserController::class, 'update']);
    Route::patch('/users/{id}/role', [UserController::class, 'updateRole']);
    Route::delete('/users/{id}', [UserController::class, 'destroy']);

    Route::middleware(['throttle:api'])->prefix('v2')->group(function () {
        Route::apiResource('posts', PostController::class);
        Route::controller(OrderController::class)->prefix('orders')->group(function () {
            Route::get('/', 'index');
            Route::post('/', 'store');
        });
    });
});
"""
    # Tệp route tuỳ chỉnh: không có prefix ngầm, chỉ prefix khai báo tường minh.
    api_routes = extract_server_http_routes("routes/tenant.php", api_php, "php")
    extracted = {(h.method, h.route_key, h.handler_owner, h.handler_name, h.framework) for h in api_routes}
    assert {
        ("POST", "__route__POST__/login", "AuthController", "login", "laravel"),
        ("GET", "__route__GET__/profile", "ShowProfileController", "__invoke", "laravel"),
        ("GET", "__route__GET__/health", None, None, "laravel"),
        ("GET", "__route__GET__/api/users", "UserController", "index", "laravel"),
        ("POST", "__route__POST__/api/users", "UserController", "store", "laravel"),
        ("GET", "__route__GET__/api/users/{}", "UserController", "show", "laravel"),
        ("PUT", "__route__PUT__/api/users/{}", "UserController", "update", "laravel"),
        ("PATCH", "__route__PATCH__/api/users/{}/role", "UserController", "updateRole", "laravel"),
        ("DELETE", "__route__DELETE__/api/users/{}", "UserController", "destroy", "laravel"),
        ("GET", "__route__GET__/api/v2/posts", "PostController", "index", "laravel"),
        ("POST", "__route__POST__/api/v2/posts", "PostController", "store", "laravel"),
        ("GET", "__route__GET__/api/v2/posts/{}", "PostController", "show", "laravel"),
        ("PUT", "__route__PUT__/api/v2/posts/{}", "PostController", "update", "laravel"),
        ("PATCH", "__route__PATCH__/api/v2/posts/{}", "PostController", "update", "laravel"),
        ("DELETE", "__route__DELETE__/api/v2/posts/{}", "PostController", "destroy", "laravel"),
        ("GET", "__route__GET__/api/v2/orders", "OrderController", "index", "laravel"),
        ("POST", "__route__POST__/api/v2/orders", "OrderController", "store", "laravel"),
    } <= extracted
    assert not any("/commented" in h.canon_path or "/block-comment" in h.canon_path for h in api_routes)
    # apiResource must NOT emit create / edit form routes
    assert not any(h.handler_name in ("create", "edit") and h.handler_owner == "PostController" for h in api_routes)

    web_php = """\
<?php

use App\\Http\\Controllers\\AdminUserController;
use Illuminate\\Support\\Facades\\Route;

Route::group(['prefix' => 'admin'], function () {
    Route::resource('users', AdminUserController::class)->only(['index', 'create', 'store', 'edit']);
    Route::match(['get', 'post'], '/dashboard', 'DashboardController@index');
});
"""
    web_routes = extract_server_http_routes("routes/web.php", web_php, "php")
    assert {(h.method, h.route_key, h.handler_owner, h.handler_name) for h in web_routes} == {
        ("GET", "__route__GET__/admin/users", "AdminUserController", "index"),
        ("GET", "__route__GET__/admin/users/create", "AdminUserController", "create"),
        ("POST", "__route__POST__/admin/users", "AdminUserController", "store"),
        ("GET", "__route__GET__/admin/users/{}/edit", "AdminUserController", "edit"),
        ("GET", "__route__GET__/admin/dashboard", "DashboardController", "index"),
        ("POST", "__route__POST__/admin/dashboard", "DashboardController", "index"),
    }


def test_eloquent_models_and_laravel_migrations_extraction_and_revision(tmp_path: Path) -> None:
    assert DB_ANALYZER_REVISION >= 4

    eloquent_php = """\
<?php

namespace App\\Models;

use Illuminate\\Database\\Eloquent\\Model;
use Illuminate\\Database\\Eloquent\\SoftDeletes;

class Organization extends Model
{
    protected $table = 'orgs';
    protected $fillable = ['name', 'slug'];

    public function users()
    {
        return $this->hasMany(User::class, 'org_id');
    }
}

class User extends Model
{
    use SoftDeletes;

    protected $fillable = ['name', 'email', 'org_id', 'is_admin'];
    protected $casts = [
        'is_admin' => 'boolean',
        'email_verified_at' => 'datetime',
    ];

    public function organization()
    {
        return $this->belongsTo(Organization::class, 'org_id');
    }
}
"""
    ext = extract_orm_text(eloquent_php, "app/Models/Models.php")
    assert {"public.orgs", "public.users"} <= set(ext.tables)

    orgs = ext.tables["public.orgs"]
    assert orgs.source == "orm"
    assert orgs.model_name == "Organization"
    assert orgs.get_column("id") is not None and orgs.get_column("id").is_pk
    assert orgs.get_column("name") is not None

    users = ext.tables["public.users"]
    assert users.source == "orm"
    assert users.model_name == "User"
    assert users.get_column("deleted_at") is not None
    is_admin = users.get_column("is_admin")
    assert is_admin is not None and is_admin.data_type == "boolean"
    org_id = users.get_column("org_id")
    assert org_id is not None and org_id.is_fk
    assert any(
        f.source_table == "public.users"
        and f.source_column == "org_id"
        and f.target_table == "public.orgs"
        and f.target_column == "id"
        and f.source == "orm"
        for f in ext.foreign_keys
    )

    migration_php = """\
<?php

use Illuminate\\Database\\Migrations\\Migration;
use Illuminate\\Database\\Schema\\Blueprint;
use Illuminate\\Support\\Facades\\Schema;

return new class extends Migration {
    public function up(): void
    {
        Schema::create('orgs', function (Blueprint $table) {
            $table->id();
            $table->string('name', 120);
        });

        Schema::create('users', function (Blueprint $table) {
            $table->id();
            $table->string('email')->unique();
            $table->foreignId('org_id')
                ->constrained('orgs')
                ->onDelete('cascade');
            $table->boolean('is_active')->default(true);
            $table->text('bio')->nullable();
            $table->timestamps();
            $table->index(['org_id', 'is_active'], 'idx_users_org_active');
        });
    }
};
"""
    mig_ext = extract_orm_text(migration_php, "database/migrations/2026_01_01_000000_create_users_table.php")
    assert {"public.orgs", "public.users"} <= set(mig_ext.tables)
    m_users = mig_ext.tables["public.users"]
    assert m_users.source in ("sql", "orm")
    email_col = m_users.get_column("email")
    assert email_col is not None and email_col.is_unique and not email_col.is_nullable
    bio_col = m_users.get_column("bio")
    assert bio_col is not None and bio_col.is_nullable
    m_org_id = m_users.get_column("org_id")
    assert m_org_id is not None and m_org_id.is_fk and not m_org_id.is_nullable
    assert m_users.get_column("created_at") is not None
    assert any(i.name == "idx_users_org_active" and i.columns == ["org_id", "is_active"] for i in m_users.indexes)
    assert len(mig_ext.foreign_keys) == 1
    mfk = mig_ext.foreign_keys[0]
    assert (mfk.source_table, mfk.source_column, mfk.target_table, mfk.target_column, mfk.on_delete) == (
        "public.users",
        "org_id",
        "public.orgs",
        "id",
        "CASCADE",
    )

    # Cross-file Eloquent FK resolution & write op classification
    (tmp_path / "Org.php").write_text(
        "<?php\nclass Org extends Model { protected $table = 'orgs'; protected $fillable = ['name']; }\n",
        encoding="utf-8",
    )
    (tmp_path / "Member.php").write_text(
        "<?php\nclass Member extends Model {\n  protected $fillable = ['org_id'];\n  public function org() { return $this->belongsTo(Org::class); }\n}\n",
        encoding="utf-8",
    )
    cf_ext = extract_orm_files(tmp_path, ["Org.php", "Member.php"])
    assert any(
        f.source_table == "public.members" and f.source_column == "org_id" and f.target_table == "public.orgs"
        for f in cf_ext.foreign_keys
    )
    assert classify_write_ops_for_table("User::create($validated);", "users") == ("C",)
    assert classify_write_ops_for_table("User::where('id', $id)->update(['name' => 'A']);", "users") == ("U",)
    assert classify_write_ops_for_table("User::destroy($id);", "users") == ("D",)
    assert classify_write_ops_for_table("DB::table('users')->insert(['email' => 'a@b.c']);", "users") == ("C",)


def _assert_all_rb_invariants(conn) -> None:
    assert conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
    bad_nodes = conn.execute(
        "SELECT id_nut FROM nut"
        " WHERE loai_nut IN ('class', 'mixin', 'enum', 'extension', 'function', 'method', 'test', 'widget', 'screen', 'route')"
        "   AND (dong_bat_dau IS NULL OR dong_ket_thuc IS NULL OR dong_bat_dau < 1 OR dong_ket_thuc < dong_bat_dau)"
    ).fetchall()
    assert bad_nodes == []
    bad_tep = conn.execute(
        "SELECT id_nut FROM nut WHERE (ma_tep IS NULL) != (loai_nut IN ('repository', 'directory'))"
    ).fetchall()
    assert bad_tep == []
    bad_edges = conn.execute(
        "SELECT c.ma_canh FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " WHERE c.loai_canh IN ('CALLS', 'IMPORTS', 'INHERITS', 'IMPLEMENTS', 'REFERENCES', 'USES_TYPE', 'COMPOSES', 'NAVIGATES_TO', 'HTTP_CALLS', 'HANDLES')"
        "   AND (c.dong_bang_chung IS NULL OR c.dong_bang_chung < 1"
        "        OR (ns.dong_bat_dau IS NOT NULL AND (c.dong_bang_chung < ns.dong_bat_dau OR c.dong_bang_chung > ns.dong_ket_thuc)))"
    ).fetchall()
    assert bad_edges == []
    bad_sources = conn.execute(
        "SELECT ten_day_du, nguon FROM db_bang WHERE nguon NOT IN ('sql', 'prisma', 'orm', 'sqlite', 'postgres')"
    ).fetchall()
    assert bad_sources == []


def test_laravel_full_pipeline_routes_db_usage_and_blade_views(tmp_path: Path) -> None:
    root = tmp_path / "laravel_shop"
    (root / "app" / "Models").mkdir(parents=True)
    (root / "app" / "Http" / "Controllers").mkdir(parents=True)
    (root / "database" / "migrations").mkdir(parents=True)
    (root / "routes").mkdir(parents=True)
    (root / "resources" / "views" / "layouts").mkdir(parents=True)
    (root / "resources" / "views" / "partials").mkdir(parents=True)
    (root / "resources" / "views" / "users").mkdir(parents=True)

    (root / "composer.json").write_text('{"require":{"laravel/framework":"^11.0"}}', encoding="utf-8")

    (root / "database" / "migrations" / "2026_01_01_000001_create_orgs_and_users.php").write_text(
        """\
<?php
use Illuminate\\Database\\Migrations\\Migration;
use Illuminate\\Database\\Schema\\Blueprint;
use Illuminate\\Support\\Facades\\Schema;

return new class extends Migration {
    public function up(): void
    {
        Schema::create('orgs', function (Blueprint $table) {
            $table->id();
            $table->string('name');
        });

        Schema::create('users', function (Blueprint $table) {
            $table->id();
            $table->string('email')->unique();
            $table->foreignId('org_id')->constrained('orgs')->onDelete('cascade');
            $table->timestamps();
        });
    }
};
""",
        encoding="utf-8",
    )

    (root / "app" / "Models" / "Org.php").write_text(
        """\
<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;

class Org extends Model
{
    protected $fillable = ['name'];
}
""",
        encoding="utf-8",
    )

    (root / "app" / "Models" / "User.php").write_text(
        """\
<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;

class User extends Model
{
    protected $fillable = ['email', 'org_id'];

    public function org()
    {
        return $this->belongsTo(Org::class, 'org_id');
    }
}
""",
        encoding="utf-8",
    )

    (root / "app" / "Http" / "Controllers" / "UserController.php").write_text(
        """\
<?php
namespace App\\Http\\Controllers;
use App\\Models\\User;
use Illuminate\\Support\\Facades\\DB;
use Illuminate\\Support\\Facades\\View;

class UserController extends Controller
{
    public function index()
    {
        $users = User::where('org_id', 1)->get();
        return view('users.index', ['users' => $users]);
    }

    public function show($id)
    {
        $user = User::find($id);
        return View::make('users.show', ['user' => $user]);
    }

    public function store()
    {
        $created = User::create(['email' => 'a@b.c', 'org_id' => 1]);
        return $created;
    }

    public function audit()
    {
        return DB::table('orgs')->get();
    }
}
""",
        encoding="utf-8",
    )

    (root / "routes" / "web.php").write_text(
        """\
<?php
use App\\Http\\Controllers\\UserController;
use Illuminate\\Support\\Facades\\Route;

Route::get('/users', [UserController::class, 'index']);
Route::get('/users/create', [UserController::class, 'create']);
Route::get('/users/{id}', [UserController::class, 'show']);
""",
        encoding="utf-8",
    )

    (root / "routes" / "api.php").write_text(
        """\
<?php
use App\\Http\\Controllers\\UserController;
use Illuminate\\Support\\Facades\\Route;

// Laravel tự nạp routes/api.php dưới prefix `api`.
Route::get('/users', [UserController::class, 'index']);
Route::post('/users', [UserController::class, 'store']);
Route::get('/orgs', [UserController::class, 'audit']);
""",
        encoding="utf-8",
    )

    (root / "resources" / "views" / "layouts" / "app.blade.php").write_text(
        "<html><body>@yield('content')</body></html>\n",
        encoding="utf-8",
    )
    (root / "resources" / "views" / "partials" / "nav.blade.php").write_text(
        "<nav><a href=\"/users\">Users</a></nav>\n",
        encoding="utf-8",
    )
    (root / "resources" / "views" / "users" / "index.blade.php").write_text(
        """\
@extends('layouts.app')
@include('partials.nav')
@section('content')
    <a href="/users/1">Detail</a>
@endsection
""",
        encoding="utf-8",
    )
    (root / "resources" / "views" / "users" / "show.blade.php").write_text(
        """\
@extends('layouts.app')
@section('content')
    <h1>User</h1>
@endsection
""",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "laravel.db")
    store = GraphStore(conn)
    try:
        store.init_project("laravel_shop", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat"
        _assert_all_rb_invariants(conn)

        ov = build_overview(store, root, project_id="laravel_shop")
        assert ov["metrics"]["routes"] >= 5
        assert ov["metrics"]["tables"] == 2
        assert ov["metrics"]["screens"] >= 2

        routes_data = list_routes(store, root)
        route_paths = {(r["method"], r["path"]) for r in routes_data["routes"]}
        assert {
            ("GET", "/users"),
            ("GET", "/users/{}"),
            ("GET", "/api/users"),
            ("POST", "/api/users"),
            ("GET", "/api/orgs"),
        } <= route_paths

        api_users_get = next(r for r in routes_data["routes"] if r["method"] == "GET" and r["path"] == "/api/users")
        assert api_users_get["controller_or_module"] == "UserController"
        assert any(t["full_name"] == "public.users" for t in api_users_get["tables_touched"])
        seq = route_sequence(store, root, api_users_get["id"], full=True)
        assert seq is not None
        assert "db:public.users" in seq["detail"]["flow"]["tables"]

        db_schema = get_db_schema(store, root)
        assert db_schema["status"] == "ready"
        assert db_schema["analyzer"]["current"] == DB_ANALYZER_REVISION
        assert DB_ANALYZER_REVISION >= 4
        assert {t["full_name"] for t in db_schema["tables"]} == {"public.orgs", "public.users"}
        assert all(t["source"] in ("sql", "orm") for t in db_schema["tables"])
        assert len(db_schema["relations"]) == 1
        assert db_schema["relations"][0]["on_delete"] == "CASCADE"

        users_usage = get_table_usage(store, root, "public.users")
        assert users_usage is not None
        assert users_usage["orm_models"]
        assert users_usage["readers"] and users_usage["writers"]

        orgs_usage = get_table_usage(store, root, "public.orgs")
        assert orgs_usage is not None
        assert orgs_usage["readers"]

        screens_data = list_screens(store, root)
        screen_names = {s["name"] for s in screens_data["screens"]}
        assert {"users/index", "users/show"} <= screen_names

        tree_data = component_tree(store, root)
        comp_names = {c["name"] for c in tree_data["flat_items"]}
        assert {"users/index", "layouts/app", "partials/nav"} <= comp_names

        nav_edges = conn.execute(
            "SELECT ns.nhan, nt.ten_day_du, c.loai_con FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " JOIN nut nt ON nt.ma_nut = c.ma_nut_dich"
            " WHERE c.loai_canh = 'NAVIGATES_TO'"
        ).fetchall()
        assert any(str(r[0]).removesuffix("()") == "index" and str(r[1]) == "users.index" for r in nav_edges)
        assert any(str(r[0]).removesuffix("()") == "show" and str(r[1]) == "users.show" for r in nav_edges)

        comp_edges = conn.execute(
            "SELECT ns.ten_day_du, nt.ten_day_du, c.loai_con FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " JOIN nut nt ON nt.ma_nut = c.ma_nut_dich"
            " WHERE c.loai_canh = 'COMPOSES'"
        ).fetchall()
        assert ("users.index", "layouts.app", "framework.blade.extends") in {(str(r[0]), str(r[1]), str(r[2])) for r in comp_edges}
        assert ("users.index", "partials.nav", "framework.blade.include") in {(str(r[0]), str(r[1]), str(r[2])) for r in comp_edges}
    finally:
        conn.close()


def test_php_resolver_unicode_symlink_safety_and_idempotency(tmp_path: Path) -> None:
    proj = tmp_path / "Dự án Laravel"
    ctrl_dir = proj / "app" / "Http" / "Controllers"
    view_dir = proj / "resources" / "views" / "don_hang"
    route_dir = proj / "routes"
    ctrl_dir.mkdir(parents=True)
    view_dir.mkdir(parents=True)
    route_dir.mkdir(parents=True)

    outside_php = tmp_path / "SecretModel.php"
    outside_php.write_text("<?php\nclass Secret extends Model { protected $fillable = ['secret']; }\n", encoding="utf-8")
    outside_blade = tmp_path / "secret.blade.php"
    outside_blade.write_text("<h1>Secret</h1>\n", encoding="utf-8")

    (ctrl_dir / "DonHangController.php").write_text(
        """\
<?php
class DonHang extends Model { protected $fillable = ['ma_don']; }

class DonHangController extends Controller
{
    public function index()
    {
        return view('don_hang.danh_sach');
    }
}
""",
        encoding="utf-8",
    )
    (route_dir / "web.php").write_text(
        "<?php\nRoute::get('/don-hang', [DonHangController::class, 'index']);\n",
        encoding="utf-8",
    )
    (view_dir / "danh_sach.blade.php").write_text("<h1>Đơn hàng</h1>\n", encoding="utf-8")

    with contextlib.suppress(OSError):
        (ctrl_dir / "SymModel.php").symlink_to(outside_php)
    with contextlib.suppress(OSError):
        (view_dir / "sym_secret.blade.php").symlink_to(outside_blade)

    conn1 = open_graph_db(tmp_path / "p1.db")
    store1 = GraphStore(conn1)
    conn2 = open_graph_db(tmp_path / "p2.db")
    store2 = GraphStore(conn2)
    try:
        store1.init_project("unicode_php", has_git=False)
        res1 = Indexer(store1, proj, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res1.state == "hoan_tat"
        _assert_all_rb_invariants(conn1)

        db_schema = get_db_schema(store1, proj)
        table_names = {t["full_name"] for t in db_schema["tables"]}
        assert "public.don_hangs" in table_names
        assert "public.secrets" not in table_names

        screen_names = {s["name"] for s in list_screens(store1, proj)["screens"]}
        assert "don_hang/danh_sach" in screen_names
        assert "don_hang/sym_secret" not in screen_names

        store2.init_project("unicode_php", has_git=False)
        Indexer(store2, proj, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert compute_snapshot_hash(conn1) == compute_snapshot_hash(conn2)
    finally:
        conn1.close()
        conn2.close()




def test_laravel_api_file_prefix_and_legacy_string_resources_with_options() -> None:
    """`routes/api.php` có prefix ngầm `/api`; `Route::resource('x', 'XController', ['except' => [...]])` kiểu Laravel ≤ 7."""
    api_php = """\
<?php
Route::group(['namespace' => 'Api'], function () {
    Route::post('users/login', 'AuthController@login');
    Route::resource('articles', 'ArticleController', [
        'except' => [
            'create', 'edit'
        ]
    ]);
    Route::resource('articles/{article}/comments', 'Api\\CommentController', [
        'only' => ['index', 'store', 'destroy']
    ]);
});
"""
    got = {(r.method, r.canon_path, r.handler_owner, r.handler_name) for r in extract_server_http_routes("routes/api.php", api_php, "php")}
    assert got == {
        ("POST", "/api/users/login", "AuthController", "login"),
        ("GET", "/api/articles", "ArticleController", "index"),
        ("POST", "/api/articles", "ArticleController", "store"),
        ("GET", "/api/articles/{}", "ArticleController", "show"),
        ("PUT", "/api/articles/{}", "ArticleController", "update"),
        ("PATCH", "/api/articles/{}", "ArticleController", "update"),
        ("DELETE", "/api/articles/{}", "ArticleController", "destroy"),
        ("GET", "/api/articles/{}/comments", "CommentController", "index"),
        ("POST", "/api/articles/{}/comments", "CommentController", "store"),
        ("DELETE", "/api/articles/{}/comments/{}", "CommentController", "destroy"),
    }
    web = extract_server_http_routes("routes/web.php", "<?php\nRoute::get('/about', 'PageController@about');\n", "php")
    assert [r.canon_path for r in web] == ["/about"]
