"""Tìm kiếm theo cấu trúc AST/CST và đánh giá luật khai báo bằng ast-grep & Tree-sitter.

Hỗ trợ 3 chế độ chỉ đọc:
- `mode='ast'` (mặc định): tìm pattern ast-grep trong các tệp thuộc đồ thị (giữ nguyên hợp đồng v1).
- `mode='cst'` (G023 C07): ánh xạ buffer ↔ byte ↔ UTF-16 (kể cả sau emoji), chọn nút CST nhỏ nhất,
  phân tích scope/shadowing, trường `name_child`, vùng ngôn ngữ nhúng (`injection`), nút `ERROR`/`MISSING`
  khi có lỗi cú pháp cục bộ, và truy vấn S-expression / pattern.
- `mode='rules'` (G023 D05): phân tích & chạy luật YAML/JSON AST khai báo với cặp test dương/âm,
  quản lý ngoại lệ (`exemption`) có lý do, kiểm containment thư mục (`ast-grep #3120`), tách lỗi từng
  luật (`rule_errors`) mà không làm hỏng kết quả các luật hợp lệ, và tuyệt đối không thực thi JS/code.

Thư viện `ast-grep-py` 0.51.x ném panic (không bắt bằng `except Exception`) khi nhận tên ngôn ngữ lạ,
nên mọi ngôn ngữ luôn được chuẩn hoá và lọc qua danh sách trắng (`SUPPORTED_LANGS` / `SUPPORTED_CST_LANGS`)
trước khi gọi `SgRoot` hay Tree-sitter. Mọi kết quả đều tôn trọng `SourcePolicy` khi được truyền.
"""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import stat
import time
from bisect import bisect_right
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath
from typing import Any, Literal

import tree_sitter
import tree_sitter_language_pack as _tlp
import yaml

from nexgraph_engine.analysis.query.project_files import read_source_text
from nexgraph_engine.analysis.query.source_policy import (
    MAX_MODEL_SOURCE_BYTES,
    SourcePolicy,
    protected_source,
)
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import UnsafeProjectPathError, read_contained_text, resolve_contained_path
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.indexing.ts_runtime import get_parser as _core_ts_parser
from nexgraph_engine.storage.store.graph_store import GraphStore

_SgRoot: Any = None
try:
    from ast_grep_py import SgRoot as _SgRootImported

    _SgRoot = _SgRootImported
except Exception:  # pragma: no cover - môi trường thiếu gói: báo RuntimeError khi gọi
    _SgRoot = None

# Ngôn ngữ đã kiểm chứng `SgRoot(code, lang)` chạy được ở ast-grep-py 0.51.4. Không thêm
# tên chưa kiểm chứng: tên lạ khiến tiến trình Rust panic thay vì ném lỗi Python thường.
SUPPORTED_LANGS = frozenset({
    "python", "typescript", "tsx", "javascript", "jsx", "java", "go", "rust", "php",
    "csharp", "dart", "c", "cpp", "ruby", "html", "json", "yaml", "kotlin", "swift",
    "scala", "lua", "css", "bash",
})

# Ngôn ngữ Tree-sitter bổ sung chỉ dùng cho chế độ CST (`ts_runtime` + `tree-sitter-language-pack`).
SUPPORTED_CST_LANGS = SUPPORTED_LANGS | frozenset({"solidity", "sql"})

_LANG_ALIASES = {
    "py": "python", "ts": "typescript", "js": "javascript", "rs": "rust", "golang": "go",
    "c_sharp": "csharp", "c#": "csharp", "cs": "csharp", "cxx": "cpp", "c++": "cpp",
    "yml": "yaml", "htm": "html", "sh": "bash", "shell": "bash", "sol": "solidity",
}

_EXT_TO_LANG = {
    ".py": "python", ".pyi": "python",
    ".ts": "typescript", ".mts": "typescript", ".cts": "typescript",
    ".tsx": "tsx",
    ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript",
    ".jsx": "jsx",
    ".java": "java", ".go": "go", ".rs": "rust", ".php": "php", ".cs": "csharp",
    ".dart": "dart", ".c": "c", ".h": "c",
    ".cpp": "cpp", ".cc": "cpp", ".cxx": "cpp", ".hpp": "cpp", ".hh": "cpp", ".hxx": "cpp",
    ".rb": "ruby", ".html": "html", ".htm": "html", ".json": "json",
    ".yaml": "yaml", ".yml": "yaml", ".kt": "kotlin", ".kts": "kotlin",
    ".swift": "swift", ".scala": "scala", ".sc": "scala", ".lua": "lua",
    ".css": "css", ".sh": "bash", ".bash": "bash",
}

_CST_EXT_TO_LANG = {
    **_EXT_TO_LANG,
    ".sol": "solidity",
    ".sql": "sql",
}

# Ngôn ngữ của đồ thị (discovery/extractor) -> tên ast-grep. Chỉ gồm giá trị đã hỗ trợ;
# đuôi tệp vẫn thắng mapping này (vd `.tsx` trong đồ thị là "typescript" nhưng cần "tsx").
_GRAPH_LANG_TO_AST = {
    "python": "python", "typescript": "typescript", "javascript": "javascript",
    "csharp": "csharp", "go": "go", "java": "java", "rust": "rust", "php": "php",
    "dart": "dart", "c": "c", "cpp": "cpp", "ruby": "ruby", "kotlin": "kotlin",
    "swift": "swift", "scala": "scala", "lua": "lua", "bash": "bash", "html": "html",
    "json": "json", "yaml": "yaml", "css": "css",
}

MAX_TEXT_CHARS = 500
MAX_RULE_BYTES = 256 * 1024
MAX_RULES_COUNT = 200
MAX_FIXTURE_FILES = 200
MAX_SEXP_CHARS = 2000

_BRACKET_PAIRS = {"(": ")", "[": "]", "{": "}"}
_CLOSING_BRACKETS = {")": "(", "]": "[", "}": "{"}
_HASH_COMMENT_LANGS = frozenset({"python", "ruby", "bash", "yaml"})
_SLASH_COMMENT_LANGS = frozenset({
    "typescript", "tsx", "javascript", "jsx", "java", "go", "rust", "php",
    "csharp", "dart", "c", "cpp", "kotlin", "swift", "scala", "css", "solidity",
})
_SEMICOLON_STMT_LANGS = frozenset({"csharp", "dart", "java", "rust", "c", "cpp"})
_STRICT_TREE_LANGS = frozenset({"python", "typescript", "tsx", "javascript", "jsx", "go", "html", "json"})
_TREE_CHECK_LANGS = _STRICT_TREE_LANGS | _SEMICOLON_STMT_LANGS | {"php"}
_JS_TS_LANGS = frozenset({"typescript", "tsx", "javascript", "jsx"})
_METAVAR_TOKEN_RE = re.compile(r"\$\$\$(?:[A-Z_][A-Z0-9_]*)?|\$[A-Z_][A-Z0-9_]*")
_IMPORT_EXPORT_METAVAR_RE = re.compile(r"^\s*(?:import|export)\b.*\$")

# D05: Chặn tuyệt đối các khoá thực thi mã/script/JS trong cấu hình luật AST.
_FORBIDDEN_RULE_KEYS = frozenset({
    "script", "js", "javascript", "eval", "exec", "command", "shell",
    "code_exec", "handler", "callback", "transform", "rewriter",
})
_RULE_SEVERITIES = frozenset({"error", "warning", "info", "hint"})
_RULE_CATEGORIES = frozenset({"sast", "smell", "design", "custom"})
_RULE_ALLOWED_CLAUSES = frozenset({
    "pattern", "kind", "regex", "inside", "has", "follows", "precedes",
    "all", "any", "not", "matches", "nthChild", "range", "stopBy", "field",
})

_CORE_TS_RUNTIME_LANGS = frozenset({
    "python", "typescript", "tsx", "javascript", "jsx", "go", "rust", "java", "c", "cpp", "csharp", "json",
})
_TLP_NAME_MAP = {"csharp": "c_sharp"}

_NAME_FALLBACK_CHILD_TYPES = frozenset({
    "identifier", "type_identifier", "field_identifier", "property_identifier",
    "dotted_name", "scoped_identifier", "name", "simple_identifier", "constant",
    "shorthand_property_identifier", "shorthand_property_identifier_pattern",
})

_SQL_INJECTION_RE = re.compile(
    r"(?:SELECT\s+.+\s+FROM\s+\w+|INSERT\s+INTO\s+\w+|UPDATE\s+\w+\s+SET\s+|"
    r"DELETE\s+FROM\s+\w+|CREATE\s+TABLE\s+\w+|ALTER\s+TABLE\s+\w+)",
    re.IGNORECASE | re.DOTALL,
)


def normalize_lang(lang: str) -> str:
    """Chuẩn hoá tên ngôn ngữ ast-grep người dùng truyền; `ValueError` khi không hỗ trợ."""
    key = _LANG_ALIASES.get(lang.strip().lower(), lang.strip().lower())
    if key not in SUPPORTED_LANGS:
        raise ValueError(
            f"Ngôn ngữ ast-grep không hỗ trợ: {lang!r} "
            f"(hỗ trợ: {', '.join(sorted(SUPPORTED_LANGS))})"
        )
    return key


def normalize_cst_lang(lang: str) -> str:
    """Chuẩn hoá tên ngôn ngữ CST (gồm cả solidity/sql); `ValueError` khi không hỗ trợ."""
    key = _LANG_ALIASES.get(lang.strip().lower(), lang.strip().lower())
    if key not in SUPPORTED_CST_LANGS:
        raise ValueError(
            f"Ngôn ngữ CST không hỗ trợ: {lang!r} "
            f"(hỗ trợ: {', '.join(sorted(SUPPORTED_CST_LANGS))})"
        )
    return key


def lang_for_path(
    rel_path: str,
    graph_language: str | None = None,
    explicit: str | None = None,
) -> str | None:
    """Ngôn ngữ ast-grep cho một tệp: tường minh thắng, rồi đuôi tệp, rồi ngôn ngữ đồ thị."""
    if explicit:
        return normalize_lang(explicit)
    lang = _EXT_TO_LANG.get(PurePosixPath(rel_path).suffix.lower())
    if lang is not None:
        return lang
    if graph_language:
        return _GRAPH_LANG_TO_AST.get(graph_language.strip().lower())
    return None


def cst_lang_for_path(
    rel_path: str,
    graph_language: str | None = None,
    explicit: str | None = None,
) -> str | None:
    """Ngôn ngữ CST cho một tệp: tường minh thắng, rồi đuôi tệp, rồi ngôn ngữ đồ thị."""
    if explicit:
        return normalize_cst_lang(explicit)
    lang = _CST_EXT_TO_LANG.get(PurePosixPath(rel_path).suffix.lower())
    if lang is not None:
        return lang
    if graph_language:
        gkey = graph_language.strip().lower()
        return _GRAPH_LANG_TO_AST.get(gkey) or (gkey if gkey in SUPPORTED_CST_LANGS else None)
    return None


_MULTI_CAP_RE = re.compile(r"\$\$\$([A-Z_][A-Z0-9_]*)")
_SINGLE_CAP_RE = re.compile(r"(?<!\$)\$([A-Z_][A-Z0-9_]*)")


def _pattern_capture_names(pattern: str) -> tuple[list[str], list[str]]:
    multi = list(dict.fromkeys(_MULTI_CAP_RE.findall(pattern)))
    multi_set = set(multi)
    single = [
        name for name in dict.fromkeys(_SINGLE_CAP_RE.findall(pattern))
        if name != "_" and name not in multi_set
    ]
    return single, multi


def _extract_captures(node: Any, single_names: list[str], multi_names: list[str]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for name in single_names:
        try:
            sub = node.get_match(name)
        except Exception:
            sub = None
        if sub is not None:
            out[name] = sub.text()[:MAX_TEXT_CHARS]
    for name in multi_names:
        try:
            subs = node.get_multiple_matches(name)
        except Exception:
            subs = []
        vals: list[str] = []
        for sub in subs:
            is_named = getattr(sub, "is_named", None)
            if callable(is_named):
                if not is_named():
                    continue
            elif sub.text().strip() == ",":
                continue
            vals.append(sub.text()[:MAX_TEXT_CHARS])
        out[name] = vals
    return out


def _span_tuple(rng: Any) -> tuple[tuple[int, int], tuple[int, int]]:
    return (rng.start.line, rng.start.column), (rng.end.line, rng.end.column)


def _is_excluded_span(
    span: tuple[tuple[int, int], tuple[int, int]],
    excluded_spans: list[tuple[tuple[int, int], tuple[int, int]]],
) -> bool:
    s_pos, e_pos = span
    return any(ex_s <= s_pos and e_pos <= ex_e for ex_s, ex_e in excluded_spans)


def _split_call_args(raw_args: str) -> list[str]:
    args: list[str] = []
    cur: list[str] = []
    depth_paren = 0
    depth_brack = 0
    depth_brace = 0
    quote: str | None = None
    escaped = False
    for ch in raw_args:
        if quote is not None:
            cur.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if ch in ("'", '"', "`"):
            quote = ch
            cur.append(ch)
            continue
        if ch == "(":
            depth_paren += 1
        elif ch == ")" and depth_paren > 0:
            depth_paren -= 1
        elif ch == "[":
            depth_brack += 1
        elif ch == "]" and depth_brack > 0:
            depth_brack -= 1
        elif ch == "{":
            depth_brace += 1
        elif ch == "}" and depth_brace > 0:
            depth_brace -= 1
        elif ch == "," and depth_paren == 0 and depth_brack == 0 and depth_brace == 0:
            part = "".join(cur).strip()
            if part:
                args.append(part)
            cur = []
            continue
        cur.append(ch)
    tail = "".join(cur).strip()
    if tail:
        args.append(tail)
    return args


def _skip_comment(pattern: str, i: int, *, allow_hash: bool, allow_slash: bool) -> int | None:
    n = len(pattern)
    ch = pattern[i]
    if allow_hash and ch == "#":
        nl = pattern.find("\n", i + 1)
        return n if nl == -1 else nl + 1
    if allow_slash and ch == "/" and i + 1 < n:
        nxt = pattern[i + 1]
        if nxt == "/":
            nl = pattern.find("\n", i + 2)
            return n if nl == -1 else nl + 1
        if nxt == "*":
            end = pattern.find("*/", i + 2)
            if end == -1:
                raise ValueError("Mẫu AST chưa hợp lệ: comment khối /* ... */ chưa đóng")
            return end + 2
    return None


def _skip_quoted_string(pattern: str, i: int, *, lang: str | None = None) -> int | None:
    n = len(pattern)
    ch = pattern[i]
    if ch in ('"', "`"):
        j = i + 1
        while j < n:
            if pattern[j] == "\\":
                j += 2
                continue
            if pattern[j] == ch:
                return j + 1
            j += 1
        raise ValueError(f"Mẫu AST chưa hợp lệ: chuỗi {ch}...{ch} chưa đóng")
    if ch == "'":
        j = i + 1
        while j < n and pattern[j] != "\n":
            if pattern[j] == "\\":
                j += 2
                continue
            if pattern[j] == "'":
                return j + 1
            j += 1
        if lang == "rust" and i + 1 < n and (pattern[i + 1].isalpha() or pattern[i + 1] == "_"):
            return i + 1
        raise ValueError("Mẫu AST chưa hợp lệ: chuỗi '...' chưa đóng")
    return None


def _check_balanced_delimiters(pattern: str, *, lang: str | None = None) -> None:
    stack: list[str] = []
    n = len(pattern)
    i = 0
    allow_hash = lang is None or lang in _HASH_COMMENT_LANGS
    allow_slash = lang is None or lang in _SLASH_COMMENT_LANGS
    while i < n:
        hash_ok = allow_hash and (lang is not None or i == 0 or pattern[i - 1].isspace())
        nxt_idx = _skip_comment(pattern, i, allow_hash=hash_ok, allow_slash=allow_slash)
        if nxt_idx is not None:
            i = nxt_idx
            continue
        str_idx = _skip_quoted_string(pattern, i, lang=lang)
        if str_idx is not None:
            i = str_idx
            continue
        ch = pattern[i]
        if ch in _BRACKET_PAIRS:
            stack.append(ch)
        elif ch in _CLOSING_BRACKETS:
            if lang == "bash" and ch == ")" and not stack:
                i += 1
                continue
            if not stack or stack[-1] != _CLOSING_BRACKETS[ch]:
                raise ValueError(f"Mẫu AST chưa hợp lệ: ngoặc '{ch}' không khớp")
            stack.pop()
        i += 1
    if stack:
        raise ValueError(f"Mẫu AST chưa hợp lệ: thiếu ngoặc đóng cho '{stack[-1]}'")


def _tree_errors(code: str, lang: str) -> list[str]:
    root_node = _SgRoot(code, lang).root()
    errs: list[str] = []
    stack = [root_node]
    while stack:
        node = stack.pop()
        kind = node.kind()
        is_missing = getattr(node, "is_missing", None)
        if kind == "ERROR" or (callable(is_missing) and is_missing()):
            errs.append(node.text().strip())
        children = list(node.children())
        if lang in _JS_TS_LANGS and kind in ("arguments", "formal_parameters"):
            prev_sep = False
            for child in children:
                ckind = child.kind()
                if ckind == "(":
                    prev_sep = True
                elif ckind == ",":
                    if prev_sep:
                        errs.append(",")
                    prev_sep = True
                elif ckind not in ("comment", ")"):
                    prev_sep = False
        stack.extend(children)
    return errs


def _has_tree_syntax_error(pattern: str, lang: str) -> bool:
    if _SgRoot is None or _IMPORT_EXPORT_METAVAR_RE.match(pattern):
        return False
    has_mv = "$" in pattern
    if has_mv and lang in ("php", "bash"):
        return False
    sanitized = _METAVAR_TOKEN_RE.sub("_ng_mv_", pattern) if has_mv else pattern
    if lang == "php":
        code = sanitized if sanitized.lstrip().startswith("<?") else f"<?php {sanitized};"
        errs = _tree_errors(code, lang)
    elif lang in _SEMICOLON_STMT_LANGS:
        errs = _tree_errors(sanitized, lang)
        if errs and not sanitized.rstrip().endswith((";", "}", "{", "(", ",", "=")):
            errs_semi = _tree_errors(f"{sanitized};", lang)
            if not errs_semi or (has_mv and all(e == "_ng_mv_" for e in errs_semi)):
                return False
    elif lang in _STRICT_TREE_LANGS:
        errs = _tree_errors(sanitized, lang)
    else:
        return False
    if not errs:
        return False
    return not (has_mv and all(e == "_ng_mv_" for e in errs))


def _validate_ast_pattern(pattern: str, *, lang: str | None = None, check_tree: bool = True) -> None:
    if not isinstance(pattern, str) or not pattern.strip():
        raise ValueError("pattern ast-grep rỗng")
    _check_balanced_delimiters(pattern, lang=lang)
    if check_tree and lang is not None and _has_tree_syntax_error(pattern, lang):
        raise ValueError(f"Mẫu AST chưa hợp lệ cho {lang}")


def build_ast_pattern(snippet: str, lang: str | None = None) -> dict[str, Any]:
    """Biến đoạn mã lời gọi được chọn thành mẫu ast-grep có biến bắt (`$ARG` / `$ARG1, $ARG2`)."""
    raw = (snippet or "").strip()
    if not raw:
        raise ValueError("Đoạn mã chọn rỗng")
    norm_lang = normalize_lang(lang) if lang else None
    cleaned = raw.rstrip(";").strip()
    open_idx = cleaned.find("(")
    close_idx = cleaned.rfind(")")
    captures: list[str] = []
    if open_idx > 0 and close_idx > open_idx and cleaned[close_idx + 1:].strip() == "":
        callee = cleaned[:open_idx].rstrip()
        inner = cleaned[open_idx + 1:close_idx].strip()
        if not inner:
            pattern = f"{callee}()"
        else:
            args = _split_call_args(inner)
            if len(args) <= 1:
                captures = ["ARG"]
                pattern = f"{callee}($ARG)"
            else:
                captures = [f"ARG{i}" for i in range(1, len(args) + 1)]
                pattern = f"{callee}({', '.join(f'${c}' for c in captures)})"
    else:
        pattern = cleaned
        single, multi = _pattern_capture_names(pattern)
        captures = [*single, *multi]

    _validate_ast_pattern(pattern, lang=norm_lang, check_tree=norm_lang is not None)
    if norm_lang is not None and _SgRoot is not None:
        try:
            list(_SgRoot("", norm_lang).root().find_all({"rule": {"pattern": pattern}}))
        except RuntimeError as exc:
            raise ValueError(f"Pattern ast-grep không hợp lệ cho {norm_lang}: {exc}") from exc

    return {
        "pattern": pattern,
        "captures": captures,
        "lang": norm_lang,
        "source": raw,
    }


def find_in_text(
    code: str,
    pattern: str,
    lang: str,
    *,
    captures: bool = False,
    context: int = 0,
    exclude_pattern: str | None = None,
    _validate_syntax: bool = True,
) -> list[dict]:
    """Chạy một pattern trên một đoạn mã: trả vị trí 1-based (end exclusive) + text cắt 500 ký tự."""
    if _SgRoot is None:
        raise RuntimeError("ast-grep (ast_grep_py) chưa được cài trong engine")
    if isinstance(context, bool) or not isinstance(context, int) or context < 0:
        raise ValueError("context phải là số nguyên >= 0")
    if exclude_pattern is not None and (not isinstance(exclude_pattern, str) or not exclude_pattern.strip()):
        raise ValueError("exclude_pattern ast-grep rỗng")
    # Luôn khoá danh sách trắng SUPPORTED_LANGS trước khi gọi SgRoot để tránh panic ở ast-grep-py.
    safe_lang = normalize_lang(lang)
    _validate_ast_pattern(pattern, lang=safe_lang, check_tree=_validate_syntax)
    if exclude_pattern is not None:
        _validate_ast_pattern(exclude_pattern, lang=safe_lang, check_tree=_validate_syntax)
    ctx_lines = min(context, 20)
    try:
        root_node = _SgRoot(code, safe_lang).root()
        nodes = list(root_node.find_all({"rule": {"pattern": pattern}}))
        excluded_spans: list[tuple[tuple[int, int], tuple[int, int]]] = []
        if exclude_pattern:
            excluded_nodes = list(root_node.find_all({"rule": {"pattern": exclude_pattern}}))
            excluded_spans = [_span_tuple(ex.range()) for ex in excluded_nodes]
    except RuntimeError as exc:
        raise ValueError(f"Pattern ast-grep không hợp lệ cho {safe_lang}: {exc}") from exc

    single_names, multi_names = _pattern_capture_names(pattern) if captures else ([], [])
    lines = code.splitlines() if ctx_lines > 0 else []

    out: list[dict] = []
    for node in nodes:
        rng = node.range()
        if excluded_spans and _is_excluded_span(_span_tuple(rng), excluded_spans):
            continue
        start_line = rng.start.line + 1
        end_line = rng.end.line + 1
        item: dict[str, Any] = {
            "line": start_line,
            "column": rng.start.column + 1,
            "end_line": end_line,
            "end_column": rng.end.column + 1,
            "text": node.text()[:MAX_TEXT_CHARS],
        }
        if captures:
            item["captures"] = _extract_captures(node, single_names, multi_names)
        if ctx_lines > 0:
            before_start = max(1, start_line - ctx_lines)
            after_end = min(len(lines), end_line + ctx_lines)
            item["context_before"] = [
                {"line": ln, "text": lines[ln - 1][:MAX_TEXT_CHARS]}
                for ln in range(before_start, start_line)
                if 1 <= ln <= len(lines)
            ]
            item["context_after"] = [
                {"line": ln, "text": lines[ln - 1][:MAX_TEXT_CHARS]}
                for ln in range(end_line + 1, after_end + 1)
                if 1 <= ln <= len(lines)
            ]
        out.append(item)
    return out


# =================================================================================================
# C07 · Buffer ↔ Byte ↔ UTF-16 Mapper, Scope/Shadowing, `name_child`, Injections & CST
# =================================================================================================


def _utf16_len(text: str) -> int:
    return len(text.encode("utf-16-le")) // 2


class BufferPositionMapper:
    """Ánh xạ chính xác offset byte UTF-8, chỉ số ký tự Python và dòng/cột UTF-16 trên cùng buffer."""

    def __init__(self, text: str, *, revision: str | None = None) -> None:
        self.text = text
        self.source_bytes = text.encode("utf-8", errors="replace")
        self.revision = revision or hashlib.sha256(self.source_bytes).hexdigest()
        self._line_byte_starts: list[int] = [0]
        self._line_char_starts: list[int] = [0]
        self._line_texts: list[str] = []

        byte_pos = 0
        char_pos = 0
        cur_chars: list[str] = []
        for ch in text:
            ch_bytes = len(ch.encode("utf-8"))
            if ch == "\n":
                line_str = "".join(cur_chars)
                if line_str.endswith("\r"):
                    line_str = line_str[:-1]
                self._line_texts.append(line_str)
                cur_chars = []
                byte_pos += ch_bytes
                char_pos += 1
                self._line_byte_starts.append(byte_pos)
                self._line_char_starts.append(char_pos)
            else:
                cur_chars.append(ch)
                byte_pos += ch_bytes
                char_pos += 1
        tail = "".join(cur_chars)
        if tail.endswith("\r"):
            tail = tail[:-1]
        self._line_texts.append(tail)

    def byte_to_position(self, byte_offset: int) -> dict[str, int]:
        clamped = max(0, min(int(byte_offset), len(self.source_bytes)))
        line_idx = bisect_right(self._line_byte_starts, clamped) - 1
        line_start = self._line_byte_starts[line_idx]
        prefix = self.source_bytes[line_start:clamped].decode("utf-8", errors="replace")
        # Snap byte_offset về biên ký tự UTF-8 hợp lệ để round-trip không cắt giữa ký tự đa byte.
        actual_byte = line_start + len(prefix.encode("utf-8"))
        return {
            "line": line_idx,
            "utf16_col": _utf16_len(prefix),
            "byte_offset": actual_byte,
        }

    def utf16_to_position(self, line: int, utf16_col: int) -> dict[str, int]:
        line_idx = max(0, min(int(line), len(self._line_texts) - 1))
        line_text = self._line_texts[line_idx]
        u16_bytes = line_text.encode("utf-16-le")
        target_u16 = max(0, int(utf16_col)) * 2
        u16_end = min(target_u16, len(u16_bytes))
        if u16_end >= 2 and u16_end % 2 == 0:
            code_unit = int.from_bytes(u16_bytes[u16_end - 2:u16_end], "little")
            if 0xD800 <= code_unit <= 0xDBFF:
                u16_end -= 2
        prefix = u16_bytes[:u16_end].decode("utf-16-le", errors="ignore")
        byte_offset = self._line_byte_starts[line_idx] + len(prefix.encode("utf-8"))
        return {
            "line": line_idx,
            "utf16_col": _utf16_len(prefix),
            "byte_offset": byte_offset,
        }

    def char_to_position(self, char_index: int) -> dict[str, int]:
        clamped = max(0, min(int(char_index), len(self.text)))
        line_idx = bisect_right(self._line_char_starts, clamped) - 1
        line_char_start = self._line_char_starts[line_idx]
        prefix = self.text[line_char_start:clamped]
        if prefix.endswith("\r"):
            prefix = prefix[:-1]
        byte_offset = self._line_byte_starts[line_idx] + len(prefix.encode("utf-8"))
        return {
            "line": line_idx,
            "utf16_col": _utf16_len(prefix),
            "byte_offset": byte_offset,
        }

    def range_from_bytes(self, start_byte: int, end_byte: int) -> dict[str, dict[str, int]]:
        s = min(start_byte, end_byte)
        e = max(start_byte, end_byte)
        return {
            "start": self.byte_to_position(s),
            "end": self.byte_to_position(e),
        }

    def range_from_chars(self, start_char: int, end_char: int) -> dict[str, dict[str, int]]:
        s = min(start_char, end_char)
        e = max(start_char, end_char)
        return {
            "start": self.char_to_position(s),
            "end": self.char_to_position(e),
        }

    def slice_range(self, cst_range: dict[str, dict[str, int]]) -> str:
        start_b = max(0, int(cst_range["start"]["byte_offset"]))
        end_b = min(len(self.source_bytes), int(cst_range["end"]["byte_offset"]))
        if end_b < start_b:
            return ""
        return self.source_bytes[start_b:end_b].decode("utf-8", errors="replace")


def _ts_language_for_cst(cst_lang: str) -> tree_sitter.Language:
    safe = normalize_cst_lang(cst_lang)
    if safe in _CORE_TS_RUNTIME_LANGS:
        lang_obj = _core_ts_parser(safe).language
        assert lang_obj is not None
        return lang_obj
    tlp_name = _TLP_NAME_MAP.get(safe, safe)
    return _tlp.get_language(tlp_name)


def _parse_cst_tree(source_bytes: bytes, cst_lang: str) -> tree_sitter.Tree:
    safe = normalize_cst_lang(cst_lang)
    if safe in _CORE_TS_RUNTIME_LANGS:
        return _core_ts_parser(safe).parse(source_bytes)
    lang_obj = _ts_language_for_cst(safe)
    return tree_sitter.Parser(lang_obj).parse(source_bytes)


def _node_text(source_bytes: bytes, node: tree_sitter.Node) -> str:
    return source_bytes[node.start_byte:node.end_byte].decode("utf-8", errors="replace")


def _resolve_name_child(source_bytes: bytes, node: tree_sitter.Node) -> str | None:
    """Lấy trường `name`; khi grammar không đặt trường `name`, tìm định danh con (`name_child`)."""
    name_node = node.child_by_field_name("name")
    if name_node is not None:
        txt = _node_text(source_bytes, name_node).strip()
        return txt[:MAX_TEXT_CHARS] if txt else None
    if node.type in _NAME_FALLBACK_CHILD_TYPES:
        txt = _node_text(source_bytes, node).strip()
        return txt[:MAX_TEXT_CHARS] if txt else None
    for child in node.named_children:
        if child.type in _NAME_FALLBACK_CHILD_TYPES:
            txt = _node_text(source_bytes, child).strip()
            if txt:
                return txt[:MAX_TEXT_CHARS]
        if child.type == "variable_declarator":
            nested = _resolve_name_child(source_bytes, child)
            if nested:
                return nested
    return None


def _collect_cst_errors(
    node: tree_sitter.Node,
    mapper: BufferPositionMapper,
    out: list[dict[str, Any]],
) -> None:
    stack: list[tree_sitter.Node] = [node]
    while stack:
        cur = stack.pop()
        is_missing = bool(getattr(cur, "is_missing", False))
        if cur.type == "ERROR" or is_missing:
            raw = _node_text(mapper.source_bytes, cur)[:MAX_TEXT_CHARS]
            out.append({
                "kind": "MISSING" if is_missing else "ERROR",
                "range": mapper.range_from_bytes(cur.start_byte, cur.end_byte),
                "text": raw,
                "expected": cur.type if is_missing else None,
            })
            if cur.type == "ERROR":
                # Không đi sâu vào nội bộ ERROR, nhưng các anh em hợp lệ trong stack vẫn được giữ.
                continue
        if getattr(cur, "has_error", False) or is_missing:
            stack.extend(reversed(cur.children))


def _detect_injections(
    root: tree_sitter.Node,
    cst_lang: str,
    mapper: BufferPositionMapper,
) -> list[dict[str, Any]]:
    """Phát hiện vùng ngôn ngữ nhúng (`<script>`, `<style>`, chuỗi/template SQL)."""
    injections: list[dict[str, Any]] = []
    stack: list[tree_sitter.Node] = [root]
    while stack:
        node = stack.pop()
        ntype = node.type
        if cst_lang == "html" and ntype in ("script_element", "style_element"):
            raw_child = next((c for c in node.children if c.type == "raw_text"), None)
            if raw_child is not None and raw_child.end_byte > raw_child.start_byte:
                inj_lang = "javascript" if ntype == "script_element" else "css"
                preview = _node_text(mapper.source_bytes, raw_child).strip()[:120]
                injections.append({
                    "language": inj_lang,
                    "parent_language": cst_lang,
                    "range": mapper.range_from_bytes(raw_child.start_byte, raw_child.end_byte),
                    "preview": preview,
                })
            continue
        if cst_lang != "sql" and ntype in (
            "string", "string_literal", "template_string", "raw_string_literal", "interpreted_string_literal",
        ):
            raw_txt = _node_text(mapper.source_bytes, node)
            if _SQL_INJECTION_RE.search(raw_txt):
                injections.append({
                    "language": "sql",
                    "parent_language": cst_lang,
                    "range": mapper.range_from_bytes(node.start_byte, node.end_byte),
                    "preview": raw_txt.strip()[:120],
                })
        stack.extend(reversed(node.children))
    injections.sort(key=lambda r: (r["range"]["start"]["byte_offset"], r["range"]["end"]["byte_offset"]))
    return injections


_PY_SCOPE_NODES = frozenset({
    "function_definition", "async_function_definition", "class_definition",
    "lambda", "list_comprehension", "dictionary_comprehension", "set_comprehension", "generator_expression",
})
_BLOCK_SCOPE_NODES = frozenset({
    "function_declaration", "function_expression", "arrow_function", "method_definition",
    "generator_function", "generator_function_declaration", "class_declaration",
    "statement_block", "block", "compound_statement", "for_statement",
    "for_in_statement", "for_of_statement", "catch_clause", "contract_declaration", "function_definition",
})


def _creates_scope(node: tree_sitter.Node, cst_lang: str) -> bool:
    if cst_lang == "python":
        return node.type in _PY_SCOPE_NODES
    return node.type in _BLOCK_SCOPE_NODES


def _extract_param_names(param_node: tree_sitter.Node, source_bytes: bytes) -> list[tuple[str, tree_sitter.Node]]:
    out: list[tuple[str, tree_sitter.Node]] = []
    stack = [param_node]
    while stack:
        cur = stack.pop()
        if cur.type == "identifier":
            name = _node_text(source_bytes, cur).strip()
            if name and name not in ("self", "cls"):
                out.append((name, cur))
            continue
        if cur.type in ("typed_parameter", "default_parameter", "typed_default_parameter", "required_parameter", "optional_parameter", "parameter_declaration"):
            name_child = cur.child_by_field_name("name") or cur.child_by_field_name("pattern")
            if name_child is not None and name_child.type == "identifier":
                name = _node_text(source_bytes, name_child).strip()
                if name and name not in ("self", "cls"):
                    out.append((name, name_child))
                continue
        stack.extend(reversed(cur.named_children))
    return out


def _binding_if_ident(node: tree_sitter.Node | None, kind: str, source_bytes: bytes) -> tuple[str, str, tree_sitter.Node] | None:
    if node is None:
        return None
    txt = _node_text(source_bytes, node).strip()
    return (txt, kind, node) if txt else None


def _collect_var_bindings(
    node: tree_sitter.Node,
    cst_lang: str,
    source_bytes: bytes,
) -> list[tuple[str, str, tree_sitter.Node]]:
    ntype = node.type
    found: list[tuple[str, str, tree_sitter.Node]] = []
    if ntype == "assignment" and cst_lang == "python":
        left = node.child_by_field_name("left")
        if left is not None and left.type == "identifier" and (b := _binding_if_ident(left, "variable", source_bytes)):
            found.append(b)
    elif ntype == "variable_declarator":
        name_node = node.child_by_field_name("name")
        if name_node is not None and name_node.type == "identifier" and (b := _binding_if_ident(name_node, "variable", source_bytes)):
            found.append(b)
    elif ntype in ("short_var_declaration", "var_spec", "const_spec"):
        left = node.child_by_field_name("left") or node.child_by_field_name("name")
        if left is not None:
            targets = [left] if left.type == "identifier" else [c for c in left.named_children if c.type == "identifier"]
            for ch in targets:
                if (b := _binding_if_ident(ch, "variable", source_bytes)):
                    found.append(b)
    elif ntype == "let_declaration":
        pat = node.child_by_field_name("pattern")
        if pat is not None and pat.type == "identifier" and (b := _binding_if_ident(pat, "variable", source_bytes)):
            found.append(b)
    elif ntype == "state_variable_declaration":
        name_txt = _resolve_name_child(source_bytes, node)
        if name_txt:
            ident = next((c for c in node.named_children if c.type == "identifier"), node)
            found.append((name_txt, "property", ident))
    return found


def _collect_local_bindings_for_node(
    node: tree_sitter.Node,
    cst_lang: str,
    source_bytes: bytes,
) -> list[tuple[str, str, tree_sitter.Node]]:
    """Trích khai báo biến/hàm/lớp/import trực tiếp tại một nút CST: `(name, kind, decl_node)`."""
    ntype = node.type
    if ntype in ("function_definition", "async_function_definition", "function_declaration", "generator_function_declaration", "method_definition"):
        b = _binding_if_ident(node.child_by_field_name("name"), "function", source_bytes)
        return [b] if b else []
    if ntype in ("class_definition", "class_declaration", "contract_declaration"):
        b = _binding_if_ident(node.child_by_field_name("name"), "class", source_bytes)
        return [b] if b else []
    return _collect_var_bindings(node, cst_lang, source_bytes)


class _ScopeTable:
    """Lưu bảng scope cha/con, khai báo biến và quan hệ shadowing theo byte range."""

    def __init__(self, mapper: BufferPositionMapper) -> None:
        self.mapper = mapper
        self.scopes: list[dict[str, Any]] = []
        self.scope_spans: list[tuple[int, int, str, str | None]] = []  # (start_b, end_b, scope_id, parent_id)
        self._bindings_by_scope: dict[str, dict[str, dict[str, Any]]] = {}
        self._parent_of: dict[str, str | None] = {}
        self._counter = 0

    def new_scope(self, start_byte: int, end_byte: int, parent_id: str | None) -> str:
        sid = f"scope:{self._counter}"
        self._counter += 1
        self._parent_of[sid] = parent_id
        self._bindings_by_scope[sid] = {}
        self.scope_spans.append((start_byte, end_byte, sid, parent_id))
        return sid

    def add_binding(self, scope_id: str, name: str, kind: str, decl_node: tree_sitter.Node) -> None:
        existing = self._bindings_by_scope[scope_id].get(name)
        if existing is not None:
            return
        entry: dict[str, Any] = {
            "name": name,
            "kind": kind,
            "scope_id": scope_id,
            "parent_scope_id": self._parent_of[scope_id],
            "shadowed_by": None,
            "shadows": None,
            "declaration_range": self.mapper.range_from_bytes(decl_node.start_byte, decl_node.end_byte),
        }
        # Kiểm tra shadowing ngược lên các scope cha.
        anc = self._parent_of[scope_id]
        while anc is not None:
            outer = self._bindings_by_scope.get(anc, {}).get(name)
            if outer is not None:
                entry["shadows"] = f"{anc}:{name}"
                if outer["shadowed_by"] is None:
                    outer["shadowed_by"] = f"{scope_id}:{name}"
                break
            anc = self._parent_of.get(anc)
        self._bindings_by_scope[scope_id][name] = entry
        self.scopes.append(entry)

    def scope_id_at(self, byte_offset: int) -> str:
        best_sid = "scope:0"
        best_span = 1 << 60
        for s_b, e_b, sid, _ in self.scope_spans:
            if s_b <= byte_offset <= e_b and (e_b - s_b) <= best_span:
                best_span = e_b - s_b
                best_sid = sid
        return best_sid

    def resolve_binding(self, name: str, byte_offset: int) -> dict[str, Any] | None:
        sid: str | None = self.scope_id_at(byte_offset)
        while sid is not None:
            found = self._bindings_by_scope.get(sid, {}).get(name)
            if found is not None:
                return found
            sid = self._parent_of.get(sid)
        return None


def _analyze_scopes(
    root: tree_sitter.Node,
    cst_lang: str,
    mapper: BufferPositionMapper,
) -> _ScopeTable:
    table = _ScopeTable(mapper)
    root_sid = table.new_scope(root.start_byte, root.end_byte, None)

    def visit(node: tree_sitter.Node, cur_sid: str) -> None:
        if node.type == "ERROR":
            return
        for b_name, b_kind, decl_node in _collect_local_bindings_for_node(node, cst_lang, mapper.source_bytes):
            table.add_binding(cur_sid, b_name, b_kind, decl_node)

        child_sid = cur_sid
        if node is not root and _creates_scope(node, cst_lang):
            child_sid = table.new_scope(node.start_byte, node.end_byte, cur_sid)
            params = node.child_by_field_name("parameters") or node.child_by_field_name("formal_parameters")
            if params is not None:
                for p_name, p_node in _extract_param_names(params, mapper.source_bytes):
                    table.add_binding(child_sid, p_name, "parameter", p_node)
            param_single = node.child_by_field_name("parameter")
            if param_single is not None and param_single.type == "identifier":
                ptxt = _node_text(mapper.source_bytes, param_single).strip()
                if ptxt:
                    table.add_binding(child_sid, ptxt, "parameter", param_single)

        for child in node.children:
            visit(child, child_sid)

    visit(root, root_sid)
    return table


def _node_to_cst_info(
    node: tree_sitter.Node,
    mapper: BufferPositionMapper,
    scope_table: _ScopeTable,
    *,
    field_name: str | None = None,
    depth: int = 0,
) -> dict[str, Any]:
    name_child = _resolve_name_child(mapper.source_bytes, node)
    resolved_scope: dict[str, Any] | None = None
    if node.type in _NAME_FALLBACK_CHILD_TYPES:
        ident = _node_text(mapper.source_bytes, node).strip()
        if ident:
            resolved_scope = scope_table.resolve_binding(ident, node.start_byte)
    elif name_child:
        resolved_scope = scope_table.resolve_binding(name_child, node.start_byte)

    info: dict[str, Any] = {
        "id": f"{node.start_byte}:{node.end_byte}:{node.type}",
        "type": node.type,
        "kind": node.type,
        "is_named": bool(node.is_named),
        "field_name": field_name,
        "name_child": name_child,
        "text_preview": _node_text(mapper.source_bytes, node)[:MAX_TEXT_CHARS],
        "range": mapper.range_from_bytes(node.start_byte, node.end_byte),
        "scope": resolved_scope,
    }
    if depth > 0 and node.children:
        info["children"] = [
            _node_to_cst_info(
                c,
                mapper,
                scope_table,
                field_name=node.field_name_for_child(idx),
                depth=depth - 1,
            )
            for idx, c in enumerate(node.children[:50])
        ]
    return info


def _find_smallest_node_trail(
    root: tree_sitter.Node,
    target_byte: int,
) -> list[tuple[tree_sitter.Node, str | None]]:
    trail: list[tuple[tree_sitter.Node, str | None]] = [(root, None)]
    cur = root
    while cur.children:
        picked: tuple[tree_sitter.Node, str | None] | None = None
        for idx, ch in enumerate(cur.children):
            if ch.start_byte <= target_byte < ch.end_byte:
                picked = (ch, cur.field_name_for_child(idx))
                break
        if picked is None:
            for idx, ch in enumerate(cur.children):
                if ch.start_byte <= target_byte <= ch.end_byte and ch.is_named:
                    picked = (ch, cur.field_name_for_child(idx))
                    break
        if picked is None:
            break
        trail.append(picked)
        cur = picked[0]
    return trail


def inspect_cst_selection(
    code: str,
    lang: str,
    *,
    file: str = "<buffer>",
    line: int | None = None,
    utf16_col: int | None = None,
    byte_offset: int | None = None,
    buffer_version: str | int | None = None,
    revision: str | None = None,
    expected_revision: str | None = None,
) -> dict[str, Any]:
    """Phân tích CST tại một vị trí (theo `byte_offset` hoặc `line` + `utf16_col` 0-based)."""
    safe_lang = normalize_cst_lang(lang)
    mapper = BufferPositionMapper(code, revision=revision)
    if expected_revision is not None and expected_revision != mapper.revision:
        raise ValueError(
            f"Phiên bản buffer không khớp (kỳ vọng {expected_revision}, thực tế {mapper.revision})"
        )
    if byte_offset is not None:
        if isinstance(byte_offset, bool) or byte_offset < 0:
            raise ValueError("byte_offset phải là số nguyên >= 0")
        pos = mapper.byte_to_position(byte_offset)
        target_byte = pos["byte_offset"]
    elif line is not None:
        if isinstance(line, bool) or line < 0:
            raise ValueError("line (0-based) phải >= 0")
        col = 0 if utf16_col is None else utf16_col
        if isinstance(col, bool) or col < 0:
            raise ValueError("utf16_col phải >= 0")
        pos = mapper.utf16_to_position(line, col)
        target_byte = pos["byte_offset"]
    else:
        target_byte = 0

    tree = _parse_cst_tree(mapper.source_bytes, safe_lang)
    root = tree.root_node
    errors: list[dict[str, Any]] = []
    if getattr(root, "has_error", False) or getattr(root, "is_missing", False):
        _collect_cst_errors(root, mapper, errors)
    scope_table = _analyze_scopes(root, safe_lang, mapper)
    injections = _detect_injections(root, safe_lang, mapper)

    trail = _find_smallest_node_trail(root, target_byte)
    selected_ts, selected_field = trail[-1]
    selected_info = _node_to_cst_info(selected_ts, mapper, scope_table, field_name=selected_field, depth=1)
    ancestors_info = [
        _node_to_cst_info(anc, mapper, scope_table, field_name=fld, depth=0)
        for anc, fld in reversed(trail[:-1])
    ]

    return {
        "file": file,
        "language": safe_lang,
        "revision": mapper.revision,
        "buffer_version": buffer_version,
        "node": selected_info,
        "ancestors": ancestors_info,
        "errors": errors,
        "injections": injections,
        "scopes": scope_table.scopes,
    }


def _run_sexp_query(
    root: tree_sitter.Node,
    cst_lang: str,
    sexp: str,
    mapper: BufferPositionMapper,
    scope_table: _ScopeTable,
    limit: int,
) -> tuple[list[dict[str, Any]], bool]:
    if len(sexp) > MAX_SEXP_CHARS:
        raise ValueError(f"Truy vấn S-expression vượt giới hạn {MAX_SEXP_CHARS} ký tự")
    ts_lang = _ts_language_for_cst(cst_lang)
    try:
        query = tree_sitter.Query(ts_lang, sexp)
        cursor = tree_sitter.QueryCursor(query)
        raw_captures = cursor.captures(root)
    except Exception as exc:
        raise ValueError(f"Truy vấn S-expression không hợp lệ cho {cst_lang}: {exc}") from exc

    items: list[dict[str, Any]] = []
    truncated = False
    for cap_name, nodes in raw_captures.items():
        for ts_node in nodes:
            if len(items) >= limit:
                truncated = True
                break
            info = _node_to_cst_info(ts_node, mapper, scope_table, depth=0)
            items.append({
                "capture": cap_name,
                "node": info,
                "scope": info.get("scope"),
            })
        if truncated:
            break
    items.sort(key=lambda c: (c["node"]["range"]["start"]["byte_offset"], c["capture"]))
    return items, truncated


def query_cst_in_text(
    code: str,
    pattern: str,
    lang: str,
    *,
    file: str | None = None,
    limit: int = 200,
) -> dict[str, Any]:
    """Truy vấn CST trên văn bản (hỗ trợ cả S-expression `(...)` lẫn pattern ast-grep)."""
    started = time.monotonic()
    if not isinstance(pattern, str) or not pattern.strip():
        raise ValueError("pattern CST rỗng")
    safe_lang = normalize_cst_lang(lang)
    safe_limit = max(1, min(int(limit), 1000))
    mapper = BufferPositionMapper(code)
    tree = _parse_cst_tree(mapper.source_bytes, safe_lang)
    root = tree.root_node

    errors: list[dict[str, Any]] = []
    if getattr(root, "has_error", False) or getattr(root, "is_missing", False):
        _collect_cst_errors(root, mapper, errors)
    scope_table = _analyze_scopes(root, safe_lang, mapper)
    injections = _detect_injections(root, safe_lang, mapper)

    captures: list[dict[str, Any]] = []
    truncated = False
    if pattern.lstrip().startswith("("):
        captures, truncated = _run_sexp_query(root, safe_lang, pattern, mapper, scope_table, safe_limit)
    else:
        if _SgRoot is None:
            raise RuntimeError("ast-grep (ast_grep_py) chưa được cài trong engine")
        ast_lang = normalize_lang(safe_lang)
        _validate_ast_pattern(pattern, lang=ast_lang, check_tree=True)
        try:
            sg_root = _SgRoot(code, ast_lang).root()
            sg_nodes = list(sg_root.find_all({"rule": {"pattern": pattern}}))
        except RuntimeError as exc:
            raise ValueError(f"Pattern ast-grep không hợp lệ cho {ast_lang}: {exc}") from exc
        for sg_node in sg_nodes:
            if len(captures) >= safe_limit:
                truncated = True
                break
            rng = sg_node.range()
            cst_range = mapper.range_from_chars(rng.start.index, rng.end.index)
            trail = _find_smallest_node_trail(root, cst_range["start"]["byte_offset"])
            ts_node, fld = trail[-1]
            info = _node_to_cst_info(ts_node, mapper, scope_table, field_name=fld, depth=0)
            info["range"] = cst_range
            captures.append({
                "capture": "match",
                "node": info,
                "scope": info.get("scope"),
            })

    return {
        "file": file,
        "language": safe_lang,
        "mode": "cst",
        "captures": captures,
        "errors": errors,
        "injections": injections,
        "scopes": scope_table.scopes,
        "truncated": truncated,
        "elapsed_s": time.monotonic() - started,
    }


# =================================================================================================
# D05 · Phân tích Luật YAML/JSON AST, Kiểm thử Cặp Dương/Âm, Ngoại lệ & Containment (`#3120`)
# =================================================================================================


def _find_forbidden_rule_key(obj: Any) -> str | None:
    if isinstance(obj, dict):
        for k, v in obj.items():
            key_str = str(k).strip()
            if key_str.lower() in _FORBIDDEN_RULE_KEYS:
                return key_str
            nested = _find_forbidden_rule_key(v)
            if nested is not None:
                return nested
    elif isinstance(obj, list):
        for item in obj:
            nested = _find_forbidden_rule_key(item)
            if nested is not None:
                return nested
    return None


def _validate_rule_clauses(rule_body: dict[str, Any]) -> str | None:
    bad_key = _find_forbidden_rule_key(rule_body)
    if bad_key is not None:
        return f"Không cho phép trường thực thi '{bad_key}' trong cấu hình luật AST"
    unknown = sorted(set(rule_body) - _RULE_ALLOWED_CLAUSES)
    if unknown:
        return f"Mệnh đề luật AST không được hỗ trợ: {', '.join(unknown)}"
    if not any(k in rule_body for k in ("pattern", "kind", "regex", "all", "any", "not", "inside", "has", "follows", "precedes")):
        return "Luật AST thiếu điều kiện khớp (`pattern`, `kind`, `regex` hoặc tổ hợp `all`/`any`/`inside`/`has`)"
    if "pattern" in rule_body:
        pat = rule_body["pattern"]
        if not isinstance(pat, (str, dict)) or (isinstance(pat, str) and not pat.strip()):
            return "Trường `pattern` trong luật AST không hợp lệ"
    return None


def _validate_rule_fixtures(
    rule_id: str,
    fixtures_dir: Any,
    *,
    root: Path | None,
    allowed_fixture_root: Path | None,
    source: SourcePolicy | None = None,
) -> tuple[str | None, str | None]:
    if fixtures_dir is None:
        return None, None
    if not isinstance(fixtures_dir, str) or not fixtures_dir.strip():
        return None, f"Luật '{rule_id}' có `fixtures_dir` rỗng"
    base_dir = allowed_fixture_root or root
    if base_dir is None:
        return None, f"Luật '{rule_id}' khai báo `fixtures_dir` nhưng không có thư mục gốc cho phép"
    if source is not None:
        raw_posix = fixtures_dir.strip().replace("\\", "/")
        pure = PurePosixPath(raw_posix)
        if pure.is_absolute() or ".." in pure.parts:
            return None, f"Luật '{rule_id}' vi phạm ràng buộc containment thư mục fixture"
        try:
            lexical_rel = (base_dir.resolve() / raw_posix).relative_to(source.root).as_posix()
        except ValueError:
            return None, f"Luật '{rule_id}': thư mục fixture nằm ngoài phạm vi dự án"
        if lexical_rel not in ("", ".") and not source.allows(lexical_rel, directory=True):
            return None, f"Luật '{rule_id}': thư mục fixture bị từ chối bởi chính sách nguồn"
    try:
        resolved_path = resolve_contained_path(base_dir, fixtures_dir, must_be_file=False)
        if not resolved_path.is_dir():
            return None, f"Luật '{rule_id}': thư mục fixture không tồn tại ({fixtures_dir})"
        if source is not None:
            if not resolved_path.is_relative_to(source.root):
                return None, f"Luật '{rule_id}': thư mục fixture nằm ngoài phạm vi dự án"
            canon_rel = resolved_path.relative_to(source.root).as_posix()
            if canon_rel not in ("", ".") and not source.allows(canon_rel, directory=True):
                return None, f"Luật '{rule_id}': thư mục fixture bị từ chối bởi chính sách nguồn"
        return resolved_path.relative_to(base_dir.resolve()).as_posix(), None
    except (FileNotFoundError, UnsafeProjectPathError) as exc:
        return None, f"Luật '{rule_id}' vi phạm ràng buộc containment thư mục fixture: {exc}"


def _parse_rule_exemptions(rule_id: str, raw_exemptions: Any) -> tuple[list[dict[str, Any]], str | None]:
    if raw_exemptions is None:
        return [], None
    if not isinstance(raw_exemptions, list):
        return [], f"Luật '{rule_id}': `exemptions` phải là danh sách"
    exemptions: list[dict[str, Any]] = []
    for idx, ex in enumerate(raw_exemptions):
        if not isinstance(ex, dict):
            return [], f"Luật '{rule_id}': exemption #{idx + 1} không hợp lệ"
        reason = str(ex.get("reason") or "").strip()
        if not reason:
            return [], f"Luật '{rule_id}': exemption #{idx + 1} bắt buộc phải có `reason`"
        ex_file = ex.get("file")
        if ex_file is not None:
            ex_file_str = str(ex_file).strip().replace("\\", "/")
            if not ex_file_str or ex_file_str.startswith("/") or ".." in PurePosixPath(ex_file_str).parts:
                return [], f"Luật '{rule_id}': đường dẫn exemption không hợp lệ ({ex_file!r})"
            ex_file = ex_file_str
        ex_line = ex.get("line")
        if ex_line is not None and (isinstance(ex_line, bool) or not isinstance(ex_line, int) or ex_line < 1):
            return [], f"Luật '{rule_id}': dòng exemption không hợp lệ ({ex_line!r})"
        exemptions.append({
            "id": str(ex.get("id") or f"{rule_id}:ex:{idx + 1}"),
            "rule_id": rule_id,
            "file": ex_file,
            "line": ex_line,
            "reason": reason,
            "expires_at": ex.get("expires_at"),
        })
    return exemptions, None


def _parse_rule_test_cases(rule_id: str, raw_tests: Any) -> tuple[list[dict[str, Any]], str | None]:
    if raw_tests is None:
        return [], None
    if not isinstance(raw_tests, list):
        return [], f"Luật '{rule_id}': `test_cases` phải là danh sách"
    cases: list[dict[str, Any]] = []
    for idx, tc in enumerate(raw_tests):
        if not isinstance(tc, dict) or not isinstance(tc.get("code"), str) or not isinstance(tc.get("expect_match"), bool):
            return [], f"Luật '{rule_id}': test_case #{idx + 1} thiếu `code` hoặc `expect_match` (boolean)"
        tc_lang = tc.get("language")
        if tc_lang is not None:
            try:
                tc_lang = normalize_lang(str(tc_lang))
            except ValueError as exc:
                return [], f"Luật '{rule_id}': test_case #{idx + 1}: {exc}"
        cases.append({
            "name": str(tc.get("name") or f"case_{idx + 1}"),
            "code": tc["code"],
            "expect_match": tc["expect_match"],
            "language": tc_lang,
        })
    return cases, None


def _normalize_single_rule(
    item: Any,
    *,
    fallback_id: str,
    root: Path | None = None,
    allowed_fixture_root: Path | None = None,
    source: SourcePolicy | None = None,
) -> tuple[dict[str, Any] | None, str | None]:
    if not isinstance(item, dict):
        return None, "Cấu hình luật phải là object YAML/JSON"
    forbidden = _find_forbidden_rule_key(item)
    if forbidden is not None:
        return None, f"Không cho phép mã thực thi hoặc trường '{forbidden}' trong cấu hình luật"

    raw_rule = item.get("rule")
    rule_map = raw_rule if isinstance(raw_rule, dict) else {}
    rule_id = str(item.get("id") or rule_map.get("id") or "").strip()
    if not rule_id:
        return None, f"Luật '{fallback_id}' thiếu trường `id` hợp lệ"

    raw_lang = item.get("language") or rule_map.get("language")
    if not raw_lang or not isinstance(raw_lang, str):
        return None, f"Luật '{rule_id}' thiếu trường `language`"
    try:
        lang = normalize_lang(raw_lang)
    except ValueError as exc:
        return None, str(exc)

    severity = str(item.get("severity") or rule_map.get("severity") or "warning").strip().lower()
    if severity not in _RULE_SEVERITIES:
        return None, f"Luật '{rule_id}' có severity không hợp lệ: {severity!r}"
    category = str(item.get("category") or "custom").strip().lower()
    if category not in _RULE_CATEGORIES:
        category = "custom"
    version = str(item.get("version") or "1.0.0").strip()
    if not version:
        return None, f"Luật '{rule_id}' thiếu trường `version`"
    message = str(item.get("message") or rule_map.get("message") or f"Vi phạm luật {rule_id}").strip()

    rule_body: dict[str, Any] | None = None
    if isinstance(raw_rule, dict):
        rule_body = {
            k: v for k, v in raw_rule.items()
            if k not in ("id", "language", "severity", "message", "version", "category")
        }
    elif isinstance(item.get("pattern"), str) and item["pattern"].strip():
        rule_body = {"pattern": item["pattern"].strip()}
    if not rule_body:
        return None, f"Luật '{rule_id}' thiếu `pattern` hoặc khối `rule`"

    clause_err = _validate_rule_clauses(rule_body)
    if clause_err is not None:
        return None, f"Luật '{rule_id}': {clause_err}"
    if isinstance(rule_body.get("pattern"), str):
        try:
            _validate_ast_pattern(rule_body["pattern"], lang=lang, check_tree=True)
        except ValueError as exc:
            return None, f"Luật '{rule_id}': {exc}"
    if _SgRoot is not None:
        try:
            list(_SgRoot("", lang).root().find_all({"rule": rule_body}))
        except (RuntimeError, ValueError, TypeError) as exc:
            return None, f"Luật '{rule_id}' không hợp lệ với ast-grep ({lang}): {exc}"

    resolved_fixtures, fix_err = _validate_rule_fixtures(
        rule_id, item.get("fixtures_dir"), root=root, allowed_fixture_root=allowed_fixture_root, source=source,
    )
    if fix_err is not None:
        return None, fix_err
    exemptions, ex_err = _parse_rule_exemptions(rule_id, item.get("exemptions"))
    if ex_err is not None:
        return None, ex_err
    test_cases, tc_err = _parse_rule_test_cases(rule_id, item.get("test_cases"))
    if tc_err is not None:
        return None, tc_err

    return {
        "id": rule_id,
        "language": lang,
        "severity": severity,
        "category": category,
        "version": version,
        "message": message,
        "pattern": rule_body.get("pattern") if isinstance(rule_body.get("pattern"), str) else None,
        "rule": rule_body,
        "exemptions": exemptions,
        "test_cases": test_cases,
        "fixtures_dir": resolved_fixtures,
    }, None


def _parse_raw_rule_text(raw_text: str) -> list[Any]:
    if len(raw_text.encode("utf-8", errors="replace")) > MAX_RULE_BYTES:
        raise ValueError(f"Cấu hình luật vượt giới hạn {MAX_RULE_BYTES} byte")
    stripped = raw_text.lstrip()
    if stripped.startswith(("{", "[")):
        data = json.loads(raw_text)
    else:
        data = yaml.safe_load(raw_text)
    if data is None:
        return []
    return data if isinstance(data, list) else [data]


def parse_ast_rules(
    rules_input: str | dict[str, Any] | list[Any],
    *,
    root: Path | None = None,
    allowed_fixture_root: Path | None = None,
    source: SourcePolicy | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
    """Phân tích cấu hình luật YAML/JSON/dict một cách an toàn; tách luật hợp lệ & `rule_errors`."""
    raw_items: list[Any]
    if isinstance(rules_input, str):
        try:
            raw_items = _parse_raw_rule_text(rules_input)
        except (ValueError, json.JSONDecodeError, yaml.YAMLError) as exc:
            return [], [{"rule_id": "<parse>", "error": f"YAML/JSON luật không hợp lệ: {exc}"}]
    elif isinstance(rules_input, dict):
        raw_items = [rules_input]
    elif isinstance(rules_input, list):
        raw_items = list(rules_input)
    else:
        return [], [{"rule_id": "<input>", "error": "Kiểu dữ liệu cấu hình luật không hợp lệ"}]

    if len(raw_items) > MAX_RULES_COUNT:
        return [], [{"rule_id": "<limit>", "error": f"Số lượng luật vượt giới hạn {MAX_RULES_COUNT}"}]

    valid: list[dict[str, Any]] = []
    errors: list[dict[str, str]] = []
    for idx, item in enumerate(raw_items):
        fallback_id = f"rule_{idx + 1}"
        if isinstance(item, str):
            try:
                sub_items = _parse_raw_rule_text(item)
            except (ValueError, json.JSONDecodeError, yaml.YAMLError) as exc:
                errors.append({"rule_id": fallback_id, "error": f"YAML/JSON luật không hợp lệ: {exc}"})
                continue
            for sub_idx, sub in enumerate(sub_items):
                rule_id_hint = str(sub.get("id") or f"{fallback_id}_{sub_idx + 1}") if isinstance(sub, dict) else fallback_id
                norm, err = _normalize_single_rule(
                    sub,
                    fallback_id=rule_id_hint,
                    root=root,
                    allowed_fixture_root=allowed_fixture_root,
                    source=source,
                )
                if err is not None or norm is None:
                    errors.append({"rule_id": rule_id_hint, "error": err or "Lỗi cấu hình luật"})
                else:
                    valid.append(norm)
            continue

        rule_id_hint = str(item.get("id") or fallback_id) if isinstance(item, dict) else fallback_id
        norm, err = _normalize_single_rule(
            item,
            fallback_id=rule_id_hint,
            root=root,
            allowed_fixture_root=allowed_fixture_root,
            source=source,
        )
        if err is not None or norm is None:
            errors.append({"rule_id": rule_id_hint, "error": err or "Lỗi cấu hình luật"})
        else:
            valid.append(norm)
    return valid, errors


def _load_workspace_rules(
    root: Path,
    source: SourcePolicy | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
    base = source.root if source is not None else Path(root).resolve()
    nexgraph_dir = base / ".nexgraph"
    rules_dir = nexgraph_dir / "rules"
    try:
        if not stat.S_ISDIR(nexgraph_dir.lstat().st_mode) or not stat.S_ISDIR(rules_dir.lstat().st_mode):
            return [], []
        resolved_rules = rules_dir.resolve(strict=True)
        if not resolved_rules.is_relative_to(base):
            return [], [{"rule_id": "<rules_dir>", "error": "Thư mục .nexgraph/rules thoát ra ngoài root"}]
    except OSError:
        return [], []

    paths = sorted({*rules_dir.glob("*.yml"), *rules_dir.glob("*.yaml"), *rules_dir.glob("*.json")})
    valid_all: list[dict[str, Any]] = []
    errors_all: list[dict[str, str]] = []
    for path in paths[:MAX_RULES_COUNT]:
        try:
            _, raw_text = read_contained_text(resolved_rules, path.name, max_bytes=MAX_RULE_BYTES)
        except (OSError, UnsafeProjectPathError, ValueError) as exc:
            errors_all.append({"rule_id": path.stem, "error": str(exc)})
            continue
        valid, errs = parse_ast_rules(
            raw_text,
            root=base,
            allowed_fixture_root=resolved_rules,
            source=source,
        )
        valid_all.extend(valid)
        errors_all.extend(errs)
    return valid_all, errors_all


def _run_rule_on_text(code: str, rule_def: dict[str, Any], lang: str) -> list[dict[str, Any]]:
    if _SgRoot is None:
        raise RuntimeError("ast-grep (ast_grep_py) chưa được cài trong engine")
    safe_lang = normalize_lang(lang)
    rule_body = rule_def["rule"]
    try:
        root_node = _SgRoot(code, safe_lang).root()
        nodes = list(root_node.find_all({"rule": rule_body}))
    except RuntimeError as exc:
        raise ValueError(f"Luật '{rule_def['id']}' lỗi khi thực thi: {exc}") from exc

    pat = rule_def.get("pattern")
    single_names, multi_names = _pattern_capture_names(pat) if isinstance(pat, str) else ([], [])
    hits: list[dict[str, Any]] = []
    for node in nodes:
        rng = node.range()
        hit: dict[str, Any] = {
            "line": rng.start.line + 1,
            "column": rng.start.column + 1,
            "end_line": rng.end.line + 1,
            "end_column": rng.end.column + 1,
            "matched_text": node.text()[:MAX_TEXT_CHARS],
        }
        if single_names or multi_names:
            hit["captures"] = _extract_captures(node, single_names, multi_names)
        hits.append(hit)
    return hits


def _is_exemption_expired(expires_at: Any) -> bool:
    if not expires_at:
        return False
    text = str(expires_at).strip()
    if not text:
        return False
    try:
        dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
        return dt < datetime.now(UTC)
    except ValueError:
        return False


def _matching_exemption(
    rule_def: dict[str, Any],
    rel_file: str,
    line: int,
) -> dict[str, Any] | None:
    norm_file = rel_file.replace("\\", "/")
    for ex in rule_def.get("exemptions") or []:
        if _is_exemption_expired(ex.get("expires_at")):
            continue
        ex_file = ex.get("file")
        if ex_file is not None and ex_file != norm_file:
            continue
        ex_line = ex.get("line")
        if ex_line is not None and ex_line != line:
            continue
        return ex
    return None


def _read_fixture_case_code(
    fdir: Path,
    item: Path,
    *,
    source: SourcePolicy | None,
) -> str | None:
    if item.is_symlink() or not item.is_file():
        return None
    if source is not None:
        try:
            resolved_item = item.resolve(strict=True)
            if not resolved_item.is_relative_to(source.root):
                return None
            rel_item = resolved_item.relative_to(source.root).as_posix()
        except (OSError, ValueError, RuntimeError):
            return None
        if not rel_item or not source.allows(rel_item):
            return None
        try:
            return source.read(rel_item, source.resolve(rel_item)).decode("utf-8", errors="replace")
        except ApiError:
            return None
    _, code = read_contained_text(fdir, item.name, max_bytes=MAX_MODEL_SOURCE_BYTES)
    return code


def test_ast_rule_cases(
    rule_def: dict[str, Any],
    *,
    root: Path | None = None,
    allowed_fixture_root: Path | None = None,
    source: SourcePolicy | None = None,
) -> list[dict[str, Any]]:
    """Chạy cặp ví dụ dương/âm (`test_cases` và `fixtures_dir` an toàn) cho một luật AST."""
    outcomes: list[dict[str, Any]] = []
    rule_id = rule_def["id"]
    for tc in rule_def.get("test_cases") or []:
        use_lang = tc.get("language") or rule_def["language"]
        try:
            hits = _run_rule_on_text(tc["code"], rule_def, use_lang)
            actual = len(hits)
            passed = (actual > 0) == bool(tc["expect_match"])
            outcomes.append({
                "rule_id": rule_id,
                "case_name": tc["name"],
                "passed": passed,
                "expected_match": bool(tc["expect_match"]),
                "actual_matches": actual,
                "error": None,
            })
        except (ValueError, RuntimeError) as exc:
            outcomes.append({
                "rule_id": rule_id,
                "case_name": tc["name"],
                "passed": False,
                "expected_match": bool(tc["expect_match"]),
                "actual_matches": 0,
                "error": str(exc),
            })

    fixtures_dir = rule_def.get("fixtures_dir")
    if fixtures_dir and (allowed_fixture_root or root) is not None:
        base = (allowed_fixture_root or root)
        assert base is not None
        try:
            fdir = resolve_contained_path(base, fixtures_dir, must_be_file=False)
            if source is not None:
                if not fdir.is_relative_to(source.root):
                    raise UnsafeProjectPathError("Thư mục fixture nằm ngoài phạm vi dự án")
                fdir_rel = fdir.relative_to(source.root).as_posix()
                if fdir_rel not in ("", ".") and not source.allows(fdir_rel, directory=True):
                    raise UnsafeProjectPathError("Thư mục fixture bị từ chối bởi chính sách nguồn")
            for item in sorted(fdir.iterdir())[:MAX_FIXTURE_FILES]:
                code = _read_fixture_case_code(fdir, item, source=source)
                if code is None:
                    continue
                stem_lower = item.stem.lower()
                expect_match = not (stem_lower.startswith(("valid", "pass", "ok", "negative")) or stem_lower.endswith(("_valid", "_ok")))
                hits = _run_rule_on_text(code, rule_def, rule_def["language"])
                actual = len(hits)
                outcomes.append({
                    "rule_id": rule_id,
                    "case_name": f"fixture:{item.name}",
                    "passed": (actual > 0) == expect_match,
                    "expected_match": expect_match,
                    "actual_matches": actual,
                    "error": None,
                })
        except (OSError, UnsafeProjectPathError, ValueError) as exc:
            outcomes.append({
                "rule_id": rule_id,
                "case_name": f"fixture:{fixtures_dir}",
                "passed": False,
                "expected_match": True,
                "actual_matches": 0,
                "error": str(exc),
            })
    return outcomes


def _scan_file_against_rules(
    rel: str,
    code: str,
    file_lang: str,
    matching_rules: list[dict[str, Any]],
    *,
    failed_rule_ids: set[str],
    rule_errors: list[dict[str, str]],
    findings: list[dict[str, Any]],
    exempted_findings: list[dict[str, Any]],
    safe_limit: int,
) -> bool:
    for rule_def in matching_rules:
        if rule_def["id"] in failed_rule_ids:
            continue
        try:
            hits = _run_rule_on_text(code, rule_def, file_lang)
        except (ValueError, RuntimeError) as exc:
            failed_rule_ids.add(rule_def["id"])
            rule_errors.append({"rule_id": rule_def["id"], "error": str(exc)})
            continue
        for hit in hits:
            ex = _matching_exemption(rule_def, rel, hit["line"])
            diag: dict[str, Any] = {
                "rule_id": rule_def["id"],
                "severity": rule_def["severity"],
                "category": rule_def["category"],
                "file": rel,
                "line": hit["line"],
                "column": hit["column"],
                "end_line": hit["end_line"],
                "end_column": hit["end_column"],
                "message": rule_def["message"],
                "matched_text": hit["matched_text"],
                "exempted": ex is not None,
                "exemption_reason": ex["reason"] if ex is not None else None,
            }
            if "captures" in hit:
                diag["captures"] = hit["captures"]
            if ex is not None:
                exempted_findings.append(diag)
            else:
                findings.append(diag)
                if len(findings) >= safe_limit:
                    return True
    return False


def scan_ast_rules(
    store: GraphStore | None,
    root: Path,
    rules: str | dict[str, Any] | list[Any] | None = None,
    *,
    files: list[str] | None = None,
    lang: str | None = None,
    category: str | None = None,
    limit: int = 200,
    timeout_s: float = 10.0,
    source: SourcePolicy | None = None,
    run_tests: bool = True,
    text_overrides: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Đánh giá tập luật AST (YAML/JSON/dict hoặc `.nexgraph/rules`) với cặp thử nghiệm & ngoại lệ."""
    started = time.monotonic()
    if _SgRoot is None:
        raise RuntimeError("ast-grep (ast_grep_py) chưa được cài trong engine")

    root_path = Path(root)
    explicit_lang = normalize_lang(lang) if lang else None
    safe_limit = max(1, min(int(limit), 1000))
    deadline = started + max(0.0, min(float(timeout_s), 30.0))

    valid_rules, rule_errors = (
        parse_ast_rules(rules, root=root_path, source=source) if rules is not None else _load_workspace_rules(root_path, source=source)
    )
    if category:
        cat_norm = category.strip().lower()
        valid_rules = [r for r in valid_rules if r["category"] == cat_norm]
    if explicit_lang:
        valid_rules = [r for r in valid_rules if r["language"] == explicit_lang]

    failed_rule_ids: set[str] = {e["rule_id"] for e in rule_errors}
    test_outcomes: list[dict[str, Any]] = []
    if run_tests:
        for rule_def in valid_rules:
            test_outcomes.extend(test_ast_rule_cases(rule_def, root=root_path, source=source))

    graph_lang = _collect_target_files(store, root_path, files, text_overrides, source)
    findings: list[dict[str, Any]] = []
    exempted_findings: list[dict[str, Any]] = []
    files_scanned = 0
    truncated = False

    for rel in sorted(graph_lang):
        if time.monotonic() >= deadline:
            truncated = True
            break
        file_lang = lang_for_path(rel, graph_lang[rel], explicit_lang)
        matching_rules = [r for r in valid_rules if r["language"] == file_lang] if file_lang else []
        if not file_lang or not matching_rules:
            continue
        code = _read_target_text(root_path, rel, source, text_overrides)
        if code is None:
            continue
        files_scanned += 1
        truncated = _scan_file_against_rules(
            rel, code, file_lang, matching_rules,
            failed_rule_ids=failed_rule_ids,
            rule_errors=rule_errors,
            findings=findings,
            exempted_findings=exempted_findings,
            safe_limit=safe_limit,
        )
        if truncated:
            break

    findings.sort(key=lambda d: (d["file"], d["line"], d["column"], d["rule_id"]))
    exempted_findings.sort(key=lambda d: (d["file"], d["line"], d["column"], d["rule_id"]))
    unique_ids = {r["id"] for r in valid_rules} | {e["rule_id"] for e in rule_errors}
    out: dict[str, Any] = {
        "mode": "rules",
        "rules_evaluated": len(unique_ids),
        "rules_failed": len(failed_rule_ids),
        "files_scanned": files_scanned,
        "findings": findings,
        "exempted_findings": exempted_findings,
        "rule_errors": rule_errors,
        "truncated": truncated,
        "elapsed_s": time.monotonic() - started,
    }
    if run_tests:
        out["test_outcomes"] = test_outcomes
    return out


def _collect_target_files(
    store: GraphStore | None,
    root: Path,
    files: list[str] | None,
    text_overrides: dict[str, str] | None,
    source: SourcePolicy | None,
) -> dict[str, str | None]:
    out: dict[str, str | None] = {}
    if files is not None:
        for raw_rel in files:
            rel = raw_rel.strip().replace("\\", "/").lstrip("/")
            if not rel or rel == EXTERNAL_FILE:
                continue
            if source is not None and not source.allows(rel):
                continue
            out.setdefault(rel, None)
    elif store is not None:
        for node in store.all_nodes({NodeKind.FILE}):
            if node.file and node.file != EXTERNAL_FILE:
                if source is not None and not source.allows(node.file):
                    continue
                out.setdefault(node.file, getattr(node, "language", None))
    if text_overrides:
        for rel in text_overrides:
            norm = rel.strip().replace("\\", "/").lstrip("/")
            if norm and (source is None or source.allows(norm)):
                out.setdefault(norm, None)
    return out


def _read_target_text(
    root: Path,
    rel: str,
    source: SourcePolicy | None,
    text_overrides: dict[str, str] | None,
) -> str | None:
    if text_overrides and rel in text_overrides:
        if source is not None and not source.allows(rel):
            return None
        return text_overrides[rel]
    if source is not None:
        return model_ast_text(source, rel)
    path = _candidate_path(root, rel)
    if path is None:
        return None
    try:
        if path.stat().st_size > MAX_MODEL_SOURCE_BYTES:
            return None
        return path.read_text("utf-8", errors="replace")
    except OSError:
        return None


def _validate_project_ast_langs(
    pattern: str,
    exclude_pattern: str | None,
    graph_lang: dict[str, str | None],
) -> None:
    candidate_langs = {
        use_lang
        for rel, gl in graph_lang.items()
        if (use_lang := lang_for_path(rel, gl, None)) is not None
    }
    checked_langs = candidate_langs & _TREE_CHECK_LANGS
    if not checked_langs:
        return
    if all(_has_tree_syntax_error(pattern, cl) for cl in checked_langs):
        raise ValueError("Mẫu AST chưa hợp lệ")
    if exclude_pattern is not None and all(_has_tree_syntax_error(exclude_pattern, cl) for cl in checked_langs):
        raise ValueError("Mẫu exclude AST chưa hợp lệ")


def _ast_search_cst_mode(
    store: GraphStore,
    root: Path,
    pattern: str,
    *,
    lang: str | None = None,
    limit: int = 200,
    timeout_s: float = 5.0,
    source: SourcePolicy | None = None,
    file: str | None = None,
    line: int | None = None,
    utf16_col: int | None = None,
    byte_offset: int | None = None,
    buffer_version: str | int | None = None,
    text_override: str | None = None,
) -> dict[str, Any]:
    started = time.monotonic()
    root_path = Path(root)
    if file is not None:
        rel = file.strip().replace("\\", "/").lstrip("/")
        if source is not None and not source.allows(rel):
            raise protected_source()
        code = text_override if text_override is not None else _read_target_text(root_path, rel, source, None)
        if code is None:
            raise ApiError(404, "file_not_found", f"Không đọc được tệp {rel}")
        use_lang = cst_lang_for_path(rel, None, lang)
        if use_lang is None:
            raise ValueError(f"Không xác định được ngôn ngữ CST cho {rel}")
        if line is not None or byte_offset is not None or not pattern.strip():
            return inspect_cst_selection(
                code,
                use_lang,
                file=rel,
                line=line,
                utf16_col=utf16_col,
                byte_offset=byte_offset,
                buffer_version=buffer_version,
            )
        return query_cst_in_text(code, pattern, use_lang, file=rel, limit=limit)

    if not pattern or not pattern.strip():
        raise ValueError("pattern CST rỗng")
    explicit = normalize_cst_lang(lang) if lang else None
    safe_limit = max(1, min(int(limit), 1000))
    deadline = started + max(0.0, min(float(timeout_s), 30.0))

    graph_lang: dict[str, str | None] = {}
    for node in store.all_nodes({NodeKind.FILE}):
        if node.file and node.file != EXTERNAL_FILE:
            graph_lang.setdefault(node.file, getattr(node, "language", None))

    captures: list[dict[str, Any]] = []
    errors: list[dict[str, Any]] = []
    scopes: list[dict[str, Any]] = []
    injections: list[dict[str, Any]] = []
    truncated = False

    for rel in sorted(graph_lang):
        if time.monotonic() >= deadline:
            truncated = True
            break
        use_lang = cst_lang_for_path(rel, graph_lang[rel], explicit)
        if use_lang is None:
            continue
        code = _read_target_text(root_path, rel, source, None)
        if code is None:
            continue
        res = query_cst_in_text(code, pattern, use_lang, file=rel, limit=safe_limit - len(captures))
        for cap in res["captures"]:
            cap["file"] = rel
            captures.append(cap)
        for err in res["errors"]:
            errors.append({"file": rel, **err})
        for inj in res["injections"]:
            injections.append({"file": rel, **inj})
        scopes.extend({"file": rel, **sc} for sc in res["scopes"])
        if len(captures) >= safe_limit or res["truncated"]:
            truncated = True
            break

    return {
        "file": None,
        "language": explicit,
        "mode": "cst",
        "captures": captures,
        "errors": errors,
        "injections": injections,
        "scopes": scopes,
        "truncated": truncated,
        "elapsed_s": time.monotonic() - started,
    }


def _ast_search_pattern_mode(
    store: GraphStore,
    root: Path,
    pattern: str,
    *,
    lang: str | None = None,
    limit: int = 200,
    timeout_s: float = 5.0,
    source: SourcePolicy | None = None,
    captures: bool = False,
    context: int = 0,
    exclude_pattern: str | None = None,
) -> dict[str, Any]:
    started = time.monotonic()
    if _SgRoot is None:
        raise RuntimeError("ast-grep (ast_grep_py) chưa được cài trong engine")
    if not pattern or not pattern.strip():
        raise ValueError("pattern ast-grep rỗng")
    if isinstance(context, bool) or not isinstance(context, int) or context < 0:
        raise ValueError("context phải là số nguyên >= 0")
    if exclude_pattern is not None and (not isinstance(exclude_pattern, str) or not exclude_pattern.strip()):
        raise ValueError("exclude_pattern ast-grep rỗng")
    explicit = normalize_lang(lang) if lang else None
    _validate_ast_pattern(pattern, lang=explicit, check_tree=explicit is not None)
    if exclude_pattern is not None:
        _validate_ast_pattern(exclude_pattern, lang=explicit, check_tree=explicit is not None)
    limit = max(1, min(int(limit), 1000))
    deadline = started + max(0.0, min(float(timeout_s), 30.0))
    root = Path(root)

    graph_lang: dict[str, str | None] = {}
    for node in store.all_nodes({NodeKind.FILE}):
        if node.file and node.file != EXTERNAL_FILE:
            graph_lang.setdefault(node.file, getattr(node, "language", None))

    if explicit is None and graph_lang:
        _validate_project_ast_langs(pattern, exclude_pattern, graph_lang)

    matches: list[dict] = []
    truncated = False
    for rel in sorted(graph_lang):
        if time.monotonic() >= deadline:
            truncated = True
            break
        use_lang = lang_for_path(rel, graph_lang[rel], explicit)
        if use_lang is None:
            continue
        code = _read_target_text(root, rel, source, None)
        if code is None:
            continue
        for hit in find_in_text(
            code,
            pattern,
            use_lang,
            captures=captures,
            context=context,
            exclude_pattern=exclude_pattern,
            _validate_syntax=explicit is not None,
        ):
            matches.append({"file": rel, **hit})
            if len(matches) >= limit:
                truncated = True
                break
        if truncated:
            break

    matches.sort(key=lambda m: (m["file"], m["line"], m["column"]))
    out: dict[str, Any] = {
        "matches": matches,
        "truncated": truncated,
        "lang": explicit,
        "elapsed_s": time.monotonic() - started,
    }
    if exclude_pattern is not None:
        out["exclude_pattern"] = exclude_pattern
    return out


def _norm_rel_check(raw: str) -> str:
    cleaned = raw.strip().replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    return cleaned


def _assert_rewrite_source_allowed(
    store: GraphStore,
    source: SourcePolicy | None,
    *,
    target: str,
    scope_files: list[str] | None,
    move_to: str | None,
) -> None:
    if source is None:
        return
    for raw_rel in scope_files or ():
        cleaned = _norm_rel_check(raw_rel)
        if cleaned and not cleaned.startswith("/") and ".." not in PurePosixPath(cleaned).parts and not source.allows(cleaned):
            raise protected_source()
    if move_to:
        cleaned_move = _norm_rel_check(move_to)
        if cleaned_move and not cleaned_move.startswith("/") and ".." not in PurePosixPath(cleaned_move).parts and not source.allows(cleaned_move):
            raise protected_source()
    if "::" in target:
        cand_file = _norm_rel_check(target.split("::", 1)[0])
        if cand_file and not cand_file.startswith("/") and ".." not in PurePosixPath(cand_file).parts and not source.allows(cand_file):
            raise protected_source()
    node = store.get_node(target)
    if node is not None and node.file and node.file != EXTERNAL_FILE and not source.allows(node.file):
        raise protected_source()


def _filter_rewrite_preview_for_source(
    preview: dict[str, Any],
    source: SourcePolicy | None,
) -> dict[str, Any]:
    if source is None:
        return preview
    out = dict(preview)
    out["hunks"] = [
        h for h in (out.get("hunks") or [])
        if not h.get("file") or source.allows(str(h["file"]))
    ]
    kept_hunk_ids = {h["hunk_id"] for h in out["hunks"] if "hunk_id" in h}
    out["required_groups"] = [
        {
            **g,
            "files": [f for f in (g.get("files") or []) if source.allows(str(f))],
            "hunk_ids": [hid for hid in (g.get("hunk_ids") or []) if hid in kept_hunk_ids],
        }
        for g in (out.get("required_groups") or [])
        if all(source.allows(str(f)) for f in (g.get("files") or []))
    ]
    out["file_hashes_before"] = {
        k: v for k, v in (out.get("file_hashes_before") or {}).items()
        if source.allows(str(k))
    }
    out["parse_issues"] = [
        p for p in (out.get("parse_issues") or [])
        if not p.get("file") or source.allows(str(p["file"]))
    ]
    out["arch_violations"] = [
        v for v in (out.get("arch_violations") or [])
        if (not v.get("from_file") or source.allows(str(v["from_file"])))
        and (not v.get("to_file") or source.allows(str(v["to_file"])))
    ]
    out["new_cycles"] = [
        c for c in (out.get("new_cycles") or [])
        if all(source.allows(str(f)) for f in (c.get("files") or []))
    ]
    out["warnings"] = [
        w for w in (out.get("warnings") or [])
        if not w.get("file") or source.allows(str(w["file"]))
    ]
    out["conflicts"] = [
        c for c in (out.get("conflicts") or [])
        if not c.get("file") or source.allows(str(c["file"]))
    ]
    out["summary"] = {
        "files_touched": len({h["file"] for h in out["hunks"]}),
        "hunks_count": len(out["hunks"]),
        "groups_count": len(out["required_groups"]),
        "blocking_issues": sum(1 for w in out["warnings"] if w.get("blocking")) + len(out["parse_issues"]),
    }
    return out


def _ast_search_rewrite_preview_mode(
    store: GraphStore,
    root: Path,
    pattern: str,
    *,
    lang: str | None = None,
    limit: int = 200,
    source: SourcePolicy | None = None,
    file: str | None = None,
    text_override: str | None = None,
    action: Literal["rewrite", "rename", "move"] | None = None,
    target: str | None = None,
    replacement: str | None = None,
    new_name: str | None = None,
    move_to: str | None = None,
    rule_set: dict[str, Any] | list[dict[str, Any]] | None = None,
    scope_files: list[str] | None = None,
    expected_revision: str | None = None,
    text_overrides: dict[str, str] | None = None,
    app_conn: sqlite3.Connection | None = None,
    project_id: str | None = None,
) -> dict[str, Any]:
    from nexgraph_engine.analysis.query.ast_rewrite import AstRewriteAction, ast_rewrite_preview

    started = time.monotonic()
    explicit_lang = normalize_lang(lang) if lang else None
    eff_target = (target if target is not None else pattern).strip()
    eff_scope = scope_files if scope_files is not None else ([file] if file else None)
    eff_action: AstRewriteAction
    if action is not None:
        eff_action = action
    elif move_to is not None:
        eff_action = "move"
    elif replacement is not None:
        eff_action = "rewrite"
    else:
        eff_action = "rename"

    _assert_rewrite_source_allowed(
        store,
        source,
        target=eff_target,
        scope_files=eff_scope,
        move_to=move_to,
    )
    eff_overrides = (
        text_overrides
        if text_overrides is not None
        else ({file: text_override} if (file and text_override is not None) else None)
    )
    preview = ast_rewrite_preview(
        store,
        root,
        action=eff_action,
        target=eff_target,
        replacement=replacement,
        new_name=new_name,
        move_to=move_to,
        lang=explicit_lang,
        rule_set=rule_set,
        scope_files=eff_scope,
        expected_revision=expected_revision,
        source=source,
        limit=limit,
        text_overrides=eff_overrides,
        app_conn=app_conn,
        project_id=project_id,
    )
    filtered_preview = _filter_rewrite_preview_for_source(preview, source)
    return {
        "matches": [],
        "truncated": False,
        "lang": explicit_lang,
        "elapsed_s": time.monotonic() - started,
        "mode": "rewrite_preview",
        "rewrite_preview": filtered_preview,
    }


def ast_search(
    store: GraphStore,
    root: Path,
    pattern: str = "",
    *,
    lang: str | None = None,
    limit: int = 200,
    timeout_s: float = 5.0,
    source: SourcePolicy | None = None,
    captures: bool = False,
    context: int = 0,
    exclude_pattern: str | None = None,
    mode: Literal["pattern", "ast", "cst", "rules", "rewrite_preview"] = "ast",
    file: str | None = None,
    line: int | None = None,
    utf16_col: int | None = None,
    byte_offset: int | None = None,
    buffer_version: str | int | None = None,
    rules: str | dict[str, Any] | list[Any] | None = None,
    run_tests: bool = True,
    category: str | None = None,
    text_override: str | None = None,
    action: Literal["rewrite", "rename", "move"] | None = None,
    target: str | None = None,
    replacement: str | None = None,
    new_name: str | None = None,
    move_to: str | None = None,
    rule_set: dict[str, Any] | list[dict[str, Any]] | None = None,
    scope_files: list[str] | None = None,
    expected_revision: str | None = None,
    text_overrides: dict[str, str] | None = None,
    app_conn: sqlite3.Connection | None = None,
    project_id: str | None = None,
) -> dict:
    """Tìm pattern AST/CST, đánh giá luật AST, hoặc xem trước tái cấu trúc trong RAM.

    - `mode='ast'` | `'pattern'` (mặc định `'ast'`): trả `{matches, truncated, lang, elapsed_s}` (giữ nguyên hợp đồng v1).
    - `mode='cst'`: chọn nút CST / ánh xạ byte↔UTF-16 / scope shadowing / `injection` / `ERROR`.
    - `mode='rules'`: đánh giá luật YAML/JSON AST với cặp dương/âm, `exemption` và `rule_errors`.
    - `mode='rewrite_preview'`: gọi `ast_rewrite_preview` hoàn toàn trong RAM (0 ghi đĩa).
    """
    if mode not in ("pattern", "ast", "cst", "rules", "rewrite_preview"):
        raise ValueError(f"Chế độ ast_search không hợp lệ: {mode!r}")
    if mode == "rewrite_preview":
        return _ast_search_rewrite_preview_mode(
            store, root, pattern,
            lang=lang, limit=limit, source=source, file=file, text_override=text_override,
            action=action, target=target, replacement=replacement, new_name=new_name,
            move_to=move_to, rule_set=rule_set, scope_files=scope_files,
            expected_revision=expected_revision, text_overrides=text_overrides,
            app_conn=app_conn, project_id=project_id,
        )
    if mode == "cst":
        return _ast_search_cst_mode(
            store, root, pattern,
            lang=lang, limit=limit, timeout_s=timeout_s, source=source,
            file=file, line=line, utf16_col=utf16_col, byte_offset=byte_offset,
            buffer_version=buffer_version, text_override=text_override,
        )
    if mode == "rules":
        rule_input: str | dict[str, Any] | list[Any] | None = rules if rules is not None else (pattern if pattern.strip() else None)
        return scan_ast_rules(
            store, root, rule_input,
            files=[file] if file else None, lang=lang, category=category,
            limit=limit, timeout_s=timeout_s, source=source, run_tests=run_tests,
            text_overrides={file: text_override} if (file and text_override is not None) else None,
        )
    return _ast_search_pattern_mode(
        store, root, pattern,
        lang=lang, limit=limit, timeout_s=timeout_s, source=source,
        captures=captures, context=context, exclude_pattern=exclude_pattern,
    )


def model_ast_text(source: SourcePolicy, rel: str) -> str | None:
    """Chỉ khớp trên bản đã kiểm handle và che dữ liệu như grep, giữ xuống dòng như read_text."""
    try:
        text = read_source_text(source, rel, source.resolve(rel))
    except ApiError:
        return None
    return text.replace("\r\n", "\n").replace("\r", "\n") if text is not None else None


def _candidate_path(root: Path, rel: str) -> Path | None:
    pure = PurePosixPath(rel)
    if pure.is_absolute() or ".." in pure.parts or "\\" in rel:
        return None
    try:
        path = (root / rel).resolve()
        if not path.is_relative_to(root.resolve()):
            return None
    except (OSError, RuntimeError):
        return None
    return path if path.is_file() else None
