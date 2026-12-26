"""Tiền xử lý mã nguồn bằng Tree-sitter cho các resolver route đa ngôn ngữ.

Các resolver Go/PHP/Ruby/Rust/Swift/JVM trích route bằng biểu thức chính quy trên mã đã làm sạch.
Module này dùng cây cú pháp Tree-sitter để:

- xoá chú thích nhưng giữ nguyên vị trí ký tự và số dòng (`strip_comments`), thay cho các bộ lọc viết tay;
- biết một vị trí có nằm trong chuỗi ký tự hay không (`SourceView.in_string`), để annotation/lời gọi
  nằm trong chuỗi (ví dụ `"@GetMapping"`) không bị nhận nhầm là route.

Nếu grammar không có hoặc phân tích lỗi, hàm trả về văn bản gốc (không xoá gì) để resolver vẫn chạy.
"""
from __future__ import annotations

import bisect
from collections.abc import Callable
from dataclasses import dataclass
from functools import cache
from typing import Any

# Tên node chuỗi "ngoài cùng" theo grammar; phần ruột (`string_content`, `string_fragment`…) nằm trong đó.
_STRING_NODE_TYPES = frozenset({
    "interpreted_string_literal",
    "raw_string_literal",
    "string_literal",
    "line_string_literal",
    "multi_line_string_literal",
    "encapsed_string",
    "string",
    "template_string",
    "verbatim_string_literal",
    "interpolated_string_expression",
    "heredoc",
    "heredoc_body",
    "nowdoc",
    "character_literal",
    "rune_literal",
    "char_literal",
})


def _language_loaders() -> dict[str, Callable[[], Any]]:
    def go() -> Any:
        import tree_sitter_go

        return tree_sitter_go.language()

    def php() -> Any:
        import tree_sitter_php

        return tree_sitter_php.language_php()

    def ruby() -> Any:
        import tree_sitter_ruby

        return tree_sitter_ruby.language()

    def rust() -> Any:
        import tree_sitter_rust

        return tree_sitter_rust.language()

    def swift() -> Any:
        import tree_sitter_swift

        return tree_sitter_swift.language()

    def java() -> Any:
        import tree_sitter_java

        return tree_sitter_java.language()

    def kotlin() -> Any:
        import tree_sitter_kotlin

        return tree_sitter_kotlin.language()

    def typescript() -> Any:
        import tree_sitter_typescript

        return tree_sitter_typescript.language_typescript()

    def tsx() -> Any:
        import tree_sitter_typescript

        return tree_sitter_typescript.language_tsx()

    def javascript() -> Any:
        import tree_sitter_javascript

        return tree_sitter_javascript.language()

    def python() -> Any:
        import tree_sitter_python

        return tree_sitter_python.language()

    def csharp() -> Any:
        import tree_sitter_c_sharp

        return tree_sitter_c_sharp.language()

    return {
        "go": go,
        "php": php,
        "ruby": ruby,
        "rust": rust,
        "swift": swift,
        "java": java,
        "kotlin": kotlin,
        "typescript": typescript,
        "tsx": tsx,
        "javascript": javascript,
        "python": python,
        "csharp": csharp,
    }


@cache
def _parser(lang: str) -> Any | None:
    loader = _language_loaders().get(lang)
    if loader is None:
        return None
    try:
        from tree_sitter import Language, Parser

        return Parser(Language(loader()))
    except Exception:  # pragma: no cover - thiếu grammar trên máy build
        return None


@dataclass(frozen=True)
class SourceView:
    """Mã đã xoá chú thích + các khoảng chuỗi ký tự (offset theo ký tự Python của `text`)."""

    text: str
    clean: str
    string_spans: tuple[tuple[int, int], ...]

    def in_string(self, offset: int) -> bool:
        """`offset` (ký tự) có nằm *bên trong* một chuỗi ký tự (không tính dấu mở chuỗi) hay không."""
        starts = [s for s, _ in self.string_spans]
        idx = bisect.bisect_right(starts, offset) - 1
        if idx < 0:
            return False
        start, end = self.string_spans[idx]
        return start < offset < end


def _byte_to_char_index(text: str) -> Callable[[int], int]:
    """Đổi offset byte UTF-8 (Tree-sitter) sang offset ký tự Python."""
    if text.isascii():
        return lambda b: b
    marks: list[int] = []  # byte offset bắt đầu của mỗi ký tự
    pos = 0
    for ch in text:
        marks.append(pos)
        pos += len(ch.encode("utf-8"))
    marks.append(pos)

    def convert(b: int) -> int:
        return bisect.bisect_left(marks, b)

    return convert


def analyze_source(text: str, lang: str) -> SourceView:
    """Phân tích `text` một lần: mã sạch chú thích + khoảng chuỗi. Không có grammar → trả nguyên văn."""
    parser = _parser(lang)
    if parser is None or not text:
        return SourceView(text=text, clean=text, string_spans=())
    try:
        tree = parser.parse(text.encode("utf-8"))
    except Exception:  # pragma: no cover - parser không bao giờ nên ném, phòng hờ
        return SourceView(text=text, clean=text, string_spans=())

    to_char = _byte_to_char_index(text)
    comments: list[tuple[int, int]] = []
    strings: list[tuple[int, int]] = []
    stack = [tree.root_node]
    is_python = lang == "python"
    while stack:
        node = stack.pop()
        node_type = node.type
        if "comment" in node_type:
            comments.append((to_char(node.start_byte), to_char(node.end_byte)))
            continue
        # Python docstring (`expression_statement > string`) — xoá như chú thích để ví dụ `@app.post(...)` trong docstring không thành route giả.
        if (
            is_python
            and node_type == "expression_statement"
            and node.named_child_count == 1
            and node.named_children[0].type == "string"
        ):
            comments.append((to_char(node.start_byte), to_char(node.end_byte)))
            continue
        if node_type in _STRING_NODE_TYPES:
            strings.append((to_char(node.start_byte), to_char(node.end_byte)))
            # Chuỗi nội suy có thể chứa biểu thức con; không cần duyệt sâu cho mục đích lọc route.
            continue
        stack.extend(node.children)

    if comments:
        chars = list(text)
        for start, end in comments:
            for i in range(start, min(end, len(chars))):
                if chars[i] != "\n":
                    chars[i] = " "
        clean = "".join(chars)
    else:
        clean = text
    strings.sort()
    return SourceView(text=text, clean=clean, string_spans=tuple(strings))


def strip_comments(text: str, lang: str) -> str:
    """Xoá chú thích theo cây cú pháp, giữ nguyên độ dài và số dòng."""
    return analyze_source(text, lang).clean


def count_braces_outside_strings(line: str) -> tuple[int, int]:
    """Đếm dấu `{` và `}` nằm ngoài chuỗi ký tự trên một dòng mã (tránh `{id}` trong `"/users/{id}"` làm lệch độ sâu ngoặc)."""
    opens = closes = 0
    quote: str | None = None
    escaped = False
    for ch in line:
        if escaped:
            escaped = False
            continue
        if quote is not None:
            if ch == "\\" and quote != "`":
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if ch in ('"', "'", "`"):
            quote = ch
        elif ch == "{":
            opens += 1
        elif ch == "}":
            closes += 1
    return opens, closes


# --- Lời gọi hàm từ AST -------------------------------------------------------------------------

_CALL_NODE_TYPES = frozenset({
    "call_expression",  # Go, Rust, Swift, Kotlin
    "method_invocation",  # Java
    "member_call_expression",  # PHP `$r->get(...)`
    "scoped_call_expression",  # PHP `Route::get(...)`
    "function_call_expression",  # PHP `get(...)`
    "call",  # Ruby
})
_ARG_LIST_TYPES = frozenset({"argument_list", "arguments", "value_arguments"})
_BLOCK_TYPES = frozenset({"lambda_literal", "annotated_lambda", "block", "do_block"})
_RECEIVER_FIELDS = ("operand", "value", "object", "scope", "receiver", "path")
_NAME_FIELDS = ("field", "name", "method")


@dataclass(frozen=True)
class CallSite:
    """Một lời gọi hàm/method lấy từ cây cú pháp (offset theo ký tự của văn bản gốc)."""

    start: int
    end: int
    line: int
    receiver: str | None
    name: str
    args: tuple[str, ...]
    args_open: int  # offset của `(` mở danh sách đối số, -1 nếu gọi không ngoặc (Ruby) hoặc chỉ có closure
    has_block: bool
    name_start: int = -1  # offset của tên hàm (dòng thật của `.route(` trong chuỗi method nhiều dòng)


def _split_callee(fn: Any, text_of: Callable[[Any], str]) -> tuple[str | None, str, Any]:
    for field_name in _NAME_FIELDS:
        name_node = fn.child_by_field_name(field_name)
        if name_node is not None:
            recv_node = next(
                (fn.child_by_field_name(f) for f in _RECEIVER_FIELDS if fn.child_by_field_name(f) is not None), None
            )
            return (text_of(recv_node) if recv_node is not None else None), text_of(name_node), name_node
    if fn.type == "navigation_expression" and fn.named_child_count >= 2:  # Swift/Kotlin `a.b`
        target, suffix = fn.named_children[0], fn.named_children[-1]
        return text_of(target), text_of(suffix).lstrip(".").strip(), suffix
    return None, text_of(fn), fn


def _call_parts(node: Any, text_of: Callable[[Any], str]) -> tuple[str | None, str, Any, bool, Any] | None:
    """(receiver, tên, nút danh sách đối số, có closure/block) của một nút gọi hàm."""
    if node.type in ("member_call_expression", "scoped_call_expression", "method_invocation", "call"):
        recv_node = next(
            (node.child_by_field_name(f) for f in _RECEIVER_FIELDS if node.child_by_field_name(f) is not None), None
        )
        name_node = node.child_by_field_name("name") or node.child_by_field_name("method")
        if name_node is None:
            return None
        args = node.child_by_field_name("arguments")
        has_block = node.child_by_field_name("block") is not None
        return (text_of(recv_node) if recv_node is not None else None), text_of(name_node), args, has_block, name_node
    fn = node.child_by_field_name("function") or (node.named_children[0] if node.named_child_count else None)
    if fn is None:
        return None
    receiver, name, name_node = _split_callee(fn, text_of)
    args = node.child_by_field_name("arguments")
    has_block = False
    for child in node.named_children[1:]:
        if child.type in _ARG_LIST_TYPES and args is None:
            args = child
        elif child.type in _BLOCK_TYPES:
            has_block = True
        elif child.type == "call_suffix":  # Swift: `(args) { closure }`
            for sub in child.named_children:
                if sub.type in _ARG_LIST_TYPES:
                    args = sub
                elif sub.type in _BLOCK_TYPES:
                    has_block = True
    return receiver, name, args, has_block, name_node


def find_calls(text: str, lang: str, names: frozenset[str] | set[str] | None = None) -> list[CallSite] | None:
    """Mọi lời gọi hàm trong `text` (lọc theo tên nếu có). `None` khi không có grammar (resolver tự dùng regex)."""
    parser = _parser(lang)
    if parser is None:
        return None
    raw = text.encode("utf-8")
    try:
        tree = parser.parse(raw)
    except Exception:  # pragma: no cover
        return None
    to_char = _byte_to_char_index(text)

    def text_of(n: Any) -> str:
        return raw[n.start_byte : n.end_byte].decode("utf-8", "replace")

    out: list[CallSite] = []
    stack = [tree.root_node]
    while stack:
        node = stack.pop()
        if "comment" in node.type:
            continue
        stack.extend(node.children)
        if node.type not in _CALL_NODE_TYPES:
            continue
        parts = _call_parts(node, text_of)
        if parts is None:
            continue
        receiver, name, args_node, has_block, name_node = parts
        name = name.strip()
        if names is not None and name not in names:
            continue
        args: tuple[str, ...] = ()
        args_open = -1
        if args_node is not None:
            args = tuple(text_of(a).strip() for a in args_node.named_children if "comment" not in a.type)
            if raw[args_node.start_byte : args_node.start_byte + 1] == b"(":
                args_open = to_char(args_node.start_byte)
        out.append(
            CallSite(
                start=to_char(node.start_byte),
                end=to_char(node.end_byte),
                line=node.start_point[0] + 1,
                receiver=receiver.strip() if receiver else None,
                name=name,
                args=args,
                args_open=args_open,
                has_block=has_block,
                name_start=to_char(name_node.start_byte),
            )
        )
    out.sort(key=lambda c: c.start)
    return out
