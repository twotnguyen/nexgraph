"""Graph có còn khớp mã nguồn không: so sánh nội dung phạm vi đã lập chỉ mục."""
from __future__ import annotations

import time
from pathlib import Path

from nexgraph_engine.indexing.index.discovery import discover, sha256_file
from nexgraph_engine.indexing.index.pipeline_state import built_pipeline, expected_pipeline
from nexgraph_engine.indexing.index.source_state import RACY_SECONDS, _git_head, real_file_records
from nexgraph_engine.storage.store.graph_store import GraphStore


def _disk_changes(store: GraphStore, root: Path, sources_dir: Path | None = None) -> int:
    """Đếm khác biệt giữa toàn bộ phạm vi đã lập chỉ mục và đồ thị hiện tại."""
    known = real_file_records(store)
    docs, media = store.last_doc_flags()
    disk = {
        f.rel_path: f
        for f in discover(root, subdir=store.last_scope(), exclude=store.last_exclude(),
                          include_docs=docs, include_media=media, include_config=store.last_config_flag(),
                          include_images=store.last_image_flag(), sources_dir=sources_dir)
    }
    now = time.time()
    # Tệp mới xuất hiện trong phạm vi quét nhưng chưa có trong đồ thị.
    changed = len(disk.keys() - known.keys())
    for rel_path, f in disk.items():
        record = known.get(rel_path)
        if record is None:
            continue
        # Cùng điều kiện bỏ qua như refresh_project: báo "cũ" cho tệp mà refresh sẽ không đọc lại thì cũ mãi,
        # và băm cả 17.000 tệp mỗi lần mở Tổng quan mất 3,7 s.
        if f.size == record.size and f.mtime == record.mtime and abs(now - f.mtime) >= RACY_SECONDS:
            continue
        if sha256_file(f.location(root)) != record.sha256:
            changed += 1
    # Tệp đã nhập vào `tep` nhưng không nằm trong `discover` (ví dụ `.json`/`.yml` do pipeline Graphify
    # tự trích khi `include_config=False`): đối chiếu trực tiếp với đĩa để không báo "Graph cũ" giả ngay
    # sau lần lập chỉ mục đầu, đồng thời vẫn bắt được khi tệp bị sửa hoặc xóa thật.
    for rel_path in known.keys() - disk.keys():
        record = known[rel_path]
        target = root / rel_path
        try:
            st = target.stat()
        except OSError:
            changed += 1
            continue
        if not target.is_file():
            changed += 1
            continue
        mtime = int(st.st_mtime)
        if st.st_size == record.size and mtime == record.mtime and abs(now - mtime) >= RACY_SECONDS:
            continue
        try:
            if sha256_file(target) != record.sha256:
                changed += 1
        except OSError:
            changed += 1
    return changed


def freshness(store: GraphStore, root: Path, sources_dir: Path | None = None,
              *, out_dir: Path | None = None) -> dict:
    run = store.last_completed_run()
    built = built_pipeline(store, root, out_dir=out_dir)
    expected = expected_pipeline(store, root, out_dir=out_dir) if built is not None else None
    mismatch = built is not None and built != expected
    out: dict = {"indexed_at": run[0] if run else None, "index_commit": run[1] if run else None,
                 "head_commit": _git_head(root), "changed_files": None, "stale": mismatch,
                 "pipeline_mismatch": mismatch}
    # Theo dõi HEAD bằng một lệnh. Phạm vi mã nguồn đối chiếu trực tiếp với bản công bố.
    moved = bool(out["head_commit"] and out["index_commit"] and out["head_commit"] != out["index_commit"])
    try:
        out["changed_files"] = _disk_changes(store, root, sources_dir)
    except OSError:
        out["stale"] = moved or mismatch
        return out
    out["stale"] = moved or out["changed_files"] > 0 or mismatch
    return out
