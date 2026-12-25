"""Đối chiếu vết chạy thực tế với đồ thị tĩnh theo revision & phân loại adapter (G029 F05).

Quy tắc:
- Chỉ đọc `vet_chay_lan` & `vet_chay_quan_sat` đã nạp opt-in.
- Phân biệt rõ 5 trạng thái: `matched`, `runtime_only`, `static_unobserved`, `stale_revision`, `coverage_only`.
- `line_coverage` (vd R3) chỉ ghi `coverage_only`, tuyệt đối không suy thành `matched` cho cạnh gọi.
- `cpu_sample` giữ nguyên đơn vị `samples`, không quy đổi thành `calls`.
- Khi `commit_sha` khác `revision` hiện tại hoặc tệp nguồn đổi trên đĩa -> `stale_revision` (không tự xác nhận lại).
- Phân biệt rõ `unrecognized` vs `truncated` ở tầng adapter, không gán `0` hay `an toàn` cho phần chưa đọc được.
"""
from __future__ import annotations

from collections import defaultdict
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.changes.freshness import _disk_changed_paths
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.indexing.index.source_state import _git_head
from nexgraph_engine.indexing.runtime_trace.importer import (
    ADAPTER_CAPABILITIES,
    RuntimeTraceParseError,
    _load_trace_source,
    detect_trace_format,
)
from nexgraph_engine.storage.store.graph_store import GraphStore

ALL_DIFF_STATUSES: tuple[str, ...] = (
    "matched",
    "runtime_only",
    "static_unobserved",
    "stale_revision",
    "coverage_only",
)
_CALL_LIKE_SIGNALS = frozenset({"call_count", "http_request", "span"})


def _ensure_trusted_schema_off(store: GraphStore) -> None:
    store.conn.execute("PRAGMA trusted_schema = OFF")


def _allowed_file(rel: str | None, source_policy: SourcePolicy | None) -> bool:
    if source_policy is None or not rel or rel == EXTERNAL_FILE:
        return True
    return source_policy.allows(rel)


def _flow_node_pks(store: GraphStore, flow_id: int | None) -> set[int] | None:
    if flow_id is None:
        return None
    rows = store.conn.execute(
        "SELECT ma_nut FROM buoc_luong WHERE ma_luong = ?",
        (int(flow_id),),
    ).fetchall()
    return {int(r[0]) for r in rows}


def probe_runtime_trace_adapter(
    root: Path,
    trace: Path | str | dict[str, Any],
    *,
    format: str | None = None,
) -> dict[str, Any]:
    """Kiểm tra khả năng đọc một nguồn trace, tách bạch lỗi `unrecognized` vs `truncated`."""
    root_path = Path(root).resolve()
    try:
        payload, _fp = _load_trace_source(root_path, trace, format_hint=format)
        fmt = detect_trace_format(payload, format_hint=format)
        base = next((dict(c) for c in ADAPTER_CAPABILITIES if c["format"] == fmt), None)
        if base is None:
            return {
                "format": format or "nexgraph_json",
                "supported": False,
                "signal_type": None,
                "has_call_stack": False,
                "unit": None,
                "error_kind": "unrecognized",
                "note": "Định dạng không nằm trong danh mục hỗ trợ.",
            }
        base["error_kind"] = None
        return base
    except RuntimeTraceParseError as exc:
        target_fmt = format if format in {c["format"] for c in ADAPTER_CAPABILITIES} else "nexgraph_json"
        base = next(dict(c) for c in ADAPTER_CAPABILITIES if c["format"] == target_fmt)
        base["supported"] = False
        base["signal_type"] = None
        base["unit"] = None
        base["error_kind"] = exc.error_kind
        base["note"] = str(exc)
        return base
    except ValueError as exc:
        target_fmt = format if format in {c["format"] for c in ADAPTER_CAPABILITIES} else "nexgraph_json"
        base = next(dict(c) for c in ADAPTER_CAPABILITIES if c["format"] == target_fmt)
        base["supported"] = False
        base["signal_type"] = None
        base["unit"] = None
        base["error_kind"] = "unrecognized"
        base["note"] = str(exc)
        return base


def list_adapter_capabilities(
    overrides: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Trả bảng năng lực 8 adapter (kèm lỗi `unrecognized`/`truncated` nếu có)."""
    by_fmt = {c["format"]: dict(c) for c in ADAPTER_CAPABILITIES}
    for ov in overrides or ():
        fmt = ov.get("format")
        if fmt in by_fmt:
            by_fmt[fmt].update(ov)
    return [by_fmt[c["format"]] for c in ADAPTER_CAPABILITIES]


def get_run_observations(
    store: GraphStore,
    *,
    run_ids: list[str] | None = None,
    source_policy: SourcePolicy | None = None,
) -> list[dict[str, Any]]:
    """Đọc danh sách quan sát runtime đã nạp trong `vet_chay_quan_sat` (tôn trọng `SourcePolicy`)."""
    _ensure_trusted_schema_off(store)
    where = ""
    params: list[Any] = []
    if run_ids:
        clean_ids = [r.strip() for r in run_ids if r and r.strip()]
        if not clean_ids:
            return []
        marks = ",".join("?" for _ in clean_ids)
        where = f"WHERE l.run_id IN ({marks})"
        params.extend(clean_ids)

    rows = store.conn.execute(
        f"SELECT q.ma_quan_sat, l.run_id, ns.id_nut AS source_id, nd.id_nut AS target_id,"
        f" COALESCE(t.duong_dan_tuong_doi, ts.duong_dan_tuong_doi) AS file_rel,"
        f" td.duong_dan_tuong_doi AS target_file_rel,"
        f" q.dong, q.cot, q.loai_tin_hieu, q.don_vi, q.so_luong"
        f" FROM vet_chay_quan_sat q"
        f" JOIN vet_chay_lan l ON l.ma_lan_chay = q.ma_lan_chay"
        f" LEFT JOIN nut ns ON ns.ma_nut = q.ma_nut_nguon"
        f" LEFT JOIN nut nd ON nd.ma_nut = q.ma_nut_dich"
        f" LEFT JOIN tep t ON t.ma_tep = q.ma_tep"
        f" LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        f" LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
        f" {where}"
        f" ORDER BY l.nap_luc DESC, q.ma_quan_sat ASC",
        params,
    ).fetchall()

    out: list[dict[str, Any]] = []
    for r in rows:
        file_rel = str(r[4]) if r[4] is not None else None
        target_rel = str(r[5]) if r[5] is not None else None
        if not _allowed_file(file_rel, source_policy) or not _allowed_file(target_rel, source_policy):
            continue
        out.append({
            "ma_quan_sat": int(r[0]),
            "run_id": str(r[1]),
            "source_node_id": str(r[2]) if r[2] is not None else None,
            "target_node_id": str(r[3]) if r[3] is not None else None,
            "file": file_rel,
            "line": int(r[6]) if r[6] is not None else None,
            "col": int(r[7]) if r[7] is not None else None,
            "signal_type": str(r[8]),
            "unit": str(r[9]),
            "count": float(r[10]),
        })
    return out


def _collect_static_edges(
    store: GraphStore,
    flow_pks: set[int] | None,
    source_policy: SourcePolicy | None,
) -> dict[tuple[str, str], dict[str, Any]]:
    rows = store.conn.execute(
        "SELECT c.ma_nut_nguon, c.ma_nut_dich, ns.id_nut, nd.id_nut,"
        " ts.duong_dan_tuong_doi, td.duong_dan_tuong_doi, c.dong_bang_chung, c.loai_canh"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
        " WHERE c.loai_canh IN ('CALLS', 'HTTP_CALLS')"
        " ORDER BY ns.id_nut, nd.id_nut, c.dong_bang_chung"
    ).fetchall()
    static_edges: dict[tuple[str, str], dict[str, Any]] = {}
    for src_pk, dst_pk, src_id, dst_id, src_file, dst_file, line, _rel_type in rows:
        if flow_pks is not None and (int(src_pk) not in flow_pks or int(dst_pk) not in flow_pks):
            continue
        file_rel = str(src_file) if src_file and src_file != EXTERNAL_FILE else None
        dst_rel = str(dst_file) if dst_file and dst_file != EXTERNAL_FILE else None
        if not _allowed_file(file_rel, source_policy) or not _allowed_file(dst_rel, source_policy):
            continue
        key = (str(src_id), str(dst_id))
        if key not in static_edges:
            static_edges[key] = {
                "source_node_id": str(src_id),
                "target_node_id": str(dst_id),
                "file": file_rel,
                "line": int(line) if line is not None else None,
            }
    return static_edges


def _run_stale_reason(
    run_commit: str | None,
    current_rev: str | None,
    index_commit: str | None,
) -> str | None:
    if run_commit and current_rev and run_commit != current_rev:
        return f"Commit của vết chạy ({run_commit[:8]}) khác revision hiện tại ({current_rev[:8]})."
    if run_commit and index_commit and run_commit != index_commit:
        return f"Commit của vết chạy ({run_commit[:8]}) khác commit lập chỉ mục ({index_commit[:8]})."
    return None


def _load_selected_runs(
    store: GraphStore,
    run_ids: list[str] | None,
    current_rev: str | None,
    index_commit: str | None,
) -> tuple[list[str], dict[int, dict[str, Any]], list[str]]:
    run_where = ""
    run_params: list[Any] = []
    if run_ids is not None:
        clean_ids = [r.strip() for r in run_ids if r and r.strip()]
        if clean_ids:
            marks = ",".join("?" for _ in clean_ids)
            run_where = f"WHERE run_id IN ({marks})"
            run_params.extend(clean_ids)
        else:
            run_where = "WHERE 1 = 0"

    run_rows = store.conn.execute(
        f"SELECT ma_lan_chay, run_id, dinh_dang, loai_tin_hieu, commit_sha"
        f" FROM vet_chay_lan {run_where} ORDER BY nap_luc DESC, ma_lan_chay DESC",
        run_params,
    ).fetchall()

    selected_run_ids: list[str] = []
    run_meta_by_pk: dict[int, dict[str, Any]] = {}
    revision_warnings: list[str] = []
    for ma_lan, rid, fmt, sig, csha in run_rows:
        rid_str = str(rid)
        selected_run_ids.append(rid_str)
        csha_str = str(csha) if csha is not None else None
        stale_reason = _run_stale_reason(csha_str, current_rev, index_commit)
        if stale_reason:
            revision_warnings.append(f"Run {rid_str}: {stale_reason}")
        run_meta_by_pk[int(ma_lan)] = {
            "run_id": rid_str,
            "format": str(fmt),
            "signal_type": str(sig),
            "commit_sha": csha_str,
            "stale_reason": stale_reason,
        }
    return selected_run_ids, run_meta_by_pk, revision_warnings


def _group_runtime_observations(
    store: GraphStore,
    run_meta_by_pk: dict[int, dict[str, Any]],
    flow_pks: set[int] | None,
    source_policy: SourcePolicy | None,
    changed_files: set[str],
    disk_unavailable: bool,
) -> tuple[dict[tuple[str, str, str, str], dict[str, Any]], dict[tuple[str | None, str | None, int | None, str, str], dict[str, Any]]]:
    edge_groups: dict[tuple[str, str, str, str], dict[str, Any]] = {}
    non_edge_groups: dict[tuple[str | None, str | None, int | None, str, str], dict[str, Any]] = {}
    if not run_meta_by_pk:
        return edge_groups, non_edge_groups

    pks = sorted(run_meta_by_pk)
    marks = ",".join("?" for _ in pks)
    obs_rows = store.conn.execute(
        f"SELECT q.ma_lan_chay, q.ma_nut_nguon, q.ma_nut_dich, ns.id_nut, nd.id_nut,"
        f" COALESCE(t.duong_dan_tuong_doi, ts.duong_dan_tuong_doi) AS file_rel,"
        f" td.duong_dan_tuong_doi AS target_file_rel,"
        f" q.dong, q.loai_tin_hieu, q.don_vi, q.so_luong"
        f" FROM vet_chay_quan_sat q"
        f" LEFT JOIN nut ns ON ns.ma_nut = q.ma_nut_nguon"
        f" LEFT JOIN nut nd ON nd.ma_nut = q.ma_nut_dich"
        f" LEFT JOIN tep t ON t.ma_tep = q.ma_tep"
        f" LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        f" LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
        f" WHERE q.ma_lan_chay IN ({marks})",
        pks,
    ).fetchall()

    for ma_lan, src_pk, dst_pk, src_id, dst_id, file_rel_raw, target_rel_raw, line, sig_type, unit, qty in obs_rows:
        if flow_pks is not None and (
            (src_pk is not None and int(src_pk) not in flow_pks)
            or (dst_pk is not None and int(dst_pk) not in flow_pks)
        ):
            continue
        file_rel = str(file_rel_raw) if file_rel_raw is not None else None
        target_rel = str(target_rel_raw) if target_rel_raw is not None else None
        if not _allowed_file(file_rel, source_policy) or not _allowed_file(target_rel, source_policy):
            continue

        rmeta = run_meta_by_pk[int(ma_lan)]
        stale_reason = rmeta["stale_reason"]
        if file_rel and file_rel in changed_files:
            stale_reason = f"Tệp {file_rel} đã thay đổi trên đĩa sau khi lập chỉ mục."
        elif disk_unavailable and stale_reason is None:
            stale_reason = "Không xác minh được trạng thái tệp trên đĩa."

        sig_str = str(sig_type)
        unit_str = str(unit)
        src_str = str(src_id) if src_id is not None else None
        dst_str = str(dst_id) if dst_id is not None else None
        ln_int = int(line) if line is not None else None

        if src_str and dst_str and sig_str in _CALL_LIKE_SIGNALS:
            ekey = (src_str, dst_str, sig_str, unit_str)
            grp = edge_groups.setdefault(
                ekey,
                {
                    "source_node_id": src_str,
                    "target_node_id": dst_str,
                    "file": file_rel,
                    "line": ln_int,
                    "signal_type": sig_str,
                    "unit": unit_str,
                    "observed_value": 0.0,
                    "run_ids": [],
                    "stale_reasons": [],
                    "has_fresh": False,
                },
            )
        else:
            nkey = (src_str, file_rel, ln_int, sig_str, unit_str)
            grp = non_edge_groups.setdefault(
                nkey,
                {
                    "source_node_id": src_str,
                    "target_node_id": dst_str,
                    "file": file_rel,
                    "line": ln_int,
                    "signal_type": sig_str,
                    "unit": unit_str,
                    "observed_value": 0.0,
                    "run_ids": [],
                    "stale_reasons": [],
                    "has_fresh": False,
                },
            )

        grp["observed_value"] += float(qty)
        if rmeta["run_id"] not in grp["run_ids"]:
            grp["run_ids"].append(rmeta["run_id"])
        if stale_reason:
            if stale_reason not in grp["stale_reasons"]:
                grp["stale_reasons"].append(stale_reason)
        else:
            grp["has_fresh"] = True

    return edge_groups, non_edge_groups


def _build_diff_items(
    static_edges: dict[tuple[str, str], dict[str, Any]],
    edge_groups: dict[tuple[str, str, str, str], dict[str, Any]],
    non_edge_groups: dict[tuple[str | None, str | None, int | None, str, str], dict[str, Any]],
    changed_files: set[str],
) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    observed_static_keys: set[tuple[str, str]] = set()

    for (src_str, dst_str, sig_str, unit_str), grp in sorted(edge_groups.items()):
        is_static = (src_str, dst_str) in static_edges
        if is_static:
            observed_static_keys.add((src_str, dst_str))
        is_stale = (grp["file"] in changed_files) or (not grp["has_fresh"] and bool(grp["stale_reasons"]))
        status = "stale_revision" if is_stale else ("matched" if is_static else "runtime_only")
        items.append({
            "source_node_id": src_str,
            "target_node_id": dst_str,
            "file": grp["file"],
            "line": grp["line"],
            "status": status,
            "signal_type": sig_str,
            "unit": unit_str,
            "observed_value": grp["observed_value"],
            "run_ids": grp["run_ids"],
            "stale_reason": grp["stale_reasons"][0] if is_stale and grp["stale_reasons"] else None,
        })

    for _nkey, ngrp in sorted(
        non_edge_groups.items(),
        key=lambda kv: (kv[0][1] or "", kv[0][2] or 0, kv[0][0] or "", kv[0][3]),
    ):
        sig_str = ngrp["signal_type"]
        is_stale = (ngrp["file"] in changed_files) or (not ngrp["has_fresh"] and bool(ngrp["stale_reasons"]))
        if sig_str == "line_coverage":
            status = "stale_revision" if is_stale else "coverage_only"
        else:
            status = "stale_revision" if is_stale else "runtime_only"
        items.append({
            "source_node_id": ngrp["source_node_id"],
            "target_node_id": ngrp["target_node_id"],
            "file": ngrp["file"],
            "line": ngrp["line"],
            "status": status,
            "signal_type": sig_str,
            "unit": ngrp["unit"],
            "observed_value": ngrp["observed_value"],
            "run_ids": ngrp["run_ids"],
            "stale_reason": ngrp["stale_reasons"][0] if is_stale and ngrp["stale_reasons"] else None,
        })

    for static_key, sedge in sorted(static_edges.items()):
        if static_key in observed_static_keys:
            continue
        is_file_changed = sedge["file"] in changed_files if sedge["file"] else False
        items.append({
            "source_node_id": sedge["source_node_id"],
            "target_node_id": sedge["target_node_id"],
            "file": sedge["file"],
            "line": sedge["line"],
            "status": "static_unobserved",
            "signal_type": None,
            "unit": None,
            "observed_value": None,
            "run_ids": [],
            "stale_reason": (
                f"Tệp {sedge['file']} đã thay đổi trên đĩa sau khi lập chỉ mục."
                if is_file_changed
                else None
            ),
        })
    return items


def compute_runtime_diff(
    store: GraphStore,
    root: Path,
    *,
    run_ids: list[str] | None = None,
    flow_id: int | None = None,
    source_policy: SourcePolicy | None = None,
    working_tree_revision: str | None = None,
    adapter_overrides: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Đối chiếu hai chiều giữa đồ thị tĩnh và quan sát runtime trong `vet_chay_lan` / `vet_chay_quan_sat`."""
    _ensure_trusted_schema_off(store)
    root_path = Path(root).resolve()
    last_run = store.last_completed_run()
    index_commit = last_run[1] if last_run else None
    current_rev = working_tree_revision or _git_head(root_path) or index_commit

    disk_unavailable = False
    try:
        changed_files = set(_disk_changed_paths(store, root_path))
    except OSError:
        changed_files = set()
        disk_unavailable = True

    flow_pks = _flow_node_pks(store, flow_id)
    static_edges = _collect_static_edges(store, flow_pks, source_policy)
    selected_run_ids, run_meta_by_pk, revision_warnings = _load_selected_runs(
        store, run_ids, current_rev, index_commit
    )
    if disk_unavailable:
        revision_warnings.append("Không đọc được trạng thái tệp trên đĩa; phần chưa kiểm chứng giữ trạng thái thận trọng.")

    edge_groups, non_edge_groups = _group_runtime_observations(
        store, run_meta_by_pk, flow_pks, source_policy, changed_files, disk_unavailable
    )
    items = _build_diff_items(static_edges, edge_groups, non_edge_groups, changed_files)

    counts: dict[str, int] = dict.fromkeys(ALL_DIFF_STATUSES, 0)
    for item in items:
        counts[item["status"]] = counts.get(item["status"], 0) + 1

    return {
        "run_ids": selected_run_ids,
        "graph_revision": current_rev,
        "items": items,
        "counts": counts,
        "adapters": list_adapter_capabilities(adapter_overrides),
        "revision_warnings": revision_warnings,
    }


def summarize_call_counts_by_run(
    store: GraphStore,
    *,
    source_policy: SourcePolicy | None = None,
) -> dict[str, dict[str, Any]]:
    """Tổng hợp số lần quan sát theo từng `run_id` (vd `{R1: {AB: 2, AC: 1}, R2: {AB: 1}, R3: {calls: unknown}}`)."""
    _ensure_trusted_schema_off(store)
    runs = store.conn.execute(
        "SELECT ma_lan_chay, run_id, dinh_dang, loai_tin_hieu FROM vet_chay_lan ORDER BY ma_lan_chay"
    ).fetchall()
    summary: dict[str, dict[str, Any]] = {}
    for ma_lan, rid, fmt, run_sig in runs:
        rows = store.conn.execute(
            "SELECT ns.id_nut, nd.id_nut, COALESCE(t.duong_dan_tuong_doi, ts.duong_dan_tuong_doi),"
            " td.duong_dan_tuong_doi, q.dong, q.loai_tin_hieu, q.don_vi, q.so_luong"
            " FROM vet_chay_quan_sat q"
            " LEFT JOIN nut ns ON ns.ma_nut = q.ma_nut_nguon"
            " LEFT JOIN nut nd ON nd.ma_nut = q.ma_nut_dich"
            " LEFT JOIN tep t ON t.ma_tep = q.ma_tep"
            " LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
            " LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
            " WHERE q.ma_lan_chay = ?",
            (int(ma_lan),),
        ).fetchall()
        edges: dict[tuple[str, str], float] = defaultdict(float)
        coverage_lines: list[dict[str, Any]] = []
        samples: list[dict[str, Any]] = []
        for src_id, dst_id, file_rel, target_rel, line, sig, unit, qty in rows:
            rel_str = str(file_rel) if file_rel is not None else None
            tgt_str = str(target_rel) if target_rel is not None else None
            if not _allowed_file(rel_str, source_policy) or not _allowed_file(tgt_str, source_policy):
                continue
            if sig == "call_count" and src_id and dst_id:
                edges[(str(src_id), str(dst_id))] += float(qty)
            elif sig == "line_coverage":
                coverage_lines.append({"file": rel_str, "line": line, "count": float(qty)})
            else:
                samples.append({"source": src_id, "file": rel_str, "line": line, "signal_type": sig, "unit": unit, "count": float(qty)})

        entry: dict[str, Any] = {
            "format": str(fmt),
            "signal_type": str(run_sig),
            "call_counts": dict(edges),
            "calls_status": "known" if edges else "unknown",
            "coverage_lines": coverage_lines,
            "other_observations": samples,
        }
        summary[str(rid)] = entry
    return summary
