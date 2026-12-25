"""Outline cấu trúc AST/CST từ Tree-sitter dùng làm fallback khi thiếu LSP hoặc tệp có lỗi cục bộ (C06)."""
from __future__ import annotations

import hashlib
from dataclasses import dataclass, field
from typing import Any

from nexgraph_engine.indexing.ts_runtime import language_for_path, parse_bytes

# Mã SymbolKind theo chuẩn LSP (1-based) để đồng bộ giữa Engine CST fallback và Monaco OutlinePanel.
KIND_MODULE = 2
KIND_NAMESPACE = 3
KIND_CLASS = 5
KIND_METHOD = 6
KIND_FIELD = 8
KIND_CONSTRUCTOR = 9
KIND_ENUM = 10
KIND_INTERFACE = 11
KIND_FUNCTION = 12
KIND_VARIABLE = 13
KIND_CONSTANT = 14
KIND_STRUCT = 23
KIND_TYPE = 26


@dataclass
class CstSymbol:
    name: str
    kind: int
    kind_name: str
    start_line: int  # 0-based (LSP)
    start_char: int
    end_line: int
    end_char: int
    sel_start_line: int
    sel_start_char: int
    sel_end_line: int
    sel_end_char: int
    detail: str | None = None
    children: list[CstSymbol] = field(default_factory=list)

    def to_dict(self, *, include_children: bool = True, depth: int = 0, parent: str | None = None) -> dict[str, Any]:
        out: dict[str, Any] = {
            "name": self.name,
            "kind": self.kind,
            "kind_name": self.kind_name,
            "line_start": self.start_line + 1,
            "line_end": self.end_line + 1,
            "range": {
                "start": {"line": self.start_line, "character": self.start_char},
                "end": {"line": self.end_line, "character": self.end_char},
            },
            "selectionRange": {
                "start": {"line": self.sel_start_line, "character": self.sel_start_char},
                "end": {"line": self.sel_end_line, "character": self.sel_end_char},
            },
        }
        if self.detail:
            out["detail"] = self.detail
        if parent is not None:
            out["parent"] = parent
        if depth > 0:
            out["depth"] = depth
        if include_children and self.children:
            out["children"] = [c.to_dict(include_children=True) for c in self.children]
        elif include_children:
            out["children"] = []
        return out


def _text(source: bytes, node: Any) -> str:
    return source[node.start_byte:node.end_byte].decode("utf-8", errors="replace").strip()


def _make_symbol(
    source: bytes,
    span_node: Any,
    name_node: Any,
    *,
    kind: int,
    kind_name: str,
    name_override: str | None = None,
    detail: str | None = None,
    children: list[CstSymbol] | None = None,
) -> CstSymbol | None:
    name = (name_override if name_override is not None else (_text(source, name_node) if name_node is not None else "")).strip()
    if not name:
        return None
    sel = name_node if name_node is not None else span_node
    return CstSymbol(
        name=name,
        kind=kind,
        kind_name=kind_name,
        start_line=int(span_node.start_point[0]),
        start_char=int(span_node.start_point[1]),
        end_line=int(span_node.end_point[0]),
        end_char=int(span_node.end_point[1]),
        sel_start_line=int(sel.start_point[0]),
        sel_start_char=int(sel.start_point[1]),
        sel_end_line=int(sel.end_point[0]),
        sel_end_char=int(sel.end_point[1]),
        detail=detail,
        children=children or [],
    )


def _collect_error_lines(node: Any, out: set[int]) -> None:
    if node.type == "ERROR" or getattr(node, "is_missing", False):
        out.add(int(node.start_point[0]) + 1)
    for child in node.children:
        if getattr(child, "has_error", False) or child.type == "ERROR" or getattr(child, "is_missing", False):
            _collect_error_lines(child, out)


# --- Python -----------------------------------------------------------------

def _python_import_names(node: Any, source: bytes) -> list[tuple[Any, str]]:
    items: list[tuple[Any, str]] = []
    module_node = node.child_by_field_name("module_name")
    for child in node.named_children:
        if child == module_node:
            continue
        if child.type == "aliased_import":
            target = child.child_by_field_name("name") or next(
                (c for c in child.named_children if c.type in ("dotted_name", "identifier")),
                None,
            )
            alias = child.child_by_field_name("alias")
            if target is not None:
                label = f"{_text(source, target)} as {_text(source, alias)}" if alias is not None else _text(source, target)
                items.append((target, label))
        elif child.type in ("dotted_name", "identifier", "wildcard_import"):
            items.append((child, _text(source, child)))
    return items


def _walk_python(node: Any, source: bytes, out: list[CstSymbol], *, in_class: bool) -> None:
    for child in node.children:
        ctype = child.type
        if ctype == "decorated_definition":
            defn = child.child_by_field_name("definition")
            if defn is not None:
                _add_python_def(defn, source, out, in_class=in_class, span_node=child)
            else:
                _walk_python(child, source, out, in_class=in_class)
            continue
        if ctype in ("class_definition", "function_definition"):
            _add_python_def(child, source, out, in_class=in_class, span_node=child)
            continue
        if ctype == "import_statement":
            for target, label in _python_import_names(child, source):
                sym = _make_symbol(source, child, target, kind=KIND_MODULE, kind_name="import", name_override=label)
                if sym is not None:
                    out.append(sym)
            continue
        if ctype == "import_from_statement":
            mod = child.child_by_field_name("module_name")
            mod_name = _text(source, mod) if mod is not None else None
            for target, label in _python_import_names(child, source):
                sym = _make_symbol(
                    source,
                    child,
                    target,
                    kind=KIND_MODULE,
                    kind_name="import",
                    name_override=label,
                    detail=f"from {mod_name}" if mod_name else None,
                )
                if sym is not None:
                    out.append(sym)
            continue
        if ctype == "ERROR" or child.named_child_count > 0:
            _walk_python(child, source, out, in_class=in_class)


def _add_python_def(node: Any, source: bytes, out: list[CstSymbol], *, in_class: bool, span_node: Any) -> None:
    name_node = node.child_by_field_name("name")
    children: list[CstSymbol] = []
    body = node.child_by_field_name("body")
    if node.type == "class_definition":
        if body is not None:
            _walk_python(body, source, children, in_class=True)
        sym = _make_symbol(source, span_node, name_node, kind=KIND_CLASS, kind_name="class", children=children)
    else:
        if body is not None:
            _walk_python(body, source, children, in_class=False)
        sym = _make_symbol(
            source,
            span_node,
            name_node,
            kind=KIND_METHOD if in_class else KIND_FUNCTION,
            kind_name="method" if in_class else "function",
            children=children,
        )
    if sym is not None:
        out.append(sym)


# --- JS / TS ----------------------------------------------------------------

_TS_FUNC_VALUES = frozenset({"arrow_function", "function_expression", "generator_function"})


def _ts_lexical_symbols(child: Any, source: bytes, out: list[CstSymbol]) -> None:
    is_const = _text(source, child).startswith("const ")
    for decl in child.named_children:
        if decl.type != "variable_declarator":
            continue
        val = decl.child_by_field_name("value")
        name_node = decl.child_by_field_name("name")
        if val is not None and val.type in _TS_FUNC_VALUES:
            children: list[CstSymbol] = []
            body = val.child_by_field_name("body")
            if body is not None:
                _walk_ts(body, source, children, in_class=False)
            is_gen = val.type == "generator_function"
            sym = _make_symbol(
                source, child, name_node, kind=KIND_FUNCTION,
                kind_name="generator" if is_gen else "function",
                detail="function*" if is_gen else None, children=children,
            )
            if sym is not None:
                out.append(sym)
        elif name_node is not None and name_node.type == "identifier":
            sym = _make_symbol(
                source, child, name_node,
                kind=KIND_CONSTANT if is_const else KIND_VARIABLE,
                kind_name="constant" if is_const else "variable",
            )
            if sym is not None:
                out.append(sym)


def _ts_container_symbol(child: Any, source: bytes, kind: int, kind_name: str, out: list[CstSymbol]) -> None:
    children: list[CstSymbol] = []
    body = child.child_by_field_name("body")
    if body is not None:
        _walk_ts(body, source, children, in_class=True)
    sym = _make_symbol(source, child, child.child_by_field_name("name"), kind=kind, kind_name=kind_name, children=children)
    if sym is not None:
        out.append(sym)


def _ts_callable_symbol(child: Any, source: bytes, out: list[CstSymbol]) -> None:
    ctype = child.type
    name_node = child.child_by_field_name("name")
    children: list[CstSymbol] = []
    body = child.child_by_field_name("body")
    if body is not None:
        _walk_ts(body, source, children, in_class=False)
    if ctype == "method_definition":
        is_ctor = (_text(source, name_node) if name_node is not None else "") == "constructor"
        sym = _make_symbol(
            source, child, name_node,
            kind=KIND_CONSTRUCTOR if is_ctor else KIND_METHOD,
            kind_name="constructor" if is_ctor else "method", children=children,
        )
    else:
        is_gen = ctype == "generator_function_declaration"
        sym = _make_symbol(
            source, child, name_node, kind=KIND_FUNCTION,
            kind_name="generator" if is_gen else "function",
            detail="function*" if is_gen else None, children=children,
        )
    if sym is not None:
        out.append(sym)


def _walk_ts(node: Any, source: bytes, out: list[CstSymbol], *, in_class: bool) -> None:
    for child in node.children:
        ctype = child.type
        if ctype == "export_statement":
            _walk_ts(child, source, out, in_class=in_class)
        elif ctype in ("class_declaration", "abstract_class_declaration"):
            _ts_container_symbol(child, source, KIND_CLASS, "class", out)
        elif ctype == "interface_declaration":
            _ts_container_symbol(child, source, KIND_INTERFACE, "interface", out)
        elif ctype == "type_alias_declaration":
            if (sym := _make_symbol(source, child, child.child_by_field_name("name"), kind=KIND_TYPE, kind_name="type")) is not None:
                out.append(sym)
        elif ctype == "enum_declaration":
            if (sym := _make_symbol(source, child, child.child_by_field_name("name"), kind=KIND_ENUM, kind_name="enum")) is not None:
                out.append(sym)
        elif ctype in ("function_declaration", "generator_function_declaration", "method_definition"):
            _ts_callable_symbol(child, source, out)
        elif ctype in ("lexical_declaration", "variable_declaration"):
            _ts_lexical_symbols(child, source, out)
        elif ctype in ("public_field_definition", "field_definition", "property_signature"):
            val = child.child_by_field_name("value")
            name_node = child.child_by_field_name("name")
            is_fn = val is not None and val.type in _TS_FUNC_VALUES
            sym = _make_symbol(
                source, child, name_node,
                kind=(KIND_METHOD if in_class else KIND_FUNCTION) if is_fn else KIND_FIELD,
                kind_name="method" if is_fn else "field",
            )
            if sym is not None:
                out.append(sym)
        elif ctype == "ERROR" or child.named_child_count > 0:
            _walk_ts(child, source, out, in_class=in_class)


# --- Go ---------------------------------------------------------------------

def _go_spec_identifiers(spec_node: Any) -> list[Any]:
    return [c for c in spec_node.named_children if c.type == "identifier"]


def _go_struct_fields(type_node: Any, source: bytes) -> list[CstSymbol]:
    fields: list[CstSymbol] = []
    for fdecl_list in type_node.named_children:
        if fdecl_list.type != "field_declaration_list":
            continue
        for fdecl in fdecl_list.named_children:
            if fdecl.type != "field_declaration":
                continue
            for fid in fdecl.named_children:
                if fid.type == "field_identifier" and (
                    fsym := _make_symbol(source, fdecl, fid, kind=KIND_FIELD, kind_name="field")
                ) is not None:
                    fields.append(fsym)
    return fields


def _go_interface_methods(type_node: Any, source: bytes) -> list[CstSymbol]:
    methods: list[CstSymbol] = []
    for elem in type_node.named_children:
        if elem.type in ("method_elem", "method_spec"):
            mname = elem.child_by_field_name("name") or next(
                (c for c in elem.named_children if c.type == "field_identifier"), None,
            )
            if (msym := _make_symbol(source, elem, mname, kind=KIND_METHOD, kind_name="method")) is not None:
                methods.append(msym)
    return methods


def _go_type_decl(child: Any, source: bytes, out: list[CstSymbol]) -> None:
    for spec in child.named_children:
        if spec.type != "type_spec":
            continue
        name_node = spec.child_by_field_name("name")
        type_node = spec.child_by_field_name("type")
        if type_node is not None and type_node.type == "struct_type":
            k, kn, children = KIND_STRUCT, "struct", _go_struct_fields(type_node, source)
        elif type_node is not None and type_node.type == "interface_type":
            k, kn, children = KIND_INTERFACE, "interface", _go_interface_methods(type_node, source)
        else:
            k, kn, children = KIND_TYPE, "type", []
        if (sym := _make_symbol(source, spec, name_node, kind=k, kind_name=kn, children=children)) is not None:
            out.append(sym)


def _go_var_const_decl(child: Any, source: bytes, out: list[CstSymbol]) -> None:
    is_const = child.type == "const_declaration"
    spec_type = "const_spec" if is_const else "var_spec"
    list_type = "const_spec_list" if is_const else "var_spec_list"
    specs: list[Any] = []
    for sub in child.named_children:
        if sub.type == spec_type:
            specs.append(sub)
        elif sub.type == list_type:
            specs.extend(s for s in sub.named_children if s.type == spec_type)
    for spec in specs:
        for ident in _go_spec_identifiers(spec):
            sym = _make_symbol(
                source, spec, ident,
                kind=KIND_CONSTANT if is_const else KIND_VARIABLE,
                kind_name="constant" if is_const else "variable",
            )
            if sym is not None:
                out.append(sym)


def _walk_go(node: Any, source: bytes, out: list[CstSymbol]) -> None:
    for child in node.children:
        ctype = child.type
        if ctype in ("function_declaration", "method_declaration"):
            is_method = ctype == "method_declaration"
            sym = _make_symbol(
                source, child, child.child_by_field_name("name"),
                kind=KIND_METHOD if is_method else KIND_FUNCTION,
                kind_name="method" if is_method else "function",
            )
            if sym is not None:
                out.append(sym)
        elif ctype == "type_declaration":
            _go_type_decl(child, source, out)
        elif ctype in ("const_declaration", "var_declaration"):
            _go_var_const_decl(child, source, out)
        elif ctype == "ERROR" or child.named_child_count > 0:
            _walk_go(child, source, out)


# --- Rust -------------------------------------------------------------------

def _rust_name_node(node: Any) -> Any:
    name = node.child_by_field_name("name")
    if name is not None:
        return name
    for child in node.named_children:
        if child.type in ("visibility_modifier", "mutable_specifier", "lifetime", "type_parameters"):
            continue
        if child.type in ("identifier", "type_identifier"):
            return child
    return None


_RUST_CONTAINER_KINDS = {
    "struct_item": (KIND_STRUCT, "struct"),
    "enum_item": (KIND_ENUM, "enum"),
    "trait_item": (KIND_INTERFACE, "trait"),
    "union_item": (KIND_STRUCT, "union"),
}


def _rust_container_symbol(child: Any, source: bytes, out: list[CstSymbol]) -> None:
    k, kn = _RUST_CONTAINER_KINDS[child.type]
    children: list[CstSymbol] = []
    body = child.child_by_field_name("body")
    if body is not None:
        if child.type == "struct_item":
            for fdecl in body.named_children:
                if fdecl.type == "field_declaration" and (
                    fsym := _make_symbol(source, fdecl, _rust_name_node(fdecl), kind=KIND_FIELD, kind_name="field")
                ) is not None:
                    children.append(fsym)
        else:
            _walk_rust(body, source, children, in_class=True)
    if (sym := _make_symbol(source, child, _rust_name_node(child), kind=k, kind_name=kn, children=children)) is not None:
        out.append(sym)


def _rust_impl_symbol(child: Any, source: bytes, out: list[CstSymbol]) -> None:
    ty_node = child.child_by_field_name("type")
    tr_node = child.child_by_field_name("trait")
    impl_name = (
        f"{_text(source, tr_node)} for {_text(source, ty_node)}"
        if tr_node is not None and ty_node is not None
        else (_text(source, ty_node) if ty_node is not None else "impl")
    )
    children: list[CstSymbol] = []
    body = child.child_by_field_name("body")
    if body is not None:
        _walk_rust(body, source, children, in_class=True)
    sym = _make_symbol(
        source, child, ty_node or child, kind=KIND_CLASS, kind_name="impl",
        name_override=impl_name, children=children,
    )
    if sym is not None:
        out.append(sym)


def _walk_rust(node: Any, source: bytes, out: list[CstSymbol], *, in_class: bool) -> None:
    for child in node.children:
        ctype = child.type
        if ctype == "mod_item":
            children: list[CstSymbol] = []
            if (body := child.child_by_field_name("body")) is not None:
                _walk_rust(body, source, children, in_class=False)
            if (sym := _make_symbol(source, child, _rust_name_node(child), kind=KIND_MODULE, kind_name="module", children=children)) is not None:
                out.append(sym)
        elif ctype in _RUST_CONTAINER_KINDS:
            _rust_container_symbol(child, source, out)
        elif ctype == "impl_item":
            _rust_impl_symbol(child, source, out)
        elif ctype in ("function_item", "function_signature_item"):
            children = []
            if (body := child.child_by_field_name("body")) is not None:
                _walk_rust(body, source, children, in_class=False)
            sym = _make_symbol(
                source, child, _rust_name_node(child),
                kind=KIND_METHOD if in_class else KIND_FUNCTION,
                kind_name="method" if in_class else "function", children=children,
            )
            if sym is not None:
                out.append(sym)
        elif ctype == "type_item":
            if (sym := _make_symbol(source, child, _rust_name_node(child), kind=KIND_TYPE, kind_name="type")) is not None:
                out.append(sym)
        elif ctype in ("const_item", "static_item"):
            is_const = ctype == "const_item"
            is_mut = any(c.type == "mutable_specifier" for c in child.children)
            sym = _make_symbol(
                source, child, _rust_name_node(child),
                kind=KIND_CONSTANT if is_const else KIND_VARIABLE,
                kind_name="constant" if is_const else "static",
                detail="mut" if is_mut else None,
            )
            if sym is not None:
                out.append(sym)
        elif ctype == "ERROR" or child.named_child_count > 0:
            _walk_rust(child, source, out, in_class=in_class)


# --- Java / C# / C / C++ / JSON --------------------------------------------

def _walk_java_cs(node: Any, source: bytes, out: list[CstSymbol], *, in_class: bool) -> None:
    type_kinds = {
        "class_declaration": (KIND_CLASS, "class"),
        "struct_declaration": (KIND_STRUCT, "struct"),
        "interface_declaration": (KIND_INTERFACE, "interface"),
        "enum_declaration": (KIND_ENUM, "enum"),
        "record_declaration": (KIND_CLASS, "record"),
        "namespace_declaration": (KIND_NAMESPACE, "namespace"),
    }
    for child in node.children:
        ctype = child.type
        if ctype in type_kinds:
            k, kn = type_kinds[ctype]
            children: list[CstSymbol] = []
            body = child.child_by_field_name("body")
            if body is not None:
                _walk_java_cs(body, source, children, in_class=(ctype != "namespace_declaration"))
            sym = _make_symbol(source, child, child.child_by_field_name("name"), kind=k, kind_name=kn, children=children)
            if sym is not None:
                out.append(sym)
            continue
        if ctype in ("method_declaration", "constructor_declaration"):
            is_ctor = ctype == "constructor_declaration"
            children = []
            body = child.child_by_field_name("body")
            if body is not None:
                _walk_java_cs(body, source, children, in_class=False)
            sym = _make_symbol(
                source,
                child,
                child.child_by_field_name("name"),
                kind=KIND_CONSTRUCTOR if is_ctor else KIND_METHOD,
                kind_name="constructor" if is_ctor else "method",
                children=children,
            )
            if sym is not None:
                out.append(sym)
            continue
        if ctype == "ERROR" or child.named_child_count > 0:
            _walk_java_cs(child, source, out, in_class=in_class)


def _walk_c_cpp(node: Any, source: bytes, out: list[CstSymbol], *, in_class: bool) -> None:
    for child in node.children:
        ctype = child.type
        if ctype in ("class_specifier", "struct_specifier", "enum_specifier", "union_specifier"):
            body = child.child_by_field_name("body")
            name_node = child.child_by_field_name("name")
            if body is not None and name_node is not None:
                children: list[CstSymbol] = []
                _walk_c_cpp(body, source, children, in_class=True)
                kn = ctype.removesuffix("_specifier")
                k = KIND_ENUM if kn == "enum" else (KIND_STRUCT if kn in ("struct", "union") else KIND_CLASS)
                sym = _make_symbol(source, child, name_node, kind=k, kind_name=kn, children=children)
                if sym is not None:
                    out.append(sym)
            continue
        if ctype == "function_definition":
            decl = child.child_by_field_name("declarator")
            cur = decl
            name_node = None
            while cur is not None:
                if cur.type in ("identifier", "field_identifier", "destructor_name"):
                    name_node = cur
                    break
                if cur.type == "qualified_identifier":
                    cur = cur.child_by_field_name("name")
                    continue
                nxt = cur.child_by_field_name("declarator")
                if nxt is None:
                    nxt = next((c for c in cur.named_children if c.type not in ("parameter_list", "type_qualifier")), None)
                cur = nxt
            sym = _make_symbol(
                source,
                child,
                name_node,
                kind=KIND_METHOD if in_class else KIND_FUNCTION,
                kind_name="method" if in_class else "function",
            )
            if sym is not None:
                out.append(sym)
            continue
        if ctype == "ERROR" or child.named_child_count > 0:
            _walk_c_cpp(child, source, out, in_class=in_class)


def _walk_json(node: Any, source: bytes, out: list[CstSymbol]) -> None:
    for child in node.children:
        if child.type == "pair":
            key_node = child.child_by_field_name("key")
            val_node = child.child_by_field_name("value")
            if key_node is not None:
                key_name = _text(source, key_node).strip('"').strip("'")
                children: list[CstSymbol] = []
                if val_node is not None and val_node.type == "object":
                    _walk_json(val_node, source, children)
                sym = _make_symbol(source, child, key_node, kind=KIND_FIELD, kind_name="property", name_override=key_name, children=children)
                if sym is not None:
                    out.append(sym)
            continue
        if child.named_child_count > 0:
            _walk_json(child, source, out)


# --- Public API -------------------------------------------------------------

def extract_cst_symbols(source: bytes, rel_path: str) -> tuple[str | None, list[CstSymbol], list[int]]:
    """Phân tích CST từ `source` bytes; trả `(language, tree_symbols, error_lines)`."""
    lang = language_for_path(rel_path)
    if lang is None:
        return None, [], []
    tree = parse_bytes(lang, source)
    error_lines_set: set[int] = set()
    if getattr(tree.root_node, "has_error", False):
        _collect_error_lines(tree.root_node, error_lines_set)
    out: list[CstSymbol] = []
    if lang == "python":
        _walk_python(tree.root_node, source, out, in_class=False)
    elif lang in ("typescript", "tsx", "javascript", "jsx"):
        _walk_ts(tree.root_node, source, out, in_class=False)
    elif lang == "go":
        _walk_go(tree.root_node, source, out)
    elif lang == "rust":
        _walk_rust(tree.root_node, source, out, in_class=False)
    elif lang in ("java", "csharp"):
        _walk_java_cs(tree.root_node, source, out, in_class=False)
    elif lang in ("c", "cpp"):
        _walk_c_cpp(tree.root_node, source, out, in_class=False)
    elif lang == "json":
        _walk_json(tree.root_node, source, out)
    return lang, out, sorted(error_lines_set)


def _flatten_symbols(symbols: list[CstSymbol], depth: int = 0, parent: str | None = None) -> list[dict[str, Any]]:
    flat: list[dict[str, Any]] = []
    for sym in symbols:
        flat.append(sym.to_dict(include_children=False, depth=depth, parent=parent))
        if sym.children:
            flat.extend(_flatten_symbols(sym.children, depth=depth + 1, parent=sym.name))
    return flat


def outline_from_bytes(
    source: bytes,
    rel_path: str,
    *,
    revision: str | None = None,
    offset: int = 0,
    limit: int = 200,
) -> dict[str, Any]:
    """Dựng outline CST khớp `revision` (hỗ trợ phân trang `offset`/`limit` và báo rõ ngôn ngữ chưa hỗ trợ)."""
    rev = revision or hashlib.sha256(source).hexdigest()
    lang, tree_symbols, error_lines = extract_cst_symbols(source, rel_path)
    if lang is None:
        return {
            "path": rel_path,
            "kind": "outline",
            "view": "outline",
            "source": "cst",
            "revision": rev,
            "language": None,
            "supported": False,
            "reason": "unsupported_language",
            "partial": False,
            "error_lines": [],
            "offset": offset,
            "total": 0,
            "truncated": False,
            "next_offset": None,
            "symbols": [],
        }

    flat = _flatten_symbols(tree_symbols)
    total = len(flat)
    safe_offset = max(0, int(offset))
    safe_limit = max(1, min(int(limit), 1000))
    if safe_offset == 0 and total <= safe_limit:
        shown: list[dict[str, Any]] = [s.to_dict(include_children=True) for s in tree_symbols]
        truncated = False
        next_offset = None
    else:
        shown = flat[safe_offset:safe_offset + safe_limit]
        truncated = safe_offset + len(shown) < total
        next_offset = (safe_offset + len(shown)) if truncated else None

    return {
        "path": rel_path,
        "kind": "outline",
        "view": "outline",
        "source": "cst",
        "revision": rev,
        "language": lang,
        "supported": True,
        "partial": bool(error_lines),
        "error_lines": error_lines,
        "offset": safe_offset,
        "total": total,
        "truncated": truncated,
        "next_offset": next_offset,
        "symbols": shown,
    }


def enclosing_symbol_in_tree(tree_symbols: list[CstSymbol], line: int) -> dict[str, Any] | None:
    """Tìm ký hiệu CST nhỏ nhất bao quanh dòng 1-based `line` từ cây đã phân tích."""
    if line < 1 or not tree_symbols:
        return None
    target_line = line - 1  # 0-based

    def find_trail(nodes: list[CstSymbol]) -> list[CstSymbol]:
        best: list[CstSymbol] = []
        for sym in nodes:
            if sym.start_line <= target_line <= sym.end_line:
                nested = find_trail(sym.children)
                cand = [sym, *nested]
                if not best or len(cand) > len(best) or (
                    len(cand) == len(best)
                    and (cand[-1].end_line - cand[-1].start_line) < (best[-1].end_line - best[-1].start_line)
                ):
                    best = cand
        return best

    trail = find_trail(tree_symbols)
    if not trail:
        return None
    leaf = trail[-1]
    return {
        "name": leaf.name,
        "kind": leaf.kind,
        "kind_name": leaf.kind_name,
        "line_start": leaf.start_line + 1,
        "line_end": leaf.end_line + 1,
        "trail": [
            {
                "name": s.name,
                "kind_name": s.kind_name,
                "line_start": s.start_line + 1,
                "line_end": s.end_line + 1,
            }
            for s in trail
        ],
    }


def enclosing_symbol_for_line(source: bytes, rel_path: str, line: int) -> dict[str, Any] | None:
    """Trả ký hiệu CST nhỏ nhất bao quanh dòng 1-based `line` (kèm `trail` từ ngoài vào trong)."""
    if line < 1:
        return None
    lang, tree_symbols, _ = extract_cst_symbols(source, rel_path)
    if lang is None or not tree_symbols:
        return None
    return enclosing_symbol_in_tree(tree_symbols, line)
