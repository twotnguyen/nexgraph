"""Graph có còn khớp mã nguồn không: so sánh nội dung phạm vi đã lập chỉ mục."""
from __future__ import annotations

import time
from pathlib import Path

from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.indexing.index.discovery import discover, sha256_file
from nexgraph_engine.indexing.index.pipeline_state import built_pipeline, expected_pipeline
from nexgraph_engine.indexing.index.source_state import (
    RACY_SECONDS,
    _git_head,
    compute_resolution_inputs_digest,
    real_file_records,
)
from nexgraph_engine.storage.store.graph_store import GraphStore

DEFAULT_CHANGED_PATHS_LIMIT = 50


def _disk_changed_paths(store: GraphStore, root: Path, sources_dir: Path | None = None) -> list[str]:
    """Danh sách sắp xếp các đường dẫn khác biệt giữa phạm vi lập chỉ mục và đĩa hiện tại."""
    known = real_file_records(store)
    docs, media = store.last_doc_flags()
    disk = {
        f.rel_path: f
        for f in discover(root, subdir=store.last_scope(), exclude=store.last_exclude(),
                          include_docs=docs, include_media=media, include_config=store.last_config_flag(),
                          include_images=store.last_image_flag(), sources_dir=sources_dir)
    }
    now = time.time()
    changed: list[str] = sorted(disk.keys() - known.keys())
    for rel_path, f in disk.items():
        record = known.get(rel_path)
        if record is None:
            continue
        # Cùng điều kiện bỏ qua như refresh_project: báo "cũ" cho tệp mà refresh sẽ không đọc lại thì cũ mãi,
        # và băm cả 17.000 tệp mỗi lần mở Tổng quan mất 3,7 s.
        if f.size == record.size and f.mtime == record.mtime and abs(now - f.mtime) >= RACY_SECONDS:
            continue
        if sha256_file(f.location(root)) != record.sha256:
            changed.append(rel_path)
    # Tệp đã nhập vào `tep` nhưng không nằm trong `discover` (ví dụ `.json`/`.yml` do pipeline Graphify
    # tự trích khi `include_config=False`): đối chiếu trực tiếp với đĩa để không báo "Graph cũ" giả ngay
    # sau lần lập chỉ mục đầu, đồng thời vẫn bắt được khi tệp bị sửa hoặc xóa thật.
    for rel_path in known.keys() - disk.keys():
        record = known[rel_path]
        target = root / rel_path
        try:
            st = target.stat()
        except OSError:
            changed.append(rel_path)
            continue
        if not target.is_file():
            changed.append(rel_path)
            continue
        mtime = int(st.st_mtime)
        if st.st_size == record.size and mtime == record.mtime and abs(now - mtime) >= RACY_SECONDS:
            continue
        try:
            if sha256_file(target) != record.sha256:
                changed.append(rel_path)
        except OSError:
            changed.append(rel_path)
    return sorted(set(changed))


def _disk_changes(store: GraphStore, root: Path, sources_dir: Path | None = None) -> int:
    """Đếm khác biệt giữa toàn bộ phạm vi đã lập chỉ mục và đồ thị hiện tại."""
    return len(_disk_changed_paths(store, root, sources_dir))


def freshness(
    store: GraphStore,
    root: Path,
    sources_dir: Path | None = None,
    *,
    out_dir: Path | None = None,
    source: SourcePolicy | None = None,
    changed_paths_limit: int = DEFAULT_CHANGED_PATHS_LIMIT,
) -> dict:
    run = store.last_completed_run()
    built = built_pipeline(store, root, out_dir=out_dir)
    expected = expected_pipeline(store, root, out_dir=out_dir) if built is not None else None
    mismatch = built is not None and built != expected
    head_commit = _git_head(root)
    index_commit = run[1] if run else None
    moved = bool(head_commit and index_commit and head_commit != index_commit)
    last_digest = store.last_resolution_inputs_digest()
    current_digest = compute_resolution_inputs_digest(root)
    digest_unreadable = current_digest is None
    resolution_config_changed = (
        last_digest is not None and current_digest is not None and current_digest != last_digest
    )

    out: dict = {
        "indexed_at": run[0] if run else None,
        "index_commit": index_commit,
        "head_commit": head_commit,
        "changed_files": None,
        "changed_file_paths": [],
        "stale": False,
        "pipeline_mismatch": mismatch,
        "resolution_config_changed": resolution_config_changed,
        "stale_reasons": [],
    }
    try:
        raw_changed = _disk_changed_paths(store, root, sources_dir)
        visible_changed = [p for p in raw_changed if source.allows(p)] if source is not None else raw_changed
        out["changed_files"] = len(visible_changed)
        out["changed_file_paths"] = visible_changed[:max(0, int(changed_paths_limit))]
    except OSError:
        visible_changed = []

    reasons: list[str] = []
    if (out["changed_files"] or 0) > 0:
        reasons.append("uncommitted_edits")
    if moved:
        reasons.append("head_moved")
    if resolution_config_changed:
        reasons.append("resolution_config")
    if mismatch:
        reasons.append("pipeline_mismatch")
    out["stale_reasons"] = reasons
    out["stale"] = bool(reasons) or digest_unreadable
    return out
