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
