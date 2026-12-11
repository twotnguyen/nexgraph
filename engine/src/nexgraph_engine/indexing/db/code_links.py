"""Nối bảng CSDL (`NodeKind.TABLE`) với mã nguồn bằng cạnh `REFERENCES` tuân thủ chặt RB11/RB12/RB22."""
from __future__ import annotations

import hashlib
import os
import re
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

from nexgraph_engine.core.ids import REPOSITORY_ID, file_node_id, node_id
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text, resolve_contained_path
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.indexing.db.models import ParsedTable
from nexgraph_engine.indexing.index.discovery import is_test_path, language_of
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node

DB_CODE_SUBTYPES = frozenset({"orm_model", "reads_table", "writes_table", "migrates_table"})
_CODE_EXTS = frozenset({".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".cs", ".dart", ".go", ".java", ".rb", ".php"})
_TEXT_SCHEMA_EXTS = _CODE_EXTS | frozenset({".sql", ".prisma"})

_WRITE_HINT_RE = re.compile(
    r"\b(?:INSERT\s+INTO|UPDATE\s+|DELETE\s+FROM|TRUNCATE\s+|UPSERT\b|"
    r"\.insert\(|\.update\(|\.delete\(|\.create\(|\.createMany\(|\.upsert\(|\.save\(|\.remove\(|\.destroy\(|"
    r"\.deleteOne\(|\.deleteMany\(|\.updateOne\(|\.updateMany\(|\.insertOne\(|\.insertMany\(|"
    r"SaveChanges|AddAsync|Remove\(|bulk_create|bulk_update|objects\.create)\b",
    re.IGNORECASE,
)
_READ_HINT_RE = re.compile(
    r"\b(?:SELECT\b.*\bFROM|JOIN\s+|"
    r"\.find\(|\.findOne\(|\.findMany\(|\.findUnique\(|\.findFirst\(|\.findById\(|\.findAll\(|"
    r"\.select\(|\.query\(|\.rawQuery\(|\.from\(|"
    r"objects\.filter|objects\.get|objects\.all|session\.query|FirstOrDefault|ToList|AsNoTracking)\b",
    re.IGNORECASE,
)
_MIGRATE_HINT_RE = re.compile(
    r"\b(?:CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE|op\.create_table|op\.add_column|createTable|alterTable)\b",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class _CodeSymbolSpan:
    node_id: str
    label: str
    kind: NodeKind
    file: str
    line_start: int | None
    line_end: int | None
    is_test: bool


def _ensure_backing_file(store: GraphStore, root: Path, rel_path: str, run_id: int | None) -> bool:
    """Đảm bảo tệp văn bản (vd `.prisma` trên đường Graphify) có hàng `tep` & nút `file` (RB11)."""
    if store.file_record(rel_path) is not None:
        return True
    ext = Path(rel_path).suffix.lower()
    if ext not in _TEXT_SCHEMA_EXTS:
        return False
    if run_id is None:
        row = store.conn.execute("SELECT max(ma_lan) FROM lan_lap_chi_muc").fetchone()
        run_id = int(row[0]) if row and row[0] is not None else None
    if run_id is None:
        return False
    try:
        resolved = resolve_contained_path(root, rel_path, max_bytes=2_000_000, must_be_file=True)
        raw = resolved.read_bytes()
        st = resolved.stat()
    except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
        return False
    lang = language_of(rel_path, root) or ext.lstrip(".") or "sql"
    rec = FileRec(
        rel_path=rel_path,
        language=lang[:20],
        size=st.st_size,
        mtime=int(st.st_mtime),
        sha256=hashlib.sha256(raw).hexdigest(),
        is_test=is_test_path(rel_path),
    )
    store.add_file(run_id, rec)
    fid = file_node_id(rel_path)
    if store.get_node(fid) is None:
        store.add_nodes([
            Node(
                id=fid,
                kind=NodeKind.FILE,
                label=rel_path.rsplit("/", 1)[-1],
                qualified_name=rel_path,
                file=rel_path,
                is_test=rec.is_test,
            )
        ])
        if store.get_node(REPOSITORY_ID) is not None:
            store.insert_edges([Edge(source=REPOSITORY_ID, target=fid, type=EdgeType.CONTAINS)])
    return True


def ensure_table_nodes(
    store: GraphStore,
    root: Path,
    tables: Sequence[ParsedTable],
    *,
    run_id: int | None = None,
) -> dict[str, str | None]:
    """Tạo hoặc tái dùng nút `NodeKind.TABLE` (tuân thủ RB11); trả map `full_name.lower() -> node_id | None`."""
    existing_tables: dict[tuple[str, str], str] = {}
    for n in store.all_nodes({NodeKind.TABLE}):
        if n.file:
            existing_tables[(n.file, n.qualified_name.lower())] = n.id
            existing_tables[(n.file, n.label.lower())] = n.id

    out: dict[str, str | None] = {}
    for tbl in tables:
        key = tbl.full_name.lower()
        if not tbl.file:
            out[key] = None
            continue
        if not _ensure_backing_file(store, root, tbl.file, run_id):
            out[key] = None
            continue

        matched = existing_tables.get((tbl.file, key)) or existing_tables.get((tbl.file, tbl.name.lower()))
        if matched is not None:
            out[key] = matched
            continue

        tid = node_id(tbl.file, tbl.full_name, NodeKind.TABLE)
        if store.get_node(tid) is not None:
            out[key] = tid
            continue

        ls = tbl.line_start if tbl.line_start and tbl.line_start >= 1 else None
        le = tbl.line_end if tbl.line_end and tbl.line_end >= 1 else ls
        if ls is not None and le is not None and le < ls:
            le = ls
        store.add_nodes([
            Node(
                id=tid,
                kind=NodeKind.TABLE,
                label=tbl.name[:255],
                qualified_name=tbl.full_name[:1024],
                file=tbl.file,
                line_start=ls,
                line_end=le,
                origin=Origin.AST,
            )
        ])
        fid = file_node_id(tbl.file)
        if store.get_node(fid) is not None:
            store.insert_edges([Edge(source=fid, target=tid, type=EdgeType.DEFINES)])
        existing_tables[(tbl.file, key)] = tid
        out[key] = tid
    return out


def _clear_previous_db_code_edges(store: GraphStore) -> None:
    marks = ",".join("?" for _ in DB_CODE_SUBTYPES)
    store.conn.execute(
        f"DELETE FROM canh WHERE loai_canh = 'REFERENCES' AND loai_con IN ({marks})",
        tuple(DB_CODE_SUBTYPES),
    )


def _index_code_symbols(store: GraphStore) -> tuple[dict[str, list[_CodeSymbolSpan]], dict[str, str]]:
    """Nhóm các nút mã nguồn theo tệp cùng bản đồ `rel_path -> file_node_id`."""
    by_file: dict[str, list[_CodeSymbolSpan]] = {}
    file_nodes: dict[str, str] = {}
    for n in store.all_nodes():
        if not n.file:
            continue
        if n.kind == NodeKind.FILE:
            file_nodes[n.file] = n.id
            continue
        if n.kind in (NodeKind.CLASS, NodeKind.FUNCTION, NodeKind.METHOD, NodeKind.ROUTE, NodeKind.TEST, NodeKind.VARIABLE):
            by_file.setdefault(n.file, []).append(
                _CodeSymbolSpan(
                    node_id=n.id,
                    label=n.label,
                    kind=n.kind,
                    file=n.file,
                    line_start=n.line_start,
                    line_end=n.line_end,
                    is_test=n.is_test,
                )
            )
    return by_file, file_nodes


def _enclosing_symbol(spans: Sequence[_CodeSymbolSpan], line: int) -> _CodeSymbolSpan | None:
    """Tìm ký hiệu nhỏ nhất bao trọn dòng `line` (đảm bảo RB22: `dong_bat_dau <= line <= dong_ket_thuc`)."""
    best: _CodeSymbolSpan | None = None
    best_width = 10**9
    for sp in spans:
        if sp.line_start is None or sp.line_end is None:
            continue
        if sp.line_start <= line <= sp.line_end:
            width = sp.line_end - sp.line_start
            # Ưu tiên method/function/test/route hẹp hơn class cha.
            if width < best_width or (width == best_width and sp.kind != NodeKind.CLASS):
                best = sp
                best_width = width
    return best


def _safe_evidence_line(span: _CodeSymbolSpan, preferred_line: int) -> int:
    line = max(1, preferred_line)
    if span.line_start is not None:
        end = span.line_end if span.line_end is not None else span.line_start
        if not (span.line_start <= line <= end):
            return span.line_start
    return line


def _build_table_patterns(
    tables: Sequence[ParsedTable],
    table_node_ids: dict[str, str | None],
) -> list[tuple[ParsedTable, str, re.Pattern[str]]]:
    patterns: list[tuple[ParsedTable, str, re.Pattern[str]]] = []
    for tbl in tables:
        tid = table_node_ids.get(tbl.full_name.lower())
        if not tid:
            continue
        tokens = [tbl.full_name, tbl.name]
        if tbl.model_name and len(tbl.model_name) >= 3:
            tokens.append(tbl.model_name)
        # Bỏ các tên quá ngắn (< 3 ký tự) dễ khớp nhầm biến cục bộ (vd: `id`, `db`).
        valid = sorted({t for t in tokens if len(t) >= 3}, key=len, reverse=True)
        if not valid:
            continue
        pat = re.compile(r"(?<![A-Za-z0-9_])(?:" + "|".join(re.escape(t) for t in valid) + r")(?![A-Za-z0-9_])")
        patterns.append((tbl, tid, pat))
    return patterns


def _link_orm_models(
    tables: Sequence[ParsedTable],
    table_node_ids: dict[str, str | None],
    symbols_by_file: dict[str, list[_CodeSymbolSpan]],
    emit,
) -> None:
    model_name_map: dict[str, list[tuple[ParsedTable, str]]] = {}
    for tbl in tables:
        tid = table_node_ids.get(tbl.full_name.lower())
        if not tid:
            continue
        if tbl.model_name:
            model_name_map.setdefault(tbl.model_name.lower(), []).append((tbl, tid))
        for sp in symbols_by_file.get(tbl.file or "", ()):
            name_match = (
                (tbl.model_name and sp.label.lower() == tbl.model_name.lower())
                or sp.label.lower() == tbl.name.lower()
            )
            line_overlap = (
                tbl.line_start is not None
                and sp.line_start is not None
                and abs(sp.line_start - tbl.line_start) <= 5
            )
            if name_match or (line_overlap and sp.kind in (NodeKind.CLASS, NodeKind.VARIABLE)):
                ev_line = _safe_evidence_line(sp, tbl.line_start or sp.line_start or 1)
                emit(sp.node_id, tid, "orm_model", ev_line, Confidence.EXTRACTED, 1.0)

    for spans in symbols_by_file.values():
        for sp in spans:
            if sp.kind != NodeKind.CLASS:
                continue
            for tbl, tid in model_name_map.get(sp.label.lower(), ()):
                if sp.file != tbl.file:
                    emit(sp.node_id, tid, "orm_model", _safe_evidence_line(sp, sp.line_start or 1), Confidence.INFERRED, 0.85)


def _scan_file_table_refs(
    root: Path,
    rel_path: str,
    fid: str,
    spans: Sequence[_CodeSymbolSpan],
    patterns: list[tuple[ParsedTable, str, re.Pattern[str]]],
    max_file_bytes: int,
    emit,
) -> None:
    try:
        _, text = read_contained_text(root, rel_path, max_bytes=max_file_bytes)
    except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
        return
    for lineno, line_text in enumerate(text.splitlines(), 1):
        if not line_text.strip():
            continue
        subtype = (
            "migrates_table" if _MIGRATE_HINT_RE.search(line_text)
            else "writes_table" if _WRITE_HINT_RE.search(line_text)
            else "reads_table" if _READ_HINT_RE.search(line_text)
            else None
        )
        if subtype is None:
            continue
        for _tbl, tid, pat in patterns:
            if not pat.search(line_text):
                continue
            enclosing = _enclosing_symbol(spans, lineno)
            src_id = enclosing.node_id if enclosing is not None else fid
            emit(src_id, tid, subtype, lineno, Confidence.INFERRED, 0.8)


def link_tables_to_code(
    store: GraphStore,
    root: Path,
    tables: Sequence[ParsedTable],
    table_node_ids: dict[str, str | None],
    *,
    max_file_bytes: int = 1_000_000,
) -> int:
    """Tạo cạnh `REFERENCES` (`orm_model` | `reads_table` | `writes_table` | `migrates_table`) tuân RB12/RB22."""
    _clear_previous_db_code_edges(store)
    if not tables:
        return 0

    symbols_by_file, file_nodes = _index_code_symbols(store)
    edges_to_insert: list[Edge] = []
    seen_edge_keys: set[tuple[str, str, str, int]] = set()

    def _emit(src_id: str, dst_id: str, subtype: str, line: int, conf: Confidence, score: float) -> None:
        if src_id == dst_id or line < 1:
            return
        k = (src_id, dst_id, subtype, line)
        if k in seen_edge_keys:
            return
        seen_edge_keys.add(k)
        edges_to_insert.append(
            Edge(
                source=src_id,
                target=dst_id,
                type=EdgeType.REFERENCES,
                subtype=subtype,
                confidence=conf,
                confidence_score=score,
                origin=Origin.RESOLVER,
                line=line,
            )
        )

    _link_orm_models(tables, table_node_ids, symbols_by_file, _emit)

    patterns = _build_table_patterns(tables, table_node_ids)
    if patterns:
        for rel_path, fid in sorted(file_nodes.items()):
            if os.path.splitext(rel_path)[1].lower() in _CODE_EXTS:
                _scan_file_table_refs(
                    root, rel_path, fid, symbols_by_file.get(rel_path, ()), patterns, max_file_bytes, _emit
                )

    inserted = store.insert_edges(edges_to_insert)
    return len(inserted)
