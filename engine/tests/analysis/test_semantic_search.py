"""H2 · Tìm kiếm ngữ nghĩa cục bộ: index tăng dần, vector SQLite, hybrid RRF, tắt mặc định."""
from __future__ import annotations

import threading
import zlib
from contextlib import closing
from pathlib import Path

import pytest

from nexgraph_engine.analysis.query.context import build_context
from nexgraph_engine.analysis.query.contracts import search_json
from nexgraph_engine.analysis.query.explore import clear_session, explore
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.analysis.semantic_search import search as semantic_search_mod
from nexgraph_engine.analysis.semantic_search.catalog import DEFAULT_MODEL
from nexgraph_engine.analysis.semantic_search.index import (
    embed_project,
    embedding_text,
    open_vectors_db,
    read_index_state,
    set_config,
    vectors_db_path,
)
from nexgraph_engine.analysis.semantic_search.search import (
    SemanticSearchUnavailable,
    merge_hybrid,
    semantic_hits,
)
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.indexing.docs.extract import extract_document
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Node

FILES = {
    "src/payments.py": '\'\'\'Payment processing: charge customer and process checkout payment.\'\'\'\ndef charge(amount: int) -> None:\n    \'\'\'Charge the customer for an order total.\'\'\'\n    raise NotImplementedError\n',
    "src/auth.py": '\'\'\'Authentication and login: verify password and issue access token.\'\'\'\ndef login(user: str, password: str) -> str:\n    \'\'\'Sign in a user with username and password.\'\'\'\n    return user + password\n',
    "src/cart.py": '\'\'\'Shopping cart management: add items to the basket.\'\'\'\ndef add_to_cart(item: str) -> None:\n    \'\'\'Add a product to the shopping cart.\'\'\'\n    raise NotImplementedError\n',
    "tests/test_payments.py": 'from src.payments import charge\n\ndef test_charge():\n    assert charge(1) is None\n',
}


class FakeEncoder:
    model_id = DEFAULT_MODEL.id
    dim = DEFAULT_MODEL.dim

    def encode(self, texts, *, query: bool = False):
        groups = (("payment", "payments", "checkout", "charge"), ("auth", "login", "password", "token"),
                  ("cart", "basket", "shopping"), ("hello", "greeting"))
        out = []
        for text in texts:
            low = text.lower()
            vector = [0.0] * self.dim
            for index, words in enumerate(groups):
                if any(word in low for word in words):
                    vector[index] = 1.0
            if not any(vector):
                vector[10 + (zlib.crc32(low.encode()) % (self.dim - 10))] = 1.0
            norm = sum(value * value for value in vector) ** 0.5
            out.append([value / norm for value in vector])
        return out


def _write(root: Path, files: dict[str, str] | None = None) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    for rel, text in (files or FILES).items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    return root


def _index(root: Path, db: Path, **flags) -> GraphStore:
    conn = open_graph_db(db)
    store = GraphStore(conn)
    store.init_project(root.name, has_git=False)
    result = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event(), **flags).run()
    assert result.state == "hoan_tat"
    return store


def _enable(vectors_path: Path, weight: float = 1.0) -> None:
    with closing(open_vectors_db(vectors_path, create=True)) as conn:
        set_config(conn, "bat", "1")
        set_config(conn, "mo_hinh", DEFAULT_MODEL.id)
        set_config(conn, "trong_so", str(weight))
        conn.commit()


def _fake_semantic(monkeypatch: pytest.MonkeyPatch) -> FakeEncoder:
    encoder = FakeEncoder()
    monkeypatch.setattr(semantic_search_mod, "model_status", lambda *_a, **_k: {"installed": True, "verified": True})
    monkeypatch.setattr(semantic_search_mod, "get_encoder", lambda *_a, **_k: encoder)
    return encoder


def test_vectors_sqlite_safe_and_roundtrip(tmp_path: Path) -> None:
    path = vectors_db_path(tmp_path / "data", "11111111-1111-1111-1111-111111111111")
    with closing(open_vectors_db(path, create=True)) as conn:
        assert conn.execute("PRAGMA trusted_schema").fetchone()[0] == 0
        assert conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
        assert conn.execute("PRAGMA user_version").fetchone()[0] == 1
        set_config(conn, "bat", "1")
        conn.commit()
    with closing(open_vectors_db(path)) as conn:
        assert conn.execute("SELECT gia_tri FROM cau_hinh WHERE khoa = 'bat'").fetchone()[0] == "1"
        assert read_index_state(conn)["state"] == "idle"


def test_index_incremental_delete_sensitive_and_search(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    encoder = _fake_semantic(monkeypatch)
    root = _write(tmp_path / "proj")
    data_dir = tmp_path / "data"
    graph_db = tmp_path / "g.db"
    store = _index(root, graph_db)
    pid = store.project_id()
    assert pid
    vectors = vectors_db_path(data_dir, pid)
    store.conn.close()

    # Tắt mặc định: không có vectors DB thì tính năng không bật và mode semantic báo rõ.
    with pytest.raises(SemanticSearchUnavailable):
        semantic_hits(_read_store(graph_db), root, "process payment", data_dir=data_dir)
    with closing(open_vectors_db(vectors, create=True)) as conn:
        set_config(conn, "bat", "0")
        set_config(conn, "mo_hinh", DEFAULT_MODEL.id)
        conn.commit()
    with pytest.raises(SemanticSearchUnavailable):
        semantic_hits(_read_store(graph_db), root, "process payment", data_dir=data_dir)
    _enable(vectors)

    baseline_ctx = build_context(_read_store(graph_db), root, "process payment", mode="keyword")
    clear_session()
    baseline_explore = explore(_read_store(graph_db), root, "process payment", mode="keyword")

    result = embed_project(graph_db, root, vectors, encoder, DEFAULT_MODEL)
    assert result["embedded"] == result["total"] > 0
    assert result["embedded"] == 3  # 3 function của payments/auth/cart; không file/tests/repository
    with closing(open_vectors_db(vectors)) as conn:
        rows = {str(row["id_nut"]): str(row["vec"]) for row in conn.execute("SELECT id_nut, vec FROM nut_vec")}
    assert not any("test_charge" in nid for nid in rows)
    assert not any(nid.endswith("#file") for nid in rows)
    assert not any(nid.startswith("repository") or nid.endswith("#repository") for nid in rows)
    assert read_index_state(_read_open(vectors))["state"] == "done"

    # Lần 2: không đổi gì thì không nhúng lại.
    again = embed_project(graph_db, root, vectors, encoder, DEFAULT_MODEL)
    assert again["embedded"] == 0 and again["unchanged"] == again["total"]

    # Semantic search: truy vấn 'process payment' trả về payments.py đứng đầu.
    store = _read_store(graph_db)
    hits = semantic_hits(store, root, "process payment for order", data_dir=data_dir, limit=5)
    assert hits and hits[0][0].file == "src/payments.py"
    assert hits[0][1] > 0.5
    semantic_only = search_json(store, "process payment for order", None, 5, mode="semantic", data_dir=data_dir)
    assert semantic_only and semantic_only[0]["node"]["file"] == "src/payments.py"
    hybrid = search_json(store, "charge", None, 5, mode="hybrid", data_dir=data_dir)
    assert hybrid and any(h["node"]["file"] == "src/payments.py" for h in hybrid)
    keyword = search_json(store, "charge", None, 5)
    assert keyword and keyword[0]["node"]["file"] == "src/payments.py"

    # Context/explore thêm danh sách vector vào RRF; mode keyword vẫn y hệt trước khi bật.
    ctx_semantic = build_context(store, root, "process payment for order", mode="semantic", data_dir=data_dir)
    assert ctx_semantic["items"] and any("vector" in item["reasons"] for item in ctx_semantic["items"])
    ctx_hybrid = build_context(store, root, "process payment for order", mode="hybrid", data_dir=data_dir)
    assert ctx_hybrid["items"] and ctx_hybrid["items"][0]["node"]["file"] == "src/payments.py"
    clear_session()
    exp_semantic = explore(store, root, "process payment for order", mode="semantic", data_dir=data_dir)
    assert exp_semantic["items"] and any("vector" in item["reasons"] for item in exp_semantic["items"])
    clear_session()
    exp_hybrid = explore(store, root, "process payment for order", mode="hybrid", data_dir=data_dir)
    assert exp_hybrid["items"]
    assert build_context(store, root, "process payment", mode="keyword") == baseline_ctx
    clear_session()
    assert explore(store, root, "process payment", mode="keyword") == baseline_explore

    # Sửa payments.py: chỉ các nút đổi hash được nhúng lại; nút giữ nguyên không đổi.
    (root / "src/payments.py").write_text(
        '\'\'\'Payment processing updated: refund payment and charge customer.\'\'\'\ndef charge(amount: int) -> None:\n    raise NotImplementedError\n\ndef refund(amount: int) -> None:\n    raise NotImplementedError\n',
        encoding="utf-8",
    )
    graph_db2 = tmp_path / "g2.db"
    store2 = _index(root, graph_db2)
    store2.conn.close()
    changed = embed_project(graph_db2, root, vectors, encoder, DEFAULT_MODEL)
    assert changed["embedded"] >= 1 and changed["embedded"] < changed["total"]
    assert changed["unchanged"] > 0
    state = read_index_state(_read_open(vectors))
    assert state["last_embedded"] == changed["embedded"] and state["last_unchanged"] == changed["unchanged"]

    # Xoá auth.py: vector của auth bị xoá; tổng giảm.
    (root / "src/auth.py").unlink()
    graph_db3 = tmp_path / "g3.db"
    store3 = _index(root, graph_db3)
    store3.conn.close()
    removed_run = embed_project(graph_db3, root, vectors, encoder, DEFAULT_MODEL)
    assert removed_run["removed"] >= 1
    with closing(open_vectors_db(vectors)) as conn:
        ids = [str(r[0]) for r in conn.execute("SELECT id_nut FROM nut_vec")]
    assert not any("auth" in nid for nid in ids)
    assert read_index_state(_read_open(vectors))["last_removed"] == removed_run["removed"]


def _read_store(graph_db: Path) -> GraphStore:
    return GraphStore(open_graph_db(graph_db, read_only=True))


def _read_open(vectors: Path):
    conn = open_vectors_db(vectors)
    return conn


def test_sensitive_files_never_embedded(tmp_path: Path, index_project) -> None:
    root = _write(tmp_path / "proj")
    (root / "credentials.md").write_text("# Payments\n\ncharge payment secret\n", encoding="utf-8")
    store, _res, _ = index_project(root)
    node = Node(id="credentials.md::Payments#document", kind=NodeKind.DOCUMENT, label="Payments",
                qualified_name="Payments", file="credentials.md", line_start=1, line_end=2)
    assert embedding_text(node, root, store, SourcePolicy(root, [])) is None
    # .env bị SourcePolicy chặn độc lập với việc discovery có nạp hay không.
    env_node = Node(id=".env#file", kind=NodeKind.FILE, label=".env", qualified_name=".env", file=".env")
    assert embedding_text(env_node, root, store, SourcePolicy(root, [])) is None


def test_merge_hybrid_rrf_respects_weight() -> None:
    a = Node(id="a", kind=NodeKind.FUNCTION, label="a", qualified_name="a", file="a.py", line_start=1, line_end=2)
    b = Node(id="b", kind=NodeKind.FUNCTION, label="b", qualified_name="b", file="b.py", line_start=1, line_end=2)
    kw = [(a, 1.0)]
    vec = [(b, 0.9)]
    assert merge_hybrid(kw, vec, 1.0, 5)[0][0].id == "a"  # hoà RRF, xếp theo score rồi id? thứ tự giữ ổn định
    high = merge_hybrid(kw, vec, 5.0, 5)
    assert high[0][0].id == "b"


def test_document_fallback_not_embedded_as_file(tmp_path: Path) -> None:
    _write(tmp_path / "proj")
    x = extract_document("talk.md", "hello world", file_id="talk.md#file", fallback_label="Bản chép lời talk")
    assert len(x.nodes) == 1 and x.nodes[0].kind == NodeKind.DOCUMENT
