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

MANIFEST = "manifest.json"
APPLIED_MANIFEST = "manifest.applied.json"


def _out(root: Path) -> Path:
    return Path(root) / ".nexgraph"


def read_manifest(path: Path) -> dict | None:
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def forget_applied(root: Path) -> None:
    """Graph.db sắp không còn khớp manifest nào đã biết (job đầy đủ bắt đầu)."""
    try:
        (_out(root) / APPLIED_MANIFEST).unlink()
    except FileNotFoundError:
        pass


def mark_applied(root: Path, manifest: dict | None = None) -> None:
    """Ghi `manifest` (mặc định: manifest.json hiện tại) làm mốc đã nạp; ghi nguyên tử qua tệp tạm."""
    out = _out(root)
    data = manifest if manifest is not None else read_manifest(out / MANIFEST)
    if data is None:
        forget_applied(root)
        return
    tmp = out / f"{APPLIED_MANIFEST}.tmp"
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, out / APPLIED_MANIFEST)


def applied_manifest(root: Path, indexed_paths: set[str]) -> dict:
    """Mốc so sánh của refresh. Thiếu/hỏng → mỗi tệp trong chỉ mục coi như hash lạ (nạp lại hết)."""
    data = read_manifest(_out(root) / APPLIED_MANIFEST)
    if data is not None:
        return data
    return {path: {} for path in indexed_paths}


LEGACY_BUILD = "legacy-build"


def mark_build(root: Path, pipeline: str) -> None:
    """Ghi đường dựng của lần đầy đủ vừa công bố (N2-E2-legacy-mix).

    Job legacy (ép bằng biến môi trường hoặc fallback vì thư mục con/tài liệu/nguồn bổ sung) để lại
    graph.json của lần pipeline trước; không có mốc này thì refresh sẽ chạy pipeline trên graph.db
    legacy và trộn hai kiểu nhãn. Legacy: đặt mốc và xoá manifest đã nạp. Pipeline: xoá mốc.
    """
    marker = _out(root) / LEGACY_BUILD
    if pipeline == "legacy":
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.write_text("graph.db dựng bằng bộ trích xuất cũ; refresh dùng đường cũ.\n", encoding="utf-8")
        forget_applied(root)
    else:
        try:
            marker.unlink()
        except FileNotFoundError:
            pass


def built_with_legacy(root: Path) -> bool:
    return (_out(root) / LEGACY_BUILD).is_file()
