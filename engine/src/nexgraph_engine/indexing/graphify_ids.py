"""Tính `id_graphify` tất định cho mọi nút trên đường SQLite thống nhất (W2.0 / 2B).

Dùng chính các hàm slug của vendor qua cổng `adapters/graphify/extract.py` (`_file_node_id`,
`make_id`, `normalize_id`) để bảo đảm tương thích 1-1 khi chấm điểm seed `ask.py` và xuất
`graph.json` với `id_mode = "graphify"`.
"""
from __future__ import annotations

from pathlib import Path

from nexgraph_engine.adapters.graphify.extract import _file_node_id, make_id, normalize_id
from nexgraph_engine.core.schema.enums import NodeKind


def compute_id_graphify(
    rel_path: str | None,
    qualified_name: str,
    kind: NodeKind,
    *,
    explicit_gid: str | None = None,
) -> str:
    """Sinh `id_graphify` tất định (1..512 ký tự) cho một nút đồ thị."""
    if explicit_gid:
        cleaned = explicit_gid.strip()[:512]
        if cleaned:
            return cleaned
    if kind == NodeKind.FILE and rel_path:
        slug = _file_node_id(Path(rel_path)).strip()[:512]
        return slug or normalize_id(rel_path)[:512] or "file"
    if kind in (NodeKind.REPOSITORY, NodeKind.DIRECTORY):
        base = qualified_name if qualified_name and qualified_name != "." else (rel_path or "project")
        return normalize_id(base)[:512] or kind.value
    if rel_path:
        stem = _file_node_id(Path(rel_path)).strip()
        sym = qualified_name.split("::", 1)[-1].removesuffix("()").strip()
        if stem and sym:
            slug = make_id(stem, sym).strip()[:512]
            if slug:
                return slug
        if stem:
            return stem[:512]
    return normalize_id(qualified_name or kind.value)[:512] or "node"
