"""Trích xuất Design Tokens tĩnh thuần túy cho G046 (CSS custom properties, Tailwind config, Flutter ThemeData).

- Chỉ phân tích tĩnh (regex / scanner cân bằng ngoặc), TUYỆT ĐỐI không `eval`, `exec`, `node`, hoặc fetch mạng.
- Chặn `@import url(...)` trỏ ra ngoài dự án / HTTP(S) / scheme nguy hiểm.
- Mọi tệp đọc qua `SourcePolicy` + `safe_project_path` + `read_contained_text`.
- Giải quyết alias `var(--token, fallback)` và tham chiếu Dart theo scope có chống vòng vô hạn (`visited` + `max_depth`).
- Làm sạch & kiểm tra tiêm CSS trước khi gắn `safe_preview_value`.
"""
from __future__ import annotations

import os
import posixpath
import re
from collections import defaultdict
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.policy import SourcePolicy, safe_project_path
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text
from nexgraph_engine.core.text.sanitize import escape_display_identifier
from nexgraph_engine.storage.store.graph_store import GraphStore

_MAX_FILE_BYTES = 1_000_000
_MAX_FILES_SCANNED = 2500
_MAX_TOKENS_DEFAULT = 2000
MAX_ALIAS_DEPTH = 16

_SKIP_DIRS = frozenset({
    ".git",
    ".nexgraph",
    ".dart_tool",
    ".next",
    ".nuxt",
    ".svelte-kit",
    ".venv",
    "venv",
    "node_modules",
    "build",
    "dist",
    "coverage",
    "__pycache__",
    ".gradle",
    "Pods",
})

_CSS_EXTS = frozenset({".css", ".scss", ".sass", ".less", ".pcss"})
_SFC_EXTS = frozenset({".vue", ".svelte"})
_USAGE_EXTS = frozenset({".css", ".scss", ".sass", ".less", ".pcss", ".vue", ".svelte", ".tsx", ".jsx", ".ts", ".js", ".html"})
_TAILWIND_CONFIG_NAMES = frozenset({
    "tailwind.config.js",
    "tailwind.config.ts",
    "tailwind.config.mjs",
    "tailwind.config.cjs",
})

_ROOT_SCOPES = frozenset({":root", "html", "*", "global", "@theme", "@theme inline"})


def _is_root_scope(scope: str) -> bool:
    low = scope.strip().lower()
    return low in _ROOT_SCOPES or low == "tailwind:theme" or low.startswith("@theme ")

_EXTERNAL_OR_DANGEROUS_IMPORT_RE = re.compile(
    r"^(?:https?:|ftp:|file:|data:|javascript:|vbscript:|//)",
    re.IGNORECASE,
)

_CSS_IMPORT_RE = re.compile(
    r"""@import\s+(?:url\(\s*(?P<q1>['"]?)(?P<u1>[^'"\)\r\n]+)(?P=q1)\s*\)|(?P<q2>['"])(?P<u2>[^'"\r\n]+)(?P=q2))[^;]*;""",
    re.IGNORECASE,
)

_STYLE_BLOCK_RE = re.compile(r"<style\b[^>]*>(.*?)</style>", re.IGNORECASE | re.DOTALL)

_DANGEROUS_CSS_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("javascript_uri", re.compile(r"javascript\s*:", re.IGNORECASE)),
    ("vbscript_uri", re.compile(r"vbscript\s*:", re.IGNORECASE)),
    ("dangerous_data_uri", re.compile(r"data\s*:\s*(?:text/html|application/(?:javascript|x-javascript)|image/svg\+xml)", re.IGNORECASE)),
    ("script_tag", re.compile(r"<\s*/?\s*(?:script|iframe|object|embed)\b", re.IGNORECASE)),
    ("inline_event_handler", re.compile(r"\bon[a-z]+\s*=", re.IGNORECASE)),
    ("css_expression", re.compile(r"\bexpression\s*\(", re.IGNORECASE)),
    ("moz_binding", re.compile(r"-moz-binding\s*:", re.IGNORECASE)),
    ("ie_behavior", re.compile(r"\bbehavior\s*:", re.IGNORECASE)),
)

_HEX_COLOR_RE = re.compile(r"^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$")
_FUNC_COLOR_RE = re.compile(
    r"^(?:rgb|rgba|hsl|hsla|oklch|oklab|hwb)\(\s*[0-9.+%\s,/degturnrad-]+\)$",
    re.IGNORECASE,
)
_NAMED_CSS_COLORS = frozenset({
    "transparent", "currentcolor", "inherit",
    "black", "white", "red", "green", "blue", "yellow", "orange", "purple", "pink",
    "gray", "grey", "cyan", "magenta", "silver", "maroon", "navy", "olive", "teal",
    "aqua", "fuchsia", "lime", "indigo", "violet", "gold", "coral", "crimson",
})
_DIMENSION_TOKEN_RE = re.compile(r"^(?:0|-?\d+(?:\.\d+)?(?:px|rem|em|%|pt|vh|vw|vmin|vmax|ch|ex|dp|sp)?)$", re.IGNORECASE)
_SAFE_FONT_LIST_RE = re.compile(r"^[A-Za-z0-9\s,'\"_-]{1,200}$")
_SAFE_SHADOW_RE = re.compile(r"^[A-Za-z0-9\s.,()#%/-]{1,200}$")

_DART_COLOR_LITERAL_RE = re.compile(r"^Color\(\s*0x([0-9A-Fa-f]{8})\s*\)$")
_DART_NAMED_COLOR_MAP = {
    "Colors.white": "#FFFFFF",
    "Colors.black": "#000000",
    "Colors.transparent": "transparent",
    "Colors.red": "#F44336",
    "Colors.blue": "#2196F3",
    "Colors.green": "#4CAF50",
    "Colors.grey": "#9E9E9E",
    "Colors.amber": "#FFC107",
    "Colors.orange": "#FF9800",
    "Colors.purple": "#9C27B0",
}

_TAILWIND_SECTION_KIND: dict[str, str] = {
    "colors": "color",
    "backgroundColor": "color",
    "textColor": "color",
    "borderColor": "color",
    "fill": "color",
    "stroke": "color",
    "accentColor": "color",
    "fontSize": "font_size",
    "spacing": "spacing",
    "padding": "spacing",
    "margin": "spacing",
    "gap": "spacing",
    "width": "spacing",
    "height": "spacing",
    "letterSpacing": "spacing",
    "borderRadius": "radius",
    "boxShadow": "shadow",
    "dropShadow": "shadow",
    "fontFamily": "other",
    "fontWeight": "other",
    "lineHeight": "other",
    "screens": "other",
    "zIndex": "other",
}

_DART_THEME_COLOR_PROPS = frozenset({
    "primaryColor",
    "scaffoldBackgroundColor",
    "canvasColor",
    "cardColor",
    "dividerColor",
    "hintColor",
    "focusColor",
    "hoverColor",
    "highlightColor",
    "splashColor",
    "shadowColor",
    "dialogBackgroundColor",
    "disabledColor",
    "indicatorColor",
    "secondaryHeaderColor",
})

_DART_COLORSCHEME_PROPS = frozenset({
    "primary",
    "onPrimary",
    "primaryContainer",
    "onPrimaryContainer",
    "secondary",
    "onSecondary",
    "secondaryContainer",
    "onSecondaryContainer",
    "tertiary",
    "onTertiary",
    "surface",
    "onSurface",
    "surfaceVariant",
    "onSurfaceVariant",
    "surfaceContainerLowest",
    "surfaceContainerLow",
    "surfaceContainer",
    "surfaceContainerHigh",
    "surfaceContainerHighest",
    "background",
    "onBackground",
    "error",
    "onError",
    "outline",
    "outlineVariant",
    "shadow",
    "scrim",
    "seedColor",
})

_REACT_COMP_DEF_RE = re.compile(r"\b(?:function|const|class)\s+([A-Z][A-Za-z0-9_]*)\b")
_DART_CLASS_DEF_RE = re.compile(r"\bclass\s+([A-Z][A-Za-z0-9_]*)\b")


@dataclass
class _RawDecl:
    name: str
    file: str
    line: int
    scope_selector: str
    raw_value: str
    kind_hint: str | None = None
    source_kind: str = "css"  # css | tailwind | flutter
    is_const: bool = False


@dataclass
class _RawUsage:
    name: str
    file: str
    line: int
    component: str | None = None
    fallback: str | None = None


def _line_of_offset(text: str, offset: int) -> int:
    return text.count("\n", 0, max(0, offset)) + 1


def _normalize_ws(value: str) -> str:
    return " ".join(value.split())


def _detect_css_injection(value: str) -> str | None:
    if not value:
        return None
    for reason, pat in _DANGEROUS_CSS_PATTERNS:
        if pat.search(value):
            return f"unsafe_css_value: {reason}"
    if re.search(r"\burl\s*\(\s*['\"]?\s*(?:javascript|vbscript):", value, re.IGNORECASE):
        return "unsafe_css_value: javascript_uri"
    return None


def _classify_token_kind(name: str, value: str | None, hint: str | None = None) -> str:
    if hint in {"color", "font_size", "spacing", "radius", "shadow", "other"}:
        return hint
    low_name = name.lower()
    low_val = (value or "").strip().lower()

    if any(k in low_name for k in ("font-size", "fontsize", "font_size", "text-size")) or low_name.endswith(".fontsize"):
        return "font_size"
    if any(k in low_name for k in ("radius", "rounded", "corner")):
        return "radius"
    if any(k in low_name for k in ("shadow", "elevation")):
        return "shadow"
    if any(k in low_name for k in ("spacing", "space", "gap", "padding", "margin", "inset", "gutter", "letter-spacing", "letterspacing")):
        return "spacing"
    if (
        _HEX_COLOR_RE.match(low_val)
        or _FUNC_COLOR_RE.match(low_val)
        or low_val in _NAMED_CSS_COLORS
        or _DART_COLOR_LITERAL_RE.match((value or "").strip())
        or (value or "").strip() in _DART_NAMED_COLOR_MAP
    ):
        return "color"
    if (
        any(k in low_name for k in ("color", "bg", "background", "surface", "primary", "secondary", "accent", "brand", "foreground", "border", "divider", "ink", "fill", "stroke", "tint"))
        and not any(ex in low_name for ex in ("font", "family", "weight", "width", "size", "radius", "spacing"))
    ):
        return "color"
    if _DIMENSION_TOKEN_RE.match(low_val) and any(k in low_name for k in ("size", "width", "height", "px", "rem")):
        return "font_size" if "text" in low_name or "font" in low_name else "spacing"
    return "other"


def _sanitize_preview_value(value: str | None, kind: str) -> str | None:
    if not value:
        return None
    cleaned = _normalize_ws(value)
    if not cleaned or len(cleaned) > 200 or _detect_css_injection(cleaned):
        return None
    if any(ch in cleaned for ch in ("<", ">", "{", "}", ";")) or "url(" in cleaned.lower():
        return None

    if kind == "color":
        if _HEX_COLOR_RE.match(cleaned) or _FUNC_COLOR_RE.match(cleaned) or cleaned.lower() in _NAMED_CSS_COLORS:
            return cleaned
        return None
    if kind in ("font_size", "spacing", "radius"):
        parts = cleaned.split()
        return cleaned if (1 <= len(parts) <= 4 and all(_DIMENSION_TOKEN_RE.match(p) for p in parts)) else None
    if kind == "shadow":
        return cleaned if (_SAFE_SHADOW_RE.match(cleaned) and not re.search(r"\burl\s*\(", cleaned, re.IGNORECASE)) else None
    return cleaned if (_DIMENSION_TOKEN_RE.match(cleaned) or _SAFE_FONT_LIST_RE.match(cleaned)) else None


def _strip_comments_preserve_lines(text: str, *, line_comments: bool = False) -> str:
    """Loại bỏ comment CSS (`/*...*/`) và JS/Dart (`//...`, `/*...*/`) giữ nguyên số dòng."""
    out: list[str] = []
    i = 0
    n = len(text)
    in_quote: str | None = None
    while i < n:
        ch = text[i]
        if in_quote is not None:
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                out.append(text[i + 1])
                i += 2
                continue
            if ch == in_quote:
                in_quote = None
            i += 1
            continue
        if ch in ("'", '"', "`"):
            in_quote = ch
            out.append(ch)
            i += 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            out.append("  ")
            i += 2
            while i < n:
                if text[i] == "*" and i + 1 < n and text[i + 1] == "/":
                    out.append("  ")
                    i += 2
                    break
                out.append("\n" if text[i] == "\n" else " ")
                i += 1
            continue
        if line_comments and ch == "/" and i + 1 < n and text[i + 1] == "/":
            while i < n and text[i] != "\n":
                out.append(" ")
                i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _find_matching_paren(expr: str, open_paren_end: int) -> int | None:
    depth = 1
    in_quote: str | None = None
    j = open_paren_end
    n = len(expr)
    while j < n and depth > 0:
        c = expr[j]
        if in_quote is not None:
            if c == "\\" and j + 1 < n:
                j += 2
                continue
            if c == in_quote:
                in_quote = None
        elif c in ("'", '"'):
            in_quote = c
        elif c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
        j += 1
    return j if depth == 0 else None


def _split_var_inner(inner: str) -> tuple[str, str | None]:
    depth = 0
    in_quote: str | None = None
    for k, ch in enumerate(inner):
        if in_quote is not None:
            if ch == "\\" and k + 1 < len(inner):
                continue
            if ch == in_quote:
                in_quote = None
        elif ch in ("'", '"'):
            in_quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth = max(0, depth - 1)
        elif ch == "," and depth == 0:
            return inner[:k].strip(), (inner[k + 1 :].strip() or None)
    return inner.strip(), None


def _extract_var_calls(expr: str) -> list[tuple[int, int, str, str | None]]:
    """Tìm mọi `var(--name[, fallback])` với ngoặc cân bằng. Trả `[(start, end, name, fallback)]`."""
    results: list[tuple[int, int, str, str | None]] = []
    i = 0
    while i < len(expr):
        idx = expr.find("var(", i)
        if idx < 0:
            break
        if idx > 0 and (expr[idx - 1].isalnum() or expr[idx - 1] in ("_", "-")):
            i = idx + 4
            continue
        end_j = _find_matching_paren(expr, idx + 4)
        if end_j is None:
            break
        var_name, fallback = _split_var_inner(expr[idx + 4 : end_j - 1])
        if re.fullmatch(r"--[A-Za-z0-9_-]+", var_name):
            results.append((idx, end_j, var_name, fallback))
        i = end_j
    return results


def _normalize_css_scope(scope_stack: list[str]) -> str:
    parts = [s for s in (_normalize_ws(item) for item in scope_stack) if s and not s.startswith("@layer ")]
    return " ".join(parts) if parts else "global"


def _check_css_imports(
    text: str,
    rel: str,
    root: Path,
    policy: SourcePolicy,
    keep_file: Callable[[str], bool] | None,
    warnings: list[dict[str, Any]],
) -> int:
    blocked_count = 0
    base_dir = posixpath.dirname(rel)
    for m in _CSS_IMPORT_RE.finditer(text):
        target = (m.group("u1") or m.group("u2") or "").strip()
        if not target:
            continue
        lineno = _line_of_offset(text, m.start())
        reason: str | None = None
        if _EXTERNAL_OR_DANGEROUS_IMPORT_RE.match(target):
            reason = "external_url_blocked"
        elif "\\" in target or target.startswith("/"):
            reason = "unsafe_import_path"
        else:
            joined = posixpath.normpath(posixpath.join(base_dir, target)) if base_dir else posixpath.normpath(target)
            if joined.startswith("..") or joined == ".":
                reason = "outside_project_blocked"
            else:
                try:
                    safe_project_path(root, joined)
                    if not policy.allows(joined) or (keep_file is not None and not keep_file(joined)):
                        reason = "source_policy_blocked"
                except ApiError:
                    reason = "source_policy_blocked"
        if reason is not None:
            blocked_count += 1
            warnings.append({
                "kind": "blocked_import",
                "file": rel,
                "line": lineno,
                "target": escape_display_identifier(target[:200]),
                "reason": reason,
            })
    return blocked_count


def _record_css_statement(
    stmt: str,
    lineno: int,
    rel: str,
    scope_stack: list[str],
    decls: list[_RawDecl],
    usages: list[_RawUsage],
) -> None:
    if not stmt or stmt.startswith("@"):
        return
    colon_idx = stmt.find(":")
    if colon_idx <= 0:
        return
    prop = stmt[:colon_idx].strip()
    val = stmt[colon_idx + 1 :].strip()
    scope_sel = _normalize_css_scope(scope_stack)
    if re.fullmatch(r"--[A-Za-z0-9_-]+", prop):
        decls.append(_RawDecl(
            name=prop,
            file=rel,
            line=lineno,
            scope_selector=scope_sel,
            raw_value=_normalize_ws(val)[:512],
            source_kind="css",
        ))
        return
    for _, _, vname, fb in _extract_var_calls(val):
        usages.append(_RawUsage(
            name=vname,
            file=rel,
            line=lineno,
            component=scope_sel if scope_sel != "global" else None,
            fallback=fb,
        ))


def _parse_css_text(
    raw_text: str,
    rel: str,
    root: Path,
    policy: SourcePolicy,
    keep_file: Callable[[str], bool] | None,
    decls: list[_RawDecl],
    usages: list[_RawUsage],
    warnings: list[dict[str, Any]],
    *,
    line_offset: int = 0,
) -> int:
    stripped = _strip_comments_preserve_lines(raw_text, line_comments=rel.endswith((".scss", ".sass", ".less")))
    blocked_imports = _check_css_imports(stripped, rel, root, policy, keep_file, warnings)

    scope_stack: list[str] = []
    buf: list[str] = []
    buf_start = 0
    in_quote: str | None = None
    paren_depth = 0
    i = 0
    n = len(stripped)

    while i < n:
        ch = stripped[i]
        if in_quote is not None:
            buf.append(ch)
            if ch == "\\" and i + 1 < n:
                buf.append(stripped[i + 1])
                i += 2
                continue
            if ch == in_quote:
                in_quote = None
            i += 1
            continue
        if ch in ("'", '"'):
            if not buf:
                buf_start = i
            in_quote = ch
            buf.append(ch)
            i += 1
            continue
        if ch in ("(", ")"):
            if not buf and ch == "(":
                buf_start = i
            paren_depth = paren_depth + 1 if ch == "(" else max(0, paren_depth - 1)
            buf.append(ch)
            i += 1
            continue
        if paren_depth == 0 and ch in ("{", ";", "}"):
            if ch == "{":
                scope_stack.append("".join(buf).strip())
                buf.clear()
                buf_start = i + 1
            else:
                stmt = "".join(buf).strip()
                lineno = line_offset + _line_of_offset(stripped, buf_start)
                buf.clear()
                buf_start = i + 1
                _record_css_statement(stmt, lineno, rel, scope_stack, decls, usages)
                if ch == "}" and scope_stack:
                    scope_stack.pop()
            i += 1
            continue
        if not buf and ch.isspace():
            buf_start = i + 1
        else:
            if not buf:
                buf_start = i
            buf.append(ch)
        i += 1

    return blocked_imports


def _infer_component_at_line(text: str, rel: str, offset: int) -> str | None:
    ext = posixpath.splitext(rel)[1].lower()
    if ext in _SFC_EXTS:
        return posixpath.splitext(posixpath.basename(rel))[0]
    if ext in (".tsx", ".jsx", ".ts", ".js"):
        matches = list(_REACT_COMP_DEF_RE.finditer(text[:offset]))
        return matches[-1].group(1) if matches else posixpath.splitext(posixpath.basename(rel))[0]
    if ext == ".dart":
        matches = list(_DART_CLASS_DEF_RE.finditer(text[:offset]))
        return matches[-1].group(1) if matches else None
    return None


def _scan_var_usages_in_code(text: str, rel: str, usages: list[_RawUsage]) -> None:
    for start, _, vname, fb in _extract_var_calls(text):
        usages.append(_RawUsage(
            name=vname,
            file=rel,
            line=_line_of_offset(text, start),
            component=_infer_component_at_line(text, rel, start),
            fallback=fb,
        ))


# ── Tailwind static parser (0 eval/node/exec) ──────────────────────────────────────────────────

def _balanced_delimited_body(text: str, open_idx: int, open_ch: str, close_ch: str) -> tuple[str, int] | None:
    depth = 0
    in_quote: str | None = None
    i = open_idx
    n = len(text)
    while i < n:
        ch = text[i]
        if in_quote is not None:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == in_quote:
                in_quote = None
        elif ch in ("'", '"', "`"):
            in_quote = ch
        elif ch == open_ch:
            depth += 1
        elif ch == close_ch:
            depth -= 1
            if depth == 0:
                return text[open_idx + 1 : i], i
        i += 1
    return None


def _split_js_top_level(body: str) -> list[tuple[str, int]]:
    items: list[tuple[str, int]] = []
    depth_brace = 0
    depth_brack = 0
    depth_paren = 0
    in_quote: str | None = None
    start = 0
    i = 0
    n = len(body)
    while i < n:
        ch = body[i]
        if in_quote is not None:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == in_quote:
                in_quote = None
        elif ch in ("'", '"', "`"):
            in_quote = ch
        elif ch == "{":
            depth_brace += 1
        elif ch == "}":
            depth_brace = max(0, depth_brace - 1)
        elif ch == "[":
            depth_brack += 1
        elif ch == "]":
            depth_brack = max(0, depth_brack - 1)
        elif ch == "(":
            depth_paren += 1
        elif ch == ")":
            depth_paren = max(0, depth_paren - 1)
        elif ch == "," and depth_brace == 0 and depth_brack == 0 and depth_paren == 0:
            chunk = body[start:i].strip()
            if chunk:
                items.append((chunk, start))
            start = i + 1
        i += 1
    tail = body[start:].strip()
    if tail:
        items.append((tail, start))
    return items


def _unquote_js_scalar(raw: str) -> str | None:
    s = raw.strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in ("'", '"', "`"):
        return s[1:-1]
    if re.fullmatch(r"-?\d+(?:\.\d+)?", s):
        return s
    return None


def _flatten_tailwind_entries(
    body: str,
    prefix: str,
    kind_hint: str,
    scope: str,
    rel: str,
    base_offset: int,
    full_text: str,
    decls: list[_RawDecl],
) -> None:
    for entry, rel_off in _split_js_top_level(body):
        if entry.startswith("..."):
            continue
        colon = -1
        in_q: str | None = None
        for idx, ch in enumerate(entry):
            if in_q is not None:
                if ch == in_q:
                    in_q = None
            elif ch in ("'", '"'):
                in_q = ch
            elif ch == ":":
                colon = idx
                break
        if colon <= 0:
            continue
        key = _unquote_js_scalar(entry[:colon].strip()) or entry[:colon].strip()
        if not re.fullmatch(r"[A-Za-z0-9_.-]+", key):
            continue
        val_raw = entry[colon + 1 :].strip()
        tok_name = f"{prefix}.{key}"
        lineno = _line_of_offset(full_text, base_offset + rel_off)

        if val_raw.startswith("{") and val_raw.endswith("}"):
            _flatten_tailwind_entries(
                val_raw[1:-1], tok_name, kind_hint, scope, rel,
                base_offset + rel_off + colon + 2, full_text, decls,
            )
            continue
        if val_raw.startswith("[") and val_raw.endswith("]"):
            parts = _split_js_top_level(val_raw[1:-1])
            scalars = [_unquote_js_scalar(p) or p for p, _ in parts]
            first_scalar = _unquote_js_scalar(parts[0][0]) if (kind_hint == "font_size" and parts) else None
            resolved_list = first_scalar or ", ".join(s for s in scalars if not s.startswith("{"))
            if resolved_list:
                decls.append(_RawDecl(
                    name=tok_name, file=rel, line=lineno, scope_selector=scope,
                    raw_value=_normalize_ws(resolved_list)[:512], kind_hint=kind_hint, source_kind="tailwind",
                ))
            continue
        scalar = _unquote_js_scalar(val_raw)
        if scalar is not None:
            decls.append(_RawDecl(
                name=tok_name, file=rel, line=lineno, scope_selector=scope,
                raw_value=scalar, kind_hint=kind_hint, source_kind="tailwind",
            ))


def _parse_tailwind_config(raw_text: str, rel: str, decls: list[_RawDecl]) -> None:
    cleaned = _strip_comments_preserve_lines(raw_text, line_comments=True)
    m_theme = re.search(r"\btheme\s*:\s*\{", cleaned)
    if not m_theme:
        return
    res = _balanced_delimited_body(cleaned, m_theme.end() - 1, "{", "}")
    if res is None:
        return
    theme_body, _ = res

    def scan_theme_sections(obj_body: str, obj_base: int, scope: str) -> None:
        for entry, rel_off in _split_js_top_level(obj_body):
            colon = entry.find(":")
            if colon <= 0:
                continue
            sec_key = _unquote_js_scalar(entry[:colon].strip()) or entry[:colon].strip()
            val_raw = entry[colon + 1 :].strip()
            if sec_key == "extend" and val_raw.startswith("{") and val_raw.endswith("}"):
                scan_theme_sections(val_raw[1:-1], obj_base + rel_off + colon + 2, "tailwind:theme.extend")
                continue
            kind_hint = _TAILWIND_SECTION_KIND.get(sec_key)
            if kind_hint and val_raw.startswith("{") and val_raw.endswith("}"):
                _flatten_tailwind_entries(
                    val_raw[1:-1], sec_key, kind_hint, scope, rel,
                    obj_base + rel_off + colon + 2, cleaned, decls,
                )

    scan_theme_sections(theme_body, m_theme.end(), "tailwind:theme")


def _scan_tailwind_usages(text: str, rel: str, tailwind_token_names: list[str], usages: list[_RawUsage]) -> None:
    if not tailwind_token_names:
        return
    suffix_to_tokens: dict[str, list[str]] = defaultdict(list)
    prefix_map = {
        "colors": ("bg", "text", "border", "ring", "fill", "stroke", "from", "to"),
        "color": ("bg", "text", "border", "ring", "fill", "stroke", "from", "to"),
        "fontFamily": ("font",),
        "font": ("font",),
        "fontSize": ("text",),
        "text": ("text",),
        "letterSpacing": ("tracking",),
        "tracking": ("tracking",),
        "borderRadius": ("rounded",),
        "radius": ("rounded",),
        "boxShadow": ("shadow",),
        "shadow": ("shadow",),
    }
    for tname in tailwind_token_names:
        if tname.startswith("--"):
            # Tailwind v4 `@theme` CSS variable: `--color-brand` -> `bg-brand`, `text-brand`, ...
            body = tname[2:]
            sec, sep, slug = body.partition("-")
            if not sep or len(slug) < 2:
                continue
            for pref in prefix_map.get(sec, ()):
                suffix_to_tokens[f"{pref}-{slug}"].append(tname)
            continue
        parts = tname.split(".")
        if len(parts) < 2:
            continue
        sec, slug = parts[0], "-".join(parts[1:])
        if len(slug) < 2:
            continue
        for pref in prefix_map.get(sec, ()):
            suffix_to_tokens[f"{pref}-{slug}"].append(tname)
    if not suffix_to_tokens:
        return
    pat = re.compile(r"(?<![A-Za-z0-9_-])(" + "|".join(re.escape(k) for k in sorted(suffix_to_tokens, key=len, reverse=True)) + r")(?![A-Za-z0-9_-])")
    for m in pat.finditer(text):
        lineno = _line_of_offset(text, m.start())
        comp = _infer_component_at_line(text, rel, m.start())
        for tname in suffix_to_tokens[m.group(1)]:
            usages.append(_RawUsage(name=tname, file=rel, line=lineno, component=comp))


# ── Flutter / Dart ThemeData static parser ─────────────────────────────────────────────────────

def _normalize_dart_color(raw: str) -> str | None:
    s = raw.strip()
    m = _DART_COLOR_LITERAL_RE.match(s)
    if m:
        argb = m.group(1).upper()
        aa, rrggbb = argb[:2], argb[2:]
        return f"#{rrggbb}" if aa == "FF" else f"#{rrggbb}{aa}"
    return _DART_NAMED_COLOR_MAP.get(s)


def _infer_dart_theme_scope(cleaned: str, call_offset: int, body: str) -> str:
    prefix = cleaned[max(0, call_offset - 160) : call_offset]
    m_getter = re.search(r"\b(?:ThemeData|ColorScheme)\s+(?:get\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:=>|\{[^}]*return\s*)$", prefix)
    if m_getter:
        return f"flutter:{m_getter.group(1)}"
    m_var = re.search(r"\b([A-Za-z_][A-Za-z0-9_]*)\s*=\s*$", prefix)
    if m_var:
        return f"flutter:{m_var.group(1)}"
    if "Brightness.dark" in body or "ColorScheme.dark" in body:
        return "flutter:dark"
    if "Brightness.light" in body or "ColorScheme.light" in body:
        return "flutter:light"
    return "flutter:ThemeData"


def _parse_dart_color_scheme(
    body: str, base_offset: int, scope: str, rel: str, cleaned: str, decls: list[_RawDecl],
) -> None:
    for arg, rel_off in _split_js_top_level(body):
        colon = arg.find(":")
        if colon <= 0:
            continue
        prop, val = arg[:colon].strip(), arg[colon + 1 :].strip()
        if prop not in _DART_COLORSCHEME_PROPS:
            continue
        decls.append(_RawDecl(
            name=f"ColorScheme.{prop}",
            file=rel,
            line=_line_of_offset(cleaned, base_offset + rel_off),
            scope_selector=scope,
            raw_value=_normalize_dart_color(val) or val,
            kind_hint="color",
            source_kind="flutter",
        ))


def _parse_dart_text_theme(
    body: str, base_offset: int, scope: str, rel: str, cleaned: str, decls: list[_RawDecl],
) -> None:
    for arg, rel_off in _split_js_top_level(body):
        colon = arg.find(":")
        if colon <= 0:
            continue
        style_name, expr = arg[:colon].strip(), arg[colon + 1 :].strip()
        paren_idx = expr.find("(")
        if paren_idx < 0 or not expr.endswith(")"):
            continue
        lineno = _line_of_offset(cleaned, base_offset + rel_off)
        m_gf = re.match(r"GoogleFonts\.([A-Za-z0-9_]+)\s*\(", expr)
        if m_gf:
            decls.append(_RawDecl(
                name=f"TextTheme.{style_name}.fontFamily", file=rel, line=lineno,
                scope_selector=scope, raw_value=m_gf.group(1), kind_hint="other", source_kind="flutter",
            ))
        attr_base = base_offset + rel_off + colon + 1 + paren_idx + 1
        for sub_arg, sub_off in _split_js_top_level(expr[paren_idx + 1 : -1]):
            sub_col = sub_arg.find(":")
            if sub_col <= 0:
                continue
            attr, sval = sub_arg[:sub_col].strip(), sub_arg[sub_col + 1 :].strip()
            sub_line = _line_of_offset(cleaned, attr_base + sub_off)
            if attr == "fontSize":
                decls.append(_RawDecl(
                    name=f"TextTheme.{style_name}.fontSize", file=rel, line=sub_line,
                    scope_selector=scope, raw_value=sval, kind_hint="font_size", source_kind="flutter",
                ))
            elif attr == "color":
                decls.append(_RawDecl(
                    name=f"TextTheme.{style_name}.color", file=rel, line=sub_line,
                    scope_selector=scope, raw_value=_normalize_dart_color(sval) or sval, kind_hint="color", source_kind="flutter",
                ))
            elif attr == "fontFamily":
                decls.append(_RawDecl(
                    name=f"TextTheme.{style_name}.fontFamily", file=rel, line=sub_line,
                    scope_selector=scope, raw_value=sval.strip("'\""), kind_hint="other", source_kind="flutter",
                ))


def _extract_dart_consts(cleaned: str, rel: str, decls: list[_RawDecl]) -> None:
    class_spans: list[tuple[int, int, str]] = []
    for mc in _DART_CLASS_DEF_RE.finditer(cleaned):
        brace_idx = cleaned.find("{", mc.end())
        if brace_idx >= 0:
            res_cls = _balanced_delimited_body(cleaned, brace_idx, "{", "}")
            if res_cls is not None:
                class_spans.append((brace_idx, res_cls[1], mc.group(1)))

    def enclosing_dart_class(offset: int) -> str | None:
        return next((cname for s_off, e_off, cname in class_spans if s_off <= offset <= e_off), None)

    for m_col in re.finditer(r"\b(?:static\s+)?const\s+Color\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^;\r\n]+);", cleaned):
        var_name, expr = m_col.group(1), m_col.group(2).strip()
        cls = enclosing_dart_class(m_col.start())
        decls.append(_RawDecl(
            name=f"{cls}.{var_name}" if cls else var_name,
            file=rel,
            line=_line_of_offset(cleaned, m_col.start()),
            scope_selector=f"flutter:{cls}" if cls else "flutter:const",
            raw_value=_normalize_dart_color(expr) or expr,
            kind_hint="color",
            source_kind="flutter",
            is_const=True,
        ))
    for m_dbl in re.finditer(r"\b(?:static\s+)?const\s+double\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(-?\d+(?:\.\d+)?)\s*;", cleaned):
        var_name, val = m_dbl.group(1), m_dbl.group(2)
        cls = enclosing_dart_class(m_dbl.start())
        if cls and any(k in cls.lower() for k in ("spacing", "radius", "theme", "dimens", "size", "token")):
            decls.append(_RawDecl(
                name=f"{cls}.{var_name}",
                file=rel,
                line=_line_of_offset(cleaned, m_dbl.start()),
                scope_selector=f"flutter:{cls}",
                raw_value=val,
                kind_hint="radius" if "radius" in cls.lower() else "spacing",
                source_kind="flutter",
                is_const=True,
            ))


def _extract_dart_themedata_blocks(cleaned: str, rel: str, decls: list[_RawDecl]) -> list[tuple[int, int]]:
    covered_spans: list[tuple[int, int]] = []
    for m_td in re.finditer(r"\bThemeData\s*\(", cleaned):
        open_idx = m_td.end() - 1
        res_td = _balanced_delimited_body(cleaned, open_idx, "(", ")")
        if res_td is None:
            continue
        td_body, td_end = res_td
        covered_spans.append((m_td.start(), td_end))
        scope = _infer_dart_theme_scope(cleaned, m_td.start(), td_body)
        td_base = open_idx + 1
        for arg, rel_off in _split_js_top_level(td_body):
            colon = arg.find(":")
            if colon <= 0:
                continue
            prop, val = arg[:colon].strip(), arg[colon + 1 :].strip()
            lineno = _line_of_offset(cleaned, td_base + rel_off)
            if prop in _DART_THEME_COLOR_PROPS:
                decls.append(_RawDecl(
                    name=f"ThemeData.{prop}", file=rel, line=lineno, scope_selector=scope,
                    raw_value=_normalize_dart_color(val) or val, kind_hint="color", source_kind="flutter",
                ))
            elif prop in ("colorScheme", "textTheme") and "(" in val and val.endswith(")"):
                p_idx = val.find("(")
                fn = _parse_dart_color_scheme if prop == "colorScheme" else _parse_dart_text_theme
                fn(val[p_idx + 1 : -1], td_base + rel_off + colon + 1 + p_idx + 1, scope, rel, cleaned, decls)
    return covered_spans


def _parse_dart_theme_file(raw_text: str, rel: str, decls: list[_RawDecl], usages: list[_RawUsage]) -> None:
    cleaned = _strip_comments_preserve_lines(raw_text, line_comments=True)
    _extract_dart_consts(cleaned, rel, decls)
    covered_spans = _extract_dart_themedata_blocks(cleaned, rel, decls)

    def in_covered(off: int) -> bool:
        return any(s <= off <= e for s, e in covered_spans)

    for m_cs in re.finditer(r"\bColorScheme(?:\.(?:dark|light|fromSeed))?\s*\(", cleaned):
        if in_covered(m_cs.start()):
            continue
        res_cs = _balanced_delimited_body(cleaned, m_cs.end() - 1, "(", ")")
        if res_cs is not None:
            scope = _infer_dart_theme_scope(cleaned, m_cs.start(), m_cs.group(0) + res_cs[0])
            _parse_dart_color_scheme(res_cs[0], m_cs.end(), scope, rel, cleaned, decls)

    for m_tt in re.finditer(r"\bTextTheme\s*\(", cleaned):
        if in_covered(m_tt.start()):
            continue
        res_tt = _balanced_delimited_body(cleaned, m_tt.end() - 1, "(", ")")
        if res_tt is not None:
            scope = _infer_dart_theme_scope(cleaned, m_tt.start(), res_tt[0])
            _parse_dart_text_theme(res_tt[0], m_tt.end(), scope, rel, cleaned, decls)

    for m_u in re.finditer(r"Theme\.of\(\s*context\s*\)\.colorScheme\.([A-Za-z_][A-Za-z0-9_]*)", cleaned):
        usages.append(_RawUsage(
            name=f"ColorScheme.{m_u.group(1)}", file=rel,
            line=_line_of_offset(cleaned, m_u.start()), component=_infer_component_at_line(cleaned, rel, m_u.start()),
        ))
    for m_u in re.finditer(r"Theme\.of\(\s*context\s*\)\.([A-Za-z_][A-Za-z0-9_]*)", cleaned):
        if m_u.group(1) in _DART_THEME_COLOR_PROPS:
            usages.append(_RawUsage(
                name=f"ThemeData.{m_u.group(1)}", file=rel,
                line=_line_of_offset(cleaned, m_u.start()), component=_infer_component_at_line(cleaned, rel, m_u.start()),
            ))


def _scan_dart_const_usages(raw_text: str, rel: str, flutter_const_names: list[str], usages: list[_RawUsage]) -> None:
    dotted = [n for n in flutter_const_names if "." in n and not n.startswith(("ThemeData.", "ColorScheme.", "TextTheme."))]
    if not dotted:
        return
    pat = re.compile(r"\b(" + "|".join(re.escape(n) for n in sorted(dotted, key=len, reverse=True)) + r")\b")
    lines = raw_text.splitlines()
    for m in pat.finditer(raw_text):
        lineno = _line_of_offset(raw_text, m.start())
        line_str = lines[lineno - 1] if lineno <= len(lines) else ""
        if "static const" in line_str:
            continue
        usages.append(_RawUsage(
            name=m.group(1), file=rel, line=lineno, component=_infer_component_at_line(raw_text, rel, m.start()),
        ))


# ── Alias Resolution with Cycle Detection & Scope Cascade ─────────────────────────────────────

@dataclass
class _AliasIndex:
    by_name: dict[str, list[_RawDecl]]
    by_name_scope: dict[tuple[str, str], _RawDecl]
    short_flutter: dict[tuple[str, str], list[_RawDecl]]
    unique_cycles: set[tuple[str, ...]]


def _build_alias_index(decls: list[_RawDecl]) -> _AliasIndex:
    by_name: dict[str, list[_RawDecl]] = defaultdict(list)
    by_name_scope: dict[tuple[str, str], _RawDecl] = {}
    short_flutter: dict[tuple[str, str], list[_RawDecl]] = defaultdict(list)
    for d in decls:
        by_name[d.name].append(d)
        by_name_scope[(d.name, d.scope_selector)] = d
        if d.source_kind == "flutter" and d.is_const:
            short_flutter[(d.file, d.name.rsplit(".", 1)[-1])].append(d)
    return _AliasIndex(by_name=by_name, by_name_scope=by_name_scope, short_flutter=short_flutter, unique_cycles=set())


def _find_target_decl(
    idx: _AliasIndex, target_name: str, cur_scope: str, cur_file: str, source_kind: str,
) -> tuple[_RawDecl | None, str]:
    exact = idx.by_name_scope.get((target_name, cur_scope))
    if exact is not None:
        return exact, "exact"
    for root_sc in (":root", "@theme", "@theme inline", "html", "*", "global"):
        root_d = idx.by_name_scope.get((target_name, root_sc))
        if root_d is not None:
            return root_d, "root"
    cands = idx.by_name.get(target_name, [])
    if len(cands) == 1:
        return cands[0], "root"
    root_cands = [c for c in cands if _is_root_scope(c.scope_selector)]
    if len(root_cands) == 1:
        return root_cands[0], "root"
    if len(cands) > 1:
        return None, "ambiguous"
    if source_kind == "flutter":
        local_cands = idx.short_flutter.get((cur_file, target_name), [])
        if len(local_cands) == 1:
            return local_cands[0], "exact"
    return None, "missing"


def _resolve_expr(
    idx: _AliasIndex,
    expr: str,
    cur_scope: str,
    cur_file: str,
    source_kind: str,
    visited: tuple[str, ...],
    depth: int,
) -> tuple[str | None, bool, str | None, str]:
    if depth >= MAX_ALIAS_DEPTH:
        return None, True, f"cyclic_alias: max_depth_exceeded ({' -> '.join([*visited, '...'])})", "AMBIGUOUS"

    if source_kind == "flutter" and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.]*", expr.strip()):
        target_d, status = _find_target_decl(idx, expr.strip(), cur_scope, cur_file, "flutter")
        if target_d is None:
            return None, False, None, "AMBIGUOUS" if status == "ambiguous" else "INFERRED"
        if target_d.name in visited:
            chain_items = [*visited[visited.index(target_d.name) :], target_d.name]
            idx.unique_cycles.add(tuple(sorted(set(chain_items))))
            return None, True, f"cyclic_alias: {' -> '.join(chain_items)}", "AMBIGUOUS"
        return _resolve_expr(
            idx, target_d.raw_value, target_d.scope_selector, target_d.file,
            target_d.source_kind, (*visited, target_d.name), depth + 1,
        )

    var_calls = _extract_var_calls(expr)
    if not var_calls:
        return expr, False, None, "EXTRACTED"

    out_parts: list[str] = []
    cursor = 0
    conf_state = "EXTRACTED"
    for start, end, target_name, fallback in var_calls:
        out_parts.append(expr[cursor:start])
        cursor = end
        val, cyc, cyc_reason, step_conf = _resolve_single_var_ref(
            idx, target_name, fallback, cur_scope, cur_file, source_kind, visited, depth
        )
        if cyc:
            return None, True, cyc_reason, "AMBIGUOUS"
        if val is None:
            return None, False, None, step_conf
        out_parts.append(val)
        if step_conf == "AMBIGUOUS":
            conf_state = "AMBIGUOUS"
        elif step_conf == "INFERRED" and conf_state == "EXTRACTED":
            conf_state = "INFERRED"

    out_parts.append(expr[cursor:])
    return _normalize_ws("".join(out_parts)), False, None, conf_state


def _resolve_single_var_ref(
    idx: _AliasIndex,
    target_name: str,
    fallback: str | None,
    cur_scope: str,
    cur_file: str,
    source_kind: str,
    visited: tuple[str, ...],
    depth: int,
) -> tuple[str | None, bool, str | None, str]:
    if target_name in visited:
        chain_items = [*visited[visited.index(target_name) :], target_name]
        idx.unique_cycles.add(tuple(sorted(set(chain_items))))
        return None, True, f"cyclic_alias: {' -> '.join(chain_items)}", "AMBIGUOUS"

    target_d, status = _find_target_decl(idx, target_name, cur_scope, cur_file, source_kind)
    if target_d is not None:
        res_val, cyc, cyc_reason, conf = _resolve_expr(
            idx, target_d.raw_value, target_d.scope_selector, target_d.file,
            target_d.source_kind, (*visited, target_name), depth + 1,
        )
        if cyc:
            return None, True, cyc_reason, "AMBIGUOUS"
        if res_val is not None:
            return res_val, False, None, conf
    else:
        conf = "AMBIGUOUS" if status == "ambiguous" else "INFERRED"

    if fallback is not None:
        fb_val, fb_cyc, fb_reason, _ = _resolve_expr(idx, fallback, cur_scope, cur_file, source_kind, visited, depth + 1)
        if fb_cyc:
            return None, True, fb_reason, "AMBIGUOUS"
        if fb_val is not None:
            return fb_val, False, None, "INFERRED"
    return None, False, None, conf


def _is_alias_decl(d: _RawDecl) -> bool:
    if _extract_var_calls(d.raw_value):
        return True
    return bool(
        d.source_kind == "flutter"
        and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.]*", d.raw_value.strip())
        and _normalize_dart_color(d.raw_value) is None
        and not _DIMENSION_TOKEN_RE.match(d.raw_value.strip())
        and not d.name.endswith(".fontFamily")
    )


def _resolve_all_declarations(
    decls: list[_RawDecl],
    warnings: list[dict[str, Any]],
) -> tuple[dict[str, list[dict[str, Any]]], int]:
    """Giải tham chiếu alias theo scope có `visited` + `max_depth` chống vòng vô hạn."""
    idx = _build_alias_index(decls)
    resolved_by_name: dict[str, list[dict[str, Any]]] = defaultdict(list)

    for d in decls:
        inj_reason = _detect_css_injection(d.raw_value)
        is_alias = _is_alias_decl(d)
        resolved_val: str | None = d.raw_value
        cyc_detected = False
        cyc_reason: str | None = None
        conf = "EXTRACTED"

        if inj_reason is not None:
            resolved_val, conf = None, "AMBIGUOUS"
            warnings.append({
                "kind": "unsafe_css_value", "token": escape_display_identifier(d.name),
                "file": d.file, "line": d.line, "reason": inj_reason,
            })
        elif is_alias:
            resolved_val, cyc_detected, cyc_reason, conf = _resolve_expr(
                idx, d.raw_value, d.scope_selector, d.file, d.source_kind, (d.name,), 0
            )
            if resolved_val is not None:
                res_inj = _detect_css_injection(resolved_val)
                if res_inj is not None:
                    inj_reason, resolved_val, conf = res_inj, None, "AMBIGUOUS"
                    warnings.append({
                        "kind": "unsafe_css_value", "token": escape_display_identifier(d.name),
                        "file": d.file, "line": d.line, "reason": res_inj,
                    })
            if cyc_detected and cyc_reason:
                warnings.append({
                    "kind": "cyclic_alias", "token": escape_display_identifier(d.name),
                    "file": d.file, "line": d.line, "reason": cyc_reason,
                })

        decl_entry: dict[str, Any] = {
            "file": d.file,
            "line": d.line,
            "scope_selector": escape_display_identifier(d.scope_selector),
            "raw_value": escape_display_identifier(d.raw_value),
            "resolved_value": escape_display_identifier(resolved_val) if resolved_val is not None else None,
            "is_alias": is_alias,
            "cycle_detected": cyc_detected,
            "cycle_reason": cyc_reason,
            "confidence": conf,
        }
        if inj_reason is not None:
            decl_entry["injection_warning"] = True
            decl_entry["warning_reason"] = inj_reason
        resolved_by_name[d.name].append(decl_entry)

    return resolved_by_name, len(idx.unique_cycles)


# ── Safe File Discovery & Reading ──────────────────────────────────────────────────────────────

def _discover_candidate_files(
    store: GraphStore | None,
    root: Path,
    policy: SourcePolicy,
    keep_file: Callable[[str], bool] | None,
) -> list[str]:
    seen: set[str] = set()
    candidates: list[str] = []

    def maybe_add(rel: str) -> None:
        if not rel or rel == EXTERNAL_FILE or "://" in rel or rel in seen:
            return
        base = posixpath.basename(rel)
        ext = posixpath.splitext(base)[1].lower()
        if ext not in _USAGE_EXTS and ext != ".dart" and base not in _TAILWIND_CONFIG_NAMES:
            return
        if (keep_file is not None and not keep_file(rel)) or not policy.allows(rel):
            return
        seen.add(rel)
        candidates.append(rel)

    indexed_count = 0
    if store is not None:
        for r in store.conn.execute("SELECT duong_dan_tuong_doi FROM tep ORDER BY duong_dan_tuong_doi"):
            indexed_count += 1
            maybe_add(str(r["duong_dan_tuong_doi"]))

    # Khi đồ thị đã lập chỉ mục tệp mã nguồn, chỉ cần quét đĩa bổ sung cho CSS/HTML/Tailwind config
    # (không phải ngôn ngữ code mặc định) thay vì duyệt lại toàn bộ cây TS/JS/Dart hàng nghìn tệp.
    disk_only_exts = (_CSS_EXTS | {".html"}) if indexed_count > 0 else (_USAGE_EXTS | {".dart"})
    canonical_root = root.resolve()
    scanned = 0
    for dirpath, dirnames, filenames in os.walk(canonical_root, followlinks=False):
        dirnames[:] = sorted(d for d in dirnames if d not in _SKIP_DIRS and not d.startswith("."))
        rel_dir = Path(dirpath).relative_to(canonical_root).as_posix()
        if rel_dir != "." and not policy.allows(rel_dir, directory=True):
            dirnames[:] = []
            continue
        for fname in sorted(filenames):
            if scanned >= _MAX_FILES_SCANNED:
                break
            rel = fname if rel_dir == "." else f"{rel_dir}/{fname}"
            base = posixpath.basename(rel)
            ext = posixpath.splitext(base)[1].lower()
            if ext in disk_only_exts or base in _TAILWIND_CONFIG_NAMES:
                scanned += 1
                maybe_add(rel)
        if scanned >= _MAX_FILES_SCANNED:
            break

    candidates.sort()
    return candidates


def _read_safe_source(
    root: Path, rel: str, policy: SourcePolicy, keep_file: Callable[[str], bool] | None,
) -> str | None:
    if keep_file is not None and not keep_file(rel):
        return None
    try:
        resolved = policy.resolve(rel)
        if resolved.lstat().st_size > _MAX_FILE_BYTES:
            return None
        _, content = read_contained_text(root, rel, max_bytes=_MAX_FILE_BYTES)
        return content
    except (ApiError, FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
        return None


def _compute_overridden_scopes(decl_entries: list[dict[str, Any]]) -> list[str]:
    scopes_order: list[str] = []
    for d in decl_entries:
        sc = str(d["scope_selector"])
        if sc not in scopes_order:
            scopes_order.append(sc)
    if len(scopes_order) <= 1:
        return []
    if any(_is_root_scope(sc) for sc in scopes_order):
        return [sc for sc in scopes_order if not _is_root_scope(sc)]
    return scopes_order[1:]


def _collect_usages_by_name(usages: list[_RawUsage]) -> dict[str, list[dict[str, Any]]]:
    usages_by_name: dict[str, list[dict[str, Any]]] = defaultdict(list)
    seen_usages: set[tuple[str, str, int, str | None]] = set()
    for u in usages:
        ukey = (u.name, u.file, u.line, u.component)
        if ukey in seen_usages:
            continue
        seen_usages.add(ukey)
        u_entry: dict[str, Any] = {
            "file": u.file,
            "line": u.line,
            "component": escape_display_identifier(u.component) if u.component else None,
        }
        if u.fallback is not None:
            u_entry["fallback"] = escape_display_identifier(u.fallback)
        usages_by_name[u.name].append(u_entry)
    return usages_by_name


def _assemble_token_entries(
    decls: list[_RawDecl],
    resolved_by_name: dict[str, list[dict[str, Any]]],
    usages_by_name: dict[str, list[dict[str, Any]]],
    max_tokens: int,
) -> tuple[list[dict[str, Any]], bool]:
    hint_by_name: dict[str, str | None] = {}
    for d in decls:
        if d.name not in hint_by_name or hint_by_name[d.name] is None:
            hint_by_name[d.name] = d.kind_hint

    tokens_out: list[dict[str, Any]] = []
    for name, decl_entries in resolved_by_name.items():
        decl_entries.sort(key=lambda item: (item["file"], item["line"], item["scope_selector"]))
        primary = next(
            (d for d in decl_entries if _is_root_scope(str(d["scope_selector"]))),
            decl_entries[0],
        )
        kind = _classify_token_kind(name, primary["resolved_value"] or primary["raw_value"], hint_by_name.get(name))
        safe_preview = next(
            (
                pv
                for cand in (primary, *decl_entries)
                if not cand.get("cycle_detected") and not cand.get("injection_warning")
                and (pv := _sanitize_preview_value(cand.get("resolved_value"), kind)) is not None
            ),
            None,
        )
        tokens_out.append({
            "name": escape_display_identifier(name),
            "kind": kind,
            "declarations": decl_entries,
            "usages": sorted(usages_by_name.get(name, []), key=lambda item: (item["file"], item["line"])),
            "overridden_in_scopes": _compute_overridden_scopes(decl_entries),
            "safe_preview_value": safe_preview,
        })

    tokens_out.sort(key=lambda item: (item["kind"], item["name"]))
    truncated = len(tokens_out) > max_tokens
    return (tokens_out[:max_tokens] if truncated else tokens_out), truncated


def extract_design_tokens(
    store: GraphStore | None,
    root: Path,
    *,
    keep_file: Callable[[str], bool] | None = None,
    max_tokens: int = _MAX_TOKENS_DEFAULT,
) -> dict[str, Any]:
    """Trích xuất toàn bộ design tokens tĩnh (CSS, Tailwind, Flutter ThemeData), alias & cảnh báo an toàn."""
    exclude = store.last_exclude() if store is not None else None
    policy = SourcePolicy(root, exclude)
    files = _discover_candidate_files(store, root, policy, keep_file)

    decls: list[_RawDecl] = []
    usages: list[_RawUsage] = []
    warnings: list[dict[str, Any]] = []
    external_imports_blocked = 0
    file_texts: dict[str, str] = {}

    for rel in files:
        text = _read_safe_source(root, rel, policy, keep_file)
        if text is None:
            continue
        file_texts[rel] = text
        base = posixpath.basename(rel)
        ext = posixpath.splitext(base)[1].lower()
        if base in _TAILWIND_CONFIG_NAMES:
            _parse_tailwind_config(text, rel, decls)
        elif ext in _CSS_EXTS:
            external_imports_blocked += _parse_css_text(text, rel, root, policy, keep_file, decls, usages, warnings)
        elif ext in _SFC_EXTS:
            for m_style in _STYLE_BLOCK_RE.finditer(text):
                external_imports_blocked += _parse_css_text(
                    m_style.group(1), rel, root, policy, keep_file, decls, usages, warnings,
                    line_offset=_line_of_offset(text, m_style.start(1)) - 1,
                )
            _scan_var_usages_in_code(text, rel, usages)
        elif ext == ".dart":
            _parse_dart_theme_file(text, rel, decls, usages)
        elif ext in (".tsx", ".jsx", ".ts", ".js", ".html"):
            _scan_var_usages_in_code(text, rel, usages)

    tailwind_names = [
        d.name
        for d in decls
        if d.source_kind == "tailwind"
        or (d.source_kind == "css" and d.scope_selector.strip().lower().startswith("@theme"))
    ]
    flutter_names = [d.name for d in decls if d.source_kind == "flutter"]
    for rel, text in file_texts.items():
        ext = posixpath.splitext(rel)[1].lower()
        if ext in (".tsx", ".jsx", ".vue", ".svelte", ".html") and tailwind_names:
            _scan_tailwind_usages(text, rel, tailwind_names, usages)
        elif ext == ".dart" and flutter_names:
            _scan_dart_const_usages(text, rel, flutter_names, usages)

    resolved_by_name, cycles_stopped = _resolve_all_declarations(decls, warnings)
    usages_by_name = _collect_usages_by_name(usages)
    tokens_out, truncated = _assemble_token_entries(decls, resolved_by_name, usages_by_name, max_tokens)

    return {
        "tokens": tokens_out,
        "cycles_stopped": cycles_stopped,
        "external_imports_blocked": external_imports_blocked,
        "truncated": truncated,
        "warnings": warnings,
    }


__all__ = ["MAX_ALIAS_DEPTH", "extract_design_tokens"]
