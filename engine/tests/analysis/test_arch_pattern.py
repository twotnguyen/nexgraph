"""Kiểm thử nhận diện mô hình kiến trúc (`analysis/arch/pattern.py`)."""
from __future__ import annotations

import contextlib
import json
import os
from pathlib import Path

from nexgraph_engine.analysis.arch.builder import build_view
from nexgraph_engine.analysis.arch.pattern import MAX_MANIFEST_BYTES, detect_arch_pattern
from nexgraph_engine.analysis.query.source_policy import SourcePolicy


def _write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def test_detects_clean_architecture_and_violations(tmp_path: Path, index_project) -> None:
    root = tmp_path / "clean_proj"
    _write(root, "src/domain/order.py", "class OrderEntity:\n    pass\n")
    _write(root, "src/domain/ports.py", "from src.domain.order import OrderEntity\nclass OrderPort:\n    def save(self, o: OrderEntity): pass\n")
    _write(root, "src/application/create_order.py", "from src.domain.order import OrderEntity\nfrom src.domain.ports import OrderPort\nclass CreateOrderUseCase:\n    def execute(self, port: OrderPort):\n        return port.save(OrderEntity())\n")
    _write(root, "src/infrastructure/postgres_adapter.py", "from src.domain.order import OrderEntity\nfrom src.domain.ports import OrderPort\nclass PostgresOrderAdapter(OrderPort):\n    def save(self, o: OrderEntity): return o\n")
    _write(root, "src/presentation/order_controller.py", "from src.application.create_order import CreateOrderUseCase\nclass OrderController:\n    def post(self, uc: CreateOrderUseCase): return uc.execute(None)\n")

    store, _, _ = index_project(root)
    clean = detect_arch_pattern(store, root, lang="vi")
    assert clean["primary_id"] == "clean_architecture"
    assert clean["confidence"] == "high"
    assert clean["violations_count"] == 0
    assert any(f["from_layer"] == "layer:infrastructure" and f["to_layer"] == "layer:domain" and not f["is_violation"]
               for f in clean["layer_flows"])

    # Bổ sung cạnh vi phạm từ domain -> infrastructure: vẫn nhận diện Clean và báo vi phạm rõ ràng.
    root_viol = tmp_path / "clean_viol"
    _write(root_viol, "src/domain/order.py", "from src.infrastructure.postgres_adapter import PostgresOrderAdapter\nclass OrderEntity:\n    def persist(self): return PostgresOrderAdapter()\n")
    _write(root_viol, "src/domain/ports.py", "class OrderPort:\n    pass\n")
    _write(root_viol, "src/application/create_order.py", "from src.domain.order import OrderEntity\nclass CreateOrderUseCase:\n    def execute(self): return OrderEntity()\n")
    _write(root_viol, "src/infrastructure/postgres_adapter.py", "from src.domain.ports import OrderPort\nclass PostgresOrderAdapter(OrderPort):\n    pass\n")
    _write(root_viol, "src/presentation/order_controller.py", "from src.application.create_order import CreateOrderUseCase\nclass OrderController:\n    def post(self): return CreateOrderUseCase().execute()\n")

    store_v, _, _ = index_project(root_viol)
    viol = detect_arch_pattern(store_v, root_viol, lang="en")
    assert viol["primary_id"] == "clean_architecture"
    assert viol["violations_count"] >= 1
    assert any(f["from_layer"] == "layer:domain" and f["to_layer"] == "layer:infrastructure" and f["is_violation"]
               for f in viol["layer_flows"])
    assert "violation" in viol["summary"].lower()


def test_detects_layered_ntier_and_maps_builder_blocks(tmp_path: Path, index_project) -> None:
    root = tmp_path / "layered_proj"
    _write(root, "pyproject.toml", '[project]\nname = "shop"\ndependencies = ["fastapi>=0.110", "sqlalchemy>=2.0"]\n')
    _write(root, "src/controllers/user_controller.py", "from src.services.user_service import UserService\nclass UserController:\n    def get(self): return UserService().load()\n")
    _write(root, "src/services/user_service.py", "from src.repositories.user_repository import UserRepository\nclass UserService:\n    def load(self): return UserRepository().find()\n")
    _write(root, "src/repositories/user_repository.py", "from src.models.user import UserModel\nclass UserRepository:\n    def find(self): return UserModel()\n")
    _write(root, "src/models/user.py", "class UserModel:\n    pass\n")

    store, _, _ = index_project(root)
    result = detect_arch_pattern(store, root, lang="vi")
    assert result["primary_id"] == "layered_ntier"
    assert result["confidence"] in ("high", "medium")
    assert result["violations_count"] == 0
    assert "FastAPI" in result["frameworks"]
    assert "SQLAlchemy" in result["frameworks"]
    assert "Web API" in result["secondary_tags"]

    # Đối chiếu block_ids khớp tuyệt đối với khối của builder.py.
    view_blocks = {b.id for b in build_view(store.conn).blocks}
    matched = {bid for layer in result["layers"] for bid in layer["block_ids"]}
    assert view_blocks <= matched


def test_detects_mvc_mvt(tmp_path: Path, index_project) -> None:
    root = tmp_path / "mvc_proj"
    _write(root, "pyproject.toml", '[project]\nname = "blog"\ndependencies = ["django>=5.0"]\n')
    _write(root, "app/models/post.py", "class PostModel:\n    pass\n")
    _write(root, "app/views/post_view.py", "from app.models.post import PostModel\nclass PostView:\n    def render(self): return PostModel()\n")
    _write(root, "app/controllers/post_controller.py", "from app.models.post import PostModel\nfrom app.views.post_view import PostView\nclass PostController:\n    def index(self): return PostView().render(), PostModel()\n")
    _write(root, "app/urls.py", "from app.controllers.post_controller import PostController\nroutes = [PostController]\n")

    store, _, _ = index_project(root)
    result = detect_arch_pattern(store, root, lang="en")
    assert result["primary_id"] == "mvc"
    assert result["confidence"] in ("high", "medium")
    assert "Django" in result["frameworks"]


def test_detects_mvvm_state_driven_ui(tmp_path: Path, index_project) -> None:
    root = tmp_path / "mvvm_proj"
    _write(root, "pubspec.yaml", "name: demo\ndependencies:\n  flutter:\n    sdk: flutter\n  flutter_bloc: ^8.0.0\n")
    _write(root, "lib/models/book.dart", "class Book {\n  final String title;\n  Book(this.title);\n}\n")
    _write(root, "lib/viewmodels/book_viewmodel.dart", "import '../models/book.dart';\nclass BookViewModel {\n  Book load() => Book('a');\n}\n")
    _write(root, "lib/screens/book_screen.dart", "import '../viewmodels/book_viewmodel.dart';\nclass BookScreen {\n  final vm = BookViewModel();\n  Object build() => vm.load();\n}\n")
    _write(root, "lib/widgets/book_card.dart", "import '../models/book.dart';\nclass BookCard {\n  final Book book;\n  BookCard(this.book);\n}\n")

    store, _, _ = index_project(root)
    result = detect_arch_pattern(store, root, lang="vi")
    assert result["primary_id"] == "mvvm"
    assert result["confidence"] == "high"
    assert "Flutter" in result["frameworks"]
    assert "BLoC" in result["secondary_tags"]


def test_detects_feature_based_modular(tmp_path: Path, index_project) -> None:
    root = tmp_path / "feature_proj"
    _write(root, "package.json", json.dumps({
        "name": "monorepo",
        "workspaces": ["apps/*"],
        "dependencies": {"react": "^19.0.0"},
    }))
    _write(root, "src/shared/http.ts", "export function get(url: string) { return url }\n")
    for feat in ("auth", "orders", "billing"):
        _write(root, f"src/features/{feat}/api.ts", "import { get } from '../../shared/http'\nexport function fetchData() { return get('/x') }\n")
        _write(root, f"src/features/{feat}/panel.ts", "import { fetchData } from './api'\nexport function renderPanel() { return fetchData() }\n")

    store, _, _ = index_project(root)
    result = detect_arch_pattern(store, root, lang="vi")
    assert result["primary_id"] == "feature_modular"
    assert result["confidence"] == "high"
    assert "React" in result["frameworks"]
    assert "Monorepo" in result["secondary_tags"]
    assert any(layer["role"] == "features" and layer["files"] == 6 for layer in result["layers"])


def test_low_confidence_fallbacks(tmp_path: Path, index_project) -> None:
    tiny = tmp_path / "tiny_script"
    _write(tiny, "main.py", "def run():\n    return 1\n")
    _write(tiny, "helper.py", "def fmt(x):\n    return str(x)\n")
    store_tiny, _, _ = index_project(tiny)
    res_tiny = detect_arch_pattern(store_tiny, tiny, lang="vi")
    assert res_tiny["primary_id"] == "script_or_library"
    assert res_tiny["confidence"] == "low"

    flat = tmp_path / "flat_proj"
    for name in ("alpha", "beta", "gamma", "delta", "epsilon"):
        _write(flat, f"{name}.py", f"def fn_{name}():\n    return '{name}'\n")
    store_flat, _, _ = index_project(flat)
    res_flat = detect_arch_pattern(store_flat, flat, lang="en")
    assert res_flat["primary_id"] == "modular_flat"
    assert res_flat["confidence"] == "low"


def test_keep_file_filters_sensitive_files_and_manifests(tmp_path: Path, index_project) -> None:
    root = tmp_path / "policy_proj"
    _write(root, "src/controllers/user_controller.py", "from src.services.user_service import UserService\nclass UserController:\n    def get(self): return UserService().load()\n")
    _write(root, "src/services/user_service.py", "from src.repositories.user_repository import UserRepository\nclass UserService:\n    def load(self): return UserRepository().find()\n")
    _write(root, "src/repositories/user_repository.py", "class UserRepository:\n    def find(self): return []\n")
    _write(root, "secrets/credentials.py", "def load_secret_vault():\n    return 'x'\n")
    _write(root, "secrets/package.json", json.dumps({"dependencies": {"@nestjs/core": "^10.0.0"}}))

    store, _, _ = index_project(root)
    policy = SourcePolicy(root, store.last_exclude())
    filtered = detect_arch_pattern(store, root, lang="en", keep_file=policy.allows)
    dumped = json.dumps(filtered, ensure_ascii=False)
    assert "credentials" not in dumped
    assert "secrets" not in dumped
    assert "NestJS" not in filtered["frameworks"]


def test_manifest_symlink_and_oversized_are_ignored(tmp_path: Path, index_project) -> None:
    outside = tmp_path / "outside.json"
    outside.write_text(json.dumps({"dependencies": {"@nestjs/core": "^10.0.0"}}), encoding="utf-8")
    root = tmp_path / "safe_manifest_proj"
    _write(root, "main.py", "def main():\n    return 1\n")
    # Manifest vượt 256 KB phải bị bỏ qua.
    big = '{"dependencies": {"react": "1"}, "pad": "' + ("a" * (MAX_MANIFEST_BYTES + 1024)) + '"}'
    _write(root, "sub/package.json", big)
    with contextlib.suppress(OSError):
        os.symlink(outside, root / "package.json")

    store, _, _ = index_project(root)
    res = detect_arch_pattern(store, root, lang="en")
    assert "NestJS" not in res["frameworks"]
    assert "React" not in res["frameworks"]


def test_detects_frameworks_via_shared_manifests_polyglot(tmp_path: Path, index_project) -> None:
    root = tmp_path / "polyglot_manifests"
    _write(root, "go.mod", "module example.com/api\ngo 1.22\nrequire github.com/gin-gonic/gin v1.10.0\n")
    _write(root, "Cargo.toml", '[package]\nname = "worker"\nversion = "0.1.0"\n[dependencies]\naxum = "0.7"\n')
    _write(root, "composer.json", json.dumps({"name": "acme/web", "require": {"laravel/framework": "^11.0"}}))
    _write(root, "Gemfile", "source 'https://rubygems.org'\ngem 'rails', '~> 7.1'\n")
    _write(root, "Package.swift", '// swift-tools-version:5.9\nimport PackageDescription\nlet package = Package(name: "App", dependencies: [.package(url: "https://github.com/vapor/vapor.git", from: "4.0.0")])\n')
    _write(root, "pom.xml", '<project><dependencies><dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency></dependencies></project>')
    _write(root, "main.go", "package main\nfunc main() {}\n")

    store, _, _ = index_project(root)
    res = detect_arch_pattern(store, root, lang="en")
    for fw in ("Gin", "Axum", "Laravel", "Ruby on Rails", "Vapor", "Spring Boot"):
        assert fw in res["frameworks"], (fw, res["frameworks"])
    assert "Web API" in res["secondary_tags"]


def test_cycle_edges_exist(tmp_path: Path) -> None:
    """B05: kiểm Tarjan SCC, chuỗi cạnh có hướng thật (không theo bảng chữ cái), phân loại & cắt cạnh mô phỏng."""
    from nexgraph_engine.analysis.arch.cycles import analyze_cycles, import_cycles
    from nexgraph_engine.core.ids import file_node_id
    from nexgraph_engine.core.schema.db import open_graph_db
    from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
    from nexgraph_engine.storage.store.graph_store import GraphStore
    from nexgraph_engine.storage.store.models import Edge, FileRec, Node

    root = tmp_path / "cyc_proj"
    root.mkdir()
    files = ["a.py", "b.py", "c.py", "d.py", "e.py"]
    for f in files:
        (root / f).write_text("# x\n", encoding="utf-8")

    conn = open_graph_db(tmp_path / "cyc.db")
    store = GraphStore(conn)
    try:
        store.init_project("cyc", False)
        run = store.begin_run(files_total=len(files))
        for i, rel in enumerate(files):
            store.add_file(run, FileRec(rel, "python", 10, 1, f"{i:064x}", is_test=False))
        store.add_nodes([Node(file_node_id(rel), NodeKind.FILE, rel, rel, file=rel) for rel in files])
        a, b, c, d, _e = (file_node_id(f) for f in files)
        # Fixture chuẩn G014: A->B, B->C, C->A (type_only), A->D, D->C, E cô lập.
        store.insert_edges([
            Edge(a, b, EdgeType.IMPORTS, subtype="runtime", confidence=Confidence.EXTRACTED, origin=Origin.AST, line=1),
            Edge(b, c, EdgeType.IMPORTS, subtype="deferred", confidence=Confidence.EXTRACTED, origin=Origin.AST, line=2),
            Edge(c, a, EdgeType.IMPORTS, subtype="type_only", confidence=Confidence.EXTRACTED, origin=Origin.AST, line=3),
            Edge(a, d, EdgeType.IMPORTS, confidence=Confidence.EXTRACTED, origin=Origin.AST, line=4),  # thiếu subtype -> unknown
            Edge(d, c, EdgeType.IMPORTS, subtype="runtime", confidence=Confidence.EXTRACTED, origin=Origin.AST, line=5),
        ])
        store.set_run_state(run, "hoan_tat", files_done=len(files), files_total=len(files))
        store.commit()

        # Tương thích ngược mặc định giữ nguyên format cũ
        legacy = import_cycles(conn)
        assert legacy == {"cycles": [{"files": ["a.py", "b.py", "c.py", "d.py"], "size": 4}], "total": 1}

        # Phân tích B05 đầy đủ: 1 SCC gồm 4 tệp, 2 chu trình đơn dùng chung C->A
        detailed = analyze_cycles(conn)
        assert detailed["total"] == 1
        assert detailed["is_partial"] is False
        cyc = detailed["cycles"][0]
        assert cyc["files"] == ["a.py", "b.py", "c.py", "d.py"]
        simple_chains = {tuple(sc["node_chain"]) for sc in cyc["simple_cycles"]}
        assert simple_chains == {
            ("a.py", "b.py", "c.py", "a.py"),
            ("a.py", "d.py", "c.py", "a.py"),
        }
        # Mọi cạnh trong edge_chain đều có thật và được phân loại đúng (không đoán bừa cho A->D thiếu subtype)
        kinds = {(e["source"], e["target"]): e["dependency_kind"] for e in cyc["edges"]}
        assert kinds[("a.py", "b.py")] == "runtime"
        assert kinds[("b.py", "c.py")] == "deferred"
        assert kinds[("c.py", "a.py")] == "type_only"
        assert kinds[("a.py", "d.py")] == "unknown"

        # Điểm cắt ưu tiên C->A (type_only & breaks_scc=True)
        top_cut = cyc["cut_candidates"][0]
        assert (top_cut["source"], top_cut["target"]) == ("c.py", "a.py")
        assert top_cut["dependency_kind"] == "type_only"
        assert top_cut["breaks_scc"] is True

        # Ẩn thử C->A trong mô phỏng làm hết vòng; DB thật không bị sửa
        sim = analyze_cycles(conn, exclude_edges=[("c.py", "a.py")])
        assert sim["total"] == 0
        assert sim["status"] == "no_cycles_detected"
        assert analyze_cycles(conn)["total"] == 1

        # Đồ thị chỉ quét một phần (partial_scan) không khẳng định "không có chu trình"
        partial = analyze_cycles(conn, exclude_edges=[("c.py", "a.py")], partial_scan=True)
        assert partial["total"] == 0
        assert partial["is_partial"] is True
        assert partial["status"] == "inconclusive_partial_scan"
        assert "không thể khẳng định không có chu trình" in partial["summary"]
    finally:
        conn.close()


def test_cycle_edge_chain_preserves_directed_order_not_alphabetical(tmp_path: Path) -> None:
    """B05: chu trình A->C->B->A không được nối thành A->B->C->A theo bảng chữ cái."""
    from nexgraph_engine.analysis.arch.cycles import analyze_cycles
    from nexgraph_engine.core.ids import file_node_id
    from nexgraph_engine.core.schema.db import open_graph_db
    from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
    from nexgraph_engine.storage.store.graph_store import GraphStore
    from nexgraph_engine.storage.store.models import Edge, FileRec, Node

    conn = open_graph_db(tmp_path / "order.db")
    store = GraphStore(conn)
    try:
        store.init_project("ord", False)
        files = ["a.py", "b.py", "c.py"]
        run = store.begin_run(files_total=len(files))
        for i, rel in enumerate(files):
            store.add_file(run, FileRec(rel, "python", 10, 1, f"{i:064x}"))
        store.add_nodes([Node(file_node_id(rel), NodeKind.FILE, rel, rel, file=rel) for rel in files])
        a, b, c = (file_node_id(f) for f in files)
        store.insert_edges([
            Edge(a, c, EdgeType.IMPORTS, line=1),
            Edge(c, b, EdgeType.IMPORTS, line=2),
            Edge(b, a, EdgeType.IMPORTS, line=3),
        ])
        store.set_run_state(run, "hoan_tat", files_done=3, files_total=3)
        store.commit()

        res = analyze_cycles(conn)
        assert res["total"] == 1
        cyc = res["cycles"][0]
        assert cyc["node_chain"] == ["a.py", "c.py", "b.py", "a.py"]
        assert [(e["source"], e["target"]) for e in cyc["edge_chain"]] == [
            ("a.py", "c.py"),
            ("c.py", "b.py"),
            ("b.py", "a.py"),
        ]
    finally:
        conn.close()


def test_cycle_detects_ts_import_type_from_source_line_with_imports_gid(tmp_path: Path) -> None:
    """G014: Cạnh IMPORTS TS với subtype='imports.gid' phải nhận diện 'type_only' khi dòng nguồn là import/export type."""
    from nexgraph_engine.analysis.arch.cycles import analyze_cycles, classify_cycle_edge
    from nexgraph_engine.core.ids import file_node_id
    from nexgraph_engine.core.schema.db import open_graph_db
    from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
    from nexgraph_engine.storage.store.graph_store import GraphStore
    from nexgraph_engine.storage.store.models import Edge, FileRec, Node

    root = tmp_path / "ts_type_only"
    root.mkdir()
    _write(root, "A.ts", "import { bVal } from './B';\nexport interface AType { id: string }\n")
    _write(root, "B.ts", "import { cVal } from './C';\nexport const bVal = () => cVal();\n")
    _write(root, "C.ts", "import type { AType } from './A';\nexport const cVal = 1;\n")
    _write(root, "D.ts", "import { type AType } from './A';\n")
    _write(root, "E.ts", "export type { AType } from './A';\n")
    (root / "F_bom.ts").write_bytes(b"\xef\xbb\xbfimport type { AType } from './A';\n")
    _write(root, "secret.ts", "import type { AType } from './A';\n")

    # Fail-closed với ngoài root / symlink / file bị SourcePolicy chặn / dòng không khớp
    policy = SourcePolicy(root, ["secret.ts"])
    assert classify_cycle_edge(
        "IMPORTS", "imports.gid", "EXTRACTED", "resolver", 1, None,
        source_file="C.ts", root=root, source=policy,
    ) == "type_only"
    assert classify_cycle_edge(
        "IMPORTS", "imports.gid", "EXTRACTED", "resolver", 1, None,
        source_file="F_bom.ts", root=root, source=policy,
    ) == "type_only"
    assert classify_cycle_edge(
        "IMPORTS", "imports.gid", "EXTRACTED", "resolver", 1, None,
        source_file="D.ts", root=root, source=policy,
    ) == "type_only"
    assert classify_cycle_edge(
        "IMPORTS", "imports.gid", "EXTRACTED", "resolver", 1, None,
        source_file="E.ts", root=root, source=policy,
    ) == "type_only"
    assert classify_cycle_edge(
        "IMPORTS", "imports.gid", "EXTRACTED", "resolver", 1, None,
        source_file="A.ts", root=root, source=policy,
    ) == "unknown"
    assert classify_cycle_edge(
        "IMPORTS", "imports.gid", "EXTRACTED", "resolver", 1, None,
        source_file="secret.ts", root=root, source=policy,
    ) == "unknown"
    assert classify_cycle_edge(
        "IMPORTS", "imports.gid", "EXTRACTED", "resolver", 99, None,
        source_file="C.ts", root=root, source=policy,
    ) == "unknown"

    conn = open_graph_db(tmp_path / "ts_cyc.db")
    store = GraphStore(conn)
    try:
        store.init_project("ts_type_only", False)
        files = ["A.ts", "B.ts", "C.ts"]
        run = store.begin_run(files_total=len(files))
        for i, rel in enumerate(files):
            store.add_file(run, FileRec(rel, "typescript", 50, 2, f"{i:064x}"))
        store.add_nodes([Node(file_node_id(rel), NodeKind.FILE, rel, rel, file=rel) for rel in files])
        a, b, c = (file_node_id(f) for f in files)
        store.insert_edges([
            Edge(a, b, EdgeType.IMPORTS, subtype="imports.gid", confidence=Confidence.EXTRACTED, origin=Origin.RESOLVER, line=1),
            Edge(b, c, EdgeType.IMPORTS, subtype="imports.gid", confidence=Confidence.EXTRACTED, origin=Origin.RESOLVER, line=1),
            Edge(c, a, EdgeType.IMPORTS, subtype="imports.gid", confidence=Confidence.EXTRACTED, origin=Origin.RESOLVER, line=1),
        ])
        store.set_run_state(run, "hoan_tat", files_done=3, files_total=3)
        store.commit()

        res = analyze_cycles(conn, root=root)
        assert res["total"] == 1
        kinds = {(e["source"], e["target"]): e["dependency_kind"] for e in res["cycles"][0]["edges"]}
        assert kinds[("C.ts", "A.ts")] == "type_only"
        assert kinds[("A.ts", "B.ts")] == "unknown"
        assert (res["cycles"][0]["cut_candidates"][0]["source"], res["cycles"][0]["cut_candidates"][0]["target"]) == ("C.ts", "A.ts")

        sim = analyze_cycles(conn, root=root, exclude_edges=[("C.ts", "A.ts")])
        assert sim["total"] == 0
    finally:
        conn.close()
