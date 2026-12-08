"""Bộ chuyển đổi cho các ngôn ngữ ngoài Dart (đồ thị chung, spec §6.3 mục 3).

Gọi bộ trích xuất đa ngôn ngữ cho từng tệp một vì id của nó (dựa trên tên tệp không kèm thư mục) có thể trùng giữa các thư mục.
Bộ trích xuất này chỉ cho dòng bắt đầu nên `line_end` là ước lượng: dòng lớn nhất trong bằng chứng của các cạnh xuất phát từ nút.
Gọi từng tệp làm `extract()` bỏ mất lời gọi sang tệp khác (nó chỉ phân giải `raw_calls` trong tập tệp được truyền vào),
nên chạy thêm bộ trích xuất của riêng tệp để lấy `raw_calls` và đổi thành `UnresolvedRef(CALLS)` cho `resolver.py` nối.
"""
from __future__ import annotations

import ast
import atexit
from contextlib import contextmanager, redirect_stderr, redirect_stdout
from functools import lru_cache
import io
import logging
import multiprocessing
import posixpath
import re
import tempfile
from pathlib import Path

from nexgraph_engine.adapters.graphify.extract import (
    _LANGUAGE_BUILTIN_GLOBALS,
    _get_extractor,
    _safe_extract_with_xaml_root,
    extract,
)

from nexgraph_engine.indexing.dart.extractor import FileExtraction
from nexgraph_engine.indexing.index.discovery import CONFIG_LANGUAGES, LANGUAGE_BY_EXT, is_batch_language
from nexgraph_engine.indexing.index.extract_cache import owned_prefix, sweep_orphan_caches
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.storage.store.models import Edge, Node, UnresolvedRef

logger = logging.getLogger(__name__)

_cache_dir: tempfile.TemporaryDirectory | None = None


def _cache_root() -> Path:
    # Một thư mục cache duy nhất cho cả tiến trình (bộ trích xuất cảnh báo khi đổi cache root giữa các lần gọi).
    # Tên mang pid để tiến trình sau dọn được cache của tiến trình bị dừng cứng (ENG-extract-killed).
    global _cache_dir
    if _cache_dir is None:
        if multiprocessing.parent_process() is None:  # worker không dọn: tránh N worker cùng quét một lúc
            sweep_orphan_caches()
        _cache_dir = tempfile.TemporaryDirectory(prefix=owned_prefix())
        atexit.register(_cache_dir.cleanup)
    return Path(_cache_dir.name)


def reset_cache_root() -> None:
    """"Index lại từ đầu" (W2): bỏ cache AST của bộ trích xuất trong tiến trình này."""
    global _cache_dir
    if _cache_dir is not None:
        _cache_dir.cleanup()
        _cache_dir = None


@contextmanager
def _silence_vendor_io():
    """Chặn dòng tiến độ `AST cache: 0/1 ...` của vendor in ra stdout/stderr mỗi tệp (ENG-11)."""
    out_buf, err_buf = io.StringIO(), io.StringIO()
    with redirect_stdout(out_buf), redirect_stderr(err_buf):
        yield out_buf, err_buf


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


def _first_syntax_error_line(root_node) -> int | None:
    """Tìm dòng 1-based đầu tiên của nút ERROR/missing trên cây cú pháp tree-sitter."""
    stack = [root_node]
    while stack:
        node = stack.pop()
        if node.type == "ERROR" or node.is_missing:
            return node.start_point[0] + 1
        stack.extend(reversed(node.children))
    return None


def _line(loc: str | None) -> int | None:
    m = re.match(r"L(\d+)", loc or "")
    return int(m.group(1)) if m else None


def extract_generic(root: Path, rel_path: str, language: str, *, is_test: bool) -> FileExtraction:
    root = Path(root).resolve()  # gốc là symlink thì kết quả lấy từ cache của bộ trích xuất mang id theo đường dẫn khác
    path = root / rel_path
    if not path.is_file():
        return FileExtraction(errors=[("read", f"Không đọc được {rel_path}")])
    try:
        source_bytes = path.read_bytes()
    except OSError as exc:
        return FileExtraction(errors=[("read", f"Không đọc được {rel_path}: {exc}")])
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

    parent_class: dict[str, str] = {e["target"]: e["source"] for e in raw_edges if e["relation"] == "method"}
    type_sources = {e["source"] for e in raw_edges if e["relation"] in _TYPE_RELATIONS}
    # Thành viên dữ liệu (biến thể enum, hằng trong kiểu) mang tên cha để id không phải phân biệt bằng số dòng.
    data_parent = {e["target"]: e["source"] for e in raw_edges
                   if full and e["relation"] in ("defines", "case_of", "contains") and e["source"] in raw
                   and e["source"] != e["target"]}
    qnames: dict[str, tuple[str, NodeKind]] = {}
    for gid, n in raw.items():
        name = _plain_name(raw, gid)
        if full:
            name = name.replace("::", ".")
        callable_ = bool(n.get("_callable")) or (full and _looks_callable(n))
        if n.get("_callable_class"):
            qnames[gid] = (name, NodeKind.CLASS)
        elif callable_ and gid in parent_class and parent_class[gid] in raw:
            parent = _plain_name(raw, parent_class[gid]).replace("::", ".") if full else _plain_name(raw, parent_class[gid])
            qnames[gid] = (f"{parent}.{name}", NodeKind.METHOD)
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
            nid, n = node_id(rel_path, at, k), 1
            while nid in used:  # mã rút gọn: nhiều hàm cùng tên cùng dòng
                n += 1
                nid = node_id(rel_path, f"{at}.{n}", k)
        used.add(nid)
        ids[gid] = nid
        first[nid] = gid

    suffix = path.suffix.lower()
    is_python = suffix in _PY_SUFFIXES
    py_ast: ast.AST | None = None
    py_syntax_error_line: int | None = None
    if is_python:
        try:
            py_ast = ast.parse(source_bytes)
        except SyntaxError as exc:
            py_syntax_error_line = exc.lineno or 1
        except ValueError:
            py_syntax_error_line = 1
    py_aliases = _py_module_aliases(source_bytes, tree=py_ast) if is_python else {}
    shadows = _py_shadow_scopes(source_bytes, tree=py_ast, aliases=py_aliases) if is_python and py_ast is not None else None

    cross, type_table, scoped_types, span_ends, import_aliases, parse_error_line = _cross_file_calls(
        path, Path(root), raw, raw_edges, file_gid, parent_class,
        rel_path=rel_path, source_bytes=source_bytes, py_aliases=py_aliases, shadows=shadows, py_ast=py_ast,
    )
    if parse_error_line is None and py_syntax_error_line is not None:
        parse_error_line = py_syntax_error_line
    # line_end lấy từ span AST thực (TS/JS/Python/C#), đồng thời luôn bao dòng bằng chứng cạnh đi ra và phương thức con.
    end: dict[str, int] = {gid: _line(raw[gid].get("source_location")) or 1 for gid in raw}
    for gid, span_end in span_ends.items():
        if gid in end:
            end[gid] = max(end[gid], span_end)
    for e in raw_edges:
        # Ngôn ngữ mức chung: mọi quan hệ có thể thành cạnh (impl/extension tách khỏi thân kiểu) nới khoảng dòng (RB22).
        if e["source"] in end and (full or e["relation"] in ("calls", "imports", "imports_from")):
            end[e["source"]] = max(end[e["source"]], _line(e.get("source_location")) or 0)
    for caller, _, line in cross:
        if caller is not None and caller in end:
            end[caller] = max(end[caller], line)
    for gid in merged:
        end[first[ids[gid]]] = max(end[first[ids[gid]]], end[gid])
    for child, cls in parent_class.items():
        if cls in end and child in end:
            end[cls] = max(end[cls], end[child])

    nodes = [
        Node(id=ids[gid], kind=qnames[gid][1], label=qnames[gid][0].split(".")[-1], qualified_name=qnames[gid][0],
             file=rel_path, line_start=_line(raw[gid].get("source_location")) or 1, line_end=end[gid],
             is_test=is_test, origin=Origin.AST)
        for gid in raw if gid not in merged
    ]
    edges: list[Edge] = []
    refs: list[UnresolvedRef] = []
    labels = {n["id"]: n["label"] for n in result["nodes"] if not n.get("source_file")}
    lines = source_bytes.decode("utf-8", errors="replace").splitlines()
    from_lines = {_line(e.get("source_location")) for e in raw_edges if e.get("relation") == "imports_from"}
    from_lines.discard(None)
    # 0.9.112 tách constructor/indexer/operator C# thành nút không `_callable`: lời gọi của chúng thuộc về lớp như 0.9.92.
    owner = {c: p for c, p in parent_class.items() if c not in raw and p in raw}
    for e in raw_edges:
        rel, src, dst, line = e["relation"], owner.get(e["source"], e["source"]), e["target"], _line(e.get("source_location"))
        conf = Confidence.INFERRED if e.get("confidence") == "INFERRED" else Confidence.EXTRACTED
        score = 1.0 if conf == Confidence.EXTRACTED else 0.8
        if rel in ("contains", "method") or (full and rel in ("defines", "case_of")):
            parent = ids.get(src) if rel == "method" or (full and src in ids) else fid
            if parent and dst in ids:
                edges.append(Edge(source=parent, target=ids[dst], type=EdgeType.DEFINES))
        elif full and rel in ("indirect_call", "dispatches_to") and src in ids and dst in ids:
            edges.append(Edge(source=ids[src], target=ids[dst], type=EdgeType.CALLS, confidence=Confidence.INFERRED,
                              confidence_score=0.8, line=line, subtype=rel))
        elif full and rel in _HERITAGE and src in ids and line:
            etype, sub = _HERITAGE[rel]
            if dst in ids:
                edges.append(Edge(source=ids[src], target=ids[dst], type=etype, confidence=conf,
                                  confidence_score=score, line=line, subtype=sub))
            else:
                base_name = (labels.get(dst) or dst).replace("::", ".").split(".")[-1]
                refs.append(UnresolvedRef(source=ids[src], name=base_name, type=etype, line=line, col=0))
        elif full and rel in _REFERENCE_RELATIONS and src in ids and dst in ids and ids[src] != ids[dst]:
            edges.append(Edge(source=ids[src], target=ids[dst], type=_REFERENCE_RELATIONS[rel], confidence=conf,
                              confidence_score=score, line=line, subtype=None if rel == "references" else rel))
        elif rel in ("imports", "imports_from") and line:
            if rel == "imports" and line in from_lines:
                continue
            # id tệp đích của `#include` mất phần mở rộng (`util.h`, `util.cpp` cùng là `cpp_util`): lấy lại đường dẫn gốc
            inc = _C_INCLUDE.match(lines[line - 1]) if line <= len(lines) else None
            name = inc.group(1).strip('"') if inc else dst  # `<...>` giữ ngoặc nhọn: resolver phân biệt include hệ thống với đường dẫn tương đối
            refs.append(UnresolvedRef(source=fid, name=name, type=EdgeType.IMPORTS, line=line, col=0))
        elif rel == "calls" and src in ids and line:
            if shadows is not None and shadows.shadowed(dst.partition(".")[0], line):
                continue  # `models.User()` với `models` là biến/tham số che bí danh mô-đun (M1)
            foreign = _foreign_receiver(lines, line, qnames[dst][0].split(".")[-1]) if dst in ids else None
            if foreign and shadows is not None and shadows.shadowed(foreign.partition(".")[0], line):
                continue  # extractor khớp nhầm `models.User()` vào lớp cục bộ; `models` là biến che (M1)
            if foreign:  # extractor chỉ khớp theo tên: `bcrypt.compare()` không phải phương thức `compare` của lớp này
                refs.append(UnresolvedRef(source=ids[src], name=f"{foreign}.{qnames[dst][0].split('.')[-1]}", type=EdgeType.CALLS,
                                          line=line, col=0))
            elif dst in ids:
                edges.append(Edge(source=ids[src], target=ids[dst], type=EdgeType.CALLS, confidence=conf,
                                  confidence_score=score, line=line,
                                  subtype="construct" if qnames[dst][1] == NodeKind.CLASS else None))
            else:
                refs.append(UnresolvedRef(source=ids[src], name=dst, type=EdgeType.CALLS, line=line, col=0))
        elif rel in ("inherits", "implements") and src in ids and line:
            etype = EdgeType.INHERITS if rel == "inherits" else EdgeType.IMPLEMENTS
            if dst in ids:
                if ids[src] != ids[dst]:
                    edges.append(Edge(source=ids[src], target=ids[dst], type=etype, confidence=conf,
                                      confidence_score=score, line=line))
            else:
                # lớp cha/giao diện ở tệp khác là nút giữ chỗ id viết thường; tên thật nằm ở nhãn, dạng `mod.Base` lấy phần cuối
                base = (labels.get(dst) or dst).replace("::", ".").split(".")[-1]
                refs.append(UnresolvedRef(source=ids[src], name=base, type=etype, line=line, col=0))
    # Ngôn ngữ mức chung: lời gọi không rõ hàm gọi sẽ được batch_calls nối đúng hàm; không gán cho cả tệp.
    batch = is_batch_language(language)
    refs += [UnresolvedRef(source=fid if c is None else ids[c], name=name, type=EdgeType.CALLS, line=line, col=0)
             for c, name, line in cross if not (batch and c is None)]
    if suffix in _TS_SUFFIXES:
        have = {(r.source, r.name, r.type) for r in refs}
        for e in edges:
            if e.type in (EdgeType.INHERITS, EdgeType.IMPLEMENTS):
                target_gid = first.get(e.target)
                if target_gid in qnames:
                    have.add((e.source, qnames[target_gid][0].split(".")[-1], e.type))
        for gid, (_, kind) in qnames.items():
            if kind == NodeKind.CLASS:
                line = _line(raw[gid].get("source_location")) or 1
                for rtype, name in _ts_heritage(lines, line):
                    if (ids[gid], name, rtype) not in have:
                        refs.append(UnresolvedRef(source=ids[gid], name=name, type=rtype, line=line, col=0))
    file_bindings = dict(type_table)
    for local_name, target_spec in import_aliases.items():
        file_bindings[f"alias:{local_name}"] = target_spec
    bindings = {fid: file_bindings} if file_bindings else {}
    bindings.update({ids[gid]: types for gid, types in scoped_types.items() if gid in ids and types})
    errors: list[tuple[str, str]] = []
    if parse_error_line is not None:
        errors.append(("parse_partial" if nodes else "parse_unusable", f"Cú pháp lỗi tại dòng {parse_error_line}"))
    return FileExtraction(nodes=nodes, edges=edges, refs=refs, bindings=bindings, errors=errors)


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
    shadows: "_ShadowScopes | None" = None,
    py_ast: ast.AST | None = None,
) -> tuple[list[tuple[str | None, str, int]], dict[str, str], dict[str, dict[str, str]], dict[str, int], dict[str, str], int | None]:
    """Lời gọi chưa nối, bảng kiểu TS toàn tệp, bảng kiểu theo callable, span, bí danh import và dòng lỗi cú pháp."""
    extractor = _get_extractor(path)
    if extractor is None:
        return [], {}, {}, {}, {}, None
    # shortcut: parse tệp lần hai (lập chỉ mục chậm ~60% với TS/Python, đo 2026-11-12), đổi sang chỉ dùng kết quả riêng tệp khi tầng S chạm 60 s.
    try:
        per_file = _safe_extract_with_xaml_root(extractor, path, root)
    except Exception:  # lỗi ở lần đọc thứ hai không được làm mất kết quả của lần đầu
        logger.warning("Không đọc lại được %s để lấy lời gọi liên tệp", path, exc_info=True)
        return [], {}, {}, {}, {}, None
    # Id trong kết quả riêng tệp mang tiền tố đường dẫn tuyệt đối; id của extract() là đuôi của nó.
    by_suffix = sorted(raw, key=len, reverse=True)
    done = {(e["source"], _line(e.get("source_location")), _plain_name(raw, e["target"]))  # extract() đã nối
            for e in raw_edges if e["relation"] == "calls" and e["target"] in raw}
    out: list[tuple[str | None, str, int]] = []
    pclass = parent_class or {}
    span_ends: dict[str, int] = {}
    recovered_calls: list[tuple[str | None, str, int]] = []
    import_aliases: dict[str, str] = {}
    parse_error_line: int | None = None
    suffix = path.suffix.lower()
    source = source_bytes if source_bytes is not None else path.read_bytes()
    if suffix in _TS_SUFFIXES:
        scoped_types, span_ends, recovered_calls, import_aliases, parse_error_line = _ts_ast_info(
            path, raw, pclass, source=source, rel_path=rel_path,
        )
    else:
        scoped_types = {}
    python = suffix in _PY_SUFFIXES
    if python:
        py_types, py_spans, py_recovered, parse_error_line = _py_ast_info(source, raw, pclass)
        scoped_types.update(py_types)
        span_ends.update(py_spans)
        recovered_calls.extend(py_recovered)
        if py_ast is not None:
            import_aliases.update(_py_symbol_aliases(py_ast, rel_path))
    elif suffix == ".cs":
        span_ends.update(_cs_span_ends(path, raw, source=source))
    aliases = py_aliases if py_aliases is not None else (_py_module_aliases(source, tree=py_ast) if python else {})
    if shadows is None and python:
        shadows = _py_shadow_scopes(source, tree=py_ast, aliases=aliases)
    per_file_fid = next((n["id"] for n in per_file.get("nodes", []) if n.get("label") == path.name), None)
    seen_out: set[tuple[str | None, str, int]] = set()
    for rc in per_file.get("raw_calls") or []:
        caller_nid = rc.get("caller_nid") or ""
        if caller_nid == per_file_fid or (file_gid and (
            caller_nid == file_gid
            or caller_nid.endswith("_" + file_gid)
            or caller_nid.endswith("_" + file_gid + "_" + path.suffix.lstrip("."))
        )):
            caller = None
        else:
            caller = next((g for g in by_suffix if caller_nid == g or caller_nid.endswith("_" + g)), None)
            if caller is None:
                continue
        line, callee, recv = _line(rc.get("source_location")), rc.get("callee"), rc.get("receiver")
        if not line or not callee:
            continue
        if rc.get("_python_receiver_shadowed") and shadows is not None and shadows.shadowed(recv, line):
            # Bộ trích xuất cũng thấy receiver trùng tên biến/tham số: không đoán đó là mô-đun (M1).
            continue
        if not recv and rc.get("is_member_call"):
            recv = _call_receiver(source, rc)  # `self.repo.save()` / `app.models.User()`: receiver bị extractor ẩn
        if recv in ("self", "this"):
            name = f"this.{callee}"
        elif recv:
            if shadows is not None and shadows.shadowed(recv, line):
                continue  # biến/tham số trùng tên mô-đun trong scope này: không đoán đó là mô-đun (M1)
            name = f"{aliases.get(recv, recv)}.{callee}"  # `import pkg.mod as m` → m.x thành pkg.mod.x
        elif rc.get("is_member_call"):
            continue  # `X().m()`: không biết kiểu của receiver, không đoán
        else:
            name = callee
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
    scoped_names = {name for names in scoped_types.values() for name in names}
    types = {name: type_name for name, type_name in types.items() if name not in scoped_names}
    return out, types, scoped_types, span_ends, import_aliases, parse_error_line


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


def _ts_imported_bindings(root_node, text, rel_path: str = "") -> tuple[dict[str, str], dict[str, str]]:
    """Tên cục bộ được import (ESM/CJS) → (tên gốc, bí danh `local -> module.orig` khi đặt tên khác)."""
    out: dict[str, str] = {}
    aliases: dict[str, str] = {}
    stack = [root_node]
    while stack:
        node = stack.pop()
        ntype = node.type
        if ntype == "import_statement":
            src_node = node.child_by_field_name("source")
            mod = _ts_module_for(rel_path, text(src_node)) if src_node is not None else None
            for child in node.named_children:
                if child.type == "import_clause":
                    for item in child.named_children:
                        if item.type == "identifier":
                            n = text(item)
                            out[n] = n
                        elif item.type == "named_imports":
                            for spec in item.named_children:
                                if spec.type == "import_specifier":
                                    orig = spec.child_by_field_name("name")
                                    alias = spec.child_by_field_name("alias")
                                    if orig is not None:
                                        orig_name = text(orig)
                                        local_name = text(alias) if alias is not None else orig_name
                                        out[local_name] = orig_name
                                        if alias is not None and local_name != orig_name:
                                            aliases[local_name] = f"{mod}.{orig_name}" if mod else orig_name
            continue
        if ntype == "variable_declarator":
            lhs = node.child_by_field_name("name")
            rhs = node.child_by_field_name("value")
            if lhs is not None and rhs is not None:
                prop_name: str | None = None
                req_call = rhs
                if rhs.type == "member_expression":
                    req_call = rhs.child_by_field_name("object")
                    prop = rhs.child_by_field_name("property")
                    prop_name = text(prop) if prop is not None else None
                if req_call is not None and req_call.type == "call_expression":
                    fn = req_call.child_by_field_name("function")
                    if fn is not None and fn.type == "identifier" and text(fn) == "require":
                        args = req_call.child_by_field_name("arguments")
                        arg0 = next((c for c in args.named_children), None) if args is not None else None
                        mod = _ts_module_for(rel_path, text(arg0)) if arg0 is not None else None
                        if lhs.type == "identifier":
                            local = text(lhs)
                            orig_name = prop_name or local
                            out[local] = orig_name
                            if prop_name and local != prop_name:
                                aliases[local] = f"{mod}.{orig_name}" if mod else orig_name
                        elif lhs.type == "object_pattern":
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
        stack.extend(node.children)
    return out, aliases


def _ts_ast_info(
    path: Path, raw: dict, parent_class: dict[str, str], *,
    source: bytes | None = None, rel_path: str = "",
) -> tuple[dict[str, dict[str, str]], dict[str, int], list[tuple[str | None, str, int]], dict[str, str], int | None]:
    """Đọc 1 lượt AST TS/JS: kiểu biến theo scope, `line_end`, lời gọi builtin, bí danh import và dòng lỗi cú pháp."""
    try:
        if source is None:
            source = path.read_bytes()
        suffix = path.suffix.lower()
        tree = _ts_parser(suffix in (".tsx", ".jsx")).parse(source)
    except Exception:
        logger.warning("Không đọc được cây cú pháp TS/JS của %s", path, exc_info=True)
        return {}, {}, [], {}, None
    by_line: dict[int, list[str]] = {}
    for gid, node in raw.items():
        line = _line(node.get("source_location"))
        if line:
            by_line.setdefault(line, []).append(gid)
    out: dict[str, dict[str, str]] = {}
    span_ends: dict[str, int] = {}
    recovered: list[tuple[str | None, str, int]] = []
    syntax_error_line = _first_syntax_error_line(tree.root_node) if tree.root_node.has_error else None
    callable_types = {"function_declaration", "generator_function_declaration", "method_definition",
                      "function_expression", "generator_function", "arrow_function"}
    fn_expr_types = {"arrow_function", "function_expression", "generator_function"}

    def text(node) -> str:
        return source[node.start_byte:node.end_byte].decode("utf-8", "replace")

    imported, import_aliases = _ts_imported_bindings(tree.root_node, text, rel_path)
    local_names = {_plain_name(raw, gid) for gid in raw if gid not in parent_class}
    recoverable = {name for name in (*imported, *local_names) if name in _LANGUAGE_BUILTIN_GLOBALS}

    def bare_type(annotation) -> str | None:
        names = [child for child in annotation.children if child.type == "type_identifier"]
        others = [child for child in annotation.children if child.is_named and child.type != "type_identifier"]
        return text(names[0]) if len(names) == 1 and not others else None

    def bindings_for(node) -> dict[str, str]:
        types: dict[str, str] = {}
        params = node.child_by_field_name("parameters")
        for param in params.named_children if params is not None else ():
            pattern, annotation = param.child_by_field_name("pattern"), param.child_by_field_name("type")
            if pattern is not None and pattern.type == "identifier" and annotation is not None:
                type_name = bare_type(annotation)
                if type_name:
                    types[text(pattern)] = type_name
        stack = list(node.children)
        while stack:
            child = stack.pop()
            if child is not node and child.type in callable_types:
                continue
            if child.type == "variable_declarator":
                name, value = child.child_by_field_name("name"), child.child_by_field_name("value")
                ctor = value.child_by_field_name("constructor") if value is not None and value.type == "new_expression" else None
                if name is not None and name.type == "identifier" and ctor is not None and ctor.type in ("identifier", "type_identifier"):
                    types[text(name)] = text(ctor)
            stack.extend(child.children)
        return types

    def record_span(gid: str | None, end_line: int) -> None:
        if gid is not None:
            span_ends[gid] = max(span_ends.get(gid, 0), end_line)

    def visit(node, enclosing_gid: str | None, decl_line: int | None = None) -> None:
        ntype = node.type
        next_enclosing = enclosing_gid

        if ntype in ("class_declaration", "abstract_class_declaration"):
            name_node, body = node.child_by_field_name("name"), node.child_by_field_name("body")
            cls_name = text(name_node) if name_node is not None else None
            gid = _match_raw_gid(raw, by_line, node.start_point[0] + 1, cls_name, want_class=True, alt_start=decl_line)
            if gid is not None:
                record_span(gid, node.end_point[0] + 1)
                next_enclosing = gid
            gids = [g for g, raw_node in raw.items()
                    if raw_node.get("_callable_class") and cls_name is not None and _plain_name(raw, g) == cls_name]
            if len(gids) == 1 and body is not None:
                fields: dict[str, str] = {}
                for member in body.named_children:
                    member_name = member.child_by_field_name("name")
                    if member.type == "method_definition" and member_name is not None and text(member_name) == "constructor":
                        params = member.child_by_field_name("parameters")
                        for param in params.named_children if params is not None else ():
                            pattern, annotation = param.child_by_field_name("pattern"), param.child_by_field_name("type")
                            is_field = any(c.type in ("accessibility_modifier", "readonly") for c in param.children)
                            type_name = bare_type(annotation) if annotation is not None else None
                            if is_field and pattern is not None and pattern.type == "identifier" and type_name:
                                fields[text(pattern)] = type_name
                if fields:
                    out[gids[0]] = fields
        elif ntype in ("function_declaration", "generator_function_declaration", "method_definition"):
            name_node = node.child_by_field_name("name")
            fn_name = text(name_node) if name_node is not None else None
            gid = _match_raw_gid(raw, by_line, node.start_point[0] + 1, fn_name, want_class=False, alt_start=decl_line)
            if gid is not None:
                record_span(gid, node.end_point[0] + 1)
                next_enclosing = gid
            target_gid = gid
            if target_gid is None:
                gids = by_line.get(node.start_point[0] + 1, [])
                if len(gids) == 1:
                    target_gid = gids[0]
            types = bindings_for(node)
            if target_gid is not None and types:
                out[target_gid] = types
        elif ntype == "variable_declarator":
            lhs, rhs = node.child_by_field_name("name"), node.child_by_field_name("value")
            if lhs is not None and lhs.type == "identifier" and rhs is not None and rhs.type in fn_expr_types:
                gid = _match_raw_gid(raw, by_line, node.start_point[0] + 1, text(lhs), want_class=False,
                                     alt_start=decl_line)
                if gid is not None:
                    record_span(gid, node.end_point[0] + 1)
                    next_enclosing = gid
                    types = bindings_for(rhs)
                    if types:
                        out[gid] = types
        elif ntype in ("public_field_definition", "field_definition"):
            lhs, rhs = node.child_by_field_name("name"), node.child_by_field_name("value")
            if lhs is not None and rhs is not None and rhs.type in fn_expr_types:
                gid = _match_raw_gid(raw, by_line, node.start_point[0] + 1, text(lhs), want_class=False,
                                     alt_start=decl_line)
                if gid is not None:
                    record_span(gid, node.end_point[0] + 1)
                    next_enclosing = gid
                    types = bindings_for(rhs)
                    if types:
                        out[gid] = types
        elif ntype == "assignment_expression":
            lhs, rhs = node.child_by_field_name("left"), node.child_by_field_name("right")
            if lhs is not None and lhs.type == "member_expression" and rhs is not None and rhs.type in fn_expr_types:
                prop = lhs.child_by_field_name("property")
                if prop is not None:
                    gid = _match_raw_gid(raw, by_line, node.start_point[0] + 1, text(prop), want_class=False,
                                         alt_start=decl_line)
                    if gid is not None:
                        record_span(gid, node.end_point[0] + 1)
                        next_enclosing = gid
                        types = bindings_for(rhs)
                        if types:
                            out[gid] = types
        elif ntype in fn_expr_types:
            gids = by_line.get(node.start_point[0] + 1, [])
            types = bindings_for(node)
            if len(gids) == 1 and types and gids[0] not in out:
                out[gids[0]] = types
            if next_enclosing == enclosing_gid and len(gids) == 1 and not raw[gids[0]].get("_callable_class"):
                record_span(gids[0], node.end_point[0] + 1)
                next_enclosing = gids[0]
        elif recoverable and ntype == "call_expression":
            fn = node.child_by_field_name("function")
            if fn is not None and fn.type == "identifier":
                callee = text(fn)
                if callee in recoverable:
                    recovered.append((enclosing_gid, imported.get(callee, callee), fn.start_point[0] + 1))
        elif recoverable and ntype == "new_expression":
            ctor = node.child_by_field_name("constructor")
            if ctor is not None and ctor.type in ("identifier", "type_identifier"):
                callee = text(ctor)
                if callee in recoverable:
                    recovered.append((enclosing_gid, imported.get(callee, callee), ctor.start_point[0] + 1))

        child_decl_line = node.start_point[0] + 1 if ntype in ("export_statement", "lexical_declaration", "variable_declaration") else None
        for child in node.children:
            visit(child, next_enclosing, child_decl_line)

    visit(tree.root_node, None)
    return out, span_ends, recovered, import_aliases, syntax_error_line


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
    """Tên cục bộ của mô-đun Python → đường dẫn mô-đun (`import a.b as m` → m: a.b).

    Chỉ nhận tên viết thường (quy ước mô-đun); `from pkg import Class` không bị đổi thành `pkg.Class`.
    """
    out: dict[str, str] = {}
    if tree is not None:
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for item in node.names:
                    if item.asname and item.asname[:1].islower():
                        out[item.asname] = item.name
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
            if alias and alias[:1].islower():
                out[alias] = module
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

    __slots__ = ("start", "end", "kind", "names", "parent", "depth")

    def __init__(self, start: int, end: int, kind: str, parent: "_Scope | None") -> None:
        self.start, self.end, self.kind, self.parent = start, end, kind, parent
        self.names: dict[str, int] = {}
        self.depth = 0 if parent is None else parent.depth + 1

    def bind(self, name: str, line: int) -> None:
        self.names[name] = min(self.names.get(name, line), line)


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

    def _innermost(self, line: int) -> _Scope | None:
        best = None
        for scope in self._scopes:
            if scope.start <= line <= scope.end and (best is None or scope.depth > best.depth):
                best = scope
        return best


def _alias_passed_params(tree: ast.AST, aliases: dict[str, str]) -> set[tuple[int, str]]:
    """(dòng def, tên tham số) được truyền chính bí danh mô-đun ở một lời gọi trong tệp.

    `def _write(gx)` rồi `_write(..., gx)` với `gx` là bí danh mô-đun: tham số đó không che
    lời gọi `gx.to_*()` bên trong `_write` (MIN-41b N1). Tham số không được truyền bí danh
    vẫn che như cũ (`test_param_shadow`).
    """
    defs: dict[str, list[ast.FunctionDef | ast.AsyncFunctionDef]] = {}
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            defs.setdefault(node.name, []).append(node)
    out: set[tuple[int, str]] = set()
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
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
    last = max((getattr(node, "end_lineno", None) or getattr(node, "lineno", 1) for node in ast.walk(tree)), default=1)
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
                    scope.bind(child.name, line)  # def/class đặt tên vào scope ngoài
                visit(child, inner, line)
                continue
            elif isinstance(child, ast.Name) and isinstance(child.ctx, (ast.Store, ast.Del)):
                scope.bind(child.id, child.lineno)
            elif isinstance(child, ast.arg):
                # Tham số nhận chính bí danh mô-đun ở lời gọi trong tệp thì không che bí danh đó.
                if (def_line, child.arg) not in alias_params:
                    scope.bind(child.arg, getattr(child, "lineno", scope.start))
            elif isinstance(child, ast.ExceptHandler) and child.name:
                scope.bind(child.name, child.lineno)
            elif isinstance(child, (ast.Global, ast.Nonlocal)):
                for name in child.names:  # `global x` rồi gán: tên nằm ở module
                    module.bind(name, child.lineno)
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
    by_line: dict[int, list[str]] = {}
    for gid, node in raw.items():
        line = _line(node.get("source_location"))
        if line:
            by_line.setdefault(line, []).append(gid)

    def text(node) -> str:
        return source[node.start_byte:node.end_byte].decode("utf-8", "replace")

    imported = _py_imported_bindings(tree.root_node, text)
    local_names = {_plain_name(raw, gid) for gid in raw if gid not in parent_class}
    recoverable = {name for name in (*imported, *local_names) if name in _LANGUAGE_BUILTIN_GLOBALS}

    def type_name(node) -> str | None:
        """`Repo` / `mod.Repo` → `Repo`; `list[Repo]`, `Repo | None`, `None` → None (không đoán)."""
        if node is None:
            return None
        if node.type == "identifier":
            return text(node)
        if node.type == "attribute":
            attr = node.child_by_field_name("attribute")
            return text(attr) if attr is not None else None
        if node.type == "type" and len(node.named_children) == 1:
            return type_name(node.named_children[0])  # `(type (identifier))` của grammar Python
        return None

    def self_attr(node) -> str | None:
        if node is None or node.type != "attribute":
            return None
        obj, attr = node.child_by_field_name("object"), node.child_by_field_name("attribute")
        if obj is not None and obj.type == "identifier" and text(obj) == "self" and attr is not None:
            return text(attr)
        return None

    def fields_of(body) -> dict[str, str]:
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

        def scan(node) -> None:
            stack = [node]
            while stack:
                current = stack.pop()
                if current is None:
                    continue
                if current.type == "assignment":
                    attr = self_attr(current.child_by_field_name("left"))
                    if attr:
                        annotation = current.child_by_field_name("type")
                        right = current.child_by_field_name("right")
                        if annotation is not None:
                            add(attr, type_name(annotation))
                        elif right is not None and right.type == "call":
                            add(attr, type_name(right.child_by_field_name("function")))
                        elif right is not None and right.type == "identifier":
                            add(attr, local.get(text(right)))
                stack.extend(current.children)

        for member in body.named_children:
            if member.type == "expression_statement":
                for stmt in member.named_children:
                    if stmt.type == "assignment" and stmt.child_by_field_name("type") is not None:
                        left = stmt.child_by_field_name("left")
                        if left is not None and left.type == "identifier":
                            add(text(left), type_name(stmt.child_by_field_name("type")))
                continue
            if member.type != "function_definition":
                continue
            params = member.child_by_field_name("parameters")
            local: dict[str, str] = {}
            for param in params.named_children if params is not None else ():
                name = param.child_by_field_name("name")
                if name is None and param.type == "typed_parameter":
                    name = next((c for c in param.named_children if c.type == "identifier"), None)
                annotation = param.child_by_field_name("type")
                if name is not None and annotation is not None and text(name) != "self":
                    local[text(name)] = type_name(annotation)
            scan(member.child_by_field_name("body"))
        return fields

    out: dict[str, dict[str, str]] = {}
    span_ends: dict[str, int] = {}
    recovered: list[tuple[str | None, str, int]] = []

    def visit(node, enclosing_gid: str | None, deco_line: int | None = None) -> None:
        ntype = node.type
        if ntype == "decorated_definition":
            definition = node.child_by_field_name("definition")
            if definition is not None:
                visit(definition, enclosing_gid, node.start_point[0] + 1)
            return
        next_enclosing = enclosing_gid
        if ntype == "class_definition":
            name, body = node.child_by_field_name("name"), node.child_by_field_name("body")
            cls_name = text(name) if name is not None else None
            gid = _match_raw_gid(raw, by_line, node.start_point[0] + 1, cls_name, want_class=True, alt_start=deco_line)
            if gid is not None:
                span_ends[gid] = max(span_ends.get(gid, 0), node.end_point[0] + 1)
                next_enclosing = gid
                if body is not None:
                    fields = fields_of(body)
                    if fields:
                        out[gid] = fields
        elif ntype == "function_definition":
            name = node.child_by_field_name("name")
            fn_name = text(name) if name is not None else None
            gid = _match_raw_gid(raw, by_line, node.start_point[0] + 1, fn_name, want_class=False, alt_start=deco_line)
            if gid is not None:
                span_ends[gid] = max(span_ends.get(gid, 0), node.end_point[0] + 1)
                next_enclosing = gid
        elif recoverable and ntype == "call":
            fn = node.child_by_field_name("function")
            if fn is not None and fn.type == "identifier":
                callee = text(fn)
                if callee in recoverable:
                    recovered.append((enclosing_gid, imported.get(callee, callee), fn.start_point[0] + 1))

        for child in node.children:
            visit(child, next_enclosing)

    visit(tree.root_node, None)
    return out, span_ends, recovered, syntax_error_line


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
