"""Đọc, tìm và liệt kê tệp của dự án cho agent, qua cùng chính sách nguồn với `read_code`.

Agent native (Nex) trước đây dùng `read`/`grep`/`glob` của OpenCode: các tool đó đọc thẳng đĩa nên thấy
`.env`, khoá riêng, tệp trong `.gitignore` và tệp người dùng loại khỏi AI. Ba hàm ở đây thay chúng:

- mọi đường dẫn đi qua `SourcePolicy` (tên nhạy cảm, mẫu loại trừ AI, `.gitignore`, biên dự án, cỡ tệp);
- tệp không phải mã nguồn (tài liệu, cấu hình, tệp không rõ loại) được che secret trước khi trả về,
  và `grep` tìm trên bản ĐÃ CHE, nên không dò được giá trị secret bằng biểu thức;
- không theo symlink khi duyệt cây thư mục;
- không cần tệp đã được lập chỉ mục (agent đọc được tệp nó vừa tạo).
"""
from __future__ import annotations

import hashlib
import importlib
import os
import re
import time
from collections.abc import Iterator
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

try:  # Python 3.11+: module công khai sre_* đã deprecated, bản trong `re` giữ nguyên API
    sre_constants: Any = importlib.import_module("re._constants")
    sre_parse: Any = importlib.import_module("re._parser")
except ImportError:  # pragma: no cover
    sre_constants = importlib.import_module("sre_constants")
    sre_parse = importlib.import_module("sre_parse")

from pathspec import GitIgnoreSpec

from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.indexing.docs.secrets import redact_doc_secrets
from nexgraph_engine.indexing.docs.text import doc_text
from nexgraph_engine.indexing.index.cst_outline import (
    CstSymbol,
    enclosing_symbol_in_tree,
    extract_cst_symbols,
    outline_from_bytes,
)
from nexgraph_engine.indexing.index.discovery import (
    CONFIG_LANGUAGES, DOC_LANGUAGE_BY_EXT, DOC_LANGUAGES, SKIP_DIRS, language_of,
)

MAX_READ_LINES = 2000
MAX_READ_LINE_CHARS = 2000
MAX_GREP_LINE_CHARS = 300
MAX_GREP_PATTERN_CHARS = 500
# Chỉ tìm trong 10.000 ký tự đầu của mỗi dòng: dòng dài hơn là mã đã nén/dữ liệu, và giữ chi phí regex có trần.
MAX_GREP_SEARCH_CHARS = 10_000
MAX_GLOB_ALTERNATIVES = 64
MAX_DIR_ENTRIES = 1000
MAX_RESULTS = 500
MAX_SCAN_FILES = 50_000
SCAN_SECONDS = 15.0
_BINARY_PROBE = 8192


def _name(path: str | None) -> str:
    """Đường dẫn tương đối dạng POSIX; rỗng nghĩa là gốc dự án."""
    name = (path or "").strip().replace("\\", "/")
    while name.startswith("./"):
        name = name[2:]
    name = name.rstrip("/")
    return "" if name == "." else name


# Ngôn ngữ mà engine nhận là "code" nhưng thực chất là cấu hình, nơi secret hay nằm (CI, Helm, Terraform,
# `.mcp.json` có token của server MCP, manifest gói có URL registry kèm khoá).
_CONFIG_LANGUAGES = CONFIG_LANGUAGES | {"terraform"}
# Tài liệu nhị phân: đọc bằng cùng bộ chuyển sang chữ như lúc index (`read_code`).
_CONVERTED = ("docx", "xlsx", "pdf")


def _doc_language(name: str) -> str | None:
    return DOC_LANGUAGE_BY_EXT.get(os.path.splitext(name)[1].lower())


def _redacted(name: str) -> bool:
    """Mã nguồn giữ nguyên như `read_code` (để agent sửa được đúng chuỗi); tài liệu, cấu hình và tệp
    không rõ loại thì che secret."""
    language = language_of(name)
    return (language is None or language in DOC_LANGUAGES or language in _CONFIG_LANGUAGES
            or _doc_language(name) is not None)


def read_source_text(policy: SourcePolicy, name: str, path: Path, *, convert: bool = False) -> str | None:
    """Nội dung tệp chữ đã qua chính sách (và đã che nếu cần); None nếu là tệp nhị phân.

    `convert=True`: docx/xlsx/PDF chuyển sang chữ từ chính các byte đã kiểm (bộ chuyển mở tên tệp, nên
    ghi ra thư mục tạm như `read_code`, không đưa đường dẫn thật cho nó).
    """
    data = policy.read(name, path)
    language = _doc_language(name)
    if convert and language in _CONVERTED:
        with TemporaryDirectory(prefix="nexgraph-ai-doc-") as tmp:
            document = Path(tmp) / f"document.{language}"
            document.write_bytes(data)
            return redact_doc_secrets(doc_text(document, language))
    if b"\0" in data[:_BINARY_PROBE]:
        return None
    text = data.decode("utf-8", errors="replace")
    if _redacted(name):
        # Che cả tệp một lần: khối PEM nhiều dòng chỉ nhận ra được khi thấy đủ khối.
        text = redact_doc_secrets(text)
    return text


def _clip(line: str, limit: int) -> str:
    return line if len(line) <= limit else f"{line[:limit]}… (+{len(line) - limit} ký tự)"


def read_file(root: Path, policy: SourcePolicy, path: str, start: int | None = None, end: int | None = None,
              *, view: str = "content", offset: int = 0, limit: int = 200) -> dict:
    """Đọc một tệp chữ (tối đa 2.000 dòng mỗi lần), liệt kê thư mục, hoặc trả outline CST (`view="outline"`)."""
    if view not in ("content", "outline"):
        raise ApiError(400, "bad_param", f"Chế độ đọc không hợp lệ: {view}")
    name = _name(path)
    target = policy.root if not name else policy.resolve(name)  # gốc dự án luôn được phép liệt kê
    if target.is_dir():
        if view == "outline":
            raise ApiError(400, "bad_param", f"Không thể lấy outline cho thư mục: {name or '.'}")
        entries: list[str] = []
        truncated = False
        for entry in sorted(os.scandir(target), key=lambda e: e.name):
            rel = f"{name}/{entry.name}" if name else entry.name
            if entry.is_symlink():
                continue
            directory = entry.is_dir(follow_symlinks=False)
            if not policy.allows(rel, directory=directory):
                continue
            if len(entries) >= MAX_DIR_ENTRIES:
                truncated = True
                break
            entries.append(f"{entry.name}/" if directory else entry.name)
        return {"path": name or ".", "kind": "directory", "entries": entries, "truncated": truncated}
    if not target.is_file():
        raise ApiError(404, "file_not_found", f"Không có tệp: {name}")
    if view == "outline":
        if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
            raise ApiError(400, "bad_param", "offset phải là số nguyên >= 0")
        text = read_source_text(policy, name, target, convert=True)
        if text is None:
            raise ApiError(415, "binary_file", f"Tệp nhị phân, không phân tích cấu trúc được: {name}")
        raw_utf8 = text.encode("utf-8", errors="replace")
        revision = hashlib.sha256(raw_utf8).hexdigest()
        outline = outline_from_bytes(raw_utf8, name, revision=revision, offset=offset, limit=limit)
        outline["redacted"] = _redacted(name)
        return outline
    first = 1 if start is None else start
    if first < 1 or (end is not None and (end < first or end - first + 1 > MAX_READ_LINES)):
        raise ApiError(400, "bad_param", f"start >= 1, end >= start, tối đa {MAX_READ_LINES} dòng mỗi lần")
    text = read_source_text(policy, name, target, convert=True)
    if text is None:
        raise ApiError(415, "binary_file", f"Tệp nhị phân, không đọc dạng chữ được: {name}")
    lines = text.splitlines()
    last = min(len(lines), end if end is not None else first + MAX_READ_LINES - 1)
    shown = lines[first - 1:last]
    return {"path": name, "kind": "file", "start": first, "end": last, "total_lines": len(lines),
            "text": "\n".join(_clip(line, MAX_READ_LINE_CHARS) for line in shown),
            "truncated": end is None and last < len(lines),
            # Hai cờ cho agent: văn bản không phải nguyên bản, đừng ghi đè cả tệp từ nó.
            "redacted": _redacted(name), "clipped": any(len(line) > MAX_READ_LINE_CHARS for line in shown)}


class _Scan:
    """Duyệt cây thư mục theo chính sách, có trần số tệp và thời gian để dự án lớn không treo agent."""

    def __init__(self, root: Path, policy: SourcePolicy) -> None:
        self.root = policy.root
        self.policy = policy
        self.files = 0
        self.truncated = False
        self._deadline = time.monotonic() + SCAN_SECONDS

    def expired(self) -> bool:
        return time.monotonic() > self._deadline

    def walk(self, base: str) -> Iterator[str]:
        start = self.policy.root if not base else self.policy.resolve(base)
        if start.is_file():
            yield base
            return
        if not start.is_dir():
            raise ApiError(404, "file_not_found", f"Không có thư mục hoặc tệp: {base}")
        stack = [base]
        while stack:
            folder = stack.pop()
            try:
                entries = sorted(os.scandir(self.root / folder if folder else self.root), key=lambda e: e.name)
            except OSError:
                continue
            folders: list[str] = []
            for entry in entries:
                if self.files >= MAX_SCAN_FILES or time.monotonic() > self._deadline:
                    self.truncated = True
                    return
                rel = f"{folder}/{entry.name}" if folder else entry.name
                if entry.is_symlink():
                    continue
                if entry.is_dir(follow_symlinks=False):
                    # Thư mục build/phụ thuộc mà lập chỉ mục cũng bỏ: duyệt chúng làm hết trần trước khi tới mã.
                    # Muốn tìm trong đó thì truyền `path` trỏ vào.
                    if entry.name not in SKIP_DIRS and self.policy.allows(rel, directory=True):
                        folders.append(rel)
                elif entry.is_file(follow_symlinks=False) and self.policy.allows(rel):
                    self.files += 1
                    yield rel
            stack.extend(reversed(folders))


def _expand_braces(pattern: str) -> list[str]:
    """`*.{ts,tsx}` → `*.ts`, `*.tsx` (cú pháp .gitignore không có ngoặc nhọn; glob của rg thì có)."""
    match = re.search(r"\{([^{}]*,[^{}]*)\}", pattern)
    if match is None:
        return [pattern]
    out: list[str] = []
    for option in match.group(1).split(","):
        out.extend(_expand_braces(pattern[:match.start()] + option + pattern[match.end():]))
        if len(out) > MAX_GLOB_ALTERNATIVES:
            raise ApiError(400, "bad_param", f"Mẫu có quá {MAX_GLOB_ALTERNATIVES} lựa chọn trong ngoặc nhọn")
    return out


def _spec(pattern: str | None, field: str) -> GitIgnoreSpec | None:
    if not pattern:
        return None
    try:
        return GitIgnoreSpec.from_lines(_expand_braces(pattern))
    except ValueError as exc:
        raise ApiError(400, "bad_param", f"Mẫu {field} không hợp lệ: {exc}") from exc


def _relative_to(base: str, rel: str) -> str:
    return rel[len(base) + 1:] if base and rel.startswith(f"{base}/") else rel


# 0..127 là ASCII; 128..131 đại diện 4 nhóm ký tự ngoài ASCII rời nhau (khoảng trắng, chữ số, chữ cái/từ, khác)
# để `\s+` và `\w+` không bị báo trùng giả trên Unicode.
_NON_ASCII_SPACE, _NON_ASCII_DIGIT, _NON_ASCII_WORD, _NON_ASCII_OTHER = 128, 129, 130, 131
_ALL_CHARS = frozenset(range(132))
_SPACE_CHARS = frozenset(ord(c) for c in " \t\n\r\f\v") | {_NON_ASCII_SPACE}
_DIGIT_CHARS = frozenset(range(ord("0"), ord("9") + 1)) | {_NON_ASCII_DIGIT}
_WORD_CHARS = (
    _DIGIT_CHARS
    | frozenset(range(ord("A"), ord("Z") + 1))
    | frozenset(range(ord("a"), ord("z") + 1))
    | {ord("_"), _NON_ASCII_WORD}
)
_REPEAT_OPS = tuple(
    op for op in (sre_constants.MAX_REPEAT, sre_constants.MIN_REPEAT, getattr(sre_constants, "POSSESSIVE_REPEAT", None))
    if op is not None
)
_ZERO_WIDTH_OPS = frozenset({sre_constants.AT, sre_constants.ASSERT, sre_constants.ASSERT_NOT})


def _category_chars(cat) -> frozenset[int]:
    if cat is sre_constants.CATEGORY_SPACE:
        return _SPACE_CHARS
    if cat is sre_constants.CATEGORY_NOT_SPACE:
        return _ALL_CHARS - _SPACE_CHARS
    if cat is sre_constants.CATEGORY_DIGIT:
        return _DIGIT_CHARS
    if cat is sre_constants.CATEGORY_NOT_DIGIT:
        return _ALL_CHARS - _DIGIT_CHARS
    if cat is sre_constants.CATEGORY_WORD:
        return _WORD_CHARS
    if cat is sre_constants.CATEGORY_NOT_WORD:
        return _ALL_CHARS - _WORD_CHARS
    return _ALL_CHARS


def _literal_set(code: int, ignorecase: bool) -> frozenset[int]:
    if code >= 128:
        ch = chr(code)
        if ch.isspace():
            return frozenset({_NON_ASCII_SPACE})
        if ch.isdigit():
            return frozenset({_NON_ASCII_DIGIT})
        if ch.isalnum() or ch == "_":
            return frozenset({_NON_ASCII_WORD})
        return frozenset({_NON_ASCII_OTHER})
    if ignorecase:
        ch = chr(code)
        return frozenset(ord(c) for c in (ch.lower(), ch.upper()) if ord(c) < 128)
    return frozenset({code})


def _item_charset(op, arg, ignorecase: bool) -> frozenset[int]:
    """Tập ký tự đại diện (ASCII 0..127 + 4 nhóm Unicode rời nhau) mà phần tử regex có thể khớp."""
    if op is sre_constants.ANY:
        return _ALL_CHARS
    if op is sre_constants.LITERAL:
        return _literal_set(arg, ignorecase)
    if op is sre_constants.NOT_LITERAL:
        return _ALL_CHARS - _literal_set(arg, ignorecase)
    if op is sre_constants.CATEGORY:
        return _category_chars(arg)
    if op is sre_constants.IN:
        negate = bool(arg) and arg[0][0] is sre_constants.NEGATE
        entries = arg[1:] if negate else arg
        chars: set[int] = set()
        for sub_op, sub_arg in entries:
            if sub_op is sre_constants.LITERAL:
                chars |= _literal_set(sub_arg, ignorecase)
            elif sub_op is sre_constants.RANGE:
                lo, hi = sub_arg
                for code in range(max(0, lo), min(127, hi) + 1):
                    chars |= _literal_set(code, ignorecase)
                if hi >= 128:
                    chars |= {_NON_ASCII_SPACE, _NON_ASCII_DIGIT, _NON_ASCII_WORD, _NON_ASCII_OTHER}
            elif sub_op is sre_constants.CATEGORY:
                chars |= _category_chars(sub_arg)
            else:
                chars |= _ALL_CHARS
        if negate:
            return _ALL_CHARS - frozenset(chars)
        return frozenset(chars)
    if op is sre_constants.SUBPATTERN:
        return _seq_union_charset(arg[-1], ignorecase)
    if op is sre_constants.BRANCH:
        chars_b: set[int] = set()
        for br in arg[1]:
            chars_b |= _seq_union_charset(br, ignorecase)
        return frozenset(chars_b)
    if op in _REPEAT_OPS:
        return _seq_union_charset(arg[2], ignorecase)
    return _ALL_CHARS


def _seq_union_charset(items, ignorecase: bool) -> frozenset[int]:
    chars: set[int] = set()
    for op, arg in items:
        if op in _ZERO_WIDTH_OPS:
            continue
        chars |= _item_charset(op, arg, ignorecase)
    return frozenset(chars)


def _charsets_overlap(a: frozenset[int], b: frozenset[int]) -> bool:
    return bool(a & b)


def _is_nullable(op, arg) -> bool:
    if op in _ZERO_WIDTH_OPS:
        return True
    if op in _REPEAT_OPS:
        return arg[0] == 0 or all(_is_nullable(so, sa) for so, sa in arg[2])
    if op is sre_constants.SUBPATTERN:
        return all(_is_nullable(so, sa) for so, sa in arg[-1])
    if op is sre_constants.BRANCH:
        return any(all(_is_nullable(so, sa) for so, sa in br) for br in arg[1])
    return False


def _unbounded_repeat_charset(op, arg, ignorecase: bool) -> frozenset[int] | None:
    """Trả tập ký tự của lượng từ lặp nhiều lần không chặn chặt (high == MAXREPEAT hoặc high > 10), ngược lại None."""
    if op in _REPEAT_OPS:
        _low, high, body = arg
        if high is sre_constants.MAXREPEAT or high > 10:
            return _seq_union_charset(body, ignorecase)
        return None
    if op is sre_constants.SUBPATTERN:
        body = [item for item in arg[-1] if item[0] not in _ZERO_WIDTH_OPS]
        if len(body) == 1:
            return _unbounded_repeat_charset(body[0][0], body[0][1], ignorecase)
    return None


def _can_consume_all(repeat_cs: frozenset[int], bridge_items: list, ignorecase: bool) -> bool:
    """True nếu `repeat_cs` có thể khớp mọi ký tự trong chuỗi cầu `bridge_items` (gây quay lui đa thức)."""
    for op, arg in bridge_items:
        if op in _ZERO_WIDTH_OPS:
            continue
        item_cs = _item_charset(op, arg, ignorecase)
        if not _charsets_overlap(repeat_cs, item_cs):
            return False
    return True


def _has_polynomial_repeats(seq: list[Any], *, ignorecase: bool) -> bool:
    """Quét các lượng từ lặp mở ở cùng tầng chuỗi để chặn ReDoS đa thức (kề nhau / bắc cầu >= 3)."""
    repeats: list[tuple[int, frozenset[int]]] = []
    for idx, (op, arg) in enumerate(seq):
        cs = _unbounded_repeat_charset(op, arg, ignorecase)
        if cs is not None:
            repeats.append((idx, cs))

    for pos in range(len(repeats) - 1):
        i1, cs1 = repeats[pos]
        i2, cs2 = repeats[pos + 1]
        between = seq[i1 + 1:i2]
        if all(_is_nullable(o, a) for o, a in between) and _charsets_overlap(cs1, cs2):
            return True

    # Chuỗi >= 3 lượng từ lặp mở có thể nuốt qua đoạn nối giữa chúng → O(n^3) trở lên.
    if len(repeats) >= 3:
        chain_len = 1
        for pos in range(len(repeats) - 1):
            i1, cs1 = repeats[pos]
            i2, cs2 = repeats[pos + 1]
            between = seq[i1 + 1:i2]
            if _charsets_overlap(cs1, cs2) and _can_consume_all(cs1, between, ignorecase):
                chain_len += 1
                if chain_len >= 3:
                    return True
            else:
                chain_len = 1
    return False


def _has_unsafe_quantifiers(items: Any, *, inside: bool = False, ignorecase: bool = False) -> bool:
    """Phát hiện dạng ReDoS (SEC-09 / M-03):
    1. Lượng từ lồng nhau hoặc nhánh `|` trong lượng từ (hàm mũ O(2^n)).
    2. Tham chiếu ngược (`\\1`) gây quay lui hàm mũ.
    3. Lượng từ lặp kề nhau có tập ký tự giao nhau (`a+a+`, `.*.*`, `\\w+\\w+`, `a+b?a+`, O(n^2)).
    4. Từ 3 lượng từ lặp mở trở lên nối cầu giao nhau trong cùng chuỗi (`.*a.*b.*c`, `\\w+_\\w+_\\w+`, O(n^3+)).
    """
    seq = list(items)
    # Quét đệ quy cấu trúc bên trong.
    for op, arg in seq:
        if op in (sre_constants.GROUPREF, getattr(sre_constants, "GROUPREF_EXISTS", None)):
            return True
        if op in _REPEAT_OPS:
            _low, high, body = arg
            many = high is sre_constants.MAXREPEAT or high > 1
            if many and inside:
                return True
            if _has_unsafe_quantifiers(body, inside=inside or many, ignorecase=ignorecase):
                return True
        elif op is sre_constants.BRANCH:
            if inside:
                return True
            if any(_has_unsafe_quantifiers(branch, inside=inside, ignorecase=ignorecase) for branch in arg[1]):
                return True
        elif op is sre_constants.SUBPATTERN:
            if _has_unsafe_quantifiers(arg[-1], inside=inside, ignorecase=ignorecase):
                return True
        elif op in (sre_constants.ASSERT, sre_constants.ASSERT_NOT):
            if _has_unsafe_quantifiers(arg[1], inside=inside, ignorecase=ignorecase):
                return True
    return _has_polynomial_repeats(seq, ignorecase=ignorecase)


def _compile(pattern: str, literal: bool, case_sensitive: bool) -> re.Pattern[str]:
    """Biểu thức do model đưa vào (có thể từ prompt injection) không được treo engine: `re` không có giới
    hạn thời gian, nên từ chối dạng lượng từ lồng nhau, kề nhau hoặc chuỗi quay lui đa thức trước khi chạy."""
    if len(pattern) > MAX_GREP_PATTERN_CHARS:
        raise ApiError(400, "bad_param", f"Biểu thức tìm kiếm quá dài (tối đa {MAX_GREP_PATTERN_CHARS} ký tự)")
    flags = 0 if case_sensitive else re.IGNORECASE
    if literal:
        return re.compile(re.escape(pattern), flags)
    try:
        regex = re.compile(pattern, flags)
        unsafe = _has_unsafe_quantifiers(sre_parse.parse(pattern, flags), ignorecase=not case_sensitive)
    except re.error as exc:
        raise ApiError(400, "bad_param", f"Biểu thức không hợp lệ: {exc}") from exc
    if unsafe:
        raise ApiError(400, "bad_param", "Biểu thức có lượng từ lồng nhau, kề nhau hoặc nhánh | trong lượng từ (dễ chạy rất"
                                         " lâu); hãy viết đơn giản hơn hoặc dùng literal=true")
    return regex


def grep(root: Path, policy: SourcePolicy, pattern: str, path: str | None = None, include: str | None = None,
         literal: bool = False, case_sensitive: bool = True, limit: int = 100, *,
         enclosing: bool = False) -> dict:
    """Tìm biểu thức (hoặc chuỗi) trong nội dung các tệp được phép; trả tệp, dòng và đoạn dòng khớp."""
    if not pattern:
        raise ApiError(400, "bad_param", "Cần biểu thức cần tìm")
    regex = _compile(pattern, literal, case_sensitive)
    wanted = _spec(include, "include")
    limit = max(1, min(limit, MAX_RESULTS))
    base = _name(path)
    scan = _Scan(root, policy)
    matches: list[dict] = []
    truncated = False
    for rel in scan.walk(base):
        if wanted is not None and not wanted.match_file(_relative_to(base, rel)):
            continue
        try:
            # Đường dẫn thật (`resolve`), không ghép chuỗi: `path` có thể là symlink tới thư mục trong dự án.
            text = read_source_text(policy, rel, policy.resolve(rel))
        except ApiError:  # quá cỡ, bị tráo trong lúc đọc: bỏ qua như rg bỏ tệp không đọc được
            continue
        if text is None:
            continue
        cached_tree: list[CstSymbol] | None = None
        tree_parsed = False
        for number, line in enumerate(text.splitlines(), 1):
            if number % 100 == 0 and scan.expired():
                scan.truncated = True
                break
            if regex.search(line, 0, MAX_GREP_SEARCH_CHARS):
                if len(matches) >= limit:
                    truncated = True
                    break
                item: dict[str, Any] = {"file": rel, "line": number, "text": _clip(line.strip(), MAX_GREP_LINE_CHARS)}
                if enclosing:
                    if not tree_parsed:
                        _lang, cached_tree, _errs = extract_cst_symbols(text.encode("utf-8", errors="replace"), rel)
                        tree_parsed = True
                    item["enclosing"] = enclosing_symbol_in_tree(cached_tree or [], number)
                matches.append(item)
        if truncated or scan.truncated:
            break
    return {"matches": matches, "truncated": truncated or scan.truncated, "files_scanned": scan.files}


def glob(root: Path, policy: SourcePolicy, pattern: str, path: str | None = None, limit: int = 200) -> dict:
    """Liệt kê tệp được phép khớp mẫu glob (cú pháp .gitignore: `*.ts`, `src/**/*.py`), tính từ `path`."""
    spec = _spec(pattern, "glob")
    if spec is None:
        raise ApiError(400, "bad_param", "Cần mẫu glob")
    limit = max(1, min(limit, MAX_RESULTS))
    base = _name(path)
    scan = _Scan(root, policy)
    files: list[str] = []
    truncated = False
    for rel in scan.walk(base):
        if spec.match_file(_relative_to(base, rel)):
            if len(files) >= limit:
                truncated = True
                break
            files.append(rel)
    return {"files": files, "truncated": truncated or scan.truncated, "files_scanned": scan.files}
