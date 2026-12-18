"""H2 · Tích hợp model thật (slow): E5 multilingual ONNX INT8, tiếng Việt + tiếng Anh."""
from __future__ import annotations

import threading
from contextlib import closing
from pathlib import Path

import pytest

from nexgraph_engine.analysis.semantic_search.catalog import DEFAULT_MODEL, model_dir_for, model_status, models_root
from nexgraph_engine.analysis.semantic_search.encoder import get_encoder
from nexgraph_engine.analysis.semantic_search.index import embed_project, open_vectors_db, set_config, vectors_db_path
from nexgraph_engine.analysis.semantic_search.search import semantic_hits
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore

FILES = {
    "payments.py": '\'\'\'Payment processing: charge customer and process checkout payment for an order.\'\'\'\ndef charge(amount: int) -> None:\n    raise NotImplementedError\n',
    "permissions.py": '\'\'\'Permissions and authorization: check role permissions for an admin user.\'\'\'\ndef check_permission(user: str, role: str) -> bool:\n    return role == "admin"\n',
    "cart.py": '\'\'\'Shopping cart management: add items to the basket.\'\'\'\ndef add_to_cart(item: str) -> None:\n    raise NotImplementedError\n',
    "auth.py": '\'\'\'Authentication and login: verify password and issue access token.\'\'\'\ndef login(user: str, password: str) -> str:\n    return user\n',
}


@pytest.mark.slow
def test_real_multilingual_model_ranks_vietnamese_and_english(tmp_path: Path) -> None:
    root_models = models_root()
    status = model_status(DEFAULT_MODEL, root_models)
    if not status["installed"]:
        pytest.skip(f"Chưa tải model {DEFAULT_MODEL.id} tại {root_models}; đặt NEXGRAPH_EMBEDDING_MODELS_DIR để chạy test slow này")
    root = tmp_path / "proj"
    root.mkdir()
    for rel, text in FILES.items():
        (root / rel).write_text(text, encoding="utf-8")
    graph_db = tmp_path / "g.db"
    conn = open_graph_db(graph_db)
    store = GraphStore(conn)
    store.init_project(root.name, has_git=False)
    assert Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run().state == "hoan_tat"
    pid = store.project_id()
    conn.close()
    data_dir = tmp_path / "data"
    vectors = vectors_db_path(data_dir, pid or "")
    with closing(open_vectors_db(vectors, create=True)) as vconn:
        set_config(vconn, "bat", "1")
        set_config(vconn, "mo_hinh", DEFAULT_MODEL.id)
        vconn.commit()
    encoder = get_encoder(DEFAULT_MODEL, model_dir_for(DEFAULT_MODEL, root_models))
    result = embed_project(graph_db, root, vectors, encoder, DEFAULT_MODEL)
    assert result["embedded"] == result["total"] == 4
    read = GraphStore(open_graph_db(graph_db, read_only=True))
    vi = semantic_hits(read, root, "xử lý thanh toán đơn hàng", data_dir=data_dir, limit=4)
    assert vi and vi[0][0].file == "payments.py", [h[0].id for h in vi]
    vi2 = semantic_hits(read, root, "kiểm tra quyền admin", data_dir=data_dir, limit=4)
    assert vi2 and vi2[0][0].file == "permissions.py", [h[0].id for h in vi2]
    en = semantic_hits(read, root, "add a product to the shopping cart", data_dir=data_dir, limit=4)
    assert en and en[0][0].file == "cart.py", [h[0].id for h in en]
