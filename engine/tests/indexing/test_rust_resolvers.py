"""Kiểm thử bộ phân giải Rust (M5f): Axum, Actix-web, reqwest, Diesel, SQLx & DB↔Code."""
from __future__ import annotations

import contextlib
import threading
from pathlib import Path

from nexgraph_engine.analysis.db.service import get_db_schema, get_table_usage
from nexgraph_engine.analysis.overview.profile import build_overview
from nexgraph_engine.analysis.routes.catalog import list_routes, route_sequence
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.hash import compute_snapshot_hash
from nexgraph_engine.indexing.db.code_links import classify_write_ops_for_table
from nexgraph_engine.indexing.db.orm_extractors import extract_orm_files, extract_orm_text
from nexgraph_engine.indexing.db.revision import DB_ANALYZER_REVISION
from nexgraph_engine.indexing.routes import extract_client_http_calls, extract_server_http_routes
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore


def test_axum_actix_server_routes_and_reqwest_client_calls() -> None:
    axum_rs = """\
use axum::{Router, routing::{get, post, delete}};

// Router::new().route("/commented", get(ignored_handler))
/*
   Router::new().route("/block_commented", post(ignored_handler))
*/

async fn health() -> &'static str { "ok" }
async fn list_users() {}
async fn create_user() {}
async fn get_user() {}
async fn update_user() {}
async fn delete_user() {}
async fn list_orders() {}

fn user_routes() -> Router {
    Router::new()
        .route("/users", get(list_users).post(create_user))
        .route("/users/:id", get(get_user).put(update_user).delete(delete_user))
}

pub fn app_router() -> Router {
    let v1_orders = Router::new().route("/orders", get(list_orders));
    Router::new()
        .route("/health", get(health))
        .nest("/api", user_routes())
        .nest("/api/v1", v1_orders)
        .nest(
            "/admin",
            Router::new().route("/metrics", get(crate::metrics::show_metrics)),
        )
}
"""
    axum_routes = extract_server_http_routes("src/routes/axum_router.rs", axum_rs, "rust")
    extracted_axum = {(h.method, h.route_key, h.handler_name, h.framework) for h in axum_routes}
    assert {
        ("GET", "__route__GET__/health", "health", "axum"),
        ("GET", "__route__GET__/api/users", "list_users", "axum"),
        ("POST", "__route__POST__/api/users", "create_user", "axum"),
        ("GET", "__route__GET__/api/users/{}", "get_user", "axum"),
        ("PUT", "__route__PUT__/api/users/{}", "update_user", "axum"),
        ("DELETE", "__route__DELETE__/api/users/{}", "delete_user", "axum"),
        ("GET", "__route__GET__/api/v1/orders", "list_orders", "axum"),
        ("GET", "__route__GET__/admin/metrics", "show_metrics", "axum"),
    } <= extracted_axum
    assert not any("commented" in h.canon_path for h in axum_routes)

    actix_rs = """\
use actix_web::{App, HttpResponse, delete, get, patch, post, put, web};

// #[get("/commented")]
// async fn ignored_attr() -> HttpResponse { HttpResponse::Ok().finish() }

#[get("/users/{id}")]
pub async fn get_user_actix() -> HttpResponse {
    HttpResponse::Ok().finish()
}

#[post("/users")]
async fn create_user_actix() -> HttpResponse {
    HttpResponse::Created().finish()
}

#[put("/users/{id}")]
async fn update_user_actix() -> HttpResponse {
    HttpResponse::Ok().finish()
}

#[patch("/users/{id}/role")]
async fn patch_user_role() -> HttpResponse {
    HttpResponse::Ok().finish()
}

#[delete("/users/{id}")]
async fn delete_user_actix() -> HttpResponse {
    HttpResponse::NoContent().finish()
}

pub fn config(cfg: &mut web::ServiceConfig) {
    cfg.service(
        web::scope("/api")
            .route("/health", web::get().to(health_check))
            .service(
                web::resource("/orders/{id}")
                    .route(web::get().to(get_order))
                    .route(web::post().to(create_order)),
            ),
    );
}
"""
    actix_routes = extract_server_http_routes("src/routes/actix_routes.rs", actix_rs, "rust")
    extracted_actix = {(h.method, h.route_key, h.handler_name, h.framework) for h in actix_routes}
    assert {
        ("GET", "__route__GET__/users/{}", "get_user_actix", "actix"),
        ("POST", "__route__POST__/users", "create_user_actix", "actix"),
        ("PUT", "__route__PUT__/users/{}", "update_user_actix", "actix"),
        ("PATCH", "__route__PATCH__/users/{}/role", "patch_user_role", "actix"),
        ("DELETE", "__route__DELETE__/users/{}", "delete_user_actix", "actix"),
        ("GET", "__route__GET__/api/health", "health_check", "actix"),
        ("GET", "__route__GET__/api/orders/{}", "get_order", "actix"),
        ("POST", "__route__POST__/api/orders/{}", "create_order", "actix"),
    } <= extracted_actix
    assert not any("commented" in h.canon_path for h in actix_routes)

    client_rs = """\
use reqwest::{Client, Method};

const API_BASE: &str = "/api/v1";

pub async fn fetch_all(client: &Client, id: &str) -> Result<(), reqwest::Error> {
    // client.get("/api/v1/commented").send().await?;
    let _ = reqwest::get("/api/v1/health").await?;
    let _ = client.get(format!("{}/users/{}", API_BASE, id)).send().await?;
    let _ = client.post("/api/v1/users").send().await?;
    let _ = client.patch(format!("{}/users/{}/role", API_BASE, id)).send().await?;
    let _ = client.delete(format!("{}/users/{}", API_BASE, id)).send().await?;
    let _ = client.request(Method::PUT, "/api/v1/orders").send().await?;
    Ok(())
}
"""
    calls = extract_client_http_calls("src/client/api.rs", client_rs, "rust")
    assert {(c.method, c.route_key, c.library) for c in calls} == {
        ("GET", "__route__GET__/api/v1/health", "reqwest"),
        ("GET", "__route__GET__/api/v1/users/{}", "reqwest"),
        ("POST", "__route__POST__/api/v1/users", "reqwest"),
        ("PATCH", "__route__PATCH__/api/v1/users/{}/role", "reqwest"),
        ("DELETE", "__route__DELETE__/api/v1/users/{}", "reqwest"),
        ("PUT", "__route__PUT__/api/v1/orders", "reqwest"),
    }


def test_diesel_and_sqlx_orm_extraction_and_revision(tmp_path) -> None:
    assert DB_ANALYZER_REVISION >= 7

    diesel_rs = """\
diesel::table! {
    orgs (id) {
        id -> Int4,
        name -> Varchar,
    }
}

diesel::table! {
    users (id) {
        id -> Int4,
        email -> Varchar,
        org_id -> Int4,
        bio -> Nullable<Text>,
    }
}

diesel::joinable!(users -> orgs (org_id));

#[derive(Queryable, Selectable, Identifiable)]
#[diesel(table_name = users)]
#[diesel(belongs_to(Org, foreign_key = org_id))]
pub struct User {
    pub id: i32,
    pub email: String,
    pub org_id: i32,
    pub bio: Option<String>,
}

#[derive(Insertable)]
#[diesel(table_name = users)]
pub struct NewUser<'a> {
    pub email: &'a str,
    pub org_id: i32,
}
"""
    d_ext = extract_orm_text(diesel_rs, "src/schema.rs")
    assert {"public.orgs", "public.users"} <= set(d_ext.tables)
    users = d_ext.tables["public.users"]
    assert users.source == "orm"
    assert users.model_name == "User"
    id_col = users.get_column("id")
    assert id_col is not None and id_col.is_pk and id_col.data_type == "integer"
    email_col = users.get_column("email")
    assert email_col is not None and not email_col.is_nullable and email_col.data_type == "varchar"
    org_id_col = users.get_column("org_id")
    assert org_id_col is not None and org_id_col.is_fk
    bio_col = users.get_column("bio")
    assert bio_col is not None and bio_col.is_nullable and bio_col.data_type == "text"

    assert any(
        fk.source == "orm"
        and fk.source_table == "public.users"
        and fk.source_column == "org_id"
        and fk.target_table == "public.orgs"
        and fk.target_column == "id"
        for fk in d_ext.foreign_keys
    )

    sqlx_rs = """\
use sqlx::FromRow;

#[derive(Debug, FromRow)]
pub struct Invoice {
    pub id: uuid::Uuid,
    pub user_id: i64,
    pub total: f64,
    pub note: Option<String>,
}

#[derive(Debug, sqlx::FromRow)]
pub struct AccountSummary {
    pub id: i64,
    pub balance: i64,
}

pub async fn get_account(pool: &sqlx::PgPool, id: i64) -> Result<AccountSummary, sqlx::Error> {
    sqlx::query_as!(AccountSummary, "SELECT id, balance FROM accounts WHERE id = $1", id)
        .fetch_one(pool)
        .await
}
"""
    s_ext = extract_orm_text(sqlx_rs, "src/models/sqlx_models.rs")
    assert {"public.invoices", "public.accounts"} <= set(s_ext.tables)
    inv = s_ext.tables["public.invoices"]
    assert inv.source == "orm"
    assert inv.model_name == "Invoice"
    assert inv.get_column("id") is not None and inv.get_column("id").data_type == "uuid"
    assert inv.get_column("note") is not None and inv.get_column("note").is_nullable
    acc = s_ext.tables["public.accounts"]
    assert acc.source == "orm"
    assert acc.model_name == "AccountSummary"

    # Cross-file Diesel joinable! resolution
    (tmp_path / "orgs.rs").write_text(
        "diesel::table! {\n    organizations (id) {\n        id -> Int4,\n        slug -> Varchar,\n    }\n}\n",
        encoding="utf-8",
    )
    (tmp_path / "members.rs").write_text(
        "diesel::table! {\n    members (id) {\n        id -> Int4,\n        organization_id -> Int4,\n    }\n}\ndiesel::joinable!(members -> organizations (organization_id));\n",
        encoding="utf-8",
    )
    cf_ext = extract_orm_files(tmp_path, ["orgs.rs", "members.rs"])
    assert any(
        fk.source == "orm"
        and fk.source_table == "public.members"
        and fk.source_column == "organization_id"
        and fk.target_table == "public.organizations"
        and fk.target_column == "id"
        for fk in cf_ext.foreign_keys
    )

    assert classify_write_ops_for_table("diesel::insert_into(users::table).values(&new_user)", "users") == ("C",)
    assert classify_write_ops_for_table("diesel::update(users::table).set(email.eq(v))", "users") == ("U",)
    assert classify_write_ops_for_table("diesel::delete(users::table.filter(id.eq(1)))", "users") == ("D",)
    assert classify_write_ops_for_table('sqlx::query!("INSERT INTO users (email) VALUES ($1)", email)', "users") == ("C",)
    assert classify_write_ops_for_table('sqlx::query!("UPDATE users SET email = $1 WHERE id = $2", e, id)', "users") == ("U",)
    assert classify_write_ops_for_table('sqlx::query!("DELETE FROM users WHERE id = $1", id)', "users") == ("D",)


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


def test_rust_axum_diesel_sqlx_full_pipeline_routes_sequence_and_db_usage(tmp_path: Path) -> None:
    root = tmp_path / "rust_shop"
    (root / "src").mkdir(parents=True)

    (root / "Cargo.toml").write_text(
        '[package]\nname = "rust_shop"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\naxum = "0.7"\ndiesel = "2.2"\nsqlx = "0.8"\nreqwest = "0.12"\n',
        encoding="utf-8",
    )

    (root / "src" / "schema.rs").write_text(
        """\
diesel::table! {
    orgs (id) {
        id -> Int4,
        name -> Varchar,
    }
}

diesel::table! {
    users (id) {
        id -> Int4,
        email -> Varchar,
        org_id -> Int4,
    }
}

diesel::joinable!(users -> orgs (org_id));
""",
        encoding="utf-8",
    )

    (root / "src" / "models.rs").write_text(
        """\
use diesel::prelude::*;
use sqlx::FromRow;

#[derive(Queryable, Selectable)]
#[diesel(table_name = users)]
pub struct User {
    pub id: i32,
    pub email: String,
    pub org_id: i32,
}

#[derive(FromRow)]
pub struct Order {
    pub id: i64,
    pub user_id: i64,
    pub status: String,
}
""",
        encoding="utf-8",
    )

    (root / "src" / "handlers.rs").write_text(
        """\
use axum::{Router, routing::{get, post, put, delete}};
use diesel::prelude::*;
use crate::schema::users;
use crate::models::{User, Order};

pub async fn list_users(conn: &mut PgConnection) {
    let _ = users::table.load::<User>(conn);
}

pub async fn create_user(conn: &mut PgConnection, email_val: &str) {
    let _ = diesel::insert_into(users::table)
        .values(users::email.eq(email_val))
        .execute(conn);
}

pub async fn update_user(conn: &mut PgConnection, email_val: &str) {
    let _ = diesel::update(users::table)
        .set(users::email.eq(email_val))
        .execute(conn);
}

pub async fn delete_user(conn: &mut PgConnection) {
    let _ = diesel::delete(users::table).execute(conn);
}

pub async fn list_orders(pool: &sqlx::PgPool) {
    let _ = sqlx::query_as!(Order, "SELECT id, user_id, status FROM orders")
        .fetch_all(pool)
        .await;
}

pub async fn create_order(pool: &sqlx::PgPool, uid: i64) {
    let _ = sqlx::query!("INSERT INTO orders (user_id, status) VALUES ($1, 'new')", uid)
        .execute(pool)
        .await;
}

pub fn router() -> Router {
    Router::new()
        .nest(
            "/api",
            Router::new()
                .route("/users", get(list_users).post(create_user))
                .route("/users/:id", put(update_user).delete(delete_user))
                .route("/orders", get(list_orders).post(create_order)),
        )
}
""",
        encoding="utf-8",
    )

    (root / "src" / "client.rs").write_text(
        """\
use reqwest::Client;

pub async fn fetch_users(client: &Client) {
    let _ = client.get("/api/users").send().await;
}
""",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "rust.db")
    store = GraphStore(conn)
    try:
        store.init_project("rust_shop", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat"
        _assert_all_rb_invariants(conn)

        ov = build_overview(store, root, project_id="rust_shop")
        assert ov["metrics"]["routes"] >= 6
        assert ov["metrics"]["tables"] == 3

        routes_data = list_routes(store, root)
        route_paths = {(r["method"], r["path"]) for r in routes_data["routes"]}
        assert {
            ("GET", "/api/users"),
            ("POST", "/api/users"),
            ("PUT", "/api/users/{}"),
            ("DELETE", "/api/users/{}"),
            ("GET", "/api/orders"),
            ("POST", "/api/orders"),
        } <= route_paths

        users_get = next(r for r in routes_data["routes"] if r["method"] == "GET" and r["path"] == "/api/users")
        assert len(users_get["clients"]) == 1
        assert any(t["full_name"] == "public.users" for t in users_get["tables_touched"])
        seq = route_sequence(store, root, users_get["id"], full=True)
        assert seq is not None
        assert "db:public.users" in seq["detail"]["flow"]["tables"]

        orders_get = next(r for r in routes_data["routes"] if r["method"] == "GET" and r["path"] == "/api/orders")
        assert any(t["full_name"] == "public.orders" for t in orders_get["tables_touched"])

        db_schema = get_db_schema(store, root)
        assert db_schema["status"] == "ready"
        assert db_schema["analyzer"]["current"] == DB_ANALYZER_REVISION
        assert DB_ANALYZER_REVISION >= 7
        assert {t["full_name"] for t in db_schema["tables"]} == {"public.orgs", "public.users", "public.orders"}
        assert all(t["source"] == "orm" for t in db_schema["tables"])
        assert len(db_schema["relations"]) == 1

        users_usage = get_table_usage(store, root, "public.users")
        assert users_usage is not None
        assert users_usage["orm_models"]
        assert users_usage["readers"] and users_usage["writers"]

        orders_usage = get_table_usage(store, root, "public.orders")
        assert orders_usage is not None
        assert orders_usage["orm_models"]
        assert orders_usage["readers"] and orders_usage["writers"]
    finally:
        conn.close()


def test_rust_resolver_unicode_symlink_safety_and_idempotency(tmp_path: Path) -> None:
    proj = tmp_path / "Dự án Rust Tiếng Việt"
    src = proj / "src"
    src.mkdir(parents=True)
    outside = tmp_path / "secret_model.rs"
    outside.write_text(
        "diesel::table! {\n    secrets (id) {\n        id -> Int4,\n    }\n}\n",
        encoding="utf-8",
    )

    (src / "don_hang.rs").write_text(
        """\
use axum::{Router, routing::get};

diesel::table! {
    don_hangs (id) {
        id -> Int4,
        ma_don -> Varchar,
    }
}

pub async fn xem_don() {}

pub fn routes() -> Router {
    Router::new().route("/don-hang/:id", get(xem_don))
}
""",
        encoding="utf-8",
    )
    with contextlib.suppress(OSError):
        (src / "sym_model.rs").symlink_to(outside)

    conn1 = open_graph_db(tmp_path / "rs1.db")
    store1 = GraphStore(conn1)
    conn2 = open_graph_db(tmp_path / "rs2.db")
    store2 = GraphStore(conn2)
    try:
        store1.init_project("unicode_rust", has_git=False)
        res1 = Indexer(store1, proj, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res1.state == "hoan_tat"
        _assert_all_rb_invariants(conn1)

        db_schema = get_db_schema(store1, proj)
        table_names = {t["full_name"] for t in db_schema["tables"]}
        assert "public.don_hangs" in table_names
        assert "public.secrets" not in table_names

        routes = {(r["method"], r["path"]) for r in list_routes(store1, proj)["routes"]}
        assert ("GET", "/don-hang/{}") in routes

        store2.init_project("unicode_rust", has_git=False)
        Indexer(store2, proj, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert compute_snapshot_hash(conn1) == compute_snapshot_hash(conn2)
    finally:
        conn1.close()
        conn2.close()

