"""Trích xuất cấu trúc, import, kế thừa và lời gọi từ một tệp Dart bằng Tree-sitter.

Grammar Dart không có `call_expression`: lời gọi là chuỗi anh em `identifier` + `selector`... + `selector`
chứa `argument_part`. Hàm này chỉ trích xuất; việc nối tham chiếu
thành cạnh nằm ở index/resolver.py.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from functools import lru_cache
from typing import TYPE_CHECKING

from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.indexing.graphify_ids import compute_id_graphify
from nexgraph_engine.storage.store.models import Edge, Node, UnresolvedRef

if TYPE_CHECKING:
    from tree_sitter import Node as TsNode
    from tree_sitter import Parser

WIDGET_BASES = frozenset({"StatelessWidget", "StatefulWidget", "ConsumerWidget", "ConsumerStatefulWidget",
                          "HookWidget", "HookConsumerWidget"})
TEST_CALLS = frozenset({"test", "testWidgets"})
_NOISE_IN_TESTS = frozenset({"test", "testWidgets", "group", "setUp", "tearDown", "setUpAll", "tearDownAll", "expect"})
_MAX_SIGNATURE = 200


@dataclass(frozen=True)
class FileExtraction:
    nodes: list[Node] = field(default_factory=list)
    edges: list[Edge] = field(default_factory=list)
    refs: list[UnresolvedRef] = field(default_factory=list)
    bindings: dict[str, dict[str, str]] = field(default_factory=dict)
    errors: list[tuple[str, str]] = field(default_factory=list)


@lru_cache(maxsize=1)
def _parser() -> Parser:
    import tree_sitter_dart
    from tree_sitter import Language, Parser

    return Parser(Language(tree_sitter_dart.language()))


def _txt(n: TsNode) -> str:
    return n.text.decode("utf-8", "replace")


def _end_line(n: TsNode) -> int:
    row, col = n.end_point
    return row + 1 if col > 0 else max(row, n.start_point[0] + 1)


def _walk(n: TsNode):
    stack = [n]
    while stack:
        x = stack.pop()
        yield x
        stack.extend(reversed(x.children))


def _child(n: TsNode, *types: str) -> TsNode | None:
    return next((c for c in n.children if c.type in types), None)


def _signature_text(start: TsNode, stop_at: TsNode | None, source: bytes) -> str:
    end = stop_at.start_byte if stop_at is not None else start.end_byte
    return re.sub(r"\s+", " ", source[start.start_byte:end].decode("utf-8", "replace")).strip()[:_MAX_SIGNATURE]


def _strip_generics(name: str) -> str:
    while True:
        new = re.sub(r"<[^<>]*>", "", name)
        if new == name:
            return name.strip()
        name = new


_MAX_DOC = 2000


def _clean_doc(raw: str) -> str:
    if raw.startswith("///"):
        return raw[3:].removeprefix(" ").rstrip()
    body = raw.removeprefix("/**").removesuffix("*/")
    return "\n".join(re.sub(r"^\s*\*? ?", "", line).rstrip() for line in body.strip().splitlines()).strip()


def _doc_for(decl: TsNode) -> str | None:
    """Chú thích tài liệu `///` hoặc `/** */` nằm liền kề ngay trước khai báo (chỉ chú thích `//` thường thì không tính)."""
    expected = decl.start_point[0]  # dòng (0-based) mà chú thích phải kết thúc ngay trước
    lines: list[str] = []
    prev = decl.prev_sibling
    while prev is not None:
        if prev.type == "annotation" and prev.end_point[0] + 1 >= expected:
            expected = prev.start_point[0]
        elif prev.type == "documentation_comment" and prev.end_point[0] + 1 == expected:
            lines.append(_clean_doc(_txt(prev)))
            expected = prev.start_point[0]
        else:
            break
        prev = prev.prev_sibling
    doc = "\n".join(reversed(lines)).strip()
    return doc[:_MAX_DOC] or None


def _string_value(n: TsNode) -> str:
    return _txt(n).strip().strip("'\"")


_COLLECTION_TYPES = frozenset({"List", "Iterable", "Set", "Queue"})
_NON_CONCRETE_RETURNS = frozenset({"void", "dynamic", "Object", "Never", "Null", "Future", "FutureOr", "Stream"})


def _unwrap_parens(node: TsNode) -> TsNode:
    cur = node
    while cur.type == "parenthesized_expression":
        inner = next((c for c in cur.children if c.is_named), None)
        if inner is None:
            break
        cur = inner
    return cur


def _find_await_inner(node: TsNode) -> TsNode | None:
    cur = _unwrap_parens(node)
    if cur.type == "await_expression":
        return cur
    if cur.type == "unary_expression":
        aw = _child(cur, "await_expression")
        if aw is not None:
            return aw
    return None


def _type_args_label(arg_part: TsNode) -> str:
    targs = _child(arg_part, "type_arguments")
    if targs is None:
        return ""
    first = _child(targs, "type_identifier")
    return f"<{_txt(first)}>" if first is not None else ""


def _receiver_name(start: TsNode | None) -> str | None:
    """Chuỗi tên người nhận đứng trước `selector` hoặc `cascade_section` (vd `buf`, `a.b`, `svc.getRepo()`, `repos[]`, `getTyped<User>()`)."""
    parts: list[str] = []
    prev = start
    while prev is not None:
        if prev.type == "selector":
            arg_part = _child(prev, "argument_part")
            if arg_part is not None:
                targ_suffix = _type_args_label(arg_part)
                before = prev.prev_sibling
                if before is not None and before.type == "identifier":
                    parts.append(f"{_txt(before)}{targ_suffix}()")
                    break
                if before is not None and before.type == "selector":
                    parts.append(f"{targ_suffix}()")
                    prev = before
                    continue
                return None
            t = _txt(prev).strip()
            if t == "!":
                # Bóc toán tử khẳng định khác null `svc!.save()` → `svc.save()`
                prev = prev.prev_sibling
                continue
            if _child(prev, "unconditional_assignable_selector") is not None and "[" in t:
                parts.append("[]")
                prev = prev.prev_sibling
                continue
            if "[" in t or not t.startswith((".", "?.")):
                return None
            parts.append(t.lstrip("?"))
            prev = prev.prev_sibling
        elif prev.type == "parenthesized_expression":
            aw = _find_await_inner(prev)
            if aw is not None:
                # Ghi nhận rõ tiền tố `await:` để resolver TUYỆT ĐỐI không đoán sai lớp trên biểu thức `await`.
                aw_target = next((c for c in aw.children if c.type == "identifier"), None)
                label = f"{_txt(aw_target)}()" if aw_target is not None else "expr"
                parts.append(f"await:{label}")
                break
            inner = _unwrap_parens(prev)
            if inner.type in ("identifier", "this", "super"):
                parts.append(_txt(inner))
                break
            return None
        elif prev.type in ("const_object_expression", "new_expression"):
            tid = _child(prev, "type_identifier")
            if tid is None:
                return None
            parts.append(f"{_txt(tid)}()")
            break
        elif prev.type in ("identifier", "this", "super"):
            parts.append(_txt(prev))
            break
        else:
            return None
    else:
        return None
    return "".join(reversed(parts))


def _callee_name(sel: TsNode) -> tuple[str, TsNode] | None:
    """Tên người được gọi của một `selector` chứa `argument_part`, và nút đặt bằng chứng. None nếu không xác định."""
    anchor = sel.prev_sibling
    name = _receiver_name(anchor)
    if name is None:
        return None
    return name, anchor if anchor is not None else sel


def _cascade_callee_name(sec: TsNode) -> tuple[str, TsNode] | None:
    """Tên người được gọi của một `cascade_section` dạng `..m(...)` / `?..m(...)` / `..a.m(...)`."""
    csel = _child(sec, "cascade_selector")
    if csel is None:
        return None
    head = _child(csel, "identifier")
    if head is None:
        return None
    suffix = [f".{_txt(head)}"]
    has_args = False
    for child in sec.children:
        if child.start_byte <= csel.start_byte:
            continue
        if child.type == "argument_part":
            has_args = True
            break
        if child.type == "=":
            return None
        if child.type in ("unconditional_assignable_selector", "conditional_assignable_selector", "selector"):
            if _child(child, "argument_part") is not None:
                return None
            t = _txt(child).strip()
            if "[" in t or not t.startswith((".", "?.")):
                return None
            suffix.append(t.lstrip("?"))
        elif child.is_named:
            return None
    if not has_args:
        return None
    prev = sec.prev_sibling
    while prev is not None and prev.type == "cascade_section":
        prev = prev.prev_sibling
    recv = _receiver_name(prev)
    if recv is None:
        return None
    return recv + "".join(suffix), csel


def _first_string_arg(sel: TsNode) -> str | None:
    args = _child(sel.children[0], "arguments") if sel.children else None
    if args is None:
        return None
    first = next((c for c in args.children if c.is_named), None)
    if first is None:
        return None
    lit = first if first.type == "string_literal" else _child(first, "string_literal")
    return _string_value(lit) if lit is not None else None


def _infer_type(expr_nodes: list[TsNode]) -> str | None:
    """Kiểu suy ra từ vế phải dạng `Type(...)`, `const Type(...)` hoặc `await Type(...)`."""
    for i, n in enumerate(expr_nodes):
        if n.type in ("await_expression", "unary_expression", "parenthesized_expression"):
            t = _infer_type(list(n.children))
            if t:
                return t
        if n.type in ("const_object_expression", "new_expression"):
            tid = _child(n, "type_identifier")
            return _txt(tid) if tid is not None else None
        if n.type == "identifier" and _txt(n)[:1].isupper() and i + 1 < len(expr_nodes):
            nxt = expr_nodes[i + 1]
            if nxt.type == "selector" and _child(nxt, "argument_part") is not None:
                return _txt(n)
    return None


def _elem_type_of(parent: TsNode, type_node: TsNode) -> str | None:
    """Trích kiểu phần tử của `List<Repo>` / `Iterable<Repo>` / `Set<Repo>` / `Map<K, V>`."""
    tname = _txt(type_node)
    targs = _child(parent, "type_arguments")
    if targs is None:
        return None
    arg_types = [c for c in targs.children if c.type == "type_identifier"]
    if tname in _COLLECTION_TYPES and len(arg_types) >= 1:
        return _txt(arg_types[0])
    if tname == "Map" and len(arg_types) >= 2:
        return _txt(arg_types[1])
    return None


def _declared_or_inferred(parent: TsNode, name_node: TsNode, after: list[TsNode]) -> str | None:
    t = _child(parent, "type_identifier")
    if t is not None and t.start_byte < name_node.start_byte:
        return _txt(t)
    return _infer_type(after)


def _param_bindings(sig: TsNode) -> dict[str, str]:
    out: dict[str, str] = {}
    plist = _child(sig, "formal_parameter_list")
    if plist is None:
        return out
    for p in _walk(plist):
        if p.type == "formal_parameter":
            t, ident = _child(p, "type_identifier"), [c for c in p.children if c.type == "identifier"]
            if t is not None and ident:
                var_name = _txt(ident[-1])
                out[var_name] = _txt(t)
                elem = _elem_type_of(p, t)
                if elem:
                    out[f"elem:{var_name}"] = elem
    return out


def _local_bindings(body: TsNode) -> dict[str, str]:
    out: dict[str, str] = {}
    for n in _walk(body):
        if n.type == "initialized_variable_definition":
            ident = _child(n, "identifier")
            if ident is None:
                continue
            after = [c for c in n.children if c.start_byte > ident.start_byte]
            t = _declared_or_inferred(n, ident, after)
            if t:
                var_name = _txt(ident)
                out[var_name] = t
                t_node = _child(n, "type_identifier")
                if t_node is not None and t_node.start_byte < ident.start_byte:
                    elem = _elem_type_of(n, t_node)
                    if elem:
                        out[f"elem:{var_name}"] = elem
    return out


def _field_bindings(class_body: TsNode) -> dict[str, str]:
    out: dict[str, str] = {}
    for decl in class_body.children:
        if decl.type != "declaration":
            continue
        lst = _child(decl, "initialized_identifier_list")
        if lst is None:
            continue
        t_node = _child(decl, "type_identifier")
        for init in lst.children:
            if init.type != "initialized_identifier":
                continue
            ident = _child(init, "identifier")
            if ident is None:
                continue
            after = [c for c in init.children if c.start_byte > ident.start_byte]
            t = _declared_or_inferred(decl, ident, after)
            if t:
                var_name = _txt(ident)
                out[var_name] = t
                if t_node is not None and t_node.start_byte < init.start_byte:
                    elem = _elem_type_of(decl, t_node)
                    if elem:
                        out[f"elem:{var_name}"] = elem
    return out


def _callable_return_binding(sig: TsNode, name: str, owner: str | None) -> tuple[str, str] | None:
    """Trích kiểu trả về khai báo của hàm/phương thức/getter/factory để nối chuỗi `a.b().c()` chính xác."""
    if sig.type in ("factory_constructor_signature", "redirecting_factory_constructor_signature") and owner:
        return f"ret:{name}", owner
    if sig.type == "getter_signature":
        ret = _child(sig, "type_identifier")
        if ret is not None and _txt(ret) not in _NON_CONCRETE_RETURNS and _child(sig, "type_arguments") is None:
            return name, _txt(ret)
        return None
    if sig.type == "function_signature":
        ident = _child(sig, "identifier")
        ret = _child(sig, "type_identifier")
        if ident is None or ret is None or ret.start_byte >= ident.start_byte:
            return None
        ret_name = _txt(ret)
        tparams = _child(sig, "type_parameters")
        if tparams is not None:
            tp_names = [
                _txt(tp_id)
                for tp in tparams.children
                if tp.type == "type_parameter" and (tp_id := _child(tp, "type_identifier")) is not None
            ]
            if ret_name in tp_names:
                return f"ret_tparam:{name}", str(tp_names.index(ret_name))
        if ret_name not in _NON_CONCRETE_RETURNS and _child(sig, "type_arguments") is None:
            return f"ret:{name}", ret_name
    return None


_TOP_TYPE_KINDS = {
    "class_definition": NodeKind.CLASS,
    "mixin_declaration": NodeKind.MIXIN,
    "enum_declaration": NodeKind.ENUM,
    "extension_declaration": NodeKind.EXTENSION,
}
_CONSTRUCTOR_SIGS = frozenset({
    "constructor_signature",
    "constant_constructor_signature",
    "factory_constructor_signature",
    "redirecting_factory_constructor_signature",
})
_MEMBER_SIGS = frozenset({"function_signature", "getter_signature", "setter_signature"}) | _CONSTRUCTOR_SIGS
_TOP_CALLABLE_SIGS = frozenset({"function_signature", "getter_signature", "setter_signature"})


class _DartExtractor:
    """Trích xuất AST cho một tệp Dart, chia pha rõ ràng (khai báo, test, lời gọi, lỗi cú pháp)."""

    def __init__(self, rel_path: str, source: bytes, *, is_test: bool) -> None:
        self.rel_path = rel_path
        self.source = source
        self.is_test = is_test
        self.fid = file_node_id(rel_path)
        self.nodes: list[Node] = []
        self.edges: list[Edge] = []
        self.refs: list[UnresolvedRef] = []
        self.bindings: dict[str, dict[str, str]] = {}
        self.scopes: dict[int, str] = {}
        self.used_ids: set[str] = set()
        self.test_ranges: list[tuple[int, int, str]] = []

    def _unique_id(self, qname: str, kind: NodeKind, line: int) -> tuple[str, str]:
        nid = node_id(self.rel_path, qname, kind)
        if nid not in self.used_ids:
            return nid, qname
        at = f"{qname}@{line}"
        resolved_q, suffix_n = at, 1
        nid = node_id(self.rel_path, resolved_q, kind)
        while nid in self.used_ids:
            suffix_n += 1
            resolved_q = f"{at}.{suffix_n}"
            nid = node_id(self.rel_path, resolved_q, kind)
        return nid, resolved_q

    def _add_node(self, kind: NodeKind, qname: str, label: str, n_start: TsNode, n_end: TsNode,
                  sig: str | None, parent_id: str) -> str:
        nid, _ = self._unique_id(qname, kind, n_start.start_point[0] + 1)
        self.used_ids.add(nid)
        self.nodes.append(Node(id=nid, kind=kind, label=label, qualified_name=qname, file=self.rel_path,
                               line_start=n_start.start_point[0] + 1, line_end=_end_line(n_end),
                               is_test=self.is_test, signature=sig, doc=_doc_for(n_start),
                               id_graphify=compute_id_graphify(self.rel_path, qname, kind)))
        self.edges.append(Edge(source=parent_id, target=nid, type=EdgeType.DEFINES))
        return nid

    def _add_ref(self, source_id: str, name: str, type_: EdgeType, at: TsNode) -> None:
        self.refs.append(UnresolvedRef(source=source_id, name=name, type=type_,
                                       line=at.start_point[0] + 1, col=at.start_point[1]))

    def _add_callable(self, owner: str | None, sig_holder: TsNode, sig: TsNode,
                      body: TsNode | None, parent_id: str) -> None:
        if sig.type in _CONSTRUCTOR_SIGS:
            idents: list[TsNode] = []
            for child in sig.children:
                if child.type == "=":
                    break
                if child.type == "identifier":
                    idents.append(child)
            if not idents:
                return
            name = _txt(idents[-1])
        else:
            name_node = _child(sig, "identifier")
            if name_node is None:
                return
            name = _txt(name_node) + ("=" if sig.type == "setter_signature" else "")
        qname = f"{owner}.{name}" if owner else name
        kind = NodeKind.METHOD if owner else NodeKind.FUNCTION
        end_node = body if body is not None else sig_holder
        nid = self._add_node(kind, qname, name, sig_holder, end_node,
                             _signature_text(sig_holder, body, self.source), parent_id)
        ret_binding = _callable_return_binding(sig, name, owner)
        if ret_binding is not None:
            self.bindings.setdefault(parent_id, {})[ret_binding[0]] = ret_binding[1]
        inits = _child(sig_holder, "initializers")
        if inits is not None:
            self.scopes[inits.start_byte] = nid
        if body is not None:
            self.scopes[body.start_byte] = nid
            b = {**_param_bindings(sig), **_local_bindings(body)}
            if b:
                self.bindings[nid] = b
        elif inits is not None:
            pb = _param_bindings(sig)
            if pb:
                self.bindings[nid] = pb
        if sig.type == "redirecting_factory_constructor_signature":
            eq = _child(sig, "=")
            targets = [c for c in sig.children if c.type == "type_identifier"
                       and (eq is None or c.start_byte > eq.start_byte)]
            if targets:
                self._add_ref(nid, ".".join(_txt(t) for t in targets), EdgeType.CALLS, targets[0])

    def _handle_members(self, owner: str, owner_id: str, container: TsNode) -> None:
        kids = container.children
        for i, c in enumerate(kids):
            if c.type == "method_signature":
                sig = next((x for x in c.children if x.type in _MEMBER_SIGS), None)
                body = kids[i + 1] if i + 1 < len(kids) and kids[i + 1].type == "function_body" else None
                if sig is not None:
                    self._add_callable(owner, c, sig, body, owner_id)
            elif c.type == "declaration":
                sig = next((x for x in c.children if x.type in _MEMBER_SIGS), None)
                if sig is not None:  # khai báo trừu tượng, constructor không thân, factory chuyển hướng
                    self._add_callable(owner, c, sig, None, owner_id)

    def _add_type_relations(self, n: TsNode, kind: NodeKind, nid: str, superclass: TsNode | None) -> None:
        if superclass is not None:
            base = _child(superclass, "type_identifier")
            if base is not None:
                self._add_ref(nid, _txt(base), EdgeType.INHERITS, base)
            mixins = _child(superclass, "mixins")
            for m in (mixins.children if mixins is not None else []):
                if m.type == "type_identifier":
                    self._add_ref(nid, f"mixin:{_txt(m)}", EdgeType.INHERITS, m)
        interfaces = _child(n, "interfaces")
        for t in (interfaces.children if interfaces is not None else []):
            if t.type == "type_identifier":
                self._add_ref(nid, _txt(t), EdgeType.IMPLEMENTS, t)
        if kind == NodeKind.MIXIN:
            on = next((c for c in n.children if c.type == "type_identifier"), None)
            if on is not None:
                self._add_ref(nid, f"on:{_txt(on)}", EdgeType.INHERITS, on)

    def _handle_type(self, n: TsNode, kind: NodeKind) -> None:
        ident = _child(n, "identifier")
        body = _child(n, "class_body", "enum_body", "extension_body")
        if kind == NodeKind.EXTENSION:
            target = _child(n, "type_identifier")
            name = _txt(ident) if ident is not None else f"extension on {_txt(target) if target is not None else '?'}"
        elif ident is not None:
            name = _txt(ident)
        else:
            return
        superclass = _child(n, "superclass")
        if kind == NodeKind.CLASS and superclass is not None:
            base = _child(superclass, "type_identifier")
            if base is not None and _txt(base) in WIDGET_BASES:
                kind = NodeKind.WIDGET
        nid = self._add_node(kind, name, name, n, n, _signature_text(n, body, self.source), self.fid)
        if body is not None:
            fb = _field_bindings(body) if body.type == "class_body" else {}
            if fb:
                self.bindings[nid] = fb
            self._handle_members(name, nid, body)
        self._add_type_relations(n, kind, nid, superclass)

    def _handle_directive(self, n: TsNode) -> None:
        kind_prefix = ""
        directive = _child(n, "library_import", "library_export") or n
        if directive.type == "library_export":
            kind_prefix = "export:"
        elif n.type in ("part_directive", "part_of_directive"):
            kind_prefix = "part:"
        lit = next((x for x in _walk(directive) if x.type == "string_literal"), None)
        if lit is not None:
            uri = _string_value(lit)
            self._add_ref(self.fid, kind_prefix + uri, EdgeType.IMPORTS, n)
            if n.type == "part_directive" and uri.endswith(".g.dart"):
                self.bindings.setdefault(self.fid, {})["part_g_dart"] = "1"

    def _collect_top_level(self, root: TsNode) -> None:
        top = root.children
        for i, n in enumerate(top):
            if n.type in _TOP_TYPE_KINDS:
                self._handle_type(n, _TOP_TYPE_KINDS[n.type])
            elif n.type in _TOP_CALLABLE_SIGS:
                body = top[i + 1] if i + 1 < len(top) and top[i + 1].type == "function_body" else None
                self._add_callable(None, n, n, body, self.fid)
            elif n.type in ("import_or_export", "part_directive", "part_of_directive"):
                self._handle_directive(n)

    def _collect_tests(self, root: TsNode) -> None:
        if not self.is_test:
            return
        for sel in (x for x in _walk(root) if x.type == "selector" and _child(x, "argument_part") is not None):
            called = _callee_name(sel)
            if called is None or called[0] not in TEST_CALLS:
                continue
            desc = _first_string_arg(sel)
            base = sel.prev_sibling
            while base is not None and base.prev_sibling is not None:
                base = base.prev_sibling
            if desc is None or base is None:
                continue
            nid, qname = self._unique_id(desc, NodeKind.TEST, base.start_point[0] + 1)
            self.nodes.append(Node(id=nid, kind=NodeKind.TEST, label=desc,
                                   qualified_name=qname, file=self.rel_path,
                                   line_start=base.start_point[0] + 1, line_end=_end_line(sel), is_test=True,
                                   id_graphify=compute_id_graphify(self.rel_path, qname, NodeKind.TEST)))
            self.used_ids.add(nid)
            self.edges.append(Edge(source=self.fid, target=self.nodes[-1].id, type=EdgeType.DEFINES))
            self.test_ranges.append((base.start_byte, sel.end_byte, self.nodes[-1].id))

    def _owner_of(self, at: TsNode, own_range: tuple[int, int]) -> str | None:
        inner = [r for r in self.test_ranges
                 if r[0] <= at.start_byte and at.end_byte <= r[1] and (r[0], r[1]) != own_range]
        if inner:
            return min(inner, key=lambda r: r[1] - r[0])[2]
        p = at.parent
        while p is not None:
            if p.type in ("function_body", "initializers") and p.start_byte in self.scopes:
                return self.scopes[p.start_byte]
            p = p.parent
        return None

    def _call_target(self, n: TsNode) -> tuple[str, TsNode, tuple[int, int]] | None:
        if n.type == "selector" and _child(n, "argument_part") is not None:
            called = _callee_name(n)
            if called is None:
                return None
            name, at = called
            first = n.prev_sibling
            while first is not None and first.prev_sibling is not None:
                first = first.prev_sibling
            own = (first.start_byte if first is not None else n.start_byte, n.end_byte)
            return name, at, own
        if n.type == "cascade_section":
            called = _cascade_callee_name(n)
            if called is None:
                return None
            name, at = called
            return name, at, (n.start_byte, n.end_byte)
        if n.type in ("const_object_expression", "new_expression"):
            tid = _child(n, "type_identifier")
            args = _child(n, "arguments")
            if tid is None or args is None:
                return None
            name = _strip_generics(self.source[tid.start_byte:args.start_byte].decode("utf-8", "replace")).replace(" ", "")
            return name, n, (n.start_byte, n.end_byte)
        return None

    def _collect_calls(self, root: TsNode) -> None:
        for n in _walk(root):
            target = self._call_target(n)
            if target is None:
                continue
            name, at, own = target
            if self.is_test and name in _NOISE_IN_TESTS:
                continue
            src = self._owner_of(n, own)
            if src is not None:
                self._add_ref(src, name, EdgeType.CALLS, at)

    def run(self, parser: Parser | None = None) -> FileExtraction:
        root = (parser if parser is not None else _parser()).parse(self.source).root_node
        self._collect_top_level(root)
        self._collect_tests(root)
        self._collect_calls(root)
        errors: list[tuple[str, str]] = []
        if root.has_error:
            bad = next((x for x in _walk(root) if x.type == "ERROR" or x.is_missing), None)
            error_line = (bad.start_point[0] + 1) if bad is not None else None
            where = f"dòng {error_line}" if error_line is not None else "không rõ vị trí"
            msg = f"Cú pháp lỗi tại {where}"
            if self.nodes:
                detail = json.dumps({
                    "error_line": error_line,
                    "symbols_extracted": len(self.nodes),
                    "language": "dart",
                    "phase": "ast",
                    "message": msg,
                }, ensure_ascii=False)
                errors.append(("parse_partial", detail))
            else:
                errors.append(("parse_unusable", msg))
        return FileExtraction(nodes=self.nodes, edges=self.edges, refs=self.refs,
                              bindings=self.bindings, errors=errors)


def extract_dart(rel_path: str, source: bytes, *, is_test: bool) -> FileExtraction:
    if source.startswith(b"\xef\xbb\xbf"):
        source = source[3:]
    try:
        parser = _parser()
    except (ImportError, OSError) as exc:
        return FileExtraction(
            errors=[
                (
                    "extract",
                    f"Không nạp được bộ phân tích Dart (bị chính sách hệ điều hành chặn hoặc thiếu thư viện): {exc}",
                )
            ]
        )
    return _DartExtractor(rel_path, source, is_test=is_test).run(parser)
