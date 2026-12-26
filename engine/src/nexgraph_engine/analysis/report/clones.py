"""Phát hiện cụm mã trùng cấu trúc AST (Type-1/2/3 clones) trên đồ thị NexGraph (`G035 F09`).

Chỉ đọc `graph.db` + mã nguồn qua `core.paths` / `SourcePolicy`, dùng `indexing.ts_runtime` (và
Tree-sitter grammar sẵn có) để chuẩn hóa cây AST (alpha-renaming biến/tham số, tách biệt trùng hệt
`exact=True, similarity=1.0` với tương tự `exact=False, similarity < 1.0`).
Tuyệt đối không import `verify`, `prs`, `query`, `changes`, `arch`.
"""
from __future__ import annotations

import hashlib
import logging
import posixpath
import sqlite3
from collections import Counter, defaultdict
from collections.abc import Callable
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_bytes
from nexgraph_engine.indexing.ts_runtime import SUPPORTED_LANGUAGES as _TS_CORE_LANGS
from nexgraph_engine.indexing.ts_runtime import get_parser as _get_core_parser

logger = logging.getLogger(__name__)

_MAX_CLONE_FILE_BYTES = 2 * 1024 * 1024
_DEFAULT_MIN_TOKENS = 10
_DEFAULT_MIN_SIMILARITY = 0.78
_MAX_SNIPPET_CHARS = 400
_MAX_SNIPPET_LINES = 8

_EXT_LANG_FALLBACK: dict[str, str] = {
    ".py": "python",
    ".pyi": "python",
    ".ts": "typescript",
    ".mts": "typescript",
    ".cts": "typescript",
    ".tsx": "tsx",
    ".js": "javascript",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".jsx": "jsx",
    ".go": "go",
    ".rs": "rust",
    ".java": "java",
    ".c": "c",
    ".h": "c",
    ".cpp": "cpp",
    ".cc": "cpp",
    ".cxx": "cpp",
    ".hpp": "cpp",
    ".cs": "csharp",
    ".dart": "dart",
    ".kt": "kotlin",
    ".kts": "kotlin",
    ".php": "php",
    ".rb": "ruby",
    ".swift": "swift",
    ".scala": "scala",
}

_FUNCTION_NODE_TYPES: frozenset[str] = frozenset({
    "function_definition",
    "async_function_definition",
    "function_declaration",
    "generator_function_declaration",
    "method_definition",
    "method_declaration",
    "constructor_declaration",
    "function_item",
    "func_literal",
    "function_expression",
    "arrow_function",
    "local_function_statement",
    "function_signature",
    "method_signature",
    "function_body",
})

_IDENT_NODE_TYPES: frozenset[str] = frozenset({
    "identifier",
    "type_identifier",
    "simple_identifier",
})

_PROPERTY_NODE_TYPES: frozenset[str] = frozenset({
    "field_identifier",
    "property_identifier",
})

_NUMBER_NODE_TYPES: frozenset[str] = frozenset({
    "integer",
    "float",
    "number",
    "number_literal",
    "integer_literal",
    "float_literal",
    "decimal_integer_literal",
    "decimal_floating_point_literal",
})

_STRING_NODE_TYPES: frozenset[str] = frozenset({
    "string",
    "string_literal",
    "string_content",
    "interpreted_string_literal",
    "raw_string_literal",
    "template_string",
    "char_literal",
    "character_literal",
})

_SKIP_NODE_TYPES: frozenset[str] = frozenset({"comment", "line_comment", "block_comment"})


@dataclass(frozen=True)
class _FunctionFingerprint:
    node_id: str
    label: str
    kind: str
    file: str
    line_start: int
    line_end: int
    exact_hash: str
    shape_hash: str
    exact_tokens: tuple[str, ...]
    shape_tokens: tuple[str, ...]
    token_count: int
    snippet_preview: str


def _resolve_lang(language: str | None, rel_path: str) -> str | None:
    ext = posixpath.splitext(rel_path)[1].lower()
    if ext in _EXT_LANG_FALLBACK:
        return _EXT_LANG_FALLBACK[ext]
    if not language:
        return None
    low = language.strip().lower()
    if low == "c_sharp":
        return "csharp"
    if low in _TS_CORE_LANGS or low in {"dart", "kotlin", "php", "ruby", "swift", "scala"}:
        return low
    return None


@lru_cache(maxsize=8)
def _get_fallback_parser(lang_key: str) -> tuple[Any | None, str | None]:
    try:
        from tree_sitter import Language, Parser

        if lang_key == "dart":
            import tree_sitter_dart
            return Parser(Language(tree_sitter_dart.language())), None
        if lang_key == "kotlin":
            import tree_sitter_kotlin
            return Parser(Language(tree_sitter_kotlin.language())), None
        if lang_key == "php":
            import tree_sitter_php
            return Parser(Language(tree_sitter_php.language_php())), None
        if lang_key == "ruby":
            import tree_sitter_ruby
            return Parser(Language(tree_sitter_ruby.language())), None
        if lang_key == "swift":
            import tree_sitter_swift
            return Parser(Language(tree_sitter_swift.language())), None
        if lang_key == "scala":
            import tree_sitter_scala
            return Parser(Language(tree_sitter_scala.language())), None
    except Exception as exc:
        logger.warning("Không khởi tạo được tree-sitter parser dự phòng cho %s: %s", lang_key, exc, exc_info=True)
        return None, f"tree-sitter parser cho '{lang_key}' không khả dụng ({type(exc).__name__})"
    return None, f"tree-sitter parser cho '{lang_key}' không khả dụng"


def _parse_tree_with_error(lang_key: str, raw: bytes) -> tuple[Any | None, dict[str, str] | None]:
    try:
        if lang_key in _TS_CORE_LANGS:
            return _get_core_parser(lang_key).parse(raw), None
        parser, err = _get_fallback_parser(lang_key)
        if parser is not None:
            return parser.parse(raw), None
        logger.warning("Tree-sitter parser không khả dụng cho %s: %s", lang_key, err)
        return None, {
            "code": "parser_unavailable",
            "language": lang_key,
            "message": err or f"tree-sitter parser cho '{lang_key}' không khả dụng",
        }
    except Exception as exc:
        logger.warning("Lỗi phân tích AST tree-sitter cho %s: %s", lang_key, exc, exc_info=True)
        return None, {
            "code": "parser_unavailable",
            "language": lang_key,
            "message": f"Không parse được AST bằng tree-sitter ({lang_key}): {type(exc).__name__}",
        }


def _parse_tree(lang_key: str, raw: bytes) -> Any | None:
    tree, _ = _parse_tree_with_error(lang_key, raw)
    return tree


def _read_clone_file(
    root: Path,
    rel_path: str,
    source: SourcePolicy | None,
) -> tuple[bytes | None, dict[str, str] | None, bool]:
    try:
        if source is not None:
            resolved = source.resolve(rel_path)
            if not resolved.is_file():
                logger.warning("Bỏ qua tệp không tồn tại khi quét clone: %s", rel_path)
                return None, {"file": rel_path, "reason": "file_not_found", "stage": "clones"}, False
            if resolved.stat().st_size > _MAX_CLONE_FILE_BYTES:
                logger.warning("Bỏ qua tệp quá lớn (>%dB) khi quét clone: %s", _MAX_CLONE_FILE_BYTES, rel_path)
                return None, {"file": rel_path, "reason": "file_too_large", "stage": "clones"}, False
            return source.read(rel_path, resolved), None, False
        _, data = read_contained_bytes(root, rel_path, max_bytes=_MAX_CLONE_FILE_BYTES)
        return data, None, False
    except ApiError as exc:
        if exc.code == "protected_source":
            return None, None, True
        logger.warning("Không đọc được tệp khi quét clone %s (%s): %s", rel_path, exc.code, exc.message)
        return None, {"file": rel_path, "reason": exc.code, "stage": "clones"}, False
    except FileTooLargeError:
        logger.warning("Bỏ qua tệp quá lớn (>%dB) khi quét clone: %s", _MAX_CLONE_FILE_BYTES, rel_path)
        return None, {"file": rel_path, "reason": "file_too_large", "stage": "clones"}, False
    except FileNotFoundError:
        logger.warning("Bỏ qua tệp không tồn tại khi quét clone: %s", rel_path)
        return None, {"file": rel_path, "reason": "file_not_found", "stage": "clones"}, False
    except (UnsafeProjectPathError, OSError, Exception) as exc:
        logger.warning("Không đọc được tệp khi quét clone %s: %s", rel_path, exc, exc_info=True)
        return None, {"file": rel_path, "reason": type(exc).__name__, "stage": "clones"}, False


def _safe_read_file(root: Path, rel_path: str, source: SourcePolicy | None) -> bytes | None:
    data, _, _ = _read_clone_file(root, rel_path, source)
    return data


def _snippet_preview(raw: bytes, start_line: int, end_line: int) -> str:
    lines = raw.decode("utf-8-sig", errors="replace").splitlines()
    lo = max(0, start_line - 1)
    hi = min(len(lines), end_line, lo + _MAX_SNIPPET_LINES)
    text = "\n".join(lines[lo:hi])
    if len(text) > _MAX_SNIPPET_CHARS:
        return text[: _MAX_SNIPPET_CHARS - 3] + "..."
    return text


def _collect_ast_function_nodes(root_node: Any) -> list[tuple[int, int, Any]]:
    found: list[tuple[int, int, Any]] = []
    stack = [root_node]
    while stack:
        node = stack.pop()
        if node.type in _FUNCTION_NODE_TYPES:
            # Trong tree-sitter-dart, `function_signature`/`method_signature` và `function_body` là hai anh em liền kề.
            # Bỏ qua `function_body` đứng sau signature vì `_normalize_subtree` ghép cả signature + body vào cùng nút.
            prev_sib = getattr(node, "prev_named_sibling", None)
            if node.type == "function_body" and prev_sib is not None and prev_sib.type in ("function_signature", "method_signature"):
                continue
            ls = int(node.start_point[0]) + 1
            next_sib = getattr(node, "next_named_sibling", None)
            if node.type in ("function_signature", "method_signature") and next_sib is not None and next_sib.type == "function_body":
                le = int(next_sib.end_point[0]) + 1
            else:
                le = int(node.end_point[0]) + 1
            found.append((ls, le, node))
            # Nếu `method_signature` bọc `function_signature` bên trong, không đẩy trùng con signature nữa
            if node.type == "method_signature":
                continue
        children = getattr(node, "children", ())
        if children:
            stack.extend(reversed(children))
    return found


def _match_ast_node(
    ast_fns: list[tuple[int, int, Any]],
    raw: bytes,
    label: str,
    line_start: int | None,
    line_end: int | None,
) -> Any | None:
    if not ast_fns or line_start is None:
        return None
    clean_label = label.removesuffix("()").strip()
    exact_line = [node for ls, _le, node in ast_fns if ls == line_start]
    if exact_line:
        return exact_line[0]
    near = []
    for ls, le, node in ast_fns:
        if abs(ls - line_start) <= 2:
            name_node = node.child_by_field_name("name")
            n_text = raw[name_node.start_byte:name_node.end_byte].decode("utf-8", errors="replace") if name_node else ""
            if not n_text or n_text == clean_label:
                near.append((abs(ls - line_start), le, node))
    if near:
        near.sort(key=lambda item: (item[0], item[1]))
        return near[0][2]
    if line_end is not None:
        spanning = [node for ls, le, node in ast_fns if ls <= line_start <= le + 2]
        if spanning:
            return spanning[0]
    return None


def _is_member_or_callee_ident(node: Any) -> str | None:
    """Phân biệt tên thuộc tính/phương thức/hàm được gọi khỏi biến cục bộ để không alpha-rename nhầm."""
    parent = getattr(node, "parent", None)
    if parent is None:
        return None
    ptype = parent.type
    span = (node.start_byte, node.end_byte)

    def _same(field_name: str) -> bool:
        ch = parent.child_by_field_name(field_name)
        return ch is not None and (ch.start_byte, ch.end_byte) == span

    if ptype == "attribute" and _same("attribute"):
        return "PROP"
    if ptype == "member_expression" and _same("property"):
        return "PROP"
    if ptype in ("selector_expression", "field_expression") and _same("field"):
        return "PROP"
    if ptype in ("member_access_expression", "field_access") and _same("name"):
        return "PROP"
    if ptype == "method_invocation" and _same("name"):
        return "PROP"
    if ptype in ("unconditional_assignable_selector", "conditional_assignable_selector"):
        return "PROP"
    if ptype in ("call", "call_expression", "invocation_expression") and _same("function"):
        return "CALL"
    return None


def _own_function_name_span(fn_node: Any) -> tuple[int, int] | None:
    name_child = fn_node.child_by_field_name("name")
    if name_child is not None:
        return (name_child.start_byte, name_child.end_byte)
    if fn_node.type == "method_signature":
        for ch in getattr(fn_node, "named_children", ()):
            inner_name = ch.child_by_field_name("name")
            if inner_name is not None:
                return (inner_name.start_byte, inner_name.end_byte)
    return None


def _normalize_subtree(fn_node: Any, raw: bytes) -> tuple[tuple[str, ...], tuple[str, ...]]:
    """Chuẩn hóa cây AST con bằng alpha-renaming biến cục bộ & tách biểu diễn exact vs shape."""
    own_name_span = _own_function_name_span(fn_node)

    ident_map: dict[str, str] = {}
    exact_tokens: list[str] = []
    shape_tokens: list[str] = []

    def _visit(node: Any) -> None:
        ntype = node.type
        if ntype in _SKIP_NODE_TYPES:
            return
        if own_name_span is not None and (node.start_byte, node.end_byte) == own_name_span:
            exact_tokens.append("$FN_NAME")
            shape_tokens.append("$FN_NAME")
            return
        if ntype in _PROPERTY_NODE_TYPES:
            text = raw[node.start_byte:node.end_byte].decode("utf-8", errors="replace").strip()
            tok = f"PROP:{text}"
            exact_tokens.append(tok)
            shape_tokens.append(tok)
            return
        if ntype in _IDENT_NODE_TYPES:
            text = raw[node.start_byte:node.end_byte].decode("utf-8", errors="replace").strip()
            fixed_role = _is_member_or_callee_ident(node)
            if fixed_role is not None:
                tok = f"{fixed_role}:{text}"
                exact_tokens.append(tok)
                shape_tokens.append(tok)
                return
            alias = ident_map.get(text)
            if alias is None:
                alias = f"$ID_{len(ident_map)}"
                ident_map[text] = alias
            exact_tokens.append(alias)
            shape_tokens.append(alias)
            return
        if ntype in _NUMBER_NODE_TYPES:
            lit = raw[node.start_byte:node.end_byte].decode("utf-8", errors="replace").strip()
            exact_tokens.append(f"NUM:{lit}")
            shape_tokens.append("$NUM")
            return
        if ntype in _STRING_NODE_TYPES:
            lit = raw[node.start_byte:node.end_byte].decode("utf-8", errors="replace").strip()
            exact_tokens.append(f"STR:{lit}")
            shape_tokens.append("$STR")
            return

        children = getattr(node, "children", ())
        if not children:
            if getattr(node, "is_named", False):
                exact_tokens.append(ntype)
                shape_tokens.append(ntype)
            else:
                op = raw[node.start_byte:node.end_byte].decode("utf-8", errors="replace").strip()
                if op and op not in {";", "{", "}"}:
                    exact_tokens.append(f"OP:{op}")
                    shape_tokens.append(f"OP:{op}")
            return

        exact_tokens.append(f"({ntype}")
        shape_tokens.append(f"({ntype}")
        for child in children:
            _visit(child)
        exact_tokens.append(f"){ntype}")
        shape_tokens.append(f"){ntype}")

    _visit(fn_node)
    # Trong tree-sitter-dart, `function_signature` / `method_signature` và `function_body` là hai sibling.
    if fn_node.type in ("function_signature", "method_signature"):
        next_sib = getattr(fn_node, "next_named_sibling", None)
        if next_sib is not None and next_sib.type == "function_body":
            _visit(next_sib)
    return tuple(exact_tokens), tuple(shape_tokens)


def _token_dice_similarity(tokens_a: tuple[str, ...], tokens_b: tuple[str, ...]) -> float:
    if not tokens_a or not tokens_b:
        return 0.0
    if tokens_a == tokens_b:
        return 1.0
    ca = Counter(tokens_a)
    cb = Counter(tokens_b)
    overlap = sum((ca & cb).values())
    return (2.0 * overlap) / (len(tokens_a) + len(tokens_b))


def compare_ast_snippets(code_a: str, code_b: str, language: str) -> dict[str, Any]:
    """So sánh trực tiếp 2 đoạn mã ở mức AST đã chuẩn hóa; trả `similarity`, `exact`, và 2 `ast_hash`."""
    lang_key = _resolve_lang(language, f"snippet.{language}") or language.strip().lower()
    raw_a = code_a.encode("utf-8", errors="replace")
    raw_b = code_b.encode("utf-8", errors="replace")
    tree_a, err_a = _parse_tree_with_error(lang_key, raw_a)
    tree_b, err_b = _parse_tree_with_error(lang_key, raw_b)
    if tree_a is None or tree_b is None:
        warnings: list[dict[str, str]] = []
        if err_a is not None:
            warnings.append(err_a)
        if err_b is not None and err_b != err_a:
            warnings.append(err_b)
        return {
            "comparable": False,
            "similarity": 0.0,
            "exact": False,
            "ast_hash_a": None,
            "ast_hash_b": None,
            "warnings": warnings,
        }
    fns_a = _collect_ast_function_nodes(tree_a.root_node)
    fns_b = _collect_ast_function_nodes(tree_b.root_node)
    node_a = fns_a[0][2] if fns_a else tree_a.root_node
    node_b = fns_b[0][2] if fns_b else tree_b.root_node
    ex_a, sh_a = _normalize_subtree(node_a, raw_a)
    ex_b, sh_b = _normalize_subtree(node_b, raw_b)
    hash_a = hashlib.sha256("\x1f".join(ex_a).encode("utf-8")).hexdigest()
    hash_b = hashlib.sha256("\x1f".join(ex_b).encode("utf-8")).hexdigest()
    exact = ex_a == ex_b
    if exact:
        sim = 1.0
    else:
        sim_exact = _token_dice_similarity(ex_a, ex_b)
        sim_shape = _token_dice_similarity(sh_a, sh_b)
        sim = min(0.99, round(max(sim_exact, sim_shape * 0.95), 4))
    return {
        "comparable": True,
        "similarity": sim,
        "exact": exact,
        "ast_hash_a": hash_a,
        "ast_hash_b": hash_b,
        "token_count_a": len(ex_a),
        "token_count_b": len(ex_b),
    }


def _extract_fingerprints(
    conn: sqlite3.Connection,
    root: Path,
    *,
    source: SourcePolicy | None,
    keep_file: Callable[[str], bool] | None,
    include_tests: bool,
    min_tokens: int,
) -> tuple[list[_FunctionFingerprint], list[dict[str, Any]], list[dict[str, Any]]]:
    rows = conn.execute(
        "SELECT n.id_nut, n.nhan, n.loai_nut, t.duong_dan_tuong_doi, t.ngon_ngu,"
        " n.dong_bat_dau, n.dong_ket_thuc, n.la_kiem_thu"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.loai_nut IN ('function', 'method') AND t.duong_dan_tuong_doi <> ?"
        " ORDER BY t.duong_dan_tuong_doi, n.dong_bat_dau, n.id_nut",
        (EXTERNAL_FILE,),
    ).fetchall()

    by_file: dict[str, tuple[str | None, list[tuple[str, str, str, int | None, int | None]]]] = {}
    for nid, label, kind, rel, lang, ls, le, is_test in rows:
        rel_s = str(rel)
        if not include_tests and is_test:
            continue
        if source is not None and not source.allows(rel_s):
            continue
        if keep_file is not None and not keep_file(rel_s):
            continue
        if rel_s not in by_file:
            by_file[rel_s] = (str(lang) if lang else None, [])
        by_file[rel_s][1].append((str(nid), str(label), str(kind), ls, le))

    resolved_root = Path(root).resolve()
    fingerprints: list[_FunctionFingerprint] = []
    warnings: list[dict[str, Any]] = []
    skipped_files: list[dict[str, Any]] = []

    for rel_s, (lang, symbols) in sorted(by_file.items()):
        lang_key = _resolve_lang(lang, rel_s)
        if lang_key is None:
            continue
        raw, read_skip, is_policy = _read_clone_file(resolved_root, rel_s, source)
        if raw is None:
            if not is_policy and read_skip is not None:
                skipped_files.append(read_skip)
                warnings.append({
                    "code": "file_read_error",
                    "file": rel_s,
                    "reason": read_skip["reason"],
                    "message": f"Không đọc được tệp khi quét clone: {rel_s} ({read_skip['reason']})",
                })
            continue
        tree, parse_err = _parse_tree_with_error(lang_key, raw)
        if tree is None:
            if parse_err is not None:
                skipped_files.append({
                    "file": rel_s,
                    "reason": parse_err["code"],
                    "stage": "clones",
                })
                warnings.append({
                    **parse_err,
                    "file": rel_s,
                })
            continue
        ast_fns = _collect_ast_function_nodes(tree.root_node)
        if not ast_fns:
            continue

        for nid, label, kind, ls, le in symbols:
            matched = _match_ast_node(ast_fns, raw, label, ls, le)
            if matched is None:
                continue
            exact_toks, shape_toks = _normalize_subtree(matched, raw)
            if len(exact_toks) < min_tokens:
                continue
            eff_ls = ls if ls is not None else int(matched.start_point[0]) + 1
            eff_le = le if le is not None else int(matched.end_point[0]) + 1
            exact_hash = hashlib.sha256("\x1f".join(exact_toks).encode("utf-8")).hexdigest()
            shape_hash = hashlib.sha256("\x1f".join(shape_toks).encode("utf-8")).hexdigest()
            fingerprints.append(
                _FunctionFingerprint(
                    node_id=nid,
                    label=label,
                    kind=kind,
                    file=rel_s,
                    line_start=eff_ls,
                    line_end=eff_le,
                    exact_hash=exact_hash,
                    shape_hash=shape_hash,
                    exact_tokens=exact_toks,
                    shape_tokens=shape_toks,
                    token_count=len(exact_toks),
                    snippet_preview=_snippet_preview(raw, eff_ls, eff_le),
                )
            )
    return fingerprints, warnings, skipped_files


def _member_payload(fp: _FunctionFingerprint) -> dict[str, Any]:
    return {
        "node_id": fp.node_id,
        "label": fp.label,
        "kind": fp.kind,
        "file": fp.file,
        "line_start": fp.line_start,
        "line_end": fp.line_end,
        "ast_hash": fp.exact_hash,
        "snippet_preview": fp.snippet_preview,
    }


def detect_ast_clones_report(
    conn: sqlite3.Connection,
    root: Path | None,
    *,
    min_tokens: int = _DEFAULT_MIN_TOKENS,
    min_similarity: float = _DEFAULT_MIN_SIMILARITY,
    limit: int = 50,
    source: SourcePolicy | None = None,
    keep_file: Callable[[str], bool] | None = None,
    include_tests: bool = False,
) -> dict[str, Any]:
    """Phát hiện các cụm clone AST kèm cảnh báo `warnings`/`scan_warnings` và `skipped_files`."""
    if root is None:
        return {"clusters": [], "warnings": [], "scan_warnings": [], "skipped_files": []}
    fps, warnings, skipped_files = _extract_fingerprints(
        conn,
        root,
        source=source,
        keep_file=keep_file,
        include_tests=include_tests,
        min_tokens=max(4, min_tokens),
    )
    if len(fps) < 2:
        return {
            "clusters": [],
            "warnings": warnings,
            "scan_warnings": warnings,
            "skipped_files": skipped_files,
        }

    clusters: list[dict[str, Any]] = []
    assigned: set[str] = set()

    # 1. Cụm trùng hệt (`exact=True`, `similarity=1.0`, khác tên nhưng cấu trúc + literal giống hệt)
    by_exact: dict[str, list[_FunctionFingerprint]] = defaultdict(list)
    for fp in fps:
        by_exact[fp.exact_hash].append(fp)

    for exact_hash, group in sorted(by_exact.items(), key=lambda kv: (-len(kv[1]), kv[0])):
        if len(group) < 2:
            continue
        for fp in group:
            assigned.add(fp.node_id)
        clusters.append({
            "cluster_id": f"clone-exact-{exact_hash[:12]}",
            "similarity": 1.0,
            "exact": True,
            "normalized_hash": exact_hash,
            "token_count": group[0].token_count,
            "members": [_member_payload(fp) for fp in group],
        })

    # 2. Cụm tương tự cùng hình dạng (`shape_hash` trùng nhưng khác hằng số/literal -> Type-2 clone)
    remaining = [fp for fp in fps if fp.node_id not in assigned]
    by_shape: dict[str, list[_FunctionFingerprint]] = defaultdict(list)
    for fp in remaining:
        by_shape[fp.shape_hash].append(fp)

    for shape_hash, group in sorted(by_shape.items(), key=lambda kv: (-len(kv[1]), kv[0])):
        if len(group) < 2:
            continue
        pair_sims = [
            _token_dice_similarity(group[0].exact_tokens, other.exact_tokens)
            for other in group[1:]
        ]
        sim = min(0.99, round(sum(pair_sims) / len(pair_sims), 4))
        for fp in group:
            assigned.add(fp.node_id)
        clusters.append({
            "cluster_id": f"clone-similar-{shape_hash[:12]}",
            "similarity": sim,
            "exact": False,
            "normalized_hash": shape_hash,
            "token_count": group[0].token_count,
            "members": [_member_payload(fp) for fp in group],
        })

    # 3. Cụm tương tự gần (Type-3): so theo cặp các hàm còn lại có độ dài token tương đương
    leftovers = [fp for fp in fps if fp.node_id not in assigned]
    if len(leftovers) >= 2 and len(leftovers) <= 400:
        for idx, anchor in enumerate(leftovers):
            if anchor.node_id in assigned:
                continue
            group = [anchor]
            sims: list[float] = []
            for other in leftovers[idx + 1:]:
                if other.node_id in assigned:
                    continue
                ratio = min(anchor.token_count, other.token_count) / max(anchor.token_count, other.token_count)
                if ratio < min_similarity:
                    continue
                sim = max(
                    _token_dice_similarity(anchor.exact_tokens, other.exact_tokens),
                    _token_dice_similarity(anchor.shape_tokens, other.shape_tokens) * 0.95,
                )
                if sim >= min_similarity:
                    group.append(other)
                    sims.append(sim)
            if len(group) >= 2:
                for fp in group:
                    assigned.add(fp.node_id)
                avg_sim = min(0.99, round(sum(sims) / len(sims), 4))
                clusters.append({
                    "cluster_id": f"clone-near-{anchor.shape_hash[:12]}",
                    "similarity": avg_sim,
                    "exact": False,
                    "normalized_hash": anchor.shape_hash,
                    "token_count": anchor.token_count,
                    "members": [_member_payload(fp) for fp in group],
                })

    clusters.sort(key=lambda c: (-float(c["similarity"]), -len(c["members"]), str(c["cluster_id"])))
    return {
        "clusters": clusters[: max(1, limit)],
        "warnings": warnings,
        "scan_warnings": warnings,
        "skipped_files": skipped_files,
    }


def detect_ast_clones(
    conn: sqlite3.Connection,
    root: Path | None,
    *,
    min_tokens: int = _DEFAULT_MIN_TOKENS,
    min_similarity: float = _DEFAULT_MIN_SIMILARITY,
    limit: int = 50,
    source: SourcePolicy | None = None,
    keep_file: Callable[[str], bool] | None = None,
    include_tests: bool = False,
) -> list[dict[str, Any]]:
    """Phát hiện các cụm clone AST (`exact` và tương tự gần) kèm vị trí, độ giống và AST hash."""
    report = detect_ast_clones_report(
        conn,
        root,
        min_tokens=min_tokens,
        min_similarity=min_similarity,
        limit=limit,
        source=source,
        keep_file=keep_file,
        include_tests=include_tests,
    )
    return list(report["clusters"])
