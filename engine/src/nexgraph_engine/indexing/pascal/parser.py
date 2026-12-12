"""Bộ phân tích từ vựng và đệ quy xuống cho Pascal / Object Pascal / Delphi / FreePascal (Apache-2.0).

Viết mới hoàn toàn (100% clean-room, chỉ dùng thư viện chuẩn Python) để thay thế fallback regex
khi không đóng gói `tree-sitter-pascal` (AGPL-3.0). Trích xuất `unit`, `program`, `library`,
`uses`, `interface`/`implementation`, `class`/`record`/`object`/`interface`, và
`procedure`/`function`/`constructor`/`destructor` với khoảng dòng thực `line_start`..`line_end`
cùng lời gọi `CALLS`.
"""
from __future__ import annotations

from dataclasses import dataclass, field

from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.indexing.dart.extractor import FileExtraction
from nexgraph_engine.indexing.graphify_ids import compute_id_graphify
from nexgraph_engine.storage.store.models import Edge, Node, UnresolvedRef

PASCAL_EXTENSIONS = frozenset({".pas", ".pp", ".dpr", ".lpr", ".inc"})

_ROUTINE_KEYWORDS = frozenset({"procedure", "function", "constructor", "destructor"})
_TYPE_STRUCT_KEYWORDS = frozenset({"class", "record", "object", "interface"})
_VISIBILITY_KEYWORDS = frozenset({"private", "protected", "public", "published", "strict", "automated"})
_SECTION_KEYWORDS = frozenset({"interface", "implementation", "initialization", "finalization"})
_DECL_START_KEYWORDS = frozenset({
    "uses", "type", "var", "const", "resourcestring", "threadvar", "label", "exports",
    "procedure", "function", "constructor", "destructor", "class",
    "interface", "implementation", "initialization", "finalization", "begin", "end",
})
_CALL_STOP_KEYWORDS = frozenset({
    "and", "array", "as", "asm", "begin", "break", "case", "class", "const", "constructor",
    "continue", "destructor", "div", "do", "downto", "else", "end", "except", "exit", "exports",
    "false", "file", "finalization", "finally", "for", "function", "goto", "if", "implementation",
    "in", "inherited", "initialization", "inline", "interface", "is", "label", "library", "mod",
    "nil", "not", "object", "of", "on", "operator", "or", "out", "packed", "private", "procedure",
    "program", "property", "protected", "public", "published", "raise", "record", "repeat",
    "resourcestring", "result", "self", "set", "shl", "shr", "string", "then", "threadvar", "to",
    "true", "try", "type", "unit", "until", "uses", "var", "while", "with", "xor",
    # Hàm/kiểu chuẩn dựng sẵn thường gặp trong Pascal
    "assigned", "boolean", "byte", "cardinal", "char", "chr", "dec", "double", "extended",
    "high", "inc", "int64", "integer", "length", "longint", "low", "ord", "pointer", "pred",
    "real", "setlength", "shortint", "single", "sizeof", "smallint", "succ", "word",
    "write", "writeln", "read", "readln",
})
_BLOCK_OPENERS = frozenset({"begin", "try", "case", "record", "class", "object", "asm"})
_ROUTINE_DIRECTIVES = frozenset({
    "virtual", "dynamic", "abstract", "override", "overload", "reintroduce", "static",
    "inline", "stdcall", "cdecl", "register", "pascal", "safecall", "external", "forward",
    "deprecated", "experimental", "platform", "varargs", "assembler", "far", "near", "export",
})


@dataclass(frozen=True)
class Token:
    kind: str  # IDENT | NUMBER | STRING | SYMBOL | EOF
    value: str
    line: int  # 1-based
    col: int   # 0-based

    @property
    def low(self) -> str:
        return self.value.lower()


def _skip_brace_comment(source: str, i: int, line: int, line_start: int) -> tuple[int, int, int]:
    n = len(source)
    i += 1
    while i < n and source[i] != "}":
        if source[i] == "\n":
            line += 1
            line_start = i + 1
        i += 1
    return (i + 1 if i < n else n), line, line_start


def _skip_paren_comment(source: str, i: int, line: int, line_start: int) -> tuple[int, int, int]:
    n = len(source)
    i += 2
    while i + 1 < n and not (source[i] == "*" and source[i + 1] == ")"):
        if source[i] == "\n":
            line += 1
            line_start = i + 1
        i += 1
    return (i + 2 if i + 1 < n else n), line, line_start


def _read_string_token(source: str, i: int, line: int, line_start: int) -> tuple[Token, int, int, int]:
    n = len(source)
    col = i - line_start
    start_line = line
    buf: list[str] = []
    i += 1
    while i < n:
        if source[i] == "'":
            if i + 1 < n and source[i + 1] == "'":
                buf.append("'")
                i += 2
                continue
            i += 1
            break
        if source[i] == "\n":
            line += 1
            line_start = i + 1
        buf.append(source[i])
        i += 1
    return Token("STRING", "".join(buf), start_line, col), i, line, line_start


def tokenize(source: str) -> list[Token]:
    """Tách mã nguồn Pascal thành luồng token, xử lý đầy đủ chú thích `{ }`, `(* *)`, `//` và chuỗi `'...'`."""
    tokens: list[Token] = []
    n = len(source)
    i = 0
    line = 1
    line_start = 0

    while i < n:
        ch = source[i]
        if ch in " \t\r\f\v":
            i += 1
            continue
        if ch == "\n":
            line += 1
            i += 1
            line_start = i
            continue
        if ch == "/" and i + 1 < n and source[i + 1] == "/":
            i += 2
            while i < n and source[i] != "\n":
                i += 1
            continue
        if ch == "{":
            i, line, line_start = _skip_brace_comment(source, i, line, line_start)
            continue
        if ch == "(" and i + 1 < n and source[i + 1] == "*":
            i, line, line_start = _skip_paren_comment(source, i, line, line_start)
            continue
        if ch == "'":
            tok, i, line, line_start = _read_string_token(source, i, line, line_start)
            tokens.append(tok)
            continue
        col = i - line_start
        if ch.isalpha() or ch == "_":
            j = i + 1
            while j < n and (source[j].isalnum() or source[j] == "_"):
                j += 1
            tokens.append(Token("IDENT", source[i:j], line, col))
            i = j
            continue
        if ch.isdigit() or (ch in "$%#" and i + 1 < n and source[i + 1].isalnum()):
            j = i + 1
            while j < n and (source[j].isalnum() or (source[j] == "." and j + 1 < n and source[j + 1].isdigit())):
                j += 1
            tokens.append(Token("NUMBER", source[i:j], line, col))
            i = j
            continue
        two = source[i:i + 2]
        if two in (":=", "<>", "<=", ">=", ".."):
            tokens.append(Token("SYMBOL", two, line, col))
            i += 2
            continue
        tokens.append(Token("SYMBOL", ch, line, col))
        i += 1

    tokens.append(Token("EOF", "", line, max(0, n - line_start)))
    return tokens


@dataclass
class _TypeDecl:
    name: str
    kind_kw: str  # class | record | object | interface
    line_start: int
    line_end: int
    parents: list[tuple[str, int, int]] = field(default_factory=list)
    methods: list[_RoutineDecl] = field(default_factory=list)


@dataclass
class _RoutineDecl:
    keyword: str
    name: str
    owner: str | None
    line_start: int
    line_end: int
    signature: str
    has_body: bool = False
    body_tokens: list[Token] = field(default_factory=list)


class _PascalParser:
    """Bộ phân tích đệ quy xuống sạch cho đơn vị biên dịch Pascal/Delphi."""

    def __init__(self, tokens: list[Token], rel_path: str, *, is_test: bool) -> None:
        self.tokens = tokens
        self.pos = 0
        self.rel_path = rel_path
        self.is_test = is_test
        # Mặc định `implementation` để `program`/`library`/`.inc` (không có mục `interface`) phân tích đủ thân hàm.
        self.section: str = "implementation"
        self.module_name: str | None = None
        self.module_line: int = 1
        self.uses: list[tuple[str, int, int]] = []
        self.types: dict[str, _TypeDecl] = {}  # lower name -> _TypeDecl
        self.routines: dict[str, _RoutineDecl] = {}  # lower qname -> _RoutineDecl
        self.routine_order: list[str] = []
        self.program_body_tokens: list[Token] = []
        self.program_body_span: tuple[int, int] | None = None

    def peek(self, offset: int = 0) -> Token:
        idx = self.pos + offset
        if idx < len(self.tokens):
            return self.tokens[idx]
        return self.tokens[-1]

    def advance(self) -> Token:
        tok = self.peek()
        if self.pos < len(self.tokens) - 1:
            self.pos += 1
        return tok

    def match_sym(self, sym: str) -> bool:
        if self.peek().kind == "SYMBOL" and self.peek().value == sym:
            self.advance()
            return True
        return False

    def match_kw(self, kw: str) -> bool:
        if self.peek().kind == "IDENT" and self.peek().low == kw:
            self.advance()
            return True
        return False

    def parse(self) -> FileExtraction:
        self._parse_unit_or_program()
        return self._build_extraction()

    def _parse_unit_or_program(self) -> None:
        while self.peek().kind != "EOF":
            tok = self.peek()
            low = tok.low if tok.kind == "IDENT" else ""
            if low in ("unit", "program", "library"):
                self._parse_module_header()
            elif low in _SECTION_KEYWORDS:
                self.section = low
                self.advance()
                if low in ("initialization", "finalization"):
                    self._skip_until_section_or_end()
            elif low == "uses":
                self._parse_uses()
            elif low == "type":
                self._parse_type_section()
            elif low in _ROUTINE_KEYWORDS or (
                low == "class" and self.peek(1).kind == "IDENT" and self.peek(1).low in _ROUTINE_KEYWORDS
            ):
                self._parse_routine(owner=None, in_type_body=False)
            elif low == "begin":
                start_line = tok.line
                body, end_line = self._consume_compound_block()
                if self.module_name and self.program_body_span is None:
                    self.program_body_tokens = body
                    self.program_body_span = (start_line, end_line)
                self.match_sym(".")
                self.match_sym(";")
            else:
                self.advance()

    def _parse_module_header(self) -> None:
        kw = self.advance()
        parts: list[str] = []
        if self.peek().kind == "IDENT":
            parts.append(self.advance().value)
            while self.match_sym(".") and self.peek().kind == "IDENT":
                parts.append(self.advance().value)
        if parts:
            self.module_name = ".".join(parts)
            self.module_line = kw.line
        # `program Foo(input, output);`
        if self.peek().kind == "SYMBOL" and self.peek().value == "(":
            self._skip_balanced("(", ")")
        self.match_sym(";")

    def _parse_uses(self) -> None:
        self.advance()  # 'uses'
        while self.peek().kind != "EOF":
            if self.peek().kind == "SYMBOL" and self.peek().value == ";":
                self.advance()
                break
            if self.peek().kind != "IDENT":
                self.advance()
                continue
            first = self.advance()
            parts = [first.value]
            while self.match_sym(".") and self.peek().kind == "IDENT":
                parts.append(self.advance().value)
            unit_name = ".".join(parts)
            target = f"{unit_name}.pas"
            if self.peek().kind == "IDENT" and self.peek().low == "in":
                self.advance()
                if self.peek().kind == "STRING":
                    raw_path = self.advance().value.replace("\\", "/").strip()
                    if raw_path:
                        target = raw_path
            self.uses.append((target, first.line, first.col))
            if not self.match_sym(","):
                self.match_sym(";")
                break

    def _parse_type_section(self) -> None:
        self.advance()  # 'type'
        while self.peek().kind != "EOF":
            tok = self.peek()
            if tok.kind == "IDENT" and tok.low in _DECL_START_KEYWORDS:
                break
            if tok.kind != "IDENT":
                self.advance()
                continue
            # Kiểm tra dạng `TName[<T>] = [packed] class|record|object|interface ...`
            save = self.pos
            name_tok = self.advance()
            if self.peek().kind == "SYMBOL" and self.peek().value == "<":
                self._skip_balanced("<", ">")
            if not self.match_sym("="):
                self.pos = save + 1
                continue
            if self.peek().kind == "IDENT" and self.peek().low == "packed":
                self.advance()
            if self.peek().kind == "IDENT" and self.peek().low in _TYPE_STRUCT_KEYWORDS:
                kind_tok = self.advance()
                # `class of TBase` -> metaclass alias, không phải khai báo lớp đầy đủ
                if kind_tok.low == "class" and self.peek().kind == "IDENT" and self.peek().low == "of":
                    self._skip_to_semicolon()
                    continue
                # Khai báo trước `TFoo = class;` hoặc `IFoo = interface;`
                if self.peek().kind == "SYMBOL" and self.peek().value == ";":
                    self.advance()
                    continue
                # Bộ bổ nghĩa `class sealed` / `class abstract`
                if kind_tok.low == "class" and self.peek().kind == "IDENT" and self.peek().low in ("sealed", "abstract"):
                    self.advance()
                self._parse_type_body(name_tok, kind_tok.low)
            else:
                self._skip_to_semicolon()

    def _parse_type_body(self, name_tok: Token, kind_kw: str) -> None:
        parents: list[tuple[str, int, int]] = []
        if self.match_sym("("):
            while self.peek().kind != "EOF" and not (self.peek().kind == "SYMBOL" and self.peek().value == ")"):
                if self.peek().kind == "IDENT":
                    pt = self.advance()
                    parts = [pt.value]
                    while self.match_sym(".") and self.peek().kind == "IDENT":
                        parts.append(self.advance().value)
                    parents.append((".".join(parts), pt.line, pt.col))
                    if self.peek().kind == "SYMBOL" and self.peek().value == "<":
                        self._skip_balanced("<", ">")
                self.match_sym(",")
            self.match_sym(")")
        # Khai báo rút gọn `TMyChild = class(TBase);` (không có thân end;)
        if self.match_sym(";"):
            decl = _TypeDecl(name_tok.value, kind_kw, name_tok.line, name_tok.line, parents=parents)
            self.types[name_tok.low] = decl
            return
        # GUID cho interface: `['{...}']`
        if self.peek().kind == "SYMBOL" and self.peek().value == "[":
            self._skip_balanced("[", "]")

        methods: list[_RoutineDecl] = []
        end_line = name_tok.line
        while self.peek().kind != "EOF":
            tok = self.peek()
            if tok.kind == "IDENT" and tok.low == "end":
                end_line = tok.line
                self.advance()
                self.match_sym(";")
                break
            if tok.kind == "IDENT" and (
                tok.low in _ROUTINE_KEYWORDS
                or (tok.low == "class" and self.peek(1).kind == "IDENT" and self.peek(1).low in _ROUTINE_KEYWORDS)
            ):
                method = self._parse_routine(owner=name_tok.value, in_type_body=True)
                if method is not None:
                    methods.append(method)
                continue
            if tok.kind == "IDENT" and tok.low == "case":
                # Variant record: `case Tag: Integer of ...` kết thúc bằng chính `end;` của record
                self.advance()
                continue
            if tok.kind == "IDENT" and tok.low in ("record", "class", "object"):
                # Kiểu lồng bên trong record/class -> bỏ qua đến `end` tương ứng
                self._skip_nested_end()
                continue
            self.advance()

        decl = _TypeDecl(name_tok.value, kind_kw, name_tok.line, max(name_tok.line, end_line),
                         parents=parents, methods=methods)
        self.types[name_tok.low] = decl

    def _parse_routine_directives(self, header_end_line: int) -> tuple[int, bool]:
        is_forward_or_external = False
        while self.peek().kind == "IDENT" and self.peek().low in _ROUTINE_DIRECTIVES:
            d = self.advance()
            header_end_line = d.line
            if d.low in ("forward", "external", "abstract"):
                is_forward_or_external = True
            if d.low == "external":
                self._skip_to_semicolon()
            else:
                self.match_sym(";")
        return header_end_line, is_forward_or_external

    def _parse_routine_body(self, default_end: int) -> tuple[list[Token], int, bool]:
        while self.peek().kind != "EOF":
            cur = self.peek()
            if cur.kind == "IDENT" and (cur.low == "begin" or cur.low in _SECTION_KEYWORDS):
                break
            if cur.kind == "IDENT" and cur.low in _ROUTINE_KEYWORDS:
                self._parse_local_routine()
                continue
            self.advance()
        if self.peek().kind == "IDENT" and self.peek().low == "begin":
            body_tokens, end_line = self._consume_compound_block()
            self.match_sym(";")
            return body_tokens, end_line, True
        return [], default_end, False

    def _parse_routine(self, *, owner: str | None, in_type_body: bool) -> _RoutineDecl | None:
        start_tok = self.peek()
        is_class_method = self.match_kw("class")
        kw_tok = self.advance()
        if self.peek().kind != "IDENT":
            return None
        parts = [self.advance().value]
        while self.match_sym(".") and self.peek().kind == "IDENT":
            parts.append(self.advance().value)
        if self.peek().kind == "SYMBOL" and self.peek().value == "<":
            self._skip_balanced("<", ">")

        resolved_owner = ".".join(parts[:-1]) if len(parts) >= 2 else owner
        routine_name = parts[-1]
        sig_parts = [*(["class"] if is_class_method else []), kw_tok.value,
                     f"{resolved_owner}.{routine_name}" if resolved_owner else routine_name]
        if self.peek().kind == "SYMBOL" and self.peek().value == "(":
            sig_parts.append(self._capture_balanced("(", ")"))
        if self.match_sym(":"):
            ret_tokens: list[str] = []
            while self.peek().kind != "EOF" and not (self.peek().kind == "SYMBOL" and self.peek().value == ";"):
                if self.peek().kind == "IDENT" and self.peek().low in _ROUTINE_DIRECTIVES:
                    break
                ret_tokens.append(self.advance().value)
            if ret_tokens:
                sig_parts.append(": " + " ".join(ret_tokens))

        header_end_line = self.peek().line
        self.match_sym(";")
        header_end_line, is_forward_or_external = self._parse_routine_directives(header_end_line)
        signature = " ".join(sig_parts).replace(" (", "(").replace(" : ", ": ")[:2000]
        qname = f"{resolved_owner}.{routine_name}" if resolved_owner else routine_name
        key = qname.lower()

        if in_type_body or self.section == "interface" or is_forward_or_external:
            decl = _RoutineDecl(
                keyword=kw_tok.low, name=routine_name, owner=resolved_owner,
                line_start=start_tok.line, line_end=max(start_tok.line, header_end_line),
                signature=signature, has_body=False,
            )
            if not in_type_body and key not in self.routines:
                self.routines[key] = decl
                self.routine_order.append(key)
            return decl

        body_tokens, end_line, has_body = self._parse_routine_body(max(start_tok.line, header_end_line))
        decl = _RoutineDecl(
            keyword=kw_tok.low, name=routine_name, owner=resolved_owner,
            line_start=start_tok.line, line_end=max(start_tok.line, end_line),
            signature=signature, has_body=has_body, body_tokens=body_tokens,
        )
        if key not in self.routines:
            self.routine_order.append(key)
        self.routines[key] = decl
        return decl

    def _parse_local_routine(self) -> None:
        self.advance()  # procedure/function
        while self.peek().kind != "EOF":
            if self.peek().kind == "IDENT" and self.peek().low == "begin":
                self._consume_compound_block()
                self.match_sym(";")
                return
            if self.peek().kind == "IDENT" and self.peek().low in _ROUTINE_KEYWORDS:
                self._parse_local_routine()
                continue
            if self.peek().kind == "IDENT" and self.peek().low == "forward":
                self.advance()
                self.match_sym(";")
                return
            self.advance()

    def _consume_compound_block(self) -> tuple[list[Token], int]:
        """Đọc trọn khối `begin ... end` có cân bằng độ sâu với `try`/`case`/`record`/`class`/`object`/`asm`."""
        collected: list[Token] = []
        depth = 0
        end_line = self.peek().line
        while self.peek().kind != "EOF":
            tok = self.advance()
            collected.append(tok)
            end_line = tok.line
            if tok.kind == "IDENT":
                low = tok.low
                if low in _BLOCK_OPENERS:
                    depth += 1
                elif low == "end":
                    depth -= 1
                    if depth <= 0:
                        break
        return collected, end_line

    def _skip_nested_end(self) -> None:
        depth = 0
        while self.peek().kind != "EOF":
            tok = self.advance()
            if tok.kind == "IDENT":
                if tok.low in _BLOCK_OPENERS:
                    depth += 1
                elif tok.low == "end":
                    depth -= 1
                    if depth <= 0:
                        self.match_sym(";")
                        return

    def _skip_balanced(self, open_sym: str, close_sym: str) -> None:
        depth = 0
        while self.peek().kind != "EOF":
            tok = self.advance()
            if tok.kind == "SYMBOL":
                if tok.value == open_sym:
                    depth += 1
                elif tok.value == close_sym:
                    depth -= 1
                    if depth <= 0:
                        return

    def _capture_balanced(self, open_sym: str, close_sym: str) -> str:
        depth = 0
        parts: list[str] = []
        while self.peek().kind != "EOF":
            tok = self.advance()
            parts.append(tok.value)
            if tok.kind == "SYMBOL":
                if tok.value == open_sym:
                    depth += 1
                elif tok.value == close_sym:
                    depth -= 1
                    if depth <= 0:
                        break
        text = " ".join(parts)
        for a, b in (("( ", "("), (" )", ")"), (" ;", ";"), (" ,", ","), (" :", ":")):
            text = text.replace(a, b)
        return text

    def _skip_to_semicolon(self) -> None:
        while self.peek().kind != "EOF":
            tok = self.advance()
            if tok.kind == "SYMBOL" and tok.value == ";":
                return

    def _skip_until_section_or_end(self) -> None:
        while self.peek().kind != "EOF":
            tok = self.peek()
            if tok.kind == "IDENT" and tok.low in _SECTION_KEYWORDS:
                return
            if tok.kind == "IDENT" and tok.low == "end" and self.peek(1).value == ".":
                return
            self.advance()

    # --- Dựng FileExtraction chuẩn NexGraph --------------------------------------------------
    def _build_extraction(self) -> FileExtraction:
        fid = file_node_id(self.rel_path)
        nodes: list[Node] = []
        edges: list[Edge] = []
        refs: list[UnresolvedRef] = []

        # 1. Nút module (`unit`/`program`/`library`)
        mod_id: str | None = None
        if self.module_name:
            mod_id = node_id(self.rel_path, self.module_name, NodeKind.MODULE)
            max_line = max(self.module_line, self.tokens[-1].line)
            nodes.append(Node(
                id=mod_id, kind=NodeKind.MODULE, label=self.module_name,
                qualified_name=self.module_name, file=self.rel_path,
                line_start=self.module_line, line_end=max_line,
                is_test=self.is_test, origin=Origin.AST,
                id_graphify=compute_id_graphify(self.rel_path, self.module_name, NodeKind.MODULE),
            ))
            edges.append(Edge(source=fid, target=mod_id, type=EdgeType.DEFINES, subtype="ast.defines", origin=Origin.AST))

        # 2. `uses` -> UnresolvedRef(IMPORTS)
        for target, line, col in self.uses:
            refs.append(UnresolvedRef(source=fid, name=target, type=EdgeType.IMPORTS, line=line, col=col))

        # 3. Kiểu (`class`/`record`/`object`/`interface`)
        type_node_ids: dict[str, str] = {}
        type_nodes_by_lower: dict[str, Node] = {}
        for tkey, tdecl in self.types.items():
            tid = node_id(self.rel_path, tdecl.name, NodeKind.CLASS)
            type_node_ids[tkey] = tid
            tnode = Node(
                id=tid, kind=NodeKind.CLASS, label=tdecl.name, qualified_name=tdecl.name,
                file=self.rel_path, line_start=tdecl.line_start, line_end=tdecl.line_end,
                is_test=self.is_test, origin=Origin.AST, signature=f"{tdecl.name} = {tdecl.kind_kw}",
                id_graphify=compute_id_graphify(self.rel_path, tdecl.name, NodeKind.CLASS),
            )
            nodes.append(tnode)
            type_nodes_by_lower[tkey] = tnode
            edges.append(Edge(source=fid, target=tid, type=EdgeType.DEFINES, subtype="ast.defines", origin=Origin.AST))

        # Gắn kế thừa / triển khai giữa các kiểu
        for tkey, tdecl in self.types.items():
            src_id = type_node_ids[tkey]
            for idx, (parent_name, line, col) in enumerate(tdecl.parents):
                is_iface = (idx > 0) or (len(parent_name) >= 2 and parent_name[0] == "I" and parent_name[1].isupper())
                etype = EdgeType.IMPLEMENTS if is_iface else EdgeType.INHERITS
                target_id = type_node_ids.get(parent_name.lower())
                if target_id and target_id != src_id:
                    edges.append(Edge(
                        source=src_id, target=target_id, type=etype,
                        subtype="heritage.same_file", confidence=Confidence.EXTRACTED,
                        confidence_score=1.0, origin=Origin.AST, line=line, col=col,
                    ))
                else:
                    refs.append(UnresolvedRef(source=src_id, name=parent_name, type=etype, line=line, col=col))

        # 4. Hợp nhất phương thức khai báo trong lớp với thân cài đặt ở `implementation`
        merged_routines: dict[str, _RoutineDecl] = {}
        order: list[str] = []
        for tdecl in self.types.values():
            for m in tdecl.methods:
                key = f"{tdecl.name}.{m.name}".lower()
                if key in self.routines:
                    impl = self.routines[key]
                    merged_routines[key] = impl
                else:
                    merged_routines[key] = m
                if key not in order:
                    order.append(key)
        for key in self.routine_order:
            if key not in merged_routines:
                merged_routines[key] = self.routines[key]
                order.append(key)

        routine_node_ids: dict[str, str] = {}
        methods_by_owner: dict[str, dict[str, str]] = {}
        by_bare_name: dict[str, list[str]] = {}

        for key in order:
            r = merged_routines[key]
            is_method = r.owner is not None
            kind = NodeKind.METHOD if is_method else NodeKind.FUNCTION
            qname = f"{r.owner}.{r.name}" if r.owner else r.name
            rid = node_id(self.rel_path, qname, kind)
            routine_node_ids[key] = rid
            nodes.append(Node(
                id=rid, kind=kind, label=r.name, qualified_name=qname,
                file=self.rel_path, line_start=r.line_start, line_end=r.line_end,
                is_test=self.is_test, origin=Origin.AST, signature=r.signature,
                id_graphify=compute_id_graphify(self.rel_path, qname, kind),
            ))
            parent_id = type_node_ids.get(r.owner.lower(), fid) if r.owner else fid
            edges.append(Edge(source=parent_id, target=rid, type=EdgeType.DEFINES, subtype="ast.defines", origin=Origin.AST))
            if r.owner:
                methods_by_owner.setdefault(r.owner.lower(), {})[r.name.lower()] = rid
            else:
                by_bare_name.setdefault(r.name.lower(), []).append(rid)

        # 5. Trích lời gọi `CALLS` trong thân các thủ tục/hàm và khối `begin ... end.` của `program`
        for key in order:
            r = merged_routines[key]
            if not r.body_tokens:
                continue
            src_id = routine_node_ids[key]
            self._extract_calls_from_body(
                src_id=src_id,
                owner=r.owner,
                line_start=r.line_start,
                line_end=r.line_end,
                body=r.body_tokens,
                type_node_ids=type_node_ids,
                methods_by_owner=methods_by_owner,
                by_bare_name=by_bare_name,
                edges=edges,
                refs=refs,
            )

        if mod_id and self.program_body_tokens and self.program_body_span:
            self._extract_calls_from_body(
                src_id=mod_id,
                owner=None,
                line_start=self.module_line,
                line_end=max(self.module_line, self.tokens[-1].line),
                body=self.program_body_tokens,
                type_node_ids=type_node_ids,
                methods_by_owner=methods_by_owner,
                by_bare_name=by_bare_name,
                edges=edges,
                refs=refs,
            )

        return FileExtraction(nodes=nodes, edges=edges, refs=refs)

    def _resolve_owner_hierarchy(
        self,
        owner_low: str | None,
        callee_low: str,
        methods_by_owner: dict[str, dict[str, str]],
    ) -> str | None:
        visited: set[str] = set()
        cur = owner_low
        while cur and cur not in visited:
            visited.add(cur)
            hit = methods_by_owner.get(cur, {}).get(callee_low)
            if hit:
                return hit
            tdecl = self.types.get(cur)
            cur = tdecl.parents[0][0].lower() if (tdecl and tdecl.parents) else None
        return None

    def _extract_calls_from_body(
        self,
        *,
        src_id: str,
        owner: str | None,
        line_start: int,
        line_end: int,
        body: list[Token],
        type_node_ids: dict[str, str],
        methods_by_owner: dict[str, dict[str, str]],
        by_bare_name: dict[str, list[str]],
        edges: list[Edge],
        refs: list[UnresolvedRef],
    ) -> None:
        owner_low = owner.lower() if owner else None
        seen_at: set[tuple[str, int]] = set()
        n = len(body)
        i = 0
        while i < n:
            tok = body[i]
            if tok.kind != "IDENT":
                i += 1
                continue
            low = tok.low
            prev = body[i - 1] if i > 0 else None
            # Bỏ qua định danh đứng sau `.` (đã xử lý như phần đuôi của chuỗi `a.b`)
            if prev is not None and prev.kind == "SYMBOL" and prev.value == ".":
                i += 1
                continue
            # `inherited Foo(...)` hoặc `inherited Foo;`
            if low == "inherited" and i + 1 < n and body[i + 1].kind == "IDENT":
                nxt = body[i + 1]
                self._record_call(
                    src_id=src_id, recv=None, callee=nxt.value, line=nxt.line, col=nxt.col,
                    line_start=line_start, line_end=line_end, owner_low=owner_low,
                    type_node_ids=type_node_ids, methods_by_owner=methods_by_owner,
                    by_bare_name=by_bare_name, edges=edges, refs=refs, seen_at=seen_at,
                )
                i += 2
                continue
            if low in _CALL_STOP_KEYWORDS and low != "self":
                i += 1
                continue
            # Đọc chuỗi định danh `a.b.c`
            chain = [tok]
            j = i + 1
            while j + 1 < n and body[j].kind == "SYMBOL" and body[j].value == "." and body[j + 1].kind == "IDENT":
                chain.append(body[j + 1])
                j += 2
            after = body[j] if j < n else None
            is_paren_call = after is not None and after.kind == "SYMBOL" and after.value == "("
            is_stmt_boundary_before = (
                prev is None
                or (prev.kind == "SYMBOL" and prev.value in (";", ":"))
                or (prev.kind == "IDENT" and prev.low in ("begin", "then", "else", "do", "try", "except", "finally", "repeat"))
            )
            is_stmt_boundary_after = (
                after is None
                or (after.kind == "SYMBOL" and after.value == ";")
                or (after.kind == "IDENT" and after.low in ("end", "else", "until", "except", "finally"))
            )
            # Trong Pascal, hàm 0 tham số gọi được không cần `()` trong biểu thức (`Result := IsValid;`, `if IsValid then`).
            is_known_zero_arg_call = (
                len(chain) == 1
                and not (prev is not None and prev.kind == "SYMBOL" and prev.value == ":")
                and not (after is not None and after.kind == "SYMBOL" and after.value == ":=")
                and (
                    self._resolve_owner_hierarchy(owner_low, chain[0].low, methods_by_owner) is not None
                    or len(by_bare_name.get(chain[0].low, [])) == 1
                )
            )
            if is_paren_call or is_known_zero_arg_call or (is_stmt_boundary_before and is_stmt_boundary_after):
                if len(chain) == 1:
                    if chain[0].low not in _CALL_STOP_KEYWORDS:
                        self._record_call(
                            src_id=src_id, recv=None, callee=chain[0].value, line=chain[0].line, col=chain[0].col,
                            line_start=line_start, line_end=line_end, owner_low=owner_low,
                            type_node_ids=type_node_ids, methods_by_owner=methods_by_owner,
                            by_bare_name=by_bare_name, edges=edges, refs=refs, seen_at=seen_at,
                        )
                else:
                    recv = ".".join(t.value for t in chain[:-1])
                    callee = chain[-1]
                    if callee.low not in _CALL_STOP_KEYWORDS:
                        self._record_call(
                            src_id=src_id, recv=recv, callee=callee.value, line=callee.line, col=callee.col,
                            line_start=line_start, line_end=line_end, owner_low=owner_low,
                            type_node_ids=type_node_ids, methods_by_owner=methods_by_owner,
                            by_bare_name=by_bare_name, edges=edges, refs=refs, seen_at=seen_at,
                        )
            i = j

    def _record_call(
        self,
        *,
        src_id: str,
        recv: str | None,
        callee: str,
        line: int,
        col: int,
        line_start: int,
        line_end: int,
        owner_low: str | None,
        type_node_ids: dict[str, str],
        methods_by_owner: dict[str, dict[str, str]],
        by_bare_name: dict[str, list[str]],
        edges: list[Edge],
        refs: list[UnresolvedRef],
        seen_at: set[tuple[str, int]],
    ) -> None:
        if not (line_start <= line <= line_end):
            return
        full_ref = f"{recv}.{callee}" if recv else callee
        dedup_key = (full_ref.lower(), line)
        if dedup_key in seen_at:
            return
        seen_at.add(dedup_key)

        callee_low = callee.lower()
        target_id: str | None = None
        subtype: str | None = None

        if recv is None or recv.lower() == "self":
            hit = self._resolve_owner_hierarchy(owner_low, callee_low, methods_by_owner)
            if hit is not None:
                target_id, subtype = hit, "calls.same_class"
            elif recv is None:
                cands = by_bare_name.get(callee_low, [])
                if len(cands) == 1:
                    target_id, subtype = cands[0], "calls.same_file"
                elif callee_low in type_node_ids:
                    target_id, subtype = type_node_ids[callee_low], "calls.construct"
        else:
            recv_low = recv.lower()
            hit = self._resolve_owner_hierarchy(recv_low, callee_low, methods_by_owner)
            if hit is not None:
                target_id, subtype = hit, "calls.typed_receiver"
            elif callee_low == "create" and recv_low in type_node_ids:
                target_id, subtype = type_node_ids[recv_low], "calls.construct"

        if target_id is not None and target_id != src_id:
            edges.append(Edge(
                source=src_id, target=target_id, type=EdgeType.CALLS, subtype=subtype,
                confidence=Confidence.EXTRACTED, confidence_score=1.0, origin=Origin.AST,
                line=line, col=col,
            ))
        elif target_id is None:
            ref_name = f"this.{callee}" if (recv and recv.lower() == "self") else full_ref
            refs.append(UnresolvedRef(source=src_id, name=ref_name, type=EdgeType.CALLS, line=line, col=col))


def extract_pascal(rel_path: str, source: str | bytes, *, is_test: bool = False) -> FileExtraction:
    """Trích xuất đồ thị cấu trúc Pascal/Delphi bằng bộ phân tích đệ quy xuống (clean-room, Apache-2.0)."""
    text = source.decode("utf-8", errors="replace") if isinstance(source, bytes) else source
    tokens = tokenize(text)
    return _PascalParser(tokens, rel_path, is_test=is_test).parse()
