"""Nối bảng CSDL (`NodeKind.TABLE`) với mã nguồn bằng cạnh `REFERENCES` tuân thủ chặt RB11/RB12/RB22."""
from __future__ import annotations

import hashlib
import os
import re
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

from nexgraph_engine.core.ids import REPOSITORY_ID, file_node_id, node_id
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text, resolve_contained_path
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.indexing.db.models import ParsedTable
from nexgraph_engine.indexing.index.discovery import is_test_path, language_of
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node

DB_CODE_SUBTYPES = frozenset({"orm_model", "reads_table", "writes_table", "migrates_table"})
_CODE_EXTS = frozenset({".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".cs", ".dart", ".go", ".java", ".rb", ".php"})
_TEXT_SCHEMA_EXTS = _CODE_EXTS | frozenset({".sql", ".prisma"})

# Gợi ý "cũ" (đường B): dòng có từ khoá thao tác và có tên bảng nguyên gốc. Các mẫu kết thúc bằng `(` KHÔNG được
# đặt `\b` phía sau (`\b` sau `(` chỉ khớp khi ký tự kế tiếp là chữ-số nên `findMany({` bị bỏ sót). SQL thô do
# `_SQL_*` xử lý riêng (từ khoá phải đứng sát tên bảng) để tránh khớp nhầm câu tiếng Anh như "should update category".
_WRITE_HINT_RE = re.compile(
    r"\b(?:SaveChanges|AddAsync|bulk_create|bulk_update|objects\.create)\b"
    r"|\.(?:insert|update|delete|create|createMany|upsert|save|remove|destroy|deleteOne|deleteMany|"
    r"updateOne|updateMany|insertOne|insertMany)\s*\("
    r"|\bRemove\s*\(",
    re.IGNORECASE,
)
_READ_HINT_RE = re.compile(
    r"\b(?:objects\.(?:filter|get|all)|session\.query|FirstOrDefault|ToList|AsNoTracking)\b"
    r"|\.(?:find|findOne|findMany|findUnique|findFirst|findById|findAll|select|query|rawQuery|from)\s*\(",
    re.IGNORECASE,
)
_MIGRATE_HINT_RE = re.compile(
    r"\b(?:op\.create_table|op\.add_column|op\.drop_table|createTable|alterTable|dropTable)\b",
    re.IGNORECASE,
)

# Đường A: truy cập ORM gắn với accessor, `prisma.order.findMany(`, `tx.userSystemRole.create(`, `orderRepository.save(`.
_ACCESS_RE = re.compile(
    r"(?:(?P<dot>\.)|(?<![A-Za-z0-9_.$]))(?P<ident>[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*(?P<op>[A-Za-z_][A-Za-z0-9_]*)\s*\("
)
# Chuỗi gọi xuống dòng: dòng trước kết thúc bằng `.order`, dòng này bắt đầu bằng `.findMany(`.
_TAIL_IDENT_RE = re.compile(r"(?:(?P<dot>\.)|(?<![A-Za-z0-9_.$]))(?P<ident>[A-Za-z_][A-Za-z0-9_]*)\s*$")
_HEAD_OP_RE = re.compile(r"^\s*\.\s*(?P<op>[A-Za-z_][A-Za-z0-9_]*)\s*\(")
_ACCESSOR_SUFFIXES = ("Repository", "Repo", "Model")
_WRITE_OPS = frozenset({
    "create", "createMany", "createManyAndReturn", "insert", "insertOne", "insertMany", "save", "bulk_create",
    "update", "updateMany", "updateOne", "upsert", "increment", "decrement", "bulk_update",
    "delete", "deleteMany", "deleteOne", "remove", "destroy", "softDelete", "softRemove",
})
_READ_OPS = frozenset({
    "find", "findOne", "findMany", "findUnique", "findUniqueOrThrow", "findFirst", "findFirstOrThrow", "findById",
    "findAll", "findAndCount", "findBy", "findOneBy", "findOneOrFail", "count", "aggregate", "groupBy",
    "createQueryBuilder", "select",
})

# SQL thô: từ khoá đứng sát tên bảng (có thể kèm schema và dấu nháy).
_SQL_IDENT = r"""(?:[`"\[]?[A-Za-z_][\w$]*[`"\]]?\s*\.\s*)?[`"\[]?(?P<tbl>[A-Za-z_][\w$]*)[`"\]]?"""
_SQL_WRITE_RE = re.compile(
    rf"\b(?:INSERT\s+INTO|DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?)\s+{_SQL_IDENT}",
    re.IGNORECASE,
)
_SQL_UPDATE_RE = re.compile(rf"\bUPDATE\s+{_SQL_IDENT}\s+SET\b", re.IGNORECASE)
_SQL_MIGRATE_RE = re.compile(
    rf"\b(?:CREATE|ALTER|DROP)\s+TABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?{_SQL_IDENT}",
    re.IGNORECASE,
)
# `FROM`/`JOIN` đứng riêng (SQL nhiều dòng) chỉ nhận khi viết HOA; viết thường phải có `SELECT` cùng dòng.
_SQL_READ_UPPER_RE = re.compile(rf"\b(?:FROM|JOIN)\s+{_SQL_IDENT}")
_SQL_READ_SELECT_RE = re.compile(rf"\bSELECT\b.*?\b(?:FROM|JOIN)\s+{_SQL_IDENT}", re.IGNORECASE)
_COMMENT_PREFIXES = ("//", "#", "*", "/*", "--")
_MAX_SCAN_LINE_LEN = 2000
_ANCHORED_SCORE = 0.8
_BARE_SCORE = 0.5


@dataclass(frozen=True)
class _CodeSymbolSpan:
    node_id: str
    label: str
    kind: NodeKind
    file: str
    line_start: int | None
    line_end: int | None
    is_test: bool


def _ensure_backing_file(store: GraphStore, root: Path, rel_path: str, run_id: int | None) -> bool:
    """Đảm bảo tệp văn bản (vd `.prisma` trên đường Graphify) có hàng `tep` & nút `file` (RB11)."""
    if store.file_record(rel_path) is not None:
        return True
    ext = Path(rel_path).suffix.lower()
    if ext not in _TEXT_SCHEMA_EXTS:
        return False
    if run_id is None:
        row = store.conn.execute("SELECT max(ma_lan) FROM lan_lap_chi_muc").fetchone()
        run_id = int(row[0]) if row and row[0] is not None else None
    if run_id is None:
        return False
    try:
        resolved = resolve_contained_path(root, rel_path, max_bytes=2_000_000, must_be_file=True)
        raw = resolved.read_bytes()
        st = resolved.stat()
    except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
        return False
    lang = language_of(rel_path, root) or ext.lstrip(".") or "sql"
    rec = FileRec(
        rel_path=rel_path,
        language=lang[:20],
        size=st.st_size,
        mtime=int(st.st_mtime),
        sha256=hashlib.sha256(raw).hexdigest(),
        is_test=is_test_path(rel_path),
    )
    store.add_file(run_id, rec)
    fid = file_node_id(rel_path)
    if store.get_node(fid) is None:
        store.add_nodes([
            Node(
                id=fid,
                kind=NodeKind.FILE,
                label=rel_path.rsplit("/", 1)[-1],
                qualified_name=rel_path,
                file=rel_path,
                is_test=rec.is_test,
            )
        ])
        if store.get_node(REPOSITORY_ID) is not None:
            store.insert_edges([Edge(source=REPOSITORY_ID, target=fid, type=EdgeType.CONTAINS)])
    return True


def ensure_table_nodes(
    store: GraphStore,
    root: Path,
    tables: Sequence[ParsedTable],
    *,
    run_id: int | None = None,
) -> dict[str, str | None]:
    """Tạo hoặc tái dùng nút `NodeKind.TABLE` (tuân thủ RB11); trả map `full_name.lower() -> node_id | None`."""
    existing_tables: dict[tuple[str, str], str] = {}
    for n in store.all_nodes({NodeKind.TABLE}):
        if n.file:
            existing_tables[(n.file, n.qualified_name.lower())] = n.id
            existing_tables[(n.file, n.label.lower())] = n.id

    out: dict[str, str | None] = {}
    for tbl in tables:
        key = tbl.full_name.lower()
        if not tbl.file:
            out[key] = None
            continue
        if not _ensure_backing_file(store, root, tbl.file, run_id):
            out[key] = None
            continue

        matched = existing_tables.get((tbl.file, key)) or existing_tables.get((tbl.file, tbl.name.lower()))
        if matched is not None:
            out[key] = matched
            continue

        tid = node_id(tbl.file, tbl.full_name, NodeKind.TABLE)
        if store.get_node(tid) is not None:
            out[key] = tid
            continue

        ls = tbl.line_start if tbl.line_start and tbl.line_start >= 1 else None
        le = tbl.line_end if tbl.line_end and tbl.line_end >= 1 else ls
        if ls is not None and le is not None and le < ls:
            le = ls
        store.add_nodes([
            Node(
                id=tid,
                kind=NodeKind.TABLE,
                label=tbl.name[:255],
                qualified_name=tbl.full_name[:1024],
                file=tbl.file,
                line_start=ls,
                line_end=le,
                origin=Origin.AST,
            )
        ])
        fid = file_node_id(tbl.file)
        if store.get_node(fid) is not None:
            store.insert_edges([Edge(source=fid, target=tid, type=EdgeType.DEFINES)])
        existing_tables[(tbl.file, key)] = tid
        out[key] = tid
    return out


def _clear_previous_db_code_edges(store: GraphStore) -> None:
    marks = ",".join("?" for _ in DB_CODE_SUBTYPES)
    store.conn.execute(
        f"DELETE FROM canh WHERE loai_canh = 'REFERENCES' AND loai_con IN ({marks})",
        tuple(DB_CODE_SUBTYPES),
    )


def _index_code_symbols(store: GraphStore) -> tuple[dict[str, list[_CodeSymbolSpan]], dict[str, str]]:
    """Nhóm các nút mã nguồn theo tệp cùng bản đồ `rel_path -> file_node_id`."""
    by_file: dict[str, list[_CodeSymbolSpan]] = {}
    file_nodes: dict[str, str] = {}
    for n in store.all_nodes():
        if not n.file:
            continue
        if n.kind == NodeKind.FILE:
            file_nodes[n.file] = n.id
            continue
        if n.kind in (NodeKind.CLASS, NodeKind.FUNCTION, NodeKind.METHOD, NodeKind.ROUTE, NodeKind.TEST, NodeKind.VARIABLE):
            by_file.setdefault(n.file, []).append(
                _CodeSymbolSpan(
                    node_id=n.id,
                    label=n.label,
                    kind=n.kind,
                    file=n.file,
                    line_start=n.line_start,
                    line_end=n.line_end,
                    is_test=n.is_test,
                )
            )
    return by_file, file_nodes


def _enclosing_symbol(spans: Sequence[_CodeSymbolSpan], line: int) -> _CodeSymbolSpan | None:
    """Tìm ký hiệu nhỏ nhất bao trọn dòng `line` (đảm bảo RB22: `dong_bat_dau <= line <= dong_ket_thuc`)."""
    best: _CodeSymbolSpan | None = None
    best_width = 10**9
    for sp in spans:
        if sp.line_start is None or sp.line_end is None:
            continue
        if sp.line_start <= line <= sp.line_end:
            width = sp.line_end - sp.line_start
            # Ưu tiên method/function/test/route hẹp hơn class cha.
            if width < best_width or (width == best_width and sp.kind != NodeKind.CLASS):
                best = sp
                best_width = width
    return best


def _safe_evidence_line(span: _CodeSymbolSpan, preferred_line: int) -> int:
    line = max(1, preferred_line)
    if span.line_start is not None:
        end = span.line_end if span.line_end is not None else span.line_start
        if not (span.line_start <= line <= end):
            return span.line_start
    return line


@dataclass(frozen=True)
class _TableRef:
    tid: str
    tbl: ParsedTable


@dataclass
class _TableIndex:
    """Chỉ mục tên bảng để dò truy cập mã nguồn trong O(số dòng) thay vì O(dòng × bảng)."""

    exact: dict[str, list[_TableRef]]  # định danh nguyên gốc: `name`, `model_name`
    derived: dict[str, list[_TableRef]]  # biến thể: chữ thường đầu, snake_case, camelCase số ít
    sql: dict[str, list[_TableRef]]  # tên bảng SQL (chữ thường) cho từ khoá SQL thô
    legacy: list[tuple[_TableRef, re.Pattern[str]]]  # mẫu theo tên nguyên gốc cho đường gợi ý B

    def __bool__(self) -> bool:
        return bool(self.exact or self.derived or self.sql or self.legacy)


_IDENT_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*\Z")


def _lower_first(s: str) -> str:
    return s[:1].lower() + s[1:]


def _upper_first(s: str) -> str:
    return s[:1].upper() + s[1:]


def _snake(s: str) -> str:
    return re.sub(r"(?<!^)(?<!_)(?=[A-Z])", "_", s).lower()


def _camel(s: str) -> str:
    parts = [p for p in s.split("_") if p]
    return parts[0].lower() + "".join(_upper_first(p.lower()) for p in parts[1:]) if parts else s


def _singular(word: str) -> str:
    """Số ít đơn giản theo đuôi tiếng Anh: `categories` -> `category`, `addresses` -> `address`, `orders` -> `order`."""
    low = word.lower()
    if low.endswith("ies") and len(word) > 4:
        return word[:-3] + "y"
    if low.endswith(("sses", "xes", "ches", "shes", "uses")) and len(word) > 4:
        return word[:-2]
    if low.endswith("s") and not low.endswith(("ss", "us", "is")) and len(word) > 3:
        return word[:-1]
    return word


def _derived_variants(ident: str) -> set[str]:
    """Các cách mã nguồn gọi cùng một bảng/model: `UserSystemRole` -> `userSystemRole`; `product_variants` -> `productVariant`."""
    out = {_lower_first(ident), _upper_first(ident), _snake(ident)}
    if "_" in ident or ident.islower():
        parts = [p for p in ident.split("_") if p]
        if parts:
            sing = "_".join([*parts[:-1], _singular(parts[-1])])
            out |= {_camel(ident), _camel(sing), _upper_first(_camel(ident)), _upper_first(_camel(sing)), sing}
    return out


def _build_table_index(
    tables: Sequence[ParsedTable],
    table_node_ids: dict[str, str | None],
) -> _TableIndex:
    index = _TableIndex(exact={}, derived={}, sql={}, legacy=[])
    for tbl in tables:
        tid = table_node_ids.get(tbl.full_name.lower())
        if not tid:
            continue
        ref = _TableRef(tid, tbl)
        # Bỏ các tên quá ngắn (< 3 ký tự) dễ khớp nhầm biến cục bộ (vd: `id`, `db`).
        exact_idents = {t for t in (tbl.name, tbl.model_name) if t and len(t) >= 3 and _IDENT_RE.match(t)}
        for ident in exact_idents:
            index.exact.setdefault(ident, []).append(ref)
        for ident in exact_idents:
            for variant in _derived_variants(ident):
                if len(variant) >= 3 and variant not in exact_idents:
                    index.derived.setdefault(variant, []).append(ref)
        if len(tbl.name) >= 3:
            index.sql.setdefault(tbl.name.lower(), []).append(ref)
        tokens = [tbl.full_name, tbl.name]
        if tbl.model_name and len(tbl.model_name) >= 3:
            tokens.append(tbl.model_name)
        valid = sorted({t for t in tokens if len(t) >= 3}, key=len, reverse=True)
        if valid:
            pat = re.compile(r"(?<![A-Za-z0-9_])(?:" + "|".join(re.escape(t) for t in valid) + r")(?![A-Za-z0-9_])")
            index.legacy.append((ref, pat))
    return index


def _lookup_accessor(index: _TableIndex, ident: str, anchored: bool) -> tuple[list[_TableRef], bool]:
    """Tra bảng theo định danh truy cập. Trả (danh sách bảng, có neo). Có neo: sau dấu `.` hoặc có hậu tố Repository/Repo/Model."""
    for suffix in _ACCESSOR_SUFFIXES:
        if ident.endswith(suffix) and len(ident) > len(suffix):
            base = ident[: -len(suffix)]
            hits = index.exact.get(base) or index.derived.get(base) or index.exact.get(_upper_first(base))
            if hits:
                return hits, True
    if anchored:
        hits = index.exact.get(ident) or index.derived.get(ident)
        return (hits or [], True)
    # Không neo (vd `users.find(...)` trên mảng JS): chỉ chấp nhận tên nguyên gốc, độ tin cậy thấp.
    return (index.exact.get(ident) or [], False)


def _op_subtype(op: str) -> str | None:
    if op in _WRITE_OPS:
        return "writes_table"
    if op in _READ_OPS:
        return "reads_table"
    return None


def _link_orm_models(
    tables: Sequence[ParsedTable],
    table_node_ids: dict[str, str | None],
    symbols_by_file: dict[str, list[_CodeSymbolSpan]],
    emit,
) -> None:
    model_name_map: dict[str, list[tuple[ParsedTable, str]]] = {}
    for tbl in tables:
        tid = table_node_ids.get(tbl.full_name.lower())
        if not tid:
            continue
        if tbl.model_name:
            model_name_map.setdefault(tbl.model_name.lower(), []).append((tbl, tid))
        for sp in symbols_by_file.get(tbl.file or "", ()):
            name_match = (
                (tbl.model_name and sp.label.lower() == tbl.model_name.lower())
                or sp.label.lower() == tbl.name.lower()
            )
            line_overlap = (
                tbl.line_start is not None
                and sp.line_start is not None
                and abs(sp.line_start - tbl.line_start) <= 5
            )
            if name_match or (line_overlap and sp.kind in (NodeKind.CLASS, NodeKind.VARIABLE)):
                ev_line = _safe_evidence_line(sp, tbl.line_start or sp.line_start or 1)
                emit(sp.node_id, tid, "orm_model", ev_line, Confidence.EXTRACTED, 1.0)

    for spans in symbols_by_file.values():
        for sp in spans:
            if sp.kind != NodeKind.CLASS:
                continue
            for tbl, tid in model_name_map.get(sp.label.lower(), ()):
                if sp.file != tbl.file:
                    emit(sp.node_id, tid, "orm_model", _safe_evidence_line(sp, sp.line_start or 1), Confidence.INFERRED, 0.85)


def _scan_file_table_refs(
    root: Path,
    rel_path: str,
    fid: str,
    spans: Sequence[_CodeSymbolSpan],
    index: _TableIndex,
    max_file_bytes: int,
    emit,
) -> None:
    try:
        _, text = read_contained_text(root, rel_path, max_bytes=max_file_bytes)
    except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
        return
    prev = ""
    for lineno, line_text in enumerate(text.splitlines(), 1):
        stripped = line_text.strip()
        prev_line, prev = prev, line_text
        if not stripped or stripped.startswith(_COMMENT_PREFIXES) or len(line_text) > _MAX_SCAN_LINE_LEN:
            continue

        found: dict[str, tuple[str, float]] = {}  # table node id -> (subtype, điểm tin cậy); khớp đầu tiên thắng

        def note(refs: Sequence[_TableRef], subtype: str, score: float, found: dict[str, tuple[str, float]] = found) -> None:
            for ref in refs:
                found.setdefault(ref.tid, (subtype, score))

        # A. accessor ORM: `this.prisma.order.findMany({`, `tx.userSystemRole.create(`, `orderRepository.save(`.
        for m in _ACCESS_RE.finditer(line_text):
            subtype = _op_subtype(m.group("op"))
            if subtype is None:
                continue
            refs, anchored = _lookup_accessor(index, m.group("ident"), m.group("dot") is not None)
            note(refs, subtype, _ANCHORED_SCORE if anchored else _BARE_SCORE)

        # A'. chuỗi gọi xuống dòng: `...prisma.order` ở dòng trước, `.findMany(` ở dòng này.
        head = _HEAD_OP_RE.match(line_text)
        if head is not None and prev_line.strip():
            subtype = _op_subtype(head.group("op"))
            tail = _TAIL_IDENT_RE.search(prev_line.rstrip()) if subtype else None
            if subtype is not None and tail is not None:
                refs, anchored = _lookup_accessor(index, tail.group("ident"), tail.group("dot") is not None)
                note(refs, subtype, _ANCHORED_SCORE if anchored else _BARE_SCORE)

        # C. SQL thô: từ khoá đứng sát tên bảng.
        for pattern, subtype in (
            (_SQL_MIGRATE_RE, "migrates_table"),
            (_SQL_WRITE_RE, "writes_table"),
            (_SQL_UPDATE_RE, "writes_table"),
            (_SQL_READ_SELECT_RE, "reads_table"),
            (_SQL_READ_UPPER_RE, "reads_table"),
        ):
            for m in pattern.finditer(line_text):
                note(index.sql.get((m.group("tbl") or "").lower(), ()), subtype, _ANCHORED_SCORE)

        # B. gợi ý cũ: dòng có từ khoá thao tác (`op.create_table`, `objects.filter`, `ToList`, ...) và tên bảng nguyên gốc.
        legacy_subtype = (
            "migrates_table" if _MIGRATE_HINT_RE.search(line_text)
            else "writes_table" if _WRITE_HINT_RE.search(line_text)
            else "reads_table" if _READ_HINT_RE.search(line_text)
            else None
        )
        if legacy_subtype is not None:
            for ref, pat in index.legacy:
                if ref.tid not in found and pat.search(line_text):
                    found[ref.tid] = (legacy_subtype, _ANCHORED_SCORE)

        if not found:
            continue
        enclosing = _enclosing_symbol(spans, lineno)
        src_id = enclosing.node_id if enclosing is not None else fid
        for tid, (subtype, score) in found.items():
            emit(src_id, tid, subtype, lineno, Confidence.INFERRED, score)


def link_tables_to_code(
    store: GraphStore,
    root: Path,
    tables: Sequence[ParsedTable],
    table_node_ids: dict[str, str | None],
    *,
    max_file_bytes: int = 1_000_000,
) -> int:
    """Tạo cạnh `REFERENCES` (`orm_model` | `reads_table` | `writes_table` | `migrates_table`) tuân RB12/RB22."""
    _clear_previous_db_code_edges(store)
    if not tables:
        return 0

    symbols_by_file, file_nodes = _index_code_symbols(store)
    edges_to_insert: list[Edge] = []
    seen_edge_keys: set[tuple[str, str, str, int]] = set()

    def _emit(src_id: str, dst_id: str, subtype: str, line: int, conf: Confidence, score: float) -> None:
        if src_id == dst_id or line < 1:
            return
        k = (src_id, dst_id, subtype, line)
        if k in seen_edge_keys:
            return
        seen_edge_keys.add(k)
        edges_to_insert.append(
            Edge(
                source=src_id,
                target=dst_id,
                type=EdgeType.REFERENCES,
                subtype=subtype,
                confidence=conf,
                confidence_score=score,
                origin=Origin.RESOLVER,
                line=line,
            )
        )

    _link_orm_models(tables, table_node_ids, symbols_by_file, _emit)

    index = _build_table_index(tables, table_node_ids)
    if index:
        for rel_path, fid in sorted(file_nodes.items()):
            if os.path.splitext(rel_path)[1].lower() in _CODE_EXTS:
                _scan_file_table_refs(
                    root, rel_path, fid, symbols_by_file.get(rel_path, ()), index, max_file_bytes, _emit
                )

    inserted = store.insert_edges(edges_to_insert)
    return len(inserted)


# Phân loại thao tác ghi thành C/U/D (dùng cho ma trận CRUD). Engine chỉ lưu `writes_table`; chữ cái cụ thể được tính lúc
# truy vấn từ chính dòng bằng chứng, bằng đúng các bảng tên thao tác mà bộ quét ở trên dùng, nên hai nơi không lệch nhau.
_OP_LETTER: dict[str, str] = {
    **dict.fromkeys(
        ("create", "createMany", "createManyAndReturn", "insert", "insertOne", "insertMany", "save", "bulk_create"), "C"
    ),
    **dict.fromkeys(("update", "updateMany", "updateOne", "upsert", "increment", "decrement", "bulk_update"), "U"),
    **dict.fromkeys(("delete", "deleteMany", "deleteOne", "remove", "destroy", "softDelete", "softRemove"), "D"),
}
_METHOD_CALL_RE = re.compile(r"\.\s*(?P<op>[A-Za-z_][A-Za-z0-9_]*)\s*\(")
_DOTNET_LETTER: dict[str, str] = {"AddAsync": "C", "Remove": "D", "RemoveRange": "D"}
_DOTNET_CALL_RE = re.compile(r"\b(?P<op>AddAsync|RemoveRange|Remove)\s*\(")


def _sql_write_letter(keyword: str) -> str:
    head = keyword.lstrip().upper()
    if head.startswith("INSERT"):
        return "C"
    if head.startswith(("DELETE", "TRUNCATE")):
        return "D"
    return "U"


def classify_write_ops(line_text: str) -> tuple[str, ...]:
    """Các chữ cái `C`/`U`/`D` mà một dòng mã ghi vào bảng; rỗng nếu không nhận ra (người gọi hiển thị `W`).

    Nhận cả chuỗi gọi xuống dòng (`.create(` đứng đầu dòng), SQL thô (`INSERT INTO`, `UPDATE ... SET`, `DELETE FROM`,
    `TRUNCATE`) và `AddAsync`/`Remove` của EF. `SaveChanges` không phân loại được nên không sinh chữ cái.
    """
    letters: set[str] = set()
    for m in _METHOD_CALL_RE.finditer(line_text):
        letter = _OP_LETTER.get(m.group("op"))
        if letter is not None:
            letters.add(letter)
    for m in _DOTNET_CALL_RE.finditer(line_text):
        letters.add(_DOTNET_LETTER[m.group("op")])
    for pattern in (_SQL_WRITE_RE, _SQL_UPDATE_RE):
        for m in pattern.finditer(line_text):
            letters.add(_sql_write_letter(m.group(0)))
    return tuple(c for c in "CUD" if c in letters)
