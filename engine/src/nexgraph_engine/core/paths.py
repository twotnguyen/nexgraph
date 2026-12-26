"""Tiện ích kiểm soát đường dẫn an toàn tầng core/: chặn thoát biên dự án, symlink và tệp quá cỡ."""
from __future__ import annotations

import os
import stat
from pathlib import Path, PureWindowsPath

DEFAULT_MAX_FILE_BYTES = 16 * 1024 * 1024


class UnsafeProjectPathError(ValueError):
    """Đường dẫn nằm ngoài thư mục dự án, đi qua symlink hoặc không hợp lệ."""


class FileTooLargeError(ValueError):
    """Tệp vượt ngưỡng kích thước cho phép khi đọc nội dung."""


_NT_REPARSE_LINK_TAGS = frozenset({
    getattr(stat, "IO_REPARSE_TAG_SYMLINK", 0xA000000C),
    getattr(stat, "IO_REPARSE_TAG_MOUNT_POINT", 0xA0000003),
})


def is_reparse_or_symlink(path: Path) -> bool:
    """True nếu `path` là symlink hoặc NTFS directory junction/mount-point (H-04 trên Windows).

    Không coi OneDrive cloud placeholder (`IO_REPARSE_TAG_CLOUD*`) là symlink.
    """
    try:
        if path.is_symlink():
            return True
    except OSError:
        return True
    is_junction = getattr(path, "is_junction", None)
    if callable(is_junction):
        try:
            if is_junction():
                return True
        except OSError:
            return True
    if os.name == "nt":
        try:
            st = path.lstat()
        except FileNotFoundError:
            return False
        except OSError:
            return True
        tag = getattr(st, "st_reparse_tag", 0)
        if tag in _NT_REPARSE_LINK_TAGS:
            return True
    return False


def _reject_reparse_walk(base: Path, rel_parts: tuple[str, ...], raw_str: str) -> None:
    cursor = base
    for part in rel_parts:
        if part in ("", "."):
            continue
        if part == "..":
            cursor = cursor.parent
            continue
        cursor = cursor / part
        if is_reparse_or_symlink(cursor):
            raise UnsafeProjectPathError(f"Từ chối thành phần symlink/junction trong đường dẫn: {raw_str}")


def _prepare_raw_candidate(root: Path, canonical_root: Path, rel_or_path: str | Path, raw_str: str) -> Path:
    raw = Path(rel_or_path)
    if not raw.is_absolute():
        if "\\" in raw_str or PureWindowsPath(raw_str).drive:
            raise UnsafeProjectPathError(f"Đường dẫn tương đối không hợp lệ: {raw_str!r}")
        _reject_reparse_walk(canonical_root, raw.parts, raw_str)
        return canonical_root / raw
    for base in (canonical_root, Path(root)):
        try:
            raw_rel = raw.relative_to(base)
        except ValueError:
            continue
        _reject_reparse_walk(base, raw_rel.parts, raw_str)
        break
    return raw


def _verify_resolved_segments(canonical_root: Path, rel_parts: tuple[str, ...], raw_str: str) -> None:
    cursor = canonical_root
    for part in rel_parts:
        cursor = cursor / part
        if is_reparse_or_symlink(cursor):
            raise UnsafeProjectPathError(f"Từ chối thành phần symlink/junction trong đường dẫn: {raw_str}")
        try:
            st_part = cursor.lstat()
        except OSError as exc:
            raise UnsafeProjectPathError(f"Không kiểm tra được thành phần đường dẫn: {raw_str}") from exc
        if stat.S_ISLNK(st_part.st_mode):
            raise UnsafeProjectPathError(f"Từ chối thành phần symlink trong đường dẫn: {raw_str}")


def resolve_contained_path(
    root: Path,
    rel_or_path: str | Path,
    *,
    max_bytes: int | None = None,
    must_be_file: bool = True,
) -> Path:
    """Phân giải đường dẫn nằm chặt trong `root`, chặn symlink/junction ở mọi thành phần và kiểm kích thước."""
    raw_str = str(rel_or_path)
    if not raw_str or "\x00" in raw_str:
        raise UnsafeProjectPathError(f"Đường dẫn không hợp lệ: {rel_or_path!r}")

    canonical_root = Path(root).resolve()
    candidate = _prepare_raw_candidate(root, canonical_root, rel_or_path, raw_str)

    if is_reparse_or_symlink(candidate):
        raise UnsafeProjectPathError(f"Từ chối đường dẫn symlink/junction: {raw_str}")

    try:
        st_raw = candidate.lstat()
    except FileNotFoundError:
        raise FileNotFoundError(raw_str) from None
    except OSError as exc:
        raise UnsafeProjectPathError(f"Không truy cập được đường dẫn: {raw_str}") from exc
    if stat.S_ISLNK(st_raw.st_mode):
        raise UnsafeProjectPathError(f"Từ chối đường dẫn symlink: {raw_str}")

    try:
        resolved = candidate.resolve(strict=True)
    except FileNotFoundError:
        raise FileNotFoundError(raw_str) from None
    except (OSError, RuntimeError) as exc:
        raise UnsafeProjectPathError(f"Không phân giải được đường dẫn: {raw_str}") from exc

    if not resolved.is_relative_to(canonical_root):
        raise UnsafeProjectPathError(f"Đường dẫn thoát ra ngoài thư mục dự án: {raw_str}")

    rel_parts = resolved.relative_to(canonical_root).parts
    if not rel_parts:
        raise UnsafeProjectPathError(f"Đường dẫn trỏ vào chính thư mục gốc: {raw_str}")

    _verify_resolved_segments(canonical_root, rel_parts, raw_str)

    if must_be_file:
        if not stat.S_ISREG(st_raw.st_mode):
            raise UnsafeProjectPathError(f"Không phải tệp thường: {raw_str}")
        if max_bytes is not None and st_raw.st_size > max_bytes:
            raise FileTooLargeError(f"Tệp {raw_str} vượt giới hạn {max_bytes} byte")
    return resolved


def read_contained_bytes(
    root: Path,
    rel_or_path: str | Path,
    *,
    max_bytes: int = DEFAULT_MAX_FILE_BYTES,
) -> tuple[Path, bytes]:
    """Mở tệp trong `root` bằng `O_NOFOLLOW` và đọc tối đa `max_bytes` byte (chống TOCTOU)."""
    resolved = resolve_contained_path(root, rel_or_path, max_bytes=max_bytes, must_be_file=True)
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    fd = os.open(resolved, flags)
    with os.fdopen(fd, "rb") as stream:
        st = os.fstat(stream.fileno())
        if not stat.S_ISREG(st.st_mode):
            raise UnsafeProjectPathError(f"Không phải tệp thường: {resolved.name}")
        if st.st_size > max_bytes:
            raise FileTooLargeError(f"Tệp {resolved.name} vượt giới hạn {max_bytes} byte")
        data = stream.read(max_bytes + 1)
        if len(data) > max_bytes:
            raise FileTooLargeError(f"Tệp {resolved.name} vượt giới hạn {max_bytes} byte")
        return resolved, data


def read_contained_text(
    root: Path,
    rel_or_path: str | Path,
    *,
    max_bytes: int = 2_000_000,
) -> tuple[Path, str]:
    """Đọc tệp văn bản UTF-8 nằm chặt trong `root` (loại BOM nếu có)."""
    resolved, data = read_contained_bytes(root, rel_or_path, max_bytes=max_bytes)
    text = data.decode("utf-8", errors="replace")
    if text.startswith("\ufeff"):
        text = text[1:]
    return resolved, text
