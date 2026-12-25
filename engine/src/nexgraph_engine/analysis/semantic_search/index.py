"""Kho vector SQLite riêng (`<data_dir>/semantic/<project_id>.db`) và nhúng tăng dần theo hash nội dung."""
from __future__ import annotations

import hashlib
import json
import sqlite3
import threading
import time
from collections.abc import Callable, Iterable
from contextlib import closing, suppress
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from nexgraph_engine.analysis.policy import MAX_MODEL_SOURCE_BYTES, SourcePolicy, protected_source, safe_project_path
from nexgraph_engine.analysis.semantic_search.catalog import EmbeddingModelDef, model_status
from nexgraph_engine.analysis.semantic_search.encoder import Encoder
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import is_valid_sha256
from nexgraph_engine.core.schema.db import connect_sqlite, open_graph_db, validate_db_path
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.indexing.index.extra_sources import is_source_path
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Node

VECTORS_SCHEMA_VERSION = 2
VECTORS_DIR_NAME = "semantic"
MAX_BODY_LINES = 30
MAX_TEXT_CHARS = 1600
_STRUCTURAL_KINDS = frozenset({NodeKind.REPOSITORY, NodeKind.DIRECTORY, NodeKind.FILE, NodeKind.PACKAGE, NodeKind.MODULE})
_VECTORS_V2_COLUMNS = (
    ("line_start", "INTEGER DEFAULT NULL"),
    ("line_end", "INTEGER DEFAULT NULL"),
    ("file_hash", "TEXT DEFAULT NULL"),
    ("encoder_version", "TEXT DEFAULT NULL"),
)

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
    cap_nhat_luc INTEGER NOT NULL,
    line_start INTEGER DEFAULT NULL,
    line_end INTEGER DEFAULT NULL,
    file_hash TEXT DEFAULT NULL,
    encoder_version TEXT DEFAULT NULL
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


def _migrate_vectors_1_to_2(conn: sqlite3.Connection) -> None:
    """Di trú kho vector v1 → v2 luỹ đẳng trong BEGIN IMMEDIATE, bổ sung 4 cột provenance nullable."""
    conn.isolation_level = None
    try:
        conn.execute("BEGIN IMMEDIATE")
        actual = int(conn.execute("PRAGMA user_version").fetchone()[0])
        if 0 < actual < VECTORS_SCHEMA_VERSION:
            cols = {str(r[1]) for r in conn.execute("PRAGMA table_info(nut_vec)")}
            if cols:
                for col, ddl in _VECTORS_V2_COLUMNS:
                    if col not in cols:
                        conn.execute(f"ALTER TABLE nut_vec ADD COLUMN {col} {ddl}")
            conn.execute(f"PRAGMA user_version = {VECTORS_SCHEMA_VERSION}")
        conn.execute("COMMIT")
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    finally:
        with suppress(sqlite3.ProgrammingError):
            conn.isolation_level = "DEFERRED"


def open_vectors_db(path: Path, *, create: bool = False) -> sqlite3.Connection:
    """Mở kho vector (mọi kết nối bật trusted_schema = OFF + foreign_keys = ON)."""
    target = Path(path)
    validate_db_path(target)
    if not create and not target.is_file():
        raise FileNotFoundError(target)
    if create:
        target.parent.mkdir(parents=True, exist_ok=True)
    conn = connect_sqlite(target)
    try:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA busy_timeout = 5000")
        conn.execute("PRAGMA foreign_keys = ON")
        version = int(conn.execute("PRAGMA user_version").fetchone()[0])
        if version > VECTORS_SCHEMA_VERSION:
            raise RuntimeError(f"Kho vector phiên bản {version} mới hơn ứng dụng")
        if version == 0 and create:
            with suppress(sqlite3.OperationalError):
                conn.execute("PRAGMA journal_mode = WAL")
            conn.isolation_level = None
            try:
                conn.execute("BEGIN IMMEDIATE")
                if int(conn.execute("PRAGMA user_version").fetchone()[0]) == 0:
                    for stmt in VECTORS_SQL.split(";"):
                        stmt = stmt.strip()
                        if stmt:
                            conn.execute(stmt)
                    conn.execute(f"PRAGMA user_version = {VECTORS_SCHEMA_VERSION}")
                conn.execute("COMMIT")
            except BaseException:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                raise
            finally:
                with suppress(sqlite3.ProgrammingError):
                    conn.isolation_level = "DEFERRED"
        elif 0 < version < VECTORS_SCHEMA_VERSION:
            _migrate_vectors_1_to_2(conn)
            if create:
                with suppress(sqlite3.OperationalError):
                    conn.execute("PRAGMA journal_mode = WAL")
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


def unfolded_model_name(model: EmbeddingModelDef) -> str:
    """Tên model gốc chưa gập/rút gọn (ví dụ `Xenova/multilingual-e5-small`)."""
    explicit = getattr(model, "unfolded_name", None)
    if isinstance(explicit, str) and explicit.strip():
        return explicit.strip()
    for url_attr in ("source_url", "license_url"):
        raw_url = getattr(model, url_attr, None)
        if isinstance(raw_url, str) and raw_url.strip():
            parsed = urlparse(raw_url.strip())
            parts = [p for p in parsed.path.split("/") if p]
            if parsed.hostname and "huggingface.co" in parsed.hostname.lower() and len(parts) >= 2:
                return f"{parts[0]}/{parts[1]}"
    return model.id


def resolve_encoder_version(model: EmbeddingModelDef, encoder: Any | None = None) -> str:
    """Phiên bản encoder gắn vào provenance vector (`encoder.encoder_version` hoặc `<model.id>@<rev>`)."""
    if encoder is not None:
        enc_ver = getattr(encoder, "encoder_version", None)
        if isinstance(enc_ver, str) and enc_ver.strip():
            return enc_ver.strip()
    rev = getattr(model, "revision", None)
    if isinstance(rev, str) and rev.strip():
        return f"{model.id}@{rev.strip()[:12]}"
    return model.id


def compute_index_fingerprint(conn: sqlite3.Connection) -> str | None:
    """Dấu vân tay SHA-256 tất định của kho vector (model unfolded, chiều, encoder_version, schema và các vector)."""
    cfg = get_config(conn)
    schema_ver = int(conn.execute("PRAGMA user_version").fetchone()[0])
    rows = conn.execute(
        "SELECT id_nut, mo_hinh, chieu, ma_bam, line_start, line_end, file_hash, encoder_version"
        " FROM nut_vec ORDER BY id_nut"
    ).fetchall()
    if not rows and not cfg.get("mo_hinh") and not cfg.get("mo_hinh_unfolded"):
        return None
    payload = {
        "schema_version": schema_ver,
        "model": cfg.get("mo_hinh"),
        "unfolded_model": cfg.get("mo_hinh_unfolded"),
        "chieu": cfg.get("chieu"),
        "encoder_version": cfg.get("encoder_version"),
        "rows": [
            [
                str(r["id_nut"]),
                str(r["mo_hinh"]),
                int(r["chieu"]),
                str(r["ma_bam"]),
                r["line_start"],
                r["line_end"],
                r["file_hash"],
                r["encoder_version"],
            ]
            for r in rows
        ],
    }
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def read_index_state(conn: sqlite3.Connection) -> dict:
    row = conn.execute("SELECT * FROM trang_thai_nhung WHERE id = 1").fetchone()
    embedded = int(conn.execute("SELECT count(*) FROM nut_vec").fetchone()[0])
    cfg = get_config(conn)
    schema_ver = int(conn.execute("PRAGMA user_version").fetchone()[0])
    dim_val: int | None = None
    if cfg.get("chieu"):
        with suppress(ValueError):
            dim_val = int(cfg["chieu"])
    return {
        "state": str(row["trang_thai"]) if row else "idle",
        "model": row["mo_hinh"] if row else None,
        "unfolded_model": cfg.get("mo_hinh_unfolded"),
        "dim": dim_val,
        "encoder_version": cfg.get("encoder_version"),
        "schema_version": schema_ver,
        "index_fingerprint": cfg.get("index_fingerprint") or compute_index_fingerprint(conn),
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


def _estimate_token_count(text: str) -> int:
    if not text:
        return 0
    return max(len(text.split()), (len(text) + 3) // 4)


def embedding_anatomy(
    node: Node,
    root: Path,
    store: GraphStore,
    source: SourcePolicy,
    *,
    max_lines: int = MAX_BODY_LINES,
) -> dict[str, Any] | None:
    """Giải phẫu đoạn văn bản nhúng của nút/chunk (đầu, thân, phạm vi dòng thật, số token), tôn trọng SourcePolicy."""
    if node.file is None or not source.allows(node.file):
        return None
    parts = [f"{node.kind.value}: {node.qualified_name or node.label}"]
    if node.signature:
        parts.append(node.signature)
    if node.doc:
        parts.append(node.doc)

    header_text: str | None = None
    header_range: list[int] | None = None
    if node.line_start is not None and node.line_start > 1:
        # Ngữ cảnh tệp (docstring module, chú thích đầu tệp) giúp câu truy vấn tiếng Việt khớp mô tả nghiệp vụ.
        header_end = min(12, node.line_start - 1)
        raw_header = _read_excerpt(root, node.file, 1, header_end)
        if raw_header:
            header_text = raw_header.strip()[:800]
            header_range = [1, header_end]
            parts.append(header_text)

    body_text: str | None = None
    body_range: list[int] | None = None
    body_truncated = False
    offset_known = node.line_start is not None and node.line_end is not None
    if node.line_start is not None and node.line_end is not None:
        end = min(node.line_end, node.line_start + max_lines - 1)
        raw_body = _read_excerpt(root, node.file, node.line_start, end)
        if raw_body:
            body_truncated = end < node.line_end or len(raw_body) > MAX_TEXT_CHARS
            body_text = raw_body[:MAX_TEXT_CHARS]
            body_range = [node.line_start, end]
            parts.append(body_text)

    full_text = "\n".join(parts).strip()
    if not full_text:
        return None
    text = full_text[:4000]
    unit_kind = (
        "document_chunk"
        if node.kind in (NodeKind.DOCUMENT, NodeKind.CONCEPT) or is_source_path(node.file)
        else "node"
    )
    return {
        "text": text,
        "unit_kind": unit_kind,
        "header_text": header_text,
        "header_range": header_range,
        "body_text": body_text,
        "body_range": body_range,
        "offset_known": offset_known,
        "truncated": body_truncated or len(full_text) > 4000,
        "token_count": _estimate_token_count(text),
        "char_count": len(text),
    }


def embedding_text(node: Node, root: Path, store: GraphStore, source: SourcePolicy, *, max_lines: int = MAX_BODY_LINES) -> str | None:
    """Văn bản nhúng một nút: tên đầy đủ, chữ ký, docstring + thân ngắn đã lọc qua SourcePolicy."""
    anatomy = embedding_anatomy(node, root, store, source, max_lines=max_lines)
    return str(anatomy["text"]) if anatomy is not None else None


def _file_hash_for_node(store: GraphStore, node: Node) -> str | None:
    if not node.file:
        return None
    rec = store.file_record(node.file)
    if rec is not None and is_valid_sha256(rec.sha256):
        return rec.sha256
    return None


def _collect_nodes(store: GraphStore, root: Path, source: SourcePolicy) -> dict[str, tuple[Node, str, str | None]]:
    out: dict[str, tuple[Node, str, str | None]] = {}
    for node in store.all_nodes():
        if node.kind in _STRUCTURAL_KINDS or node.is_test or node.file is None:
            continue
        text = embedding_text(node, root, store, source)
        if text is None:
            continue
        out[node.id] = (node, text, _file_hash_for_node(store, node))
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
    """Nhúng/cập nhật tăng dần: chỉ nút đổi hash/provenance hoặc nút mới; xoá vector của nút đã mất."""
    started = time.perf_counter()
    unfolded = unfolded_model_name(model)
    enc_ver = resolve_encoder_version(model, encoder)
    with closing(open_graph_db(graph_db, read_only=True)) as graph_conn:
        store = GraphStore(graph_conn)
        source = SourcePolicy(Path(root), store.last_exclude())
        nodes = _collect_nodes(store, Path(root), source)
        with closing(open_vectors_db(vectors_path, create=True)) as conn:
            set_config(conn, "mo_hinh", model.id)
            set_config(conn, "mo_hinh_unfolded", unfolded)
            set_config(conn, "chieu", str(model.dim))
            set_config(conn, "encoder_version", enc_ver)
            conn.commit()
            existing = {
                str(row["id_nut"]): (
                    str(row["mo_hinh"]),
                    int(row["chieu"]),
                    str(row["ma_bam"]),
                    row["line_start"],
                    row["line_end"],
                    row["file_hash"],
                    row["encoder_version"],
                )
                for row in conn.execute(
                    "SELECT id_nut, mo_hinh, chieu, ma_bam, line_start, line_end, file_hash, encoder_version FROM nut_vec"
                )
            }
            import numpy as np

            hashes = {nid: hashlib.sha256(text.encode("utf-8")).hexdigest() for nid, (_node, text, _fh) in nodes.items()}
            changed = [
                nid
                for nid, digest in hashes.items()
                if existing.get(nid)
                != (model.id, model.dim, digest, nodes[nid][0].line_start, nodes[nid][0].line_end, nodes[nid][2], enc_ver)
            ]
            removed = [nid for nid in existing if nid not in hashes]
            unchanged = len(nodes) - len(changed)
            total = len(nodes)
            _set_state(
                conn,
                state="running",
                model=model.id,
                total=total,
                done=unchanged,
                error=None,
                last_embedded=0,
                last_unchanged=unchanged,
                last_removed=len(removed),
            )
            for index in range(0, len(removed), 400):
                chunk = removed[index:index + 400]
                conn.execute(f"DELETE FROM nut_vec WHERE id_nut IN ({','.join('?' * len(chunk))})", chunk)
            conn.commit()
            embedded = 0
            try:
                for offset in range(0, len(changed), max(1, batch_size)):
                    if cancel is not None and cancel.is_set():
                        fp = compute_index_fingerprint(conn)
                        if fp is not None:
                            set_config(conn, "index_fingerprint", fp)
                        _set_state(
                            conn,
                            state="idle",
                            model=model.id,
                            total=total,
                            done=unchanged + embedded,
                            error=None,
                            last_embedded=embedded,
                            last_unchanged=unchanged,
                            last_removed=len(removed),
                        )
                        return {
                            "total": total,
                            "embedded": embedded,
                            "unchanged": unchanged,
                            "removed": len(removed),
                            "cancelled": True,
                            "index_fingerprint": fp,
                            "model": model.id,
                            "unfolded_model": unfolded,
                            "dim": model.dim,
                            "encoder_version": enc_ver,
                        }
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
                        node_obj, _txt, fhash = nodes[nid]
                        rows.append((
                            nid,
                            model.id,
                            int(arr.size),
                            arr.tobytes(),
                            hashes[nid],
                            now,
                            node_obj.line_start,
                            node_obj.line_end,
                            fhash,
                            enc_ver,
                        ))
                    conn.executemany(
                        "INSERT INTO nut_vec"
                        " (id_nut, mo_hinh, chieu, vec, ma_bam, cap_nhat_luc, line_start, line_end, file_hash, encoder_version)"
                        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                        " ON CONFLICT(id_nut) DO UPDATE SET mo_hinh = excluded.mo_hinh, chieu = excluded.chieu,"
                        " vec = excluded.vec, ma_bam = excluded.ma_bam, cap_nhat_luc = excluded.cap_nhat_luc,"
                        " line_start = excluded.line_start, line_end = excluded.line_end,"
                        " file_hash = excluded.file_hash, encoder_version = excluded.encoder_version",
                        rows,
                    )
                    embedded += len(batch_ids)
                    conn.execute(
                        "UPDATE trang_thai_nhung SET da_nhung = ?, cap_nhat_luc = ? WHERE id = 1",
                        (unchanged + embedded, int(time.time())),
                    )
                    conn.commit()
                    if on_progress is not None:
                        on_progress({"state": "running", "done": unchanged + embedded, "total": total, "embedded": embedded})
            except BaseException as exc:
                _set_state(
                    conn,
                    state="error",
                    model=model.id,
                    total=total,
                    done=unchanged + embedded,
                    error=str(exc)[:500],
                    last_embedded=embedded,
                    last_unchanged=unchanged,
                    last_removed=len(removed),
                )
                raise
            fp = compute_index_fingerprint(conn)
            if fp is not None:
                set_config(conn, "index_fingerprint", fp)
            _set_state(
                conn,
                state="done",
                model=model.id,
                total=total,
                done=total,
                error=None,
                last_embedded=embedded,
                last_unchanged=unchanged,
                last_removed=len(removed),
            )
            return {
                "total": total,
                "embedded": embedded,
                "unchanged": unchanged,
                "removed": len(removed),
                "cancelled": False,
                "seconds": round(time.perf_counter() - started, 3),
                "index_fingerprint": fp,
                "model": model.id,
                "unfolded_model": unfolded,
                "dim": model.dim,
                "encoder_version": enc_ver,
            }


def classify_vector_provenance(
    row: sqlite3.Row | dict[str, Any],
    *,
    node: Node | None,
    current_file_hash: str | None,
    has_graph_context: bool,
    expected_model: str,
    expected_dim: int,
    expected_encoder_version: str | None,
) -> str:
    """Phân loại provenance vector theo quy tắc D07: kho cũ thiếu metadata gắn `unverified`, không từ chối."""
    if has_graph_context and (node is None or (node.file is not None and current_file_hash is None)):
        return "orphaned"
    row_model = str(row["mo_hinh"])
    row_dim = int(row["chieu"])
    row_enc = row["encoder_version"]
    if row_model != expected_model or row_dim != expected_dim:
        return "incompatible_encoder"
    if row_enc is not None and expected_encoder_version is not None and str(row_enc) != str(expected_encoder_version):
        return "incompatible_encoder"
    row_hash = row["file_hash"]
    if row_hash is None or row_enc is None:
        return "unverified"
    if current_file_hash is not None and str(row_hash) != str(current_file_hash):
        return "unverified"
    if node is not None and node.line_start is not None and (row["line_start"] is None or row["line_end"] is None):
        return "unverified"
    return "verified"


def _expected_metadata(
    conn: sqlite3.Connection,
    model: EmbeddingModelDef,
    *,
    encoder_version: str | None = None,
) -> tuple[str, str, int, str | None]:
    cfg = get_config(conn)
    expected_model = cfg.get("mo_hinh") or model.id
    expected_unfolded = cfg.get("mo_hinh_unfolded") or unfolded_model_name(model)
    expected_dim = model.dim
    if cfg.get("chieu"):
        with suppress(ValueError):
            parsed = int(cfg["chieu"])
            if 1 <= parsed <= 4096:
                expected_dim = parsed
    expected_enc = encoder_version if encoder_version is not None else cfg.get("encoder_version")
    return expected_model, expected_unfolded, expected_dim, expected_enc


def _summarize_provenance(
    conn: sqlite3.Connection,
    model: EmbeddingModelDef,
    *,
    store: GraphStore | None = None,
    source: SourcePolicy | None = None,
    encoder_version: str | None = None,
) -> dict[str, Any]:
    expected_model, expected_unfolded, expected_dim, expected_enc = _expected_metadata(
        conn, model, encoder_version=encoder_version,
    )
    rows = conn.execute(
        "SELECT id_nut, mo_hinh, chieu, ma_bam, line_start, line_end, file_hash, encoder_version"
        " FROM nut_vec ORDER BY id_nut"
    ).fetchall()
    counts = {"verified": 0, "unverified": 0, "orphaned": 0, "incompatible_encoder": 0}
    units = {"node": 0, "document_chunk": 0}
    has_graph = store is not None
    for row in rows:
        nid = str(row["id_nut"])
        node = store.get_node(nid) if store is not None else None
        if source is not None and not _allows_vector_node(nid, node, source):
            continue
        cur_hash = _file_hash_for_node(store, node) if (store is not None and node is not None) else None
        p_status = classify_vector_provenance(
            row,
            node=node,
            current_file_hash=cur_hash,
            has_graph_context=has_graph,
            expected_model=expected_model,
            expected_dim=expected_dim,
            expected_encoder_version=expected_enc,
        )
        counts[p_status] += 1
        if node is not None and (node.kind in (NodeKind.DOCUMENT, NodeKind.CONCEPT) or (node.file and is_source_path(node.file))):
            units["document_chunk"] += 1
        else:
            units["node"] += 1
    return {
        "expected_model": expected_model,
        "expected_unfolded": expected_unfolded,
        "expected_dim": expected_dim,
        "expected_encoder_version": expected_enc,
        "counts": counts,
        "units": units,
        "total": sum(counts.values()),
    }


def _allows_vector_node(nid: str, node: Node | None, source: SourcePolicy) -> bool:
    if node is not None:
        return node.file is None or source.allows(node.file)
    candidate = nid.split("::", 1)[0].removesuffix("#file")
    if candidate and ("/" in candidate or "." in candidate):
        return source.allows(candidate)
    return True


def vectors_overview(
    vectors_path: Path,
    model: EmbeddingModelDef,
    models_root: Path,
    *,
    graph_db: Path | None = None,
    source: SourcePolicy | None = None,
) -> dict:
    """Trạng thái tổng hợp cho API/UI (không tạo tệp nếu dự án chưa từng bật)."""
    status = model_status(model, models_root)
    unfolded = unfolded_model_name(model)
    enc_ver = resolve_encoder_version(model)
    enriched_model = {**status, "unfolded_name": unfolded, "encoder_version": enc_ver}
    if not Path(vectors_path).is_file():
        return {
            "enabled": False,
            "weight": 1.0,
            "model": enriched_model,
            "index": {
                "state": "idle",
                "model": None,
                "unfolded_model": unfolded,
                "dim": model.dim,
                "encoder_version": None,
                "schema_version": VECTORS_SCHEMA_VERSION,
                "index_fingerprint": None,
                "unverified_count": 0,
                "orphaned_count": 0,
                "incompatible_count": 0,
                "embedded": 0,
                "total": 0,
                "done": 0,
                "last_embedded": 0,
                "last_unchanged": 0,
                "last_removed": 0,
                "updated_at": 0,
                "error": None,
            },
        }
    with closing(open_vectors_db(vectors_path)) as conn:
        idx_state = read_index_state(conn)
        store_ctx = closing(open_graph_db(graph_db, read_only=True)) if (graph_db and Path(graph_db).is_file()) else None
        if store_ctx is not None:
            with store_ctx as gconn:
                summary = _summarize_provenance(conn, model, store=GraphStore(gconn), source=source)
        else:
            summary = _summarize_provenance(conn, model, source=source)
        enriched_model["unfolded_name"] = summary["expected_unfolded"]
        enriched_model["encoder_version"] = summary["expected_encoder_version"] or enc_ver
        idx_state.update({
            "unfolded_model": summary["expected_unfolded"],
            "dim": summary["expected_dim"],
            "encoder_version": summary["expected_encoder_version"],
            "unverified_count": summary["counts"]["unverified"],
            "orphaned_count": summary["counts"]["orphaned"],
            "incompatible_count": summary["counts"]["incompatible_encoder"],
        })
        return {"enabled": is_enabled(conn), "weight": vector_weight(conn), "model": enriched_model, "index": idx_state}


def retrieval_health(
    vectors_path: Path,
    graph_db: Path | None,
    model: EmbeddingModelDef,
    models_root: Path,
    *,
    source: SourcePolicy | None = None,
    encoder_version: str | None = None,
) -> dict[str, Any]:
    """Báo cáo sức khoẻ kho vector (D07): model unfolded, chiều, provenance `verified`/`unverified`/`orphaned`/`incompatible_encoder`."""
    overview = vectors_overview(vectors_path, model, models_root, graph_db=graph_db, source=source)
    if not Path(vectors_path).is_file():
        return {
            "enabled": False,
            "available": False,
            "schema_version": VECTORS_SCHEMA_VERSION,
            "absent_evidence_rule": "unverified_not_refused",
            "model": overview["model"],
            "config": {
                "mo_hinh": model.id,
                "mo_hinh_unfolded": unfolded_model_name(model),
                "chieu": model.dim,
                "encoder_version": None,
                "trong_so": 1.0,
                "index_fingerprint": None,
            },
            "counts": {
                "total": 0,
                "verified": 0,
                "unverified": 0,
                "orphaned": 0,
                "incompatible_encoder": 0,
                "units": {"node": 0, "document_chunk": 0},
            },
            "index": overview["index"],
        }
    with closing(open_vectors_db(vectors_path)) as conn:
        cfg = get_config(conn)
        store_ctx = closing(open_graph_db(graph_db, read_only=True)) if (graph_db and Path(graph_db).is_file()) else None
        if store_ctx is not None:
            with store_ctx as gconn:
                summary = _summarize_provenance(
                    conn, model, store=GraphStore(gconn), source=source, encoder_version=encoder_version,
                )
        else:
            summary = _summarize_provenance(conn, model, source=source, encoder_version=encoder_version)
        idx = overview["index"]
        enabled = is_enabled(conn)
        available = bool(enabled and overview["model"]["installed"] and idx["embedded"] > 0)
        return {
            "enabled": enabled,
            "available": available,
            "schema_version": int(conn.execute("PRAGMA user_version").fetchone()[0]),
            "absent_evidence_rule": "unverified_not_refused",
            "model": overview["model"],
            "config": {
                "mo_hinh": summary["expected_model"],
                "mo_hinh_unfolded": summary["expected_unfolded"],
                "chieu": summary["expected_dim"],
                "encoder_version": summary["expected_encoder_version"],
                "trong_so": vector_weight(conn),
                "index_fingerprint": idx.get("index_fingerprint"),
                "raw_keys": sorted(cfg.keys()),
            },
            "counts": {
                "total": summary["total"],
                **summary["counts"],
                "units": summary["units"],
            },
            "index": idx,
        }


def _compute_file_overlaps(
    items: list[dict[str, Any]],
) -> None:
    """Tính khoảng giao dòng (`overlap_range`, `overlap_with`) giữa các chunk/nút nằm trong cùng tệp."""
    by_file: dict[str, list[dict[str, Any]]] = {}
    for item in items:
        rel = item.get("file")
        if isinstance(rel, str) and item.get("line_start") is not None and item.get("line_end") is not None:
            by_file.setdefault(rel, []).append(item)
    for group in by_file.values():
        if len(group) < 2:
            continue
        for idx, cur in enumerate(group):
            s1, e1 = int(cur["line_start"]), int(cur["line_end"])
            overlaps: list[tuple[int, int]] = []
            peers: list[str] = []
            for jdx, other in enumerate(group):
                if idx == jdx:
                    continue
                s2, e2 = int(other["line_start"]), int(other["line_end"])
                lo, hi = max(s1, s2), min(e1, e2)
                if lo <= hi:
                    overlaps.append((lo, hi))
                    peers.append(str(other["node_id"]))
            if overlaps:
                cur["overlap_range"] = [min(lo for lo, _ in overlaps), max(hi for _, hi in overlaps)]
                cur["overlap_with"] = peers


_VALID_PROVENANCE_STATUSES = frozenset({"verified", "unverified", "orphaned", "incompatible_encoder"})


def inspect_chunks(
    vectors_path: Path,
    store: GraphStore,
    root: Path,
    model: EmbeddingModelDef,
    *,
    source: SourcePolicy | None = None,
    node_id: str | None = None,
    file: str | None = None,
    status: str | None = None,
    encoder_version: str | None = None,
    offset: int = 0,
    limit: int = 100,
) -> dict[str, Any]:
    """Thanh tra chi tiết provenance và giải phẫu từng vector/chunk (D07)."""
    clean_status = status.strip() if isinstance(status, str) and status.strip() else None
    if clean_status is not None and clean_status not in _VALID_PROVENANCE_STATUSES:
        raise ApiError(400, "bad_param", f"Trạng thái provenance không hợp lệ: {status}")
    eff_offset = max(0, int(offset))
    eff_limit = max(1, min(int(limit), 500))
    if file is not None and source is not None and not source.allows(file):
        raise protected_source()
    if node_id is not None and source is not None:
        target_node = store.get_node(node_id)
        if not _allows_vector_node(node_id, target_node, source):
            raise protected_source()
    unfolded = unfolded_model_name(model)
    if not Path(vectors_path).is_file():
        return {
            "items": [],
            "chunks": [],
            "total": 0,
            "offset": eff_offset,
            "limit": eff_limit,
            "has_more": False,
            "truncated": False,
            "model": model.id,
            "unfolded_name": unfolded,
            "encoder_version": None,
            "dim": model.dim,
            "unverified_count": 0,
            "orphaned_count": 0,
            "incompatible_count": 0,
            "index_fingerprint": None,
            "schema_version": VECTORS_SCHEMA_VERSION,
        }
    with closing(open_vectors_db(vectors_path)) as conn:
        expected_model, expected_unfolded, expected_dim, expected_enc = _expected_metadata(
            conn, model, encoder_version=encoder_version,
        )
        rows = conn.execute(
            "SELECT id_nut, mo_hinh, chieu, vec, ma_bam, cap_nhat_luc, line_start, line_end, file_hash, encoder_version"
            " FROM nut_vec ORDER BY id_nut"
        ).fetchall()
        items: list[dict[str, Any]] = []
        counts = {"verified": 0, "unverified": 0, "orphaned": 0, "incompatible_encoder": 0}
        for row in rows:
            nid = str(row["id_nut"])
            if node_id is not None and nid != node_id:
                continue
            node = store.get_node(nid)
            node_file = node.file if node is not None else None
            if file is not None and node_file != file:
                continue
            if source is not None and not _allows_vector_node(nid, node, source):
                continue
            cur_hash = _file_hash_for_node(store, node) if node is not None else None
            p_status = classify_vector_provenance(
                row,
                node=node,
                current_file_hash=cur_hash,
                has_graph_context=True,
                expected_model=expected_model,
                expected_dim=expected_dim,
                expected_encoder_version=expected_enc,
            )
            counts[p_status] += 1
            anatomy = (
                embedding_anatomy(node, Path(root), store, source or SourcePolicy(Path(root), store.last_exclude()))
                if (node is not None and node_file is not None)
                else None
            )
            line_start = row["line_start"] if row["line_start"] is not None else (node.line_start if node else None)
            line_end = row["line_end"] if row["line_end"] is not None else (node.line_end if node else None)
            items.append({
                "node_id": nid,
                "file": node_file,
                "kind": node.kind.value if node is not None else None,
                "unit_kind": anatomy["unit_kind"] if anatomy is not None else "node",
                "model": str(row["mo_hinh"]),
                "unfolded_model": expected_unfolded,
                "encoder_version": row["encoder_version"],
                "dim": int(row["chieu"]),
                "line_start": line_start,
                "line_end": line_end,
                "offset_known": bool(line_start is not None and line_end is not None),
                "file_hash": row["file_hash"],
                "current_file_hash": cur_hash,
                "provenance_status": p_status,
                "token_count": anatomy["token_count"] if anatomy is not None else None,
                "header_range": anatomy["header_range"] if anatomy is not None else None,
                "body_range": anatomy["body_range"] if anatomy is not None else None,
                "truncated": anatomy["truncated"] if anatomy is not None else False,
                "overlap_range": None,
                "overlap_with": [],
            })
        _compute_file_overlaps(items)
        filtered = [it for it in items if it["provenance_status"] == clean_status] if clean_status is not None else items
        paged = filtered[eff_offset:eff_offset + eff_limit]
        has_more = (eff_offset + len(paged)) < len(filtered)
        return {
            "items": paged,
            "chunks": paged,
            "total": len(filtered),
            "offset": eff_offset,
            "limit": eff_limit,
            "has_more": has_more,
            "truncated": has_more,
            "model": expected_model,
            "unfolded_name": expected_unfolded,
            "encoder_version": expected_enc,
            "dim": expected_dim,
            "unverified_count": counts["unverified"],
            "orphaned_count": counts["orphaned"],
            "incompatible_count": counts["incompatible_encoder"],
            "schema_version": int(conn.execute("PRAGMA user_version").fetchone()[0]),
            "index_fingerprint": compute_index_fingerprint(conn),
        }


def iter_vector_rows(conn: sqlite3.Connection, model_id: str) -> Iterable[sqlite3.Row]:
    return conn.execute("SELECT id_nut, vec, chieu FROM nut_vec WHERE mo_hinh = ?", (model_id,))
