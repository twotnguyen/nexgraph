"""W3.4 — Phân tích thứ tự thực thi & ngữ cảnh điều khiển của cạnh CALLS (clean-room Apache-2.0).

Duyệt cây AST Tree-sitter theo chuỗi nút tổ tiên cho Python, TypeScript/JavaScript, Dart và C#
(các ngữ pháp khác lùi êm về `None`) để điền hai cột lược đồ v10 trên bảng `canh`:
- `thu_tu_goi` (`call_order`): `0, 1, 2, ...` theo thứ tự mã nguồn từng hàm/phương thức gọi.
- `nhan_dieu_khien` (`control_label`): `'await'`, `'maybe'`, `'loop'`, `'await_loop'`,
  `'maybe_loop'` hoặc `None`.
"""
from __future__ import annotations

import logging
from collections import defaultdict
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, replace
from functools import lru_cache
from pathlib import Path
from typing import Any

from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, Node

logger = logging.getLogger(__name__)

CONTROL_LABELS = frozenset({"await", "maybe", "loop", "await_loop", "maybe_loop"})
SUPPORTED_LANGUAGES = frozenset({"python", "typescript", "tsx", "javascript", "jsx", "dart", "csharp", "c_sharp"})

_CALLABLE_BOUNDARIES = frozenset({
    "function_definition",
    "decorated_definition",
    "lambda",
    "function_declaration",
    "generator_function_declaration",
    "method_definition",
    "function_expression",
    "generator_function",
    "arrow_function",
    "function_body",
    "method_signature",
    "method_declaration",
    "constructor_declaration",
    "local_function_statement",
    "anonymous_method_expression",
    "lambda_expression",
})

_AWAIT_TYPES = frozenset({"await", "await_expression"})
_AWAIT_BARRIER_TYPES = frozenset({"arguments", "argument_list", "argument_part", "argument"})
_CALL_NODE_TYPES = frozenset({
    "call",
    "call_expression",
    "new_expression",
    "invocation_expression",
    "object_creation_expression",
    "const_object_expression",
})
_UNCONDITIONAL_MAYBE_TYPES = frozenset({
    "try_statement",
    "except_clause",
    "catch_clause",
    "match_statement",
    "case_clause",
    "switch_statement",
    "switch_expression",
    "switch_case",
    "switch_section",
    "switch_expression_arm",
    "switch_statement_case",
    "switch_statement_default",
})
_FOR_LOOP_TYPES = frozenset({"for_statement", "for_in_statement", "foreach_statement"})
_UNCONDITIONAL_LOOP_TYPES = frozenset({
    "while_statement",
    "do_statement",
    "list_comprehension",
    "set_comprehension",
    "dictionary_comprehension",
    "generator_expression",
})


@dataclass(frozen=True)
class CallSite:
    """Một điểm gọi hàm/phương thức trong tệp nguồn kèm nhãn điều khiển AST."""

    line: int
    col: int
    start_byte: int
    callee_name: str
    control_label: str | None


@dataclass(frozen=True)
class CallSiteObservation:
    """Quan sát từng điểm gọi (`onFreeCallSite`) trước gộp cạnh, khoá `(revision, file, caller_id, start_byte)`."""

    revision: str
    file: str
    caller_id: str
    start_byte: int
    line: int
    col: int
    callee_name: str
    control_label: str | None

    @property
    def key(self) -> tuple[str, str, str, int]:
        return (self.revision, self.file, self.caller_id, self.start_byte)


@dataclass(frozen=True)
class _RawCallSite:
    node: Any
    line: int
    col: int
    start_byte: int
    callee_name: str


def combine_control_flags(*, is_await: bool, is_maybe: bool, is_loop: bool) -> str | None:
    """Gộp 3 cờ ngữ cảnh tổ tiên thành đúng 1 trong 5 nhãn v10 hợp lệ hoặc `None`."""
    if is_await and is_loop:
        return "await_loop"
    if is_maybe and is_loop:
        return "maybe_loop"
    if is_await:
        return "await"
    if is_maybe:
        return "maybe"
    if is_loop:
        return "loop"
    return None


def _grammar_family(language: str, rel_path: str = "") -> str | None:
    suffix = Path(rel_path).suffix.lower() if rel_path else ""
    if suffix in (".cshtml", ".razor"):
        return None
    lang = (language or "").strip().lower()
    if lang == "python" or (not lang and suffix in (".py", ".pyi")):
        return "python"
    if lang == "tsx" or (lang == "typescript" and suffix == ".tsx") or (not lang and suffix == ".tsx"):
        return "tsx"
    if lang == "typescript" or (not lang and suffix in (".ts", ".mts", ".cts")):
        return "typescript"
    if lang in ("javascript", "jsx") or (not lang and suffix in (".js", ".jsx", ".mjs", ".cjs")):
        return "javascript"
    if lang == "dart" or (not lang and suffix == ".dart"):
        return "dart"
    if lang in ("csharp", "c_sharp") or (not lang and suffix == ".cs"):
        return "csharp"
    return None


@lru_cache(maxsize=8)
def _get_parser(family: str) -> Any | None:
    """Khởi tạo lười bộ phân tích Tree-sitter theo họ ngôn ngữ; lỗi DLL/thiếu gói trả `None`."""
    try:
        from tree_sitter import Language, Parser

        if family == "python":
            import tree_sitter_python

            return Parser(Language(tree_sitter_python.language()))
        if family == "typescript":
            import tree_sitter_typescript

            return Parser(Language(tree_sitter_typescript.language_typescript()))
        if family == "tsx":
            import tree_sitter_typescript

            return Parser(Language(tree_sitter_typescript.language_tsx()))
        if family == "javascript":
            import tree_sitter_javascript

            return Parser(Language(tree_sitter_javascript.language()))
        if family == "dart":
            import tree_sitter_dart

            return Parser(Language(tree_sitter_dart.language()))
        if family == "csharp":
            import tree_sitter_c_sharp

            return Parser(Language(tree_sitter_c_sharp.language()))
    except (ImportError, OSError) as exc:
        logger.debug("Không nạp được grammar Tree-sitter cho %s: %s", family, exc)
    return None


def _text(node: Any, source: bytes) -> str:
    return source[node.start_byte:node.end_byte].decode("utf-8", "replace")


def _child_of_type(node: Any, *types: str) -> Any | None:
    return next((c for c in node.children if c.type in types), None)


def _has_argument_part(node: Any) -> bool:
    return any(c.type == "argument_part" for c in node.children)


def _cs_ident_name(node: Any | None, source: bytes) -> str:
    if node is None:
        return ""
    if node.type == "identifier":
        return _text(node, source)
    if node.type == "generic_name":
        ident = _child_of_type(node, "identifier")
        return _text(ident, source) if ident is not None else _text(node, source).split("<", 1)[0]
    if node.type == "qualified_name":
        right = node.child_by_field_name("name")
        return _cs_ident_name(right, source)
    return _text(node, source).strip()


def _py_call_site(node: Any, source: bytes) -> _RawCallSite:
    fn = node.child_by_field_name("function")
    callee = ""
    if fn is not None:
        if fn.type == "identifier":
            callee = _text(fn, source)
        elif fn.type == "attribute":
            attr = fn.child_by_field_name("attribute")
            callee = _text(attr, source) if attr is not None else ""
    return _RawCallSite(
        node=node,
        line=node.start_point[0] + 1,
        col=node.start_point[1],
        start_byte=node.start_byte,
        callee_name=callee,
    )


def _ts_call_site(node: Any, source: bytes) -> _RawCallSite:
    target = node.child_by_field_name("function" if node.type == "call_expression" else "constructor")
    while target is not None and target.type in ("parenthesized_expression", "non_null_expression"):
        target = next((c for c in target.children if c.is_named), None)
    callee = ""
    if target is not None:
        if target.type in ("identifier", "type_identifier"):
            callee = _text(target, source)
        elif target.type == "member_expression":
            prop = target.child_by_field_name("property")
            callee = _text(prop, source) if prop is not None else ""
    return _RawCallSite(
        node=node,
        line=node.start_point[0] + 1,
        col=node.start_point[1],
        start_byte=node.start_byte,
        callee_name=callee,
    )


def _dart_selector_site(node: Any, source: bytes) -> _RawCallSite:
    anchor = node.prev_sibling if node.prev_sibling is not None else node
    callee = ""
    cur = node.prev_sibling
    while cur is not None and cur.type == "selector" and _text(cur, source).strip() == "!":
        cur = cur.prev_sibling
    if cur is not None:
        if cur.type == "identifier":
            callee = _text(cur, source)
        elif cur.type == "selector":
            assignable = _child_of_type(cur, "unconditional_assignable_selector", "conditional_assignable_selector")
            ident = _child_of_type(assignable, "identifier") if assignable is not None else None
            if ident is not None:
                callee = _text(ident, source)
    return _RawCallSite(
        node=node,
        line=anchor.start_point[0] + 1,
        col=anchor.start_point[1],
        start_byte=anchor.start_byte,
        callee_name=callee,
    )


def _dart_cascade_site(node: Any, source: bytes) -> _RawCallSite | None:
    csel = _child_of_type(node, "cascade_selector")
    if csel is None:
        return None
    head = _child_of_type(csel, "identifier")
    callee = _text(head, source) if head is not None else ""
    for child in node.children:
        if child.start_byte <= csel.start_byte:
            continue
        if child.type == "argument_part":
            break
        if child.type in ("unconditional_assignable_selector", "conditional_assignable_selector"):
            ident = _child_of_type(child, "identifier")
            if ident is not None:
                callee = _text(ident, source)
    return _RawCallSite(
        node=node,
        line=csel.start_point[0] + 1,
        col=csel.start_point[1],
        start_byte=csel.start_byte,
        callee_name=callee,
    )


def _dart_ctor_site(node: Any, source: bytes) -> _RawCallSite | None:
    tid = _child_of_type(node, "type_identifier")
    if tid is None:
        return None
    return _RawCallSite(
        node=node,
        line=node.start_point[0] + 1,
        col=node.start_point[1],
        start_byte=node.start_byte,
        callee_name=_text(tid, source),
    )


def _cs_call_site(node: Any, source: bytes) -> _RawCallSite:
    callee = ""
    if node.type == "invocation_expression":
        fn = node.child_by_field_name("function")
        if fn is not None:
            if fn.type in ("identifier", "generic_name"):
                callee = _cs_ident_name(fn, source)
            elif fn.type in ("member_access_expression", "member_binding_expression"):
                callee = _cs_ident_name(fn.child_by_field_name("name"), source)
    else:
        callee = _cs_ident_name(node.child_by_field_name("type"), source)
    return _RawCallSite(
        node=node,
        line=node.start_point[0] + 1,
        col=node.start_point[1],
        start_byte=node.start_byte,
        callee_name=callee,
    )


def _extract_raw_calls(root: Any, source: bytes, family: str) -> list[_RawCallSite]:
    sites: list[_RawCallSite] = []
    stack = [root]
    while stack:
        node = stack.pop()
        ntype = node.type
        if family == "python":
            if ntype == "call":
                sites.append(_py_call_site(node, source))
        elif family in ("typescript", "tsx", "javascript"):
            if ntype in ("call_expression", "new_expression"):
                sites.append(_ts_call_site(node, source))
        elif family == "dart":
            if ntype == "selector" and _has_argument_part(node):
                sites.append(_dart_selector_site(node, source))
            elif ntype == "cascade_section" and _has_argument_part(node):
                site = _dart_cascade_site(node, source)
                if site is not None:
                    sites.append(site)
            elif ntype in ("const_object_expression", "new_expression"):
                site = _dart_ctor_site(node, source)
                if site is not None:
                    sites.append(site)
        elif family == "csharp" and ntype in ("invocation_expression", "object_creation_expression"):
            sites.append(_cs_call_site(node, source))
        stack.extend(reversed(node.children))
    return sites


def _same_node(a: Any | None, b: Any | None) -> bool:
    return a is not None and b is not None and a.start_byte == b.start_byte and a.end_byte == b.end_byte and a.type == b.type


def _is_maybe_ancestor(parent: Any, child: Any, family: str) -> bool:
    ptype = parent.type
    if ptype in _UNCONDITIONAL_MAYBE_TYPES:
        return True
    if ptype == "if_statement":
        cond = parent.child_by_field_name("condition")
        if cond is not None:
            return not _same_node(child, cond)
        if family == "dart":
            return _same_node(child, parent.child_by_field_name("consequence")) or _same_node(
                child, parent.child_by_field_name("alternative")
            )
        return True
    if ptype in ("conditional_expression", "ternary_expression"):
        cond = parent.child_by_field_name("condition")
        if cond is not None:
            return not _same_node(child, cond)
        if family == "python":
            named = [c for c in parent.children if c.is_named]
            return not (len(named) == 3 and _same_node(child, named[1]))
        if family == "dart":
            qmark = _child_of_type(parent, "?")
            return qmark is None or child.start_byte > qmark.start_byte
        return True
    return False


def _is_loop_ancestor(parent: Any, child: Any, family: str) -> bool:
    ptype = parent.type
    if ptype in _UNCONDITIONAL_LOOP_TYPES:
        return True
    if ptype in _FOR_LOOP_TYPES:
        right = parent.child_by_field_name("right")
        init = parent.child_by_field_name("initializer")
        if _same_node(child, right) or _same_node(child, init):
            return False
        if family == "dart" and child.type == "for_loop_parts":
            # `for (final x in items())`: biểu thức iterable chạy đúng 1 lần trước vòng lặp.
            return not any(tok.type == "in" for tok in child.children)
        return True
    return False


def _is_dart_outermost_awaited(call_node: Any, await_node: Any) -> bool:
    if call_node.type != "selector":
        return True
    return not any(
        ch.type == "selector" and ch.start_byte > call_node.start_byte and _has_argument_part(ch)
        for ch in await_node.children
    )


def _control_label_for_node(call_node: Any, family: str, *, stop_line: int | None) -> str | None:
    is_await = False
    is_maybe = False
    is_loop = False
    can_await = True

    child = call_node
    parent = call_node.parent
    while parent is not None:
        parent_line = parent.start_point[0] + 1
        if stop_line is not None and parent_line < stop_line:
            break
        if stop_line is not None and parent.type in _CALLABLE_BOUNDARIES and parent_line <= stop_line:
            break
        if can_await and parent.type in _AWAIT_TYPES and (
            family != "dart" or _is_dart_outermost_awaited(call_node, parent)
        ):
            is_await = True
        if child.type in _AWAIT_BARRIER_TYPES or parent.type in _CALL_NODE_TYPES:
            can_await = False
        if _is_maybe_ancestor(parent, child, family):
            is_maybe = True
        if _is_loop_ancestor(parent, child, family):
            is_loop = True
        child = parent
        parent = parent.parent

    return combine_control_flags(is_await=is_await, is_maybe=is_maybe, is_loop=is_loop)


def _strip_bom(source_bytes: bytes) -> bytes:
    return source_bytes[3:] if source_bytes.startswith(b"\xef\xbb\xbf") else source_bytes


def utf8_byte_col_to_utf16_col(line_bytes: bytes, byte_col: int) -> int:
    """Chuyển byte offset UTF-8 (0-based trên 1 dòng) sang cột UTF-16 code unit (1-based) cho Monaco."""
    clamped = max(0, min(int(byte_col), len(line_bytes)))
    prefix = line_bytes[:clamped].decode("utf-8", errors="replace")
    return len(prefix.encode("utf-16-le")) // 2 + 1


def utf8_offset_to_line_col(source_bytes: bytes, byte_offset: int) -> tuple[int, int]:
    """Chuyển UTF-8 `start_byte` (sau khi bỏ BOM nếu có) sang `(line, col)` 1-based UTF-16 cho Monaco."""
    cleaned = _strip_bom(source_bytes)
    clamped = max(0, min(int(byte_offset), len(cleaned)))
    line_start = cleaned.rfind(b"\n", 0, clamped) + 1
    line = cleaned.count(b"\n", 0, line_start) + 1
    col = utf8_byte_col_to_utf16_col(cleaned[line_start:clamped], clamped - line_start)
    return line, col


class _FileCallAnalyzer:
    """Parse tệp nguồn một lần bằng Tree-sitter và trả các `CallSite` theo từng phạm vi caller."""

    def __init__(self, family: str, raw_calls: list[_RawCallSite], source_bytes: bytes = b"") -> None:
        self.family = family
        self._raw_calls = raw_calls
        self._source_bytes = source_bytes

    def sites_in_span(
        self,
        line_start: int | None,
        line_end: int | None,
        *,
        is_file: bool = False,
        editor_col: bool = False,
    ) -> list[CallSite]:
        stop_line = None if is_file else line_start
        out: list[CallSite] = []
        for raw in self._raw_calls:
            if line_start is not None and raw.line < line_start:
                continue
            if line_end is not None and raw.line > line_end:
                continue
            label = _control_label_for_node(raw.node, self.family, stop_line=stop_line)
            if editor_col and self._source_bytes:
                line_num, col_num = utf8_offset_to_line_col(self._source_bytes, raw.start_byte)
            else:
                line_num, col_num = raw.line, raw.col
            out.append(
                CallSite(
                    line=line_num,
                    col=col_num,
                    start_byte=raw.start_byte,
                    callee_name=raw.callee_name,
                    control_label=label,
                )
            )
        out.sort(key=lambda s: (s.line, s.col, s.start_byte))
        return out


def _build_analyzer(language: str, source_bytes: bytes, *, rel_path: str = "") -> _FileCallAnalyzer | None:
    family = _grammar_family(language, rel_path)
    if family is None:
        return None
    parser = _get_parser(family)
    if parser is None:
        return None
    cleaned = _strip_bom(source_bytes)
    try:
        tree = parser.parse(cleaned)
    except Exception:
        logger.debug("Lỗi parse Tree-sitter khi tính call_order cho %s", rel_path or family, exc_info=True)
        return None
    return _FileCallAnalyzer(family, _extract_raw_calls(tree.root_node, cleaned, family), cleaned)


def analyze_file_calls(language: str, source_bytes: bytes, *, rel_path: str = "") -> _FileCallAnalyzer | None:
    """Parse tệp nguồn một lần để tái sử dụng `sites_in_span` trên nhiều hàm/span."""
    return _build_analyzer(language, source_bytes, rel_path=rel_path)


def sites_in_span(
    language: str,
    source_bytes: bytes,
    *,
    rel_path: str = "",
    line_start: int | None = None,
    line_end: int | None = None,
    is_file: bool | None = None,
    editor_col: bool = True,
) -> list[CallSite] | None:
    """Trích các `CallSite` trong phạm vi caller; mặc định quy đổi `col` sang 1-based UTF-16 cho Monaco."""
    analyzer = _build_analyzer(language, source_bytes, rel_path=rel_path)
    if analyzer is None:
        return None
    return analyzer.sites_in_span(
        line_start,
        line_end,
        is_file=(line_start is None) if is_file is None else is_file,
        editor_col=editor_col,
    )


def extract_call_sites(
    language: str,
    source_bytes: bytes,
    *,
    rel_path: str = "",
    line_start: int | None = None,
    line_end: int | None = None,
) -> list[CallSite] | None:
    """Trích danh sách `CallSite` (kèm `control_label`) từ mã nguồn; trả `None` cho ngôn ngữ chưa hỗ trợ."""
    analyzer = _build_analyzer(language, source_bytes, rel_path=rel_path)
    if analyzer is None:
        return None
    return analyzer.sites_in_span(line_start, line_end, is_file=(line_start is None))


def observe_call_sites(
    language: str,
    source_bytes: bytes,
    *,
    rel_path: str = "",
    caller_id: str,
    line_start: int | None = None,
    line_end: int | None = None,
    is_file: bool | None = None,
    revision: str = "",
    on_free_call_site: Callable[[CallSiteObservation], None] | None = None,
) -> list[CallSiteObservation]:
    """Quan sát từng điểm gọi trong phạm vi caller với toạ độ UTF-16 1-based `(line, col)` và khoá `(revision, file, caller_id, start_byte)`."""
    analyzer = _build_analyzer(language, source_bytes, rel_path=rel_path)
    if analyzer is None:
        return []
    sites = analyzer.sites_in_span(
        line_start,
        line_end,
        is_file=(line_start is None) if is_file is None else is_file,
        editor_col=True,
    )
    seen_keys: set[tuple[str, str, str, int]] = set()
    observations: list[CallSiteObservation] = []
    for site in sites:
        obs = CallSiteObservation(
            revision=revision,
            file=rel_path,
            caller_id=caller_id,
            start_byte=site.start_byte,
            line=site.line,
            col=site.col,
            callee_name=site.callee_name,
            control_label=site.control_label,
        )
        if obs.key in seen_keys:
            continue
        seen_keys.add(obs.key)
        observations.append(obs)
        if on_free_call_site is not None:
            on_free_call_site(obs)
    return observations


def _target_name_candidates(label: str, qualified_name: str) -> set[str]:
    names: set[str] = set()
    bare_label = (label or "").removesuffix("()").strip()
    if bare_label:
        names.add(bare_label)
    short_q = (qualified_name or "").split("::", 1)[-1].removesuffix("()").strip()
    if short_q:
        names.add(short_q.rsplit(".", 1)[-1])
    return names


@dataclass(frozen=True)
class _CallEdgeEntry:
    key: Any
    line: int
    col: int | None
    target_id: str
    target_names: frozenset[str]


def _claim_first_site(
    entry: _CallEdgeEntry,
    by_line: dict[int, list[int]],
    sites: list[CallSite],
    used: set[int],
    predicate,
) -> CallSite | None:
    for idx in by_line.get(entry.line, ()):
        if idx not in used and predicate(sites[idx]):
            used.add(idx)
            return sites[idx]
    return None


def _match_caller_edges(
    entries: list[_CallEdgeEntry],
    sites: list[CallSite],
) -> dict[Any, tuple[int, str | None]]:
    """Khớp từng cạnh CALLS của một caller với `CallSite` AST rồi gán `thu_tu_goi = 0, 1, 2...`."""
    by_line: dict[int, list[int]] = defaultdict(list)
    for idx, site in enumerate(sites):
        by_line[site.line].append(idx)

    used: set[int] = set()
    matched: dict[Any, CallSite | None] = {}

    # Lượt 1: khớp chính xác `(line, col)` khi cột thật (Dart luôn có col chính xác).
    for entry in entries:
        if entry.col is None:
            continue
        col = entry.col
        hit = _claim_first_site(
            entry, by_line, sites, used,
            lambda s, c=col, names=entry.target_names: s.col == c and (c > 0 or s.callee_name in names),
        )
        if hit is not None:
            matched[entry.key] = hit

    # Lượt 2: khớp `(line, callee_name)` cho Python/TS/C# (vốn ghi `col=None` hoặc `col=0`).
    for entry in entries:
        if entry.key in matched:
            continue
        hit = _claim_first_site(entry, by_line, sites, used, lambda s, names=entry.target_names: s.callee_name in names)
        if hit is not None:
            matched[entry.key] = hit

    # Lượt 3: fallback theo thứ tự chưa dùng trên cùng dòng (xử lý bí danh import như `comp_alias()`).
    for entry in entries:
        if entry.key in matched:
            continue
        hit = _claim_first_site(entry, by_line, sites, used, lambda _s: True)
        if hit is not None:
            matched[entry.key] = hit

    # Lượt 4: tái sử dụng điểm gọi khớp tên/dòng nếu nhiều cạnh cùng xuất phát từ một điểm gọi.
    for entry in entries:
        if entry.key in matched:
            continue
        line_indices = by_line.get(entry.line, ())
        pick = next((sites[i] for i in line_indices if sites[i].callee_name in entry.target_names), None)
        if pick is None and line_indices:
            pick = sites[line_indices[0]]
        matched[entry.key] = pick

    def sort_key(entry: _CallEdgeEntry) -> tuple[int, int, int, str, Any]:
        found = matched.get(entry.key)
        if found is not None:
            return (found.line, found.col, found.start_byte, entry.target_id, entry.key)
        return (entry.line, entry.col if entry.col is not None else 0, 10**9, entry.target_id, entry.key)

    ordered = sorted(entries, key=sort_key)
    out: dict[Any, tuple[int, str | None]] = {}
    for order_idx, entry in enumerate(ordered):
        found = matched.get(entry.key)
        out[entry.key] = (order_idx, found.control_label if found is not None else None)
    return out


def annotate_extraction_edges(
    rel_path: str,
    language: str,
    source_bytes: bytes,
    nodes: Sequence[Node],
    edges: list[Edge],
    *,
    on_free_call_site: Callable[[CallSiteObservation], None] | None = None,
    revision: str = "",
) -> list[Edge]:
    """Gắn `call_order` và `control_label` ngay trên danh sách cạnh cùng tệp từ bộ trích xuất.

    Nếu truyền `on_free_call_site`, phát quan sát từng điểm gọi (1-based UTF-16 `(line, col)`)
    trước bước khớp/gộp cạnh để bảo toàn vị trí các lời gọi lặp hoặc chưa nối được.
    """
    has_calls = any(e.type == EdgeType.CALLS and e.line is not None for e in edges)
    if not has_calls and on_free_call_site is None:
        return edges
    analyzer = _build_analyzer(language, source_bytes, rel_path=rel_path)
    if analyzer is None:
        return edges

    if on_free_call_site is not None:
        seen_obs: set[tuple[str, str, str, int]] = set()
        callable_kinds = {NodeKind.FUNCTION, NodeKind.METHOD, NodeKind.TEST, NodeKind.FILE}
        for node in nodes:
            if node.kind not in callable_kinds:
                continue
            is_file = node.kind == NodeKind.FILE
            for site in analyzer.sites_in_span(node.line_start, node.line_end, is_file=is_file, editor_col=True):
                obs = CallSiteObservation(
                    revision=revision,
                    file=rel_path,
                    caller_id=node.id,
                    start_byte=site.start_byte,
                    line=site.line,
                    col=site.col,
                    callee_name=site.callee_name,
                    control_label=site.control_label,
                )
                if obs.key not in seen_obs:
                    seen_obs.add(obs.key)
                    on_free_call_site(obs)

    if not has_calls:
        return edges

    nodes_by_id = {n.id: n for n in nodes}
    calls_by_caller: dict[str, list[_CallEdgeEntry]] = defaultdict(list)
    for idx, edge in enumerate(edges):
        if edge.type != EdgeType.CALLS or edge.line is None:
            continue
        dst = nodes_by_id.get(edge.target)
        t_names = _target_name_candidates(dst.label, dst.qualified_name) if dst is not None else set()
        calls_by_caller[edge.source].append(
            _CallEdgeEntry(
                key=idx,
                line=edge.line,
                col=edge.col,
                target_id=edge.target,
                target_names=frozenset(t_names),
            )
        )

    annotations: dict[int, tuple[int, str | None]] = {}
    for src_id, entries in calls_by_caller.items():
        src = nodes_by_id.get(src_id)
        is_file = src is None or src.kind == NodeKind.FILE
        sites = analyzer.sites_in_span(
            src.line_start if src is not None else None,
            src.line_end if src is not None else None,
            is_file=is_file,
        )
        for edge_idx, val in _match_caller_edges(entries, sites).items():
            annotations[int(edge_idx)] = val

    return [
        replace(edge, call_order=annotations[idx][0], control_label=annotations[idx][1])
        if idx in annotations
        else edge
        for idx, edge in enumerate(edges)
    ]


def _query_call_rows(store: GraphStore, files: Iterable[str] | None) -> list[Any]:
    base_sql = (
        "SELECT c.ma_canh, c.ma_nut_nguon, c.dong_bang_chung, c.cot_bang_chung,"
        " ns.dong_bat_dau AS src_start, ns.dong_ket_thuc AS src_end, ns.loai_nut AS src_kind,"
        " nd.id_nut AS dst_id, nd.nhan AS dst_label, nd.ten_day_du AS dst_qname,"
        " t.duong_dan_tuong_doi AS src_file, t.ngon_ngu AS language"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " JOIN tep t ON t.ma_tep = ns.ma_tep"
        " WHERE c.loai_canh = 'CALLS' AND c.dong_bang_chung IS NOT NULL"
    )
    if files is None:
        return store.conn.execute(base_sql + " ORDER BY t.duong_dan_tuong_doi, c.ma_nut_nguon, c.ma_canh").fetchall()
    file_list = sorted({f for f in files if f})
    if not file_list:
        return []
    rows: list[Any] = []
    for start in range(0, len(file_list), 400):
        chunk = file_list[start:start + 400]
        marks = ",".join("?" for _ in chunk)
        rows.extend(
            store.conn.execute(
                base_sql
                + f" AND t.duong_dan_tuong_doi IN ({marks})"
                + " ORDER BY t.duong_dan_tuong_doi, c.ma_nut_nguon, c.ma_canh",
                chunk,
            ).fetchall()
        )
    return rows


def apply_call_order_to_store(
    store: GraphStore,
    root: Path,
    files: Iterable[str] | None = None,
) -> int:
    """Tính lại và ghi `thu_tu_goi` + `nhan_dieu_khien` cho toàn bộ cạnh CALLS trong CSDL (hoặc nhóm tệp đổi).

    Chạy sau `resolve_references` để cả lời gọi cùng tệp lẫn lời gọi liên tệp/Dart đều xếp theo một
    chuỗi `0, 1, 2...` thống nhất và khớp 100% giữa lập chỉ mục đầy đủ và cập nhật tăng dần.
    """
    rows = _query_call_rows(store, files)
    if not rows:
        return 0

    by_file: dict[str, tuple[str, dict[int, tuple[int | None, int | None, str, list[_CallEdgeEntry]]]]] = {}
    for r in rows:
        rel_path = str(r["src_file"])
        lang = str(r["language"] or "")
        if _grammar_family(lang, rel_path) is None:
            continue
        _, callers = by_file.setdefault(rel_path, (lang, {}))
        caller_pk = int(r["ma_nut_nguon"])
        caller_entry = callers.get(caller_pk)
        if caller_entry is None:
            caller_entry = (r["src_start"], r["src_end"], str(r["src_kind"]), [])
            callers[caller_pk] = caller_entry
        caller_entry[3].append(
            _CallEdgeEntry(
                key=int(r["ma_canh"]),
                line=int(r["dong_bang_chung"]),
                col=int(r["cot_bang_chung"]) if r["cot_bang_chung"] is not None else None,
                target_id=str(r["dst_id"]),
                target_names=frozenset(_target_name_candidates(str(r["dst_label"]), str(r["dst_qname"]))),
            )
        )

    root_path = Path(root)
    updates: list[tuple[int, int | None, str | None]] = []
    for rel_path, (lang, callers) in sorted(by_file.items()):
        path = root_path / rel_path
        if not path.is_file():
            continue
        try:
            source_bytes = path.read_bytes()
        except OSError:
            continue
        analyzer = _build_analyzer(lang, source_bytes, rel_path=rel_path)
        if analyzer is None:
            continue
        for _caller_pk, (src_start, src_end, src_kind, entries) in sorted(callers.items()):
            sites = analyzer.sites_in_span(src_start, src_end, is_file=(src_kind == NodeKind.FILE.value))
            matched = _match_caller_edges(entries, sites)
            for edge_pk, (order_idx, label) in matched.items():
                updates.append((int(edge_pk), order_idx, label))

    return store.update_call_order(updates)
