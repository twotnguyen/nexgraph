"""Đọc cây cú pháp Tree-sitter lấy span, chữ ký và loại nút cho cả `indexing/index` lẫn `graphify_import`.

Đặt tại `indexing/index` để tránh vòng phụ thuộc giữa `indexing.index` và `indexing.graphify_import`.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

logger = logging.getLogger(__name__)

_PY_SUFFIXES = {".py", ".pyi"}
_TS_SUFFIXES = {".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"}
_GO_SUFFIXES = {".go"}
_RS_SUFFIXES = {".rs"}
_JAVA_SUFFIXES = {".java"}
_C_SUFFIXES = {".c", ".h"}
_CPP_SUFFIXES = {".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx"}
_CS_SUFFIXES = {".cs"}
_KT_SUFFIXES = {".kt", ".kts"}
_SCALA_SUFFIXES = {".scala", ".sc"}
_ALL_SUFFIXES = (
    _PY_SUFFIXES | _TS_SUFFIXES | _GO_SUFFIXES | _RS_SUFFIXES
    | _JAVA_SUFFIXES | _C_SUFFIXES | _CPP_SUFFIXES | _CS_SUFFIXES
    | _KT_SUFFIXES | _SCALA_SUFFIXES
)
_TS_FUNCTIONS = ("arrow_function", "function_expression", "generator_function")
_REACT_WRAPPER_NAMES = frozenset({"memo", "forwardRef"})


@dataclass(frozen=True)
class Span:
    """Một khai báo đọc được từ tệp nguồn; `start`/`end` là dòng 1-based, tính cả hai đầu."""

    name: str
    kind: str  # "class" | "function" | "method"
    start: int
    end: int
    signature: str


def bytes_spans(source: bytes, rel_path: str) -> list[Span] | None:
    """Trích các `Span` trực tiếp từ `source` bytes theo đuôi tệp `rel_path`."""
    suffix = Path(rel_path).suffix.lower()
    if suffix not in _ALL_SUFFIXES:
        return None
    try:
        parser = _parser(suffix)
        if parser is None:
            return None
        tree = parser.parse(source)
    except Exception:
        logger.warning("Không phân tích được span từ bytes của %s", rel_path, exc_info=True)
        return None
    out: list[Span] = []
    if suffix in _PY_SUFFIXES:
        _walk_python(tree.root_node, source, out, in_class=False)
    elif suffix in _TS_SUFFIXES:
        _walk_typescript(tree.root_node, source, out, in_class=False)
    elif suffix in _GO_SUFFIXES:
        _walk_go(tree.root_node, source, out)
    elif suffix in _RS_SUFFIXES:
        _walk_rust(tree.root_node, source, out, in_class=False)
    elif suffix in _JAVA_SUFFIXES:
        _walk_java(tree.root_node, source, out, in_class=False)
    elif suffix in _C_SUFFIXES or suffix in _CPP_SUFFIXES:
        _walk_c_cpp(tree.root_node, source, out, in_class=False)
    elif suffix in _CS_SUFFIXES:
        _walk_csharp(tree.root_node, source, out, in_class=False)
    elif suffix in _KT_SUFFIXES:
        _walk_kotlin(tree.root_node, source, out, in_class=False)
    elif suffix in _SCALA_SUFFIXES:
        _walk_scala(tree.root_node, source, out, in_class=False)
    return out


def file_spans(path: Path) -> list[Span] | None:
    """Các span của một tệp; `None` khi không đọc/không parse được (không phải lỗi của lần nạp)."""
    path = Path(path)
    suffix = path.suffix.lower()
    if suffix not in _ALL_SUFFIXES:
        return None
    try:
        source = path.read_bytes()
    except Exception:  # grammar thiếu, tệp hỏng, quyền đọc… đều chỉ làm bước bổ sung bị bỏ
        logger.warning("Không đọc được span của %s", path, exc_info=True)
        return None
    return bytes_spans(source, path.name)


def _names(label: str, qualified_name: str) -> set[str]:
    out = set()
    for raw in (label, qualified_name.rsplit("::", 1)[-1]):
        name = raw.strip().rstrip("()").lstrip(".")
        if name:
            out.add(name.split(".")[-1])
    return out


def match_node_span(
    spans: list[Span],
    label: str,
    qualified_name: str,
    line_start: int | None,
    kind: str,
    *,
    allowed_kinds: frozenset[str] | None = None,
) -> Span | None:
    """Khớp span của đúng khai báo theo tên, khoảng dòng và loại."""
    if line_start is None or not spans:
        return None
    names = _names(label, qualified_name)
    candidates = [
        span for span in spans
        if span.name in names and (allowed_kinds is None or span.kind in allowed_kinds)
    ]
    if not candidates:
        return None

    def rank(span: Span) -> tuple[int, int, int]:
        if span.start == line_start:
            position = 0
        elif span.start <= line_start <= span.end:
            position = 1
        elif span.start > line_start and span.start - line_start <= 8:
            position = 2
        else:
            position = 3
        return position, 0 if span.kind == kind else 1, abs(span.start - line_start)

    candidates.sort(key=rank)
    best = candidates[0]
    if rank(best)[0] == 3 and sum(1 for span in candidates if rank(span)[0] == 3) > 1:
        return None
    return best


@lru_cache(maxsize=16)
def _parser(suffix: str):
    from tree_sitter import Language, Parser

    if suffix in _PY_SUFFIXES:
        import tree_sitter_python

        return Parser(Language(tree_sitter_python.language()))
    if suffix in _TS_SUFFIXES:
        import tree_sitter_typescript

        language = (tree_sitter_typescript.language_tsx if suffix in (".tsx", ".jsx")
                    else tree_sitter_typescript.language_typescript)
        return Parser(Language(language()))
    if suffix in _GO_SUFFIXES:
        import tree_sitter_go

        return Parser(Language(tree_sitter_go.language()))
    if suffix in _RS_SUFFIXES:
        import tree_sitter_rust

        return Parser(Language(tree_sitter_rust.language()))
    if suffix in _JAVA_SUFFIXES:
        import tree_sitter_java

        return Parser(Language(tree_sitter_java.language()))
    if suffix in _C_SUFFIXES:
        import tree_sitter_c

        return Parser(Language(tree_sitter_c.language()))
    if suffix in _CPP_SUFFIXES:
        import tree_sitter_cpp

        return Parser(Language(tree_sitter_cpp.language()))
    if suffix in _KT_SUFFIXES:
        try:
            import tree_sitter_kotlin

            return Parser(Language(tree_sitter_kotlin.language()))
        except ImportError:
            return None
    if suffix in _SCALA_SUFFIXES:
        try:
            import tree_sitter_scala

            return Parser(Language(tree_sitter_scala.language()))
        except ImportError:
            return None
    import tree_sitter_c_sharp

    return Parser(Language(tree_sitter_c_sharp.language()))


def _text(source: bytes, node) -> str:
    return source[node.start_byte:node.end_byte].decode("utf-8", "replace")


def _python_header_end(node, body) -> int:
    """Trả vị trí byte của dấu `:` kết thúc tiêu đề Python để không nuốt dòng `# comment` đầu thân hàm."""
    for child in node.children:
        if child.type == ":":
            return child.start_byte
        if body is not None and child.start_byte >= body.start_byte:
            break
    return body.start_byte if body is not None else node.end_byte


def _signature(source: bytes, node, body, *, start_byte: int | None = None, end_byte: int | None = None) -> str:
    """Chữ ký = phần đầu khai báo tới trước thân (bỏ `{`, `:`, `;` cuối)."""
    start = node.start_byte if start_byte is None else start_byte
    end = (body.start_byte if body is not None else node.end_byte) if end_byte is None else end_byte
    text = " ".join(source[start:end].decode("utf-8", "replace").split())
    return text.rstrip("{:;").strip()[:2000]


def _add(
    source: bytes,
    node,
    name_node,
    kind: str,
    out: list[Span],
    *,
    span_node=None,
    body=None,
    sig_start_byte: int | None = None,
    sig_end_byte: int | None = None,
) -> None:
    if name_node is None:
        return
    holder = span_node if span_node is not None else node
    body_node = body if body is not None else node.child_by_field_name("body")
    out.append(Span(
        name=_text(source, name_node), kind=kind,
        start=holder.start_point[0] + 1, end=holder.end_point[0] + 1,
        signature=_signature(source, holder, body_node, start_byte=sig_start_byte, end_byte=sig_end_byte),
    ))


def _walk_python(node, source: bytes, out: list[Span], *, in_class: bool) -> None:
    for child in node.children:
        kind = child.type
        if kind == "decorated_definition":
            definition = child.child_by_field_name("definition")
            if definition is not None:
                _python_definition(definition, source, out, in_class=in_class, sig_start_byte=child.start_byte)
            continue
        if kind in ("function_definition", "class_definition"):
            _python_definition(child, source, out, in_class=in_class)
            continue
        _walk_python(child, source, out, in_class=in_class)


def _python_definition(node, source: bytes, out: list[Span], *, in_class: bool, sig_start_byte: int | None = None) -> None:
    body = node.child_by_field_name("body")
    end_byte = _python_header_end(node, body)
    if node.type == "class_definition":
        _add(source, node, node.child_by_field_name("name"), "class", out,
             sig_start_byte=sig_start_byte, sig_end_byte=end_byte)
        _walk_python(node, source, out, in_class=True)
        return
    _add(source, node, node.child_by_field_name("name"), "method" if in_class else "function", out,
         sig_start_byte=sig_start_byte, sig_end_byte=end_byte)
    _walk_python(node, source, out, in_class=False)


def _unwrap_react_fn(value, source: bytes, depth: int = 0):
    if value is None or depth > 2:
        return None
    if value.type in _TS_FUNCTIONS:
        return value
    if value.type != "call_expression":
        return None
    fn = value.child_by_field_name("function")
    fn_name = ""
    if fn is not None:
        if fn.type == "identifier":
            fn_name = _text(source, fn)
        elif fn.type == "member_expression":
            prop = fn.child_by_field_name("property")
            if prop is not None:
                fn_name = _text(source, prop)
    if fn_name not in _REACT_WRAPPER_NAMES:
        return None
    args = value.child_by_field_name("arguments")
    if args is None:
        return None
    for arg in args.named_children:
        unwrapped = _unwrap_react_fn(arg, source, depth + 1)
        if unwrapped is not None:
            return unwrapped
    return None


def _walk_typescript(node, source: bytes, out: list[Span], *, in_class: bool) -> None:
    for child in node.children:
        kind = child.type
        if kind in ("class_declaration", "abstract_class_declaration", "interface_declaration", "enum_declaration"):
            _add(source, child, child.child_by_field_name("name"), "class", out)
            _walk_typescript(child, source, out, in_class=True)
            continue
        if kind == "method_definition":
            _add(source, child, child.child_by_field_name("name"), "method", out)
            _walk_typescript(child, source, out, in_class=True)
            continue
        if kind in ("function_declaration", "generator_function_declaration"):
            _add(source, child, child.child_by_field_name("name"), "function", out)
            _walk_typescript(child, source, out, in_class=False)
            continue
        if kind in ("lexical_declaration", "variable_declaration"):
            for declarator in child.children:
                if declarator.type != "variable_declarator":
                    continue
                value = declarator.child_by_field_name("value")
                fn_val = _unwrap_react_fn(value, source)
                if fn_val is not None:
                    _add(source, fn_val, declarator.child_by_field_name("name"), "function", out,
                         span_node=child)
            _walk_typescript(child, source, out, in_class=in_class)
            continue
        if kind == "pair":
            value = child.child_by_field_name("value")
            if value is not None and value.type in _TS_FUNCTIONS:
                key_node = child.child_by_field_name("key")
                if key_node is not None and key_node.type in ("property_identifier", "identifier"):
                    _add(source, value, key_node, "method", out, span_node=child)
            _walk_typescript(child, source, out, in_class=in_class)
            continue
        if kind in ("public_field_definition", "field_definition"):
            value = child.child_by_field_name("value")
            if value is not None and value.type in _TS_FUNCTIONS:
                _add(source, value, child.child_by_field_name("name"),
                     "method" if in_class else "function", out)
            _walk_typescript(child, source, out, in_class=in_class)
            continue
        _walk_typescript(child, source, out, in_class=in_class)


def _brace_child(node):
    if node is None:
        return None
    for child in node.children:
        if child.type in ("{", "field_declaration_list", "declaration_list", "enum_variant_list"):
            return child
    return None


def _walk_go(node, source: bytes, out: list[Span]) -> None:
    for child in node.children:
        kind = child.type
        if kind == "type_declaration":
            specs = [c for c in child.named_children if c.type == "type_spec"]
            for spec in specs:
                name_node = spec.child_by_field_name("name")
                type_node = spec.child_by_field_name("type")
                holder = child if len(specs) == 1 else spec
                _add(source, spec, name_node, "class", out, span_node=holder, body=_brace_child(type_node))
            continue
        if kind == "method_declaration":
            _add(source, child, child.child_by_field_name("name"), "method", out)
            continue
        if kind == "function_declaration":
            _add(source, child, child.child_by_field_name("name"), "function", out)
            continue
        _walk_go(child, source, out)


def _walk_rust(node, source: bytes, out: list[Span], *, in_class: bool) -> None:
    for child in node.children:
        kind = child.type
        if kind in ("struct_item", "trait_item", "enum_item", "union_item"):
            _add(source, child, child.child_by_field_name("name"), "class", out)
            body = child.child_by_field_name("body")
            if body is not None:
                _walk_rust(body, source, out, in_class=True)
            continue
        if kind == "impl_item":
            body = child.child_by_field_name("body")
            if body is not None:
                _walk_rust(body, source, out, in_class=True)
            continue
        if kind == "function_item":
            _add(source, child, child.child_by_field_name("name"), "method" if in_class else "function", out)
            body = child.child_by_field_name("body")
            if body is not None:
                _walk_rust(body, source, out, in_class=False)
            continue
        if kind == "function_signature_item":
            _add(source, child, child.child_by_field_name("name"), "method" if in_class else "function", out)
            continue
        _walk_rust(child, source, out, in_class=in_class)


def _walk_java(node, source: bytes, out: list[Span], *, in_class: bool) -> None:
    type_decls = {
        "class_declaration", "interface_declaration", "enum_declaration",
        "record_declaration", "annotation_type_declaration",
    }
    for child in node.children:
        kind = child.type
        if kind in type_decls:
            _add(source, child, child.child_by_field_name("name"), "class", out)
            body = child.child_by_field_name("body")
            if body is not None:
                _walk_java(body, source, out, in_class=True)
            continue
        if kind in ("method_declaration", "constructor_declaration"):
            _add(source, child, child.child_by_field_name("name"), "method", out)
            body = child.child_by_field_name("body")
            if body is not None:
                _walk_java(body, source, out, in_class=False)
            continue
        _walk_java(child, source, out, in_class=in_class)


def _c_decl_name(node) -> tuple[object | None, bool]:
    cur = node
    qualified = False
    while cur is not None:
        if cur.type in ("identifier", "field_identifier", "destructor_name", "operator_name"):
            return cur, qualified
        if cur.type == "qualified_identifier":
            qualified = True
            cur = cur.child_by_field_name("name")
            continue
        if cur.type in (
            "function_declarator", "pointer_declarator", "reference_declarator",
            "parenthesized_declarator", "attributed_declarator",
        ):
            nxt = cur.child_by_field_name("declarator")
            if nxt is None:
                nxt = next(
                    (c for c in cur.named_children
                     if c.type not in ("parameter_list", "type_qualifier", "attribute_specifier")),
                    None,
                )
            cur = nxt
            continue
        return None, qualified
    return None, qualified


def _walk_c_cpp(node, source: bytes, out: list[Span], *, in_class: bool) -> None:
    type_specs = {"class_specifier", "struct_specifier", "enum_specifier", "union_specifier"}
    for child in node.children:
        kind = child.type
        if kind in type_specs:
            body = child.child_by_field_name("body")
            name_node = child.child_by_field_name("name")
            if body is not None and name_node is not None:
                _add(source, child, name_node, "class", out, body=body)
                _walk_c_cpp(body, source, out, in_class=True)
            continue
        if kind == "function_definition":
            name_node, is_qualified = _c_decl_name(child.child_by_field_name("declarator"))
            _add(source, child, name_node, "method" if (in_class or is_qualified) else "function", out)
            body = child.child_by_field_name("body")
            if body is not None:
                _walk_c_cpp(body, source, out, in_class=False)
            continue
        _walk_c_cpp(child, source, out, in_class=in_class)


def _walk_csharp(node, source: bytes, out: list[Span], *, in_class: bool) -> None:
    type_decls = {
        "class_declaration", "struct_declaration", "interface_declaration",
        "record_declaration", "enum_declaration",
    }
    for child in node.children:
        kind = child.type
        if kind in type_decls:
            _add(source, child, child.child_by_field_name("name"), "class", out)
            body = child.child_by_field_name("body")
            if body is not None:
                _walk_csharp(body, source, out, in_class=True)
            continue
        if kind in ("method_declaration", "constructor_declaration"):
            _add(source, child, child.child_by_field_name("name"), "method", out)
            body = child.child_by_field_name("body")
            if body is not None:
                _walk_csharp(body, source, out, in_class=False)
            continue
        if kind == "local_function_statement":
            _add(source, child, child.child_by_field_name("name"), "function", out)
            body = child.child_by_field_name("body")
            if body is not None:
                _walk_csharp(body, source, out, in_class=False)
            continue
        _walk_csharp(child, source, out, in_class=in_class)


def _walk_kotlin(node, source: bytes, out: list[Span], *, in_class: bool) -> None:
    for child in node.children:
        kind = child.type
        if kind in ("class_declaration", "object_declaration", "companion_object"):
            name_node = child.child_by_field_name("name") or next(
                (c for c in child.named_children if c.type in ("type_identifier", "simple_identifier")),
                None,
            )
            body = next((c for c in child.named_children if c.type in ("class_body", "enum_class_body")), None)
            _add(source, child, name_node, "class", out, body=body)
            if body is not None:
                _walk_kotlin(body, source, out, in_class=True)
            continue
        if kind == "function_declaration":
            name_node = child.child_by_field_name("name") or next(
                (c for c in child.named_children if c.type == "simple_identifier"),
                None,
            )
            body = next((c for c in child.named_children if c.type == "function_body"), None)
            _add(source, child, name_node, "method" if in_class else "function", out, body=body)
            if body is not None:
                _walk_kotlin(body, source, out, in_class=False)
            continue
        _walk_kotlin(child, source, out, in_class=in_class)


def _walk_scala(node, source: bytes, out: list[Span], *, in_class: bool) -> None:
    for child in node.children:
        kind = child.type
        if kind in ("class_definition", "object_definition", "trait_definition", "enum_definition"):
            name_node = child.child_by_field_name("name") or next(
                (c for c in child.named_children if c.type == "identifier"),
                None,
            )
            body = child.child_by_field_name("body") or next(
                (c for c in child.named_children if c.type == "template_body"),
                None,
            )
            _add(source, child, name_node, "class", out, body=body)
            if body is not None:
                _walk_scala(body, source, out, in_class=True)
            continue
        if kind in ("function_definition", "function_declaration"):
            name_node = child.child_by_field_name("name") or next(
                (c for c in child.named_children if c.type == "identifier"),
                None,
            )
            body = child.child_by_field_name("body")
            _add(source, child, name_node, "method" if in_class else "function", out, body=body)
            if body is not None:
                _walk_scala(body, source, out, in_class=False)
            continue
        _walk_scala(child, source, out, in_class=in_class)
