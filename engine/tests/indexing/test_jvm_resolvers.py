"""Kiểm thử toàn diện bộ phân giải Java / Kotlin (M5a): Spring Boot, Ktor, Retrofit, JPA, Room, Android & Compose."""
from __future__ import annotations

import contextlib
import threading
from pathlib import Path

from nexgraph_engine.analysis.db.service import get_db_schema, get_table_usage
from nexgraph_engine.analysis.overview.profile import build_overview
from nexgraph_engine.analysis.routes.catalog import list_routes, route_sequence
from nexgraph_engine.analysis.screens.builder import list_screens
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.hash import compute_snapshot_hash
from nexgraph_engine.indexing.db.orm_extractors import extract_orm_text
from nexgraph_engine.indexing.db.revision import DB_ANALYZER_REVISION
from nexgraph_engine.indexing.routes import extract_client_http_calls, extract_server_http_routes
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore


def test_spring_and_ktor_server_routes_and_client_calls() -> None:
    spring_java = """\
package com.example.orders;

import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/orders")
public class OrderController {
    @GetMapping
    public List<Order> listOrders() {
        return List.of();
    }

    @GetMapping("/{id}")
    public Order getOrder(@PathVariable Long id) {
        return null;
    }

    @PostMapping(path = "/bulk")
    public void bulkCreate() {}

    @RequestMapping(value = "/{id}/cancel", method = RequestMethod.POST)
    public void cancelOrder(@PathVariable Long id) {}
}
"""
    spring_handlers = extract_server_http_routes("src/main/java/OrderController.java", spring_java, "java")
    assert {(h.method, h.route_key, h.handler_name, h.framework) for h in spring_handlers} == {
        ("GET", "__route__GET__/api/orders", "listOrders", "spring"),
        ("GET", "__route__GET__/api/orders/{}", "getOrder", "spring"),
        ("POST", "__route__POST__/api/orders/bulk", "bulkCreate", "spring"),
        ("POST", "__route__POST__/api/orders/{}/cancel", "cancelOrder", "spring"),
    }

    spring_kt = """\
@RestController
@RequestMapping("/api/users")
class UserController {
    @GetMapping("/{userId}")
    suspend fun getUser(userId: String): UserDto = TODO()

    @DeleteMapping("/{userId}")
    fun deleteUser(userId: String) {}
}
"""
    kt_spring = extract_server_http_routes("src/main/kotlin/UserController.kt", spring_kt, "kotlin")
    assert {(h.method, h.route_key, h.handler_name, h.framework) for h in kt_spring} == {
        ("GET", "__route__GET__/api/users/{}", "getUser", "spring"),
        ("DELETE", "__route__DELETE__/api/users/{}", "deleteUser", "spring"),
    }

    ktor_kt = """\
package com.example.routing

import io.ktor.server.routing.*

fun Application.configureRouting() {
    routing {
        route("/api/v1") {
            route("/notes") {
                get {
                    call.respond(listOf<String>())
                }
                get("/{id}") {
                    call.respond("ok")
                }
                post {
                    call.respond("created")
                }
            }
        }
        delete("/api/v1/notes/{id}") {
            call.respond("deleted")
        }
    }
}
"""
    ktor_handlers = extract_server_http_routes("src/main/kotlin/Routing.kt", ktor_kt, "kotlin")
    assert {(h.method, h.route_key, h.framework) for h in ktor_handlers} == {
        ("GET", "__route__GET__/api/v1/notes", "ktor"),
        ("GET", "__route__GET__/api/v1/notes/{}", "ktor"),
        ("POST", "__route__POST__/api/v1/notes", "ktor"),
        ("DELETE", "__route__DELETE__/api/v1/notes/{}", "ktor"),
    }

    retrofit_kt = """\
import retrofit2.http.*

interface OrderApi {
    @GET("api/orders/{id}")
    suspend fun fetchOrder(@Path("id") id: Long): OrderDto

    @POST("/api/orders/bulk")
    suspend fun createBulk(): Unit
}
"""
    retro_calls = extract_client_http_calls("app/src/main/java/OrderApi.kt", retrofit_kt, "kotlin")
    assert {(c.method, c.route_key, c.library) for c in retro_calls} == {
        ("GET", "__route__GET__/api/orders/{}", "retrofit"),
        ("POST", "__route__POST__/api/orders/bulk", "retrofit"),
    }

    ktor_client_kt = """\
import io.ktor.client.*
import io.ktor.client.request.*

class NotesClient(private val client: HttpClient) {
    suspend fun load(id: String) {
        client.get("/api/v1/notes/$id")
        client.post("/api/v1/notes")
    }
}
"""
    ktor_calls = extract_client_http_calls("app/src/main/java/NotesClient.kt", ktor_client_kt, "kotlin")
    assert {(c.method, c.route_key) for c in ktor_calls} == {
        ("GET", "__route__GET__/api/v1/notes/{}"),
        ("POST", "__route__POST__/api/v1/notes"),
    }


def _assert_all_rb_invariants(conn) -> None:
    assert conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
    # RB10: non-null valid line ranges for symbol/screen/widget/route nodes
    bad_nodes = conn.execute(
        "SELECT id_nut FROM nut"
        " WHERE loai_nut IN ('class', 'mixin', 'enum', 'extension', 'function', 'method', 'test', 'widget', 'screen', 'route')"
        "   AND (dong_bat_dau IS NULL OR dong_ket_thuc IS NULL OR dong_bat_dau < 1 OR dong_ket_thuc < dong_bat_dau)"
    ).fetchall()
    assert bad_nodes == []
    # RB11: tep-backed nodes have ma_tep
    bad_tep = conn.execute(
        "SELECT id_nut FROM nut WHERE (ma_tep IS NULL) != (loai_nut IN ('repository', 'directory'))"
    ).fetchall()
    assert bad_tep == []
    # RB12 + RB22: edges requiring line evidence have valid dong_bang_chung inside source span
    bad_edges = conn.execute(
        "SELECT c.ma_canh FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " WHERE c.loai_canh IN ('CALLS', 'IMPORTS', 'INHERITS', 'IMPLEMENTS', 'REFERENCES', 'USES_TYPE', 'COMPOSES', 'NAVIGATES_TO', 'HTTP_CALLS', 'HANDLES')"
        "   AND (c.dong_bang_chung IS NULL OR c.dong_bang_chung < 1"
        "        OR (ns.dong_bat_dau IS NOT NULL AND (c.dong_bang_chung < ns.dong_bat_dau OR c.dong_bang_chung > ns.dong_ket_thuc)))"
    ).fetchall()
    assert bad_edges == []
    # All db_bang sources must satisfy CHECK constraint
    bad_sources = conn.execute(
        "SELECT ten_day_du, nguon FROM db_bang WHERE nguon NOT IN ('sql', 'prisma', 'orm', 'sqlite', 'postgres')"
    ).fetchall()
    assert bad_sources == []


def test_spring_boot_full_pipeline_overview_routes_db_and_sequence(tmp_path: Path) -> None:
    root = tmp_path / "spring_shop"
    src = root / "src" / "main" / "java" / "com" / "shop"
    src.mkdir(parents=True)

    (src / "Customer.java").write_text(
        """\
package com.shop;
import jakarta.persistence.*;

@Entity
@Table(name = "customers", schema = "sales")
public class Customer {
    @Id
    @GeneratedValue
    private Long id;
    @Column(name = "email", nullable = false, unique = true)
    private String email;
}
""",
        encoding="utf-8",
    )
    (src / "Order.java").write_text(
        """\
package com.shop;
import jakarta.persistence.*;

@Entity
@Table(name = "orders", schema = "sales")
public class Order {
    @Id
    @GeneratedValue
    private Long id;
    @ManyToOne
    @JoinColumn(name = "customer_id", nullable = false)
    private Customer customer;
    @Column(name = "status", nullable = false)
    private String status;
}
""",
        encoding="utf-8",
    )
    (src / "OrderRepository.java").write_text(
        """\
package com.shop;
import org.springframework.data.jpa.repository.JpaRepository;

public interface OrderRepository extends JpaRepository<Order, Long> {
    Order findById(Long id);
}
""",
        encoding="utf-8",
    )
    (src / "OrderService.java").write_text(
        """\
package com.shop;
import org.springframework.stereotype.Service;

@Service
public class OrderService {
    private final OrderRepository orderRepository;

    public OrderService(OrderRepository orderRepository) {
        this.orderRepository = orderRepository;
    }

    public Order loadOrder(Long id) {
        return orderRepository.findById(id);
    }

    public Order createOrder(Order order) {
        return orderRepository.save(order);
    }
}
""",
        encoding="utf-8",
    )
    (src / "OrderController.java").write_text(
        """\
package com.shop;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/orders")
public class OrderController {
    private final OrderService orderService;

    public OrderController(OrderService orderService) {
        this.orderService = orderService;
    }

    @GetMapping("/{id}")
    public Order getOrder(@PathVariable Long id) {
        return orderService.loadOrder(id);
    }

    @PostMapping
    public Order postOrder(@RequestBody Order order) {
        return orderService.createOrder(order);
    }
}
""",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "spring.db")
    store = GraphStore(conn)
    try:
        store.init_project("spring_shop", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat"
        _assert_all_rb_invariants(conn)

        # 1. Overview
        ov = build_overview(store, root, project_id="spring_shop")
        assert ov["metrics"]["routes"] >= 2
        assert ov["metrics"]["tables"] == 2

        # 2. Routes & Sequence
        routes_data = list_routes(store, root)
        route_paths = {(r["method"], r["path"]) for r in routes_data["routes"]}
        assert ("GET", "/api/orders/{}") in route_paths
        assert ("POST", "/api/orders") in route_paths
        get_route = next(r for r in routes_data["routes"] if r["method"] == "GET" and r["path"] == "/api/orders/{}")
        assert any(t["full_name"] == "sales.orders" for t in get_route["tables_touched"])
        seq = route_sequence(store, root, get_route["id"], full=True)
        assert seq is not None
        assert "db:sales.orders" in seq["detail"]["flow"]["tables"]

        # 3. DB Schema & Usage
        db_schema = get_db_schema(store, root)
        assert db_schema["status"] == "ready"
        assert db_schema["analyzer"]["current"] == DB_ANALYZER_REVISION
        assert DB_ANALYZER_REVISION >= 2
        assert {t["full_name"] for t in db_schema["tables"]} == {"sales.customers", "sales.orders"}
        assert all(t["source"] == "orm" for t in db_schema["tables"])
        assert len(db_schema["relations"]) == 1

        usage = get_table_usage(store, root, "sales.orders")
        assert usage is not None
        assert usage["orm_models"]
        assert usage["readers"] or usage["writers"]
    finally:
        conn.close()


def test_android_ktor_room_compose_end_to_end(tmp_path: Path) -> None:
    root = tmp_path / "android_ktor_app"
    pkg = root / "app" / "src" / "main" / "java" / "com" / "notes"
    pkg.mkdir(parents=True)
    res_layout = root / "app" / "src" / "main" / "res" / "layout"
    res_layout.mkdir(parents=True)
    (res_layout / "activity_main.xml").write_text("<FrameLayout />", encoding="utf-8")

    (pkg / "NoteEntity.kt").write_text(
        """\
package com.notes
import androidx.room.*

@Entity(tableName = "notes")
data class NoteEntity(
    @PrimaryKey(autoGenerate = true)
    val id: Long = 0,
    val title: String,
)
""",
        encoding="utf-8",
    )
    (pkg / "NoteDao.kt").write_text(
        """\
package com.notes
import androidx.room.*

@Dao
interface NoteDao {
    @Query("SELECT * FROM notes")
    fun listAll(): List<NoteEntity>

    @Insert
    suspend fun insertNote(note: NoteEntity)
}
""",
        encoding="utf-8",
    )
    (pkg / "MainActivity.kt").write_text(
        """\
package com.notes
import android.content.Intent
import androidx.appcompat.app.AppCompatActivity

class MainActivity : AppCompatActivity() {
    fun onCreate() {
        setContentView(R.layout.activity_main)
    }

    fun openDetail() {
        startActivity(Intent(this, DetailActivity::class.java))
    }
}
""",
        encoding="utf-8",
    )
    (pkg / "DetailActivity.kt").write_text(
        """\
package com.notes
import androidx.appcompat.app.AppCompatActivity

class DetailActivity : AppCompatActivity()
""",
        encoding="utf-8",
    )
    (pkg / "SettingsFragment.kt").write_text(
        """\
package com.notes
import androidx.fragment.app.Fragment

class SettingsFragment : Fragment() {
    fun openCompose() {
        findNavController().navigate("profile")
    }
}
""",
        encoding="utf-8",
    )
    (pkg / "ComposeNav.kt").write_text(
        """\
package com.notes
import androidx.compose.runtime.Composable

@Composable
fun ProfileScreen() {}

@Composable
fun NotesNavGraph(navController: NavHostController) {
    NavHost(navController = navController, startDestination = "profile") {
        composable("profile") {
            ProfileScreen()
        }
    }
}
""",
        encoding="utf-8",
    )
    (pkg / "ServerRouting.kt").write_text(
        """\
package com.notes
import io.ktor.server.routing.*

fun Application.notesModule() {
    routing {
        route("/api/notes") {
            get { call.respond("ok") }
            post { call.respond("saved") }
        }
    }
}
""",
        encoding="utf-8",
    )
    (pkg / "NotesClient.kt").write_text(
        """\
package com.notes
import io.ktor.client.*

class NotesApiClient(private val client: HttpClient) {
    suspend fun fetchAll() {
        client.get("/api/notes")
    }
}
""",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "android.db")
    store = GraphStore(conn)
    try:
        store.init_project("android_ktor_app", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat"
        _assert_all_rb_invariants(conn)

        ov = build_overview(store, root, project_id="android_ktor_app")
        assert ov["metrics"]["routes"] == 2
        assert ov["metrics"]["tables"] == 1
        assert ov["metrics"]["screens"] >= 4

        routes_data = list_routes(store, root)
        assert {r["path"] for r in routes_data["routes"]} == {"/api/notes"}
        get_r = next(r for r in routes_data["routes"] if r["method"] == "GET")
        assert len(get_r["clients"]) == 1

        db_schema = get_db_schema(store, root)
        assert [t["full_name"] for t in db_schema["tables"]] == ["main.notes"]
        assert db_schema["tables"][0]["source"] == "orm"
        usage = get_table_usage(store, root, "main.notes")
        assert usage is not None
        assert usage["readers"] and usage["writers"]

        screens_data = list_screens(store, root)
        screen_names = {s["name"] for s in screens_data["screens"]}
        assert {"MainActivity", "DetailActivity", "SettingsFragment", "ProfileScreen"}.issubset(screen_names)
        main_s = next(s for s in screens_data["screens"] if s["name"] == "MainActivity")
        assert any(dst["name"] == "DetailActivity" for dst in main_s["navigates_to"])
        settings_s = next(s for s in screens_data["screens"] if s["name"] == "SettingsFragment")
        assert any(dst["name"] == "ProfileScreen" for dst in settings_s["navigates_to"])
    finally:
        conn.close()


def test_jvm_resolver_unicode_symlink_safety_and_idempotency(tmp_path: Path) -> None:
    proj = tmp_path / "Dự án JVM"
    src = proj / "src" / "Thành phần"
    src.mkdir(parents=True)
    outside = tmp_path / "SecretActivity.kt"
    outside.write_text("class SecretActivity : AppCompatActivity()\n", encoding="utf-8")

    (src / "TrangChuActivity.kt").write_text(
        "class TrangChuActivity : AppCompatActivity() {\n  fun go() { startActivity(Intent(this, ChiTietActivity::class.java)) }\n}\n",
        encoding="utf-8",
    )
    (src / "ChiTietActivity.kt").write_text(
        "class ChiTietActivity : AppCompatActivity()\n",
        encoding="utf-8",
    )
    with contextlib.suppress(OSError):
        (src / "SymActivity.kt").symlink_to(outside)

    conn1 = open_graph_db(tmp_path / "u1.db")
    store1 = GraphStore(conn1)
    conn2 = open_graph_db(tmp_path / "u2.db")
    store2 = GraphStore(conn2)
    try:
        store1.init_project("unicode_jvm", has_git=False)
        res1 = Indexer(store1, proj, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res1.state == "hoan_tat"
        _assert_all_rb_invariants(conn1)

        screens = {s["name"] for s in list_screens(store1, proj)["screens"]}
        assert {"TrangChuActivity", "ChiTietActivity"}.issubset(screens)
        assert "SecretActivity" not in screens

        store2.init_project("unicode_jvm", has_git=False)
        Indexer(store2, proj, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert compute_snapshot_hash(conn1) == compute_snapshot_hash(conn2)
    finally:
        conn1.close()
        conn2.close()


def test_orm_jvm_inline_annotations_java_jpa_and_kotlin_room() -> None:
    jpa_inline = """\
package com.example.inline;

import jakarta.persistence.*;

@Entity
@Table(name = "accounts")
public class Account {
    @Id @GeneratedValue private Long id;
    @Column(name = "email", nullable = false, unique = true) private String email;
    @Column(
        name = "display_name"
    ) private String displayName;
}
"""
    jpa_ext = extract_orm_text(jpa_inline, "src/main/java/Account.java")
    assert "public.accounts" in jpa_ext.tables
    acct = jpa_ext.tables["public.accounts"]
    id_col = acct.get_column("id")
    email_col = acct.get_column("email")
    name_col = acct.get_column("display_name")
    assert id_col is not None and id_col.is_pk and id_col.data_type == "bigint"
    assert email_col is not None and email_col.is_unique and not email_col.is_nullable
    assert name_col is not None and name_col.data_type == "text"

    room_inline = """\
package com.example.inline;

import androidx.room.*;

@Entity(tableName = "bookmarks")
class Bookmark {
    @PrimaryKey var id: Int = 0
    @ColumnInfo(name = "target_url") val targetUrl: String = ""
}
"""
    room_ext = extract_orm_text(room_inline, "app/src/main/java/Bookmark.kt")
    assert "main.bookmarks" in room_ext.tables
    bm = room_ext.tables["main.bookmarks"]
    bm_id = bm.get_column("id")
    bm_url = bm.get_column("target_url")
    assert bm_id is not None and bm_id.is_pk and bm_id.data_type == "integer"
    assert bm_url is not None and bm_url.data_type == "text"


def test_db_candidate_scan_blocks_outside_junction_and_symlink(tmp_path: Path) -> None:
    import os
    import subprocess
    from nexgraph_engine.indexing.db.builder import _scan_db_candidate_files

    root = tmp_path / "repo"
    (root / "src").mkdir(parents=True)
    (root / "src" / "Local.java").write_text("@Entity public class Local { @Id private Long id; }\n", encoding="utf-8")

    outside = tmp_path / "outside_dir"
    outside.mkdir()
    (outside / "Leaked.java").write_text("@Entity public class Leaked { @Id private Long id; }\n", encoding="utf-8")
    (outside / "leaked.sql").write_text("CREATE TABLE leaked (id INT PRIMARY KEY);\n", encoding="utf-8")

    created_escape = False
    if os.name == "nt":
        proc = subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(root / "src" / "ext_junction"), str(outside)],
            capture_output=True,
            check=False,
        )
        created_escape = proc.returncode == 0
    if not created_escape:
        with contextlib.suppress(OSError):
            (root / "src" / "ext_link").symlink_to(outside, target_is_directory=True)
            created_escape = True

    sql_files, prisma_files, orm_files = _scan_db_candidate_files(root)
    assert orm_files == ["src/Local.java"]
    assert sql_files == []
    assert prisma_files == []
    if created_escape:
        assert not any("Leaked" in p or "leaked" in p for p in (*sql_files, *orm_files))



def test_jpa_and_room_orm_extraction_and_revision() -> None:
    assert DB_ANALYZER_REVISION >= 2

    jpa_java = """\
package com.example.shop;

import jakarta.persistence.*;
import java.math.BigDecimal;
import java.util.List;

@Entity
@Table(name = "customers", schema = "sales")
public class Customer {
    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @Column(name = "email", nullable = false, unique = true)
    private String email;

    @OneToMany(mappedBy = "customer")
    private List<Order> orders;
}

@Entity
@Table(
    name = "orders",
    schema = "sales",
    indexes = { @Index(name = "idx_orders_customer", columnList = "customer_id") }
)
public class Order {
    @Id
    @GeneratedValue
    private Long id;

    @ManyToOne(optional = false)
    @JoinColumn(name = "customer_id", nullable = false)
    private Customer customer;

    @Column(name = "total_amount", nullable = false)
    private BigDecimal totalAmount;
}
"""
    jpa_ext = extract_orm_text(jpa_java, "src/main/java/com/example/shop/Entities.java")
    assert {"sales.customers", "sales.orders"} <= set(jpa_ext.tables)
    cust = jpa_ext.tables["sales.customers"]
    assert cust.source == "orm"
    assert cust.get_column("id") is not None and cust.get_column("id").is_pk
    assert cust.get_column("email") is not None and cust.get_column("email").is_unique
    assert not cust.get_column("email").is_nullable
    assert cust.get_column("orders") is None  # @OneToMany collection không tạo cột vật lý

    ord_tbl = jpa_ext.tables["sales.orders"]
    assert ord_tbl.source == "orm"
    assert ord_tbl.get_column("customer_id") is not None and ord_tbl.get_column("customer_id").is_fk
    assert any(i.name == "idx_orders_customer" and i.columns == ["customer_id"] for i in ord_tbl.indexes)
    assert len(jpa_ext.foreign_keys) == 1
    fk = jpa_ext.foreign_keys[0]
    assert fk.source == "orm"
    assert (fk.source_table, fk.source_column, fk.target_table, fk.target_column) == (
        "sales.orders",
        "customer_id",
        "sales.customers",
        "id",
    )

    room_kt = """\
package com.example.notes.data

import androidx.room.*

@Entity(tableName = "users")
data class UserEntity(
    @PrimaryKey(autoGenerate = true)
    val id: Long = 0,
    @ColumnInfo(name = "display_name")
    val displayName: String,
)

@Entity(
    tableName = "notes",
    foreignKeys = [
        ForeignKey(
            entity = UserEntity::class,
            parentColumns = ["id"],
            childColumns = ["user_id"],
            onDelete = ForeignKey.CASCADE
        )
    ],
    indices = [Index(value = ["user_id"])]
)
data class NoteEntity(
    @PrimaryKey
    val id: Long,
    @ColumnInfo(name = "user_id")
    val userId: Long,
    val title: String,
    val body: String? = null,
)
"""
    room_ext = extract_orm_text(room_kt, "app/src/main/java/com/example/notes/data/RoomEntities.kt")
    assert {"main.users", "main.notes"} <= set(room_ext.tables)
    users = room_ext.tables["main.users"]
    notes = room_ext.tables["main.notes"]
    assert users.source == "orm" and notes.source == "orm"
    assert users.get_column("display_name") is not None
    assert notes.get_column("user_id") is not None and notes.get_column("user_id").is_fk
    assert notes.get_column("body") is not None and notes.get_column("body").is_nullable
    assert not notes.get_column("title").is_nullable
    assert any(i.columns == ["user_id"] for i in notes.indexes)
    assert len(room_ext.foreign_keys) == 1
    rfk = room_ext.foreign_keys[0]
    assert rfk.source == "orm"
    assert (rfk.source_table, rfk.source_column, rfk.target_table, rfk.target_column, rfk.on_delete) == (
        "main.notes",
        "user_id",
        "main.users",
        "id",
        "CASCADE",
    )



def test_spring_annotation_inside_string_literal_is_not_a_route() -> None:
    from nexgraph_engine.indexing.routes.lang_jvm import extract_jvm_server_routes

    java = (
        "@RestController\n"
        '@RequestMapping("/api/users")\n'
        "public class UserController {\n"
        '    @GetMapping("/{id}")\n'
        "    public User get(@PathVariable Long id) { return null; }\n"
        '    String doc = "@DeleteMapping(\\"/fake\\")";\n'
        '    String esc = "say \\"hi\\" @PostMapping(\\"/also-fake\\")";\n'
        "}\n"
    )
    routes = extract_jvm_server_routes(java, "java")
    assert [(r.method, r.canon_path) for r in routes] == [("GET", "/api/users/{}")]
