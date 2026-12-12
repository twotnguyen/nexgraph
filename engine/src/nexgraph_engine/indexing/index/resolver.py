"""Giai đoạn 2: nối tham chiếu chưa phân giải thành cạnh có bằng chứng và mã quy tắc nguồn gốc (`loai_con = rule_id`).

Nguyên tắc: chỉ tạo cạnh khi có đúng một ứng viên ở mức đầu tiên có ứng viên; nhiều ứng viên thì không đoán.
Điểm: 0,9 (cùng lớp/cùng tệp), 0,8 (tệp đã import), 0,5 (duy nhất trong project). Import khớp đường dẫn là chắc chắn (EXTRACTED).
"""
from __future__ import annotations

import posixpath
import re
from collections import defaultdict
from collections.abc import Iterable
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from nexgraph_engine.adapters.graphify.extract import _file_node_id

from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.indexing.index.call_order import apply_call_order_to_store
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, Node, UnresolvedRef

TYPE_KINDS = {NodeKind.CLASS, NodeKind.WIDGET, NodeKind.MIXIN, NodeKind.ENUM, NodeKind.TYPE}
SAME_SCOPE, IMPORTED, GLOBAL = 0.9, 0.8, 0.5

# Danh mục `rule_id` tường minh cho cột `canh.loai_con` (W1.2 provenance, đều <= 50 ký tự).
RULE_IMPORTS_PACKAGE = "imports.package"
RULE_IMPORTS_RELATIVE = "imports.relative"
RULE_IMPORTS_INCLUDE = "imports.include"
RULE_IMPORTS_GID = "imports.gid"
RULE_IMPORTS_BASENAME = "imports.basename"

RULE_HERITAGE_SAME_FILE = "heritage.same_file"
RULE_HERITAGE_IMPORTED = "heritage.imported"
RULE_HERITAGE_GLOBAL = "heritage.global_unique"
RULE_HERITAGE_ALIAS = "heritage.import_alias"
RULE_HERITAGE_MIXIN = "heritage.mixin"
RULE_HERITAGE_ON = "heritage.on"

RULE_CALLS_SAME_CLASS = "calls.same_class"
RULE_CALLS_SAME_FILE = "calls.same_file"
RULE_CALLS_THIS_MEMBER = "calls.this_member"
RULE_CALLS_TYPED_RECEIVER = "calls.typed_receiver"
RULE_CALLS_SELF_FIELD_RECEIVER = "calls.self_field_receiver"
RULE_CALLS_CONSTRUCT = "calls.construct"
RULE_CALLS_MODULE_MEMBER = "calls.module_member"
RULE_CALLS_IMPORT_ALIAS = "calls.import_alias"
RULE_CALLS_IMPORTED = "calls.imported"
RULE_CALLS_GLOBAL = "calls.global_unique"
RULE_CALLS_GENERATED_FROMJSON = "calls.generated_fromjson"

RULE_DOCUMENTS_MEMBER = "documents.member"
RULE_DOCUMENTS_GLOBAL = "documents.global"

_DART_GEN_JSON_RE = re.compile(r"^_\$([A-Z][A-Za-z0-9_]*)(?:FromJson|ToJson)$")
_GENERIC_CALL_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)<([A-Za-z_][A-Za-z0-9_]*)>\(\)$")


@dataclass(frozen=True)
class _Hit:
    node: Node
    score: float
    rule_id: str


def _package_name(pubspec_text: str | None) -> str | None:
    m = re.search(r"^name:\s*([A-Za-z0-9_]+)", pubspec_text or "", re.M)
    return m.group(1) if m else None


@lru_cache(maxsize=200_000)
def _gid(rel_path: str) -> str:
    """Id tệp theo bộ trích xuất đa ngôn ngữ; hàm thuần của đường dẫn nên nhớ lại giữa các lần refresh."""
    return _file_node_id(Path(rel_path))


def _short_qualified(n: Node) -> str:
    """Tên ngắn chuẩn hoá cho nút kiểu Graphify (`repo.py::find_user()` -> `find_user`)."""
    q = n.qualified_name
    if "::" in q:
        q = q.split("::", 1)[1]
    return q.removesuffix("()")


class _Index:
    def __init__(self, nodes: list[Node]) -> None:
        self.by_id = {n.id: n for n in nodes}
        self.files = {n.file for n in nodes if n.kind == NodeKind.FILE and n.file}
        # Bộ trích xuất đa ngôn ngữ (generic.py) đặt tên import là id tệp của nó (`pkg/mod.py` -> `pkg_mod`).
        by_gid: dict[str, list[str]] = defaultdict(list)
        for f in self.files:
            if not f.endswith(".dart"):
                by_gid[_gid(f)].append(f)
        self.file_by_gid = {g: fs[0] for g, fs in by_gid.items() if len(fs) == 1}  # trùng id thì không đoán
        self.files_by_name: dict[str, list[str]] = defaultdict(list)
        for f in self.files:
            self.files_by_name[posixpath.basename(f)].append(f)
        self.types: dict[str, dict[str, list[Node]]] = defaultdict(lambda: defaultdict(list))
        self.funcs: dict[str, dict[str, list[Node]]] = defaultdict(lambda: defaultdict(list))
        self.members: dict[tuple[str, str], dict[str, list[Node]]] = defaultdict(lambda: defaultdict(list))
        self.g_types: dict[str, list[Node]] = defaultdict(list)
        self.g_funcs: dict[str, list[Node]] = defaultdict(list)
        for n in nodes:
            if not n.file:
                continue
            short_q = _short_qualified(n)
            if n.kind in TYPE_KINDS:
                self.types[n.file][n.qualified_name].append(n)
                self.g_types[n.qualified_name].append(n)
                if short_q and short_q != n.qualified_name:
                    self.types[n.file][short_q].append(n)
                    self.g_types[short_q].append(n)
            elif n.kind == NodeKind.FUNCTION:
                self.funcs[n.file][n.qualified_name].append(n)
                self.g_funcs[n.qualified_name].append(n)
                if short_q and short_q != n.qualified_name:
                    self.funcs[n.file][short_q].append(n)
                    self.g_funcs[short_q].append(n)
            elif n.kind == NodeKind.METHOD:
                bare_label = n.label.removesuffix("()")
                raw_owner = n.qualified_name.rsplit(".", 1)[0] if "." in n.qualified_name else None
                if raw_owner is not None:
                    self.members[(n.file, raw_owner)][n.label].append(n)
                    if bare_label and bare_label != n.label:
                        self.members[(n.file, raw_owner)][bare_label].append(n)
                if "::" in n.qualified_name and "." in short_q:
                    short_owner, short_name = short_q.rsplit(".", 1)
                    if short_owner != raw_owner:
                        self.members[(n.file, short_owner)][short_name].append(n)
                        if bare_label and bare_label != short_name:
                            self.members[(n.file, short_owner)][bare_label].append(n)

    @staticmethod
    def owner_of(src: Node) -> str | None:
        if src.kind != NodeKind.METHOD:
            return None
        q = src.qualified_name.split("::", 1)[1] if "::" in src.qualified_name else src.qualified_name
        return q.rsplit(".", 1)[0] if "." in q else None


def _only(cands: list[Node]) -> Node | None:
    return cands[0] if len(cands) == 1 else None


def _only_str(cands: list[str]) -> str | None:
    return cands[0] if len(cands) == 1 else None


def _include_target(idx: _Index, uri: str, src_file: str) -> str | None:
    """Tệp cho `#include <a/b.h>`: khớp theo **đoạn** đường dẫn, không khớp mỗi tên tệp.

    Nhiều ứng viên → chọn tệp có thư mục gần tệp đang include nhất nếu phân định được duy nhất; không thì bỏ.
    """
    if not uri:
        return None
    cands = sorted(f for f in idx.files if f == uri or f.endswith("/" + uri))
    if len(cands) <= 1:
        return cands[0] if cands else None
    base = posixpath.dirname(src_file)

    def distance(path: str) -> tuple[int, int]:
        rel = posixpath.relpath(path, base or ".")
        return (sum(1 for part in rel.split("/") if part == ".."), len(rel))

    best = min(cands, key=distance)
    return best if sum(1 for c in cands if distance(c) == distance(best)) == 1 else None


def _module_path(rel: str) -> str:
    """Đường dẫn tệp → đường dẫn mô-đun Python: `app/models.py` → `app.models`."""
    head, _, name = rel.rpartition("/")
    stem = name.rsplit(".", 1)[0] if "." in name else name
    return f"{head.replace('/', '.')}.{stem}" if head else stem


def _levels(levels: list[tuple[list[Node], float, str]]) -> _Hit | None:
    """Mức đầu tiên có ứng viên quyết định: đúng một thì chọn, nhiều hơn thì bỏ (không đoán)."""
    for cands, score, rule_id in levels:
        if cands:
            n = _only(cands)
            return _Hit(n, score, rule_id) if n else None
    return None


SUBSET_MAX_REFS = 20_000  # nhiều tham chiếu hơn mức này (lập chỉ mục đầy đủ) thì nạp cả đồ thị rẻ hơn


def _candidate_nodes(store: GraphStore, pending: list[tuple[int, UnresolvedRef]],
                     bindings: dict[str, dict[str, str]]):
    """Các nút mà lần phân giải này có thể chạm tới.

    Mọi tra cứu trong `_Index` đều theo khoá chính xác (tên đầy đủ của kiểu/hàm, nhãn của phương thức, id nút nguồn),
    và mọi khoá đều rút ra từ tên tham chiếu, kiểu biến đã ghi hoặc lớp chứa nút nguồn. Nạp đúng các nút mang những
    tên đó cho cùng kết quả với nạp cả đồ thị, mà không phải dựng 215.000 đối tượng mỗi lần cập nhật một tệp.
    """
    if len(pending) > SUBSET_MAX_REFS:
        return store.all_nodes()
    names: set[str] = set()
    for _, ref in pending:
        names.add(ref.source)
        raw = ref.name
        for prefix in ("mixin:", "on:"):
            if raw.startswith(prefix):
                raw = raw[len(prefix):]
        for form in (raw, raw.replace("()", ""), raw.replace("::", "."), re.sub(r"<[^>]*>|\[\]", "", raw)):
            names.add(form)
            for part in form.split("."):
                names.add(part)
                if part and not part.endswith("()"):
                    names.add(f"{part}()")
            for targ in re.findall(r"<([A-Za-z_][A-Za-z0-9_]*)>", raw):
                names.add(targ)
            m_gen = _DART_GEN_JSON_RE.match(raw)
            if m_gen:
                names.add(m_gen.group(1))
    for owner in store.pending_ref_owners():
        names.add(owner)
        names.add(owner.rsplit(".", 1)[0])
    for table in bindings.values():
        for val in table.values():
            names.add(val)
            names.update(val.split("."))
    return store.nodes_for_names(names)


_ALIAS_PREFIX = "alias:"


def _import_aliases(bindings: dict[str, dict[str, str]]) -> dict[str, dict[str, tuple[str | None, str]]]:
    """Tách bí danh import (`alias:<local> -> <module>.<orig>` hoặc `<orig>`) theo tệp."""
    out: dict[str, dict[str, tuple[str | None, str]]] = {}
    for owner_id, table in bindings.items():
        if not owner_id.endswith("#file"):
            continue
        file = owner_id[:-5]
        for key, spec in table.items():
            if not key.startswith(_ALIAS_PREFIX) or not spec:
                continue
            local = key[len(_ALIAS_PREFIX):]
            if not local:
                continue
            if "." in spec:
                mod, orig = spec.rsplit(".", 1)
                out.setdefault(file, {})[local] = (mod or None, orig)
            else:
                out.setdefault(file, {})[local] = (None, spec)
    return out


class _Resolver:
    """Phân giải 4 nhóm tham chiếu: import, kế thừa/triển khai, lời gọi và tài liệu."""

    def __init__(
        self,
        idx: _Index,
        bindings: dict[str, dict[str, str]],
        import_aliases: dict[str, dict[str, tuple[str | None, str]]],
        package_name: str | None,
        initial_imports: Iterable[tuple[str, str, str | None]],
    ) -> None:
        self.idx = idx
        self.bindings = bindings
        self.import_aliases = import_aliases
        self.package_name = package_name
        self.resolved: list[int] = []
        self.new_edges: list[Edge] = []
        self.imports: dict[str, list[tuple[str, str | None]]] = defaultdict(list)  # tệp -> [(tệp đích, subtype)]
        for src_file, dst_file, st in initial_imports:  # import đã phân giải ở lần trước (cập nhật tăng dần)
            self.imports[src_file].append((dst_file, st))

    def _add_edge(
        self,
        ref: UnresolvedRef,
        target: Node,
        type_: EdgeType,
        score: float,
        subtype: str | None = None,
        exact: bool = False,
    ) -> None:
        self.new_edges.append(
            Edge(
                source=ref.source,
                target=target.id,
                type=type_,
                subtype=subtype,
                confidence=Confidence.EXTRACTED if exact else Confidence.INFERRED,
                confidence_score=1.0 if exact else score,
                origin=Origin.RESOLVER,
                line=ref.line,
                col=ref.col,
            )
        )

    def _import_target(self, src_file: str, uri: str) -> tuple[str | None, str]:
        if uri.startswith("<") and uri.endswith(">"):  # `#include <a/b.h>`
            # Header hệ thống không có trong dự án thì không khớp tệp nào → không cạnh, không tạo nút.
            return _include_target(self.idx, uri[1:-1].strip(), src_file), RULE_IMPORTS_INCLUDE
        target_rel: str | None = None
        rule = RULE_IMPORTS_RELATIVE
        if uri.startswith("package:"):
            m = re.match(r"package:([^/]+)/(.+)", uri)
            if m and self.package_name and m.group(1) == self.package_name:
                target_rel = f"lib/{m.group(2)}"
                rule = RULE_IMPORTS_PACKAGE
        elif ":" not in uri.split("/")[0]:
            joined = posixpath.normpath(posixpath.join(posixpath.dirname(src_file), uri))
            target_rel = joined if not joined.startswith("..") else None
            rule = RULE_IMPORTS_RELATIVE
        if (not target_rel or target_rel not in self.idx.files) and not src_file.endswith(".dart"):
            # `#include "x/y.h"` qua thư mục -I: tệp duy nhất trong dự án có đường dẫn kết thúc bằng `x/y.h`
            by_gid = self.idx.file_by_gid.get(uri)
            if by_gid:
                return by_gid, RULE_IMPORTS_GID
            by_name = self.idx.files_by_name.get(posixpath.basename(uri), [])
            matched = _only_str([f for f in by_name if f == uri or f.endswith("/" + uri)])
            return matched, RULE_IMPORTS_BASENAME
        return target_rel, rule

    def resolve_imports(self, pending: list[tuple[int, UnresolvedRef]]) -> None:
        explicit_parts: set[tuple[str, str]] = set()
        resolved_parts: list[tuple[str, str]] = []
        for ref_id, ref in pending:
            if ref.type != EdgeType.IMPORTS:
                continue
            src = self.idx.by_id.get(ref.source)
            if src is None or not src.file:
                continue
            subtype: str | None = None
            uri = ref.name
            # Giữ nguyên `'export'` và `'part'` để tương thích với `GraphStore.has_export_edges()` và `_visible()`.
            for prefix, st in (("export:", "export"), ("part:", "part")):
                if uri.startswith(prefix):
                    uri, subtype = uri[len(prefix):], st
            target_rel, rule_id = self._import_target(src.file, uri)
            if target_rel and target_rel in self.idx.files and target_rel != src.file:
                self._add_edge(ref, self.idx.by_id[f"{target_rel}#file"], EdgeType.IMPORTS, 1.0, subtype or rule_id, exact=True)
                self.imports[src.file].append((target_rel, subtype or rule_id))
                if subtype == "part":
                    explicit_parts.add((src.file, target_rel))
                    resolved_parts.append((src.file, target_rel))
                self.resolved.append(ref_id)
        # W2.3: bảo đảm `part` / `part of` luôn hai chiều nội bộ ngay cả khi tệp con dùng `part of my_lib;`.
        for src_file, target_rel in resolved_parts:
            if (target_rel, src_file) not in explicit_parts:
                rev_src = self.idx.by_id.get(f"{target_rel}#file")
                rev_dst = self.idx.by_id.get(f"{src_file}#file")
                if rev_src is not None and rev_dst is not None:
                    self.new_edges.append(
                        Edge(
                            source=rev_src.id, target=rev_dst.id, type=EdgeType.IMPORTS, subtype="part",
                            confidence=Confidence.EXTRACTED, confidence_score=1.0, origin=Origin.RESOLVER, line=1, col=0,
                        )
                    )
                    self.imports[target_rel].append((src_file, "part"))
                    explicit_parts.add((target_rel, src_file))

    def _visible(self, file: str) -> list[str]:
        out = [t for t, _ in self.imports.get(file, [])]
        for t, st in list(self.imports.get(file, [])):  # export một cấp; tệp `part` chia sẻ import của thư viện gốc
            if st == "part":
                out += [x for x, _ in self.imports.get(t, []) if x != file]
            else:
                out += [x for x, xst in self.imports.get(t, []) if xst in ("export", "part") and x != file]
        return list(dict.fromkeys(out))

    def _module_file(self, file: str, prefix: str) -> str | None:
        """Tệp của mô-đun đã import khớp `prefix` (`models`, `app.models`); mơ hồ thì bỏ."""
        if not prefix:
            return None
        vis = self._visible(file)
        cands = [f for f in vis if (path := _module_path(f)) == prefix or path.endswith("." + prefix)]
        if not cands:
            for suffix in (".__init__", ".index"):
                target_prefix = prefix + suffix
                cands = [
                    f for f in vis
                    if (path := _module_path(f)) == target_prefix or path.endswith("." + target_prefix)
                ]
                if cands:
                    break
        return _only_str(cands)

    def _module_member(self, file: str, prefix: str, name: str) -> _Hit | None:
        """`mod.Class(...)` / `app.models.User(...)`: tìm kiểu/hàm cùng tên trong tệp mô-đun đã import."""
        target = self._module_file(file, prefix)
        if target is None:
            return None
        n = _only(self.idx.types.get(target, {}).get(name, []) + self.idx.funcs.get(target, {}).get(name, []))
        return _Hit(n, IMPORTED, RULE_CALLS_MODULE_MEMBER) if n else None

    def _resolve_alias_symbol(self, file: str, local_name: str, *, types_only: bool = False) -> _Hit | None:
        spec = self.import_aliases.get(file, {}).get(local_name)
        if spec is None:
            return None
        alias_rule = RULE_HERITAGE_ALIAS if types_only else RULE_CALLS_IMPORT_ALIAS
        target_mod, orig = spec
        if target_mod:
            target = self._module_file(file, target_mod)
            if target is not None:
                cands = self.idx.types.get(target, {}).get(orig, [])
                if not types_only:
                    cands = cands + self.idx.funcs.get(target, {}).get(orig, [])
                n = _only(cands)
                if n is not None:
                    return _Hit(n, IMPORTED, alias_rule)
        vis_t = [n for f in self._visible(file) for n in self.idx.types.get(f, {}).get(orig, [])]
        if types_only:
            return _levels([(vis_t, IMPORTED, alias_rule), (self.idx.g_types.get(orig, []), GLOBAL, alias_rule)])
        vis_f = [n for f in self._visible(file) for n in self.idx.funcs.get(f, {}).get(orig, [])]
        return _levels([
            (vis_f + vis_t, IMPORTED, alias_rule),
            (self.idx.g_funcs.get(orig, []) + self.idx.g_types.get(orig, []), GLOBAL, alias_rule),
        ])

    def _find_type(self, name: str, file: str) -> _Hit | None:
        vis = [n for f in self._visible(file) for n in self.idx.types.get(f, {}).get(name, [])]
        hit = _levels([
            (self.idx.types.get(file, {}).get(name, []), SAME_SCOPE, RULE_HERITAGE_SAME_FILE),
            (vis, IMPORTED, RULE_HERITAGE_IMPORTED),
            (self.idx.g_types.get(name, []), GLOBAL, RULE_HERITAGE_GLOBAL),
        ])
        if hit is not None:
            return hit
        return self._resolve_alias_symbol(file, name, types_only=True)

    def resolve_heritage(self, pending: list[tuple[int, UnresolvedRef]]) -> None:
        for ref_id, ref in pending:
            if ref.type not in (EdgeType.INHERITS, EdgeType.IMPLEMENTS):
                continue
            src = self.idx.by_id.get(ref.source)
            if src is None or not src.file:
                continue
            name, subtype = ref.name, None
            for prefix, rule in (("mixin:", RULE_HERITAGE_MIXIN), ("on:", RULE_HERITAGE_ON)):
                if name.startswith(prefix):
                    name, subtype = name[len(prefix):], rule
            hit = self._find_type(name, src.file)
            if hit and hit.node.id != src.id:
                self._add_edge(ref, hit.node, ref.type, hit.score, subtype or hit.rule_id)
                self.resolved.append(ref_id)

    def _member(self, hit: _Hit, name: str, *, rule_id: str) -> _Hit | None:
        if not hit.node.file:
            return None
        n = _only(self.idx.members.get((hit.node.file, hit.node.qualified_name), {}).get(name, []))
        return _Hit(n, hit.score, rule_id) if n else None

    def _receiver_type(self, src: Node, recv: str) -> str | None:
        if not src.file:
            return None
        owner = _Index.owner_of(src)
        owner_id = (
            next(
                (n.id for k in TYPE_KINDS for n in self.idx.types.get(src.file, {}).get(owner or "", []) if n.kind == k),
                None,
            )
            if owner
            else None
        )
        return (
            self.bindings.get(src.id, {}).get(recv)
            or (self.bindings.get(owner_id, {}).get(recv) if owner_id else None)
            or self.bindings.get(f"{src.file}#file", {}).get(recv)
        )

    def _resolve_bare_call(self, file: str, owner: str | None, name: str) -> _Hit | None:
        own = self.idx.members.get((file, owner), {}).get(name, []) if owner else []
        hit = _levels([
            (own, SAME_SCOPE, RULE_CALLS_SAME_CLASS),
            (self.idx.funcs.get(file, {}).get(name, []) + self.idx.types.get(file, {}).get(name, []), SAME_SCOPE, RULE_CALLS_SAME_FILE),
        ])
        if hit is None:
            hit = self._resolve_alias_symbol(file, name)
        if hit is None:
            vis_f = [n for f in self._visible(file) for n in self.idx.funcs.get(f, {}).get(name, [])]
            vis_t = [n for f in self._visible(file) for n in self.idx.types.get(f, {}).get(name, [])]
            hit = _levels([
                (vis_f + vis_t, IMPORTED, RULE_CALLS_IMPORTED),
                (self.idx.g_funcs.get(name, []) + self.idx.g_types.get(name, []), GLOBAL, RULE_CALLS_GLOBAL),
            ])
        return hit

    def _resolve_two_part_call(
        self, src: Node, file: str, owner: str | None, recv: str, name: str
    ) -> tuple[_Hit | None, str | None]:
        if recv == "this":
            own = self.idx.members.get((file, owner), {}).get(name, []) if owner else []
            return _levels([(own, SAME_SCOPE, RULE_CALLS_THIS_MEMBER)]), None
        hit: _Hit | None = None
        subtype: str | None = None
        tname = recv if recv[:1].isupper() else self._receiver_type(src, recv)
        type_hit = self._find_type(tname, file) if tname else None
        if type_hit:
            hit = self._member(type_hit, name, rule_id=RULE_CALLS_TYPED_RECEIVER)
            if hit is None and recv[:1].isupper():  # `Type.named(...)`: constructor có tên
                hit, subtype = type_hit, RULE_CALLS_CONSTRUCT
        if hit is None:
            hit = self._module_member(file, recv, name)  # `models.User(...)` với `import ... as models`
        if hit is None and recv in self.import_aliases.get(file, {}):
            target_mod, orig = self.import_aliases[file][recv]
            mod_spec = f"{target_mod}.{orig}" if target_mod else orig
            hit = self._module_member(file, mod_spec, name)
            if hit is not None:
                hit = _Hit(hit.node, hit.score, RULE_CALLS_IMPORT_ALIAS)
        return hit, subtype

    def _resolve_call_parts(
        self, src: Node, file: str, owner: str | None, parts: list[str]
    ) -> tuple[_Hit | None, str | None]:
        if len(parts) == 1:
            return self._resolve_bare_call(file, owner, parts[0]), None
        if len(parts) == 2:
            return self._resolve_two_part_call(src, file, owner, parts[0], parts[1])
        if len(parts) == 3 and parts[0] in ("self", "this"):
            # `self.repo.save()`: kiểu của `self.repo` lấy từ bảng kiểu của lớp (gán hoặc chú thích).
            tname = self._receiver_type(src, parts[1])
            type_hit = self._find_type(tname, file) if tname else None
            return (self._member(type_hit, parts[2], rule_id=RULE_CALLS_SELF_FIELD_RECEIVER) if type_hit else None), None
        if len(parts) > 2:
            mod_hit = self._module_member(file, ".".join(parts[:-1]), parts[-1])  # `app.models.User(...)`
            if mod_hit is not None:
                return mod_hit, None
            return self._resolve_chained_call(src, file, owner, ".".join(parts))
        return None, None

    def _file_binding(self, file: str, key: str) -> str | None:
        val = self.bindings.get(f"{file}#file", {}).get(key)
        if val:
            return val
        for vis in self._visible(file):
            val = self.bindings.get(f"{vis}#file", {}).get(key)
            if val:
                return val
        return None

    def _resolve_chain_root(self, src: Node, file: str, owner: str | None, seg: str) -> _Hit | None:
        if seg in ("this", "self"):
            return self._find_type(owner, file) if owner else None
        m_gen = _GENERIC_CALL_RE.match(seg)
        if m_gen:
            fn_name, type_arg = m_gen.group(1), m_gen.group(2)
            # Chỉ tin kiểu tham số `<User>` khi hàm thực sự khai báo trả về tham số kiểu (`ret_tparam:fn`)
            # hoặc là lời gọi khởi tạo trực tiếp `Type<...>()`.
            if fn_name[:1].isupper():
                return self._find_type(fn_name, file)
            if self._file_binding(file, f"ret_tparam:{fn_name}") is not None:
                return self._find_type(type_arg, file)
            return None
        if seg.endswith("[]"):
            base = seg[:-2]
            elem_type = self._receiver_type(src, f"elem:{base}")
            return self._find_type(elem_type, file) if elem_type else None
        if seg.endswith("()"):
            base = seg[:-2]
            if base[:1].isupper():
                return self._find_type(base, file)
            ret_type = self._file_binding(file, f"ret:{base}")
            return self._find_type(ret_type, file) if ret_type else None
        tname = seg if seg[:1].isupper() else self._receiver_type(src, seg)
        return self._find_type(tname, file) if tname else None

    def _advance_chain(self, cur: _Hit, seg: str, fallback_file: str) -> _Hit | None:
        cls_bindings = self.bindings.get(cur.node.id, {})
        scope_file = cur.node.file or fallback_file
        m_gen = _GENERIC_CALL_RE.match(seg)
        if m_gen:
            m_name, type_arg = m_gen.group(1), m_gen.group(2)
            if cls_bindings.get(f"ret_tparam:{m_name}") is not None:
                return self._find_type(type_arg, fallback_file)
            return None
        if seg.endswith("[]"):
            elem_t = cls_bindings.get(f"elem:{seg[:-2]}")
            return self._find_type(elem_t, scope_file) if elem_t else None
        if seg.endswith("()"):
            ret_t = cls_bindings.get(f"ret:{seg[:-2]}")
            return self._find_type(ret_t, scope_file) if ret_t else None
        fld_t = cls_bindings.get(seg)
        return self._find_type(fld_t, scope_file) if fld_t else None

    def _resolve_chained_call(self, src: Node, file: str, owner: str | None, raw_name: str) -> tuple[_Hit | None, str | None]:
        """W2.3: giải chuỗi receiver có kiểu xác định (`svc.getRepo().save`, `getTyped<User>().save`, `repos[].save`).

        Nếu bất kỳ mắt xích nào không rõ kiểu trả về/kiểu phần tử → trả None (không đoán mò gây WRONG-TARGET).
        """
        segs = raw_name.split(".")
        if len(segs) < 2:
            return None, None
        cur = self._resolve_chain_root(src, file, owner, segs[0])
        if cur is None:
            return None, None
        for seg in segs[1:-1]:
            cur = self._advance_chain(cur, seg, file)
            if cur is None:
                return None, None
        method = segs[-1].removesuffix("()")
        return self._member(cur, method, rule_id=RULE_CALLS_TYPED_RECEIVER), None

    def resolve_calls(self, pending: list[tuple[int, UnresolvedRef]]) -> None:
        for ref_id, ref in pending:
            if ref.type != EdgeType.CALLS:
                continue
            src = self.idx.by_id.get(ref.source)
            if src is None or not src.file:
                continue
            raw_name = ref.name
            if raw_name.startswith("await:"):
                # W2.3: tuyệt đối không đoán mục tiêu trên biểu thức `await` chưa rõ kiểu tĩnh; giữ nguyên trạng thái `that_bai`.
                continue
            if any(tok in raw_name for tok in ("()", "<", "[]")) and "." in raw_name:
                hit, subtype = self._resolve_chained_call(src, src.file, _Index.owner_of(src), raw_name)
            else:
                parts = raw_name.replace("()", "").split(".")
                hit, subtype = self._resolve_call_parts(src, src.file, _Index.owner_of(src), parts)
                if hit is None and len(parts) == 1 and src.file.endswith(".dart"):
                    m_gen = _DART_GEN_JSON_RE.match(parts[0])
                    if m_gen and self.bindings.get(f"{src.file}#file", {}).get("part_g_dart") == "1":
                        target = _only(self.idx.types.get(src.file, {}).get(m_gen.group(1), []))
                        if target is not None:
                            hit, subtype = _Hit(target, SAME_SCOPE, RULE_CALLS_GENERATED_FROMJSON), RULE_CALLS_GENERATED_FROMJSON
            if hit is None:
                continue
            if hit.node.kind in TYPE_KINDS and subtype is None:
                subtype = RULE_CALLS_CONSTRUCT
            self._add_edge(ref, hit.node, EdgeType.CALLS, hit.score, subtype or hit.rule_id)
            self.resolved.append(ref_id)

    def resolve_documents(self, pending: list[tuple[int, UnresolvedRef]]) -> None:
        for ref_id, ref in pending:
            if ref.type != EdgeType.DOCUMENTS or ref.source not in self.idx.by_id:
                continue
            name = ref.name.replace("::", ".")
            if "." in name:
                owner, x = name.rsplit(".", 1)
                cands = [n for (_, o), names in self.idx.members.items() if o == owner for n in names.get(x, [])]
                hit = _levels([(cands + self.idx.g_types.get(name, []), IMPORTED, RULE_DOCUMENTS_MEMBER)])
            else:
                hit = _levels([(self.idx.g_types.get(name, []) + self.idx.g_funcs.get(name, []), GLOBAL, RULE_DOCUMENTS_GLOBAL)])
            if hit:
                self._add_edge(ref, hit.node, EdgeType.DOCUMENTS, hit.score, hit.rule_id)
                self.resolved.append(ref_id)


def resolve_references(
    store: GraphStore,
    *,
    package_name: str | None,
    created_out: list[Edge] | None = None,
    root: Path | None = None,
) -> tuple[int, int]:
    bindings = store.bindings()
    import_aliases = _import_aliases(bindings)
    pending = store.pending_refs()
    idx = _Index(list(_candidate_nodes(store, pending, bindings)))
    resolver = _Resolver(idx, bindings, import_aliases, package_name, store.import_edges())
    resolver.resolve_imports(pending)
    resolver.resolve_heritage(pending)
    resolver.resolve_calls(pending)
    resolver.resolve_documents(pending)

    inserted = store.insert_edges(resolver.new_edges)
    created = len(inserted)
    if created_out is not None:
        # Chỉ báo cáo cạnh thật sự được chèn: cạnh trùng (RB16) hoặc vi phạm RB22 đã bị bỏ qua.
        created_out.extend(inserted)
    store.delete_refs(resolver.resolved)
    remaining = store.fail_pending_refs()
    if root is not None:
        caller_files = {
            src.file
            for e in inserted
            if e.type == EdgeType.CALLS
            and (src := idx.by_id.get(e.source)) is not None
            and src.file
        }
        if caller_files:
            apply_call_order_to_store(store, root, files=caller_files)
    store.commit()
    return created, remaining
