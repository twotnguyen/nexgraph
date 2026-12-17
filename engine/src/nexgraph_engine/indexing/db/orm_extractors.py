"""Bộ điều phối trích xuất lược đồ từ Prisma và các ORM (TS/JS, Python, C#, Dart)."""
from __future__ import annotations

from collections.abc import Sequence
from pathlib import Path

from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text
from nexgraph_engine.indexing.db.models import DbSchemaExtraction
from nexgraph_engine.indexing.db.orm_go import extract_go_orm, resolve_go_foreign_keys
from nexgraph_engine.indexing.db.orm_jvm import extract_jvm_orm, resolve_jvm_foreign_keys
from nexgraph_engine.indexing.db.orm_other import extract_dart_db, extract_efcore_cs
from nexgraph_engine.indexing.db.orm_php import extract_php_orm, resolve_php_foreign_keys
from nexgraph_engine.indexing.db.orm_python import extract_python_orm
from nexgraph_engine.indexing.db.orm_ruby import extract_ruby_orm, resolve_ruby_foreign_keys
from nexgraph_engine.indexing.db.orm_rust import extract_rust_orm, resolve_rust_foreign_keys
from nexgraph_engine.indexing.db.orm_swift import (
    extract_swift_orm,
    is_coredata_model_contents_path,
    resolve_swift_foreign_keys,
)
from nexgraph_engine.indexing.db.orm_ts import (
    extract_drizzle_ts,
    extract_mongoose_ts,
    extract_sequelize_knex_ts,
    extract_typeorm_ts,
)
from nexgraph_engine.indexing.db.prisma_parser import extract_prisma_files, parse_prisma_texts

_TS_JS_EXTS = frozenset({".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"})
_JVM_EXTS = frozenset({".java", ".kt", ".kts"})
_GO_EXTS = frozenset({".go"})

__all__ = [
    "extract_orm_files",
    "extract_orm_text",
    "extract_prisma_files",
    "parse_prisma_texts",
]


def extract_orm_text(text: str, rel_path: str, out: DbSchemaExtraction | None = None) -> DbSchemaExtraction:
    """Phân tích một tệp mã nguồn ORM (TS/JS, Python, C#, Dart) và cộng dồn vào `out`."""
    target = out if out is not None else DbSchemaExtraction()
    ext = Path(rel_path).suffix.lower()
    if ext in _TS_JS_EXTS:
        extract_drizzle_ts(text, rel_path, target)
        extract_typeorm_ts(text, rel_path, target)
        extract_sequelize_knex_ts(text, rel_path, target)
        extract_mongoose_ts(text, rel_path, target)
    elif ext == ".py":
        extract_python_orm(text, rel_path, target)
    elif ext == ".cs":
        extract_efcore_cs(text, rel_path, target)
    elif ext == ".dart":
        extract_dart_db(text, rel_path, target)
    elif ext in _JVM_EXTS:
        extract_jvm_orm(text, rel_path, target)
    elif ext in _GO_EXTS:
        extract_go_orm(text, rel_path, target)
    elif ext == ".php":
        extract_php_orm(text, rel_path, target)
    elif ext == ".rb":
        extract_ruby_orm(text, rel_path, target)
    elif ext == ".rs":
        extract_rust_orm(text, rel_path, target)
    elif ext == ".swift" or is_coredata_model_contents_path(rel_path):
        extract_swift_orm(text, rel_path, target)
    return target


def extract_orm_files(
    root: Path,
    rel_paths: Sequence[str],
    *,
    max_file_bytes: int = 2_000_000,
) -> DbSchemaExtraction:
    """Quét toàn bộ tệp mã ORM trong dự án (đọc an toàn qua `core/paths.py`)."""
    out = DbSchemaExtraction()
    saw_jvm = False
    saw_go = False
    saw_php = False
    saw_ruby = False
    saw_rust = False
    saw_swift = False
    for rel in sorted(rel_paths):
        try:
            _, text = read_contained_text(root, rel, max_bytes=max_file_bytes)
        except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
            continue
        suffix = Path(rel).suffix.lower()
        if suffix in _JVM_EXTS:
            saw_jvm = True
        elif suffix in _GO_EXTS:
            saw_go = True
        elif suffix == ".php":
            saw_php = True
        elif suffix == ".rb":
            saw_ruby = True
        elif suffix == ".rs":
            saw_rust = True
        elif suffix == ".swift" or is_coredata_model_contents_path(rel):
            saw_swift = True
        extract_orm_text(text, rel, out)
    if saw_jvm:
        resolve_jvm_foreign_keys(out)
    if saw_go:
        resolve_go_foreign_keys(out)
    if saw_php:
        resolve_php_foreign_keys(out)
    if saw_ruby:
        resolve_ruby_foreign_keys(out)
    if saw_rust:
        resolve_rust_foreign_keys(out)
    if saw_swift:
        resolve_swift_foreign_keys(out)
    return out
