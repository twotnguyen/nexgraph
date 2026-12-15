"""Liên kết DB↔Code cho mẫu "dịch vụ nền dùng chung" của NestJS/Prisma: tên model nằm ở khai báo lớp, không ở chỗ gọi."""
from __future__ import annotations

from pathlib import Path

SCHEMA_SQL = """
CREATE TABLE "public"."CartItem" (
    "id" TEXT PRIMARY KEY
);
CREATE TABLE "public"."Cart" (
    "id" TEXT PRIMARY KEY
);
CREATE TABLE "public"."product_variants" (
    "id" TEXT PRIMARY KEY
);
CREATE TABLE "public"."Vendor" (
    "id" TEXT PRIMARY KEY
);
CREATE TABLE "public"."Promotion" (
    "id" TEXT PRIMARY KEY
);
"""

# Lớp nền đúng như dự án mẫu: hai getter trả về delegate bằng `[this.model]`, còn `model` là chuỗi khoá.
BASE_TS = """\
import { PrismaClient } from '@prisma/client';

export class PrismaBaseService<K extends keyof PrismaClient> {
  constructor(
    protected prismaService: PrismaService,
    private readonly model: K,
  ) {}

  protected get client(): PrismaClient[K] {
    return this.prismaService[this.model]; // (this.client)
  }

  protected get extended(): ExtendedClient[K] {
    return this.prismaService.extended[this.model];
  }
}
"""

CART_ITEMS_TS = """\
import { PrismaBaseService } from '../base';

@Injectable()
export class CartItemsService
  extends PrismaBaseService<'cartItem'>
  implements Options<CartItem>
{
  constructor(
    public prismaService: PrismaService,
    private queryUtil: QueryUtilService,
  ) {
    super(prismaService, 'cartItem');
  }

  get client() {
    return super.client;
  }

  async find(where: any) {
    return this.client.findUnique({ where });
  }

  async upsertOne(where: any) {
    return this.client.upsert({ where, create: {}, update: {} });
  }

  async remove(where: any) {
    return this.client.delete({ where });
  }

  async list() {
    return this.extended.findMany({});
  }

  async chained() {
    return this.client
      .updateMany({ data: {} });
  }

  async other() {
    return this.prismaService.cart.count({});
  }
}
"""


def _line(text: str, snippet: str) -> int:
    """Số dòng (từ 1) của dòng đầu tiên chứa `snippet`."""
    return next(i for i, row in enumerate(text.splitlines(), 1) if snippet in row)


def _refs(store, table_label: str) -> set[tuple[str, str, int]]:
    rows = store.conn.execute(
        "SELECT c.loai_con, ns.nhan, c.dong_bang_chung FROM canh c"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " WHERE nd.loai_nut = 'table' AND nd.nhan = ? AND c.loai_canh = 'REFERENCES'"
        " AND c.loai_con IN ('reads_table', 'writes_table', 'migrates_table')",
        (table_label,),
    ).fetchall()
    return {(r["loai_con"], r["nhan"], r["dong_bang_chung"]) for r in rows}


def _refs_by_file(store, table_label: str) -> set[tuple[str, str, str, int]]:
    rows = store.conn.execute(
        "SELECT c.loai_con, ns.nhan, t.duong_dan_tuong_doi, c.dong_bang_chung FROM canh c"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN tep t ON t.ma_tep = ns.ma_tep"
        " WHERE nd.loai_nut = 'table' AND nd.nhan = ? AND c.loai_canh = 'REFERENCES'"
        " AND c.loai_con IN ('reads_table', 'writes_table', 'migrates_table')",
        (table_label,),
    ).fetchall()
    return {(r["loai_con"], r["nhan"], r["duong_dan_tuong_doi"], r["dong_bang_chung"]) for r in rows}


def _scores(store, table_label: str) -> set[tuple[str, float]]:
    rows = store.conn.execute(
        "SELECT c.muc_tin_cay, c.diem_tin_cay FROM canh c JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " WHERE nd.loai_nut = 'table' AND nd.nhan = ? AND c.loai_canh = 'REFERENCES'"
        " AND c.loai_con IN ('reads_table', 'writes_table')",
        (table_label,),
    ).fetchall()
    return {(r["muc_tin_cay"], r["diem_tin_cay"]) for r in rows}


def _build(tmp_path: Path, index_project, files: dict[str, str]):
    root = tmp_path / "app"
    (root / "db").mkdir(parents=True)
    (root / "src").mkdir(parents=True)
    (root / "db" / "001_schema.sql").write_text(SCHEMA_SQL, encoding="utf-8")
    for rel, text in files.items():
        (root / rel).write_text(text, encoding="utf-8")
    store, res, _ = index_project(root)
    assert res.state == "hoan_tat"
    return store


# ---- khớp --------------------------------------------------------------------------------------------------------


def test_shared_base_service_links_this_client_calls_to_the_declared_model(tmp_path: Path, index_project):
    store = _build(tmp_path, index_project, {"src/base.ts": BASE_TS, "src/cart-items.service.ts": CART_ITEMS_TS})

    # `'cartItem'` (chữ thường đầu) ứng với bảng `CartItem`; cả getter `client` lẫn `extended` của lớp nền đều được nhận.
    assert _refs(store, "CartItem") == {
        ("reads_table", "find", _line(CART_ITEMS_TS, "this.client.findUnique(")),
        ("writes_table", "upsertOne", _line(CART_ITEMS_TS, "this.client.upsert(")),
        ("writes_table", "remove", _line(CART_ITEMS_TS, "this.client.delete(")),
        ("reads_table", "list", _line(CART_ITEMS_TS, "this.extended.findMany(")),
        # `this.client` xuống dòng, `.updateMany(` ở dòng sau.
        ("writes_table", "chained", _line(CART_ITEMS_TS, ".updateMany(")),
    }
    # `this.prismaService.cart.count(` vẫn đi đường truy cập trực tiếp, không bị luật mới ăn mất.
    assert ("reads_table", "other", _line(CART_ITEMS_TS, "this.prismaService.cart.count(")) in _refs(store, "Cart")
    # Chỉ có các cạnh của lớp đó; lớp nền không sinh cạnh nào.
    assert not any(label == "PrismaBaseService" for _, label, _ in _refs(store, "CartItem"))


def test_shared_base_edges_are_inferred_and_weaker_than_direct_matches(tmp_path: Path, index_project):
    store = _build(tmp_path, index_project, {"src/base.ts": BASE_TS, "src/cart-items.service.ts": CART_ITEMS_TS})

    # Suy luận gián tiếp: INFERRED và dưới ngưỡng "chắc chắn" 0,8 của khớp trực tiếp (hiện dấu `~` ở màn hình).
    assert {conf for conf, _ in _scores(store, "CartItem")} == {"INFERRED"}
    assert {score for _, score in _scores(store, "CartItem")} == {0.6}
    assert {score for _, score in _scores(store, "Cart")} == {0.8}


def test_model_declared_only_by_super_second_argument(tmp_path: Path, index_project):
    carts = (
        "export class CartsService extends PrismaBaseService {\n"
        "  constructor(prismaService: PrismaService) {\n"
        "    super(prismaService, \"Cart\");\n"  # chữ hoa đầu, nháy kép
        "  }\n"
        "  total() {\n"
        "    return this.client.count({});\n"
        "  }\n"
        "}\n"
    )
    store = _build(tmp_path, index_project, {"src/base.ts": BASE_TS, "src/carts.service.ts": carts})

    assert _refs(store, "Cart") == {("reads_table", "total", 6)}


def test_model_name_maps_to_snake_case_plural_table(tmp_path: Path, index_project):
    variants = (
        "export class VariantsService extends PrismaBaseService<'productVariant'> {\n"
        "  constructor(p: PrismaService) { super(p, 'productVariant'); }\n"
        "  drop(id: string) {\n"
        "    return this.client.deleteMany({ where: { id } });\n"
        "  }\n"
        "}\n"
    )
    store = _build(tmp_path, index_project, {"src/base.ts": BASE_TS, "src/variants.service.ts": variants})

    assert _refs(store, "product_variants") == {("writes_table", "drop", 4)}


def test_external_base_class_falls_back_to_common_accessor_names_with_lower_confidence(tmp_path: Path, index_project):
    vendors = (
        "import { PrismaCrudService } from 'nestjs-prisma-crud';\n"
        "export class VendorsService extends PrismaCrudService<'vendor'> {\n"
        "  list() {\n"
        "    return this.client.findMany({});\n"
        "  }\n"
        "  other() {\n"
        "    return this.extended.findMany({});\n"  # không thấy lớp nền nên không biết `extended` là gì
        "  }\n"
        "}\n"
    )
    store = _build(tmp_path, index_project, {"src/vendors.service.ts": vendors})

    assert _refs(store, "Vendor") == {("reads_table", "list", 4)}
    assert _scores(store, "Vendor") == {("INFERRED", 0.5)}


def test_base_class_chain_is_followed(tmp_path: Path, index_project):
    mid = "export abstract class AuditedService<K> extends PrismaBaseService<K> {}\n"
    promos = (
        "export class PromotionsService extends AuditedService<'promotion'> {\n"
        "  all() {\n"
        "    return this.client.findMany({});\n"
        "  }\n"
        "}\n"
    )
    store = _build(
        tmp_path,
        index_project,
        {"src/base.ts": BASE_TS, "src/audited.ts": mid, "src/promotions.service.ts": promos},
    )

    assert _refs(store, "Promotion") == {("reads_table", "all", 3)}


# ---- không khớp --------------------------------------------------------------------------------------------------


def test_class_without_shared_base_is_not_linked(tmp_path: Path, index_project):
    gateway = (
        "export class CartGateway {\n"
        "  constructor(private readonly client: HttpClient) {}\n"
        "  remove(id: string) {\n"
        "    return this.client.delete(`/carts/${id}`);\n"
        "  }\n"
        "}\n"
        "export class Cache {\n"
        "  private client = createClient();\n"
        "  drop() { return this.client.delete('cart'); }\n"
        "}\n"
    )
    store = _build(tmp_path, index_project, {"src/base.ts": BASE_TS, "src/gateway.ts": gateway})

    for label in ("CartItem", "Cart", "Vendor", "Promotion", "product_variants"):
        assert _refs(store, label) == set(), label


def test_class_outside_the_declaring_class_does_not_inherit_the_model(tmp_path: Path, index_project):
    mixed = (
        "export class VendorsService extends PrismaBaseService<'vendor'> {\n"
        "  list() { return this.client.findMany({}); }\n"
        "}\n"
        "export class Other {\n"
        "  go() { return this.client.findMany({}); }\n"
        "}\n"
    )
    store = _build(tmp_path, index_project, {"src/base.ts": BASE_TS, "src/mixed.ts": mixed})

    assert _refs(store, "Vendor") == {("reads_table", "list", 2)}


def test_this_client_owned_by_the_class_itself_is_not_the_delegate(tmp_path: Path, index_project):
    own_param = (
        "export class CartItemsService extends PrismaBaseService<'cartItem'> {\n"
        "  constructor(prismaService: PrismaService, private readonly client: HttpClient) {\n"
        "    super(prismaService, 'cartItem');\n"
        "  }\n"
        "  push() { return this.client.delete('x'); }\n"
        "}\n"
    )
    own_assign = (
        "export class CartsService extends PrismaBaseService<'cart'> {\n"
        "  constructor(prismaService: PrismaService) {\n"
        "    super(prismaService, 'cart');\n"
        "    this.client = createHttp();\n"
        "  }\n"
        "  push() { return this.client.delete('x'); }\n"
        "}\n"
    )
    store = _build(
        tmp_path,
        index_project,
        {"src/base.ts": BASE_TS, "src/a.service.ts": own_param, "src/b.service.ts": own_assign},
    )

    assert _refs(store, "CartItem") == set()
    assert _refs(store, "Cart") == set()


def test_base_class_in_project_without_delegate_getter_is_not_guessed(tmp_path: Path, index_project):
    http_base = (
        "export class HttpBase<K extends string> {\n"
        "  protected client = axios.create();\n"
        "  constructor(private readonly resource: K) {}\n"
        "}\n"
    )
    vendors = (
        "export class VendorApi extends HttpBase<'vendor'> {\n"
        "  remove() { return this.client.delete('/vendors/1'); }\n"
        "}\n"
    )
    store = _build(tmp_path, index_project, {"src/http-base.ts": http_base, "src/vendor.api.ts": vendors})

    assert _refs(store, "Vendor") == set()


def test_getter_that_does_not_index_by_the_model_field_is_not_a_delegate(tmp_path: Path, index_project):
    http_base = (
        "export class HttpBase<K extends string> {\n"
        "  private readonly http = axios.create();\n"
        "  constructor(private readonly resource: K) {}\n"
        "  protected get client() {\n"
        "    return this.http;\n"  # getter có thật nhưng không trả `...[this.<trường>]`
        "  }\n"
        "}\n"
    )
    vendors = (
        "export class VendorApi extends HttpBase<'vendor'> {\n"
        "  remove() { return this.client.delete('/vendors/1'); }\n"
        "}\n"
    )
    store = _build(tmp_path, index_project, {"src/http-base.ts": http_base, "src/vendor.api.ts": vendors})

    assert _refs(store, "Vendor") == set()


def test_only_getters_of_the_base_class_count_as_the_delegate(tmp_path: Path, index_project):
    only_client = (
        "export class Base<K> {\n"
        "  constructor(protected p: PrismaService, private readonly model: K) {}\n"
        "  protected get client() { return this.p[this.model]; }\n"
        "}\n"
    )
    vendors = (
        "export class VendorsService extends Base<'vendor'> {\n"
        "  a() { return this.client.findMany({}); }\n"
        "  b() { return this.logger.delete('x'); }\n"
        "  c() { return this.extended.findMany({}); }\n"  # `extended` không phải getter của lớp nền này
        "}\n"
    )
    store = _build(tmp_path, index_project, {"src/base.ts": only_client, "src/vendors.service.ts": vendors})

    assert _refs(store, "Vendor") == {("reads_table", "a", 2)}


def test_undetermined_model_is_not_linked(tmp_path: Path, index_project):
    unknown = (
        "export class GhostService extends PrismaBaseService<'ghost'> {\n"  # không có bảng `ghost`
        "  go() { return this.client.findMany({}); }\n"
        "}\n"
    )
    union = (
        "export class EitherService extends PrismaBaseService<'cart' | 'vendor'> {\n"  # hợp: không xác định được
        "  go() { return this.client.findMany({}); }\n"
        "}\n"
    )
    dynamic = (
        "export class DynService<K> extends PrismaBaseService<K> {\n"  # tham số kiểu chưa gán
        "  go() { return this.client.findMany({}); }\n"
        "}\n"
    )
    conflict = (
        "export class MixedService extends PrismaBaseService<'cart'> {\n"
        "  constructor(p: PrismaService) { super(p, 'vendor'); }\n"  # hai nơi khai báo hai model khác nhau
        "  go() { return this.client.findMany({}); }\n"
        "}\n"
    )
    store = _build(
        tmp_path,
        index_project,
        {
            "src/base.ts": BASE_TS,
            "src/ghost.ts": unknown,
            "src/either.ts": union,
            "src/dyn.ts": dynamic,
            "src/mixed.ts": conflict,
        },
    )

    for label in ("Cart", "Vendor", "CartItem", "Promotion", "product_variants"):
        assert _refs(store, label) == set(), label


def test_non_data_operations_and_comments_do_not_link(tmp_path: Path, index_project):
    svc = (
        "export class VendorsService extends PrismaBaseService<'vendor'> {\n"
        "  // this.client.findMany({}) chỉ là ghi chú\n"
        "  /* this.client.delete({}) */\n"
        "  a() { return this.client.$transaction([]); }\n"
        "  b() { return this.client.toString(); }\n"
        "  c() { return this.userService.client.delete({}); }\n"  # `client` của đối tượng khác
        "}\n"
    )
    store = _build(tmp_path, index_project, {"src/base.ts": BASE_TS, "src/vendors.service.ts": svc})

    assert _refs(store, "Vendor") == set()


# ---- model đến từ hằng, biểu thức tên, trường chuỗi của lớp, hoặc delegate gán trong constructor -----------------------


def _svc(header: str, ctor_body: str = "", extra: str = "") -> str:
    """Một dịch vụ NestJS nhỏ: `list()` gọi `this.client.findMany` (dòng cần kiểm là dòng chứa `findMany`)."""
    return (
        f"{header}\n"
        f"  constructor(p: PrismaService) {{ {ctor_body} }}\n"
        f"{extra}"
        "  list() { return this.client.findMany({}); }\n"
        "}\n"
    )


def test_model_passed_through_a_constant_resolves_to_its_string(tmp_path: Path, index_project):
    same_file = "const CART_MODEL = 'cartItem';\n" + _svc("export class A extends PrismaBaseService {", "super(p, CART_MODEL);")
    obj = "export const MODELS = { vendor: 'vendor', promo: 'promotion' } as const;\n" + _svc(
        "export class B extends PrismaBaseService {", "super(p, MODELS.promo);"
    )
    enum = "enum Key { Cart = 'cart' }\n" + _svc("export class C extends PrismaBaseService {", "super(p, Key.Cart);")
    prisma_enum = _svc("export class D extends PrismaBaseService {", "super(p, Prisma.ModelName.Vendor);")
    store = _build(
        tmp_path,
        index_project,
        {"src/base.ts": BASE_TS, "src/a.ts": same_file, "src/b.ts": obj, "src/c.ts": enum, "src/d.ts": prisma_enum},
    )

    assert _refs(store, "CartItem") == {("reads_table", "list", _line(same_file, "findMany"))}
    assert _refs(store, "Promotion") == {("reads_table", "list", _line(obj, "findMany"))}
    assert _refs(store, "Cart") == {("reads_table", "list", _line(enum, "findMany"))}
    assert _refs(store, "Vendor") == {("reads_table", "list", _line(prisma_enum, "findMany"))}
    # Suy luận gián tiếp như khai báo bằng chuỗi: INFERRED 0,6.
    assert {score for _, score in _scores(store, "Promotion")} == {0.6}


def test_constant_defined_in_another_file_resolves_only_when_unambiguous(tmp_path: Path, index_project):
    consts = "export const VENDOR_MODEL = 'vendor';\nexport const SHARED = 'cart';\n"
    other = "export const SHARED = 'promotion';\n"  # cùng tên, khác giá trị: không biết đâu là đâu
    vendors = "import { VENDOR_MODEL } from './consts';\n" + _svc(
        "export class VendorsService extends PrismaBaseService {", "super(p, VENDOR_MODEL);"
    )
    shared = _svc("export class SharedService extends PrismaBaseService {", "super(p, SHARED);")
    store = _build(
        tmp_path,
        index_project,
        {
            "src/base.ts": BASE_TS,
            "src/consts.ts": consts,
            "src/other.ts": other,
            "src/vendors.ts": vendors,
            "src/shared.ts": shared,
        },
    )

    assert _refs(store, "Vendor") == {("reads_table", "list", _line(vendors, "findMany"))}
    assert _refs(store, "Cart") == set()
    assert _refs(store, "Promotion") == set()


def test_static_member_of_another_class_resolves(tmp_path: Path, index_project):
    tokens = "export class Tokens {\n  static readonly VENDOR: string = 'vendor';\n}\n"
    svc = _svc("export class VendorsService extends PrismaBaseService {", "super(p, Tokens.VENDOR);")
    store = _build(tmp_path, index_project, {"src/base.ts": BASE_TS, "src/tokens.ts": tokens, "src/vendors.ts": svc})

    assert _refs(store, "Vendor") == {("reads_table", "list", _line(svc, "findMany"))}


def test_unresolvable_model_expression_is_not_guessed(tmp_path: Path, index_project):
    param = (
        "export class DynService extends PrismaBaseService {\n"
        "  constructor(p: PrismaService, model: string) { super(p, model); }\n"  # tham số: không biết giá trị
        "  list() { return this.client.findMany({}); }\n"
        "}\n"
    )
    call = _svc("export class CallService extends PrismaBaseService {", "super(p, pick('vendor'));")
    conflict = "const OTHER = 'vendor';\n" + (
        "export class MixedService extends PrismaBaseService<'cart'> {\n"
        "  readonly model = 'promotion';\n"  # có cả trường chuỗi: vẫn không đoán khi hai khai báo mâu thuẫn
        "  constructor(p: PrismaService) { super(p, OTHER); }\n"  # kiểu nói 'cart', hằng nói 'vendor'
        "  list() { return this.client.findMany({}); }\n"
        "}\n"
    )
    store = _build(
        tmp_path, index_project, {"src/base.ts": BASE_TS, "src/p.ts": param, "src/c.ts": call, "src/m.ts": conflict}
    )

    for label in ("Cart", "Vendor", "CartItem", "Promotion"):
        assert _refs(store, label) == set(), label


def test_model_from_a_string_field_that_the_base_getter_indexes_by(tmp_path: Path, index_project):
    readonly = (
        "export class A extends PrismaBaseService {\n"
        "  protected readonly model = 'promotion';\n"
        "  list() { return this.client.findMany({}); }\n"
        "}\n"
    )
    typed = (
        "export class B extends PrismaBaseService {\n"
        "  private model: string = \"vendor\";\n"
        "  list() { return this.client.findMany({}); }\n"
        "}\n"
    )
    in_ctor = _svc("export class C extends PrismaBaseService {", "super(p); this.model = 'cart';")
    store = _build(
        tmp_path, index_project, {"src/base.ts": BASE_TS, "src/a.ts": readonly, "src/b.ts": typed, "src/c.ts": in_ctor}
    )

    assert _refs(store, "Promotion") == {("reads_table", "list", _line(readonly, "findMany"))}
    assert _refs(store, "Vendor") == {("reads_table", "list", _line(typed, "findMany"))}
    assert _refs(store, "Cart") == {("reads_table", "list", _line(in_ctor, "findMany"))}


def test_string_field_is_used_only_for_the_field_the_getter_indexes_by(tmp_path: Path, index_project):
    base = (
        "export class OtherBase {\n"
        "  protected get client() { return this.prismaService[this.collection]; }\n"  # chỉ mục bằng `collection`, không phải `model`
        "}\n"
    )
    svc = (
        "export class VendorsService extends OtherBase {\n"
        "  protected readonly model = 'vendor';\n"  # không phải trường mà getter dùng
        "  list() { return this.client.findMany({}); }\n"
        "}\n"
    )
    ok = (
        "export class PromotionsService extends OtherBase {\n"
        "  protected readonly collection = 'promotion';\n"
        "  list() { return this.client.findMany({}); }\n"
        "}\n"
    )
    store = _build(tmp_path, index_project, {"src/base.ts": base, "src/v.ts": svc, "src/p.ts": ok})

    assert _refs(store, "Vendor") == set()
    assert _refs(store, "Promotion") == {("reads_table", "list", _line(ok, "findMany"))}


def test_delegate_assigned_in_the_base_constructor(tmp_path: Path, index_project):
    by_field = (
        "export class CtorBase {\n"
        "  protected client: any;\n"
        "  constructor(protected prismaService: PrismaService, protected model: string) {\n"
        "    this.client = this.prismaService[this.model];\n"
        "  }\n"
        "}\n"
    )
    by_param = (
        "export class ParamBase {\n"
        "  protected client: any;\n"
        "  constructor(prisma: PrismaService, model: string) {\n"
        "    this.client = prisma[model];\n"
        "  }\n"
        "}\n"
    )
    a = _svc("export class A extends CtorBase {", "super(p, 'promotion');")
    b = _svc("export class B extends ParamBase {", "super(p, 'vendor');")
    c = (
        "export class C extends CtorBase {\n"
        "  readonly model = 'cart';\n"
        "  list() { return this.client.findMany({}); }\n"
        "}\n"
    )
    store = _build(
        tmp_path,
        index_project,
        {"src/cb.ts": by_field, "src/pb.ts": by_param, "src/a.ts": a, "src/b.ts": b, "src/c.ts": c},
    )

    assert _refs(store, "Promotion") == {("reads_table", "list", _line(a, "findMany"))}
    assert _refs(store, "Vendor") == {("reads_table", "list", _line(b, "findMany"))}
    assert _refs(store, "Cart") == {("reads_table", "list", _line(c, "findMany"))}
    assert {score for _, score in _scores(store, "Promotion")} == {0.6}


def test_constructor_property_that_is_not_indexed_is_not_a_delegate(tmp_path: Path, index_project):
    base = (
        "export class HttpBase {\n"
        "  protected client: any;\n"
        "  constructor() { this.client = axios.create({}); }\n"  # không chỉ mục theo model
        "}\n"
    )
    svc = _svc("export class VendorsService extends HttpBase {", "super(); /* model 'vendor' */", "  readonly model = 'vendor';\n")
    store = _build(tmp_path, index_project, {"src/base.ts": base, "src/v.ts": svc})

    assert _refs(store, "Vendor") == set()


def test_class_with_its_own_delegate_getter_and_model_field(tmp_path: Path, index_project):
    own = (
        "export class PromotionsService {\n"
        "  private readonly model = 'promotion';\n"
        "  constructor(private prisma: PrismaService) {}\n"
        "  private get db() { return this.prisma[this.model]; }\n"
        "  list() { return this.db.findMany({}); }\n"
        "  remove(id: string) { return this.db.delete({ where: { id } }); }\n"
        "}\n"
    )
    plain = (
        "export class VendorsService {\n"  # có trường model nhưng không có delegate: `this.db` là thứ khác
        "  private readonly model = 'vendor';\n"
        "  private db = makeDb();\n"
        "  list() { return this.db.findMany({}); }\n"
        "}\n"
    )
    store = _build(tmp_path, index_project, {"src/p.ts": own, "src/v.ts": plain})

    assert _refs(store, "Promotion") == {
        ("reads_table", "list", _line(own, "this.db.findMany(")),
        ("writes_table", "remove", _line(own, "this.db.delete(")),
    }
    assert _refs(store, "Vendor") == set()


def test_class_that_assigns_its_own_delegate_in_the_constructor(tmp_path: Path, index_project):
    own = (
        "export class CartsService {\n"
        "  private readonly model = 'cart';\n"
        "  private db: any;\n"
        "  constructor(private prisma: PrismaService) { this.db = this.prisma[this.model]; }\n"
        "  list() { return this.db.findMany({}); }\n"
        "}\n"
    )
    store = _build(tmp_path, index_project, {"src/c.ts": own})

    assert _refs(store, "Cart") == {("reads_table", "list", _line(own, "this.db.findMany("))}


# ---- F5: trường lớp trỏ tới hằng; F6: chỉ nhận literal xác định --------------------------------------


def test_f5_class_field_referencing_a_literal_constant_resolves(tmp_path: Path, index_project):
    const = "const CART = 'cart';\n"
    svc = _svc("export class A extends PrismaBaseService {", "", "  private readonly model = CART;\n")
    text = const + svc
    store = _build(tmp_path, index_project, {"src/base.ts": BASE_TS, "src/a.ts": text})
    assert _refs(store, "Cart") == {("reads_table", "list", _line(text, "findMany"))}
    assert _scores(store, "Cart") == {("INFERRED", 0.6)}


def test_f5_field_constant_must_be_unique_and_the_indexed_field(tmp_path: Path, index_project):
    # Cùng tên hằng nhưng hai giá trị trong hai tệp: không đoán (lớp không định nghĩa hằng cục bộ).
    first = "export const CART = 'cart';\n"
    second = "export const CART = 'vendor';\n"
    ambiguous = _svc("export class A extends PrismaBaseService {", "", "  private readonly model = CART;\n")
    # Sai trường: getter nền chỉ đọc [this.model], không phải [this.collection].
    wrong_field = "const CART = 'cart';\n" + _svc(
        "export class B extends PrismaBaseService {", "", "  private readonly collection = CART;\n"
    )
    # Không có delegate (không kế thừa lớp nền) → không nối.
    no_delegate = "const CART = 'cart';\n" + _svc("export class C {", "", "  private readonly model = CART;\n")
    # Biểu thức tính lúc chạy: không đoán.
    expression = "const CART = 'cart';\n" + _svc(
        "export class D extends PrismaBaseService {", "", "  private readonly model = CART + suffix;\n"
    )
    store = _build(
        tmp_path, index_project,
        {"src/base.ts": BASE_TS, "src/a.ts": ambiguous, "src/const1.ts": first, "src/const2.ts": second,
         "src/c.ts": wrong_field, "src/d.ts": no_delegate, "src/e.ts": expression},
    )
    assert _refs(store, "Cart") == set()
    assert _refs(store, "Vendor") == set()


def test_f6_only_complete_literal_constants_are_resolved(tmp_path: Path, index_project):
    concat = "const MODEL = 'cart' + suffix;\n" + _svc("export class A extends PrismaBaseService {", "super(p, MODEL);")
    mutable_let = "let MODEL = 'cart';\n" + _svc("export class B extends PrismaBaseService {", "super(p, MODEL);")
    mutable_var = "var MODEL = 'cart';\n" + _svc("export class C extends PrismaBaseService {", "super(p, MODEL);")
    call = "const MODEL = 'cart'.toUpperCase();\n" + _svc("export class D extends PrismaBaseService {", "super(p, MODEL);")
    object_concat = "export const MODELS = { cart: 'cart' + suffix };\n" + _svc(
        "export class E extends PrismaBaseService {", "super(p, MODELS.cart);"
    )
    enum_concat = "enum Key { Cart = 'cart' + suffix }\n" + _svc(
        "export class F extends PrismaBaseService {", "super(p, Key.Cart);"
    )
    duplicate = "const MODEL = 'cart';\nconst MODEL = 'vendor';\n" + _svc(
        "export class G extends PrismaBaseService {", "super(p, MODEL);"
    )
    store = _build(
        tmp_path, index_project,
        {"src/base.ts": BASE_TS, "src/a.ts": concat, "src/b.ts": mutable_let, "src/c.ts": mutable_var,
         "src/d.ts": call, "src/e.ts": object_concat, "src/f.ts": enum_concat, "src/g.ts": duplicate},
    )
    # Không lớp nào được nối nhầm sang Cart/Vendor.
    assert _refs(store, "Cart") == set()
    assert _refs(store, "Vendor") == set()


def test_f6_complete_literal_with_as_const_still_resolves(tmp_path: Path, index_project):
    svc = "const CART = 'cart' as const;\n" + _svc("export class A extends PrismaBaseService {", "super(p, CART);")
    store = _build(tmp_path, index_project, {"src/base.ts": BASE_TS, "src/a.ts": svc})
    assert _refs(store, "Cart") == {("reads_table", "list", _line(svc, "findMany"))}
    assert _scores(store, "Cart") == {("INFERRED", 0.6)}


# ---- Vòng 2: biểu thức động kéo dài sang dòng sau (F6) và hằng cục bộ che tên tệp khác (F5) ----------


def test_f6_dynamic_expression_continuing_on_next_line_is_not_resolved(tmp_path: Path, index_project):
    # Hằng top-level trải hai dòng: `const MODEL = 'cart'\n  + suffix`
    const_multiline = "const MODEL = 'cart'\n  + suffix;\n" + _svc(
        "export class A extends PrismaBaseService {", "super(p, MODEL);"
    )
    # Trường lớp trải hai dòng: `private readonly model = MODEL\n    + suffix`
    field_multiline = "const MODEL = 'cart';\n" + _svc(
        "export class B extends PrismaBaseService {", "",
        "  private readonly model = MODEL\n    + suffix;\n",
    )
    call_var = "const MODEL = getModel();\n" + _svc("export class C extends PrismaBaseService {", "super(p, MODEL);")
    store = _build(
        tmp_path, index_project,
        {"src/base.ts": BASE_TS, "src/a.ts": const_multiline, "src/b.ts": field_multiline, "src/c.ts": call_var},
    )
    assert _refs(store, "Cart") == set()


def test_f6_literal_with_comments_and_optional_semicolon_still_resolves(tmp_path: Path, index_project):
    block_comment = "const CART = 'cart' /* thẻ */;\n" + _svc("export class A extends PrismaBaseService {", "super(p, CART);")
    line_comment = "const CART = 'cart' // thẻ\n" + _svc("export class B extends PrismaBaseService {", "super(p, CART);")
    no_semicolon = "const CART = 'cart'\n" + _svc("export class C extends PrismaBaseService {", "super(p, CART);")
    as_const = "const CART = 'cart' as const;\n" + _svc("export class D extends PrismaBaseService {", "super(p, CART);")
    store = _build(
        tmp_path, index_project,
        {"src/base.ts": BASE_TS, "src/a.ts": block_comment, "src/b.ts": line_comment,
         "src/c.ts": no_semicolon, "src/d.ts": as_const},
    )
    # Mỗi tệp định nghĩa CART riêng nên cùng trỏ Cart: đúng hàm, bảng, tệp, dòng và độ tin cậy.
    assert _refs_by_file(store, "Cart") == {
        ("reads_table", "list", "src/a.ts", _line(block_comment, "findMany")),
        ("reads_table", "list", "src/b.ts", _line(line_comment, "findMany")),
        ("reads_table", "list", "src/c.ts", _line(no_semicolon, "findMany")),
        ("reads_table", "list", "src/d.ts", _line(as_const, "findMany")),
    }
    assert _scores(store, "Cart") == {("INFERRED", 0.6)}


def test_f5_local_unresolved_constant_shadows_other_file_for_field_and_super(tmp_path: Path, index_project):
    other = "export const MODEL = 'cart';\n"
    field_local = "const MODEL = getModel();\n" + _svc(
        "export class A extends PrismaBaseService {", "", "  private readonly model = MODEL;\n"
    )
    super_local = "const MODEL = getModel();\n" + _svc(
        "export class B extends PrismaBaseService {", "super(p, MODEL);"
    )
    let_local = "let MODEL = 'cart';\n" + _svc("export class C extends PrismaBaseService {", "super(p, MODEL);")
    store = _build(
        tmp_path, index_project,
        {"src/base.ts": BASE_TS, "src/other.ts": other, "src/a.ts": field_local,
         "src/b.ts": super_local, "src/c.ts": let_local},
    )
    assert _refs(store, "Cart") == set()


def test_f5_field_constant_with_block_comment_resolves(tmp_path: Path, index_project):
    text = "const CART = 'cart';\n" + _svc(
        "export class A extends PrismaBaseService {", "", "  private readonly model = CART /* cart */\n"
    )
    store = _build(tmp_path, index_project, {"src/base.ts": BASE_TS, "src/a.ts": text})
    assert _refs(store, "Cart") == {("reads_table", "list", _line(text, "findMany"))}
    assert _scores(store, "Cart") == {("INFERRED", 0.6)}


def test_f5_second_declarator_shadows_external_model(tmp_path, index_project):
    local = "const A = 1, MODEL = getModel();\n"
    store = _build(tmp_path, index_project, {
        "src/base.ts": BASE_TS, "src/other.ts": "export const MODEL = 'cart';\n",
        "src/a.ts": local + _svc("export class A extends PrismaBaseService {", "super(p, MODEL);"),
        "src/b.ts": local + _svc("export class B extends PrismaBaseService {", "", "  readonly model = MODEL;\n"),
    })
    assert not _refs(store, "Cart")


def test_f6_block_comment_before_operator_and_explicit_terminator(tmp_path, index_project):
    valid = "const MODEL = 'cart';\n(foo)();\n" + _svc("export class C extends PrismaBaseService {", "super(p, MODEL);")
    store = _build(tmp_path, index_project, {
        "src/base.ts": BASE_TS,
        "src/a.ts": "const MODEL = 'cart'\n /* label */ + suffix;\n" + _svc(
            "export class A extends PrismaBaseService {", "super(p, MODEL);"),
        "src/b.ts": "const MODEL = 'cart';\n" + _svc(
            "export class B extends PrismaBaseService {", "", "  readonly model = MODEL\n /* x\n */ + suffix;\n"),
        "src/c.ts": valid,
    })
    assert _refs_by_file(store, "Cart") == {("reads_table", "list", "src/c.ts", _line(valid, "findMany"))}
    assert _scores(store, "Cart") == {("INFERRED", 0.6)}
