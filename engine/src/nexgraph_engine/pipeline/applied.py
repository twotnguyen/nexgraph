"""Manifest ĐÃ NẠP vào graph.db — mốc so sánh của refresh tăng dần (review #71 vòng 1).

Bước `extract`/`update` của vendor ghi thẳng `.nexgraph/manifest.json` trước khi graph.db đổi. Nếu
job/refresh dừng sau đó (huỷ, timeout, lỗi nạp, lỗi công bố) thì manifest trên đĩa đi trước chỉ mục;
so với nó, refresh sau báo "không đổi" mãi. Vì vậy refresh so với bản chép `manifest.applied.json`,
chỉ ghi khi graph.db đã chứa đúng manifest đó:

- job đầy đủ xoá bản chép lúc bắt đầu, ghi lại SAU khi công bố staging;
- refresh ghi lại sau khi `replace_files` xong.

Không có bản chép (dự án cũ, job dở) → coi mọi tệp đã đổi: refresh nạp lại toàn bộ, không bỏ sót.
"""
from __future__ import annotations

import json
import os
from pathlib import Path

from nexgraph_engine.indexing.index.pipeline_state import (
    GRAPHIFY_COMPAT as GRAPHIFY_COMPAT,
    LEGACY_BUILD as LEGACY_BUILD,
    built_with_legacy as built_with_legacy,
    is_compat_build as is_compat_build,
    write_build_markers,
)

MANIFEST = "manifest.json"
APPLIED_MANIFEST = "manifest.applied.json"


def _out(root: Path, out_dir: Path | None = None) -> Path:
    return Path(out_dir) if out_dir is not None else Path(root) / ".nexgraph"


def read_manifest(path: Path) -> dict | None:
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def forget_applied(root: Path, *, out_dir: Path | None = None) -> None:
    """Graph.db sắp không còn khớp manifest nào đã biết (job đầy đủ bắt đầu)."""
    try:
        (_out(root, out_dir) / APPLIED_MANIFEST).unlink()
    except FileNotFoundError:
        pass


def mark_applied(root: Path, manifest: dict | None = None, *, out_dir: Path | None = None) -> None:
    """Ghi `manifest` (mặc định: manifest.json hiện tại) làm mốc đã nạp; ghi nguyên tử qua tệp tạm."""
    out = _out(root, out_dir)
    data = manifest if manifest is not None else read_manifest(out / MANIFEST)
    if data is None:
        forget_applied(root, out_dir=out_dir)
        return
    out.mkdir(parents=True, exist_ok=True)
    tmp = out / f"{APPLIED_MANIFEST}.tmp"
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, out / APPLIED_MANIFEST)


def applied_manifest(root: Path, indexed_paths: set[str], *, out_dir: Path | None = None) -> dict:
    """Mốc so sánh của refresh. Thiếu/hỏng → mỗi tệp trong chỉ mục coi như hash lạ (nạp lại hết)."""
    data = read_manifest(_out(root, out_dir) / APPLIED_MANIFEST)
    if data is not None:
        return data
    return {path: {} for path in indexed_paths}


def mark_build(root: Path, pipeline: str, *, compat: bool = False, out_dir: Path | None = None) -> None:
    """Ghi đường dựng của lần đầy đủ vừa công bố (N2-E2-legacy-mix & P1).

    - Đường nhóm (`legacy`): đặt mốc `legacy-build`, xoá `graphify-compat` và xoá `manifest.applied.json`.
    - Đường Graphify: xoá `legacy-build`; đặt `graphify-compat` nếu người dùng chủ động bật "Tương thích Graphify".
    """
    write_build_markers(root, pipeline, compat=compat, out_dir=out_dir)
    if pipeline == "legacy":
        forget_applied(root, out_dir=out_dir)
