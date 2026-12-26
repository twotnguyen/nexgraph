"""Trích xuất route HTTP server cho Ruby on Rails (`config/routes.rb` và khối route Ruby)."""
from __future__ import annotations

import re
from dataclasses import dataclass

from nexgraph_engine.indexing.routes.canonical import CANON_METHODS, canonicalize_route, join_route_prefix
from nexgraph_engine.indexing.routes.ts_source import analyze_source, find_calls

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
_ONLY_LIST_RE = re.compile(r"""\bonly\s*:\s*(?:\[([^\]]*)\]|%i\[([^\]]*)\]|%w\[([^\]]*)\]|:([A-Za-z_]+)|['"]([A-Za-z_]+)['"])""")
_EXCEPT_LIST_RE = re.compile(r"""\bexcept\s*:\s*(?:\[([^\]]*)\]|%i\[([^\]]*)\]|%w\[([^\]]*)\]|:([A-Za-z_]+)|['"]([A-Za-z_]+)['"])""")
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


def _extract_symbol_set(m: re.Match[str] | None) -> set[str] | None:
    """Tập action trong `only:`/`except:`; `None` khi không có tuỳ chọn (khác `only: []` = tập rỗng)."""
    if not m:
        return None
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
    if only_set is not None:  # `only: []` → không sinh action CRUD nào (chỉ route lồng bên trong)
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


def _is_ruby_test_file(rel_path: str) -> bool:
    norm = "/" + rel_path.replace("\\", "/").lstrip("/")
    return norm.endswith(("_spec.rb", "_test.rb")) or "/spec/" in norm or "/test/" in norm


# --- Route do gem sinh ra (không nằm trong mã dự án nhưng là API thật của ứng dụng) ---
_DEVISE_FOR_RE = re.compile(r"^\s*devise_for\s+:([A-Za-z_][A-Za-z0-9_]*)")
_DEVISE_TOKEN_RE = re.compile(
    r"""^\s*mount_devise_token_auth_for\s+['"]([A-Za-z_][A-Za-z0-9_:]*)['"]\s*,\s*at:\s*['"]([^'"]+)['"]"""
)
_MOUNT_RE = re.compile(
    r"""^\s*mount\s+([A-Z][A-Za-z0-9_:.]*(?:\([^()]*\))?)\s*(?:=>\s*|,\s*at:\s*)['"]([^'"]+)['"]"""
)
_ACTIVEADMIN_ROUTES_RE = re.compile(r"^\s*ActiveAdmin\.routes\s*\(\s*self\s*\)")
_OPT_PATH_RE = re.compile(r"""\bpath\s*:\s*['"]([^'"]*)['"]""")
_CTRL_OVERRIDE_RE = re.compile(r"""\b(sessions|passwords|registrations|token_validations)\s*:\s*['"]([^'"]+)['"]""")

# (module, method, đường dẫn con, action) theo bảng route mặc định của Devise / devise_token_auth.
_DEVISE_ROUTES: tuple[tuple[str, str, str, str], ...] = (
    ("sessions", "GET", "sign_in", "new"),
    ("sessions", "POST", "sign_in", "create"),
    ("sessions", "DELETE", "sign_out", "destroy"),
    ("passwords", "GET", "password/new", "new"),
    ("passwords", "GET", "password/edit", "edit"),
    ("passwords", "PATCH", "password", "update"),
    ("passwords", "PUT", "password", "update"),
    ("passwords", "POST", "password", "create"),
    ("registrations", "GET", "cancel", "cancel"),
    ("registrations", "GET", "sign_up", "new"),
    ("registrations", "GET", "edit", "edit"),
    ("registrations", "PATCH", "", "update"),
    ("registrations", "PUT", "", "update"),
    ("registrations", "DELETE", "", "destroy"),
    ("registrations", "POST", "", "create"),
)
_DEVISE_TOKEN_ROUTES: tuple[tuple[str, str, str, str], ...] = (
    ("registrations", "POST", "", "create"),
    ("registrations", "PATCH", "", "update"),
    ("registrations", "PUT", "", "update"),
    ("registrations", "DELETE", "", "destroy"),
    ("sessions", "POST", "sign_in", "create"),
    ("sessions", "DELETE", "sign_out", "destroy"),
    ("passwords", "POST", "password", "create"),
    ("passwords", "PATCH", "password", "update"),
    ("passwords", "PUT", "password", "update"),
    ("passwords", "GET", "password/edit", "edit"),
    ("token_validations", "GET", "validate_token", "validate_token"),
)


def _statement_text(lines: list[str], idx: int, max_lines: int = 12) -> str:
    """Gom câu lệnh Ruby kéo dài nhiều dòng (hash `{ ... }` hoặc dòng kết thúc bằng dấu phẩy)."""
    parts = [lines[idx]]
    depth = lines[idx].count("{") - lines[idx].count("}")
    j = idx
    while (depth > 0 or parts[-1].rstrip().endswith(",")) and j + 1 < len(lines) and j - idx < max_lines:
        j += 1
        parts.append(lines[j])
        depth += lines[j].count("{") - lines[j].count("}")
    return " ".join(p.strip() for p in parts)


def _emit_gem_routes(
    stmt: str,
    lineno: int,
    cur: _ScopeFrame,
    out: list[RubyRouteMatch],
    seen: set[tuple[int, str]],
) -> bool:
    """Sinh route chuẩn cho `devise_for`, `mount_devise_token_auth_for`, `mount Engine => '/x'`, `ActiveAdmin.routes`."""
    m_token = _DEVISE_TOKEN_RE.match(stmt)
    if m_token:
        base = join_route_prefix(cur.prefix, m_token.group(2))
        overrides = dict(_CTRL_OVERRIDE_RE.findall(stmt))
        for module, method, sub, action in _DEVISE_TOKEN_ROUTES:
            owner = _controller_class(overrides[module], ()) if module in overrides else f"DeviseTokenAuth::{_camelize(module)}Controller"
            _record_route(out, seen, lineno, method, join_route_prefix(base, sub) if sub else base, owner, action)
        return True
    m_devise = _DEVISE_FOR_RE.match(stmt)
    if m_devise:
        is_admin = "ActiveAdmin::Devise" in stmt
        m_path = _OPT_PATH_RE.search(stmt)
        seg = m_path.group(1) if m_path else ("admin" if is_admin else m_devise.group(1))
        base = join_route_prefix(cur.prefix, seg)
        overrides = dict(_CTRL_OVERRIDE_RE.findall(stmt))
        modules = ("sessions", "passwords") if is_admin else ("sessions", "passwords", "registrations")
        default_ns = "ActiveAdmin::Devise" if is_admin else "Devise"
        for module, method, sub, action in _DEVISE_ROUTES:
            if module not in modules:
                continue
            owner = _controller_class(overrides[module], ()) if module in overrides else f"{default_ns}::{_camelize(module)}Controller"
            _record_route(out, seen, lineno, method, join_route_prefix(base, sub) if sub else base, owner, action)
        return True
    m_mount = _MOUNT_RE.match(stmt)
    if m_mount:
        engine = m_mount.group(1).split("(", 1)[0]
        _record_route(out, seen, lineno, "ANY", join_route_prefix(cur.prefix, m_mount.group(2)), engine, None)
        return True
    if _ACTIVEADMIN_ROUTES_RE.match(stmt):
        _record_route(out, seen, lineno, "ANY", join_route_prefix(cur.prefix, "admin"), "ActiveAdmin", None)
        return True
    return False


_RUBY_ROUTE_DSL = frozenset({
    "get", "post", "put", "patch", "delete", "options", "head", "match", "root", "resource", "resources",
})


def _route_call_lines(clean: str) -> dict[int, set[str]] | None:
    """{dòng → tên DSL route} cho các lời gọi không receiver (`get '/x'`, `resources :users`) lấy từ AST."""
    found = find_calls(clean, "ruby", _RUBY_ROUTE_DSL)
    if found is None:
        return None
    by_line: dict[int, set[str]] = {}
    for call in found:
        if call.receiver is None:
            by_line.setdefault(clean.count("\n", 0, call.name_start) + 1, set()).add(call.name)
    return by_line


def extract_ruby_server_routes(rel_path: str, text: str) -> list[RubyRouteMatch]:
    """Trích các route Rails HTTP từ `config/routes.rb` hoặc tệp `.rb` chứa route block."""
    if _is_ruby_test_file(rel_path):
        return []  # route giả dựng trong spec/test không phải route của ứng dụng
    view = analyze_source(text, "ruby")
    clean = view.clean
    route_calls = _route_call_lines(clean)
    out: list[RubyRouteMatch] = []
    seen: set[tuple[int, str]] = set()
    stack: list[_ScopeFrame] = [_ScopeFrame(prefix="", modules=(), controller=None)]

    raw_lines = clean.splitlines(keepends=True)
    all_lines = [ln.rstrip("\r\n") for ln in raw_lines]
    line_start = 0
    for lineno, (raw_line, line) in enumerate(zip(raw_lines, all_lines, strict=True), 1):
        offset, line_start = line_start, line_start + len(raw_line)
        if not line.strip():
            continue
        if view.in_string(offset + len(line) - len(line.lstrip())):
            continue  # mã route nằm trong chuỗi/heredoc (script sinh mã), không phải route thật
        if _END_LINE_RE.match(line):
            if len(stack) > 1:
                stack.pop()
            continue

        cur = stack[-1]
        opens = _opens_block(line)

        if ("devise" in line or "mount" in line or "ActiveAdmin" in line) and _emit_gem_routes(
            _statement_text(all_lines, lineno - 1), lineno, cur, out, seen
        ):
            if opens:
                stack.append(cur)
            continue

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

        first_word = line.split(None, 1)[0] if line.strip() else ""
        if route_calls is not None and first_word in _RUBY_ROUTE_DSL and first_word not in route_calls.get(lineno, ()):
            continue  # AST: không phải lời gọi DSL route (vd biến/hash key trùng tên `get`, `resources`)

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
