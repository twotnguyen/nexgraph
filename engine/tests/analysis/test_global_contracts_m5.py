"""Kiểm thử hợp đồng liên repo theo 5 khóa, thu hồi thành viên giữa phân trang, SourcePolicy và đối chứng âm (G042 / E07)."""
from __future__ import annotations

import base64
import json
from pathlib import Path
import threading

import pytest

from nexgraph_engine.analysis.global_graph.contracts import (
    get_global_contract,
    invalidate_contracts_cache,
    list_global_contracts,
)
from nexgraph_engine.analysis.global_graph.link import (
    cross_repo_edges,
    link_http_routes,
    open_members,
    relink,
    visible_cross_repo,
)
from nexgraph_engine.analysis.global_graph.store import GlobalStore
from nexgraph_engine.analysis.global_graph.view import contracts_global
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node
from nexgraph_engine.storage.store.projects import ProjectRegistry


def _varint(value: int) -> bytes:
    out = bytearray()
    v = value
    while True:
        b = v & 0x7F
        v >>= 7
        if v:
            out.append(b | 0x80)
        else:
            out.append(b)
            break
    return bytes(out)


def _pb_bytes(field_no: int, payload: bytes) -> bytes:
    return _varint((field_no << 3) | 2) + _varint(len(payload)) + payload


def _pb_varint(field_no: int, value: int) -> bytes:
    return _varint((field_no << 3) | 0) + _varint(value)


def _encode_scip_index(docs: list[tuple[str, str, list[tuple[tuple[int, int, int], str, int]]]]) -> bytes:
    chunks: list[bytes] = []
    for rel_path, lang, occs in docs:
        doc_parts = [_pb_bytes(1, rel_path.encode("utf-8")), _pb_bytes(4, lang.encode("utf-8"))]
        for rng, sym, roles in occs:
            packed = b"".join(_varint(x) for x in rng)
            occ_bytes = _pb_bytes(1, packed) + _pb_bytes(2, sym.encode("utf-8")) + _pb_varint(3, roles)
            doc_parts.append(_pb_bytes(2, occ_bytes))
        chunks.append(_pb_bytes(2, b"".join(doc_parts)))
    return b"".join(chunks)


def _create_and_index_repo(
    registry: ProjectRegistry,
    root: Path,
    files: dict[str, str | bytes],
) -> str:
    root.mkdir(parents=True, exist_ok=True)
    for rel, content in files.items():
        target = root / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(content, bytes):
            target.write_bytes(content)
        else:
            target.write_text(content, encoding="utf-8")
    info = registry.open_project(root)
    conn = open_graph_db(info.graph_db)
    try:
        store = GraphStore(conn)
        Indexer(store, info.path, on_progress=lambda _e: None, cancel=threading.Event()).run()
    finally:
        conn.close()
    return info.project_id


@pytest.fixture(autouse=True)
def _clean_contracts_cache():
    invalidate_contracts_cache()
    yield
    invalidate_contracts_cache()


def _setup_p_c_p2(tmp_path: Path) -> tuple[Path, ProjectRegistry, str, str, str]:
    data_dir = tmp_path / "appdata"
    data_dir.mkdir(parents=True, exist_ok=True)
    registry = ProjectRegistry(data_dir)
    repos_dir = tmp_path / "repos"

    p_files = {
        "package.json": json.dumps({"name": "@acme/orders-sdk", "version": "1.0.0"}),
        "tsconfig.json": json.dumps({"compilerOptions": {"composite": True}}),
        "src/orders.ts": (
            "export interface OrderDto {\n  id: string;\n}\n"
            "export function createOrder(item: string): OrderDto {\n  return { id: item };\n}\n"
            "export function localHelper(): number {\n  return 1;\n}\n"
        ),
        "src/routes.ts": (
            "import express from 'express';\n"
            "const app = express();\n"
            "app.get('/api/v1/orders', (_req, res) => res.json({ ok: true }));\n"
            "app.post('/api/v1/orders', (_req, res) => res.json({ ok: true }));\n"
        ),
    }
    p2_files = {
        "package.json": json.dumps({"name": "@acme/orders-sdk", "version": "2.0.0"}),
        "tsconfig.json": json.dumps({"compilerOptions": {"composite": True}}),
        "src/orders.ts": (
            "export interface OrderDto {\n  id: string;\n  v2: boolean;\n}\n"
            "export function createOrder(item: string): OrderDto {\n  return { id: item, v2: true };\n}\n"
        ),
        "src/routes.ts": (
            "import express from 'express';\n"
            "const app = express();\n"
            "app.get('/api/v1/orders', (_req, res) => res.json({ ok: true }));\n"  # intentionally v2 below
        ).replace("/api/v1/orders", "/api/v2/orders"),
    }
    c_files = {
        "package.json": json.dumps(
            {"name": "shop-consumer", "version": "1.0.0", "dependencies": {"@acme/orders-sdk": "^1.0.0"}}
        ),
        "tsconfig.json": json.dumps({"references": [{"path": "../provider_v1"}]}),
        "src/client.ts": (
            "import { createOrder, OrderDto } from '@acme/orders-sdk';\n"
            "export function localHelper(): number {\n  return 2;\n}\n"
            "export async function submitOrder(): Promise<OrderDto> {\n"
            "  await fetch('/api/v1/orders');\n"
            "  await fetch('/api/v1/orders', { method: 'POST' });\n"
            "  return createOrder('book');\n"
            "}\n"
        ),
    }

    p_id = _create_and_index_repo(registry, repos_dir / "provider_v1", p_files)
    p2_id = _create_and_index_repo(registry, repos_dir / "provider_v2", p2_files)
    c_id = _create_and_index_repo(registry, repos_dir / "consumer_app", c_files)

    gs = GlobalStore(data_dir)
    gs.add(p_id)
    gs.add(c_id)
    gs.add(p2_id)
    relink(data_dir, registry)
    return data_dir, registry, p_id, c_id, p2_id


def test_contracts_5key_matching_and_version_isolation(tmp_path: Path):
    data_dir, registry, p_id, c_id, p2_id = _setup_p_c_p2(tmp_path)

    res = list_global_contracts(data_dir, registry, limit=100)
    assert set(res["active_project_ids"]) == {p_id, c_id, p2_id}

    matched = [it for it in res["items"] if it["status"] == "matched"]
    mismatches = [it for it in res["items"] if it["status"] == "version_mismatch"]

    assert matched, "Phải khớp hợp đồng v1 giữa P và C"
    assert all(it["provider_project_id"] == p_id for it in matched)
    assert all(c_id in it["consumer_project_ids"] for it in matched)
    assert all(it["version"] == "v1" for it in matched)

    # Kiểm đủ các lớp bằng chứng thực tế
    evidence_kinds = {it["evidence_kind"] for it in matched}
    assert "http_contract" in evidence_kinds
    assert "external_import" in evidence_kinds
    assert "project_reference" in evidence_kinds

    # Không gộp P2 (v2) vào hợp đồng của C (v1)
    assert not any(it["provider_project_id"] == p2_id and it["status"] == "matched" for it in res["items"])
    assert any(it["provider_project_id"] == p2_id and it["version"] == "v2" for it in mismatches)
    assert all(it["consumer_project_ids"] == [] for it in mismatches)

    # Kiểm cả link_http_routes không nối nhầm C (/api/v1/orders) sang P2 (/api/v2/orders)
    with open_members(data_dir, registry) as (members, _):
        http_edges = link_http_routes(members)
    assert not any(e["du_an_dich"] == p2_id for e in http_edges)


def test_scip_local_and_docs_not_merged(tmp_path: Path):
    data_dir = tmp_path / "appdata"
    data_dir.mkdir(parents=True, exist_ok=True)
    registry = ProjectRegistry(data_dir)
    repos_dir = tmp_path / "repos"

    p_scip = _encode_scip_index([
        (
            "src/api.ts",
            "typescript",
            [
                ((0, 0, 5), "local 0", 0x1),
                ((1, 0, 8), "scip-typescript npm @acme/scip-pkg 1.0.0 src/`api.ts`/getOrder().", 0x1),
            ],
        ),
        (
            "README.md",
            "markdown",
            [
                ((0, 0, 8), "scip-typescript npm @acme/scip-pkg 1.0.0 src/`api.ts`/docOnly().", 0x1),
            ],
        ),
    ])
    p2_scip = _encode_scip_index([
        (
            "src/api.ts",
            "typescript",
            [
                ((1, 0, 8), "scip-typescript npm @acme/scip-pkg 2.0.0 src/`api.ts`/getOrder().", 0x1),
            ],
        ),
    ])
    c_scip = _encode_scip_index([
        (
            "src/use.ts",
            "typescript",
            [
                ((0, 0, 5), "local 0", 0x8),
                ((1, 0, 8), "scip-typescript npm @acme/scip-pkg 1.0.0 src/`api.ts`/getOrder().", 0x2),
            ],
        ),
        (
            "README.md",
            "markdown",
            [
                ((0, 0, 8), "scip-typescript npm @acme/scip-pkg 1.0.0 src/`api.ts`/docOnly().", 0x8),
            ],
        ),
    ])

    p_id = _create_and_index_repo(
        registry,
        repos_dir / "scip_p1",
        {"src/api.ts": "export function getOrder() { return 1; }\n", "README.md": "# docs\n", "index.scip": p_scip},
    )
    p2_id = _create_and_index_repo(
        registry,
        repos_dir / "scip_p2",
        {"src/api.ts": "export function getOrder() { return 2; }\n", "index.scip": p2_scip},
    )
    c_id = _create_and_index_repo(
        registry,
        repos_dir / "scip_c1",
        {"src/use.ts": "export function run() { return 0; }\n", "README.md": "# docs\n", "index.scip": c_scip},
    )

    gs = GlobalStore(data_dir)
    gs.add(p_id)
    gs.add(c_id)
    gs.add(p2_id)

    res = contracts_global(data_dir, registry, limit=50)
    scip_items = [it for it in res["items"] if it["evidence_kind"] == "scip_global"]

    matched_paths = {(it["provider_project_id"], it["path"], it["version"], it["status"]) for it in scip_items}
    assert (p_id, "getOrder", "v1", "matched") in matched_paths
    assert (p2_id, "getOrder", "v2", "version_mismatch") in matched_paths
    # Không gộp local * hay tài liệu README.md thiếu bằng chứng code
    assert not any(it["path"] in ("local 0", "docOnly") for it in scip_items)


def test_membership_revokes_contracts_and_cursor_zero_leak(tmp_path: Path):
    data_dir, registry, p_id, c_id, p2_id = _setup_p_c_p2(tmp_path)

    # Làm nóng cache và lấy trang 1 (limit=1)
    page1 = list_global_contracts(data_dir, registry, limit=1)
    assert page1["has_more"] is True
    assert page1["next_cursor"] is not None
    old_total = page1["total"]
    assert old_total >= 4
    saved_id = page1["items"][0]["id"]
    assert p_id in page1["active_project_ids"]

    # Cursor không rò tên hay id dự án P
    raw_cursor_json = base64.urlsafe_b64decode(page1["next_cursor"] + "=" * (-len(page1["next_cursor"]) % 4)).decode("utf-8")
    assert p_id not in raw_cursor_json
    assert "provider_v1" not in raw_cursor_json

    # Pre-fetch edges trước khi thu hồi để kiểm visible_cross_repo
    pre_edges = cross_repo_edges(data_dir, c_id, ["src/client.ts::submitOrder#function"])
    assert any(e["project_id"] == p_id for e in pre_edges)

    # Thu hồi quyền thành viên P khỏi du_an_chung ngay giữa lúc phân trang
    assert GlobalStore(data_dir).remove(p_id) is True

    # Truy tiếp trang 2 bằng cursor cũ -> 0 rò P, 0 rò tổng số cũ
    page2 = list_global_contracts(data_dir, registry, cursor=page1["next_cursor"], limit=1)
    serialized = json.dumps(page2, ensure_ascii=False)
    assert p_id not in serialized
    assert "provider_v1" not in serialized
    assert page2["total"] < old_total
    assert all(it["provider_project_id"] != p_id for it in page2["items"])
    assert all(p_id not in it["consumer_project_ids"] for it in page2["items"])

    # Truy trực tiếp ID đã lưu từ trang 1 sau thu hồi -> trả None, không lộ lý do có tên P
    assert get_global_contract(data_dir, registry, saved_id) is None

    # visible_cross_repo cũng chặn ngay dù dùng edge đã đọc trước đó
    assert visible_cross_repo(data_dir, c_id, pre_edges) == []

    # Cursor hỏng phải ném ApiError 400
    with pytest.raises(ApiError):
        list_global_contracts(data_dir, registry, cursor="not-valid-base64!")


def test_source_policy_hides_blocked_contracts_and_files(tmp_path: Path):
    data_dir, registry, p_id, c_id, p2_id = _setup_p_c_p2(tmp_path)

    before = list_global_contracts(data_dir, registry, limit=100)
    assert any(it["provider_project_id"] == p_id and it["path"] == "/orders" and it["status"] == "matched" for it in before["items"])

    # Chặn tệp định nghĩa route của P bằng .gitignore
    p_root = registry.get(p_id).path
    (p_root / ".gitignore").write_text("src/routes.ts\n", encoding="utf-8")

    # Cache phải mất hiệu lực ngay nhờ policy_fingerprint và ẩn route bị chặn của P
    after = list_global_contracts(data_dir, registry, limit=100)
    p_items = [it for it in after["items"] if it["provider_project_id"] == p_id]
    assert "src/routes.ts" not in json.dumps(p_items, ensure_ascii=False)
    assert not any(it["evidence_kind"] == "http_contract" for it in p_items)

    # Chặn cả tệp tiêu thụ của C bằng .gitignore -> 0 rò tên tệp hay liên kết phía C
    c_root = registry.get(c_id).path
    (c_root / ".gitignore").write_text("src/client.ts\n", encoding="utf-8")
    after_c = list_global_contracts(data_dir, registry, limit=100)
    assert "src/client.ts" not in json.dumps(after_c, ensure_ascii=False)
    assert not any(
        c_id in it["consumer_project_ids"] and it["evidence_kind"] in ("http_contract", "external_import")
        for it in after_c["items"]
    )

    # Chặn thêm tsconfig.json của C -> mất toàn bộ liên kết tiêu thụ của C
    (c_root / ".gitignore").write_text("src/client.ts\ntsconfig.json\n", encoding="utf-8")
    after_c_all = list_global_contracts(data_dir, registry, limit=100)
    assert not any(c_id in it["consumer_project_ids"] for it in after_c_all["items"])

    # Gỡ .gitignore -> hợp đồng xuất hiện lại ngay
    (p_root / ".gitignore").unlink()
    (c_root / ".gitignore").unlink()
    restored = list_global_contracts(data_dir, registry, limit=100)
    assert any(it["provider_project_id"] == p_id and it["evidence_kind"] == "http_contract" and it["status"] == "matched" for it in restored["items"])


def test_cache_invalidates_on_reindexed_commit_sha(tmp_path: Path):
    data_dir, registry, p_id, c_id, _ = _setup_p_c_p2(tmp_path)
    first = list_global_contracts(data_dir, registry, limit=100)
    assert any(it["provider_project_id"] == p_id and it["status"] == "matched" for it in first["items"])

    # Mô phỏng P chạy lại index mới (tăng ma_lan / đổi commit_sha) và xoá route /orders
    p_info = registry.get(p_id)
    conn = open_graph_db(p_info.graph_db)
    try:
        store = GraphStore(conn)
        conn.execute("DELETE FROM canh WHERE loai_canh = 'HANDLES'")
        run2 = store.begin_run(files_total=1, commit_sha="a" * 40, kind="tang_dan")
        store.set_run_state(run2, "hoan_tat", files_done=1, files_total=1)
        store.commit()
    finally:
        conn.close()

    second = list_global_contracts(data_dir, registry, limit=100)
    assert not any(it["provider_project_id"] == p_id and it["evidence_kind"] == "http_contract" for it in second["items"])


def test_skipped_unready_member_emits_safe_warning_without_leaking_revoked(tmp_path: Path):
    data_dir, registry, p_id, c_id, _ = _setup_p_c_p2(tmp_path)

    # Thêm một repo chưa index xong vào du_an_chung -> bị skipped bởi open_members
    unready_dir = tmp_path / "repos" / "unready_secret_repo"
    unready_dir.mkdir(parents=True, exist_ok=True)
    unready_info = registry.open_project(unready_dir)
    unready_id = unready_info.project_id

    # Thêm rồi gỡ một repo khác để kiểm tra cảnh báo không bao giờ rò tên repo bị thu hồi
    revoked_dir = tmp_path / "repos" / "revoked_secret_repo"
    revoked_dir.mkdir(parents=True, exist_ok=True)
    revoked_id = registry.open_project(revoked_dir).project_id

    gs = GlobalStore(data_dir)
    gs.add(unready_id)
    gs.add(revoked_id)
    gs.remove(revoked_id)

    res = list_global_contracts(data_dir, registry, limit=100)
    assert res["stale_warning"] is not None
    assert "1 kho thành viên" in res["stale_warning"]
    assert any("1 kho thành viên" in w for w in res["warnings"])
    serialized = json.dumps(res, ensure_ascii=False)
    assert "revoked_secret_repo" not in serialized
    assert revoked_id not in serialized
    assert "unready_secret_repo" not in serialized
    assert unready_id not in serialized

    # Khi gỡ kho chưa sẵn sàng -> cảnh báo skipped biến mất ngay khỏi cache & kết quả
    gs.remove(unready_id)
    cleaned = list_global_contracts(data_dir, registry, limit=100)
    assert cleaned["warnings"] == []
    assert cleaned["stale_warning"] is None


def test_corrupted_scip_index_emits_warning_instead_of_silent_empty(tmp_path: Path):
    data_dir, registry, p_id, _c_id, _p2_id = _setup_p_c_p2(tmp_path)
    p_root = registry.get(p_id).path
    (p_root / "index.scip").write_bytes(b"\x80" * 20)  # protobuf varint hỏng -> ValueError

    res = list_global_contracts(data_dir, registry, limit=100)
    assert res["stale_warning"] is not None
    assert "index.scip" in res["stale_warning"]
    assert any("index.scip" in w for w in res["warnings"])
    # Các hợp đồng HTTP/import hợp lệ vẫn trả về bình thường
    assert any(it["provider_project_id"] == p_id and it["status"] == "matched" for it in res["items"])


def _seed_synthetic_nestjs_backend(
    registry: ProjectRegistry,
    root: Path,
    pkg_name: str,
    version: str,
) -> str:
    root.mkdir(parents=True, exist_ok=True)
    (root / "package.json").write_text(json.dumps({"name": pkg_name, "version": version}), encoding="utf-8")
    (root / "src").mkdir(exist_ok=True)
    (root / "src" / "orders.controller.ts").write_text(
        "@Controller('orders')\nexport class OrdersController {\n  @Post()\n  createOrder() { return {}; }\n}\n",
        encoding="utf-8",
    )
    info = registry.open_project(root)
    conn = open_graph_db(info.graph_db)
    try:
        store = GraphStore(conn)
        run_id = store.begin_run(files_total=1)
        store.add_file(run_id, FileRec("src/orders.controller.ts", "typescript", 120, 1, "b" * 64))
        fn_id = node_id("src/orders.controller.ts", "createOrder", NodeKind.METHOD)
        rt_id = node_id("src/orders.controller.ts", "__route__POST__/orders", NodeKind.ROUTE)
        cls_id = node_id("src/orders.controller.ts", "OrdersController", NodeKind.CLASS)
        store.add_nodes([
            Node(file_node_id("src/orders.controller.ts"), NodeKind.FILE, "orders.controller.ts", "src/orders.controller.ts", file="src/orders.controller.ts"),
            Node(cls_id, NodeKind.CLASS, "OrdersController", "OrdersController", file="src/orders.controller.ts", line_start=2, line_end=5),
            Node(fn_id, NodeKind.METHOD, "createOrder", "OrdersController.createOrder", file="src/orders.controller.ts", line_start=3, line_end=4),
            Node(rt_id, NodeKind.ROUTE, "POST /orders", "__route__POST__/orders", file="src/orders.controller.ts", line_start=3, line_end=3),
        ])
        store.insert_edges([Edge(fn_id, rt_id, EdgeType.HANDLES, subtype="http.nestjs", line=3)])
        store.set_run_state(run_id, "hoan_tat", files_done=1, files_total=1)
        store.commit()
    finally:
        conn.close()
    return info.project_id


def test_negative_control_colliding_nestjs_backends_never_match(tmp_path: Path):
    """Hai backend NestJS độc lập trùng tên OrdersController & POST /orders không được ghép sai hợp đồng."""
    data_dir = tmp_path / "appdata"
    data_dir.mkdir(parents=True, exist_ok=True)
    registry = ProjectRegistry(data_dir)
    a_id = _seed_synthetic_nestjs_backend(registry, tmp_path / "ecommerce-sim", "ecommerce", "0.0.1")
    b_id = _seed_synthetic_nestjs_backend(registry, tmp_path / "courses-sim", "nestjs-online-courses", "0.0.1")

    gs = GlobalStore(data_dir)
    gs.add(a_id)
    gs.add(b_id)
    relink(data_dir, registry)

    assert gs.edges() == []
    res = list_global_contracts(data_dir, registry, include_unmatched=True, limit=100)
    assert not any(it["status"] in ("matched", "candidate", "version_mismatch") for it in res["items"])
    assert all(it["consumer_project_ids"] == [] for it in res["items"])


def test_negative_control_independent_indexed_nestjs_backends(tmp_path: Path):
    """Đối chứng âm trên hai kho NestJS đầy đủ độc lập trùng controller/route nhưng khác gói, không import nhau."""
    data_dir = tmp_path / "appdata"
    data_dir.mkdir(parents=True, exist_ok=True)
    registry = ProjectRegistry(data_dir)

    eco_id = _create_and_index_repo(
        registry,
        tmp_path / "ecommerce-backend-sim",
        {
            "package.json": json.dumps({"name": "ecommerce-backend-sim", "version": "1.0.0"}),
            "src/orders/orders.controller.ts": (
                "@Controller('orders')\n"
                "export class OrdersController {\n"
                "  @Get()\n"
                "  findAll() { return []; }\n"
                "  @Post()\n"
                "  create() { return { ok: true }; }\n"
                "}\n"
            ),
        },
    )
    crs_id = _create_and_index_repo(
        registry,
        tmp_path / "courses-backend-sim",
        {
            "package.json": json.dumps({"name": "courses-backend-sim", "version": "1.0.0"}),
            "src/orders/orders.controller.ts": (
                "@Controller('orders')\n"
                "export class OrdersController {\n"
                "  @Get()\n"
                "  findAll() { return []; }\n"
                "  @Post()\n"
                "  create() { return { ok: true }; }\n"
                "}\n"
            ),
        },
    )

    gs = GlobalStore(data_dir)
    gs.add(eco_id)
    gs.add(crs_id)
    relink(data_dir, registry)

    res = list_global_contracts(data_dir, registry, limit=200)
    assert not any(it["status"] in ("matched", "candidate") for it in res["items"])
    assert all(it["consumer_project_ids"] == [] for it in res["items"])
