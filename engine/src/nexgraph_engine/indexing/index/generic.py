"""Bộ chuyển đổi cho các ngôn ngữ ngoài Dart (đồ thị chung, spec §6.3 mục 3).

Gọi bộ trích xuất đa ngôn ngữ cho từng tệp một vì id của nó (dựa trên tên tệp không kèm thư mục) có thể trùng giữa các thư mục.
Bộ trích xuất này chỉ cho dòng bắt đầu nên `line_end` là ước lượng: dòng lớn nhất trong bằng chứng của các cạnh xuất phát từ nút.
Gọi từng tệp làm `extract()` bỏ mất lời gọi sang tệp khác (nó chỉ phân giải `raw_calls` trong tập tệp được truyền vào),
nên chạy thêm bộ trích xuất của riêng tệp để lấy `raw_calls` và đổi thành `UnresolvedRef(CALLS)` cho `resolver.py` nối.
"""
from __future__ import annotations

import ast
import atexit
from collections import defaultdict
from contextlib import contextmanager, suppress
from dataclasses import replace
from functools import lru_cache
import io
import json
import logging
import multiprocessing
import posixpath
import re
import sys
import tempfile
import threading
from pathlib import Path
from typing import TypedDict

from nexgraph_engine.adapters.graphify.extract import (
    _LANGUAGE_BUILTIN_GLOBALS,
    _get_extractor,
    _safe_extract_with_xaml_root,
    extract,
)

from nexgraph_engine.indexing.dart.extractor import FileExtraction
from nexgraph_engine.indexing.index.call_order import annotate_extraction_edges
from nexgraph_engine.indexing.index.discovery import CONFIG_LANGUAGES, LANGUAGE_BY_EXT, is_batch_language
from nexgraph_engine.indexing.index.extract_cache import owned_prefix, sweep_orphan_caches
from nexgraph_engine.indexing.index.spans import bytes_spans, match_node_span
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.storage.store.models import Edge, Node, UnresolvedRef

logger = logging.getLogger(__name__)

_cache_dir: tempfile.TemporaryDirectory | None = None
_cache_lock = threading.Lock()
_retired_cache_dirs: list[tempfile.TemporaryDirectory] = []


def _cleanup_retired_caches() -> None:
    with _cache_lock:
        for d in _retired_cache_dirs:
            with suppress(OSError):
                d.cleanup()
        _retired_cache_dirs.clear()
        if _cache_dir is not None:
            with suppress(OSError):
                _cache_dir.cleanup()


atexit.register(_cleanup_retired_caches)


def _cache_root() -> Path:
    # Một thư mục cache duy nhất cho cả tiến trình, có khoá đa luồng an toàn khi nhiều dự án chạy song song.
    global _cache_dir
    with _cache_lock:
        if _cache_dir is None:
            if multiprocessing.parent_process() is None:  # worker không dọn: tránh N worker cùng quét một lúc
                sweep_orphan_caches()
            _cache_dir = tempfile.TemporaryDirectory(prefix=owned_prefix())
        return Path(_cache_dir.name)


def reset_cache_root() -> None:
    """"Index lại từ đầu" (W2): xoay sang thư mục cache AST mới mà không xoá dưới chân luồng khác."""
    global _cache_dir
    with _cache_lock:
        if _cache_dir is not None:
            _retired_cache_dirs.append(_cache_dir)
            _cache_dir = None


class _ThreadLocalStream:
    """Bọc `sys.stdout`/`sys.stderr` theo từng luồng để chặn log vendor mà không phá luồng khác / MCP stdio."""

    def __init__(self, fallback) -> None:
        self._fallback = fallback
        self._local = threading.local()

    def _target(self):
        buf = getattr(self._local, "stream", None)
        return buf if buf is not None else self._fallback

    def write(self, data: str) -> int:
        return self._target().write(data)

    def flush(self) -> None:
        self._target().flush()

    def isatty(self) -> bool:
        return bool(getattr(self._target(), "isatty", lambda: False)())

    def __getattr__(self, name: str):
        return getattr(self._target(), name)


_io_lock = threading.Lock()
_tls_stdout: _ThreadLocalStream | None = None
_tls_stderr: _ThreadLocalStream | None = None


def _ensure_tls_streams() -> tuple[_ThreadLocalStream, _ThreadLocalStream]:
    global _tls_stdout, _tls_stderr
    with _io_lock:
        if _tls_stdout is None or sys.stdout is not _tls_stdout:
            _tls_stdout = _ThreadLocalStream(sys.stdout)
            sys.stdout = _tls_stdout
        if _tls_stderr is None or sys.stderr is not _tls_stderr:
            _tls_stderr = _ThreadLocalStream(sys.stderr)
            sys.stderr = _tls_stderr
        return _tls_stdout, _tls_stderr


class _TsExtraInfo(TypedDict, total=False):
    module_export_span: tuple[int, int]
    extra_ts_symbols: list[tuple[str, str, str, str, int, int, str]]


@contextmanager
def _silence_vendor_io():
    """Chặn dòng tiến độ `AST cache: 0/1 ...` của vendor theo từng luồng (an toàn đa luồng, không hỏng MCP stdio)."""
    out_buf, err_buf = io.StringIO(), io.StringIO()
    tls_out, tls_err = _ensure_tls_streams()
    prev_out = getattr(tls_out._local, "stream", None)
    prev_err = getattr(tls_err._local, "stream", None)
    tls_out._local.stream = out_buf
    tls_err._local.stream = err_buf
    try:
        yield out_buf, err_buf
    finally:
        tls_out._local.stream = prev_out
        tls_err._local.stream = prev_err


@lru_cache(maxsize=4)
def _ts_parser(tsx: bool):
    from tree_sitter import Language, Parser
    import tree_sitter_typescript

    lang = tree_sitter_typescript.language_tsx if tsx else tree_sitter_typescript.language_typescript
    return Parser(Language(lang()))


@lru_cache(maxsize=1)
def _py_ts_parser():
    from tree_sitter import Language, Parser
    import tree_sitter_python

    return Parser(Language(tree_sitter_python.language()))


@lru_cache(maxsize=1)
def _cs_ts_parser():
    from tree_sitter import Language, Parser
    import tree_sitter_c_sharp

    return Parser(Language(tree_sitter_c_sharp.language()))


@lru_cache(maxsize=1)
def _go_ts_parser():
    from tree_sitter import Language, Parser
    import tree_sitter_go

    return Parser(Language(tree_sitter_go.language()))


@lru_cache(maxsize=1)
def _kt_ts_parser():
    from tree_sitter import Language, Parser
    import tree_sitter_kotlin

    return Parser(Language(tree_sitter_kotlin.language()))


_TS_KNOWN_QUIRK_RES = (
    re.compile(r"^\s*export\s+type\s+\*"),                           # TS 5.0 export type * from ...
    re.compile(r"\btypeof\s+import\s*\("),                           # TS typeof import("...")
    re.compile(r"\bimport\s*\([^)]+\)\s*\."),                        # TS import("...").Type
    re.compile(r"\?\.\d"),                                           # JS ternary `x?.7:y`
    re.compile(r"\b(?:await\s+)?using\s+[A-Za-z_$]"),                # TS 5.2 explicit resource management
    re.compile(r"\b(?:const|let|var)\s+using\b"),                    # `const using = ...`
    re.compile(r"<[^>\n]*\b(?:in|out)\s+(?:out\s+)?[A-Z_$]"),        # TS 4.7 variance annotations <in A, out E>
    re.compile(r"\bString\.raw\s*`"),                                # ES2018 String.raw`\u...`
    re.compile(r"\breadonly\s*\["),                                  # TS 4.0 labeled readonly tuple
)


def _is_known_ts_quirk(node, source: bytes, lines: list[str], *, is_tsx: bool) -> bool:
    line_idx = node.start_point[0]
    line_text = lines[line_idx] if 0 <= line_idx < len(lines) else ""
    ctx_start = max(0, line_idx - 1)
    ctx_end = min(len(lines), line_idx + 2)
    ctx_text = "\n".join(lines[ctx_start:ctx_end])
    if is_tsx:
        err_bytes = source[node.start_byte:min(node.end_byte, node.start_byte + 256)].decode("utf-8", "replace")
        if "&" in err_bytes or ("&" in line_text and ("<" in ctx_text or ">" in ctx_text)):
            parent = getattr(node, "parent", None)
            while parent is not None:
                if parent.type in ("jsx_element", "jsx_text", "jsx_fragment", "jsx_expression"):
                    return True
                parent = getattr(parent, "parent", None)
    return any(pat.search(line_text) or pat.search(ctx_text) for pat in _TS_KNOWN_QUIRK_RES)


def _first_syntax_error_line(
    root_node,
    *,
    source: bytes | None = None,
    is_ts: bool = False,
    is_tsx: bool = False,
) -> int | None:
    """Tìm dòng 1-based đầu tiên của nút ERROR/missing thật sự trên cây cú pháp tree-sitter."""
    lines: list[str] | None = None
    stack = [root_node]
    while stack:
        node = stack.pop()
        if node.type == "ERROR" or node.is_missing:
            if is_ts and source is not None:
                if lines is None:
                    lines = source.decode("utf-8", errors="replace").splitlines()
                if _is_known_ts_quirk(node, source, lines, is_tsx=is_tsx):
                    continue
            return node.start_point[0] + 1
        stack.extend(reversed(node.children))
    return None


def _line(loc: str | None) -> int | None:
    m = re.match(r"L(\d+)", loc or "")
    return int(m.group(1)) if m else None


def _build_qnames_and_ids(
    raw: dict, raw_edges: list[dict], rel_path: str, language: str, *, full: bool
) -> tuple[dict[str, str], dict[str, tuple[str, NodeKind]], dict[str, str], dict[str, str], set[str]]:
    parent_class: dict[str, str] = {e["target"]: e["source"] for e in raw_edges if e["relation"] == "method"}
    type_sources = {e["source"] for e in raw_edges if e["relation"] in _TYPE_RELATIONS}
    # Thành viên dữ liệu (biến thể enum, hằng trong kiểu) mang tên cha để id không phải phân biệt bằng số dòng.
    data_parent = {
        e["target"]: e["source"]
        for e in raw_edges
        if full and e["relation"] in ("defines", "case_of", "contains") and e["source"] in raw and e["source"] != e["target"]
    }
    qnames: dict[str, tuple[str, NodeKind]] = {}
    for gid, n in raw.items():
        name = _plain_name(raw, gid)
        if full:
            name = name.replace("::", ".")
        callable_ = bool(n.get("_callable")) or (full and _looks_callable(n))
        if n.get("_callable_class"):
            qnames[gid] = (name, NodeKind.CLASS)
        elif callable_ and gid in parent_class and parent_class[gid] in raw:
            parent_name = _plain_name(raw, parent_class[gid])
            if full:
                parent_name = parent_name.replace("::", ".")
            qnames[gid] = (f"{parent_name}.{name}", NodeKind.METHOD)
        elif callable_:
            qnames[gid] = (name, NodeKind.FUNCTION)
        else:
            kind = _data_kind(n, name, language, gid in type_sources)
            if gid in data_parent:
                name = f"{_plain_name(raw, data_parent[gid]).replace('::', '.')}.{name}"
            qnames[gid] = (name, kind)

    ids: dict[str, str] = {}
    used: set[str] = set()
    first: dict[str, str] = {}  # id NexGraph -> gid đầu tiên mang id đó
    merged: set[str] = set()
    for gid in sorted(qnames, key=lambda g: _line(raw[g].get("source_location")) or 1):
        q, k = qnames[gid]
        nid = node_id(rel_path, q, k)
        if nid in used and k == NodeKind.METHOD:  # overload: gộp một nút như 0.9.92, id không phụ thuộc số dòng
            ids[gid] = nid
            merged.add(gid)
            continue
        if nid in used:  # hàm lồng cùng tên, hoặc khai báo lặp: cùng quy ước `@dòng` với Dart
            at = f"{q}@{_line(raw[gid].get('source_location')) or 1}"
            nid, seq = node_id(rel_path, at, k), 1
            while nid in used:  # mã rút gọn: nhiều hàm cùng tên cùng dòng
                seq += 1
                nid = node_id(rel_path, f"{at}.{seq}", k)
        used.add(nid)
        ids[gid] = nid
        first[nid] = gid
    return parent_class, qnames, ids, first, merged


def _parse_python_context(
    source_bytes: bytes,
    rel_path: str = "",
) -> tuple[ast.AST | None, dict[str, str], dict[str, str], _ShadowScopes | None, int | None]:
    py_ast: ast.AST | None = None
    py_syntax_error_line: int | None = None
    try:
        py_ast = ast.parse(source_bytes)
    except SyntaxError as exc:
        py_syntax_error_line = exc.lineno or 1
    except ValueError:
        py_syntax_error_line = 1
    if py_ast is None:
        return None, _py_module_aliases(source_bytes, tree=None), {}, None, py_syntax_error_line
    # Tệp không chứa từ khoá `import` lẫn dấu `(` thì không thể có lệnh import hay lời gọi hàm.
    if b"\x00" not in source_bytes and b"import" not in source_bytes and b"(" not in source_bytes:
        return py_ast, {}, {}, None, py_syntax_error_line
    py_aliases, py_sym_aliases, has_local_imports, has_calls = _py_scan_imports_and_calls(py_ast, rel_path)
    if py_aliases or has_local_imports or has_calls:
        shadows = _py_shadow_scopes(source_bytes, tree=py_ast, aliases=py_aliases)
    else:
        shadows = None
    return py_ast, py_aliases, py_sym_aliases, shadows, py_syntax_error_line


def _compute_line_ends(
    raw: dict,
    raw_edges: list[dict],
    parent_class: dict[str, str],
    span_ends: dict[str, int],
    cross: list[tuple[str | None, str, int]],
    ids: dict[str, str],
    first: dict[str, str],
    merged: set[str],
    *,
    full: bool,
) -> dict[str, int]:
    # line_end lấy từ span AST thực (TS/JS/Python/C#/Rust/C++/Kotlin/Scala), đồng thời luôn bao dòng bằng chứng cạnh đi ra và phương thức con.
    end: dict[str, int] = {gid: _line(raw[gid].get("source_location")) or 1 for gid in raw}
    for gid, span_end in span_ends.items():
        if gid in end:
            end[gid] = max(end[gid], span_end)
    for e in raw_edges:
        # Bao gồm `inherits`/`implements` kể cả khi `full=False` để tránh lỗi RB22 trên khai báo kế thừa nhiều dòng.
        if e["source"] in end and (
            full or e["relation"] in ("calls", "imports", "imports_from", "inherits", "implements")
        ):
            end[e["source"]] = max(end[e["source"]], _line(e.get("source_location")) or 0)
    for caller, _, call_line in cross:
        if caller is not None and caller in end:
            end[caller] = max(end[caller], call_line)
    for gid in merged:
        end[first[ids[gid]]] = max(end[first[ids[gid]]], end[gid])
    for child, cls in parent_class.items():
        if cls in end and child in end:
            end[cls] = max(end[cls], end[child])
    return end


def _has_member_call_syntax(lines: list[str], line: int, callee: str) -> bool:
    if not 1 <= line <= len(lines):
        return False
    return bool(re.search(rf"\.\s*{re.escape(callee)}\s*\(", lines[line - 1]))


def _append_call_edge(
    edges: list[Edge],
    refs: list[UnresolvedRef],
    *,
    src: str,
    dst: str,
    edge_line: int,
    conf: Confidence,
    score: float,
    ids: dict[str, str],
    qnames: dict[str, tuple[str, NodeKind]],
    lines: list[str],
    shadows: _ShadowScopes | None,
    is_python: bool = False,
) -> None:
    if shadows is not None and shadows.shadowed(dst.partition(".")[0], edge_line):
        return  # `models.User()` với `models` là biến/tham số che bí danh mô-đun (M1)
    foreign = _foreign_receiver(lines, edge_line, qnames[dst][0].split(".")[-1]) if dst in ids else None
    if foreign and shadows is not None and shadows.shadowed(foreign.partition(".")[0], edge_line):
        return  # extractor khớp nhầm `models.User()` vào lớp cục bộ; `models` là biến che (M1)
    if foreign:  # extractor chỉ khớp theo tên: `bcrypt.compare()` không phải phương thức `compare` của lớp này
        refs.append(
            UnresolvedRef(
                source=ids[src],
                name=f"{foreign}.{qnames[dst][0].split('.')[-1]}",
                type=EdgeType.CALLS,
                line=edge_line,
                col=0,
            )
        )
    elif dst in ids:
        callee_short = qnames[dst][0].split(".")[-1]
        if (
            is_python
            and qnames[dst][1] == NodeKind.METHOD
            and qnames[src][1] in (NodeKind.FUNCTION, NodeKind.METHOD)
            and not _has_member_call_syntax(lines, edge_line, callee_short)
        ):
            if shadows is not None and shadows.shadowed_bare(callee_short, edge_line):
                return
            refs.append(
                UnresolvedRef(
                    source=ids[src],
                    name=callee_short,
                    type=EdgeType.CALLS,
                    line=edge_line,
                    col=0,
                )
            )
            return
        if (
            is_python
            and shadows is not None
            and not _has_member_call_syntax(lines, edge_line, callee_short)
            and shadows.shadowed_bare(callee_short, edge_line)
        ):
            return
        edges.append(
            Edge(
                source=ids[src],
                target=ids[dst],
                type=EdgeType.CALLS,
                confidence=conf,
                confidence_score=score,
                line=edge_line,
                subtype="construct" if qnames[dst][1] == NodeKind.CLASS else None,
            )
        )
    else:
        refs.append(UnresolvedRef(source=ids[src], name=dst, type=EdgeType.CALLS, line=edge_line, col=0))


def _append_heritage_edge(
    edges: list[Edge],
    refs: list[UnresolvedRef],
    *,
    src: str,
    dst: str,
    etype: EdgeType,
    subtype: str | None,
    edge_line: int,
    conf: Confidence,
    score: float,
    ids: dict[str, str],
    labels: dict[str, str],
    skip_self: bool,
) -> None:
    if dst in ids:
        if not skip_self or ids[src] != ids[dst]:
            edges.append(
                Edge(
                    source=ids[src],
                    target=ids[dst],
                    type=etype,
                    confidence=conf,
                    confidence_score=score,
                    line=edge_line,
                    subtype=subtype,
                )
            )
    else:
        # lớp cha/giao diện ở tệp khác là nút giữ chỗ id viết thường; tên thật nằm ở nhãn, dạng `mod.Base` lấy phần cuối
        base_name = (labels.get(dst) or dst).replace("::", ".").split(".")[-1]
        refs.append(UnresolvedRef(source=ids[src], name=base_name, type=etype, line=edge_line, col=0))


def _build_edges_and_refs(
    raw_edges: list[dict],
    raw: dict,
    result_nodes: list[dict],
    parent_class: dict[str, str],
    qnames: dict[str, tuple[str, NodeKind]],
    ids: dict[str, str],
    fid: str,
    lines: list[str],
    shadows: _ShadowScopes | None,
    *,
    full: bool,
    is_python: bool = False,
) -> tuple[list[Edge], list[UnresolvedRef]]:
    edges: list[Edge] = []
    refs: list[UnresolvedRef] = []
    labels = {n["id"]: n["label"] for n in result_nodes if not n.get("source_file")}
    from_lines = {_line(e.get("source_location")) for e in raw_edges if e.get("relation") == "imports_from"}
    from_lines.discard(None)
    # 0.9.112 tách constructor/indexer/operator C# thành nút không `_callable`: lời gọi của chúng thuộc về lớp như 0.9.92.
    owner = {c: p for c, p in parent_class.items() if c not in raw and p in raw}
    for e in raw_edges:
        rel, src, dst = e["relation"], owner.get(e["source"], e["source"]), e["target"]
        edge_line = _line(e.get("source_location"))
        conf = Confidence.INFERRED if e.get("confidence") == "INFERRED" else Confidence.EXTRACTED
        score = 1.0 if conf == Confidence.EXTRACTED else 0.8
        if rel in ("contains", "method") or (full and rel in ("defines", "case_of")):
            parent_id = ids.get(src) if rel == "method" or (full and src in ids) else fid
            if parent_id and dst in ids:
                edges.append(Edge(source=parent_id, target=ids[dst], type=EdgeType.DEFINES))
        elif full and rel in ("indirect_call", "dispatches_to") and src in ids and dst in ids and edge_line and edge_line >= 1:
            edges.append(
                Edge(
                    source=ids[src],
                    target=ids[dst],
                    type=EdgeType.CALLS,
                    confidence=Confidence.INFERRED,
                    confidence_score=0.8,
                    line=edge_line,
                    subtype=rel,
                )
            )
        elif full and rel in _HERITAGE and src in ids and edge_line and edge_line >= 1:
            etype, sub = _HERITAGE[rel]
            _append_heritage_edge(
                edges, refs, src=src, dst=dst, etype=etype, subtype=sub,
                edge_line=edge_line, conf=conf, score=score, ids=ids, labels=labels, skip_self=False,
            )
        elif full and rel in _REFERENCE_RELATIONS and src in ids and dst in ids and ids[src] != ids[dst] and edge_line and edge_line >= 1:
            edges.append(
                Edge(
                    source=ids[src],
                    target=ids[dst],
                    type=_REFERENCE_RELATIONS[rel],
                    confidence=conf,
                    confidence_score=score,
                    line=edge_line,
                    subtype=None if rel == "references" else rel,
                )
            )
        elif rel in ("imports", "imports_from") and edge_line:
            if rel == "imports" and edge_line in from_lines:
                continue
            # id tệp đích của `#include` mất phần mở rộng (`util.h`, `util.cpp` cùng là `cpp_util`): lấy lại đường dẫn gốc
            inc = _C_INCLUDE.match(lines[edge_line - 1]) if edge_line <= len(lines) else None
            name = inc.group(1).strip('"') if inc else dst  # `<...>` giữ ngoặc nhọn: resolver phân biệt include hệ thống với đường dẫn tương đối
            refs.append(UnresolvedRef(source=fid, name=name, type=EdgeType.IMPORTS, line=edge_line, col=0))
        elif rel == "calls" and src in ids and edge_line:
            _append_call_edge(
                edges, refs, src=src, dst=dst, edge_line=edge_line, conf=conf, score=score,
                ids=ids, qnames=qnames, lines=lines, shadows=shadows, is_python=is_python,
            )
        elif rel in ("inherits", "implements") and src in ids and edge_line:
            etype = EdgeType.INHERITS if rel == "inherits" else EdgeType.IMPLEMENTS
            _append_heritage_edge(
                edges, refs, src=src, dst=dst, etype=etype, subtype=None,
                edge_line=edge_line, conf=conf, score=score, ids=ids, labels=labels, skip_self=True,
            )
    return edges, refs


def _append_ts_heritage_refs(
    raw: dict,
    qnames: dict[str, tuple[str, NodeKind]],
    ids: dict[str, str],
    first: dict[str, str],
    lines: list[str],
    edges: list[Edge],
    refs: list[UnresolvedRef],
) -> None:
    have = {(r.source, r.name, r.type) for r in refs}
    for e in edges:
        if e.type in (EdgeType.INHERITS, EdgeType.IMPLEMENTS):
            target_gid = first.get(e.target)
            if target_gid in qnames:
                have.add((e.source, qnames[target_gid][0].split(".")[-1], e.type))
    for gid, (_, kind) in qnames.items():
        if kind == NodeKind.CLASS:
            cls_line = _line(raw[gid].get("source_location")) or 1
            for rtype, name in _ts_heritage(lines, cls_line):
                if (ids[gid], name, rtype) not in have:
                    refs.append(UnresolvedRef(source=ids[gid], name=name, type=rtype, line=cls_line, col=0))


def _build_generic_nodes(
    raw: dict,
    qnames: dict,
    ids: dict,
    merged: set,
    end: dict,
    rel_path: str,
    source_bytes: bytes,
    *,
    is_test: bool,
    parsed_spans=None,
) -> list[Node]:
    if parsed_spans is None:
        has_callables = any(qnames[gid][1] in (NodeKind.FUNCTION, NodeKind.METHOD) for gid in raw if gid not in merged)
        parsed_spans = bytes_spans(source_bytes, rel_path) if has_callables else None
    callable_kinds = frozenset({"function", "method"})
    nodes: list[Node] = []
    for gid in raw:
        if gid in merged:
            continue
        qname, nkind = qnames[gid]
        lstart = _line(raw[gid].get("source_location")) or 1
        sig: str | None = None
        if parsed_spans and nkind in (NodeKind.FUNCTION, NodeKind.METHOD):
            matched_span = match_node_span(
                parsed_spans,
                qname.split(".")[-1],
                qname,
                lstart,
                nkind.value,
                allowed_kinds=callable_kinds,
            )
            if matched_span is not None:
                sig = matched_span.signature or None
        nodes.append(
            Node(
                id=ids[gid],
                kind=nkind,
                label=qname.split(".")[-1],
                qualified_name=qname,
                file=rel_path,
                line_start=lstart,
                line_end=end[gid],
                is_test=is_test,
                origin=Origin.AST,
                signature=sig,
                id_graphify=(gid or "").strip()[:512] or None,
            )
        )
    return nodes


def _merge_parsed_span_ends(
    raw: dict,
    merged: set[str],
    qnames: dict[str, tuple[str, NodeKind]],
    parsed_spans: list | None,
    span_ends: dict[str, int],
) -> None:
    if not parsed_spans:
        return
    for gid in raw:
        if gid in merged:
            continue
        qname, nkind = qnames[gid]
        lstart = _line(raw[gid].get("source_location")) or 1
        matched_span = match_node_span(parsed_spans, qname.split(".")[-1], qname, lstart, nkind.value)
        if matched_span is not None and matched_span.end >= lstart:
            span_ends[gid] = max(span_ends.get(gid, 0), matched_span.end)


def _apply_ts_extra_symbols(
    extra_ts_symbols: list[tuple[str, str, str, str, int, int, str]],
    rel_path: str,
    fid: str,
    is_test: bool,
    nodes: list[Node],
    edges: list[Edge],
) -> dict[str, str]:
    extra_ts_id_map: dict[str, str] = {}
    if not extra_ts_symbols:
        return extra_ts_id_map
    existing_ids = {n.id for n in nodes}
    existing_lines_names = {(n.line_start, n.label) for n in nodes}
    for sym_key, label, qname, kind_str, lstart, lend, sig in extra_ts_symbols:
        if (lstart, label) in existing_lines_names:
            continue
        nkind = NodeKind.METHOD if kind_str == "method" else NodeKind.FUNCTION
        nid = node_id(rel_path, qname, nkind)
        if nid in existing_ids:
            nid = node_id(rel_path, f"{qname}@{lstart}", nkind)
        if nid in existing_ids:
            continue
        existing_ids.add(nid)
        existing_lines_names.add((lstart, label))
        extra_ts_id_map[sym_key] = nid
        nodes.append(
            Node(
                id=nid,
                kind=nkind,
                label=label,
                qualified_name=qname,
                file=rel_path,
                line_start=lstart,
                line_end=max(lstart, lend),
                is_test=is_test,
                origin=Origin.AST,
                signature=sig or None,
            )
        )
        edges.append(Edge(source=fid, target=nid, type=EdgeType.DEFINES))
    return extra_ts_id_map


def _apply_module_exports(
    mod_exp_span: tuple[int, int] | None,
    rel_path: str,
    fid: str,
    is_test: bool,
    nodes: list[Node],
    edges: list[Edge],
    refs: list[UnresolvedRef],
) -> tuple[str | None, list[Edge], list[UnresolvedRef]]:
    if mod_exp_span is None:
        return None, edges, refs
    me_start, me_end = mod_exp_span
    mod_exp_id = node_id(rel_path, "<module_exports>", NodeKind.FUNCTION)
    if not any(n.id == mod_exp_id for n in nodes):
        nodes.append(
            Node(
                id=mod_exp_id,
                kind=NodeKind.FUNCTION,
                label="<module_exports>",
                qualified_name="<module_exports>",
                file=rel_path,
                line_start=me_start,
                line_end=me_end,
                is_test=is_test,
                origin=Origin.AST,
            )
        )
        edges.append(Edge(source=fid, target=mod_exp_id, type=EdgeType.DEFINES))
    edges = [
        replace(e, source=mod_exp_id)
        if e.source == fid and e.type == EdgeType.CALLS and e.line is not None and me_start <= e.line <= me_end
        else e
        for e in edges
    ]
    refs = [
        replace(r, source=mod_exp_id)
        if r.source == fid and r.type == EdgeType.CALLS and me_start <= r.line <= me_end
        else r
        for r in refs
    ]
    return mod_exp_id, edges, refs


def _append_cross_refs(
    cross: list[tuple[str | None, str, int]],
    mod_exp_id: str | None,
    extra_ts_id_map: dict[str, str],
    batch: bool,
    fid: str,
    ids: dict[str, str],
    refs: list[UnresolvedRef],
) -> None:
    for c, name, call_line in cross:
        if c == "__module_exports__":
            if mod_exp_id is not None:
                refs.append(UnresolvedRef(source=mod_exp_id, name=name, type=EdgeType.CALLS, line=call_line, col=0))
            continue
        if c is not None and c in extra_ts_id_map:
            refs.append(UnresolvedRef(source=extra_ts_id_map[c], name=name, type=EdgeType.CALLS, line=call_line, col=0))
            continue
        if batch and c is None:
            continue
        src_id = fid if c is None else ids.get(c)
        if src_id is None:
            continue
        refs.append(UnresolvedRef(source=src_id, name=name, type=EdgeType.CALLS, line=call_line, col=0))


def extract_generic(root: Path, rel_path: str, language: str, *, is_test: bool) -> FileExtraction:
    root = Path(root).resolve()  # gốc là symlink thì kết quả lấy từ cache của bộ trích xuất mang id theo đường dẫn khác
    path = root / rel_path
    if not path.is_file():
        return FileExtraction(errors=[("read", f"Không đọc được {rel_path}")])
    try:
        source_bytes = path.read_bytes()
    except OSError as exc:
        return FileExtraction(errors=[("read", f"Không đọc được {rel_path}: {exc}")])
    if language == "pascal":
        from nexgraph_engine.indexing.pascal.parser import extract_pascal

        return extract_pascal(rel_path, source_bytes, is_test=is_test)
    try:
        with _silence_vendor_io():
            result = extract([path], cache_root=_cache_root(), root=Path(root), parallel=False)
    except Exception as exc:  # bộ trích xuất có thể ném lỗi trên cú pháp lạ; không để job dừng
        logger.warning("Bộ trích xuất lỗi trên %s (%s)", rel_path, language, exc_info=True)
        return FileExtraction(errors=[("extract", f"Bộ trích xuất lỗi: {exc}")])
    if result.get("failed_sources"):
        return FileExtraction(errors=[("extract", f"Bộ trích xuất không đọc được {rel_path} ({language})")])

    fid = file_node_id(rel_path)
    base = path.name
    file_gid = next((n["id"] for n in result["nodes"] if n.get("label") == base), "")
    # Ngôn ngữ có từ trước W2 giữ đúng cách lọc cũ (chỉ node `_callable`) để số node/cạnh không đổi.
    full = language not in _LEGACY_LANGUAGES
    raw = {n["id"]: n for n in result["nodes"] if _keep(n, base, full)}
    raw_edges = result["edges"]
    parent_class, qnames, ids, first, merged = _build_qnames_and_ids(raw, raw_edges, rel_path, language, full=full)

    suffix = path.suffix.lower()
    if suffix in _PY_SUFFIXES:
        py_ast, py_aliases, py_sym_aliases, shadows, py_syntax_error_line = _parse_python_context(source_bytes, rel_path)
    else:
        py_ast, py_aliases, py_sym_aliases, shadows, py_syntax_error_line = None, {}, {}, None, None

    cross, type_table, scoped_types, span_ends, import_aliases, parse_error_line, extra_info = _cross_file_calls(
        path, Path(root), raw, raw_edges, file_gid, parent_class,
        rel_path=rel_path, source_bytes=source_bytes, py_aliases=py_aliases,
        py_sym_aliases=py_sym_aliases, shadows=shadows, py_ast=py_ast,
    )
    if parse_error_line is None and py_syntax_error_line is not None:
        parse_error_line = py_syntax_error_line

    # Dùng `bytes_spans()` 1 lần duy nhất cho cả `span_ends` (Rust/C/C++/Java/Kotlin/Scala/...) lẫn chữ ký.
    parsed_spans = bytes_spans(source_bytes, rel_path) if raw else None
    _merge_parsed_span_ends(raw, merged, qnames, parsed_spans, span_ends)

    end = _compute_line_ends(raw, raw_edges, parent_class, span_ends, cross, ids, first, merged, full=full)
    nodes = _build_generic_nodes(
        raw, qnames, ids, merged, end, rel_path, source_bytes, is_test=is_test, parsed_spans=parsed_spans,
    )
    lines = source_bytes.decode("utf-8", errors="replace").splitlines()
    edges, refs = _build_edges_and_refs(
        raw_edges, raw, result["nodes"], parent_class, qnames, ids, fid, lines, shadows,
        full=full, is_python=suffix in _PY_SUFFIXES,
    )
    extra_ts_id_map = _apply_ts_extra_symbols(
        extra_info.get("extra_ts_symbols") or [], rel_path, fid, is_test, nodes, edges,
    )
    # Ngôn ngữ mức chung: lời gọi không rõ hàm gọi sẽ được batch_calls nối đúng hàm; không gán cho cả tệp.
    batch = is_batch_language(language)
    mod_exp_id, edges, refs = _apply_module_exports(
        extra_info.get("module_export_span"), rel_path, fid, is_test, nodes, edges, refs,
    )
    _append_cross_refs(cross, mod_exp_id, extra_ts_id_map, batch, fid, ids, refs)
    if suffix in (".kt", ".kts"):
        nodes, edges, refs = _separate_kotlin_overloads(
            rel_path, fid, source_bytes, nodes, edges, refs, is_test=is_test,
        )
    if suffix in _TS_SUFFIXES:
        _append_ts_heritage_refs(raw, qnames, ids, first, lines, edges, refs)
    edges = annotate_extraction_edges(rel_path, language, source_bytes, nodes, edges)

    file_bindings = dict(type_table)
    for local_name, target_spec in import_aliases.items():
        file_bindings[f"alias:{local_name}"] = target_spec
    bindings = {fid: file_bindings} if file_bindings else {}
    bindings.update({ids[gid]: types for gid, types in scoped_types.items() if gid in ids and types})
    errors = _build_parse_errors(parse_error_line, language, nodes)
    return FileExtraction(nodes=nodes, edges=edges, refs=refs, bindings=bindings, errors=errors)


def _build_parse_errors(parse_error_line: int | None, language: str, nodes: list[Node]) -> list[tuple[str, str]]:
    if parse_error_line is None:
        return []
    msg = f"Cú pháp lỗi tại dòng {parse_error_line}"
    if nodes:
        detail = json.dumps({
            "error_line": int(parse_error_line),
            "symbols_extracted": len(nodes),
            "language": language,
            "phase": "ast",
            "message": msg,
        }, ensure_ascii=False)
        return [("parse_partial", detail)]
    return [("parse_unusable", msg)]


def _parse_raw_call(
    rc: dict,
    *,
    per_file_fid: str | None,
    file_gid: str,
    path_suffix: str,
    by_suffix: list[str],
    source: bytes,
    aliases: dict[str, str],
    shadows: _ShadowScopes | None,
    is_go: bool = False,
) -> tuple[str | None, str, str, int] | None:
    caller_nid = rc.get("caller_nid") or ""
    if caller_nid == per_file_fid or (
        file_gid
        and (
            caller_nid == file_gid
            or caller_nid.endswith("_" + file_gid)
            or caller_nid.endswith("_" + file_gid + "_" + path_suffix)
        )
    ):
        caller = None
    else:
        caller = next((g for g in by_suffix if caller_nid == g or caller_nid.endswith("_" + g)), None)
        if caller is None:
            return None
    line, callee, recv = _line(rc.get("source_location")), rc.get("callee"), rc.get("receiver")
    if not line or not callee:
        return None
    if is_go and not recv and rc.get("member_receiver"):
        recv = rc.get("member_receiver")
    if rc.get("_python_receiver_shadowed") and recv and shadows is not None and shadows.shadowed(recv, line):
        # Bộ trích xuất cũng thấy receiver trùng tên biến/tham số: không đoán đó là mô-đun (M1).
        return None
    if not recv and rc.get("is_member_call") and not is_go:
        recv = _call_receiver(source, rc)  # `self.repo.save()` / `app.models.User()`: receiver bị extractor ẩn
    if recv in ("self", "this"):
        name = f"this.{callee}"
    elif recv:
        if shadows is not None and shadows.shadowed(recv, line):
            return None  # biến/tham số trùng tên mô-đun trong scope này: không đoán đó là mô-đun (M1)
        name = f"{aliases.get(recv, recv)}.{callee}"  # `import pkg.mod as m` → m.x thành pkg.mod.x
    elif rc.get("is_member_call"):
        return None  # `X().m()`: không biết kiểu của receiver, không đoán
    else:
        if shadows is not None:
            local_imp = shadows.local_import_target(callee, line)
            if local_imp is not None:
                name = local_imp
                return caller, name, callee, line
            if shadows.shadowed_bare(callee, line):
                return None  # biến/tham số cục bộ che tên hàm cùng tệp hoặc đã import (M1)
        name = callee
    return caller, name, callee, line


def _collect_lang_ast_info(
    path: Path,
    suffix: str,
    source: bytes,
    raw: dict,
    pclass: dict[str, str],
    rel_path: str,
    py_ast: ast.AST | None,
    py_sym_aliases: dict[str, str] | None,
) -> tuple[
    dict[str, dict[str, str]],
    dict[str, int],
    list[tuple[str | None, str, int]],
    dict[str, str],
    int | None,
    _TsExtraInfo,
    dict[str, str],
]:
    scoped_types: dict[str, dict[str, str]] = {}
    span_ends: dict[str, int] = {}
    recovered_calls: list[tuple[str | None, str, int]] = []
    import_aliases: dict[str, str] = {}
    parse_error_line: int | None = None
    extra_info: _TsExtraInfo = {}
    extra_file_bindings: dict[str, str] = {}
    if suffix in _TS_SUFFIXES:
        scoped_types, span_ends, recovered_calls, import_aliases, parse_error_line, mod_exp_span, extra_ts_symbols = _ts_ast_info_ex(
            path, raw, pclass, source=source, rel_path=rel_path,
        )
        if mod_exp_span is not None:
            extra_info["module_export_span"] = mod_exp_span
        if extra_ts_symbols:
            extra_info["extra_ts_symbols"] = extra_ts_symbols
    elif suffix in _PY_SUFFIXES:
        if raw or py_ast is None:
            py_types, py_spans, py_recovered, parse_error_line = _py_ast_info(source, raw, pclass)
            scoped_types.update(py_types)
            span_ends.update(py_spans)
            recovered_calls.extend(py_recovered)
        if py_sym_aliases:
            import_aliases.update(py_sym_aliases)
        elif py_ast is not None and py_sym_aliases is None:
            import_aliases.update(_py_symbol_aliases(py_ast, rel_path))
    elif suffix == ".go":
        go_types, go_spans, go_recovered, go_ret_bindings = _go_ast_info(source, raw, pclass)
        scoped_types.update(go_types)
        span_ends.update(go_spans)
        recovered_calls.extend(go_recovered)
        extra_file_bindings.update(go_ret_bindings)
    elif suffix == ".cs":
        span_ends.update(_cs_span_ends(path, raw, source=source))
    return scoped_types, span_ends, recovered_calls, import_aliases, parse_error_line, extra_info, extra_file_bindings


def _cross_file_calls(
    path: Path,
    root: Path,
    raw: dict,
    raw_edges: list[dict],
    file_gid: str = "",
    parent_class: dict[str, str] | None = None,
    *,
    rel_path: str = "",
    source_bytes: bytes | None = None,
    py_aliases: dict[str, str] | None = None,
    py_sym_aliases: dict[str, str] | None = None,
    shadows: _ShadowScopes | None = None,
    py_ast: ast.AST | None = None,
) -> tuple[list[tuple[str | None, str, int]], dict[str, str], dict[str, dict[str, str]], dict[str, int], dict[str, str], int | None, _TsExtraInfo]:
    """Lời gọi chưa nối, bảng kiểu toàn tệp, bảng kiểu theo callable, span, bí danh import, dòng lỗi cú pháp và dữ liệu phụ."""
    try:
        extractor = _get_extractor(path)
    except (ImportError, OSError):
        logger.warning("Không nạp được bộ trích xuất cho %s để lấy lời gọi liên tệp", path, exc_info=True)
        return [], {}, {}, {}, {}, None, {}
    if extractor is None:
        return [], {}, {}, {}, {}, None, {}
    suffix = path.suffix.lower()
    source = source_bytes if source_bytes is not None else path.read_bytes()
    python = suffix in _PY_SUFFIXES
    is_go = suffix == ".go"
    # Tệp Python không có ký hiệu và không chứa lời gọi `(` không cần parse lại lần thứ hai.
    if python and not raw and b"(" not in source:
        per_file: dict = {}
    else:
        try:
            per_file = _safe_extract_with_xaml_root(extractor, path, root)
        except Exception:  # lỗi ở lần đọc thứ hai không được làm mất kết quả của lần đầu
            logger.warning("Không đọc lại được %s để lấy lời gọi liên tệp", path, exc_info=True)
            return [], {}, {}, {}, {}, None, {}
    # Id trong kết quả riêng tệp mang tiền tố đường dẫn tuyệt đối; id của extract() là đuôi của nó.
    by_suffix = sorted(raw, key=len, reverse=True)
    done = {(e["source"], _line(e.get("source_location")), _plain_name(raw, e["target"]))  # extract() đã nối
            for e in raw_edges if e["relation"] == "calls" and e["target"] in raw}
    out: list[tuple[str | None, str, int]] = []
    (
        scoped_types, span_ends, recovered_calls, import_aliases,
        parse_error_line, extra_info, extra_file_bindings,
    ) = _collect_lang_ast_info(path, suffix, source, raw, parent_class or {}, rel_path, py_ast, py_sym_aliases)
    aliases = py_aliases if py_aliases is not None else (_py_module_aliases(source, tree=py_ast) if python else {})
    raw_calls = per_file.get("raw_calls") or []
    if shadows is None and python and raw_calls:
        shadows = _py_shadow_scopes(source, tree=py_ast, aliases=aliases)
    per_file_fid = next((n["id"] for n in per_file.get("nodes", []) if n.get("label") == path.name), None)
    path_suffix = path.suffix.lstrip(".")
    seen_out: set[tuple[str | None, str, int]] = set()
    for rc in raw_calls:
        parsed = _parse_raw_call(
            rc, per_file_fid=per_file_fid, file_gid=file_gid, path_suffix=path_suffix,
            by_suffix=by_suffix, source=source, aliases=aliases, shadows=shadows, is_go=is_go,
        )
        if parsed is None:
            continue
        caller, name, callee, line = parsed
        if (caller, line, callee) in done:
            continue
        entry = (caller, name, line)
        if entry not in seen_out:
            seen_out.add(entry)
            out.append(entry)
    for caller, name, line in recovered_calls:
        if (caller, line, name) in done:
            continue
        entry = (caller, name, line)
        if entry not in seen_out:
            seen_out.add(entry)
            out.append(entry)
    tbl = per_file.get("ts_type_table", {}).get("table") or {}
    types = {str(k): str(v) for k, v in tbl.items() if isinstance(k, str) and isinstance(v, str)}
    types.update(extra_file_bindings)
    scoped_names = {name for names in scoped_types.values() for name in names}
    types = {name: type_name for name, type_name in types.items() if name not in scoped_names}
    return out, types, scoped_types, span_ends, import_aliases, parse_error_line, extra_info


def _match_raw_gid(raw: dict, by_line: dict[int, list[str]], start_line: int, name: str | None, *,
                   want_class: bool | None = None, alt_start: int | None = None) -> str | None:
    """Khớp một khai báo AST với đúng `gid` trong `raw` (ưu tiên trùng dòng và tên)."""
    for candidate_line in (start_line, alt_start):
        if candidate_line is None:
            continue
        gids = by_line.get(candidate_line, [])
        if want_class is not None:
            gids = [g for g in gids if bool(raw[g].get("_callable_class")) == want_class]
        if name:
            named = [g for g in gids if _plain_name(raw, g) == name]
            if len(named) == 1:
                return named[0]
        if len(gids) == 1 and not name:
            return gids[0]
    if not name:
        return None
    # Decorator đứng trên khai báo làm dòng ghi nhận của vendor lệch 1..8 dòng.
    near = [
        g for g, node in raw.items()
        if (want_class is None or bool(node.get("_callable_class")) == want_class)
        and _plain_name(raw, g) == name
        and (_line(node.get("source_location")) or 0) > 0
        and abs(start_line - (_line(node.get("source_location")) or 0)) <= 8
    ]
    if len(near) == 1:
        return near[0]
    return None


def _ts_module_for(rel_path: str, spec: str) -> str | None:
    raw = spec.strip().strip("'\"")
    if not raw or not raw.startswith("."):
        return None
    base = posixpath.dirname(rel_path) if rel_path else ""
    joined = posixpath.normpath(posixpath.join(base, raw)) if base else posixpath.normpath(raw)
    if joined.startswith(".."):
        return None
    for ext in (".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"):
        if joined.endswith(ext):
            joined = joined[:-len(ext)]
            break
    return joined.replace("/", ".")


def _collect_ts_import_stmt(node, text, rel_path: str, out: dict[str, str], aliases: dict[str, str]) -> None:
    src_node = node.child_by_field_name("source")
    mod = _ts_module_for(rel_path, text(src_node)) if src_node is not None else None
    for child in node.named_children:
        if child.type != "import_clause":
            continue
        for item in child.named_children:
            if item.type == "identifier":
                n = text(item)
                out[n] = n
            elif item.type == "named_imports":
                for spec in item.named_children:
                    if spec.type != "import_specifier":
                        continue
                    orig = spec.child_by_field_name("name")
                    alias = spec.child_by_field_name("alias")
                    if orig is not None:
                        orig_name = text(orig)
                        local_name = text(alias) if alias is not None else orig_name
                        out[local_name] = orig_name
                        if alias is not None and local_name != orig_name:
                            aliases[local_name] = f"{mod}.{orig_name}" if mod else orig_name


def _collect_ts_require_object_pattern(
    lhs, text, mod: str | None, out: dict[str, str], aliases: dict[str, str]
) -> None:
    for item in lhs.named_children:
        if item.type == "shorthand_property_identifier_pattern":
            n = text(item)
            out[n] = n
        elif item.type == "pair_pattern":
            key = item.child_by_field_name("key")
            val = item.child_by_field_name("value")
            if key is not None and val is not None and val.type == "identifier":
                orig_name, local_name = text(key), text(val)
                out[local_name] = orig_name
                if local_name != orig_name:
                    aliases[local_name] = f"{mod}.{orig_name}" if mod else orig_name


def _collect_ts_require_declarator(
    node, text, rel_path: str, out: dict[str, str], aliases: dict[str, str],
    default_requires: dict[str, str] | None = None,
) -> None:
    lhs = node.child_by_field_name("name")
    rhs = node.child_by_field_name("value")
    if lhs is None or rhs is None:
        return
    prop_name: str | None = None
    req_call = rhs
    if rhs.type == "member_expression":
        req_call = rhs.child_by_field_name("object")
        prop = rhs.child_by_field_name("property")
        prop_name = text(prop) if prop is not None else None
    if req_call is None or req_call.type != "call_expression":
        return
    fn = req_call.child_by_field_name("function")
    if fn is None or fn.type != "identifier" or text(fn) != "require":
        return
    args = req_call.child_by_field_name("arguments")
    arg0 = next((c for c in args.named_children), None) if args is not None else None
    mod = _ts_module_for(rel_path, text(arg0)) if arg0 is not None else None
    if lhs.type == "identifier":
        local = text(lhs)
        orig_name = prop_name or local
        out[local] = orig_name
        if prop_name and local != prop_name:
            aliases[local] = f"{mod}.{orig_name}" if mod else orig_name
        elif not prop_name and mod and default_requires is not None:
            default_requires[local] = mod
    elif lhs.type == "object_pattern":
        _collect_ts_require_object_pattern(lhs, text, mod, out, aliases)


def _ts_imported_bindings(
    root_node, text, rel_path: str = "",
) -> tuple[dict[str, str], dict[str, str], dict[str, str]]:
    """Tên cục bộ được import (ESM/CJS) → (tên gốc, bí danh `local -> module.orig`, default `require()` cục bộ)."""
    out: dict[str, str] = {}
    aliases: dict[str, str] = {}
    default_requires: dict[str, str] = {}
    stack = [root_node]
    while stack:
        node = stack.pop()
        if node.type == "import_statement":
            _collect_ts_import_stmt(node, text, rel_path, out, aliases)
            continue
        if node.type == "variable_declarator":
            _collect_ts_require_declarator(node, text, rel_path, out, aliases, default_requires)
        stack.extend(node.children)
    return out, aliases, default_requires


_TS_CALLABLE_TYPES = frozenset(
    {
        "function_declaration",
        "generator_function_declaration",
        "method_definition",
        "function_expression",
        "generator_function",
        "arrow_function",
    }
)
_TS_FN_EXPR_TYPES = frozenset({"arrow_function", "function_expression", "generator_function"})


class _TsAstCollector:
    """Thu thập bảng kiểu theo scope, `line_end`, lời gọi builtin/super/this/new, CommonJS `<module_exports>` và bí danh import từ 1 lượt AST TS/JS."""

    def __init__(self, source: bytes, raw: dict, parent_class: dict[str, str], root_node, rel_path: str) -> None:
        self.source = source
        self.raw = raw
        self.by_line: dict[int, list[str]] = {}
        for gid, node in raw.items():
            line = _line(node.get("source_location"))
            if line:
                self.by_line.setdefault(line, []).append(gid)
        self.own_class_methods: dict[str, set[str]] = {}
        for child_gid, cls_gid in parent_class.items():
            if child_gid in raw and cls_gid in raw:
                self.own_class_methods.setdefault(cls_gid, set()).add(_plain_name(raw, child_gid))
        self.class_bases: dict[str, str] = {}
        self.out: dict[str, dict[str, str]] = {}
        self.span_ends: dict[str, int] = {}
        self.recovered: list[tuple[str | None, str, int]] = []
        self.imported, self.import_aliases, self.default_requires = _ts_imported_bindings(
            root_node, self._text, rel_path,
        )
        local_names = {_plain_name(raw, gid) for gid in raw if gid not in parent_class}
        self.recoverable = {name for name in (*self.imported, *local_names) if name in _LANGUAGE_BUILTIN_GLOBALS}
        self.direct_called_idents: set[str] = set()
        self.module_export_span: tuple[int, int] | None = None
        self.extra_symbols: list[tuple[str, str, str, str, int, int, str]] = []
        self._extra_counter = 0

    def _unwrap_react_wrapper(self, rhs, depth: int = 0):
        if rhs is None or depth > 2:
            return None
        if rhs.type in _TS_FN_EXPR_TYPES:
            return rhs
        if rhs.type != "call_expression":
            return None
        fn = rhs.child_by_field_name("function")
        fn_name = ""
        if fn is not None:
            if fn.type == "identifier":
                fn_name = self._text(fn)
            elif fn.type == "member_expression":
                prop = fn.child_by_field_name("property")
                if prop is not None:
                    fn_name = self._text(prop)
        if fn_name not in ("memo", "forwardRef"):
            return None
        args = rhs.child_by_field_name("arguments")
        if args is None:
            return None
        for arg in args.named_children:
            unwrapped = self._unwrap_react_wrapper(arg, depth + 1)
            if unwrapped is not None:
                return unwrapped
        return None

    def _synth_ts_symbol(self, label: str, qname: str, kind: str, start_line: int, end_line: int, sig: str) -> str:
        self._extra_counter += 1
        sym_key = f"__ts_extra_{self._extra_counter}__"
        self.extra_symbols.append((sym_key, label, qname, kind, start_line, end_line, sig[:2000]))
        return sym_key

    def _text(self, node) -> str:
        return self.source[node.start_byte:node.end_byte].decode("utf-8", "replace")

    def _bare_type(self, annotation) -> str | None:
        names = [child for child in annotation.children if child.type == "type_identifier"]
        others = [child for child in annotation.children if child.is_named and child.type != "type_identifier"]
        return self._text(names[0]) if len(names) == 1 and not others else None

    def _extract_extends_base(self, class_node) -> str | None:
        for child in class_node.children:
            if child.type != "class_heritage":
                continue
            for item in child.named_children:
                target = item
                if item.type == "extends_clause":
                    target = item.child_by_field_name("value") or next(
                        (c for c in item.named_children if c.type in ("identifier", "type_identifier", "member_expression")),
                        None,
                    )
                if target is None:
                    continue
                if target.type in ("identifier", "type_identifier"):
                    return self._text(target)
                if target.type == "member_expression":
                    prop = target.child_by_field_name("property")
                    if prop is not None:
                        return self._text(prop)
        return None

    def _bindings_for(self, node) -> dict[str, str]:
        types: dict[str, str] = {}
        params = node.child_by_field_name("parameters")
        for param in params.named_children if params is not None else ():
            pattern, annotation = param.child_by_field_name("pattern"), param.child_by_field_name("type")
            if pattern is not None and pattern.type == "identifier" and annotation is not None:
                type_name = self._bare_type(annotation)
                if type_name:
                    types[self._text(pattern)] = type_name
        stack = list(node.children)
        while stack:
            child = stack.pop()
            if child is not node and child.type in _TS_CALLABLE_TYPES:
                continue
            if child.type == "variable_declarator":
                name, value = child.child_by_field_name("name"), child.child_by_field_name("value")
                ctor = (
                    value.child_by_field_name("constructor")
                    if value is not None and value.type == "new_expression"
                    else None
                )
                if (
                    name is not None
                    and name.type == "identifier"
                    and ctor is not None
                    and ctor.type in ("identifier", "type_identifier")
                ):
                    types[self._text(name)] = self._text(ctor)
            stack.extend(child.children)
        return types

    def _record_span(self, gid: str | None, end_line: int) -> None:
        if gid is not None:
            self.span_ends[gid] = max(self.span_ends.get(gid, 0), end_line)

    def _constructor_fields(self, body) -> dict[str, str]:
        fields: dict[str, str] = {}
        for member in body.named_children:
            member_name = member.child_by_field_name("name")
            if member.type != "method_definition" or member_name is None or self._text(member_name) != "constructor":
                continue
            params = member.child_by_field_name("parameters")
            for param in params.named_children if params is not None else ():
                pattern, annotation = param.child_by_field_name("pattern"), param.child_by_field_name("type")
                is_field = any(c.type in ("accessibility_modifier", "readonly") for c in param.children)
                type_name = self._bare_type(annotation) if annotation is not None else None
                if is_field and pattern is not None and pattern.type == "identifier" and type_name:
                    fields[self._text(pattern)] = type_name
        return fields

    def _visit_class(self, node, enclosing_gid: str | None, decl_line: int | None) -> str | None:
        name_node, body = node.child_by_field_name("name"), node.child_by_field_name("body")
        cls_name = self._text(name_node) if name_node is not None else None
        gid = _match_raw_gid(
            self.raw, self.by_line, node.start_point[0] + 1, cls_name, want_class=True, alt_start=decl_line
        )
        next_enclosing = enclosing_gid
        if gid is not None:
            self._record_span(gid, node.end_point[0] + 1)
            next_enclosing = gid
            base_name = self._extract_extends_base(node)
            if base_name:
                self.class_bases[gid] = base_name
        gids = [
            g for g, raw_node in self.raw.items()
            if raw_node.get("_callable_class") and cls_name is not None and _plain_name(self.raw, g) == cls_name
        ]
        if len(gids) == 1 and body is not None:
            fields = self._constructor_fields(body)
            if fields:
                self.out[gids[0]] = fields
        return next_enclosing

    def _visit_function(self, node, enclosing_gid: str | None, decl_line: int | None) -> str | None:
        name_node = node.child_by_field_name("name")
        fn_name = self._text(name_node) if name_node is not None else None
        gid = _match_raw_gid(
            self.raw, self.by_line, node.start_point[0] + 1, fn_name, want_class=False, alt_start=decl_line
        )
        next_enclosing = enclosing_gid
        if gid is not None:
            self._record_span(gid, node.end_point[0] + 1)
            next_enclosing = gid
        target_gid = gid
        if target_gid is None:
            gids = self.by_line.get(node.start_point[0] + 1, [])
            if len(gids) == 1:
                target_gid = gids[0]
        types = self._bindings_for(node)
        if target_gid is not None and types:
            self.out[target_gid] = types
        return next_enclosing

    def _extract_fn_binding(self, node):
        ntype = node.type
        if ntype == "variable_declarator":
            lhs, rhs = node.child_by_field_name("name"), node.child_by_field_name("value")
            if lhs is not None and lhs.type == "identifier" and rhs is not None and rhs.type in _TS_FN_EXPR_TYPES:
                return self._text(lhs), rhs
        elif ntype in ("public_field_definition", "field_definition"):
            lhs, rhs = node.child_by_field_name("name"), node.child_by_field_name("value")
            if lhs is not None and rhs is not None and rhs.type in _TS_FN_EXPR_TYPES:
                return self._text(lhs), rhs
        elif ntype == "assignment_expression":
            lhs, rhs = node.child_by_field_name("left"), node.child_by_field_name("right")
            if lhs is not None and lhs.type == "member_expression" and rhs is not None and rhs.type in _TS_FN_EXPR_TYPES:
                prop = lhs.child_by_field_name("property")
                if prop is not None:
                    return self._text(prop), rhs
        return None

    def _is_module_exports_lhs(self, lhs) -> bool:
        if lhs is None:
            return False
        if lhs.type == "identifier" and self._text(lhs) == "exports":
            return True
        if lhs.type == "member_expression":
            obj = lhs.child_by_field_name("object")
            prop = lhs.child_by_field_name("property")
            return (
                obj is not None
                and obj.type == "identifier"
                and self._text(obj) == "module"
                and prop is not None
                and self._text(prop) == "exports"
            )
        return False

    def _visit_fn_binding(self, node, enclosing_gid: str | None, decl_line: int | None) -> str | None:
        if node.type == "assignment_expression" and enclosing_gid is None:
            lhs, rhs = node.child_by_field_name("left"), node.child_by_field_name("right")
            if self._is_module_exports_lhs(lhs) and rhs is not None and rhs.type in _TS_FN_EXPR_TYPES:
                self.module_export_span = (node.start_point[0] + 1, node.end_point[0] + 1)
                return "__module_exports__"
        # Bắt React `memo(...)` / `forwardRef(...)` và object-literal arrow methods (`const api = { get: () => ... }`).
        if node.type == "variable_declarator" and enclosing_gid is None:
            lhs, rhs = node.child_by_field_name("name"), node.child_by_field_name("value")
            if lhs is not None and lhs.type == "identifier" and rhs is not None:
                lhs_name = self._text(lhs)
                if rhs.type == "call_expression":
                    unwrapped = self._unwrap_react_wrapper(rhs)
                    if unwrapped is not None:
                        start_l = decl_line or (node.start_point[0] + 1)
                        end_l = node.end_point[0] + 1
                        gid = _match_raw_gid(self.raw, self.by_line, node.start_point[0] + 1, lhs_name, want_class=False, alt_start=decl_line)
                        if gid is not None:
                            self._record_span(gid, end_l)
                            return gid
                        sig_end = unwrapped.child_by_field_name("body")
                        sig_text = " ".join(
                            self.source[node.start_byte:(sig_end.start_byte if sig_end is not None else node.end_byte)]
                            .decode("utf-8", "replace")
                            .split()
                        ).rstrip("{:;").strip()
                        return self._synth_ts_symbol(lhs_name, lhs_name, "function", start_l, end_l, sig_text)
                elif rhs.type == "object":
                    self._visit_object_methods(rhs, lhs_name)
                    return enclosing_gid
        binding = self._extract_fn_binding(node)
        if binding is None:
            return enclosing_gid
        fn_name, rhs = binding
        gid = _match_raw_gid(
            self.raw, self.by_line, node.start_point[0] + 1, fn_name, want_class=False, alt_start=decl_line
        )
        if gid is None:
            return enclosing_gid
        self._record_span(gid, node.end_point[0] + 1)
        types = self._bindings_for(rhs)
        if types:
            self.out[gid] = types
        return gid

    def _visit_object_methods(self, obj_node, owner_name: str) -> None:
        for child in obj_node.named_children:
            if child.type == "pair":
                key_node = child.child_by_field_name("key")
                val_node = child.child_by_field_name("value")
                if (
                    key_node is not None
                    and key_node.type in ("property_identifier", "identifier")
                    and val_node is not None
                    and val_node.type in _TS_FN_EXPR_TYPES
                ):
                    prop_name = self._text(key_node)
                    lstart = child.start_point[0] + 1
                    lend = child.end_point[0] + 1
                    gid = _match_raw_gid(self.raw, self.by_line, lstart, prop_name, want_class=False)
                    if gid is not None:
                        self._record_span(gid, lend)
                        continue
                    body = val_node.child_by_field_name("body")
                    sig_text = " ".join(
                        self.source[child.start_byte:(body.start_byte if body is not None else child.end_byte)]
                        .decode("utf-8", "replace")
                        .split()
                    ).rstrip("{:;").strip()
                    qname = f"{owner_name}.{prop_name}" if owner_name else prop_name
                    sym_key = self._synth_ts_symbol(prop_name, qname, "method", lstart, lend, sig_text)
                    for sub in val_node.children:
                        self.visit(sub, sym_key, None, None)
            elif child.type == "method_definition":
                key_node = child.child_by_field_name("name")
                if key_node is not None:
                    prop_name = self._text(key_node)
                    lstart = child.start_point[0] + 1
                    lend = child.end_point[0] + 1
                    gid = _match_raw_gid(self.raw, self.by_line, lstart, prop_name, want_class=False)
                    if gid is not None:
                        self._record_span(gid, lend)
                        continue
                    body = child.child_by_field_name("body")
                    sig_text = " ".join(
                        self.source[child.start_byte:(body.start_byte if body is not None else child.end_byte)]
                        .decode("utf-8", "replace")
                        .split()
                    ).rstrip("{:;").strip()
                    qname = f"{owner_name}.{prop_name}" if owner_name else prop_name
                    sym_key = self._synth_ts_symbol(prop_name, qname, "method", lstart, lend, sig_text)
                    for sub in child.children:
                        self.visit(sub, sym_key, None, None)

    def _visit_fn_expr(self, node, enclosing_gid: str | None) -> str | None:
        if enclosing_gid == "__module_exports__":
            return "__module_exports__"
        gids = self.by_line.get(node.start_point[0] + 1, [])
        types = self._bindings_for(node)
        if len(gids) == 1 and types and gids[0] not in self.out:
            self.out[gids[0]] = types
        if len(gids) == 1 and not self.raw[gids[0]].get("_callable_class"):
            self._record_span(gids[0], node.end_point[0] + 1)
            return gids[0]
        return enclosing_gid

    def _visit_call_expr(self, node, enclosing_gid: str | None, enclosing_class_gid: str | None) -> None:
        if node.type == "call_expression":
            fn = node.child_by_field_name("function")
            if fn is not None and fn.type == "identifier":
                callee = self._text(fn)
                self.direct_called_idents.add(callee)
                if enclosing_gid == "__module_exports__" or (enclosing_gid and enclosing_gid.startswith("__ts_extra_")):
                    self.recovered.append((enclosing_gid, callee, fn.start_point[0] + 1))
                elif callee in self.recoverable:
                    self.recovered.append((enclosing_gid, self.imported.get(callee, callee), fn.start_point[0] + 1))
            elif fn is not None and fn.type == "member_expression":
                obj = fn.child_by_field_name("object")
                prop = fn.child_by_field_name("property")
                prop_name = self._text(prop) if prop is not None else ""
                if obj is not None and prop_name:
                    call_line = fn.start_point[0] + 1
                    if enclosing_class_gid in self.class_bases and (
                        obj.type == "super"
                        or (
                            obj.type == "this"
                            and prop_name not in self.own_class_methods.get(enclosing_class_gid, ())
                        )
                    ):
                        base_name = self.class_bases[enclosing_class_gid]
                        self.recovered.append((enclosing_gid, f"{base_name}.{prop_name}", call_line))
                    elif obj.type == "new_expression":
                        ctor = obj.child_by_field_name("constructor")
                        if ctor is not None and ctor.type in ("identifier", "type_identifier"):
                            self.recovered.append((enclosing_gid, f"{self._text(ctor)}.{prop_name}", call_line))
                    elif (
                        enclosing_gid == "__module_exports__"
                        or (enclosing_gid and enclosing_gid.startswith("__ts_extra_"))
                    ) and obj.type == "identifier":
                        self.recovered.append((enclosing_gid, f"{self._text(obj)}.{prop_name}", call_line))
        elif node.type == "new_expression":
            ctor = node.child_by_field_name("constructor")
            if ctor is not None and ctor.type in ("identifier", "type_identifier"):
                callee = self._text(ctor)
                if enclosing_gid == "__module_exports__" or (enclosing_gid and enclosing_gid.startswith("__ts_extra_")):
                    self.recovered.append((enclosing_gid, callee, ctor.start_point[0] + 1))
                elif callee in self.recoverable:
                    self.recovered.append((enclosing_gid, self.imported.get(callee, callee), ctor.start_point[0] + 1))

    def visit(
        self,
        node,
        enclosing_gid: str | None,
        decl_line: int | None = None,
        enclosing_class_gid: str | None = None,
    ) -> None:
        ntype = node.type
        next_enclosing = enclosing_gid
        next_class = enclosing_class_gid
        if ntype in ("class_declaration", "abstract_class_declaration"):
            next_enclosing = self._visit_class(node, enclosing_gid, decl_line)
            if next_enclosing != enclosing_gid:
                next_class = next_enclosing
        elif ntype in ("interface_declaration", "enum_declaration", "type_alias_declaration"):
            name_node = node.child_by_field_name("name")
            tname = self._text(name_node) if name_node is not None else None
            gid = _match_raw_gid(
                self.raw, self.by_line, node.start_point[0] + 1, tname, want_class=None, alt_start=decl_line
            )
            if gid is not None:
                self._record_span(gid, node.end_point[0] + 1)
        elif ntype in ("function_declaration", "generator_function_declaration", "method_definition"):
            next_enclosing = self._visit_function(node, enclosing_gid, decl_line)
        elif ntype in ("variable_declarator", "public_field_definition", "field_definition", "assignment_expression"):
            next_enclosing = self._visit_fn_binding(node, enclosing_gid, decl_line)
            if ntype == "variable_declarator" and enclosing_gid is None:
                rhs = node.child_by_field_name("value")
                if rhs is not None and rhs.type == "object":
                    return  # Đã duyệt thân các method trong `_visit_object_methods`
        elif ntype in _TS_FN_EXPR_TYPES:
            next_enclosing = self._visit_fn_expr(node, enclosing_gid)
        elif ntype in ("call_expression", "new_expression"):
            self._visit_call_expr(node, enclosing_gid, enclosing_class_gid)

        child_decl_line = (
            node.start_point[0] + 1
            if ntype in ("export_statement", "lexical_declaration", "variable_declaration")
            else None
        )
        for child in node.children:
            self.visit(child, next_enclosing, child_decl_line, next_class)

    def finalize_aliases(self) -> dict[str, str]:
        out = dict(self.import_aliases)
        for local, mod in self.default_requires.items():
            if local not in out and local in self.direct_called_idents:
                out[local] = f"{mod}.<module_exports>"
        return out


def _ts_ast_info_ex(
    path: Path, raw: dict, parent_class: dict[str, str], *,
    source: bytes | None = None, rel_path: str = "",
) -> tuple[
    dict[str, dict[str, str]],
    dict[str, int],
    list[tuple[str | None, str, int]],
    dict[str, str],
    int | None,
    tuple[int, int] | None,
    list[tuple[str, str, str, str, int, int, str]],
]:
    """Đọc 1 lượt AST TS/JS: kiểu biến, `line_end`, lời gọi, bí danh import, lỗi cú pháp, `<module_exports>` và ký hiệu bổ sung."""
    try:
        if source is None:
            source = path.read_bytes()
        suffix = path.suffix.lower()
        is_tsx = suffix in (".tsx", ".jsx")
        tree = _ts_parser(is_tsx).parse(source)
    except Exception:
        logger.warning("Không đọc được cây cú pháp TS/JS của %s", path, exc_info=True)
        return {}, {}, [], {}, None, None, []
    syntax_error_line = (
        _first_syntax_error_line(tree.root_node, source=source, is_ts=True, is_tsx=is_tsx)
        if tree.root_node.has_error
        else None
    )
    collector = _TsAstCollector(source, raw, parent_class, tree.root_node, rel_path)
    collector.visit(tree.root_node, None)
    return (
        collector.out,
        collector.span_ends,
        collector.recovered,
        collector.finalize_aliases(),
        syntax_error_line,
        collector.module_export_span,
        collector.extra_symbols,
    )


def _ts_ast_info(
    path: Path, raw: dict, parent_class: dict[str, str], *,
    source: bytes | None = None, rel_path: str = "",
) -> tuple[dict[str, dict[str, str]], dict[str, int], list[tuple[str | None, str, int]], dict[str, str], int | None, tuple[int, int] | None]:
    out, spans, rec, aliases, err, mod_exp, _extra = _ts_ast_info_ex(
        path, raw, parent_class, source=source, rel_path=rel_path
    )
    return out, spans, rec, aliases, err, mod_exp


def _ts_scoped_types(path: Path, raw: dict) -> dict[str, dict[str, str]]:
    """Đọc tham số và local `new` TS theo callable (giữ tên cũ cho tương thích)."""
    return _ts_ast_info(path, raw, {})[0]


_TS_SUFFIXES = {".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"}
_HEADER_LINES = 8  # tiêu đề lớp (decorator, generic, danh sách implements) hiếm khi dài hơn thế
# shortcut: tách tiêu đề lớp bằng regex trên văn bản; extractor gốc chỉ phát cạnh kế thừa khi lớp cha nằm cùng tập tệp.
# Giới hạn: lớp cha là biểu thức (`extends mixin(A, B)`) bỏ qua. Nâng lên khi đọc cây cú pháp của extractor.
_EXTENDS = re.compile(r"\bextends\s+([\w$.]+)")
_IMPLEMENTS = re.compile(r"\bimplements\s+([^{]+)")


def _strip_generics(text: str) -> str:
    depth, out = 0, []
    for ch in text:
        depth += ch == "<"
        if not depth:
            out.append(ch)
        depth -= ch == ">" and depth > 0
    return "".join(out)


def _ts_heritage(lines: list[str], line: int) -> list[tuple[EdgeType, str]]:
    header = " ".join(lines[line - 1:line - 1 + _HEADER_LINES])
    header = _strip_generics(header.split("{", 1)[0])
    out: list[tuple[EdgeType, str]] = []
    ext = _EXTENDS.search(header)
    if ext:
        out.append((EdgeType.INHERITS, ext.group(1).split(".")[-1]))
    impl = _IMPLEMENTS.search(header)
    if impl:
        out += [(EdgeType.IMPLEMENTS, n.strip().split(".")[-1]) for n in impl.group(1).split(",") if n.strip()]
    return out


_C_INCLUDE = re.compile(r'\s*#\s*(?:include|import)\s*("[^"]+"|<[^>]+>)')
_OWN_RECEIVERS = {"this", "self", "cls", "super"}


def _foreign_receiver(lines: list[str], line: int, callee: str) -> str | None:
    """`x.callee(` trên dòng `line` với x không phải this/self: trả x (đoạn cuối của chuỗi receiver), ngược lại None."""
    if not 1 <= line <= len(lines):
        return None
    hit = re.search(rf"([\w$]+(?:\.[\w$]+)*)\.{re.escape(callee)}\s*\(", lines[line - 1])
    if not hit:
        return None
    chain = hit.group(1).split(".")
    return None if chain[-1] in _OWN_RECEIVERS else chain[-1]


_LEGACY_LANGUAGES = frozenset(LANGUAGE_BY_EXT.values())
_TYPE_RELATIONS = frozenset({"method", "inherits", "implements", "mixes_in", "embeds", "case_of"})
_SKIP_META_KINDS = frozenset({"file", "bash_entrypoint"})  # nút đại diện cho chính tệp
# Quan hệ kế thừa của graphify → (EdgeType, loai_con).
_HERITAGE = {"inherits": (EdgeType.INHERITS, None), "implements": (EdgeType.IMPLEMENTS, None),
             "mixes_in": (EdgeType.INHERITS, "mixes_in")}
_REFERENCE_RELATIONS = {"references": EdgeType.REFERENCES, "uses": EdgeType.REFERENCES,
                        "instantiates": EdgeType.REFERENCES, "reads_from": EdgeType.REFERENCES,
                        "writes_to": EdgeType.REFERENCES, "embeds": EdgeType.COMPOSES}
_CONSTANT = re.compile(r"[A-Z][A-Z0-9_]*")


def _keep(n: dict, base: str, full: bool) -> bool:
    if n.get("label") == base:
        return False
    if not full:
        return bool(n.get("_callable"))
    return bool(n.get("source_file")) and (n.get("metadata") or {}).get("kind") not in _SKIP_META_KINDS


def _looks_callable(n: dict) -> bool:
    return n.get("label", "").endswith("()") or "function" in str((n.get("metadata") or {}).get("kind", ""))


def _data_kind(n: dict, name: str, language: str, is_type: bool) -> NodeKind:
    """Loại nút không gọi được của ngôn ngữ mức chung (W2): node graphify không có trường kind chung."""
    if is_type:
        return NodeKind.CLASS
    if language == "sql":
        return NodeKind.TABLE
    if language == "terraform":
        return NodeKind.RESOURCE
    if language in CONFIG_LANGUAGES:
        return NodeKind.CONFIG_KEY
    if n.get("label", "").startswith(".") or _CONSTANT.fullmatch(name.split(".")[-1]):
        return NodeKind.VARIABLE
    return NodeKind.TYPE


def _plain_name(raw: dict, gid: str) -> str:
    return re.sub(r"\(\)$", "", raw[gid]["label"]).lstrip(".")


_PY_SUFFIXES = {".py", ".pyi"}


def _call_receiver(source: bytes, rc: dict) -> str | None:
    """Chuỗi receiver của lời gọi Python (`self.repo` trong `self.repo.save()`), từ vị trí byte của extractor."""
    site = rc.get("_python_call_site")
    callee = rc.get("callee") or ""
    if not callee or not isinstance(site, list) or len(site) != 2:
        return None
    chunk = source[site[0]:site[1]].decode("utf-8", "replace")
    idx = chunk.rfind(f".{callee}")
    if idx <= 0:
        return None
    recv = chunk[:idx]
    # `X().m()`, `f().m()`: receiver không phải chuỗi tên → không đoán.
    return recv if re.fullmatch(r"[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*", recv) else None


def _py_module_aliases(source: bytes, *, tree: ast.AST | None = None) -> dict[str, str]:
    """Tên cục bộ của mô-đun Python → đường dẫn mô-đun (`import a.b as m` → m: a.b, `import pkg` → pkg: pkg).

    Chỉ nhận tên viết thường (quy ước mô-đun); `from pkg import Class` không bị đổi thành `pkg.Class`.
    """
    out: dict[str, str] = {}
    if tree is not None:
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for item in node.names:
                    local = item.asname or (item.name if "." not in item.name else "")
                    if local and local[:1].islower():
                        out[local] = item.name
            elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                for item in node.names:
                    alias = item.asname or item.name
                    if item.name and item.name != "*" and alias[:1].islower():
                        out[alias] = f"{node.module}.{item.name}"
        return out
    for raw_line in source.decode("utf-8", "replace").splitlines():
        line = raw_line.split("#", 1)[0].strip()
        match = re.match(r"import\s+([\w.]+)(?:\s+as\s+(\w+))?$", line)
        if match:
            module, alias = match.group(1), match.group(2)
            local = alias or (module if "." not in module else "")
            if local and local[:1].islower():
                out[local] = module
            continue
        match = re.match(r"from\s+([\w.]+)\s+import\s+(.+)$", line)
        if match and not match.group(1).startswith("."):
            module, names = match.group(1), match.group(2)
            for part in names.split(","):
                bits = [piece.strip() for piece in part.split(" as ")]
                name, alias = bits[0], bits[-1]
                if name and name != "*" and alias[:1].islower():
                    out[alias] = f"{module}.{name}"
    return out


def _py_symbol_aliases(tree: ast.AST, rel_path: str) -> dict[str, str]:
    """`from util import run as run_u` → `run_u: util.run` (kể cả relative import và lớp viết hoa)."""
    out: dict[str, str] = {}
    base_dir = posixpath.dirname(rel_path) if rel_path else ""
    base_parts = [p for p in base_dir.split("/") if p]
    for node in ast.walk(tree):
        if not isinstance(node, ast.ImportFrom):
            continue
        if node.level == 0:
            mod = node.module or ""
        else:
            up = node.level - 1
            if up > len(base_parts):
                mod = node.module or ""
            else:
                kept = base_parts[:len(base_parts) - up] if up else list(base_parts)
                if node.module:
                    kept.extend(node.module.split("."))
                mod = ".".join(kept)
        for item in node.names:
            if item.name != "*" and item.asname and item.asname != item.name:
                out[item.asname] = f"{mod}.{item.name}" if mod else item.name
    return out


class _Scope:
    """Một scope Python (module/hàm/lớp) và các tên bị ràng buộc trực tiếp trong đó."""

    __slots__ = ("start", "end", "kind", "names", "value_names", "local_imports", "parent", "depth")

    def __init__(self, start: int, end: int, kind: str, parent: _Scope | None) -> None:
        self.start, self.end, self.kind, self.parent = start, end, kind, parent
        self.names: dict[str, int] = {}
        self.value_names: dict[str, int] = {}
        self.local_imports: dict[str, tuple[str, int]] = {}
        self.depth: int = 0 if parent is None else parent.depth + 1

    def bind(self, name: str, line: int, *, is_value: bool = True) -> None:
        self.names[name] = min(self.names.get(name, line), line)
        if is_value:
            self.value_names[name] = min(self.value_names.get(name, line), line)

    def bind_local_import(self, local: str, target: str, line: int) -> None:
        self.local_imports[local] = (target, line)


class _ShadowScopes:
    """Tên bị ràng buộc theo từng scope, để chỉ bỏ lời gọi *thật sự* bị che (F4/M1).

    Bản trước gom mọi ràng buộc trong tệp nên một biến cục bộ trùng tên ở hàm A làm mất cạnh
    đúng ở hàm B. Ở đây: hàm/lớp chỉ che trong chính nó; tên ở module che lời gọi trong hàm
    (thân hàm chạy sau khi module nạp xong) và che lời gọi ở module nếu gán trước dòng gọi;
    thân lớp không rò vào method.
    """

    def __init__(self, scopes: list[_Scope], aliases: dict[str, str]) -> None:
        self._scopes = scopes
        self._aliases = aliases

    def shadowed(self, name: str, line: int) -> bool:
        """Tên này có phải bí danh mô-đun bị che tại dòng đó không (tên khác luôn trả False)."""
        if name not in self._aliases:
            return False  # biến/tham số thường vẫn để resolver phân giải theo kiểu
        scope = self._innermost(line)
        in_function = scope is not None and scope.kind == "function"
        while scope is not None:
            bound = scope.names.get(name)
            if bound is not None:
                if scope.kind == "module":
                    if in_function or line >= bound:
                        return True
                elif scope.kind == "class":
                    if not in_function and line >= bound:  # thân lớp không rò vào method
                        return True
                else:
                    # Cục bộ/đối số của hàm chỉ che từ lúc gán (trước lời gọi) trở đi.
                    if line >= bound:
                        return True
            if scope.kind == "function":
                in_function = True
            scope = scope.parent
        return False

    def shadowed_bare(self, name: str, line: int) -> bool:
        """Lời gọi trần `name()` có bị biến cục bộ / `with` / `except` / `match` che trong hàm hiện tại không."""
        scope = self._innermost(line)
        while scope is not None and scope.kind != "module":
            if scope.kind == "function":
                bound = scope.value_names.get(name)
                if bound is not None and line >= bound:
                    imp = scope.local_imports.get(name)
                    if imp is None or imp[1] < bound:
                        return True
                if name in scope.names and name not in scope.value_names:
                    return False  # nested `def`/`class` cùng tên trong scope gần hơn
            scope = scope.parent
        return False

    def local_import_target(self, name: str, line: int) -> str | None:
        """Nếu hàm hiện tại có `from mod import name` trước dòng gọi, trả `mod.name`."""
        scope = self._innermost(line)
        while scope is not None and scope.kind != "module":
            if scope.kind == "function":
                imp = scope.local_imports.get(name)
                if imp is not None and line >= imp[1]:
                    bound = scope.value_names.get(name)
                    if bound is None or imp[1] >= bound:
                        return imp[0]
            scope = scope.parent
        return None

    def _innermost(self, line: int) -> _Scope | None:
        best = None
        for scope in self._scopes:
            if scope.start <= line <= scope.end and (best is None or scope.depth > best.depth):
                best = scope
        return best


def _py_scan_imports_and_calls(tree: ast.AST, rel_path: str) -> tuple[dict[str, str], dict[str, str], bool, bool]:
    """Quét 1 lượt AST Python duy nhất để lấy module aliases, symbol aliases, cờ local import và cờ có lời gọi."""
    mod_aliases: dict[str, str] = {}
    sym_aliases: dict[str, str] = {}
    has_local_imports = False
    has_calls = False
    base_dir = posixpath.dirname(rel_path) if rel_path else ""
    base_parts = [p for p in base_dir.split("/") if p]
    stack: list[tuple[ast.AST, bool]] = [(tree, False)]
    while stack:
        node, in_fn = stack.pop()
        if isinstance(node, (ast.Name, ast.Constant, ast.expr_context)):
            continue
        if isinstance(node, ast.Import):
            for item in node.names:
                local = item.asname or (item.name if "." not in item.name else "")
                if local and local[:1].islower():
                    mod_aliases[local] = item.name
            continue
        if isinstance(node, ast.ImportFrom):
            if node.level == 0 and node.module:
                if in_fn:
                    has_local_imports = True
                for item in node.names:
                    alias = item.asname or item.name
                    if item.name and item.name != "*" and alias[:1].islower():
                        mod_aliases[alias] = f"{node.module}.{item.name}"
                mod = node.module
            else:
                up = node.level - 1
                if up > len(base_parts):
                    mod = node.module or ""
                else:
                    kept = base_parts[:len(base_parts) - up] if up else list(base_parts)
                    if node.module:
                        kept.extend(node.module.split("."))
                    mod = ".".join(kept)
            for item in node.names:
                if item.name != "*" and item.asname and item.asname != item.name:
                    sym_aliases[item.asname] = f"{mod}.{item.name}" if mod else item.name
            continue
        if isinstance(node, ast.Call):
            has_calls = True
        child_in_fn = in_fn or isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
        for child in ast.iter_child_nodes(node):
            stack.append((child, child_in_fn))
    return mod_aliases, sym_aliases, has_local_imports, has_calls


def _alias_passed_params(tree: ast.AST, aliases: dict[str, str]) -> set[tuple[int, str]]:
    """(dòng def, tên tham số) được truyền chính bí danh mô-đun ở một lời gọi trong tệp.

    `def _write(gx)` rồi `_write(..., gx)` với `gx` là bí danh mô-đun: tham số đó không che
    lời gọi `gx.to_*()` bên trong `_write` (MIN-41b N1). Tham số không được truyền bí danh
    vẫn che như cũ (`test_param_shadow`).
    """
    if not aliases:
        return set()
    defs: dict[str, list[ast.FunctionDef | ast.AsyncFunctionDef]] = {}
    calls: list[ast.Call] = []
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            defs.setdefault(node.name, []).append(node)
        elif isinstance(node, ast.Call):
            calls.append(node)
    if not defs or not calls:
        return set()
    out: set[tuple[int, str]] = set()
    for node in calls:
        func = node.func
        name = func.id if isinstance(func, ast.Name) else func.attr if isinstance(func, ast.Attribute) else None
        if not name:
            continue
        for fn in defs.get(name, ()):
            params = [a.arg for a in (*fn.args.posonlyargs, *fn.args.args, *fn.args.kwonlyargs)]
            for index, arg in enumerate(node.args):
                if index < len(params) and isinstance(arg, ast.Name) and arg.id in aliases:
                    out.add((fn.lineno, params[index]))
            for keyword in node.keywords:
                if keyword.arg in params and isinstance(keyword.value, ast.Name) and keyword.value.id in aliases:
                    out.add((fn.lineno, keyword.arg))
    return out


def _bind_nonlocal(scope: _Scope, names: list[str], lineno: int) -> None:
    target_scope = scope.parent
    while target_scope is not None and target_scope.kind != "function":
        target_scope = target_scope.parent
    if target_scope is not None:
        for name in names:
            target_scope.bind(name, lineno)


def _bind_shadow_leaf(
    child: ast.AST,
    scope: _Scope,
    module: _Scope,
    alias_params: set[tuple[int, str]],
    def_line: int | None,
) -> None:
    if isinstance(child, ast.ImportFrom) and scope.kind == "function" and child.level == 0 and child.module:
        for item in child.names:
            if item.name != "*":
                scope.bind_local_import(item.asname or item.name, f"{child.module}.{item.name}", child.lineno)
    elif isinstance(child, ast.Name) and isinstance(child.ctx, (ast.Store, ast.Del)):
        scope.bind(child.id, child.lineno)
    elif isinstance(child, ast.arg):
        # Tham số nhận chính bí danh mô-đun ở lời gọi trong tệp thì không che bí danh đó.
        if (def_line, child.arg) not in alias_params:
            scope.bind(child.arg, getattr(child, "lineno", scope.start))
    elif isinstance(child, ast.ExceptHandler) and child.name:
        scope.bind(child.name, child.lineno)
    elif isinstance(child, ast.MatchAs) and child.name:
        scope.bind(child.name, getattr(child, "lineno", scope.start))
    elif isinstance(child, ast.Global):
        for name in child.names:  # `global x` rồi gán: tên nằm ở module
            module.bind(name, child.lineno)
    elif isinstance(child, ast.Nonlocal):
        _bind_nonlocal(scope, child.names, child.lineno)


def _py_shadow_scopes(
    source: bytes, *, tree: ast.AST | None = None, aliases: dict[str, str] | None = None,
) -> _ShadowScopes | None:
    """Dựng bản đồ tên bị che theo scope cho một tệp Python (None nếu không đọc được cú pháp)."""
    if tree is None:
        try:
            tree = ast.parse(source)
        except (SyntaxError, ValueError):
            return None
    if aliases is None:
        aliases = _py_module_aliases(source, tree=tree)
    alias_params = _alias_passed_params(tree, aliases)
    body = getattr(tree, "body", None) or ()
    last = (getattr(body[-1], "end_lineno", None) or getattr(body[-1], "lineno", 1)) if body else 1
    module = _Scope(1, last, "module", None)
    scopes = [module]
    nested = (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda,
              ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)

    def visit(node, scope: _Scope, def_line: int | None = None) -> None:
        for child in ast.iter_child_nodes(node):
            if isinstance(child, nested):
                kind = "class" if isinstance(child, ast.ClassDef) else "function"
                line = getattr(child, "lineno", scope.start)
                end = getattr(child, "end_lineno", None) or line
                inner = _Scope(line, end, kind, scope)
                scopes.append(inner)
                if not isinstance(child, (ast.Lambda, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
                    scope.bind(child.name, line, is_value=False)  # def/class đặt tên vào scope ngoài
                visit(child, inner, line)
                continue
            _bind_shadow_leaf(child, scope, module, alias_params, def_line)
            visit(child, scope, def_line)

    visit(tree, module)
    return _ShadowScopes(scopes, aliases)



def _py_imported_bindings(root_node, text) -> dict[str, str]:
    """`from mod import hash [as h]` → tên cục bộ → tên gốc."""
    out: dict[str, str] = {}
    stack = [root_node]
    while stack:
        node = stack.pop()
        if node.type == "import_from_statement":
            for child in node.named_children:
                if child.type == "dotted_name" and child != node.child_by_field_name("module_name"):
                    n = text(child)
                    out[n] = n
                elif child.type == "aliased_import":
                    orig = child.child_by_field_name("name")
                    alias = child.child_by_field_name("alias")
                    if orig is not None:
                        orig_name = text(orig)
                        out[text(alias) if alias is not None else orig_name] = orig_name
            continue
        stack.extend(node.children)
    return out


class _PyAstCollector:
    """Thu thập kiểu `self.x`, `line_end` và lời gọi builtin từ 1 lượt AST Python (tree-sitter)."""

    def __init__(self, source: bytes, raw: dict, parent_class: dict[str, str], root_node) -> None:
        self.source = source
        self.raw = raw
        self.by_line: dict[int, list[str]] = {}
        for gid, node in raw.items():
            line = _line(node.get("source_location"))
            if line:
                self.by_line.setdefault(line, []).append(gid)
        self.imported = _py_imported_bindings(root_node, self._text)
        local_names = {_plain_name(raw, gid) for gid in raw if gid not in parent_class}
        self.recoverable = {name for name in (*self.imported, *local_names) if name in _LANGUAGE_BUILTIN_GLOBALS}
        self.out: dict[str, dict[str, str]] = {}
        self.span_ends: dict[str, int] = {}
        self.recovered: list[tuple[str | None, str, int]] = []

    def _text(self, node) -> str:
        return self.source[node.start_byte:node.end_byte].decode("utf-8", "replace")

    def _type_name(self, node) -> str | None:
        """`Repo` / `mod.Repo` → `Repo`; `list[Repo]`, `Repo | None`, `None` → None (không đoán)."""
        if node is None:
            return None
        if node.type == "identifier":
            return self._text(node)
        if node.type == "attribute":
            attr = node.child_by_field_name("attribute")
            return self._text(attr) if attr is not None else None
        if node.type == "type" and len(node.named_children) == 1:
            return self._type_name(node.named_children[0])  # `(type (identifier))` của grammar Python
        return None

    def _self_attr(self, node) -> str | None:
        if node is None or node.type != "attribute":
            return None
        obj, attr = node.child_by_field_name("object"), node.child_by_field_name("attribute")
        if obj is not None and obj.type == "identifier" and self._text(obj) == "self" and attr is not None:
            return self._text(attr)
        return None

    def _param_types(self, member) -> dict[str, str]:
        params = member.child_by_field_name("parameters")
        local: dict[str, str] = {}
        for param in params.named_children if params is not None else ():
            name = param.child_by_field_name("name")
            if name is None and param.type == "typed_parameter":
                name = next((c for c in param.named_children if c.type == "identifier"), None)
            annotation = param.child_by_field_name("type")
            if name is not None and annotation is not None and self._text(name) != "self":
                tname = self._type_name(annotation)
                if tname:
                    local[self._text(name)] = tname
        return local

    def _scan_self_assignments(self, body, local: dict[str, str], add) -> None:
        stack = [body]
        while stack:
            current = stack.pop()
            if current is None:
                continue
            if current.type == "assignment":
                attr = self._self_attr(current.child_by_field_name("left"))
                if attr:
                    annotation = current.child_by_field_name("type")
                    right = current.child_by_field_name("right")
                    if annotation is not None:
                        add(attr, self._type_name(annotation))
                    elif right is not None and right.type == "call":
                        add(attr, self._type_name(right.child_by_field_name("function")))
                    elif right is not None and right.type == "identifier":
                        add(attr, local.get(self._text(right)))
            stack.extend(current.children)

    def _fields_of(self, body) -> dict[str, str]:
        fields: dict[str, str] = {}
        ambiguous: set[str] = set()

        def add(attr: str, typ: str | None) -> None:
            if not typ or attr in ambiguous:
                return
            if attr in fields and fields[attr] != typ:
                fields.pop(attr, None)
                ambiguous.add(attr)
                return
            fields[attr] = typ

        for member in body.named_children:
            if member.type == "expression_statement":
                for stmt in member.named_children:
                    if stmt.type == "assignment" and stmt.child_by_field_name("type") is not None:
                        left = stmt.child_by_field_name("left")
                        if left is not None and left.type == "identifier":
                            add(self._text(left), self._type_name(stmt.child_by_field_name("type")))
                continue
            if member.type == "function_definition":
                self._scan_self_assignments(member.child_by_field_name("body"), self._param_types(member), add)
        return fields

    def visit(self, node, enclosing_gid: str | None, deco_line: int | None = None) -> None:
        ntype = node.type
        if ntype == "decorated_definition":
            definition = node.child_by_field_name("definition")
            if definition is not None:
                self.visit(definition, enclosing_gid, node.start_point[0] + 1)
            return
        next_enclosing = enclosing_gid
        if ntype == "class_definition":
            name, body = node.child_by_field_name("name"), node.child_by_field_name("body")
            cls_name = self._text(name) if name is not None else None
            gid = _match_raw_gid(
                self.raw, self.by_line, node.start_point[0] + 1, cls_name, want_class=True, alt_start=deco_line
            )
            if gid is not None:
                self.span_ends[gid] = max(self.span_ends.get(gid, 0), node.end_point[0] + 1)
                next_enclosing = gid
                if body is not None:
                    fields = self._fields_of(body)
                    if fields:
                        self.out[gid] = fields
        elif ntype == "function_definition":
            name = node.child_by_field_name("name")
            fn_name = self._text(name) if name is not None else None
            gid = _match_raw_gid(
                self.raw, self.by_line, node.start_point[0] + 1, fn_name, want_class=False, alt_start=deco_line
            )
            if gid is not None:
                self.span_ends[gid] = max(self.span_ends.get(gid, 0), node.end_point[0] + 1)
                next_enclosing = gid
        elif self.recoverable and ntype == "call":
            fn = node.child_by_field_name("function")
            if fn is not None and fn.type == "identifier":
                callee = self._text(fn)
                if callee in self.recoverable:
                    self.recovered.append((enclosing_gid, self.imported.get(callee, callee), fn.start_point[0] + 1))

        for child in node.children:
            self.visit(child, next_enclosing)


def _py_ast_info(
    source: bytes, raw: dict, parent_class: dict[str, str]
) -> tuple[dict[str, dict[str, str]], dict[str, int], list[tuple[str | None, str, int]], int | None]:
    """Đọc 1 lượt AST Python: kiểu `self.x`, `line_end`, lời gọi builtin và dòng lỗi cú pháp."""
    try:
        tree = _py_ts_parser().parse(source)
    except Exception:
        logger.warning("Không đọc được cây cú pháp Python để lấy kiểu self.x và span", exc_info=True)
        return {}, {}, [], None
    syntax_error_line = _first_syntax_error_line(tree.root_node) if tree.root_node.has_error else None
    collector = _PyAstCollector(source, raw, parent_class, tree.root_node)
    collector.visit(tree.root_node, None)
    return collector.out, collector.span_ends, collector.recovered, syntax_error_line


def _py_scoped_types(source: bytes, raw: dict) -> dict[str, dict[str, str]]:
    """Kiểu tĩnh của `self.x` theo lớp Python (giữ tên cũ cho tương thích)."""
    return _py_ast_info(source, raw, {})[0]


def _cs_span_ends(path: Path, raw: dict, *, source: bytes | None = None) -> dict[str, int]:
    """Dòng kết thúc thực cho lớp/phương thức/hàm C# bằng tree-sitter-c-sharp."""
    try:
        if source is None:
            source = path.read_bytes()
        tree = _cs_ts_parser().parse(source)
    except Exception:
        logger.warning("Không đọc được span C# của %s", path, exc_info=True)
        return {}
    by_line: dict[int, list[str]] = {}
    for gid, node in raw.items():
        line = _line(node.get("source_location"))
        if line:
            by_line.setdefault(line, []).append(gid)

    def text(node) -> str:
        return source[node.start_byte:node.end_byte].decode("utf-8", "replace")

    class_types = {"class_declaration", "struct_declaration", "interface_declaration", "record_declaration"}
    fn_types = {"method_declaration", "constructor_declaration", "local_function_statement"}
    span_ends: dict[str, int] = {}
    stack = [tree.root_node]
    while stack:
        node = stack.pop()
        if node.type in class_types or node.type in fn_types:
            name_node = node.child_by_field_name("name")
            name = text(name_node) if name_node is not None else None
            gid = _match_raw_gid(raw, by_line, node.start_point[0] + 1, name,
                                 want_class=node.type in class_types)
            if gid is not None:
                span_ends[gid] = max(span_ends.get(gid, 0), node.end_point[0] + 1)
        stack.extend(node.children)
    return span_ends


def _go_single_type(node, text) -> str | None:
    while node is not None and node.type in ("pointer_type", "parenthesized_type"):
        node = next((c for c in node.named_children), None)
    if node is None:
        return None
    if node.type == "type_identifier":
        return text(node)
    if node.type == "qualified_type":
        pkg = node.child_by_field_name("package")
        name = node.child_by_field_name("name")
        if pkg is not None and name is not None:
            return f"{text(pkg)}.{text(name)}"
    return None


def _go_composite_type(expr, text) -> str | None:
    cur = expr
    while cur is not None and cur.type in ("parenthesized_expression", "unary_expression"):
        if cur.type == "unary_expression":
            cur = cur.child_by_field_name("operand") or next((c for c in cur.named_children), None)
        else:
            cur = next((c for c in cur.named_children), None)
    if cur is not None and cur.type == "composite_literal":
        return _go_single_type(cur.child_by_field_name("type"), text)
    return None


def _go_collect_params(param_list, local: dict[str, str], text) -> None:
    if param_list is None:
        return
    for p in param_list.named_children:
        if p.type != "parameter_declaration":
            continue
        tname = _go_single_type(p.child_by_field_name("type"), text)
        if not tname:
            continue
        for c in p.named_children:
            if c.type == "identifier":
                local[text(c)] = tname


def _go_bind_short_var(cur, local: dict[str, str], ret_types: dict[str, str], text) -> None:
    left = cur.child_by_field_name("left")
    right = cur.child_by_field_name("right")
    if left is None or right is None:
        return
    lhs_names = [text(c) for c in left.named_children if c.type == "identifier"]
    rhs_exprs = list(right.named_children)
    if len(lhs_names) != len(rhs_exprs):
        return
    for vname, rexpr in zip(lhs_names, rhs_exprs, strict=True):
        ct = _go_composite_type(rexpr, text)
        if ct:
            local[vname] = ct
        elif rexpr.type == "call_expression":
            fn = rexpr.child_by_field_name("function")
            if fn is not None and fn.type == "identifier":
                rt = ret_types.get(text(fn))
                if rt:
                    local[vname] = rt
            elif fn is not None and fn.type == "selector_expression":
                field = fn.child_by_field_name("field")
                if field is not None:
                    rt = ret_types.get(text(field))
                    if rt:
                        local[vname] = rt


def _go_bind_var_spec(cur, local: dict[str, str], text) -> None:
    tname = _go_single_type(cur.child_by_field_name("type"), text)
    names = [text(c) for c in cur.named_children if c.type == "identifier"]
    if tname:
        for vname in names:
            local[vname] = tname
        return
    val = cur.child_by_field_name("value")
    if val is None:
        return
    for vname, rexpr in zip(names, list(val.named_children), strict=False):
        ct = _go_composite_type(rexpr, text)
        if ct:
            local[vname] = ct


def _go_walk_body(
    node,
    enclosing_gid: str | None,
    local: dict[str, str],
    ret_types: dict[str, str],
    recovered: list[tuple[str | None, str, int]],
    text,
) -> None:
    stack = [node]
    while stack:
        cur = stack.pop()
        ctype = cur.type
        if ctype == "func_literal":
            continue
        if ctype == "short_var_declaration":
            _go_bind_short_var(cur, local, ret_types, text)
        elif ctype == "var_spec":
            _go_bind_var_spec(cur, local, text)
        elif ctype == "call_expression":
            fn = cur.child_by_field_name("function")
            if fn is not None and fn.type == "selector_expression":
                operand = fn.child_by_field_name("operand")
                field = fn.child_by_field_name("field")
                ct = _go_composite_type(operand, text) if operand is not None else None
                if ct and field is not None:
                    recovered.append((enclosing_gid, f"{ct}.{text(field)}", fn.start_point[0] + 1))
        stack.extend(reversed(cur.named_children))


def _go_ast_info(
    source: bytes,
    raw: dict,
    _parent_class: dict[str, str],
) -> tuple[dict[str, dict[str, str]], dict[str, int], list[tuple[str | None, str, int]], dict[str, str]]:
    """Đọc 1 lượt AST Go: kiểu receiver/biến cục bộ/factory, `line_end` và lời gọi trên composite literal."""
    try:
        tree = _go_ts_parser().parse(source)
    except Exception:
        logger.warning("Không đọc được cây cú pháp Go", exc_info=True)
        return {}, {}, [], {}

    by_line: dict[int, list[str]] = {}
    for gid, node in raw.items():
        line = _line(node.get("source_location"))
        if line:
            by_line.setdefault(line, []).append(gid)

    def text(node) -> str:
        return source[node.start_byte:node.end_byte].decode("utf-8", "replace")

    ret_types: dict[str, str] = {}
    ret_bindings: dict[str, str] = {}
    for child in tree.root_node.named_children:
        if child.type == "function_declaration":
            name_node = child.child_by_field_name("name")
            res_node = child.child_by_field_name("result")
            tname = _go_single_type(res_node, text) if res_node is not None else None
            if name_node is not None and tname:
                fn_name = text(name_node)
                ret_types[fn_name] = tname
                ret_bindings[f"ret:{fn_name}"] = tname

    scoped_types: dict[str, dict[str, str]] = {}
    span_ends: dict[str, int] = {}
    recovered: list[tuple[str | None, str, int]] = []

    for child in tree.root_node.named_children:
        if child.type in ("function_declaration", "method_declaration"):
            name_node = child.child_by_field_name("name")
            fn_name_opt = text(name_node) if name_node is not None else None
            gid = _match_raw_gid(raw, by_line, child.start_point[0] + 1, fn_name_opt, want_class=False)
            if gid is not None:
                span_ends[gid] = max(span_ends.get(gid, 0), child.end_point[0] + 1)
            local: dict[str, str] = {}
            if child.type == "method_declaration":
                _go_collect_params(child.child_by_field_name("receiver"), local, text)
            _go_collect_params(child.child_by_field_name("parameters"), local, text)
            body = child.child_by_field_name("body")
            if body is not None:
                _go_walk_body(body, gid, local, ret_types, recovered, text)
            if gid is not None and local:
                scoped_types[gid] = local
        elif child.type == "type_declaration":
            for spec in child.named_children:
                if spec.type == "type_spec":
                    tname_node = spec.child_by_field_name("name")
                    tname = text(tname_node) if tname_node is not None else None
                    gid = _match_raw_gid(raw, by_line, spec.start_point[0] + 1, tname, want_class=True)
                    if gid is not None:
                        span_ends[gid] = max(span_ends.get(gid, 0), spec.end_point[0] + 1)

    return scoped_types, span_ends, recovered, ret_bindings


def _kt_collect_overloaded(
    source_bytes: bytes,
) -> dict[tuple[str | None, str], list[tuple[str | None, str, str, str, int, int]]]:
    tree = _kt_ts_parser().parse(source_bytes)

    def text(node) -> str:
        return source_bytes[node.start_byte:node.end_byte].decode("utf-8", "replace")

    def decl_name(node) -> str:
        name_node = node.child_by_field_name("name")
        if name_node is None:
            name_node = next(
                (c for c in node.named_children if c.type in ("simple_identifier", "identifier", "type_identifier")),
                None,
            )
        return text(name_node) if name_node is not None else ""

    def param_sig(fn_node) -> tuple[str, str]:
        pnode = next((c for c in fn_node.named_children if c.type == "function_value_parameters"), None)
        if pnode is None:
            return "()", "()"
        types: list[str] = []
        for param in pnode.named_children:
            if param.type != "parameter":
                continue
            type_node = next(
                (c for c in reversed(param.named_children)
                 if c.type not in ("simple_identifier", "identifier", "parameter_modifiers")),
                None,
            )
            types.append(re.sub(r"\s+", "", text(type_node)) if type_node is not None else "Any")
        return f"({','.join(types)})", text(pnode)[:2000]

    entries: list[tuple[str | None, str, str, str, int, int]] = []

    def walk(node, class_stack: list[str]) -> None:
        ntype = node.type
        if ntype in ("class_declaration", "object_declaration", "interface_declaration"):
            cname = decl_name(node)
            nxt = [*class_stack, cname] if cname else class_stack
            for ch in node.named_children:
                walk(ch, nxt)
            return
        if ntype == "companion_object":
            for ch in node.named_children:
                walk(ch, class_stack)
            return
        if ntype == "function_declaration":
            fname = decl_name(node)
            if fname:
                owner = ".".join(class_stack) if class_stack else None
                psig, raw_sig = param_sig(node)
                entries.append((owner, fname, psig, raw_sig, node.start_point[0] + 1, node.end_point[0] + 1))
            return
        for ch in node.named_children:
            walk(ch, class_stack)

    walk(tree.root_node, [])
    by_key: dict[tuple[str | None, str], list[tuple[str | None, str, str, str, int, int]]] = defaultdict(list)
    for item in entries:
        by_key[(item[0], item[1])].append(item)
    return {k: v for k, v in by_key.items() if len(v) >= 2}


def _separate_kotlin_overloads(
    rel_path: str,
    fid: str,
    source_bytes: bytes,
    nodes: list[Node],
    edges: list[Edge],
    refs: list[UnresolvedRef],
    *,
    is_test: bool,
) -> tuple[list[Node], list[Edge], list[UnresolvedRef]]:
    """Tách các method/function overload trong Kotlin thành các nút riêng mang chữ ký tham số."""
    try:
        overloaded = _kt_collect_overloaded(source_bytes)
    except Exception:
        logger.warning("Không đọc được cây cú pháp Kotlin của %s", rel_path, exc_info=True)
        return nodes, edges, refs
    if not overloaded:
        return nodes, edges, refs

    nodes_by_id = {n.id: n for n in nodes}
    merged_to_splits: dict[str, list[tuple[int, int, str]]] = {}
    removed_ids: set[str] = set()
    added_nodes: list[Node] = []
    added_defines: list[Edge] = []
    used_ids = set(nodes_by_id)

    for (owner, fname), group in overloaded.items():
        kind = NodeKind.METHOD if owner else NodeKind.FUNCTION
        base_q = f"{owner}.{fname}" if owner else fname
        merged_id = node_id(rel_path, base_q, kind)
        class_nid = node_id(rel_path, owner, NodeKind.CLASS) if owner else ""
        parent_id = class_nid if owner and class_nid in nodes_by_id else fid
        if merged_id in nodes_by_id:
            removed_ids.add(merged_id)
        splits: list[tuple[int, int, str]] = []
        for _owner, _fname, psig, raw_sig, lstart, lend in group:
            qname = f"{base_q}{psig}"
            ov_id = node_id(rel_path, qname, kind)
            if ov_id in used_ids:
                ov_id = node_id(rel_path, f"{qname}@{lstart}", kind)
            used_ids.add(ov_id)
            added_nodes.append(
                Node(
                    id=ov_id,
                    kind=kind,
                    label=fname,
                    qualified_name=qname,
                    file=rel_path,
                    line_start=lstart,
                    line_end=lend,
                    is_test=is_test,
                    origin=Origin.AST,
                    signature=raw_sig,
                )
            )
            added_defines.append(Edge(source=parent_id, target=ov_id, type=EdgeType.DEFINES))
            splits.append((lstart, lend, ov_id))
        merged_to_splits[merged_id] = splits

    def resolve_split(merged_id: str, line: int | None) -> str:
        splits = merged_to_splits.get(merged_id)
        if not splits:
            return merged_id
        if line is not None:
            for s_start, s_end, ov_id in splits:
                if s_start <= line <= s_end:
                    return ov_id
        return splits[0][2]

    new_nodes = [n for n in nodes if n.id not in removed_ids] + added_nodes
    new_edges: list[Edge] = []
    for e in edges:
        if e.type == EdgeType.DEFINES and e.target in removed_ids:
            continue
        src = resolve_split(e.source, e.line) if e.source in removed_ids else e.source
        dst = resolve_split(e.target, None) if e.target in removed_ids else e.target
        new_edges.append(replace(e, source=src, target=dst) if (src != e.source or dst != e.target) else e)
    new_edges.extend(added_defines)

    new_refs = [
        replace(r, source=resolve_split(r.source, r.line)) if r.source in removed_ids else r
        for r in refs
    ]
    return new_nodes, new_edges, new_refs
