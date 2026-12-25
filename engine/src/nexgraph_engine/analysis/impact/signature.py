"""Phân tích arity chữ ký (`nut.chu_ky`) và đối chiếu số đối số tại điểm gọi cho G007.

Module thuần thuộc `analysis/impact`: tuyệt đối KHÔNG import `analysis/query` để tránh vòng phụ thuộc.
"""
from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

from nexgraph_engine.analysis.policy import MAX_MODEL_SOURCE_BYTES, SourcePolicy
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Node

logger = logging.getLogger(__name__)

CompatibilityStatus = Literal["confirmed_break", "needs_review", "distance_only", "compatible"]

_DECORATOR_PREFIX_RE = re.compile(r"^\s*@[A-Za-z_][\w.]*")
_QUALIFIED_IDENT_RE = re.compile(r"[A-Za-z_]\w*$")
_ARROW_SINGLE_PARAM_RE = re.compile(r"^(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>")
_TYPE_DECL_PREFIX_RE = re.compile(
    r"^(?:(?:export|default|public|private|protected|internal|abstract|final|sealed|open|static|partial|data|declare)\s+)*"
    r"(?:class|interface|struct|enum|trait|record|protocol|extension|mixin|object)\b"
)
_RUST_RECEIVER_RE = re.compile(r"^(?:&\s*)?(?:'[A-Za-z_]\w*\s+)?(?:mut\s+)?self(?:\s*:.*)?$")
_CS_EXT_RECEIVER_RE = re.compile(r"^this\s+\S+")
_RUST_CHAR_LIT_RE = re.compile(r"^'(?:[^'\\]|\\(?:.|x[0-9a-fA-F]{2}|u\{[0-9a-fA-F]+\}))'")
_RUST_FN_PREFIX_RE = re.compile(r"^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+|unsafe\s+|const\s+|extern(?:\s+\"[^\"]*\")?\s+)*fn\b")
_DYNAMIC_CALL_NAMES = frozenset({"apply", "call", "bind", "getattr", "invoke"})
_CALL_DISPATCH_KEYWORDS = frozenset({"eval", "Function"})


@dataclass(frozen=True)
class SignatureArity:
    """Kết quả phân tích số đối số từ `nut.chu_ky`."""

    min_required_args: int | None
    max_args: int | None
    has_optional_or_default: bool = False
    is_variadic: bool = False
    unparseable: bool = False
    reason: str | None = None


@dataclass(frozen=True)
class CallSiteArgs:
    """Số đối số trích được tại một điểm gọi từ mã nguồn."""

    arg_count: int | None
    is_dynamic_or_spread: bool = False
    reason: str | None = None


@dataclass(frozen=True)
class CallCompatibility:
    """Kết quả đối chiếu chữ ký callee với điểm gọi caller."""

    status: CompatibilityStatus
    reason: str | None
    caller_arg_count: int | None
    callee_min_args: int | None
    callee_max_args: int | None
    callee_signature: str | None


def _is_lifetime_apostrophe(text: str, idx: int, *, is_rust: bool = False) -> bool:
    if text[idx] != "'":
        return False
    if is_rust or _RUST_FN_PREFIX_RE.match(text.lstrip()):
        return _RUST_CHAR_LIT_RE.match(text[idx:]) is None
    if idx > 0 and text[idx - 1] in ("&", "<") and idx + 1 < len(text) and (text[idx + 1].isalpha() or text[idx + 1] == "_"):
        return _RUST_CHAR_LIT_RE.match(text[idx:]) is None
    return False


def _find_matching_delimiter(
    text: str,
    open_idx: int,
    open_ch: str,
    close_ch: str,
    *,
    is_rust: bool = False,
) -> int:
    """Tìm dấu đóng khớp với dấu mở ở `open_idx`, bỏ qua ngoặc trong chuỗi ký tự."""
    depth = 0
    quote: str | None = None
    escaped = False
    for idx in range(open_idx, len(text)):
        ch = text[idx]
        if quote is not None:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if ch in ("'", '"', "`") and not _is_lifetime_apostrophe(text, idx, is_rust=is_rust):
            quote = ch
            continue
        if ch == open_ch:
            depth += 1
        elif ch == close_ch:
            depth -= 1
            if depth == 0:
                return idx
    return -1


def _find_matching_paren(text: str, open_idx: int, *, is_rust: bool = False) -> int:
    return _find_matching_delimiter(text, open_idx, "(", ")", is_rust=is_rust)


def _skip_leading_decorators(text: str) -> str | None:
    """Bỏ qua decorator `@...(...)` và attribute C#/Rust `[...]` / `#[...]` ở đầu `nut.chu_ky`.

    Trả `None` nếu gặp ngoặc mở decorator/attribute không đóng sạch (rơi về `needs_review`).
    """
    cur = text.strip()
    while cur:
        if cur.startswith("#["):
            end_attr = _find_matching_delimiter(cur, 1, "[", "]")
            if end_attr == -1:
                return None
            cur = cur[end_attr + 1 :].lstrip()
            continue
        if cur.startswith("["):
            end_attr = _find_matching_delimiter(cur, 0, "[", "]")
            if end_attr == -1:
                return None
            cur = cur[end_attr + 1 :].lstrip()
            continue
        match = _DECORATOR_PREFIX_RE.match(cur)
        if not match:
            return cur
        pos = match.end()
        while pos < len(cur) and cur[pos].isspace():
            pos += 1
        if pos < len(cur) and cur[pos] == "(":
            end_paren = _find_matching_paren(cur, pos)
            if end_paren == -1:
                return None
            pos = end_paren + 1
        cur = cur[pos:].lstrip()
    return cur


def _split_top_level_csv(inner: str, *, is_rust: bool = False) -> list[str]:
    """Tách danh sách tham số theo dấu phẩy ở cấp ngoài cùng."""
    items: list[str] = []
    paren = bracket = brace = angle = 0
    quote: str | None = None
    escaped = False
    buf: list[str] = []
    for idx, ch in enumerate(inner):
        if quote is not None:
            buf.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if ch in ("'", '"', "`") and not _is_lifetime_apostrophe(inner, idx, is_rust=is_rust):
            quote = ch
            buf.append(ch)
            continue
        if ch == "(":
            paren += 1
        elif ch == ")":
            paren = max(0, paren - 1)
        elif ch == "[":
            bracket += 1
        elif ch == "]":
            bracket = max(0, bracket - 1)
        elif ch == "{":
            brace += 1
        elif ch == "}":
            brace = max(0, brace - 1)
        elif ch == "<":
            # Không coi `=>` hay `<=` hay `>=` là generic angle bracket.
            prev_ch = inner[idx - 1] if idx > 0 else ""
            next_ch = inner[idx + 1] if idx + 1 < len(inner) else ""
            if prev_ch not in ("=", "<", "-") and next_ch != "=":
                angle += 1
        elif ch == ">":
            prev_ch = inner[idx - 1] if idx > 0 else ""
            if prev_ch not in ("=", "-") and angle > 0:
                angle -= 1
        elif ch == "," and paren == 0 and bracket == 0 and brace == 0 and angle == 0:
            part = "".join(buf).strip()
            if part:
                items.append(part)
            buf = []
            continue
        buf.append(ch)
    tail = "".join(buf).strip()
    if tail:
        items.append(tail)
    return items


def _has_top_level_equals(param: str, *, is_rust: bool = False) -> bool:
    """Kiểm tra tham số có giá trị mặc định `=` ở cấp ngoài cùng (không tính `=>`)."""
    paren = bracket = brace = angle = 0
    quote: str | None = None
    escaped = False
    for idx, ch in enumerate(param):
        if quote is not None:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if ch in ("'", '"', "`") and not _is_lifetime_apostrophe(param, idx, is_rust=is_rust):
            quote = ch
            continue
        if ch == "(":
            paren += 1
        elif ch == ")":
            paren = max(0, paren - 1)
        elif ch == "[":
            bracket += 1
        elif ch == "]":
            bracket = max(0, bracket - 1)
        elif ch == "{":
            brace += 1
        elif ch == "}":
            brace = max(0, brace - 1)
        elif ch == "<":
            angle += 1
        elif ch == ">":
            prev_ch = param[idx - 1] if idx > 0 else ""
            if prev_ch not in ("=", "-") and angle > 0:
                angle -= 1
        elif ch == "=" and paren == 0 and bracket == 0 and brace == 0 and angle == 0:
            next_ch = param[idx + 1] if idx + 1 < len(param) else ""
            prev_ch = param[idx - 1] if idx > 0 else ""
            if next_ch not in (">", "=") and prev_ch not in ("!", "<", ">", "="):
                return True
    return False


def _top_level_colon_lhs(param: str, *, is_rust: bool = False) -> str | None:
    """Trả về phần bên trái dấu `:` ở cấp ngoài cùng (để nhận biết `name?: Type` trong TS/Kotlin)."""
    paren = bracket = brace = angle = 0
    quote: str | None = None
    escaped = False
    for idx, ch in enumerate(param):
        if quote is not None:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if ch in ("'", '"', "`") and not _is_lifetime_apostrophe(param, idx, is_rust=is_rust):
            quote = ch
            continue
        if ch == "(":
            paren += 1
        elif ch == ")":
            paren = max(0, paren - 1)
        elif ch == "[":
            bracket += 1
        elif ch == "]":
            bracket = max(0, bracket - 1)
        elif ch == "{":
            brace += 1
        elif ch == "}":
            brace = max(0, brace - 1)
        elif ch == "<":
            angle += 1
        elif ch == ">":
            prev_ch = param[idx - 1] if idx > 0 else ""
            if prev_ch not in ("=", "-") and angle > 0:
                angle -= 1
        elif ch == ":" and paren == 0 and bracket == 0 and brace == 0 and angle == 0:
            return param[:idx].strip()
    return None


def _is_receiver_param(param: str, *, lang: str, node_kind: str | None) -> bool:
    stripped = param.strip()
    if stripped == "this" or re.match(r"^this\s*:", stripped):
        return True
    if _CS_EXT_RECEIVER_RE.match(stripped):
        return True
    if _RUST_RECEIVER_RE.match(stripped):
        return True
    if lang == "python" or node_kind == "method":
        lhs = stripped.split(":", 1)[0].split("=", 1)[0].strip()
        if lhs in ("self", "cls"):
            return True
    return False


def _is_variadic_param(param: str, *, lang: str) -> bool:
    stripped = param.strip()
    if stripped.startswith(("...", "*")):
        return True
    if stripped.startswith(("params ", "vararg ")):
        return True
    if re.search(r"\.\.\.\s*[A-Za-z_]\w*$", stripped) or re.search(r"\.\.\.\s*$", stripped):
        return True
    return lang == "go" and bool(re.search(r"\s\.\.\.", stripped))


def _is_ts_optional_param(param: str, *, is_rust: bool = False) -> bool:
    lhs = _top_level_colon_lhs(param, is_rust=is_rust)
    if lhs is not None:
        return lhs.endswith("?")
    stripped = param.split("=", 1)[0].strip()
    return stripped.endswith("?") and " " not in stripped


def _find_param_open_paren(cleaned: str, *, is_rust: bool = False) -> int | None:
    """Tìm vị trí `(` của danh sách tham số ở cấp ngoài cùng, bỏ qua `<...>` và chặn type annotation trước `(`."""
    angle = bracket = brace = 0
    quote: str | None = None
    escaped = False
    for idx, ch in enumerate(cleaned):
        if quote is not None:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if ch in ("'", '"', "`") and not _is_lifetime_apostrophe(cleaned, idx, is_rust=is_rust):
            quote = ch
            continue
        if ch == "<":
            prev_ch = cleaned[idx - 1] if idx > 0 else ""
            next_ch = cleaned[idx + 1] if idx + 1 < len(cleaned) else ""
            if prev_ch not in ("=", "<", "-") and next_ch != "=":
                angle += 1
        elif ch == ">":
            prev_ch = cleaned[idx - 1] if idx > 0 else ""
            if prev_ch not in ("=", "-") and angle > 0:
                angle -= 1
        elif ch == "[":
            bracket += 1
        elif ch == "]":
            if bracket == 0:
                return None
            bracket -= 1
        elif ch == "{":
            brace += 1
        elif ch == "}":
            if brace == 0:
                return None
            brace -= 1
        elif ch == ":" and angle == 0 and bracket == 0 and brace == 0:
            prev_ch = cleaned[idx - 1] if idx > 0 else ""
            next_ch = cleaned[idx + 1] if idx + 1 < len(cleaned) else ""
            if prev_ch != ":" and next_ch != ":":
                # Dấu `:` cấp ngoài trước `(` (vd. `const fn: (a, b) => void = ...`) không phải chữ ký hàm chuẩn.
                return None
        elif ch == "(" and angle == 0 and bracket == 0 and brace == 0:
            return idx
    return None


def _extract_param_slice(text: str, *, lang: str) -> str | None:
    """Rút phần nội dung bên trong cặp `(...)` tham số chính của chữ ký."""
    cleaned = _skip_leading_decorators(text)
    if not cleaned:
        return None
    if _TYPE_DECL_PREFIX_RE.match(cleaned):
        return None
    is_rust = lang == "rust" or bool(_RUST_FN_PREFIX_RE.match(cleaned))
    if lang == "go" or cleaned.startswith("func (") or cleaned.startswith("func("):
        m_recv = re.match(r"^func\s*\(", cleaned)
        if m_recv:
            # Có thể là `func (r *T) Name(...)` hoặc `func (...)` vô danh.
            end_first = _find_matching_paren(cleaned, m_recv.end() - 1)
            if end_first == -1:
                return None
            after = cleaned[end_first + 1 :].lstrip()
            if after and after[0] != "(" and not after.startswith(("{", "->")):
                next_open = _find_param_open_paren(after)
                if next_open is None:
                    return None
                end_second = _find_matching_paren(after, next_open)
                if end_second == -1:
                    return None
                return after[next_open + 1 : end_second]
            return cleaned[m_recv.end() : end_first]

    open_idx = _find_param_open_paren(cleaned, is_rust=is_rust)
    if open_idx is None:
        # Arrow function một tham số không ngoặc kiểu TS/JS (`x => ...`), không có type annotation `:`
        if lang in ("typescript", "tsx", "javascript", "jsx", "") and ":" not in cleaned:
            rhs = cleaned.split("=", 1)[-1].strip() if "=" in cleaned and "=>" in cleaned.split("=", 1)[-1] else cleaned
            m_arrow = _ARROW_SINGLE_PARAM_RE.match(rhs)
            if m_arrow:
                return m_arrow.group(1)
        return None
    close_idx = _find_matching_paren(cleaned, open_idx, is_rust=is_rust)
    if close_idx == -1:
        return None
    prefix = cleaned[:open_idx]
    if ";" in prefix or ";" in cleaned[close_idx + 1 :] or "\n" in cleaned[close_idx + 1 :].strip():
        return None
    return cleaned[open_idx + 1 : close_idx]


def parse_signature_arity(
    signature: str | None,
    *,
    language: str | None = None,
    node_kind: str | None = None,
) -> SignatureArity:
    """Phân tích `min_required_args` và `max_args` từ `nut.chu_ky` một cách bảo thủ."""
    if node_kind is not None and node_kind not in (NodeKind.FUNCTION.value, NodeKind.METHOD.value):
        return SignatureArity(
            None,
            None,
            unparseable=True,
            reason=f"Nút đích có loại {node_kind}, không phải hàm/phương thức",
        )
    if not signature or not isinstance(signature, str) or not signature.strip():
        return SignatureArity(None, None, unparseable=True, reason="Thiếu chữ ký hàm (nut.chu_ky NULL)")

    lang = (language or "").strip().lower()
    text = signature.strip()
    is_rust = lang == "rust" or bool(_RUST_FN_PREFIX_RE.match(text))
    if ";" in text and text.count("(") > 1:
        return SignatureArity(None, None, unparseable=True, reason="Chữ ký chứa nhiều khai báo hoặc overload")

    inner = _extract_param_slice(text, lang=lang)
    if inner is None:
        return SignatureArity(None, None, unparseable=True, reason="Không phân tích được danh sách tham số trong chữ ký")

    inner = inner.strip()
    if not inner:
        return SignatureArity(0, 0)

    raw_params = _split_top_level_csv(inner, is_rust=is_rust)
    min_req = 0
    max_count = 0
    has_opt = False
    is_var = False

    for idx, raw_param in enumerate(raw_params):
        p = raw_param.strip()
        if not p:
            continue
        if p in ("/", "*"):
            continue
        if idx == 0 and _is_receiver_param(p, lang=lang, node_kind=node_kind):
            continue

        # Dart positional optional `[a, b = 1]` hoặc named `{required a, b = 0}`
        if p.startswith("[") and p.endswith("]"):
            inner_opt = _split_top_level_csv(p[1:-1], is_rust=is_rust)
            if inner_opt:
                has_opt = True
                max_count += len(inner_opt)
            continue
        if p.startswith("{") and p.endswith("}") and lang == "dart":
            inner_named = _split_top_level_csv(p[1:-1], is_rust=is_rust)
            if inner_named:
                has_opt = True
                for np in inner_named:
                    if np.strip().startswith("required "):
                        min_req += 1
                    max_count += 1
            continue

        if _is_variadic_param(p, lang=lang):
            is_var = True
            continue

        has_default = _has_top_level_equals(p, is_rust=is_rust)
        is_ts_opt = _is_ts_optional_param(p, is_rust=is_rust)
        if has_default or is_ts_opt:
            has_opt = True
            max_count += 1
        else:
            min_req += 1
            max_count += 1

    return SignatureArity(
        min_required_args=min_req,
        max_args=None if is_var else max_count,
        has_optional_or_default=has_opt,
        is_variadic=is_var,
        unparseable=False,
        reason=None,
    )


def _grammar_family(language: str | None, rel_path: str) -> str | None:
    suffix = Path(rel_path).suffix.lower() if rel_path else ""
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
    if lang == "java" or (not lang and suffix == ".java"):
        return "java"
    if lang == "go" or (not lang and suffix == ".go"):
        return "go"
    if lang == "rust" or (not lang and suffix == ".rs"):
        return "rust"
    if lang == "kotlin" or (not lang and suffix in (".kt", ".kts")):
        return "kotlin"
    return None


@lru_cache(maxsize=12)
def _get_parser(family: str) -> Any | None:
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
        if family == "java":
            import tree_sitter_java

            return Parser(Language(tree_sitter_java.language()))
        if family == "go":
            import tree_sitter_go

            return Parser(Language(tree_sitter_go.language()))
        if family == "rust":
            import tree_sitter_rust

            return Parser(Language(tree_sitter_rust.language()))
        if family == "kotlin":
            import tree_sitter_kotlin

            return Parser(Language(tree_sitter_kotlin.language()))
    except (ImportError, OSError) as exc:
        logger.debug("Không nạp được Tree-sitter parser cho %s: %s", family, exc)
    return None


def _node_text(node: Any, source_bytes: bytes) -> str:
    return source_bytes[node.start_byte : node.end_byte].decode("utf-8", "replace")


def _callee_py(call_node: Any, source_bytes: bytes) -> tuple[str, bool]:
    fn = call_node.child_by_field_name("function")
    if fn is None:
        return "", True
    if fn.type == "identifier":
        name = _node_text(fn, source_bytes)
        return name, name in _DYNAMIC_CALL_NAMES
    if fn.type == "attribute":
        attr = fn.child_by_field_name("attribute")
        name = _node_text(attr, source_bytes) if attr is not None else ""
        return name, False
    return "", True


def _callee_ts_js(call_node: Any, source_bytes: bytes) -> tuple[str, bool]:
    field = "function" if call_node.type == "call_expression" else "constructor"
    target = call_node.child_by_field_name(field)
    while target is not None and target.type in ("parenthesized_expression", "non_null_expression"):
        target = next((c for c in target.children if c.is_named), None)
    if target is None:
        return "", True
    if target.type in ("identifier", "type_identifier"):
        name = _node_text(target, source_bytes)
        return name, name in _CALL_DISPATCH_KEYWORDS
    if target.type == "member_expression":
        prop = target.child_by_field_name("property")
        name = _node_text(prop, source_bytes) if prop is not None else ""
        return name, name in _DYNAMIC_CALL_NAMES
    return "", True


def _callee_other(call_node: Any, family: str, source_bytes: bytes) -> tuple[str, bool]:
    ntype = call_node.type
    if family == "java":
        if ntype == "method_invocation":
            name_node = call_node.child_by_field_name("name")
            return (_node_text(name_node, source_bytes) if name_node is not None else ""), False
        if ntype == "object_creation_expression":
            type_node = call_node.child_by_field_name("type")
            raw = _node_text(type_node, source_bytes) if type_node is not None else ""
            return raw.split("<", 1)[0].rsplit(".", 1)[-1], False
    elif family == "csharp":
        field = "function" if ntype == "invocation_expression" else "type"
        target = call_node.child_by_field_name(field)
        if target is not None:
            txt = _node_text(target, source_bytes).split("<", 1)[0]
            if ntype == "object_creation_expression":
                return txt.rsplit(".", 1)[-1], False
            m = _QUALIFIED_IDENT_RE.search(txt)
            return (m.group(0) if m else ""), False
    elif family in ("go", "rust") and ntype == "call_expression":
        fn = call_node.child_by_field_name("function")
        if fn is not None:
            m = _QUALIFIED_IDENT_RE.search(_node_text(fn, source_bytes))
            return (m.group(0) if m else ""), False
    elif family == "dart" and ntype == "selector":
        cur = call_node.prev_sibling
        while cur is not None and cur.type == "selector" and _node_text(cur, source_bytes).strip() == "!":
            cur = cur.prev_sibling
        if cur is not None:
            m = _QUALIFIED_IDENT_RE.search(_node_text(cur, source_bytes))
            return (m.group(0) if m else ""), False
    elif family == "kotlin" and ntype == "call_expression":
        first = next((c for c in call_node.children if c.is_named), None)
        if first is not None:
            m = _QUALIFIED_IDENT_RE.search(_node_text(first, source_bytes))
            return (m.group(0) if m else ""), False
    return "", True


def _extract_callee_name_and_dynamic(call_node: Any, family: str, source_bytes: bytes) -> tuple[str, bool]:
    """Trả về `(callee_name, is_dynamic)` cho nút lời gọi Tree-sitter."""
    if family == "python" and call_node.type == "call":
        return _callee_py(call_node, source_bytes)
    if family in ("typescript", "tsx", "javascript") and call_node.type in ("call_expression", "new_expression"):
        return _callee_ts_js(call_node, source_bytes)
    return _callee_other(call_node, family, source_bytes)


def _count_call_arguments(call_node: Any, family: str, source_bytes: bytes) -> CallSiteArgs:
    """Đếm số đối số thực tế trong nút AST lời gọi; trả `is_dynamic_or_spread=True` nếu có spread."""
    arg_container: Any | None = None
    if family == "dart":
        arg_part = next((c for c in call_node.children if c.type == "argument_part"), None)
        if arg_part is not None:
            arg_container = next((c for c in arg_part.children if c.type == "arguments"), None)
    elif family == "kotlin":
        suffix = next((c for c in call_node.children if c.type == "call_suffix"), None)
        if suffix is not None:
            arg_container = next((c for c in suffix.children if c.type == "value_arguments"), None)
    else:
        arg_container = call_node.child_by_field_name("arguments")

    if arg_container is None:
        return CallSiteArgs(None, is_dynamic_or_spread=True, reason="Không tách được danh sách đối số tại điểm gọi")

    spread_types = {"list_splat", "dictionary_splat", "spread_element", "variadic_argument"}
    count = 0
    for child in arg_container.children:
        if not child.is_named or child.type == "comment":
            continue
        if child.type in spread_types:
            return CallSiteArgs(None, is_dynamic_or_spread=True, reason="Lời gọi có toán tử trải đối số (*args/...args)")
        raw = _node_text(child, source_bytes).lstrip()
        if raw.startswith(("*", "...")) or (family == "go" and raw.endswith("...")):
            return CallSiteArgs(None, is_dynamic_or_spread=True, reason="Lời gọi có toán tử trải đối số (*args/...args)")
        count += 1
    return CallSiteArgs(count, is_dynamic_or_spread=False)


_CALL_NODE_TYPES_BY_FAMILY: dict[str, frozenset[str]] = {
    "python": frozenset({"call"}),
    "typescript": frozenset({"call_expression", "new_expression"}),
    "tsx": frozenset({"call_expression", "new_expression"}),
    "javascript": frozenset({"call_expression", "new_expression"}),
    "dart": frozenset({"selector"}),
    "csharp": frozenset({"invocation_expression", "object_creation_expression"}),
    "java": frozenset({"method_invocation", "object_creation_expression"}),
    "go": frozenset({"call_expression"}),
    "rust": frozenset({"call_expression"}),
    "kotlin": frozenset({"call_expression"}),
}


def _read_caller_source_bytes(
    root: Path | None,
    caller_file: str | None,
    *,
    source: SourcePolicy | None = None,
) -> tuple[bytes | None, str | None]:
    if root is None or not caller_file or caller_file == EXTERNAL_FILE:
        return None, "Không có tệp caller trên đĩa để đếm đối số"
    if source is not None:
        if not source.allows(caller_file):
            return None, "Tệp caller bị SourcePolicy chặn, không đọc mã nguồn"
        try:
            resolved = source.resolve(caller_file)
            return source.read(caller_file, resolved), None
        except ApiError as exc:
            return None, exc.message
        except OSError:
            return None, "Không đọc được tệp caller"
    try:
        _, text = read_contained_text(root, caller_file, max_bytes=MAX_MODEL_SOURCE_BYTES)
        return text.encode("utf-8"), None
    except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, ApiError, OSError):
        return None, "Không đọc được tệp caller trên đĩa"


def _parsed_file_calls(
    root: Path | None,
    caller_file: str | None,
    language: str | None,
    *,
    source: SourcePolicy | None = None,
    file_cache: dict[str, tuple[str, Any, bytes] | str] | None = None,
) -> tuple[tuple[str, Any, bytes] | None, str | None]:
    cache_key = caller_file or ""
    if file_cache is not None and cache_key in file_cache:
        cached = file_cache[cache_key]
        if isinstance(cached, str):
            return None, cached
        return cached, None

    family = _grammar_family(language, caller_file or "")
    if family is None:
        err = "Ngôn ngữ chưa hỗ trợ đếm đối số AST tại điểm gọi"
        if file_cache is not None:
            file_cache[cache_key] = err
        return None, err

    parser = _get_parser(family)
    if parser is None:
        err = "Không khởi tạo được Tree-sitter cho ngôn ngữ của caller"
        if file_cache is not None:
            file_cache[cache_key] = err
        return None, err

    src_bytes, read_err = _read_caller_source_bytes(root, caller_file, source=source)
    if src_bytes is None:
        err = read_err or "Không đọc được mã nguồn caller"
        if file_cache is not None:
            file_cache[cache_key] = err
        return None, err

    cleaned = src_bytes[3:] if src_bytes.startswith(b"\xef\xbb\xbf") else src_bytes
    try:
        tree = parser.parse(cleaned)
    except Exception:
        err = "Lỗi phân tích AST tệp caller"
        if file_cache is not None:
            file_cache[cache_key] = err
        return None, err

    val = (family, tree.root_node, cleaned)
    if file_cache is not None:
        file_cache[cache_key] = val
    return val, None


def extract_call_site_args(
    root: Path | None,
    caller_file: str | None,
    line: int | None,
    callee_label: str,
    *,
    caller_language: str | None = None,
    source: SourcePolicy | None = None,
    file_cache: dict[str, tuple[str, Any, bytes] | str] | None = None,
) -> CallSiteArgs:
    """Đếm số đối số tại dòng gọi `line` cho hàm `callee_label`, luôn qua `SourcePolicy` nếu có."""
    if line is None or line < 1:
        return CallSiteArgs(None, reason="Không có số dòng bằng chứng của điểm gọi")

    parsed, err = _parsed_file_calls(
        root, caller_file, caller_language, source=source, file_cache=file_cache
    )
    if parsed is None:
        return CallSiteArgs(None, reason=err)

    family, ast_root, src_bytes = parsed
    call_types = _CALL_NODE_TYPES_BY_FAMILY.get(family, frozenset())
    bare_target = callee_label.removesuffix("()").strip().rsplit(".", 1)[-1]

    matches: list[CallSiteArgs] = []
    multiline_matches: list[CallSiteArgs] = []
    any_dynamic_on_line = False
    stack = [ast_root]
    while stack:
        node = stack.pop()
        start_line = node.start_point[0] + 1
        end_line = node.end_point[0] + 1
        if end_line < line or start_line > line:
            continue
        if node.type in call_types:
            if family == "dart" and not any(c.type == "argument_part" for c in node.children):
                stack.extend(reversed(node.children))
                continue
            cname, is_dyn = _extract_callee_name_and_dynamic(node, family, src_bytes)
            if start_line == line:
                if cname == bare_target:
                    if is_dyn:
                        any_dynamic_on_line = True
                    else:
                        matches.append(_count_call_arguments(node, family, src_bytes))
                elif is_dyn:
                    any_dynamic_on_line = True
            elif cname == bare_target and not is_dyn:
                multiline_matches.append(_count_call_arguments(node, family, src_bytes))
        stack.extend(reversed(node.children))

    if not matches and multiline_matches:
        matches = multiline_matches

    if not matches:
        if any_dynamic_on_line:
            return CallSiteArgs(None, is_dynamic_or_spread=True, reason="Lời gọi động hoặc gián tiếp; cần rà soát")
        return CallSiteArgs(None, reason="Không tìm thấy lời gọi tĩnh khớp tại dòng bằng chứng")

    if any(m.is_dynamic_or_spread or m.arg_count is None for m in matches):
        return next(m for m in matches if m.is_dynamic_or_spread or m.arg_count is None)

    counts = {m.arg_count for m in matches}
    if len(counts) == 1:
        return matches[0]
    return CallSiteArgs(None, is_dynamic_or_spread=True, reason="Nhiều lời gọi cùng tên khác số đối số trên cùng dòng")


def _has_unresolved_overload(store: GraphStore, callee: Node) -> bool:
    """Kiểm tra `callee` có nhiều overload cùng file/owner mà không phân biệt được rõ ràng hay không."""
    if not callee.file or callee.file == EXTERNAL_FILE:
        return False
    bare = callee.label.removesuffix("()").strip()
    if not bare:
        return False
    rows = store.conn.execute(
        "SELECT n.ma_nut, n.id_nut, n.ten_day_du, n.chu_ky"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.duong_dan_tuong_doi = ? AND n.loai_nut IN ('function', 'method')"
        " AND (n.nhan = ? OR n.nhan = ?)",
        (callee.file, bare, f"{bare}()"),
    ).fetchall()
    if len(rows) <= 1:
        return False
    # Nếu thuộc cùng owner hoặc cùng tiền tố `ten_day_du` (vd. overload Java/Kotlin/TS) mà thiếu chữ ký phân biệt.
    base_q = callee.qualified_name.split("(", 1)[0]
    same_base = [r for r in rows if str(r["ten_day_du"]).split("(", 1)[0] == base_q]
    if len(same_base) <= 1:
        return False
    # Nếu `callee.id` không mang tham số phân tách (chưa được tách thành nút overload riêng) thì mơ hồ.
    return "(" not in callee.id and "@" not in callee.id


def assess_call_compatibility(
    store: GraphStore,
    *,
    caller: Node | None,
    callee: Node | None,
    via_relation: str,
    depth: int,
    via_file: str | None,
    via_line: int | None,
    edge_confidence: str = "EXTRACTED",
    root: Path | None = None,
    source: SourcePolicy | None = None,
    file_cache: dict[str, tuple[str, Any, bytes] | str] | None = None,
) -> CallCompatibility:
    """Đánh giá mức tương thích chữ ký giữa `caller` và `callee`."""
    sig_str = callee.signature if callee is not None else None
    callee_kind = callee.kind.value if callee is not None else None
    callee_lang = callee.language if callee is not None else None
    sig = parse_signature_arity(sig_str, language=callee_lang, node_kind=callee_kind)

    if depth > 1:
        return CallCompatibility(
            status="distance_only",
            reason="Liên kết gián tiếp qua chuỗi gọi (depth > 1), không phải lời gọi trực tiếp tới hạt giống",
            caller_arg_count=None,
            callee_min_args=sig.min_required_args if not sig.unparseable else None,
            callee_max_args=sig.max_args if not sig.unparseable else None,
            callee_signature=sig_str,
        )

    if via_relation != "CALLS":
        return CallCompatibility(
            status="distance_only",
            reason=f"Liên kết qua quan hệ {via_relation}, không phải lời gọi hàm trực tiếp",
            caller_arg_count=None,
            callee_min_args=sig.min_required_args if not sig.unparseable else None,
            callee_max_args=sig.max_args if not sig.unparseable else None,
            callee_signature=sig_str,
        )

    if callee is None:
        return CallCompatibility(
            status="needs_review",
            reason="Không tìm thấy nút đích để đối chiếu chữ ký",
            caller_arg_count=None,
            callee_min_args=None,
            callee_max_args=None,
            callee_signature=None,
        )

    if callee.kind not in (NodeKind.FUNCTION, NodeKind.METHOD):
        return CallCompatibility(
            status="needs_review",
            reason=f"Nút đích là {callee.kind.value}, không phải hàm/phương thức; cần rà soát",
            caller_arg_count=None,
            callee_min_args=None,
            callee_max_args=None,
            callee_signature=sig_str,
        )

    if _has_unresolved_overload(store, callee):
        return CallCompatibility(
            status="needs_review",
            reason="Phát hiện overload chưa phân giải; cần rà soát thủ công",
            caller_arg_count=None,
            callee_min_args=sig.min_required_args if not sig.unparseable else None,
            callee_max_args=sig.max_args if not sig.unparseable else None,
            callee_signature=sig_str,
        )

    if sig.unparseable:
        return CallCompatibility(
            status="needs_review",
            reason=sig.reason or "Không phân tích được chữ ký hàm đích",
            caller_arg_count=None,
            callee_min_args=None,
            callee_max_args=None,
            callee_signature=sig_str,
        )

    if sig.is_variadic:
        return CallCompatibility(
            status="needs_review",
            reason="Chữ ký có tham số variadic (*args/**kwargs/...); cần rà soát tương thích",
            caller_arg_count=None,
            callee_min_args=sig.min_required_args,
            callee_max_args=None,
            callee_signature=sig_str,
        )

    if edge_confidence == "AMBIGUOUS":
        return CallCompatibility(
            status="needs_review",
            reason="Cạnh gọi có độ tin cậy AMBIGUOUS (dynamic dispatch hoặc overload)",
            caller_arg_count=None,
            callee_min_args=sig.min_required_args,
            callee_max_args=sig.max_args,
            callee_signature=sig_str,
        )

    caller_rel = via_file or (caller.file if caller is not None else None)
    caller_lang = caller.language if caller is not None else None
    call_args = extract_call_site_args(
        root,
        caller_rel,
        via_line,
        callee.label,
        caller_language=caller_lang,
        source=source,
        file_cache=file_cache,
    )
    if call_args.is_dynamic_or_spread or call_args.arg_count is None:
        return CallCompatibility(
            status="needs_review",
            reason=call_args.reason or "Không xác định tĩnh được số đối số tại điểm gọi",
            caller_arg_count=None,
            callee_min_args=sig.min_required_args,
            callee_max_args=sig.max_args,
            callee_signature=sig_str,
        )

    arg_count = call_args.arg_count
    assert sig.min_required_args is not None
    if arg_count < sig.min_required_args:
        return CallCompatibility(
            status="confirmed_break",
            reason=f"Truyền {arg_count} đối số, ít hơn tối thiểu {sig.min_required_args} theo chữ ký",
            caller_arg_count=arg_count,
            callee_min_args=sig.min_required_args,
            callee_max_args=sig.max_args,
            callee_signature=sig_str,
        )
    if sig.max_args is not None and arg_count > sig.max_args:
        return CallCompatibility(
            status="confirmed_break",
            reason=f"Truyền {arg_count} đối số, vượt tối đa {sig.max_args} theo chữ ký",
            caller_arg_count=arg_count,
            callee_min_args=sig.min_required_args,
            callee_max_args=sig.max_args,
            callee_signature=sig_str,
        )
    if sig.has_optional_or_default:
        return CallCompatibility(
            status="needs_review",
            reason="Chữ ký có tham số mặc định hoặc tuỳ chọn; cần rà soát",
            caller_arg_count=arg_count,
            callee_min_args=sig.min_required_args,
            callee_max_args=sig.max_args,
            callee_signature=sig_str,
        )
    return CallCompatibility(
        status="compatible",
        reason=None,
        caller_arg_count=arg_count,
        callee_min_args=sig.min_required_args,
        callee_max_args=sig.max_args,
        callee_signature=sig_str,
    )


def _expand_target_pks(store: GraphStore, root_pks: list[int]) -> list[int]:
    """Mở rộng thành viên hàm/phương thức khi hạt giống là tệp hoặc lớp."""
    out = list(root_pks)
    seen = set(root_pks)
    queue = list(root_pks)
    while queue:
        cur = queue.pop(0)
        for (child_pk, kind) in store.conn.execute(
            "SELECT n.ma_nut, n.loai_nut FROM canh c JOIN nut n ON n.ma_nut = c.ma_nut_dich"
            " WHERE c.ma_nut_nguon = ? AND c.loai_canh IN ('CONTAINS', 'DEFINES')",
            (cur,),
        ):
            cpk = int(child_pk)
            if cpk not in seen:
                seen.add(cpk)
                out.append(cpk)
                if kind in ("file", "class", "mixin", "extension", "enum"):
                    queue.append(cpk)
    return out


def incompatible_calls_for_pks(
    store: GraphStore,
    target_pks: list[int],
    *,
    root: Path | None = None,
    source: SourcePolicy | None = None,
    expand_containers: bool = True,
) -> list[dict[str, Any]]:
    """Tìm các lời gọi trực tiếp tới `target_pks` không tương thích hoặc cần rà soát chữ ký."""
    if not target_pks:
        return []
    expanded = _expand_target_pks(store, target_pks) if expand_containers else list(dict.fromkeys(target_pks))
    marks = ",".join("?" * len(expanded))
    rows = store.conn.execute(
        "SELECT c.ma_nut_nguon, c.ma_nut_dich, c.dong_bang_chung, c.muc_tin_cay"
        " FROM canh c"
        f" WHERE c.ma_nut_dich IN ({marks}) AND c.loai_canh = 'CALLS'"
        " ORDER BY c.ma_canh",
        expanded,
    ).fetchall()
    if not rows:
        return []

    needed_pks = sorted({int(r["ma_nut_nguon"]) for r in rows} | {int(r["ma_nut_dich"]) for r in rows})
    nodes_map = {store.pk_of(n.id): n for n in store.nodes_by_pk(needed_pks)}
    file_cache: dict[str, tuple[str, Any, bytes] | str] = {}
    items: list[dict[str, Any]] = []
    seen_pairs: set[tuple[str, str, int | None]] = set()

    for r in rows:
        caller_pk = int(r["ma_nut_nguon"])
        callee_pk = int(r["ma_nut_dich"])
        caller = nodes_map.get(caller_pk)
        callee = nodes_map.get(callee_pk)
        if caller is None or callee is None:
            continue
        if source is not None:
            if caller.file and caller.file != EXTERNAL_FILE and not source.allows(caller.file):
                continue
            if callee.file and callee.file != EXTERNAL_FILE and not source.allows(callee.file):
                continue
        line_val = int(r["dong_bang_chung"]) if r["dong_bang_chung"] is not None else None
        key = (caller.id, callee.id, line_val)
        if key in seen_pairs:
            continue
        seen_pairs.add(key)

        compat = assess_call_compatibility(
            store,
            caller=caller,
            callee=callee,
            via_relation="CALLS",
            depth=1,
            via_file=caller.file,
            via_line=line_val,
            edge_confidence=str(r["muc_tin_cay"] or "EXTRACTED"),
            root=root,
            source=source,
            file_cache=file_cache,
        )
        if compat.status == "compatible":
            continue
        items.append({
            "caller_id": caller.id,
            "caller_label": caller.label,
            "caller_file": caller.file,
            "line": line_val,
            "callee_id": callee.id,
            "callee_label": callee.label,
            "callee_file": callee.file,
            "callee_signature": compat.callee_signature,
            "compatibility_status": compat.status,
            "compatibility_reason": compat.reason,
            "caller_arg_count": compat.caller_arg_count,
            "callee_min_args": compat.callee_min_args,
            "callee_max_args": compat.callee_max_args,
        })

    items.sort(
        key=lambda x: (
            0 if x["compatibility_status"] == "confirmed_break" else 1,
            x["caller_file"] or "",
            x["line"] or 0,
            x["caller_id"],
            x["callee_id"],
        )
    )
    return items
