"""Nạp vết chạy kiểm thử / runtime tùy chọn vào SQLite v14 (F04 / G043 E11, opt-in tường minh).

Hỗ trợ 9 định dạng theo lược đồ `vet_chay_lan` + `vet_chay_quan_sat` + `vet_chay_http_quan_sat`:
1. `nexgraph_json`: `{"calls": [...], "tests": [...]}`
2. `coverage_py`: `{"files": {"rel.py": {"executed_lines": [...], "contexts": {...}}}}`
3. `istanbul`: `{"rel.ts": {"fnMap": ..., "f": ..., "statementMap": ..., "s": ..., "l": ...}}`
4. `v8`: V8 coverage (`{"result": [...]}`) hoặc V8 CPU profile (`{"nodes": [...], "samples": [...]}`)
5. `cpu_profile`: Chrome/Node `.cpuprofile` (`{"nodes": [...], "samples": [...], "timeDeltas": [...]}`)
6. `pprof`: pprof JSON / folded stacks / protobuf profile nén gzip (giới hạn giải nén)
7. `har`: HTTP Archive 1.2 (`{"log": {"entries": [...]}}`) — loại bỏ toàn bộ header/cookie/query/body
8. `otlp`: OpenTelemetry JSON (`{"resourceSpans": [...]}`) — lọc bỏ thuộc tính nhạy cảm
9. `playwright_trace`: Playwright trace ZIP (`trace.network` / `trace.trace`) — chặn ZIP bomb/Zstd & lọc bí mật

An toàn:
- Mặc định `opt_in=False` (từ chối nếu không bật tường minh).
- Lưu vào `vet_chay_lan`, `vet_chay_quan_sat`, `vet_chay_http_quan_sat` trong 1 giao dịch `BEGIN IMMEDIATE` (không ghi đè `canh`).
- Chặn path traversal, symlink, `.env`, tệp > 32 MiB, độ sâu JSON > 64, `NaN`/`Infinity`.
- Tước bỏ đệ quy mọi trường bí mật (`token`, `secret`, `password`, `api_key`, `cookie`, `bearer`, ...).
- Bảo đảm `PRAGMA trusted_schema = OFF` trên kết nối SQLite.
"""
from __future__ import annotations

import hashlib
import json
import re
import time
import urllib.parse
import zlib
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any, Literal

from nexgraph_engine.core.paths import (
    FileTooLargeError,
    UnsafeProjectPathError,
    is_reparse_or_symlink,
    read_contained_bytes,
)
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.indexing.index.discovery import _is_blocked_sensitive
from nexgraph_engine.indexing.runtime_trace.http_adapter import (
    HttpObservation,
    RuntimeTraceParseError,
    extract_http_observations,
    is_playwright_trace_zip,
    parse_playwright_trace_zip_bytes,
    read_safe_single_json_zip,
    sanitize_har_payload,
    sanitize_playwright_dict_payload,
    summarize_observed_shapes,
)
from nexgraph_engine.storage.store.graph_store import GraphStore

MAX_TRACE_BYTES = 32 * 1024 * 1024
MAX_TRACE_DEPTH = 64
MAX_DECOMPRESSED_BYTES = 32 * 1024 * 1024
MAX_RUN_ID_LEN = 128

VALID_RUNTIME_FORMATS: tuple[str, ...] = (
    "nexgraph_json",
    "coverage_py",
    "istanbul",
    "v8",
    "cpu_profile",
    "pprof",
    "har",
    "otlp",
    "playwright_trace",
)
VALID_SIGNAL_TYPES: tuple[str, ...] = (
    "call_count",
    "line_coverage",
    "cpu_sample",
    "http_request",
    "span",
)

ADAPTER_CAPABILITIES: tuple[dict[str, Any], ...] = (
    {
        "format": "nexgraph_json",
        "supported": True,
        "signal_type": "call_count",
        "has_call_stack": True,
        "unit": "calls",
        "error_kind": None,
        "note": "Hỗ trợ đầy đủ call_count và coverage tests theo dòng.",
    },
    {
        "format": "coverage_py",
        "supported": True,
        "signal_type": "line_coverage",
        "has_call_stack": False,
        "unit": "lines",
        "error_kind": None,
        "note": "Chỉ ghi phủ dòng/ngữ cảnh kiểm thử; không suy thành số lần gọi.",
    },
    {
        "format": "istanbul",
        "supported": True,
        "signal_type": "line_coverage",
        "has_call_stack": False,
        "unit": "lines",
        "error_kind": None,
        "note": "Phủ dòng/statement/hàm JS/TS; không tự suy cạnh gọi.",
    },
    {
        "format": "v8",
        "supported": True,
        "signal_type": "cpu_sample",
        "has_call_stack": True,
        "unit": "samples",
        "error_kind": None,
        "note": "Hỗ trợ V8 CPU profile (samples) và V8 coverage (ranges).",
    },
    {
        "format": "cpu_profile",
        "supported": True,
        "signal_type": "cpu_sample",
        "has_call_stack": True,
        "unit": "samples",
        "error_kind": None,
        "note": "Đo mẫu CPU theo callFrame; đơn vị là samples, không quy đổi thành calls.",
    },
    {
        "format": "pprof",
        "supported": True,
        "signal_type": "cpu_sample",
        "has_call_stack": True,
        "unit": "samples",
        "error_kind": None,
        "note": "Hỗ trợ pprof JSON, folded stacks và pprof protobuf nén gzip.",
    },
    {
        "format": "har",
        "supported": True,
        "signal_type": "http_request",
        "has_call_stack": False,
        "unit": "requests",
        "error_kind": None,
        "note": "Chỉ đọc method, path chuẩn hoá và status; loại sạch header/cookie/query/body.",
    },
    {
        "format": "otlp",
        "supported": True,
        "signal_type": "span",
        "has_call_stack": True,
        "unit": "spans",
        "error_kind": None,
        "note": "Đọc span và thuộc tính code.*/http.route đã lọc bỏ bí mật.",
    },
    {
        "format": "playwright_trace",
        "supported": True,
        "signal_type": "http_request",
        "has_call_stack": False,
        "unit": "requests",
        "error_kind": None,
        "note": "Đọc trace.network/trace.trace từ Playwright trace ZIP; chặn ZIP bomb/Zstd và lọc sạch bí mật.",
    },
)

_ENV_BLOCK_RE = re.compile(r"(?:^|/)\.env(?:\.|$)|(?:^|/)\.git(?:/|$)", re.IGNORECASE)
_COMMIT_SHA_RE = re.compile(r"^[0-9a-fA-F]{40,64}$")
_FOLDED_STACK_LINE_RE = re.compile(r"^(.+?)\s+(\d+(?:\.\d+)?)\s*$")
_SECRET_KEY_MARKERS = (
    "token",
    "secret",
    "password",
    "passwd",
    "pwd",
    "apikey",
    "api_key",
    "api-key",
    "authorization",
    "cookie",
    "set-cookie",
    "credential",
    "private_key",
    "privatekey",
    "access_key",
    "accesskey",
    "bearer",
    "x-api-key",
)


class RuntimeTraceOptInError(ValueError):
    """Nhập runtime trace khi chưa bật tường minh (opt-in)."""


@dataclass
class _ObservationSpec:
    source_pk: int | None
    target_pk: int | None
    file_pk: int | None
    line: int | None
    col: int | None
    signal_type: str
    unit: str
    count: float
    source_id: str | None = None
    target_id: str | None = None
    file_rel: str | None = None


@dataclass
class _StoreLookup:
    by_qname: dict[str, tuple[int, str, int, int, str, int | None]]
    by_file: dict[str, list[tuple[int, str, str, int, int]]]
    file_nodes: dict[str, tuple[int, str]]
    file_pks: dict[str, int]
    routes: list[tuple[int, str, str, str, int | None, int | None]]


def _is_secret_key(key: object) -> bool:
    lowered = str(key).strip().lower()
    return any(marker in lowered for marker in _SECRET_KEY_MARKERS)


def _strip_secret_fields(value: Any) -> Any:
    """Bỏ đệ quy mọi trường có tên giống bí mật (kể cả cặp name/key-value của HAR/OTLP)."""
    if isinstance(value, dict):
        pair_key = value.get("name") if "name" in value else value.get("key")
        if pair_key is not None and _is_secret_key(pair_key):
            return {
                k: ("[REDACTED]" if k in ("value", "stringValue", "bytesValue") else _strip_secret_fields(v))
                for k, v in value.items()
                if not _is_secret_key(k) and k not in ("value", "stringValue", "bytesValue")
            }
        return {key: _strip_secret_fields(item) for key, item in value.items() if not _is_secret_key(key)}
    if isinstance(value, list):
        return [_strip_secret_fields(item) for item in value]
    return value


def _check_depth_and_numbers(value: Any, depth: int = 1) -> None:
    """Chặn JSON lồng quá sâu và NaN/Infinity (không đệ quy để tránh RecursionError)."""
    stack: list[tuple[Any, int]] = [(value, depth)]
    while stack:
        current, level = stack.pop()
        if level > MAX_TRACE_DEPTH:
            raise ValueError(f"Dữ liệu runtime trace lồng quá {MAX_TRACE_DEPTH} cấp")
        if isinstance(current, dict):
            stack.extend((item, level + 1) for item in current.values())
        elif isinstance(current, list):
            stack.extend((item, level + 1) for item in current)
        elif isinstance(current, float) and (current != current or current in (float("inf"), float("-inf"))):
            raise ValueError("Dữ liệu runtime trace chứa số không hợp lệ (NaN/Infinity)")


def _reject_json_constant(token: str) -> Any:
    raise ValueError(f"Dữ liệu runtime trace chứa hằng JSON không hợp lệ: {token}")


def _is_sensitive_rel(rel: str) -> bool:
    return _is_blocked_sensitive(rel, "")


def _resolve_trace_path(root: Path, raw: str | Path) -> Path:
    """Chỉ nhận tệp nằm trong root sau khi resolve; từ chối symlink/junction, thoát biên và tệp nhạy cảm."""
    root_resolved = root.resolve()
    candidate = Path(raw)
    if not candidate.is_absolute():
        cursor = root_resolved
        for part in candidate.parts:
            if part in ("", "."):
                continue
            if part == "..":
                cursor = cursor.parent
                continue
            cursor = cursor / part
            if is_reparse_or_symlink(cursor):
                raise ValueError("Từ chối runtime trace đi qua symlink/junction")
        candidate = root_resolved / candidate
    else:
        for base in (root_resolved, Path(root)):
            try:
                raw_rel = candidate.relative_to(base)
            except ValueError:
                continue
            cursor = base
            for part in raw_rel.parts:
                if part in ("", "."):
                    continue
                if part == "..":
                    cursor = cursor.parent
                    continue
                cursor = cursor / part
                if is_reparse_or_symlink(cursor):
                    raise ValueError("Từ chối runtime trace đi qua symlink/junction")
            break
    if is_reparse_or_symlink(candidate):
        raise ValueError("Từ chối tệp runtime trace là symlink/junction")
    try:
        resolved = candidate.resolve(strict=True)
    except FileNotFoundError as exc:
        raise ValueError("Tệp runtime trace không tồn tại hoặc không hợp lệ") from exc
    except (OSError, RuntimeError) as exc:
        raise ValueError("Đường dẫn tệp runtime trace không hợp lệ") from exc
    if not resolved.is_relative_to(root_resolved):
        raise ValueError("Tệp runtime trace nằm ngoài gốc dự án")
    rel_parts = resolved.relative_to(root_resolved).parts
    if not rel_parts:
        raise ValueError("Đường dẫn tệp runtime trace không hợp lệ")
    current = root_resolved
    for part in rel_parts:
        current = current / part
        if is_reparse_or_symlink(current):
            raise ValueError("Từ chối runtime trace đi qua symlink/junction")
    rel_posix = resolved.relative_to(root_resolved).as_posix()
    if _ENV_BLOCK_RE.search(rel_posix) or _is_sensitive_rel(rel_posix):
        raise ValueError("Từ chối nạp runtime trace từ tệp nhạy cảm")
    return resolved


def _norm_rel(raw_path: str, root: Path) -> str | None:
    if not raw_path or "\x00" in raw_path:
        return None
    cleaned = raw_path.replace("\\", "/").strip()
    if cleaned.lower().startswith("file://"):
        parsed = urllib.parse.urlparse(cleaned)
        cleaned = urllib.parse.unquote(parsed.path or "")
        if len(cleaned) >= 3 and cleaned[0] == "/" and cleaned[2] == ":":
            cleaned = cleaned[1:]
    p = Path(cleaned)
    if p.is_absolute() or PurePosixPath(cleaned).is_absolute() or PureWindowsPath(cleaned).drive:
        try:
            rel = p.resolve().relative_to(root.resolve()).as_posix()
        except (OSError, ValueError):
            return None
    else:
        parts: list[str] = []
        for part in cleaned.split("/"):
            if not part or part == ".":
                continue
            if part == "..":
                return None
            parts.append(part)
        rel = "/".join(parts)
    if not rel or _ENV_BLOCK_RE.search(rel) or _is_sensitive_rel(rel):
        return None
    return rel


def _classify_json_decode_error(exc: json.JSONDecodeError, text: str) -> RuntimeTraceParseError:
    msg = exc.msg.lower()
    near_eof = exc.pos >= max(0, len(text.rstrip()) - 1)
    if near_eof or "unterminated" in msg or "expecting" in msg and exc.pos >= len(text) - 2:
        return RuntimeTraceParseError(
            f"Tệp runtime trace JSON bị cắt cụt (truncated): {exc.msg}",
            error_kind="truncated",
        )
    return RuntimeTraceParseError(
        f"Tệp runtime trace không phải JSON hợp lệ: {exc.msg}",
        error_kind="unrecognized",
    )


def _decompress_bytes(raw_bytes: bytes) -> bytes:
    """Giải nén gzip hoặc zip có giới hạn trần bộ nhớ và phân loại `truncated` vs `unrecognized`."""
    if raw_bytes.startswith(b"\x1f\x8b"):
        decomp = zlib.decompressobj(16 + zlib.MAX_WBITS)
        out = bytearray()
        idx = 0
        chunk_size = 64 * 1024
        try:
            while idx < len(raw_bytes):
                piece = decomp.decompress(raw_bytes[idx : idx + chunk_size], MAX_DECOMPRESSED_BYTES - len(out) + 1)
                out.extend(piece)
                if len(out) > MAX_DECOMPRESSED_BYTES:
                    raise RuntimeTraceParseError(
                        "Dữ liệu gzip vượt quá giới hạn giải nén 32 MiB",
                        error_kind="truncated",
                    )
                idx += chunk_size
            tail = decomp.flush()
            if len(out) + len(tail) > MAX_DECOMPRESSED_BYTES:
                raise RuntimeTraceParseError(
                    "Dữ liệu gzip vượt quá giới hạn giải nén 32 MiB",
                    error_kind="truncated",
                )
            out.extend(tail)
            if not decomp.eof:
                raise RuntimeTraceParseError("Luồng gzip bị cắt cụt (thiếu footer CRC/EOF)", error_kind="truncated")
        except zlib.error as exc:
            msg = str(exc).lower()
            kind: Literal["unrecognized", "truncated"] = (
                "truncated" if ("incomplete" in msg or "truncated" in msg or "unexpected end" in msg) else "unrecognized"
            )
            raise RuntimeTraceParseError(f"Lỗi giải nén gzip: {exc}", error_kind=kind) from exc
        return bytes(out)

    if raw_bytes.startswith(b"PK\x03\x04") or raw_bytes.startswith(b"PK\x05\x06"):
        return read_safe_single_json_zip(raw_bytes)
    return raw_bytes


def _load_trace_payload(root: Path, trace: Path | str | dict[str, Any]) -> dict[str, Any]:
    if isinstance(trace, dict):
        data: Any = trace
    elif not isinstance(trace, (str, Path)):
        raise ValueError("Dữ liệu runtime trace phải là JSON object hoặc đường dẫn tệp")
    else:
        path = _resolve_trace_path(root, trace)
        try:
            _, raw_bytes = read_contained_bytes(root, path, max_bytes=MAX_TRACE_BYTES)
        except (FileTooLargeError, UnsafeProjectPathError) as exc:
            raise ValueError(f"Tệp runtime trace vượt quá giới hạn {MAX_TRACE_BYTES // (1024 * 1024)} MB hoặc không an toàn") from exc
        raw_bytes = _decompress_bytes(raw_bytes)
        try:
            text = raw_bytes.decode("utf-8-sig")
        except UnicodeDecodeError as exc:
            raise RuntimeTraceParseError("Tệp runtime trace không phải UTF-8/JSON hợp lệ", error_kind="unrecognized") from exc
        try:
            data = json.loads(text, parse_constant=_reject_json_constant)
        except RecursionError as exc:
            raise ValueError("Dữ liệu runtime trace lồng quá sâu") from exc
        except json.JSONDecodeError as exc:
            raise _classify_json_decode_error(exc, text) from exc
    _check_depth_and_numbers(data)
    if not isinstance(data, dict):
        raise ValueError("Dữ liệu runtime trace phải là JSON object")
    if len(json.dumps(data, ensure_ascii=False).encode("utf-8")) > MAX_TRACE_BYTES:
        raise ValueError(f"Dữ liệu runtime trace vượt quá giới hạn {MAX_TRACE_BYTES // (1024 * 1024)} MB")
    stripped = _strip_secret_fields(data)
    if isinstance(stripped.get("log"), dict) and isinstance(stripped["log"].get("entries"), list):
        return sanitize_har_payload(stripped)
    return stripped


def _read_varint(buf: bytes, pos: int) -> tuple[int, int]:
    shift = 0
    val = 0
    while pos < len(buf):
        b = buf[pos]
        pos += 1
        val |= (b & 0x7F) << shift
        if not (b & 0x80):
            return val, pos
        shift += 7
        if shift > 63:
            raise RuntimeTraceParseError("Protobuf varint không hợp lệ", error_kind="unrecognized")
    raise RuntimeTraceParseError("Protobuf stream bị cắt cụt (truncated varint)", error_kind="truncated")


def _iter_proto_fields(buf: bytes) -> list[tuple[int, int, Any]]:
    pos = 0
    fields: list[tuple[int, int, Any]] = []
    while pos < len(buf):
        tag, pos = _read_varint(buf, pos)
        field_num = tag >> 3
        wire_type = tag & 0x07
        if field_num == 0:
            raise RuntimeTraceParseError("Protobuf field number = 0 không hợp lệ", error_kind="unrecognized")
        if wire_type == 0:
            val, pos = _read_varint(buf, pos)
            fields.append((field_num, wire_type, val))
        elif wire_type == 1:
            if pos + 8 > len(buf):
                raise RuntimeTraceParseError("Protobuf fixed64 bị cắt cụt", error_kind="truncated")
            fields.append((field_num, wire_type, buf[pos : pos + 8]))
            pos += 8
        elif wire_type == 2:
            length, pos = _read_varint(buf, pos)
            if pos + length > len(buf):
                raise RuntimeTraceParseError("Protobuf length-delimited bị cắt cụt", error_kind="truncated")
            fields.append((field_num, wire_type, buf[pos : pos + length]))
            pos += length
        elif wire_type == 5:
            if pos + 4 > len(buf):
                raise RuntimeTraceParseError("Protobuf fixed32 bị cắt cụt", error_kind="truncated")
            fields.append((field_num, wire_type, buf[pos : pos + 4]))
            pos += 4
        else:
            raise RuntimeTraceParseError(f"Protobuf wire_type {wire_type} không hợp lệ", error_kind="unrecognized")
    return fields


def _parse_pprof_function(val: bytes) -> tuple[int, dict[str, int]]:
    fn_id = 0
    name_idx = 0
    file_idx = 0
    for sf, sw, sv in _iter_proto_fields(val):
        if sf == 1 and sw == 0:
            fn_id = int(sv)
        elif sf == 2 and sw == 0:
            name_idx = int(sv)
        elif sf == 4 and sw == 0:
            file_idx = int(sv)
    return fn_id, {"name_idx": name_idx, "file_idx": file_idx}


def _parse_pprof_location(val: bytes) -> tuple[int, dict[str, list[tuple[int, int]]]]:
    loc_id = 0
    lines: list[tuple[int, int]] = []
    for sf, sw, sv in _iter_proto_fields(val):
        if sf == 1 and sw == 0:
            loc_id = int(sv)
        elif sf == 4 and sw == 2:
            fn_id = 0
            ln = 0
            for lf, lw, lw_val in _iter_proto_fields(sv):
                if lf == 1 and lw == 0:
                    fn_id = int(lw_val)
                elif lf == 2 and lw == 0:
                    ln = int(lw_val)
            lines.append((fn_id, ln))
    return loc_id, {"lines": lines}


def _decode_packed_varints(sv: bytes) -> list[int]:
    out: list[int] = []
    p = 0
    while p < len(sv):
        v, p = _read_varint(sv, p)
        out.append(v)
    return out


def _parse_pprof_sample(
    sb: bytes,
    locations: dict[int, dict[str, list[tuple[int, int]]]],
    functions: dict[int, dict[str, int]],
    strings: list[str],
) -> dict[str, Any]:
    loc_ids: list[int] = []
    values: list[int] = []
    for sf, sw, sv in _iter_proto_fields(sb):
        if sf == 1:
            loc_ids.extend([int(sv)] if sw == 0 else _decode_packed_varints(sv) if sw == 2 else [])
        elif sf == 2:
            values.extend([int(sv)] if sw == 0 else _decode_packed_varints(sv) if sw == 2 else [])
    frames: list[dict[str, Any]] = []
    for lid in loc_ids:
        loc = locations.get(lid)
        if not loc:
            continue
        for fn_id, ln in loc["lines"]:
            fn = functions.get(fn_id, {})
            n_idx = int(fn.get("name_idx", 0))
            f_idx = int(fn.get("file_idx", 0))
            frames.append({
                "function": strings[n_idx] if 0 <= n_idx < len(strings) else "",
                "file": strings[f_idx] if 0 <= f_idx < len(strings) else "",
                "line": ln if ln > 0 else None,
            })
    count_val = float(values[0]) if values else 1.0
    return {"frames": frames, "value": max(0.0, count_val)}


def _decode_pprof_protobuf(raw_bytes: bytes) -> dict[str, Any]:
    """Giải mã pprof Profile protobuf tối giản thành dict chuẩn cho collector."""
    if not raw_bytes:
        raise RuntimeTraceParseError("Tệp pprof rỗng (truncated)", error_kind="truncated")
    strings: list[str] = []
    functions: dict[int, dict[str, int]] = {}
    locations: dict[int, dict[str, list[tuple[int, int]]]] = {}
    raw_samples: list[bytes] = []

    for fnum, wtype, val in _iter_proto_fields(raw_bytes):
        if fnum == 6 and wtype == 2:
            strings.append(val.decode("utf-8", errors="replace"))
        elif fnum == 5 and wtype == 2:
            fn_id, fn_data = _parse_pprof_function(val)
            if fn_id:
                functions[fn_id] = fn_data
        elif fnum == 4 and wtype == 2:
            loc_id, loc_data = _parse_pprof_location(val)
            if loc_id:
                locations[loc_id] = loc_data
        elif fnum == 2 and wtype == 2:
            raw_samples.append(val)

    if not raw_samples and not locations and not strings:
        raise RuntimeTraceParseError("Không nhận dạng được cấu trúc pprof protobuf", error_kind="unrecognized")

    samples_out = [_parse_pprof_sample(sb, locations, functions, strings) for sb in raw_samples]
    return {"_pprof_decoded": True, "samples": samples_out}


def _parse_folded_pprof_text(text: str) -> dict[str, Any] | None:
    lines = [ln.strip() for ln in text.splitlines() if ln.strip() and not ln.strip().startswith("#")]
    if not lines:
        return None
    samples: list[dict[str, Any]] = []
    for ln in lines:
        m = _FOLDED_STACK_LINE_RE.match(ln)
        if not m:
            return None
        stack_str, count_str = m.group(1), m.group(2)
        frames = [{"function": part.strip(), "file": None, "line": None} for part in stack_str.split(";") if part.strip()]
        if not frames:
            return None
        samples.append({"frames": frames, "value": float(count_str)})
    return {"_pprof_decoded": True, "samples": samples}


def _load_trace_source(
    root: Path,
    trace: Path | str | dict[str, Any],
    *,
    format_hint: str | None = None,
) -> tuple[dict[str, Any], str]:
    """Đọc nguồn trace (dict hoặc tệp có kiểm bảo mật) và trả `(payload, source_fingerprint)`."""
    if format_hint is not None and format_hint not in VALID_RUNTIME_FORMATS:
        raise RuntimeTraceParseError(f"Định dạng runtime trace không được hỗ trợ: {format_hint}", error_kind="unrecognized")

    if isinstance(trace, dict):
        payload = _load_trace_payload(root, trace)
        if format_hint == "playwright_trace":
            payload = sanitize_playwright_dict_payload(payload)
        canon = json.dumps(payload, sort_keys=True, ensure_ascii=False).encode("utf-8")
        return payload, hashlib.sha256(canon).hexdigest()

    if not isinstance(trace, (str, Path)):
        raise ValueError("Dữ liệu runtime trace phải là JSON object hoặc đường dẫn tệp")

    path = _resolve_trace_path(root, trace)
    try:
        _, raw_bytes = read_contained_bytes(root, path, max_bytes=MAX_TRACE_BYTES)
    except (FileTooLargeError, UnsafeProjectPathError) as exc:
        raise ValueError(f"Tệp runtime trace vượt quá giới hạn {MAX_TRACE_BYTES // (1024 * 1024)} MB hoặc không an toàn") from exc

    fingerprint = hashlib.sha256(raw_bytes).hexdigest()
    if format_hint == "playwright_trace" or (format_hint is None and is_playwright_trace_zip(raw_bytes)):
        return parse_playwright_trace_zip_bytes(raw_bytes), fingerprint

    decompressed = _decompress_bytes(raw_bytes)
    if not decompressed:
        raise RuntimeTraceParseError("Tệp runtime trace rỗng (truncated)", error_kind="truncated")

    # Thử JSON trước nếu có dấu hiệu JSON (bóc UTF-8 BOM nếu có)
    no_bom = decompressed[3:] if decompressed.startswith(b"\xef\xbb\xbf") else decompressed
    stripped_bytes = no_bom.lstrip()
    if stripped_bytes.startswith(b"{"):
        try:
            text = decompressed.decode("utf-8-sig")
        except UnicodeDecodeError as exc:
            raise RuntimeTraceParseError("Tệp runtime trace không phải UTF-8 hợp lệ", error_kind="unrecognized") from exc
        try:
            data = json.loads(text, parse_constant=_reject_json_constant)
        except RecursionError as exc:
            raise ValueError("Dữ liệu runtime trace lồng quá sâu") from exc
        except json.JSONDecodeError as exc:
            raise _classify_json_decode_error(exc, text) from exc
        _check_depth_and_numbers(data)
        if not isinstance(data, dict):
            raise RuntimeTraceParseError("Dữ liệu runtime trace phải là JSON object", error_kind="unrecognized")
        stripped = _strip_secret_fields(data)
        if isinstance(stripped.get("log"), dict) and isinstance(stripped["log"].get("entries"), list):
            return sanitize_har_payload(stripped), fingerprint
        return stripped, fingerprint

    if format_hint == "pprof" or path.suffix.lower() in (".pb", ".pprof", ".folded", ".gz"):
        # Thử folded text trước nếu decode UTF-8 sạch
        try:
            text = decompressed.decode("utf-8")
        except UnicodeDecodeError:
            text = ""
        if text:
            folded = _parse_folded_pprof_text(text)
            if folded is not None:
                return _strip_secret_fields(folded), fingerprint
        if format_hint == "pprof" or raw_bytes.startswith(b"\x1f\x8b") or path.suffix.lower() in (".pb", ".pprof"):
            return _strip_secret_fields(_decode_pprof_protobuf(decompressed)), fingerprint

    raise RuntimeTraceParseError(
        "Không nhận dạng được định dạng tệp runtime trace",
        error_kind="unrecognized",
    )


def _looks_like_istanbul(payload: dict[str, Any]) -> bool:
    for val in payload.values():
        if isinstance(val, dict) and any(k in val for k in ("statementMap", "fnMap", "branchMap", "s", "f", "l")):
            return True
    return False


def detect_trace_format(payload: dict[str, Any], format_hint: str | None = None) -> str:
    """Xác định định dạng trong 9 adapter được hỗ trợ hoặc báo `unrecognized`."""
    if format_hint is not None:
        if format_hint not in VALID_RUNTIME_FORMATS:
            raise RuntimeTraceParseError(f"Định dạng không hỗ trợ: {format_hint}", error_kind="unrecognized")
        if format_hint == "playwright_trace" and not payload.get("_playwright_trace_decoded"):
            raise RuntimeTraceParseError("Payload không phải định dạng playwright_trace hợp lệ", error_kind="unrecognized")
        return format_hint
    if payload.get("_playwright_trace_decoded"):
        return "playwright_trace"
    if payload.get("_pprof_decoded") or ("samples" in payload and "locations" in payload and "functions" in payload):
        return "pprof"
    if "resourceSpans" in payload:
        return "otlp"
    if isinstance(payload.get("log"), dict) and isinstance(payload["log"].get("entries"), list):
        return "har"
    if isinstance(payload.get("result"), list):
        return "v8"
    if isinstance(payload.get("nodes"), list) and isinstance(payload.get("samples"), list):
        return "cpu_profile"
    if isinstance(payload.get("files"), dict):
        return "coverage_py"
    if "calls" in payload or "tests" in payload:
        return "nexgraph_json"
    if _looks_like_istanbul(payload):
        return "istanbul"
    raise RuntimeTraceParseError(
        "Payload runtime trace không khớp định dạng nào trong 8 adapter được hỗ trợ",
        error_kind="unrecognized",
    )


def _ensure_safe_sqlite(store: GraphStore) -> None:
    store.conn.execute("PRAGMA trusted_schema = OFF")
    if not store.conn.in_transaction:
        store.conn.execute("PRAGMA foreign_keys = ON")


def _build_lookup(store: GraphStore) -> _StoreLookup:
    by_qname: dict[str, tuple[int, str, int, int, str, int | None]] = {}
    by_file: dict[str, list[tuple[int, str, str, int, int]]] = {}
    file_nodes: dict[str, tuple[int, str]] = {}
    file_pks: dict[str, int] = {}
    routes: list[tuple[int, str, str, str, int | None, int | None]] = []

    for r in store.conn.execute("SELECT ma_tep, duong_dan_tuong_doi FROM tep"):
        rel = str(r[1])
        if not (_ENV_BLOCK_RE.search(rel) or _is_sensitive_rel(rel)):
            file_pks[rel] = int(r[0])

    rows = store.conn.execute(
        "SELECT n.ma_nut, n.id_nut, n.loai_nut, n.nhan, n.ten_day_du, n.dong_bat_dau, n.dong_ket_thuc,"
        " n.ma_tep, t.duong_dan_tuong_doi"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.duong_dan_tuong_doi NOT LIKE '%://%' AND t.duong_dan_tuong_doi != '<external>'"
        " ORDER BY n.id_nut"
    ).fetchall()

    for r in rows:
        pk = int(r[0])
        nid, kind, label, qname, start, end, fpk, rel = (
            str(r[1]),
            str(r[2]),
            str(r[3]),
            str(r[4]),
            r[5],
            r[6],
            int(r[7]) if r[7] is not None else None,
            str(r[8]),
        )
        if _ENV_BLOCK_RE.search(rel) or _is_sensitive_rel(rel):
            continue
        if kind == NodeKind.FILE.value:
            file_nodes[rel] = (pk, nid)
            continue
        s = int(start) if start is not None else 1
        e = int(end) if end is not None else s
        info = (pk, nid, s, e, rel, fpk)
        by_qname[qname] = info
        clean = label.removesuffix("()")
        by_qname.setdefault(f"{rel}::{clean}", info)
        by_qname.setdefault(clean, info)
        by_file.setdefault(rel, []).append((pk, nid, clean, s, e))
        if kind == NodeKind.ROUTE.value:
            routes.append((pk, nid, label, qname, fpk, s))

    for syms in by_file.values():
        syms.sort(key=lambda item: (item[4] - item[3], item[3], item[1]))

    return _StoreLookup(by_qname=by_qname, by_file=by_file, file_nodes=file_nodes, file_pks=file_pks, routes=routes)


def _make_node_resolver(
    lookup: _StoreLookup,
    root: Path,
) -> Callable[[str], tuple[int, str, int, int, str, int | None] | None]:
    def _resolve(key: str) -> tuple[int, str, int, int, str, int | None] | None:
        if not key or not key.strip():
            return None
        clean_key = key.strip()
        hit = lookup.by_qname.get(clean_key)
        if hit is not None:
            return hit
        if "::" in clean_key:
            raw_rel, sym = clean_key.split("::", 1)
            rel = _norm_rel(raw_rel, root)
            if rel is None:
                return None
            sym_clean = sym.removesuffix("()")
            hit2 = lookup.by_qname.get(f"{rel}::{sym_clean}")
            if hit2 is not None:
                return hit2
            for pk, nid, clean, s, e in lookup.by_file.get(rel, []):
                if clean == sym_clean:
                    return pk, nid, s, e, rel, lookup.file_pks.get(rel)
        return None

    return _resolve


def _symbols_at_lines(
    syms: list[tuple[int, str, str, int, int]],
    lines: list[int],
) -> list[tuple[int, str, int]]:
    hits: dict[str, tuple[int, int]] = {}
    for ln in lines:
        if not isinstance(ln, int) or isinstance(ln, bool) or ln <= 0:
            continue
        for pk, nid, _clean, s, e in syms:
            if s <= ln <= e:
                hits.setdefault(nid, (pk, ln))
                break
    return [(pk, nid, ln) for nid, (pk, ln) in sorted(hits.items())]


def _enclosing_at_line(
    syms: list[tuple[int, str, str, int, int]],
    line: int | None,
) -> tuple[int, str] | None:
    if line is None or line < 1:
        return None
    for pk, nid, _clean, s, e in syms:
        if s <= line <= e:
            return pk, nid
    return None


def _positive_count(raw: Any, default: float = 1.0) -> float:
    if raw is None or isinstance(raw, bool):
        return default
    if isinstance(raw, (int, float)) and raw >= 0:
        return float(raw)
    return default


def _collect_nexgraph_covered_lines(
    cov_lines: Any,
    test_pk: int,
    test_id: str,
    root: Path,
    lookup: _StoreLookup,
    observations: list[_ObservationSpec],
    skipped_items: list[dict[str, str]],
) -> int:
    if not isinstance(cov_lines, dict):
        return 0
    skipped_blocked = 0
    for raw_f, lines in cov_lines.items():
        rel = _norm_rel(str(raw_f), root)
        if rel is None:
            skipped_blocked += 1
            skipped_items.append({"reason": "blocked_path"})
            continue
        if not isinstance(lines, list):
            continue
        fpk = lookup.file_pks.get(rel)
        hits = _symbols_at_lines(lookup.by_file.get(rel, []), lines)
        hit_lines = {ln for _, _, ln in hits}
        for target_pk, target_id, ev_line in hits:
            if target_pk != test_pk:
                observations.append(
                    _ObservationSpec(
                        source_pk=target_pk,
                        target_pk=test_pk,
                        file_pk=fpk,
                        line=ev_line,
                        col=None,
                        signal_type="line_coverage",
                        unit="lines",
                        count=1.0,
                        source_id=target_id,
                        target_id=test_id,
                        file_rel=rel,
                    )
                )
        for ln in lines:
            if isinstance(ln, int) and not isinstance(ln, bool) and ln >= 1 and ln not in hit_lines and fpk is not None:
                observations.append(
                    _ObservationSpec(
                        source_pk=None,
                        target_pk=test_pk,
                        file_pk=fpk,
                        line=ln,
                        col=None,
                        signal_type="line_coverage",
                        unit="lines",
                        count=1.0,
                        target_id=test_id,
                        file_rel=rel,
                    )
                )
    return skipped_blocked


def _collect_nexgraph_calls(
    raw_calls: Any,
    root: Path,
    resolve_node: Callable[[str], tuple[int, str, int, int, str, int | None] | None],
    observations: list[_ObservationSpec],
    skipped_items: list[dict[str, str]],
) -> tuple[int, int]:
    if not isinstance(raw_calls, list):
        return 0, 0
    matched_calls = 0
    skipped_blocked = 0
    for item in raw_calls:
        if not isinstance(item, dict):
            continue
        raw_caller = str(item.get("caller") or "")
        raw_callee = str(item.get("callee") or "")
        caller = resolve_node(raw_caller)
        callee = resolve_node(raw_callee)
        if caller is None or callee is None or caller[0] == callee[0]:
            if ("::" in raw_caller and _norm_rel(raw_caller.split("::", 1)[0], root) is None) or (
                "::" in raw_callee and _norm_rel(raw_callee.split("::", 1)[0], root) is None
            ):
                skipped_blocked += 1
                skipped_items.append({"reason": "blocked_path"})
            continue
        req_line = item.get("line")
        ev_line = req_line if isinstance(req_line, int) and not isinstance(req_line, bool) and req_line >= 1 else caller[2]
        req_col = item.get("col")
        ev_col = req_col if isinstance(req_col, int) and not isinstance(req_col, bool) and req_col >= 0 else None
        cnt = _positive_count(item.get("count"), 1.0)
        observations.append(
            _ObservationSpec(
                source_pk=caller[0],
                target_pk=callee[0],
                file_pk=caller[5],
                line=ev_line,
                col=ev_col,
                signal_type="call_count",
                unit="calls",
                count=cnt,
                source_id=caller[1],
                target_id=callee[1],
                file_rel=caller[4],
            )
        )
        matched_calls += int(cnt) if cnt >= 1 else 1
    return matched_calls, skipped_blocked


def _collect_nexgraph_json(
    payload: dict[str, Any],
    root: Path,
    lookup: _StoreLookup,
    resolve_node: Callable[[str], tuple[int, str, int, int, str, int | None] | None],
    observations: list[_ObservationSpec],
    skipped_items: list[dict[str, str]],
) -> tuple[int, int, int]:
    matched_tests = 0
    skipped_blocked = 0

    raw_tests = payload.get("tests")
    if isinstance(raw_tests, list):
        for item in raw_tests:
            if not isinstance(item, dict):
                continue
            raw_tf = item.get("test_file")
            test_file = _norm_rel(str(raw_tf or ""), root) if raw_tf else None
            test_name = str(item.get("test_name") or "").strip()
            test_node = resolve_node(test_name) if test_name else None
            if test_node is None and test_file and test_name:
                test_node = resolve_node(f"{test_file}::{test_name}")
            if test_node is None and test_file and test_file in lookup.file_nodes:
                fpk = lookup.file_pks.get(test_file)
                fn_pk, fn_id = lookup.file_nodes[test_file]
                test_node = (fn_pk, fn_id, 1, 1, test_file, fpk)
            if test_node is None:
                if raw_tf and test_file is None:
                    skipped_blocked += 1
                    skipped_items.append({"reason": "blocked_path"})
                continue
            test_pk, test_id, _ts, _te, _trel, _tfpk = test_node
            matched_tests += 1

            for sym_key in item.get("covered_symbols") or []:
                target = resolve_node(str(sym_key))
                if target is not None and target[0] != test_pk:
                    observations.append(
                        _ObservationSpec(
                            source_pk=target[0],
                            target_pk=test_pk,
                            file_pk=target[5],
                            line=target[2],
                            col=None,
                            signal_type="line_coverage",
                            unit="lines",
                            count=1.0,
                            source_id=target[1],
                            target_id=test_id,
                            file_rel=target[4],
                        )
                    )

            skipped_blocked += _collect_nexgraph_covered_lines(
                item.get("covered_lines"), test_pk, test_id, root, lookup, observations, skipped_items
            )

    matched_calls, calls_skipped = _collect_nexgraph_calls(
        payload.get("calls"), root, resolve_node, observations, skipped_items
    )
    return matched_tests, matched_calls, skipped_blocked + calls_skipped


def _collect_coverage_py(
    payload: dict[str, Any],
    root: Path,
    lookup: _StoreLookup,
    resolve_node: Callable[[str], tuple[int, str, int, int, str, int | None] | None],
    observations: list[_ObservationSpec],
    skipped_items: list[dict[str, str]],
) -> tuple[int, int]:
    matched_tests = 0
    skipped_blocked = 0
    cov_files = payload.get("files")
    if not isinstance(cov_files, dict):
        return 0, 0

    for raw_f, fdata in cov_files.items():
        rel = _norm_rel(str(raw_f), root)
        if rel is None:
            skipped_blocked += 1
            skipped_items.append({"reason": "blocked_path"})
            continue
        if not isinstance(fdata, dict):
            continue
        fpk = lookup.file_pks.get(rel)
        syms = lookup.by_file.get(rel, [])
        ctx_lines_seen: set[int] = set()

        contexts = fdata.get("contexts")
        if isinstance(contexts, dict):
            for line_str, ctx_list in contexts.items():
                try:
                    ln = int(line_str)
                except ValueError:
                    continue
                if ln < 1 or not isinstance(ctx_list, list):
                    continue
                targets = _symbols_at_lines(syms, [ln])
                for ctx in ctx_list:
                    if not isinstance(ctx, str) or not ctx.strip():
                        continue
                    test_node = resolve_node(ctx.split("|", 1)[0].strip())
                    if test_node is None:
                        continue
                    matched_tests += 1
                    ctx_lines_seen.add(ln)
                    if targets:
                        for target_pk, target_id, ev_line in targets:
                            if target_pk != test_node[0]:
                                observations.append(
                                    _ObservationSpec(
                                        source_pk=target_pk,
                                        target_pk=test_node[0],
                                        file_pk=fpk,
                                        line=ev_line,
                                        col=None,
                                        signal_type="line_coverage",
                                        unit="lines",
                                        count=1.0,
                                        source_id=target_id,
                                        target_id=test_node[1],
                                        file_rel=rel,
                                    )
                                )
                    elif fpk is not None:
                        observations.append(
                            _ObservationSpec(
                                source_pk=None,
                                target_pk=test_node[0],
                                file_pk=fpk,
                                line=ln,
                                col=None,
                                signal_type="line_coverage",
                                unit="lines",
                                count=1.0,
                                target_id=test_node[1],
                                file_rel=rel,
                            )
                        )

        exec_lines = fdata.get("executed_lines")
        if isinstance(exec_lines, list) and fpk is not None:
            for ln in exec_lines:
                if not isinstance(ln, int) or isinstance(ln, bool) or ln < 1 or ln in ctx_lines_seen:
                    continue
                enc = _enclosing_at_line(syms, ln)
                observations.append(
                    _ObservationSpec(
                        source_pk=enc[0] if enc else None,
                        target_pk=None,
                        file_pk=fpk,
                        line=ln,
                        col=None,
                        signal_type="line_coverage",
                        unit="lines",
                        count=1.0,
                        source_id=enc[1] if enc else None,
                        file_rel=rel,
                    )
                )
    return matched_tests, skipped_blocked


def _collect_istanbul(
    payload: dict[str, Any],
    root: Path,
    lookup: _StoreLookup,
    observations: list[_ObservationSpec],
    skipped_items: list[dict[str, str]],
) -> int:
    skipped_blocked = 0
    for raw_f, fdata in payload.items():
        if not isinstance(fdata, dict):
            continue
        rel = _norm_rel(str(raw_f), root)
        if rel is None:
            skipped_blocked += 1
            skipped_items.append({"reason": "blocked_path"})
            continue
        fpk = lookup.file_pks.get(rel)
        if fpk is None:
            continue
        syms = lookup.by_file.get(rel, [])
        covered_lines: dict[int, float] = {}

        line_hits = fdata.get("l")
        if isinstance(line_hits, dict):
            for ln_str, cnt in line_hits.items():
                try:
                    ln = int(ln_str)
                except ValueError:
                    continue
                if ln >= 1 and isinstance(cnt, (int, float)) and not isinstance(cnt, bool) and cnt > 0:
                    covered_lines[ln] = max(covered_lines.get(ln, 0.0), float(cnt))

        stmt_map = fdata.get("statementMap")
        stmt_hits = fdata.get("s")
        if not covered_lines and isinstance(stmt_map, dict) and isinstance(stmt_hits, dict):
            for sid, cnt in stmt_hits.items():
                if not isinstance(cnt, (int, float)) or isinstance(cnt, bool) or cnt <= 0:
                    continue
                loc = stmt_map.get(sid)
                if isinstance(loc, dict) and isinstance(loc.get("start"), dict):
                    ln = loc["start"].get("line")
                    if isinstance(ln, int) and not isinstance(ln, bool) and ln >= 1:
                        covered_lines[ln] = max(covered_lines.get(ln, 0.0), float(cnt))

        for ln, cnt in sorted(covered_lines.items()):
            enc = _enclosing_at_line(syms, ln)
            observations.append(
                _ObservationSpec(
                    source_pk=enc[0] if enc else None,
                    target_pk=None,
                    file_pk=fpk,
                    line=ln,
                    col=None,
                    signal_type="line_coverage",
                    unit="lines",
                    count=float(cnt),
                    source_id=enc[1] if enc else None,
                    file_rel=rel,
                )
            )
    return skipped_blocked


def _collect_cpu_profile_nodes(
    payload: dict[str, Any],
    root: Path,
    lookup: _StoreLookup,
    observations: list[_ObservationSpec],
    skipped_items: list[dict[str, str]],
) -> int:
    skipped_blocked = 0
    nodes = payload.get("nodes")
    if not isinstance(nodes, list):
        return 0
    node_by_id: dict[int, dict[str, Any]] = {}
    for nd in nodes:
        if isinstance(nd, dict) and isinstance(nd.get("id"), int):
            node_by_id[int(nd["id"])] = nd

    sample_counts: dict[int, float] = {}
    samples = payload.get("samples")
    if isinstance(samples, list):
        for sid in samples:
            if isinstance(sid, int) and not isinstance(sid, bool):
                sample_counts[sid] = sample_counts.get(sid, 0.0) + 1.0

    for nid, nd in node_by_id.items():
        hits = float(nd.get("hitCount") or 0)
        count = max(hits, sample_counts.get(nid, 0.0))
        if count <= 0:
            continue
        frame = nd.get("callFrame")
        if not isinstance(frame, dict):
            continue
        raw_url = str(frame.get("url") or "")
        if not raw_url:
            continue
        rel = _norm_rel(raw_url, root)
        if rel is None:
            skipped_blocked += 1
            skipped_items.append({"reason": "blocked_path"})
            continue
        fpk = lookup.file_pks.get(rel)
        if fpk is None:
            continue
        raw_ln = frame.get("lineNumber")
        line = int(raw_ln) + 1 if isinstance(raw_ln, int) and not isinstance(raw_ln, bool) and raw_ln >= 0 else None
        raw_col = frame.get("columnNumber")
        col = int(raw_col) if isinstance(raw_col, int) and not isinstance(raw_col, bool) and raw_col >= 0 and line is not None else None
        enc = _enclosing_at_line(lookup.by_file.get(rel, []), line)
        observations.append(
            _ObservationSpec(
                source_pk=enc[0] if enc else None,
                target_pk=None,
                file_pk=fpk,
                line=line,
                col=col,
                signal_type="cpu_sample",
                unit="samples",
                count=count,
                source_id=enc[1] if enc else None,
                file_rel=rel,
            )
        )
    return skipped_blocked


def _collect_v8(
    payload: dict[str, Any],
    root: Path,
    lookup: _StoreLookup,
    observations: list[_ObservationSpec],
    skipped_items: list[dict[str, str]],
) -> tuple[str, int]:
    if isinstance(payload.get("nodes"), list) and isinstance(payload.get("samples"), list):
        skipped = _collect_cpu_profile_nodes(payload, root, lookup, observations, skipped_items)
        return "cpu_sample", skipped

    skipped_blocked = 0
    results = payload.get("result")
    if not isinstance(results, list):
        return "line_coverage", 0
    for script in results:
        if not isinstance(script, dict):
            continue
        raw_url = str(script.get("url") or "")
        if not raw_url:
            continue
        rel = _norm_rel(raw_url, root)
        if rel is None:
            skipped_blocked += 1
            skipped_items.append({"reason": "blocked_path"})
            continue
        fpk = lookup.file_pks.get(rel)
        if fpk is None:
            continue
        syms = lookup.by_file.get(rel, [])
        for fn in script.get("functions") or []:
            if not isinstance(fn, dict):
                continue
            fn_name = str(fn.get("functionName") or "").strip()
            ranges = fn.get("ranges") or []
            max_cnt = max(
                (float(r.get("count") or 0) for r in ranges if isinstance(r, dict) and isinstance(r.get("count"), (int, float))),
                default=0.0,
            )
            if max_cnt <= 0:
                continue
            matched_sym = next((s for s in syms if s[2] == fn_name), None)
            observations.append(
                _ObservationSpec(
                    source_pk=matched_sym[0] if matched_sym else None,
                    target_pk=None,
                    file_pk=fpk,
                    line=matched_sym[3] if matched_sym else 1,
                    col=None,
                    signal_type="line_coverage",
                    unit="lines",
                    count=max_cnt,
                    source_id=matched_sym[1] if matched_sym else None,
                    file_rel=rel,
                )
            )
    return "line_coverage", skipped_blocked


def _collect_pprof(
    payload: dict[str, Any],
    root: Path,
    lookup: _StoreLookup,
    resolve_node: Callable[[str], tuple[int, str, int, int, str, int | None] | None],
    observations: list[_ObservationSpec],
    skipped_items: list[dict[str, str]],
) -> int:
    skipped_blocked = 0
    for sample in payload.get("samples") or []:
        if not isinstance(sample, dict):
            continue
        count = _positive_count(sample.get("value"), 1.0)
        if count <= 0:
            continue
        for frame in sample.get("frames") or []:
            if not isinstance(frame, dict):
                continue
            raw_file = frame.get("file")
            rel = _norm_rel(str(raw_file), root) if raw_file else None
            if raw_file and rel is None:
                skipped_blocked += 1
                skipped_items.append({"reason": "blocked_path"})
                continue
            fn_name = str(frame.get("function") or "").strip()
            line = frame.get("line") if isinstance(frame.get("line"), int) and int(frame["line"]) >= 1 else None
            fpk = lookup.file_pks.get(rel) if rel else None
            node_hit = resolve_node(f"{rel}::{fn_name}" if rel and fn_name else fn_name)
            if node_hit is None and rel and line:
                enc = _enclosing_at_line(lookup.by_file.get(rel, []), line)
                if enc:
                    node_hit = (enc[0], enc[1], line, line, rel, fpk)
            if fpk is None and node_hit is None:
                continue
            observations.append(
                _ObservationSpec(
                    source_pk=node_hit[0] if node_hit else None,
                    target_pk=None,
                    file_pk=fpk if fpk is not None else (node_hit[5] if node_hit else None),
                    line=line or (node_hit[2] if node_hit else None),
                    col=None,
                    signal_type="cpu_sample",
                    unit="samples",
                    count=count,
                    source_id=node_hit[1] if node_hit else None,
                    file_rel=rel or (node_hit[4] if node_hit else None),
                )
            )
    return skipped_blocked


def _is_route_param_segment(seg: str) -> bool:
    return seg.startswith((":", "{"))


def _route_match_score(route_path: str, obs_path: str) -> int | None:
    """Trả điểm khớp (càng cao càng ưu tiên exact match), `None` nếu không khớp.

    Chỉ segment động ở route tĩnh (`{}`/`:id`) mới được phép khớp với `:id`/literal của quan sát;
    `:id` quan sát không bao giờ khớp ngược vào segment tĩnh cố định như `/orders/health`.
    """
    if route_path == obs_path:
        return 1000
    route_segs = [s for s in route_path.strip("/").split("/") if s]
    obs_segs = [s for s in obs_path.strip("/").split("/") if s]
    if len(route_segs) != len(obs_segs):
        return None
    exact_literals = 0
    for rs, ns in zip(route_segs, obs_segs, strict=True):
        if rs == ns:
            exact_literals += 1
        elif _is_route_param_segment(rs):
            continue
        else:
            return None
    return exact_literals


def _match_route(
    method: str,
    path: str,
    routes: list[tuple[int, str, str, str, int | None, int | None]],
) -> tuple[int, str, int | None, int | None] | None:
    req_method = method.upper()
    best: tuple[tuple[int, int], tuple[int, str, int | None, int | None]] | None = None

    for pk, nid, label, _qname, fpk, line in routes:
        parts = label.strip().split(None, 1)
        if len(parts) != 2:
            continue
        rmeth = parts[0].upper()
        route_path = parts[1].strip()
        exact_method = rmeth == req_method
        wildcard_method = rmeth in ("ANY", "ALL") or req_method == "ALL"
        if not exact_method and not wildcard_method:
            continue
        path_score = _route_match_score(route_path, path)
        if path_score is None:
            continue
        rank = (1 if exact_method else 0, path_score)
        if best is None or rank > best[0]:
            best = (rank, (pk, nid, fpk, line))
    return best[1] if best is not None else None


def _collect_http_observations(
    payload: dict[str, Any],
    lookup: _StoreLookup,
    observations: list[_ObservationSpec],
) -> list[tuple[HttpObservation, int | None]]:
    http_obs = extract_http_observations(payload)
    out: list[tuple[HttpObservation, int | None]] = []
    for obs in http_obs:
        matched = _match_route(obs.method, obs.path_pattern, lookup.routes)
        route_pk = matched[0] if matched is not None else None
        out.append((obs, route_pk))
        if matched is not None:
            r_pk, r_id, fpk, line = matched
            observations.append(
                _ObservationSpec(
                    source_pk=r_pk,
                    target_pk=None,
                    file_pk=fpk,
                    line=line,
                    col=None,
                    signal_type="http_request",
                    unit="requests",
                    count=float(obs.count),
                    source_id=r_id,
                )
            )
    return out


def _otlp_attr_map(attrs: Any) -> dict[str, Any]:
    out: dict[str, Any] = {}
    if not isinstance(attrs, list):
        return out
    for item in attrs:
        if not isinstance(item, dict):
            continue
        k = item.get("key")
        v = item.get("value")
        if not isinstance(k, str) or _is_secret_key(k) or not isinstance(v, dict):
            continue
        if "stringValue" in v:
            out[k] = str(v["stringValue"])
        elif "intValue" in v:
            out[k] = int(v["intValue"])
    return out


def _collect_otlp(
    payload: dict[str, Any],
    root: Path,
    lookup: _StoreLookup,
    resolve_node: Callable[[str], tuple[int, str, int, int, str, int | None] | None],
    observations: list[_ObservationSpec],
    skipped_items: list[dict[str, str]],
) -> int:
    skipped_blocked = 0
    for rs in payload.get("resourceSpans") or []:
        if not isinstance(rs, dict):
            continue
        for ss in rs.get("scopeSpans") or []:
            if not isinstance(ss, dict):
                continue
            for span in ss.get("spans") or []:
                if not isinstance(span, dict):
                    continue
                attrs = _otlp_attr_map(span.get("attributes"))
                raw_fp = attrs.get("code.filepath")
                rel = _norm_rel(str(raw_fp), root) if isinstance(raw_fp, str) else None
                if isinstance(raw_fp, str) and rel is None:
                    skipped_blocked += 1
                    skipped_items.append({"reason": "blocked_path"})
                    continue
                fpk = lookup.file_pks.get(rel) if rel else None
                raw_ln = attrs.get("code.lineno")
                line = int(raw_ln) if isinstance(raw_ln, int) and raw_ln >= 1 else None
                fn_name = str(attrs.get("code.function") or span.get("name") or "").strip()
                node_hit = resolve_node(f"{rel}::{fn_name}" if rel and fn_name else fn_name)
                if node_hit is None and rel and line:
                    enc = _enclosing_at_line(lookup.by_file.get(rel, []), line)
                    if enc:
                        node_hit = (enc[0], enc[1], line, line, rel, fpk)
                if fpk is None and node_hit is None:
                    continue
                observations.append(
                    _ObservationSpec(
                        source_pk=node_hit[0] if node_hit else None,
                        target_pk=None,
                        file_pk=fpk if fpk is not None else (node_hit[5] if node_hit else None),
                        line=line or (node_hit[2] if node_hit else None),
                        col=None,
                        signal_type="span",
                        unit="spans",
                        count=1.0,
                        source_id=node_hit[1] if node_hit else None,
                        file_rel=rel or (node_hit[4] if node_hit else None),
                    )
                )
    return skipped_blocked


def _aggregate_observations(observations: list[_ObservationSpec]) -> list[_ObservationSpec]:
    grouped: dict[tuple[int | None, int | None, int | None, int | None, int | None, str, str], _ObservationSpec] = {}
    for obs in observations:
        if obs.file_pk is None and obs.source_pk is None:
            continue
        if obs.col is not None and obs.line is None:
            obs.col = None
        key = (obs.source_pk, obs.target_pk, obs.file_pk, obs.line, obs.col, obs.signal_type, obs.unit)
        existing = grouped.get(key)
        if existing is None:
            grouped[key] = _ObservationSpec(
                source_pk=obs.source_pk,
                target_pk=obs.target_pk,
                file_pk=obs.file_pk,
                line=obs.line,
                col=obs.col,
                signal_type=obs.signal_type,
                unit=obs.unit,
                count=float(obs.count),
                source_id=obs.source_id,
                target_id=obs.target_id,
                file_rel=obs.file_rel,
            )
        else:
            existing.count += float(obs.count)
    return list(grouped.values())


def _resolve_commit_sha(commit_sha: str | None, payload: dict[str, Any]) -> str | None:
    raw = commit_sha
    if raw is None:
        cand = payload.get("commit_sha") or payload.get("revision")
        if isinstance(cand, str) and _COMMIT_SHA_RE.match(cand.strip()):
            raw = cand.strip().lower()
    if raw is None:
        return None
    clean = raw.strip()
    if not (40 <= len(clean) <= 64):
        raise ValueError("commit_sha phải có độ dài từ 40 đến 64 ký tự")
    return clean


def _resolve_run_id(run_id: str | None, payload: dict[str, Any]) -> str:
    candidate = run_id if run_id is not None else payload.get("run_id")
    if candidate is None:
        return "default"
    clean = str(candidate).strip()
    if not clean or len(clean) > MAX_RUN_ID_LEN:
        raise ValueError(f"run_id phải dài 1..{MAX_RUN_ID_LEN} ký tự")
    return clean


def _extract_observations(
    store: GraphStore,
    root: Path,
    payload: dict[str, Any],
    fmt: str,
) -> tuple[str, list[_ObservationSpec], list[tuple[HttpObservation, int | None]], int, int, int, list[dict[str, str]]]:
    lookup = _build_lookup(store)
    resolve_node = _make_node_resolver(lookup, root)
    raw_obs: list[_ObservationSpec] = []
    http_obs: list[tuple[HttpObservation, int | None]] = []
    skipped_items: list[dict[str, str]] = []
    matched_tests = 0
    matched_calls = 0
    skipped_blocked = 0

    if fmt == "nexgraph_json":
        mt, mc, sb = _collect_nexgraph_json(payload, root, lookup, resolve_node, raw_obs, skipped_items)
        matched_tests += mt
        matched_calls += mc
        skipped_blocked += sb
        run_signal = "call_count" if any(o.signal_type == "call_count" for o in raw_obs) or "calls" in payload else "line_coverage"
    elif fmt == "coverage_py":
        mt, sb = _collect_coverage_py(payload, root, lookup, resolve_node, raw_obs, skipped_items)
        matched_tests += mt
        skipped_blocked += sb
        run_signal = "line_coverage"
    elif fmt == "istanbul":
        skipped_blocked += _collect_istanbul(payload, root, lookup, raw_obs, skipped_items)
        run_signal = "line_coverage"
    elif fmt == "v8":
        run_signal, sb = _collect_v8(payload, root, lookup, raw_obs, skipped_items)
        skipped_blocked += sb
    elif fmt == "cpu_profile":
        skipped_blocked += _collect_cpu_profile_nodes(payload, root, lookup, raw_obs, skipped_items)
        run_signal = "cpu_sample"
    elif fmt == "pprof":
        skipped_blocked += _collect_pprof(payload, root, lookup, resolve_node, raw_obs, skipped_items)
        run_signal = "cpu_sample"
    elif fmt in ("har", "playwright_trace"):
        http_obs = _collect_http_observations(payload, lookup, raw_obs)
        run_signal = "http_request"
    elif fmt == "otlp":
        skipped_blocked += _collect_otlp(payload, root, lookup, resolve_node, raw_obs, skipped_items)
        run_signal = "span"
    else:
        raise RuntimeTraceParseError(f"Định dạng không hỗ trợ: {fmt}", error_kind="unrecognized")

    aggregated = _aggregate_observations(raw_obs)
    return run_signal, aggregated, http_obs, matched_tests, matched_calls, skipped_blocked, skipped_items


def _count_novel_static_edges(store: GraphStore, aggregated: list[_ObservationSpec]) -> tuple[int, int]:
    """Đếm cạnh gọi/test mới chưa có trong `canh` (chỉ để giữ tương thích bộ đếm `edges_added`)."""
    static_calls: set[tuple[int, int, int | None]] = {
        (int(r[0]), int(r[1]), int(r[2]) if r[2] is not None else None)
        for r in store.conn.execute(
            "SELECT ma_nut_nguon, ma_nut_dich, dong_bang_chung FROM canh WHERE loai_canh = 'CALLS'"
        )
    }
    static_tested: set[tuple[int, int, int | None]] = {
        (int(r[0]), int(r[1]), int(r[2]) if r[2] is not None else None)
        for r in store.conn.execute(
            "SELECT ma_nut_nguon, ma_nut_dich, dong_bang_chung FROM canh WHERE loai_canh = 'TESTED_BY'"
        )
    }
    novel_calls: set[tuple[int, int, int | None]] = set()
    novel_tests: set[tuple[int, int, int | None]] = set()
    for obs in aggregated:
        if obs.source_pk is None or obs.target_pk is None:
            continue
        key = (obs.source_pk, obs.target_pk, obs.line)
        if obs.signal_type == "call_count":
            if key not in static_calls:
                novel_calls.add(key)
        elif obs.signal_type == "line_coverage" and key not in static_tested:
            novel_tests.add(key)
    return len(novel_calls), len(novel_tests)


def preview_runtime_trace(
    store: GraphStore,
    root: Path,
    trace: Path | str | dict[str, Any],
    *,
    format: str | None = None,
    commit_sha: str | None = None,
) -> dict[str, Any]:
    """Xem trước nội dung trace đã lọc bí mật trước khi người dùng xác nhận nạp (không ghi DB)."""
    _ensure_safe_sqlite(store)
    root_path = Path(root).resolve()
    payload, fingerprint = _load_trace_source(root_path, trace, format_hint=format)
    fmt = detect_trace_format(payload, format_hint=format)
    resolved_sha = _resolve_commit_sha(commit_sha, payload)
    run_signal, aggregated, http_obs, _mt, _mc, _sb, skipped_items = _extract_observations(store, root_path, payload, fmt)
    matched_nodes = len(
        {pk for obs in aggregated for pk in (obs.source_pk, obs.target_pk) if pk is not None}
    )
    sample_obs = [
        {
            "run_id": "",
            "source_node_id": obs.source_id,
            "target_node_id": obs.target_id,
            "file": obs.file_rel,
            "line": obs.line,
            "col": obs.col,
            "signal_type": obs.signal_type,
            "unit": obs.unit,
            "count": obs.count,
        }
        for obs in aggregated[:20]
    ]
    is_http = fmt in ("har", "playwright_trace")
    http_preview = [
        {
            "method": obs.method,
            "path_pattern": obs.path_pattern,
            "status_code": obs.status_code,
            "count": obs.count,
            "matched_static": route_pk is not None,
        }
        for obs, route_pk in http_obs[:50]
    ]
    out: dict[str, Any] = {
        "format": fmt,
        "signal_type": run_signal,
        "source_fingerprint": fingerprint,
        "commit_sha": resolved_sha,
        "observation_count": len(http_obs) if is_http else len(aggregated),
        "matched_nodes": matched_nodes,
        "skipped_items": skipped_items[:50],
        "sample_observations": sample_obs,
    }
    if is_http:
        out["http_observations"] = http_preview
        out["observed_shapes"] = summarize_observed_shapes([obs for obs, _ in http_obs])
    return out


def list_runtime_trace_runs(store: GraphStore) -> list[dict[str, Any]]:
    """Liệt kê tất cả các lần nạp runtime trace trong `vet_chay_lan` kèm tổng quan sát."""
    _ensure_safe_sqlite(store)
    rows = store.conn.execute(
        "SELECT l.ma_lan_chay, l.run_id, l.dinh_dang, l.loai_tin_hieu, l.source_fingerprint,"
        " l.commit_sha, l.nap_luc, count(q.ma_quan_sat) AS obs_rows,"
        " COALESCE(sum(q.so_luong), 0) AS total_count, min(q.don_vi) AS unit,"
        " (SELECT count(*) FROM vet_chay_http_quan_sat h WHERE h.ma_lan_chay = l.ma_lan_chay) AS http_rows,"
        " COALESCE((SELECT sum(h.so_luong) FROM vet_chay_http_quan_sat h WHERE h.ma_lan_chay = l.ma_lan_chay), 0) AS http_total"
        " FROM vet_chay_lan l"
        " LEFT JOIN vet_chay_quan_sat q ON q.ma_lan_chay = l.ma_lan_chay"
        " GROUP BY l.ma_lan_chay"
        " ORDER BY l.nap_luc DESC, l.ma_lan_chay DESC"
    ).fetchall()
    out: list[dict[str, Any]] = []
    for r in rows:
        fmt = str(r[2])
        is_http = fmt in ("har", "playwright_trace")
        obs_cnt = int(r[10]) if is_http and int(r[10]) > 0 else int(r[7])
        tot_cnt = float(r[11]) if is_http and int(r[10]) > 0 else float(r[8])
        unit = "requests" if is_http else (str(r[9]) if r[9] is not None else None)
        out.append(
            {
                "ma_lan_chay": int(r[0]),
                "run_id": str(r[1]),
                "format": fmt,
                "signal_type": str(r[3]),
                "source_fingerprint": str(r[4]),
                "commit_sha": str(r[5]) if r[5] is not None else None,
                "imported_at": int(r[6]),
                "observation_count": obs_cnt,
                "total_count": tot_cnt,
                "unit": unit,
            }
        )
    return out


def delete_runtime_trace_run(store: GraphStore, run_id: str) -> dict[str, Any]:
    """Xóa riêng một `run_id` khỏi `vet_chay_lan` (`ON DELETE CASCADE` giữ nguyên `R2` và cạnh tĩnh)."""
    _ensure_safe_sqlite(store)
    clean_id = run_id.strip()
    if not clean_id or len(clean_id) > MAX_RUN_ID_LEN:
        raise ValueError(f"run_id không hợp lệ: {run_id!r}")
    row = store.conn.execute(
        "SELECT ma_lan_chay, dinh_dang FROM vet_chay_lan WHERE run_id = ?",
        (clean_id,),
    ).fetchone()
    if row is None:
        return {"run_id": clean_id, "deleted": False, "observations_removed": 0}
    ma_lan_chay = int(row[0])
    fmt = str(row[1])
    obs_count = int(
        store.conn.execute(
            "SELECT count(*) FROM vet_chay_quan_sat WHERE ma_lan_chay = ?",
            (ma_lan_chay,),
        ).fetchone()[0]
    )
    http_count = int(
        store.conn.execute(
            "SELECT count(*) FROM vet_chay_http_quan_sat WHERE ma_lan_chay = ?",
            (ma_lan_chay,),
        ).fetchone()[0]
    )
    removed = http_count if fmt in ("har", "playwright_trace") else obs_count
    with store.atomic():
        store.conn.execute("DELETE FROM vet_chay_lan WHERE ma_lan_chay = ?", (ma_lan_chay,))
    return {"run_id": clean_id, "deleted": True, "observations_removed": removed}


def clear_runtime_trace(store: GraphStore, *, run_id: str | None = None) -> int:
    """Xoá quan sát runtime trace (theo `run_id` nếu truyền, hoặc toàn bộ nếu `run_id=None`)."""
    _ensure_safe_sqlite(store)
    if run_id is not None:
        return int(delete_runtime_trace_run(store, run_id)["observations_removed"])
    obs_count = int(
        store.conn.execute(
            "SELECT count(*) FROM vet_chay_quan_sat q"
            " JOIN vet_chay_lan l ON l.ma_lan_chay = q.ma_lan_chay"
            " WHERE l.dinh_dang NOT IN ('har', 'playwright_trace')"
        ).fetchone()[0]
    )
    http_count = int(
        store.conn.execute(
            "SELECT count(*) FROM vet_chay_http_quan_sat h"
            " JOIN vet_chay_lan l ON l.ma_lan_chay = h.ma_lan_chay"
            " WHERE l.dinh_dang IN ('har', 'playwright_trace')"
        ).fetchone()[0]
    )
    legacy_count = int(store.conn.execute("SELECT count(*) FROM canh WHERE loai_con = 'runtime_trace'").fetchone()[0])
    with store.atomic():
        store.conn.execute("DELETE FROM vet_chay_lan")
        if legacy_count:
            store.conn.execute("DELETE FROM canh WHERE loai_con = 'runtime_trace'")
    return obs_count + http_count + legacy_count


def import_runtime_trace(
    store: GraphStore,
    root: Path,
    trace: Path | str | dict[str, Any],
    *,
    run_id: str | None = None,
    format: str | None = None,
    replace: bool = True,
    replace_run: bool | None = None,
    commit_sha: str | None = None,
    opt_in: bool = False,
) -> dict[str, Any]:
    """Nạp tệp/payload runtime trace vào `vet_chay_lan`, `vet_chay_quan_sat`, `vet_chay_http_quan_sat` trong 1 giao dịch `BEGIN IMMEDIATE`.

    Bắt buộc `opt_in=True` tường minh: mặc định `False`, không tự nạp khi quét hoặc hỏi Nex.
    """
    if opt_in is not True:
        raise RuntimeTraceOptInError("Nhập runtime trace cần bật tường minh (opt_in=True); mặc định tắt")
    _ensure_safe_sqlite(store)
    root_path = Path(root).resolve()
    payload, fingerprint = _load_trace_source(root_path, trace, format_hint=format)
    fmt = detect_trace_format(payload, format_hint=format)
    clean_run_id = _resolve_run_id(run_id, payload)
    resolved_sha = _resolve_commit_sha(commit_sha, payload)
    do_replace = replace if replace_run is None else bool(replace_run)

    run_signal, aggregated, http_obs, matched_tests, matched_calls, skipped_blocked, _skipped_items = _extract_observations(
        store, root_path, payload, fmt
    )
    novel_calls, novel_tests = _count_novel_static_edges(store, aggregated)
    imported_at = int(time.time())

    with store.atomic():
        existing = store.conn.execute(
            "SELECT ma_lan_chay FROM vet_chay_lan WHERE run_id = ?",
            (clean_run_id,),
        ).fetchone()
        if existing is not None:
            if not do_replace:
                raise ValueError(f"run_id '{clean_run_id}' đã tồn tại; cần replace=True để ghi đè")
            store.conn.execute("DELETE FROM vet_chay_lan WHERE ma_lan_chay = ?", (int(existing[0]),))

        cur = store.conn.execute(
            "INSERT INTO vet_chay_lan (run_id, dinh_dang, loai_tin_hieu, source_fingerprint, commit_sha, nap_luc)"
            " VALUES (?, ?, ?, ?, ?, ?)",
            (clean_run_id, fmt, run_signal, fingerprint, resolved_sha, imported_at),
        )
        assert cur.lastrowid is not None
        ma_lan_chay = int(cur.lastrowid)
        if aggregated:
            store.conn.executemany(
                "INSERT INTO vet_chay_quan_sat"
                " (ma_lan_chay, ma_nut_nguon, ma_nut_dich, ma_tep, dong, cot, loai_tin_hieu, don_vi, so_luong)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    (
                        ma_lan_chay,
                        obs.source_pk,
                        obs.target_pk,
                        obs.file_pk,
                        obs.line,
                        obs.col,
                        obs.signal_type,
                        obs.unit,
                        obs.count,
                    )
                    for obs in aggregated
                ],
            )
        if http_obs:
            store.conn.executemany(
                "INSERT INTO vet_chay_http_quan_sat"
                " (ma_lan_chay, method, path_pattern, status_code, so_luong, ma_nut_route)"
                " VALUES (?, ?, ?, ?, ?, ?)"
                " ON CONFLICT(ma_lan_chay, method, path_pattern, ifnull(status_code, -1))"
                " DO UPDATE SET"
                "   so_luong = vet_chay_http_quan_sat.so_luong + excluded.so_luong,"
                "   ma_nut_route = COALESCE(vet_chay_http_quan_sat.ma_nut_route, excluded.ma_nut_route)",
                [
                    (
                        ma_lan_chay,
                        obs.method,
                        obs.path_pattern,
                        obs.status_code,
                        obs.count,
                        route_pk,
                    )
                    for obs, route_pk in http_obs
                ],
            )

    is_http = fmt in ("har", "playwright_trace")
    obs_recorded = len(http_obs) if is_http else len(aggregated)
    unit = "requests" if is_http else (
        aggregated[0].unit if aggregated else next(
            (cap["unit"] for cap in ADAPTER_CAPABILITIES if cap["format"] == fmt),
            None,
        )
    )
    run_info = {
        "ma_lan_chay": ma_lan_chay,
        "run_id": clean_run_id,
        "format": fmt,
        "signal_type": run_signal,
        "source_fingerprint": fingerprint,
        "commit_sha": resolved_sha,
        "imported_at": imported_at,
        "observation_count": obs_recorded,
        "unit": unit,
    }
    result: dict[str, Any] = {
        "run": run_info,
        "observations_recorded": obs_recorded,
        "edges_added": novel_calls + novel_tests,
        "tested_by_added": novel_tests,
        "calls_added": novel_calls,
        "matched_tests": matched_tests,
        "matched_calls": matched_calls,
        "skipped_blocked": skipped_blocked,
        "skipped_count": skipped_blocked,
    }
    if is_http:
        result["http_observations_recorded"] = len(http_obs)
        result["observed_shapes"] = summarize_observed_shapes([obs for obs, _ in http_obs])
    return result
