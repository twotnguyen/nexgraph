"""Dịch vụ phân tích Database Schema: ERD graph, DB↔Code usage + cascade impact, và 6 luật chẩn đoán."""
from __future__ import annotations

import os
import re
from collections import deque
from collections.abc import Callable
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.db.fixes import missing_fk_index_fix, missing_primary_key_fix
from nexgraph_engine.analysis.db.normalization import normalization_hints
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text
from nexgraph_engine.indexing.db.revision import DB_ANALYZER_REVISION
from nexgraph_engine.storage.store.db_store import (
    DbEnumRecord,
    DbForeignKeyRecord,
    DbSchemaSnapshot,
    DbStore,
    DbTableRecord,
    column_contract_id,
    table_contract_id,
)
from nexgraph_engine.storage.store.graph_store import GraphStore

_SOURCE_ORDER = ("sql", "prisma", "orm", "sqlite", "postgres")
_SKIP_SCAN_DIRS = frozenset({
    ".git", ".nexgraph", "node_modules", "dist", "build", "__pycache__", ".venv", "venv", "vendor", "vendored",
    ".dart_tool", "tests", "__tests__", "test", "fixtures", "eval", "evals", "snapshots", "__snapshots__",
    "conformance", "target", "out", "coverage",
})
_MAX_CASCADE_DFS_STEPS = 4096
_MAX_CASCADE_DEPTH = 32
_ORM_SCAN_EXTS = frozenset({".ts", ".tsx", ".js", ".jsx", ".py", ".cs", ".dart"})
_ORM_HINT_RE = re.compile(
    r"@Entity\s*\(|@ViewEntity\s*\(|@Schema\s*\(|\b(?:pgTable|mysqlTable|sqliteTable)\s*\(|"
    r"\b__tablename__\b|\bmodels\.Model\b|\bextends\s+Table\b|\bDbSet<|\bCREATE\s+TABLE\b",
    re.IGNORECASE,
)
_EXPLICIT_SQL_DDL_RE = re.compile(
    r"\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(?:TABLE|VIEW)\b",
    re.IGNORECASE,
)
_EXPLICIT_PRISMA_MODEL_RE = re.compile(r"^\s*(?:model|view)\s+[A-Za-z_][A-Za-z0-9_]*\s*\{", re.MULTILINE)


class ProtectedTableError(PermissionError):
    """Bảng mục tiêu thuộc nguồn bị `SourcePolicy` chặn khi trả cho model."""


def _table_allowed(tbl: DbTableRecord, keep_file: Callable[[str], bool] | None) -> bool:
    if keep_file is None:
        return True
    return tbl.file is None or keep_file(tbl.file)


def _fk_allowed(
    fk: DbForeignKeyRecord,
    allowed_tables: set[str],
    keep_file: Callable[[str], bool] | None,
) -> bool:
    if fk.source_table not in allowed_tables or fk.target_table not in allowed_tables:
        return False
    return keep_file is None or fk.file is None or keep_file(fk.file)


def _filter_snapshot(
    snap: DbSchemaSnapshot,
    keep_file: Callable[[str], bool] | None,
) -> tuple[list[DbTableRecord], list[DbForeignKeyRecord]]:
    tables = [t for t in snap.tables if _table_allowed(t, keep_file)]
    allowed_names = {t.full_name for t in tables}
    fks = [fk for fk in snap.foreign_keys if _fk_allowed(fk, allowed_names, keep_file)]
    return tables, fks


def _descriptions_hidden(store: GraphStore, keep_file: Callable[[str], bool] | None) -> bool:
    """Mô tả cột/bảng và giá trị enum được gộp từ nhiều tệp (`///` của `.prisma` vào bảng đọc từ migration `.sql`), nên lọc
    theo tệp của bảng là chưa đủ: với mô hình AI, chỉ cần một tệp lược đồ bị chặn là ẩn toàn bộ mô tả."""
    if keep_file is None:
        return False
    rows = store.conn.execute(
        "SELECT duong_dan_tuong_doi FROM tep WHERE duong_dan_tuong_doi LIKE '%.prisma' OR duong_dan_tuong_doi LIKE '%.sql'"
    ).fetchall()
    return any(not keep_file(str(r[0])) for r in rows)


def _serialize_table(tbl: DbTableRecord, cascade_in_tables: set[str], *, hide_descriptions: bool = False) -> dict[str, Any]:
    return {
        "id": table_contract_id(tbl.full_name),
        "node_id": tbl.node_id,
        "schema": tbl.schema,
        "name": tbl.name,
        "full_name": tbl.full_name,
        "kind": tbl.kind,
        "source": tbl.source,
        "file": tbl.file,
        "line_start": tbl.line_start,
        "line_end": tbl.line_end,
        "description": None if hide_descriptions else tbl.description,
        "columns": [
            {
                "id": column_contract_id(tbl.full_name, c.name),
                "name": c.name,
                "data_type": c.data_type,
                "is_pk": c.is_pk,
                "is_fk": c.is_fk,
                "is_unique": c.is_unique,
                "is_nullable": c.is_nullable,
                "default_value": c.default_value,
                "default_origin": c.default_origin,
                "order": c.order,
                "description": None if hide_descriptions else c.description,
                "enum": c.enum_name,
            }
            for c in tbl.columns
        ],
        "indexes": [
            {"name": idx.name, "columns": list(idx.columns), "is_unique": idx.is_unique}
            for idx in tbl.indexes
        ],
        "has_cascade_in": tbl.full_name in cascade_in_tables,
    }


def _enum_allowed(enum: DbEnumRecord, keep_file: Callable[[str], bool] | None) -> bool:
    return keep_file is None or enum.file is None or keep_file(enum.file)


def _serialize_enum(enum: DbEnumRecord) -> dict[str, Any]:
    return {
        "id": f"enum:{enum.full_name}",
        "schema": enum.schema,
        "name": enum.name,
        "values": list(enum.values),
        "file": enum.file,
        "line": enum.line,
    }


# E9: cột cho thấy ứng dụng xoá mềm (đặt cờ/thời điểm thay vì DELETE), nên ON DELETE chỉ áp dụng khi xoá thật.
_SOFT_DELETE_COLUMNS = frozenset({
    "deletedat", "deleted_at", "isdeleted", "is_deleted", "deleted", "deletedon", "deleted_on", "archivedat", "archived_at",
})


def soft_delete_columns(tbl: DbTableRecord) -> list[str]:
    return [c.name for c in tbl.columns if c.name.lower() in _SOFT_DELETE_COLUMNS]


def _serialize_relation(fk: DbForeignKeyRecord, seen_ids: dict[str, int]) -> dict[str, Any]:
    base_id = f"fk:{fk.source_table}.{fk.source_column}->{fk.target_table}.{fk.target_column}"
    count = seen_ids.get(base_id, 0)
    seen_ids[base_id] = count + 1
    rel_id = base_id if count == 0 else f"{base_id}#{count + 1}"
    return {
        "id": rel_id,
        "source_table_id": table_contract_id(fk.source_table),
        "source_column_id": column_contract_id(fk.source_table, fk.source_column),
        "source_column_name": fk.source_column,
        "target_table_id": table_contract_id(fk.target_table),
        "target_column_id": column_contract_id(fk.target_table, fk.target_column),
        "target_column_name": fk.target_column,
        "constraint_name": fk.constraint_name,
        "on_delete": fk.on_delete,
        "on_update": fk.on_update,
        "file": fk.file,
        "line": fk.line,
    }


def _schema_file_has_explicit_ddl(root_path: Path, rel: str, ext: str) -> bool:
    try:
        _, text = read_contained_text(root_path, rel, max_bytes=65_536)
    except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
        return False
    if ext == ".prisma":
        return bool(_EXPLICIT_PRISMA_MODEL_RE.search(text))
    return bool(_EXPLICIT_SQL_DDL_RE.search(text))


def _has_unindexed_db_sources(
    store: GraphStore,
    root: Path,
    *,
    keep_file: Callable[[str], bool] | None,
    current_revision_indexed: bool = False,
) -> bool:
    """Phát hiện dự án đã lập chỉ mục (VD bản v8 cũ) có tệp `.sql`/`.prisma`/ORM nhưng chưa trích `db_bang`."""
    root_path = Path(root)
    rows = store.conn.execute("SELECT duong_dan_tuong_doi, ngon_ngu FROM tep").fetchall()
    orm_candidates: list[str] = []
    for r in rows:
        rel, lang = str(r["duong_dan_tuong_doi"]), str(r["ngon_ngu"])
        if keep_file is not None and not keep_file(rel):
            continue
        ext = os.path.splitext(rel)[1].lower()
        if lang in ("sql", "prisma") or ext in (".sql", ".prisma"):
            if not current_revision_indexed or _schema_file_has_explicit_ddl(root_path, rel, ext or f".{lang}"):
                return True
        elif not current_revision_indexed and ext in _ORM_SCAN_EXTS:
            orm_candidates.append(rel)

    # Kiểm tra nhanh đĩa cho `.sql`/`.prisma` (kể cả trên dự án v8 cũ chưa phát hiện `.prisma`).
    if root_path.is_dir():
        scanned_dirs = 0
        stack: list[tuple[Path, str]] = [(root_path, "")]
        while stack and scanned_dirs < 400:
            cur_dir, rel_dir = stack.pop()
            scanned_dirs += 1
            try:
                entries = list(os.scandir(cur_dir))
            except OSError:
                continue
            for entry in entries:
                if entry.is_symlink():
                    continue
                rel = f"{rel_dir}/{entry.name}" if rel_dir else entry.name
                try:
                    is_dir = entry.is_dir(follow_symlinks=False)
                except OSError:
                    continue
                if is_dir:
                    if entry.name not in _SKIP_SCAN_DIRS and not entry.name.startswith("."):
                        stack.append((Path(entry.path), rel))
                else:
                    ext = os.path.splitext(entry.name)[1].lower()
                    if (
                        ext in (".sql", ".prisma")
                        and (keep_file is None or keep_file(rel))
                        and (not current_revision_indexed or _schema_file_has_explicit_ddl(root_path, rel, ext))
                    ):
                        return True

    if current_revision_indexed:
        return False

    # Kiểm tra nhanh dấu hiệu ORM trong tối đa 150 tệp mã nguồn.
    for rel in orm_candidates[:150]:
        try:
            _, text = read_contained_text(root_path, rel, max_bytes=65_536)
        except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
            continue
        if _ORM_HINT_RE.search(text):
            return True
    return False


def get_db_schema(
    store: GraphStore,
    root: Path,
    *,
    keep_file: Callable[[str], bool] | None = None,
) -> dict[str, Any]:
    """Trả hợp đồng `DbSchemaGraph` đã lọc sẵn theo `keep_file` (khi `for_model=True`)."""
    db_store = DbStore(store.conn)
    snap = db_store.load_snapshot()
    raw_count = len(snap.tables)
    tables, fks = _filter_snapshot(snap, keep_file)
    built = db_store.analyzer_revision()

    if tables:
        status = "ready"
    elif raw_count == 0 and _has_unindexed_db_sources(
        store,
        root,
        keep_file=keep_file,
        current_revision_indexed=(built is not None and built >= DB_ANALYZER_REVISION),
    ):
        status = "needs_reindex"
    else:
        status = "empty"

    cascade_in = {fk.source_table for fk in fks if fk.on_delete == "CASCADE"}
    seen_rel_ids: dict[str, int] = {}
    hide = _descriptions_hidden(store, keep_file)
    ser_tables = [_serialize_table(t, cascade_in, hide_descriptions=hide) for t in tables]
    ser_rels = [_serialize_relation(fk, seen_rel_ids) for fk in fks]

    schema_set = {t.schema for t in tables}
    schemas = (["public"] if "public" in schema_set else []) + sorted(s for s in schema_set if s != "public")
    sources = [s for s in _SOURCE_ORDER if any(t.source == s for t in tables)]

    return {
        "status": status,
        "schemas": schemas,
        "tables": ser_tables,
        "relations": ser_rels,
        "enums": [_serialize_enum(e) for e in snap.enums if _enum_allowed(e, keep_file)],
        # A1: chỉ mục dựng bằng bộ phân tích cũ (hoặc trước khi có phiên bản) thì giao diện mời lập chỉ mục lại.
        # Không có bảng nào và cũng chưa từng dựng thì không coi là cũ (dự án không có CSDL).
        "analyzer": {
            "built": built,
            "current": DB_ANALYZER_REVISION,
            "outdated": raw_count > 0 and (built is None or built < DB_ANALYZER_REVISION),
        },
        "stats": {
            "tables": sum(1 for t in tables if t.kind != "view"),
            "views": sum(1 for t in tables if t.kind == "view"),
            "columns": sum(len(t.columns) for t in tables),
            "foreign_keys": len(ser_rels),
            "cascade_edges": sum(1 for fk in fks if fk.on_delete == "CASCADE"),
            "sources_detected": sources,
        },
    }


def _simulate_delete_impact(
    root_full_name: str,
    fks: list[DbForeignKeyRecord],
) -> dict[str, list[dict[str, Any]]]:
    """Mô phỏng đệ quy ảnh hưởng khi xoá 1 bản ghi ở `root_full_name` (an toàn với chu trình FK).

    Mỗi mục có `parent_id` (bảng cha trực tiếp của khoá ngoại đó) và `on_delete` để góc nhìn "Xoá dây chuyền" dựng được
    *cây* từ ba danh sách phẳng; mỗi khoá ngoại chỉ có một bảng cha nên cây luôn xác định.
    """
    children_of: dict[str, list[DbForeignKeyRecord]] = {}
    for fk in fks:
        children_of.setdefault(fk.target_table, []).append(fk)

    cascades_to: list[dict[str, Any]] = []
    blocked_by: list[dict[str, Any]] = []
    nullifies: list[dict[str, Any]] = []

    seen_cascade_edges: set[tuple[str, str]] = set()
    seen_blocked: set[tuple[str, str]] = set()
    seen_nullified: set[tuple[str, str]] = set()
    visited_nodes: set[str] = {root_full_name}
    queue: deque[tuple[str, int]] = deque([(root_full_name, 0)])

    while queue:
        current, depth = queue.popleft()
        for fk in children_of.get(current, ()):
            child = fk.source_table
            action = fk.on_delete
            if action == "CASCADE":
                edge_k = (child, fk.source_column)
                if edge_k not in seen_cascade_edges and child != root_full_name:
                    seen_cascade_edges.add(edge_k)
                    cascades_to.append({
                        "table_id": table_contract_id(child),
                        "full_name": child,
                        "depth": depth + 1,
                        "via_column": fk.source_column,
                        "parent_id": table_contract_id(current),
                        "on_delete": action,
                    })
                if child not in visited_nodes:
                    visited_nodes.add(child)
                    queue.append((child, depth + 1))
            elif action in ("RESTRICT", "NO ACTION"):
                bk = (child, fk.source_column)
                if bk not in seen_blocked and child != root_full_name:
                    seen_blocked.add(bk)
                    blocked_by.append({
                        "table_id": table_contract_id(child),
                        "full_name": child,
                        "via_column": fk.source_column,
                        "parent_id": table_contract_id(current),
                        "on_delete": action,
                    })
            elif action in ("SET NULL", "SET DEFAULT"):
                nk = (child, fk.source_column)
                if nk not in seen_nullified and child != root_full_name:
                    seen_nullified.add(nk)
                    nullifies.append({
                        "table_id": table_contract_id(child),
                        "full_name": child,
                        "via_column": fk.source_column,
                        "parent_id": table_contract_id(current),
                        "on_delete": action,
                    })

    cascades_to.sort(key=lambda x: (x["depth"], x["full_name"], x["via_column"]))
    blocked_by.sort(key=lambda x: (x["full_name"], x["via_column"]))
    nullifies.sort(key=lambda x: (x["full_name"], x["via_column"]))
    return {"cascades_to": cascades_to, "blocked_by": blocked_by, "nullifies": nullifies}


def _collect_table_code_refs(
    store: GraphStore,
    table_node_id: str | None,
    *,
    keep_file: Callable[[str], bool] | None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    orm_models: list[dict[str, Any]] = []
    readers: list[dict[str, Any]] = []
    writers: list[dict[str, Any]] = []
    tests: list[dict[str, Any]] = []
    if not table_node_id:
        return orm_models, readers, writers, tests

    rows = store.conn.execute(
        "SELECT ns.ma_nut, ns.id_nut, ns.nhan, ns.la_kiem_thu, t.duong_dan_tuong_doi AS file,"
        "       c.loai_con, c.dong_bang_chung"
        " FROM canh c"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " LEFT JOIN tep t ON t.ma_tep = ns.ma_tep"
        " WHERE nd.id_nut = ? AND c.loai_canh = 'REFERENCES'"
        # Cùng tập loại cạnh với Ma trận CRUD và Luồng truy cập (do `indexing/db/code_links.py` tạo) để ba góc nhìn khớp nhau;
        # cạnh `orm.query_table` của bộ nối chéo tầng là gợi ý thô cho đồ thị, không phải bằng chứng đọc/ghi.
        " AND c.loai_con IN ('orm_model', 'reads_table', 'writes_table', 'migrates_table')"
        " ORDER BY t.duong_dan_tuong_doi, c.dong_bang_chung, ns.nhan",
        (table_node_id,),
    ).fetchall()

    seen_per_bucket: dict[str, set[tuple[str, int | None]]] = {
        "orm": set(), "read": set(), "write": set(), "test": set(),
    }
    referenced_node_pks: list[int] = []

    for r in rows:
        rel_file = r["file"]
        if keep_file is not None and rel_file is not None and not keep_file(rel_file):
            continue
        item = {
            "node_id": r["id_nut"],
            "label": r["nhan"],
            "file": rel_file,
            "line": r["dong_bang_chung"],
        }
        key = (item["node_id"], item["line"])
        referenced_node_pks.append(int(r["ma_nut"]))
        if bool(r["la_kiem_thu"]):
            if key not in seen_per_bucket["test"]:
                seen_per_bucket["test"].add(key)
                tests.append(item)
            continue
        subtype = r["loai_con"] or ""
        if subtype == "orm_model":
            if key not in seen_per_bucket["orm"]:
                seen_per_bucket["orm"].add(key)
                orm_models.append(item)
        elif subtype in ("writes_table", "migrates_table"):
            if key not in seen_per_bucket["write"]:
                seen_per_bucket["write"].add(key)
                writers.append(item)
        else:
            if key not in seen_per_bucket["read"]:
                seen_per_bucket["read"].add(key)
                readers.append(item)

    # Tìm thêm các nút test nối qua `TESTED_BY` từ ORM model / reader / writer của bảng.
    if referenced_node_pks:
        unique_pks = sorted(set(referenced_node_pks))
        marks = ",".join("?" for _ in unique_pks)
        test_rows = store.conn.execute(
            f"SELECT nt.id_nut, nt.nhan, t.duong_dan_tuong_doi AS file, nt.dong_bat_dau"
            f" FROM canh c"
            f" JOIN nut nt ON nt.ma_nut = c.ma_nut_dich"
            f" LEFT JOIN tep t ON t.ma_tep = nt.ma_tep"
            f" WHERE c.loai_canh = 'TESTED_BY' AND c.ma_nut_nguon IN ({marks})"
            f" ORDER BY t.duong_dan_tuong_doi, nt.dong_bat_dau, nt.nhan",
            unique_pks,
        ).fetchall()
        for tr in test_rows:
            rel_file = tr["file"]
            if keep_file is not None and rel_file is not None and not keep_file(rel_file):
                continue
            item = {"node_id": tr["id_nut"], "label": tr["nhan"], "file": rel_file, "line": tr["dong_bat_dau"]}
            key = (item["node_id"], item["line"])
            if key not in seen_per_bucket["test"]:
                seen_per_bucket["test"].add(key)
                tests.append(item)

    return orm_models, readers, writers, tests


def get_table_usage(
    store: GraphStore,
    root: Path,
    table_id: str,
    *,
    keep_file: Callable[[str], bool] | None = None,
) -> dict[str, Any] | None:
    """Trả `DbTableUsage` cho 1 bảng (hoặc None nếu không tồn tại; ném `ProtectedTableError` nếu bị SourcePolicy chặn)."""
    _ = root
    target_full = table_id.removeprefix("db:")
    snap = DbStore(store.conn).load_snapshot()
    raw_match = next(
        (t for t in snap.tables if t.full_name == target_full or t.full_name.lower() == target_full.lower()),
        None,
    )
    if raw_match is None:
        return None
    if not _table_allowed(raw_match, keep_file):
        raise ProtectedTableError(f"Bảng {raw_match.full_name} thuộc nguồn được bảo vệ")

    _, fks = _filter_snapshot(snap, keep_file)
    cascade_in = {fk.source_table for fk in fks if fk.on_delete == "CASCADE"}
    orm_models, readers, writers, tests = _collect_table_code_refs(store, raw_match.node_id, keep_file=keep_file)
    return {
        "table": _serialize_table(raw_match, cascade_in, hide_descriptions=_descriptions_hidden(store, keep_file)),
        "orm_models": orm_models,
        "readers": readers,
        "writers": writers,
        "tests": tests,
        "delete_impact": _simulate_delete_impact(raw_match.full_name, fks),
        "soft_delete_columns": soft_delete_columns(raw_match),
    }


def _find_fk_cycles(tables: list[DbTableRecord], fks: list[DbForeignKeyRecord]) -> list[list[str]]:
    """Tìm các chu trình FK có ≥ 2 bảng bằng thuật toán Tarjan SCC."""
    adj: dict[str, set[str]] = {t.full_name: set() for t in tables}
    for fk in fks:
        if fk.source_table != fk.target_table and fk.source_table in adj and fk.target_table in adj:
            adj[fk.source_table].add(fk.target_table)

    index: dict[str, int] = {}
    low: dict[str, int] = {}
    stack: list[str] = []
    on_stack: set[str] = set()
    cycles: list[list[str]] = []

    def visit(v: str) -> None:
        index[v] = low[v] = len(index)
        stack.append(v)
        on_stack.add(v)
        for w in sorted(adj.get(v, ())):
            if w not in index:
                visit(w)
                low[v] = min(low[v], low[w])
            elif w in on_stack:
                low[v] = min(low[v], index[w])
        if low[v] == index[v]:
            comp: list[str] = []
            while True:
                w = stack.pop()
                on_stack.discard(w)
                comp.append(w)
                if w == v:
                    break
            if len(comp) >= 2:
                cycles.append(sorted(comp))

    for v in sorted(adj):
        if v not in index:
            visit(v)
    return cycles


def _fk_column_indexed(table: DbTableRecord, col_name: str) -> bool:
    low = col_name.lower()
    pk_cols = [c for c in table.columns if c.is_pk]
    if pk_cols and pk_cols[0].name.lower() == low:
        return True
    col = next((c for c in table.columns if c.name.lower() == low), None)
    if col is not None and col.is_unique:
        return True
    return any(idx.columns and idx.columns[0].lower() == low for idx in table.indexes)


def _deepest_cascade_path(root: str, cascade_children: dict[str, list[str]]) -> list[str]:
    """Đường `ON DELETE CASCADE` dài nhất xuất phát từ `root` (không lặp đỉnh, giới hạn chống O(n!))."""
    best: list[str] = [root]
    steps = 0

    def dfs(node: str, path: list[str], seen: set[str]) -> None:
        nonlocal best, steps
        if len(path) > len(best):
            best = list(path)
        if len(path) >= _MAX_CASCADE_DEPTH or steps >= _MAX_CASCADE_DFS_STEPS:
            return
        for nxt in sorted(cascade_children.get(node, ())):
            if steps >= _MAX_CASCADE_DFS_STEPS:
                return
            if nxt in seen:
                continue
            steps += 1
            seen.add(nxt)
            path.append(nxt)
            dfs(nxt, path, seen)
            path.pop()
            seen.remove(nxt)

    dfs(root, [root], {root})
    return best


def _referenced_table_node_ids(
    store: GraphStore,
    keep_file: Callable[[str], bool] | None,
) -> set[str]:
    rows = store.conn.execute(
        "SELECT nd.id_nut AS tbl_node_id, ts.duong_dan_tuong_doi AS src_file"
        " FROM canh c"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " WHERE nd.loai_nut = 'table' AND c.loai_canh = 'REFERENCES'"
    ).fetchall()
    used: set[str] = set()
    for r in rows:
        src_file = r["src_file"]
        if keep_file is not None and src_file is not None and not keep_file(src_file):
            continue
        used.add(str(r["tbl_node_id"]))
    return used


def get_db_diagnostics(
    store: GraphStore,
    root: Path,
    *,
    keep_file: Callable[[str], bool] | None = None,
) -> list[dict[str, Any]]:
    """Chạy 6 luật chẩn đoán Schema (missing_fk_index, deep_cascade_chain, missing_primary_key, unused_table, fk_cycle, schema_conflict)
    và 4 gợi ý chuẩn hoá mức `info` (repeating_columns, non_atomic_column, partial_dependency, transitive_dependency; xem `normalization.py`)."""
    _ = root
    snap = DbStore(store.conn).load_snapshot()
    tables, fks = _filter_snapshot(snap, keep_file)
    if not tables:
        return []

    by_full = {t.full_name: t for t in tables}
    diagnostics: list[dict[str, Any]] = []

    # 1. missing_fk_index
    seen_fk_idx: set[tuple[str, str]] = set()
    for fk in fks:
        tbl = by_full.get(fk.source_table)
        if tbl is None:
            continue
        pair = (tbl.full_name, fk.source_column.lower())
        if pair in seen_fk_idx:
            continue
        seen_fk_idx.add(pair)
        if not _fk_column_indexed(tbl, fk.source_column):
            fix = missing_fk_index_fix(tbl, fk.source_column)
            diagnostics.append({
                **({"fix": fix} if fix else {}),
                "id": f"diag:missing_fk_index:{tbl.full_name}.{fk.source_column}",
                "severity": "warning",
                "rule": "missing_fk_index",
                "title": f"Khóa ngoại {tbl.full_name}.{fk.source_column} chưa có chỉ mục",
                "detail": (
                    f"Cột khóa ngoại `{fk.source_column}` trỏ tới `{fk.target_table}.{fk.target_column}` "
                    f"nhưng bảng `{tbl.full_name}` chưa có chỉ mục bắt đầu bằng cột này, dễ gây quét toàn bảng khi JOIN hoặc DELETE."
                ),
                "table_id": table_contract_id(tbl.full_name),
                "column_name": fk.source_column,
                "file": fk.file or tbl.file,
                "line": fk.line or tbl.line_start,
            })

    # 2. deep_cascade_chain (độ sâu >= 2)
    cascade_children: dict[str, list[str]] = {}
    for fk in fks:
        if fk.on_delete == "CASCADE" and fk.source_table != fk.target_table:
            cascade_children.setdefault(fk.target_table, []).append(fk.source_table)
    for tbl in tables:
        if tbl.full_name not in cascade_children:
            continue
        path = _deepest_cascade_path(tbl.full_name, cascade_children)
        depth = len(path) - 1
        if depth >= 2:
            diagnostics.append({
                "id": f"diag:deep_cascade_chain:{tbl.full_name}",
                "severity": "error" if depth >= 3 else "warning",
                "rule": "deep_cascade_chain",
                "title": f"Chuỗi ON DELETE CASCADE sâu {depth} bậc từ {tbl.full_name}",
                "detail": (
                    f"Xóa một bản ghi ở `{tbl.full_name}` sẽ xóa dây chuyền qua {depth} bậc: "
                    + " → ".join(path)
                    + "."
                ),
                "table_id": table_contract_id(tbl.full_name),
                "file": tbl.file,
                "line": tbl.line_start,
            })

    # 3. missing_primary_key (chỉ kiểm bảng/collection, bỏ view)
    for tbl in tables:
        if tbl.kind == "view":
            continue
        if not any(c.is_pk for c in tbl.columns):
            fix = missing_primary_key_fix(tbl)
            diagnostics.append({
                **({"fix": fix} if fix else {}),
                "id": f"diag:missing_primary_key:{tbl.full_name}",
                "severity": "warning",
                "rule": "missing_primary_key",
                "title": f"Bảng {tbl.full_name} chưa có khóa chính (PRIMARY KEY)",
                "detail": (
                    f"Bảng `{tbl.full_name}` không có cột khóa chính rõ ràng, gây khó cho đồng bộ ORM, nhân bản dữ liệu và tham chiếu khóa ngoại."
                ),
                "table_id": table_contract_id(tbl.full_name),
                "file": tbl.file,
                "line": tbl.line_start,
            })

    # 4. unused_table
    used_node_ids = _referenced_table_node_ids(store, keep_file)
    for tbl in tables:
        if not tbl.node_id or tbl.node_id not in used_node_ids:
            diagnostics.append({
                "id": f"diag:unused_table:{tbl.full_name}",
                "severity": "info",
                "rule": "unused_table",
                "title": f"Bảng {tbl.full_name} chưa được mã nguồn tham chiếu",
                "detail": (
                    f"Chưa phát hiện model ORM, truy vấn đọc/ghi hoặc test nào tham chiếu trực tiếp tới `{tbl.full_name}`."
                ),
                "table_id": table_contract_id(tbl.full_name),
                "file": tbl.file,
                "line": tbl.line_start,
            })

    # 5. fk_cycle
    for cycle in _find_fk_cycles(tables, fks):
        head = by_full[cycle[0]]
        cycle_label = " → ".join([*cycle, cycle[0]])
        diagnostics.append({
            "id": f"diag:fk_cycle:{','.join(cycle)}",
            "severity": "error",
            "rule": "fk_cycle",
            "title": f"Phát hiện chu trình khóa ngoại gồm {len(cycle)} bảng",
            "detail": (
                f"Chu trình phụ thuộc khóa ngoại ({cycle_label}) gây khó khi chèn/xóa dữ liệu theo thứ tự hoặc chạy migration."
            ),
            "table_id": table_contract_id(head.full_name),
            "file": head.file,
            "line": head.line_start,
        })

    # 6. schema_conflict
    for tbl in tables:
        for idx, conflict in enumerate(tbl.conflicts, 1):
            if keep_file is not None and conflict.file is not None and not keep_file(conflict.file):
                continue
            diagnostics.append({
                "id": f"diag:schema_conflict:{tbl.full_name}#{idx}",
                "severity": "warning",
                "rule": "schema_conflict",
                "title": f"Xung đột định nghĩa lược đồ trên {tbl.full_name}",
                "detail": conflict.detail,
                "table_id": table_contract_id(tbl.full_name),
                "file": conflict.file or tbl.file,
                "line": conflict.line or tbl.line_start,
            })

    # 7. gợi ý chuẩn hoá 1NF/2NF/3NF (mức info)
    diagnostics.extend(normalization_hints(tables, fks))

    severity_rank = {"error": 0, "warning": 1, "info": 2}
    diagnostics.sort(key=lambda d: (severity_rank.get(d["severity"], 9), d["rule"], d["table_id"], d["id"]))
    return diagnostics
