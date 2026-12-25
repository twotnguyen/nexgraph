"""Tìm kiếm theo cấu trúc AST bằng ast-grep (`ast_grep_py`, chỉ đọc `find_all`).

Chỉ tìm trong các tệp thuộc đồ thị (nút FILE) và tôn trọng `SourcePolicy` khi được truyền.
Quy đổi vị trí: `range()` của thư viện dùng dòng/cột 0-based và đầu mút cuối là độc quyền
(end-exclusive), nên đầu ra cộng 1 cho cả start lẫn end để thành 1-based như hợp đồng.

Thư viện 0.51.x ném panic (không bắt bằng `except Exception`) khi nhận tên ngôn ngữ lạ,
nên ngôn ngữ truyền vào luôn được chuẩn hoá rồi đối chiếu với danh sách đã kiểm chứng hỗ trợ;
đuôi tệp/ngôn ngữ đồ thị ngoài danh sách thì bỏ qua tệp đó. Pattern rỗng (hoặc matcher bị thư
viện từ chối) ném `ValueError`; pattern sai cú pháp cấu trúc khác được thư viện coi là không
khớp (0 kết quả) thay vì lỗi. Thiếu gói `ast_grep_py` ném `RuntimeError` để route map 503.
"""
from __future__ import annotations

import re
import time
from pathlib import Path, PurePosixPath
from typing import Any

from nexgraph_engine.analysis.query.project_files import read_source_text
from nexgraph_engine.analysis.query.source_policy import MAX_MODEL_SOURCE_BYTES, SourcePolicy
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore

_SgRoot: Any = None
try:
    from ast_grep_py import SgRoot as _SgRootImported

    _SgRoot = _SgRootImported
except Exception:  # pragma: no cover - môi trường thiếu gói: báo RuntimeError khi gọi
    _SgRoot = None

# Ngôn ngữ đã kiểm chứng `SgRoot(code, lang)` chạy được ở ast-grep-py 0.51.3. Không thêm
# tên chưa kiểm chứng: tên lạ khiến tiến trình Rust panic thay vì ném lỗi Python thường.
SUPPORTED_LANGS = frozenset({
    "python", "typescript", "tsx", "javascript", "jsx", "java", "go", "rust", "php",
    "csharp", "dart", "c", "cpp", "ruby", "html", "json", "yaml", "kotlin", "swift",
    "scala", "lua", "css", "bash",
})

_LANG_ALIASES = {
    "py": "python", "ts": "typescript", "js": "javascript", "rs": "rust", "golang": "go",
    "c_sharp": "csharp", "c#": "csharp", "cs": "csharp", "cxx": "cpp", "c++": "cpp",
    "yml": "yaml", "htm": "html", "sh": "bash", "shell": "bash",
}

_EXT_TO_LANG = {
    ".py": "python",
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
_BRACKET_PAIRS = {"(": ")", "[": "]", "{": "}"}
_CLOSING_BRACKETS = {")": "(", "]": "[", "}": "{"}
_HASH_COMMENT_LANGS = frozenset({"python", "ruby", "bash", "yaml"})
_SLASH_COMMENT_LANGS = frozenset({
    "typescript", "tsx", "javascript", "jsx", "java", "go", "rust", "php",
    "csharp", "dart", "c", "cpp", "kotlin", "swift", "scala", "css",
})
_SEMICOLON_STMT_LANGS = frozenset({"csharp", "dart", "java", "rust", "c", "cpp"})
_STRICT_TREE_LANGS = frozenset({"python", "typescript", "tsx", "javascript", "jsx", "go", "html", "json"})
_TREE_CHECK_LANGS = _STRICT_TREE_LANGS | _SEMICOLON_STMT_LANGS | {"php"}
_JS_TS_LANGS = frozenset({"typescript", "tsx", "javascript", "jsx"})
_METAVAR_TOKEN_RE = re.compile(r"\$\$\$(?:[A-Z_][A-Z0-9_]*)?|\$[A-Z_][A-Z0-9_]*")
_IMPORT_EXPORT_METAVAR_RE = re.compile(r"^\s*(?:import|export)\b.*\$")


def normalize_lang(lang: str) -> str:
    """Chuẩn hoá tên ngôn ngữ người dùng truyền; `ValueError` khi không hỗ trợ."""
    key = _LANG_ALIASES.get(lang.strip().lower(), lang.strip().lower())
    if key not in SUPPORTED_LANGS:
        raise ValueError(
            f"Ngôn ngữ ast-grep không hỗ trợ: {lang!r} "
            f"(hỗ trợ: {', '.join(sorted(SUPPORTED_LANGS))})")
    return key


def lang_for_path(rel_path: str, graph_language: str | None = None,
                  explicit: str | None = None) -> str | None:
    """Ngôn ngữ ast-grep cho một tệp: tường minh thắng, rồi đuôi tệp, rồi ngôn ngữ đồ thị."""
    if explicit:
        return normalize_lang(explicit)
    lang = _EXT_TO_LANG.get(PurePosixPath(rel_path).suffix.lower())
    if lang is not None:
        return lang
    if graph_language:
        return _GRAPH_LANG_TO_AST.get(graph_language.strip().lower())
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


def ast_search(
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
) -> dict:
    """Tìm pattern AST trong các tệp thuộc đồ thị.

    Trả `{matches, truncated, lang, elapsed_s}`; dừng khi đủ `limit` kết quả hoặc quá
    deadline đơn điệu (`truncated=True`). Kết quả sắp theo (file, line, column).
    """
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
        # `>=`: timeout_s=0 hết hạn ngay cả khi đồng hồ chưa nhích tick nào (Windows).
        if time.monotonic() >= deadline:
            truncated = True
            break
        use_lang = lang_for_path(rel, graph_lang[rel], explicit)
        if use_lang is None:
            continue
        if source is not None:
            code = model_ast_text(source, rel)
            if code is None:
                continue
        else:
            path = _candidate_path(root, rel)
            try:
                if path is None or path.stat().st_size > MAX_MODEL_SOURCE_BYTES:
                    continue
                code = path.read_text("utf-8", errors="replace")
            except OSError:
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
