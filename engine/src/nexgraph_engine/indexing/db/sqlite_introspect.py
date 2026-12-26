"""Đọc lược đồ chỉ-đọc từ tệp SQLite trong dự án qua `core.schema.db.connect_sqlite` (H-04)."""
from __future__ import annotations

import logging
import sqlite3
from collections.abc import Sequence
from pathlib import Path

from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, resolve_contained_path
from nexgraph_engine.core.schema.db import connect_sqlite
from nexgraph_engine.indexing.db.models import (
    DbSchemaExtraction,
    ParsedColumn,
    ParsedForeignKey,
    ParsedIndex,
    ParsedTable,
    make_full_name,
    normalize_action,
)

logger = logging.getLogger(__name__)
_SQLITE_MAGIC = b"SQLite format 3\x00"


def _quote_sqlite_ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def introspect_sqlite_file(
    root: Path,
    rel_path: str,
    *,
    max_file_bytes: int = 50_000_000,
    schema_name: str = "main",
) -> DbSchemaExtraction:
    """Mở tệp SQLite bằng `connect_sqlite(uri, uri=True)` với `?mode=ro` và `PRAGMA trusted_schema = OFF`."""
    extraction = DbSchemaExtraction()
    try:
        resolved = resolve_contained_path(root, rel_path, max_bytes=max_file_bytes, must_be_file=True)
        with resolved.open("rb") as fh:
            if fh.read(16) != _SQLITE_MAGIC:
                return extraction
    except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
        return extraction

    uri = f"{resolved.as_uri()}?mode=ro"
    conn: sqlite3.Connection | None = None
    try:
        conn = connect_sqlite(uri, uri=True)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA query_only = ON")
        rows = conn.execute(
            "SELECT type, name, sql FROM sqlite_master"
            " WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'"
            " ORDER BY name"
        ).fetchall()
        virtual_bases = {
            str(r["name"])
            for r in rows
            if str(r["type"]) == "table" and str(r["sql"] or "").lstrip().upper().startswith("CREATE VIRTUAL TABLE")
        }
        fts_shadows = {
            f"{base}_{suf}"
            for base in virtual_bases
            for suf in ("data", "idx", "docsize", "config", "content")
        }
        for row in rows:
            obj_type = str(row["type"])
            tbl_name = str(row["name"])
            # Bỏ qua bảng ảo và các bảng phụ trợ nội bộ FTS5 (`*_data`, `*_idx`, `*_docsize`, `*_config`, `*_content`).
            raw_sql = str(row["sql"] or "")
            if obj_type == "table" and (
                raw_sql.lstrip().upper().startswith("CREATE VIRTUAL TABLE") or tbl_name in fts_shadows
            ):
                continue
            qname = _quote_sqlite_ident(tbl_name)
            try:
                col_rows = conn.execute(f"PRAGMA table_xinfo({qname})").fetchall()
            except sqlite3.Error:
                continue
            table = ParsedTable(
                schema=schema_name,
                name=tbl_name,
                kind="view" if obj_type == "view" else "table",
                source="sqlite",
                file=rel_path,
            )
            for c in col_rows:
                if int(c["hidden"]) == 1:
                    continue
                is_pk = int(c["pk"]) > 0
                table.upsert_column(
                    ParsedColumn(
                        name=str(c["name"]),
                        data_type=str(c["type"] or "unknown").lower(),
                        is_pk=is_pk,
                        is_nullable=(not bool(c["notnull"])) and not is_pk,
                        default_value=str(c["dflt_value"]) if c["dflt_value"] is not None else None,
                    )
                )

            if obj_type == "table":
                _read_sqlite_indexes(conn, qname, table)
                _read_sqlite_fks(conn, qname, table, extraction, rel_path, schema_name)
            extraction.add_table(table)
    except sqlite3.Error as exc:
        logger.debug("Bỏ qua tệp SQLite không đọc được (%s): %s", rel_path, exc)
    finally:
        if conn is not None:
            conn.close()
    return extraction


def _read_sqlite_indexes(conn: sqlite3.Connection, qname: str, table: ParsedTable) -> None:
    try:
        idx_rows = conn.execute(f"PRAGMA index_list({qname})").fetchall()
    except sqlite3.Error:
        return
    for idx in idx_rows:
        row_dict = dict(idx)
        idx_name = str(row_dict["name"])
        origin = str(row_dict.get("origin", ""))
        is_unique = bool(row_dict["unique"])
        try:
            info_rows = conn.execute(f"PRAGMA index_info({_quote_sqlite_ident(idx_name)})").fetchall()
        except sqlite3.Error:
            continue
        cols = [str(ir["name"]) for ir in info_rows if ir["name"]]
        if not cols:
            continue
        if is_unique and len(cols) == 1:
            col = table.get_column(cols[0])
            if col is not None:
                col.is_unique = True
        if origin != "pk":
            table.indexes.append(ParsedIndex(name=idx_name, columns=cols, is_unique=is_unique))


def _read_sqlite_fks(
    conn: sqlite3.Connection,
    qname: str,
    table: ParsedTable,
    extraction: DbSchemaExtraction,
    rel_path: str,
    schema_name: str,
) -> None:
    try:
        fk_rows = conn.execute(f"PRAGMA foreign_key_list({qname})").fetchall()
    except sqlite3.Error:
        return
    for fk in fk_rows:
        src_col = str(fk["from"])
        dst_tbl = str(fk["table"])
        dst_col = str(fk["to"]) if fk["to"] else None
        col = table.get_column(src_col)
        if col is not None:
            col.is_fk = True
        extraction.foreign_keys.append(
            ParsedForeignKey(
                source_table=table.full_name,
                source_column=src_col,
                target_table=make_full_name(schema_name, dst_tbl),
                target_column=dst_col,
                on_delete=normalize_action(str(fk["on_delete"])),
                on_update=normalize_action(str(fk["on_update"])),
                file=rel_path,
                source="sqlite",
            )
        )


def extract_sqlite_files(
    root: Path,
    rel_paths: Sequence[str],
    *,
    max_file_bytes: int = 50_000_000,
) -> DbSchemaExtraction:
    combined = DbSchemaExtraction()
    for rel in sorted(rel_paths):
        part = introspect_sqlite_file(root, rel, max_file_bytes=max_file_bytes)
        for key, tbl in part.tables.items():
            combined.tables.setdefault(key, tbl)
        combined.foreign_keys.extend(part.foreign_keys)
    return combined
