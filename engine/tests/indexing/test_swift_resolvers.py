"""Kiểm thử bộ phân giải Swift (M5d): Vapor HTTP, SwiftData/CoreData/Fluent ORM, SwiftUI/UIKit & DB↔Code."""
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
from nexgraph_engine.indexing.routes import extract_client_http_calls, extract_server_http_routes
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore


def test_vapor_server_routes_groups_routecollection_and_swift_clients() -> None:
    routes_swift = """\
import Vapor

func routes(_ app: Application) throws {
    // app.get("ignored") { _ in "nope" }
    /*
       app.post("also-ignored") { _ in "nope" }
    */
    app.get("health") { req async -> String in
        "ok"
    }

    let api = app.grouped("api", "v1")
    api.get("users", use: listUsers)
    api.get("users", ":id", use: showUser)
    api.post("users", use: createUser)

    app.grouped("admin") { admin in
        admin.put("users", ":id", use: updateUser)
        admin.patch("users", ":id", "role", use: updateRole)
        admin.delete("users", ":id", use: deleteUser)
    }

    try api.register(collection: OrderController())
}
"""
    handlers = extract_server_http_routes("Sources/App/routes.swift", routes_swift, "swift")
    extracted = {(h.method, h.route_key, h.handler_owner, h.handler_name, h.framework) for h in handlers}
    assert {
        ("GET", "__route__GET__/health", None, None, "vapor"),
        ("GET", "__route__GET__/api/v1/users", None, "listUsers", "vapor"),
        ("GET", "__route__GET__/api/v1/users/{}", None, "showUser", "vapor"),
        ("POST", "__route__POST__/api/v1/users", None, "createUser", "vapor"),
        ("PUT", "__route__PUT__/admin/users/{}", None, "updateUser", "vapor"),
        ("PATCH", "__route__PATCH__/admin/users/{}/role", None, "updateRole", "vapor"),
        ("DELETE", "__route__DELETE__/admin/users/{}", None, "deleteUser", "vapor"),
    } <= extracted
    assert not any("ignored" in h.canon_path for h in handlers)

    controller_swift = """\
import Vapor

struct OrderController: RouteCollection {
    func boot(routes: RoutesBuilder) throws {
        let orders = routes.grouped("orders")
        orders.get(use: index)
        orders.post(use: create)
        orders.group(":orderID") { order in
            order.get(use: show)
            order.delete(use: remove)
        }
    }

    func index(req: Request) async throws -> [String] { [] }
    func create(req: Request) async throws -> String { "ok" }
    func show(req: Request) async throws -> String { "one" }
    func remove(req: Request) async throws -> HTTPStatus { .noContent }
}
"""
    ctrl_handlers = extract_server_http_routes("Sources/App/Controllers/OrderController.swift", controller_swift, "swift")
    assert {(h.method, h.route_key, h.handler_owner, h.handler_name, h.framework) for h in ctrl_handlers} == {
        ("GET", "__route__GET__/orders", "OrderController", "index", "vapor"),
        ("POST", "__route__POST__/orders", "OrderController", "create", "vapor"),
        ("GET", "__route__GET__/orders/{}", "OrderController", "show", "vapor"),
        ("DELETE", "__route__DELETE__/orders/{}", "OrderController", "remove", "vapor"),
    }

    client_swift = """\
import Foundation
import Alamofire

final class ApiClient {
    let baseURL = "https://api.example.com/api/v1"

    func loadUser(id: String) async throws {
        let url = URL(string: "\\(baseURL)/users/\\(id)")!
        _ = try await URLSession.shared.data(from: url)
    }

    func createOrder() async throws {
        var req = URLRequest(url: URL(string: "/api/v1/orders")!)
        req.httpMethod = "POST"
        _ = try await URLSession.shared.data(for: req)
    }

    func deleteOrder(id: String) {
        AF.request("/api/v1/orders/\\(id)", method: .delete)
    }
}
"""
    calls = extract_client_http_calls("Sources/App/ApiClient.swift", client_swift, "swift")
    assert {(c.method, c.route_key) for c in calls} == {
        ("GET", "__route__GET__/api/v1/users/{}"),
        ("POST", "__route__POST__/api/v1/orders"),
        ("DELETE", "__route__DELETE__/api/v1/orders/{}"),
    }


def test_swiftdata_coredata_fluent_and_xcdatamodeld_xxe_guard(tmp_path: Path) -> None:
    assert DB_ANALYZER_REVISION >= 5

    swiftdata_src = """\
import Foundation
import SwiftData

@Model
final class Customer {
    @Attribute(.unique) var email: String
    var name: String
    @Relationship(deleteRule: .cascade, inverse: \\Order.customer)
    var orders: [Order] = []

    init(email: String, name: String) {
        self.email = email
        self.name = name
    }
}

@Model
final class Order {
    var id: UUID
    var total: Double
    var note: String?
    var customer: Customer?

    init(id: UUID = UUID(), total: Double, customer: Customer? = nil) {
        self.id = id
        self.total = total
        self.customer = customer
    }
}
"""
    sd_ext = extract_orm_text(swiftdata_src, "Models/StoreModels.swift")
    assert {"main.customer", "main.order"} <= set(sd_ext.tables)
    cust_tbl = sd_ext.tables["main.customer"]
    assert cust_tbl.source == "orm"
    assert cust_tbl.model_name == "Customer"
    email_col = cust_tbl.get_column("email")
    assert email_col is not None and email_col.is_unique and not email_col.is_nullable
    assert any(i.columns == ["email"] and i.is_unique for i in cust_tbl.indexes)

    ord_tbl = sd_ext.tables["main.order"]
    assert ord_tbl.source == "orm"
    assert ord_tbl.get_column("id") is not None and ord_tbl.get_column("id").is_pk
    assert ord_tbl.get_column("note") is not None and ord_tbl.get_column("note").is_nullable
    cust_fk_col = ord_tbl.get_column("customer_id")
    assert cust_fk_col is not None and cust_fk_col.is_fk
    assert any(
        f.source_table == "main.order"
        and f.source_column == "customer_id"
        and f.target_table == "main.customer"
        and f.on_delete == "CASCADE"
        and f.source == "orm"
        for f in sd_ext.foreign_keys
    )

    fluent_src = """\
import Fluent
import Vapor

final class Account: Model, Content {
    static let schema = "accounts"

    @ID(key: .id)
    var id: UUID?

    @Field(key: "email")
    var email: String

    @OptionalField(key: "bio")
    var bio: String?

    @Timestamp(key: "created_at", on: .create)
    var createdAt: Date?
}

final class Invoice: Model, Content {
    static let schema = "invoices"

    @ID(key: .id)
    var id: UUID?

    @Parent(key: "account_id")
    var account: Account

    @Field(key: "amount")
    var amount: Double
}
"""
    fl_ext = extract_orm_text(fluent_src, "Sources/App/Models/Billing.swift")
    assert {"public.accounts", "public.invoices"} <= set(fl_ext.tables)
    acc_tbl = fl_ext.tables["public.accounts"]
    assert acc_tbl.source == "orm"
    assert acc_tbl.get_column("id") is not None and acc_tbl.get_column("id").is_pk
    assert acc_tbl.get_column("email") is not None and not acc_tbl.get_column("email").is_nullable
    assert acc_tbl.get_column("bio") is not None and acc_tbl.get_column("bio").is_nullable
    inv_tbl = fl_ext.tables["public.invoices"]
    assert inv_tbl.source == "orm"
    assert inv_tbl.get_column("account_id") is not None and inv_tbl.get_column("account_id").is_fk
    assert any(
        f.source_table == "public.invoices"
        and f.source_column == "account_id"
        and f.target_table == "public.accounts"
        and f.target_column == "id"
        and f.source == "orm"
        for f in fl_ext.foreign_keys
    )

    coredata_swift = """\
import CoreData

@objc(NoteEntity)
public class NoteEntity: NSManagedObject {
    @NSManaged public var title: String?
    @NSManaged public var createdAt: Date?
    @NSManaged public var folder: FolderEntity?
}

@objc(FolderEntity)
public class FolderEntity: NSManagedObject {
    @NSManaged public var name: String
    @NSManaged public var notes: NSSet?
}
"""
    cd_ext = extract_orm_text(coredata_swift, "CoreData/NoteEntity.swift")
    assert {"main.note_entity", "main.folder_entity"} <= set(cd_ext.tables)
    assert cd_ext.tables["main.note_entity"].source == "orm"
    assert cd_ext.tables["main.note_entity"].get_column("folder_id") is not None
    assert cd_ext.tables["main.note_entity"].get_column("folder_id").is_fk
    assert any(
        f.source_table == "main.note_entity"
        and f.target_table == "main.folder_entity"
        and f.source == "orm"
        for f in cd_ext.foreign_keys
    )

    # CoreData .xcdatamodeld XML + XXE guard
    model_dir = tmp_path / "AppModel.xcdatamodeld" / "AppModel.xcdatamodel"
    model_dir.mkdir(parents=True)
    contents_rel = "AppModel.xcdatamodeld/AppModel.xcdatamodel/contents"
    (model_dir / "contents").write_text(
        """\
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<model type="com.apple.IDECoreDataModeler.DataModel" documentVersion="1.0">
    <entity name="UserProfile" representedClassName="UserProfile" syncable="YES">
        <attribute name="email" optional="NO" attributeType="String"/>
        <attribute name="age" optional="YES" attributeType="Integer 32"/>
        <uniquenessConstraints>
            <uniquenessConstraint>
                <constraint value="email"/>
            </uniquenessConstraint>
        </uniquenessConstraints>
    </entity>
    <entity name="TaskItem" representedClassName="TaskItem" syncable="YES">
        <attribute name="title" optional="NO" attributeType="String"/>
        <relationship name="assignee" optional="YES" maxCount="1" deletionRule="Cascade" destinationEntity="UserProfile"/>
    </entity>
</model>
""",
        encoding="utf-8",
    )
    xxe_dir = tmp_path / "Evil.xcdatamodeld" / "Evil.xcdatamodel"
    xxe_dir.mkdir(parents=True)
    xxe_rel = "Evil.xcdatamodeld/Evil.xcdatamodel/contents"
    (xxe_dir / "contents").write_text(
        """\
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE foo [
  <!ENTITY xxe SYSTEM "file:///etc/passwd">
]>
<model><entity name="Pwned"><attribute name="secret" attributeType="String" defaultValueString="&xxe;"/></entity></model>
""",
        encoding="utf-8",
    )
    xml_ext = extract_orm_files(tmp_path, [contents_rel, xxe_rel])
    assert {"main.user_profile", "main.task_item"} <= set(xml_ext.tables)
    assert "main.pwned" not in xml_ext.tables
    up_tbl = xml_ext.tables["main.user_profile"]
    assert up_tbl.source == "orm"
    assert up_tbl.get_column("email") is not None and up_tbl.get_column("email").is_unique
    assert any(
        f.source_table == "main.task_item"
        and f.source_column == "assignee_id"
        and f.target_table == "main.user_profile"
        and f.on_delete == "CASCADE"
        and f.source == "orm"
        for f in xml_ext.foreign_keys
    )

    assert classify_write_ops_for_table("modelContext.insert(order)", "order") == ("C",)
    assert classify_write_ops_for_table("modelContext.delete(order)", "order") == ("D",)
    assert classify_write_ops_for_table("order.create(on: req.db)", "order") == ("C",)
    assert classify_write_ops_for_table("order.update(on: req.db)", "order") == ("U",)
    assert classify_write_ops_for_table("order.delete(on: req.db)", "order") == ("D",)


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


def test_swift_full_pipeline_vapor_fluent_swiftdata_coredata_swiftui_and_uikit(tmp_path: Path) -> None:
    root = tmp_path / "swift_app"
    (root / "Sources" / "Server" / "Models").mkdir(parents=True)
    (root / "Sources" / "Server" / "Controllers").mkdir(parents=True)
    (root / "Sources" / "Mobile" / "Models").mkdir(parents=True)
    (root / "Sources" / "Mobile" / "AppModel.xcdatamodeld" / "AppModel.xcdatamodel").mkdir(parents=True)
    (root / "Sources" / "Mobile" / "Views").mkdir(parents=True)
    (root / "Sources" / "Mobile" / "UIKit").mkdir(parents=True)

    (root / "Package.swift").write_text(
        '// swift-tools-version:5.9\nimport PackageDescription\nlet package = Package(name: "ShopSwift")\n',
        encoding="utf-8",
    )

    (root / "Sources" / "Server" / "Models" / "Product.swift").write_text(
        """\
import Fluent
import Vapor

final class Product: Model, Content {
    static let schema = "products"

    @ID(key: .id)
    var id: UUID?

    @Field(key: "title")
    var title: String

    @Field(key: "price")
    var price: Double
}
""",
        encoding="utf-8",
    )

    (root / "Sources" / "Server" / "Controllers" / "ProductController.swift").write_text(
        """\
import Fluent
import Vapor

struct ProductController: RouteCollection {
    func boot(routes: RoutesBuilder) throws {
        let products = routes.grouped("api", "products")
        products.get(use: listProducts)
        products.post(use: createProduct)
    }

    func listProducts(req: Request) async throws -> [Product] {
        try await Product.query(on: req.db).all()
    }

    func createProduct(req: Request) async throws -> Product {
        let item = Product()
        try await item.save(on: req.db)
        return item
    }
}
""",
        encoding="utf-8",
    )

    (root / "Sources" / "Mobile" / "Models" / "LocalCart.swift").write_text(
        """\
import Foundation
import SwiftData

@Model
final class LocalCartItem {
    @Attribute(.unique) var sku: String
    var quantity: Int

    init(sku: String, quantity: Int) {
        self.sku = sku
        self.quantity = quantity
    }
}

final class CartService {
    func addItem(modelContext: ModelContext) {
        let item = LocalCartItem(sku: "SKU-1", quantity: 1)
        modelContext.insert(item)
    }

    func listItems(modelContext: ModelContext) throws -> [LocalCartItem] {
        let descriptor = FetchDescriptor<LocalCartItem>()
        return try modelContext.fetch(descriptor)
    }
}
""",
        encoding="utf-8",
    )

    (root / "Sources" / "Mobile" / "AppModel.xcdatamodeld" / "AppModel.xcdatamodel" / "contents").write_text(
        """\
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<model type="com.apple.IDECoreDataModeler.DataModel" documentVersion="1.0">
    <entity name="SavedSearch" representedClassName="SavedSearch" syncable="YES">
        <attribute name="term" optional="NO" attributeType="String"/>
    </entity>
</model>
""",
        encoding="utf-8",
    )

    (root / "Sources" / "Mobile" / "Models" / "SavedSearch+CoreData.swift").write_text(
        """\
import CoreData
import Foundation

@objc(SavedSearch)
public class SavedSearch: NSManagedObject {
    @NSManaged public var term: String?
}

final class SearchRepository {
    func recentSearches(context: NSManagedObjectContext) throws -> [SavedSearch] {
        let req = NSFetchRequest<SavedSearch>(entityName: "SavedSearch")
        return try context.fetch(req)
    }

    func saveTerm(_ term: String, context: NSManagedObjectContext) {
        let row = SavedSearch(context: context)
        row.term = term
    }
}

final class ProductApiClient {
    func fetchProducts() async throws {
        _ = try await URLSession.shared.data(from: URL(string: "/api/products")!)
    }
}
""",
        encoding="utf-8",
    )

    (root / "Sources" / "Mobile" / "Views" / "ShopViews.swift").write_text(
        """\
import SwiftUI

struct ProductBadgeView: View {
    var body: some View {
        Text("Badge")
    }
}

struct ShopHomeView: View {
    @State private var showCart = false

    var body: some View {
        NavigationStack {
            VStack {
                ProductBadgeView()
                NavigationLink("Detail") {
                    ProductDetailView()
                }
            }
            .navigationDestination(for: String.self) { _ in
                CheckoutView()
            }
            .sheet(isPresented: $showCart) {
                CartSheetView()
            }
        }
    }
}

struct ProductDetailView: View {
    var body: some View { Text("Detail") }
}

struct CheckoutView: View {
    var body: some View { Text("Checkout") }
}

struct CartSheetView: View {
    var body: some View { Text("Cart") }
}
""",
        encoding="utf-8",
    )

    (root / "Sources" / "Mobile" / "UIKit" / "LegacyControllers.swift").write_text(
        """\
import UIKit

final class LegacyOrdersViewController: UIViewController {
    func openSummary() {
        performSegue(withIdentifier: "ShowOrderSummary", sender: self)
    }

    func pushSettings() {
        let vc = LegacySettingsViewController()
        navigationController?.pushViewController(vc, animated: true)
    }

    func presentHelp() {
        present(LegacyHelpViewController(), animated: true)
    }

    override func prepare(for segue: UIStoryboardSegue, sender: Any?) {
        if segue.identifier == "ShowOrderSummary" {
            _ = segue.destination as? OrderSummaryViewController
        }
    }
}

final class OrderSummaryViewController: UIViewController {}
final class LegacySettingsViewController: UIViewController {}
final class LegacyHelpViewController: UIViewController {}
""",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "swift.db")
    store = GraphStore(conn)
    try:
        store.init_project("swift_shop", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat"
        _assert_all_rb_invariants(conn)

        ov = build_overview(store, root, project_id="swift_shop")
        assert ov["metrics"]["routes"] >= 2
        assert ov["metrics"]["tables"] >= 3
        assert ov["metrics"]["screens"] >= 7

        routes_data = list_routes(store, root)
        route_pairs = {(r["method"], r["path"]) for r in routes_data["routes"]}
        assert {("GET", "/api/products"), ("POST", "/api/products")} <= route_pairs
        get_products = next(r for r in routes_data["routes"] if r["method"] == "GET" and r["path"] == "/api/products")
        assert get_products["controller_or_module"] == "ProductController"
        assert get_products["clients"]
        assert any(t["full_name"] == "public.products" for t in get_products["tables_touched"])
        seq = route_sequence(store, root, get_products["id"], full=True)
        assert seq is not None
        assert "db:public.products" in seq["detail"]["flow"]["tables"]

        db_schema = get_db_schema(store, root)
        assert db_schema["status"] == "ready"
        assert db_schema["analyzer"]["current"] == DB_ANALYZER_REVISION
        assert DB_ANALYZER_REVISION >= 5
        tbl_names = {t["full_name"] for t in db_schema["tables"]}
        assert {"public.products", "main.local_cart_item", "main.saved_search"} <= tbl_names
        assert all(t["source"] == "orm" for t in db_schema["tables"])

        prod_usage = get_table_usage(store, root, "public.products")
        assert prod_usage is not None
        assert prod_usage["orm_models"]
        assert prod_usage["readers"] and prod_usage["writers"]

        cart_usage = get_table_usage(store, root, "main.local_cart_item")
        assert cart_usage is not None
        assert cart_usage["orm_models"]
        assert cart_usage["readers"] and cart_usage["writers"]

        search_usage = get_table_usage(store, root, "main.saved_search")
        assert search_usage is not None
        assert search_usage["orm_models"]
        assert search_usage["readers"] and search_usage["writers"]

        screens_data = list_screens(store, root)
        screen_names = {s["name"] for s in screens_data["screens"]}
        assert {
            "ShopHomeView",
            "ProductDetailView",
            "CheckoutView",
            "CartSheetView",
            "LegacyOrdersViewController",
            "OrderSummaryViewController",
            "LegacySettingsViewController",
            "LegacyHelpViewController",
        } <= screen_names

        tree_data = component_tree(store, root)
        comp_names = {c["name"] for c in tree_data["flat_items"]}
        assert {"ShopHomeView", "ProductBadgeView"} <= comp_names

        nav_edges = conn.execute(
            "SELECT ns.nhan, nt.nhan, c.loai_con FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " JOIN nut nt ON nt.ma_nut = c.ma_nut_dich"
            " WHERE c.loai_canh = 'NAVIGATES_TO'"
        ).fetchall()
        nav_pairs = {(str(r[0]), str(r[1])) for r in nav_edges}
        assert ("ShopHomeView", "ProductDetailView") in nav_pairs
        assert ("ShopHomeView", "CheckoutView") in nav_pairs
        assert ("ShopHomeView", "CartSheetView") in nav_pairs
        assert ("LegacyOrdersViewController", "OrderSummaryViewController") in nav_pairs
        assert ("LegacyOrdersViewController", "LegacySettingsViewController") in nav_pairs
        assert ("LegacyOrdersViewController", "LegacyHelpViewController") in nav_pairs
    finally:
        conn.close()


def test_swift_resolver_unicode_symlink_safety_and_idempotency(tmp_path: Path) -> None:
    proj = tmp_path / "Dự án Swift"
    src_dir = proj / "Sources" / "App"
    model_dir = proj / "Sources" / "App" / "Core.xcdatamodeld" / "Core.xcdatamodel"
    src_dir.mkdir(parents=True)
    model_dir.mkdir(parents=True)

    outside_swift = tmp_path / "SecretSwift.swift"
    outside_swift.write_text(
        "@Model final class SecretItem { var token: String = \"x\" }\nstruct SecretScreen: View { var body: some View { Text(\"s\") } }\n",
        encoding="utf-8",
    )
    outside_xml = tmp_path / "outside_contents"
    outside_xml.write_text('<model><entity name="OutsideEntity"><attribute name="x" attributeType="String"/></entity></model>', encoding="utf-8")

    (src_dir / "DonHang.swift").write_text(
        """\
import SwiftData
import SwiftUI
import Vapor

@Model
final class DonHang {
    var maDon: String
    init(maDon: String) { self.maDon = maDon }
}

func routes(_ app: Application) {
    app.get("don-hang") { _ in "ok" }
}

struct DonHangView: View {
    var body: some View {
        NavigationStack {
            NavigationLink("Chi tiet") { ChiTietDonView() }
        }
    }
}

struct ChiTietDonView: View {
    var body: some View { Text("Chi tiet") }
}
""",
        encoding="utf-8",
    )

    with contextlib.suppress(OSError):
        (src_dir / "SymSecret.swift").symlink_to(outside_swift)
    with contextlib.suppress(OSError):
        (model_dir / "contents").symlink_to(outside_xml)

    conn1 = open_graph_db(tmp_path / "s1.db")
    store1 = GraphStore(conn1)
    conn2 = open_graph_db(tmp_path / "s2.db")
    store2 = GraphStore(conn2)
    try:
        store1.init_project("unicode_swift", has_git=False)
        res1 = Indexer(store1, proj, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res1.state == "hoan_tat"
        _assert_all_rb_invariants(conn1)

        db_schema = get_db_schema(store1, proj)
        tbl_names = {t["full_name"] for t in db_schema["tables"]}
        assert "main.don_hang" in tbl_names
        assert "main.secret_item" not in tbl_names
        assert "main.outside_entity" not in tbl_names

        screen_names = {s["name"] for s in list_screens(store1, proj)["screens"]}
        assert {"DonHangView", "ChiTietDonView"} <= screen_names
        assert "SecretScreen" not in screen_names

        route_paths = {r["path"] for r in list_routes(store1, proj)["routes"]}
        assert "/don-hang" in route_paths

        store2.init_project("unicode_swift", has_git=False)
        Indexer(store2, proj, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert compute_snapshot_hash(conn1) == compute_snapshot_hash(conn2)
    finally:
        conn1.close()
        conn2.close()




def test_vapor_parameter_reads_are_not_routes() -> None:
    """`req.parameters.get("id")` / `request.query.get(...)` không có handler ⇒ không phải route Vapor."""
    src = """\
import Vapor

struct TodoController: RouteCollection {
    func boot(routes: RoutesBuilder) throws {
        let todos = routes.grouped("todos")
        todos.get(use: index)
        todos.group(":todoID") { todo in
            todo.delete(use: delete)
        }
    }

    func delete(req: Request) async throws -> HTTPStatus {
        guard let id = req.parameters.get("todoID") else { throw Abort(.badRequest) }
        let slug = request.parameters.get("slug")
        _ = (id, slug)
        return .noContent
    }
}
"""
    got = {(r.method, r.canon_path) for r in extract_server_http_routes("Sources/App/TodoController.swift", src, "swift")}
    assert got == {("GET", "/todos"), ("DELETE", "/todos/{}")}


def test_swift_static_route_table_with_middlewares() -> None:
    """Bảng route tĩnh `.init(method:, paths:, closure:, middlewares:)` truyền vào hàm đăng ký tự viết."""
    src = """\
import Domain

public func applicationMain() throws {
    let users = UsersController()
    let auth = AuthenticateMiddleware()
    useCase.routing(collections: [
        .init(method: .post, paths: ["users", "login"], closure: users.login ),
        .init(method: .get, paths: ["profiles", ":username"], closure: users.profile, middlewares: [auth] ),
        // .init(method: .delete, paths: ["legacy"], closure: users.legacy ),
    ])
    let label = ".init(method: .get, paths: [\\"fake\\"], closure: users.fake)"
}
"""
    got = {
        (r.method, r.canon_path, r.handler_owner, r.handler_name, r.middlewares)
        for r in extract_server_http_routes("Sources/App/Main.swift", src, "swift")
    }
    assert got == {
        ("POST", "/users/login", "UsersController", "login", ()),
        ("GET", "/profiles/{}", "UsersController", "profile", ("AuthenticateMiddleware",)),
    }
