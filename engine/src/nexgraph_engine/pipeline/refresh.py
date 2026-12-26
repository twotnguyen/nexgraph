"""W1.3 — cập nhật tăng dần trực tiếp vào SQLite (bỏ đọc/ghi lại 100 MB `graph.json` 3 lần và bỏ `export html` đồng bộ).

Đường nóng refresh:
1. Quét đĩa so `(size, mtime, sha256)` với bảng `tep` trong SQLite — không sinh tiến trình con, không nạp `graph.json`.
2. Chỉ trích xuất AST cho đúng các tệp thêm/sửa qua cổng `adapters/graphify/extract.py`.
3. Kiểm tra cổng chống mất ký hiệu fail-closed (`check_symbol_loss_gate`) và dấu vân tay cấu trúc (`COSMETIC` vs `STRUCTURAL`).
4. Cập nhật trực tiếp `GraphStore` trong 1 giao dịch SQLite, ghi & nối lại tham chiếu chưa giải qua `idx_tc_duoi_ten`,
   đồng bộ `TESTED_BY`, và đánh dấu `.graph.html.stale` để `graph.html` chỉ dựng theo yêu cầu (`ensure_graph_html`).
"""
from __future__ import annotations

import logging
import threading
import time
from collections import defaultdict
from contextlib import suppress
from pathlib import Path
from typing import Any

from nexgraph_engine.adapters.graphify.extract import extract as vendor_extract
from nexgraph_engine.core.ids import EXTERNAL_FILE, file_node_id
from nexgraph_engine.core.schema.db import ensure_safe_nexgraph_path
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind, Origin
from nexgraph_engine.core.tasks import TaskCancelled
from nexgraph_engine.indexing.graphify_import.enrich import enrich_missing_fields
from nexgraph_engine.indexing.graphify_import.importer import (
    _collect_graph_files,
    _confidence,
    _parse_nodes,
    _score,
)
from nexgraph_engine.indexing.graphify_import.mapping import (
    NEEDS_EVIDENCE,
    origin_of,
    parse_location,
    relation_to_edge,
)
from nexgraph_engine.indexing.cross_layer import (
    enrich_di_bindings,
    link_config_and_orm,
    link_framework_patterns,
    link_http_routes_in_store,
)
from nexgraph_engine.indexing.index.call_order import apply_call_order_to_store
from nexgraph_engine.indexing.index.discovery import DiscoveredFile, discover, is_test_path, sha256_file
from nexgraph_engine.indexing.index.generic import _cache_root, _silence_vendor_io
from nexgraph_engine.indexing.graphify_ids import compute_id_graphify
from nexgraph_engine.indexing.index.incremental_resolver import (
    extract_unresolved_calls_for_files,
    rebind_unresolved_refs,
    record_unresolved_calls,
)
from nexgraph_engine.indexing.index.pipeline_state import built_pipeline, expected_pipeline, is_compat_build
from nexgraph_engine.indexing.index.source_state import (
    RACY_SECONDS,
    _git_head,
    compute_resolution_inputs_digest,
    real_file_records,
)
from nexgraph_engine.indexing.index.tested_by import derive_tested_by
from nexgraph_engine.pipeline.applied import built_with_legacy
from nexgraph_engine.pipeline.incremental import (
    compute_file_row_digest,
    expand_1hop_barrel_dependents,
    go_same_package_dependents,
    python_init_importer_dependents,
    replace_file_selective_fts,
    snapshot_db_row_digests,
)
from nexgraph_engine.pipeline.mode import LEGACY, pipeline_mode
from nexgraph_engine.pipeline.rebrand import rebrand_exported
from nexgraph_engine.storage.store.models import Edge, FileRec, Node, UnresolvedRef
from nexgraph_engine.storage.store.publication import (
    ChangeKind,
    FileStructureSnapshot,
    check_symbol_loss_gate,
    classify_structural_change,
    snapshot_file_structure,
)

logger = logging.getLogger(__name__)

GRAPH_HTML_STALE_MARKER = ".graph.html.stale"
GRAPH_JSON_STALE_MARKER = ".graph.json.stale"


def use_pipeline_refresh(root: Path, *, out_dir: Path | None = None) -> bool:
    """Dự án có đồ thị pipeline, không bị ép legacy (R-N3), và lần đầy đủ gần nhất cũng chạy pipeline.

    F1: không đòi `graph.json` phải còn trên đĩa — `refresh_pipeline` đọc/ghi thẳng SQLite và dựng lại
    JSON khi thiếu, nên mất tệp xuất không được kéo refresh về đường legacy (trộn ID).
    """
    out = Path(out_dir) if out_dir is not None else Path(root) / ".nexgraph"
    return (pipeline_mode() != LEGACY and not built_with_legacy(root, out_dir=out_dir)
            and ((out / "graph.json").is_file() or is_compat_build(root, out_dir=out_dir)))


def refresh_action(store, root: Path, *, out_dir: Path | None = None) -> str:
    """Chọn đường cho refresh tăng dần mà tuyệt đối không trộn ID hai đường (P1).

    Trả về `"graphify"`, `"legacy"`, hoặc `"pipeline_mismatch"` khi đồ thị hiện tại được dựng
    bằng đường khác với chế độ kỳ vọng (ví dụ đồ thị Graphify cũ mở ở chế độ kết hợp mặc định).
    F1: sự tồn tại của `graph.json` không quyết định đường refresh — chỉ đường đã dựng so với kỳ vọng.
    """
    built = built_pipeline(store, root, out_dir=out_dir)
    if built is None:
        return LEGACY
    expected = expected_pipeline(store, root, out_dir=out_dir)
    if built != expected:
        return "pipeline_mismatch"
    return built


def mark_graph_html_stale(out_dir: Path) -> Path:
    """Đánh dấu `graph.html` đã cũ thay vì dựng đồng bộ trên đường nóng refresh (W1.3)."""
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    marker = out / GRAPH_HTML_STALE_MARKER
    if not marker.is_symlink():
        marker.write_text(f"{int(time.time())}\n", encoding="utf-8")
    return marker


def is_graph_html_stale(out_dir: Path) -> bool:
    """True nếu `graph.html` chưa tồn tại hoặc đã được đánh dấu cần dựng lại theo yêu cầu."""
    out = Path(out_dir)
    return (out / GRAPH_HTML_STALE_MARKER).is_file() or not (out / "graph.html").is_file()


def mark_graph_json_stale(out_dir: Path) -> Path:
    """F2: đánh dấu `graph.json` không còn khớp SQLite sau refresh cấu trúc.

    MCP đọc mốc này để chuyển sang view dựng từ SQLite thay vì trả dữ liệu cũ; lần dựng lại
    JSON thành công sẽ xoá mốc.
    """
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    marker = out / GRAPH_JSON_STALE_MARKER
    if not marker.is_symlink():
        marker.write_text(f"{int(time.time())}\n", encoding="utf-8")
    return marker


def is_graph_json_stale(out_dir: Path) -> bool:
    """True nếu `graph.json` thiếu hoặc đã bị đánh dấu cũ so với SQLite."""
    out = Path(out_dir)
    return (out / GRAPH_JSON_STALE_MARKER).is_file() or not (out / "graph.json").is_file()


def clear_graph_json_stale(out_dir: Path) -> None:
    """Xoá mốc cũ sau khi `graph.json` đã được dựng lại từ SQLite."""
    out = Path(out_dir)
    marker = out / GRAPH_JSON_STALE_MARKER
    if marker.is_symlink():
        return
    with suppress(OSError):
        marker.unlink(missing_ok=True)


def ensure_graph_html(
    store,
    out_dir: Path,
    project_name: str,
    *,
    lang: str = "vi",
    force: bool = False,
) -> Path:
    """Dựng `graph.html` theo yêu cầu (lazy rendering — W1.3) từ SQLite rồi xoá cờ `.graph.html.stale`."""
    from nexgraph_engine.analysis.export.run import write_pipeline_graph_html

    out = Path(out_dir)
    html_path = out / "graph.html"
    marker = out / GRAPH_HTML_STALE_MARKER
    if not force and html_path.is_file() and not marker.is_file():
        return html_path
    out.mkdir(parents=True, exist_ok=True)
    write_pipeline_graph_html(store, out, project_name, lang=lang)
    rebrand_exported(out)
    if not marker.is_symlink():
        with suppress(OSError):
            marker.unlink(missing_ok=True)
    return html_path


def _safe_sha256(path: Path) -> str | None:
    try:
        return sha256_file(path)
    except OSError:
        return None


def _diff_disk_vs_store(
    root: Path,
    disk: dict[str, DiscoveredFile],
    known: dict[str, FileRec],
    now: float,
) -> tuple[list[str], list[str], list[str], list[DiscoveredFile], dict[str, str]]:
    added = sorted(p for p in disk if p not in known)
    removed = sorted(p for p in known if p not in disk and p != EXTERNAL_FILE)
    modified: list[str] = []
    touched: list[DiscoveredFile] = []
    hashes: dict[str, str] = {}
    for p, f in disk.items():
        k = known.get(p)
        if k is None:
            sha = _safe_sha256(f.location(root))
            if sha:
                hashes[p] = sha
            continue
        if f.size == k.size and f.mtime == k.mtime and abs(now - f.mtime) >= RACY_SECONDS:
            continue
        sha = _safe_sha256(f.location(root))
        if sha is None:
            continue
        if sha != k.sha256:
            modified.append(p)
            hashes[p] = sha
        elif (f.size, f.mtime) != (k.size, k.mtime):
            touched.append(f)
    modified.sort()
    return added, removed, modified, touched, hashes


def _build_store_lookup(store) -> tuple[set[str], dict[str, list[str]], dict[str, list[str]], dict[str, str]]:
    known_ids: set[str] = set()
    by_gid: dict[str, list[str]] = defaultdict(list)
    by_label: dict[str, list[str]] = defaultdict(list)
    file_by_stem: dict[str, str] = {}
    stem_counts: dict[str, int] = defaultdict(int)
    for row in store.conn.execute("SELECT id_nut, nhan, loai_nut FROM nut"):
        nid, label, kind = str(row[0]), str(row[1]), str(row[2])
        known_ids.add(nid)
        if kind == "file":
            rel = nid.removesuffix("#file")
            stem = rel.rsplit("/", 1)[-1].rsplit(".", 1)[0]
            stem_counts[stem] += 1
            file_by_stem[stem] = nid
            # Đồng bộ với `_file_node_id`: `src/util.ts` -> `src_util`
            norm_gid = rel.rsplit(".", 1)[0].replace("/", "_").replace("-", "_").lower()
            by_gid[norm_gid].append(nid)
        else:
            gid = nid.rpartition("#")[0]
            by_gid[gid].append(nid)
            clean_lbl = label.removesuffix("()").strip()
            if clean_lbl:
                by_label[clean_lbl].append(nid)
    unique_stems = {s: nid for s, nid in file_by_stem.items() if stem_counts[s] == 1}
    return known_ids, by_gid, by_label, unique_stems


def _resolve_target_node(
    dst_gid: str,
    dst_raw: dict | None,
    edge_type: EdgeType,
    *,
    local_by_gid: dict[str, str],
    known_ids: set[str],
    by_gid: dict[str, list[str]],
    by_label: dict[str, list[str]],
    unique_stems: dict[str, str],
) -> str | None:
    if dst_gid in local_by_gid:
        return local_by_gid[dst_gid]
    cands = by_gid.get(dst_gid) or by_gid.get(dst_gid.lower()) or []
    if len(cands) == 1:
        return cands[0]
    raw_label = str((dst_raw or {}).get("label") or "").strip().removesuffix("()")
    if edge_type == EdgeType.IMPORTS:
        if raw_label:
            cand_file = file_node_id(raw_label)
            if cand_file in known_ids:
                return cand_file
            stem = raw_label.rsplit("/", 1)[-1].rsplit(".", 1)[0]
            if stem in unique_stems:
                return unique_stems[stem]
        if dst_gid in unique_stems:
            return unique_stems[dst_gid]
    if raw_label:
        lbl_cands = by_label.get(raw_label) or []
        if len(lbl_cands) == 1:
            return lbl_cands[0]
    return None


def _extract_changed_bundle(
    root: Path,
    targets: list[str],
    disk: dict[str, DiscoveredFile],
) -> tuple[list, list[dict], dict[str, dict], dict[str, list[Node]], set[str]]:
    raw_nodes: list[dict] = []
    raw_edges: list[dict] = []
    failed_sources: set[str] = set()
    if targets:
        with _silence_vendor_io():
            extracted = vendor_extract([root / p for p in targets], cache_root=_cache_root(), root=root, parallel=False)
        raw_nodes = list(extracted.get("nodes") or [])
        raw_edges = list(extracted.get("edges") or [])
        for failed in extracted.get("failed_sources") or []:
            with suppress(ValueError, OSError):
                failed_sources.add(Path(failed).resolve().relative_to(root).as_posix())

    _files, node_file, _rejected = _collect_graph_files(raw_nodes, raw_edges, root, sourceless="external")
    parsed_nodes, _kinds, _degraded, _skipped = _parse_nodes(raw_nodes, raw_edges, node_file, {}, sourceless="external")

    nodes_by_file: dict[str, list[Node]] = defaultdict(list)
    raw_node_by_gid = {str(n.get("id") or ""): n for n in raw_nodes if n.get("id")}
    for row in parsed_nodes:
        if row.file not in disk:
            continue
        nodes_by_file[row.file].append(
            Node(
                id=row.node_id, kind=row.kind, label=row.label, qualified_name=row.qualified_name,
                file=row.file, line_start=row.line_start, line_end=row.line_end,
                is_test=is_test_path(row.file), origin=row.origin, signature=None, doc=row.doc,
                id_graphify=(row.gid or "").strip()[:512] or None,
            )
        )
    for rel in targets:
        fid = file_node_id(rel)
        if not any(n.id == fid for n in nodes_by_file[rel]):
            nodes_by_file[rel].insert(
                0,
                Node(
                    id=fid, kind=NodeKind.FILE, label=rel.rsplit("/", 1)[-1],
                    qualified_name=rel, file=rel, is_test=is_test_path(rel), origin=Origin.AST,
                    id_graphify=compute_id_graphify(rel, rel, NodeKind.FILE),
                ),
            )
    return parsed_nodes, raw_edges, raw_node_by_gid, nodes_by_file, failed_sources


def _filter_symbol_loss(
    modified: list[str],
    before_snaps: dict[str, FileStructureSnapshot],
    nodes_by_file: dict[str, list[Node]],
    failed_sources: set[str],
    known: dict[str, FileRec],
    disk: dict[str, DiscoveredFile],
    warnings: list[str],
) -> list[str]:
    applied: list[str] = []
    for p in modified:
        new_sym_count = sum(1 for n in nodes_by_file[p] if n.kind != NodeKind.FILE)
        decision = check_symbol_loss_gate(
            before_snaps[p].symbol_count,
            new_sym_count,
            has_parse_error=p in failed_sources,
            prior_bytes=known[p].size,
            new_bytes=disk[p].size,
        )
        if decision.blocked:
            warnings.append(f"{p}: {decision.reason}")
        else:
            applied.append(p)
    return applied


def _collect_edges_for_updated(
    store,
    parsed_nodes: list,
    raw_edges: list[dict],
    raw_node_by_gid: dict[str, dict],
    updated_files: list[str],
) -> tuple[list[Edge], list[UnresolvedRef]]:
    known_ids, by_gid, by_label, unique_stems = _build_store_lookup(store)
    parsed_by_gid = {row.gid: row for row in parsed_nodes}
    local_by_gid = {row.gid: row.node_id for row in parsed_nodes if row.file in updated_files}
    ranges = {row.gid: (row.line_start, row.line_end) for row in parsed_nodes}
    updated_set = set(updated_files)

    edges_to_add: list[Edge] = []
    unresolved_refs: list[UnresolvedRef] = []
    for link in raw_edges:
        src_gid = str(link.get("source") or "")
        dst_gid = str(link.get("target") or "")
        src_row = parsed_by_gid.get(src_gid)
        if src_row is None or src_row.file not in updated_set:
            continue
        edge_type, subtype = relation_to_edge(str(link.get("relation") or "")[:50])
        line = parse_location(link.get("source_location"))
        first, last = ranges.get(src_gid, (None, None))
        if line is not None and first is not None and not (first <= line <= (last or first)):
            line = first if edge_type.value in NEEDS_EVIDENCE else None
        if line is None and edge_type.value in NEEDS_EVIDENCE:
            if first is None:
                continue
            line = first

        dst_id = _resolve_target_node(
            dst_gid, raw_node_by_gid.get(dst_gid), edge_type,
            local_by_gid=local_by_gid, known_ids=known_ids, by_gid=by_gid,
            by_label=by_label, unique_stems=unique_stems,
        )
        if dst_id is not None and dst_id != src_row.node_id:
            conf = _confidence(link.get("confidence"))
            raw_rat = link.get("rationale")
            rationale = str(raw_rat).strip()[:2000] or None if isinstance(raw_rat, str) else None
            edges_to_add.append(Edge(
                source=src_row.node_id, target=dst_id, type=edge_type, subtype=subtype,
                confidence=conf, confidence_score=_score(link.get("confidence_score"), conf),
                origin=origin_of(link.get("_origin")), line=line, rationale=rationale,
            ))
        elif edge_type == EdgeType.CALLS and line is not None:
            raw_target = raw_node_by_gid.get(dst_gid) or {}
            ref_name = str(raw_target.get("label") or dst_gid).strip().removesuffix("()")
            if ref_name:
                unresolved_refs.append(
                    UnresolvedRef(source=src_row.node_id, name=ref_name, type=EdgeType.CALLS, line=line, col=0)
                )
    return edges_to_add, unresolved_refs


def _compute_change_kind(
    store,
    added: list[str],
    removed: list[str],
    applied_modified: list[str],
    before_snaps: dict[str, FileStructureSnapshot],
) -> ChangeKind:
    if added or removed:
        return "STRUCTURAL"
    if not applied_modified:
        return "UNCHANGED"
    if any(
        classify_structural_change(before_snaps[p], snapshot_file_structure(store.conn, p)) == "STRUCTURAL"
        for p in applied_modified
    ):
        return "STRUCTURAL"
    return "COSMETIC"


def _filter_unchanged_by_row_digest(
    store,
    root: Path,
    now: float,
    applied_modified: list[str],
    extra_dependents: list[str],
    parsed_nodes: list,
    raw_edges: list[dict],
    raw_node_by_gid: dict[str, dict],
    nodes_by_file: dict[str, list[Node]],
    before_row_digests: dict[str, Any],
    failed_sources: set[str],
    disk: dict[str, DiscoveredFile],
    known: dict[str, FileRec],
    hashes: dict[str, str],
) -> tuple[list[str], list[str]]:
    if extra_dependents or not applied_modified:
        return applied_modified, []
    import os
    from nexgraph_engine.indexing.db.orm_swift import is_coredata_model_contents_path
    from nexgraph_engine.indexing.index.discovery import SQLITE_DB_EXTS

    def _is_schema_def(rel_path: str) -> bool:
        ext = os.path.splitext(rel_path)[1].lower()
        return ext in (".sql", ".prisma") or ext in SQLITE_DB_EXTS or is_coredata_model_contents_path(rel_path)

    error_files = {
        str(r[0])
        for r in store.conn.execute(
            "SELECT DISTINCT t.duong_dan_tuong_doi FROM loi_phan_tich l JOIN tep t ON t.ma_tep = l.ma_tep"
        )
    }
    candidate_edges, candidate_refs = _collect_edges_for_updated(
        store, parsed_nodes, raw_edges, raw_node_by_gid, applied_modified,
    )
    edges_by_src_file: dict[str, list[Edge]] = defaultdict(list)
    node_file_map = {n.id: p for p in applied_modified for n in nodes_by_file[p]}
    for edge in candidate_edges:
        if (fp := node_file_map.get(edge.source)) is not None:
            edges_by_src_file[fp].append(edge)
    refs_by_src_file: dict[str, list[UnresolvedRef]] = defaultdict(list)
    for ref in candidate_refs:
        if (fp := node_file_map.get(ref.source)) is not None:
            refs_by_src_file[fp].append(ref)

    really_modified: list[str] = []
    digest_cache_hits: list[str] = []
    for p in applied_modified:
        if p in failed_sources or p in error_files or _is_schema_def(p):
            really_modified.append(p)
            continue
        new_digest = compute_file_row_digest(p, nodes_by_file[p], edges_by_src_file[p], refs_by_src_file[p])
        old_digest = before_row_digests.get(p)
        if old_digest is not None and new_digest.combined_digest == old_digest.combined_digest:
            f = disk[p]
            mtime = f.mtime if abs(now - f.mtime) >= RACY_SECONDS else 0
            sha = hashes.get(p) or _safe_sha256(f.location(root)) or known[p].sha256
            store.update_file_stat(p, size=f.size, mtime=mtime, sha256=sha)
            digest_cache_hits.append(p)
        else:
            really_modified.append(p)
    return really_modified, digest_cache_hits


def _apply_updated_files_in_store(
    store,
    root: Path,
    now: float,
    run_id: int,
    added: list[str],
    removed: list[str],
    updated_files: list[str],
    existing: set[str],
    disk: dict[str, DiscoveredFile],
    hashes: dict[str, str],
    failed_sources: set[str],
    nodes_by_file: dict[str, list[Node]],
    parsed_nodes: list,
    raw_edges: list[dict],
    raw_node_by_gid: dict[str, dict],
    known_labels: set[str],
    old_labels: set[str],
) -> tuple[int, int]:
    fts_updated = 0
    fts_skipped = 0
    removed_pks = [pk for p in removed for pk in store.node_ids_of_file(p).values()]
    removed_callers = store.files_with_edges_into(removed_pks) if removed_pks else set()
    for p in removed:
        store.remove_file(p)
    for p in updated_files:
        f = disk[p]
        mtime = f.mtime if abs(now - f.mtime) >= RACY_SECONDS else 0
        sha = hashes.get(p) or _safe_sha256(f.location(root)) or ("0" * 64)
        rec = FileRec(p, f.language, f.size, mtime, sha, f.is_test)
        if p not in existing:
            store.add_file(run_id, rec)
        errors = [("extract", f"Bộ trích xuất không đọc được {p}")] if p in failed_sources else []
        stats = replace_file_selective_fts(store, run_id, rec, nodes_by_file[p], [], [], {}, errors)
        fts_updated += stats["updated"]
        fts_skipped += stats["skipped_unchanged"]
    if added or removed:
        from nexgraph_engine.pipeline.legacy_refresh import _link_directories, _prune_directories

        for p in added:
            if store.file_record(p) is not None:
                _link_directories(store, p)
        if removed:
            _prune_directories(store, removed)

    edges_to_add, unresolved_refs = _collect_edges_for_updated(
        store, parsed_nodes, raw_edges, raw_node_by_gid, updated_files,
    )
    store.add_edges(edges_to_add)
    enrich_missing_fields(store, root, updated_files)

    extracted_unresolved = extract_unresolved_calls_for_files(store, root, updated_files)
    record_unresolved_calls(store, [*unresolved_refs, *extracted_unresolved], mark_failed=False)
    enrich_di_bindings(store, root, updated_files)
    new_labels = {n.label for p in updated_files for n in nodes_by_file[p]} - known_labels
    resolved_edges: list[Edge] = []
    rebind_unresolved_refs(
        store,
        changed_symbols=new_labels,
        removed_symbols=old_labels,
        imports_added=bool(added),
        created_out=resolved_edges,
    )
    call_order_files: set[str] = {*updated_files, *(f for f in removed_callers if f not in removed)}
    for e in resolved_edges:
        if e.type == EdgeType.CALLS:
            src_node = store.get_node(e.source)
            if src_node is not None and src_node.file:
                call_order_files.add(src_node.file)
    with suppress(Exception):
        apply_call_order_to_store(store, root, files=call_order_files)
    if updated_files or removed:
        derive_tested_by(store)
        for sp_name, linker_fn in (
            ("refresh_fw", lambda: link_framework_patterns(store, root)),
            ("refresh_http", lambda: link_http_routes_in_store(store, root)),
            ("refresh_cfg", lambda: link_config_and_orm(store, root, updated_files)),
        ):
            try:
                store.savepoint(sp_name)
                linker_fn()
                store.release(sp_name)
            except Exception:
                store.rollback_to(sp_name)
    return fts_updated, fts_skipped


def refresh_pipeline(
    store,
    root: Path,
    *,
    timeout: float | None = None,
    out_dir: Path | None = None,
    run_global: bool = True,
    cancel: threading.Event | None = None,
):
    """Cập nhật tăng dần trực tiếp vào SQLite cho các tệp đổi (không đọc/ghi lại `graph.json`, lazy `graph.html`)."""
    del timeout  # không còn spawn tiến trình con update đọc 100 MB graph.json
    from nexgraph_engine.indexing.db.builder import is_db_relevant_file
    from nexgraph_engine.pipeline.job import (
        DEFAULT_EXCLUDES,
        build_database_schema_safely,
        capture_arch_snapshot_safely,
        rebuild_flows_safely,
    )
    from nexgraph_engine.pipeline.legacy_refresh import RefreshResult

    root = Path(root).resolve()
    out = Path(out_dir).resolve() if out_dir is not None else ensure_safe_nexgraph_path(root)
    out.mkdir(parents=True, exist_ok=True)
    started = time.perf_counter()

    excludes = [*DEFAULT_EXCLUDES, *store.last_exclude()]
    include_globs = store.last_include_globs()
    disk = {f.rel_path: f for f in discover(root, exclude=excludes, include_globs=include_globs or None)}
    known = real_file_records(store)
    now = time.time()
    added, removed, modified, touched, hashes = _diff_disk_vs_store(root, disk, known, now)

    def _touch_touched() -> None:
        for f in touched:
            mtime = f.mtime if abs(now - f.mtime) >= RACY_SECONDS else 0
            rec = known[f.rel_path]
            store.touch_file(FileRec(f.rel_path, f.language, f.size, mtime, rec.sha256, f.is_test))

    if not (added or removed or modified):
        if cancel is not None and cancel.is_set():
            raise TaskCancelled()
        with store.atomic():
            _touch_touched()
            store.set_last_run_commit(_git_head(root))
        graph_warnings: list[str] = []
        if not (out / "graph.json").is_file():
            _rebuild_graph_json(store, out, root, graph_warnings)
        return RefreshResult(
            0, 0, 0, len(disk), round(time.perf_counter() - started, 3),
            tuple(graph_warnings), pipeline="graphify", replaced_files=0, change_kind="UNCHANGED",
        )

    resolution_digest = compute_resolution_inputs_digest(root)

    changing_base = [*added, *removed, *modified]
    vanished_pks = [pk for p in (*removed, *modified) for pk in store.node_ids_of_file(p).values()]
    incoming_dependents = (
        (store.files_with_edges_into(vanished_pks) & set(disk)) if vanished_pks else set()
    )
    extra_dependents = sorted(
        (
            incoming_dependents
            | expand_1hop_barrel_dependents(store.conn, changing_base, disk.keys(), root=root)
            | python_init_importer_dependents(store.conn, root, changing_base, disk.keys())
            | go_same_package_dependents(root, changing_base, disk.keys())
        )
        - set(added)
        - set(modified)
        - set(removed)
    )
    targets = sorted([*added, *modified, *extra_dependents])
    parsed_nodes, raw_edges, raw_node_by_gid, nodes_by_file, failed_sources = _extract_changed_bundle(root, targets, disk)

    warnings: list[str] = []
    fts_updated = 0
    fts_skipped = 0
    digest_cache_hits: list[str] = []
    with store.atomic():
        _touch_touched()
        known_labels = {str(r[0]) for r in store.conn.execute("SELECT DISTINCT nhan FROM nut")}
        before_snaps = {p: snapshot_file_structure(store.conn, p) for p in modified}
        before_row_digests = snapshot_db_row_digests(store.conn, modified)
        applied_modified = _filter_symbol_loss(modified, before_snaps, nodes_by_file, failed_sources, known, disk, warnings)

        applied_modified, digest_cache_hits = _filter_unchanged_by_row_digest(
            store, root, now, applied_modified, extra_dependents,
            parsed_nodes, raw_edges, raw_node_by_gid, nodes_by_file,
            before_row_digests, failed_sources, disk, known, hashes,
        )

        gone = [*removed, *applied_modified]
        old_labels = {
            str(r[0])
            for start in range(0, len(gone), 400)
            for r in store.conn.execute(
                "SELECT DISTINCT n.nhan FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
                f" WHERE t.duong_dan_tuong_doi IN ({','.join('?' * len(gone[start:start + 400]))})",
                gone[start:start + 400],
            )
        }

        updated_files = sorted([*added, *applied_modified, *(extra_dependents if (added or applied_modified or removed) else [])])
        run_id = store.begin_run(files_total=len(updated_files) + len(removed), commit_sha=_git_head(root), kind="tang_dan")
        fts_updated, fts_skipped = _apply_updated_files_in_store(
            store, root, now, run_id, added, removed, updated_files, set(known),
            disk, hashes, failed_sources, nodes_by_file, parsed_nodes, raw_edges,
            raw_node_by_gid, known_labels, old_labels,
        )

        if cancel is not None and cancel.is_set():
            raise TaskCancelled()
        change_kind: ChangeKind
        if not (added or removed or applied_modified):
            change_kind = "UNCHANGED" if digest_cache_hits and len(digest_cache_hits) == len(modified) else "COSMETIC"
        else:
            change_kind = _compute_change_kind(store, added, removed, applied_modified, before_snaps)
        store.set_last_run_commit(_git_head(root), resolution_inputs_digest=resolution_digest)
        store.set_run_state(
            run_id,
            "hoan_tat",
            files_done=len(updated_files) + len(removed),
            files_total=len(updated_files) + len(removed),
            resolution_inputs_digest=resolution_digest,
        )

    if any(is_db_relevant_file(p) for p in (*added, *removed, *applied_modified)) and (
        db_warning := build_database_schema_safely(
            store, root, exclude=store.last_exclude(), include_globs=include_globs or None
        )
    ) is not None:
        warnings.append(db_warning)
    if run_global and change_kind == "STRUCTURAL":
        if (flow_warning := rebuild_flows_safely(store, root)) is not None:
            warnings.append(flow_warning)
        if snap_warning := capture_arch_snapshot_safely(store, root):
            warnings.append(snap_warning)

    if added or removed or applied_modified:
        try:
            mark_graph_html_stale(out)
        except OSError:
            logger.debug("Không ghi được cờ stale cho graph.html tại %s", out, exc_info=True)
        if (out / "graph.json").is_file():
            # F2: JSON còn đó nhưng không còn khớp SQLite; MCP chuyển sang view SQLite và
            # PageRebuilder sẽ dựng lại JSON nền rồi xoá mốc.
            try:
                mark_graph_json_stale(out)
            except OSError:
                logger.debug("Không ghi được cờ stale cho graph.json tại %s", out, exc_info=True)
        else:
            _rebuild_graph_json(store, out, root, warnings)

    return RefreshResult(
        added=len(added),
        changed=len(applied_modified) + len(digest_cache_hits),
        removed=len(removed),
        unchanged=max(0, len(disk) - len(added) - len(applied_modified) - len(digest_cache_hits)),
        seconds=round(time.perf_counter() - started, 3),
        warnings=tuple(warnings),
        pipeline="graphify",
        replaced_files=len(updated_files),
        change_kind=change_kind,
        cache_hits=len(digest_cache_hits) + len(touched),
        fts_updated=fts_updated,
        fts_skipped=fts_skipped,
    )


def _rebuild_graph_json(store, out: Path, root: Path, warnings: list[str]) -> None:
    """F1: dựng lại `graph.json` từ SQLite khi tệp xuất Graphify bị mất (refresh không đọc JSON)."""
    try:
        from nexgraph_engine.analysis.export.run import write_pipeline_graph_json
        write_pipeline_graph_json(store, out, root.name, id_mode="graphify", built_at_commit=_git_head(root))
        clear_graph_json_stale(out)
    except Exception as exc:
        warnings.append(f"Không dựng lại được graph.json: {exc}")
        try:
            mark_graph_json_stale(out)
        except OSError:
            logger.debug("Không ghi được cờ stale cho graph.json tại %s", out, exc_info=True)
