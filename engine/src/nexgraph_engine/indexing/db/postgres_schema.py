"""Trích xuất lược đồ đầy đủ từ PostgreSQL qua `psycopg` hoặc fallback thuần Python `pg8000` (DB-API 2.0)."""
from __future__ import annotations

import logging
import os
import re
import shlex
import ssl
from collections.abc import Sequence
from typing import Any
from urllib.parse import parse_qs, unquote, urlsplit

from nexgraph_engine.indexing.db.models import (
    DbSchemaExtraction,
    ParsedColumn,
    ParsedForeignKey,
    ParsedIndex,
    ParsedTable,
    make_full_name,
    normalize_action,
    strip_ident,
)

logger = logging.getLogger(__name__)

_PG_INDEX_COLS_RE = re.compile(r"\(([^)]+)\)\s*(?:WHERE\b.*)?$", re.IGNORECASE)


def _with_connect_timeout(dsn: str) -> str:
    if "connect_timeout" in dsn:
        return dsn
    if "://" in dsn:
        return dsn + ("&" if "?" in dsn else "?") + "connect_timeout=10"
    return dsn + " connect_timeout=10"


def parse_pg_dsn_for_pg8000(dsn: str) -> dict[str, Any]:
    """Chuyển DSN PostgreSQL (URI `postgresql://...` hoặc libpq `key=value`) sang tham số `pg8000.dbapi.connect`."""
    raw = (dsn or "").strip()
    params: dict[str, str] = {}
    if raw.startswith(("postgresql://", "postgres://")):
        parsed = urlsplit(raw)
        if parsed.hostname:
            params["host"] = parsed.hostname
        if parsed.port is not None:
            params["port"] = str(parsed.port)
        if parsed.username is not None:
            params["user"] = unquote(parsed.username)
        if parsed.password is not None:
            params["password"] = unquote(parsed.password)
        db_part = unquote(parsed.path.lstrip("/"))
        if db_part:
            params["dbname"] = db_part
        for k, vals in parse_qs(parsed.query, keep_blank_values=False).items():
            if vals:
                params[k] = vals[-1]
    elif raw:
        for token in shlex.split(raw):
            if "=" in token:
                k, v = token.split("=", 1)
                params[k.strip().lower()] = v

    host = params.get("host") or os.environ.get("PGHOST") or "localhost"
    user = params.get("user") or os.environ.get("PGUSER") or os.environ.get("USER") or "postgres"
    password = params.get("password") if "password" in params else os.environ.get("PGPASSWORD")
    database = params.get("dbname") or params.get("database") or os.environ.get("PGDATABASE") or user
    port_raw = params.get("port") or os.environ.get("PGPORT") or "5432"
    try:
        port = int(port_raw)
    except ValueError:
        port = 5432
    timeout_raw = params.get("connect_timeout") or os.environ.get("PGCONNECT_TIMEOUT") or "10"
    try:
        timeout = float(timeout_raw)
    except ValueError:
        timeout = 10.0

    kwargs: dict[str, Any] = {
        "host": host,
        "port": port,
        "user": user,
        "database": database,
        "timeout": timeout,
    }
    if password is not None:
        kwargs["password"] = password
    sslmode = (params.get("sslmode") or os.environ.get("PGSSLMODE") or "").strip().lower()
    if sslmode in ("require", "verify-ca", "verify-full"):
        ctx = ssl.create_default_context()
        if sslmode == "require":
            ctx.check_hostname = False
            ctx.verify_mode = ssl.CERT_NONE
        elif sslmode == "verify-ca":
            ctx.check_hostname = False
        kwargs["ssl_context"] = ctx
    return kwargs


def _open_postgres_connection(dsn: str):
    """Mở kết nối PostgreSQL chỉ đọc: ưu tiên `psycopg`, tự động fallback sang `pg8000.dbapi` (DB-API 2.0)."""
    effective_dsn = _with_connect_timeout(dsn)
    try:
        import psycopg
    except ImportError:
        psycopg = None
    if psycopg is not None:
        return psycopg.connect(effective_dsn, autocommit=True)
    try:
        import pg8000.dbapi as pg8000_dbapi
    except ImportError:
        logger.debug("Bỏ qua đọc PostgreSQL trực tiếp vì môi trường chưa cài psycopg hoặc pg8000")
        return None
    conn = pg8000_dbapi.connect(**parse_pg_dsn_for_pg8000(effective_dsn))
    conn.autocommit = True
    return conn


def parse_postgres_introspect_rows(
    *,
    tables_rows: Sequence[tuple[Any, ...]],
    columns_rows: Sequence[tuple[Any, ...]],
    pk_rows: Sequence[tuple[Any, ...]],
    unique_rows: Sequence[tuple[Any, ...]],
    fk_rows: Sequence[tuple[Any, ...]],
    index_rows: Sequence[tuple[Any, ...]],
) -> DbSchemaExtraction:
    """Chuyển kết quả truy vấn `information_schema` + `pg_catalog` sang `DbSchemaExtraction`."""
    extraction = DbSchemaExtraction()
    pk_set = {(str(s), str(t), str(c)) for s, t, c in pk_rows}
    uq_set = {(str(s), str(t), str(c)) for s, t, c in unique_rows}

    for schema, tname, ttype in tables_rows:
        extraction.add_table(
            ParsedTable(
                schema=str(schema),
                name=str(tname),
                kind="view" if "VIEW" in str(ttype).upper() else "table",
                source="postgres",
                file=None,
            )
        )

    for schema, tname, cname, dtype, nullable, default_val in columns_rows:
        key = make_full_name(str(schema), str(tname)).lower()
        table = extraction.tables.get(key)
        if table is None:
            continue
        is_pk = (str(schema), str(tname), str(cname)) in pk_set
        is_uq = (str(schema), str(tname), str(cname)) in uq_set
        is_null = str(nullable).upper() == "YES" and not is_pk
        table.upsert_column(
            ParsedColumn(
                name=str(cname),
                data_type=str(dtype or "unknown"),
                is_pk=is_pk,
                is_unique=is_uq,
                is_nullable=is_null,
                default_value=str(default_val) if default_val is not None else None,
            )
        )

    for src_s, src_t, src_c, dst_s, dst_t, dst_c, cname, del_rule, upd_rule in fk_rows:
        src_full = make_full_name(str(src_s), str(src_t))
        dst_full = make_full_name(str(dst_s), str(dst_t))
        src_table = extraction.tables.get(src_full.lower())
        if src_table is not None:
            col = src_table.get_column(str(src_c))
            if col is not None:
                col.is_fk = True
        extraction.foreign_keys.append(
            ParsedForeignKey(
                source_table=src_full,
                source_column=str(src_c),
                target_table=dst_full,
                target_column=str(dst_c),
                constraint_name=str(cname) if cname else None,
                on_delete=normalize_action(str(del_rule) if del_rule else None),
                on_update=normalize_action(str(upd_rule) if upd_rule else None),
                file=None,
                source="postgres",
            )
        )

    for schema, tname, idx_name, idx_def in index_rows:
        table = extraction.tables.get(make_full_name(str(schema), str(tname)).lower())
        if table is None:
            continue
        raw_def = str(idx_def or "")
        m = _PG_INDEX_COLS_RE.search(raw_def)
        if not m:
            continue
        cols = [strip_ident(p.strip().split()[0]) for p in m.group(1).split(",") if p.strip()]
        if cols:
            table.indexes.append(
                ParsedIndex(
                    name=str(idx_name),
                    columns=cols,
                    is_unique="CREATE UNIQUE INDEX" in raw_def.upper(),
                )
            )
    return extraction


def introspect_postgres_schema(dsn: str) -> DbSchemaExtraction:
    """Kết nối PostgreSQL chỉ đọc qua `psycopg` hoặc `pg8000` (DB-API 2.0); không làm vỡ import nếu thiếu driver."""
    conn = _open_postgres_connection(dsn)
    if conn is None:
        return DbSchemaExtraction()

    try:
        cur = conn.cursor()
        try:
            cur.execute(
                "SELECT table_schema, table_name, table_type FROM information_schema.tables"
                " WHERE table_schema NOT IN ('pg_catalog', 'information_schema')"
                " ORDER BY table_schema, table_name"
            )
            tables_rows = cur.fetchall()

            cur.execute(
                "SELECT table_schema, table_name, column_name, udt_name, is_nullable, column_default"
                " FROM information_schema.columns"
                " WHERE table_schema NOT IN ('pg_catalog', 'information_schema')"
                " ORDER BY table_schema, table_name, ordinal_position"
            )
            columns_rows = cur.fetchall()

            cur.execute(
                "SELECT tc.table_schema, tc.table_name, kcu.column_name"
                " FROM information_schema.table_constraints tc"
                " JOIN information_schema.key_column_usage kcu"
                "   ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema"
                " WHERE tc.constraint_type = 'PRIMARY KEY'"
                "   AND tc.table_schema NOT IN ('pg_catalog', 'information_schema')"
            )
            pk_rows = cur.fetchall()

            cur.execute(
                "SELECT tc.table_schema, tc.table_name, kcu.column_name"
                " FROM information_schema.table_constraints tc"
                " JOIN information_schema.key_column_usage kcu"
                "   ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema"
                " WHERE tc.constraint_type = 'UNIQUE'"
                "   AND tc.table_schema NOT IN ('pg_catalog', 'information_schema')"
            )
            unique_rows = cur.fetchall()

            cur.execute(
                "SELECT kcu.table_schema, kcu.table_name, kcu.column_name,"
                "       ccu.table_schema, ccu.table_name, ccu.column_name,"
                "       tc.constraint_name, rc.delete_rule, rc.update_rule"
                " FROM information_schema.table_constraints tc"
                " JOIN information_schema.key_column_usage kcu"
                "   ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema"
                " JOIN information_schema.referential_constraints rc"
                "   ON tc.constraint_name = rc.constraint_name AND tc.constraint_schema = rc.constraint_schema"
                " JOIN information_schema.constraint_column_usage ccu"
                "   ON rc.unique_constraint_name = ccu.constraint_name AND rc.unique_constraint_schema = ccu.constraint_schema"
                " WHERE tc.constraint_type = 'FOREIGN KEY'"
                "   AND tc.table_schema NOT IN ('pg_catalog', 'information_schema')"
            )
            fk_rows = cur.fetchall()

            cur.execute(
                "SELECT schemaname, tablename, indexname, indexdef"
                " FROM pg_catalog.pg_indexes"
                " WHERE schemaname NOT IN ('pg_catalog', 'information_schema')"
                " ORDER BY schemaname, tablename, indexname"
            )
            index_rows = cur.fetchall()
        finally:
            cur.close()
    finally:
        conn.close()

    return parse_postgres_introspect_rows(
        tables_rows=tables_rows,
        columns_rows=columns_rows,
        pk_rows=pk_rows,
        unique_rows=unique_rows,
        fk_rows=fk_rows,
        index_rows=index_rows,
    )
