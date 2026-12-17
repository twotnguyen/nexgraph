"""Kiểm thử so sánh mô hình kiến trúc chuẩn vs thực tế (`analysis/arch/pattern_compare.py`)."""
from __future__ import annotations

import json
from pathlib import Path

from nexgraph_engine.analysis.arch.pattern_compare import build_pattern_compare
from nexgraph_engine.analysis.query.source_policy import SourcePolicy


def _write(root: Path, rel: str, text: str) -> None:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def test_clean_architecture_violation_with_file_line_evidence(tmp_path: Path, index_project) -> None:
    root = tmp_path / "clean_viol"
    _write(
        root,
        "src/domain/order.py",
        (
            "from src.infrastructure.postgres_adapter import PostgresOrderAdapter\n\n"
            "class OrderEntity:\n"
            "    def persist(self):\n"
            "        return PostgresOrderAdapter()\n"
        ),
    )
    _write(root, "src/domain/ports.py", "class OrderPort:\n    pass\n")
    _write(
        root,
        "src/application/create_order.py",
        "from src.domain.order import OrderEntity\nclass CreateOrderUseCase:\n    def execute(self): return OrderEntity()\n",
    )
    _write(
        root,
        "src/infrastructure/postgres_adapter.py",
        "from src.domain.ports import OrderPort\nclass PostgresOrderAdapter(OrderPort):\n    pass\n",
    )
    _write(
        root,
        "src/presentation/order_controller.py",
        "from src.application.create_order import CreateOrderUseCase\nclass OrderController:\n    def post(self): return CreateOrderUseCase().execute()\n",
    )

    store, _, _ = index_project(root)
    cmp = build_pattern_compare(store, root, lang="en")

    assert set(cmp.keys()) >= {
        "detected_pattern",
        "canonical_layers",
        "actual_layers",
        "layer_flows",
        "violations",
        "stats",
    }
    assert cmp["detected_pattern"]["id"] == "clean_architecture"
    assert cmp["detected_pattern"]["confidence"] in ("high", "medium", "low")
    assert cmp["canonical_layers"]
    for layer in cmp["canonical_layers"]:
        assert {"id", "role", "label", "order", "description", "allowed_targets"} <= set(layer.keys())

    assert cmp["stats"]["violations_count"] >= 1
    assert cmp["stats"]["adherence_pct"] < 100.0
    assert cmp["stats"]["canonical_layers_count"] == len(cmp["canonical_layers"])

    dom_viol = next(
        (v for v in cmp["violations"] if v["from_layer"] == "layer:domain" and v["to_layer"] == "layer:infrastructure"),
        None,
    )
    assert dom_viol is not None
    assert dom_viol["file"] == "src/domain/order.py"
    assert isinstance(dom_viol["line"], int) and dom_viol["line"] >= 1
    assert dom_viol["ref"].startswith("src/domain/order.py:")
    assert len(dom_viol["evidence"]) >= 1


def test_layered_and_mvc_bypass_violations(tmp_path: Path, index_project) -> None:
    # Layered N-Tier: Controller directly calls Repository bypassing Service
    layered = tmp_path / "layered_bypass"
    _write(layered, "pyproject.toml", '[project]\nname = "shop"\ndependencies = ["fastapi>=0.110", "sqlalchemy>=2.0"]\n')
    _write(
        layered,
        "src/controllers/order_controller.py",
        (
            "from src.repositories.order_repository import OrderRepository\n"
            "from src.services.order_service import OrderService\n"
            "class OrderController:\n"
            "    def get(self): return OrderRepository().find_all(), OrderService().run()\n"
        ),
    )
    _write(
        layered,
        "src/services/order_service.py",
        "from src.repositories.order_repository import OrderRepository\nclass OrderService:\n    def run(self): return OrderRepository().find_all()\n",
    )
    _write(
        layered,
        "src/repositories/order_repository.py",
        "from src.models.order import OrderModel\nclass OrderRepository:\n    def find_all(self): return [OrderModel()]\n",
    )
    _write(layered, "src/models/order.py", "class OrderModel:\n    pass\n")

    store_l, _, _ = index_project(layered)
    res_l = build_pattern_compare(store_l, layered, lang="vi")
    assert res_l["detected_pattern"]["id"] == "layered_ntier"
    assert any(
        v["from_layer"] == "layer:presentation" and v["to_layer"] == "layer:data"
        for v in res_l["violations"]
    )

    # MVC: View directly imports Repository bypassing Controller
    mvc = tmp_path / "mvc_bypass"
    _write(mvc, "pyproject.toml", '[project]\nname = "blog"\ndependencies = ["django>=5.0"]\n')
    _write(mvc, "app/models/post.py", "class PostModel:\n    pass\n")
    _write(
        mvc,
        "app/repositories/post_repository.py",
        "from app.models.post import PostModel\nclass PostRepository:\n    def fetch(self): return PostModel()\n",
    )
    _write(
        mvc,
        "app/views/post_view.py",
        "from app.repositories.post_repository import PostRepository\nclass PostView:\n    def render(self): return PostRepository().fetch()\n",
    )
    _write(
        mvc,
        "app/controllers/post_controller.py",
        "from app.models.post import PostModel\nfrom app.views.post_view import PostView\nclass PostController:\n    def index(self): return PostView().render(), PostModel()\n",
    )

    store_m, _, _ = index_project(mvc)
    res_m = build_pattern_compare(store_m, mvc, lang="en")
    assert any(v["to_layer"] == "layer:data" and v["file"] == "app/views/post_view.py" for v in res_m["violations"])


def test_pattern_compare_keep_file_and_script_fallback(tmp_path: Path, index_project) -> None:
    root = tmp_path / "policy_compare"
    _write(root, "src/controllers/user_controller.py", "from src.services.user_service import UserService\nclass UserController:\n    def get(self): return UserService().load()\n")
    _write(root, "src/services/user_service.py", "from src.repositories.user_repository import UserRepository\nclass UserService:\n    def load(self): return UserRepository().find()\n")
    _write(root, "src/repositories/user_repository.py", "class UserRepository:\n    def find(self): return []\n")
    # Sensitive file creating a violation that MUST be filtered out by keep_file
    _write(root, "secrets/credentials.py", "from src.controllers.user_controller import UserController\ndef leak(): return UserController()\n")

    store, _, _ = index_project(root)
    policy = SourcePolicy(root, store.last_exclude())
    filtered = build_pattern_compare(store, root, keep_file=policy.allows, lang="en")
    dumped = json.dumps(filtered, ensure_ascii=False)
    assert "credentials" not in dumped
    assert "secrets" not in dumped
    assert filtered["stats"]["violations_count"] == 0
    assert filtered["stats"]["adherence_pct"] == 100.0

    # Empty / tiny script fallback
    tiny = tmp_path / "tiny_script"
    _write(tiny, "main.py", "def run():\n    return 1\n")
    store_t, _, _ = index_project(tiny)
    res_t = build_pattern_compare(store_t, tiny, lang="vi")
    assert res_t["detected_pattern"]["id"] == "script_or_library"
    assert res_t["violations"] == []
    assert res_t["stats"]["violations_count"] == 0
    assert res_t["stats"]["adherence_pct"] == 100.0
    assert len(res_t["canonical_layers"]) >= 1
