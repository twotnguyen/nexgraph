"""Chọn đường lập chỉ mục kết hợp (P1): đường nhóm cho ngôn ngữ `FULL_SUPPORT`, Graphify cho ngôn ngữ ngoài.

`NEXGRAPH_PIPELINE=legacy` ép đường nhóm cho mọi dự án; `NEXGRAPH_PIPELINE=graphify` ép đường Graphify
(trừ khi job rơi về đường nhóm vì tuỳ chọn/Dart); bỏ trống chạy chế độ kết hợp (`auto`). Đọc biến môi
trường ở thời điểm gọi, không ở lúc import, để test và job đổi được trong cùng tiến trình.
"""
from __future__ import annotations

from nexgraph_engine.indexing.index.pipeline_state import (
    AUTO,
    GRAPHIFY,
    LEGACY,
    PIPELINE_ENV,
    has_full_support_files,
    pipeline_mode,
    prefers_legacy_for_auto,
    project_code_counts,
    project_code_support,
)

__all__ = [
    "AUTO",
    "GRAPHIFY",
    "LEGACY",
    "PIPELINE_ENV",
    "has_full_support_files",
    "pipeline_mode",
    "prefers_legacy_for_auto",
    "project_code_counts",
    "project_code_support",
]
