"""Trích xuất route HTTP server cho Ruby on Rails (`config/routes.rb` và khối route Ruby)."""
from __future__ import annotations

import re
from dataclasses import dataclass

from nexgraph_engine.indexing.routes.canonical import CANON_METHODS, canonicalize_route, join_route_prefix

_HTTP_VERBS = frozenset({"get", "post", "put", "patch", "delete", "options", "head"})
_PLURAL_ACTIONS: tuple[tuple[str, str, str], ...] = (
    ("index", "GET", ""),
    ("new", "GET", "new"),
    ("create", "POST", ""),
    ("show", "GET", "{id}"),
    ("edit", "GET", "{id}/edit"),
    ("update", "PATCH", "{id}"),
    ("update", "PUT", "{id}"),
    ("destroy", "DELETE", "{id}"),
)
_SINGULAR_ACTIONS: tuple[tuple[str, str, str], ...] = (
    ("new", "GET", "new"),
    ("create", "POST", ""),
    ("show", "GET", ""),
    ("edit", "GET", "edit"),
    ("update", "PATCH", ""),
    ("update", "PUT", ""),
    ("destroy", "DELETE", ""),
)

_BLOCK_OPEN_KW_RE = re.compile(r"^\s*(?:class|module|def|begin|case|while|until|for)\b")
_COND_OPEN_RE = re.compile(r"^\s*(?:if|unless)\b")
_DO_END_RE = re.compile(r"(?:\s|\))do(?:\s*\|[^|]*\|)?\s*$")
_END_LINE_RE = re.compile(r"^\s*end\b")

_NAMESPACE_RE = re.compile(r"^\s*namespace\s+[:'\"]?([A-Za-z_][A-Za-z0-9_/]*)['\"]?(.*)$")
_SCOPE_RE = re.compile(r"^\s*scope\b(.*)$")
_CONTROLLER_BLOCK_RE = re.compile(r"^\s*controller\s+[:'\"]?([A-Za-z_][A-Za-z0-9_/]*)['\"]?(.*)$")
_RESOURCES_RE = re.compile(r"^\s*(resources?)\s+(.+)$")
_VERB_RE = re.compile(r"^\s*(get|post|put|patch|delete|options|head|match|root)\b(.*)$")
_MEMBER_BLOCK_RE = re.compile(r"^\s*member\s+do\b")
_COLLECTION_BLOCK_RE = re.compile(r"^\s*collection\s+do\b")

_TO_CTRL_ACT_RE = re.compile(r"""(?:to\s*:|=>)\s*['"]([A-Za-z0-9_/]+)#([A-Za-z0-9_?!]+)['"]""")
_TO_SYM_ACT_RE = re.compile(r"""(?:to\s*:|=>)\s*:([A-Za-z_][A-Za-z0-9_?!]*)""")
_KW_CTRL_RE = re.compile(r"""\bcontroller\s*:\s*(?:['"]([A-Za-z0-9_/]+)['"]|:([A-Za-z_][A-Za-z0-9_]*))""")
_KW_ACT_RE = re.compile(r"""\baction\s*:\s*(?:['"]([A-Za-z0-9_?!]+)['"]|:([A-Za-z_][A-Za-z0-9_?!]*))""")
_KW_PATH_RE = re.compile(r"""\bpath\s*:\s*['"]([^'"]+)['"]""")
_KW_MODULE_RE = re.compile(r"""\bmodule\s*:\s*(?:['"]([A-Za-z0-9_/]+)['"]|:([A-Za-z_][A-Za-z0-9_]*))""")
_KW_ON_RE = re.compile(r"""\bon\s*:\s*:(member|collection)\b""")
_KW_VIA_RE = re.compile(r"""\bvia\s*:\s*(?:\[([^\]]+)\]|%i\[([^\]]+)\]|:([A-Za-z_]+)|['"]([A-Za-z_]+)['"])""")
_ONLY_LIST_RE = re.compile(r"""\bonly\s*:\s*(?:\[([^\]]+)\]|%i\[([^\]]+)\]|%w\[([^\]]+)\]|:([A-Za-z_]+)|['"]([A-Za-z_]+)['"])""")
_EXCEPT_LIST_RE = re.compile(r"""\bexcept\s*:\s*(?:\[([^\]]+)\]|%i\[([^\]]+)\]|%w\[([^\]]+)\]|:([A-Za-z_]+)|['"]([A-Za-z_]+)['"])""")
_FIRST_POS_ARG_RE = re.compile(r"""^\s*(?:\(\s*)?(?:['"]([^'"]+)['"]|:([A-Za-z_][A-Za-z0-9_]*))""")
_SYMBOL_OR_STR_RE = re.compile(r"""['"]([A-Za-z0-9_/]+)['"]|:([A-Za-z_][A-Za-z0-9_]*)""")


@dataclass(frozen=True)
class RubyRouteMatch:
    line: int
    method: str
    canon_path: str
    route_key: str
    handler_owner: str | None
    handler_name: str | None
    framework: str


@dataclass(frozen=True)
class _ScopeFrame:
    prefix: str
    modules: tuple[str, ...]
    controller: str | None
    member_prefix: str | None = None


def _strip_ruby_comments_preserve_lines(text: str) -> str:
    """Xoá chú thích `#` và khối `=begin ... =end` ngoài chuỗi Ruby, giữ nguyên số dòng."""
    lines_out: list[str] = []
    in_pod = False
    for raw_line in text.splitlines():
        stripped = raw_line.lstrip()
        if in_pod:
            if raw_line.startswith("=end"):
                in_pod = False
            lines_out.append("")
            continue
        if raw_line.startswith("=begin"):
            in_pod = True
            lines_out.append("")
            continue
        if stripped.startswith("#"):
            lines_out.append("")
            continue
        buf: list[str] = []
        in_quote: str | None = None
        escaped = False
        for ch in raw_line:
            if in_quote is not None:
                buf.append(ch)
                if escaped:
                    escaped = False
                elif ch == "\\":
                    escaped = True
                elif ch == in_quote:
                    in_quote = None
            elif ch in ("'", '"'):
                in_quote = ch
                buf.append(ch)
            elif ch == "#":
                break
            else:
                buf.append(ch)
        lines_out.append("".join(buf))
    return "\n".join(lines_out)


def _camelize(snake: str) -> str:
    return "".join(part[:1].upper() + part[1:] for part in snake.split("_") if part)


def _singularize(word: str) -> str:
    low = word.lower()
    if low.endswith("ies") and len(word) > 4:
        return word[:-3] + "y"
    if low.endswith(("sses", "xes", "ches", "shes", "uses")) and len(word) > 4:
        return word[:-2]
    if low.endswith("s") and not low.endswith(("ss", "us", "is")) and len(word) > 2:
        return word[:-1]
    return word


def _pluralize(word: str) -> str:
    low = word.lower()
    if low.endswith(("s", "x", "z", "ch", "sh")):
        return word + "es"
    if len(word) > 1 and low.endswith("y") and low[-2] not in "aeiou":
        return word[:-1] + "ies"
    return word + "s"


def _controller_class(raw_ctrl: str, modules: tuple[str, ...]) -> str:
    segs = [s for s in raw_ctrl.strip().strip("/").split("/") if s]
    camel_segs = [_camelize(s) for s in segs]
    if camel_segs:
        camel_segs[-1] = camel_segs[-1] if camel_segs[-1].endswith("Controller") else f"{camel_segs[-1]}Controller"
    full_segs = [*modules, *camel_segs]
    return "::".join(full_segs)


def _extract_symbol_set(m: re.Match[str] | None) -> set[str]:
    if not m:
        return set()
    raw_list = m.group(1) or m.group(2) or m.group(3)
    if raw_list is not None:
        return set(re.findall(r"[A-Za-z_][A-Za-z0-9_]*", raw_list))
    single = m.group(4) or m.group(5)
    return {single} if single else set()


def _filter_actions(
    actions: tuple[tuple[str, str, str], ...],
    tail: str,
) -> list[tuple[str, str, str]]:
    out = list(actions)
    only_set = _extract_symbol_set(_ONLY_LIST_RE.search(tail))
    if only_set:
        out = [a for a in out if a[0] in only_set]
    except_set = _extract_symbol_set(_EXCEPT_LIST_RE.search(tail))
    if except_set:
        out = [a for a in out if a[0] not in except_set]
    return out


def _record_route(
    out: list[RubyRouteMatch],
    seen: set[tuple[int, str]],
    lineno: int,
    method: str,
    full_path: str,
    owner: str | None,
    action: str | None,
) -> None:
    canon = canonicalize_route(method, full_path)
    if canon is None:
        return
    key = (lineno, canon.key)
    if key in seen:
        return
    seen.add(key)
    out.append(RubyRouteMatch(lineno, canon.method, canon.path, canon.key, owner, action, "rails"))


def _parse_verb_handler(
    rest: str,
    modules: tuple[str, ...],
    default_ctrl: str | None,
) -> tuple[str | None, str | None]:
    m_to = _TO_CTRL_ACT_RE.search(rest)
    if m_to:
        return _controller_class(m_to.group(1), modules), m_to.group(2)
    m_ctrl = _KW_CTRL_RE.search(rest)
    m_act = _KW_ACT_RE.search(rest)
    if m_ctrl and m_act:
        c = m_ctrl.group(1) or m_ctrl.group(2)
        a = m_act.group(1) or m_act.group(2)
        if c and a:
            return _controller_class(c, modules), a
    if default_ctrl:
        m_sym = _TO_SYM_ACT_RE.search(rest)
        if m_sym:
            return default_ctrl, m_sym.group(1)
        if m_act:
            a = m_act.group(1) or m_act.group(2)
            if a:
                return default_ctrl, a
        m_pos = _FIRST_POS_ARG_RE.match(rest)
        if m_pos and m_pos.group(2):
            return default_ctrl, m_pos.group(2)
    return None, None


def _parse_verb_methods(verb: str, rest: str) -> list[str]:
    if verb in _HTTP_VERBS:
        return [verb.upper()]
    if verb == "root":
        return ["GET"]
    m_via = _KW_VIA_RE.search(rest)
    if not m_via:
        return ["ANY"]
    raw_list = m_via.group(1) or m_via.group(2)
    if raw_list is not None:
        methods = [tok.upper() for tok in re.findall(r"[A-Za-z]+", raw_list) if tok.upper() in CANON_METHODS]
        return methods or ["ANY"]
    single = (m_via.group(3) or m_via.group(4) or "").upper()
    if single == "ALL":
        return ["ANY"]
    return [single] if single in CANON_METHODS else ["ANY"]


def _split_resource_names(args_str: str) -> tuple[list[str], str]:
    """Tách danh sách tên resource ở đầu (`:orders, :items, only: ...`) khỏi phần tuỳ chọn."""
    names: list[str] = []
    pos = 0
    for m in re.finditer(r"""\s*(?:['"]([A-Za-z0-9_/]+)['"]|:([A-Za-z_][A-Za-z0-9_]*))\s*(?:,|$)""", args_str):
        if m.start() != pos:
            break
        tok = m.group(1) or m.group(2)
        if tok:
            names.append(tok)
        pos = m.end()
        if not m.group(0).rstrip().endswith(","):
            break
    return names, args_str[pos:]


def _opens_block(line_no_do_strip: str) -> bool:
    if _DO_END_RE.search(line_no_do_strip):
        return True
    if _BLOCK_OPEN_KW_RE.match(line_no_do_strip) or _COND_OPEN_RE.match(line_no_do_strip):
        return not _END_LINE_RE.search(line_no_do_strip)
    return False


def _push_namespace_scope(line: str, cur: _ScopeFrame) -> _ScopeFrame:
    m_ns = _NAMESPACE_RE.match(line)
    if not m_ns:
        return cur
    raw_name, tail = m_ns.group(1), m_ns.group(2)
    m_path = _KW_PATH_RE.search(tail)
    path_seg = m_path.group(1) if m_path else raw_name
    m_mod = _KW_MODULE_RE.search(tail)
    mod_raw = (m_mod.group(1) or m_mod.group(2)) if m_mod else raw_name
    extra_mods = tuple(_camelize(seg) for seg in (mod_raw or "").split("/") if seg)
    return _ScopeFrame(
        prefix=join_route_prefix(cur.prefix, path_seg),
        modules=cur.modules + extra_mods,
        controller=cur.controller,
    )


def _push_scope_block(line: str, cur: _ScopeFrame) -> _ScopeFrame:
    m_sc = _SCOPE_RE.match(line)
    if not m_sc:
        return cur
    tail = m_sc.group(1)
    m_path = _KW_PATH_RE.search(tail)
    sub_path = m_path.group(1) if m_path else None
    if sub_path is None:
        m_pos = _FIRST_POS_ARG_RE.match(tail.strip())
        if m_pos and m_pos.group(1):
            sub_path = m_pos.group(1)
    m_mod = _KW_MODULE_RE.search(tail)
    extra_mods: tuple[str, ...] = ()
    if m_mod:
        mod_raw = m_mod.group(1) or m_mod.group(2) or ""
        extra_mods = tuple(_camelize(seg) for seg in mod_raw.split("/") if seg)
    return _ScopeFrame(
        prefix=join_route_prefix(cur.prefix, sub_path) if sub_path else cur.prefix,
        modules=cur.modules + extra_mods,
        controller=cur.controller,
    )


def _handle_resources(
    line: str,
    lineno: int,
    cur: _ScopeFrame,
    out: list[RubyRouteMatch],
    seen: set[tuple[int, str]],
) -> _ScopeFrame | None:
    m_res = _RESOURCES_RE.match(line)
    if not m_res:
        return None
    kind_kw, rest = m_res.group(1).lower(), m_res.group(2)
    clean_rest = _DO_END_RE.sub("", rest).strip()
    names, tail = _split_resource_names(clean_rest)
    if not names:
        return None

    is_singular = kind_kw == "resource"
    actions_spec = _SINGULAR_ACTIONS if is_singular else _PLURAL_ACTIONS
    filtered = _filter_actions(actions_spec, tail)

    m_path = _KW_PATH_RE.search(tail)
    m_ctrl = _KW_CTRL_RE.search(tail)
    m_mod = _KW_MODULE_RE.search(tail)
    extra_mods = tuple(_camelize(s) for s in ((m_mod.group(1) or m_mod.group(2) or "") if m_mod else "").split("/") if s)
    modules = cur.modules + extra_mods

    last_scope: _ScopeFrame | None = None
    for res_name in names:
        url_seg = m_path.group(1) if (m_path and len(names) == 1) else res_name
        base_path = join_route_prefix(cur.prefix, url_seg)
        ctrl_raw = (m_ctrl.group(1) or m_ctrl.group(2)) if (m_ctrl and len(names) == 1) else None
        if not ctrl_raw:
            ctrl_raw = _pluralize(res_name) if is_singular else res_name
        owner = _controller_class(ctrl_raw, modules)

        for action, meth, suffix in filtered:
            full = join_route_prefix(base_path, suffix) if suffix else base_path
            _record_route(out, seen, lineno, meth, full, owner, action)

        nested_prefix = base_path if is_singular else join_route_prefix(base_path, f":{_singularize(res_name)}_id")
        last_scope = _ScopeFrame(
            prefix=nested_prefix,
            modules=cur.modules,
            controller=owner,
            member_prefix=join_route_prefix(base_path, "{id}") if not is_singular else base_path,
        )
    return last_scope


def _emit_verb_route(
    verb: str,
    rest: str,
    lineno: int,
    cur: _ScopeFrame,
    out: list[RubyRouteMatch],
    seen: set[tuple[int, str]],
) -> None:
    sub: str | None = "/" if verb == "root" else None
    if sub is None:
        m_pos = _FIRST_POS_ARG_RE.match(rest)
        if m_pos:
            sub = m_pos.group(1) or m_pos.group(2)
    if sub is None:
        return
    base_pref = cur.prefix
    m_on = _KW_ON_RE.search(rest)
    if m_on:
        if m_on.group(1) == "member":
            base_pref = cur.member_prefix or cur.prefix
        elif cur.member_prefix and cur.prefix.endswith("_id"):
            base_pref = cur.prefix.rsplit("/", 1)[0] or "/"
    full_path = join_route_prefix(base_pref, sub)
    owner, action = _parse_verb_handler(rest, cur.modules, cur.controller)
    for meth in _parse_verb_methods(verb, rest):
        _record_route(out, seen, lineno, meth, full_path, owner, action)


def extract_ruby_server_routes(rel_path: str, text: str) -> list[RubyRouteMatch]:
    """Trích các route Rails HTTP từ `config/routes.rb` hoặc tệp `.rb` chứa route block."""
    del rel_path
    clean = _strip_ruby_comments_preserve_lines(text)
    out: list[RubyRouteMatch] = []
    seen: set[tuple[int, str]] = set()
    stack: list[_ScopeFrame] = [_ScopeFrame(prefix="", modules=(), controller=None)]

    for lineno, line in enumerate(clean.splitlines(), 1):
        if not line.strip():
            continue
        if _END_LINE_RE.match(line):
            if len(stack) > 1:
                stack.pop()
            continue

        cur = stack[-1]
        opens = _opens_block(line)

        if _NAMESPACE_RE.match(line) and opens:
            stack.append(_push_namespace_scope(line, cur))
            continue

        if _SCOPE_RE.match(line) and opens:
            stack.append(_push_scope_block(line, cur))
            continue

        m_ctrl_blk = _CONTROLLER_BLOCK_RE.match(line)
        if m_ctrl_blk and opens:
            owner = _controller_class(m_ctrl_blk.group(1), cur.modules)
            stack.append(_ScopeFrame(prefix=cur.prefix, modules=cur.modules, controller=owner))
            continue

        if _MEMBER_BLOCK_RE.match(line):
            stack.append(_ScopeFrame(prefix=cur.member_prefix or cur.prefix, modules=cur.modules, controller=cur.controller))
            continue

        if _COLLECTION_BLOCK_RE.match(line):
            base_pref = cur.prefix.rsplit("/", 1)[0] if cur.member_prefix and cur.prefix.endswith("_id") else cur.prefix
            stack.append(_ScopeFrame(prefix=base_pref or "/", modules=cur.modules, controller=cur.controller))
            continue

        res_scope = _handle_resources(line, lineno, cur, out, seen)
        if res_scope is not None:
            if opens:
                stack.append(res_scope)
            continue

        m_verb = _VERB_RE.match(line)
        if m_verb:
            _emit_verb_route(m_verb.group(1).lower(), m_verb.group(2), lineno, cur, out, seen)

        if opens:
            stack.append(cur)

    return out
