"""NG-PIPE-3 — cập nhật tăng dần bằng cơ chế `update` của vendor + `replace_files` theo manifest (#67).

Spike A1 §3.5: `graph_diff` không dùng được (chậm, thiếu `kind`/`source_file`); `manifest.json` có
`ast_hash` từng tệp nên tập tệp đổi lấy từ đó, rồi thay **cả tệp** trong SQLite (`replace_file`).
`update --no-cluster` của vendor tự trích lại tệp đổi và tệp bị ảnh hưởng (AST cache), nên không
dựng lại cả đồ thị; `export html` vẽ lại `graph.html` từ `graph.json` mới.
"""
from __future__ import annotations

import json
import time
from pathlib import Path

from nexgraph_engine.core.schema.db import ensure_safe_nexgraph_path
from nexgraph_engine.indexing.index.pipeline_state import built_pipeline, expected_pipeline
from nexgraph_engine.pipeline.applied import applied_manifest, built_with_legacy, mark_applied
from nexgraph_engine.pipeline.mode import GRAPHIFY, LEGACY, pipeline_mode
from nexgraph_engine.pipeline.rebrand import rebrand_exported
from nexgraph_engine.pipeline.runner import INCREMENTAL_STEPS, run_step


def use_pipeline_refresh(root: Path, *, out_dir: Path | None = None) -> bool:
    """Dự án có đồ thị pipeline (`graph.json`), không bị ép legacy (R-N3), và lần đầy đủ
    gần nhất cũng chạy pipeline (N2-E2-legacy-mix: graph.json cũ còn lại sau một job legacy)."""
    out = Path(out_dir) if out_dir is not None else Path(root) / ".nexgraph"
    return (pipeline_mode() != LEGACY and (out / "graph.json").is_file()
            and not built_with_legacy(root, out_dir=out_dir))


def refresh_action(store, root: Path, *, out_dir: Path | None = None) -> str:
    """Chọn đường cho refresh tăng dần mà tuyệt đối không trộn ID hai đường (P1).

    Trả về `"graphify"`, `"legacy"`, hoặc `"pipeline_mismatch"` khi đồ thị hiện tại được dựng
    bằng đường khác với chế độ kỳ vọng (ví dụ đồ thị Graphify cũ mở ở chế độ kết hợp mặc định).
    """
    built = built_pipeline(store, root, out_dir=out_dir)
    if built is None:
        return LEGACY
    expected = expected_pipeline(store, root, out_dir=out_dir)
    if built != expected:
        return "pipeline_mismatch"
    out = Path(out_dir) if out_dir is not None else Path(root) / ".nexgraph"
    if built == GRAPHIFY and (out / "graph.json").is_file():
        return GRAPHIFY
    return LEGACY


def _read_manifest(path: Path) -> dict | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _paths(store) -> set[str]:
    return {row[0] for row in store.conn.execute("SELECT duong_dan_tuong_doi FROM tep")}


def refresh_pipeline(store, root: Path, *, timeout: float | None = None, out_dir: Path | None = None):
    """Chạy `update` rồi nạp lại đúng các tệp manifest báo đổi; trả `RefreshResult` (pipeline=graphify)."""
    from nexgraph_engine.indexing.graphify_import import changed_files_from_manifest, replace_files
    from nexgraph_engine.indexing.index.source_state import _git_head
    from nexgraph_engine.pipeline.legacy_refresh import RefreshResult

    root = Path(root)
    out = Path(out_dir).resolve() if out_dir is not None else ensure_safe_nexgraph_path(root)
    out.mkdir(parents=True, exist_ok=True)
    started = time.perf_counter()
    manifest_path = out / "manifest.json"
    # So với manifest ĐÃ NẠP, không với manifest.json: job/refresh dở có thể đã cho nó đi trước graph.db.
    old = applied_manifest(root, _paths(store), out_dir=out)

    from nexgraph_engine.pipeline.job import DEFAULT_EXCLUDES
    import pathspec

    update = run_step(root, out, INCREMENTAL_STEPS[0], timeout=timeout)
    if update.returncode != 0:
        tail = update.tail[-1] if update.tail else ""
        raise RuntimeError(f"Bước update lỗi (mã {update.returncode})" + (f": {tail}" if tail else ""))

    new = _read_manifest(manifest_path) or {}
    excludes = [*DEFAULT_EXCLUDES, *store.last_exclude()]
    exclude_spec = pathspec.PathSpec.from_lines("gitignore", excludes) if excludes else None
    changed = changed_files_from_manifest(old, new)
    if exclude_spec is not None:
        changed = [path for path in changed if not exclude_spec.match_file(path)]
    if not changed:
        mark_applied(root, new, out_dir=out)
        with store.atomic():  # giống refresh cũ: HEAD dịch mà nội dung không đổi vẫn ghi mốc commit
            store.set_last_run_commit(_git_head(root))
        return RefreshResult(0, 0, 0, len(new), round(time.perf_counter() - started, 3), (), pipeline="graphify")

    warnings: list[str] = []
    before = _paths(store)
    report = replace_files(store, changed, out / "graph.json", root=root, exclude=excludes)
    from nexgraph_engine.indexing.db.builder import is_db_relevant_file
    from nexgraph_engine.pipeline.job import build_database_schema_safely, rebuild_flows_safely

    if any(is_db_relevant_file(p) for p in changed) and (
        db_warning := build_database_schema_safely(store, root, exclude=store.last_exclude())
    ) is not None:
        warnings.append(db_warning)
    if (flow_warning := rebuild_flows_safely(store, root)) is not None:  # tệp đổi làm đổi luồng đi qua nó
        warnings.append(flow_warning)
    from nexgraph_engine.analysis.export.run import write_pipeline_graph_html
    try:
        # Dựng lại graph.html nguyên tử trực tiếp từ SQLite (đủ cộng đồng/legend), không chạy thừa `graphify export html` (BUG-06).
        write_pipeline_graph_html(store, out, root.name, lang="vi")
    except Exception as exc:
        warnings.append(f"Không dựng lại được graph.html đủ cộng đồng: {exc}")
    with store.atomic():  # như refresh cũ: lần tăng dần ghi commit HEAD (freshness/hook guard so mốc này)
        store.set_last_run_commit(_git_head(root))
    mark_applied(root, new, out_dir=out)  # chỉ sau khi graph.db đã chứa manifest mới
    rebrand_exported(out)  # ADR 0025: trang HTML vừa vẽ lại cũng phải sạch tên nguồn
    after = _paths(store)
    added = [path for path in changed if path in after and path not in before]
    modified = [path for path in changed if path in before and path in after]
    removed = [path for path in changed if path in before and path not in after]
    return RefreshResult(
        added=len(added), changed=len(modified), removed=len(removed),
        unchanged=max(0, len(new) - len(changed)), seconds=round(time.perf_counter() - started, 3),
        warnings=tuple(warnings), pipeline="graphify", replaced_files=report.files_changed,
    )
