"""Bộ tổng hợp lược đồ CSDL đa nguồn: quét đĩa, hợp nhất theo ưu tiên nguồn, phát hiện xung đột và ghi SQLite v9."""
from __future__ import annotations

import logging
import os
import threading
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

import pathspec

from nexgraph_engine.core.paths import is_reparse_or_symlink
from nexgraph_engine.indexing.db.code_links import ensure_table_nodes, link_tables_to_code
from nexgraph_engine.indexing.db.models import (
    SOURCE_PRECEDENCE,
    DbSchemaExtraction,
    ParsedColumn,
    ParsedConflict,
    ParsedEnum,
    ParsedForeignKey,
    ParsedTable,
    make_full_name,
    split_schema_table,
)
from nexgraph_engine.indexing.db.orm_extractors import extract_orm_files, extract_prisma_files
from nexgraph_engine.indexing.db.orm_swift import is_coredata_model_contents_path
from nexgraph_engine.indexing.db.postgres_schema import introspect_postgres_schema
from nexgraph_engine.indexing.db.sql_ddl import extract_sql_files
from nexgraph_engine.indexing.db.sqlite_introspect import extract_sqlite_files
from nexgraph_engine.indexing.index.discovery import (
    SQLITE_DB_EXTS,
    _any_pattern,
    _ignored,
    _inside_subdir,
    _load_ignore,
    _should_enter_dir,
    compile_include_spec,
    discover_sqlite_files,
    is_flutter_project,
    is_test_path,
    matches_include_spec,
)
from nexgraph_engine.storage.store.db_store import (
    DbColumnRecord,
    DbConflictRecord,
    DbEnumRecord,
    DbForeignKeyRecord,
    DbIndexRecord,
    DbStore,
    DbTableRecord,
)
from nexgraph_engine.indexing.db.revision import DB_ANALYZER_REVISION
from nexgraph_engine.storage.store.graph_store import GraphStore

logger = logging.getLogger(__name__)

_ORM_CODE_EXTS = frozenset({
    ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".cs", ".dart", ".java", ".kt", ".kts", ".go", ".php", ".rb", ".swift", ".rs", ".c",
})
_DB_RELEVANT_EXTS = _ORM_CODE_EXTS | frozenset({".sql", ".prisma"}) | SQLITE_DB_EXTS
_DB_EXCLUDED_SEGMENTS = frozenset({
    "__tests__", "__mocks__", "__snapshots__", "fixtures", "fixture", "snapshots",
    "eval", "evals", "conformance", "testdata", "test_data", "benchmarks", "bench",
})
_DOWN_SQL_SUFFIXES = (".down.sql", "/down.sql")


def _is_excluded_db_path(rel_path: str) -> bool:
    """Loại tệp kiểm thử, fixture, snapshot, eval và migration rollback khỏi lược đồ CSDL sản phẩm."""
    low = rel_path.replace("\\", "/").lower()
    if low.endswith(_DOWN_SQL_SUFFIXES) or low == "down.sql":
        return True
    parts = [p for p in low.split("/") if p]
    if any(p in _DB_EXCLUDED_SEGMENTS for p in parts[:-1]):
        return True
    base = parts[-1] if parts else low
    if base.startswith("rollback") and base.endswith(".sql"):
        return True
    return is_test_path(rel_path)


@dataclass(frozen=True)
class DbBuildSummary:
    tables: int = 0
    foreign_keys: int = 0
    code_links: int = 0
    conflicts: int = 0


def is_db_relevant_file(rel_path: str) -> bool:
    """True nếu tệp có thể chứa SQL DDL, Prisma, ORM model, SQLite hoặc tham chiếu DB↔Code."""
    return os.path.splitext(rel_path)[1].lower() in _DB_RELEVANT_EXTS or is_coredata_model_contents_path(rel_path)


def _classify_db_candidate_file(
    entry_name: str,
    rel: str,
    rules: list,
    sql_files: list[str],
    prisma_files: list[str],
    orm_files: list[str],
) -> None:
    ext = os.path.splitext(entry_name)[1].lower()
    if ext == ".sql":
        if not _ignored(rel, rules):
            sql_files.append(rel)
    elif ext == ".prisma":
        if not _ignored(rel, rules):
            prisma_files.append(rel)
    elif (ext in _ORM_CODE_EXTS or is_coredata_model_contents_path(rel)) and not _ignored(rel, rules):
        orm_files.append(rel)


def _scan_db_candidate_files(
    root: Path,
    *,
    subdir: str | None = None,
    exclude: list[str] | None = None,
    include_globs: list[str] | None = None,
    cancel: threading.Event | None = None,
) -> tuple[list[str], list[str], list[str]]:
    """Quét đĩa tôn trọng `.gitignore`, `exclude`, `subdir`, chặn symlink/junction; trả `(sql_files, prisma_files, orm_files)`."""
    root = Path(root)
    canonical_root = root.resolve()
    is_junction = getattr(os.path, "isjunction", None)
    flutter_root = is_flutter_project(root)
    include_spec = compile_include_spec(include_globs)
    base_rules = []
    if exclude:
        spec = pathspec.PathSpec.from_lines("gitignore", exclude)
        base_rules = [("", spec, _any_pattern(spec))]

    sql_files: list[str] = []
    prisma_files: list[str] = []
    orm_files: list[str] = []

    def walk(directory: Path, rel_dir: str, rules) -> None:
        if cancel is not None and cancel.is_set():
            return
        gi = _load_ignore(directory)
        if gi is not None:
            rules = [*rules, (rel_dir, gi, _any_pattern(gi))]
        try:
            entries = sorted(os.scandir(directory), key=lambda e: e.name)
        except OSError:
            return
        for entry in entries:
            if cancel is not None and cancel.is_set():
                return
            if entry.is_symlink() or (is_junction is not None and is_junction(entry.path)) or "\\" in entry.name:
                continue
            rel = f"{rel_dir}/{entry.name}" if rel_dir else entry.name
            try:
                is_dir = entry.is_dir(follow_symlinks=False)
                is_file = not is_dir and entry.is_file(follow_symlinks=False)
            except OSError:
                continue
            if is_dir:
                entry_path = Path(entry.path)
                if is_reparse_or_symlink(entry_path):
                    continue
                if entry.name.lower() not in _DB_EXCLUDED_SEGMENTS and _should_enter_dir(
                    entry.name, rel, rel_dir, subdir=subdir, flutter_root=flutter_root, rules=rules
                ):
                    walk(entry_path, rel, rules)
            elif is_file and _inside_subdir(rel_dir, subdir) and matches_include_spec(include_spec, rel) and not _is_excluded_db_path(rel):
                _classify_db_candidate_file(entry.name, rel, rules, sql_files, prisma_files, orm_files)

    if is_reparse_or_symlink(root):
        return [], [], []
    try:
        if not root.resolve(strict=True).is_relative_to(canonical_root):
            return [], [], []
    except OSError:
        return [], [], []
    walk(root, "", base_rules)
    return sorted(sql_files), sorted(prisma_files), sorted(orm_files)


def _type_family(raw_type: str) -> str:
    t = raw_type.lower().split("(")[0].strip()
    if any(k in t for k in ("int", "serial", "long", "short")):
        return "int"
    if any(k in t for k in ("num", "dec", "float", "double", "real", "money")):
        return "float"
    if any(k in t for k in ("char", "text", "str", "citext", "clob")):
        return "text"
    if "bool" in t:
        return "bool"
    if "uuid" in t or "guid" in t:
        return "uuid"
    if any(k in t for k in ("time", "date")):
        return "datetime"
    if "json" in t:
        return "json"
    if "byte" in t or "blob" in t:
        return "binary"
    return t or "unknown"


def _diff_tables(winner: ParsedTable, loser: ParsedTable) -> str | None:
    """So sánh cấu trúc cột giữa hai nguồn định nghĩa cùng bảng; trả mô tả xung đột hoặc None."""
    w_cols = {c.name.lower(): c for c in winner.columns}
    l_cols = {c.name.lower(): c for c in loser.columns}
    diffs: list[str] = []
    only_w = sorted(set(w_cols) - set(l_cols))
    only_l = sorted(set(l_cols) - set(w_cols))
    if only_w:
        diffs.append(f"thiếu cột {', '.join(only_w[:4])} ở nguồn {loser.source}")
    if only_l:
        diffs.append(f"cột thừa {', '.join(only_l[:4])} ở nguồn {loser.source}")
    for cname in sorted(set(w_cols) & set(l_cols)):
        wf = _type_family(w_cols[cname].data_type)
        lf = _type_family(l_cols[cname].data_type)
        if wf != "unknown" and lf != "unknown" and wf != lf:
            diffs.append(f"cột {cname} khác kiểu ({w_cols[cname].data_type} vs {l_cols[cname].data_type})")
    if not diffs:
        return None
    return f"Xung đột {winner.source} vs {loser.source}: " + "; ".join(diffs[:3])


def _merge_table_into_existing(existing: ParsedTable, tbl: ParsedTable) -> None:
    if existing.source != tbl.source:
        diff_msg = _diff_tables(existing, tbl)
        if diff_msg:
            existing.conflicts.append(
                ParsedConflict(source=tbl.source, file=tbl.file, line=tbl.line_start, detail=diff_msg)
            )
        if not existing.model_name and tbl.model_name:
            existing.model_name = tbl.model_name
        if not existing.description and tbl.description:
            existing.description = tbl.description
        for col in tbl.columns:
            _supplement_column(existing.get_column(col.name), col)
    else:
        for col in tbl.columns:
            existing.upsert_column(col)
    known_idx = {i.name.lower() for i in existing.indexes}
    for idx in tbl.indexes:
        if idx.name.lower() not in known_idx:
            existing.indexes.append(idx)
            known_idx.add(idx.name.lower())


def merge_extractions(extractions: Sequence[DbSchemaExtraction]) -> DbSchemaExtraction:
    """Hợp nhất đa nguồn theo độ ưu tiên tất định (`sql > prisma > orm > sqlite > postgres`) và ghi nhận `schema_conflict`."""
    merged = DbSchemaExtraction()
    all_tables: list[ParsedTable] = []
    all_fks: list[ParsedForeignKey] = []
    for ext in extractions:
        all_tables.extend(ext.tables.values())
        all_fks.extend(ext.foreign_keys)

    # Sắp xếp theo độ ưu tiên nguồn rồi tên bảng để bản thắng luôn tất định.
    all_tables.sort(key=lambda t: (SOURCE_PRECEDENCE.get(t.source, 99), t.full_name.lower(), t.file or ""))

    for tbl in all_tables:
        key = tbl.full_name.lower()
        existing = merged.tables.get(key)
        # SQLite mặc định dùng schema `main`; nếu bảng trùng tên đã tồn tại ở `public` từ nguồn DDL/ORM ưu tiên cao hơn thì gộp chung để tránh nhân đôi.
        if existing is None and tbl.source == "sqlite" and tbl.schema == "main":
            existing = merged.tables.get(make_full_name("public", tbl.name).lower())
        if existing is None:
            merged.tables[key] = tbl
            continue
        _merge_table_into_existing(existing, tbl)

    # Chuẩn hoá FK theo độ ưu tiên nguồn và kiểm tra xung đột `on_delete` giữa các nguồn.
    all_fks.sort(key=lambda f: (SOURCE_PRECEDENCE.get(f.source, 99), f.source_table.lower(), f.source_column.lower()))
    fk_winner_by_pair: dict[tuple[str, str, str], ParsedForeignKey] = {}
    for fk in all_fks:
        src_tbl = merged.find_table(fk.source_table)
        dst_tbl = merged.find_table(fk.target_table)
        if src_tbl is None or dst_tbl is None:
            continue
        dst_col = fk.target_column or dst_tbl.primary_key_column()
        if not dst_col or dst_tbl.get_column(dst_col) is None or src_tbl.get_column(fk.source_column) is None:
            continue
        norm_fk = ParsedForeignKey(
            source_table=src_tbl.full_name,
            source_column=src_tbl.get_column(fk.source_column).name,  # type: ignore[union-attr]
            target_table=dst_tbl.full_name,
            target_column=dst_tbl.get_column(dst_col).name,  # type: ignore[union-attr]
            constraint_name=fk.constraint_name,
            on_delete=fk.on_delete,
            on_update=fk.on_update,
            file=fk.file,
            line=fk.line,
            source=fk.source,
        )
        pair_key = (norm_fk.source_table.lower(), norm_fk.source_column.lower(), norm_fk.target_table.lower())
        prior = fk_winner_by_pair.get(pair_key)
        if prior is None:
            fk_winner_by_pair[pair_key] = norm_fk
            merged.foreign_keys.append(norm_fk)
        elif prior.source != norm_fk.source and prior.on_delete != norm_fk.on_delete:
            src_tbl.conflicts.append(
                ParsedConflict(
                    source=norm_fk.source,
                    file=norm_fk.file,
                    line=norm_fk.line,
                    detail=(
                        f"Xung đột hành vi ON DELETE trên {norm_fk.source_column}: "
                        f"{prior.on_delete} ({prior.source}) vs {norm_fk.on_delete} ({norm_fk.source})"
                    ),
                )
            )
    _merge_enums(merged, extractions)
    return merged


def _supplement_column(winner: ParsedColumn | None, other: ParsedColumn) -> None:
    """Nguồn ưu tiên thấp hơn bổ sung thông tin mà nguồn thắng không có (vd. migration SQL không chứa `///` hay `cuid()`)."""
    if winner is None:
        return
    if not winner.description and other.description:
        winner.description = other.description
    if not winner.enum_name and other.enum_name:
        winner.enum_name = other.enum_name
    if winner.default_value is None and other.default_value is not None and other.default_origin == "app":
        winner.default_value, winner.default_origin = other.default_value, "app"


def _merge_enums(merged: DbSchemaExtraction, extractions: Sequence[DbSchemaExtraction]) -> None:
    """Gộp enum theo `(schema, tên)`: nguồn ưu tiên cao thắng; giá trị khác nhau thì ghi xung đột vào các bảng dùng enum."""
    candidates: list[ParsedEnum] = [e for ext in extractions for e in ext.enums.values()]
    candidates.sort(key=lambda e: (SOURCE_PRECEDENCE.get(e.source, 99), e.full_name.lower(), e.file or ""))
    for enum in candidates:
        key = enum.full_name.lower()
        prior = merged.enums.get(key)
        if prior is None:
            merged.enums[key] = enum
            continue
        if prior.source == enum.source or prior.values == enum.values:
            continue
        detail = (
            f"Giá trị enum {prior.name} khác nhau: {', '.join(prior.values) or '∅'} ({prior.source})"
            f" vs {', '.join(enum.values) or '∅'} ({enum.source})"
        )
        for table in merged.tables.values():
            if any(c.enum_name and c.enum_name.lower() == prior.name.lower() for c in table.columns):
                table.conflicts.append(ParsedConflict(source=enum.source, file=enum.file, line=enum.line, detail=detail))
    # Cột của nguồn thắng chưa gắn enum (vd. SQLite không có CREATE TYPE) nhưng kiểu trùng tên một enum đã biết.
    names = {e.name.lower(): e.name for e in merged.enums.values()}
    for table in merged.tables.values():
        for col in table.columns:
            if col.enum_name is None:
                base = col.data_type.removesuffix("[]").strip().strip('"').lower()
                if base in names:
                    col.enum_name = names[base]


def _to_store_records(
    merged: DbSchemaExtraction,
    node_ids: dict[str, str | None],
) -> tuple[list[DbTableRecord], list[DbForeignKeyRecord]]:
    table_recs: list[DbTableRecord] = []
    for key in sorted(merged.tables):
        t = merged.tables[key]
        schema, name = split_schema_table(t.full_name, t.schema)
        full_name = make_full_name(schema, name)
        table_recs.append(
            DbTableRecord(
                schema=schema,
                name=name,
                full_name=full_name,
                kind=t.kind,
                source=t.source,
                file=t.file,
                line_start=t.line_start,
                line_end=t.line_end,
                description=t.description,
                node_id=node_ids.get(key),
                columns=tuple(
                    DbColumnRecord(
                        name=c.name,
                        data_type=c.data_type,
                        is_pk=c.is_pk,
                        is_fk=c.is_fk,
                        is_unique=c.is_unique,
                        is_nullable=c.is_nullable,
                        default_value=c.default_value,
                        order=i,
                        description=c.description,
                        enum_name=c.enum_name,
                        default_origin=c.default_origin or ("db" if c.default_value is not None else None),
                    )
                    for i, c in enumerate(t.columns)
                ),
                indexes=tuple(
                    DbIndexRecord(name=idx.name, columns=tuple(idx.columns), is_unique=idx.is_unique)
                    for idx in t.indexes
                ),
                conflicts=tuple(
                    DbConflictRecord(source=c.source, file=c.file, line=c.line, detail=c.detail)
                    for c in t.conflicts
                ),
            )
        )
    fk_recs = [
        DbForeignKeyRecord(
            source_table=fk.source_table,
            source_column=fk.source_column,
            target_table=fk.target_table,
            target_column=fk.target_column or "id",
            constraint_name=fk.constraint_name,
            on_delete=fk.on_delete,
            on_update=fk.on_update,
            file=fk.file,
            line=fk.line,
        )
        for fk in merged.foreign_keys
    ]
    return table_recs, fk_recs


def _to_enum_records(merged: DbSchemaExtraction) -> list[DbEnumRecord]:
    return [
        DbEnumRecord(schema=e.schema, name=e.name, values=tuple(e.values), file=e.file, line=e.line)
        for _, e in sorted(merged.enums.items())
    ]


def build_database_schema(
    store: GraphStore,
    root: Path,
    *,
    run_id: int | None = None,
    subdir: str | None = None,
    exclude: list[str] | None = None,
    include_globs: list[str] | None = None,
    postgres_dsn: str | None = None,
    cancel: threading.Event | None = None,
) -> DbBuildSummary:
    """Trích xuất đa nguồn, nối DB↔Code và ghi trọn bộ lược đồ CSDL vào 4 bảng `db_*`."""
    if cancel is not None and cancel.is_set():
        return DbBuildSummary()
    root = Path(root)
    sql_files, prisma_files, orm_files = _scan_db_candidate_files(
        root, subdir=subdir, exclude=exclude, include_globs=include_globs, cancel=cancel,
    )
    if cancel is not None and cancel.is_set():
        return DbBuildSummary()
    sqlite_files = [
        f for f in discover_sqlite_files(root, subdir=subdir, exclude=exclude, include_globs=include_globs)
        if not _is_excluded_db_path(f)
    ]

    extractions: list[DbSchemaExtraction] = []
    if sql_files:
        extractions.append(extract_sql_files(root, sql_files))
    if cancel is not None and cancel.is_set():
        return DbBuildSummary()
    if prisma_files:
        extractions.append(extract_prisma_files(root, prisma_files))
    if cancel is not None and cancel.is_set():
        return DbBuildSummary()
    if orm_files:
        extractions.append(extract_orm_files(root, orm_files, cancel=cancel))
    if cancel is not None and cancel.is_set():
        return DbBuildSummary()
    if sqlite_files:
        extractions.append(extract_sqlite_files(root, sqlite_files))
    if postgres_dsn:
        try:
            extractions.append(introspect_postgres_schema(postgres_dsn))
        except Exception as exc:  # noqa: BLE001 — không để lỗi kết nối Postgres làm sập job index
            logger.warning("Không đọc được lược đồ PostgreSQL: %s", type(exc).__name__)

    db_store = DbStore(store.conn)
    if not extractions:
        db_store.clear()
        db_store.set_analyzer_revision(DB_ANALYZER_REVISION)
        return DbBuildSummary()

    merged = merge_extractions(extractions)
    if not merged.tables:
        db_store.clear()
        db_store.set_analyzer_revision(DB_ANALYZER_REVISION)
        return DbBuildSummary()

    ordered_tables = [merged.tables[k] for k in sorted(merged.tables)]
    node_ids = ensure_table_nodes(store, root, ordered_tables, run_id=run_id)
    code_links = link_tables_to_code(store, root, ordered_tables, node_ids)
    table_recs, fk_recs = _to_store_records(merged, node_ids)
    n_tables, n_fks = db_store.replace_all(table_recs, fk_recs, _to_enum_records(merged))
    # Ghi ở cuối, sau khi lược đồ và cạnh mã↔bảng đã dựng xong: refresh tăng dần không chạm tệp CSDL thì không gọi tới đây,
    # nên chỉ mục cũ vẫn được báo "dựng bằng bộ phân tích cũ" cho tới khi lược đồ thật sự được dựng lại.
    db_store.set_analyzer_revision(DB_ANALYZER_REVISION)
    n_conflicts = sum(len(t.conflicts) for t in ordered_tables)
    return DbBuildSummary(tables=n_tables, foreign_keys=n_fks, code_links=code_links, conflicts=n_conflicts)
