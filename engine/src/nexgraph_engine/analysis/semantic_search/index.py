"""Kho vector SQLite riêng (`<data_dir>/semantic/<project_id>.db`) và nhúng tăng dần theo hash nội dung."""
from __future__ import annotations

import hashlib
import sqlite3
import threading
import time
from collections.abc import Callable, Iterable
from contextlib import closing, suppress
from pathlib import Path

from nexgraph_engine.analysis.policy import MAX_MODEL_SOURCE_BYTES, SourcePolicy, safe_project_path
from nexgraph_engine.analysis.semantic_search.catalog import EmbeddingModelDef, model_status
from nexgraph_engine.analysis.semantic_search.encoder import Encoder
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.schema.db import connect_sqlite, open_graph_db
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Node

VECTORS_SCHEMA_VERSION = 1
VECTORS_DIR_NAME = "semantic"
MAX_BODY_LINES = 30
MAX_TEXT_CHARS = 1600
_STRUCTURAL_KINDS = frozenset({NodeKind.REPOSITORY, NodeKind.DIRECTORY, NodeKind.FILE, NodeKind.PACKAGE, NodeKind.MODULE})

VECTORS_SQL = """
CREATE TABLE IF NOT EXISTS cau_hinh (
    khoa TEXT PRIMARY KEY,
    gia_tri TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS nut_vec (
    id_nut TEXT PRIMARY KEY,
    mo_hinh TEXT NOT NULL,
    chieu INTEGER NOT NULL CHECK (chieu BETWEEN 1 AND 4096),
    vec BLOB NOT NULL,
    ma_bam TEXT NOT NULL CHECK (length(ma_bam) = 64),
    cap_nhat_luc INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_nut_vec_mo_hinh ON nut_vec (mo_hinh);
CREATE TABLE IF NOT EXISTS trang_thai_nhung (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    trang_thai TEXT NOT NULL DEFAULT 'idle' CHECK (trang_thai IN ('idle', 'running', 'done', 'error')),
    mo_hinh TEXT,
    da_nhung INTEGER NOT NULL DEFAULT 0,
    tong_nut INTEGER NOT NULL DEFAULT 0,
    lan_cuoi_nhung INTEGER NOT NULL DEFAULT 0,
    lan_cuoi_giu INTEGER NOT NULL DEFAULT 0,
    lan_cuoi_xoa INTEGER NOT NULL DEFAULT 0,
    cap_nhat_luc INTEGER NOT NULL DEFAULT 0,
    loi TEXT
);
INSERT OR IGNORE INTO trang_thai_nhung (id) VALUES (1);
"""


def vectors_db_path(data_dir: Path, project_id: str) -> Path:
    return Path(data_dir) / VECTORS_DIR_NAME / f"{project_id}.db"


def open_vectors_db(path: Path, *, create: bool = False) -> sqlite3.Connection:
    """Mở kho vector (mọi kết nối bật trusted_schema = OFF + foreign_keys = ON)."""
    target = Path(path)
    if not create and not target.is_file():
        raise FileNotFoundError(target)
    if create:
        target.parent.mkdir(parents=True, exist_ok=True)
    conn = connect_sqlite(target)
    try:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA busy_timeout = 5000")
        conn.execute("PRAGMA foreign_keys = ON")
        if create:
            with suppress(sqlite3.OperationalError):
                conn.execute("PRAGMA journal_mode = WAL")
            conn.executescript(VECTORS_SQL)
            conn.execute(f"PRAGMA user_version = {VECTORS_SCHEMA_VERSION}")
            conn.commit()
        version = int(conn.execute("PRAGMA user_version").fetchone()[0])
        if version > VECTORS_SCHEMA_VERSION:
            raise RuntimeError(f"Kho vector phiên bản {version} mới hơn ứng dụng")
    except BaseException:
        conn.close()
        raise
    return conn


def get_config(conn: sqlite3.Connection) -> dict[str, str]:
    return {str(row["khoa"]): str(row["gia_tri"]) for row in conn.execute("SELECT khoa, gia_tri FROM cau_hinh")}


def set_config(conn: sqlite3.Connection, key: str, value: str) -> None:
    conn.execute("INSERT INTO cau_hinh (khoa, gia_tri) VALUES (?, ?) ON CONFLICT(khoa) DO UPDATE SET gia_tri = excluded.gia_tri", (key, value))


def is_enabled(conn: sqlite3.Connection) -> bool:
    return get_config(conn).get("bat") == "1"


def vector_weight(conn: sqlite3.Connection) -> float:
    raw = get_config(conn).get("trong_so", "1.0")
    try:
        value = float(raw)
    except ValueError:
        return 1.0
    return value if 0.0 < value <= 10.0 else 1.0


def read_index_state(conn: sqlite3.Connection) -> dict:
    row = conn.execute("SELECT * FROM trang_thai_nhung WHERE id = 1").fetchone()
    embedded = int(conn.execute("SELECT count(*) FROM nut_vec").fetchone()[0])
    return {
        "state": str(row["trang_thai"]) if row else "idle",
        "model": row["mo_hinh"] if row else None,
        "embedded": embedded,
        "total": int(row["tong_nut"]) if row else 0,
        "done": int(row["da_nhung"]) if row else 0,
        "last_embedded": int(row["lan_cuoi_nhung"]) if row else 0,
        "last_unchanged": int(row["lan_cuoi_giu"]) if row else 0,
        "last_removed": int(row["lan_cuoi_xoa"]) if row else 0,
        "updated_at": int(row["cap_nhat_luc"]) if row else 0,
        "error": row["loi"] if row else None,
    }


def _read_excerpt(root: Path, rel: str, start: int, end: int) -> str | None:
    """Đọc đoạn dòng trong root bằng safe_project_path (chặn thoát gốc/symlink), bỏ qua lỗi đọc."""
    try:
        path = safe_project_path(root, rel)
        if path.stat().st_size > MAX_MODEL_SOURCE_BYTES:
            return None
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except (ApiError, OSError, ValueError):
        return None
    return "\n".join(lines[max(0, start - 1):max(start - 1, end)])


def embedding_text(node: Node, root: Path, store: GraphStore, source: SourcePolicy, *, max_lines: int = MAX_BODY_LINES) -> str | None:
    """Văn bản nhúng một nút: tên đầy đủ, chữ ký, docstring + thân ngắn đã lọc qua SourcePolicy."""
    if node.file is None or not source.allows(node.file):
        return None
    parts = [f"{node.kind.value}: {node.qualified_name or node.label}"]
    if node.signature:
        parts.append(node.signature)
    if node.doc:
        parts.append(node.doc)
    if node.line_start is not None and node.line_start > 1:
        # Ngữ cảnh tệp (docstring module, chú thích đầu tệp) giúp câu truy vấn tiếng Việt khớp mô tả nghiệp vụ.
        header_end = min(12, node.line_start - 1)
        header_text = _read_excerpt(root, node.file, 1, header_end)
        if header_text:
            parts.append(header_text.strip()[:800])
    if node.line_start is not None and node.line_end is not None:
        end = min(node.line_end, node.line_start + max_lines - 1)
        code_text = _read_excerpt(root, node.file, node.line_start, end)
        if code_text:
            parts.append(code_text[:MAX_TEXT_CHARS])
    text = "\n".join(parts).strip()
    return text[:4000] if text else None


def _collect_nodes(store: GraphStore, root: Path, source: SourcePolicy) -> dict[str, tuple[Node, str]]:
    out: dict[str, tuple[Node, str]] = {}
    for node in store.all_nodes():
        if node.kind in _STRUCTURAL_KINDS or node.is_test or node.file is None:
            continue
        text = embedding_text(node, root, store, source)
        if text is None:
            continue
        out[node.id] = (node, text)
    return out


def _set_state(conn: sqlite3.Connection, *, state: str, model: str, total: int, done: int, error: str | None = None,
               last_embedded: int | None = None, last_unchanged: int | None = None, last_removed: int | None = None) -> None:
    current = conn.execute("SELECT * FROM trang_thai_nhung WHERE id = 1").fetchone()
    conn.execute(
        "UPDATE trang_thai_nhung SET trang_thai = ?, mo_hinh = ?, da_nhung = ?, tong_nut = ?, loi = ?, cap_nhat_luc = ?,"
        " lan_cuoi_nhung = ?, lan_cuoi_giu = ?, lan_cuoi_xoa = ? WHERE id = 1",
        (
            state, model, done, total, error, int(time.time()),
            current["lan_cuoi_nhung"] if last_embedded is None else last_embedded,
            current["lan_cuoi_giu"] if last_unchanged is None else last_unchanged,
            current["lan_cuoi_xoa"] if last_removed is None else last_removed,
        ),
    )
    conn.commit()


def embed_project(
    graph_db: Path,
    root: Path,
    vectors_path: Path,
    encoder: Encoder,
    model: EmbeddingModelDef,
    *,
    on_progress: Callable[[dict], None] | None = None,
    cancel: threading.Event | None = None,
    transcripts_dir: Path | None = None,
    sources_dir: Path | None = None,
    batch_size: int = 16,
) -> dict:
    """Nhúng/cập nhật tăng dần: chỉ nút đổi hash hoặc nút mới; xoá vector của nút đã mất. Tắt cờ thì gọi hàm này vẫn được (do service kiểm)."""
    started = time.perf_counter()
    with closing(open_graph_db(graph_db, read_only=True)) as graph_conn:
        store = GraphStore(graph_conn)
        source = SourcePolicy(Path(root), store.last_exclude())
        nodes = _collect_nodes(store, Path(root), source)
        with closing(open_vectors_db(vectors_path, create=True)) as conn:
            existing = {str(row["id_nut"]): (str(row["mo_hinh"]), str(row["ma_bam"])) for row in conn.execute("SELECT id_nut, mo_hinh, ma_bam FROM nut_vec")}
            import numpy as np
            hashes = {nid: hashlib.sha256(text.encode("utf-8")).hexdigest() for nid, (_node, text) in nodes.items()}
            changed = [nid for nid, digest in hashes.items() if existing.get(nid) != (model.id, digest)]
            removed = [nid for nid in existing if nid not in hashes]
            unchanged = len(nodes) - len(changed)
            total = len(nodes)
            _set_state(conn, state="running", model=model.id, total=total, done=unchanged, error=None,
                       last_embedded=0, last_unchanged=unchanged, last_removed=len(removed))
            for index in range(0, len(removed), 400):
                chunk = removed[index:index + 400]
                conn.execute(f"DELETE FROM nut_vec WHERE id_nut IN ({','.join('?' * len(chunk))})", chunk)
            conn.commit()
            embedded = 0
            try:
                for offset in range(0, len(changed), max(1, batch_size)):
                    if cancel is not None and cancel.is_set():
                        _set_state(conn, state="idle", model=model.id, total=total, done=unchanged + embedded, error=None,
                                   last_embedded=embedded, last_unchanged=unchanged, last_removed=len(removed))
                        return {"total": total, "embedded": embedded, "unchanged": unchanged, "removed": len(removed), "cancelled": True}
                    batch_ids = changed[offset:offset + max(1, batch_size)]
                    texts = [nodes[nid][1] for nid in batch_ids]
                    vectors = encoder.encode(texts, query=False)
                    if len(vectors) != len(batch_ids):
                        raise RuntimeError("Encoder trả sai số vector")
                    now = int(time.time())
                    rows = []
                    for nid, vector in zip(batch_ids, vectors, strict=True):
                        arr = np.asarray(vector, dtype="<f4").reshape(-1)
                        if arr.size != model.dim:
                            raise RuntimeError(f"Sai chiều vector: {arr.size} != {model.dim}")
                        norm = float(np.linalg.norm(arr))
                        if norm > 0:
                            arr = arr / norm
                        rows.append((nid, model.id, int(arr.size), arr.tobytes(), hashes[nid], now))
                    conn.executemany(
                        "INSERT INTO nut_vec (id_nut, mo_hinh, chieu, vec, ma_bam, cap_nhat_luc) VALUES (?, ?, ?, ?, ?, ?)"
                        " ON CONFLICT(id_nut) DO UPDATE SET mo_hinh = excluded.mo_hinh, chieu = excluded.chieu,"
                        " vec = excluded.vec, ma_bam = excluded.ma_bam, cap_nhat_luc = excluded.cap_nhat_luc",
                        rows,
                    )
                    embedded += len(batch_ids)
                    conn.execute("UPDATE trang_thai_nhung SET da_nhung = ?, cap_nhat_luc = ? WHERE id = 1",
                                 (unchanged + embedded, int(time.time())))
                    conn.commit()
                    if on_progress is not None:
                        on_progress({"state": "running", "done": unchanged + embedded, "total": total, "embedded": embedded})
            except BaseException as exc:
                _set_state(conn, state="error", model=model.id, total=total, done=unchanged + embedded, error=str(exc)[:500],
                           last_embedded=embedded, last_unchanged=unchanged, last_removed=len(removed))
                raise
            _set_state(conn, state="done", model=model.id, total=total, done=total, error=None,
                       last_embedded=embedded, last_unchanged=unchanged, last_removed=len(removed))
            return {
                "total": total, "embedded": embedded, "unchanged": unchanged, "removed": len(removed),
                "cancelled": False, "seconds": round(time.perf_counter() - started, 3),
            }


def vectors_overview(vectors_path: Path, model: EmbeddingModelDef, models_root: Path) -> dict:
    """Trạng thái tổng hợp cho API/UI (không tạo tệp nếu dự án chưa từng bật)."""
    status = model_status(model, models_root)
    if not Path(vectors_path).is_file():
        return {
            "enabled": False, "weight": 1.0, "model": status,
            "index": {"state": "idle", "model": None, "embedded": 0, "total": 0, "done": 0,
                      "last_embedded": 0, "last_unchanged": 0, "last_removed": 0, "updated_at": 0, "error": None},
        }
    with closing(open_vectors_db(vectors_path)) as conn:
        return {"enabled": is_enabled(conn), "weight": vector_weight(conn), "model": status, "index": read_index_state(conn)}


def iter_vector_rows(conn: sqlite3.Connection, model_id: str) -> Iterable[sqlite3.Row]:
    return conn.execute("SELECT id_nut, vec, chieu FROM nut_vec WHERE mo_hinh = ?", (model_id,))
