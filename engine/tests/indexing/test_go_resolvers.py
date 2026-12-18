"""Kiểm thử bộ phân giải Go (M5b): Gin, Echo, Chi, net/http (Go 1.22), HTTP client, GORM & DB↔Code."""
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


def test_gin_echo_chi_nethttp_server_routes_and_go_client_calls() -> None:
    gin_go = """\
package routes

import "github.com/gin-gonic/gin"

func RegisterGin(r *gin.Engine, h *UserHandler) {
    // r.GET("/commented-out", ignoredHandler)
    api := r.Group("/api")
    v1 := api.Group("/v1")
    v1.GET("/users", authMiddleware, h.ListUsers)
    v1.POST("/users", h.CreateUser)
    v1.DELETE("/users/:id", h.DeleteUser)
    r.Group("/health").GET("/ready", readinessCheck)
}
"""
    gin_routes = extract_server_http_routes("internal/routes/gin.go", gin_go, "go")
    assert {(h.method, h.route_key, h.handler_name, h.framework) for h in gin_routes} == {
        ("GET", "__route__GET__/api/v1/users", "ListUsers", "gin"),
        ("POST", "__route__POST__/api/v1/users", "CreateUser", "gin"),
        ("DELETE", "__route__DELETE__/api/v1/users/{}", "DeleteUser", "gin"),
        ("GET", "__route__GET__/health/ready", "readinessCheck", "gin"),
    }

    echo_go = """\
package routes

import "github.com/labstack/echo/v4"

func RegisterEcho(e *echo.Echo, h *OrderHandler) {
    g := e.Group("/api/orders")
    g.GET("", h.ListOrders, requireAuth)
    g.GET("/:id", h.GetOrder)
    g.PUT("/:id/status", h.UpdateOrderStatus)
}
"""
    echo_routes = extract_server_http_routes("internal/routes/echo.go", echo_go, "go")
    assert {(h.method, h.route_key, h.handler_name, h.framework) for h in echo_routes} == {
        ("GET", "__route__GET__/api/orders", "ListOrders", "echo"),
        ("GET", "__route__GET__/api/orders/{}", "GetOrder", "echo"),
        ("PUT", "__route__PUT__/api/orders/{}/status", "UpdateOrderStatus", "echo"),
    }

    chi_go = """\
package routes

import "github.com/go-chi/chi/v5"

func RegisterChi(r chi.Router) {
    r.Route("/api/v2", func(r chi.Router) {
        r.Route("/projects", func(sub chi.Router) {
            sub.Get("/", listProjects)
            sub.With(requireAuth).Post("/", createProject)
            sub.Get("/{projectID}", getProject)
            sub.Method("PATCH", "/{projectID}/archive", archiveProject)
        })
    })
}
"""
    chi_routes = extract_server_http_routes("internal/routes/chi.go", chi_go, "go")
    assert {(h.method, h.route_key, h.handler_name, h.framework) for h in chi_routes} == {
        ("GET", "__route__GET__/api/v2/projects", "listProjects", "chi"),
        ("POST", "__route__POST__/api/v2/projects", "createProject", "chi"),
        ("GET", "__route__GET__/api/v2/projects/{}", "getProject", "chi"),
        ("PATCH", "__route__PATCH__/api/v2/projects/{}/archive", "archiveProject", "chi"),
    }

    std_go = """\
package main

import "net/http"

func setupStdRoutes(mux *http.ServeMux) {
    http.HandleFunc("GET /api/users/{id}", getUserStd)
    mux.HandleFunc("POST /api/orders", createOrderStd)
    mux.Handle("/api/legacy", http.HandlerFunc(legacyHandler))
}
"""
    std_routes = extract_server_http_routes("cmd/server/main.go", std_go, "go")
    assert {(h.method, h.route_key, h.handler_name, h.framework) for h in std_routes} == {
        ("GET", "__route__GET__/api/users/{}", "getUserStd", "go_http"),
        ("POST", "__route__POST__/api/orders", "createOrderStd", "go_http"),
        ("ANY", "__route__ANY__/api/legacy", "legacyHandler", "go_http"),
    }

    client_go = """\
package client

import (
    "context"
    "fmt"
    "net/http"
)

const apiBase = "/api/v1"

func Sync(ctx context.Context, id string) {
    http.Get(apiBase + "/users/" + id)
    http.Post("/api/orders", "application/json", nil)
    req, _ := http.NewRequest("DELETE", fmt.Sprintf("%s/users/%s", apiBase, id), nil)
    _ = req
    req2, _ := http.NewRequestWithContext(ctx, http.MethodPatch, "/api/orders/"+id, nil)
    _ = req2
}
"""
    client_calls = extract_client_http_calls("internal/client/sync.go", client_go, "go")
    assert {(c.method, c.route_key) for c in client_calls} == {
        ("GET", "__route__GET__/api/v1/users/{}"),
        ("POST", "__route__POST__/api/orders"),
        ("DELETE", "__route__DELETE__/api/v1/users/{}"),
        ("PATCH", "__route__PATCH__/api/orders/{}"),
    }


def test_gorm_orm_extraction_and_revision() -> None:
    assert DB_ANALYZER_REVISION >= 3

    gorm_go = """\
package models

import (
    "time"
    "gorm.io/gorm"
)

type UserDTO struct {
    Name string `json:"name"`
}

type Customer struct {
    gorm.Model
    Email    string `gorm:"column:email_address;size:255;uniqueIndex;not null"`
    FullName string `gorm:"size:120;default:'guest'"`
    Ignored  string `gorm:"-"`
}

type Order struct {
    ID         uint      `gorm:"primaryKey"`
    CustomerID uint      `gorm:"not null;index:idx_orders_customer"`
    Customer   Customer  `gorm:"foreignKey:CustomerID;references:ID;constraint:OnUpdate:CASCADE,OnDelete:CASCADE"`
    Status     string    `gorm:"size:32;not null;default:'pending'"`
    CreatedAt  time.Time `gorm:"autoCreateTime"`
}

func (Order) TableName() string {
    return "sales.custom_orders"
}
"""
    ext = extract_orm_text(gorm_go, "internal/models/models.go")
    assert "public.user_dtos" not in ext.tables
    assert {"public.customers", "sales.custom_orders"} <= set(ext.tables)

    cust = ext.tables["public.customers"]
    assert cust.source == "orm"
    assert cust.model_name == "Customer"
    assert cust.get_column("id") is not None and cust.get_column("id").is_pk
    assert cust.get_column("created_at") is not None
    assert cust.get_column("deleted_at") is not None
    email_col = cust.get_column("email_address")
    assert email_col is not None
    assert email_col.data_type == "varchar(255)"
    assert email_col.is_unique and not email_col.is_nullable
    assert cust.get_column("ignored") is None

    ord_tbl = ext.tables["sales.custom_orders"]
    assert ord_tbl.source == "orm"
    assert ord_tbl.model_name == "Order"
    assert ord_tbl.get_column("id") is not None and ord_tbl.get_column("id").is_pk
    cust_id = ord_tbl.get_column("customer_id")
    assert cust_id is not None and cust_id.is_fk and not cust_id.is_nullable
    assert ord_tbl.get_column("customer") is None
    assert any(i.name == "idx_orders_customer" and i.columns == ["customer_id"] for i in ord_tbl.indexes)

    assert len(ext.foreign_keys) == 1
    fk = ext.foreign_keys[0]
    assert fk.source == "orm"
    assert (fk.source_table, fk.source_column, fk.target_table, fk.target_column, fk.on_delete, fk.on_update) == (
        "sales.custom_orders",
        "customer_id",
        "public.customers",
        "id",
        "CASCADE",
        "CASCADE",
    )


def test_gorm_cross_file_fk_and_write_op_classification(tmp_path: Path) -> None:
    (tmp_path / "user.go").write_text(
        'package models\nimport "gorm.io/gorm"\ntype Account struct { gorm.Model\n Email string `gorm:"uniqueIndex"` }\n',
        encoding="utf-8",
    )
    (tmp_path / "invoice.go").write_text(
        """\
package models
type Invoice struct {
    ID        uint    `gorm:"primaryKey"`
    AccountID uint    `gorm:"not null"`
    Account   Account `gorm:"foreignKey:AccountID;constraint:OnDelete:SET NULL"`
}
""",
        encoding="utf-8",
    )
    ext = extract_orm_files(tmp_path, ["user.go", "invoice.go"])
    assert {"public.accounts", "public.invoices"} <= set(ext.tables)
    assert len(ext.foreign_keys) == 1
    fk = ext.foreign_keys[0]
    assert (fk.source_table, fk.source_column, fk.target_table, fk.target_column, fk.on_delete) == (
        "public.invoices",
        "account_id",
        "public.accounts",
        "id",
        "SET NULL",
    )
    assert classify_write_ops_for_table("db.Create(&order)", "orders") == ("C",)
    assert classify_write_ops_for_table('db.Model(&Order{}).Updates(map[string]any{"status": "ok"})', "orders") == ("U",)
    assert classify_write_ops_for_table("db.Delete(&order, id)", "orders") == ("D",)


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


def test_go_gin_gorm_full_pipeline_routes_sequence_and_db_usage(tmp_path: Path) -> None:
    root = tmp_path / "go_shop"
    (root / "models").mkdir(parents=True)
    (root / "handlers").mkdir(parents=True)
    (root / "client").mkdir(parents=True)

    (root / "go.mod").write_text("module example.com/goshop\n\ngo 1.22\n", encoding="utf-8")
    (root / "models" / "models.go").write_text(
        """\
package models

import "gorm.io/gorm"

type User struct {
    gorm.Model
    Email string `gorm:"uniqueIndex;not null"`
}

type Order struct {
    ID     uint   `gorm:"primaryKey"`
    UserID uint   `gorm:"not null"`
    User   User   `gorm:"foreignKey:UserID;references:ID;constraint:OnDelete:CASCADE"`
    Status string `gorm:"size:32;not null"`
}

func (Order) TableName() string {
    return "orders"
}
""",
        encoding="utf-8",
    )
    (root / "handlers" / "order_handler.go").write_text(
        """\
package handlers

import (
    "github.com/gin-gonic/gin"
    "gorm.io/gorm"
    "example.com/goshop/models"
)

func RegisterRoutes(r *gin.Engine, db *gorm.DB) {
    api := r.Group("/api")
    api.GET("/orders/:id", GetOrder(db))
    api.POST("/orders", CreateOrder(db))
    api.PUT("/orders/:id", UpdateOrder(db))
    api.DELETE("/orders/:id", DeleteOrder(db))
}

func GetOrder(db *gorm.DB) gin.HandlerFunc {
    return func(c *gin.Context) {
        var o models.Order
        db.First(&o, c.Param("id"))
    }
}

func CreateOrder(db *gorm.DB) gin.HandlerFunc {
    return func(c *gin.Context) {
        o := models.Order{Status: "new"}
        db.Create(&o)
    }
}

func UpdateOrder(db *gorm.DB) gin.HandlerFunc {
    return func(c *gin.Context) {
        db.Model(&models.Order{}).Where("id = ?", c.Param("id")).Updates(map[string]any{"status": "paid"})
    }
}

func DeleteOrder(db *gorm.DB) gin.HandlerFunc {
    return func(c *gin.Context) {
        db.Table("orders").Where("id = ?", c.Param("id")).Delete(&models.Order{})
    }
}
""",
        encoding="utf-8",
    )
    (root / "handlers" / "direct_routes.go").write_text(
        """\
package handlers

import (
    "github.com/gin-gonic/gin"
    "gorm.io/gorm"
    "example.com/goshop/models"
)

type UserController struct {
    db *gorm.DB
}

func (u *UserController) ListUsers(c *gin.Context) {
    var list []models.User
    u.db.Find(&list)
}

func (u *UserController) SaveUser(c *gin.Context) {
    var item models.User
    u.db.Save(&item)
}

func SetupUserRoutes(r *gin.Engine, u *UserController) {
    r.GET("/api/users", u.ListUsers)
    r.POST("/api/users", u.SaveUser)
}
""",
        encoding="utf-8",
    )
    (root / "client" / "api_client.go").write_text(
        """\
package client

import "net/http"

func FetchUsers() {
    http.Get("/api/users")
}
""",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "go.db")
    store = GraphStore(conn)
    try:
        store.init_project("go_shop", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat"
        _assert_all_rb_invariants(conn)

        ov = build_overview(store, root, project_id="go_shop")
        assert ov["metrics"]["routes"] >= 6
        assert ov["metrics"]["tables"] == 2

        routes_data = list_routes(store, root)
        route_paths = {(r["method"], r["path"]) for r in routes_data["routes"]}
        assert {
            ("GET", "/api/orders/{}"),
            ("POST", "/api/orders"),
            ("PUT", "/api/orders/{}"),
            ("DELETE", "/api/orders/{}"),
            ("GET", "/api/users"),
            ("POST", "/api/users"),
        } <= route_paths

        users_get = next(r for r in routes_data["routes"] if r["method"] == "GET" and r["path"] == "/api/users")
        assert len(users_get["clients"]) == 1
        assert any(t["full_name"] == "public.users" for t in users_get["tables_touched"])
        seq = route_sequence(store, root, users_get["id"], full=True)
        assert seq is not None
        assert "db:public.users" in seq["detail"]["flow"]["tables"]

        db_schema = get_db_schema(store, root)
        assert db_schema["status"] == "ready"
        assert db_schema["analyzer"]["current"] == DB_ANALYZER_REVISION
        assert {t["full_name"] for t in db_schema["tables"]} == {"public.users", "public.orders"}
        assert all(t["source"] == "orm" for t in db_schema["tables"])
        assert len(db_schema["relations"]) == 1

        orders_usage = get_table_usage(store, root, "public.orders")
        assert orders_usage is not None
        assert orders_usage["orm_models"]
        assert orders_usage["readers"] and orders_usage["writers"]

        users_usage = get_table_usage(store, root, "public.users")
        assert users_usage is not None
        assert users_usage["orm_models"]
        assert users_usage["readers"] and users_usage["writers"]
    finally:
        conn.close()


def test_go_resolver_unicode_symlink_safety_and_idempotency(tmp_path: Path) -> None:
    proj = tmp_path / "Dự án Go"
    src = proj / "Thành phần"
    src.mkdir(parents=True)
    outside = tmp_path / "SecretModel.go"
    outside.write_text(
        'package secret\nimport "gorm.io/gorm"\ntype Secret struct { gorm.Model }\n',
        encoding="utf-8",
    )

    (src / "don_hang.go").write_text(
        """\
package donhang

import (
    "net/http"
    "gorm.io/gorm"
)

type DonHang struct {
    gorm.Model
    MaDon string `gorm:"uniqueIndex;not null"`
}

func XemDon(w http.ResponseWriter, r *http.Request) {
    var d DonHang
    _ = d
}

func DangKyRoute(mux *http.ServeMux) {
    mux.HandleFunc("GET /don-hang/{id}", XemDon)
}
""",
        encoding="utf-8",
    )
    with contextlib.suppress(OSError):
        (src / "sym_model.go").symlink_to(outside)

    conn1 = open_graph_db(tmp_path / "g1.db")
    store1 = GraphStore(conn1)
    conn2 = open_graph_db(tmp_path / "g2.db")
    store2 = GraphStore(conn2)
    try:
        store1.init_project("unicode_go", has_git=False)
        res1 = Indexer(store1, proj, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res1.state == "hoan_tat"
        _assert_all_rb_invariants(conn1)

        db_schema = get_db_schema(store1, proj)
        table_names = {t["full_name"] for t in db_schema["tables"]}
        assert "public.don_hangs" in table_names
        assert "public.secrets" not in table_names

        routes = {(r["method"], r["path"]) for r in list_routes(store1, proj)["routes"]}
        assert ("GET", "/don-hang/{}") in routes

        store2.init_project("unicode_go", has_git=False)
        Indexer(store2, proj, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert compute_snapshot_hash(conn1) == compute_snapshot_hash(conn2)
    finally:
        conn1.close()
        conn2.close()


def test_go_router_prefix_propagates_through_register_functions_across_packages() -> None:
    """`articles.Register(v1.Group("/articles"))` → route trong `func Register(r *gin.RouterGroup)` có prefix đầy đủ."""
    from nexgraph_engine.indexing.routes.server_http import extract_go_project_routes

    main_go = """\
package main

import (
    "github.com/gin-gonic/gin"
    "example.com/app/articles"
)

func main() {
    r := gin.Default()
    v1 := r.Group("/api")
    articles.Register(v1.Group("/articles"))
    nest(v1.Group("/admin"))
    r.Run()
}

func nest(g *gin.RouterGroup) {
    articles.Register(g.Group("/posts"))
}
"""
    articles_go = """\
package articles

import "github.com/gin-gonic/gin"

func Register(router *gin.RouterGroup) {
    router.GET("", List)
    router.GET("/:slug", Get)
    // router.DELETE("/:slug", Delete)
}
"""
    test_go = """\
package articles

func TestX(t *testing.T) {
    r := gin.Default()
    r.GET("/test", func(c *gin.Context) {})
}
"""
    routes = extract_go_project_routes(
        [("main.go", main_go), ("articles/routers.go", articles_go), ("articles/unit_test.go", test_go)]
    )
    got = {(h.file, h.method, h.canon_path, h.handler_name) for h in routes}
    assert got == {
        ("articles/routers.go", "GET", "/api/articles", "List"),
        ("articles/routers.go", "GET", "/api/articles/{}", "Get"),
        ("articles/routers.go", "GET", "/api/admin/posts", "List"),
        ("articles/routers.go", "GET", "/api/admin/posts/{}", "Get"),
    }


def test_go_httptest_requests_in_test_files_are_not_clients() -> None:
    src = 'package users\n\nfunc TestX(t *testing.T) {\n    req, _ := http.NewRequest("GET", "/api/user", nil)\n    _ = req\n}\n'
    assert extract_client_http_calls("users/unit_test.go", src, "go") == []
    assert [c.canon_path for c in extract_client_http_calls("users/client.go", src, "go")] == ["/api/user"]


def test_go_gin_use_middlewares_snapshot_at_group_creation_and_reach_catalog(tmp_path: Path) -> None:
    """`v1.Use(...)` chỉ áp cho nhóm tạo SAU nó (ngữ nghĩa Gin), truyền qua hàm đăng ký và hiện ở cột Middleware."""
    from nexgraph_engine.indexing.routes.server_http import extract_go_project_routes

    main_go = """\
package main

import (
    "github.com/gin-gonic/gin"
    "example.com/app/users"
)

func main() {
    r := gin.Default()
    v1 := r.Group("/api")
    users.Register(v1.Group("/users"))
    v1.Use(users.AuthMiddleware(true))
    users.Register(v1.Group("/me"))
    admin := v1.Group("/admin", RequireAdmin())
    admin.GET("/stats", auditLog, stats)  // Gin: handler là đối số cuối
}
"""
    users_go = """\
package users

import "github.com/gin-gonic/gin"

func Register(router *gin.RouterGroup) {
    router.GET("/:id", Show)
}
"""
    got = {
        (h.canon_path, h.middlewares)
        for h in extract_go_project_routes([("main.go", main_go), ("users/routers.go", users_go)])
    }
    assert got == {
        ("/api/users/{}", ()),
        ("/api/me/{}", ("AuthMiddleware",)),
        ("/api/admin/stats", ("AuthMiddleware", "RequireAdmin", "auditLog")),
    }

    root = tmp_path / "goapp"
    (root / "users").mkdir(parents=True)
    (root / "go.mod").write_text("module example.com/app\n\ngo 1.22\n", encoding="utf-8")
    (root / "main.go").write_text(main_go, encoding="utf-8")
    (root / "users" / "routers.go").write_text(users_go, encoding="utf-8")
    conn = open_graph_db(tmp_path / "g.db")
    try:
        store = GraphStore(conn)
        store.init_project("goapp", has_git=False)
        Indexer(store, root, on_progress=lambda e: None, cancel=threading.Event()).run()
        routes = {r["path"]: r["middlewares"] for r in list_routes(store, root)["routes"]}
        assert routes["/api/users/{}"] == []
        assert routes["/api/me/{}"][0] == "AuthMiddleware"
        assert routes["/api/admin/stats"][:3] == ["AuthMiddleware", "RequireAdmin", "auditLog"]
    finally:
        conn.close()


def test_openapi_contract_first_spec_routes_bind_to_java_implementation(tmp_path: Path) -> None:
    """Spring contract-first: route nằm trong `openapi.yml` (servers base path), handler là `@Override` trong `implements XxxApi`."""
    root = tmp_path / "petshop"
    (root / "src/main/resources").mkdir(parents=True)
    (root / "src/main/java/demo").mkdir(parents=True)
    (root / "src/main/resources/openapi.yml").write_text(
        "openapi: 3.0.1\n"
        "servers:\n  - url: http://localhost:9966/shop/api\n"
        "paths:\n"
        "  /owners:\n"
        "    get:\n      tags: [owners]\n      operationId: listOwners\n"
        "    post:\n      operationId: addOwner\n"
        "  /owners/{ownerId}:\n"
        "    get:\n      operationId: getOwner\n",
        encoding="utf-8",
    )
    (root / "src/main/java/demo/OwnerController.java").write_text(
        "package demo;\n\n"
        "public class OwnerController implements OwnersApi {\n"
        "    @Override\n    public ResponseEntity<List<Owner>> listOwners(String q) { return null; }\n\n"
        "    @PreAuthorize(\"hasRole('ADMIN')\")\n    @Override\n    public ResponseEntity<Owner> addOwner(Owner o) { return null; }\n\n"
        "    @Override\n    public ResponseEntity<Owner> getOwner(Integer ownerId) { return null; }\n"
        "}\n",
        encoding="utf-8",
    )
    conn = open_graph_db(tmp_path / "g.db")
    try:
        store = GraphStore(conn)
        store.init_project("petshop", has_git=False)
        Indexer(store, root, on_progress=lambda e: None, cancel=threading.Event()).run()
        routes = {(r["method"], r["path"]): r for r in list_routes(store, root)["routes"]}
        assert set(routes) == {("GET", "/shop/api/owners"), ("POST", "/shop/api/owners"), ("GET", "/shop/api/owners/{}")}
        handler = routes[("POST", "/shop/api/owners")]["handler"]
        assert handler["file"] == "src/main/java/demo/OwnerController.java"
        assert handler["label"] == "addOwner"
    finally:
        conn.close()
