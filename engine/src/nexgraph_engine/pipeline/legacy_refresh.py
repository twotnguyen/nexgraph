"""Lập chỉ mục tăng dần: đối chiếu đĩa với CSDL rồi cập nhật tại chỗ các tệp đổi.

Kết quả phải bằng một lần lập chỉ mục đầy đủ trên cây tệp hiện tại. Hai điều kiện để vậy:
- tham chiếu thất bại của các tệp không đổi được phân giải lại (ký hiệu mới có thể xuất hiện);
- tệp không đổi có cạnh tới ký hiệu vừa biến mất, hoặc tới tên vừa có thêm bản trùng (nay mơ hồ), cũng được
  trích xuất lại (cạnh đã phân giải không lưu lại tên tham chiếu gốc nên không thể chỉ vá cạnh).
"""
from __future__ import annotations

import logging
import os
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from nexgraph_engine.pipeline.clustering import detect_communities
from nexgraph_engine.pipeline.incremental import (
    compute_file_row_digest,
    expand_1hop_barrel_dependents,
    go_same_package_dependents,
    python_init_importer_dependents,
    replace_file_selective_fts,
    snapshot_db_row_digests,
)
from nexgraph_engine.indexing.cross_layer import (
    enrich_di_bindings,
    link_config_and_orm,
    link_framework_patterns,
    link_http_routes_in_store,
)
from nexgraph_engine.core.ids import REPOSITORY_ID, directory_node_id, file_node_id
from nexgraph_engine.indexing.graphify_ids import compute_id_graphify
from nexgraph_engine.indexing.index.tested_by import derive_tested_by
from nexgraph_engine.indexing.db.builder import build_database_schema, is_db_relevant_file
from nexgraph_engine.indexing.db.orm_swift import is_coredata_model_contents_path
from nexgraph_engine.analysis.flows.build import flows_before, rebuild_flows, update_flows
from nexgraph_engine.indexing.index.call_order import apply_call_order_to_store
from nexgraph_engine.indexing.index.discovery import SQLITE_DB_EXTS, DiscoveredFile, discover, sha256_file
from nexgraph_engine.indexing.index.discovery import SOURCES_PREFIX, is_batch_language
from nexgraph_engine.indexing.index.incremental_resolver import rebind_unresolved_refs
from nexgraph_engine.core.tasks import TaskCancelled
from nexgraph_engine.indexing.index.source_state import RACY_SECONDS, _git_head, compute_resolution_inputs_digest
from nexgraph_engine.pipeline.legacy_indexer import ExtractedFile, add_batch_calls, extract_file
from nexgraph_engine.indexing.index.resolver import TYPE_KINDS, _package_name
from nexgraph_engine.indexing.index.source_state import real_file_records
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, Node
from nexgraph_engine.storage.store.publication import (
    ChangeKind,
    FileStructureSnapshot,
    check_symbol_loss_gate,
    classify_structural_change,
    snapshot_file_structure,
)

_RESOLVABLE_KINDS = [k.value for k in (*TYPE_KINDS, NodeKind.FUNCTION)]
logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class RefreshResult:
    added: int
    changed: int
    removed: int
    unchanged: int
    seconds: float
    warnings: tuple[str, ...] = ()  # phần phụ (luồng/cụm) phải fallback: API/SSE không được báo "ok" im lặng
    pipeline: str = "legacy"  # đường đã chạy: "legacy" (bộ trích xuất cũ) hay "graphify" (pipeline vendor)
    replaced_files: int = 0  # số tệp thật sự nạp lại (gồm tệp phụ thuộc) — chỉ pipeline mới có
    change_kind: ChangeKind = "UNCHANGED"  # phân loại W1.3: UNCHANGED / COSMETIC / STRUCTURAL
    cache_hits: int = 0
    fts_updated: int = 0
    fts_skipped: int = 0


def _hash(path: Path) -> str | None:
    try:
        return sha256_file(path)
    except OSError:
        return None


def _ancestors(rel_path: str) -> list[str]:
    out, parent = [], rel_path.rpartition("/")[0]
    while parent:
        out.append(parent)
        parent = parent.rpartition("/")[0]
    return out  # từ sâu nhất lên gốc


def _diff_disk_vs_known(
    root: Path,
    disk: dict[str, DiscoveredFile],
    known: dict,
    now: float,
    *,
    keep_sources: bool,
) -> tuple[list[str], list[str], list[str], list[DiscoveredFile]]:
    added = sorted(p for p in disk if p not in known)
    removed = sorted(p for p in known if p not in disk
                     and not (keep_sources and p.startswith(SOURCES_PREFIX) and not os.path.lexists(root / p)))
    modified: list[str] = []
    touched: list[DiscoveredFile] = []
    for p, f in disk.items():
        k = known.get(p)
        if k is None:
            continue
        if f.size == k.size and f.mtime == k.mtime and abs(now - f.mtime) >= RACY_SECONDS:
            continue
        h = _hash(f.location(root))
        if h is None:
            continue
        if h != k.sha256:
            modified.append(p)
        elif (f.size, f.mtime) != (k.size, k.mtime):
            touched.append(f)
    modified.sort()
    return added, removed, modified, touched


def _apply_file_changes(
    store: GraphStore,
    run_id: int,
    added: list[str],
    removed: list[str],
    modified: list[str],
    dependents: set[str] | list[str],
    extracted: dict[str, ExtractedFile],
) -> tuple[int, int]:
    fts_updated = 0
    fts_skipped = 0
    for p in removed:
        store.remove_file(p)
    for p in (*modified, *dependents):
        x = extracted[p]
        stats = replace_file_selective_fts(store, run_id, x.rec, x.nodes, x.edges, x.refs, x.bindings, x.errors)
        fts_updated += stats["updated"]
        fts_skipped += stats["skipped_unchanged"]
    for p in added:
        x = extracted[p]
        if store.file_record(p) is not None:
            stats = replace_file_selective_fts(store, run_id, x.rec, x.nodes, x.edges, x.refs, x.bindings, x.errors)
            fts_updated += stats["updated"]
            fts_skipped += stats["skipped_unchanged"]
        else:
            store.add_file(run_id, x.rec)
            store.add_nodes(x.nodes)
            store.add_edges(x.edges)
            store.add_unresolved(x.refs)
            store.add_bindings(x.bindings)
            for kind, detail in x.errors:
                store.add_file_error(p, kind, detail)
            fts_updated += sum(1 for n in x.nodes if n.kind != NodeKind.REPOSITORY)
        _link_directories(store, p)
    _prune_directories(store, removed)
    return fts_updated, fts_skipped


def _refresh_call_order(
    store: GraphStore,
    root: Path,
    base_files: list[str],
    resolved_edges: list[Edge],
    warnings: list[str],
) -> None:
    call_order_files: set[str] = set(base_files)
    for e in resolved_edges:
        if e.type == EdgeType.CALLS:
            src_node = store.get_node(e.source)
            if src_node is not None and src_node.file:
                call_order_files.add(src_node.file)
    try:
        store.savepoint("call_order")
        apply_call_order_to_store(store, root, files=call_order_files)
        store.release("call_order")
    except Exception as exc:
        store.rollback_to("call_order")
        warnings.append(f"call_order lỗi ({type(exc).__name__}: {exc})")


def _raise_if_cancelled(cancel: threading.Event | None) -> None:
    if cancel is not None and cancel.is_set():
        raise TaskCancelled()


def _compute_change_kind(
    store: GraphStore,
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


def _is_schema_definition_file(rel_path: str) -> bool:
    ext = os.path.splitext(rel_path)[1].lower()
    return ext in (".sql", ".prisma") or ext in SQLITE_DB_EXTS or is_coredata_model_contents_path(rel_path)


def _filter_modified_with_digests(
    store: GraphStore,
    modified: list[str],
    extracted: dict[str, ExtractedFile],
    before_snaps: dict[str, FileStructureSnapshot],
    before_row_digests: dict[str, Any],
    known: dict,
    disk: dict[str, DiscoveredFile],
    now: float,
    warnings: list[str],
) -> tuple[list[str], list[str]]:
    applied_modified: list[str] = []
    digest_cache_hits: list[str] = []
    error_files = {
        str(r[0])
        for r in store.conn.execute(
            "SELECT DISTINCT t.duong_dan_tuong_doi FROM loi_phan_tich l JOIN tep t ON t.ma_tep = l.ma_tep"
        )
    }
    for p in modified:
        x = extracted[p]
        new_sym_count = sum(1 for n in x.nodes if n.kind != NodeKind.FILE)
        has_parse_error = any(
            kind in ("parse_partial", "parse_unusable", "read", "extract", "oversized")
            for kind, _ in x.errors
        )
        decision = check_symbol_loss_gate(
            before_snaps[p].symbol_count,
            new_sym_count,
            has_parse_error=has_parse_error,
            prior_bytes=known[p].size,
            new_bytes=disk[p].size,
        )
        if decision.blocked:
            warnings.append(f"{p}: {decision.reason}")
            continue
        new_digest = compute_file_row_digest(p, x.nodes, x.edges, x.refs)
        old_digest = before_row_digests.get(p)
        if (
            not has_parse_error
            and p not in error_files
            and not _is_schema_definition_file(p)
            and old_digest is not None
            and new_digest.combined_digest == old_digest.combined_digest
        ):
            digest_cache_hits.append(p)
            f = disk[p]
            mtime = f.mtime if abs(now - f.mtime) >= RACY_SECONDS else 0
            store.update_file_stat(p, size=x.rec.size, mtime=mtime, sha256=x.rec.sha256)
        else:
            applied_modified.append(p)
    return applied_modified, digest_cache_hits


def _run_post_change_passes(
    store: GraphStore,
    root: Path,
    run_id: int,
    scope: str | None,
    added: list[str],
    removed: list[str],
    applied_modified: list[str],
    dependents: list[str],
    resolved_edges: list[Edge],
    before_flows: Any,
    sig_before: tuple[int, int],
    change_kind: ChangeKind,
    *,
    run_global: bool,
    warnings: list[str],
) -> None:
    if any(is_db_relevant_file(p) for p in (*added, *removed, *applied_modified)):
        try:
            store.savepoint("db_schema")
            build_database_schema(
                store,
                root,
                run_id=run_id,
                subdir=scope,
                exclude=store.last_exclude(),
                include_globs=store.last_include_globs() or None,
            )
            store.release("db_schema")
        except Exception as exc:
            store.rollback_to("db_schema")
            warnings.append(f"build_database_schema lỗi ({type(exc).__name__}: {exc}); giữ lược đồ CSDL cũ")
    for sp_name, linker_fn in (
        ("cross_layer_fw", lambda: link_framework_patterns(store, root)),
        ("cross_layer_http", lambda: link_http_routes_in_store(store, root)),
        ("cross_layer_cfg", lambda: link_config_and_orm(store, root, [*added, *applied_modified])),
    ):
        try:
            store.savepoint(sp_name)
            linker_fn()
            store.release(sp_name)
        except Exception as exc:
            store.rollback_to(sp_name)
            warnings.append(f"{sp_name} lỗi ({type(exc).__name__}: {exc})")
    if not (run_global and before_flows is not None):
        return
    try:
        store.savepoint("luong")
        new_calls = [(store.pk_of(e.source), store.pk_of(e.target)) for e in resolved_edges if e.type == EdgeType.CALLS]
        update_flows(store, root, before_flows, [*added, *applied_modified, *dependents], new_calls)
        store.release("luong")
    except Exception as exc:
        store.rollback_to("luong")
        warnings.append(f"update_flows lỗi ({type(exc).__name__}: {exc}); đã dựng lại toàn bộ luồng")
        rebuild_flows(store, root)
    if change_kind == "STRUCTURAL" and store.file_graph_signature() != sig_before:
        try:
            store.savepoint("cum")
            detect_communities(store)
            store.release("cum")
        except Exception as exc:
            store.rollback_to("cum")
            warnings.append(f"detect_communities lỗi ({type(exc).__name__}: {exc}); giữ cụm cũ")


def refresh_project(store: GraphStore, root: Path, *, transcript_dir: Path | None = None,
                    sources_dir: Path | None = None, keep_sources: bool = False,
                    run_global: bool = True, cancel: threading.Event | None = None) -> RefreshResult:
    """`keep_sources`: không biết gốc phụ (CLI thiếu --data-dir) nên giữ nguyên các tệp `sources/` không có trong dự án.
    `run_global`: False ở pha cục bộ của Two-tier Watch Mode (bỏ qua tính lại cụm và luồng toàn cục, hẹn chạy nền sau).
    """
    t0 = time.time()
    root = Path(root)
    scope = store.last_scope()
    docs, media = store.last_doc_flags()
    include_globs = store.last_include_globs()
    disk = {f.rel_path: f for f in discover(root, subdir=scope, exclude=store.last_exclude(),
                                            include_docs=docs, include_media=media,
                                            include_config=store.last_config_flag(),
                                            include_images=store.last_image_flag(), sources_dir=sources_dir,
                                            include_globs=include_globs or None)}
    known = real_file_records(store)
    now = time.time()
    added, removed, modified, touched = _diff_disk_vs_known(root, disk, known, now, keep_sources=keep_sources)

    def _touch_touched() -> None:
        for f in touched:
            # Băm ngay sau lần ghi (cùng giây) thì chưa chắc là bản cuối: ghi mtime 0 để lần sau băm lại (như git).
            mtime = f.mtime if abs(now - f.mtime) >= RACY_SECONDS else 0
            store.touch_file(known[f.rel_path].__class__(f.rel_path, f.language, f.size, mtime,
                                                         known[f.rel_path].sha256, f.is_test))
    if not (added or removed or modified):
        _raise_if_cancelled(cancel)
        with store.atomic():  # N2: mtime=0 cũng phải nằm trong giao dịch, không commit lẻ trước BEGIN
            _touch_touched()
            store.set_last_run_commit(_git_head(root))
        return RefreshResult(0, 0, 0, len(disk), time.time() - t0, change_kind="UNCHANGED", cache_hits=len(touched))

    resolution_digest = compute_resolution_inputs_digest(root)

    run_id = store.begin_run(files_total=len(added) + len(removed) + len(modified), commit_sha=_git_head(root),
                             kind="tang_dan", subdir=scope)
    warnings: list[str] = []
    change_kind: ChangeKind = "STRUCTURAL"
    applied_modified: list[str] = []
    digest_cache_hits: list[str] = []
    fts_updated = 0
    fts_skipped = 0
    try:
        # REV-10 không cần chép CSDL: cả lần refresh là MỘT giao dịch trên CSDL thật. Lỗi giữa chừng
        # (hoặc tiến trình bị kill) thì SQLite rollback journal/WAL, đồ thị đã công bố còn nguyên.
        with store.atomic():
            _touch_touched()
            store.set_run_state(run_id, "cau_truc")
            known_labels = {r[0] for r in store.conn.execute("SELECT DISTINCT nhan FROM nut")}
            sig_before = store.file_graph_signature()
            before_snaps: dict[str, FileStructureSnapshot] = {
                p: snapshot_file_structure(store.conn, p) for p in modified
            }
            before_row_digests = snapshot_db_row_digests(store.conn, modified)
            extracted: dict[str, ExtractedFile] = {p: extract_file(root, disk[p], transcript_dir=transcript_dir) for p in (*added, *modified)}

            applied_modified, digest_cache_hits = _filter_modified_with_digests(
                store, modified, extracted, before_snaps, before_row_digests, known, disk, now, warnings
            )

            # Ký hiệu bị xoá/đổi tên có thể làm một tên từng mơ hồ trở nên duy nhất: phân giải lại cả các tên này.
            gone = [*removed, *applied_modified]
            old_labels = {r[0] for chunk in (gone[i:i + 400] for i in range(0, len(gone), 400)) for r in store.conn.execute(
                "SELECT DISTINCT n.nhan FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
                f" WHERE t.duong_dan_tuong_doi IN ({','.join('?' * len(chunk))})", chunk)}

            dependents = _dependents(store, root, added, removed, applied_modified, extracted, disk)
            for p in dependents:
                extracted[p] = extract_file(root, disk[p], transcript_dir=transcript_dir)

            _raise_if_cancelled(cancel)
            touched_for_passes = [*applied_modified, *digest_cache_hits]
            before_flows = flows_before(store, [*removed, *touched_for_passes, *dependents]) if run_global else None
            fts_updated, fts_skipped = _apply_file_changes(
                store, run_id, added, removed, applied_modified, dependents, extracted
            )

            store.set_run_state(run_id, "phan_giai")
            new_labels = {n.label for p in (*added, *applied_modified) for n in extracted[p].nodes} - known_labels
            pubspec = root / "pubspec.yaml"
            pkg_name = _package_name(
                pubspec.read_text(encoding="utf-8", errors="replace") if pubspec.is_file() else None
            )
            resolved_edges: list[Edge] = []
            # Chỉ chạy lô khi có tệp mức chung đổi; lô gồm cả tệp không đổi vì cạnh từ chúng tới tệp vừa sửa đã mất
            # cùng nút cũ (W2).
            changed_langs = [disk[p].language for p in (*added, *applied_modified)] + [known[p].language for p in removed]
            if any(is_batch_language(lang) for lang in changed_langs):
                resolved_edges += add_batch_calls(store, root, [(rel, rec.language) for rel, rec in real_file_records(store).items()
                                                                if is_batch_language(rec.language)])
            enrich_di_bindings(store, root, [*added, *applied_modified, *dependents])
            rebind_unresolved_refs(
                store,
                changed_symbols=new_labels,
                removed_symbols=old_labels,
                imports_added=bool(added),
                package_name=pkg_name,
                created_out=resolved_edges,
            )
            _refresh_call_order(store, root, [*added, *applied_modified, *dependents], resolved_edges, warnings)
            derive_tested_by(store)

            if not (added or removed or applied_modified):
                change_kind = "UNCHANGED" if digest_cache_hits and len(digest_cache_hits) == len(modified) else "COSMETIC"
            else:
                change_kind = _compute_change_kind(store, added, removed, applied_modified, before_snaps)

            if added or removed or touched_for_passes:
                _run_post_change_passes(
                    store, root, run_id, scope, added, removed, touched_for_passes, dependents,
                    resolved_edges, before_flows, sig_before, change_kind,
                    run_global=run_global, warnings=warnings,
                )
            # RB: thong_bao_loi chỉ được set khi trang_thai = 'loi' -> cảnh báo đi qua RefreshResult.warnings
            # và phản hồi POST /refresh, không ghi giả vào cột lỗi của lần chạy.
            _raise_if_cancelled(cancel)
            store.set_run_state(
                run_id,
                "hoan_tat",
                files_done=len(added) + len(removed) + len(applied_modified) + len(digest_cache_hits),
                resolution_inputs_digest=resolution_digest,
            )
    except BaseException as exc:
        # `atomic()` đã rollback toàn bộ: đồ thị cũ còn nguyên. Chỉ ghi lại lần chạy lỗi/huỷ bằng một giao dịch nhỏ
        # (dòng lần chạy nằm ngoài giao dịch nên không bị rollback).
        try:
            if isinstance(exc, TaskCancelled):
                store.set_run_state(run_id, "huy")
            else:
                store.set_run_state(run_id, "loi", error=f"{type(exc).__name__}: {exc}")
        except Exception:  # CSDL hỏng/đầy đĩa: lỗi gốc mới là thứ cần báo
            logger.warning("Không ghi được trạng thái lỗi của lần chạy %s", run_id, exc_info=True)
        raise
    return RefreshResult(
        len(added),
        len(applied_modified) + len(digest_cache_hits),
        len(removed),
        max(0, len(disk) - len(added) - len(applied_modified) - len(digest_cache_hits)),
        time.time() - t0,
        tuple(warnings),
        change_kind=change_kind,
        cache_hits=len(digest_cache_hits) + len(touched),
        fts_updated=fts_updated,
        fts_skipped=fts_skipped,
    )


def _dependents(store: GraphStore, root: Path, added: list[str], removed: list[str], modified: list[str],
                extracted: dict[str, ExtractedFile], disk: dict[str, DiscoveredFile]) -> list[str]:
    """Tệp không đổi nhưng kết quả phân giải có thể đổi vì thay đổi về cấu trúc ở tệp khác."""
    changing = set(added) | set(removed) | set(modified)
    vanished_pks: list[int] = []
    new_names: set[str] = set()
    importers_of: list[str] = []
    for p in removed:
        vanished_pks += store.node_ids_of_file(p).values()
    for p in (*modified, *added):
        old = store.node_ids_of_file(p) if p in modified else {}
        new_nodes = extracted[p].nodes
        new_ids = {n.id for n in new_nodes}
        vanished_pks += [pk for nid, pk in old.items() if nid not in new_ids]
        new_names |= {n.qualified_name for n in new_nodes
                      if n.id not in old and (n.kind in TYPE_KINDS or n.kind == NodeKind.FUNCTION)}
        if p in modified and (store.has_export_edges(p) or any(
                r.type == EdgeType.IMPORTS and r.name.startswith(("export:", "part:")) for r in extracted[p].refs)):
            importers_of.append(file_node_id(p))
    out = store.files_with_edges_into(vanished_pks)
    out |= store.files_with_edges_to_names(sorted(new_names), _RESOLVABLE_KINDS)
    for node_id in importers_of:
        pk = store.conn.execute("SELECT ma_nut FROM nut WHERE id_nut = ?", (node_id,)).fetchone()
        if pk:
            out |= store.files_with_edges_into([pk[0]])
    out |= expand_1hop_barrel_dependents(store.conn, changing, disk.keys(), root=root)
    out |= python_init_importer_dependents(store.conn, root, changing, disk.keys())
    out |= go_same_package_dependents(root, changing, disk.keys())
    return sorted(p for p in out if p not in changing and p in disk)


def _link_directories(store: GraphStore, rel_path: str) -> None:
    """Nút thư mục còn thiếu và cạnh CONTAINS cho một tệp mới (giống bước cấu trúc của lập chỉ mục đầy đủ)."""
    parent = rel_path.rpartition("/")[0]
    edges = [Edge(source=directory_node_id(parent) if parent else REPOSITORY_ID, target=file_node_id(rel_path),
                  type=EdgeType.CONTAINS)]
    while parent and store.get_node(directory_node_id(parent)) is None:
        grand = parent.rpartition("/")[0]
        store.add_nodes([Node(id=directory_node_id(parent), kind=NodeKind.DIRECTORY,
                              label=parent.rsplit("/", 1)[-1], qualified_name=parent,
                              id_graphify=compute_id_graphify(None, parent, NodeKind.DIRECTORY))])
        edges.append(Edge(source=directory_node_id(grand) if grand else REPOSITORY_ID,
                          target=directory_node_id(parent), type=EdgeType.CONTAINS))
        parent = grand
    store.add_edges(edges)


def _prune_directories(store: GraphStore, removed: list[str]) -> None:
    dirs = sorted({d for p in removed for d in _ancestors(p)}, key=lambda d: -d.count("/"))
    for d in dirs:
        node_id = directory_node_id(d)
        if store.get_node(node_id) is not None and not store.has_outgoing(node_id, EdgeType.CONTAINS):
            store.remove_node(node_id)
