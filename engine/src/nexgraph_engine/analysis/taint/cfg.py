"""Xây dựng đồ thị luồng điều khiển (CFG), cây dominator/post-dominator và lát cắt hai chiều (G028 F02).

Phân tích AST Tree-sitter theo phạm vi từ vựng (scope-aware) để không trộn hai biến trùng tên
ở các block khác nhau, tách khối cơ bản tại câu lệnh điều kiện/nhảy/thoát/vòng lặp, dựng CFG có
đỉnh `ENTRY` và `EXIT` duy nhất, tính `idom` / `ipdom` bằng thuật toán Cooper-Harvey-Kennedy,
suy ra phụ thuộc điều khiển và lát cắt `backward` / `forward` / `both` quanh neo `file:line:col`.
"""
from __future__ import annotations

from collections import deque
from collections.abc import Iterable
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Any

import tree_sitter

from nexgraph_engine.analysis.policy import SourcePolicy, safe_project_path
from nexgraph_engine.core.paths import UnsafeProjectPathError, read_contained_text
from nexgraph_engine.indexing.ts_runtime import language_for_path, parse_bytes

SUPPORTED_TAINT_LANGUAGES = frozenset({"python", "typescript", "tsx", "javascript", "jsx"})

_JS_TS_LANGS = frozenset({"typescript", "tsx", "javascript", "jsx"})
_LITERAL_NODE_TYPES = {
    "string": "string",
    "string_literal": "string",
    "template_string": "string",
    "number": "number",
    "integer": "number",
    "float": "number",
    "true": "boolean",
    "false": "boolean",
    "null": "null",
    "none": "null",
    "undefined": "null",
}
_BUILTIN_SAFE_CALLEES = frozenset({
    "len", "str", "int", "float", "bool", "list", "dict", "set", "tuple", "range",
    "print", "enumerate", "zip", "min", "max", "sum", "any", "all", "sorted", "reversed",
    "isinstance", "issubclass", "hasattr", "type", "object",
    "parseInt", "parseFloat", "Number", "String", "Boolean", "Array", "Object",
    "Math.max", "Math.min", "Math.floor", "Math.ceil", "Math.round",
    "console.log", "console.info", "console.warn", "console.error",
})


@dataclass(frozen=True)
class VarAccess:
    """Tham chiếu tới một biến hoặc đường dẫn thuộc tính gắn với binding phạm vi cụ thể."""

    binding_id: str
    name: str
    property_path: tuple[str, ...]
    line: int
    col: int
    end_col: int
    scope_id: str
    type_hint: str | None = None
    is_member: bool = False

    @property
    def full_path(self) -> str:
        if not self.property_path:
            return self.name
        return f"{self.name}.{'.'.join(self.property_path)}"


@dataclass(frozen=True)
class CallExpr:
    """Một biểu thức gọi hàm hoặc phương thức trong AST."""

    callee_name: str
    full_name: str
    receiver: VarAccess | None
    args: tuple[ExprNode, ...]
    line: int
    col: int
    end_col: int
    receiver_expr: ExprNode | None = None


@dataclass(frozen=True)
class ExprNode:
    """Biểu diễn biểu thức rút gọn phục vụ phân tích hằng, biến, lời gọi và thuộc tính."""

    kind: str  # 'var' | 'literal' | 'call' | 'composite' | 'object' | 'array' | 'unknown'
    line: int
    col: int
    end_col: int
    literal_type: str | None = None
    var: VarAccess | None = None
    call: CallExpr | None = None
    children: tuple[ExprNode, ...] = ()
    object_fields: tuple[tuple[str, ExprNode], ...] = ()
    type_hint: str | None = None

    @property
    def is_constant(self) -> bool:
        if self.kind == "literal":
            return True
        if self.kind in ("var", "call", "unknown"):
            return False
        if self.kind == "object":
            return all(val.is_constant for _, val in self.object_fields)
        return all(ch.is_constant for ch in self.children)

    def collect_reads(self) -> list[VarAccess]:
        out: list[VarAccess] = []
        if self.var is not None:
            out.append(self.var)
        if self.call is not None:
            if self.call.receiver is not None:
                out.append(self.call.receiver)
            elif self.call.receiver_expr is not None:
                out.extend(self.call.receiver_expr.collect_reads())
            for arg in self.call.args:
                out.extend(arg.collect_reads())
        for _, val in self.object_fields:
            out.extend(val.collect_reads())
        for ch in self.children:
            out.extend(ch.collect_reads())
        return out

    def collect_calls(self) -> list[CallExpr]:
        out: list[CallExpr] = []
        if self.call is not None:
            if self.call.receiver_expr is not None:
                out.extend(self.call.receiver_expr.collect_calls())
            for arg in self.call.args:
                out.extend(arg.collect_calls())
            out.append(self.call)
        for _, val in self.object_fields:
            out.extend(val.collect_calls())
        for ch in self.children:
            out.extend(ch.collect_calls())
        return out


@dataclass
class StmtIR:
    """Một câu lệnh trung gian trong khối cơ bản CFG."""

    stmt_id: str
    kind: str  # 'assign' | 'call' | 'return' | 'throw' | 'branch_cond' | 'loop_cond' | 'try' | 'catch' | 'noop'
    line: int
    end_line: int
    col: int
    text: str
    target: VarAccess | None = None
    is_declaration: bool = False
    rhs: ExprNode | None = None
    reads: tuple[VarAccess, ...] = ()
    calls: tuple[CallExpr, ...] = ()
    declared_type: str | None = None


@dataclass
class BasicBlock:
    """Một khối cơ bản trong CFG."""

    id: str
    label: str
    kind: str  # 'entry' | 'block' | 'branch' | 'loop' | 'return' | 'exit'
    file: str
    line_start: int
    line_end: int
    stmts: list[StmtIR] = field(default_factory=list)


@dataclass(frozen=True)
class CfgEdge:
    """Cạnh điều khiển có hướng giữa hai khối cơ bản."""

    src: str
    dst: str
    kind: str  # 'unconditional' | 'true' | 'false' | 'loop_back' | 'return' | 'exception'
    condition: str | None = None


@dataclass
class FunctionUnit:
    """CFG, cây dominator/post-dominator và bảng phạm vi cho một hàm hoặc mức module."""

    name: str
    qualified_name: str
    file: str
    language: str
    line_start: int
    line_end: int
    params: list[VarAccess]
    blocks: dict[str, BasicBlock]
    edges: list[CfgEdge]
    entry_id: str
    exit_id: str
    idom: dict[str, str | None]
    ipdom: dict[str, str | None]
    control_deps: dict[str, list[tuple[str, str, int, str]]]
    has_parse_error: bool
    scopes: list[dict[str, Any]]
    var_types: dict[str, str]
    partial_cfg: bool = False
    missing_reason: str | None = None


def normalize_rel_path(rel_path: str) -> str:
    cleaned = (rel_path or "").strip().replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    pure = PurePosixPath(cleaned)
    if not cleaned or pure.is_absolute() or ".." in pure.parts:
        raise ValueError(f"Đường dẫn tệp không hợp lệ: {rel_path!r}")
    return cleaned


def load_project_file_text(
    root: Path,
    rel_path: str,
    *,
    source_policy: SourcePolicy | None = None,
    text_overrides: dict[str, str] | None = None,
) -> str:
    """Đọc tệp nguồn dự án qua `SourcePolicy` (hoặc `read_contained_text` khi không có policy)."""
    norm = normalize_rel_path(rel_path)
    if source_policy is not None:
        if not source_policy.allows(norm):
            raise PermissionError(f"Nguồn bị chặn bởi chính sách truy cập: {norm}")
        if text_overrides and norm in text_overrides:
            return text_overrides[norm]
        resolved = source_policy.resolve(norm)
        raw = source_policy.read(norm, resolved)
        text = raw.decode("utf-8", errors="replace")
        return text[1:] if text.startswith("\ufeff") else text

    safe_project_path(root, norm)
    if text_overrides and norm in text_overrides:
        return text_overrides[norm]
    try:
        _, text = read_contained_text(root, norm)
    except UnsafeProjectPathError as exc:
        raise ValueError(str(exc)) from exc
    return text


def normalize_type_name(raw: str | None) -> str | None:
    if not raw:
        return None
    cleaned = raw.strip().lstrip(":").strip().lower()
    if not cleaned:
        return None
    if cleaned in ("str", "string", "char"):
        return "string"
    if cleaned in ("int", "float", "number", "double", "bigint", "decimal"):
        return "number"
    if cleaned in ("bool", "boolean"):
        return "boolean"
    if cleaned in ("dict", "object", "record") or cleaned.startswith(("record<", "{")):
        return "object"
    if cleaned in ("list", "array") or cleaned.endswith("[]") or cleaned.startswith(("array<", "list[")):
        return "array"
    return cleaned.split("<", 1)[0].split("[", 1)[0].strip()


def _node_text(src: bytes, node: tree_sitter.Node | None) -> str:
    if node is None:
        return ""
    return src[node.start_byte:node.end_byte].decode("utf-8", errors="replace")


class _LexicalScopeResolver:
    """Quản lý phạm vi từ vựng theo khối/hàm để phân biệt biến trùng tên khác scope."""

    def __init__(self, lang: str) -> None:
        self.lang = lang
        self._counter = 0
        self._scopes: dict[str, dict[str, str]] = {}
        self._parent: dict[str, str | None] = {}
        self._fn_scope: dict[str, str] = {}
        self._types: dict[str, str] = {}
        self.scope_records: list[dict[str, Any]] = []
        self.stack: list[str] = []

    def push_scope(self, *, is_function: bool = False) -> str:
        sid = f"scope:{self._counter}"
        self._counter += 1
        parent = self.stack[-1] if self.stack else None
        self._scopes[sid] = {}
        self._parent[sid] = parent
        if is_function or parent is None:
            self._fn_scope[sid] = sid
        else:
            self._fn_scope[sid] = self._fn_scope[parent]
        self.stack.append(sid)
        return sid

    def pop_scope(self) -> None:
        if len(self.stack) > 1:
            self.stack.pop()

    @property
    def current_scope(self) -> str:
        return self.stack[-1]

    def declare(
        self,
        name: str,
        *,
        kind: str = "variable",
        hoist_to_function: bool = False,
        type_hint: str | None = None,
    ) -> str:
        target_sid = self._fn_scope[self.current_scope] if hoist_to_function else self.current_scope
        existing = self._scopes[target_sid].get(name)
        if existing is not None:
            if type_hint and existing not in self._types:
                self._types[existing] = type_hint
            return existing
        binding_id = f"{target_sid}:{name}"
        self._scopes[target_sid][name] = binding_id
        norm_t = normalize_type_name(type_hint)
        if norm_t:
            self._types[binding_id] = norm_t
        self.scope_records.append({
            "binding_id": binding_id,
            "name": name,
            "kind": kind,
            "scope_id": target_sid,
            "parent_scope_id": self._parent[target_sid],
            "type": norm_t,
        })
        return binding_id

    def resolve(self, name: str) -> tuple[str, str]:
        sid: str | None = self.current_scope
        while sid is not None:
            found = self._scopes.get(sid, {}).get(name)
            if found is not None:
                return found, sid
            sid = self._parent.get(sid)
        # Chưa khai báo tường minh (vd Python gán lần đầu hoặc biến toàn cục): neo ở scope hàm/module.
        anchor_sid = self._fn_scope[self.current_scope]
        return f"{anchor_sid}:{name}", anchor_sid

    def resolve_or_bind_assignment(self, name: str, *, is_decl: bool, hoist: bool = False, type_hint: str | None = None) -> tuple[str, str]:
        if is_decl:
            bid = self.declare(name, hoist_to_function=hoist, type_hint=type_hint)
            return bid, bid.rsplit(":", 1)[0]
        sid: str | None = self.current_scope
        while sid is not None:
            found = self._scopes.get(sid, {}).get(name)
            if found is not None:
                return found, sid
            sid = self._parent.get(sid)
        bid = self.declare(name, hoist_to_function=True, type_hint=type_hint)
        return bid, bid.rsplit(":", 1)[0]

    def type_of(self, binding_id: str) -> str | None:
        return self._types.get(binding_id)


def _extract_member_chain(node: tree_sitter.Node, src: bytes) -> tuple[tree_sitter.Node, list[str]] | None:
    parts: list[str] = []
    cur = node
    while cur.type in ("member_expression", "subscript_expression", "attribute"):
        if cur.type == "member_expression":
            obj = cur.child_by_field_name("object")
            prop = cur.child_by_field_name("property")
        elif cur.type == "attribute":
            obj = cur.child_by_field_name("object")
            prop = cur.child_by_field_name("attribute")
        else:
            obj = cur.child_by_field_name("value") or cur.child_by_field_name("object")
            prop = cur.child_by_field_name("index") or cur.child_by_field_name("subscript")
        if obj is None or prop is None:
            return None
        prop_txt = _node_text(src, prop).strip().strip("'\"")
        if prop_txt:
            parts.append(prop_txt)
        cur = obj
    if cur.type in ("identifier", "this", "self", "super"):
        parts.reverse()
        return cur, parts
    return None


def _extract_string_interpolations(
    node: tree_sitter.Node,
    src: bytes,
    resolver: _LexicalScopeResolver,
) -> list[ExprNode]:
    """Trích các biểu thức nội suy trong template literal JS/TS (`${expr}`) và f-string Python (`{expr}`)."""
    out: list[ExprNode] = []
    for ch in node.named_children:
        ctype = ch.type
        if ctype == "template_substitution":
            for sub in ch.named_children:
                if sub.type != "comment":
                    out.append(_expr_from_ast(sub, src, resolver))
        elif ctype == "interpolation":
            expr_ch = ch.child_by_field_name("expression")
            if expr_ch is not None:
                out.append(_expr_from_ast(expr_ch, src, resolver))
            else:
                for sub in ch.named_children:
                    if sub.type not in ("format_specifier", "type_conversion", "comment"):
                        out.append(_expr_from_ast(sub, src, resolver))
            fmt = ch.child_by_field_name("format_specifier")
            if fmt is not None:
                out.extend(_extract_string_interpolations(fmt, src, resolver))
        elif ctype in ("string", "template_string", "concatenated_string", "format_specifier"):
            out.extend(_extract_string_interpolations(ch, src, resolver))
    return out


def _expr_from_ast(
    node: tree_sitter.Node | None,
    src: bytes,
    resolver: _LexicalScopeResolver,
) -> ExprNode:
    if node is None:
        return ExprNode(kind="unknown", line=1, col=0, end_col=0)
    line = node.start_point[0] + 1
    col = node.start_point[1]
    end_col = node.end_point[1]
    ntype = node.type

    if ntype in ("parenthesized_expression", "non_null_expression", "as_expression", "type_assertion", "await_expression", "await"):
        inner = next((c for c in node.named_children if c.type not in ("type_annotation", "type")), None)
        if inner is not None:
            return _expr_from_ast(inner, src, resolver)

    if ntype in ("template_string", "string", "concatenated_string"):
        interpolations = _extract_string_interpolations(node, src, resolver)
        if interpolations:
            return ExprNode(
                kind="composite",
                line=line,
                col=col,
                end_col=end_col,
                children=tuple(interpolations),
                type_hint="string",
            )

    if ntype in _LITERAL_NODE_TYPES:
        return ExprNode(
            kind="literal",
            line=line,
            col=col,
            end_col=end_col,
            literal_type=_LITERAL_NODE_TYPES[ntype],
            type_hint=_LITERAL_NODE_TYPES[ntype],
        )

    if ntype in ("identifier", "this"):
        name = _node_text(src, node).strip()
        bid, sid = resolver.resolve(name)
        t_hint = resolver.type_of(bid)
        return ExprNode(
            kind="var",
            line=line,
            col=col,
            end_col=end_col,
            var=VarAccess(bid, name, (), line, col, end_col, sid, type_hint=t_hint),
            type_hint=t_hint,
        )

    if ntype in ("member_expression", "attribute"):
        chain = _extract_member_chain(node, src)
        if chain is not None:
            base_node, props = chain
            base_name = _node_text(src, base_node).strip()
            bid, sid = resolver.resolve(base_name)
            return ExprNode(
                kind="var",
                line=line,
                col=col,
                end_col=end_col,
                var=VarAccess(bid, base_name, tuple(props), line, col, end_col, sid, is_member=True),
            )

    if ntype in ("call_expression", "call", "new_expression"):
        call_ir = _call_from_ast(node, src, resolver)
        return ExprNode(
            kind="call",
            line=line,
            col=col,
            end_col=end_col,
            call=call_ir,
        )

    if ntype in ("object", "dictionary"):
        fields: list[tuple[str, ExprNode]] = []
        for ch in node.named_children:
            if ch.type == "pair":
                key_n = ch.child_by_field_name("key")
                val_n = ch.child_by_field_name("value")
                ktxt = _node_text(src, key_n).strip().strip("'\"")
                if ktxt and val_n is not None:
                    fields.append((ktxt, _expr_from_ast(val_n, src, resolver)))
            elif ch.type == "shorthand_property_identifier":
                ktxt = _node_text(src, ch).strip()
                if ktxt:
                    fields.append((ktxt, _expr_from_ast(ch, src, resolver)))
        return ExprNode(kind="object", line=line, col=col, end_col=end_col, object_fields=tuple(fields), type_hint="object")

    if ntype in ("array", "list", "tuple"):
        items = tuple(_expr_from_ast(c, src, resolver) for c in node.named_children)
        return ExprNode(kind="array", line=line, col=col, end_col=end_col, children=items, type_hint="array")

    sub_exprs = tuple(_expr_from_ast(c, src, resolver) for c in node.named_children)
    if sub_exprs:
        return ExprNode(kind="composite", line=line, col=col, end_col=end_col, children=sub_exprs)
    return ExprNode(kind="literal", line=line, col=col, end_col=end_col, literal_type="unknown")


def _call_from_ast(
    node: tree_sitter.Node,
    src: bytes,
    resolver: _LexicalScopeResolver,
) -> CallExpr:
    fn_node = node.child_by_field_name("function") or node.child_by_field_name("constructor")
    args_node = node.child_by_field_name("arguments")
    receiver: VarAccess | None = None
    receiver_expr: ExprNode | None = None
    callee_name = ""
    full_name = ""

    if fn_node is not None:
        if fn_node.type in ("member_expression", "attribute"):
            chain = _extract_member_chain(fn_node, src)
            if chain is not None and chain[1]:
                base_node, props = chain
                base_name = _node_text(src, base_node).strip()
                bid, sid = resolver.resolve(base_name)
                receiver = VarAccess(
                    bid,
                    base_name,
                    tuple(props[:-1]),
                    base_node.start_point[0] + 1,
                    base_node.start_point[1],
                    base_node.end_point[1],
                    sid,
                    type_hint=resolver.type_of(bid),
                    is_member=len(props) > 1,
                )
                callee_name = props[-1]
                full_name = f"{base_name}.{'.'.join(props)}"
            else:
                obj_node = fn_node.child_by_field_name("object")
                if obj_node is not None:
                    receiver_expr = _expr_from_ast(obj_node, src, resolver)
                prop = fn_node.child_by_field_name("property") or fn_node.child_by_field_name("attribute")
                callee_name = _node_text(src, prop).strip() if prop is not None else _node_text(src, fn_node).strip()
                full_name = _node_text(src, fn_node).strip()
        else:
            callee_name = _node_text(src, fn_node).strip()
            full_name = callee_name

    parsed_args: list[ExprNode] = []
    if args_node is not None:
        for ch in args_node.named_children:
            if ch.type == "comment":
                continue
            parsed_args.append(_expr_from_ast(ch, src, resolver))

    return CallExpr(
        callee_name=callee_name,
        full_name=full_name,
        receiver=receiver,
        args=tuple(parsed_args),
        line=node.start_point[0] + 1,
        col=node.start_point[1],
        end_col=node.end_point[1],
        receiver_expr=receiver_expr,
    )


def _var_target_from_lhs(
    left: tree_sitter.Node | None,
    src: bytes,
    resolver: _LexicalScopeResolver,
    *,
    is_decl: bool,
    hoist: bool = False,
    type_hint: str | None = None,
) -> VarAccess | None:
    if left is None:
        return None
    if left.type == "identifier":
        name = _node_text(src, left).strip()
        if not name:
            return None
        bid, sid = resolver.resolve_or_bind_assignment(name, is_decl=is_decl, hoist=hoist, type_hint=type_hint)
        return VarAccess(
            bid, name, (), left.start_point[0] + 1, left.start_point[1], left.end_point[1], sid, type_hint=normalize_type_name(type_hint),
        )
    if left.type in ("member_expression", "attribute"):
        chain = _extract_member_chain(left, src)
        if chain is not None:
            base_node, props = chain
            base_name = _node_text(src, base_node).strip()
            bid, sid = resolver.resolve(base_name)
            return VarAccess(
                bid, base_name, tuple(props), left.start_point[0] + 1, left.start_point[1], left.end_point[1], sid, is_member=True,
            )
    return None


def _extract_param_accesses(
    fn_node: tree_sitter.Node,
    src: bytes,
    resolver: _LexicalScopeResolver,
) -> list[VarAccess]:
    params_node = fn_node.child_by_field_name("parameters") or fn_node.child_by_field_name("formal_parameters")
    if params_node is None:
        single = fn_node.child_by_field_name("parameter")
        if single is not None and single.type == "identifier":
            name = _node_text(src, single).strip()
            bid = resolver.declare(name, kind="parameter")
            return [VarAccess(bid, name, (), single.start_point[0] + 1, single.start_point[1], single.end_point[1], resolver.current_scope)]
        return []

    out: list[VarAccess] = []
    for ch in params_node.named_children:
        ident: tree_sitter.Node | None = None
        type_text: str | None = None
        if ch.type == "identifier":
            ident = ch
        elif ch.type in ("required_parameter", "optional_parameter", "rest_pattern", "typed_parameter", "default_parameter", "typed_default_parameter"):
            ident = ch.child_by_field_name("pattern") or ch.child_by_field_name("name")
            if ident is None:
                ident = next((sub for sub in ch.named_children if sub.type == "identifier"), None)
            t_node = ch.child_by_field_name("type")
            if t_node is not None:
                type_text = _node_text(src, t_node)
        if ident is not None and ident.type == "identifier":
            name = _node_text(src, ident).strip()
            if name:
                bid = resolver.declare(name, kind="parameter", type_hint=type_text)
                out.append(
                    VarAccess(
                        bid,
                        name,
                        (),
                        ident.start_point[0] + 1,
                        ident.start_point[1],
                        ident.end_point[1],
                        resolver.current_scope,
                        type_hint=normalize_type_name(type_text),
                    )
                )
    return out


class _CfgBuilder:
    """Dựng CFG cho một thân hàm/module từ cây AST Tree-sitter."""

    def __init__(self, file: str, lang: str, src: bytes, resolver: _LexicalScopeResolver) -> None:
        self.file = file
        self.lang = lang
        self.src = src
        self.resolver = resolver
        self.blocks: dict[str, BasicBlock] = {}
        self.edges: list[CfgEdge] = []
        self._blk_seq = 0
        self._stmt_seq = 0
        self._loop_stack: list[tuple[str, str]] = []  # (continue_target, break_target)

    def new_block(self, kind: str, label: str, line_start: int, line_end: int | None = None) -> BasicBlock:
        bid = f"b{self._blk_seq}"
        self._blk_seq += 1
        blk = BasicBlock(
            id=bid,
            label=label,
            kind=kind,
            file=self.file,
            line_start=line_start,
            line_end=line_end if line_end is not None else line_start,
        )
        self.blocks[bid] = blk
        return blk

    def add_edge(self, src: str, dst: str, kind: str = "unconditional", condition: str | None = None) -> None:
        self.edges.append(CfgEdge(src=src, dst=dst, kind=kind, condition=condition))

    def _next_stmt_id(self) -> str:
        sid = f"s{self._stmt_seq}"
        self._stmt_seq += 1
        return sid

    def _append_stmt(self, blk: BasicBlock, stmt: StmtIR) -> None:
        blk.stmts.append(stmt)
        if blk.stmts and blk.line_start == 0:
            blk.line_start = stmt.line
        else:
            blk.line_start = min(blk.line_start, stmt.line) if blk.line_start > 0 else stmt.line
        blk.line_end = max(blk.line_end, stmt.end_line)

    def _make_simple_stmts(self, node: tree_sitter.Node) -> list[StmtIR]:
        ntype = node.type
        line = node.start_point[0] + 1
        end_line = node.end_point[0] + 1
        col = node.start_point[1]
        raw_txt = _node_text(self.src, node).strip()

        if ntype in ("lexical_declaration", "variable_declaration"):
            hoist = ntype == "variable_declaration" or _node_text(self.src, node).lstrip().startswith("var ")
            stmts: list[StmtIR] = []
            for ch in node.named_children:
                if ch.type == "variable_declarator":
                    name_n = ch.child_by_field_name("name")
                    val_n = ch.child_by_field_name("value")
                    t_node = ch.child_by_field_name("type")
                    t_hint = _node_text(self.src, t_node) if t_node is not None else None
                    rhs = _expr_from_ast(val_n, self.src, self.resolver) if val_n is not None else None
                    target = _var_target_from_lhs(
                        name_n, self.src, self.resolver, is_decl=True, hoist=hoist, type_hint=t_hint,
                    )
                    reads = tuple(rhs.collect_reads()) if rhs is not None else ()
                    calls = tuple(rhs.collect_calls()) if rhs is not None else ()
                    stmts.append(
                        StmtIR(
                            stmt_id=self._next_stmt_id(),
                            kind="assign",
                            line=ch.start_point[0] + 1,
                            end_line=ch.end_point[0] + 1,
                            col=ch.start_point[1],
                            text=_node_text(self.src, ch).strip(),
                            target=target,
                            is_declaration=True,
                            rhs=rhs,
                            reads=reads,
                            calls=calls,
                            declared_type=normalize_type_name(t_hint),
                        )
                    )
            return stmts

        if ntype == "expression_statement":
            inner = next((c for c in node.named_children if c.type != "comment"), None)
            if inner is not None:
                return self._make_simple_stmts(inner)
            return []

        if ntype in ("assignment", "assignment_expression", "augmented_assignment", "augmented_assignment_expression"):
            left = node.child_by_field_name("left")
            right = node.child_by_field_name("right")
            t_node = node.child_by_field_name("type")
            t_hint = _node_text(self.src, t_node) if t_node is not None else None
            rhs = _expr_from_ast(right, self.src, self.resolver)
            target = _var_target_from_lhs(left, self.src, self.resolver, is_decl=False, type_hint=t_hint)
            read_list = list(rhs.collect_reads())
            if "augmented" in ntype and target is not None:
                read_list.insert(0, target)
            calls = tuple(rhs.collect_calls())
            return [
                StmtIR(
                    stmt_id=self._next_stmt_id(),
                    kind="assign",
                    line=line,
                    end_line=end_line,
                    col=col,
                    text=raw_txt,
                    target=target,
                    is_declaration=False,
                    rhs=rhs,
                    reads=tuple(read_list),
                    calls=calls,
                    declared_type=normalize_type_name(t_hint),
                )
            ]

        if ntype in ("return_statement", "throw_statement", "raise_statement"):
            val_n = next((c for c in node.named_children if c.type != "comment"), None)
            rhs = _expr_from_ast(val_n, self.src, self.resolver) if val_n is not None else None
            reads = tuple(rhs.collect_reads()) if rhs is not None else ()
            calls = tuple(rhs.collect_calls()) if rhs is not None else ()
            return [
                StmtIR(
                    stmt_id=self._next_stmt_id(),
                    kind="return" if ntype == "return_statement" else "throw",
                    line=line,
                    end_line=end_line,
                    col=col,
                    text=raw_txt,
                    rhs=rhs,
                    reads=reads,
                    calls=calls,
                )
            ]

        expr = _expr_from_ast(node, self.src, self.resolver)
        reads = tuple(expr.collect_reads())
        calls = tuple(expr.collect_calls())
        kind = "call" if calls else "noop"
        return [
            StmtIR(
                stmt_id=self._next_stmt_id(),
                kind=kind,
                line=line,
                end_line=end_line,
                col=col,
                text=raw_txt,
                rhs=expr,
                reads=reads,
                calls=calls,
            )
        ]

    def build_sequence(
        self,
        nodes: list[tree_sitter.Node],
        cur_blk: BasicBlock,
        exit_id: str,
        *,
        new_block_scope: bool = False,
    ) -> BasicBlock | None:
        if new_block_scope:
            self.resolver.push_scope(is_function=False)
        try:
            active: BasicBlock | None = cur_blk
            for stmt_node in nodes:
                if active is None:
                    break
                if not stmt_node.is_named or stmt_node.type in ("comment", "function_declaration", "function_definition", "class_declaration", "class_definition"):
                    continue
                active = self._build_stmt_node(stmt_node, active, exit_id)
            return active
        finally:
            if new_block_scope:
                self.resolver.pop_scope()

    def _build_stmt_node(self, node: tree_sitter.Node, cur_blk: BasicBlock, exit_id: str) -> BasicBlock | None:
        ntype = node.type
        if ntype in ("statement_block", "block"):
            return self.build_sequence(
                list(node.named_children),
                cur_blk,
                exit_id,
                new_block_scope=self.lang in _JS_TS_LANGS,
            )
        if ntype == "if_statement":
            return self._build_if(node, cur_blk, exit_id)
        if ntype in ("while_statement", "for_statement", "for_in_statement"):
            return self._build_loop(node, cur_blk, exit_id)
        if ntype == "try_statement":
            return self._build_try(node, cur_blk, exit_id)
        if ntype == "with_statement":
            body_n = node.child_by_field_name("body")
            return self._build_branch_body(body_n, cur_blk, exit_id) if body_n is not None else cur_blk
        if ntype == "break_statement" and self._loop_stack:
            self.add_edge(cur_blk.id, self._loop_stack[-1][1], "unconditional")
            return None
        if ntype == "continue_statement" and self._loop_stack:
            self.add_edge(cur_blk.id, self._loop_stack[-1][0], "loop_back")
            return None

        for ir in self._make_simple_stmts(node):
            self._append_stmt(cur_blk, ir)
            if ir.kind in ("return", "throw"):
                cur_blk.kind = "return"
                self.add_edge(cur_blk.id, exit_id, "return")
                return None
        return cur_blk

    def _build_if(self, node: tree_sitter.Node, cur_blk: BasicBlock, exit_id: str) -> BasicBlock | None:
        cond_n = node.child_by_field_name("condition")
        cons_n = node.child_by_field_name("consequence")
        alt_n = node.child_by_field_name("alternative")
        line = node.start_point[0] + 1
        cond_txt = _node_text(self.src, cond_n).strip()
        if cond_txt.startswith("(") and cond_txt.endswith(")"):
            cond_txt = cond_txt[1:-1].strip()

        cond_expr = _expr_from_ast(cond_n, self.src, self.resolver)
        cond_blk = self.new_block("branch", f"if ({cond_txt})", line, cond_n.end_point[0] + 1 if cond_n else line)
        self._append_stmt(
            cond_blk,
            StmtIR(
                stmt_id=self._next_stmt_id(),
                kind="branch_cond",
                line=line,
                end_line=cond_n.end_point[0] + 1 if cond_n else line,
                col=node.start_point[1],
                text=cond_txt,
                rhs=cond_expr,
                reads=tuple(cond_expr.collect_reads()),
                calls=tuple(cond_expr.collect_calls()),
            ),
        )
        self.add_edge(cur_blk.id, cond_blk.id, "unconditional")

        then_entry = self.new_block("block", "then", cons_n.start_point[0] + 1 if cons_n else line)
        self.add_edge(cond_blk.id, then_entry.id, "true", condition=cond_txt)
        then_tail = self._build_branch_body(cons_n, then_entry, exit_id) if cons_n is not None else then_entry

        else_tail: BasicBlock | None = None
        if alt_n is not None:
            else_entry = self.new_block("block", "else", alt_n.start_point[0] + 1)
            self.add_edge(cond_blk.id, else_entry.id, "false", condition=f"!({cond_txt})" if cond_txt else None)
            else_tail = self._build_else_clause(alt_n, else_entry, exit_id)

        if alt_n is None:
            merge = self.new_block("block", "merge", node.end_point[0] + 1)
            self.add_edge(cond_blk.id, merge.id, "false", condition=f"!({cond_txt})" if cond_txt else None)
            if then_tail is not None:
                self.add_edge(then_tail.id, merge.id, "unconditional")
            return merge

        if then_tail is None and else_tail is None:
            return None
        merge = self.new_block("block", "merge", node.end_point[0] + 1)
        if then_tail is not None:
            self.add_edge(then_tail.id, merge.id, "unconditional")
        if else_tail is not None:
            self.add_edge(else_tail.id, merge.id, "unconditional")
        return merge

    def _build_branch_body(self, body: tree_sitter.Node, entry: BasicBlock, exit_id: str) -> BasicBlock | None:
        if body.type in ("statement_block", "block"):
            return self.build_sequence(list(body.named_children), entry, exit_id, new_block_scope=self.lang in _JS_TS_LANGS)
        return self._build_stmt_node(body, entry, exit_id)

    def _build_else_clause(self, alt: tree_sitter.Node, entry: BasicBlock, exit_id: str) -> BasicBlock | None:
        if alt.type == "else_clause":
            inner = next((c for c in alt.named_children if c.type != "comment"), None)
            if inner is None:
                return entry
            return self._build_branch_body(inner, entry, exit_id)
        if alt.type == "elif_clause":
            return self._build_if(alt, entry, exit_id)
        return self._build_branch_body(alt, entry, exit_id)

    def _build_loop(self, node: tree_sitter.Node, cur_blk: BasicBlock, exit_id: str) -> BasicBlock | None:
        line = node.start_point[0] + 1
        ntype = node.type
        if self.lang in _JS_TS_LANGS:
            self.resolver.push_scope(is_function=False)
        try:
            if ntype == "for_statement":
                init_n = node.child_by_field_name("initializer")
                if init_n is not None:
                    for ir in self._make_simple_stmts(init_n):
                        self._append_stmt(cur_blk, ir)
                left_n = node.child_by_field_name("left")
                right_n = node.child_by_field_name("right")
                if left_n is not None and right_n is not None:
                    rhs = _expr_from_ast(right_n, self.src, self.resolver)
                    tgt = _var_target_from_lhs(left_n, self.src, self.resolver, is_decl=True)
                    self._append_stmt(
                        cur_blk,
                        StmtIR(
                            stmt_id=self._next_stmt_id(),
                            kind="assign",
                            line=line,
                            end_line=line,
                            col=node.start_point[1],
                            text=_node_text(self.src, node).splitlines()[0].strip(),
                            target=tgt,
                            is_declaration=True,
                            rhs=rhs,
                            reads=tuple(rhs.collect_reads()),
                            calls=tuple(rhs.collect_calls()),
                        ),
                    )
            elif ntype == "for_in_statement":
                left_n = node.child_by_field_name("left")
                right_n = node.child_by_field_name("right")
                if left_n is not None:
                    rhs = _expr_from_ast(right_n, self.src, self.resolver)
                    tgt = _var_target_from_lhs(left_n, self.src, self.resolver, is_decl=True)
                    self._append_stmt(
                        cur_blk,
                        StmtIR(
                            stmt_id=self._next_stmt_id(),
                            kind="assign",
                            line=line,
                            end_line=line,
                            col=node.start_point[1],
                            text=_node_text(self.src, node).splitlines()[0].strip(),
                            target=tgt,
                            is_declaration=True,
                            rhs=rhs,
                            reads=tuple(rhs.collect_reads()),
                            calls=tuple(rhs.collect_calls()),
                        ),
                    )

            cond_n = node.child_by_field_name("condition") or node.child_by_field_name("right")
            cond_txt = _node_text(self.src, cond_n).strip() if cond_n is not None else "loop"
            if cond_txt.startswith("(") and cond_txt.endswith(")"):
                cond_txt = cond_txt[1:-1].strip()
            cond_expr = _expr_from_ast(cond_n, self.src, self.resolver)
            header = self.new_block("loop", f"loop ({cond_txt})", line)
            self._append_stmt(
                header,
                StmtIR(
                    stmt_id=self._next_stmt_id(),
                    kind="loop_cond",
                    line=line,
                    end_line=line,
                    col=node.start_point[1],
                    text=cond_txt,
                    rhs=cond_expr,
                    reads=tuple(cond_expr.collect_reads()),
                    calls=tuple(cond_expr.collect_calls()),
                ),
            )
            self.add_edge(cur_blk.id, header.id, "unconditional")

            after_loop = self.new_block("block", "after_loop", node.end_point[0] + 1)
            body_n = node.child_by_field_name("body")
            body_entry = self.new_block("block", "loop_body", body_n.start_point[0] + 1 if body_n else line)
            self.add_edge(header.id, body_entry.id, "true", condition=cond_txt)
            self.add_edge(header.id, after_loop.id, "false", condition=f"!({cond_txt})" if cond_txt else None)

            self._loop_stack.append((header.id, after_loop.id))
            try:
                body_tail = self._build_branch_body(body_n, body_entry, exit_id) if body_n is not None else body_entry
            finally:
                self._loop_stack.pop()

            if body_tail is not None:
                upd_n = node.child_by_field_name("increment")
                if upd_n is not None:
                    for ir in self._make_simple_stmts(upd_n):
                        self._append_stmt(body_tail, ir)
                self.add_edge(body_tail.id, header.id, "loop_back")
            return after_loop
        finally:
            if self.lang in _JS_TS_LANGS:
                self.resolver.pop_scope()

    def _build_try(self, node: tree_sitter.Node, cur_blk: BasicBlock, exit_id: str) -> BasicBlock | None:
        body_n = node.child_by_field_name("body")
        try_entry = self.new_block("block", "try", node.start_point[0] + 1)
        self.add_edge(cur_blk.id, try_entry.id, "unconditional")
        try_tail = self._build_branch_body(body_n, try_entry, exit_id) if body_n is not None else try_entry

        catches = [c for c in node.named_children if c.type in ("catch_clause", "except_clause")]
        catch_tails: list[BasicBlock] = []
        for ch in catches:
            if self.lang in _JS_TS_LANGS:
                self.resolver.push_scope(is_function=False)
            try:
                param = ch.child_by_field_name("parameter") or ch.child_by_field_name("name")
                if param is not None and param.type == "identifier":
                    self.resolver.declare(_node_text(self.src, param).strip(), kind="parameter")
                c_entry = self.new_block("block", "catch", ch.start_point[0] + 1)
                self.add_edge(try_entry.id, c_entry.id, "exception")
                c_body = ch.child_by_field_name("body") or next((s for s in ch.named_children if s.type in ("block", "statement_block")), None)
                c_tail = self._build_branch_body(c_body, c_entry, exit_id) if c_body is not None else c_entry
                if c_tail is not None:
                    catch_tails.append(c_tail)
            finally:
                if self.lang in _JS_TS_LANGS:
                    self.resolver.pop_scope()

        if try_tail is None and not catch_tails:
            return None
        merge = self.new_block("block", "after_try", node.end_point[0] + 1)
        if try_tail is not None:
            self.add_edge(try_tail.id, merge.id, "unconditional")
        for ct in catch_tails:
            self.add_edge(ct.id, merge.id, "unconditional")
        return merge


def _compute_rpo(start: str, adj: dict[str, list[str]]) -> list[str]:
    visited: set[str] = set()
    post: list[str] = []

    def dfs(u: str) -> None:
        stack: list[tuple[str, int]] = [(u, 0)]
        visited.add(u)
        while stack:
            cur, idx = stack[-1]
            nbrs = adj.get(cur, [])
            if idx < len(nbrs):
                stack[-1] = (cur, idx + 1)
                nxt = nbrs[idx]
                if nxt not in visited:
                    visited.add(nxt)
                    stack.append((nxt, 0))
            else:
                stack.pop()
                post.append(cur)

    dfs(start)
    post.reverse()
    return post


def compute_dominators(
    root_id: str,
    nodes: Iterable[str],
    preds: dict[str, list[str]],
    succs: dict[str, list[str]],
) -> dict[str, str | None]:
    """Thuật toán Cooper-Harvey-Kennedy tính cây dominator trực tiếp (`idom`)."""
    rpo = _compute_rpo(root_id, succs)
    rpo_index = {bid: i for i, bid in enumerate(rpo)}
    idom: dict[str, str | None] = {bid: None for bid in nodes}
    idom[root_id] = root_id

    def intersect(b1: str, b2: str) -> str:
        f1, f2 = b1, b2
        while f1 != f2:
            while rpo_index[f1] > rpo_index[f2]:
                nxt = idom[f1]
                assert nxt is not None
                f1 = nxt
            while rpo_index[f2] > rpo_index[f1]:
                nxt = idom[f2]
                assert nxt is not None
                f2 = nxt
        return f1

    changed = True
    while changed:
        changed = False
        for b in rpo[1:]:
            avail = [p for p in preds.get(b, []) if p in rpo_index and idom[p] is not None]
            if not avail:
                continue
            new_idom = avail[0]
            for p in avail[1:]:
                new_idom = intersect(p, new_idom)
            if idom[b] != new_idom:
                idom[b] = new_idom
                changed = True

    idom[root_id] = None
    return idom


def compute_control_dependences(
    blocks: dict[str, BasicBlock],
    edges: list[CfgEdge],
    ipdom: dict[str, str | None],
) -> dict[str, list[tuple[str, str, int, str]]]:
    """Tính phụ thuộc điều khiển qua cây post-dominator (`ipdom`)."""
    deps: dict[str, list[tuple[str, str, int, str]]] = {bid: [] for bid in blocks}
    for edge in edges:
        if edge.kind not in ("true", "false"):
            continue
        u, v = edge.src, edge.dst
        if v not in ipdom:
            continue
        stop = ipdom.get(u)
        src_blk = blocks[u]
        cond_line = src_blk.stmts[-1].line if src_blk.stmts else src_blk.line_start
        cond_text = edge.condition or (src_blk.stmts[-1].text if src_blk.stmts else src_blk.label)
        runner: str | None = v
        seen: set[str] = set()
        while runner is not None and runner != stop and runner != u and runner not in seen:
            seen.add(runner)
            deps.setdefault(runner, []).append((u, edge.kind, cond_line, cond_text))
            runner = ipdom.get(runner)
    return deps


def _finalize_cfg(
    *,
    name: str,
    qualified_name: str,
    file: str,
    lang: str,
    line_start: int,
    line_end: int,
    params: list[VarAccess],
    builder: _CfgBuilder,
    entry_id: str,
    exit_id: str,
    has_parse_error: bool,
) -> FunctionUnit:
    succs: dict[str, list[str]] = {bid: [] for bid in builder.blocks}
    preds: dict[str, list[str]] = {bid: [] for bid in builder.blocks}
    for e in builder.edges:
        succs.setdefault(e.src, []).append(e.dst)
        preds.setdefault(e.dst, []).append(e.src)

    idom = compute_dominators(entry_id, builder.blocks, preds, succs)
    ipdom = compute_dominators(exit_id, builder.blocks, succs, preds)
    control_deps = compute_control_dependences(builder.blocks, builder.edges, ipdom)

    return FunctionUnit(
        name=name,
        qualified_name=qualified_name,
        file=file,
        language=lang,
        line_start=line_start,
        line_end=line_end,
        params=params,
        blocks=builder.blocks,
        edges=builder.edges,
        entry_id=entry_id,
        exit_id=exit_id,
        idom=idom,
        ipdom=ipdom,
        control_deps=control_deps,
        has_parse_error=has_parse_error,
        scopes=builder.resolver.scope_records,
        var_types=dict(builder.resolver._types),
    )


_FN_NODE_TYPES = frozenset({
    "function_declaration",
    "function_definition",
    "async_function_definition",
    "method_definition",
    "generator_function_declaration",
})


def _collect_function_nodes(root: tree_sitter.Node) -> list[tuple[tree_sitter.Node, str | None, str | None]]:
    out: list[tuple[tree_sitter.Node, str | None, str | None]] = []
    stack: list[tuple[tree_sitter.Node, str | None, str | None]] = [(root, None, None)]
    while stack:
        cur, cls_name, alias_name = stack.pop()
        cur_cls = cls_name
        if cur.type in ("class_declaration", "class_definition"):
            cname = cur.child_by_field_name("name")
            if cname is not None and cname.text:
                cur_cls = cname.text.decode("utf-8", errors="replace")
        if cur.type in _FN_NODE_TYPES:
            out.append((cur, cur_cls, alias_name))
            continue
        if cur.type == "variable_declarator":
            vname_n = cur.child_by_field_name("name")
            val_n = cur.child_by_field_name("value")
            if val_n is not None and val_n.type in ("arrow_function", "function_expression"):
                vname = vname_n.text.decode("utf-8", errors="replace") if vname_n is not None and vname_n.text else None
                out.append((val_n, cur_cls, vname))
                continue
        for ch in reversed(cur.named_children):
            stack.append((ch, cur_cls, None))
    return out


def _top_level_stmt_nodes(root: tree_sitter.Node) -> list[tree_sitter.Node]:
    out: list[tree_sitter.Node] = []
    skip = (*_FN_NODE_TYPES, "class_declaration", "class_definition", "import_statement", "import_from_statement", "comment")
    for ch in root.named_children:
        if ch.type in skip:
            continue
        if ch.type == "export_statement":
            decl = ch.child_by_field_name("declaration")
            if decl is not None and decl.type not in skip:
                if decl.type == "lexical_declaration":
                    val_has_arrow = any(
                        vc.type == "variable_declarator"
                        and (vn := vc.child_by_field_name("value")) is not None
                        and vn.type in ("arrow_function", "function_expression")
                        for vc in decl.named_children
                    )
                    if not val_has_arrow:
                        out.append(decl)
                else:
                    out.append(decl)
            continue
        out.append(ch)
    return out


def parse_file_functions(rel_path: str, code: str) -> tuple[list[FunctionUnit], str | None]:
    """Phân tích một tệp thành danh sách `FunctionUnit` (hàm + top-level nếu có câu lệnh)."""
    lang = language_for_path(rel_path)
    if lang not in SUPPORTED_TAINT_LANGUAGES:
        return [], "unsupported_language"

    src = code.encode("utf-8", errors="replace")
    tree = parse_bytes(lang, src)
    root = tree.root_node
    has_err = bool(getattr(root, "has_error", False))
    units: list[FunctionUnit] = []

    for fn_node, cls_name, alias_name in _collect_function_nodes(root):
        name_n = fn_node.child_by_field_name("name")
        fn_name = _node_text(src, name_n).strip() if name_n is not None else (alias_name or "<anonymous>")
        qname = f"{cls_name}.{fn_name}" if cls_name else fn_name
        line_start = fn_node.start_point[0] + 1
        line_end = fn_node.end_point[0] + 1

        resolver = _LexicalScopeResolver(lang)
        resolver.push_scope(is_function=True)
        params = _extract_param_accesses(fn_node, src, resolver)

        builder = _CfgBuilder(rel_path, lang, src, resolver)
        entry = builder.new_block("entry", f"entry:{qname}", line_start)
        body_start = builder.new_block("block", "body", line_start)
        exit_blk = builder.new_block("exit", f"exit:{qname}", line_end)
        builder.add_edge(entry.id, body_start.id, "unconditional")

        body_n = fn_node.child_by_field_name("body")
        tail: BasicBlock | None
        if body_n is None:
            tail = body_start
        elif body_n.type in ("statement_block", "block"):
            tail = builder.build_sequence(list(body_n.named_children), body_start, exit_blk.id)
        else:
            # Arrow function expression body: `x => clean(x)`
            rhs = _expr_from_ast(body_n, src, resolver)
            builder._append_stmt(
                body_start,
                StmtIR(
                    stmt_id=builder._next_stmt_id(),
                    kind="return",
                    line=body_n.start_point[0] + 1,
                    end_line=body_n.end_point[0] + 1,
                    col=body_n.start_point[1],
                    text=_node_text(src, body_n).strip(),
                    rhs=rhs,
                    reads=tuple(rhs.collect_reads()),
                    calls=tuple(rhs.collect_calls()),
                ),
            )
            body_start.kind = "return"
            builder.add_edge(body_start.id, exit_blk.id, "return")
            tail = None
        if tail is not None:
            builder.add_edge(tail.id, exit_blk.id, "unconditional")

        units.append(
            _finalize_cfg(
                name=fn_name,
                qualified_name=qname,
                file=rel_path,
                lang=lang,
                line_start=line_start,
                line_end=line_end,
                params=params,
                builder=builder,
                entry_id=entry.id,
                exit_id=exit_blk.id,
                has_parse_error=has_err or bool(getattr(fn_node, "has_error", False)),
            )
        )

    top_stmts = _top_level_stmt_nodes(root)
    if top_stmts or not units:
        resolver = _LexicalScopeResolver(lang)
        resolver.push_scope(is_function=True)
        builder = _CfgBuilder(rel_path, lang, src, resolver)
        total_lines = max(1, len(code.splitlines()))
        entry = builder.new_block("entry", "entry:<module>", 1)
        body_start = builder.new_block("block", "module", 1)
        exit_blk = builder.new_block("exit", "exit:<module>", total_lines)
        builder.add_edge(entry.id, body_start.id, "unconditional")
        tail = builder.build_sequence(top_stmts, body_start, exit_blk.id)
        if tail is not None:
            builder.add_edge(tail.id, exit_blk.id, "unconditional")
        units.append(
            _finalize_cfg(
                name="<module>",
                qualified_name="<module>",
                file=rel_path,
                lang=lang,
                line_start=1,
                line_end=total_lines,
                params=[],
                builder=builder,
                entry_id=entry.id,
                exit_id=exit_blk.id,
                has_parse_error=has_err,
            )
        )

    return units, ("ast_parse_error" if has_err else None)


def _select_unit_and_anchor(
    units: list[FunctionUnit],
    line: int,
    col: int | None,
    anchor_binding: str | None,
) -> tuple[FunctionUnit, VarAccess | None, list[StmtIR]]:
    # Ưu tiên hàm nhỏ nhất bao phủ `line` (không chọn `<module>` nếu đã có hàm).
    candidates = [u for u in units if u.line_start <= line <= u.line_end]
    candidates.sort(key=lambda u: (u.name == "<module>", u.line_end - u.line_start))
    unit = candidates[0] if candidates else units[0]

    stmts_at_line: list[StmtIR] = []
    for blk in unit.blocks.values():
        for st in blk.stmts:
            if st.line <= line <= st.end_line:
                stmts_at_line.append(st)

    picked: VarAccess | None = None
    all_vars: list[VarAccess] = []
    for p in unit.params:
        if p.line == line:
            all_vars.append(p)
    for st in stmts_at_line:
        if st.target is not None:
            all_vars.append(st.target)
        all_vars.extend(st.reads)

    if anchor_binding:
        for v in all_vars:
            if v.name == anchor_binding or v.binding_id == anchor_binding:
                picked = v
                break

    if picked is None and col is not None and all_vars:
        # Khớp cả col 0-based (Tree-sitter) và 1-based (Monaco).
        for c_probe in (col, max(0, col - 1)):
            for v in all_vars:
                if v.col <= c_probe <= v.end_col:
                    picked = v
                    break
            if picked is not None:
                break

    if picked is None and stmts_at_line:
        picked = stmts_at_line[0].target or (stmts_at_line[0].reads[0] if stmts_at_line[0].reads else None)
    return unit, picked, stmts_at_line


def _compute_reaching_defs(unit: FunctionUnit) -> dict[str, list[tuple[str, StmtIR]]]:
    """Reaching definitions chuẩn trên CFG theo `binding_id` (giữ rạch ròi theo phạm vi)."""
    stmt_by_id: dict[str, StmtIR] = {}
    blk_of_stmt: dict[str, str] = {}
    for bid, blk in unit.blocks.items():
        for st in blk.stmts:
            stmt_by_id[st.stmt_id] = st
            blk_of_stmt[st.stmt_id] = bid

    preds: dict[str, list[str]] = {bid: [] for bid in unit.blocks}
    for e in unit.edges:
        preds.setdefault(e.dst, []).append(e.src)

    in_defs: dict[str, dict[str, set[str]]] = {bid: {} for bid in unit.blocks}
    out_defs: dict[str, dict[str, set[str]]] = {bid: {} for bid in unit.blocks}

    # Tham số là định nghĩa tại entry
    for p in unit.params:
        out_defs[unit.entry_id].setdefault(p.binding_id, set()).add(f"param:{p.binding_id}")

    changed = True
    iters = 0
    max_iters = max(16, len(unit.blocks) * 4)
    while changed and iters < max_iters:
        changed = False
        iters += 1
        for bid, blk in unit.blocks.items():
            if bid == unit.entry_id:
                continue
            merged: dict[str, set[str]] = {}
            for p_bid in preds.get(bid, []):
                for var_key, dset in out_defs.get(p_bid, {}).items():
                    merged.setdefault(var_key, set()).update(dset)
            in_defs[bid] = merged

            cur = {k: set(v) for k, v in merged.items()}
            for st in blk.stmts:
                if st.kind == "assign" and st.target is not None:
                    key = st.target.binding_id
                    if not st.target.property_path:
                        cur[key] = {st.stmt_id}
                    else:
                        cur.setdefault(key, set()).add(st.stmt_id)
            if cur != out_defs[bid]:
                out_defs[bid] = cur
                changed = True

    def_to_uses: dict[str, list[tuple[str, StmtIR]]] = {}
    for bid, blk in unit.blocks.items():
        cur = {k: set(v) for k, v in in_defs[bid].items()}
        for st in blk.stmts:
            for r in st.reads:
                for def_id in cur.get(r.binding_id, ()):
                    def_to_uses.setdefault(def_id, []).append((r.binding_id, st))
            if st.kind == "assign" and st.target is not None:
                key = st.target.binding_id
                if not st.target.property_path:
                    cur[key] = {st.stmt_id}
                else:
                    cur.setdefault(key, set()).add(st.stmt_id)
    return def_to_uses


def _build_slice_graphs(unit: FunctionUnit) -> tuple[
    dict[str, tuple[str, StmtIR]],
    dict[str, set[str]],
    dict[str, set[str]],
    dict[str, list[tuple[str, str, int, str]]],
]:
    stmt_map: dict[str, tuple[str, StmtIR]] = {}
    for bid, blk in unit.blocks.items():
        for st in blk.stmts:
            stmt_map[st.stmt_id] = (bid, st)

    bwd: dict[str, set[str]] = {sid: set() for sid in stmt_map}
    fwd: dict[str, set[str]] = {sid: set() for sid in stmt_map}

    def_to_uses = _compute_reaching_defs(unit)
    for def_id, uses in def_to_uses.items():
        if def_id not in stmt_map:
            continue
        for _, use_st in uses:
            if use_st.stmt_id == def_id:
                continue
            fwd[def_id].add(use_st.stmt_id)
            bwd[use_st.stmt_id].add(def_id)

    ctrl_by_stmt: dict[str, list[tuple[str, str, int, str]]] = {}
    for sid, (bid, _) in stmt_map.items():
        deps = unit.control_deps.get(bid, [])
        if deps:
            ctrl_by_stmt[sid] = deps
            for cond_bid, _, _, _ in deps:
                cond_blk = unit.blocks.get(cond_bid)
                if cond_blk and cond_blk.stmts:
                    cond_sid = cond_blk.stmts[-1].stmt_id
                    bwd[sid].add(cond_sid)
                    fwd[cond_sid].add(sid)

    return stmt_map, bwd, fwd, ctrl_by_stmt


def _traverse_slice_sids(
    seed_sids: list[str],
    direction: str,
    bwd: dict[str, set[str]],
    fwd: dict[str, set[str]],
) -> set[str]:
    selected: set[str] = set(seed_sids)
    for active, adj in (("backward", bwd), ("forward", fwd)):
        if direction not in (active, "both"):
            continue
        q = deque(seed_sids)
        while q:
            cur = q.popleft()
            for nxt in adj.get(cur, ()):
                if nxt not in selected:
                    selected.add(nxt)
                    q.append(nxt)
    return selected


def _collect_slice_artifacts(
    unit: FunctionUnit,
    norm_file: str,
    anchor_var: VarAccess | None,
    selected_sids: set[str],
    stmt_map: dict[str, tuple[str, StmtIR]],
    ctrl_by_stmt: dict[str, list[tuple[str, str, int, str]]],
    seed_line: int,
) -> tuple[set[int], list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    included_lines_set: set[int] = {seed_line}
    definitions: list[dict[str, Any]] = []
    usages: list[dict[str, Any]] = []
    control_conditions: list[dict[str, Any]] = []
    seen_conds: set[tuple[int, str, str | None]] = set()

    if anchor_var is not None:
        for p in unit.params:
            if p.binding_id == anchor_var.binding_id:
                included_lines_set.add(p.line)
                definitions.append({
                    "order": 0,
                    "kind": "definition",
                    "file": norm_file,
                    "line": p.line,
                    "col": p.col,
                    "node_id": None,
                    "binding_name": p.name,
                    "property_path": list(p.property_path) or None,
                    "exclusions": [],
                    "reason": "Khai báo tham số hàm",
                    "branch_condition": None,
                    "in_model": True,
                })

    ordered_sids = sorted(selected_sids, key=lambda s: (stmt_map[s][1].line, stmt_map[s][1].col))
    for order_idx, sid in enumerate(ordered_sids, start=1):
        _, st = stmt_map[sid]
        for ln in range(st.line, st.end_line + 1):
            included_lines_set.add(ln)
        if st.kind == "assign" and st.target is not None:
            definitions.append({
                "order": order_idx,
                "kind": "definition" if st.is_declaration else "assign",
                "file": norm_file,
                "line": st.line,
                "col": st.col,
                "node_id": None,
                "binding_name": st.target.name,
                "property_path": list(st.target.property_path) or None,
                "exclusions": [],
                "reason": st.text[:160],
                "branch_condition": None,
                "in_model": True,
            })
        for r in st.reads:
            if anchor_var is None or r.binding_id == anchor_var.binding_id or sid in selected_sids:
                usages.append({
                    "order": order_idx,
                    "kind": "read",
                    "file": norm_file,
                    "line": r.line,
                    "col": r.col,
                    "node_id": None,
                    "binding_name": r.name,
                    "property_path": list(r.property_path) or None,
                    "exclusions": [],
                    "reason": st.text[:160],
                    "branch_condition": None,
                    "in_model": True,
                })
        for _, branch_kind, cond_line, cond_txt in ctrl_by_stmt.get(sid, []):
            included_lines_set.add(cond_line)
            ckey: tuple[int, str, str | None] = (cond_line, cond_txt, branch_kind)
            if ckey not in seen_conds:
                seen_conds.add(ckey)
                control_conditions.append({"line": cond_line, "condition": cond_txt, "branch": branch_kind})
        if st.kind in ("branch_cond", "loop_cond"):
            ckey = (st.line, st.text, None)
            if ckey not in seen_conds:
                seen_conds.add(ckey)
                control_conditions.append({"line": st.line, "condition": st.text, "branch": None})

    for idx, d in enumerate(definitions, start=1):
        d["order"] = idx
    for idx, u in enumerate(usages, start=1):
        u["order"] = idx
    return included_lines_set, definitions, usages, control_conditions


def slice_taint(
    store: Any,
    root: Path,
    *,
    file: str,
    line: int,
    col: int | None = None,
    direction: str = "both",
    anchor_binding: str | None = None,
    source_policy: SourcePolicy | None = None,
    text_overrides: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Tính CFG, cây dominator/post-dominator và lát cắt mã hai chiều quanh neo `file:line:col` (F02)."""
    if direction not in ("backward", "forward", "both"):
        raise ValueError(f"direction không hợp lệ: {direction!r}")
    if isinstance(line, bool) or line < 1:
        raise ValueError("line phải là số nguyên >= 1")
    if col is not None and (isinstance(col, bool) or col < 0):
        raise ValueError("col phải là số nguyên >= 0")

    norm_file = normalize_rel_path(file)
    code = load_project_file_text(root, norm_file, source_policy=source_policy, text_overrides=text_overrides)
    total_lines = max(1, len(code.splitlines()))
    if line > total_lines:
        raise ValueError(f"Dòng {line} vượt quá số dòng của tệp {norm_file} ({total_lines})")

    units, parse_err = parse_file_functions(norm_file, code)
    if not units:
        return {
            "anchor": {"file": norm_file, "line": line, "col": col, "binding_name": anchor_binding, "scope_id": None},
            "direction": direction,
            "included_lines": [line],
            "excluded_lines": [ln for ln in range(1, total_lines + 1) if ln != line],
            "definitions": [],
            "usages": [],
            "control_conditions": [],
            "cfg_nodes": [],
            "cfg_edges": [],
            "partial_cfg": True,
            "missing_reason": parse_err or "missing_cfg",
        }

    unit, anchor_var, stmts_at_line = _select_unit_and_anchor(units, line, col, anchor_binding)
    stmt_map, bwd, fwd, ctrl_by_stmt = _build_slice_graphs(unit)

    seed_sids: list[str] = []
    if anchor_var is not None:
        seed_sids = [
            st.stmt_id
            for st in stmts_at_line
            if (st.target is not None and st.target.binding_id == anchor_var.binding_id)
            or any(r.binding_id == anchor_var.binding_id for r in st.reads)
        ]
    if not seed_sids:
        seed_sids = [st.stmt_id for st in stmts_at_line]

    selected_sids = _traverse_slice_sids(seed_sids, direction, bwd, fwd)
    included_lines_set, definitions, usages, control_conditions = _collect_slice_artifacts(
        unit, norm_file, anchor_var, selected_sids, stmt_map, ctrl_by_stmt, line,
    )

    scope_lo = max(1, unit.line_start)
    scope_hi = min(total_lines, unit.line_end)
    included_lines = sorted(ln for ln in included_lines_set if 1 <= ln <= total_lines)
    excluded_lines = [ln for ln in range(scope_lo, scope_hi + 1) if ln not in included_lines_set]

    cfg_nodes = [
        {
            "id": blk.id,
            "label": blk.label,
            "kind": blk.kind,
            "file": blk.file,
            "line_start": blk.line_start,
            "line_end": blk.line_end,
            "dominator_id": unit.idom.get(blk.id),
            "post_dominator_id": unit.ipdom.get(blk.id),
        }
        for blk in unit.blocks.values()
    ]
    cfg_edges = [{"from": e.src, "to": e.dst, "kind": e.kind} for e in unit.edges]

    return {
        "anchor": {
            "file": norm_file,
            "line": line,
            "col": col,
            "binding_name": anchor_var.name if anchor_var is not None else anchor_binding,
            "scope_id": anchor_var.scope_id if anchor_var is not None else None,
        },
        "direction": direction,
        "included_lines": included_lines,
        "excluded_lines": excluded_lines,
        "definitions": definitions,
        "usages": usages,
        "control_conditions": sorted(control_conditions, key=lambda c: c["line"]),
        "cfg_nodes": cfg_nodes,
        "cfg_edges": cfg_edges,
        "partial_cfg": unit.has_parse_error,
        "missing_reason": "ast_parse_error" if unit.has_parse_error else None,
    }


def is_builtin_safe_callee(name: str) -> bool:
    return name in _BUILTIN_SAFE_CALLEES
