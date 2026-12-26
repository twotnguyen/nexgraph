"""Trạng thái nguồn so với đồ thị đã lập chỉ mục: HEAD của Git, ngưỡng mtime "racy", bản ghi tệp thật.

Dùng chung cho lập chỉ mục/refresh (tầng điều phối) và kiểm độ mới của đồ thị (tầng phân tích), nên nằm ở
tầng lập chỉ mục (ADR 0026 pha 4b; trước ở `index/indexer.py` và `index/refresh.py`).
"""
from __future__ import annotations

import hashlib
import logging
import os
import subprocess
from pathlib import Path

from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.indexing.index.extra_sources import is_source_path
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import FileRec
from nexgraph_engine.core.subprocesses import run_captured, safe_git_cmd, safe_git_env

logger = logging.getLogger(__name__)

RACY_SECONDS = 2  # mtime gần hiện tại hơn mức này thì luôn băm lại (hai lần sửa trong cùng một giây)


def _git_head(root: Path) -> str | None:
    if not (root / ".git").exists():
        return None
    try:
        out = run_captured(safe_git_cmd("rev-parse", "HEAD"), cwd=root, env=safe_git_env(), timeout=10)
        sha = out.stdout.decode("ascii", "replace").strip()
        return sha if out.returncode == 0 and 40 <= len(sha) <= 64 else None
    except (OSError, subprocess.SubprocessError):
        return None


ZERO_SHA = "0" * 64


def is_phantom_file(rec: FileRec) -> bool:
    """Bản ghi tệp ảo không tồn tại trên đĩa lúc nạp (tên gói ngoài hoặc import không phân giải được)."""
    return rec.sha256 == ZERO_SHA and rec.size == 0 and rec.mtime == 0


def real_file_records(store: GraphStore) -> dict[str, FileRec]:
    """Tệp thật trên đĩa đã index; loại tệp ảo nguồn bổ sung (W11), `EXTERNAL_FILE` và import không có trên đĩa."""
    return {
        p: r for p, r in store.file_records().items()
        if p != EXTERNAL_FILE and not is_source_path(p) and not is_phantom_file(r)
    }


_RESOLUTION_CONFIG_NAMES = frozenset({
    "tsconfig.json",
    "jsconfig.json",
    "pyproject.toml",
    "setup.cfg",
    "setup.py",
    ".graphifyrc",
    "package.json",
    "Cargo.toml",
    "go.mod",
    "pubspec.yaml",
})
_RESOLUTION_SKIP_DIRS = frozenset({
    ".git", ".nexgraph", "build", ".dart_tool", "node_modules", "dist",
    "__pycache__", ".venv", "venv", "vendor", "vendored", "third_party",
    "target", "coverage", "htmlcov", "__snapshots__", "Pods", "DerivedData",
    "storybook-static", "_build", "obj", "zig-out",
})


def _is_resolution_config_name(name: str) -> bool:
    if name in _RESOLUTION_CONFIG_NAMES:
        return True
    return name.startswith("tsconfig.") and name.endswith(".json") and len(name) > len("tsconfig.json")


def _sha256_safe_file(path: Path) -> str | None:
    h = hashlib.sha256()
    try:
        with open(path, "rb") as fh:
            for chunk in iter(lambda: fh.read(1 << 20), b""):
                h.update(chunk)
    except OSError:
        return None
    return h.hexdigest()


def compute_resolution_inputs_digest(root: Path) -> str | None:
    """Băm SHA-256 hợp nhất trên các cặp `(rel_path, content_sha256)` đã sắp xếp của cấu hình phân giải.

    Chỉ đọc tệp thật nằm an toàn bên trong `root` (bỏ qua symlink, thư mục build/vendor/ẩn); chỉ trả
    mã băm hex 64 ký tự, không lộ đường dẫn hay nội dung cấu hình thô (A04). Trả `None` nếu `root`
    không phải thư mục hoặc `os.scandir` lỗi (không giả mạo gốc lỗi thành `sha256("")`).
    """
    walk_root = Path(root)
    if not walk_root.is_dir():
        logger.warning("Không thể tính digest cấu hình phân giải: %s không phải thư mục", walk_root)
        return None
    canonical_root = walk_root.resolve()
    entries: list[tuple[str, str]] = []
    scandir_failed = False

    def walk(directory: Path, rel_dir: str) -> None:
        nonlocal scandir_failed
        try:
            dir_entries = sorted(os.scandir(directory), key=lambda e: e.name)
        except OSError:
            logger.warning("Không quét được thư mục %s khi tính digest cấu hình phân giải", directory, exc_info=True)
            scandir_failed = True
            return
        for entry in dir_entries:
            is_junc = getattr(entry, "is_junction", None)
            if entry.is_symlink() or (callable(is_junc) and is_junc()) or "\\" in entry.name:
                continue
            rel = f"{rel_dir}/{entry.name}" if rel_dir else entry.name
            try:
                is_dir = entry.is_dir(follow_symlinks=False)
                is_file = not is_dir and entry.is_file(follow_symlinks=False)
            except OSError:
                continue
            if is_dir:
                if entry.name in _RESOLUTION_SKIP_DIRS or entry.name.startswith("."):
                    continue
                walk(Path(entry.path), rel)
            elif is_file and _is_resolution_config_name(entry.name):
                try:
                    resolved = Path(entry.path).resolve()
                except OSError:
                    continue
                if not resolved.is_relative_to(canonical_root):
                    continue
                digest = _sha256_safe_file(resolved)
                if digest is not None:
                    entries.append((rel, digest))

    walk(walk_root, "")
    if scandir_failed:
        return None
    entries.sort(key=lambda item: item[0])
    outer = hashlib.sha256()
    for rel_path, content_sha in entries:
        outer.update(rel_path.encode("utf-8"))
        outer.update(b"\0")
        outer.update(content_sha.encode("ascii"))
        outer.update(b"\n")
    return outer.hexdigest()
