"""Kiểm thử trích xuất lược đồ CSDL đa nguồn (SQL DDL + fallback, Prisma, ORM TS/Py/C#/Dart, SQLite, Postgres, merge & RB11/12/22)."""
from __future__ import annotations

import builtins
import os
import sqlite3
import textwrap
from pathlib import Path

import pytest

from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text, resolve_contained_path
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.indexing.db import sql_ddl
from nexgraph_engine.indexing.db.builder import build_database_schema, merge_extractions
from nexgraph_engine.indexing.db.orm_extractors import extract_orm_text, parse_prisma_texts
from nexgraph_engine.indexing.db.postgres_schema import introspect_postgres_schema, parse_postgres_introspect_rows
from nexgraph_engine.indexing.db.sql_ddl import extract_sql_files, parse_sql_text, sort_sql_files
from nexgraph_engine.indexing.db.sqlite_introspect import introspect_sqlite_file
from nexgraph_engine.indexing.index.discovery import discover, discover_sqlite_files, language_of
from nexgraph_engine.pipeline.legacy_refresh import refresh_project
from nexgraph_engine.storage.store.db_store import DbStore


def test_core_paths_blocks_traversal_symlink_and_oversize(tmp_path: Path):
    root = tmp_path / "repo"
    root.mkdir()
    ok = root / "schema.sql"
    ok.write_text("CREATE TABLE t (id int);", encoding="utf-8")
    outside = tmp_path / "secret.sql"
    outside.write_text("SECRET", encoding="utf-8")

    resolved, text = read_contained_text(root, "schema.sql", max_bytes=1024)
    assert resolved == ok.resolve() and "CREATE TABLE" in text

    with pytest.raises(UnsafeProjectPathError):
        resolve_contained_path(root, "../secret.sql")
    with pytest.raises(FileTooLargeError):
        read_contained_text(root, "schema.sql", max_bytes=5)

    link = root / "sym.sql"
    try:
        os.symlink(outside, link)
    except (OSError, NotImplementedError):
        pytest.skip("môi trường không cho tạo symlink")
    with pytest.raises(UnsafeProjectPathError):
        resolve_contained_path(root, "sym.sql")


def test_discovery_recognizes_prisma_and_sqlite_files(tmp_path: Path):
    root = tmp_path / "proj"
    (root / "prisma").mkdir(parents=True)
    (root / "prisma" / "schema.prisma").write_text("model User { id Int @id }", encoding="utf-8")
    (root / ".nexgraph").mkdir()
    # SQLite trong `.nexgraph/` phải bị loại khỏi discover_sqlite_files; tệp `.db` thật trong `data/` được nhận.
    open_graph_db(root / ".nexgraph" / "graph.db").close()
    (root / "data").mkdir()
    app_db = root / "data" / "app.sqlite"
    c = sqlite3.connect(app_db)
    c.execute("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)")
    c.commit()
    c.close()
    (root / "data" / "Thumbs.db").write_bytes(b"not a sqlite file" * 10)

    assert language_of("prisma/schema.prisma") == "prisma"
    discovered = {f.rel_path: f.language for f in discover(root)}
    assert discovered["prisma/schema.prisma"] == "prisma"
    assert discover_sqlite_files(root) == ["data/app.sqlite"]


def test_sql_ddl_migrations_ordering_alter_index_view_and_blocked_dll_fallback(tmp_path: Path, monkeypatch):
    root = tmp_path / "sql_repo"
    mig = root / "migrations"
    mig.mkdir(parents=True)
    (mig / "001_init.sql").write_text(
        """
        CREATE TABLE public.customers (
            id uuid PRIMARY KEY,
            email text NOT NULL UNIQUE,
            created_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE TABLE public.orders (
            id uuid PRIMARY KEY,
            customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE RESTRICT,
            total numeric(12,2) NOT NULL
        );
        """,
        encoding="utf-8",
    )
    (mig / "002_items_and_billing.sql").write_text(
        """
        CREATE TABLE public.order_items (
            id uuid PRIMARY KEY,
            order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
            qty integer NOT NULL
        );
        CREATE TABLE billing.invoices (
            id uuid PRIMARY KEY,
            order_id uuid NOT NULL
        );
        """,
        encoding="utf-8",
    )
    (mig / "010_alters_and_views.sql").write_text(
        """
        ALTER TABLE public.orders ADD COLUMN status text NOT NULL DEFAULT 'pending';
        ALTER TABLE billing.invoices
            ADD CONSTRAINT fk_invoices_order FOREIGN KEY (order_id) REFERENCES public.orders(id) ON DELETE RESTRICT;
        CREATE INDEX idx_orders_customer_id ON public.orders (customer_id);
        CREATE UNIQUE INDEX uq_invoices_order ON billing.invoices (order_id);
        CREATE VIEW public.active_orders AS SELECT id, customer_id, status FROM public.orders;
        COMMENT ON TABLE public.orders IS 'Bảng đơn hàng chính';
        """,
        encoding="utf-8",
    )

    rels = ["migrations/010_alters_and_views.sql", "migrations/002_items_and_billing.sql", "migrations/001_init.sql"]
    assert sort_sql_files(rels) == [
        "migrations/001_init.sql",
        "migrations/002_items_and_billing.sql",
        "migrations/010_alters_and_views.sql",
    ]

    # Chạy cả khi có tree_sitter_sql lẫn khi giả lập Windows Smart App Control chặn `_binding.pyd`.
    real_import = builtins.__import__
    for block_ts in (False, True):
        if block_ts:
            sql_ddl._sql_parser.cache_clear()

            def _blocked(name, *args, _orig=real_import, **kwargs):
                if name == "tree_sitter_sql":
                    raise ImportError("DLL load failed while importing _binding: An Application Control policy has blocked this file.")
                return _orig(name, *args, **kwargs)

            monkeypatch.setattr(builtins, "__import__", _blocked)
            assert sql_ddl._sql_parser() is None

        ext = extract_sql_files(root, rels)
        assert set(ext.tables) == {
            "public.customers",
            "public.orders",
            "public.order_items",
            "billing.invoices",
            "public.active_orders",
        }
        orders = ext.tables["public.orders"]
        assert orders.description == "Bảng đơn hàng chính"
        assert orders.get_column("status") is not None and not orders.get_column("status").is_nullable  # type: ignore[union-attr]
        assert any(i.name == "idx_orders_customer_id" and i.columns == ["customer_id"] for i in orders.indexes)
        assert ext.tables["public.active_orders"].kind == "view"

        fk_map = {(f.source_table, f.source_column): (f.target_table, f.target_column, f.on_delete) for f in ext.foreign_keys}
        assert fk_map[("public.orders", "customer_id")] == ("public.customers", "id", "RESTRICT")
        assert fk_map[("public.order_items", "order_id")] == ("public.orders", "id", "CASCADE")
        assert fk_map[("billing.invoices", "order_id")] == ("public.orders", "id", "RESTRICT")
    sql_ddl._sql_parser.cache_clear()


def test_prisma_multi_file_and_multi_schema():
    base = """
    enum Role { USER ADMIN }
    model Account {
      id    String @id @db.Uuid
      email String @unique
      role  Role   @default(USER)
      @@map("accounts")
      @@schema("auth")
    }
    """
    orders = """
    model Order {
      id        String  @id @db.Uuid
      accountId String  @map("account_id") @db.Uuid
      account   Account @relation(fields: [accountId], references: [id], onDelete: Cascade)
      total     Decimal @db.Decimal(12,2)
      @@index([accountId], map: "idx_orders_account")
      @@map("orders")
      @@schema("public")
    }
    """
    ext = parse_prisma_texts([("prisma/auth.prisma", base), ("prisma/orders.prisma", orders)])
    assert set(ext.tables) == {"auth.accounts", "public.orders"}
    ord_tbl = ext.tables["public.orders"]
    assert ord_tbl.get_column("account_id") is not None and ord_tbl.get_column("account_id").is_fk  # type: ignore[union-attr]
    assert ord_tbl.indexes[0].name == "idx_orders_account" and ord_tbl.indexes[0].columns == ["account_id"]
    assert len(ext.foreign_keys) == 1
    assert ext.foreign_keys[0].target_table == "auth.accounts"
    assert ext.foreign_keys[0].on_delete == "CASCADE"


def test_ts_js_orms_drizzle_typeorm_sequelize_knex_and_mongoose():
    drizzle_src = """
    const billing = pgSchema('billing')
    export const customers = pgTable('customers', {
      id: uuid('id').primaryKey(),
      email: text('email').notNull().unique(),
    })
    export const invoices = billing.table('invoices', {
      id: uuid('id').primaryKey(),
      customerId: uuid('customer_id').notNull().references(() => customers.id, { onDelete: 'cascade' }),
    }, (t) => ({ idxCust: index('idx_inv_cust').on(t.customerId) }))
    """
    d_ext = extract_orm_text(drizzle_src, "src/db/schema.ts")
    assert {"public.customers", "billing.invoices"} <= set(d_ext.tables)
    assert d_ext.foreign_keys[0].on_delete == "CASCADE"
    assert d_ext.tables["billing.invoices"].indexes[0].columns == ["customer_id"]

    typeorm_src = """
    @Entity({ name: 'users', schema: 'public' })
    export class User {
      @PrimaryGeneratedColumn('uuid')
      id: string;
      @Column({ unique: true })
      email: string;
    }
    @Entity('posts')
    @Index('idx_posts_author', ['author_id'])
    export class Post {
      @PrimaryGeneratedColumn('uuid')
      id: string;
      @ManyToOne(() => User, { onDelete: 'SET NULL' })
      @JoinColumn({ name: 'author_id' })
      author: User;
    }
    """
    t_ext = extract_orm_text(typeorm_src, "src/entities.ts")
    assert {"public.users", "public.posts"} <= set(t_ext.tables)
    assert t_ext.foreign_keys[0].on_delete == "SET NULL"

    seq_knex_src = """
    const Item = sequelize.define('Item', {
      id: { type: DataTypes.INTEGER, primaryKey: true },
      order_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'orders', key: 'id' }, onDelete: 'CASCADE' },
    }, { tableName: 'items' })
    knex.schema.createTable('orders', (table) => {
      table.increments('id')
      table.string('code').notNullable().unique()
      table.index(['code'], 'idx_orders_code')
    })
    """
    sk_ext = extract_orm_text(seq_knex_src, "src/migrations.js")
    assert {"public.items", "public.orders"} <= set(sk_ext.tables)
    assert sk_ext.foreign_keys[0].on_delete == "CASCADE"

    mongoose_src = """
    @Schema({ collection: 'workspaces' })
    export class Workspace {
      @Prop({ required: true, unique: true })
      slug: string;
    }
    const memberSchema = new Schema({
      workspaceId: { type: Schema.Types.ObjectId, ref: 'Workspace', required: true, index: true },
      role: { type: String, required: true },
    })
    export const Member = mongoose.model('Member', memberSchema, 'members')
    """
    m_ext = extract_orm_text(mongoose_src, "src/mongo.ts")
    assert m_ext.tables["mongo.workspaces"].kind == "collection"
    assert m_ext.tables["mongo.members"].kind == "collection"
    assert m_ext.tables["mongo.workspaces"].get_column("_id") is not None
    assert m_ext.foreign_keys[0].target_table == "mongo.workspaces"
    assert m_ext.foreign_keys[0].target_column == "_id"


def test_python_csharp_and_dart_orms():
    py_src = textwrap.dedent("""
    class User(Base):
        __tablename__ = "users"
        id = Column(Integer, primary_key=True)
        email = Column(String, unique=True, nullable=False)

    class Task(Base):
        __tablename__ = "tasks"
        __table_args__ = (Index("idx_tasks_user", "user_id"),)
        id: Mapped[int] = mapped_column(Integer, primary_key=True)
        user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)

    class Profile(models.Model):
        owner = models.ForeignKey(User, on_delete=models.SET_NULL, null=True)
        bio = models.TextField()

    def upgrade():
        op.create_table("audit_logs", sa.Column("id", sa.Integer(), primary_key=True), sa.Column("user_id", sa.Integer()))
        op.create_foreign_key("fk_audit_user", "audit_logs", "users", ["user_id"], ["id"], ondelete="RESTRICT")
    """)
    p_ext = extract_orm_text(py_src, "app/models.py")
    assert {"public.users", "public.tasks", "public.profile", "public.audit_logs"} <= set(p_ext.tables)
    on_dels = {(f.source_table, f.source_column): f.on_delete for f in p_ext.foreign_keys}
    assert on_dels[("public.tasks", "user_id")] == "CASCADE"
    assert on_dels[("public.profile", "owner_id")] == "SET NULL"
    assert on_dels[("public.audit_logs", "user_id")] == "RESTRICT"

    cs_src = """
    public class AppDbContext : DbContext {
      public DbSet<Customer> Customers { get; set; }
      public DbSet<Order> Orders { get; set; }
      protected override void OnModelCreating(ModelBuilder modelBuilder) {
        modelBuilder.Entity<Order>(e => {
          e.ToTable("orders", "sales");
          e.HasOne<Customer>(o => o.Customer).WithMany().HasForeignKey(o => o.CustomerId).OnDelete(DeleteBehavior.Cascade);
        });
      }
    }
    [Table("customers", Schema = "sales")]
    public class Customer { [Key] public Guid Id { get; set; } }
    public class Order { [Key] public Guid Id { get; set; } public Guid CustomerId { get; set; } }
    """
    c_ext = extract_orm_text(cs_src, "Data/AppDbContext.cs")
    assert {"sales.customers", "sales.orders"} <= set(c_ext.tables)
    assert c_ext.foreign_keys[0].on_delete == "CASCADE"

    dart_src = """
    class Users extends Table {
      IntColumn get id => integer().autoIncrement()();
      TextColumn get email => text().unique()();
    }
    class Notes extends Table {
      IntColumn get id => integer().autoIncrement()();
      IntColumn get userId => integer().references(Users, #id, onDelete: KeyAction.cascade)();
    }
    Future<void> initDb(Database db) async {
      await db.execute('''
        CREATE TABLE local_cache (
          key TEXT PRIMARY KEY,
          user_id INTEGER REFERENCES users(id) ON DELETE SET NULL
        );
      ''');
    }
    """
    dt_ext = extract_orm_text(dart_src, "lib/db/tables.dart")
    assert {"main.users", "main.notes", "main.local_cache"} <= set(dt_ext.tables)
    dart_fks = {(f.source_table, f.source_column): f.on_delete for f in dt_ext.foreign_keys}
    assert dart_fks[("main.notes", "user_id")] == "CASCADE"
    assert dart_fks[("main.local_cache", "user_id")] == "SET NULL"


def test_sqlite_introspect_and_postgres_row_parser(tmp_path: Path, monkeypatch):
    root = tmp_path / "sqlite_proj"
    root.mkdir()
    db_path = root / "sample.sqlite"
    conn = sqlite3.connect(db_path)
    conn.executescript(
        """
        CREATE TABLE parents (id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE);
        CREATE TABLE children (
            id INTEGER PRIMARY KEY,
            parent_id INTEGER NOT NULL REFERENCES parents(id) ON DELETE CASCADE
        );
        CREATE INDEX idx_children_parent ON children (parent_id);
        CREATE VIEW v_children AS SELECT id, parent_id FROM children;
        """
    )
    conn.close()

    ext = introspect_sqlite_file(root, "sample.sqlite")
    assert set(ext.tables) == {"main.parents", "main.children", "main.v_children"}
    assert ext.tables["main.v_children"].kind == "view"
    assert ext.foreign_keys[0].on_delete == "CASCADE"

    # Postgres pure row parser
    pg_ext = parse_postgres_introspect_rows(
        tables_rows=[("public", "users", "BASE TABLE"), ("billing", "invoices", "BASE TABLE")],
        columns_rows=[
            ("public", "users", "id", "uuid", "NO", None),
            ("billing", "invoices", "id", "uuid", "NO", None),
            ("billing", "invoices", "user_id", "uuid", "NO", None),
        ],
        pk_rows=[("public", "users", "id"), ("billing", "invoices", "id")],
        unique_rows=[],
        fk_rows=[("billing", "invoices", "user_id", "public", "users", "id", "fk_inv_user", "CASCADE", "NO ACTION")],
        index_rows=[("billing", "invoices", "idx_inv_user", "CREATE INDEX idx_inv_user ON billing.invoices (user_id)")],
    )
    assert set(pg_ext.tables) == {"public.users", "billing.invoices"}
    assert pg_ext.foreign_keys[0].on_delete == "CASCADE"

    # Thiếu cả `psycopg` và `pg8000` không làm crash
    real_import = builtins.__import__
    monkeypatch.setattr(
        builtins,
        "__import__",
        lambda name, *a, **k: (
            (_ for _ in ()).throw(ImportError(f"no {name}"))
            if name == "psycopg" or name == "pg8000" or name.startswith("pg8000.")
            else real_import(name, *a, **k)
        ),
    )
    empty_pg = introspect_postgres_schema("postgresql://localhost/test")
    assert empty_pg.tables == {}


def test_duplicate_table_merge_precedence_and_schema_conflict():
    sql_ext = parse_sql_text(
        "CREATE TABLE public.orders (id uuid PRIMARY KEY, total numeric(12,2) NOT NULL);",
        rel_path="db/schema.sql",
        source="sql",
    )
    orm_ext = extract_orm_text(
        textwrap.dedent("""
        class Order(Base):
            __tablename__ = "orders"
            id = Column(Integer, primary_key=True)
            total = Column(String, nullable=False)
            extra_col = Column(Text)
        """),
        "app/models.py",
    )
    merged = merge_extractions([orm_ext, sql_ext])
    assert list(merged.tables) == ["public.orders"]
    winner = merged.tables["public.orders"]
    assert winner.source == "sql"
    assert winner.model_name == "Order"
    assert len(winner.conflicts) == 1
    assert "sql vs orm" in winner.conflicts[0].detail


def test_full_index_and_incremental_refresh_populate_db_and_code_links(tmp_path: Path, index_project):
    root = tmp_path / "full_db_app"
    (root / "db").mkdir(parents=True)
    (root / "src").mkdir(parents=True)
    (root / "tests").mkdir(parents=True)

    (root / "db" / "001_schema.sql").write_text(
        """
        CREATE TABLE public.customers (
            id uuid PRIMARY KEY,
            email text NOT NULL UNIQUE
        );
        CREATE TABLE public.orders (
            id uuid PRIMARY KEY,
            customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE
        );
        """,
        encoding="utf-8",
    )
    (root / "src" / "order_repo.py").write_text(
        """
def list_orders(conn):
    return conn.execute("SELECT id, customer_id FROM orders").fetchall()

def create_order(conn, oid, cid):
    conn.execute("INSERT INTO orders (id, customer_id) VALUES (?, ?)", (oid, cid))
""",
        encoding="utf-8",
    )
    (root / "tests" / "test_order_repo.py").write_text(
        """
from src.order_repo import list_orders

def test_list_orders(conn):
    assert list_orders(conn) == []
""",
        encoding="utf-8",
    )

    store, res, _ = index_project(root)
    assert res.state == "hoan_tat"
    snap = DbStore(store.conn).load_snapshot()
    assert {t.full_name for t in snap.tables} == {"public.customers", "public.orders"}
    assert len(snap.foreign_keys) == 1 and snap.foreign_keys[0].on_delete == "CASCADE"

    # Kiểm tra RB11 / RB12 / RB22 toàn vẹn trên CSDL sau khi nối DB↔Code.
    assert store.conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    assert store.conn.execute("PRAGMA foreign_key_check").fetchall() == []
    refs = store.conn.execute(
        "SELECT c.loai_con, c.dong_bang_chung, ns.nhan FROM canh c"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " WHERE nd.loai_nut = 'table' AND nd.nhan = 'orders' AND c.loai_canh = 'REFERENCES'"
    ).fetchall()
    subtypes = {(r["loai_con"], r["nhan"]) for r in refs}
    assert ("reads_table", "list_orders") in subtypes
    assert ("writes_table", "create_order") in subtypes

    # Cập nhật tăng dần thêm bảng mới vào SQL -> `refresh_project` phải cập nhật `db_bang`.
    (root / "db" / "002_items.sql").write_text(
        "CREATE TABLE public.order_items (id uuid PRIMARY KEY, order_id uuid REFERENCES public.orders(id) ON DELETE CASCADE);",
        encoding="utf-8",
    )
    ref_res = refresh_project(store, root)
    assert ref_res.added == 1
    snap2 = DbStore(store.conn).load_snapshot()
    assert {t.full_name for t in snap2.tables} == {"public.customers", "public.orders", "public.order_items"}
    assert len(snap2.foreign_keys) == 2

    # Gọi build_database_schema trực tiếp lần nữa (idempotent, không trùng UNIQUE).
    summary = build_database_schema(store, root)
    assert summary.tables == 3 and summary.foreign_keys == 2
