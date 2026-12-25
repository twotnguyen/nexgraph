"""Đọc bảng CSV/TSV phân trang theo RFC 4180 và truy vấn SQLite ngoài chỉ đọc (G048 / E10).

Module thuần của tầng `analysis.query`: chỉ phụ thuộc `core.*` và `analysis.policy`,
không import `analysis.global_graph` hay `analysis.diagnostics`.
Mọi kết nối SQLite đều đi qua `core.schema.db.connect_sqlite` (`PRAGMA trusted_schema = OFF`).
"""
from __future__ import annotations

import base64
import codecs
import hashlib
import json
import os
import sqlite3
import stat
import threading
import time
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any, Literal

from nexgraph_engine.analysis.policy import SourcePolicy, safe_project_path
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.paths import resolve_contained_path
from nexgraph_engine.core.schema.db import (
    UnsafeDatabasePathError,
    connect_sqlite,
    validate_db_path as _core_validate_db_path,
)

TabularFormat = Literal["csv", "tsv", "sqlite"]
SortDir = Literal["asc", "desc"]

DEFAULT_LIMIT = 100
MAX_LIMIT = 500
DEFAULT_MAX_CELL_BYTES = 4096
DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024
DEFAULT_CHUNK_BYTES = 64 * 1024
MAX_TABULAR_FILE_BYTES = 50 * 1024 * 1024
MAX_SQLITE_FILE_BYTES = 256 * 1024 * 1024
MAX_PARSE_FIELD_BYTES = 1024 * 1024
MAX_CONCURRENT_SQLITE_QUERIES = 4
SQLITE_QUERY_TIMEOUT_SECONDS = 5.0
_SQLITE_SIDECARS = ("-wal", "-shm", "-journal")
_BINARY_PROBE_BYTES = 8192

_SQLITE_CONCURRENCY = threading.BoundedSemaphore(MAX_CONCURRENT_SQLITE_QUERIES)


class ColumnEvaluationError(ApiError):
    """Lỗi từ chối sort/filter hoặc chọn cột không hợp lệ mà không rò cột ẩn."""

    def __init__(
        self,
        message: str,
        *,
        readable_columns: list[str],
        error_code: str = "column-evaluation",
    ) -> None:
        super().__init__(400, error_code, message)
        self.error_code = error_code
        self.readable_columns = list(readable_columns)


@dataclass(frozen=True)
class ParsedTable:
    """Kết quả tách CSV/TSV theo RFC 4180, giữ nguyên chỉ số dòng vật lý bắt đầu/kết thúc."""

    rows: list[list[str]]
    columns: int
    lines: list[int]
    end_lines: list[int]
    truncated: bool


def delimiter_for(file: str) -> str | None:
    """Trả dấu phân cách theo đuôi tệp (`.csv` → `,`, `.tsv` → `\\t`), ngược lại `None`."""
    lower = file.lower()
    if lower.endswith(".csv"):
        return ","
    if lower.endswith(".tsv"):
        return "\t"
    return None


def detect_tabular_format(path: str, explicit: TabularFormat | None = None) -> TabularFormat:
    """Xác định định dạng bảng hợp lệ (`csv`, `tsv`, `sqlite`)."""
    if explicit is not None:
        if explicit not in ("csv", "tsv", "sqlite"):
            raise ApiError(400, "bad_param", f"Định dạng bảng không hỗ trợ: {explicit}")
        return explicit
    lower = path.lower()
    if lower.endswith(".csv"):
        return "csv"
    if lower.endswith(".tsv"):
        return "tsv"
    if lower.endswith((".db", ".sqlite", ".sqlite3")):
        return "sqlite"
    raise ApiError(400, "bad_param", f"Đuôi tệp bảng không được hỗ trợ: {path}")


def _utf8_byte_len(text: str) -> int:
    return len(text.encode("utf-8", errors="replace"))


def _truncate_utf8(text: str, max_bytes: int) -> tuple[str, bool, int]:
    """Cắt chuỗi theo ranh giới byte UTF-8 an toàn mà không làm gãy ký tự đa byte."""
    raw = text.encode("utf-8", errors="replace")
    total = len(raw)
    if total <= max_bytes:
        return text, False, total
    if max_bytes <= 0:
        return "", True, total
    clipped = raw[:max_bytes].decode("utf-8", errors="ignore")
    return clipped, True, total


def _cell_byte_len(value: str | int | float | bool | None) -> int:
    if value is None:
        return 0
    if isinstance(value, bool):
        return 4 if value else 5
    if isinstance(value, str):
        return _utf8_byte_len(value)
    return _utf8_byte_len(str(value))


class _StreamingDelimitedParser:
    """Bộ tách RFC 4180 có trạng thái để giữ nguyên dòng vật lý, CRLF và `""` qua biên chunk."""

    def __init__(self, delimiter: str, *, limit: int | None = None) -> None:
        self.delimiter = delimiter
        self.limit = limit
        self.rows: list[list[str]] = []
        self.lines: list[int] = []
        self.end_lines: list[int] = []
        self.columns = 0
        self.truncated = False

        self._row: list[str] = []
        self._field_parts: list[str] = []
        self._at_start = True
        self._quoted = False
        self._pending_quote = False
        self._pending_cr = False
        self._seen_any_char = False
        self._line = 1
        self._row_line = 1

    def _emit_row(self, *, end_line: int) -> bool:
        field = "".join(self._field_parts)
        self._row.append(field)
        if len(self._row) > 1 or self._row[0].strip():
            if self.limit is not None and len(self.rows) >= self.limit:
                self.truncated = True
                return True
            self.rows.append(self._row)
            self.lines.append(self._row_line)
            self.end_lines.append(max(self._row_line, end_line))
            self.columns = max(self.columns, len(self._row))
        self._row = []
        self._field_parts = []
        self._at_start = True
        self._row_line = self._line
        return False

    def _consume_unquoted(self, ch: str) -> bool:
        if ch == self.delimiter:
            self._row.append("".join(self._field_parts))
            self._field_parts = []
            self._at_start = True
            return False
        if ch == "\r":
            self._pending_cr = True
            return False
        if ch == "\n":
            end_line = self._line
            self._line += 1
            return self._emit_row(end_line=end_line)
        if ch == '"' and self._at_start:
            self._quoted = True
            self._at_start = False
            return False
        self._field_parts.append(ch)
        self._at_start = False
        return False

    def feed(self, text: str) -> bool:
        """Nạp thêm một khối văn bản đã giải mã; trả `True` nếu đã chạm `limit`."""
        for ch in text:
            if not self._seen_any_char:
                self._seen_any_char = True
                if ch == "\ufeff":
                    continue
            if self._pending_cr:
                self._pending_cr = False
                end_line = self._line
                self._line += 1
                if self._emit_row(end_line=end_line):
                    return True
                if ch == "\n":
                    continue
            if self._pending_quote:
                self._pending_quote = False
                if ch == '"':
                    self._field_parts.append('"')
                    continue
                self._quoted = False
                if self._consume_unquoted(ch):
                    return True
                continue
            if self._quoted:
                if ch == '"':
                    self._pending_quote = True
                else:
                    self._field_parts.append(ch)
                    if ch == "\n":
                        self._line += 1
                continue
            if self._consume_unquoted(ch):
                return True
        return False

    def finish(self) -> ParsedTable:
        if not self.truncated:
            if self._pending_cr:
                self._pending_cr = False
                end_line = self._line
                self._line += 1
                self._emit_row(end_line=end_line)
            else:
                if self._pending_quote:
                    self._pending_quote = False
                    self._quoted = False
                self._emit_row(end_line=self._line)
        return ParsedTable(
            rows=self.rows,
            columns=self.columns,
            lines=self.lines,
            end_lines=self.end_lines,
            truncated=self.truncated,
        )


def parse_delimited(text: str, delimiter: str = ",", limit: int | None = None) -> ParsedTable:
    """Tách chuỗi CSV/TSV theo RFC 4180, giữ dòng vật lý khi ô có xuống dòng trong ngoặc kép."""
    parser = _StreamingDelimitedParser(delimiter, limit=limit)
    parser.feed(text)
    return parser.finish()


def parse_delimited_file(
    path: Path,
    delimiter: str = ",",
    *,
    limit: int | None = None,
    chunk_size: int = DEFAULT_CHUNK_BYTES,
    max_file_bytes: int = MAX_TABULAR_FILE_BYTES,
) -> ParsedTable:
    """Đọc tệp CSV/TSV theo từng chunk byte, bảo toàn decoder UTF-8 đa byte và trạng thái RFC 4180."""
    if chunk_size < 1:
        raise ApiError(400, "bad_param", "chunk_size phải >= 1")
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    parser = _StreamingDelimitedParser(delimiter, limit=limit)
    total_read = 0
    first_chunk = True

    fd = os.open(path, flags)
    with os.fdopen(fd, "rb") as stream:
        st = os.fstat(stream.fileno())
        if not stat.S_ISREG(st.st_mode):
            raise UnsafeDatabasePathError(f"Không phải tệp thường: {path.name}")
        if st.st_size > max_file_bytes:
            raise ApiError(413, "file_too_large", f"Tệp bảng vượt giới hạn {max_file_bytes} byte")
        while True:
            raw = stream.read(chunk_size)
            if not raw:
                tail = decoder.decode(b"", final=True)
                if tail:
                    parser.feed(tail)
                break
            total_read += len(raw)
            if total_read > max_file_bytes:
                raise ApiError(413, "file_too_large", f"Tệp bảng vượt giới hạn {max_file_bytes} byte")
            if first_chunk:
                first_chunk = False
                if b"\x00" in raw[:_BINARY_PROBE_BYTES]:
                    raise ApiError(415, "binary_file", f"Tệp nhị phân, không đọc dạng bảng CSV/TSV: {path.name}")
            decoded = decoder.decode(raw, final=False)
            if decoded and parser.feed(decoded):
                break
    return parser.finish()


def _check_lexical_chain_no_symlink(canonical_root: Path, rel_path: str) -> Path:
    parts = PurePosixPath(rel_path).parts
    if not parts:
        raise ApiError(400, "bad_path", "Đường dẫn tệp không hợp lệ")
    cursor = canonical_root
    for idx, part in enumerate(parts):
        cursor = cursor / part
        try:
            st = cursor.lstat()
        except FileNotFoundError:
            if idx == len(parts) - 1:
                raise ApiError(404, "file_not_found", f"Không tìm thấy tệp: {rel_path}") from None
            raise ApiError(404, "file_not_found", f"Không tìm thấy đường dẫn: {rel_path}") from None
        except OSError as exc:
            raise UnsafeDatabasePathError(f"Không kiểm tra được đường dẫn: {rel_path}") from exc
        if stat.S_ISLNK(st.st_mode):
            raise UnsafeDatabasePathError(f"Từ chối đường dẫn symlink không an toàn: {rel_path}")
    return cursor


def _check_sqlite_sidecars(db_path: Path) -> None:
    for suffix in _SQLITE_SIDECARS:
        sidecar = db_path.with_name(db_path.name + suffix)
        try:
            st = sidecar.lstat()
        except FileNotFoundError:
            continue
        except OSError as exc:
            raise UnsafeDatabasePathError(f"Không kiểm tra được tệp phụ SQLite: {sidecar.name}") from exc
        if stat.S_ISLNK(st.st_mode):
            raise UnsafeDatabasePathError(f"Từ chối tệp phụ SQLite symlink không an toàn: {sidecar.name}")
        if not stat.S_ISREG(st.st_mode):
            raise UnsafeDatabasePathError(f"Tệp phụ SQLite không phải tệp thường: {sidecar.name}")


def validate_db_path(
    root: Path,
    rel_path: str,
    source: SourcePolicy | None = None,
) -> Path:
    """Kiểm tra an toàn đường dẫn SQLite ngoài: containment, `SourcePolicy` và chặn symlink tệp chính lẫn `-wal/-shm/-journal`."""
    safe_project_path(root, rel_path)
    if source is not None:
        source.resolve(rel_path)

    canonical_root = Path(root).resolve()
    candidate = _check_lexical_chain_no_symlink(canonical_root, rel_path)
    try:
        st_target = candidate.lstat()
    except FileNotFoundError:
        raise ApiError(404, "file_not_found", f"Không tìm thấy tệp: {rel_path}") from None
    except OSError as exc:
        raise UnsafeDatabasePathError(f"Không truy cập được tệp CSDL: {rel_path}") from exc
    if stat.S_ISLNK(st_target.st_mode) or not stat.S_ISREG(st_target.st_mode):
        raise UnsafeDatabasePathError(f"Tệp CSDL không phải tệp thường an toàn: {rel_path}")

    resolved = resolve_contained_path(
        canonical_root,
        rel_path,
        max_bytes=MAX_SQLITE_FILE_BYTES,
        must_be_file=True,
    )
    _check_sqlite_sidecars(candidate)
    if resolved != candidate:
        _check_sqlite_sidecars(resolved)
    _core_validate_db_path(resolved)
    return resolved


def _validate_delimited_path(
    root: Path,
    rel_path: str,
    source: SourcePolicy | None = None,
) -> Path:
    safe_project_path(root, rel_path)
    if source is not None:
        source.resolve(rel_path)
    canonical_root = Path(root).resolve()
    _check_lexical_chain_no_symlink(canonical_root, rel_path)
    return resolve_contained_path(
        canonical_root,
        rel_path,
        max_bytes=MAX_TABULAR_FILE_BYTES,
        must_be_file=True,
    )


def _encode_cursor(payload: dict[str, Any]) -> str:
    raw = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _decode_cursor(cursor: str) -> dict[str, Any]:
    try:
        padded = cursor + "=" * (-len(cursor) % 4)
        raw = base64.urlsafe_b64decode(padded.encode("ascii"))
        obj = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError) as exc:
        raise ApiError(400, "bad_cursor", "Con trỏ phân trang không hợp lệ") from exc
    if not isinstance(obj, dict) or obj.get("v") != 1:
        raise ApiError(400, "bad_cursor", "Phiên bản con trỏ phân trang không hợp lệ")
    return obj


def _query_signature(
    norm_path: str,
    fmt: TabularFormat,
    table: str | None,
    selected_columns: Sequence[str],
    sort_by: str | None,
    sort_dir: SortDir,
    filter_column: str | None,
    filter_value: str | None,
    max_cell_bytes: int,
) -> str:
    raw = json.dumps(
        [norm_path, fmt, table, list(selected_columns), sort_by, sort_dir, filter_column, filter_value, max_cell_bytes],
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:16]


def _normalize_headers(raw_header: list[str], num_cols: int) -> list[str]:
    headers: list[str] = []
    seen: dict[str, int] = {}
    for idx in range(num_cols):
        raw = raw_header[idx] if idx < len(raw_header) else ""
        base = raw if raw.strip() else f"col_{idx + 1}"
        count = seen.get(base, 0) + 1
        seen[base] = count
        headers.append(base if count == 1 else f"{base}_{count}")
    return headers


def _column_evaluation_result(
    *,
    norm_path: str,
    fmt: TabularFormat,
    table: str | None,
    tables: list[str],
    snapshot_id: str,
    schema_columns: list[dict[str, Any]],
    readable_columns: list[str],
    byte_truncated: bool,
    total_rows: int,
    offset: int,
    limit: int,
) -> dict[str, Any]:
    return {
        "path": norm_path,
        "format": fmt,
        "table": table,
        "tables": tables,
        "snapshot_id": snapshot_id,
        "columns": schema_columns,
        "readable_columns": list(readable_columns),
        "rows": [],
        "cell_byte_lengths": {col: [] for col in readable_columns},
        "byte_truncated": byte_truncated,
        "total_rows": total_rows,
        "match_count": 0,
        "offset": offset,
        "limit": limit,
        "next_page_cursor": None,
        "continuation": None,
        "error_code": "column-evaluation",
        "error_message": "Không thể đánh giá cột được yêu cầu (cột không khả dụng, bị ẩn hoặc vượt giới hạn byte).",
    }


def _resolve_projected_columns(
    available_cols: list[str],
    hidden_set: set[str],
    requested_columns: Sequence[str] | None,
) -> tuple[list[str], bool]:
    allowed_cols = [c for c in available_cols if c not in hidden_set]
    if requested_columns is None:
        return allowed_cols, False
    if len(requested_columns) == 0:
        return allowed_cols, True
    allowed_set = set(allowed_cols)
    selected: list[str] = []
    seen: set[str] = set()
    for col in requested_columns:
        if col not in allowed_set:
            return allowed_cols, True
        if col not in seen:
            seen.add(col)
            selected.append(col)
    return selected, False


def _paginate_rows(
    candidates: list[dict[str, Any]],
    selected_columns: list[str],
    *,
    offset: int,
    limit: int,
    max_cell_bytes: int,
    max_bytes: int,
    snapshot_id: str,
    query_sig: str,
) -> tuple[list[dict[str, Any]], dict[str, list[int]], bool, str | None]:
    rows_out: list[dict[str, Any]] = []
    cell_byte_lengths: dict[str, list[int]] = {c: [] for c in selected_columns}
    any_byte_truncated = False
    used_bytes = 0
    next_offset: int | None = None

    slice_end = min(len(candidates), offset + limit)
    for idx in range(offset, slice_end):
        rec = candidates[idx]
        raw_cells: dict[str, str | int | float | bool | None] = rec["cells"]
        row_cells: dict[str, str | int | float | bool | None] = {}
        row_lengths: dict[str, int] = {}
        row_bytes = 0
        row_truncated = False

        for col in selected_columns:
            val = raw_cells.get(col)
            if isinstance(val, str):
                clipped, trunc, orig_len = _truncate_utf8(val, max_cell_bytes)
                row_cells[col] = clipped
                row_lengths[col] = orig_len
                row_bytes += _utf8_byte_len(clipped)
                if trunc:
                    row_truncated = True
            else:
                byte_len = _cell_byte_len(val)
                row_cells[col] = val
                row_lengths[col] = byte_len
                row_bytes += byte_len

        if rows_out and used_bytes + row_bytes > max_bytes:
            any_byte_truncated = True
            next_offset = idx
            break

        if not rows_out and row_bytes > max_bytes:
            any_byte_truncated = True

        used_bytes += row_bytes
        if row_truncated:
            any_byte_truncated = True

        for col in selected_columns:
            cell_byte_lengths[col].append(row_lengths[col])

        rows_out.append(
            {
                "row_id": rec["row_id"],
                "physical_line": rec["physical_line"],
                "physical_end_line": rec["physical_end_line"],
                "cells": row_cells,
            }
        )
    else:
        if slice_end < len(candidates):
            next_offset = slice_end

    next_cursor = (
        _encode_cursor({"v": 1, "snap": snapshot_id, "offset": next_offset, "q": query_sig})
        if next_offset is not None
        else None
    )
    return rows_out, cell_byte_lengths, any_byte_truncated, next_cursor


def _inspect_delimited(
    root: Path,
    norm_path: str,
    fmt: TabularFormat,
    *,
    source: SourcePolicy | None,
    columns: Sequence[str] | None,
    hidden_columns: Sequence[str] | None,
    offset: int,
    cursor: str | None,
    limit: int,
    sort_by: str | None,
    sort_dir: SortDir,
    filter_column: str | None,
    filter_value: str | None,
    max_cell_bytes: int,
    max_bytes: int,
    chunk_size: int,
) -> dict[str, Any]:
    resolved = _validate_delimited_path(root, norm_path, source)
    st = resolved.stat()
    snapshot_id = hashlib.sha256(
        f"{fmt}:{st.st_size}:{st.st_mtime_ns}:{st.st_ino}".encode()
    ).hexdigest()[:16]

    delim = "," if fmt == "csv" else "\t"
    parsed = parse_delimited_file(resolved, delim, chunk_size=chunk_size)
    if not parsed.rows:
        return {
            "path": norm_path,
            "format": fmt,
            "table": None,
            "tables": [],
            "snapshot_id": snapshot_id,
            "columns": [],
            "readable_columns": [],
            "rows": [],
            "cell_byte_lengths": {},
            "byte_truncated": False,
            "total_rows": 0,
            "match_count": 0,
            "offset": 0,
            "limit": limit,
            "next_page_cursor": None,
            "continuation": None,
        }

    headers = _normalize_headers(parsed.rows[0], parsed.columns)
    hidden_set = set(hidden_columns or ())
    selected_cols, invalid_proj = _resolve_projected_columns(headers, hidden_set, columns)
    schema_cols = [
        {
            "name": col,
            "data_type": "text",
            "readable": True,
            "redacted_reason": None,
            "max_cell_bytes": max_cell_bytes,
        }
        for col in selected_cols
    ]

    data_rows = parsed.rows[1:]
    total_rows = len(data_rows)

    if invalid_proj:
        return _column_evaluation_result(
            norm_path=norm_path,
            fmt=fmt,
            table=None,
            tables=[],
            snapshot_id=snapshot_id,
            schema_columns=schema_cols,
            readable_columns=selected_cols,
            byte_truncated=False,
            total_rows=total_rows,
            offset=offset,
            limit=limit,
        )

    effective_offset = offset
    query_sig = _query_signature(
        norm_path, fmt, None, selected_cols, sort_by, sort_dir, filter_column, filter_value, max_cell_bytes
    )
    if cursor is not None:
        cobj = _decode_cursor(cursor)
        if cobj.get("q") != query_sig:
            raise ApiError(400, "bad_cursor", "Con trỏ không khớp tham số truy vấn hiện tại")
        if cobj.get("snap") != snapshot_id:
            raise ApiError(409, "snapshot_changed", "Tệp bảng đã thay đổi giữa các trang phân trang")
        c_off = cobj.get("offset")
        if not isinstance(c_off, int) or isinstance(c_off, bool) or c_off < 0:
            raise ApiError(400, "bad_cursor", "Offset trong con trỏ không hợp lệ")
        effective_offset = c_off

    # Phát hiện cột bị cắt byte trước khi sort/filter để chặn đánh giá không đầy đủ.
    truncated_cols: set[str] = set()
    col_indices = {col: idx for idx, col in enumerate(headers) if col in selected_cols}
    for row in data_rows:
        for col, idx in col_indices.items():
            if idx < len(row) and _utf8_byte_len(row[idx]) > max_cell_bytes:
                truncated_cols.add(col)

    readable_set = set(selected_cols)
    for target_col in (filter_column, sort_by):
        if target_col is not None and (target_col not in readable_set or target_col in truncated_cols):
            return _column_evaluation_result(
                norm_path=norm_path,
                fmt=fmt,
                table=None,
                tables=[],
                snapshot_id=snapshot_id,
                schema_columns=schema_cols,
                readable_columns=selected_cols,
                byte_truncated=target_col in truncated_cols,
                total_rows=total_rows,
                offset=effective_offset,
                limit=limit,
            )

    records: list[dict[str, Any]] = []
    needle = filter_value.lower() if (filter_column is not None and filter_value is not None) else None
    for idx, row in enumerate(data_rows):
        cells: dict[str, str | None] = {
            col: (row[col_indices[col]] if col_indices[col] < len(row) else None)
            for col in selected_cols
        }
        if needle is not None and filter_column is not None:
            fval = cells.get(filter_column)
            if fval is None or needle not in fval.lower():
                continue
        records.append(
            {
                "row_idx": idx,
                "row_id": f"row:{idx + 1}",
                "physical_line": parsed.lines[idx + 1],
                "physical_end_line": parsed.end_lines[idx + 1],
                "cells": cells,
            }
        )

    if sort_by is not None:
        if sort_dir == "desc":
            non_null = [r for r in records if r["cells"].get(sort_by) is not None]
            nulls = [r for r in records if r["cells"].get(sort_by) is None]
            non_null.sort(key=lambda r: str(r["cells"][sort_by]), reverse=True)
            records = non_null + nulls
        else:
            records.sort(key=lambda r: (r["cells"].get(sort_by) is None, str(r["cells"].get(sort_by) or ""), r["row_idx"]))

    rows_out, cell_byte_lengths, any_byte_truncated, next_cursor = _paginate_rows(
        records,
        selected_cols,
        offset=effective_offset,
        limit=limit,
        max_cell_bytes=max_cell_bytes,
        max_bytes=max_bytes,
        snapshot_id=snapshot_id,
        query_sig=query_sig,
    )
    return {
        "path": norm_path,
        "format": fmt,
        "table": None,
        "tables": [],
        "snapshot_id": snapshot_id,
        "columns": schema_cols,
        "readable_columns": selected_cols,
        "rows": rows_out,
        "cell_byte_lengths": cell_byte_lengths,
        "byte_truncated": any_byte_truncated,
        "total_rows": total_rows,
        "match_count": len(records),
        "offset": effective_offset,
        "limit": limit,
        "next_page_cursor": next_cursor,
        "continuation": next_cursor,
    }


def _quote_ident(ident: str) -> str:
    return '"' + ident.replace('"', '""') + '"'


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _list_sqlite_tables(conn: sqlite3.Connection) -> dict[str, str]:
    rows = conn.execute(
        "SELECT name, sql FROM sqlite_master "
        "WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' "
        "ORDER BY name"
    ).fetchall()
    tables: dict[str, str] = {}
    for row in rows:
        name = str(row["name"])
        sql = str(row["sql"] or "")
        if sql.lstrip().upper().startswith("CREATE VIRTUAL TABLE"):
            continue
        tables[name] = sql
    return tables


def _sqlite_table_columns(conn: sqlite3.Connection, table_name: str) -> tuple[list[dict[str, Any]], list[str]]:
    q_table = _quote_ident(table_name)
    rows = conn.execute(f"PRAGMA table_info({q_table})").fetchall()
    cols: list[dict[str, Any]] = [
        {
            "name": str(r["name"]),
            "data_type": str(r["type"] or "ANY"),
            "pk": int(r["pk"] or 0),
        }
        for r in rows
    ]
    pk_cols: list[str] = [
        str(c["name"])
        for c in sorted((c for c in cols if int(c["pk"]) > 0), key=lambda c: int(c["pk"]))
    ]
    return cols, pk_cols


def _sqlite_has_rowid(conn: sqlite3.Connection, table_name: str, table_sql: str, col_names: set[str]) -> bool:
    if "WITHOUT ROWID" in table_sql.upper() or "_rowid_" in col_names:
        return False
    try:
        conn.execute(f"SELECT _rowid_ FROM {_quote_ident(table_name)} LIMIT 0").fetchall()
        return True
    except sqlite3.Error:
        return False


def _sqlite_snapshot_id(
    conn: sqlite3.Connection,
    resolved: Path,
    table_name: str,
    total_rows: int,
    has_rowid: bool,
) -> str:
    data_ver = conn.execute("PRAGMA data_version").fetchone()[0]
    st = resolved.stat()
    wal_sig = ""
    wal_path = resolved.with_name(resolved.name + "-wal")
    if wal_path.exists():
        wst = wal_path.lstat()
        wal_sig = f":{wst.st_size}:{wst.st_mtime_ns}"
    max_rowid = 0
    if has_rowid:
        row = conn.execute(f"SELECT coalesce(max(_rowid_), 0) FROM {_quote_ident(table_name)}").fetchone()
        max_rowid = int(row[0]) if row else 0
    raw = f"sqlite:{table_name}:{data_ver}:{total_rows}:{max_rowid}:{st.st_size}:{st.st_mtime_ns}{wal_sig}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def _sqlite_col_exceeds_bytes(
    conn: sqlite3.Connection,
    table_name: str,
    col_name: str,
    max_cell_bytes: int,
) -> bool:
    q_table = _quote_ident(table_name)
    q_col = _quote_ident(col_name)
    row = conn.execute(
        f"SELECT EXISTS(SELECT 1 FROM {q_table} WHERE length(CAST({q_col} AS BLOB)) > ?)",
        (max_cell_bytes,),
    ).fetchone()
    return bool(row and row[0])


def _open_readonly_sqlite(resolved: Path, deadline: float) -> sqlite3.Connection:
    # Bắt buộc dùng Path.as_uri() + ?mode=ro để vô hiệu URI injection (?/# trong tên tệp).
    uri = f"{resolved.as_uri()}?mode=ro"
    conn = connect_sqlite(uri, uri=True)
    try:
        conn.execute("PRAGMA query_only = ON")
        conn.execute("PRAGMA busy_timeout = 5000")
        conn.row_factory = sqlite3.Row
        conn.set_progress_handler(lambda: 1 if time.monotonic() > deadline else 0, 10_000)
    except BaseException:
        conn.close()
        raise
    return conn


def _sqlite_select_sql(
    selected_cols: Sequence[str],
    pk_cols: Sequence[str],
    has_rowid: bool,
    q_table: str,
    where_sql: str,
    order_sql: str,
) -> str:
    select_exprs: list[str] = []
    if has_rowid:
        select_exprs.append("_rowid_ AS __ng_rowid")
    for pk in pk_cols:
        select_exprs.append(f"{_quote_ident(pk)} AS __ng_pk_{len(select_exprs)}")
    for idx, col in enumerate(selected_cols):
        q_col = _quote_ident(col)
        select_exprs.append(f"typeof({q_col}) AS __t_{idx}")
        select_exprs.append(f"coalesce(length(CAST({q_col} AS BLOB)), 0) AS __b_{idx}")
        select_exprs.append(
            f"CASE WHEN typeof({q_col}) = 'text' AND length(CAST({q_col} AS BLOB)) > ? "
            f"THEN substr({q_col}, 1, ?) "
            f"WHEN typeof({q_col}) = 'blob' THEN NULL "
            f"ELSE {q_col} END AS __v_{idx}"
        )
    return (
        f"SELECT {', '.join(select_exprs)} FROM {q_table}{where_sql}{order_sql} "
        "LIMIT ? OFFSET ?"
    )


def _resolve_sqlite_offset(
    cursor: str | None,
    offset: int,
    snapshot_id: str,
    query_sig: str,
) -> int:
    if cursor is None:
        return offset
    cobj = _decode_cursor(cursor)
    if cobj.get("q") != query_sig:
        raise ApiError(400, "bad_cursor", "Con trỏ không khớp tham số truy vấn hiện tại")
    if cobj.get("snap") != snapshot_id:
        raise ApiError(409, "snapshot_changed", "CSDL SQLite đã thay đổi giữa các trang phân trang")
    c_off = cobj.get("offset")
    if not isinstance(c_off, int) or isinstance(c_off, bool) or c_off < 0:
        raise ApiError(400, "bad_cursor", "Offset trong con trỏ không hợp lệ")
    return c_off


def _check_sqlite_eval_columns(
    conn: sqlite3.Connection,
    chosen_table: str,
    selected_cols: list[str],
    type_by_col: dict[str, str],
    *,
    filter_column: str | None,
    sort_by: str | None,
    max_cell_bytes: int,
) -> tuple[bool, bool]:
    """Trả `(failed, byte_truncated)` nếu `filter_column`/`sort_by` vi phạm `readable_columns` hoặc bị cắt byte."""
    readable_set = set(selected_cols)
    for target_col in (filter_column, sort_by):
        if target_col is None:
            continue
        if target_col not in readable_set or type_by_col.get(target_col, "").upper() == "BLOB":
            return True, False
        if _sqlite_col_exceeds_bytes(conn, chosen_table, target_col, max_cell_bytes):
            return True, True
    return False, False


def _build_sqlite_order_sql(pk_cols: list[str], has_rowid: bool, sort_by: str | None, sort_dir: SortDir) -> str:
    tie_parts: list[str] = [f"{_quote_ident(pk)} ASC" for pk in pk_cols]
    if has_rowid and not pk_cols:
        tie_parts.append("_rowid_ ASC")
    if sort_by is not None:
        direction = "DESC" if sort_dir == "desc" else "ASC"
        order_parts = [f"{_quote_ident(sort_by)} {direction} NULLS LAST", *tie_parts]
    else:
        order_parts = tie_parts or ["1"]
    return " ORDER BY " + ", ".join(order_parts)


def _extract_sqlite_candidates(
    fetched: list[sqlite3.Row],
    selected_cols: list[str],
    pk_cols: list[str],
    has_rowid: bool,
    effective_offset: int,
) -> tuple[list[dict[str, Any]], list[dict[str, int]]]:
    candidates: list[dict[str, Any]] = []
    true_lengths_by_row: list[dict[str, int]] = []
    pk_offset = 1 if has_rowid else 0
    for row_idx, r in enumerate(fetched):
        if pk_cols:
            pk_vals = [r[f"__ng_pk_{i + pk_offset}"] for i in range(len(pk_cols))]
            row_id = "pk:" + json.dumps(pk_vals, separators=(",", ":"))
        elif has_rowid:
            row_id = f"rowid:{r['__ng_rowid']}"
        else:
            row_id = f"row:{effective_offset + row_idx + 1}"

        cells: dict[str, str | int | float | bool | None] = {}
        orig_lengths: dict[str, int] = {}
        for idx, col in enumerate(selected_cols):
            ctype = str(r[f"__t_{idx}"])
            blen = int(r[f"__b_{idx}"])
            orig_lengths[col] = blen
            if ctype == "null":
                cells[col] = None
            elif ctype == "blob":
                cells[col] = f"<BLOB {blen} bytes>"
            else:
                cells[col] = r[f"__v_{idx}"]
        candidates.append(
            {
                "row_id": row_id,
                "physical_line": None,
                "physical_end_line": None,
                "cells": cells,
            }
        )
        true_lengths_by_row.append(orig_lengths)
    return candidates, true_lengths_by_row


def _query_sqlite_table(
    conn: sqlite3.Connection,
    resolved: Path,
    norm_path: str,
    tables_map: dict[str, str],
    *,
    table: str | None,
    columns: Sequence[str] | None,
    hidden_columns: Sequence[str] | None,
    offset: int,
    cursor: str | None,
    limit: int,
    sort_by: str | None,
    sort_dir: SortDir,
    filter_column: str | None,
    filter_value: str | None,
    max_cell_bytes: int,
    max_bytes: int,
) -> dict[str, Any]:
    table_names = list(tables_map)
    chosen_table = table_names[0] if table is None else table
    if chosen_table not in tables_map:
        raise ApiError(404, "table_not_found", f"Không tìm thấy bảng hợp lệ trong CSDL: {chosen_table}")

    raw_cols, pk_cols = _sqlite_table_columns(conn, chosen_table)
    all_col_names = [c["name"] for c in raw_cols]
    type_by_col = {c["name"]: c["data_type"] for c in raw_cols}
    hidden_set = set(hidden_columns or ())
    selected_cols, invalid_proj = _resolve_projected_columns(all_col_names, hidden_set, columns)
    schema_cols = [
        {
            "name": col,
            "data_type": type_by_col[col],
            "readable": True,
            "redacted_reason": None,
            "max_cell_bytes": max_cell_bytes,
        }
        for col in selected_cols
    ]

    q_table = _quote_ident(chosen_table)
    total_rows = int(conn.execute(f"SELECT count(*) FROM {q_table}").fetchone()[0])
    has_rowid = _sqlite_has_rowid(conn, chosen_table, tables_map[chosen_table], set(all_col_names))
    snapshot_id = _sqlite_snapshot_id(conn, resolved, chosen_table, total_rows, has_rowid)

    if invalid_proj:
        return _column_evaluation_result(
            norm_path=norm_path,
            fmt="sqlite",
            table=chosen_table,
            tables=table_names,
            snapshot_id=snapshot_id,
            schema_columns=schema_cols,
            readable_columns=selected_cols,
            byte_truncated=False,
            total_rows=total_rows,
            offset=offset,
            limit=limit,
        )

    query_sig = _query_signature(
        norm_path, "sqlite", chosen_table, selected_cols, sort_by, sort_dir, filter_column, filter_value, max_cell_bytes
    )
    effective_offset = _resolve_sqlite_offset(cursor, offset, snapshot_id, query_sig)

    eval_failed, eval_truncated = _check_sqlite_eval_columns(
        conn,
        chosen_table,
        selected_cols,
        type_by_col,
        filter_column=filter_column,
        sort_by=sort_by,
        max_cell_bytes=max_cell_bytes,
    )
    if eval_failed:
        return _column_evaluation_result(
            norm_path=norm_path,
            fmt="sqlite",
            table=chosen_table,
            tables=table_names,
            snapshot_id=snapshot_id,
            schema_columns=schema_cols,
            readable_columns=selected_cols,
            byte_truncated=eval_truncated,
            total_rows=total_rows,
            offset=effective_offset,
            limit=limit,
        )

    where_sql = ""
    where_params: list[Any] = []
    if filter_column is not None and filter_value is not None:
        q_filter = _quote_ident(filter_column)
        escaped = _escape_like(filter_value.lower())
        where_sql = f" WHERE lower(CAST({q_filter} AS TEXT)) LIKE ? ESCAPE '\\'"
        where_params.append(f"%{escaped}%")

    match_count = (
        total_rows
        if not where_sql
        else int(conn.execute(f"SELECT count(*) FROM {q_table}{where_sql}", where_params).fetchone()[0])
    )
    order_sql = _build_sqlite_order_sql(pk_cols, has_rowid, sort_by, sort_dir)
    sql_rows = _sqlite_select_sql(selected_cols, pk_cols, has_rowid, q_table, where_sql, order_sql)
    cell_limit_params = [max_cell_bytes, max_cell_bytes] * len(selected_cols)
    fetched = conn.execute(sql_rows, [*cell_limit_params, *where_params, limit, effective_offset]).fetchall()

    candidates, true_lengths_by_row = _extract_sqlite_candidates(
        fetched, selected_cols, pk_cols, has_rowid, effective_offset
    )
    rows_out, cell_byte_lengths, any_byte_truncated, next_cursor = _paginate_sqlite_page(
        candidates,
        true_lengths_by_row,
        selected_cols,
        offset=effective_offset,
        total_matches=match_count,
        max_cell_bytes=max_cell_bytes,
        max_bytes=max_bytes,
        snapshot_id=snapshot_id,
        query_sig=query_sig,
    )
    return {
        "path": norm_path,
        "format": "sqlite",
        "table": chosen_table,
        "tables": table_names,
        "snapshot_id": snapshot_id,
        "columns": schema_cols,
        "readable_columns": selected_cols,
        "rows": rows_out,
        "cell_byte_lengths": cell_byte_lengths,
        "byte_truncated": any_byte_truncated,
        "total_rows": total_rows,
        "match_count": match_count,
        "offset": effective_offset,
        "limit": limit,
        "next_page_cursor": next_cursor,
        "continuation": next_cursor,
    }


def _inspect_sqlite(
    root: Path,
    norm_path: str,
    *,
    source: SourcePolicy | None,
    table: str | None,
    columns: Sequence[str] | None,
    hidden_columns: Sequence[str] | None,
    offset: int,
    cursor: str | None,
    limit: int,
    sort_by: str | None,
    sort_dir: SortDir,
    filter_column: str | None,
    filter_value: str | None,
    max_cell_bytes: int,
    max_bytes: int,
) -> dict[str, Any]:
    resolved = validate_db_path(root, norm_path, source)
    if not _SQLITE_CONCURRENCY.acquire(timeout=SQLITE_QUERY_TIMEOUT_SECONDS):
        raise ApiError(503, "db_busy", "Quá giới hạn truy vấn SQLite đồng thời; vui lòng thử lại sau")

    deadline = time.monotonic() + SQLITE_QUERY_TIMEOUT_SECONDS
    conn: sqlite3.Connection | None = None
    try:
        conn = _open_readonly_sqlite(resolved, deadline)
        tables_map = _list_sqlite_tables(conn)
        if not tables_map:
            return {
                "path": norm_path,
                "format": "sqlite",
                "table": None,
                "tables": [],
                "snapshot_id": hashlib.sha256(f"sqlite:empty:{resolved.stat().st_mtime_ns}".encode()).hexdigest()[:16],
                "columns": [],
                "readable_columns": [],
                "rows": [],
                "cell_byte_lengths": {},
                "byte_truncated": False,
                "total_rows": 0,
                "match_count": 0,
                "offset": 0,
                "limit": limit,
                "next_page_cursor": None,
                "continuation": None,
            }

        return _query_sqlite_table(
            conn,
            resolved,
            norm_path,
            tables_map,
            table=table,
            columns=columns,
            hidden_columns=hidden_columns,
            offset=offset,
            cursor=cursor,
            limit=limit,
            sort_by=sort_by,
            sort_dir=sort_dir,
            filter_column=filter_column,
            filter_value=filter_value,
            max_cell_bytes=max_cell_bytes,
            max_bytes=max_bytes,
        )
    except sqlite3.OperationalError as exc:
        msg = str(exc).lower()
        if "interrupted" in msg:
            raise ApiError(408, "query_timeout", "Truy vấn SQLite vượt quá giới hạn thời gian cho phép") from exc
        if "unsafe use" in msg:
            raise ApiError(400, "unsafe_schema", "CSDL chứa định nghĩa schema không an toàn (đã chặn)") from exc
        raise ApiError(400, "sqlite_error", "Không thể đọc CSDL SQLite chỉ đọc") from exc
    except sqlite3.DatabaseError as exc:
        raise ApiError(400, "sqlite_error", "Tệp CSDL SQLite không hợp lệ hoặc bị hỏng") from exc
    finally:
        if conn is not None:
            conn.close()
        _SQLITE_CONCURRENCY.release()


def _paginate_sqlite_page(
    candidates: list[dict[str, Any]],
    true_lengths_by_row: list[dict[str, int]],
    selected_columns: list[str],
    *,
    offset: int,
    total_matches: int,
    max_cell_bytes: int,
    max_bytes: int,
    snapshot_id: str,
    query_sig: str,
) -> tuple[list[dict[str, Any]], dict[str, list[int]], bool, str | None]:
    rows_out: list[dict[str, Any]] = []
    cell_byte_lengths: dict[str, list[int]] = {c: [] for c in selected_columns}
    any_byte_truncated = False
    used_bytes = 0
    next_offset: int | None = None

    for idx, rec in enumerate(candidates):
        orig_lengths = true_lengths_by_row[idx]
        row_cells: dict[str, str | int | float | bool | None] = {}
        row_bytes = 0
        row_truncated = False

        for col in selected_columns:
            val = rec["cells"].get(col)
            true_len = orig_lengths[col]
            if isinstance(val, str):
                clipped, trunc, _ = _truncate_utf8(val, max_cell_bytes)
                row_cells[col] = clipped
                row_bytes += _utf8_byte_len(clipped)
                if trunc or true_len > max_cell_bytes:
                    row_truncated = True
            else:
                row_cells[col] = val
                row_bytes += true_len
                if true_len > max_cell_bytes:
                    row_truncated = True

        if rows_out and used_bytes + row_bytes > max_bytes:
            any_byte_truncated = True
            next_offset = offset + idx
            break
        if not rows_out and row_bytes > max_bytes:
            any_byte_truncated = True

        used_bytes += row_bytes
        if row_truncated:
            any_byte_truncated = True

        for col in selected_columns:
            cell_byte_lengths[col].append(orig_lengths[col])

        rows_out.append(
            {
                "row_id": rec["row_id"],
                "physical_line": None,
                "physical_end_line": None,
                "cells": row_cells,
            }
        )
    else:
        if offset + len(candidates) < total_matches:
            next_offset = offset + len(candidates)

    next_cursor = (
        _encode_cursor({"v": 1, "snap": snapshot_id, "offset": next_offset, "q": query_sig})
        if next_offset is not None
        else None
    )
    return rows_out, cell_byte_lengths, any_byte_truncated, next_cursor


def inspect_tabular_file(
    root: Path,
    path: str,
    *,
    source: SourcePolicy | None = None,
    format: TabularFormat | None = None,
    table: str | None = None,
    columns: Sequence[str] | None = None,
    hidden_columns: Sequence[str] | None = None,
    offset: int = 0,
    cursor: str | None = None,
    limit: int = DEFAULT_LIMIT,
    sort_by: str | None = None,
    sort_dir: SortDir = "asc",
    filter_column: str | None = None,
    filter_value: str | None = None,
    max_cell_bytes: int = DEFAULT_MAX_CELL_BYTES,
    max_bytes: int = DEFAULT_MAX_RESPONSE_BYTES,
    chunk_size: int = DEFAULT_CHUNK_BYTES,
) -> dict[str, Any]:
    """Đọc tệp bảng (`csv`, `tsv`, `sqlite`) phân trang chỉ đọc, tuân thủ `SourcePolicy` và giới hạn byte."""
    if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
        raise ApiError(400, "bad_param", "offset phải là số nguyên >= 0")
    if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1:
        raise ApiError(400, "bad_param", "limit phải là số nguyên >= 1")
    if isinstance(max_cell_bytes, bool) or not isinstance(max_cell_bytes, int) or max_cell_bytes < 1:
        raise ApiError(400, "bad_param", "max_cell_bytes phải là số nguyên >= 1")
    if isinstance(max_bytes, bool) or not isinstance(max_bytes, int) or max_bytes < 1:
        raise ApiError(400, "bad_param", "max_bytes phải là số nguyên >= 1")
    if sort_dir not in ("asc", "desc"):
        raise ApiError(400, "bad_param", f"sort_dir không hợp lệ: {sort_dir}")

    norm_path = path.strip()
    while norm_path.startswith("./"):
        norm_path = norm_path[2:]
    safe_project_path(root, norm_path)
    fmt = detect_tabular_format(norm_path, format)
    capped_limit = min(limit, MAX_LIMIT)

    if fmt in ("csv", "tsv"):
        return _inspect_delimited(
            root,
            norm_path,
            fmt,
            source=source,
            columns=columns,
            hidden_columns=hidden_columns,
            offset=offset,
            cursor=cursor,
            limit=capped_limit,
            sort_by=sort_by,
            sort_dir=sort_dir,
            filter_column=filter_column,
            filter_value=filter_value,
            max_cell_bytes=max_cell_bytes,
            max_bytes=max_bytes,
            chunk_size=chunk_size,
        )

    return _inspect_sqlite(
        root,
        norm_path,
        source=source,
        table=table,
        columns=columns,
        hidden_columns=hidden_columns,
        offset=offset,
        cursor=cursor,
        limit=capped_limit,
        sort_by=sort_by,
        sort_dir=sort_dir,
        filter_column=filter_column,
        filter_value=filter_value,
        max_cell_bytes=max_cell_bytes,
        max_bytes=max_bytes,
    )
