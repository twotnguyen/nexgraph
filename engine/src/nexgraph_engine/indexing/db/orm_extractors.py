"""Bộ điều phối trích xuất lược đồ từ Prisma và các ORM (TS/JS, Python, C#, Dart)."""
from __future__ import annotations

from collections.abc import Sequence
from pathlib import Path
import re
import threading

from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text
from nexgraph_engine.indexing.db.models import DbSchemaExtraction
from nexgraph_engine.indexing.db.orm_go import extract_go_orm, resolve_go_foreign_keys
from nexgraph_engine.indexing.db.orm_jvm import extract_jvm_orm, resolve_jvm_foreign_keys
from nexgraph_engine.indexing.db.orm_other import (
    collect_efcore_dbsets,
    extract_dart_db,
    extract_efcore_cs,
    resolve_csharp_foreign_keys,
)
from nexgraph_engine.indexing.db.orm_php import extract_php_orm, resolve_php_foreign_keys
from nexgraph_engine.indexing.db.orm_python import extract_python_orm, resolve_python_foreign_keys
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
    resolve_ts_foreign_keys,
)
from nexgraph_engine.indexing.db.prisma_parser import extract_prisma_files, parse_prisma_texts
from nexgraph_engine.indexing.db.sql_ddl import parse_sql_text

_TS_JS_EXTS = frozenset({".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"})
_JVM_EXTS = frozenset({".java", ".kt", ".kts"})
_GO_EXTS = frozenset({".go"})
_INLINE_SQL_EXTS = _TS_JS_EXTS | frozenset({".py", ".go", ".rs", ".c"})

_INLINE_CREATE_TABLE_HINT_RE = re.compile(r"\bCREATE\s+(?:TEMP(?:ORARY)?\s+|UNLOGGED\s+)?TABLE\b", re.IGNORECASE)
# Bỏ qua comment trước khi tách chuỗi để tránh dấu nháy đơn trong comment (`// doesn't`) nuốt các chuỗi SQL phía sau.
_INLINE_STR_BRACE_RE = re.compile(
    r'//[^\n]*|/\*[\s\S]*?\*/|r#+"(?P<rust_raw>[\s\S]*?)"#+|`(?P<bt>[\s\S]*?)`|"(?P<dq>(?:[^"\\]|\\.)*)"'
)
_INLINE_STR_JS_RE = re.compile(
    r'//[^\n]*|/\*[\s\S]*?\*/|`(?P<bt>[\s\S]*?)`|"(?P<dq>(?:[^"\\]|\\.)*)"|\'(?P<sq>(?:[^\'\\]|\\.)*)\''
)
_INLINE_STR_PY_RE = re.compile(
    r'#[^\n]*|"""(?P<py_dq>[\s\S]*?)"""|\'\'\'(?P<py_sq>[\s\S]*?)\'\'\'|"(?P<dq>(?:[^"\\]|\\.)*)"|\'(?P<sq>(?:[^\'\\]|\\.)*)\''
)


def _extract_inline_sql_ddl(text: str, rel_path: str, out: DbSchemaExtraction) -> None:
    """Trích các chuỗi DDL `CREATE TABLE ...` nhúng trực tiếp trong mã nguồn Py/Go/TS/JS/Rust/C (vd `better-sqlite3`, `sqlite3`, `database/sql`)."""
    if not _INLINE_CREATE_TABLE_HINT_RE.search(text):
        return
    ext = Path(rel_path).suffix.lower()
    str_re = _INLINE_STR_PY_RE if ext == ".py" else (_INLINE_STR_JS_RE if ext in _TS_JS_EXTS else _INLINE_STR_BRACE_RE)
    for m in str_re.finditer(text):
        body = next((g for g in m.groupdict().values() if g is not None), "")
        if not body or not _INLINE_CREATE_TABLE_HINT_RE.search(body):
            continue
        # Bỏ qua nội dung quá ngắn hoặc chuỗi template chứa quá nhiều dấu `${...}` làm hỏng cú pháp SQL
        if "(" not in body or ")" not in body:
            continue
        sql_clean = body.replace("\\n", "\n").replace("\\t", " ").replace('\\"', '"').replace("\\'", "'")
        line_off = text.count("\n", 0, m.start())
        probe = DbSchemaExtraction()
        parse_sql_text(sql_clean, rel_path=rel_path, extraction=probe, source="sql", line_offset=line_off)
        for tbl in probe.tables.values():
            # Chỉ nhận bảng có ít nhất 1 cột hợp lệ (chặn chuỗi mô tả/doc chứa câu ví dụ rỗng)
            if tbl.columns and tbl.full_name.lower() not in out.tables:
                out.add_table(tbl)
        for fk in probe.foreign_keys:
            out.foreign_keys.append(fk)

__all__ = [
    "extract_orm_files",
    "extract_orm_text",
    "extract_prisma_files",
    "parse_prisma_texts",
]


def extract_orm_text(
    text: str,
    rel_path: str,
    out: DbSchemaExtraction | None = None,
    *,
    project_dbsets: dict[str, str] | None = None,
) -> DbSchemaExtraction:
    """Phân tích một tệp mã nguồn ORM (TS/JS, Python, C#, Dart, JVM, Go, PHP, Ruby, Rust, Swift) và cộng dồn vào `out`."""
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
        extract_efcore_cs(text, rel_path, target, project_dbsets=project_dbsets)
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
    if ext in _INLINE_SQL_EXTS:
        _extract_inline_sql_ddl(text, rel_path, target)
    return target


_FK_RESOLVERS_BY_LANG = (
    ("ts", resolve_ts_foreign_keys),
    ("py", resolve_python_foreign_keys),
    ("cs", resolve_csharp_foreign_keys),
    ("jvm", resolve_jvm_foreign_keys),
    ("go", resolve_go_foreign_keys),
    ("php", resolve_php_foreign_keys),
    ("ruby", resolve_ruby_foreign_keys),
    ("rust", resolve_rust_foreign_keys),
    ("swift", resolve_swift_foreign_keys),
)


def _orm_lang_tag(rel: str, suffix: str) -> str | None:
    if suffix in _TS_JS_EXTS:
        return "ts"
    if suffix == ".py":
        return "py"
    if suffix in _JVM_EXTS:
        return "jvm"
    if suffix in _GO_EXTS:
        return "go"
    if suffix == ".php":
        return "php"
    if suffix == ".rb":
        return "ruby"
    if suffix == ".rs":
        return "rust"
    if suffix == ".swift" or is_coredata_model_contents_path(rel):
        return "swift"
    return None


def extract_orm_files(
    root: Path,
    rel_paths: Sequence[str],
    *,
    max_file_bytes: int = 2_000_000,
    cancel: threading.Event | None = None,
) -> DbSchemaExtraction:
    """Quét toàn bộ tệp mã ORM trong dự án (đọc an toàn qua `core/paths.py`)."""
    out = DbSchemaExtraction()
    seen_langs: set[str] = set()

    # Pha 0 cho C#: gom `DbSet<Entity>` toàn dự án để entity tách tệp riêng khỏi DbContext vẫn được trích xuất.
    cs_texts: list[tuple[str, str]] = []
    project_dbsets: dict[str, str] = {}
    for rel in sorted(rel_paths):
        if cancel is not None and cancel.is_set():
            return out
        suffix = Path(rel).suffix.lower()
        try:
            _, text = read_contained_text(root, rel, max_bytes=max_file_bytes)
        except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
            continue
        if suffix == ".cs":
            seen_langs.add("cs")
            cs_texts.append((rel, text))
            project_dbsets.update(collect_efcore_dbsets(text))
            continue
        tag = _orm_lang_tag(rel, suffix)
        if tag is not None:
            seen_langs.add(tag)
        extract_orm_text(text, rel, out)

    for rel, text in cs_texts:
        if cancel is not None and cancel.is_set():
            return out
        extract_orm_text(text, rel, out, project_dbsets=project_dbsets)

    for lang_key, resolver in _FK_RESOLVERS_BY_LANG:
        if lang_key in seen_langs:
            resolver(out)
    return out
