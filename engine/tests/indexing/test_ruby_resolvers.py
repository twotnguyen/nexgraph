"""Kiểm thử bộ phân giải Ruby / Rails (M5e): Rails routes, ActiveRecord + schema.rb, ERB views & DB↔Code."""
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


def test_rails_routes_resources_namespaces_scopes_and_controllers() -> None:
    routes_rb = """\
Rails.application.routes.draw do
  # get '/commented', to: 'users#ignored'
=begin
  post '/block_commented', to: 'users#ignored'
=end

  get '/health', to: proc { [200, {}, ['OK']] }
  get '/users', to: 'users#index'
  post '/users', to: 'users#create'
  get '/users/:id' => 'users#show'
  put '/users/:id', to: 'users#update'
  patch '/users/:id/role', to: 'users#update_role'
  delete '/users/:id', to: 'users#destroy'

  resource :profile, only: %i[show edit update]

  resources :orders, only: [:index, :show, :create] do
    member do
      post :cancel
    end
    collection do
      get :search
    end
    resources :items, except: [:edit, :new]
  end

  namespace :api do
    scope '/v1' do
      resources :products, only: [:index, :show]
      get '/status', to: 'health#status'
    end
  end
end
"""
    routes = extract_server_http_routes("config/routes.rb", routes_rb, "ruby")
    extracted = {(h.method, h.route_key, h.handler_owner, h.handler_name, h.framework) for h in routes}
    assert {
        ("GET", "__route__GET__/health", None, None, "rails"),
        ("GET", "__route__GET__/users", "UsersController", "index", "rails"),
        ("POST", "__route__POST__/users", "UsersController", "create", "rails"),
        ("GET", "__route__GET__/users/{}", "UsersController", "show", "rails"),
        ("PUT", "__route__PUT__/users/{}", "UsersController", "update", "rails"),
        ("PATCH", "__route__PATCH__/users/{}/role", "UsersController", "update_role", "rails"),
        ("DELETE", "__route__DELETE__/users/{}", "UsersController", "destroy", "rails"),
        ("GET", "__route__GET__/profile", "ProfilesController", "show", "rails"),
        ("GET", "__route__GET__/profile/edit", "ProfilesController", "edit", "rails"),
        ("PATCH", "__route__PATCH__/profile", "ProfilesController", "update", "rails"),
        ("PUT", "__route__PUT__/profile", "ProfilesController", "update", "rails"),
        ("GET", "__route__GET__/orders", "OrdersController", "index", "rails"),
        ("GET", "__route__GET__/orders/{}", "OrdersController", "show", "rails"),
        ("POST", "__route__POST__/orders", "OrdersController", "create", "rails"),
        ("POST", "__route__POST__/orders/{}/cancel", "OrdersController", "cancel", "rails"),
        ("GET", "__route__GET__/orders/search", "OrdersController", "search", "rails"),
        ("GET", "__route__GET__/orders/{}/items", "ItemsController", "index", "rails"),
        ("POST", "__route__POST__/orders/{}/items", "ItemsController", "create", "rails"),
        ("GET", "__route__GET__/orders/{}/items/{}", "ItemsController", "show", "rails"),
        ("PATCH", "__route__PATCH__/orders/{}/items/{}", "ItemsController", "update", "rails"),
        ("PUT", "__route__PUT__/orders/{}/items/{}", "ItemsController", "update", "rails"),
        ("DELETE", "__route__DELETE__/orders/{}/items/{}", "ItemsController", "destroy", "rails"),
        ("GET", "__route__GET__/api/v1/products", "Api::ProductsController", "index", "rails"),
        ("GET", "__route__GET__/api/v1/products/{}", "Api::ProductsController", "show", "rails"),
        ("GET", "__route__GET__/api/v1/status", "Api::HealthController", "status", "rails"),
    } <= extracted
    assert not any("commented" in h.canon_path for h in routes)
    assert not any(h.handler_name in ("new", "edit") and h.handler_owner == "ItemsController" for h in routes)
    assert not any(h.handler_name == "index" and h.handler_owner == "ProfilesController" for h in routes)


def test_activerecord_and_schema_rb_extraction_and_revision(tmp_path: Path) -> None:
    assert DB_ANALYZER_REVISION >= 6

    schema_rb = """\
ActiveRecord::Schema[7.1].define(version: 2026_12_01_000001) do
  create_table "users", force: :cascade do |t|
    t.string "email", null: false
    t.string "role", default: "customer", null: false
    t.timestamps
    t.index ["email"], name: "index_users_on_email", unique: true
  end

  create_table "custom_orders", force: :cascade do |t|
    t.string "status", null: false, default: "pending"
    t.decimal "total", precision: 10, scale: 2, null: false
    t.references :user, null: false, foreign_key: true
    t.timestamps
  end

  add_foreign_key "custom_orders", "users", on_delete: :cascade
end
"""
    schema_ext = extract_orm_text(schema_rb, "db/schema.rb")
    assert {"public.users", "public.custom_orders"} <= set(schema_ext.tables)
    users_tbl = schema_ext.tables["public.users"]
    assert users_tbl.source in ("sql", "orm")
    email_col = users_tbl.get_column("email")
    assert email_col is not None and not email_col.is_nullable
    assert any(i.name == "index_users_on_email" and i.is_unique for i in users_tbl.indexes)

    orders_tbl = schema_ext.tables["public.custom_orders"]
    assert orders_tbl.source in ("sql", "orm")
    status_col = orders_tbl.get_column("status")
    assert status_col is not None and not status_col.is_nullable and status_col.default_value == "pending"
    uid_col = orders_tbl.get_column("user_id")
    assert uid_col is not None and uid_col.is_fk and not uid_col.is_nullable
    assert any(
        f.source_table == "public.custom_orders"
        and f.source_column == "user_id"
        and f.target_table == "public.users"
        and f.target_column == "id"
        and f.on_delete == "CASCADE"
        for f in schema_ext.foreign_keys
    )

    models_rb = """\
class ApplicationRecord < ActiveRecord::Base
  self.abstract_class = true
end

class AccountUser < ApplicationRecord
  self.table_name = "users"
  has_many :orders, foreign_key: "buyer_id", dependent: :destroy
end

class Order < ApplicationRecord
  self.table_name = "custom_orders"
  belongs_to :account_user, class_name: "AccountUser", foreign_key: "buyer_id"
end
"""
    orm_ext = extract_orm_text(models_rb, "app/models/models.rb")
    assert "public.application_records" not in orm_ext.tables
    assert {"public.users", "public.custom_orders"} <= set(orm_ext.tables)
    assert orm_ext.tables["public.custom_orders"].source == "orm"
    assert orm_ext.tables["public.custom_orders"].model_name == "Order"
    assert any(
        f.source_table == "public.custom_orders"
        and f.source_column == "buyer_id"
        and f.target_table == "public.users"
        and f.source == "orm"
        for f in orm_ext.foreign_keys
    )

    # Cross-file ActiveRecord resolution
    (tmp_path / "customer.rb").write_text(
        'class Customer < ApplicationRecord\n  self.table_name = "vip_customers"\nend\n',
        encoding="utf-8",
    )
    (tmp_path / "invoice.rb").write_text(
        "class Invoice < ApplicationRecord\n  belongs_to :customer\nend\n",
        encoding="utf-8",
    )
    cf_ext = extract_orm_files(tmp_path, ["customer.rb", "invoice.rb"])
    assert any(
        f.source_table == "public.invoices"
        and f.source_column == "customer_id"
        and f.target_table == "public.vip_customers"
        and f.target_column == "id"
        for f in cf_ext.foreign_keys
    )

    assert classify_write_ops_for_table("Order.create!(status: 'new')", "orders") == ("C",)
    assert classify_write_ops_for_table("@order.update(status: 'paid')", "orders") == ("U",)
    assert classify_write_ops_for_table("@order.save!", "orders") == ("C",)
    assert classify_write_ops_for_table("@order.destroy", "orders") == ("D",)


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


def test_rails_full_pipeline_routes_db_usage_and_erb_views(tmp_path: Path) -> None:
    root = tmp_path / "rails_shop"
    (root / "app" / "models").mkdir(parents=True)
    (root / "app" / "controllers").mkdir(parents=True)
    (root / "app" / "views" / "layouts").mkdir(parents=True)
    (root / "app" / "views" / "shared").mkdir(parents=True)
    (root / "app" / "views" / "orders").mkdir(parents=True)
    (root / "config").mkdir(parents=True)
    (root / "db").mkdir(parents=True)

    (root / "Gemfile").write_text("source 'https://rubygems.org'\ngem 'rails', '~> 7.1'\n", encoding="utf-8")

    (root / "db" / "schema.rb").write_text(
        """\
ActiveRecord::Schema[7.1].define(version: 2026_12_01_000001) do
  create_table "users", force: :cascade do |t|
    t.string "email", null: false
    t.timestamps
  end

  create_table "orders", force: :cascade do |t|
    t.string "status", null: false, default: "pending"
    t.references :user, null: false, foreign_key: true
    t.timestamps
  end

  add_foreign_key "orders", "users", on_delete: :cascade
end
""",
        encoding="utf-8",
    )

    (root / "app" / "models" / "user.rb").write_text(
        """\
class User < ApplicationRecord
  has_many :orders, dependent: :destroy
end
""",
        encoding="utf-8",
    )

    (root / "app" / "models" / "order.rb").write_text(
        """\
class Order < ApplicationRecord
  belongs_to :user
end
""",
        encoding="utf-8",
    )

    (root / "app" / "controllers" / "orders_controller.rb").write_text(
        """\
class OrdersController < ApplicationController
  def index
    @orders = Order.where(status: 'paid')
    render :index
  end

  def show
    @order = Order.find(params[:id])
  end

  def create
    @order = Order.create(status: 'pending', user_id: 1)
    redirect_to orders_path
  end

  def update
    @order = Order.find(params[:id])
    @order.update(status: 'shipped')
    @order.save!
  end

  def destroy
    @order = Order.find(params[:id])
    @order.destroy
    redirect_to '/orders'
  end
end
""",
        encoding="utf-8",
    )

    (root / "config" / "routes.rb").write_text(
        """\
Rails.application.routes.draw do
  resources :orders, only: [:index, :show, :create, :update, :destroy]
end
""",
        encoding="utf-8",
    )

    (root / "app" / "views" / "layouts" / "application.html.erb").write_text(
        "<html><body><%= render 'shared/navbar' %><%= yield %></body></html>\n",
        encoding="utf-8",
    )
    (root / "app" / "views" / "shared" / "_navbar.html.erb").write_text(
        "<nav><%= link_to 'Orders', orders_path %></nav>\n",
        encoding="utf-8",
    )
    (root / "app" / "views" / "orders" / "_form.html.erb").write_text(
        "<form><input name='status' /></form>\n",
        encoding="utf-8",
    )
    (root / "app" / "views" / "orders" / "index.html.erb").write_text(
        """\
<h1>Orders</h1>
<%= render 'form' %>
<%= link_to 'Detail', '/orders/1' %>
""",
        encoding="utf-8",
    )
    (root / "app" / "views" / "orders" / "show.html.erb").write_text(
        """\
<h1>Order Detail</h1>
<%= link_to 'Back', orders_path %>
""",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "rails.db")
    store = GraphStore(conn)
    try:
        store.init_project("rails_shop", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat"
        _assert_all_rb_invariants(conn)

        ov = build_overview(store, root, project_id="rails_shop")
        assert ov["metrics"]["routes"] >= 5
        assert ov["metrics"]["tables"] == 2
        assert ov["metrics"]["screens"] >= 2

        routes_data = list_routes(store, root)
        route_paths = {(r["method"], r["path"]) for r in routes_data["routes"]}
        assert {
            ("GET", "/orders"),
            ("GET", "/orders/{}"),
            ("POST", "/orders"),
            ("PATCH", "/orders/{}"),
            ("DELETE", "/orders/{}"),
        } <= route_paths

        orders_get = next(r for r in routes_data["routes"] if r["method"] == "GET" and r["path"] == "/orders")
        assert orders_get["controller_or_module"] == "OrdersController"
        assert any(t["full_name"] == "public.orders" for t in orders_get["tables_touched"])
        seq = route_sequence(store, root, orders_get["id"], full=True)
        assert seq is not None
        assert "db:public.orders" in seq["detail"]["flow"]["tables"]

        db_schema = get_db_schema(store, root)
        assert db_schema["status"] == "ready"
        assert db_schema["analyzer"]["current"] == DB_ANALYZER_REVISION
        assert DB_ANALYZER_REVISION >= 6
        assert {t["full_name"] for t in db_schema["tables"]} == {"public.users", "public.orders"}
        assert all(t["source"] in ("sql", "orm") for t in db_schema["tables"])
        assert len(db_schema["relations"]) == 1
        assert db_schema["relations"][0]["on_delete"] == "CASCADE"

        orders_usage = get_table_usage(store, root, "public.orders")
        assert orders_usage is not None
        assert orders_usage["orm_models"]
        assert orders_usage["readers"] and orders_usage["writers"]

        screens_data = list_screens(store, root)
        screen_names = {s["name"] for s in screens_data["screens"]}
        assert {"orders/index", "orders/show"} <= screen_names

        tree_data = component_tree(store, root)
        comp_names = {c["name"] for c in tree_data["flat_items"]}
        assert {"orders/index", "orders/_form", "layouts/application", "shared/_navbar"} <= comp_names

        nav_edges = conn.execute(
            "SELECT ns.nhan, nt.ten_day_du, c.loai_con FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " JOIN nut nt ON nt.ma_nut = c.ma_nut_dich"
            " WHERE c.loai_canh = 'NAVIGATES_TO'"
        ).fetchall()
        nav_triples = {(str(r[0]).removesuffix("()"), str(r[1]), str(r[2])) for r in nav_edges}
        assert ("index", "orders/index", "framework.rails.render") in nav_triples
        assert ("show", "orders/show", "framework.rails.render") in nav_triples
        assert any(src == "destroy" and dst == "orders/index" and sub == "framework.rails.redirect" for src, dst, sub in nav_triples)
        assert any(src == "orders/index" and dst == "orders/show" and sub == "framework.erb.link" for src, dst, sub in nav_triples)

        comp_edges = conn.execute(
            "SELECT ns.ten_day_du, nt.ten_day_du, c.loai_con FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " JOIN nut nt ON nt.ma_nut = c.ma_nut_dich"
            " WHERE c.loai_canh = 'COMPOSES'"
        ).fetchall()
        comp_triples = {(str(r[0]), str(r[1]), str(r[2])) for r in comp_edges}
        assert ("orders/index", "orders/_form", "framework.erb.render") in comp_triples
        assert ("layouts/application", "shared/_navbar", "framework.erb.render") in comp_triples
    finally:
        conn.close()


def test_ruby_resolver_unicode_symlink_safety_and_idempotency(tmp_path: Path) -> None:
    proj = tmp_path / "Dự án Rails Tiếng Việt"
    ctrl_dir = proj / "app" / "controllers"
    model_dir = proj / "app" / "models"
    view_dir = proj / "app" / "views" / "don_hangs"
    config_dir = proj / "config"
    ctrl_dir.mkdir(parents=True)
    model_dir.mkdir(parents=True)
    view_dir.mkdir(parents=True)
    config_dir.mkdir(parents=True)

    outside_rb = tmp_path / "secret_model.rb"
    outside_rb.write_text("class Secret < ApplicationRecord\nend\n", encoding="utf-8")
    outside_erb = tmp_path / "secret.html.erb"
    outside_erb.write_text("<h1>Secret</h1>\n", encoding="utf-8")

    (model_dir / "don_hang.rb").write_text(
        "class DonHang < ApplicationRecord\n  attribute :ma_don, :string\nend\n",
        encoding="utf-8",
    )
    (ctrl_dir / "don_hangs_controller.rb").write_text(
        """\
class DonHangsController < ApplicationController
  def index
    @items = DonHang.all
    render 'don_hangs/danh_sach'
  end
end
""",
        encoding="utf-8",
    )
    (config_dir / "routes.rb").write_text(
        "Rails.application.routes.draw do\n  get '/don-hang', to: 'don_hangs#index'\nend\n",
        encoding="utf-8",
    )
    (view_dir / "danh_sach.html.erb").write_text("<h1>Đơn hàng</h1>\n", encoding="utf-8")

    with contextlib.suppress(OSError):
        (model_dir / "sym_secret.rb").symlink_to(outside_rb)
    with contextlib.suppress(OSError):
        (view_dir / "sym_secret.html.erb").symlink_to(outside_erb)

    conn1 = open_graph_db(tmp_path / "r1.db")
    store1 = GraphStore(conn1)
    conn2 = open_graph_db(tmp_path / "r2.db")
    store2 = GraphStore(conn2)
    try:
        store1.init_project("unicode_rails", has_git=False)
        res1 = Indexer(store1, proj, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res1.state == "hoan_tat"
        _assert_all_rb_invariants(conn1)

        db_schema = get_db_schema(store1, proj)
        table_names = {t["full_name"] for t in db_schema["tables"]}
        assert "public.don_hangs" in table_names
        assert "public.secrets" not in table_names

        screen_names = {s["name"] for s in list_screens(store1, proj)["screens"]}
        assert "don_hangs/danh_sach" in screen_names
        assert "don_hangs/sym_secret" not in screen_names

        store2.init_project("unicode_rails", has_git=False)
        Indexer(store2, proj, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert compute_snapshot_hash(conn1) == compute_snapshot_hash(conn2)
    finally:
        conn1.close()
        conn2.close()


def test_rails_gem_generated_routes_and_heredoc_routes_ignored() -> None:
    """devise_for / mount_devise_token_auth_for / mount / ActiveAdmin sinh route chuẩn; route trong heredoc bị bỏ."""
    from nexgraph_engine.indexing.routes import extract_server_http_routes

    routes_rb = """\
Rails.application.routes.draw do
  scope format: :json do
    mount_devise_token_auth_for 'User', at: '/api/v1/users', controllers: {
      sessions: 'api/v1/sessions'
    }
  end
  devise_for :admin_users, ActiveAdmin::Devise.config
  ActiveAdmin.routes(self)
  mount Rswag::Ui::Engine => '/api-docs'
end
"""
    got = {(r.method, r.canon_path, r.handler_owner) for r in extract_server_http_routes("config/routes.rb", routes_rb, "ruby")}
    assert ("POST", "/api/v1/users/sign_in", "Api::V1::SessionsController") in got
    assert ("GET", "/api/v1/users/validate_token", "DeviseTokenAuth::TokenValidationsController") in got
    assert ("POST", "/api/v1/users", "DeviseTokenAuth::RegistrationsController") in got
    assert ("POST", "/admin/sign_in", "ActiveAdmin::Devise::SessionsController") in got
    assert ("ANY", "/admin", "ActiveAdmin") in got
    assert ("ANY", "/api-docs", "Rswag::Ui::Engine") in got
    assert not any(p.startswith("/admin_users") for _, p, _ in got)

    generator = """\
insert_into_file 'config/routes.rb', before: /^end$/ do <<-EOF
    mount Lookbook::Engine, at: '/lookbook'
    get '/fake', to: 'x#y'
  EOF
end
"""
    assert extract_server_http_routes("bin/setup.rb", generator, "ruby") == []
