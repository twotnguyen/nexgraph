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
    "heredoc",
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

    return {"go": go, "php": php, "ruby": ruby, "rust": rust, "swift": swift, "java": java, "kotlin": kotlin}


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
    while stack:
        node = stack.pop()
        node_type = node.type
        if "comment" in node_type:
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
