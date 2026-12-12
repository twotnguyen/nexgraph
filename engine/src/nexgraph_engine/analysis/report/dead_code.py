"""5-pass offline Dead Code detector on NexGraph SQLite graph (W2.4).

Pass 1: Callable symbols (`function`, `method`) with 0 incoming `CALLS` edges.
Pass 2: Exclude tests, entrypoints, constructors, lifecycle hooks, route/event/DI decorators, flow entries.
Pass 3: Exclude public exports & cross-file referenced/imported symbols.
Pass 4: Exclude `INHERITS` method overrides.
Pass 5: Exclude `IMPLEMENTS` interface implementations & standard builtins/callbacks.
"""
from __future__ import annotations

import posixpath
import re
import sqlite3
from typing import Any

_ENTRYPOINT_NAMES = frozenset({
    "main", "__main__", "app", "cli", "run", "start", "serve", "bootstrap",
    "setup", "teardown", "setUp", "tearDown", "init", "dispose", "build",
    "ngOnInit", "ngOnDestroy", "ngOnChanges", "initState", "didUpdateWidget",
    "didChangeDependencies", "createState", "componentDidMount", "componentWillUnmount",
    "render", "default", "handler", "lambda_handler", "middleware", "register",
})

_CONSTRUCTOR_NAMES = frozenset({"__init__", "__new__", "constructor", "new", "__post_init__"})

_BUILTIN_OR_CALLBACK_NAMES = frozenset({
    "toString", "valueOf", "toJSON", "fromJson", "toJson", "toMap", "fromMap",
    "hashCode", "equals", "compareTo", "clone", "close", "flush", "copyWith",
    "__repr__", "__str__", "__eq__", "__hash__", "__lt__", "__le__", "__gt__", "__ge__",
    "__len__", "__iter__", "__next__", "__getitem__", "__setitem__", "__delitem__",
    "__contains__", "__enter__", "__exit__", "__call__", "__getattr__", "__setattr__",
    "__aenter__", "__aexit__", "__aiter__", "__anext__",
})

_DECORATOR_RE = re.compile(
    r"@(?:app\.|router\.|bp\.|blueprint\.|Get|Post|Put|Delete|Patch|Options|Head|All|"
    r"Controller|Injectable|Module|Guard|UseGuards|Interceptor|Pipe|Filter|EventListener|"
    r"OnEvent|Cron|Scheduled|Subscribe|pytest\.|fixture|property|staticmethod|classmethod|"
    r"abstractmethod|override|Override|Bean|Service|Component|Repository|RestController|"
    r"RequestMapping|GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping)\b"
    r"|#\[(?:test|tokio::main|actix_web|get|post|put|delete)\b",
    re.IGNORECASE,
)

_BARREL_FILENAMES = frozenset({
    "__init__.py", "index.ts", "index.tsx", "index.js", "index.jsx", "index.mjs",
    "lib.rs", "mod.rs", "exports.ts", "exports.js",
})

_TEST_PATH_RE = re.compile(
    r"(?:^|/)(?:tests?|__tests__|spec|specs)/|(?:_test|\.test|\.spec)\.[^/]+$|(?:^|/)test_[^/]+\.py$",
    re.IGNORECASE,
)


def _is_test_path(rel_path: str) -> bool:
    return bool(_TEST_PATH_RE.search(rel_path))


def _is_entry_or_hook(label: str, sig: str, doc: str, class_name: str | None) -> bool:
    if label in _ENTRYPOINT_NAMES or label in _CONSTRUCTOR_NAMES:
        return True
    if class_name and label == class_name:
        return True
    if label.startswith(("test_", "Test")) or label.endswith("Test"):
        return True
    return bool(_DECORATOR_RE.search(sig) or _DECORATOR_RE.search(doc))


def _is_exported(label: str, kind: str, rel_path: str, sig: str, cross_file_referenced: bool) -> bool:
    if cross_file_referenced:
        return True
    if re.search(r"\bexport\s+", sig) or re.search(r"\bpub(?:\([^)]*\))?\s+", sig):
        return True
    base = posixpath.basename(rel_path)
    if base in _BARREL_FILENAMES and not label.startswith("_"):
        return True
    return bool(kind == "function" and re.search(r"\bpublic\s+", sig))


def _is_builtin_or_callback(label: str) -> bool:
    if label in _BUILTIN_OR_CALLBACK_NAMES:
        return True
    if label.startswith("__") and label.endswith("__"):
        return True
    return label.startswith(("visit_", "on_", "handle_"))


def detect_dead_code(conn: sqlite3.Connection, *, limit: int = 200) -> dict[str, Any]:
    """Run the 5-pass offline dead-code filter over SQLite `nut` & `canh`."""
    all_callables = conn.execute(
        "SELECT n.ma_nut, n.id_nut, n.nhan, n.ten_day_du, n.loai_nut,"
        " t.duong_dan_tuong_doi, n.dong_bat_dau, n.dong_ket_thuc,"
        " n.la_kiem_thu, n.chu_ky, n.tai_lieu"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.loai_nut IN ('function', 'method')"
        " ORDER BY t.duong_dan_tuong_doi, n.dong_bat_dau, n.id_nut"
    ).fetchall()
    scanned = len(all_callables)
    if scanned == 0:
        return {
            "items": [],
            "total": 0,
            "scanned_symbols": 0,
            "filtered_out": {
                "tests_and_entrypoints": 0,
                "exported": 0,
                "overrides": 0,
                "implements_and_builtins": 0,
            },
        }

    # Pass 1: nodes with incoming CALLS
    called_pks = {
        r[0]
        for r in conn.execute("SELECT DISTINCT ma_nut_dich FROM canh WHERE loai_canh = 'CALLS'")
    }
    # Route handlers (HANDLES) or entry points in `luong`
    handled_pks = {
        r[0]
        for r in conn.execute(
            "SELECT DISTINCT ma_nut_nguon FROM canh WHERE loai_canh = 'HANDLES'"
            " UNION SELECT DISTINCT ma_nut_dich FROM canh WHERE loai_canh = 'HANDLES'"
            " UNION SELECT DISTINCT ma_nut_vao FROM luong"
        )
    }
    # Cross-file REFERENCES or IMPORTS targeting a symbol
    cross_ref_pks = {
        r[0]
        for r in conn.execute(
            "SELECT DISTINCT c.ma_nut_dich FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " WHERE c.loai_canh IN ('REFERENCES', 'IMPORTS', 'TESTED_BY')"
            " AND ns.ma_tep <> nd.ma_tep"
        )
    }

    # Owner class for each method (CONTAINS/DEFINES from class/mixin/widget/extension/enum)
    method_owner: dict[int, tuple[int, str]] = {}
    for owner_pk, owner_label, child_pk in conn.execute(
        "SELECT p.ma_nut, p.nhan, c.ma_nut_dich FROM canh c"
        " JOIN nut p ON p.ma_nut = c.ma_nut_nguon"
        " WHERE c.loai_canh IN ('CONTAINS', 'DEFINES')"
        " AND p.loai_nut IN ('class', 'mixin', 'widget', 'extension', 'enum', 'type')"
    ):
        method_owner[child_pk] = (owner_pk, owner_label)

    # Inheritance & implementation maps
    inherits_map: dict[int, set[int]] = {}
    for src_pk, dst_pk in conn.execute("SELECT ma_nut_nguon, ma_nut_dich FROM canh WHERE loai_canh = 'INHERITS'"):
        inherits_map.setdefault(src_pk, set()).add(dst_pk)

    implements_map: dict[int, set[int]] = {}
    for src_pk, dst_pk in conn.execute("SELECT ma_nut_nguon, ma_nut_dich FROM canh WHERE loai_canh = 'IMPLEMENTS'"):
        implements_map.setdefault(src_pk, set()).add(dst_pk)

    # Methods defined on each type/class/interface (for override/implements match)
    type_methods: dict[int, set[str]] = {}
    for owner_pk, method_label in conn.execute(
        "SELECT c.ma_nut_nguon, nd.nhan FROM canh c"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " WHERE c.loai_canh IN ('CONTAINS', 'DEFINES') AND nd.loai_nut IN ('method', 'function')"
    ):
        type_methods.setdefault(owner_pk, set()).add(method_label)

    # External types (we don't know all methods of external base classes/interfaces)
    external_type_pks = {
        r[0]
        for r in conn.execute(
            "SELECT n.ma_nut FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE t.duong_dan_tuong_doi = '<external>'"
        )
    }

    def _matches_ancestor(owner_pk: int, label: str, graph_map: dict[int, set[int]]) -> bool:
        visited: set[int] = set()
        stack = list(graph_map.get(owner_pk, ()))
        while stack:
            cur = stack.pop()
            if cur in visited:
                continue
            visited.add(cur)
            if label in type_methods.get(cur, ()):
                return True
            if cur in external_type_pks:
                return True
            stack.extend(graph_map.get(cur, ()))
        return False

    filtered = {
        "tests_and_entrypoints": 0,
        "exported": 0,
        "overrides": 0,
        "implements_and_builtins": 0,
    }
    items: list[dict[str, Any]] = []

    for row in all_callables:
        pk, nid, label, qname, kind, rel_path, ls, le, is_test, sig, doc = row
        # Pass 1: zero incoming CALLS
        if pk in called_pks:
            continue

        sig_s = sig or ""
        doc_s = doc or ""
        owner_info = method_owner.get(pk)
        owner_pk = owner_info[0] if owner_info else None
        owner_label = owner_info[1] if owner_info else None

        # Pass 2: tests, entrypoints, constructors, decorators, route handlers, flow entries
        if is_test or pk in handled_pks or _is_test_path(rel_path) or _is_entry_or_hook(label, sig_s, doc_s, owner_label):
            filtered["tests_and_entrypoints"] += 1
            continue

        # Pass 3: public exports & cross-file references
        if _is_exported(label, kind, rel_path, sig_s, pk in cross_ref_pks):
            filtered["exported"] += 1
            continue

        # Pass 4: INHERITS overrides
        if (
            re.search(r"\boverride\b", sig_s)
            or (owner_pk is not None and _matches_ancestor(owner_pk, label, inherits_map))
        ):
            filtered["overrides"] += 1
            continue

        # Pass 5: IMPLEMENTS & standard builtins/callbacks
        if _is_builtin_or_callback(label) or (
            owner_pk is not None and _matches_ancestor(owner_pk, label, implements_map)
        ):
            filtered["implements_and_builtins"] += 1
            continue

        items.append({
            "node_id": nid,
            "label": label,
            "qualified_name": qname,
            "kind": kind,
            "file": rel_path,
            "line_start": ls,
            "line_end": le,
            "reason": "zero_callers",
        })

    total = len(items)
    return {
        "items": items[: max(1, limit)],
        "total": total,
        "scanned_symbols": scanned,
        "filtered_out": filtered,
    }
