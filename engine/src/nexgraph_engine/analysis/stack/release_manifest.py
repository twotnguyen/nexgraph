"""Kiểm tra tĩnh Release Manifests, Source Maps & ASAR Inspector (G047 / E09).

Hoàn toàn tĩnh và offline:
- Không thực thi binary, JS, script hay build tool.
- Không đọc/lộ `sourcesContent` từ `.map` hoặc inline `data:` source map (`redacted_sources_content=True`).
- Chặn path traversal, symlink thoát `root`, tệp vượt trần dung lượng và lọc qua `SourcePolicy` / `keep_file`.
- Hỗ trợ huỷ tức thì qua `cancel_event` / `is_cancelled`.
"""
from __future__ import annotations

import base64
import csv
import io
import json
import os
import posixpath
import re
import stat
import struct
import threading
import time
import tomllib
import zipfile
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any
from urllib.parse import unquote

from nexgraph_engine.analysis.policy import SourcePolicy, _blocked_name
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.paths import (
    FileTooLargeError,
    UnsafeProjectPathError,
    read_contained_bytes,
    resolve_contained_path,
)
from nexgraph_engine.storage.store.graph_store import GraphStore

DEFAULT_MAX_FILES = 512
DEFAULT_MAX_FILE_BYTES = 4 * 1024 * 1024
DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024
DEFAULT_MAX_DEPTH = 8
DEFAULT_MAX_ENTRIES_PER_ARCHIVE = 2000
DEFAULT_MAX_ASAR_HEADER_BYTES = 2 * 1024 * 1024
DEFAULT_MAX_ASAR_DEPTH = 2
DEFAULT_MAX_SOURCE_MAP_BYTES = 2 * 1024 * 1024
DEFAULT_MAX_GRADLE_CAPABILITIES = 500
DEFAULT_MAX_SECONDS = 10.0

_SKIP_WALK_DIRS = frozenset({
    ".git",
    ".nexgraph",
    ".venv",
    "venv",
    "__pycache__",
    ".mypy_cache",
    ".pytest_cache",
    "node_modules",
    ".dart_tool",
})

_BUNDLE_DIRS = frozenset({
    "dist",
    "build",
    "out",
    "release",
    "bundles",
    ".output",
    "public",
    "artifacts",
})

_SOURCE_ONLY_DIRS = frozenset({"src", "test", "tests", "__tests__", "spec", "specs"})

_BUNDLE_EXTS = frozenset({".js", ".mjs", ".cjs"})
_MAP_EXTS = frozenset({".js.map", ".mjs.map", ".cjs.map", ".css.map", ".map"})

_SOURCE_MAP_URL_RE = re.compile(
    r"^\s*//[#@]\s*sourceMappingURL\s*=\s*(\S+)\s*$",
    re.MULTILINE,
)
_INLINE_DATA_MAP_RE = re.compile(
    r"^data:application/json(?:;[a-z0-9_+.-]+=[^;,]+)*?(;base64)?,(.*)$",
    re.IGNORECASE | re.DOTALL,
)
_SCHEME_URL_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*://")
_GRADLE_REQ_CAP_RE = re.compile(r"""requireCapability\s*\(\s*['"]([^'"]+)['"]\s*\)""")
_GRADLE_CAP_DECL_RE = re.compile(r"""capability\s*\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"](?:\s*,\s*['"]([^'"]+)['"])?\s*\)""")
_GRADLE_STR_DEP_RE = re.compile(
    r"""(?m)^\s*[A-Za-z_][A-Za-z0-9_]*\s*(?:\(\s*|\s+)['"]([^:'"\s]+:[^:'"\s]+(?::[^'"\s)]*)?)['"]"""
)
_PEP600_TAG_RE = re.compile(r"^[A-Za-z0-9_.]+-[A-Za-z0-9_.]+-[A-Za-z0-9_.]+$")


class _ArchiveLimitError(ValueError):
    """Vượt trần kích thước, số lượng entry hoặc độ sâu lồng nhau."""


class _ArchiveFormatError(ValueError):
    """Cấu trúc archive/manifest bị cắt cụt, traversal hoặc không hợp lệ."""


@dataclass(frozen=True)
class ReleaseLimits:
    """Ngưỡng an toàn khi đọc tĩnh các thành phần phát hành."""

    max_files: int = DEFAULT_MAX_FILES
    max_file_bytes: int = DEFAULT_MAX_FILE_BYTES
    max_total_bytes: int = DEFAULT_MAX_TOTAL_BYTES
    max_depth: int = DEFAULT_MAX_DEPTH
    max_entries_per_archive: int = DEFAULT_MAX_ENTRIES_PER_ARCHIVE
    max_asar_header_bytes: int = DEFAULT_MAX_ASAR_HEADER_BYTES
    max_asar_depth: int = DEFAULT_MAX_ASAR_DEPTH
    max_source_map_bytes: int = DEFAULT_MAX_SOURCE_MAP_BYTES
    max_gradle_capabilities: int = DEFAULT_MAX_GRADLE_CAPABILITIES
    max_seconds: float = DEFAULT_MAX_SECONDS


class _BudgetTracker:
    def __init__(
        self,
        limits: ReleaseLimits,
        *,
        cancel_event: threading.Event | None = None,
        is_cancelled: Callable[[], bool] | None = None,
    ) -> None:
        self.limits = limits
        self.cancel_event = cancel_event
        self.is_cancelled_cb = is_cancelled
        self.deadline = time.monotonic() + max(0.0, limits.max_seconds)
        self.bytes_read = 0
        self.cancelled = False
        self.did_time_out = False

    def check_cancelled(self) -> bool:
        if self.cancelled:
            return True
        if self.cancel_event is not None and self.cancel_event.is_set():
            self.cancelled = True
            return True
        if self.is_cancelled_cb is not None and self.is_cancelled_cb():
            self.cancelled = True
            return True
        return False

    def timed_out(self) -> bool:
        if self.did_time_out:
            return True
        if time.monotonic() > self.deadline:
            self.did_time_out = True
            return True
        return False

    def can_consume(self, amount: int) -> bool:
        return self.bytes_read + max(0, amount) <= self.limits.max_total_bytes

    def consume(self, amount: int) -> bool:
        if amount < 0 or not self.can_consume(amount):
            return False
        self.bytes_read += amount
        return True


def _make_entry(
    bundle_path: str,
    fmt: str,
    status: str,
    *,
    package_name: str | None = None,
    version: str | None = None,
    source_files: list[str] | None = None,
    warning: str | None = None,
    metadata: dict[str, Any] | None = None,
) -> dict[str, Any]:
    entry: dict[str, Any] = {
        "bundle_path": bundle_path,
        "format": fmt,
        "package_name": package_name,
        "version": version,
        "status": status,
        "source_files": sorted(set(source_files or [])),
        "warning": warning,
    }
    if metadata:
        entry["metadata"] = metadata
    return entry


def _has_unsafe_rel_syntax(raw: str) -> bool:
    if not raw or "\x00" in raw or "\\" in raw:
        return True
    if raw.startswith("/") or (len(raw) >= 2 and raw[1] == ":" and raw[0].isalpha()):
        return True
    if ":" in raw and os.name == "nt":
        return True
    parts = PurePosixPath(raw).parts
    return not parts or ".." in parts or "." in parts


def _is_sensitive_rel(rel: str) -> bool:
    parts = PurePosixPath(rel).parts
    return bool(parts) and _blocked_name(parts)


def _is_allowed_rel(
    root: Path,
    rel: str,
    keep_file: Callable[[str], bool] | None,
    source_policy: SourcePolicy | None,
) -> bool:
    if _has_unsafe_rel_syntax(rel) or _is_sensitive_rel(rel):
        return False
    if source_policy is not None and not source_policy.allows(rel):
        return False
    return not (keep_file is not None and not keep_file(rel))


def _check_existing_path_not_symlink(root: Path, rel: str) -> bool:
    """Kiểm tra mọi thành phần tồn tại trên đĩa dưới `root` không phải symlink thoát root."""
    canonical_root = root.resolve()
    cursor = canonical_root
    for part in PurePosixPath(rel).parts:
        cursor = cursor / part
        try:
            st = cursor.lstat()
        except FileNotFoundError:
            return True
        except OSError:
            return False
        if stat.S_ISLNK(st.st_mode):
            return False
    try:
        resolved = cursor.resolve()
    except OSError:
        return False
    return resolved.is_relative_to(canonical_root)


def _validate_repo_path(
    root: Path,
    rel: str,
    keep_file: Callable[[str], bool] | None,
    source_policy: SourcePolicy | None,
) -> tuple[bool, str | None]:
    if _has_unsafe_rel_syntax(rel):
        return False, "Đường dẫn ngoài phạm vi hoặc không hợp lệ"
    if _is_sensitive_rel(rel):
        return False, "Nguồn nhạy cảm bị chặn"
    if source_policy is not None:
        try:
            source_policy.resolve(rel)
        except ApiError:
            return False, "Bị loại bởi SourcePolicy"
    if keep_file is not None and not keep_file(rel):
        return False, "Bị loại bởi SourcePolicy"
    if not _check_existing_path_not_symlink(root, rel):
        return False, "Từ chối symlink hoặc đường dẫn thoát thư mục dự án"
    return True, None


def _safe_read_bytes(
    root: Path,
    rel: str,
    *,
    max_bytes: int,
    budget: _BudgetTracker,
) -> tuple[bytes | None, str | None, str | None]:
    """Đọc byte trong `root` có giới hạn kích thước & tổng ngân sách. Trả `(data, status_err, warning)`."""
    if budget.check_cancelled():
        return None, None, None
    try:
        resolved = resolve_contained_path(root, rel, max_bytes=max_bytes, must_be_file=True)
        size = resolved.lstat().st_size
    except FileNotFoundError:
        return None, "unreadable", f"Không tìm thấy tệp: {rel}"
    except FileTooLargeError:
        return None, "exceeds_limit", f"Vượt trần kích thước ({max_bytes} bytes)"
    except UnsafeProjectPathError as exc:
        return None, "unreadable", str(exc)

    if not budget.can_consume(size):
        return None, "exceeds_limit", f"Vượt tổng trần đọc ({budget.limits.max_total_bytes} bytes)"

    try:
        _, data = read_contained_bytes(root, rel, max_bytes=max_bytes)
    except FileTooLargeError:
        return None, "exceeds_limit", f"Vượt trần kích thước ({max_bytes} bytes)"
    except (FileNotFoundError, UnsafeProjectPathError, OSError) as exc:
        return None, "unreadable", str(exc)

    budget.consume(len(data))
    return data, None, None


def _resolve_source_map_source(
    root: Path,
    map_dir: str,
    source_root: str,
    raw_source: str,
    keep_file: Callable[[str], bool] | None,
    source_policy: SourcePolicy | None,
) -> tuple[str | None, str | None]:
    """Chuẩn hoá và kiểm tra một mục `sources[i]` trong source map."""
    src = raw_source.strip()
    if not src or "\x00" in src or "\\" in src:
        return None, "Đường nguồn source map không hợp lệ"
    if _SCHEME_URL_RE.match(src) or src.startswith(("data:", "node:")):
        return None, "Bỏ qua đường nguồn ngoài phạm vi hoặc URL"
    if src.startswith("/") or (len(src) >= 2 and src[1] == ":" and src[0].isalpha()):
        return None, "Từ chối đường dẫn tuyệt đối trong source map"

    sroot = source_root.strip()
    if sroot:
        if "\x00" in sroot or "\\" in sroot or _SCHEME_URL_RE.match(sroot) or sroot.startswith("/"):
            return None, "sourceRoot không hợp lệ hoặc ngoài phạm vi"
        joined = posixpath.join(map_dir, sroot, src) if map_dir else posixpath.join(sroot, src)
    else:
        joined = posixpath.join(map_dir, src) if map_dir else src

    normalized = posixpath.normpath(joined)
    if (
        not normalized
        or normalized == "."
        or normalized == ".."
        or normalized.startswith("../")
        or normalized.startswith("/")
    ):
        return None, "Đường nguồn vượt ra ngoài thư mục gốc dự án"

    ok, err = _validate_repo_path(root, normalized, keep_file, source_policy)
    if not ok:
        return None, err
    return normalized, None


def _extract_sources_from_map_json(
    root: Path,
    map_dir: str,
    raw_map_bytes: bytes,
    keep_file: Callable[[str], bool] | None,
    source_policy: SourcePolicy | None,
    max_entries: int,
) -> tuple[list[str], list[str], bool]:
    """Giải mã JSON source map tĩnh, luôn xoá `sourcesContent` và lọc từng đường nguồn."""
    try:
        parsed = json.loads(raw_map_bytes.decode("utf-8", errors="replace"))
    except ValueError:
        return [], ["Source map JSON không hợp lệ"], False

    if not isinstance(parsed, dict):
        return [], ["Source map không phải đối tượng JSON"], False

    # Bảo mật tuyệt đối: xoá ngay sourcesContent nếu có, không bao giờ giữ lại hay log.
    parsed.pop("sourcesContent", None)

    sources_raw = parsed.get("sources")
    if not isinstance(sources_raw, list):
        return [], ["Source map thiếu danh sách sources"], False

    source_root = parsed.get("sourceRoot")
    sroot_str = source_root if isinstance(source_root, str) else ""

    resolved_sources: list[str] = []
    warnings: list[str] = []
    for idx, item in enumerate(sources_raw):
        if idx >= max_entries:
            warnings.append(f"Cắt danh sách sources vượt trần {max_entries} mục")
            break
        if not isinstance(item, str):
            continue
        safe_src, err = _resolve_source_map_source(
            root, map_dir, sroot_str, item, keep_file, source_policy
        )
        if safe_src is not None:
            resolved_sources.append(safe_src)
        elif err and err not in warnings:
            warnings.append(err)

    return sorted(set(resolved_sources)), warnings, True


def _decode_inline_data_source_map(url: str, max_bytes: int) -> tuple[bytes | None, str | None, str | None]:
    """Giải mã inline `data:application/json...` offline (0 fetch mạng). Trả `(bytes, status_err, warning)`."""
    m = _INLINE_DATA_MAP_RE.match(url.strip())
    if not m:
        return None, "unreadable", "Inline data source map không đúng định dạng JSON"
    is_base64 = bool(m.group(1))
    payload = m.group(2).strip()
    if len(payload) > max_bytes * 2:
        return None, "exceeds_limit", f"Inline source map vượt trần ({max_bytes} bytes)"

    try:
        if is_base64:
            padded = payload + "=" * (-len(payload) % 4)
            decoded = base64.b64decode(padded, validate=True)
        else:
            decoded = unquote(payload).encode("utf-8", errors="replace")
    except ValueError:
        return None, "unreadable", "Inline data source map base64 bị lỗi"

    if len(decoded) > max_bytes:
        return None, "exceeds_limit", f"Inline source map giải mã vượt trần ({max_bytes} bytes)"
    return decoded, None, None


def _inspect_js_bundle(
    root: Path,
    rel: str,
    *,
    budget: _BudgetTracker,
    keep_file: Callable[[str], bool] | None,
    source_policy: SourcePolicy | None,
    paired_maps: set[str],
) -> dict[str, Any]:
    raw_js, err_status, err_warn = _safe_read_bytes(
        root, rel, max_bytes=budget.limits.max_file_bytes, budget=budget
    )
    if raw_js is None:
        return _make_entry(rel, "source_map", err_status or "unreadable", warning=err_warn)

    text = raw_js.decode("utf-8", errors="replace")
    matches = _SOURCE_MAP_URL_RE.findall(text)
    bundle_dir = posixpath.dirname(rel)

    if matches:
        url = matches[-1].strip()
        if url.lower().startswith("data:"):
            map_bytes, dm_status, dm_warn = _decode_inline_data_source_map(
                url, budget.limits.max_source_map_bytes
            )
            if map_bytes is None:
                return _make_entry(rel, "source_map", dm_status or "unreadable", warning=dm_warn)
            if not budget.consume(len(map_bytes)):
                return _make_entry(rel, "source_map", "exceeds_limit", warning="Vượt tổng trần đọc khi giải mã inline source map")
            sources, warns, valid_json = _extract_sources_from_map_json(
                root, bundle_dir, map_bytes, keep_file, source_policy, budget.limits.max_entries_per_archive
            )
            if not valid_json:
                return _make_entry(rel, "source_map", "unreadable", warning="; ".join(warns))
            status = "mapped" if sources else "unreadable"
            return _make_entry(
                rel,
                "source_map",
                status,
                source_files=sources,
                warning="; ".join(warns) if warns else None,
                metadata={"inline_source_map": True},
            )

        if _SCHEME_URL_RE.match(url) or url.startswith("//"):
            return _make_entry(
                rel,
                "source_map",
                "unmapped",
                warning="Bỏ qua sourceMappingURL ngoài phạm vi cục bộ (không fetch mạng)",
            )

        if (
            "\x00" in url
            or "\\" in url
            or url.startswith("/")
            or (len(url) >= 2 and url[1] == ":" and url[0].isalpha())
            or (os.name == "nt" and ":" in url)
        ):
            return _make_entry(rel, "source_map", "unreadable", warning="Đường dẫn sourceMappingURL không hợp lệ")

        map_rel = posixpath.normpath(posixpath.join(bundle_dir, url) if bundle_dir else url)
        if not map_rel or map_rel in (".", "..") or map_rel.startswith("../") or map_rel.startswith("/"):
            return _make_entry(rel, "source_map", "unreadable", warning="Đường dẫn sourceMappingURL vượt ngoài phạm vi dự án")
        ok, path_warn = _validate_repo_path(root, map_rel, keep_file, source_policy)
        if not ok:
            return _make_entry(rel, "source_map", "unreadable", warning=path_warn)
        paired_maps.add(map_rel)
        return _read_and_parse_map_file(
            root,
            bundle_path=rel,
            map_rel=map_rel,
            budget=budget,
            keep_file=keep_file,
            source_policy=source_policy,
        )

    # Không có comment sourceMappingURL: kiểm thử xem có tệp `<bundle>.map` nằm cạnh không.
    sibling_map = f"{rel}.map"
    if _is_allowed_rel(root, sibling_map, keep_file, source_policy) and (root / sibling_map).exists():
        if not _check_existing_path_not_symlink(root, sibling_map):
            return _make_entry(rel, "source_map", "unreadable", warning="Từ chối source map symlink")
        paired_maps.add(sibling_map)
        return _read_and_parse_map_file(
            root,
            bundle_path=rel,
            map_rel=sibling_map,
            budget=budget,
            keep_file=keep_file,
            source_policy=source_policy,
        )

    return _make_entry(
        rel,
        "source_map",
        "unmapped",
        warning="Thiếu source map (chưa đối chiếu được với mã nguồn)",
    )


def _read_and_parse_map_file(
    root: Path,
    *,
    bundle_path: str,
    map_rel: str,
    budget: _BudgetTracker,
    keep_file: Callable[[str], bool] | None,
    source_policy: SourcePolicy | None,
) -> dict[str, Any]:
    map_bytes, err_status, err_warn = _safe_read_bytes(
        root, map_rel, max_bytes=budget.limits.max_source_map_bytes, budget=budget
    )
    if map_bytes is None:
        return _make_entry(bundle_path, "source_map", err_status or "unreadable", warning=err_warn)

    map_dir = posixpath.dirname(map_rel)
    sources, warns, valid_json = _extract_sources_from_map_json(
        root, map_dir, map_bytes, keep_file, source_policy, budget.limits.max_entries_per_archive
    )
    if not valid_json:
        return _make_entry(bundle_path, "source_map", "unreadable", warning="; ".join(warns))
    status = "mapped" if sources else "unreadable"
    return _make_entry(
        bundle_path,
        "source_map",
        status,
        source_files=sources,
        warning="; ".join(warns) if warns else None,
        metadata={"map_file": map_rel},
    )


def _read_asar_header_at(
    stream: Any,
    base_offset: int,
    limit_end: int,
    max_header_bytes: int,
) -> tuple[dict[str, Any], int]:
    """Đọc header Pickle + JSON của ASAR tại `base_offset`, trả `(header_dict, data_offset)`."""
    if limit_end - base_offset < 16:
        raise _ArchiveFormatError("Header ASAR bị cắt cụt (< 16 byte)")
    stream.seek(base_offset)
    prefix = stream.read(16)
    if len(prefix) < 16:
        raise _ArchiveFormatError("Header ASAR bị cắt cụt")

    u0, header_pickle_size, header_payload_size, json_len = struct.unpack("<IIII", prefix)
    if u0 != 4 or header_pickle_size < 8 or header_payload_size < 4:
        raise _ArchiveFormatError("Header ASAR pickle không hợp lệ")
    if json_len > max_header_bytes or header_pickle_size > max_header_bytes + 16:
        raise _ArchiveLimitError(f"Header ASAR vượt trần {max_header_bytes} bytes")
    if base_offset + 16 + json_len > limit_end or base_offset + 8 + header_pickle_size > limit_end:
        raise _ArchiveFormatError("Header ASAR vượt quá kích thước tệp (bị cắt cụt)")
    if header_pickle_size < 8 + json_len or header_payload_size < 4 + json_len:
        raise _ArchiveFormatError("Độ dài payload header ASAR không khớp")

    raw_json = stream.read(json_len)
    if len(raw_json) != json_len:
        raise _ArchiveFormatError("Không đọc đủ byte JSON header ASAR")
    try:
        header = json.loads(raw_json.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise _ArchiveFormatError("JSON header ASAR không hợp lệ") from exc

    if not isinstance(header, dict) or not isinstance(header.get("files"), dict):
        raise _ArchiveFormatError("Header ASAR thiếu mục 'files'")
    return header, base_offset + 8 + header_pickle_size


def _validate_asar_entry_name(name: str) -> bool:
    if not name or name in (".", "..") or "\x00" in name or "/" in name or "\\" in name:
        return False
    return not (os.name == "nt" and ":" in name)


@dataclass
class _AsarWalkState:
    entries: list[str]
    warnings: list[str]
    seen_paths: set[str]
    nested_asars: list[str]
    unpacked_count: int = 0
    package_name: str | None = None
    version: str | None = None
    truncated: bool = False


def _read_asar_package_json(
    stream: Any,
    offset: int,
    size: int,
    state: _AsarWalkState,
    budget: _BudgetTracker,
) -> None:
    if size > 256 * 1024 or not budget.consume(size):
        return
    stream.seek(offset)
    pkg_raw = stream.read(size)
    try:
        pkg_data = json.loads(pkg_raw.decode("utf-8", errors="replace"))
    except ValueError:
        return
    if isinstance(pkg_data, dict):
        if isinstance(pkg_data.get("name"), str):
            state.package_name = pkg_data["name"]
        if isinstance(pkg_data.get("version"), str):
            state.version = pkg_data["version"]


def _inspect_asar_file_entry(
    stream: Any,
    meta: dict[str, Any],
    *,
    inner_rel: str,
    data_offset: int,
    limit_end: int,
    nested_depth: int,
    state: _AsarWalkState,
    budget: _BudgetTracker,
    keep_file: Callable[[str], bool] | None,
    source_policy: SourcePolicy | None,
) -> None:
    if bool(meta.get("unpacked")):
        state.unpacked_count += 1
    else:
        raw_off = meta.get("offset")
        raw_size = meta.get("size")
        try:
            entry_offset = int(raw_off) if raw_off is not None else -1
            entry_size = int(raw_size) if raw_size is not None else -1
        except (TypeError, ValueError) as exc:
            raise _ArchiveFormatError(f"Offset/size entry ASAR không hợp lệ: {inner_rel}") from exc
        if entry_offset < 0 or entry_size < 0 or data_offset + entry_offset + entry_size > limit_end:
            raise _ArchiveFormatError(f"Entry ASAR vượt biên tệp (bị cắt cụt): {inner_rel}")

        if inner_rel.lower().endswith(".asar"):
            state.nested_asars.append(inner_rel)
            if nested_depth + 1 > budget.limits.max_asar_depth:
                raise _ArchiveLimitError(
                    f"ASAR lồng nhau vượt trần độ sâu ({budget.limits.max_asar_depth}): {inner_rel}"
                )
            if entry_size > budget.limits.max_file_bytes:
                raise _ArchiveLimitError(f"ASAR lồng nhau vượt trần kích thước: {inner_rel}")
            _inspect_asar_stream(
                stream,
                base_offset=data_offset + entry_offset,
                limit_end=data_offset + entry_offset + entry_size,
                nested_depth=nested_depth + 1,
                prefix=f"{inner_rel}!/",
                state=state,
                budget=budget,
                keep_file=keep_file,
                source_policy=source_policy,
            )
            return

        if inner_rel == "package.json" and nested_depth == 0:
            _read_asar_package_json(stream, data_offset + entry_offset, entry_size, state, budget)

    check_rel = inner_rel.split("!/")[-1]
    if _is_sensitive_rel(check_rel):
        msg = "Bỏ qua entry nhạy cảm trong ASAR"
        if msg not in state.warnings:
            state.warnings.append(msg)
        return
    if (source_policy is not None and not source_policy.allows(check_rel)) or (
        keep_file is not None and not keep_file(check_rel)
    ):
        return
    state.entries.append(inner_rel)


def _inspect_asar_node(
    stream: Any,
    files_map: dict[str, Any],
    *,
    data_offset: int,
    limit_end: int,
    prefix: str,
    dir_depth: int,
    nested_depth: int,
    state: _AsarWalkState,
    budget: _BudgetTracker,
    keep_file: Callable[[str], bool] | None,
    source_policy: SourcePolicy | None,
) -> None:
    if dir_depth > 64:
        raise _ArchiveLimitError("Độ sâu thư mục ASAR vượt trần")

    for name, meta in sorted(files_map.items()):
        if budget.check_cancelled():
            return
        if len(state.entries) >= budget.limits.max_entries_per_archive:
            state.truncated = True
            msg = f"Số entry ASAR vượt trần {budget.limits.max_entries_per_archive}"
            if msg not in state.warnings:
                state.warnings.append(msg)
            return
        if not _validate_asar_entry_name(str(name)):
            raise _ArchiveFormatError(f"Tên entry ASAR chứa traversal hoặc ký tự không an toàn: {name!r}")
        if not isinstance(meta, dict):
            raise _ArchiveFormatError(f"Metadata entry ASAR không hợp lệ: {name!r}")

        inner_rel = f"{prefix}{name}"
        norm_key = inner_rel.lower() if os.name == "nt" else inner_rel
        if norm_key in state.seen_paths:
            msg = f"Entry ASAR trùng lặp: {inner_rel}"
            if msg not in state.warnings:
                state.warnings.append(msg)
            continue
        state.seen_paths.add(norm_key)

        sub_files = meta.get("files")
        if isinstance(sub_files, dict):
            _inspect_asar_node(
                stream,
                sub_files,
                data_offset=data_offset,
                limit_end=limit_end,
                prefix=f"{inner_rel}/",
                dir_depth=dir_depth + 1,
                nested_depth=nested_depth,
                state=state,
                budget=budget,
                keep_file=keep_file,
                source_policy=source_policy,
            )
            continue

        _inspect_asar_file_entry(
            stream,
            meta,
            inner_rel=inner_rel,
            data_offset=data_offset,
            limit_end=limit_end,
            nested_depth=nested_depth,
            state=state,
            budget=budget,
            keep_file=keep_file,
            source_policy=source_policy,
        )


def _inspect_asar_stream(
    stream: Any,
    *,
    base_offset: int,
    limit_end: int,
    nested_depth: int,
    prefix: str,
    state: _AsarWalkState,
    budget: _BudgetTracker,
    keep_file: Callable[[str], bool] | None,
    source_policy: SourcePolicy | None,
) -> None:
    if budget.check_cancelled():
        return
    header, data_offset = _read_asar_header_at(
        stream, base_offset, limit_end, budget.limits.max_asar_header_bytes
    )
    if not budget.consume(data_offset - base_offset):
        raise _ArchiveLimitError("Header ASAR vượt tổng trần đọc")
    _inspect_asar_node(
        stream,
        header["files"],
        data_offset=data_offset,
        limit_end=limit_end,
        prefix=prefix,
        dir_depth=0,
        nested_depth=nested_depth,
        state=state,
        budget=budget,
        keep_file=keep_file,
        source_policy=source_policy,
    )


def inspect_asar_file(
    root: Path,
    rel: str,
    *,
    limits: ReleaseLimits | None = None,
    budget: _BudgetTracker | None = None,
    keep_file: Callable[[str], bool] | None = None,
    source_policy: SourcePolicy | None = None,
) -> dict[str, Any]:
    """Đọc thuần header ASAR (và nested ASAR có trần độ sâu/kích thước + huỷ sạch)."""
    eff_limits = limits or ReleaseLimits()
    eff_budget = budget or _BudgetTracker(eff_limits)
    if eff_budget.check_cancelled():
        return _make_entry(rel, "asar", "unreadable", warning="Đã huỷ trước khi đọc ASAR")

    ok, err = _validate_repo_path(root, rel, keep_file, source_policy)
    if not ok:
        return _make_entry(rel, "asar", "unreadable", warning=err)

    try:
        resolved = resolve_contained_path(root, rel, max_bytes=eff_limits.max_file_bytes, must_be_file=True)
    except FileTooLargeError:
        return _make_entry(rel, "asar", "exceeds_limit", warning=f"ASAR vượt trần {eff_limits.max_file_bytes} bytes")
    except (FileNotFoundError, UnsafeProjectPathError) as exc:
        return _make_entry(rel, "asar", "unreadable", warning=str(exc))

    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    state = _AsarWalkState(entries=[], warnings=[], seen_paths=set(), nested_asars=[])
    try:
        fd = os.open(resolved, flags)
        with os.fdopen(fd, "rb") as stream:
            st = os.fstat(stream.fileno())
            if not stat.S_ISREG(st.st_mode):
                return _make_entry(rel, "asar", "unreadable", warning="ASAR không phải tệp thường")
            if st.st_size > eff_limits.max_file_bytes:
                return _make_entry(
                    rel, "asar", "exceeds_limit", warning=f"ASAR vượt trần {eff_limits.max_file_bytes} bytes"
                )
            _inspect_asar_stream(
                stream,
                base_offset=0,
                limit_end=st.st_size,
                nested_depth=0,
                prefix="",
                state=state,
                budget=eff_budget,
                keep_file=keep_file,
                source_policy=source_policy,
            )
    except _ArchiveLimitError as exc:
        return _make_entry(
            rel,
            "asar",
            "exceeds_limit",
            package_name=state.package_name,
            version=state.version,
            source_files=state.entries,
            warning=str(exc),
            metadata={"nested_asars": state.nested_asars},
        )
    except (_ArchiveFormatError, OSError) as exc:
        return _make_entry(
            rel,
            "asar",
            "unreadable",
            package_name=state.package_name,
            version=state.version,
            warning=str(exc),
        )

    if eff_budget.cancelled:
        return _make_entry(
            rel,
            "asar",
            "unreadable",
            package_name=state.package_name,
            version=state.version,
            source_files=state.entries,
            warning="Đã huỷ khi đang đọc ASAR",
            metadata={"nested_asars": state.nested_asars},
        )

    status = "exceeds_limit" if state.truncated else ("mapped" if state.entries else "declared_only")
    return _make_entry(
        rel,
        "asar",
        status,
        package_name=state.package_name,
        version=state.version,
        source_files=state.entries,
        warning="; ".join(state.warnings) if state.warnings else None,
        metadata={
            "entry_count": len(state.entries),
            "nested_asars": state.nested_asars,
            "unpacked_count": state.unpacked_count,
        },
    )


def _is_oci_document(data: dict[str, Any]) -> bool:
    media_type = str(data.get("mediaType") or "").lower()
    if "application/vnd.oci." in media_type or "application/vnd.docker." in media_type:
        return True
    if "artifactType" in data or "subject" in data:
        return True
    return data.get("schemaVersion") == 2 and (
        isinstance(data.get("manifests"), list) or isinstance(data.get("layers"), list)
    )


def _as_dict(val: Any) -> dict[str, Any]:
    return val if isinstance(val, dict) else {}


def _as_list(val: Any) -> list[Any]:
    return val if isinstance(val, list) else []


def _inspect_oci_file(
    root: Path,
    rel: str,
    *,
    budget: _BudgetTracker,
    keep_file: Callable[[str], bool] | None,
    source_policy: SourcePolicy | None,
) -> dict[str, Any] | None:
    raw, err_status, err_warn = _safe_read_bytes(
        root, rel, max_bytes=budget.limits.max_file_bytes, budget=budget
    )
    if raw is None:
        return _make_entry(rel, "oci", err_status or "unreadable", warning=err_warn)
    try:
        data = json.loads(raw.decode("utf-8", errors="replace"))
    except ValueError:
        return None
    if not isinstance(data, dict) or not _is_oci_document(data):
        return None

    annotations = _as_dict(data.get("annotations"))
    config = _as_dict(data.get("config"))
    artifact_type = data.get("artifactType") if isinstance(data.get("artifactType"), str) else None
    if artifact_type is None and isinstance(config.get("mediaType"), str):
        artifact_type = config["mediaType"]

    subject_out: dict[str, Any] | None = None
    raw_subject = data.get("subject")
    if isinstance(raw_subject, dict):
        subject_out = {
            "mediaType": raw_subject.get("mediaType"),
            "digest": raw_subject.get("digest"),
            "size": raw_subject.get("size"),
        }
        if isinstance(raw_subject.get("artifactType"), str):
            subject_out["artifactType"] = raw_subject["artifactType"]

    manifests_raw = _as_list(data.get("manifests"))
    layers_raw = _as_list(data.get("layers"))

    source_files: list[str] = []
    warnings: list[str] = []
    for cand_key in ("org.opencontainers.image.source", "org.opencontainers.image.documentation"):
        val = annotations.get(cand_key)
        if isinstance(val, str) and not _SCHEME_URL_RE.match(val):
            ok, warn = _validate_repo_path(root, val, keep_file, source_policy)
            if ok:
                source_files.append(val)
            elif warn and warn not in warnings:
                warnings.append(warn)

    descriptors = manifests_raw[: budget.limits.max_entries_per_archive]
    if len(manifests_raw) > budget.limits.max_entries_per_archive:
        warnings.append(f"Cắt danh sách OCI manifests vượt trần {budget.limits.max_entries_per_archive}")

    pkg_name = (
        annotations.get("org.opencontainers.image.title")
        or annotations.get("org.opencontainers.image.ref.name")
        or artifact_type
        or posixpath.basename(rel)
    )
    version = annotations.get("org.opencontainers.image.version")
    if not isinstance(version, str):
        version = None

    meta: dict[str, Any] = {
        "media_type": data.get("mediaType"),
        "artifact_type": artifact_type,
        "subject": subject_out,
        "manifests_count": len(descriptors),
        "layers_count": min(len(layers_raw), budget.limits.max_entries_per_archive),
    }
    status = "mapped" if source_files else "declared_only"
    return _make_entry(
        rel,
        "oci",
        status,
        package_name=str(pkg_name) if pkg_name else None,
        version=version,
        source_files=source_files,
        warning="; ".join(warnings) if warnings else None,
        metadata=meta,
    )


def _parse_gradle_module_json(
    text: str,
    rel: str,
    budget: _BudgetTracker,
) -> dict[str, Any]:
    try:
        data = json.loads(text)
    except ValueError:
        return _make_entry(rel, "gradle", "unreadable", warning="Gradle module metadata JSON không hợp lệ")
    if not isinstance(data, dict):
        return _make_entry(rel, "gradle", "unreadable", warning="Gradle module metadata không phải object")

    comp = _as_dict(data.get("component"))
    grp, mod = comp.get("group"), comp.get("module")
    pkg_name = f"{grp}:{mod}" if isinstance(grp, str) and isinstance(mod, str) else None
    version = comp.get("version") if isinstance(comp.get("version"), str) else None

    capabilities: list[str] = []
    deps: list[str] = []
    warnings: list[str] = []
    cap_limit = budget.limits.max_gradle_capabilities

    for var in _as_list(data.get("variants"))[: budget.limits.max_entries_per_archive]:
        if not isinstance(var, dict):
            continue
        _collect_gradle_variant(var, cap_limit, capabilities, deps, warnings)

    return _make_entry(
        rel,
        "gradle",
        "declared_only",
        package_name=pkg_name,
        version=version,
        warning="; ".join(dict.fromkeys(warnings)) if warnings else None,
        metadata={
            "capabilities": list(dict.fromkeys(capabilities)),
            "dependencies_count": len(dict.fromkeys(deps)),
        },
    )


def _collect_gradle_variant(
    var: dict[str, Any],
    cap_limit: int,
    capabilities: list[str],
    deps: list[str],
    warnings: list[str],
) -> None:
    for cap in _as_list(var.get("capabilities")):
        if len(capabilities) >= cap_limit:
            warnings.append(f"Cắt Gradle capabilities vượt trần {cap_limit}")
            break
        if isinstance(cap, dict) and cap.get("group") and cap.get("name"):
            ver_part = f":{cap['version']}" if cap.get("version") else ""
            capabilities.append(f"{cap['group']}:{cap['name']}{ver_part}")

    for dep in _as_list(var.get("dependencies")):
        if not isinstance(dep, dict):
            continue
        if dep.get("group") and dep.get("module"):
            deps.append(f"{dep['group']}:{dep['module']}")
        for rcap in _as_list(dep.get("requestedCapabilities")):
            if (
                len(capabilities) < cap_limit
                and isinstance(rcap, dict)
                and rcap.get("group")
                and rcap.get("name")
            ):
                capabilities.append(f"{rcap['group']}:{rcap['name']}")

    for fitem in _as_list(var.get("files")):
        if isinstance(fitem, dict) and isinstance(fitem.get("url"), str) and _has_unsafe_rel_syntax(fitem["url"]):
            warnings.append("Từ chối đường dẫn file không an toàn trong Gradle module")


def _inspect_gradle_file(
    root: Path,
    rel: str,
    *,
    budget: _BudgetTracker,
    keep_file: Callable[[str], bool] | None,
    source_policy: SourcePolicy | None,
) -> dict[str, Any]:
    del keep_file, source_policy
    raw, err_status, err_warn = _safe_read_bytes(
        root, rel, max_bytes=budget.limits.max_file_bytes, budget=budget
    )
    if raw is None:
        return _make_entry(rel, "gradle", err_status or "unreadable", warning=err_warn)

    text = raw.decode("utf-8", errors="replace")
    if rel.lower().endswith(".module"):
        return _parse_gradle_module_json(text, rel, budget)

    warnings: list[str] = []
    capabilities: list[str] = []
    deps: list[str] = []
    cap_limit = budget.limits.max_gradle_capabilities

    for m in _GRADLE_REQ_CAP_RE.finditer(text):
        if len(capabilities) >= cap_limit:
            warnings.append(f"Cắt Gradle capabilities vượt trần {cap_limit}")
            break
        capabilities.append(m.group(1).strip())
    for m in _GRADLE_CAP_DECL_RE.finditer(text):
        if len(capabilities) >= cap_limit:
            if not warnings:
                warnings.append(f"Cắt Gradle capabilities vượt trần {cap_limit}")
            break
        ver_part = f":{m.group(3)}" if m.group(3) else ""
        capabilities.append(f"{m.group(1)}:{m.group(2)}{ver_part}")
    for m in _GRADLE_STR_DEP_RE.finditer(text):
        if len(deps) >= budget.limits.max_entries_per_archive:
            break
        deps.append(m.group(1))

    return _make_entry(
        rel,
        "gradle",
        "declared_only",
        package_name=posixpath.dirname(rel) or "gradle-root",
        version=None,
        warning="; ".join(warnings) if warnings else None,
        metadata={
            "capabilities": list(dict.fromkeys(capabilities)),
            "dependencies_count": len(dict.fromkeys(deps)),
        },
    )


def _parse_cargo_toml_file(
    root: Path,
    rel: str,
    base: str,
    text: str,
    *,
    budget: _BudgetTracker,
    keep_file: Callable[[str], bool] | None,
    source_policy: SourcePolicy | None,
) -> dict[str, Any]:
    try:
        data = tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        return _make_entry(rel, "cargo", "unreadable", warning="Cargo TOML không hợp lệ")

    registries: list[str] = []
    warnings: list[str] = []
    pkg_count = 0
    pkg_name: str | None = None
    version: str | None = None

    if base == "cargo.lock":
        for idx, pkg in enumerate(_as_list(data.get("package"))):
            if idx >= budget.limits.max_entries_per_archive:
                warnings.append(f"Cắt Cargo.lock vượt trần {budget.limits.max_entries_per_archive} gói")
                break
            if not isinstance(pkg, dict):
                continue
            pkg_count += 1
            if pkg_name is None and isinstance(pkg.get("name"), str):
                pkg_name = pkg["name"]
                version = str(pkg.get("version") or "") or None
            src = str(pkg.get("source") or "").strip()
            if src.startswith("path+"):
                ok, pwarn = _validate_repo_path(root, src.removeprefix("path+"), keep_file, source_policy)
                if not ok and pwarn and pwarn not in warnings:
                    warnings.append(pwarn)
            elif src and src not in registries:
                registries.append(src)
    else:
        for rname, rcfg in _as_dict(data.get("registries")).items():
            if isinstance(rcfg, dict) and isinstance(rcfg.get("index"), str):
                registries.append(f"{rname}:{rcfg['index']}")

    return _make_entry(
        rel,
        "cargo",
        "declared_only",
        package_name=pkg_name,
        version=version,
        warning="; ".join(warnings) if warnings else None,
        metadata={"packages_count": pkg_count, "registries": registries},
    )


def _inspect_cargo_file(
    root: Path,
    rel: str,
    *,
    budget: _BudgetTracker,
    keep_file: Callable[[str], bool] | None,
    source_policy: SourcePolicy | None,
) -> dict[str, Any]:
    raw, err_status, err_warn = _safe_read_bytes(
        root, rel, max_bytes=budget.limits.max_file_bytes, budget=budget
    )
    if raw is None:
        return _make_entry(rel, "cargo", err_status or "unreadable", warning=err_warn)

    text = raw.decode("utf-8", errors="replace")
    base = posixpath.basename(rel).lower()
    if base in ("cargo.lock", "config.toml"):
        return _parse_cargo_toml_file(
            root, rel, base, text, budget=budget, keep_file=keep_file, source_policy=source_policy
        )

    registries: list[str] = []
    warnings: list[str] = []
    pkg_count = 0
    pkg_name: str | None = None
    version: str | None = None
    yanked_count = 0

    for idx, line in enumerate(text.splitlines()):
        if not line.strip():
            continue
        if idx >= budget.limits.max_entries_per_archive:
            warnings.append(f"Cắt Cargo registry index vượt trần {budget.limits.max_entries_per_archive}")
            break
        try:
            rec = json.loads(line)
        except ValueError:
            return _make_entry(rel, "cargo", "unreadable", warning="Cargo registry-index JSON không hợp lệ")
        if not isinstance(rec, dict) or not rec.get("name") or not rec.get("vers"):
            continue
        pkg_count += 1
        if pkg_name is None:
            pkg_name = str(rec["name"])
        version = str(rec["vers"])
        if rec.get("yanked"):
            yanked_count += 1
    if yanked_count:
        registries.append(f"yanked:{yanked_count}")

    return _make_entry(
        rel,
        "cargo",
        "declared_only",
        package_name=pkg_name,
        version=version,
        warning="; ".join(warnings) if warnings else None,
        metadata={"packages_count": pkg_count, "registries": registries},
    )


def _parse_rfc822_headers(text: str, *, multi_keys: frozenset[str] = frozenset()) -> dict[str, Any]:
    headers: dict[str, Any] = {}
    for line in text.splitlines():
        if not line.strip():
            break
        if ":" not in line or line[0].isspace():
            continue
        key, val = line.split(":", 1)
        k_norm = key.strip().lower()
        v_clean = val.strip()
        if k_norm in multi_keys:
            headers.setdefault(k_norm, []).append(v_clean)
        else:
            headers.setdefault(k_norm, v_clean)
    return headers


def _parse_wheel_record(
    root: Path,
    text: str,
    *,
    max_entries: int,
    keep_file: Callable[[str], bool] | None,
    source_policy: SourcePolicy | None,
) -> tuple[list[str], list[str], bool]:
    """Đọc RECORD CSV trong wheel, chặn traversal và lọc qua `SourcePolicy`. Trả `(files, warnings, had_traversal)`."""
    safe_files: list[str] = []
    warnings: list[str] = []
    had_traversal = False
    reader = csv.reader(io.StringIO(text))
    for idx, row in enumerate(reader):
        if idx >= max_entries:
            warnings.append(f"Cắt RECORD vượt trần {max_entries} dòng")
            break
        if not row or not row[0].strip():
            continue
        entry_rel = row[0].strip()
        if _has_unsafe_rel_syntax(entry_rel):
            had_traversal = True
            msg = "Phát hiện path traversal trong wheel RECORD"
            if msg not in warnings:
                warnings.append(msg)
            continue
        if _is_sensitive_rel(entry_rel):
            msg = "Bỏ qua tệp nhạy cảm trong wheel RECORD"
            if msg not in warnings:
                warnings.append(msg)
            continue
        if (source_policy is not None and not source_policy.allows(entry_rel)) or (
            keep_file is not None and not keep_file(entry_rel)
        ):
            continue
        if (root / entry_rel).is_file() and _check_existing_path_not_symlink(root, entry_rel):
            safe_files.append(entry_rel)
    return safe_files, warnings, had_traversal


def _read_zip_member_bounded(zf: zipfile.ZipFile, info: zipfile.ZipInfo, max_bytes: int, budget: _BudgetTracker) -> bytes:
    if info.file_size > max_bytes:
        raise _ArchiveLimitError(f"Mục wheel vượt trần kích thước ({max_bytes} bytes): {info.filename}")
    if not budget.can_consume(info.file_size):
        raise _ArchiveLimitError("Mục wheel vượt tổng trần đọc")
    with zf.open(info, "r") as member:
        data = member.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise _ArchiveLimitError(f"Mục wheel giải nén vượt trần ({max_bytes} bytes): {info.filename}")
    budget.consume(len(data))
    return data


def _inspect_wheel_archive(
    root: Path,
    rel: str,
    *,
    budget: _BudgetTracker,
    keep_file: Callable[[str], bool] | None,
    source_policy: SourcePolicy | None,
) -> dict[str, Any]:
    ok, err = _validate_repo_path(root, rel, keep_file, source_policy)
    if not ok:
        return _make_entry(rel, "python_wheel", "unreadable", warning=err)

    try:
        resolved = resolve_contained_path(root, rel, max_bytes=budget.limits.max_file_bytes, must_be_file=True)
    except FileTooLargeError:
        return _make_entry(
            rel, "python_wheel", "exceeds_limit", warning=f"Wheel vượt trần {budget.limits.max_file_bytes} bytes"
        )
    except (FileNotFoundError, UnsafeProjectPathError) as exc:
        return _make_entry(rel, "python_wheel", "unreadable", warning=str(exc))

    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(resolved, flags)
        with os.fdopen(fd, "rb") as stream, zipfile.ZipFile(stream, "r") as zf:
            infos = zf.infolist()
            if len(infos) > budget.limits.max_entries_per_archive:
                return _make_entry(
                    rel,
                    "python_wheel",
                    "exceeds_limit",
                    warning=f"Số entry trong wheel vượt trần {budget.limits.max_entries_per_archive}",
                )
            for info in infos:
                if _has_unsafe_rel_syntax(info.filename):
                    return _make_entry(
                        rel,
                        "python_wheel",
                        "unreadable",
                        warning=f"Phát hiện path traversal trong wheel: {info.filename}",
                    )
            return _parse_wheel_zip_contents(root, rel, zf, infos, budget, keep_file, source_policy)
    except _ArchiveLimitError as exc:
        return _make_entry(rel, "python_wheel", "exceeds_limit", warning=str(exc))
    except (zipfile.BadZipFile, OSError, ValueError) as exc:
        return _make_entry(rel, "python_wheel", "unreadable", warning=f"Wheel không hợp lệ: {exc}")


def _parse_wheel_zip_contents(
    root: Path,
    rel: str,
    zf: zipfile.ZipFile,
    infos: list[zipfile.ZipInfo],
    budget: _BudgetTracker,
    keep_file: Callable[[str], bool] | None,
    source_policy: SourcePolicy | None,
) -> dict[str, Any]:
    wheel_info = next((i for i in infos if i.filename.endswith(".dist-info/WHEEL")), None)
    meta_info = next((i for i in infos if i.filename.endswith(".dist-info/METADATA")), None)
    record_info = next((i for i in infos if i.filename.endswith(".dist-info/RECORD")), None)

    wheel_headers: dict[str, Any] = {}
    meta_headers: dict[str, Any] = {}
    record_files: list[str] = []
    warnings: list[str] = []
    had_traversal = False

    if wheel_info is not None:
        w_bytes = _read_zip_member_bounded(zf, wheel_info, budget.limits.max_file_bytes, budget)
        wheel_headers = _parse_rfc822_headers(
            w_bytes.decode("utf-8", errors="replace"), multi_keys=frozenset({"tag"})
        )
    if meta_info is not None:
        m_bytes = _read_zip_member_bounded(zf, meta_info, budget.limits.max_file_bytes, budget)
        meta_headers = _parse_rfc822_headers(
            m_bytes.decode("utf-8", errors="replace"), multi_keys=frozenset({"requires-dist"})
        )
    if record_info is not None:
        r_bytes = _read_zip_member_bounded(zf, record_info, budget.limits.max_file_bytes, budget)
        record_files, r_warns, had_traversal = _parse_wheel_record(
            root,
            r_bytes.decode("utf-8", errors="replace"),
            max_entries=budget.limits.max_entries_per_archive,
            keep_file=keep_file,
            source_policy=source_policy,
        )
        warnings.extend(r_warns)

    # Giữ nguyên chính tả gốc của tag PEP 600 / PEP 427 (#23308/#23424).
    tags = [str(t) for t in wheel_headers.get("tag", []) if isinstance(t, str)]
    status = "unreadable" if had_traversal else ("mapped" if record_files else "declared_only")
    return _make_entry(
        rel,
        "python_wheel",
        status,
        package_name=meta_headers.get("name"),
        version=meta_headers.get("version"),
        source_files=record_files,
        warning="; ".join(warnings) if warnings else None,
        metadata={
            "wheel_version": wheel_headers.get("wheel-version"),
            "root_is_purelib": wheel_headers.get("root-is-purelib"),
            "tags": tags,
            "requires_dist": meta_headers.get("requires-dist", []),
        },
    )


def _read_dist_info_optional_bytes(
    root: Path,
    rel: str,
    *,
    budget: _BudgetTracker,
    keep_file: Callable[[str], bool] | None,
    source_policy: SourcePolicy | None,
) -> tuple[bytes | None, str | None, str | None]:
    if not (_is_allowed_rel(root, rel, keep_file, source_policy) and (root / rel).is_file()):
        return None, None, None
    return _safe_read_bytes(root, rel, max_bytes=budget.limits.max_file_bytes, budget=budget)


def _inspect_dist_info_wheel(
    root: Path,
    wheel_rel: str,
    *,
    budget: _BudgetTracker,
    keep_file: Callable[[str], bool] | None,
    source_policy: SourcePolicy | None,
) -> dict[str, Any]:
    dist_dir = posixpath.dirname(wheel_rel)
    w_bytes, w_status, w_warn = _safe_read_bytes(
        root, wheel_rel, max_bytes=budget.limits.max_file_bytes, budget=budget
    )
    if w_bytes is None:
        return _make_entry(wheel_rel, "python_wheel", w_status or "unreadable", warning=w_warn)

    wheel_headers = _parse_rfc822_headers(
        w_bytes.decode("utf-8", errors="replace"), multi_keys=frozenset({"tag"})
    )
    meta_headers: dict[str, Any] = {}
    record_files: list[str] = []
    warnings: list[str] = []
    had_traversal = False
    exceeded_limit = False
    unreadable_part = False

    m_bytes, m_status, m_warn = _read_dist_info_optional_bytes(
        root, posixpath.join(dist_dir, "METADATA"), budget=budget, keep_file=keep_file, source_policy=source_policy
    )
    if m_bytes is not None:
        meta_headers = _parse_rfc822_headers(
            m_bytes.decode("utf-8", errors="replace"), multi_keys=frozenset({"requires-dist"})
        )
    else:
        exceeded_limit = exceeded_limit or (m_status == "exceeds_limit")
        unreadable_part = unreadable_part or (m_status == "unreadable")
        if m_warn:
            warnings.append(m_warn)

    r_bytes, r_status, r_warn = _read_dist_info_optional_bytes(
        root, posixpath.join(dist_dir, "RECORD"), budget=budget, keep_file=keep_file, source_policy=source_policy
    )
    if r_bytes is not None:
        record_files, r_warns, had_traversal = _parse_wheel_record(
            root,
            r_bytes.decode("utf-8", errors="replace"),
            max_entries=budget.limits.max_entries_per_archive,
            keep_file=keep_file,
            source_policy=source_policy,
        )
        warnings.extend(r_warns)
    else:
        exceeded_limit = exceeded_limit or (r_status == "exceeds_limit")
        unreadable_part = unreadable_part or (r_status == "unreadable")
        if r_warn:
            warnings.append(r_warn)

    tags = [str(t) for t in wheel_headers.get("tag", []) if isinstance(t, str)]
    if had_traversal:
        status = "unreadable"
    elif exceeded_limit:
        status = "exceeds_limit"
    elif unreadable_part:
        status = "unreadable"
    elif record_files:
        status = "mapped"
    else:
        status = "declared_only"
    return _make_entry(
        wheel_rel,
        "python_wheel",
        status,
        package_name=meta_headers.get("name"),
        version=meta_headers.get("version"),
        source_files=record_files,
        warning="; ".join(warnings) if warnings else None,
        metadata={
            "wheel_version": wheel_headers.get("wheel-version"),
            "root_is_purelib": wheel_headers.get("root-is-purelib"),
            "tags": tags,
            "requires_dist": meta_headers.get("requires-dist", []),
        },
    )


def _inspect_package_json(
    root: Path,
    rel: str,
    *,
    budget: _BudgetTracker,
) -> dict[str, Any]:
    raw, err_status, err_warn = _safe_read_bytes(
        root, rel, max_bytes=budget.limits.max_file_bytes, budget=budget
    )
    if raw is None:
        return _make_entry(rel, "package_json", err_status or "unreadable", warning=err_warn)
    try:
        data = json.loads(raw.decode("utf-8", errors="replace"))
    except ValueError:
        return _make_entry(rel, "package_json", "unreadable", warning="package.json không hợp lệ")
    if not isinstance(data, dict):
        return _make_entry(rel, "package_json", "unreadable", warning="package.json không phải object")
    pkg_name = data.get("name") if isinstance(data.get("name"), str) else None
    version = data.get("version") if isinstance(data.get("version"), str) else None
    return _make_entry(rel, "package_json", "declared_only", package_name=pkg_name, version=version)


_CONFIG_JS_SUFFIXES = (
    ".config.js",
    ".config.mjs",
    ".config.cjs",
    "rc.js",
    "rc.mjs",
    "rc.cjs",
)


def _is_candidate_file(rel: str) -> str | None:
    """Phân loại sơ bộ tệp ứng viên theo tên/thư mục; trả về kind nội bộ hoặc `None`."""
    low = rel.lower()
    base = posixpath.basename(low)
    parts = PurePosixPath(low).parts

    if base.endswith(".asar"):
        return "asar"
    if base.endswith(".whl"):
        return "whl"
    if base == "wheel" and len(parts) >= 2 and parts[-2].endswith(".dist-info"):
        return "dist_info_wheel"
    if any(low.endswith(ext) for ext in _MAP_EXTS):
        return "map"
    if base in ("build.gradle", "build.gradle.kts") or base.endswith(".module"):
        return "gradle"
    if base == "cargo.lock" or (base == "config.toml" and ".cargo" in parts[:-1]):
        return "cargo"
    if "registry-index" in parts[:-1] or base.endswith(".cargo-index"):
        return "cargo"
    if base == "package.json":
        return "package_json"
    if (
        base in ("index.json", "manifest.json", "oci-layout")
        or base.endswith(".oci.json")
        or ("oci" in parts[:-1] and base.endswith(".json"))
    ):
        return "oci_candidate"
    ext = posixpath.splitext(base)[1]
    if ext in _BUNDLE_EXTS:
        if base.endswith(_CONFIG_JS_SUFFIXES):
            return None
        in_bundle_dir = any(p in _BUNDLE_DIRS for p in parts[:-1])
        in_non_bundle_src = bool(parts) and parts[0] in (_SOURCE_ONLY_DIRS | {"scripts"})
        if in_bundle_dir or not in_non_bundle_src:
            return "js_bundle"
    return None


def _discover_candidates(
    root: Path,
    *,
    limits: ReleaseLimits,
    budget: _BudgetTracker,
    keep_file: Callable[[str], bool] | None,
    source_policy: SourcePolicy | None,
) -> list[tuple[str, str, bool]]:
    """Quét an toàn không đi qua symlink thư mục. Trả `[(rel, kind, is_symlink_file), ...]`."""
    found: list[tuple[str, str, bool]] = []
    if not root.is_dir():
        return found

    def walk(directory: Path, prefix: str, depth: int) -> None:
        if budget.check_cancelled() or budget.timed_out():
            return
        if depth > limits.max_depth or len(found) >= limits.max_files:
            return
        try:
            entries = sorted(os.scandir(directory), key=lambda e: e.name)
        except OSError:
            return
        subdirs: list[tuple[Path, str]] = []
        for entry in entries:
            if budget.check_cancelled() or budget.timed_out() or len(found) >= limits.max_files:
                return
            rel = f"{prefix}/{entry.name}" if prefix else entry.name
            try:
                is_sym = entry.is_symlink()
                if is_sym:
                    # Không theo symlink thư mục; với tệp ứng viên không thuộc vùng bị loại từ vựng,
                    # ghi nhận rõ trạng thái `unreadable` mà không mở tệp đích.
                    if _has_unsafe_rel_syntax(rel) or _is_sensitive_rel(rel):
                        continue
                    if source_policy is not None and not source_policy.allows_lexical(rel):
                        continue
                    kind = _is_candidate_file(rel)
                    if kind is not None and not entry.is_dir(follow_symlinks=False):
                        found.append((rel, kind, True))
                    continue
                if not _is_allowed_rel(root, rel, keep_file, source_policy):
                    continue
                if entry.is_file(follow_symlinks=False):
                    kind = _is_candidate_file(rel)
                    if kind is not None:
                        found.append((rel, kind, False))
                elif entry.is_dir(follow_symlinks=False) and entry.name.lower() not in _SKIP_WALK_DIRS:
                    subdirs.append((Path(entry.path), rel))
            except OSError:
                continue
        if depth < limits.max_depth:
            for sub_path, sub_rel in subdirs:
                walk(sub_path, sub_rel, depth + 1)

    walk(root, "", 0)
    return found


def _dispatch_candidate(
    root_path: Path,
    rel: str,
    kind: str,
    *,
    budget: _BudgetTracker,
    limits: ReleaseLimits,
    keep_file: Callable[[str], bool] | None,
    source_policy: SourcePolicy | None,
    paired_maps: set[str],
) -> dict[str, Any] | None:
    if kind == "js_bundle":
        return _inspect_js_bundle(
            root_path,
            rel,
            budget=budget,
            keep_file=keep_file,
            source_policy=source_policy,
            paired_maps=paired_maps,
        )
    if kind == "asar":
        return inspect_asar_file(
            root_path,
            rel,
            limits=limits,
            budget=budget,
            keep_file=keep_file,
            source_policy=source_policy,
        )
    if kind == "oci_candidate":
        return _inspect_oci_file(
            root_path, rel, budget=budget, keep_file=keep_file, source_policy=source_policy
        )
    if kind == "gradle":
        return _inspect_gradle_file(
            root_path, rel, budget=budget, keep_file=keep_file, source_policy=source_policy
        )
    if kind == "cargo":
        return _inspect_cargo_file(
            root_path, rel, budget=budget, keep_file=keep_file, source_policy=source_policy
        )
    if kind == "whl":
        return _inspect_wheel_archive(
            root_path, rel, budget=budget, keep_file=keep_file, source_policy=source_policy
        )
    if kind == "dist_info_wheel":
        return _inspect_dist_info_wheel(
            root_path, rel, budget=budget, keep_file=keep_file, source_policy=source_policy
        )
    if kind == "package_json":
        return _inspect_package_json(root_path, rel, budget=budget)
    return None


def inspect_release_manifests(
    root: Path,
    *,
    store: GraphStore | None = None,
    keep_file: Callable[[str], bool] | None = None,
    source_policy: SourcePolicy | None = None,
    limits: ReleaseLimits | None = None,
    cancel_event: threading.Event | None = None,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Đọc thuần metadata tĩnh Release Manifests, Source Maps & ASAR có trần và hỗ trợ huỷ."""
    eff_limits = limits or ReleaseLimits()
    budget = _BudgetTracker(eff_limits, cancel_event=cancel_event, is_cancelled=is_cancelled)
    root_path = Path(root)

    revision: str | None = None
    if store is not None:
        last_run = store.last_completed_run()
        if last_run is not None:
            revision = last_run[1]

    if budget.check_cancelled():
        return {
            "revision": revision,
            "entries": [],
            "unmapped_count": 0,
            "unreadable_count": 0,
            "cancelled": True,
            "timed_out": False,
            "warning": None,
            "redacted_sources_content": True,
        }

    candidates = _discover_candidates(
        root_path,
        limits=eff_limits,
        budget=budget,
        keep_file=keep_file,
        source_policy=source_policy,
    )

    entries: list[dict[str, Any]] = []
    paired_maps: set[str] = set()
    deferred_maps: list[str] = []

    for rel, kind, is_symlink in candidates:
        if budget.check_cancelled() or budget.timed_out():
            break
        if is_symlink:
            fmt = {
                "asar": "asar",
                "whl": "python_wheel",
                "dist_info_wheel": "python_wheel",
                "gradle": "gradle",
                "cargo": "cargo",
                "package_json": "package_json",
                "oci_candidate": "oci",
            }.get(kind, "source_map")
            entries.append(
                _make_entry(rel, fmt, "unreadable", warning="Từ chối symlink hoặc đường dẫn ngoài phạm vi")
            )
            continue
        if kind == "map":
            deferred_maps.append(rel)
            continue
        item = _dispatch_candidate(
            root_path,
            rel,
            kind,
            budget=budget,
            limits=eff_limits,
            keep_file=keep_file,
            source_policy=source_policy,
            paired_maps=paired_maps,
        )
        if item is not None:
            entries.append(item)

    for map_rel in deferred_maps:
        if budget.check_cancelled() or budget.timed_out():
            break
        if map_rel in paired_maps:
            continue
        entries.append(
            _read_and_parse_map_file(
                root_path,
                bundle_path=map_rel,
                map_rel=map_rel,
                budget=budget,
                keep_file=keep_file,
                source_policy=source_policy,
            )
        )

    entries.sort(key=lambda e: (str(e["bundle_path"]), str(e["format"])))
    unmapped_count = sum(1 for e in entries if e["status"] == "unmapped")
    unreadable_count = sum(1 for e in entries if e["status"] in ("unreadable", "exceeds_limit"))
    timeout_warn = (
        f"Đã dừng kiểm tra release manifest do hết ngân sách thời gian ({eff_limits.max_seconds}s)"
        if budget.did_time_out
        else None
    )
    return {
        "revision": revision,
        "entries": entries,
        "unmapped_count": unmapped_count,
        "unreadable_count": unreadable_count,
        "cancelled": budget.cancelled,
        "timed_out": budget.did_time_out,
        "warning": timeout_warn,
        "redacted_sources_content": True,
    }
