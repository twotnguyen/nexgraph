"""Nối bảng CSDL (`NodeKind.TABLE`) với mã nguồn bằng cạnh `REFERENCES` tuân thủ chặt RB11/RB12/RB22."""
from __future__ import annotations

import hashlib
import os
import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from nexgraph_engine.core.ids import REPOSITORY_ID, file_node_id, node_id
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text, resolve_contained_path
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.indexing.db.models import ParsedTable
from nexgraph_engine.indexing.db.orm_swift import is_coredata_model_contents_path
from nexgraph_engine.indexing.index.discovery import is_test_path, language_of
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node

DB_CODE_SUBTYPES = frozenset({"orm_model", "reads_table", "writes_table", "migrates_table"})
_CODE_EXTS = frozenset({
    ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
    ".py", ".cs", ".dart", ".go", ".java", ".kt", ".kts", ".rb", ".php", ".swift", ".rs",
})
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
_ACCESSOR_SUFFIXES = ("Repository", "Repo", "Model", "Dao", "DAO")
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
    if ext not in _TEXT_SCHEMA_EXTS and not is_coredata_model_contents_path(rel_path):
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
    lang = language_of(rel_path, root) or ext.lstrip(".") or ("xml" if is_coredata_model_contents_path(rel_path) else "sql")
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
        if n.kind in (NodeKind.CLASS, NodeKind.TYPE, NodeKind.FUNCTION, NodeKind.METHOD, NodeKind.ROUTE, NodeKind.TEST, NodeKind.VARIABLE):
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
            if name_match or (line_overlap and sp.kind in (NodeKind.CLASS, NodeKind.TYPE, NodeKind.VARIABLE)):
                ev_line = _safe_evidence_line(sp, tbl.line_start or sp.line_start or 1)
                emit(sp.node_id, tid, "orm_model", ev_line, Confidence.EXTRACTED, 1.0)

    for spans in symbols_by_file.values():
        for sp in spans:
            if sp.kind not in (NodeKind.CLASS, NodeKind.TYPE):
                continue
            for tbl, tid in model_name_map.get(sp.label.lower(), ()):
                if sp.file != tbl.file:
                    emit(sp.node_id, tid, "orm_model", _safe_evidence_line(sp, sp.line_start or 1), Confidence.INFERRED, 0.85)


_JVM_REPO_RE = re.compile(
    r"\b(?:extends|implements|:)\s*(?:[A-Za-z0-9_.]*\.)?"
    r"(?:JpaRepository|CrudRepository|ListCrudRepository|PagingAndSortingRepository|ReactiveCrudRepository|JpaSpecificationExecutor)"
    r"\s*<\s*([A-Za-z_][A-Za-z0-9_]*)\s*,"
)
_ROOM_DAO_WRITE_RE = re.compile(
    r"@(Insert|Update|Delete)\b(?:\s*\([^)]*\))?[\s\S]{0,200}?\(\s*(?:[A-Za-z_][A-Za-z0-9_]*\s*:\s*|[A-Za-z0-9_<>,.\[\]]+\s+)?([A-Z][A-Za-z0-9_]*)\s*(?:<([A-Z][A-Za-z0-9_]*)>)?"
)
_JVM_EXTS = frozenset({".java", ".kt", ".kts"})


def _scan_jvm_dao_and_repos(
    rel_path: str,
    text: str,
    fid: str,
    spans: Sequence[_CodeSymbolSpan],
    index: _TableIndex,
    emit,
) -> None:
    for m in _JVM_REPO_RE.finditer(text):
        entity = m.group(1)
        refs, _ = _lookup_accessor(index, entity, True)
        if not refs:
            continue
        lineno = text.count("\n", 0, m.start()) + 1
        enclosing = _enclosing_symbol(spans, lineno)
        src_id = enclosing.node_id if enclosing is not None else fid
        ev_line = _safe_evidence_line(enclosing, lineno) if enclosing is not None else lineno
        for ref in refs:
            emit(src_id, ref.tid, "reads_table", ev_line, Confidence.INFERRED, _ANCHORED_SCORE)
            # Spring Data JpaRepository/CrudRepository cung cấp sẵn `save`/`delete`: phát thêm `writes_table` trên các lời gọi ghi trong tệp hoặc nếu repo có method xóa/cập nhật tùy biến.
            if re.search(r"\b(?:@Modifying|deleteBy|removeBy|save|update)\b", text):
                emit(src_id, ref.tid, "writes_table", ev_line, Confidence.INFERRED, _ANCHORED_SCORE)

    if "@Dao" in text:
        # Khớp @Insert/@Update/@Delete với tham số entity (`fun insert(note: NoteEntity)` hoặc `void insert(NoteEntity note)`)
        for m in re.finditer(r"@(Insert|Update|Delete)\b", text):
            lineno = text.count("\n", 0, m.start()) + 1
            tail = text[m.end() : m.end() + 250]
            sig_m = re.search(r"\(([^)\n]{1,180})\)", tail)
            if not sig_m:
                continue
            params = sig_m.group(1)
            for tok in re.findall(r"\b([A-Z][A-Za-z0-9_]*)\b", params):
                if tok in ("List", "Set", "Collection", "Array", "Vararg"):
                    continue
                refs, _ = _lookup_accessor(index, tok, True)
                if not refs:
                    continue
                enclosing = _enclosing_symbol(spans, lineno)
                src_id = enclosing.node_id if enclosing is not None else fid
                ev_line = _safe_evidence_line(enclosing, lineno) if enclosing is not None else lineno
                for ref in refs:
                    emit(src_id, ref.tid, "writes_table", ev_line, Confidence.INFERRED, _ANCHORED_SCORE)
                break


_GO_FUNC_HDR_RE = re.compile(
    r"^\s*func\s+(?:\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]+\])?\s*\("
)
_GO_VAR_TYPE_RE = re.compile(
    r"\bvar\s+([A-Za-z_][A-Za-z0-9_]*)\s+(?:\[\])?\*?(?:[A-Za-z_][A-Za-z0-9_]*\.)?([A-Z][A-Za-z0-9_]*)\b"
)
_GO_SHORT_COMPOSITE_RE = re.compile(
    r"\b([A-Za-z_][A-Za-z0-9_]*)\s*:=\s*(?:&|\[\])?\*?(?:[A-Za-z_][A-Za-z0-9_]*\.)?([A-Z][A-Za-z0-9_]*)\s*\{"
)
_GO_MAKE_SLICE_RE = re.compile(
    r"\b([A-Za-z_][A-Za-z0-9_]*)\s*:=\s*make\s*\(\s*\[\]\*?(?:[A-Za-z_][A-Za-z0-9_]*\.)?([A-Z][A-Za-z0-9_]*)\b"
)
_GO_MODEL_ARG_RE = re.compile(
    r"(?:&|\[\])?\*?(?:[A-Za-z_][A-Za-z0-9_]*\.)?([A-Z][A-Za-z0-9_]*)\s*\{"
)
_GO_VAR_ARG_RE = re.compile(r"^\s*&?([A-Za-z_][A-Za-z0-9_]*)(?:\s*[,)]|$)")
_GO_GORM_CALL_RE = re.compile(
    r"\.\s*(Model|Table|AutoMigrate|Find|First|Last|Take|Scan|Count|Pluck|FirstOrCreate|"
    r"Create|CreateInBatches|Save|Update|Updates|UpdateColumn|UpdateColumns|Delete)\s*\("
)
_GO_GORM_READS = frozenset({"Find", "First", "Last", "Take", "Scan", "Count", "Pluck", "FirstOrCreate"})
_GO_GORM_WRITES = frozenset({"Create", "CreateInBatches", "Save", "Update", "Updates", "UpdateColumn", "UpdateColumns", "Delete"})


def _go_func_ranges(lines: Sequence[str]) -> list[tuple[str, int, int]]:
    ranges: list[tuple[str, int, int]] = []
    cur_name: str | None = None
    cur_start = 0
    depth = 0
    for idx, line in enumerate(lines, 1):
        if depth == 0:
            m = _GO_FUNC_HDR_RE.match(line)
            if m and "{" in line:
                cur_name = m.group(1)
                cur_start = idx
                depth = max(0, line.count("{") - line.count("}"))
                if depth == 0:
                    ranges.append((cur_name, cur_start, idx))
                    cur_name = None
                continue
        if cur_name is not None:
            depth += line.count("{") - line.count("}")
            if depth <= 0:
                ranges.append((cur_name, cur_start, idx))
                cur_name = None
                depth = 0
    return ranges


def _go_enclosing_span(
    lineno: int,
    spans: Sequence[_CodeSymbolSpan],
    func_ranges: Sequence[tuple[str, int, int]],
    fid: str,
) -> tuple[str, int]:
    sp = _enclosing_symbol(spans, lineno)
    if sp is not None and sp.kind != NodeKind.CLASS:
        return sp.node_id, _safe_evidence_line(sp, lineno)
    for fname, f_start, f_end in func_ranges:
        if f_start <= lineno <= f_end:
            for cand in spans:
                if (
                    cand.kind in (NodeKind.FUNCTION, NodeKind.METHOD)
                    and cand.label.removesuffix("()") == fname
                    and (
                        cand.line_start == f_start
                        or (cand.line_start is not None and f_start <= cand.line_start <= f_end)
                    )
                ):
                    return cand.node_id, _safe_evidence_line(cand, lineno)
    if sp is not None:
        return sp.node_id, _safe_evidence_line(sp, lineno)
    return fid, lineno


def _resolve_go_arg_refs(arg_tail: str, var_types: dict[str, str], index: _TableIndex) -> list[_TableRef]:
    m_model = _GO_MODEL_ARG_RE.search(arg_tail)
    if m_model:
        refs, _ = _lookup_accessor(index, m_model.group(1), True)
        if refs:
            return refs
    m_var = _GO_VAR_ARG_RE.match(arg_tail.strip())
    if m_var:
        vname = m_var.group(1)
        if vname in var_types:
            refs, _ = _lookup_accessor(index, var_types[vname], True)
            if refs:
                return refs
        refs, _ = _lookup_accessor(index, vname, True)
        if refs:
            return refs
    return []


def _scan_go_gorm_refs(
    text: str,
    fid: str,
    spans: Sequence[_CodeSymbolSpan],
    index: _TableIndex,
    emit,
) -> None:
    lines = text.splitlines()
    func_ranges = _go_func_ranges(lines)
    var_types: dict[str, str] = {}
    for rx in (_GO_VAR_TYPE_RE, _GO_SHORT_COMPOSITE_RE, _GO_MAKE_SLICE_RE):
        for m in rx.finditer(text):
            var_types[m.group(1)] = m.group(2)

    chain_refs: list[_TableRef] = []
    for lineno, line_text in enumerate(lines, 1):
        stripped = line_text.strip()
        if not stripped or stripped.startswith(_COMMENT_PREFIXES) or len(line_text) > _MAX_SCAN_LINE_LEN:
            chain_refs = []
            continue

        for m in _GO_GORM_CALL_RE.finditer(line_text):
            op = m.group(1)
            arg_tail = line_text[m.end() :]
            if op == "Model":
                chain_refs = _resolve_go_arg_refs(arg_tail, var_types, index)
                continue
            if op == "Table":
                m_tbl = re.match(r'\s*"([^"\n]+)"', arg_tail)
                if m_tbl:
                    tname = m_tbl.group(1).rsplit(".", 1)[-1].lower()
                    chain_refs = list(index.sql.get(tname, ()))
                continue
            if op == "AutoMigrate":
                src_id, ev_line = _go_enclosing_span(lineno, spans, func_ranges, fid)
                for mm in _GO_MODEL_ARG_RE.finditer(arg_tail):
                    refs, _ = _lookup_accessor(index, mm.group(1), True)
                    for ref in refs:
                        emit(src_id, ref.tid, "migrates_table", ev_line, Confidence.INFERRED, _ANCHORED_SCORE)
                continue

            subtype = "reads_table" if op in _GO_GORM_READS else ("writes_table" if op in _GO_GORM_WRITES else None)
            if subtype is None:
                continue
            refs = _resolve_go_arg_refs(arg_tail, var_types, index) or chain_refs
            if not refs:
                continue
            src_id, ev_line = _go_enclosing_span(lineno, spans, func_ranges, fid)
            for ref in refs:
                emit(src_id, ref.tid, subtype, ev_line, Confidence.INFERRED, _ANCHORED_SCORE)

        if not stripped.endswith("."):
            chain_refs = []


_PHP_FN_HDR_RE = re.compile(
    r"^\s*(?:(?:public|protected|private|static|final|abstract)\s+)*function\s+([A-Za-z_][A-Za-z0-9_]*)\s*\("
)
_PHP_STATIC_CALL_RE = re.compile(
    r"\b(?P<cls>[A-Z][A-Za-z0-9_]*)\s*::\s*(?P<op>[A-Za-z_][A-Za-z0-9_]*)\s*\("
)
_PHP_DB_TABLE_RE = re.compile(
    r"\bDB\s*::\s*table\s*\(\s*['\"](?P<tbl>[A-Za-z_][A-Za-z0-9_.]*)['\"]\s*\)"
)
_PHP_SCHEMA_CREATE_RE = re.compile(
    r"\bSchema\s*::(?:\s*connection\s*\([^)]*\)\s*->\s*)?(?:create|table|dropIfExists|drop)\s*\(\s*['\"](?P<tbl>[A-Za-z_][A-Za-z0-9_.]*)['\"]"
)
_PHP_VAR_MODEL_RE = re.compile(
    r"\$(?P<var>[A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:new\s+(?P<new_cls>[A-Z][A-Za-z0-9_]*)\s*\(|(?P<cls>[A-Z][A-Za-z0-9_]*)\s*::\s*(?:find|findOrFail|first|firstOrFail|create|firstOrCreate|updateOrCreate|where)\b)"
)
_PHP_VAR_OP_RE = re.compile(r"\$(?P<var>[A-Za-z_][A-Za-z0-9_]*)\s*->\s*(?P<op>[A-Za-z_][A-Za-z0-9_]*)\s*\(")
_PHP_CHAIN_OP_RE = re.compile(r"->\s*(?P<op>[A-Za-z_][A-Za-z0-9_]*)\s*\(")
_PHP_READ_OPS = frozenset({
    "find", "findOrFail", "findMany", "first", "firstOrFail", "firstWhere", "all", "get",
    "where", "whereIn", "with", "select", "count", "exists", "doesntExist", "paginate",
    "simplePaginate", "pluck", "value", "query", "sole", "latest", "oldest",
})
_PHP_WRITE_OPS = frozenset({
    "create", "insert", "insertOrIgnore", "upsert", "update", "updateOrCreate", "firstOrCreate",
    "save", "delete", "destroy", "forceDelete", "restore", "truncate", "increment", "decrement",
})


def _php_func_ranges(lines: Sequence[str]) -> list[tuple[str, int, int]]:
    ranges: list[tuple[str, int, int]] = []
    cur_name: str | None = None
    cur_start = 0
    depth = 0
    pending_name: str | None = None
    pending_start = 0
    for idx, line in enumerate(lines, 1):
        if cur_name is None:
            m = _PHP_FN_HDR_RE.match(line)
            if m:
                pending_name = m.group(1)
                pending_start = idx
                if "{" in line:
                    cur_name = pending_name
                    cur_start = pending_start
                    pending_name = None
                    depth = max(0, line.count("{") - line.count("}"))
                    if depth == 0:
                        ranges.append((cur_name, cur_start, idx))
                        cur_name = None
                continue
            if pending_name is not None and "{" in line:
                cur_name = pending_name
                cur_start = pending_start
                pending_name = None
                depth = max(0, line.count("{") - line.count("}"))
                if depth == 0:
                    ranges.append((cur_name, cur_start, idx))
                    cur_name = None
                continue
        else:
            depth += line.count("{") - line.count("}")
            if depth <= 0:
                ranges.append((cur_name, cur_start, idx))
                cur_name = None
                depth = 0
    return ranges


def _php_enclosing_span(
    lineno: int,
    spans: Sequence[_CodeSymbolSpan],
    func_ranges: Sequence[tuple[str, int, int]],
    fid: str,
) -> tuple[str, int]:
    sp = _enclosing_symbol(spans, lineno)
    if sp is not None and sp.kind != NodeKind.CLASS:
        return sp.node_id, _safe_evidence_line(sp, lineno)
    for fname, f_start, f_end in func_ranges:
        if f_start <= lineno <= f_end:
            for cand in spans:
                if (
                    cand.kind in (NodeKind.FUNCTION, NodeKind.METHOD)
                    and cand.label.removesuffix("()") == fname
                    and (
                        cand.line_start == f_start
                        or (cand.line_start is not None and f_start <= cand.line_start <= f_end)
                    )
                ):
                    return cand.node_id, _safe_evidence_line(cand, lineno)
    if sp is not None:
        return sp.node_id, _safe_evidence_line(sp, lineno)
    return fid, lineno


def _scan_php_eloquent_line(
    line_text: str,
    var_models: dict[str, str],
    index: _TableIndex,
) -> dict[str, tuple[str, float]]:
    found: dict[str, tuple[str, float]] = {}

    def _note(refs: Sequence[_TableRef], sub: str, score: float) -> None:
        for ref in refs:
            prev = found.get(ref.tid)
            if prev is None or (prev[0] == "reads_table" and sub == "writes_table"):
                found[ref.tid] = (sub, score)

    for sm in _PHP_SCHEMA_CREATE_RE.finditer(line_text):
        tname = sm.group("tbl").rsplit(".", 1)[-1].lower()
        _note(index.sql.get(tname, ()), "migrates_table", _ANCHORED_SCORE)

    chain_ops = [cm.group("op") for cm in _PHP_CHAIN_OP_RE.finditer(line_text)]
    chain_is_write = any(op in _PHP_WRITE_OPS for op in chain_ops)

    for dm in _PHP_DB_TABLE_RE.finditer(line_text):
        tname = dm.group("tbl").rsplit(".", 1)[-1].lower()
        _note(index.sql.get(tname, ()), "writes_table" if chain_is_write else "reads_table", _ANCHORED_SCORE)

    for cm in _PHP_STATIC_CALL_RE.finditer(line_text):
        cls_name, op = cm.group("cls"), cm.group("op")
        if cls_name in ("DB", "Schema", "Route", "View"):
            continue
        refs, _ = _lookup_accessor(index, cls_name, True)
        if not refs:
            continue
        if op in _PHP_WRITE_OPS or (op in _PHP_READ_OPS and chain_is_write):
            _note(refs, "writes_table", _ANCHORED_SCORE)
        elif op in _PHP_READ_OPS:
            _note(refs, "reads_table", _ANCHORED_SCORE)

    for vm in _PHP_VAR_OP_RE.finditer(line_text):
        cls_name = var_models.get(vm.group("var"))
        op = vm.group("op")
        if not cls_name:
            continue
        refs, _ = _lookup_accessor(index, cls_name, True)
        if not refs:
            continue
        if op in _PHP_WRITE_OPS:
            _note(refs, "writes_table", _ANCHORED_SCORE)
        elif op in _PHP_READ_OPS:
            _note(refs, "reads_table", _ANCHORED_SCORE)
    return found


def _scan_php_eloquent_refs(
    text: str,
    fid: str,
    spans: Sequence[_CodeSymbolSpan],
    index: _TableIndex,
    emit,
) -> None:
    lines = text.splitlines()
    func_ranges = _php_func_ranges(lines)
    var_models: dict[str, str] = {}
    for vm in _PHP_VAR_MODEL_RE.finditer(text):
        cls_name = vm.group("new_cls") or vm.group("cls")
        if cls_name:
            var_models[vm.group("var")] = cls_name

    for lineno, line_text in enumerate(lines, 1):
        stripped = line_text.strip()
        if not stripped or stripped.startswith(_COMMENT_PREFIXES) or len(line_text) > _MAX_SCAN_LINE_LEN:
            continue
        found = _scan_php_eloquent_line(line_text, var_models, index)
        if found:
            src_id, ev_line = _php_enclosing_span(lineno, spans, func_ranges, fid)
            for tid, (sub, score) in found.items():
                emit(src_id, tid, sub, ev_line, Confidence.INFERRED, score)


_SWIFT_FN_HDR_RE = re.compile(
    r"^\s*(?:(?:public|internal|private|fileprivate|open|static|class|override|mutating|nonmutating)\s+)*"
    r"func\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]+>)?\s*\("
)
_SWIFT_VAR_INIT_RE = re.compile(
    r"\b(?:let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*([A-Z][A-Za-z0-9_]*))?\s*=\s*"
    r"(?:FetchDescriptor|NSFetchRequest)\s*<\s*([A-Z][A-Za-z0-9_]*)\s*>"
)
_SWIFT_VAR_CTOR_RE = re.compile(
    r"\b(?:let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*([A-Z][A-Za-z0-9_]*))?\s*=\s*(?:try\s+(?:await\s+)?)?([A-Z][A-Za-z0-9_]*)\s*\("
)
_SWIFT_VAR_TYPE_RE = re.compile(r"\b([a-z_][A-Za-z0-9_]*)\s*:\s*([A-Z][A-Za-z0-9_]*)\b")
_SWIFT_QUERY_PROP_RE = re.compile(r"@Query\b[^;\n]*\bvar\s+[A-Za-z_][A-Za-z0-9_]*\s*:\s*\[\s*([A-Z][A-Za-z0-9_]*)\s*\]")
_SWIFT_FETCH_DESC_RE = re.compile(r"\bFetchDescriptor\s*<\s*([A-Z][A-Za-z0-9_]*)\s*>")
_SWIFT_NS_FETCH_RE = re.compile(
    r'\bNSFetchRequest\s*(?:<\s*([A-Z][A-Za-z0-9_]*)\s*>|\(\s*entityName\s*:\s*"([A-Za-z_][A-Za-z0-9_]*)")'
)
_SWIFT_FETCH_REQ_METH_RE = re.compile(r"\b([A-Z][A-Za-z0-9_]*)\s*\.\s*fetchRequest\s*\(")
_SWIFT_CTX_CALL_RE = re.compile(
    r"\b(?:modelContext|viewContext|context|moc)\s*\.\s*(fetch|insert|delete)\s*\(\s*([^\)\n]{1,120})"
)
_SWIFT_CD_CTOR_RE = re.compile(r"\b([A-Z][A-Za-z0-9_]*)\s*\(\s*context\s*:")
_SWIFT_CD_INSERT_OBJ_RE = re.compile(
    r'\bNSEntityDescription\s*\.\s*insertNewObject\s*\(\s*forEntityName\s*:\s*"([A-Za-z_][A-Za-z0-9_]*)"'
)
_SWIFT_FLUENT_QUERY_RE = re.compile(r"\b([A-Z][A-Za-z0-9_]*)\s*\.\s*(?:query|find)\s*\(")
_SWIFT_FLUENT_WRITE_RE = re.compile(
    r"\b([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*(save|create|update|delete)\s*\(\s*on\s*:"
)


def _swift_func_ranges(lines: Sequence[str]) -> list[tuple[str, int, int]]:
    ranges: list[tuple[str, int, int]] = []
    cur_name: str | None = None
    cur_start = 0
    depth = 0
    pending_name: str | None = None
    pending_start = 0
    for idx, line in enumerate(lines, 1):
        if cur_name is None:
            m = _SWIFT_FN_HDR_RE.match(line)
            if m:
                pending_name = m.group(1)
                pending_start = idx
                if "{" in line:
                    cur_name = pending_name
                    cur_start = pending_start
                    pending_name = None
                    depth = max(0, line.count("{") - line.count("}"))
                    if depth == 0:
                        ranges.append((cur_name, cur_start, idx))
                        cur_name = None
                continue
            if pending_name is not None and "{" in line:
                cur_name = pending_name
                cur_start = pending_start
                pending_name = None
                depth = max(0, line.count("{") - line.count("}"))
                if depth == 0:
                    ranges.append((cur_name, cur_start, idx))
                    cur_name = None
                continue
        else:
            depth += line.count("{") - line.count("}")
            if depth <= 0:
                ranges.append((cur_name, cur_start, idx))
                cur_name = None
                depth = 0
    return ranges


def _scan_swift_db_line(
    line_text: str,
    var_models: dict[str, str],
    index: _TableIndex,
) -> dict[str, tuple[str, float]]:
    found: dict[str, tuple[str, float]] = {}

    def _note(model_or_var: str, sub: str) -> None:
        cand = var_models.get(model_or_var, model_or_var)
        refs, _ = _lookup_accessor(index, cand, True)
        for ref in refs:
            prev = found.get(ref.tid)
            if prev is None or (prev[0] == "reads_table" and sub == "writes_table"):
                found[ref.tid] = (sub, _ANCHORED_SCORE)

    for rx, sub in (
        (_SWIFT_QUERY_PROP_RE, "reads_table"),
        (_SWIFT_FETCH_DESC_RE, "reads_table"),
        (_SWIFT_FETCH_REQ_METH_RE, "reads_table"),
        (_SWIFT_FLUENT_QUERY_RE, "reads_table"),
        (_SWIFT_CD_CTOR_RE, "writes_table"),
        (_SWIFT_CD_INSERT_OBJ_RE, "writes_table"),
    ):
        for m in rx.finditer(line_text):
            _note(m.group(1), sub)

    for m in _SWIFT_NS_FETCH_RE.finditer(line_text):
        ent = m.group(1) or m.group(2)
        if ent:
            _note(ent, "reads_table")

    for m in _SWIFT_FLUENT_WRITE_RE.finditer(line_text):
        _note(m.group(1), "writes_table")

    for m in _SWIFT_CTX_CALL_RE.finditer(line_text):
        op, arg_tail = m.group(1), m.group(2).strip()
        sub = "reads_table" if op == "fetch" else "writes_table"
        m_self = re.search(r"\bmodel\s*:\s*([A-Z][A-Za-z0-9_]*)\.self", arg_tail)
        m_ctor = re.match(r"([A-Z][A-Za-z0-9_]*)\s*\(", arg_tail)
        m_var = re.match(r"([A-Za-z_][A-Za-z0-9_]*)", arg_tail)
        target = (m_self.group(1) if m_self else None) or (m_ctor.group(1) if m_ctor else None) or (m_var.group(1) if m_var else None)
        if target:
            _note(target, sub)

    return found


def _scan_swift_db_refs(
    text: str,
    fid: str,
    spans: Sequence[_CodeSymbolSpan],
    index: _TableIndex,
    emit,
) -> None:
    lines = text.splitlines()
    func_ranges = _swift_func_ranges(lines)
    var_models: dict[str, str] = {}
    for vm in _SWIFT_VAR_TYPE_RE.finditer(text):
        var_models.setdefault(vm.group(1), vm.group(2))
    for vm in _SWIFT_VAR_INIT_RE.finditer(text):
        var_models[vm.group(1)] = vm.group(3)
    for vm in _SWIFT_VAR_CTOR_RE.finditer(text):
        var_models[vm.group(1)] = vm.group(2) or vm.group(3)

    for lineno, line_text in enumerate(lines, 1):
        stripped = line_text.strip()
        if not stripped or stripped.startswith(_COMMENT_PREFIXES) or len(line_text) > _MAX_SCAN_LINE_LEN:
            continue
        found = _scan_swift_db_line(line_text, var_models, index)
        if found:
            src_id, ev_line = _php_enclosing_span(lineno, spans, func_ranges, fid)
            for tid, (sub, score) in found.items():
                emit(src_id, tid, sub, ev_line, Confidence.INFERRED, score)


_RUBY_DEF_RE = re.compile(r"^\s*def\s+(?:self\.)?([A-Za-z_][A-Za-z0-9_?!]*)")
_RUBY_BLOCK_KW_RE = re.compile(r"^\s*(?:class|module|def|begin|case|while|until|for)\b")
_RUBY_COND_OPEN_RE = re.compile(r"^\s*(?:if|unless)\b")
_RUBY_DO_RE = re.compile(r"(?:\s|\))do(?:\s*\|[^|]*\|)?\s*(?:#.*)?$")
_RUBY_END_RE = re.compile(r"^\s*end\b")
_RUBY_VAR_BIND_RE = re.compile(
    r"(?:^|[^A-Za-z0-9_])(@?[a-z_][A-Za-z0-9_]*)\s*=\s*([A-Z][A-Za-z0-9_]*)\s*\.\s*"
    r"(?:find|find_by!?|where|new|create!?|first|last|all|find_or_create_by!?)\b"
)
_RUBY_CLS_CALL_RE = re.compile(
    r"\b([A-Z][A-Za-z0-9_]*)\s*\.\s*"
    r"(find|find_by!?|find_each|where|all|first|last|count|exists\?|joins|includes|eager_load|preload|pluck|select|order|limit|"
    r"create!?|find_or_create_by!?|insert_all!?|upsert!?|update!?|update_all|destroy!?|destroy_all|delete|delete_all)"
    r"(?:\s*\(|(?=\s*(?:$|#|;|\.|\)|\]|\})))"
)
_RUBY_VAR_CALL_RE = re.compile(
    r"(?:^|[^A-Za-z0-9_.])(@?[a-z_][A-Za-z0-9_]*)\s*\.\s*"
    r"(save!?|update!?|update_attribute|update_attributes|destroy!?|delete)"
    r"(?:\s*\(|(?=\s*(?:$|#|;|\)|\]|\}|if\b|unless\b)))"
)
_RUBY_MIGRATE_TBL_RE = re.compile(
    r"^\s*(?:create_table|drop_table|add_column|change_table|add_foreign_key)\s+['\":]([A-Za-z_][A-Za-z0-9_]*)"
)
_RUBY_AR_READS = frozenset({
    "find", "find_by", "find_by!", "find_each", "where", "all", "first", "last",
    "count", "exists?", "joins", "includes", "eager_load", "preload", "pluck", "select", "order", "limit",
})
_RUBY_AR_WRITES = frozenset({
    "create", "create!", "find_or_create_by", "find_or_create_by!", "insert_all", "insert_all!",
    "upsert", "upsert!", "update", "update!", "update_all", "update_attribute", "update_attributes",
    "save", "save!", "destroy", "destroy!", "destroy_all", "delete", "delete_all",
})


def _ruby_func_ranges(lines: Sequence[str]) -> list[tuple[str, int, int]]:
    ranges: list[tuple[str, int, int]] = []
    stack: list[tuple[str, str | None, int]] = []
    for idx, line in enumerate(lines, 1):
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if _RUBY_END_RE.match(line):
            if stack:
                kind, fname, f_start = stack.pop()
                if kind == "def" and fname is not None:
                    ranges.append((fname, f_start, idx))
            continue
        m_def = _RUBY_DEF_RE.match(line)
        if m_def:
            stack.append(("def", m_def.group(1), idx))
            continue
        if _RUBY_DO_RE.search(line) or _RUBY_BLOCK_KW_RE.match(line) or _RUBY_COND_OPEN_RE.match(line):
            stack.append(("other", None, idx))
    return ranges


def _scan_ruby_ar_line(
    line_text: str,
    var_models: dict[str, str],
    index: _TableIndex,
) -> dict[str, tuple[str, float]]:
    found: dict[str, tuple[str, float]] = {}

    def _note(refs: Sequence[_TableRef], sub: str, score: float = _ANCHORED_SCORE) -> None:
        for ref in refs:
            prev = found.get(ref.tid)
            if prev is None or (prev[0] == "reads_table" and sub == "writes_table"):
                found[ref.tid] = (sub, score)

    mm = _RUBY_MIGRATE_TBL_RE.match(line_text)
    if mm:
        _note(index.sql.get(mm.group(1).lower(), ()), "migrates_table")

    for cm in _RUBY_CLS_CALL_RE.finditer(line_text):
        cls_name, op = cm.group(1), cm.group(2)
        refs, _ = _lookup_accessor(index, cls_name, True)
        if not refs:
            continue
        if op in _RUBY_AR_WRITES:
            _note(refs, "writes_table")
        elif op in _RUBY_AR_READS:
            _note(refs, "reads_table")

    for vm in _RUBY_VAR_CALL_RE.finditer(line_text):
        vname, op = vm.group(1), vm.group(2)
        cand = var_models.get(vname) or vname.lstrip("@")
        refs, _ = _lookup_accessor(index, cand, True)
        if not refs:
            continue
        if op in _RUBY_AR_WRITES:
            _note(refs, "writes_table")

    return found


def _scan_ruby_ar_refs(
    text: str,
    fid: str,
    spans: Sequence[_CodeSymbolSpan],
    index: _TableIndex,
    emit,
) -> None:
    lines = text.splitlines()
    func_ranges = _ruby_func_ranges(lines)
    var_models: dict[str, str] = {}
    for vm in _RUBY_VAR_BIND_RE.finditer(text):
        var_models[vm.group(1)] = vm.group(2)

    for lineno, line_text in enumerate(lines, 1):
        stripped = line_text.strip()
        if not stripped or stripped.startswith(_COMMENT_PREFIXES) or len(line_text) > _MAX_SCAN_LINE_LEN:
            continue
        found = _scan_ruby_ar_line(line_text, var_models, index)
        if found:
            src_id, ev_line = _php_enclosing_span(lineno, spans, func_ranges, fid)
            for tid, (sub, score) in found.items():
                emit(src_id, tid, sub, ev_line, Confidence.INFERRED, score)


_RUST_FN_HDR_RE = re.compile(
    r"^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]*>)?\s*\("
)
_RUST_DIESEL_WRITE_RE = re.compile(
    r"\b(?:diesel\s*::\s*)?(insert_into|update|delete)\s*\(\s*&?\s*([A-Za-z_][A-Za-z0-9_:]*)"
)
_RUST_DIESEL_TABLE_RE = re.compile(r"\b([A-Za-z_][A-Za-z0-9_]*)\s*::\s*(?:table|dsl\s*::\s*[A-Za-z_][A-Za-z0-9_]*)\b")
_RUST_DIESEL_BELONG_RE = re.compile(r"\b([A-Z][A-Za-z0-9_]*)\s*::\s*belonging_to\s*\(")
_RUST_SQLX_CALL_RE = re.compile(
    r"\bsqlx\s*::\s*(query_as(?:_unchecked)?|query_scalar(?:_unchecked)?|query(?:_unchecked)?)"
    r"(!?)\s*(?:::\s*<\s*[^>,]+,\s*([A-Z][A-Za-z0-9_:]*)\s*>\s*)?\("
)
_RUST_STR_LIT_RE = re.compile(r'r(#+)"([\s\S]*?)"\1|r"([\s\S]*?)"|"((?:[^"\\]|\\.)*)"')


def _rust_func_ranges(lines: Sequence[str]) -> list[tuple[str, int, int]]:
    ranges: list[tuple[str, int, int]] = []
    cur_name: str | None = None
    cur_start = 0
    depth = 0
    pending_name: str | None = None
    pending_start = 0
    for idx, line in enumerate(lines, 1):
        if cur_name is None:
            m = _RUST_FN_HDR_RE.match(line)
            if m:
                pending_name = m.group(1)
                pending_start = idx
                if "{" in line:
                    cur_name = pending_name
                    cur_start = pending_start
                    pending_name = None
                    depth = max(0, line.count("{") - line.count("}"))
                    if depth == 0:
                        ranges.append((cur_name, cur_start, idx))
                        cur_name = None
                continue
            if pending_name is not None:
                if ";" in line and "{" not in line:
                    pending_name = None
                    continue
                if "{" in line:
                    cur_name = pending_name
                    cur_start = pending_start
                    pending_name = None
                    depth = max(0, line.count("{") - line.count("}"))
                    if depth == 0:
                        ranges.append((cur_name, cur_start, idx))
                        cur_name = None
                    continue
        else:
            depth += line.count("{") - line.count("}")
            if depth <= 0:
                ranges.append((cur_name, cur_start, idx))
                cur_name = None
                depth = 0
    return ranges


def _diesel_target_table(raw_arg: str) -> str:
    cleaned = raw_arg.strip().lstrip("&")
    parts = [p for p in cleaned.split("::") if p]
    if parts and parts[-1] == "table":
        parts = parts[:-1]
    return parts[-1] if parts else cleaned


def _extract_rust_call_chunk(text: str, open_idx: int, limit: int = 1600) -> str:
    depth = 0
    end = min(len(text), open_idx + limit)
    i = open_idx
    in_dq = False
    escaped = False
    while i < end:
        ch = text[i]
        if in_dq:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_dq = False
        elif ch == '"':
            in_dq = True
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return text[open_idx + 1 : i]
        i += 1
    return text[open_idx + 1 : end]


def _scan_rust_diesel_refs(
    lines: Sequence[str],
    fid: str,
    spans: Sequence[_CodeSymbolSpan],
    func_ranges: Sequence[tuple[str, int, int]],
    index: _TableIndex,
    emit,
) -> None:
    for lineno, line_text in enumerate(lines, 1):
        stripped = line_text.strip()
        if not stripped or stripped.startswith(_COMMENT_PREFIXES) or len(line_text) > _MAX_SCAN_LINE_LEN:
            continue
        found: dict[str, str] = {}
        written_tables: set[str] = set()
        for dm in _RUST_DIESEL_WRITE_RE.finditer(line_text):
            if "diesel" not in dm.group(0) and "::table" not in line_text:
                continue
            tname = _diesel_target_table(dm.group(2))
            refs = index.sql.get(tname.lower(), ())
            if not refs:
                refs, _ = _lookup_accessor(index, tname, True)
            for ref in refs:
                found[ref.tid] = "writes_table"
                written_tables.add(ref.tid)
        for tm in _RUST_DIESEL_TABLE_RE.finditer(line_text):
            for ref in index.sql.get(tm.group(1).lower(), ()):
                if ref.tid not in written_tables:
                    found.setdefault(ref.tid, "reads_table")
        for bm in _RUST_DIESEL_BELONG_RE.finditer(line_text):
            refs, _ = _lookup_accessor(index, bm.group(1), True)
            for ref in refs:
                found.setdefault(ref.tid, "reads_table")
        if found:
            src_id, ev_line = _php_enclosing_span(lineno, spans, func_ranges, fid)
            for tid, sub in found.items():
                emit(src_id, tid, sub, ev_line, Confidence.INFERRED, _ANCHORED_SCORE)


def _scan_rust_sqlx_refs(
    text: str,
    lines: Sequence[str],
    fid: str,
    spans: Sequence[_CodeSymbolSpan],
    func_ranges: Sequence[tuple[str, int, int]],
    index: _TableIndex,
    emit,
) -> None:
    for sm in _RUST_SQLX_CALL_RE.finditer(text):
        lineno = text.count("\n", 0, sm.start()) + 1
        if lines[lineno - 1].lstrip().startswith(_COMMENT_PREFIXES):
            continue
        chunk = _extract_rust_call_chunk(text, sm.end() - 1)
        model_name: str | None = sm.group(3)
        if sm.group(1).startswith("query_as") and model_name is None:
            m_mod = re.match(r"\s*([A-Z][A-Za-z0-9_:]*)\s*,", chunk)
            if m_mod:
                model_name = m_mod.group(1).rsplit("::", 1)[-1]
        sql_parts = [
            next((g for g in m_lit.groups()[1:] if g is not None), "")
            for m_lit in _RUST_STR_LIT_RE.finditer(chunk)
        ]
        sql_flat = re.sub(r"\s+", " ", " ".join(p for p in sql_parts if p)).strip()
        sql_found: dict[str, str] = {}
        if sql_flat:
            for pattern, sub in (
                (_SQL_MIGRATE_RE, "migrates_table"),
                (_SQL_WRITE_RE, "writes_table"),
                (_SQL_UPDATE_RE, "writes_table"),
                (_SQL_READ_SELECT_RE, "reads_table"),
                (_SQL_READ_UPPER_RE, "reads_table"),
            ):
                for qm in pattern.finditer(sql_flat):
                    for ref in index.sql.get((qm.group("tbl") or "").lower(), ()):
                        sql_found.setdefault(ref.tid, sub)
        if not sql_found and model_name:
            refs, _ = _lookup_accessor(index, model_name.rsplit("::", 1)[-1], True)
            for ref in refs:
                sql_found.setdefault(ref.tid, "reads_table")
        if sql_found:
            src_id, ev_line = _php_enclosing_span(lineno, spans, func_ranges, fid)
            for tid, sub in sql_found.items():
                emit(src_id, tid, sub, ev_line, Confidence.INFERRED, _ANCHORED_SCORE)


def _scan_rust_db_refs(
    text: str,
    fid: str,
    spans: Sequence[_CodeSymbolSpan],
    index: _TableIndex,
    emit,
) -> None:
    lines = text.splitlines()
    func_ranges = _rust_func_ranges(lines)
    if "diesel" in text or "::table" in text:
        _scan_rust_diesel_refs(lines, fid, spans, func_ranges, index, emit)
    if "sqlx" in text:
        _scan_rust_sqlx_refs(text, lines, fid, spans, func_ranges, index, emit)


_PY_SA_READ_CALL_RE = re.compile(
    r"\b(?:select|func\.count|session\.get|db\.get|session\.query|db\.query)\s*\(\s*([A-Z][A-Za-z0-9_]*)\b"
)
_PY_SA_WRITE_CALL_RE = re.compile(
    r"\b(?:insert|update|delete)\s*\(\s*([A-Z][A-Za-z0-9_]*)\b"
)
_PY_SA_SESSION_ADD_RE = re.compile(
    r"\b(?:session|db|self\.session|self\.db|async_session)\s*\.\s*(?:add|merge|delete)\s*\(\s*([A-Z][A-Za-z0-9_]*)\s*\("
)
_PY_SA_VAR_MODEL_RE = re.compile(
    r"^[ \t]*([a-z_][a-z0-9_]*)[ \t]*(?::[ \t]*([A-Z][A-Za-z0-9_]*))?[ \t]*=[ \t]*([A-Z][A-Za-z0-9_]*)[ \t]*\(",
    re.MULTILINE,
)
_PY_SA_SESSION_VAR_WRITE_RE = re.compile(
    r"\b(?:session|db|self\.session|self\.db|async_session)\s*\.\s*(?:add|merge|delete)\s*\(\s*([a-z_][a-z0-9_]*)\s*\)"
)


def _scan_python_sqlalchemy_refs(
    text: str,
    lines: Sequence[str],
    fid: str,
    spans: Sequence[_CodeSymbolSpan],
    index: _TableIndex,
    emit,
) -> None:
    """Quét lời gọi SQLAlchemy 2.0 (`select(Model)`, `insert/update/delete(Model)`, `session.add(Model(...))`)."""
    if not any(k in text for k in ("sqlalchemy", "select(", "session.", "db.", "Session", "AsyncSession")):
        return
    var_models: dict[str, str] = {}
    for vm in _PY_SA_VAR_MODEL_RE.finditer(text):
        var_models[vm.group(1)] = vm.group(3)
    for lineno, line_text in enumerate(lines, 1):
        stripped = line_text.strip()
        if not stripped or stripped.startswith("#") or len(line_text) > _MAX_SCAN_LINE_LEN:
            continue
        found: dict[str, str] = {}
        for m in _PY_SA_WRITE_CALL_RE.finditer(line_text):
            refs, _ = _lookup_accessor(index, m.group(1), True)
            for ref in refs:
                found[ref.tid] = "writes_table"
        for m in _PY_SA_SESSION_ADD_RE.finditer(line_text):
            refs, _ = _lookup_accessor(index, m.group(1), True)
            for ref in refs:
                found[ref.tid] = "writes_table"
        for m in _PY_SA_SESSION_VAR_WRITE_RE.finditer(line_text):
            model = var_models.get(m.group(1))
            if model:
                refs, _ = _lookup_accessor(index, model, True)
                for ref in refs:
                    found[ref.tid] = "writes_table"
        for m in _PY_SA_READ_CALL_RE.finditer(line_text):
            refs, _ = _lookup_accessor(index, m.group(1), True)
            for ref in refs:
                found.setdefault(ref.tid, "reads_table")
        if found:
            enclosing = _enclosing_symbol(spans, lineno)
            src_id = enclosing.node_id if enclosing is not None else fid
            ev_line = _safe_evidence_line(enclosing, lineno) if enclosing is not None else lineno
            for tid, sub in found.items():
                emit(src_id, tid, sub, ev_line, Confidence.INFERRED, _ANCHORED_SCORE)


def _scan_file_table_refs(
    root: Path,
    rel_path: str,
    fid: str,
    spans: Sequence[_CodeSymbolSpan],
    index: _TableIndex,
    max_file_bytes: int,
    emit,
    classes: list[_ClassFacts] | None = None,
    consts_by_file: dict[str, dict[str, str]] | None = None,
) -> None:
    try:
        _, text = read_contained_text(root, rel_path, max_bytes=max_file_bytes)
    except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
        return
    lines = text.splitlines()
    ext = os.path.splitext(rel_path)[1].lower()
    if classes is not None and ext in _TS_JS_EXTS:
        classes.extend(_collect_class_facts(rel_path, text, lines, spans))
        if consts_by_file is not None:
            consts = _collect_string_constants(text, tsx=ext in (".tsx", ".jsx"))
            if consts:
                consts_by_file[rel_path] = consts
    prev = ""
    in_block_comment = False
    for lineno, line_text in enumerate(lines, 1):
        stripped = line_text.strip()
        prev_line, prev = prev, line_text
        if in_block_comment:
            if "*/" in stripped:
                in_block_comment = False
            continue
        if stripped.startswith("/*"):
            if "*/" not in stripped[2:]:
                in_block_comment = True
            continue
        if not stripped or stripped.startswith(_COMMENT_PREFIXES) or len(line_text) > _MAX_SCAN_LINE_LEN:
            continue
        _scan_line_table_refs(lineno, line_text, prev_line, fid, spans, index, emit)

    if ext in _JVM_EXTS:
        _scan_jvm_dao_and_repos(rel_path, text, fid, spans, index, emit)
    elif ext == ".py":
        _scan_python_sqlalchemy_refs(text, lines, fid, spans, index, emit)
    elif ext == ".go":
        _scan_go_gorm_refs(text, fid, spans, index, emit)
    elif ext == ".php":
        _scan_php_eloquent_refs(text, fid, spans, index, emit)
    elif ext == ".swift":
        _scan_swift_db_refs(text, fid, spans, index, emit)
    elif ext == ".rb":
        _scan_ruby_ar_refs(text, fid, spans, index, emit)
    elif ext == ".rs":
        _scan_rust_db_refs(text, fid, spans, index, emit)


def _scan_line_table_refs(
    lineno: int,
    line_text: str,
    prev_line: str,
    fid: str,
    spans: Sequence[_CodeSymbolSpan],
    index: _TableIndex,
    emit,
) -> None:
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
        return
    enclosing = _enclosing_symbol(spans, lineno)
    src_id = enclosing.node_id if enclosing is not None else fid
    ev_line = _safe_evidence_line(enclosing, lineno) if enclosing is not None else lineno
    for tid, (subtype, score) in found.items():
        emit(src_id, tid, subtype, ev_line, Confidence.INFERRED, score)


# --- Dịch vụ nền dùng chung (NestJS/Prisma): tên model nằm ở khai báo lớp, không nằm ở chỗ gọi -------------------------
#
#   class CartItemsService extends PrismaBaseService<'cartItem'> {
#     constructor(prismaService: PrismaService) { super(prismaService, 'cartItem'); }
#     list() { return this.client.findMany({}); }        // `client` là getter của lớp nền: `prismaService[this.model]`
#   }
#
# Đường A không thấy được vì `this.client.findMany(` không chứa tên model. Luật này đọc model từ khai báo lớp rồi gán nó
# cho các lời gọi `this.<getter>.<thao tác>(` trong chính lớp đó. Đây là suy luận gián tiếp nên điểm luôn thấp hơn đường A.
#
# Tên model được nhận từ (theo thứ tự ưu tiên): tham số kiểu của lớp nền (`<'cartItem'>`), đối số thứ hai của `super(...)`
# (chuỗi, hoặc một hằng tra được thành chuỗi: `CART_MODEL`, `MODELS.cart`, `Prisma.ModelName.Cart`), và trường chuỗi của lớp mà getter của
# lớp nền dùng để chỉ mục (`readonly model = 'cartItem'` khi lớp nền có `this.prisma[this.model]`). Delegate có thể là getter
# hoặc thuộc tính gán trong constructor (`this.client = this.prisma[this.model]`); một lớp tự có getter và trường model cũng được nhận.
_TS_JS_EXTS = frozenset({".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"})
# Lớp nền có trong dự án và có getter trả về delegate (`get client() { return this.prisma[this.model]; }`): bằng chứng cấu trúc.
_SHARED_BASE_SCORE = 0.6
# Lớp nền nằm ngoài dự án (thư viện) nên chỉ đoán theo tên getter quen thuộc.
_SHARED_BASE_GUESS_SCORE = 0.5
_DEFAULT_DELEGATE_ACCESSORS = frozenset({"client", "delegate"})
_MAX_BASE_CHAIN = 6
_MAX_HEADER_ANGLE_CHARS = 600

_CLASS_DECL_RE = re.compile(r"\bclass\s+(?P<name>[A-Za-z_$][\w$]*)")
_EXTENDS_RE = re.compile(r"\s*extends\s+(?P<base>[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)")
# Tham số kiểu đầu tiên phải là một chuỗi đơn (`<'cartItem'>`, `<'cartItem', Dto>`); hợp (`'a' | 'b'`) thì không xác định được model.
_TYPE_ARG_MODEL_RE = re.compile(r"""\s*(?P<q>['"])(?P<model>[A-Za-z_]\w*)(?P=q)\s*(?:,|$)""")
# `super(prismaService, 'cartItem')`: đối số thứ hai là chuỗi đơn, hoặc một tên/biểu thức (`CART_MODEL`, `MODELS.cart`) mà bước liên kết
# tra lại thành chuỗi; tra không ra thì bỏ qua, không đoán.
_SUPER_ARG_RE = re.compile(
    r"""\bsuper\s*\(\s*[A-Za-z_$][\w$.]*\s*,\s*"""
    r"""(?:(?P<q>['"])(?P<lit>[A-Za-z_]\w*)(?P=q)|(?P<ref>[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*))\s*[,)]"""
)
# `Prisma.ModelName.CartItem` (hằng sinh ra của Prisma): tên model nằm ngay trong biểu thức.
_MODEL_NAME_ENUM_RE = re.compile(r"(?:[A-Za-z_$][\w$]*\.)?ModelName\.(?P<model>[A-Za-z_]\w*)$")
# Getter của lớp nền trả về delegate: thân chỉ cần có `[this.<trường>]`, vd `return this.prismaService[this.model];`.
_DELEGATE_GETTER_RE = re.compile(
    r"\bget\s+(?P<name>[A-Za-z_$][\w$]*)\s*\(\s*\)\s*(?::[^{;]{0,200})?\{(?P<body>[^{}]{0,400})\}"
)
_INDEXED_BY_THIS_RE = re.compile(r"\[\s*this\s*\.\s*(?P<field>[A-Za-z_$][\w$]*)\s*\]")
# Delegate là thuộc tính gán trong constructor: `this.client = this.prismaService[this.model]` hoặc `this.client = prisma[model]`
# (chỉ mục là tham số constructor; model khi đó đến từ `super(...)`).
_DELEGATE_ASSIGN_RE = re.compile(
    r"\bthis\s*\.\s*(?P<name>[A-Za-z_$][\w$]*)\s*=\s*[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*"
    r"\s*\[\s*(?P<idx>(?:this\s*\.\s*)?[A-Za-z_$][\w$]*)\s*\]"
)
# Hằng chuỗi đứng ở đầu dòng (không thụt): `const CART_MODEL = 'cartItem'`, `export const MODELS = { cart: 'cartItem' }`.
# F6: chỉ nhận `const` (không nhận `let`/`var` có thể gán lại) và cả biểu thức phải là MỘT chuỗi literal —
# `'cart' + suffix`, `'cart'.toUpperCase()`, `getModel()` đều không khớp vì còn ký tự sau dấu nháy đóng.
_STRING_LITERAL = r"""(?P<q>['"])(?P<val>[A-Za-z_]\w*)(?P=q)"""
# Đuôi hợp lệ của một khai báo/trường trên cùng dòng: dấu chấm phẩy tuỳ chọn + chú thích dòng/khối,
# rồi hết dòng. Biểu thức còn tiếp tục ở dòng sau được kiểm riêng bằng `_expression_continues`.
_TRAILING = r"""[ \t]*(?:(?://[^\n]*)|(?:/\*[^\n]*?\*/[ \t]*;?))?[ \t]*$"""
_TOP_OBJECT_RE = re.compile(
    r"^[ \t]*(?:export\s+)?(?:declare\s+)?const\s+(?P<name>[A-Za-z_$][\w$]*)\s*(?::[^=;{}\n]{0,80})?=\s*\{(?P<body>[^{}]{0,2000})\}",
    re.M | re.S,
)
_ENUM_RE = re.compile(r"^[ \t]*(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+(?P<name>[A-Za-z_$][\w$]*)\s*\{(?P<body>[^{}]{0,2000})\}", re.M | re.S)
# Trường chuỗi của lớp: `readonly model = 'cart'`, `model: string = 'cart'`, `this.model = 'cart'` trong constructor; và `static NAME = 'cart'`.
# F6: neo cuối dòng để `'cart' + x` / `'cart'.trim()` không bị nhận như một literal đơn.
_INSTANCE_MEMBER_RE = re.compile(
    rf"""^[ \t]*(?:(?:public|private|protected|readonly|override)\s+)*(?P<name>[A-Za-z_$][\w$]*)\s*(?::[^=;{{}}]{{0,80}})?=\s*{_STRING_LITERAL}\s*(?:as\s+const\s*)?;?{_TRAILING}""",
    re.M,
)
# F5: trường lớp trỏ tới hằng (`private readonly model = CART`) — giải bằng cùng cơ chế hằng của `super(...)`.
_INSTANCE_MEMBER_REF_RE = re.compile(
    r"""^[ \t]*(?:(?:public|private|protected|readonly|override)\s+)*(?P<name>[A-Za-z_$][\w$]*)\s*(?::[^=;{}]{0,80})?=\s*"""
    rf"""(?P<ref>[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*;?{_TRAILING}""",
    re.M,
)
_THIS_LITERAL_RE = re.compile(
    r"""\bthis\s*\.\s*(?P<name>[A-Za-z_$][\w$]*)\s*=\s*(?P<q>['"])(?P<val>[A-Za-z_]\w*)(?P=q)\s*"""
    r"""(?:as\s+const\s*)?(?=[;,)\]}]|\s*(?://|/\*|$))""",
    re.M,
)
_THIS_REF_RE = re.compile(
    r"""\bthis\s*\.\s*(?P<name>[A-Za-z_$][\w$]*)\s*=\s*(?P<ref>[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)"""
    r"""\s*(?=[;,)\]}]|\s*(?://|/\*|$))""",
    re.M,
)
_STATIC_MEMBER_RE = re.compile(
    rf"""\bstatic\s+(?:readonly\s+)?(?P<name>[A-Za-z_$][\w$]*)\s*(?::[^=;{{}}]{{0,80}})?=\s*{_STRING_LITERAL}\s*(?:as\s+const\s*)?;?{_TRAILING}""",
    re.M,
)
# Toán tử mở đầu dòng tiếp theo cho thấy biểu thức literal/trường còn kéo dài sang dòng sau.
_CONTINUATION_LINE_RE = re.compile(r"(?:[.+\-*/%?:]|&&|\|\||\?\?|\[|\()")
_TRIVIA = re.compile(r"\s+|//[^\n]*|/\*.*?\*/", re.S)
_THIS_ACCESS_RE = re.compile(r"\bthis\s*\.\s*(?P<acc>[A-Za-z_$][\w$]*)\s*\.\s*(?P<op>[A-Za-z_][\w$]*)\s*\(")
_THIS_TAIL_RE = re.compile(r"\bthis\s*\.\s*(?P<acc>[A-Za-z_$][\w$]*)\s*$")
# Thành viên do chính lớp khai báo (tham số có từ khoá phạm vi, hoặc gán `this.x = ...`): `this.client` khi đó là của lớp, không phải delegate.
_OWN_MEMBER_RE = re.compile(r"\b(?:private|protected|public|readonly)\s+(?:readonly\s+)?(?P<name>[A-Za-z_$][\w$]*)\s*[?:=;,)]")
_OWN_ASSIGN_RE = re.compile(r"\bthis\s*\.\s*(?P<name>[A-Za-z_$][\w$]*)\s*=(?!=)")

_Emit = Callable[[str, str, str, int, Confidence, float], None]


@dataclass(frozen=True)
class _ClassFacts:
    """Dữ kiện của một lớp TS/JS, thu trong lúc quét tệp rồi giải quyết sau khi đã thấy mọi lớp nền."""

    name: str
    base: str | None
    models: tuple[str, ...]  # model viết thẳng: tham số kiểu của lớp nền và/hoặc đối số thứ hai của `super(...)`
    refs: tuple[str, ...]  # đối số thứ hai của `super(...)` là một tên/biểu thức (tra thành chuỗi ở bước liên kết)
    file: str
    getters: dict[str, str | None]  # delegate của lớp (getter hoặc thuộc tính gán) -> trường chỉ mục `[this.<trường>]` (None: tham số)
    fields: dict[str, str]  # trường chuỗi của lớp (`readonly model = 'cart'`)
    field_refs: dict[str, str]  # trường trỏ tới hằng (`private readonly model = CART`) — F5
    statics: dict[str, str]  # `<Lớp>.<TÊN>` -> chuỗi, cho `static readonly MODEL = 'cart'`
    own_members: frozenset[str]
    calls: tuple[tuple[str, str, int], ...]  # (accessor, subtype, dòng) của `this.<accessor>.<thao tác>(`


def _angle_group(text: str, pos: int) -> tuple[int, int] | None:
    """Nhóm `<...>` (lồng được) bắt đầu ở `pos` sau khoảng trắng: trả (chỉ số `<`, chỉ số ngay sau `>`), hoặc None."""
    i, n = pos, len(text)
    while i < n and text[i].isspace():
        i += 1
    if i >= n or text[i] != "<":
        return None
    start, depth = i, 0
    limit = min(n, start + _MAX_HEADER_ANGLE_CHARS)
    while i < limit:
        ch = text[i]
        if ch == "<":
            depth += 1
        elif ch == ">" and text[i - 1] != "=":  # bỏ qua `=>` của kiểu hàm
            depth -= 1
            if depth == 0:
                return start, i + 1
        elif ch in "{;":  # tiêu đề lớp không chứa khối hay lệnh: coi như không phân tích được
            return None
        i += 1
    return None


def _class_span(class_spans: Sequence[_CodeSymbolSpan], name: str, header_line: int) -> _CodeSymbolSpan | None:
    best: _CodeSymbolSpan | None = None
    for sp in class_spans:
        if sp.label != name or sp.line_start is None or sp.line_end is None:
            continue
        if sp.line_start <= header_line <= sp.line_end and (best is None or sp.line_start > (best.line_start or 0)):
            best = sp
    return best


#: Giá trị đánh dấu một tên/hằng xuất hiện với nhiều giá trị trong cùng tệp (F6: không đoán).
_AMBIGUOUS = "\x00ambiguous"


def _expression_continues(text: str, match: re.Match[str]) -> bool:
    """Sau chú thích vẫn có thể còn toán tử trên cùng dòng. Dấu ; kết thúc biểu thức."""
    if re.sub(r"//[^\n]*|/\*.*?\*/", "", match[0]).rstrip().endswith(";"):
        return False
    pos = match.end()
    while trivia := _TRIVIA.match(text, pos):
        pos = trivia.end()
    return bool(_CONTINUATION_LINE_RE.match(text, pos))


def _member_strings(text: str, rx: re.Pattern[str]) -> dict[str, str]:
    """`name` -> literal, hoặc `_AMBIGUOUS` khi cùng tên có hai giá trị khác nhau (F6)."""
    out: dict[str, str] = {}
    for m in rx.finditer(text):
        if _expression_continues(text, m):
            continue
        name, value = m.group("name"), m.group("val")
        if name in out and out[name] != value:
            out[name] = _AMBIGUOUS
        else:
            out[name] = value
    return out


def _put_entry(out: dict[str, str], key: str, value: str) -> None:
    if key in out and out[key] != value:
        out[key] = _AMBIGUOUS
    else:
        out[key] = value


def _literal_entries(body: str, separator: str) -> dict[str, str]:
    """Các mục `KEY <sep> 'literal'` trọn vẹn; mục có biểu thức (`'cart' + x`, `pick()`) bị bỏ (F6)."""
    out: dict[str, str] = {}
    for chunk in body.split(separator):
        m = re.fullmatch(
            r"\s*(?P<key>[A-Za-z_$][\w$]*)\s*[:=]\s*(?P<q>['\"])(?P<val>[A-Za-z_]\w*)(?P=q)\s*"
            r"(?:as\s+const\s*)?(?:\s*(?://[^\n]*|/\*[^\n]*?\*/))?\s*",
            chunk,
        )
        if m is not None:
            _put_entry(out, m.group("key"), m.group("val"))
        elif ":" in chunk or "=" in chunk:
            key = re.match(r"\s*(?P<key>[A-Za-z_$][\w$]*)", chunk)
            if key is not None:
                # Mục có mặt nhưng giá trị không xác định: giữ tên là mơ hồ, không lấy tiền tố literal.
                _put_entry(out, key.group("key"), _AMBIGUOUS)
    return out


def _member_refs(text: str, rx: re.Pattern[str]) -> dict[str, str]:
    """`name` -> biểu thức tham chiếu thuần (không gọi hàm); trùng tên khác giá trị -> `_AMBIGUOUS`."""
    out: dict[str, str] = {}
    for m in rx.finditer(text):
        if _expression_continues(text, m):
            continue
        name, ref = m.group("name"), re.sub(r"\s+", "", m.group("ref"))
        if name in out and out[name] != ref:
            out[name] = _AMBIGUOUS
        else:
            out[name] = ref
    return out


def _delegate_members(body: str) -> dict[str, str | None]:
    """Getter hoặc thuộc tính gán trong constructor trả về delegate bằng chỉ mục `[this.<trường>]` (hoặc `[<tham số>]` -> None)."""
    out: dict[str, str | None] = {}
    if "get " in body:
        for g in _DELEGATE_GETTER_RE.finditer(body):
            idx = _INDEXED_BY_THIS_RE.search(g.group("body"))
            if idx is not None:
                out[g.group("name")] = idx.group("field")
    if "[" in body:  # `this.client = this.prisma[this.model]` hoặc `this.client = prisma[model]`
        for g in _DELEGATE_ASSIGN_RE.finditer(body):
            idx_expr = re.sub(r"\s+", "", g.group("idx"))
            out.setdefault(g.group("name"), idx_expr[len("this.") :] if idx_expr.startswith("this.") else None)
    return out


@lru_cache(maxsize=2)
def _cached_ts_parser(*, tsx: bool):
    try:
        import tree_sitter_typescript
        from tree_sitter import Language, Parser
    except (ImportError, OSError):
        return None
    language = tree_sitter_typescript.language_tsx() if tsx else tree_sitter_typescript.language_typescript()
    return Parser(Language(language))


def _collect_string_constants(text: str, *, tsx: bool) -> dict[str, str]:
    """Hằng chuỗi cấp tệp: `NAME` -> chuỗi, và `OBJ.khoá` / `ENUM.thành_viên` -> chuỗi.

    F6: chỉ nhận giá trị literal trọn vẹn; tên trùng giá trị khác trong cùng tệp được đánh dấu
    `_AMBIGUOUS` để bước liên kết không chọn đại một giá trị.
    """
    parser = _cached_ts_parser(tsx=tsx)
    if parser is None:
        return {}  # Không đoán tên bảng khi hệ điều hành chặn thư viện native.

    # Mỗi declarator có initializer riêng, kể cả khi chứa dấu phẩy hoặc trải nhiều dòng.
    tree = parser.parse(text.encode("utf-8"))
    out: dict[str, str] = {}
    for statement in tree.root_node.named_children:
        if statement.type == "export_statement":
            statement = statement.child_by_field_name("declaration") or statement
        if statement.type not in ("lexical_declaration", "variable_declaration"):
            continue
        immutable = statement.children[0].type == "const"
        for decl in statement.named_children:
            name = decl.child_by_field_name("name")
            if name is None or name.type != "identifier":
                continue
            value = decl.child_by_field_name("value")
            literal = None
            if immutable and value is not None:
                literal = re.fullmatch(rf"{_STRING_LITERAL}(?:\s+as\s+const)?", value.text.decode())
            _put_entry(out, name.text.decode(), literal["val"] if literal else _AMBIGUOUS)
    for rx, sep in ((_TOP_OBJECT_RE, ","), (_ENUM_RE, ",")):
        for m in rx.finditer(text):
            if _expression_continues(text, m):
                continue
            out.setdefault(m["name"], _AMBIGUOUS)
            for key, value in _literal_entries(m.group("body"), sep).items():
                _put_entry(out, f"{m.group('name')}.{key}", value)
    return out


def _collect_class_facts(
    rel_path: str,
    text: str,
    lines: Sequence[str],
    spans: Sequence[_CodeSymbolSpan],
) -> list[_ClassFacts]:
    if "class" not in text:
        return []
    class_spans = [sp for sp in spans if sp.kind == NodeKind.CLASS]
    if not class_spans:
        return []
    out: list[_ClassFacts] = []
    for m in _CLASS_DECL_RE.finditer(text):
        name = m.group("name")
        header_line = text.count("\n", 0, m.start()) + 1
        span = _class_span(class_spans, name, header_line)
        if span is None or span.line_start is None or span.line_end is None:
            continue
        first, last = span.line_start, span.line_end
        pos = m.end()
        generics = _angle_group(text, pos)  # `class Base<K extends keyof X>` có `extends` của tham số kiểu, không phải lớp nền
        if generics is not None:
            pos = generics[1]
        base: str | None = None
        type_model: str | None = None
        ext = _EXTENDS_RE.match(text, pos)
        if ext is not None:
            base = re.sub(r"\s+", "", ext.group("base")).rsplit(".", 1)[-1]
            targs = _angle_group(text, ext.end())
            if targs is not None:
                lit = _TYPE_ARG_MODEL_RE.match(text[targs[0] + 1 : targs[1] - 1])
                type_model = lit.group("model") if lit is not None else None
        body = "\n".join(lines[first - 1 : last])
        getters = _delegate_members(body)
        models: list[str] = [type_model] if type_model else []
        refs: list[str] = []
        sup = _SUPER_ARG_RE.search(body) if base is not None else None
        if sup is not None:
            if sup.group("lit"):
                models.append(sup.group("lit"))
            else:
                refs.append(re.sub(r"\s+", "", sup.group("ref")))
        fields = {**_member_strings(body, _INSTANCE_MEMBER_RE), **_member_strings(body, _THIS_LITERAL_RE)}
        field_refs = {**_member_refs(body, _INSTANCE_MEMBER_REF_RE), **_member_refs(body, _THIS_REF_RE)}
        statics = {f"{name}.{k}": v for k, v in _member_strings(body, _STATIC_MEMBER_RE).items()}

        own: frozenset[str] = frozenset()
        calls: list[tuple[str, str, int]] = []
        # Chỉ quét các lời gọi khi lớp có nguồn cho model (khai báo, hằng hoặc trường chuỗi) và có nơi để lấy delegate
        # (lớp nền, hoặc chính lớp có getter delegate): phần lớn lớp không thoả nên không tốn thêm việc.
        if (base is not None or getters) and (models or refs or fields or field_refs):
            own = frozenset(g.group("name") for rx in (_OWN_MEMBER_RE, _OWN_ASSIGN_RE) for g in rx.finditer(body))
            for lineno in range(first, last + 1):
                line_text = lines[lineno - 1]
                stripped = line_text.strip()
                if not stripped or stripped.startswith(_COMMENT_PREFIXES) or len(line_text) > _MAX_SCAN_LINE_LEN:
                    continue
                for a in _THIS_ACCESS_RE.finditer(line_text):
                    subtype = _op_subtype(a.group("op"))
                    if subtype is not None:
                        calls.append((a.group("acc"), subtype, lineno))
                head = _HEAD_OP_RE.match(line_text)  # chuỗi gọi xuống dòng: `this.client` ở dòng trước, `.findMany(` ở dòng này
                if head is not None and lineno > first:
                    subtype = _op_subtype(head.group("op"))
                    tail = _THIS_TAIL_RE.search(lines[lineno - 2].rstrip()) if subtype else None
                    if subtype is not None and tail is not None:
                        calls.append((tail.group("acc"), subtype, lineno))
        # Mọi lớp đều được ghi lại (kể cả lớp trơn): để biết lớp nền có nằm trong dự án hay là thư viện bên ngoài.
        out.append(_ClassFacts(name, base, tuple(models), tuple(refs), rel_path, getters, fields, field_refs, statics, own, tuple(calls)))
    return out


def _inherited_delegate_getters(cf: _ClassFacts, by_name: dict[str, list[_ClassFacts]]) -> tuple[dict[str, str | None], bool]:
    """Delegate của chính lớp và của chuỗi lớp nền (lớp con thắng), và cờ "chuỗi kết thúc ở lớp nằm ngoài dự án"."""
    getters: dict[str, str | None] = dict(cf.getters)
    external_root = False
    if cf.base is None:
        return getters, external_root
    seen: set[str] = set()
    frontier = [cf.base]
    for _ in range(_MAX_BASE_CHAIN):
        nxt: list[str] = []
        for cls_name in frontier:
            if cls_name in seen:
                continue
            seen.add(cls_name)
            known = by_name.get(cls_name)
            if not known:
                external_root = True
                continue
            for parent in known:
                for acc, field in parent.getters.items():
                    getters.setdefault(acc, field)
                if parent.base:
                    nxt.append(parent.base)
        frontier = nxt
        if not frontier:
            break
    return getters, external_root


def _resolve_const_ref(
    ref: str, file: str, consts_by_file: dict[str, dict[str, str]], global_consts: dict[str, set[str]]
) -> str | None:
    """Giải một tham chiếu hằng: `Prisma.ModelName.X`, hằng cùng tệp, hoặc hằng duy nhất toàn dự án.

    F5: tên đã khai báo ở chính tệp này nhưng giá trị chưa xác định (ví dụ `const MODEL = getModel()`)
    được coi là đã che tên đó — không fallback sang hằng cùng tên ở tệp khác.
    """
    enum = _MODEL_NAME_ENUM_RE.match(ref)
    if enum is not None:
        return enum.group("model")
    per_file = consts_by_file.get(file, {})
    if ref in per_file:
        value: str | None = per_file[ref]
        return None if value == _AMBIGUOUS else value
    base = ref.split(".", 1)[0]
    if base in per_file or any(key.startswith(f"{base}.") for key in per_file):
        return None  # tên cục bộ đã khai báo nhưng không xác định/chưa có thành viên này
    values = global_consts.get(ref)  # hằng ở tệp khác: chỉ nhận khi toàn dự án chỉ có một giá trị cho tên đó
    value = next(iter(values)) if values is not None and len(values) == 1 else None
    return None if value == _AMBIGUOUS else value


def _resolve_field_model(
    cf: _ClassFacts, field: str, consts_by_file: dict[str, dict[str, str]], global_consts: dict[str, set[str]]
) -> str | None:
    """F5: model của trường lớp dùng getter nền, giải literal hoặc hằng tham chiếu (cùng quy tắc `super(...)`)."""
    literal = cf.fields.get(field)
    if literal is not None:
        return None if literal == _AMBIGUOUS else literal
    ref = cf.field_refs.get(field)
    if ref is None:
        return None
    return _resolve_const_ref(ref, cf.file, consts_by_file, global_consts)


def _resolve_declared_model(
    cf: _ClassFacts, consts_by_file: dict[str, dict[str, str]], global_consts: dict[str, set[str]]
) -> str | None:
    """Model mà lớp khai báo (tham số kiểu, `super(...)`); hai nơi khai báo hai model khác nhau thì không đoán."""
    found = set(cf.models)
    for ref in cf.refs:
        value = _resolve_const_ref(ref, cf.file, consts_by_file, global_consts)
        if value is not None:
            found.add(value)
    return next(iter(found)) if len(found) == 1 else None


def _link_shared_service_refs(
    classes: Sequence[_ClassFacts],
    index: _TableIndex,
    symbols_by_file: dict[str, list[_CodeSymbolSpan]],
    file_nodes: dict[str, str],
    consts_by_file: dict[str, dict[str, str]],
    emit: _Emit,
) -> None:
    by_name: dict[str, list[_ClassFacts]] = {}
    consts = {f: dict(c) for f, c in consts_by_file.items()}
    for cf in classes:
        by_name.setdefault(cf.name, []).append(cf)
        if cf.statics:
            consts.setdefault(cf.file, {}).update(cf.statics)
    global_consts: dict[str, set[str]] = {}
    for per_file in consts.values():
        for key, value in per_file.items():
            global_consts.setdefault(key, set()).add(value)
    for cf in classes:
        if not cf.calls:
            continue
        getters, external_root = _inherited_delegate_getters(cf, by_name)
        accessors: dict[str, str | None]
        if getters:
            accessors, score = getters, _SHARED_BASE_SCORE
        elif cf.base is not None and external_root:
            accessors, score = dict.fromkeys(_DEFAULT_DELEGATE_ACCESSORS), _SHARED_BASE_GUESS_SCORE
        else:
            continue  # không có getter delegate (lớp nền trong dự án không có, hoặc lớp không kế thừa): `this.client` là thứ khác
        declared = _resolve_declared_model(cf, consts, global_consts)
        file_spans = symbols_by_file.get(cf.file, ())
        for acc, subtype, lineno in cf.calls:
            if acc not in accessors or (acc in cf.own_members and acc not in cf.getters):
                continue
            field = accessors[acc]
            model = declared or (
                _resolve_field_model(cf, field, consts, global_consts)
                if field is not None and not (cf.models or cf.refs) else None
            )
            if model is None:
                continue
            refs, _ = _lookup_accessor(index, model, True)
            if not refs:
                continue  # model không ứng với bảng nào: không đoán
            enclosing = _enclosing_symbol(file_spans, lineno)
            src_id = enclosing.node_id if enclosing is not None else file_nodes.get(cf.file)
            if src_id is None:
                continue
            for ref in refs:
                emit(src_id, ref.tid, subtype, lineno, Confidence.INFERRED, score)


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
        classes: list[_ClassFacts] = []
        consts_by_file: dict[str, dict[str, str]] = {}
        for rel_path, fid in sorted(file_nodes.items()):
            if os.path.splitext(rel_path)[1].lower() in _CODE_EXTS:
                _scan_file_table_refs(
                    root, rel_path, fid, symbols_by_file.get(rel_path, ()), index, max_file_bytes, _emit, classes, consts_by_file
                )
        _link_shared_service_refs(classes, index, symbols_by_file, file_nodes, consts_by_file, _emit)

    inserted = store.insert_edges(edges_to_insert)
    return len(inserted)


# Phân loại thao tác ghi thành C/U/D (dùng cho ma trận CRUD). Engine chỉ lưu `writes_table`; chữ cái cụ thể được tính lúc
# truy vấn từ chính dòng bằng chứng, bằng đúng các bảng tên thao tác mà bộ quét ở trên dùng, nên hai nơi không lệch nhau.
_OP_LETTER: dict[str, str] = {
    **dict.fromkeys(
        (
            "create", "create!", "createinbatches", "createMany", "createManyAndReturn", "insert", "insertOrIgnore",
            "insert_all", "insert_all!", "insert_into", "insertOne", "insertMany", "save", "save!", "bulk_create", "firstOrCreate",
            "find_or_create_by", "find_or_create_by!",
        ),
        "C",
    ),
    **dict.fromkeys(
        (
            "update", "update!", "updates", "updateOrCreate", "updatecolumn", "updatecolumns", "update_all",
            "update_attribute", "update_attributes",
            "updateMany", "updateOne", "upsert", "upsert!", "increment", "decrement", "bulk_update", "restore",
        ),
        "U",
    ),
    **dict.fromkeys(
        (
            "delete", "delete_all", "deleteMany", "deleteOne", "remove", "destroy", "destroy!", "destroy_all",
            "forceDelete", "softDelete", "softRemove", "truncate",
        ),
        "D",
    ),
}
_METHOD_CALL_RE = re.compile(r"(?:\.|->|::)\s*(?P<op>[A-Za-z_][A-Za-z0-9_]*!?)\s*\(")
_RUBY_PARENLESS_WRITE_RE = re.compile(
    r"(?P<recv>(?:@)?[A-Za-z_]\w*)\s*\.\s*(?P<op>save!?|destroy!?|destroy_all|delete_all)(?=\s*(?:$|#|;|,|\)|\]|\}|if\b|unless\b))"
)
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
    Hàm này chỉ dùng cho một dòng độc lập; truy vấn theo bảng phải dùng `classify_write_ops_for_table`.
    """
    letters: set[str] = set()
    for m in _METHOD_CALL_RE.finditer(line_text):
        op = m.group("op")
        letter = _OP_LETTER.get(op) or _OP_LETTER.get(op.lower())
        if letter is not None:
            letters.add(letter)
    for m in _RUBY_PARENLESS_WRITE_RE.finditer(line_text):
        op = m.group("op")
        letter = _OP_LETTER.get(op) or _OP_LETTER.get(op.lower())
        if letter is not None:
            letters.add(letter)
    for m in _DOTNET_CALL_RE.finditer(line_text):
        letters.add(_DOTNET_LETTER[m.group("op")])
    for pattern in (_SQL_WRITE_RE, _SQL_UPDATE_RE):
        for m in pattern.finditer(line_text):
            letters.add(_sql_write_letter(m.group(0)))
    return tuple(c for c in "CUD" if c in letters)


# F4: cùng một dòng có thể ghi nhiều bảng (`cart.delete(); vendor.create()`); chữ cái phải theo đúng
# bảng của cạnh REFERENCES. Receiver generic (client/prisma/tx…) không nêu bảng nên tin theo cạnh.
_CALL_RECEIVER_RE = re.compile(
    r"(?P<recv>(?:this\s*\.\s*|\$this\s*->\s*|\$|@)?[A-Za-z_$][\w$]*(?:\s*(?:\.|->|::)\s*[A-Za-z_$][\w$]*)*)\s*(?:\.|->|::)\s*(?P<op>[A-Za-z_]\w*!?)\s*\("
)
_DOTNET_RECEIVER_RE = re.compile(
    r"(?:(?P<recv>[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\.\s*)?(?P<op>AddAsync|RemoveRange|Remove)\s*\("
)
_CHAINED_CALL_RE = re.compile(r"\)\s*(?:\.|->)\s*(?P<op>[A-Za-z_]\w*)\s*\(")
_GENERIC_RECEIVERS = frozenset({
    "this", "prisma", "prismaservice", "client", "delegate", "tx", "transaction", "db", "database",
    "repo", "repository", "model", "ctx", "context", "conn", "connection", "session", "knex",
    "sequelize", "manager", "datasource", "store", "em", "entitymanager",
    "modelcontext", "viewcontext", "managedobjectcontext", "moc",
})


def _identifier_key(name: str) -> str:
    """Chuẩn hoá tên bảng/receiver để so khớp: bỏ dấu, chữ thường và quy về số ít (orders → order)."""
    key = re.sub(r"[^a-z0-9]", "", name.lower())
    if key.endswith("ies") and len(key) > 3:
        return f"{key[:-3]}y"
    if key.endswith(("ches", "shes", "xes", "zes", "ses")) and len(key) > 3:
        return key[:-2]
    if key.endswith("s") and not key.endswith("ss") and len(key) > 4:
        return key[:-1]
    return key


def _receiver_keys(part: str) -> set[str]:
    """Khoá so khớp của một đoạn receiver, kể cả khi đeo hậu tố accessor (`orderRepository` → `order`)."""
    key = _identifier_key(part)
    keys = {key}
    for suffix in ("repository", "repo", "model", "service", "client", "dao"):
        if key.endswith(suffix) and len(key) > len(suffix):
            keys.add(_identifier_key(key[: -len(suffix)]))
    return keys


def _receiver_matches_table(receiver: str, table: str) -> bool:
    target = _identifier_key(table)
    return any(target in _receiver_keys(part) for part in re.split(r"\s*\.\s*", receiver) if part)


def _receiver_is_generic(receiver: str) -> bool:
    parts = [_identifier_key(part) for part in re.split(r"\s*\.\s*", receiver) if part]
    return not parts or all(part in _GENERIC_RECEIVERS for part in parts)


def _sql_table_matches(captured: str | None, table: str) -> bool:
    return captured is not None and _identifier_key(captured) == _identifier_key(table)


def _collect_receiver_write_ops(
    line_text: str, table: str
) -> tuple[set[str], set[str], bool]:
    explicit: set[str] = set()
    generic: set[str] = set()
    has_table_receiver = False

    def _note_recv(receiver: str | None, letter: str) -> None:
        nonlocal has_table_receiver
        if receiver is None or _receiver_is_generic(receiver):
            generic.add(letter)
            return
        has_table_receiver = True
        if _receiver_matches_table(receiver, table):
            explicit.add(letter)

    for m in _CALL_RECEIVER_RE.finditer(line_text):
        op = m.group("op")
        letter = _OP_LETTER.get(op) or _OP_LETTER.get(op.lower())
        if letter is None:
            continue
        receiver = m.group("recv")
        if receiver.strip().lower() == "diesel" and op in ("insert_into", "update", "delete"):
            continue
        _note_recv(receiver, letter)
    for m in _RUST_DIESEL_WRITE_RE.finditer(line_text):
        if "diesel" not in m.group(0) and "::table" not in m.group(2):
            continue
        op = m.group(1).lower()
        letter = "C" if op == "insert_into" else ("U" if op == "update" else "D")
        _note_recv(_diesel_target_table(m.group(2)), letter)
    for m in _DOTNET_RECEIVER_RE.finditer(line_text):
        _note_recv(m.group("recv"), _DOTNET_LETTER[m.group("op")])
    for m in _RUBY_PARENLESS_WRITE_RE.finditer(line_text):
        op = m.group("op")
        letter = _OP_LETTER.get(op) or _OP_LETTER.get(op.lower())
        if letter is not None:
            _note_recv(m.group("recv"), letter)
    return explicit, generic, has_table_receiver


def classify_write_ops_for_table(
    line_text: str, table: str, *, edge_score: float | None = None
) -> tuple[str, ...]:
    """F4: chữ cái `C/U/D` của riêng `table` trên dòng bằng chứng; rỗng để người gọi hiển thị `W`.

    Lời gọi có receiver nêu bảng khác (`vendor.create()` khi xét bảng Cart) bị loại. Lời gọi
    receiver generic (`this.client`, `tx`, `db`) không nêu bảng nên chỉ nhận khi dòng không có
    receiver bảng nào khác, hoặc cạnh đến từ delegate được giải (`edge_score` đúng mức delegate).
    Nhờ vậy `Promise.all([this.client.delete(), prisma.vendor.create()])` cho Cart=D, Vendor=C.
    SQL thô so đúng bảng trong câu lệnh; chuỗi gọi xuống dòng (`.updateMany(`) thuộc bảng của cạnh.
    """
    explicit, generic, has_table_receiver = _collect_receiver_write_ops(line_text, table)
    head = _HEAD_OP_RE.match(line_text)
    if head is not None:
        op = head.group("op")
        letter = _OP_LETTER.get(op) or _OP_LETTER.get(op.lower())
        if letter is not None:
            generic.add(letter)
    for cm in _CHAINED_CALL_RE.finditer(line_text):
        op = cm.group("op")
        letter = _OP_LETTER.get(op) or _OP_LETTER.get(op.lower())
        if letter is not None:
            generic.add(letter)
    letters = explicit
    if not has_table_receiver or edge_score == _SHARED_BASE_SCORE:
        letters.update(generic)
    for pattern in (_SQL_WRITE_RE, _SQL_UPDATE_RE):
        for m in pattern.finditer(line_text):
            if _sql_table_matches(m.group("tbl"), table):
                letters.add(_sql_write_letter(m.group(0)))
    return tuple(c for c in "CUD" if c in letters)
