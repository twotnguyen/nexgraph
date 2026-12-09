"""Trạng thái nguồn so với đồ thị đã lập chỉ mục: HEAD của Git, ngưỡng mtime "racy", bản ghi tệp thật.

Dùng chung cho lập chỉ mục/refresh (tầng điều phối) và kiểm độ mới của đồ thị (tầng phân tích), nên nằm ở
tầng lập chỉ mục (ADR 0026 pha 4b; trước ở `index/indexer.py` và `index/refresh.py`).
"""
from __future__ import annotations

import subprocess
from pathlib import Path

from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.indexing.index.extra_sources import is_source_path
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import FileRec
from nexgraph_engine.core.subprocesses import run_captured, safe_git_cmd, safe_git_env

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
