"""Tree-sitter skeleton extractor for `code_semantic` (`cloud_skeleton` mode).

Extracts ONLY structural public contracts from code files:
- File path
- Imports (module names only)
- Class / interface / struct / enum / mixin / trait declarations + bases
- Function / method / constructor signatures (parameter & return types, with default values stripped)
- Sanitized docstrings (secrets redacted)
- Unique callee identifier names called inside bodies (`calls: [...]`)

100% of function/method bodies, inline statements, and string/secret literals are stripped
so proprietary implementation logic and hardcoded credentials never leave the machine.
"""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from nexgraph_engine.indexing.docs.secrets import redact_doc_secrets

_IDENT_CHAIN_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*){0,3}$")
_QUOTED_LITERAL_RE = re.compile(
    r'"""[\s\S]*?"""|\'\'\'[\s\S]*?\'\'\'|"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\'|`(?:\\.|[^`\\])*`'
)
_SECRET_VALUE_RE = re.compile(
    r"\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|AKIA[0-9A-Z]{16}|"
    r"AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[0-9A-Za-z-]{10,}|Bearer\s+[A-Za-z0-9._-]{12,})\b"
)
_MAX_CALLEES = 25
_MAX_DOC_CHARS = 320


def _sanitize_doc(text: str) -> str:
    cleaned = redact_doc_secrets(text)
    cleaned = _SECRET_VALUE_RE.sub("[REDACTED]", cleaned)
    lines = [ln.strip().lstrip("/*# ").rstrip("*/ ").strip() for ln in cleaned.splitlines()]
    joined = " ".join(ln for ln in lines if ln)
    return joined[:_MAX_DOC_CHARS]


def _strip_literals_and_defaults(header: str) -> str:
    """Remove all quoted string literals and default assignment RHS expressions from a declaration header."""
    no_strings = _QUOTED_LITERAL_RE.sub("...", header)
    # Strip `= <default>` inside parameter lists while preserving `=>` and `==` / `!=` / `<=` / `>=`
    out: list[str] = []
    i = 0
    n = len(no_strings)
    while i < n:
        ch = no_strings[i]
        if ch == "=":
            prev_ch = no_strings[i - 1] if i > 0 else ""
            next_ch = no_strings[i + 1] if i + 1 < n else ""
            if next_ch in (">", "=") or prev_ch in ("!", "<", ">", "="):
                out.append(ch)
                i += 1
                continue
            # Replace default value up to matching `,` / `)` / `]` / `}` at depth 0
            out.append("= ...")
            i += 1
            depth = 0
            while i < n:
                c = no_strings[i]
                if c in "([{":
                    depth += 1
                elif c in ")]}":
                    if depth == 0:
                        break
                    depth -= 1
                elif c == "," and depth == 0:
                    break
                i += 1
            continue
        out.append(ch)
        i += 1
    collapsed = " ".join("".join(out).split())
    return _SECRET_VALUE_RE.sub("[REDACTED]", collapsed)


def _load_ts_parser(language: str | None, rel_path: str):
    """Load a Tree-sitter Parser for the given language, or return None for fallback."""
    from tree_sitter import Language, Parser

    ext = Path(rel_path).suffix.lower()
    lang_key = (language or "").lower()
    try:
        if lang_key == "python" or ext == ".py":
            import tree_sitter_python
            return Parser(Language(tree_sitter_python.language())), "python"
        if lang_key in ("typescript", "tsx") or ext in (".ts", ".tsx", ".mts", ".cts"):
            import tree_sitter_typescript
            raw_lang = tree_sitter_typescript.language_tsx() if ext == ".tsx" else tree_sitter_typescript.language_typescript()
            return Parser(Language(raw_lang)), "typescript"
        if lang_key == "javascript" or ext in (".js", ".jsx", ".mjs", ".cjs"):
            import tree_sitter_javascript
            return Parser(Language(tree_sitter_javascript.language())), "javascript"
        if lang_key == "dart" or ext == ".dart":
            import tree_sitter_dart
            return Parser(Language(tree_sitter_dart.language())), "dart"
        if lang_key in ("csharp", "c_sharp") or ext == ".cs":
            import tree_sitter_c_sharp
            return Parser(Language(tree_sitter_c_sharp.language())), "csharp"
        if lang_key == "java" or ext == ".java":
            import tree_sitter_java
            return Parser(Language(tree_sitter_java.language())), "java"
        if lang_key == "go" or ext == ".go":
            import tree_sitter_go
            return Parser(Language(tree_sitter_go.language())), "go"
        if lang_key == "rust" or ext == ".rs":
            import tree_sitter_rust
            return Parser(Language(tree_sitter_rust.language())), "rust"
    except Exception:  # noqa: BLE001 — missing optional grammar falls back to safe line extractor
        return None, lang_key
    return None, lang_key


def _node_text(node: Any, src: bytes) -> str:
    return src[node.start_byte : node.end_byte].decode("utf-8", errors="replace")


def _collect_callees(node: Any, src: bytes, lang: str) -> list[str]:
    """Collect ONLY identifier callee names from a body subtree; never emits arguments or literals."""
    callees: list[str] = []
    seen: set[str] = set()
    stack = [node]
    call_types = {
        "call",
        "call_expression",
        "method_invocation",
        "invocation_expression",
        "new_expression",
        "object_creation_expression",
    }
    while stack:
        cur = stack.pop()
        ctype = cur.type
        if ctype in call_types:
            target = (
                cur.child_by_field_name("function")
                or cur.child_by_field_name("constructor")
                or cur.child_by_field_name("name")
                or (cur.named_children[0] if cur.named_children else None)
            )
            if target is not None:
                raw_name = _node_text(target, src).strip()
                raw_name = raw_name.replace("?.", ".").replace("!.", ".")
                if _IDENT_CHAIN_RE.fullmatch(raw_name) and raw_name not in seen:
                    seen.add(raw_name)
                    callees.append(raw_name)
                    if len(callees) >= _MAX_CALLEES:
                        break
        elif lang == "dart" and ctype == "selector":
            # Dart AST: identifier followed by selector(argument_part) or unconditional_assignable_selector
            prev = cur.prev_named_sibling
            if prev is not None and any(ch.type == "argument_part" for ch in cur.named_children):
                raw_name = _node_text(prev, src).strip().lstrip(".")
                if _IDENT_CHAIN_RE.fullmatch(raw_name) and raw_name not in seen:
                    seen.add(raw_name)
                    callees.append(raw_name)
                    if len(callees) >= _MAX_CALLEES:
                        break
        stack.extend(reversed(cur.named_children))
    return callees


def _preceding_doc_comment(node: Any, src: bytes) -> str | None:
    prev = node.prev_sibling
    comments: list[str] = []
    while prev is not None and prev.type in ("comment", "documentation_comment", "line_comment", "block_comment"):
        txt = _node_text(prev, src).strip()
        if txt.startswith(("/**", "///", "/*!")):
            comments.append(txt)
            prev = prev.prev_sibling
            continue
        break
    if not comments:
        return None
    comments.reverse()
    return _sanitize_doc("\n".join(comments))


def _python_docstring(body_node: Any, src: bytes) -> str | None:
    if body_node is None or not body_node.named_children:
        return None
    first = body_node.named_children[0]
    if first.type == "expression_statement" and first.named_children:
        inner = first.named_children[0]
        if inner.type == "string":
            raw = _node_text(inner, src).strip()
            for q in ('"""', "'''", '"', "'"):
                if raw.startswith(q) and raw.endswith(q) and len(raw) >= 2 * len(q):
                    raw = raw[len(q) : -len(q)]
                    break
            return _sanitize_doc(raw)
    return None


def _py_decorators(dec_node: Any, src: bytes) -> list[str]:
    out: list[str] = []
    for ch in dec_node.named_children:
        if ch.type == "decorator":
            name_part = _node_text(ch, src).strip().split("(", 1)[0].strip()
            if name_part:
                out.append(name_part)
    return out


def _py_emit_func(fn_node: Any, src: bytes, indent: str, decs: list[str], lines: list[str]) -> None:
    body = fn_node.child_by_field_name("body")
    header_end = body.start_byte if body is not None else fn_node.end_byte
    header = _strip_literals_and_defaults(_node_text(fn_node, src)[: header_end - fn_node.start_byte].rstrip().rstrip(":"))
    for d in decs:
        lines.append(f"{indent}{d}")
    lines.append(f"{indent}{header}:")
    doc = _python_docstring(body, src)
    if doc:
        lines.append(f'{indent}    """{doc}"""')
    callees = _collect_callees(body, src, "python") if body is not None else []
    lines.append(f"{indent}    # calls: {', '.join(callees)}" if callees else f"{indent}    ...")


def _py_emit_class(cls_node: Any, src: bytes, indent: str, decs: list[str], lines: list[str]) -> None:
    body = cls_node.child_by_field_name("body")
    header_end = body.start_byte if body is not None else cls_node.end_byte
    header = _strip_literals_and_defaults(_node_text(cls_node, src)[: header_end - cls_node.start_byte].rstrip().rstrip(":"))
    for d in decs:
        lines.append(f"{indent}{d}")
    lines.append(f"{indent}{header}:")
    doc = _python_docstring(body, src)
    if doc:
        lines.append(f'{indent}    """{doc}"""')
    if body is None:
        lines.append(f"{indent}    ...")
        return
    before_len = len(lines)
    for child in body.named_children:
        _py_emit_member(child, src, indent + "    ", lines)
    if len(lines) == before_len:
        lines.append(f"{indent}    ...")


def _py_emit_member(node: Any, src: bytes, indent: str, lines: list[str]) -> None:
    if node.type == "function_definition":
        _py_emit_func(node, src, indent, [], lines)
    elif node.type == "class_definition":
        _py_emit_class(node, src, indent, [], lines)
    elif node.type == "decorated_definition":
        decs = _py_decorators(node, src)
        defn = node.child_by_field_name("definition")
        if defn is not None and defn.type == "function_definition":
            _py_emit_func(defn, src, indent, decs, lines)
        elif defn is not None and defn.type == "class_definition":
            _py_emit_class(defn, src, indent, decs, lines)


def _extract_python_skeleton(root: Any, src: bytes) -> list[str]:
    lines: list[str] = []
    for node in root.named_children:
        if node.type in ("import_statement", "import_from_statement"):
            lines.append(_strip_literals_and_defaults(_node_text(node, src)))
        else:
            _py_emit_member(node, src, "", lines)
    return lines


def _brace_header(node: Any, body: Any, src: bytes) -> str:
    if body is not None:
        raw = src[node.start_byte : body.start_byte].decode("utf-8", errors="replace").strip()
    else:
        raw = _node_text(node, src).split("{", 1)[0].strip()
    return _strip_literals_and_defaults(raw)


_BRACE_CLASS_TYPES = frozenset({
    "class_declaration", "abstract_class_declaration", "interface_declaration",
    "type_alias_declaration", "enum_declaration", "struct_declaration",
    "struct_item", "trait_item", "impl_item", "mixin_declaration",
    "extension_declaration", "class_definition",
})
_BRACE_FUNC_TYPES = frozenset({
    "function_declaration", "method_definition", "method_declaration",
    "constructor_declaration", "function_signature", "method_signature", "function_item",
})
_BRACE_IMPORT_TYPES = frozenset({
    "import_statement", "import_declaration", "import_or_export", "using_directive", "use_declaration",
})
_BRACE_BODY_TYPES = frozenset({
    "statement_block", "class_body", "interface_body", "declaration_list",
    "block", "function_body", "enum_body", "object_type",
})


def _find_brace_body(node: Any) -> Any | None:
    b = node.child_by_field_name("body")
    if b is not None:
        return b
    for ch in reversed(node.named_children):
        if ch.type in _BRACE_BODY_TYPES:
            return ch
    return None


def _emit_arrow_decls(node: Any, src: bytes, lang: str, indent: str, lines: list[str]) -> None:
    for decl in node.named_children:
        if decl.type != "variable_declarator":
            continue
        val = decl.child_by_field_name("value")
        name_node = decl.child_by_field_name("name")
        if val is None or name_node is None or val.type not in ("arrow_function", "function_expression", "function"):
            continue
        fn_body = _find_brace_body(val)
        sig = _brace_header(val, fn_body, src)
        callees = _collect_callees(fn_body, src, lang) if fn_body is not None else []
        suffix = f" /* calls: {', '.join(callees)} */" if callees else ""
        lines.append(f"{indent}const {_node_text(name_node, src)} = {sig};{suffix}")


def _extract_brace_skeleton(root: Any, src: bytes, lang: str) -> list[str]:
    """Generic Tree-sitter skeleton extractor for brace-delimited languages (TS/JS, Dart, C#, Java, Go, Rust)."""
    lines: list[str] = []

    def _walk(parent: Any, indent: str) -> None:
        children = list(parent.named_children)
        idx = 0
        while idx < len(children):
            node = children[idx]
            ntype = node.type
            if ntype in _BRACE_IMPORT_TYPES:
                raw_imp = " ".join(_node_text(node, src).split())
                if not _SECRET_VALUE_RE.search(raw_imp):
                    lines.append(f"{indent}{raw_imp}")
            elif ntype in ("export_statement", "class_member_definition", "declaration"):
                before = len(lines)
                _walk(node, indent)
                if len(lines) > before:
                    doc = _preceding_doc_comment(node, src)
                    if doc:
                        lines.insert(before, f"{indent}// doc: {doc}")
            elif ntype in _BRACE_CLASS_TYPES:
                doc = _preceding_doc_comment(node, src)
                if doc:
                    lines.append(f"{indent}// doc: {doc}")
                body = _find_brace_body(node)
                hdr = _brace_header(node, body, src)
                if hdr:
                    lines.append(f"{indent}{hdr} {{")
                    if body is not None:
                        _walk(body, indent + "  ")
                    lines.append(f"{indent}}}")
            elif ntype in _BRACE_FUNC_TYPES:
                doc = _preceding_doc_comment(node, src)
                if doc:
                    lines.append(f"{indent}// doc: {doc}")
                body = _find_brace_body(node)
                if body is None and lang == "dart" and idx + 1 < len(children) and children[idx + 1].type == "function_body":
                    body = children[idx + 1]
                    idx += 1
                hdr = _brace_header(node, body, src)
                callees = _collect_callees(body, src, lang) if body is not None else []
                suffix = f" /* calls: {', '.join(callees)} */" if callees else ""
                if hdr:
                    lines.append(f"{indent}{hdr};{suffix}")
            elif ntype in ("lexical_declaration", "variable_declaration"):
                _emit_arrow_decls(node, src, lang, indent, lines)
            idx += 1

    _walk(root, "")
    return lines


_FALLBACK_DECL_RE = re.compile(
    r"^\s*(?:(?:export|public|private|protected|internal|static|async|abstract|final|override|pub)\s+)*"
    r"(?:class|interface|struct|enum|trait|mixin|extension|def|function|func|fn|import|from|using)\b"
)


def _python_fallback_header(line: str) -> str:
    """Cắt thân hàm một dòng của Python (`def f(): <thân>`) mà đường fallback không có parser."""
    stripped = line.lstrip()
    if not re.match(r"(?:async\s+)?(?:def|class)\s", stripped):
        return line
    search_from = 0
    open_idx = stripped.find("(")
    if open_idx != -1:
        depth = 0
        close_idx = -1
        for idx in range(open_idx, len(stripped)):
            if stripped[idx] == "(":
                depth += 1
            elif stripped[idx] == ")":
                depth -= 1
                if depth == 0:
                    close_idx = idx
                    break
        if close_idx == -1:
            return line
        search_from = close_idx + 1
    colon = stripped.find(":", search_from)
    return stripped[: colon + 1] if colon != -1 else line


def _fallback_skeleton(source: str) -> list[str]:
    lines: list[str] = []
    for raw_line in source.splitlines():
        if not _FALLBACK_DECL_RE.match(raw_line):
            continue
        # Cut before body delimiter `{` and strip all string literals & default values
        head = raw_line.split("{", 1)[0].rstrip()
        cleaned = _python_fallback_header(_strip_literals_and_defaults(head))
        if cleaned:
            lines.append(cleaned)
    return lines


def extract_code_skeleton(rel_path: str, source: str, language: str | None = None) -> str:
    """Extract a body-free, secret-free structural skeleton for safe `cloud_skeleton` semantic analysis."""
    parser, norm_lang = _load_ts_parser(language, rel_path)
    src_bytes = source.encode("utf-8", errors="replace")
    body_lines: list[str] = []
    if parser is not None:
        tree = parser.parse(src_bytes)
        if norm_lang == "python":
            body_lines = _extract_python_skeleton(tree.root_node, src_bytes)
        else:
            body_lines = _extract_brace_skeleton(tree.root_node, src_bytes, norm_lang)
    if not body_lines:
        body_lines = _fallback_skeleton(source)

    header = f"# skeleton: {rel_path} ({norm_lang or 'code'})"
    raw_out = "\n".join([header, *body_lines]) if body_lines else header
    safe_out = redact_doc_secrets(raw_out)
    return _SECRET_VALUE_RE.sub("[REDACTED]", safe_out)
