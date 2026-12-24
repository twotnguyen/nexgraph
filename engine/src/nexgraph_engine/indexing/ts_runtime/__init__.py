"""Runtime Tree-sitter an toàn đa luồng cho CST outline và trích xuất cục bộ (C06).

Mỗi luồng giữ riêng một `Parser` (và trạng thái external scanner) qua `threading.local()`, chỉ dùng
chung đối tượng `Language` bất biến, tránh lỗi race condition hoặc state toàn cục giữa các luồng.
"""
from __future__ import annotations

import threading
from pathlib import PurePosixPath
from typing import Any

from tree_sitter import Language, Parser, Tree

_EXT_TO_LANG: dict[str, str] = {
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
    ".hh": "cpp",
    ".hxx": "cpp",
    ".cs": "csharp",
    ".json": "json",
}

SUPPORTED_LANGUAGES = frozenset(_EXT_TO_LANG.values())

_LANG_LOCK = threading.Lock()
_LANGUAGES: dict[str, Language] = {}
_THREAD_PARSERS = threading.local()


def language_for_path(rel_path: str) -> str | None:
    """Trả tên ngôn ngữ Tree-sitter hỗ trợ theo đuôi tệp, hoặc None nếu chưa hỗ trợ."""
    ext = PurePosixPath(rel_path.replace("\\", "/")).suffix.lower()
    return _EXT_TO_LANG.get(ext)


def _load_language(lang_key: str) -> Language:
    with _LANG_LOCK:
        cached = _LANGUAGES.get(lang_key)
        if cached is not None:
            return cached
        raw_lang: Any
        if lang_key == "python":
            import tree_sitter_python
            raw_lang = tree_sitter_python.language()
        elif lang_key == "typescript":
            import tree_sitter_typescript
            raw_lang = tree_sitter_typescript.language_typescript()
        elif lang_key == "tsx":
            import tree_sitter_typescript
            raw_lang = tree_sitter_typescript.language_tsx()
        elif lang_key in ("javascript", "jsx"):
            import tree_sitter_javascript
            raw_lang = tree_sitter_javascript.language()
        elif lang_key == "go":
            import tree_sitter_go
            raw_lang = tree_sitter_go.language()
        elif lang_key == "rust":
            import tree_sitter_rust
            raw_lang = tree_sitter_rust.language()
        elif lang_key == "java":
            import tree_sitter_java
            raw_lang = tree_sitter_java.language()
        elif lang_key == "c":
            import tree_sitter_c
            raw_lang = tree_sitter_c.language()
        elif lang_key == "cpp":
            import tree_sitter_cpp
            raw_lang = tree_sitter_cpp.language()
        elif lang_key == "csharp":
            import tree_sitter_c_sharp
            raw_lang = tree_sitter_c_sharp.language()
        elif lang_key == "json":
            import tree_sitter_json
            raw_lang = tree_sitter_json.language()
        else:
            raise ValueError(f"Ngôn ngữ Tree-sitter chưa hỗ trợ: {lang_key!r}")
        lang = Language(raw_lang)
        _LANGUAGES[lang_key] = lang
        return lang


def get_parser(lang_key: str) -> Parser:
    """Trả `Parser` gắn riêng cho luồng hiện tại (không chia sẻ trạng thái scanner giữa các luồng)."""
    parsers: dict[str, Parser] | None = getattr(_THREAD_PARSERS, "by_lang", None)
    if parsers is None:
        parsers = {}
        _THREAD_PARSERS.by_lang = parsers
    parser = parsers.get(lang_key)
    if parser is None:
        parser = Parser(_load_language(lang_key))
        parsers[lang_key] = parser
    return parser


def parse_bytes(lang_key: str, source: bytes) -> Tree:
    """Phân tích CST từ `source` bytes bằng parser riêng của luồng hiện tại."""
    return get_parser(lang_key).parse(source)
