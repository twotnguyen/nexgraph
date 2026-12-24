"""Overlay SCIP lên đồ thị đã dựng: khóa local theo document, giải mã encoding/range, tách role bits và trích xuất provenance.

Quy tắc G010 (`A07`, `C08`):
- Khóa symbol `local *` theo `(doc.relative_path, occ.symbol)` (tuyệt đối không khóa toàn cục).
- Giải mã `occ_range` theo `PositionEncoding` của từng `Document` (`UTF8`/`UTF16`/`UTF32`) trước khi
  cộng 1 cho dòng, tránh lệch vị trí sau ký tự non-BMP/emoji.
- Tách riêng `SymbolRole` bits (`Definition`, `Import`, `WriteAccess`, `ReadAccess`, `Generated`,
  `Test`, `ForwardDefinition`): không bao giờ tạo cạnh `CALLS` từ `ReadAccess`/`WriteAccess`/`Import`
  nếu không có bằng chứng call-site cú pháp.
- Cung cấp helper `inspect_scip_node` và `inspect_scip_stats` (lọc qua `SourcePolicy`) để tầng trên
  nối `get_node(sections="scip")` và `graph_stats(sections="scip")`.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import sqlite3
import tempfile
from collections import Counter
from pathlib import Path
from typing import Any, Protocol, TypedDict

from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, Origin
from nexgraph_engine.indexing.scip.proto_reader import (
    DEFINITION_ROLE,
    FORWARD_DEFINITION_ROLE,
    GENERATED_ROLE,
    IMPORT_ROLE,
    POSITION_ENCODING_NAMES,
    POSITION_ENCODING_UNSPECIFIED,
    POSITION_ENCODING_UTF8,
    POSITION_ENCODING_UTF16,
    POSITION_ENCODING_UTF32,
    READ_ACCESS_ROLE,
    SYNTAX_KIND_IDENTIFIER_FUNCTION,
    SYNTAX_KIND_IDENTIFIER_MACRO,
    TEST_ROLE,
    WRITE_ACCESS_ROLE,
    Document,
    Occurrence,
    ScipMetadata,
    ScipSymbol,
    decode_role_names,
    iter_documents,
    read_index_metadata,
)
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge

logger = logging.getLogger(__name__)

_MAX_SOURCE_BYTES = 2 * 1024 * 1024
_NON_CALL_PREFIX_RE = re.compile(
    r"(?:^|[\s;({,])(?:import|from|export|implements|extends|typeof|keyof|instanceof)\s*$"
)
_CALL_BEFORE_RE = re.compile(r"(?:^|[\s(=:,;!?&|\[{])new\s*$")
_GENERIC_CALL_AFTER_RE = re.compile(r"^<[^<>\n]{1,120}>\s*\(")
_CALL_AFTER_RE = re.compile(r"^(?:\?\.\s*)?\(|^!\s*\(")


class _SourcePolicyLike(Protocol):
    """Chính sách nguồn theo duck typing để tầng indexing không import ngược lên analysis."""

    def allows(self, name: str, *, directory: bool = False) -> bool: ...


class ScipOverlayStats(TypedDict):
    documents: int
    occurrences: int
    edges_upserted: int
    nodes_upgraded: int
    skipped: int


# (id_nut, loai_nut, dong_bat_dau, dong_ket_thuc)
_LocNode = tuple[str, str, int | None, int | None]
_DefKey = str | tuple[str, str]


def is_local_symbol(symbol: str) -> bool:
    """Symbol `local *` chỉ hợp lệ trong phạm vi một Document theo chuẩn SCIP."""
    return symbol.startswith("local ")


def _definition_key(rel_path: str, symbol: str) -> _DefKey:
    return (rel_path, symbol) if is_local_symbol(symbol) else symbol


def _resolve_scip_path(root: Path, scip_path: str | Path | None) -> Path | None:
    if scip_path is not None:
        candidate = Path(scip_path)
        return candidate if candidate.is_file() else None
    if root.is_file():
        return root
    candidate = root / "index.scip"
    return candidate if candidate.is_file() else None


def _allowed(policy: _SourcePolicyLike | None, rel_path: str) -> bool:
    return policy is None or policy.allows(rel_path)


def _sha256_file(path: Path) -> str | None:
    try:
        h = hashlib.sha256()
        with path.open("rb") as fh:
            for chunk in iter(lambda: fh.read(65_536), b""):
                h.update(chunk)
        return h.hexdigest()
    except OSError:
        return None


def _effective_encoding(doc: Document, metadata: ScipMetadata | None) -> int:
    if doc.position_encoding != POSITION_ENCODING_UNSPECIFIED:
        return doc.position_encoding
    if metadata is not None and metadata.text_document_encoding in (
        POSITION_ENCODING_UTF8,
        POSITION_ENCODING_UTF16,
    ):
        return metadata.text_document_encoding
    lang = doc.language.strip().lower()
    if lang in ("typescript", "typescriptreact", "javascript", "javascriptreact", "java", "kotlin", "csharp"):
        return POSITION_ENCODING_UTF16
    if lang in ("go", "rust", "c", "cpp"):
        return POSITION_ENCODING_UTF8
    if lang == "python":
        return POSITION_ENCODING_UTF32
    return POSITION_ENCODING_UNSPECIFIED


def decode_scip_column(line_text: str | None, raw_offset: int, encoding: int) -> int:
    """Chuyển offset cột 0-based từ `encoding` (UTF-8/UTF-16/UTF-32) sang chỉ số codepoint Python 0-based."""
    if raw_offset <= 0:
        return 0
    if line_text is None:
        return raw_offset
    if encoding == POSITION_ENCODING_UTF8:
        byte_acc = 0
        for idx, ch in enumerate(line_text):
            if byte_acc >= raw_offset:
                return idx
            byte_acc += len(ch.encode("utf-8"))
        return len(line_text)
    if encoding == POSITION_ENCODING_UTF16:
        u16_acc = 0
        for idx, ch in enumerate(line_text):
            if u16_acc >= raw_offset:
                return idx
            u16_acc += 2 if ord(ch) > 0xFFFF else 1
        return len(line_text)
    return min(raw_offset, len(line_text))


def encode_char_offset_to_utf16(line_text: str | None, char_col: int) -> int:
    """Đổi chỉ số codepoint 0-based sang UTF-16 code unit (chuẩn Monaco/LSP)."""
    if char_col <= 0 or line_text is None:
        return max(0, char_col)
    prefix = line_text[:char_col]
    return sum(2 if ord(ch) > 0xFFFF else 1 for ch in prefix)


def decode_scip_range(
    occ_range: tuple[int, ...],
    *,
    line_text: str | None = None,
    encoding: int = POSITION_ENCODING_UNSPECIFIED,
) -> tuple[int, int, int, int] | None:
    """Giải mã range 0-based SCIP (3 hoặc 4 phần tử) thành `(line_1b, col_char_0b, end_line_1b, end_col_char_0b)`."""
    if len(occ_range) < 3:
        return None
    start_line_0 = occ_range[0]
    raw_start_col = occ_range[1]
    if start_line_0 < 0 or raw_start_col < 0:
        return None
    if len(occ_range) == 3:
        end_line_0 = start_line_0
        raw_end_col = occ_range[2]
    else:
        end_line_0 = occ_range[2]
        raw_end_col = occ_range[3]
    if end_line_0 < start_line_0 or raw_end_col < 0:
        return None
    start_col = decode_scip_column(line_text, raw_start_col, encoding)
    end_col = (
        decode_scip_column(line_text, raw_end_col, encoding)
        if end_line_0 == start_line_0
        else max(0, raw_end_col)
    )
    return (start_line_0 + 1, start_col, end_line_0 + 1, end_col)


def _load_doc_lines(
    root: Path,
    doc: Document,
    source_policy: _SourcePolicyLike | None,
    cache: dict[str, list[str] | None],
) -> list[str] | None:
    rel = doc.relative_path
    if rel in cache:
        return cache[rel]
    if doc.text is not None:
        lines = doc.text.splitlines()
        cache[rel] = lines
        return lines
    if not rel or not _allowed(source_policy, rel) or not root.is_dir():
        cache[rel] = None
        return None
    disk_lines: list[str] | None = None
    try:
        _, text = read_contained_text(root, rel, max_bytes=_MAX_SOURCE_BYTES)
        disk_lines = text.splitlines()
    except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
        disk_lines = None
    cache[rel] = disk_lines
    return disk_lines


def has_call_site_evidence(
    occ: Occurrence,
    *,
    lines: list[str] | None,
    line_1b: int,
    start_col: int,
    end_col: int,
    end_line_1b: int,
) -> bool:
    """Kiểm tra có bằng chứng call-site cú pháp hay không trước khi phát sinh cạnh CALLS.

    `Import` và `WriteAccess` thuần không bao giờ tạo `CALLS`.
    `ReadAccess` thuần (vd `x = fn`, `return fn`, `arr.map(fn)`) không tạo `CALLS` nếu không có
    cú pháp gọi hàm tại vị trí xuất hiện.
    """
    if occ.roles & (DEFINITION_ROLE | IMPORT_ROLE | WRITE_ACCESS_ROLE):
        return False

    if lines is not None and 1 <= line_1b <= len(lines):
        line_text = lines[line_1b - 1]
        before = line_text[:max(0, start_col)]
        if _NON_CALL_PREFIX_RE.search(before):
            return False
        if end_line_1b == line_1b:
            after = line_text[max(0, end_col):].lstrip()
        else:
            after = (
                lines[end_line_1b - 1][max(0, end_col):].lstrip()
                if 1 <= end_line_1b <= len(lines)
                else ""
            )
        if not after and line_1b < len(lines):
            next_line = lines[line_1b].lstrip()
            if next_line.startswith("("):
                after = next_line
        if _CALL_AFTER_RE.match(after) or _GENERIC_CALL_AFTER_RE.match(after):
            return True
        if _CALL_BEFORE_RE.search(before):
            return True
        stripped_before = before.rstrip()
        return stripped_before.endswith("@")

    # Không có văn bản nguồn: chỉ tin `syntax_kind` lời gọi tường minh (`IdentifierFunction`/`IdentifierMacro`).
    return occ.syntax_kind in (SYNTAX_KIND_IDENTIFIER_FUNCTION, SYNTAX_KIND_IDENTIFIER_MACRO)


def _file_locations(
    store: GraphStore, cache: dict[str, tuple[str | None, list[_LocNode]]], rel_path: str,
) -> tuple[str | None, list[_LocNode]]:
    """Định vị nút theo tệp:dòng, cùng cơ chế truy vấn với cross_layer/http_linker."""
    if rel_path in cache:
        return cache[rel_path]
    rows = store.conn.execute(
        "SELECT n.id_nut, n.loai_nut, n.dong_bat_dau, n.dong_ket_thuc"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep WHERE t.duong_dan_tuong_doi = ?",
        (rel_path,),
    ).fetchall()
    file_id: str | None = None
    nodes: list[_LocNode] = []
    for row in rows:
        nid, kind = str(row[0]), str(row[1])
        start = int(row[2]) if row[2] is not None else None
        end = int(row[3]) if row[3] is not None else None
        if kind == "file":
            file_id = nid
        elif start is not None and end is not None:
            nodes.append((nid, kind, start, end))
    result = (file_id, nodes)
    cache[rel_path] = result
    return result


def _span_key(node: _LocNode) -> tuple[int, int]:
    start = int(node[2] or 0)
    end = int(node[3] or 0)
    return (end - start, -start)


def _node_at_definition(
    store: GraphStore, cache: dict[str, tuple[str | None, list[_LocNode]]], rel_path: str, line: int,
) -> str | None:
    """Nút bắt đầu đúng tại dòng định nghĩa; không có thì nút bao chứa hẹp nhất."""
    _file_id, nodes = _file_locations(store, cache, rel_path)
    exact = [n for n in nodes if n[2] == line]
    if exact:
        return min(exact, key=_span_key)[0]
    return _enclosing_node(store, cache, rel_path, line)


def _enclosing_node(
    store: GraphStore, cache: dict[str, tuple[str | None, list[_LocNode]]], rel_path: str, line: int,
) -> str | None:
    file_id, nodes = _file_locations(store, cache, rel_path)
    containing = [n for n in nodes if n[2] is not None and n[3] is not None and n[2] <= line <= n[3]]
    if containing:
        return min(containing, key=_span_key)[0]
    return file_id


def _upgrade_definition(
    store: GraphStore,
    cache: dict[str, tuple[str | None, list[_LocNode]]],
    rel_path: str,
    line: int,
    upgraded_ids: set[str],
    *,
    signature_hint: str | None = None,
) -> str:
    """Trả 'new' (vừa nâng), 'seen' (đã nâng trước đó) hoặc 'failed' (bỏ qua, đếm skipped)."""
    node_id = _node_at_definition(store, cache, rel_path, line)
    if node_id is None:
        return "failed"
    if node_id in upgraded_ids:
        return "seen"
    node = store.get_node(node_id)
    if node is None or node.line_end is None:
        return "failed"
    sig = node.signature or signature_hint
    try:
        new_id = store.update_node_span(
            node.id, kind=node.kind, line_end=node.line_end, signature=sig, origin=Origin.AST,
        )
    except (KeyError, ValueError, sqlite3.Error):
        logger.warning("Không nâng được nút định nghĩa SCIP %s (%s:%d)", node_id, rel_path, line, exc_info=True)
        return "failed"
    upgraded_ids.add(new_id)
    cache.pop(rel_path, None)  # id_nut có thể đã đổi hậu tố kind: định vị lại từ CSDL
    return "new"


def _sidecar_meta_path(store: GraphStore) -> Path | None:
    try:
        rows = store.conn.execute("PRAGMA database_list").fetchall()
    except sqlite3.Error:
        return None
    for row in rows:
        if len(row) >= 3 and row[1] == "main" and row[2]:
            db_file = Path(str(row[2]))
            if db_file.name and db_file.parent.exists():
                return db_file.parent / "scip_overlay_meta.json"
    return None


def _write_sidecar_meta(store: GraphStore, payload: dict[str, Any]) -> None:
    target = _sidecar_meta_path(store)
    if target is None:
        return
    try:
        fd, tmp_name = tempfile.mkstemp(prefix=".scip-meta-", suffix=".json", dir=target.parent)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(payload, fh, ensure_ascii=False)
            os.replace(tmp_name, target)
        except BaseException:
            Path(tmp_name).unlink(missing_ok=True)
            raise
    except OSError:
        logger.debug("Không ghi được sidecar metadata SCIP tại %s", target, exc_info=True)


def _compiler_dict(metadata: ScipMetadata | None) -> dict[str, Any] | None:
    if metadata is None or metadata.tool_info is None:
        return None
    ti = metadata.tool_info
    if not ti.name and not ti.version:
        return None
    return {"name": ti.name or None, "version": ti.version or None, "arguments": list(ti.arguments)}


def apply_scip_overlay(
    store: GraphStore,
    root: Path,
    source_policy: _SourcePolicyLike | None = None,
    max_edges: int = 200_000,
    *,
    scip_path: str | Path | None = None,
) -> ScipOverlayStats:
    """Áp overlay của một tệp `index.scip` lên `store` và trả thống kê.

    - Khóa `local *` theo `(doc.relative_path, occ.symbol)`, không khóa toàn cục.
    - Giải mã cột theo `PositionEncoding` của từng `Document`.
    - Chỉ tạo `CALLS` khi có bằng chứng call-site cú pháp; tách `Import`, `ReadAccess`, `WriteAccess`,
      `Generated`, `Test`, `ForwardDefinition`.
    """
    stats: ScipOverlayStats = {
        "documents": 0, "occurrences": 0, "edges_upserted": 0, "nodes_upgraded": 0, "skipped": 0,
    }
    root_path = Path(root)
    path = _resolve_scip_path(root_path, scip_path)
    if path is None:
        return stats

    metadata = read_index_metadata(path)
    definitions: dict[_DefKey, tuple[str, int]] = {}
    role_counts: Counter[str] = Counter()
    encodings: Counter[str] = Counter()
    languages: Counter[str] = Counter()
    local_syms: set[tuple[str, str]] = set()
    global_syms: set[str] = set()
    sym_signatures: dict[tuple[str, str], str] = {}

    for doc in iter_documents(path):
        stats["documents"] += 1
        if not _allowed(source_policy, doc.relative_path):
            continue
        enc_name = POSITION_ENCODING_NAMES.get(_effective_encoding(doc, metadata), "UnspecifiedPositionEncoding")
        encodings[enc_name] += 1
        if doc.language:
            languages[doc.language] += 1
        for sym_info in doc.symbols:
            if sym_info.signature_text:
                sym_signatures[(doc.relative_path, sym_info.raw)] = sym_info.signature_text
        for occ in doc.occurrences:
            for rname in decode_role_names(occ.roles):
                role_counts[rname] += 1
            if occ.symbol:
                if is_local_symbol(occ.symbol):
                    local_syms.add((doc.relative_path, occ.symbol))
                else:
                    global_syms.add(occ.symbol)
            if occ.symbol and (occ.roles & DEFINITION_ROLE) and not (occ.roles & FORWARD_DEFINITION_ROLE) and occ.range:
                key = _definition_key(doc.relative_path, occ.symbol)
                definitions.setdefault(key, (doc.relative_path, occ.range[0] + 1))

    cache: dict[str, tuple[str | None, list[_LocNode]]] = {}
    line_cache: dict[str, list[str] | None] = {}
    upgraded_ids: set[str] = set()
    seen_edges: set[tuple[str, str, str, int]] = set()
    cap = max(0, max_edges)
    compiler = _compiler_dict(metadata)
    compiler_tag = (
        f"{compiler['name']} {compiler['version']}".strip()
        if compiler and compiler.get("name")
        else "scip"
    )

    for doc in iter_documents(path):
        if not _allowed(source_policy, doc.relative_path):
            stats["skipped"] += len(doc.occurrences)
            continue
        lines = _load_doc_lines(root_path, doc, source_policy, line_cache)
        enc = _effective_encoding(doc, metadata)
        for occ in doc.occurrences:
            stats["occurrences"] += 1
            _apply_occurrence(
                store,
                cache,
                doc.relative_path,
                occ,
                lines,
                enc,
                definitions,
                sym_signatures,
                upgraded_ids,
                seen_edges,
                cap,
                compiler_tag,
                stats,
            )
    store.commit()

    project_files = _count_project_files(store, source_policy)
    matched_docs = sum(1 for doc_lang in languages.values() for _ in range(doc_lang)) if languages else stats["documents"]
    partial_index = project_files > 0 and stats["documents"] < project_files
    rel_scip: str | None = None
    try:
        resolved_scip = path.resolve()
        resolved_root = root_path.resolve()
        if resolved_root.is_dir() and resolved_scip.is_relative_to(resolved_root):
            rel_scip = resolved_scip.relative_to(resolved_root).as_posix()
        else:
            rel_scip = path.name
    except (OSError, RuntimeError):
        rel_scip = path.name

    _write_sidecar_meta(
        store,
        {
            "scip_path": rel_scip,
            "scip_sha256": _sha256_file(path),
            "compiler": compiler,
            "documents_total": stats["documents"],
            "documents_matched": matched_docs,
            "project_files_total": project_files,
            "partial_index": partial_index,
            "languages": dict(languages),
            "position_encodings": dict(encodings),
            "role_counts": dict(role_counts),
            "local_symbols_count": len(local_syms),
            "global_symbols_count": len(global_syms),
            "edges_upserted": stats["edges_upserted"],
            "nodes_upgraded": stats["nodes_upgraded"],
        },
    )
    return stats


def _count_project_files(store: GraphStore, source_policy: _SourcePolicyLike | None) -> int:
    rows = store.conn.execute("SELECT duong_dan_tuong_doi FROM tep WHERE duong_dan_tuong_doi <> '<external>'").fetchall()
    return sum(1 for r in rows if _allowed(source_policy, str(r[0])))


def _apply_occurrence(  # noqa: PLR0913 - helper tích lũy trạng thái một lượt quét SCIP
    store: GraphStore,
    cache: dict[str, tuple[str | None, list[_LocNode]]],
    rel_path: str,
    occ: Occurrence,
    lines: list[str] | None,
    encoding: int,
    definitions: dict[_DefKey, tuple[str, int]],
    sym_signatures: dict[tuple[str, str], str],
    upgraded_ids: set[str],
    seen_edges: set[tuple[str, str, str, int]],
    cap: int,
    compiler_tag: str,
    stats: ScipOverlayStats,
) -> None:
    if not occ.range or occ.range[0] < 0:
        stats["skipped"] += 1
        return
    line_0 = occ.range[0]
    line_text = lines[line_0] if lines is not None and 0 <= line_0 < len(lines) else None
    decoded = decode_scip_range(occ.range, line_text=line_text, encoding=encoding)
    if decoded is None:
        stats["skipped"] += 1
        return
    line, col, end_line, end_col = decoded

    if occ.roles & DEFINITION_ROLE:
        if occ.roles & FORWARD_DEFINITION_ROLE:
            stats["skipped"] += 1
            return
        outcome = _upgrade_definition(
            store,
            cache,
            rel_path,
            line,
            upgraded_ids,
            signature_hint=sym_signatures.get((rel_path, occ.symbol)),
        )
        if outcome == "new":
            stats["nodes_upgraded"] += 1
        elif outcome == "failed":
            stats["skipped"] += 1
        return

    _apply_reference(
        store,
        cache,
        rel_path,
        occ,
        lines,
        line,
        col,
        end_line,
        end_col,
        definitions,
        seen_edges,
        cap,
        compiler_tag,
        stats,
    )


def _apply_reference(  # noqa: PLR0913
    store: GraphStore,
    cache: dict[str, tuple[str | None, list[_LocNode]]],
    rel_path: str,
    occ: Occurrence,
    lines: list[str] | None,
    line: int,
    col: int,
    end_line: int,
    end_col: int,
    definitions: dict[_DefKey, tuple[str, int]],
    seen_edges: set[tuple[str, str, str, int]],
    cap: int,
    compiler_tag: str,
    stats: ScipOverlayStats,
) -> None:
    if not occ.symbol:
        stats["skipped"] += 1
        return
    if not has_call_site_evidence(
        occ,
        lines=lines,
        line_1b=line,
        start_col=col,
        end_col=end_col,
        end_line_1b=end_line,
    ):
        stats["skipped"] += 1
        return

    target_loc = definitions.get(_definition_key(rel_path, occ.symbol))
    if target_loc is None:
        stats["skipped"] += 1
        return
    target_id = _node_at_definition(store, cache, target_loc[0], target_loc[1])
    caller_id = _enclosing_node(store, cache, rel_path, line)
    if target_id is None or caller_id is None or target_id == caller_id:
        stats["skipped"] += 1
        return
    key = (caller_id, target_id, rel_path, line)
    if key in seen_edges or stats["edges_upserted"] >= cap:
        stats["skipped"] += 1
        return
    seen_edges.add(key)

    role_names = decode_role_names(occ.roles)
    rationale_parts = [f"origin={compiler_tag}"]
    if role_names:
        rationale_parts.append(f"roles={','.join(role_names)}")
    if is_local_symbol(occ.symbol):
        rationale_parts.append(f"scope=document:{rel_path}")
    rationale = "; ".join(rationale_parts)[:2000]

    edge = Edge(
        source=caller_id,
        target=target_id,
        type=EdgeType.CALLS,
        subtype="scip",
        confidence=Confidence.EXTRACTED,
        confidence_score=1.0,
        origin=Origin.AST,
        line=line,
        col=col,
        rationale=rationale,
    )
    if store.insert_edges([edge]):
        stats["edges_upserted"] += 1
    else:
        stats["skipped"] += 1


def _scip_edge_endpoint_allowed(
    source_policy: _SourcePolicyLike,
    node_kind: str,
    node_id_str: str,
    file_path: str | None,
) -> bool:
    if file_path is None:
        if node_kind == "directory":
            return source_policy.allows(node_id_str.removesuffix("#directory"), directory=True)
        return True
    if file_path == EXTERNAL_FILE:
        return True
    return source_policy.allows(file_path)


def _count_scip_calls_edges(store: GraphStore, source_policy: _SourcePolicyLike | None) -> int:
    if source_policy is None:
        return int(
            store.conn.execute(
                "SELECT count(*) FROM canh WHERE loai_canh = 'CALLS' AND loai_con LIKE 'scip%'"
            ).fetchone()[0]
        )
    rows = store.conn.execute(
        "SELECT ns.loai_nut, ns.id_nut, ts.duong_dan_tuong_doi,"
        " nd.loai_nut, nd.id_nut, td.duong_dan_tuong_doi"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
        " WHERE c.loai_canh = 'CALLS' AND c.loai_con LIKE 'scip%'"
    ).fetchall()
    return sum(
        1
        for src_kind, src_id, src_file, dst_kind, dst_id, dst_file in rows
        if _scip_edge_endpoint_allowed(source_policy, str(src_kind), str(src_id), src_file)
        and _scip_edge_endpoint_allowed(source_policy, str(dst_kind), str(dst_id), dst_file)
    )


def inspect_scip_stats(
    store: GraphStore,
    root: Path,
    *,
    source: _SourcePolicyLike | None = None,
    scip_path: str | Path | None = None,
) -> dict[str, Any]:
    """Thống kê SCIP chi tiết cho `graph_stats(sections='scip')` (A07), luôn tôn trọng `SourcePolicy`."""
    root_path = Path(root)
    resolved = _resolve_scip_path(root_path, scip_path)
    scip_edges = _count_scip_calls_edges(store, source)
    project_files = _count_project_files(store, source)

    if resolved is None:
        return {
            "available": False,
            "scip_path": None,
            "scip_sha256": None,
            "compiler": None,
            "partial_index": False,
            "documents_total": 0,
            "documents_matched": 0,
            "project_files_total": project_files,
            "coverage_ratio": None,
            "languages": {},
            "position_encodings": {},
            "role_counts": {},
            "local_symbols_count": 0,
            "global_symbols_count": 0,
            "scip_calls_edges": scip_edges,
            "warnings": ["Chưa có tệp index.scip cho dự án này; đang dùng parser Tree-sitter chuẩn."],
        }

    metadata = read_index_metadata(resolved)
    compiler = _compiler_dict(metadata)
    docs_total = 0
    docs_matched = 0
    languages: Counter[str] = Counter()
    encodings: Counter[str] = Counter()
    role_counts: Counter[str] = Counter()
    local_syms: set[tuple[str, str]] = set()
    global_syms: set[str] = set()

    for doc in iter_documents(resolved):
        docs_total += 1
        if not _allowed(source, doc.relative_path):
            continue
        docs_matched += 1
        if doc.language:
            languages[doc.language] += 1
        enc_name = POSITION_ENCODING_NAMES.get(_effective_encoding(doc, metadata), "UnspecifiedPositionEncoding")
        encodings[enc_name] += 1
        for occ in doc.occurrences:
            for rname in decode_role_names(occ.roles):
                role_counts[rname] += 1
            if occ.symbol:
                if is_local_symbol(occ.symbol):
                    local_syms.add((doc.relative_path, occ.symbol))
                else:
                    global_syms.add(occ.symbol)

    coverage_ratio = round(min(1.0, docs_matched / project_files), 4) if project_files > 0 else None
    partial_index = project_files > 0 and docs_matched < project_files
    warnings: list[str] = []
    if partial_index:
        warnings.append(
            f"Chỉ mục SCIP chỉ phủ một phần dự án ({docs_matched}/{project_files} tệp); "
            "các tệp còn lại giữ trạng thái chưa xác nhận từ compiler."
        )
    if POSITION_ENCODING_NAMES[POSITION_ENCODING_UNSPECIFIED] in encodings:
        warnings.append("Một số tài liệu SCIP không khai báo PositionEncoding tường minh.")

    rel_display: str | None = resolved.name
    try:
        r_scip = resolved.resolve()
        r_root = root_path.resolve()
        if r_root.is_dir() and r_scip.is_relative_to(r_root):
            cand = r_scip.relative_to(r_root).as_posix()
            if _allowed(source, cand):
                rel_display = cand
    except (OSError, RuntimeError):
        pass

    return {
        "available": True,
        "scip_path": rel_display,
        "scip_sha256": _sha256_file(resolved),
        "compiler": compiler,
        "partial_index": partial_index,
        "documents_total": docs_total,
        "documents_matched": docs_matched,
        "project_files_total": project_files,
        "coverage_ratio": coverage_ratio,
        "languages": dict(languages),
        "position_encodings": dict(encodings),
        "role_counts": dict(role_counts),
        "local_symbols_count": len(local_syms),
        "global_symbols_count": len(global_syms),
        "scip_calls_edges": scip_edges,
        "warnings": warnings,
    }


def inspect_scip_node(
    store: GraphStore,
    root: Path,
    node_id: str,
    *,
    source: _SourcePolicyLike | None = None,
    scip_path: str | Path | None = None,
) -> dict[str, Any]:
    """Thông tin SCIP chi tiết cho `get_node(sections='scip')` và hover (C08)."""
    node = store.get_node(node_id)
    if node is None:
        return {"available": False, "origin": "unknown", "partial_index": False, "symbols": [], "occurrences": []}
    if node.file and not _allowed(source, node.file):
        return {"available": False, "origin": "blocked", "partial_index": False, "symbols": [], "occurrences": []}

    root_path = Path(root)
    resolved = _resolve_scip_path(root_path, scip_path)
    if resolved is None:
        return {
            "available": False,
            "origin": "graph_only",
            "compiler": None,
            "partial_index": False,
            "position_encoding": None,
            "symbols": [],
            "occurrences": [],
        }

    metadata = read_index_metadata(resolved)
    compiler = _compiler_dict(metadata)
    project_files = _count_project_files(store, source)
    line_cache: dict[str, list[str] | None] = {}
    docs_count = 0
    matched_symbols: list[dict[str, Any]] = []
    matched_occurrences: list[dict[str, Any]] = []
    doc_encoding_name: str | None = None
    target_symbol_keys: set[_DefKey] = set()

    node_start = node.line_start or 0
    node_end = node.line_end or node_start

    doc_records: list[tuple[Document, int, list[str] | None]] = []
    for doc in iter_documents(resolved):
        docs_count += 1
        if not _allowed(source, doc.relative_path):
            continue
        enc = _effective_encoding(doc, metadata)
        lines = _load_doc_lines(root_path, doc, source, line_cache)
        doc_records.append((doc, enc, lines))
        if node.file and doc.relative_path == node.file:
            doc_encoding_name = POSITION_ENCODING_NAMES.get(enc, "UnspecifiedPositionEncoding")
            sym_by_raw: dict[str, ScipSymbol] = {s.raw: s for s in doc.symbols}
            for occ in doc.occurrences:
                if not occ.range:
                    continue
                line_0 = occ.range[0]
                line_txt = lines[line_0] if lines is not None and 0 <= line_0 < len(lines) else None
                dec = decode_scip_range(occ.range, line_text=line_txt, encoding=enc)
                if dec is None:
                    continue
                line_1b, col_0b, end_line_1b, end_col_0b = dec
                if not (node_start <= line_1b <= node_end):
                    continue
                if occ.symbol and line_1b == node_start and ((occ.roles & DEFINITION_ROLE) or not target_symbol_keys):
                    target_symbol_keys.add(_definition_key(doc.relative_path, occ.symbol))

                sym_meta = sym_by_raw.get(occ.symbol)
                if sym_meta is not None and all(m["symbol"] != sym_meta.raw for m in matched_symbols):
                    matched_symbols.append({
                        "symbol": sym_meta.raw,
                        "is_local": is_local_symbol(sym_meta.raw),
                        "scheme": sym_meta.scheme,
                        "package": sym_meta.package,
                        "signature": sym_meta.signature_text,
                        "documentation": list(sym_meta.documentation),
                        "relationships": [
                            {
                                "symbol": r.symbol,
                                "is_reference": r.is_reference,
                                "is_implementation": r.is_implementation,
                                "is_type_definition": r.is_type_definition,
                                "is_definition": r.is_definition,
                            }
                            for r in sym_meta.relationships
                        ],
                    })

    for doc, enc, lines in doc_records:
        for occ in doc.occurrences:
            if not occ.symbol or not occ.range:
                continue
            key = _definition_key(doc.relative_path, occ.symbol)
            in_same_node = (
                node.file == doc.relative_path
                and node_start <= (occ.range[0] + 1) <= node_end
            )
            if key not in target_symbol_keys and not in_same_node:
                continue
            line_0 = occ.range[0]
            line_txt = lines[line_0] if lines is not None and 0 <= line_0 < len(lines) else None
            dec = decode_scip_range(occ.range, line_text=line_txt, encoding=enc)
            if dec is None:
                continue
            line_1b, col_0b, end_line_1b, end_col_0b = dec
            call_ev = has_call_site_evidence(
                occ,
                lines=lines,
                line_1b=line_1b,
                start_col=col_0b,
                end_col=end_col_0b,
                end_line_1b=end_line_1b,
            )
            matched_occurrences.append({
                "file": doc.relative_path,
                "symbol": occ.symbol,
                "is_local": is_local_symbol(occ.symbol),
                "line": line_1b,
                "col": col_0b,
                "end_line": end_line_1b,
                "end_col": end_col_0b,
                "utf16_col": encode_char_offset_to_utf16(line_txt, col_0b),
                "roles": occ.roles,
                "role_names": list(decode_role_names(occ.roles)),
                "is_definition": bool(occ.roles & DEFINITION_ROLE),
                "is_import": bool(occ.roles & IMPORT_ROLE),
                "is_write_access": bool(occ.roles & WRITE_ACCESS_ROLE),
                "is_read_access": bool(occ.roles & READ_ACCESS_ROLE),
                "is_generated": bool(occ.roles & GENERATED_ROLE),
                "is_test": bool(occ.roles & TEST_ROLE),
                "is_forward_definition": bool(occ.roles & FORWARD_DEFINITION_ROLE),
                "has_call_evidence": call_ev,
            })

    partial_index = project_files > 0 and docs_count < project_files
    return {
        "available": True,
        "origin": "scip" if (matched_symbols or matched_occurrences) else "graph_only",
        "compiler": compiler,
        "partial_index": partial_index,
        "position_encoding": doc_encoding_name,
        "symbols": matched_symbols,
        "occurrences": matched_occurrences,
    }
