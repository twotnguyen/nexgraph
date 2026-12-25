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
from nexgraph_engine.analysis.semantic_search.cursor import (
    InvalidCursorError,
    StaleCursorError,
    clear_snapshot_cache,
)
from nexgraph_engine.analysis.semantic_search.index import (
    embed_project,
    embedding_anatomy,
    embedding_text,
    get_config,
    inspect_chunks,
    open_vectors_db,
    read_index_state,
    retrieval_health,
    set_config,
    unfolded_model_name,
    vectors_db_path,
)
from nexgraph_engine.analysis.semantic_search.search import (
    SemanticSearchUnavailable,
    clear_matrix_cache,
    merge_hybrid,
    paginated_search,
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


def _index(root: Path, db: Path, *, project_id: str | None = None, **flags) -> GraphStore:
    conn = open_graph_db(db)
    store = GraphStore(conn)
    store.init_project(root.name, has_git=False, project_id=project_id)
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
        assert conn.execute("PRAGMA user_version").fetchone()[0] == 2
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


def test_rrf_explains_rank_and_deterministic_tie_break(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from math import isclose
    from nexgraph_engine.core.text.fusion import rrf_explain

    # Mốc so sánh D01: [A, B] và [B, C], k=60, trọng số 1 -> B, A, C.
    rows = rrf_explain({"search": ["A", "B"], "vector": ["B", "C"]}, {"search": 1.0, "vector": 1.0})
    assert [r["id"] for r in rows] == ["B", "A", "C"]
    by_id = {r["id"]: r for r in rows}
    assert isclose(by_id["B"]["score"], 1 / 61 + 1 / 62, abs_tol=1e-6)
    assert isclose(by_id["A"]["score"], 1 / 61, abs_tol=1e-6)
    assert isclose(by_id["C"]["score"], 1 / 62, abs_tol=1e-6)
    assert by_id["B"]["ranks"] == {"search": 2, "vector": 1}
    assert isclose(by_id["B"]["contributions"]["search"], 1 / 62, abs_tol=1e-6)
    assert isclose(by_id["B"]["contributions"]["vector"], 1 / 61, abs_tol=1e-6)
    assert by_id["B"]["reasons"] == ["search", "vector"]

    # Hoà điểm tất định: [A, B] + [B, A] xếp theo ID tăng dần -> A, B.
    tied = rrf_explain({"search": ["A", "B"], "vector": ["B", "A"]}, {"search": 1.0, "vector": 1.0})
    assert [r["id"] for r in tied] == ["A", "B"]
    assert isclose(tied[0]["score"], tied[1]["score"], abs_tol=1e-9)

    # Tắt vector -> chỉ còn A, B và không có vector_score giả.
    no_vec = rrf_explain({"search": ["A", "B"]}, {"search": 1.0, "vector": 1.0})
    assert [r["id"] for r in no_vec] == ["A", "B"]
    assert all("vector" not in r["ranks"] and "vector" not in r["contributions"] for r in no_vec)

    # merge_hybrid(explain=True) không làm rơi _reasons / ranks / contributions.
    na = Node(id="A", kind=NodeKind.FUNCTION, label="alpha", qualified_name="alpha", file="a.py", line_start=1, line_end=2)
    nb = Node(id="B", kind=NodeKind.FUNCTION, label="beta", qualified_name="beta", file="b.py", line_start=1, line_end=2)
    nc = Node(id="C", kind=NodeKind.FUNCTION, label="gamma", qualified_name="gamma", file="c.py", line_start=1, line_end=2)
    explained = merge_hybrid([(na, 1.0), (nb, 0.5)], [(nb, 0.9), (nc, 0.8)], 1.0, 5, explain=True)
    assert [item["node"].id for item in explained] == ["B", "A", "C"]
    assert explained[0]["reasons"] == ["search", "vector"]
    assert explained[0]["ranks"] == {"search": 2, "vector": 1}
    assert "vector" not in explained[1]["source_scores"]

    # search_json(..., explain=True) khi tắt vector không trả vector_score giả; khi bật trả đủ đóng góp.
    encoder = _fake_semantic(monkeypatch)
    root = _write(tmp_path / "proj_explain")
    data_dir = tmp_path / "data_explain"
    graph_db = tmp_path / "g_explain.db"
    store = _index(root, graph_db)
    pid = store.project_id()
    assert pid

    kw_explained = search_json(store, "charge", None, 5, mode="keyword", explain=True)
    assert kw_explained
    ex_kw = kw_explained[0]["explain"]
    assert ex_kw["vector_enabled"] is False
    assert "vector" not in ex_kw["ranks"]
    assert "vector" not in ex_kw["contributions"]
    assert "vector_score" not in ex_kw

    vectors = vectors_db_path(data_dir, pid)
    _enable(vectors, weight=1.0)
    store.conn.close()
    embed_project(graph_db, root, vectors, encoder, DEFAULT_MODEL)
    store = _read_store(graph_db)
    try:
        hyb_explained = search_json(store, "charge", None, 5, mode="hybrid", data_dir=data_dir, explain=True)
        assert hyb_explained
        ex_hyb = hyb_explained[0]["explain"]
        assert ex_hyb["vector_enabled"] is True
        assert "search" in ex_hyb["contributions"]
        assert "vector" in ex_hyb["contributions"]
    finally:
        store.conn.close()


def test_document_fallback_not_embedded_as_file(tmp_path: Path) -> None:
    _write(tmp_path / "proj")
    x = extract_document("talk.md", "hello world", file_id="talk.md#file", fallback_label="Bản chép lời talk")
    assert len(x.nodes) == 1 and x.nodes[0].kind == NodeKind.DOCUMENT


class TiedFakeEncoder:
    """Encoder giả tất định trả cùng vector đơn vị để tạo hoà điểm tuyệt đối cho test phân trang."""

    model_id = DEFAULT_MODEL.id
    dim = DEFAULT_MODEL.dim
    encoder_version = "tied-fake-v1"

    def encode(self, texts, *, query: bool = False):
        vec = [0.0] * self.dim
        vec[0] = 1.0
        return [list(vec) for _ in texts]


def test_d07_unfolded_config_provenance_and_v1_unverified_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """D07: lưu tên model unfolded + chiều trong cau_hinh; provenance chunk; kho v1 cũ gắn unverified, không từ chối."""
    encoder = _fake_semantic(monkeypatch)
    root = _write(tmp_path / "proj")
    data_dir = tmp_path / "data"
    graph_db = tmp_path / "g.db"
    store = _index(root, graph_db)
    pid = store.project_id()
    assert pid
    vectors = vectors_db_path(data_dir, pid)
    store.conn.close()

    _enable(vectors)
    res = embed_project(graph_db, root, vectors, encoder, DEFAULT_MODEL)
    assert res["unfolded_model"] == unfolded_model_name(DEFAULT_MODEL) == "Xenova/multilingual-e5-small"
    assert res["dim"] == DEFAULT_MODEL.dim
    assert res["index_fingerprint"]

    with closing(open_vectors_db(vectors)) as vconn:
        cfg = get_config(vconn)
        assert cfg["mo_hinh"] == DEFAULT_MODEL.id
        assert cfg["mo_hinh_unfolded"] == "Xenova/multilingual-e5-small"
        assert cfg["chieu"] == str(DEFAULT_MODEL.dim)
        assert cfg["encoder_version"]
        assert cfg["index_fingerprint"] == res["index_fingerprint"]
        rows = vconn.execute(
            "SELECT id_nut, line_start, line_end, file_hash, encoder_version FROM nut_vec"
        ).fetchall()
        assert len(rows) == 3
        for row in rows:
            assert row["line_start"] is not None and row["line_end"] is not None
            assert row["file_hash"] and len(row["file_hash"]) == 64
            assert row["encoder_version"] == cfg["encoder_version"]

    # Bản ghi thiếu offset chỉ hiển thị phạm vi biết được, không chia đều chuỗi để gắn dòng giả.
    store = _read_store(graph_db)
    try:
        doc_no_offset = Node(
            id="src/payments.py::Summary#document",
            kind=NodeKind.DOCUMENT,
            label="Summary",
            qualified_name="Summary",
            file="src/payments.py",
            line_start=None,
            line_end=None,
        )
        anat = embedding_anatomy(doc_no_offset, root, store, SourcePolicy(root, []))
        assert anat is not None
        assert anat["unit_kind"] == "document_chunk"
        assert anat["offset_known"] is False
        assert anat["body_range"] is None
    finally:
        store.conn.close()

    # Dựng kho v1 cũ thiếu 4 cột provenance và thiếu mo_hinh_unfolded/chieu trong cau_hinh.
    v1_path = tmp_path / "data_v1" / "semantic" / f"{pid}.db"
    v1_path.parent.mkdir(parents=True, exist_ok=True)
    import sqlite3
    import numpy as np

    raw_vec = np.asarray(encoder.encode(["charge payment"], query=False)[0], dtype="<f4").tobytes()
    v1 = sqlite3.connect(v1_path)
    v1.executescript(
        """
        PRAGMA user_version = 1;
        CREATE TABLE cau_hinh (khoa TEXT PRIMARY KEY, gia_tri TEXT NOT NULL);
        CREATE TABLE nut_vec (
            id_nut TEXT PRIMARY KEY,
            mo_hinh TEXT NOT NULL,
            chieu INTEGER NOT NULL,
            vec BLOB NOT NULL,
            ma_bam TEXT NOT NULL,
            cap_nhat_luc INTEGER NOT NULL
        );
        CREATE TABLE trang_thai_nhung (
            id INTEGER PRIMARY KEY, trang_thai TEXT, mo_hinh TEXT, da_nhung INTEGER,
            tong_nut INTEGER, lan_cuoi_nhung INTEGER, lan_cuoi_giu INTEGER,
            lan_cuoi_xoa INTEGER, cap_nhat_luc INTEGER, loi TEXT
        );
        INSERT INTO trang_thai_nhung VALUES (1, 'done', 'multilingual-e5-small', 1, 1, 1, 0, 0, 1000, NULL);
        """
    )
    v1.execute("INSERT INTO cau_hinh VALUES ('bat', '1'), ('mo_hinh', ?)", (DEFAULT_MODEL.id,))
    store = _read_store(graph_db)
    pay_node = next(n for n in store.all_nodes() if n.file == "src/payments.py" and n.kind == NodeKind.FUNCTION)
    v1.execute(
        "INSERT INTO nut_vec VALUES (?, ?, ?, ?, ?, ?)",
        (pay_node.id, DEFAULT_MODEL.id, DEFAULT_MODEL.dim, raw_vec, "a" * 64, 1000),
    )
    v1.commit()
    v1.close()

    try:
        health = retrieval_health(v1_path, graph_db, DEFAULT_MODEL, tmp_path / "data_v1" / "models")
        assert health["schema_version"] == 2
        assert health["absent_evidence_rule"] == "unverified_not_refused"
        assert health["counts"]["unverified"] == 1
        assert health["counts"]["verified"] == 0

        chunks = inspect_chunks(v1_path, store, root, DEFAULT_MODEL)
        assert chunks["total"] == 1
        assert chunks["items"][0]["provenance_status"] == "unverified"

        # Absent evidence never refuses: vẫn tìm được vector v1 cũ.
        clear_matrix_cache()
        hits = semantic_hits(store, root, "process payment", data_dir=tmp_path / "data_v1", limit=5)
        assert hits and hits[0][0].id == pay_node.id
    finally:
        store.conn.close()


def test_d07_overlapping_chunks_orphaned_and_incompatible_encoder_never_mixed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """G024 fixture: A có 2 chunk giao nhau, B mất nguồn (orphaned), C đổi encoder (không trộn vào điểm gộp)."""
    clear_matrix_cache()
    clear_snapshot_cache()
    enc = TiedFakeEncoder()
    monkeypatch.setattr(semantic_search_mod, "model_status", lambda *_a, **_k: {"installed": True, "verified": True})
    monkeypatch.setattr(semantic_search_mod, "get_encoder", lambda *_a, **_k: enc)

    root = _write(tmp_path / "proj", {
        "src/a.py": (
            "class AlphaOrder:\n"
            "    def step_one(self) -> int:\n"
            "        return 1\n"
            "    def step_two(self) -> int:\n"
            "        return 2\n"
        ),
        "src/b.py": "def beta_op() -> int:\n    return 1\n",
        "src/c.py": "def gamma_op() -> int:\n    return 1\n",
    })
    data_dir = tmp_path / "data"
    graph_db = tmp_path / "g.db"
    store = _index(root, graph_db)
    pid = store.project_id()
    assert pid
    vectors = vectors_db_path(data_dir, pid)
    store.conn.close()

    _enable(vectors)
    embed_project(graph_db, root, vectors, enc, DEFAULT_MODEL)

    # B mất nguồn sau lần quét lại; C đổi encoder trong nut_vec.
    (root / "src/b.py").unlink()
    graph_db2 = tmp_path / "g2.db"
    store2 = _index(root, graph_db2, project_id=pid)
    c_nodes = [n for n in store2.all_nodes() if n.file == "src/c.py" and n.kind == NodeKind.FUNCTION]
    assert len(c_nodes) == 1
    c_id = c_nodes[0].id
    store2.conn.close()

    with closing(open_vectors_db(vectors)) as vconn:
        vconn.execute("UPDATE nut_vec SET encoder_version = 'other-encoder-v9' WHERE id_nut = ?", (c_id,))
        vconn.commit()

    clear_matrix_cache()
    health = retrieval_health(vectors, graph_db2, DEFAULT_MODEL, data_dir / "models")
    assert health["counts"]["orphaned"] == 1
    assert health["counts"]["incompatible_encoder"] == 1
    assert health["counts"]["verified"] >= 2

    store2 = _read_store(graph_db2)
    try:
        chunks_a = inspect_chunks(vectors, store2, root, DEFAULT_MODEL, file="src/a.py")
        assert chunks_a["total"] >= 2
        # AlphaOrder (dòng 1..5) giao nhau với step_one/step_two (dòng 2..5)
        assert any(item["overlap_range"] is not None and item["overlap_with"] for item in chunks_a["items"])
        assert all(item["token_count"] and item["token_count"] > 0 for item in chunks_a["items"])

        # B mồ côi và C không tương thích không được lọt vào kết quả tìm kiếm ngữ nghĩa.
        hits = semantic_hits(store2, root, "order", data_dir=data_dir, limit=20)
        hit_ids = {n.id for n, _ in hits}
        assert all("b.py" not in nid for nid in hit_ids)
        assert c_id not in hit_ids
    finally:
        store2.conn.close()


def test_cursor_rejects_stale_index(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """D09: 3 tài liệu A, B, C hòa điểm với page_size=2 không lặp/sót; đổi index hoặc thu hồi quyền từ chối cursor cũ."""
    clear_matrix_cache()
    clear_snapshot_cache()
    enc = TiedFakeEncoder()
    monkeypatch.setattr(semantic_search_mod, "model_status", lambda *_a, **_k: {"installed": True, "verified": True})
    monkeypatch.setattr(semantic_search_mod, "get_encoder", lambda *_a, **_k: enc)

    root = _write(tmp_path / "proj", {
        "src/a_doc.py": "def alpha() -> int:\n    return 1\n",
        "src/b_doc.py": "def beta() -> int:\n    return 2\n",
        "src/c_doc.py": "def gamma() -> int:\n    return 3\n",
    })
    data_dir = tmp_path / "data"
    graph_db = tmp_path / "g.db"
    store = _index(root, graph_db)
    pid = store.project_id()
    assert pid
    vectors = vectors_db_path(data_dir, pid)
    store.conn.close()

    _enable(vectors)
    embed_project(graph_db, root, vectors, enc, DEFAULT_MODEL)

    store = _read_store(graph_db)
    try:
        # Trang 1 (page_size=2): [A, B]
        page1 = paginated_search(
            store, root, "tied query", mode="semantic", page_size=2, data_dir=data_dir, project_id=pid,
        )
        p1_ids = [item["id"] for item in page1["items"]]
        assert len(p1_ids) == 2
        assert p1_ids == sorted(p1_ids)
        assert p1_ids[0] == "src/a_doc.py::alpha#function"
        assert p1_ids[1] == "src/b_doc.py::beta#function"
        assert page1["has_more"] is True
        assert page1["next_cursor"]
        # Cursor tuyệt đối không nhồi mã nguồn thô.
        assert "def alpha" not in page1["next_cursor"] and "return 1" not in page1["next_cursor"]

        # Trang 2 với cursor v1: chỉ trả [C], không lặp A/B, không sót C.
        page2 = paginated_search(
            store, root, "tied query", mode="semantic", page_size=2,
            cursor=page1["next_cursor"], snapshot=page1["snapshot"],
            data_dir=data_dir, project_id=pid,
        )
        p2_ids = [item["id"] for item in page2["items"]]
        assert p2_ids == ["src/c_doc.py::gamma#function"]
        assert page2["has_more"] is False
        assert page2["next_cursor"] is None
        assert len(set(p1_ids) | set(p2_ids)) == 3

        # Cursor lỗi/giả mạo bị từ chối rõ ràng.
        with pytest.raises(InvalidCursorError):
            paginated_search(store, root, "tied query", mode="semantic", cursor="bad-token", data_dir=data_dir, project_id=pid)

        # Đổi truy vấn hoặc tuỳ chọn hiển thị với cursor cũ -> buộc chạy lại.
        with pytest.raises(StaleCursorError) as exc_q:
            paginated_search(
                store, root, "other query", mode="semantic", cursor=page1["next_cursor"], data_dir=data_dir, project_id=pid,
            )
        assert exc_q.value.code == "cursor_query_mismatch"

        with pytest.raises(StaleCursorError) as exc_opt:
            paginated_search(
                store, root, "tied query", mode="semantic", compact_tree=True,
                cursor=page1["next_cursor"], data_dir=data_dir, project_id=pid,
            )
        assert exc_opt.value.code == "cursor_scope_mismatch"

        # Thu hồi quyền tệp B qua .gitignore giữa trang 1 và trang 2 -> từ chối cursor cũ với stale_cursor_policy.
        (root / ".gitignore").write_text("src/b_doc.py\n", encoding="utf-8")
        with pytest.raises(StaleCursorError) as exc_pol:
            paginated_search(
                store, root, "tied query", mode="semantic",
                cursor=page1["next_cursor"], data_dir=data_dir, project_id=pid,
            )
        assert exc_pol.value.code == "stale_cursor_policy"
        (root / ".gitignore").unlink()

        # Đổi index giữa trang 1 và trang 2 (cập nhật hash/encoder trong nut_vec) -> từ chối cursor cũ.
        with closing(open_vectors_db(vectors)) as vconn:
            vconn.execute("UPDATE nut_vec SET ma_bam = ? WHERE id_nut = ?", ("f" * 64, p2_ids[0]))
            vconn.execute("DELETE FROM cau_hinh WHERE khoa = 'index_fingerprint'")
            vconn.commit()
        clear_matrix_cache()
        with pytest.raises(StaleCursorError) as exc_idx:
            paginated_search(
                store, root, "tied query", mode="semantic",
                cursor=page1["next_cursor"], data_dir=data_dir, project_id=pid,
            )
        assert exc_idx.value.code == "stale_cursor_index"
    finally:
        store.conn.close()


def test_keyword_pagination_without_vectors_and_dict_cursor_snapshot(tmp_path: Path) -> None:
    """Regression: mode keyword chưa bật vector DB (`idx=none`) + snapshot/cursor dạng dict từ UI phân trang 1→2 mượt, vẫn chặn drift thật."""
    clear_snapshot_cache()
    root = _write(tmp_path / "proj_kw", {
        "src/course_a.py": "def course_alpha() -> int:\n    return 1\n",
        "src/course_b.py": "def course_beta() -> int:\n    return 2\n",
        "src/course_c.py": "def course_gamma() -> int:\n    return 3\n",
    })
    graph_db = tmp_path / "g_kw.db"
    store = _index(root, graph_db)
    pid = store.project_id()
    assert pid
    data_dir = tmp_path / "data_empty"  # chưa hề tạo thư mục semantic/<pid>.db

    try:
        ui_snapshot = {
            "revision": "0",
            "policy": None,
            "policy_digest": None,
            "index_fingerprint": None,
        }
        p1 = paginated_search(
            store, root, "course", mode="keyword", scope="all",
            page_size=2, snapshot=ui_snapshot, data_dir=data_dir, project_id=pid,
        )
        assert len(p1["items"]) == 2
        assert p1["has_more"] is True and p1["cursor"] is not None

        # Trang 2 gửi cả dict SemanticSearchCursor lẫn UI snapshot dict (revision="0", index_fingerprint=None)
        p2 = paginated_search(
            store, root, "course", mode="keyword", scope="all",
            page_size=2, cursor=p1["cursor"], snapshot=ui_snapshot,
            data_dir=data_dir, project_id=pid,
        )
        assert len(p2["items"]) == 2
        assert not ({it["id"] for it in p1["items"]} & {it["id"] for it in p2["items"]})

        # Duyệt hết các trang còn lại, không lặp/sót mục nào.
        seen_ids = [it["id"] for it in [*p1["items"], *p2["items"]]]
        cur = p2["cursor"]
        while cur is not None:
            nxt = paginated_search(
                store, root, "course", mode="keyword", scope="all",
                page_size=2, cursor=cur, snapshot=ui_snapshot,
                data_dir=data_dir, project_id=pid,
            )
            seen_ids.extend(it["id"] for it in nxt["items"])
            cur = nxt["cursor"]
        assert len(seen_ids) == p1["total_in_snapshot"] == len(set(seen_ids))

        # Cũng chấp nhận snapshot="none" khi ở mode keyword chưa có vector DB.
        p2_none = paginated_search(
            store, root, "course", mode="keyword", scope="all",
            page_size=2, cursor=p1["next_cursor"], snapshot="none",
            data_dir=data_dir, project_id=pid,
        )
        assert [it["id"] for it in p2_none["items"]] == [it["id"] for it in p2["items"]]

        # Nhưng nếu truyền index_fingerprint / policy_digest / revision thật bị lệch -> vẫn từ chối.
        with pytest.raises(StaleCursorError) as exc_fp:
            paginated_search(
                store, root, "course", mode="keyword", scope="all",
                cursor=p1["cursor"], snapshot={"index_fingerprint": "real-fp-v2"},
                data_dir=data_dir, project_id=pid,
            )
        assert exc_fp.value.code == "stale_cursor_index"

        with pytest.raises(StaleCursorError) as exc_pol:
            paginated_search(
                store, root, "course", mode="keyword", scope="all",
                cursor=p1["cursor"], snapshot={"policy_digest": "deadbeef" * 8},
                data_dir=data_dir, project_id=pid,
            )
        assert exc_pol.value.code == "stale_cursor_policy"
    finally:
        store.conn.close()


def test_inspect_chunks_offset_and_status_filter(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Regression: inspect_chunks lọc theo status trước khi cắt offset:offset+limit và trả đồng thời items & chunks."""
    encoder = _fake_semantic(monkeypatch)
    root = _write(tmp_path / "proj_chunks")
    data_dir = tmp_path / "data_chunks"
    graph_db = tmp_path / "g_chunks.db"
    store = _index(root, graph_db)
    pid = store.project_id()
    assert pid
    vectors = vectors_db_path(data_dir, pid)
    store.conn.close()

    _enable(vectors)
    embed_project(graph_db, root, vectors, encoder, DEFAULT_MODEL)
    # Gắn 2 dòng thành unverified (file_hash = NULL) và 1 dòng vẫn verified.
    with closing(open_vectors_db(vectors)) as vconn:
        nids = [str(r[0]) for r in vconn.execute("SELECT id_nut FROM nut_vec ORDER BY id_nut").fetchall()]
        assert len(nids) == 3
        vconn.execute("UPDATE nut_vec SET file_hash = NULL WHERE id_nut IN (?, ?)", (nids[0], nids[1]))
        vconn.commit()

    store = _read_store(graph_db)
    try:
        res = inspect_chunks(vectors, store, root, DEFAULT_MODEL, status="unverified", offset=1, limit=5)
        assert res["total"] == 2
        assert res["offset"] == 1
        assert len(res["items"]) == 1
        assert res["chunks"] == res["items"]
        assert res["items"][0]["node_id"] == nids[1]
        assert res["items"][0]["provenance_status"] == "unverified"
    finally:
        store.conn.close()
