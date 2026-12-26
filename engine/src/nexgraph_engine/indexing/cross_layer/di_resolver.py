"""Giải Dependency Injection TypeScript/NestJS (`constructor(private readonly x: X)`) vào `kieu_bien` (2C).

Loại bỏ điểm mù DI trên NestJS/Angular: trích chính xác kiểu tham số constructor (có hoặc không có
modifier `private`/`protected`/`public`/`readonly` và decorator `@Inject(...)`) cùng khai báo
thuộc tính lớp, ghi vào bảng `kieu_bien` để `resolver.py` nối chính xác `this.usersService.findAll()`.
"""
from __future__ import annotations

import logging
import re
from collections.abc import Iterable
from functools import lru_cache
from pathlib import Path

from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore

logger = logging.getLogger(__name__)

_TS_EXTS = frozenset({".ts", ".tsx", ".mts", ".cts"})
_PRIMITIVES = frozenset({
    "string", "number", "boolean", "any", "unknown", "void", "never", "null", "undefined", "object", "symbol", "bigint",
})
_TYPE_IDENT_RE = re.compile(r"([A-Z][A-Za-z0-9_]*)")


@lru_cache(maxsize=2)
def _ts_parser(tsx: bool):
    from tree_sitter import Language, Parser
    import tree_sitter_typescript

    lang = tree_sitter_typescript.language_tsx if tsx else tree_sitter_typescript.language_typescript
    return Parser(Language(lang()))


def _clean_type_name(raw_type: str) -> str | None:
    """Rút tên kiểu thực từ chú thích TS (`: Readonly<UsersService>` / `: Repository<User>` / `: null | UsersService`)."""
    text = raw_type.strip().lstrip(":").strip()
    if not text:
        return None
    # Chọn nhánh đầu tiên trong union `|` / intersection `&` không phải kiểu nguyên thuỷ (`null | UsersService` -> `UsersService`).
    candidates = [p.strip() for p in re.split(r"[|&]", text) if p.strip()]
    first = ""
    for cand in candidates:
        base_cand = cand.split("<", 1)[0].strip().rsplit(".", 1)[-1]
        if base_cand and base_cand.lower() not in _PRIMITIVES:
            first = cand
            break
    if not first:
        return None
    # Nếu là `Readonly<X>`, `Partial<X>`, `Required<X>` → bóc lớp bọc tiện ích
    m_wrap = re.match(r"^(?:Readonly|Partial|Required|NonNullable|Promise)<\s*([A-Za-z_][A-Za-z0-9_]*)\s*>$", first)
    if m_wrap:
        cand = m_wrap.group(1)
        return None if cand.lower() in _PRIMITIVES else cand
    # Lấy tên kiểu chính bên ngoài generic (`Repository<User>` → `Repository`, `UsersService` → `UsersService`)
    base = first.split("<", 1)[0].strip().rsplit(".", 1)[-1]
    if not base or base.lower() in _PRIMITIVES:
        return None
    if re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", base):
        return base
    m = _TYPE_IDENT_RE.search(base)
    return m.group(1) if m else None


def _extract_param_type(param_node, source: bytes) -> tuple[str, str] | None:
    """Trích `(ten_tham_so, kieu)` từ `required_parameter` / `optional_parameter` trong constructor TS."""
    name: str | None = None
    type_text: str | None = None
    for child in param_node.children:
        if child.type in ("identifier", "this") and name is None:
            name = source[child.start_byte:child.end_byte].decode("utf-8", "replace").strip()
        elif child.type == "type_annotation":
            type_text = source[child.start_byte:child.end_byte].decode("utf-8", "replace")
    if not name or not type_text:
        return None
    cleaned = _clean_type_name(type_text)
    if not cleaned:
        return None
    return name, cleaned


def _collect_class_di(class_node, source: bytes) -> tuple[str | None, dict[str, str]]:
    name_node = class_node.child_by_field_name("name")
    body_node = class_node.child_by_field_name("body")
    if name_node is None or body_node is None:
        return None, {}
    cls_name = source[name_node.start_byte:name_node.end_byte].decode("utf-8", "replace").strip()
    if not cls_name:
        return None, {}
    bindings: dict[str, str] = {}

    for member in body_node.named_children:
        if member.type == "public_field_definition":
            f_name = member.child_by_field_name("name")
            f_type = member.child_by_field_name("type")
            if f_name is not None and f_type is not None:
                fname = source[f_name.start_byte:f_name.end_byte].decode("utf-8", "replace").strip()
                tname = _clean_type_name(source[f_type.start_byte:f_type.end_byte].decode("utf-8", "replace"))
                if fname and tname:
                    bindings[fname] = tname
        elif member.type == "method_definition":
            m_name = member.child_by_field_name("name")
            if m_name is None:
                continue
            mname = source[m_name.start_byte:m_name.end_byte].decode("utf-8", "replace").strip()
            if mname != "constructor":
                continue
            params = member.child_by_field_name("parameters")
            if params is None:
                continue
            for p in params.named_children:
                if p.type in ("required_parameter", "optional_parameter"):
                    pair = _extract_param_type(p, source)
                    if pair is not None:
                        bindings[pair[0]] = pair[1]
    return cls_name, bindings


def extract_ts_nestjs_di_bindings(rel_path: str, source: bytes) -> dict[str, dict[str, str]]:
    """Trả `{TenLop: {ten_field_hoac_param_di: TenKieu}}` cho một tệp TypeScript."""
    ext = Path(rel_path).suffix.lower()
    if ext not in _TS_EXTS:
        return {}
    try:
        tree = _ts_parser(ext == ".tsx").parse(source)
    except Exception:
        logger.debug("Không parse được TS để trích DI cho %s", rel_path, exc_info=True)
        return {}
    out: dict[str, dict[str, str]] = {}
    stack = [tree.root_node]
    while stack:
        node = stack.pop()
        if node.type in ("class_declaration", "abstract_class_declaration"):
            cls_name, bindings = _collect_class_di(node, source)
            if cls_name and bindings:
                out.setdefault(cls_name, {}).update(bindings)
        stack.extend(node.children)
    return out


def enrich_di_bindings(
    store: GraphStore,
    root: Path,
    rel_paths: Iterable[str] | None = None,
) -> int:
    """Ghi kiểu DI constructor TypeScript/NestJS vào bảng `kieu_bien` của các nút lớp trong `store`."""
    root = Path(root).resolve()
    if rel_paths is not None:
        targets = sorted({p for p in rel_paths if Path(p).suffix.lower() in _TS_EXTS})
    else:
        targets = [
            str(r[0])
            for r in store.conn.execute(
                "SELECT duong_dan_tuong_doi FROM tep WHERE ngon_ngu = 'typescript' ORDER BY duong_dan_tuong_doi"
            )
        ]
    if not targets:
        return 0

    total = 0
    for rel in targets:
        path = root / rel
        try:
            if not path.is_file() or path.is_symlink():
                continue
            source = path.read_bytes()
        except OSError:
            continue
        by_class = extract_ts_nestjs_di_bindings(rel, source)
        if not by_class:
            continue
        rows = store.conn.execute(
            "SELECT n.id_nut, n.loai_nut, n.nhan, n.ten_day_du"
            " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE t.duong_dan_tuong_doi = ? AND n.loai_nut IN (?, ?)",
            (rel, NodeKind.CLASS.value, NodeKind.METHOD.value),
        ).fetchall()
        to_write: dict[str, dict[str, str]] = {}
        for r in rows:
            nid, kind, label, qname = str(r[0]), str(r[1]), str(r[2]), str(r[3])
            short_q = qname.split("::", 1)[-1].removesuffix("()")
            if kind == NodeKind.CLASS.value:
                cls_key = short_q if short_q in by_class else (label if label in by_class else None)
                if cls_key is not None:
                    to_write[nid] = by_class[cls_key]
            elif kind == NodeKind.METHOD.value and "." in short_q:
                owner = short_q.rsplit(".", 1)[0]
                if owner in by_class:
                    to_write[nid] = by_class[owner]
        if to_write:
            store.add_bindings(to_write)
            total += sum(len(v) for v in to_write.values())
    return total
