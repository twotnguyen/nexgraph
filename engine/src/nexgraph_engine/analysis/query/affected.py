# Copyright 2026 Safi Shamsi and the Graphify contributors (affected traversal and Java override arity logic in graphify/affected.py)
# Copyright 2026 Nguyễn Ngọc Tình, Nguyễn Hoàng Tùng, Võ Thành Đông (NexGraph SQLite-native implementation)
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
#
# Notice of modification (Apache-2.0 §4(b)):
# Java override arity/erased-parameter matching and reverse-impact stepping-stone
# semantics adapted from Graphify (`graphify/affected.py`, v0.9.120, Apache-2.0)
# and reimplemented natively against NexGraph's SQLite multigraph (`graph.db`).

"""Truy vết ảnh hưởng ngược `affected()` chạy thẳng trên SQLite (MCP tool #12, khớp Graphify).

Hỗ trợ:
- Một hoặc nhiều hạt giống (id nút, `tệp::KýHiệu`, đường dẫn tệp, hoặc nhãn/tên hàm duy nhất).
- Lọc loại cạnh (`relation_filter`: nhận cả tên Graphify như `calls,imports` lẫn `EdgeType`).
- Độ sâu `depth` (1–6), bỏ nút hub (`exclude_hubs` / `exclude_hubs_percentile`).
- Mở rộng thành viên (`CONTAINS`/`DEFINES` từ tệp/lớp) làm bước đệm độ sâu 0.
- Lan truyền qua ghi đè phương thức siêu lớp (kể cả khớp arity & kiểu đã xoá generic của Java).
"""
from __future__ import annotations

from collections import deque
from collections.abc import Iterable
from pathlib import Path
import re
import unicodedata

from nexgraph_engine.analysis.impact.signature import assess_call_compatibility
from nexgraph_engine.analysis.query.common import nodes_by_pk
from nexgraph_engine.analysis.query.contracts import node_json
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.schema.enums import EdgeType
from nexgraph_engine.storage.store.graph_store import GraphStore

DEFAULT_AFFECTED_TYPES: tuple[EdgeType, ...] = (
    EdgeType.CALLS,
    EdgeType.REFERENCES,
    EdgeType.IMPORTS,
    EdgeType.INHERITS,
    EdgeType.IMPLEMENTS,
    EdgeType.USES_TYPE,
    EdgeType.DEFINES,
    EdgeType.DEPENDS_ON,
    EdgeType.COMPOSES,
    EdgeType.NAVIGATES_TO,
    EdgeType.TESTED_BY,
)

RELATION_ALIAS_MAP: dict[str, tuple[EdgeType, ...]] = {
    "calls": (EdgeType.CALLS,),
    "call": (EdgeType.CALLS,),
    "indirect_call": (EdgeType.CALLS,),
    "references": (EdgeType.REFERENCES,),
    "reference": (EdgeType.REFERENCES,),
    "imports": (EdgeType.IMPORTS,),
    "imports_from": (EdgeType.IMPORTS,),
    "import": (EdgeType.IMPORTS,),
    "dynamic_import": (EdgeType.IMPORTS,),
    "re_exports": (EdgeType.IMPORTS,),
    "requires": (EdgeType.IMPORTS, EdgeType.DEPENDS_ON),
    "inherits": (EdgeType.INHERITS,),
    "extends": (EdgeType.INHERITS,),
    "implements": (EdgeType.IMPLEMENTS,),
    "uses": (EdgeType.USES_TYPE, EdgeType.COMPOSES),
    "uses_type": (EdgeType.USES_TYPE,),
    "type": (EdgeType.USES_TYPE,),
    "mixes_in": (EdgeType.INHERITS, EdgeType.IMPLEMENTS),
    "embeds": (EdgeType.COMPOSES,),
    "composes": (EdgeType.COMPOSES,),
    "defines": (EdgeType.DEFINES,),
    "contains": (EdgeType.CONTAINS,),
    "tested_by": (EdgeType.TESTED_BY,),
    "test": (EdgeType.TESTED_BY,),
    "depends_on": (EdgeType.DEPENDS_ON,),
    "documents": (EdgeType.DOCUMENTS,),
    "doc": (EdgeType.DOCUMENTS,),
    "navigates_to": (EdgeType.NAVIGATES_TO,),
    "http": (EdgeType.HTTP_CALLS, EdgeType.HANDLES),
    "http_calls": (EdgeType.HTTP_CALLS,),
    "http_call": (EdgeType.HTTP_CALLS,),
    "handles": (EdgeType.HANDLES,),
    "semantic_related": (EdgeType.SEMANTIC_RELATED,),
    "semantically_similar_to": (EdgeType.SEMANTIC_RELATED,),
}

_OWNER_KINDS = frozenset({"class", "mixin", "extension", "type", "enum"})
_SUPERTYPE_TYPES = ("INHERITS", "IMPLEMENTS")
_JAVA_PRIMITIVES = frozenset({"boolean", "byte", "char", "short", "int", "long", "float", "double"})
_HUB_FLOOR = 50
_JAVA_PARAM_MODIFIERS = frozenset({"final", "volatile", "transient"})
_ANNOT_RE = re.compile(r"@\w+(?:\([^)]*\))?\s*")


def _norm(text: str) -> str:
    return unicodedata.normalize("NFC", text).casefold()


def _bare(label: str) -> str:
    low = _norm(label)
    return low[:-2] if low.endswith("()") else low


def parse_relation_filter(relation_filter: str | Iterable[str] | None) -> list[EdgeType]:
    """Chuyển `relation_filter` (chuỗi phẩy hoặc danh sách tên Graphify/EdgeType) thành danh sách `EdgeType`."""
    if not relation_filter:
        return list(DEFAULT_AFFECTED_TYPES)
    raw_items: list[str]
    if isinstance(relation_filter, str):
        raw_items = [part.strip() for part in relation_filter.split(",") if part.strip()]
    else:
        raw_items = [str(part).strip() for part in relation_filter if str(part).strip()]
    if not raw_items:
        return list(DEFAULT_AFFECTED_TYPES)

    out: list[EdgeType] = []
    seen: set[EdgeType] = set()
    for token in raw_items:
        mapped = RELATION_ALIAS_MAP.get(token.lower())
        if mapped:
            for edge_type in mapped:
                if edge_type not in seen:
                    seen.add(edge_type)
                    out.append(edge_type)
            continue
        try:
            edge_type = EdgeType(token.upper())
        except ValueError as exc:
            raise ValueError(f"Loại quan hệ không hợp lệ: {token}") from exc
        if edge_type not in seen:
            seen.add(edge_type)
            out.append(edge_type)
    return out


def _repo_relative(query: str, root: Path | None) -> str:
    raw = query.strip().rstrip("/\\") or query.strip()
    if not raw:
        return raw
    p = Path(raw)
    if p.is_absolute() and root is not None:
        try:
            return p.resolve().relative_to(root.resolve()).as_posix()
        except (OSError, ValueError):
            return raw.replace("\\", "/")
    rel = raw.replace("\\", "/")
    while rel.startswith("./"):
        rel = rel[2:]
    return rel


def _resolve_single_seed(store: GraphStore, query: str, root: Path | None = None) -> tuple[str | None, list[str]]:
    """Phân giải 1 hạt giống sang `(id_nut, ambiguous_ids)`."""
    raw = query.strip().rstrip("/\\") or query.strip()
    if not raw:
        return None, []
    if store.get_node(raw) is not None:
        return raw, []

    rel = _repo_relative(raw, root)
    # 1. Đường dẫn tệp khớp trực tiếp `tep.duong_dan_tuong_doi` -> nút `<file>#file`.
    if store.file_record(rel) is not None:
        file_node_id = f"{rel}#file"
        if store.get_node(file_node_id) is not None:
            return file_node_id, []

    # 2. Dạng `path::Symbol` (vd. `src/app.py::Greeter.hello` hoặc `service.py::login_user`).
    if "::" in raw:
        file_part, sym_part = raw.split("::", 1)
        rel_file = _repo_relative(file_part, root)
        sym_bare = _bare(sym_part)
        rows = store.conn.execute(
            "SELECT n.id_nut, n.nhan, n.ten_day_du FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE lower(t.duong_dan_tuong_doi) = lower(?)",
            (rel_file,),
        ).fetchall()
        matched = [
            str(r["id_nut"])
            for r in rows
            if _bare(r["nhan"]) == sym_bare
            or _bare(r["ten_day_du"].split("::", 1)[-1]) == sym_bare
            or _norm(r["ten_day_du"]) == _norm(raw)
        ]
        if len(matched) == 1:
            return matched[0], []
        if len(matched) > 1:
            return None, matched

    # 3. Khớp chính xác nhãn, nhãn bỏ `()`, hoặc tên đầy đủ.
    rows = store.conn.execute("SELECT id_nut, nhan, ten_day_du, loai_nut FROM nut WHERE loai_nut NOT IN ('repository', 'directory')").fetchall()
    q_norm = _norm(raw)
    q_bare = _bare(raw)
    exact_label = [str(r["id_nut"]) for r in rows if _norm(r["nhan"]) == q_norm]
    if len(exact_label) == 1:
        return exact_label[0], []
    if len(exact_label) > 1:
        return None, exact_label

    bare_matches = [str(r["id_nut"]) for r in rows if _bare(r["nhan"]) == q_bare]
    if len(bare_matches) == 1:
        return bare_matches[0], []
    if len(bare_matches) > 1:
        return None, bare_matches

    qname_matches = [
        str(r["id_nut"])
        for r in rows
        if _norm(r["ten_day_du"]) == q_norm or _bare(r["ten_day_du"].split("::", 1)[-1]) == q_bare
    ]
    if len(qname_matches) == 1:
        return qname_matches[0], []
    if len(qname_matches) > 1:
        return None, qname_matches

    # 4. Khớp tệp theo đuôi đường dẫn khi không trùng lặp.
    file_matches = [
        str(r["id_nut"])
        for r in rows
        if r["loai_nut"] == "file" and (_norm(r["id_nut"]).removesuffix("#file") == _norm(rel))
    ]
    if len(file_matches) == 1:
        return file_matches[0], []

    # 5. Khớp chuỗi con duy nhất trên nhãn.
    contains = [str(r["id_nut"]) for r in rows if q_norm in _norm(r["nhan"])]
    if len(contains) == 1:
        return contains[0], []
    return None, []


def _split_top_level_params(params_text: str) -> list[str]:
    """Tách danh sách tham số theo dấu phẩy ở mức ngoặc ngoài cùng (bỏ qua phẩy trong `<K, V>`)."""
    parts: list[str] = []
    depth = 0
    buf: list[str] = []
    for ch in params_text:
        if ch in "<([":
            depth += 1
        elif ch in ">)]":
            depth = max(0, depth - 1)
        elif ch == "," and depth == 0:
            item = "".join(buf).strip()
            if item:
                parts.append(item)
            buf = []
            continue
        buf.append(ch)
    tail = "".join(buf).strip()
    if tail:
        parts.append(tail)
    return parts


def _erase_java_type(param: str) -> str:
    """Rút kiểu đã xoá generic của một tham số Java (`final List<String>... items` -> `List[]`)."""
    cleaned = _ANNOT_RE.sub("", param).strip()
    is_varargs = "..." in cleaned
    cleaned = cleaned.replace("...", "[]")
    # Loại bỏ generic `<...>` lồng nhau.
    out: list[str] = []
    angle = 0
    for ch in cleaned:
        if ch == "<":
            angle += 1
        elif ch == ">":
            angle = max(0, angle - 1)
        elif angle == 0:
            out.append(ch)
    no_gen = "".join(out).strip()
    # Bỏ giá trị mặc định `= ...` nếu có.
    no_gen = no_gen.split("=", 1)[0].strip()
    tokens = [tok for tok in no_gen.split() if tok not in _JAVA_PARAM_MODIFIERS]
    if not tokens:
        return ""
    # Dạng Java chuẩn `Type name` hoặc `Type[] name` hoặc `Type name[]` hoặc chỉ `Type` (erased signature).
    if len(tokens) == 1:
        raw_type = tokens[0]
    else:
        trailing_brackets = "[]" if tokens[-1].endswith("[]") and not tokens[-2].endswith("[]") else ""
        raw_type = tokens[-2] + trailing_brackets
    raw_type = raw_type.replace("...", "[]")
    if is_varargs and not raw_type.endswith("[]"):
        raw_type += "[]"
    # Lấy tên đơn cuối sau gói (vd. `java.lang.String` -> `String`).
    if "." in raw_type:
        base, _, suffix = raw_type.partition("[")
        raw_type = base.rsplit(".", 1)[-1] + ("[" + suffix if suffix else "")
    return raw_type


def parse_signature_params(signature: str | None, *, is_java: bool) -> list[str] | None:
    """Trích danh sách tham số từ `nut.chu_ky` để so arity & kiểu ghi đè."""
    if not signature or not isinstance(signature, str):
        return None
    text = signature.strip()
    open_idx = text.find("(")
    close_idx = text.rfind(")")
    if open_idx != -1 and close_idx > open_idx:
        inner = text[open_idx + 1:close_idx].strip()
    elif "(" not in text and ")" not in text and is_java:
        # Chấp nhận dạng chữ ký đã rút gọn `int,String` như Graphify metadata.
        inner = text
    else:
        return None
    if not inner:
        return []
    raw_params = _split_top_level_params(inner)
    if is_java:
        return [_erase_java_type(p) for p in raw_params]
    return raw_params


def _may_be_same_java_param(mine: str, theirs: str) -> bool:
    if not mine or not theirs or mine == theirs:
        return True
    if mine in _JAVA_PRIMITIVES or theirs in _JAVA_PRIMITIVES:
        return False
    if mine.endswith("[]") and theirs.endswith("[]"):
        a, b = mine[:-2], theirs[:-2]
        if a in _JAVA_PRIMITIVES or b in _JAVA_PRIMITIVES:
            return a == b
    return True


def _signatures_override_compatible(
    mine_sig: str | None,
    their_sig: str | None,
    *,
    is_java: bool,
) -> bool:
    mine = parse_signature_params(mine_sig, is_java=is_java)
    theirs = parse_signature_params(their_sig, is_java=is_java)
    if mine is None or theirs is None:
        return True
    if len(mine) != len(theirs):
        return False
    if not is_java:
        return True
    return all(_may_be_same_java_param(a, b) for a, b in zip(mine, theirs, strict=True))


class _PolicyChecker:
    """Kiểm tra `ModelGraph`/`SourcePolicy` ngay trong lúc duyệt BFS để chặn cầu nối bí mật."""

    def __init__(
        self,
        store: GraphStore,
        *,
        model: ModelGraph | None = None,
        source: SourcePolicy | None = None,
    ) -> None:
        self.store = store
        self.model = model
        self.source = source if source is not None else (model.source if model is not None else None)
        self._pk_cache: dict[int, bool] = {}
        self.pk_to_id: dict[int, str] = {}

    def allows_file(self, rel: str | None) -> bool:
        if not rel or rel == EXTERNAL_FILE:
            return True
        if self.source is not None:
            return self.source.allows(rel)
        return True

    def allows_pk(self, pk: int, node_id: str | None = None, file_path: str | None = None) -> bool:
        if node_id is not None:
            self.pk_to_id.setdefault(pk, node_id)
        if pk in self._pk_cache:
            return self._pk_cache[pk]
        if file_path is not None and not self.allows_file(file_path):
            self._pk_cache[pk] = False
            return False
        if self.model is None and self.source is None:
            if node_id is None:
                row = self.store.conn.execute("SELECT id_nut FROM nut WHERE ma_nut = ?", (pk,)).fetchone()
                if row is not None:
                    self.pk_to_id[pk] = str(row[0])
            self._pk_cache[pk] = True
            return True

        if node_id is None or file_path is None:
            row = self.store.conn.execute(
                "SELECT n.id_nut, t.duong_dan_tuong_doi FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
                " WHERE n.ma_nut = ?",
                (pk,),
            ).fetchone()
            if row is not None:
                node_id = node_id or str(row[0])
                self.pk_to_id.setdefault(pk, str(row[0]))
                if file_path is None:
                    file_path = row[1]

        allowed = self.allows_file(file_path)
        if allowed and self.model is not None and node_id is not None:
            allowed = self.model.allows_node(node_id)
        self._pk_cache[pk] = allowed
        return allowed


def _supertypes_sql(
    store: GraphStore,
    owner_pk: int,
    cache: dict[int, list[int]],
    *,
    checker: _PolicyChecker | None = None,
) -> list[int]:
    if owner_pk in cache:
        return cache[owner_pk]
    found: list[int] = []
    seen = {owner_pk}
    frontier = [owner_pk]
    marks = ",".join("?" * len(_SUPERTYPE_TYPES))
    while frontier:
        nxt: list[int] = []
        for pk in frontier:
            for (base_pk,) in store.conn.execute(
                f"SELECT ma_nut_dich FROM canh WHERE ma_nut_nguon = ? AND loai_canh IN ({marks})",
                (pk, *_SUPERTYPE_TYPES),
            ):
                base = int(base_pk)
                if checker is not None and not checker.allows_pk(base):
                    continue
                if base not in seen:
                    seen.add(base)
                    found.append(base)
                    nxt.append(base)
        frontier = nxt
    cache[owner_pk] = found
    return found


def _overridden_methods_sql(
    store: GraphStore,
    method_pk: int,
    supertype_cache: dict[int, list[int]],
    *,
    checker: _PolicyChecker | None = None,
) -> list[int]:
    """Các phương thức cùng tên (và tương thích arity/kiểu Java) ở siêu lớp mà `method_pk` ghi đè."""
    if checker is not None and not checker.allows_pk(method_pk):
        return []
    row = store.conn.execute(
        "SELECT n.nhan, n.chu_ky, n.loai_nut, t.duong_dan_tuong_doi AS file"
        " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep WHERE n.ma_nut = ?",
        (method_pk,),
    ).fetchone()
    if row is None or row["loai_nut"] not in ("method", "function"):
        return []
    label_bare = _bare(row["nhan"])
    is_java = str(row["file"] or "").lower().endswith(".java")
    owners = [
        int(r[0])
        for r in store.conn.execute(
            "SELECT a.ma_nut, a.loai_nut FROM canh c JOIN nut a ON a.ma_nut = c.ma_nut_nguon"
            " WHERE c.ma_nut_dich = ? AND c.loai_canh IN ('CONTAINS', 'DEFINES')",
            (method_pk,),
        )
        if r[1] in _OWNER_KINDS and (checker is None or checker.allows_pk(int(r[0])))
    ]
    if not owners:
        return []

    found: list[int] = []
    for owner in owners:
        for base in _supertypes_sql(store, owner, supertype_cache, checker=checker):
            members = store.conn.execute(
                "SELECT m.ma_nut, m.nhan, m.chu_ky FROM canh c JOIN nut m ON m.ma_nut = c.ma_nut_dich"
                " WHERE c.ma_nut_nguon = ? AND c.loai_canh IN ('CONTAINS', 'DEFINES')"
                " AND m.loai_nut IN ('method', 'function') AND m.ma_nut <> ?",
                (base, method_pk),
            ).fetchall()
            for m in members:
                mpk = int(m["ma_nut"])
                if checker is not None and not checker.allows_pk(mpk):
                    continue
                if _bare(m["nhan"]) != label_bare:
                    continue
                if _signatures_override_compatible(row["chu_ky"], m["chu_ky"], is_java=is_java):
                    found.append(mpk)
    return found


def _hub_pks(store: GraphStore, *, exclude_hubs: bool, percentile: float | None) -> set[int]:
    if not exclude_hubs and percentile is None:
        return set()
    rows = store.conn.execute(
        "SELECT n, count(*) AS deg FROM ("
        " SELECT ma_nut_nguon AS n FROM canh UNION ALL SELECT ma_nut_dich AS n FROM canh"
        ") GROUP BY n"
    ).fetchall()
    if not rows:
        return set()
    degrees = sorted(int(r["deg"]) for r in rows)
    if percentile is not None:
        pct = max(0.0, min(100.0, float(percentile)))
        idx = max(0, int(len(degrees) * pct / 100.0) - 1)
        cutoff = degrees[idx]
        return {int(r["n"]) for r in rows if int(r["deg"]) > cutoff}
    p99 = degrees[int(len(degrees) * 0.99)] if degrees else _HUB_FLOOR
    cutoff = max(_HUB_FLOOR, p99)
    return {int(r["n"]) for r in rows if int(r["deg"]) >= cutoff}


def _expand_seed_members(
    store: GraphStore,
    seed_pks: list[int],
    *,
    checker: _PolicyChecker | None = None,
) -> tuple[list[int], dict[int, int]]:
    """Mở rộng thành viên (`CONTAINS`/`DEFINES` đi ra từ tệp/lớp hạt giống) làm bước đệm độ sâu 0."""
    seen = set(seed_pks)
    queue = deque(seed_pks)
    members: list[int] = []
    member_parents: dict[int, int] = {}
    while queue:
        parent = queue.popleft()
        for (child,) in store.conn.execute(
            "SELECT ma_nut_dich FROM canh WHERE ma_nut_nguon = ? AND loai_canh IN ('CONTAINS', 'DEFINES')",
            (parent,),
        ):
            child_pk = int(child)
            if checker is not None and not checker.allows_pk(child_pk):
                continue
            if child_pk not in seen:
                seen.add(child_pk)
                members.append(child_pk)
                member_parents[child_pk] = parent
                queue.append(child_pk)
    return members, member_parents


def _resolve_all_seeds(
    store: GraphStore,
    seed_inputs: list[str],
    root: Path | None,
) -> tuple[list[str], list[str], list[str]]:
    resolved_ids: list[str] = []
    ambiguous_ids: list[str] = []
    not_found: list[str] = []
    for raw in seed_inputs:
        nid, rivals = _resolve_single_seed(store, raw, root)
        if nid is not None:
            if nid not in resolved_ids:
                resolved_ids.append(nid)
        elif rivals:
            for r in rivals:
                if r not in ambiguous_ids:
                    ambiguous_ids.append(r)
        else:
            not_found.append(raw)
    return resolved_ids, ambiguous_ids, not_found


def _walk_reverse_affected(
    store: GraphStore,
    seed_pks: list[int],
    member_pks: list[int],
    *,
    edge_types: list[EdgeType],
    depth: int,
    hubs: set[int],
    limit: int,
    model: ModelGraph | None = None,
    source: SourcePolicy | None = None,
    member_parents: dict[int, int] | None = None,
    checker: _PolicyChecker | None = None,
) -> tuple[list[tuple[int, int, int, str, str | None, int | None, str]], bool, dict[int, int], dict[int, str]]:
    policy_checker = checker or _PolicyChecker(store, model=model, source=source)
    seed_pk_set = set(seed_pks)
    for spk in seed_pks:
        policy_checker.allows_pk(spk)

    seen: set[int] = set(seed_pks) | set(member_pks)
    stepping_stones: set[int] = set()
    parent_of: dict[int, int] = dict(member_parents or {})
    queue: deque[tuple[int, int]] = deque([(pk, 0) for pk in seed_pks] + [(pk, 0) for pk in member_pks])
    type_values = tuple(t.value for t in edge_types)
    marks = ",".join("?" * len(type_values))
    traverse_handles_forward = EdgeType.HANDLES in edge_types or EdgeType.HTTP_CALLS in edge_types
    supertype_cache: dict[int, list[int]] = {}
    raw_hits: list[tuple[int, int, int, str, str | None, int | None, str]] = []
    truncated = False

    while queue:
        cur_pk, cur_depth = queue.popleft()
        if cur_depth >= depth:
            continue
        if not policy_checker.allows_pk(cur_pk):
            continue
        for overridden_pk in _overridden_methods_sql(store, cur_pk, supertype_cache, checker=policy_checker):
            if overridden_pk in seed_pk_set or not policy_checker.allows_pk(overridden_pk):
                continue
            if overridden_pk not in seen:
                seen.add(overridden_pk)
                stepping_stones.add(overridden_pk)
                parent_of.setdefault(overridden_pk, cur_pk)
                queue.appendleft((overridden_pk, cur_depth))

        incoming = list(
            store.conn.execute(
                "SELECT c.ma_nut_nguon AS cand_pk, c.loai_canh, c.dong_bang_chung, c.muc_tin_cay,"
                " ns.id_nut AS cand_id, t.duong_dan_tuong_doi AS ev_file, t.duong_dan_tuong_doi AS cand_file"
                " FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " LEFT JOIN tep t ON t.ma_tep = ns.ma_tep"
                f" WHERE c.ma_nut_dich = ? AND c.loai_canh IN ({marks}) ORDER BY c.ma_canh",
                (cur_pk, *type_values),
            ).fetchall()
        )
        if traverse_handles_forward:
            # handler --HANDLES--> route: khi handler đổi/bị ảnh hưởng thì route và caller HTTP_CALLS cũng bị ảnh hưởng.
            incoming.extend(
                store.conn.execute(
                    "SELECT c.ma_nut_dich AS cand_pk, c.loai_canh, c.dong_bang_chung, c.muc_tin_cay,"
                    " nd.id_nut AS cand_id, th.duong_dan_tuong_doi AS ev_file, td.duong_dan_tuong_doi AS cand_file"
                    " FROM canh c JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                    " JOIN nut nh ON nh.ma_nut = c.ma_nut_nguon"
                    " LEFT JOIN tep th ON th.ma_tep = nh.ma_tep"
                    " LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
                    " WHERE c.ma_nut_nguon = ? AND c.loai_canh = 'HANDLES' ORDER BY c.ma_canh",
                    (cur_pk,),
                ).fetchall()
            )

        for row in incoming:
            src_pk = int(row["cand_pk"])
            if src_pk in seed_pk_set or src_pk in hubs:
                continue
            ev_file = row["ev_file"]
            cand_file = row["cand_file"]
            src_id = str(row["cand_id"])
            if not policy_checker.allows_file(ev_file):
                continue
            if not policy_checker.allows_pk(src_pk, src_id, cand_file):
                continue

            was_stone = src_pk in stepping_stones
            if was_stone:
                stepping_stones.discard(src_pk)
            elif src_pk in seen:
                continue
            seen.add(src_pk)
            parent_of.setdefault(src_pk, cur_pk)
            if len(raw_hits) >= limit:
                truncated = True
                break
            raw_hits.append((
                src_pk,
                cur_pk,
                cur_depth + 1,
                str(row["loai_canh"]),
                ev_file,
                row["dong_bang_chung"],
                str(row["muc_tin_cay"]),
            ))
            if not was_stone:
                queue.append((src_pk, cur_depth + 1))
        if truncated:
            break
    return raw_hits, truncated, parent_of, policy_checker.pk_to_id


def _build_path_ids(
    src_pk: int,
    via_target_pk: int,
    parent_of: dict[int, int],
    pk_to_id: dict[int, str],
    max_len: int = 16,
) -> list[str]:
    """Dựng chuỗi ID từ hit ngược về hạt giống `[hit.node.id, ..., seed.id]`."""
    src_id = pk_to_id.get(src_pk)
    chain: list[str] = [src_id] if src_id else []
    visited = {src_pk}
    cur: int | None = via_target_pk
    while cur is not None and len(chain) < max_len:
        if cur in visited:
            break
        visited.add(cur)
        nid = pk_to_id.get(cur)
        if nid:
            chain.append(nid)
        cur = parent_of.get(cur)
    return chain


def affected_query(
    store: GraphStore,
    seeds: str | Iterable[str],
    *,
    root: Path | None = None,
    relation_filter: str | Iterable[str] | None = None,
    depth: int = 2,
    exclude_hubs: bool = False,
    exclude_hubs_percentile: float | None = None,
    source: SourcePolicy | None = None,
    limit: int = 500,
    include_http: bool | None = None,
) -> dict:
    """Truy vết ngược tất cả nút bị ảnh hưởng bởi `seeds` trên SQLite.

    Tôn trọng `SourcePolicy`/`ModelGraph` khi `root` hoặc `source` được truyền vào: hạt giống bị chặn ném
    `protected_source()`, nút/tệp bị chặn bị loại ngay trong lúc duyệt BFS để không làm cầu nối đường tắt.
    """
    seed_inputs = [seeds] if isinstance(seeds, str) else [str(s) for s in seeds]
    if not seed_inputs:
        raise ValueError("Cần ít nhất một hạt giống (nút hoặc tệp) cho affected")

    edge_types = parse_relation_filter(relation_filter)
    if include_http is True:
        for http_type in (EdgeType.HTTP_CALLS, EdgeType.HANDLES):
            if http_type not in edge_types:
                edge_types.append(http_type)
    elif include_http is False:
        edge_types = [t for t in edge_types if t not in (EdgeType.HTTP_CALLS, EdgeType.HANDLES)]

    depth = max(1, min(int(depth), 6))
    limit = max(1, min(int(limit), 2000))
    resolved_ids, ambiguous_ids, not_found = _resolve_all_seeds(store, seed_inputs, root)

    model = ModelGraph(store, root, source=source) if root is not None else None
    if model is not None:
        for nid in resolved_ids:
            if not model.allows_node(nid):
                raise protected_source()
    elif source is not None:
        for nid in resolved_ids:
            node_obj = store.get_node(nid)
            if node_obj is not None and node_obj.file and node_obj.file != EXTERNAL_FILE and not source.allows(node_obj.file):
                raise protected_source()

    ambiguous_nodes = [node_json(n) for n in (store.get_node(r) for r in ambiguous_ids) if n is not None]
    if not resolved_ids or not edge_types:
        payload = {
            "seeds": [node_json(n) for n in nodes_by_pk(store, [store.pk_of(nid) for nid in resolved_ids])] if resolved_ids else [],
            "hits": [],
            "total": 0,
            "depth": depth,
            "relations": [t.value for t in edge_types],
            "exclude_hubs": bool(exclude_hubs or exclude_hubs_percentile is not None),
            "ambiguous": ambiguous_nodes,
            "not_found": not_found,
            "truncated": False,
        }
        return model.filter(payload) if model is not None else payload

    seed_pks = [store.pk_of(nid) for nid in resolved_ids]
    checker = _PolicyChecker(store, model=model, source=source)
    member_pks, member_parents = _expand_seed_members(store, seed_pks, checker=checker)
    hubs = _hub_pks(store, exclude_hubs=exclude_hubs, percentile=exclude_hubs_percentile) - set(seed_pks)
    raw_hits, truncated, parent_of, pk_to_id = _walk_reverse_affected(
        store,
        seed_pks,
        member_pks,
        edge_types=edge_types,
        depth=depth,
        hubs=hubs,
        limit=limit,
        model=model,
        source=source,
        member_parents=member_parents,
        checker=checker,
    )

    hit_pks = [h[0] for h in raw_hits]
    target_pks = sorted({h[1] for h in raw_hits})
    hit_nodes = {store.pk_of(n.id): n for n in nodes_by_pk(store, hit_pks)}
    target_nodes = {store.pk_of(n.id): n for n in nodes_by_pk(store, target_pks)}
    for pk, node_obj in (*hit_nodes.items(), *target_nodes.items()):
        pk_to_id.setdefault(pk, node_obj.id)

    file_cache: dict = {}
    hits_json = []
    for pk, via_target_pk, d, rel, ev_file, ev_line, conf in raw_hits:
        caller_node = hit_nodes.get(pk)
        if caller_node is None:
            continue
        callee_node = target_nodes.get(via_target_pk)
        via_target_id = pk_to_id.get(via_target_pk) or (callee_node.id if callee_node is not None else None)
        path_ids = _build_path_ids(pk, via_target_pk, parent_of, pk_to_id)
        compat = assess_call_compatibility(
            store,
            caller=caller_node,
            callee=callee_node,
            via_relation=rel,
            depth=d,
            via_file=ev_file,
            via_line=ev_line,
            edge_confidence=conf,
            root=root,
            source=source,
            file_cache=file_cache,
        )
        hits_json.append({
            "node": node_json(caller_node),
            "depth": d,
            "via_relation": rel,
            "via_file": ev_file,
            "via_line": ev_line,
            "via_target_id": via_target_id,
            "path_ids": path_ids,
            "confidence": conf,
            "compatibility_status": compat.status,
            "compatibility_reason": compat.reason,
            "caller_arg_count": compat.caller_arg_count,
            "callee_min_args": compat.callee_min_args,
            "callee_max_args": compat.callee_max_args,
            "callee_signature": compat.callee_signature,
        })

    payload = {
        "seeds": [node_json(n) for n in nodes_by_pk(store, seed_pks)],
        "hits": hits_json,
        "total": len(hits_json),
        "depth": depth,
        "relations": [t.value for t in edge_types],
        "exclude_hubs": bool(exclude_hubs or exclude_hubs_percentile is not None),
        "ambiguous": ambiguous_nodes,
        "not_found": not_found,
        "truncated": truncated,
    }
    if model is not None:
        filtered = model.filter(payload)
        filtered["total"] = len(filtered.get("hits", []))
        return filtered
    return payload
