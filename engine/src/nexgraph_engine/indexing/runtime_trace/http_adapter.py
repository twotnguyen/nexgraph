"""Adapter đọc HAR 1.2 và Playwright trace ZIP cho G043 (E11) — tách biệt khỏi tầng analysis.

An toàn:
- Chặn ZIP bomb (giới hạn số entry, kích thước từng entry, tổng kích thước giải nén, tỉ lệ nén).
- Áp trần cửa sổ giải nén Zstandard (`ZIP_ZSTANDARD_WINDOW_CEILING`, #23438).
- Chặn path traversal, symlink entry trong ZIP và tệp nhạy cảm.
- Phân loại rõ `unrecognized` vs `truncated` (`RuntimeTraceParseError`).
- Loại bỏ 100% query string, fragment `#`, userinfo, headers, cookies (kể cả Safari thiếu `expires` #23658),
  timings (không bịa timings cho failed request #23531), body values và ID ngay trong RAM trước khi chạm SQLite.
"""
from __future__ import annotations

import io
import json
import re
import struct
import urllib.parse
import zipfile
import zlib
from dataclasses import dataclass, field
from pathlib import PurePosixPath
from typing import Any, Literal

MAX_HTTP_TRACE_BYTES = 32 * 1024 * 1024
MAX_HTTP_JSON_DEPTH = 64
MAX_HTTP_ZIP_ENTRIES = 512
MAX_HTTP_ZIP_ENTRY_BYTES = 32 * 1024 * 1024
MAX_HTTP_ZIP_TOTAL_BYTES = 64 * 1024 * 1024
MAX_HTTP_ZIP_RATIO = 100
ZIP_ZSTANDARD_WINDOW_CEILING = 32 * 1024 * 1024
MAX_PATH_PATTERN_LEN = 512
MAX_SHAPE_BODY_BYTES = 256 * 1024
MAX_SHAPE_DEPTH = 4
MAX_SHAPE_FIELDS = 128

VALID_HTTP_METHODS: frozenset[str] = frozenset(
    {"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "ALL"}
)

_ZSTD_MAGIC = b"\x28\xb5\x2f\xfd"
_ZIP_LOCAL_MAGIC = b"PK\x03\x04"
_ZIP_EOCD_MAGIC = b"PK\x05\x06"
_DISALLOWED_URL_SCHEMES = frozenset({"javascript", "data", "file", "blob", "about", "mailto", "tel", "ftp", "chrome", "chrome-extension"})
_UUID_RE = re.compile(
    r"^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9a-fA-F]{32})$"
)
_NUMERIC_ID_RE = re.compile(r"^\d+$")
_HEX_ID_RE = re.compile(r"^[0-9a-fA-F]{8,}$")
_PARAM_SEG_RE = re.compile(r"^(?::[A-Za-z_][A-Za-z0-9_]*|\{[^}]*\})$")
_DRIVE_PREFIX_RE = re.compile(r"^[A-Za-z]:")

SECRET_KEY_MARKERS: tuple[str, ...] = (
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
    "session",
    "csrf",
)


class RuntimeTraceParseError(ValueError):
    """Lỗi phân tích định dạng runtime trace có phân loại `unrecognized` vs `truncated`."""

    def __init__(self, message: str, *, error_kind: Literal["unrecognized", "truncated"]) -> None:
        super().__init__(message)
        self.error_kind: Literal["unrecognized", "truncated"] = error_kind


@dataclass
class HttpObservation:
    """Quan sát HTTP đã tước bỏ 100% bí mật trong RAM."""

    method: str
    path_pattern: str
    status_code: int | None
    count: int = 1
    request_shapes: dict[str, set[str]] = field(default_factory=dict)
    response_shapes: dict[str, set[str]] = field(default_factory=dict)


def is_secret_key(key: object) -> bool:
    lowered = str(key).strip().lower()
    return any(marker in lowered for marker in SECRET_KEY_MARKERS)


def _reject_json_constant(token: str) -> Any:
    raise ValueError(f"Dữ liệu runtime trace chứa hằng JSON không hợp lệ: {token}")


def classify_json_decode_error(exc: json.JSONDecodeError, text: str) -> RuntimeTraceParseError:
    msg = exc.msg.lower()
    near_eof = exc.pos >= max(0, len(text.rstrip()) - 1)
    if near_eof or "unterminated" in msg or ("expecting" in msg and exc.pos >= len(text) - 2):
        return RuntimeTraceParseError(
            f"Tệp runtime trace JSON bị cắt cụt (truncated): {exc.msg}",
            error_kind="truncated",
        )
    return RuntimeTraceParseError(
        f"Tệp runtime trace không phải JSON hợp lệ: {exc.msg}",
        error_kind="unrecognized",
    )


def check_json_depth_and_numbers(value: Any, max_depth: int = MAX_HTTP_JSON_DEPTH) -> None:
    stack: list[tuple[Any, int]] = [(value, 1)]
    while stack:
        current, level = stack.pop()
        if level > max_depth:
            raise ValueError(f"Dữ liệu runtime trace lồng quá {max_depth} cấp")
        if isinstance(current, dict):
            stack.extend((item, level + 1) for item in current.values())
        elif isinstance(current, list):
            stack.extend((item, level + 1) for item in current)
        elif isinstance(current, float) and (current != current or current in (float("inf"), float("-inf"))):
            raise ValueError("Dữ liệu runtime trace chứa số không hợp lệ (NaN/Infinity)")


def inspect_zstd_window_size(
    data: bytes,
    *,
    ceiling: int = ZIP_ZSTANDARD_WINDOW_CEILING,
) -> int | None:
    """Kiểm tra tiêu đề khung Zstandard theo RFC 8878 và chặn nếu cửa sổ vượt `ceiling`."""
    if len(data) < 5 or not data.startswith(_ZSTD_MAGIC):
        return None
    fhd = data[4]
    fcs_flag = (fhd >> 6) & 0x03
    single_segment = (fhd >> 5) & 0x01
    dict_id_flag = fhd & 0x03
    dict_id_bytes = (0, 1, 2, 4)[dict_id_flag]

    if single_segment == 0:
        if len(data) < 6:
            raise RuntimeTraceParseError("Khung Zstd bị cắt cụt (thiếu Window_Descriptor)", error_kind="truncated")
        wd = data[5]
        exponent = (wd >> 3) & 0x1F
        mantissa = wd & 0x07
        window_log = 10 + exponent
        window_base = 1 << window_log
        window_size = window_base + (window_base >> 3) * mantissa
    else:
        fcs_len = (1, 2, 4, 8)[fcs_flag]
        fcs_off = 5 + dict_id_bytes
        if len(data) < fcs_off + fcs_len:
            raise RuntimeTraceParseError("Khung Zstd bị cắt cụt (thiếu Frame_Content_Size)", error_kind="truncated")
        fcs_val = int.from_bytes(data[fcs_off : fcs_off + fcs_len], "little")
        if fcs_flag == 1:
            fcs_val += 256
        window_size = fcs_val

    if window_size > ceiling:
        raise RuntimeTraceParseError(
            f"Cửa sổ giải nén Zstd vượt trần an toàn {ceiling} byte",
            error_kind="truncated",
        )
    return window_size


def validate_zip_entry_name(raw_name: str, external_attr: int) -> str:
    """Chặn path traversal, đường dẫn tuyệt đối, NUL byte và symlink trong entry ZIP."""
    if not raw_name or "\x00" in raw_name or "\\" in raw_name:
        raise RuntimeTraceParseError("Tên entry trong ZIP không hợp lệ", error_kind="unrecognized")
    if raw_name.startswith("/") or _DRIVE_PREFIX_RE.match(raw_name):
        raise RuntimeTraceParseError("Entry trong ZIP dùng đường dẫn tuyệt đối", error_kind="unrecognized")
    if (external_attr >> 16) & 0o170000 == 0o120000:
        raise RuntimeTraceParseError("Từ chối symlink entry trong lưu trữ ZIP", error_kind="unrecognized")
    parts = [p for p in raw_name.split("/") if p and p != "."]
    if not parts or any(p == ".." for p in parts):
        raise RuntimeTraceParseError("Phát hiện path traversal trong lưu trữ ZIP", error_kind="unrecognized")
    return "/".join(parts)


def _check_zip_zstd_entry_header(info: zipfile.ZipInfo, raw_bytes: bytes) -> None:
    if info.compress_type != 93:
        return
    off = info.header_offset
    if off < 0 or off + 30 > len(raw_bytes) or raw_bytes[off : off + 4] != _ZIP_LOCAL_MAGIC:
        raise RuntimeTraceParseError("Tiêu đề cục bộ ZIP/Zstd không hợp lệ", error_kind="truncated")
    fname_len, extra_len = struct.unpack_from("<HH", raw_bytes, off + 26)
    data_start = off + 30 + fname_len + extra_len
    if data_start >= len(raw_bytes):
        raise RuntimeTraceParseError("Dữ liệu ZIP/Zstd bị cắt cụt", error_kind="truncated")
    inspect_zstd_window_size(raw_bytes[data_start : data_start + 16])


def _validate_zip_info_bounds(
    infos: list[zipfile.ZipInfo],
    raw_bytes: bytes,
) -> list[tuple[zipfile.ZipInfo, str]]:
    if len(infos) > MAX_HTTP_ZIP_ENTRIES:
        raise RuntimeTraceParseError(
            f"Lưu trữ ZIP chứa quá {MAX_HTTP_ZIP_ENTRIES} mục",
            error_kind="truncated",
        )
    validated: list[tuple[zipfile.ZipInfo, str]] = []
    declared_total = 0
    for info in infos:
        norm_name = validate_zip_entry_name(info.filename, info.external_attr)
        if info.is_dir():
            continue
        if info.file_size > MAX_HTTP_ZIP_ENTRY_BYTES:
            raise RuntimeTraceParseError("Mục trong ZIP vượt giới hạn kích thước giải nén", error_kind="truncated")
        declared_total += info.file_size
        if declared_total > MAX_HTTP_ZIP_TOTAL_BYTES:
            raise RuntimeTraceParseError("Tổng kích thước giải nén ZIP vượt giới hạn", error_kind="truncated")
        if (
            info.compress_size > 0
            and info.file_size > 64 * 1024
            and (info.file_size / info.compress_size) > MAX_HTTP_ZIP_RATIO
        ):
            raise RuntimeTraceParseError("Phát hiện tỉ lệ nén ZIP bất thường (ZIP bomb)", error_kind="truncated")
        _check_zip_zstd_entry_header(info, raw_bytes)
        validated.append((info, norm_name))
    return validated


def _read_zip_entry_bounded(
    zf: zipfile.ZipFile,
    info: zipfile.ZipInfo,
    total_read: int,
) -> tuple[bytes, int]:
    if info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
        raise RuntimeTraceParseError(
            f"Phương thức nén ZIP ({info.compress_type}) không được hỗ trợ an toàn",
            error_kind="unrecognized",
        )
    out = bytearray()
    try:
        with zf.open(info, "r") as stream:
            while True:
                chunk = stream.read(65536)
                if not chunk:
                    break
                out.extend(chunk)
                if len(out) > MAX_HTTP_ZIP_ENTRY_BYTES or total_read + len(out) > MAX_HTTP_ZIP_TOTAL_BYTES:
                    raise RuntimeTraceParseError("Dữ liệu giải nén ZIP vượt giới hạn an toàn", error_kind="truncated")
                if (
                    info.compress_size > 0
                    and len(out) > 64 * 1024
                    and (len(out) / info.compress_size) > MAX_HTTP_ZIP_RATIO
                ):
                    raise RuntimeTraceParseError("Phát hiện tỉ lệ nén ZIP bất thường khi giải nén", error_kind="truncated")
    except RuntimeTraceParseError:
        raise
    except NotImplementedError as exc:
        raise RuntimeTraceParseError(f"Phương thức nén ZIP không được hỗ trợ: {exc}", error_kind="unrecognized") from exc
    except (zipfile.BadZipFile, EOFError, zlib.error) as exc:
        msg = str(exc).lower()
        kind: Literal["unrecognized", "truncated"] = (
            "truncated"
            if isinstance(exc, EOFError) or "truncated" in msg or "eof" in msg or "bad crc" in msg or "incomplete" in msg
            else "unrecognized"
        )
        raise RuntimeTraceParseError(f"Mục trong lưu trữ ZIP bị lỗi: {exc}", error_kind=kind) from exc
    return bytes(out), total_read + len(out)


def _open_checked_zip(raw_bytes: bytes) -> tuple[zipfile.ZipFile, list[tuple[zipfile.ZipInfo, str]]]:
    if not raw_bytes:
        raise RuntimeTraceParseError("Tệp lưu trữ ZIP rỗng (truncated)", error_kind="truncated")
    if raw_bytes.startswith(_ZSTD_MAGIC):
        inspect_zstd_window_size(raw_bytes)
        raise RuntimeTraceParseError("Dữ liệu Zstd thô không phải lưu trữ ZIP hợp lệ", error_kind="unrecognized")
    is_zip_magic = raw_bytes.startswith(_ZIP_LOCAL_MAGIC) or raw_bytes.startswith(_ZIP_EOCD_MAGIC)
    if not is_zip_magic:
        raise RuntimeTraceParseError("Tệp không có chữ ký lưu trữ ZIP hợp lệ", error_kind="unrecognized")
    try:
        zf = zipfile.ZipFile(io.BytesIO(raw_bytes))
    except (zipfile.BadZipFile, EOFError, zlib.error, OSError) as exc:
        msg = str(exc).lower()
        kind: Literal["unrecognized", "truncated"] = (
            "truncated"
            if isinstance(exc, EOFError)
            or "not a zip file" in msg
            or "truncated" in msg
            or "eof" in msg
            or "bad crc" in msg
            else "unrecognized"
        )
        raise RuntimeTraceParseError(f"Lưu trữ ZIP bị lỗi: {exc}", error_kind=kind) from exc
    try:
        validated = _validate_zip_info_bounds(zf.infolist(), raw_bytes)
    except BaseException:
        zf.close()
        raise
    return zf, validated


def read_safe_single_json_zip(raw_bytes: bytes) -> bytes:
    """Giải nén an toàn 1 mục JSON từ lưu trữ ZIP thông thường (chặn path traversal & ZIP bomb)."""
    zf, validated = _open_checked_zip(raw_bytes)
    with zf:
        if not validated:
            raise RuntimeTraceParseError("Lưu trữ ZIP không chứa dữ liệu trace", error_kind="unrecognized")
        first_info, _ = validated[0]
        data, _ = _read_zip_entry_bounded(zf, first_info, 0)
        return data


def _is_playwright_trace_entry_name(norm_name: str) -> bool:
    parts = PurePosixPath(norm_name).parts
    if any(p.lower() == "resources" for p in parts[:-1]):
        return False
    fname = parts[-1].lower()
    return fname == "trace.network" or fname == "trace.trace" or fname.endswith((".network", ".trace"))


def is_playwright_trace_zip(raw_bytes: bytes) -> bool:
    """Kiểm tra nhanh xem bytes có phải Playwright trace ZIP chứa `.network`/`.trace` hay không."""
    if not (raw_bytes.startswith(_ZIP_LOCAL_MAGIC) or raw_bytes.startswith(_ZIP_EOCD_MAGIC)):
        return False
    try:
        with zipfile.ZipFile(io.BytesIO(raw_bytes)) as zf:
            for info in zf.infolist():
                if info.is_dir():
                    continue
                norm = info.filename.replace("\\", "/").lstrip("/")
                if _is_playwright_trace_entry_name(norm):
                    return True
    except (zipfile.BadZipFile, EOFError, zlib.error, OSError):
        return False
    return False


def normalize_http_method(raw_method: object) -> str | None:
    if not isinstance(raw_method, str):
        return None
    cleaned = raw_method.strip().upper()
    if cleaned == "ANY":
        return "ALL"
    if cleaned in VALID_HTTP_METHODS:
        return cleaned
    return None


def _normalize_path_segment(seg: str) -> str:
    if _PARAM_SEG_RE.match(seg):
        return ":id"
    if _NUMERIC_ID_RE.match(seg) or _UUID_RE.match(seg):
        return ":id"
    if _HEX_ID_RE.match(seg) and (len(seg) >= 16 or any(ch.isdigit() for ch in seg)):
        return ":id"
    return seg


def normalize_http_url_to_pattern(raw_url: object) -> str | None:
    """Tước host/IPv6/userinfo/query/fragment và chuẩn hóa ID số/UUID/hex thành `:id`."""
    if not isinstance(raw_url, str):
        return None
    text = raw_url.strip()
    if not text or "\x00" in text or "\r" in text or "\n" in text:
        return None

    if text.startswith("/") and not text.startswith("//"):
        raw_path = text.split("#", 1)[0].split("?", 1)[0]
    else:
        try:
            parsed = urllib.parse.urlsplit(text)
        except ValueError:
            return None
        scheme = parsed.scheme.lower()
        if scheme and scheme in _DISALLOWED_URL_SCHEMES:
            return None
        if scheme and scheme not in ("http", "https", "ws", "wss"):
            return None
        raw_path = parsed.path or "/"

    raw_path = raw_path.split("#", 1)[0].split("?", 1)[0]
    # Không giải mã %3F ('?') hoặc %23 ('#') để đảm bảo không bao giờ lọt ký tự cấm vào SQLite CHECK.
    raw_path = raw_path.replace("?", "").replace("#", "")
    if not raw_path.startswith("/"):
        raw_path = "/" + raw_path

    segments = [s for s in raw_path.split("/") if s and s != "."]
    if any(s == ".." for s in segments):
        return None
    if not segments:
        return "/"

    norm_segments = [_normalize_path_segment(seg) for seg in segments]
    pattern = "/" + "/".join(norm_segments)
    if len(pattern) > MAX_PATH_PATTERN_LEN:
        trimmed = pattern[:MAX_PATH_PATTERN_LEN].rstrip("/")
        pattern = trimmed if trimmed.startswith("/") and trimmed else "/"
    return pattern


def _json_value_type(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, (int, float)):
        return "number"
    if isinstance(value, str):
        return "string"
    if isinstance(value, list):
        return "array"
    if isinstance(value, dict):
        return "object"
    return "unknown"


def _walk_json_shape(obj: Any) -> dict[str, str]:
    target: Any = obj
    if isinstance(obj, list):
        dict_item = next((item for item in obj if isinstance(item, dict)), None)
        if dict_item is None:
            return {}
        target = dict_item
    if not isinstance(target, dict):
        return {}

    shapes: dict[str, str] = {}
    stack: list[tuple[dict[str, Any], str, int]] = [(target, "", 1)]
    while stack and len(shapes) < MAX_SHAPE_FIELDS:
        current, prefix, depth = stack.pop()
        for key, val in current.items():
            if len(shapes) >= MAX_SHAPE_FIELDS:
                break
            if not isinstance(key, str) or not key or is_secret_key(key):
                continue
            field_path = f"{prefix}.{key}" if prefix else key
            vtype = _json_value_type(val)
            shapes[field_path] = vtype
            if isinstance(val, dict) and depth < MAX_SHAPE_DEPTH:
                stack.append((val, field_path, depth + 1))
    return shapes


def extract_json_body_shape(raw_text: object) -> dict[str, str]:
    """Trích cấu trúc `{field_path: type_name}` từ JSON body trong RAM; không giữ giá trị."""
    if not isinstance(raw_text, str):
        return {}
    if len(raw_text.encode("utf-8", errors="ignore")) > MAX_SHAPE_BODY_BYTES:
        return {}
    stripped = raw_text.lstrip()
    if not stripped.startswith(("{", "[")):
        return {}
    try:
        parsed = json.loads(stripped, parse_constant=_reject_json_constant)
    except (ValueError, RecursionError, json.JSONDecodeError):
        return {}
    return _walk_json_shape(parsed)


def _extract_status_code(entry: dict[str, Any]) -> int | None:
    if entry.get("_failureText") or entry.get("failure"):
        return None
    resp = entry.get("response")
    if not isinstance(resp, dict):
        return None
    if resp.get("_failureText") or resp.get("failure"):
        return None
    raw_status = resp.get("status")
    if isinstance(raw_status, bool) or not isinstance(raw_status, int):
        return None
    if 100 <= raw_status <= 599:
        return raw_status
    return None


def _sanitize_http_entry(entry: dict[str, Any]) -> dict[str, Any] | None:
    if not isinstance(entry, dict):
        return None
    if "path_pattern" in entry and "method" in entry and "request" not in entry:
        method = normalize_http_method(entry.get("method"))
        pattern = normalize_http_url_to_pattern(entry.get("path_pattern"))
        if method is None or pattern is None:
            return None
        raw_status = entry.get("status_code")
        status_code = raw_status if isinstance(raw_status, int) and not isinstance(raw_status, bool) and 100 <= raw_status <= 599 else None
        pre_req_shape = {
            k: str(v) for k, v in (entry.get("request_shape") or {}).items() if isinstance(k, str) and not is_secret_key(k)
        }
        pre_resp_shape = {
            k: str(v) for k, v in (entry.get("response_shape") or {}).items() if isinstance(k, str) and not is_secret_key(k)
        }
        return {
            "method": method,
            "path_pattern": pattern,
            "status_code": status_code,
            "request_shape": pre_req_shape,
            "response_shape": pre_resp_shape,
        }

    req = entry.get("request")
    if not isinstance(req, dict):
        return None
    method = normalize_http_method(req.get("method") or "GET")
    pattern = normalize_http_url_to_pattern(req.get("url"))
    if method is None or pattern is None:
        return None
    status_code = _extract_status_code(entry)

    post_data = req.get("postData")
    req_shape = extract_json_body_shape(post_data.get("text")) if isinstance(post_data, dict) else {}

    resp = entry.get("response")
    resp_shape: dict[str, str] = {}
    if isinstance(resp, dict):
        content = resp.get("content")
        if isinstance(content, dict) and content.get("encoding") != "base64":
            resp_shape = extract_json_body_shape(content.get("text"))

    return {
        "method": method,
        "path_pattern": pattern,
        "status_code": status_code,
        "request_shape": req_shape,
        "response_shape": resp_shape,
    }


def sanitize_har_payload(payload: dict[str, Any]) -> dict[str, Any]:
    """Tước bỏ mọi query/header/cookie/body khỏi HAR 1.2 ngay trong RAM."""
    log = payload.get("log")
    if not isinstance(log, dict):
        return payload
    raw_entries = log.get("entries")
    if not isinstance(raw_entries, list):
        return payload
    sanitized_entries: list[dict[str, Any]] = []
    for entry in raw_entries:
        if not isinstance(entry, dict):
            continue
        clean = _sanitize_http_entry(entry)
        if clean is None:
            continue
        sanitized_entries.append(
            {
                "request": {"method": clean["method"], "url": clean["path_pattern"]},
                "response": {"status": clean["status_code"]},
                "_request_shape": clean["request_shape"],
                "_response_shape": clean["response_shape"],
            }
        )
    out: dict[str, Any] = {"log": {"entries": sanitized_entries}}
    for meta_key in ("run_id", "commit_sha", "revision"):
        if meta_key in payload and not is_secret_key(meta_key):
            out[meta_key] = payload[meta_key]
    return out


def _parse_playwright_ndjson(raw_entry_bytes: bytes) -> list[dict[str, Any]]:
    try:
        text = raw_entry_bytes.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise RuntimeTraceParseError("Luồng Playwright trace không phải UTF-8 hợp lệ", error_kind="unrecognized") from exc
    entries: list[dict[str, Any]] = []
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line, parse_constant=_reject_json_constant)
        except RecursionError as exc:
            raise ValueError("Dữ liệu Playwright trace lồng quá sâu") from exc
        except json.JSONDecodeError as exc:
            raise classify_json_decode_error(exc, line) from exc
        check_json_depth_and_numbers(obj)
        if not isinstance(obj, dict):
            raise RuntimeTraceParseError("Mỗi dòng Playwright trace phải là JSON object", error_kind="unrecognized")
        ev_type = obj.get("type")
        candidate: dict[str, Any] | None = None
        if ev_type == "resource-snapshot" and isinstance(obj.get("snapshot"), dict):
            candidate = obj["snapshot"]
        elif ev_type is None and isinstance(obj.get("request"), dict):
            candidate = obj
        if candidate is not None:
            clean = _sanitize_http_entry(candidate)
            if clean is not None:
                entries.append(clean)
    return entries


def parse_playwright_trace_zip_bytes(raw_bytes: bytes) -> dict[str, Any]:
    """Đọc Playwright trace ZIP an toàn và trả về payload đã lọc sạch bí mật trong RAM."""
    zf, validated = _open_checked_zip(raw_bytes)
    network_entries: list[tuple[zipfile.ZipInfo, str]] = []
    with zf:
        for info, norm_name in validated:
            if _is_playwright_trace_entry_name(norm_name):
                network_entries.append((info, norm_name))
        if not network_entries:
            raise RuntimeTraceParseError(
                "Lưu trữ ZIP không chứa tệp trace mạng Playwright (.network/.trace)",
                error_kind="unrecognized",
            )
        # Ưu tiên đọc .network trước nếu có cả .network và .trace để tránh đếm trùng resource-snapshot.
        has_network_file = any(name.lower().endswith(".network") for _, name in network_entries)
        selected = (
            [(info, name) for info, name in network_entries if name.lower().endswith(".network")]
            if has_network_file
            else network_entries
        )
        total_read = 0
        http_entries: list[dict[str, Any]] = []
        for info, _name in selected:
            entry_bytes, total_read = _read_zip_entry_bounded(zf, info, total_read)
            http_entries.extend(_parse_playwright_ndjson(entry_bytes))
    return {"_playwright_trace_decoded": True, "http_entries": http_entries}


def sanitize_playwright_dict_payload(payload: dict[str, Any]) -> dict[str, Any]:
    """Chuẩn hóa dict Playwright trace (đã giải mã hoặc `snapshots`)."""
    if payload.get("_playwright_trace_decoded") and isinstance(payload.get("http_entries"), list):
        clean_entries = [c for item in payload["http_entries"] if (c := _sanitize_http_entry(item)) is not None]
        return {"_playwright_trace_decoded": True, "http_entries": clean_entries}
    raw_snaps = payload.get("snapshots")
    if isinstance(raw_snaps, list):
        clean_entries = [c for item in raw_snaps if (c := _sanitize_http_entry(item)) is not None]
        return {"_playwright_trace_decoded": True, "http_entries": clean_entries}
    raise RuntimeTraceParseError("Payload không phải định dạng Playwright trace hợp lệ", error_kind="unrecognized")


def extract_http_observations(payload: dict[str, Any]) -> list[HttpObservation]:
    """Trích và gộp các quan sát HTTP đã lọc sạch bí mật theo `(method, path_pattern, status_code)`."""
    raw_items: list[dict[str, Any]] = []
    if payload.get("_playwright_trace_decoded") and isinstance(payload.get("http_entries"), list):
        for item in payload["http_entries"]:
            clean = _sanitize_http_entry(item)
            if clean is not None:
                raw_items.append(clean)
    elif isinstance(payload.get("log"), dict) and isinstance(payload["log"].get("entries"), list):
        for entry in payload["log"]["entries"]:
            if not isinstance(entry, dict):
                continue
            clean = _sanitize_http_entry(entry)
            if clean is None:
                continue
            if not clean["request_shape"] and isinstance(entry.get("_request_shape"), dict):
                clean["request_shape"] = {
                    k: str(v) for k, v in entry["_request_shape"].items() if isinstance(k, str) and not is_secret_key(k)
                }
            if not clean["response_shape"] and isinstance(entry.get("_response_shape"), dict):
                clean["response_shape"] = {
                    k: str(v) for k, v in entry["_response_shape"].items() if isinstance(k, str) and not is_secret_key(k)
                }
            raw_items.append(clean)

    grouped: dict[tuple[str, str, int | None], HttpObservation] = {}
    for item in raw_items:
        key = (item["method"], item["path_pattern"], item["status_code"])
        obs = grouped.get(key)
        if obs is None:
            obs = HttpObservation(
                method=item["method"],
                path_pattern=item["path_pattern"],
                status_code=item["status_code"],
                count=0,
            )
            grouped[key] = obs
        obs.count += 1
        for field_path, ftype in item["request_shape"].items():
            obs.request_shapes.setdefault(field_path, set()).add(ftype)
        for field_path, ftype in item["response_shape"].items():
            obs.response_shapes.setdefault(field_path, set()).add(ftype)

    return sorted(
        grouped.values(),
        key=lambda o: (o.method, o.path_pattern, -1 if o.status_code is None else o.status_code),
    )


def summarize_observed_shapes(observations: list[HttpObservation]) -> dict[str, dict[str, dict[str, list[str]]]]:
    """Chuyển `HttpObservation` thành map hình dạng trường thuần `{ 'GET /orders/:id': { 'request': ..., 'response': ... } }`."""
    out: dict[str, dict[str, dict[str, list[str]]]] = {}
    for obs in observations:
        key = f"{obs.method} {obs.path_pattern}"
        bucket = out.setdefault(key, {"request": {}, "response": {}})
        for fp, types in obs.request_shapes.items():
            merged = set(bucket["request"].get(fp, ())) | set(types)
            bucket["request"][fp] = sorted(merged)
        for fp, types in obs.response_shapes.items():
            merged = set(bucket["response"].get(fp, ())) | set(types)
            bucket["response"][fp] = sorted(merged)
    return out
