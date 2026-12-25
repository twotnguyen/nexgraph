"""Hợp nhất chẩn đoán từ 6 nguồn (`lsp`, `scip`, `parser`, `ast_rule`, `sarif`, `lint`) (G023 F08).

Chuẩn hoá đường dẫn trong root, phạm vi dòng/cột, mức độ nghiêm trọng, mã luật và phiên bản;
gộp các phát hiện trùng cùng vị trí và cùng lỗi nhưng bảo toàn toàn bộ `origins` và
`source_evidences` (không ghi đè làm mất xuất xứ). Báo cáo cũ theo revision/working tree bị
đánh dấu `stale=True` (`working_tree_status='stale'`); URI ngoài dự án bị gắn
`working_tree_status='out_of_scope'` (và không bao giờ đọc đĩa ngoài root).
"""
from __future__ import annotations

import hashlib
import json
import re
from collections import Counter
from pathlib import Path, PurePosixPath
from typing import Any

from nexgraph_engine.analysis.changes.freshness import _disk_changed_paths
from nexgraph_engine.analysis.diagnostics.sarif import load_sarif_file, normalize_sarif_uri, parse_sarif_report
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.analysis.query.ast_search import scan_ast_rules
from nexgraph_engine.analysis.query.contracts import _parse_chi_tiet
from nexgraph_engine.indexing.index.source_state import _git_head
from nexgraph_engine.indexing.scip import inspect_scip_stats
from nexgraph_engine.storage.store.graph_store import GraphStore

DiagnosticOrigin = str  # 'lsp' | 'scip' | 'parser' | 'ast_rule' | 'sarif' | 'lint'
DiagnosticSeverity = str  # 'error' | 'warning' | 'info' | 'hint'

ALL_DIAGNOSTIC_ORIGINS: tuple[str, ...] = ("lsp", "scip", "parser", "ast_rule", "sarif", "lint")
ALL_DIAGNOSTIC_SEVERITIES: tuple[str, ...] = ("error", "warning", "info", "hint")
_SEVERITY_RANK = {"error": 3, "warning": 2, "info": 1, "hint": 0}


def _normalize_severity(raw: Any) -> str:
    sev = str(raw or "warning").strip().lower()
    if sev in ("err", "fatal", "critical"):
        return "error"
    if sev in ("warn",):
        return "warning"
    if sev in ("note", "information"):
        return "info"
    if sev in _SEVERITY_RANK:
        return sev
    return "warning"


def _normalize_rel_or_uri(
    raw_file: Any,
    root: Path,
) -> tuple[str, bool, str | None]:
    if not isinstance(raw_file, str) or not raw_file.strip():
        return "", False, None
    raw_str = raw_file.strip()
    if raw_str.startswith(("file://", "http://", "https://", "%SRCROOT%")) or raw_str.startswith("/") or (
        len(raw_str) >= 2 and raw_str[1] == ":" and raw_str[0].isalpha()
    ):
        norm, in_scope = normalize_sarif_uri(raw_str, root)
        return norm, in_scope, raw_str
    posix = raw_str.replace("\\", "/")
    if posix.startswith("./"):
        posix = posix[2:]
    parts = PurePosixPath(posix).parts
    if not parts or ".." in parts:
        return posix, False, raw_str
    clean = "/".join(p for p in parts if p not in ("", "."))
    return (clean, bool(clean), raw_str if raw_str != clean else None)


def _extract_range(item: dict[str, Any]) -> tuple[int, int, int, int]:
    rng = item.get("range")
    if isinstance(rng, dict):
        if "start_line" in rng:
            sl = max(1, int(rng.get("start_line") or 1))
            sc = max(1, int(rng.get("start_col") or 1))
            el = max(sl, int(rng.get("end_line") or sl))
            ec = max(1, int(rng.get("end_col") or sc))
            if el == sl and ec < sc:
                ec = sc
            return sl, sc, el, ec
        start_obj = rng.get("start")
        end_obj = rng.get("end")
        if isinstance(start_obj, dict):
            # Hỗ trợ cả dạng LSP/CST 0-based (`character` / `utf16_col`).
            zero_based = "character" in start_obj or "utf16_col" in start_obj
            offset = 1 if zero_based else 0
            raw_sl = start_obj.get("line")
            raw_sc = start_obj.get("character") if "character" in start_obj else start_obj.get("utf16_col")
            sl = max(1, int(raw_sl if raw_sl is not None else 0) + offset)
            sc = max(1, int(raw_sc if raw_sc is not None else 0) + offset)
            if isinstance(end_obj, dict):
                raw_el = end_obj.get("line")
                raw_ec = end_obj.get("character") if "character" in end_obj else end_obj.get("utf16_col")
                el = max(sl, int(raw_el if raw_el is not None else sl - offset) + offset)
                ec = max(1, int(raw_ec if raw_ec is not None else sc - offset) + offset)
            else:
                el, ec = sl, sc
            if el == sl and ec < sc:
                ec = sc
            return sl, sc, el, ec

    sl = max(1, int(item.get("start_line") or item.get("line") or 1))
    raw_col = item.get("start_col")
    if raw_col is None:
        raw_col = item.get("column")
    if raw_col is None:
        raw_col = item.get("col")
    sc = max(1, int(raw_col) if raw_col is not None else 1)
    el = max(sl, int(item.get("end_line") or sl))
    raw_ecol = item.get("end_col")
    if raw_ecol is None:
        raw_ecol = item.get("end_column")
    ec = max(1, int(raw_ecol) if raw_ecol is not None else sc)
    if el == sl and ec < sc:
        ec = sc
    return sl, sc, el, ec


def _normalize_external_items(
    origin: str,
    raw_items: list[dict[str, Any]] | None,
    root: Path,
) -> list[dict[str, Any]]:
    if not raw_items:
        return []
    out: list[dict[str, Any]] = []
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        raw_path = item.get("file") or item.get("uri") or item.get("path")
        file_rel, in_scope, raw_uri = _normalize_rel_or_uri(raw_path, root)
        if not file_rel and not raw_uri:
            continue
        sl, sc, el, ec = _extract_range(item)
        raw_rule = item.get("rule_id")
        if raw_rule is None:
            raw_rule = item.get("rule")
        if raw_rule is None:
            raw_rule = item.get("code")
        rule_id = str(raw_rule).strip() if raw_rule is not None and str(raw_rule).strip() else None
        raw_code = item.get("code")
        code: str | int | None = None
        if isinstance(raw_code, (str, int)) and not isinstance(raw_code, bool):
            code = raw_code
        message = str(item.get("message") or "").strip() or (rule_id or f"Chẩn đoán {origin}")
        rev = item.get("revision")
        out.append({
            "origin": origin,
            "file": file_rel,
            "in_scope": in_scope,
            "raw_uri": raw_uri,
            "start_line": sl,
            "start_col": sc,
            "end_line": el,
            "end_col": ec,
            "severity": _normalize_severity(item.get("severity")),
            "rule_id": rule_id,
            "code": code,
            "message": message,
            "revision": str(rev).strip() if isinstance(rev, str) and rev.strip() else None,
            "stale": bool(item.get("stale", False)),
        })
    return out


def _collect_parser_records(
    store: GraphStore,
    *,
    index_commit: str | None,
) -> list[dict[str, Any]]:
    rows = store.conn.execute(
        "SELECT t.duong_dan_tuong_doi, l.loai, l.chi_tiet"
        " FROM loi_phan_tich l JOIN tep t ON t.ma_tep = l.ma_tep"
        " ORDER BY t.duong_dan_tuong_doi, l.ma_loi",
    ).fetchall()
    out: list[dict[str, Any]] = []
    for rel_path, kind, chi_tiet in rows:
        rel = str(rel_path)
        k = str(kind)
        err_line, _syms, _phase, msg = _parse_chi_tiet(chi_tiet)
        line = err_line if err_line is not None else 1
        sev = "warning" if k == "parse_partial" else "error"
        out.append({
            "origin": "parser",
            "file": rel,
            "in_scope": True,
            "raw_uri": None,
            "start_line": line,
            "start_col": 1,
            "end_line": line,
            "end_col": 1,
            "severity": sev,
            "rule_id": k,
            "code": k,
            "message": msg or f"Lỗi phân tích cú pháp ({k})",
            "revision": index_commit,
            "stale": False,
        })
    return out


def _enclosing_symbol_lookup(
    store: GraphStore,
    cache: dict[str, list[tuple[str, str, str, int, int]]],
    rel_file: str,
    line: int,
) -> dict[str, Any] | None:
    if not rel_file:
        return None
    if rel_file not in cache:
        rows = store.conn.execute(
            "SELECT n.id_nut, n.nhan, n.loai_nut, n.dong_bat_dau, n.dong_ket_thuc"
            " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE t.duong_dan_tuong_doi = ? AND n.loai_nut <> 'file'"
            " AND n.dong_bat_dau IS NOT NULL",
            (rel_file,),
        ).fetchall()
        cache[rel_file] = [
            (str(r[0]), str(r[1]), str(r[2]), int(r[3]), int(r[4] if r[4] is not None else r[3]))
            for r in rows
        ]
    containing = [row for row in cache[rel_file] if row[3] <= line <= row[4]]
    if not containing:
        return None
    best = min(containing, key=lambda row: (row[4] - row[3], -row[3]))
    return {"id": best[0], "label": best[1], "kind": best[2]}


def _is_entry_stale(
    entry: dict[str, Any],
    *,
    current_revision: str | None,
    changed_files: set[str],
    changed_files_unavailable: bool = False,
) -> bool:
    if entry.get("stale") or changed_files_unavailable:
        return True
    rev = entry.get("revision")
    if rev and current_revision and rev != current_revision:
        return True
    rel = entry.get("file") or ""
    # Báo cáo không gắn revision mới nhất nhưng nằm trên tệp đã sửa trên working tree.
    return rel in changed_files and entry.get("origin") in ("sarif", "parser", "scip")


def _merge_key(entry: dict[str, Any]) -> tuple[str, int, int, int, int, str]:
    file_key = entry["file"] or (entry.get("raw_uri") or "")
    rule_id = entry.get("rule_id")
    if isinstance(rule_id, str) and rule_id.strip():
        rule_key = rule_id.strip().lower()
    else:
        norm_msg = re.sub(r"\s+", " ", str(entry.get("message") or "").strip().lower())[:120]
        rule_key = f"__msg__:{norm_msg}"
    return (
        file_key,
        int(entry["start_line"]),
        int(entry["start_col"]),
        int(entry["end_line"]),
        int(entry["end_col"]),
        rule_key,
    )


def _deterministic_diag_id(key: tuple[str, int, int, int, int, str]) -> str:
    raw = f"{key[0]}:{key[1]}:{key[2]}:{key[3]}:{key[4]}:{key[5]}"
    return hashlib.sha256(raw.encode("utf-8", errors="replace")).hexdigest()[:16]


def _collect_ast_rule_entries(
    store: GraphStore,
    root_path: Path,
    ast_rules: str | dict[str, Any] | list[Any] | None,
    target_file: str | None,
    current_rev: str | None,
    source_policy: SourcePolicy | None,
    limitations: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    try:
        rule_scan = scan_ast_rules(
            store, root_path, ast_rules,
            files=[target_file] if target_file else None,
            source=source_policy, run_tests=False,
        )
        for finding in rule_scan["findings"]:
            out.append({
                "origin": "ast_rule",
                "file": finding["file"],
                "in_scope": True,
                "raw_uri": None,
                "start_line": finding["line"],
                "start_col": finding["column"],
                "end_line": finding.get("end_line") or finding["line"],
                "end_col": finding.get("end_column") or finding["column"],
                "severity": _normalize_severity(finding["severity"]),
                "rule_id": finding["rule_id"],
                "code": finding["rule_id"],
                "message": finding["message"],
                "revision": current_rev,
                "stale": False,
            })
        if rule_scan["rule_errors"]:
            err_preview = "; ".join(f"{e['rule_id']}: {e['error']}" for e in rule_scan["rule_errors"][:3])
            limitations.append({
                "origin": "ast_rule",
                "available": True,
                "reason": f"{len(rule_scan['rule_errors'])} luật AST lỗi ({err_preview})",
            })
    except RuntimeError as exc:
        limitations.append({"origin": "ast_rule", "available": False, "reason": str(exc)})
    return out


def _collect_sarif_entries(
    root_path: Path,
    sarif_reports: list[str | dict[str, Any]] | None,
    source_policy: SourcePolicy | None,
    limitations: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    if sarif_reports is None:
        limitations.append({"origin": "sarif", "available": False, "reason": "Chưa nạp báo cáo SARIF."})
        return []
    out: list[dict[str, Any]] = []
    for report in sarif_reports:
        try:
            if isinstance(report, str) and not report.lstrip().startswith("{"):
                out.extend(load_sarif_file(root_path, report, source=source_policy, default_revision=None))
            else:
                out.extend(parse_sarif_report(report, root_path, default_revision=None))
        except (ValueError, PermissionError, json.JSONDecodeError) as exc:
            limitations.append({"origin": "sarif", "available": False, "reason": f"SARIF lỗi: {exc}"})
    return out


def _collect_scip_entries(
    store: GraphStore,
    root_path: Path,
    scip_diagnostics: list[dict[str, Any]] | None,
    include_scip: bool,
    source_policy: SourcePolicy | None,
    limitations: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    if scip_diagnostics is not None:
        return _normalize_external_items("scip", scip_diagnostics, root_path)
    if include_scip:
        scip_stats = inspect_scip_stats(store, root_path, source=source_policy)
        if not scip_stats["available"]:
            limitations.append({
                "origin": "scip",
                "available": False,
                "reason": (scip_stats.get("warnings") or ["Chưa có index.scip."])[0],
            })
        elif scip_stats.get("partial_index"):
            limitations.append({
                "origin": "scip",
                "available": True,
                "reason": (scip_stats.get("warnings") or ["SCIP phủ một phần dự án."])[0],
            })
    return []


def _merge_entries(
    store: GraphStore,
    raw_entries: list[dict[str, Any]],
    *,
    scope: str,
    target_file: str | None,
    allowed_sevs: set[str] | None,
    current_rev: str | None,
    changed_files: set[str],
    changed_files_unavailable: bool,
    include_stale: bool,
    source_policy: SourcePolicy | None,
) -> list[dict[str, Any]]:
    grouped: dict[tuple[str, int, int, int, int, str], dict[str, Any]] = {}
    symbol_cache: dict[str, list[tuple[str, str, str, int, int]]] = {}

    for entry in raw_entries:
        in_scope = bool(entry.get("in_scope", True))
        rel = str(entry.get("file") or "")
        if source_policy is not None and (not in_scope or not rel or not source_policy.allows(rel)):
            continue
        if scope == "in_project" and not in_scope:
            continue
        if target_file is not None and rel != target_file:
            continue
        if scope == "changed" and not changed_files_unavailable and rel not in changed_files:
            continue
        if allowed_sevs is not None and entry["severity"] not in allowed_sevs:
            continue

        entry_stale = _is_entry_stale(
            entry,
            current_revision=current_rev,
            changed_files=changed_files,
            changed_files_unavailable=changed_files_unavailable,
        )
        if not include_stale and entry_stale:
            continue

        key = _merge_key(entry)
        ev: dict[str, Any] = {
            "origin": entry["origin"],
            "rule_id": entry["rule_id"],
            "code": entry.get("code"),
            "message": entry["message"],
            "severity": entry["severity"],
            "revision": entry.get("revision"),
            "stale": entry_stale,
            "raw_uri": entry.get("raw_uri"),
        }
        existing = grouped.get(key)
        if existing is None:
            status = "out_of_scope" if not in_scope else ("stale" if entry_stale else "current")
            grouped[key] = {
                "id": _deterministic_diag_id(key),
                "file": rel or (entry.get("raw_uri") or ""),
                "range": {
                    "start_line": key[1],
                    "start_col": key[2],
                    "end_line": key[3],
                    "end_col": key[4],
                },
                "severity": entry["severity"],
                "rule_id": entry["rule_id"],
                "message": entry["message"],
                "origins": [entry["origin"]],
                "source_evidences": [ev],
                "enclosing_symbol": _enclosing_symbol_lookup(store, symbol_cache, rel, key[1]) if in_scope else None,
                "stale": entry_stale,
                "working_tree_status": status,
            }
        else:
            if entry["origin"] not in existing["origins"]:
                existing["origins"].append(entry["origin"])
            existing["source_evidences"].append(ev)
            if _SEVERITY_RANK[entry["severity"]] > _SEVERITY_RANK[existing["severity"]]:
                existing["severity"] = entry["severity"]
            if not entry_stale and existing["working_tree_status"] == "stale":
                existing["stale"] = False
                existing["working_tree_status"] = "current"

    items = list(grouped.values())
    items.sort(key=lambda it: (
        it["file"],
        it["range"]["start_line"],
        it["range"]["start_col"],
        -_SEVERITY_RANK.get(it["severity"], 0),
        it["rule_id"] or "",
        it["id"],
    ))
    return items


def unify_diagnostics(
    store: GraphStore,
    root: Path,
    *,
    scope: str = "project",
    sources: list[str] | set[str] | None = None,
    severities: list[str] | set[str] | None = None,
    file: str | None = None,
    lsp_diagnostics: list[dict[str, Any]] | None = None,
    scip_diagnostics: list[dict[str, Any]] | None = None,
    parser_diagnostics: list[dict[str, Any]] | None = None,
    lint_diagnostics: list[dict[str, Any]] | None = None,
    sarif_reports: list[str | dict[str, Any]] | None = None,
    ast_rules: str | dict[str, Any] | list[Any] | None = None,
    include_ast_rules: bool = True,
    include_parser: bool = True,
    include_scip: bool = True,
    working_tree_revision: str | None = None,
    include_stale: bool = True,
    limit: int = 500,
    source_policy: SourcePolicy | None = None,
) -> dict[str, Any]:
    """Hợp nhất chẩn đoán đa nguồn thành `UnifiedDiagnosticsResult`, giữ đủ `origins` & `source_evidences`."""
    root_path = Path(root)
    allowed_origins: set[str] | None = None
    if sources is not None:
        allowed_origins = {s.strip().lower() for s in sources if s and s.strip()}
        invalid = allowed_origins - set(ALL_DIAGNOSTIC_ORIGINS)
        if invalid:
            raise ValueError(f"Nguồn chẩn đoán không hợp lệ: {', '.join(sorted(invalid))}")

    allowed_sevs = {_normalize_severity(s) for s in severities if s and str(s).strip()} if severities is not None else None
    target_file: str | None = None
    if file is not None:
        norm_f, in_scope, _ = _normalize_rel_or_uri(file, root_path)
        if not in_scope or not norm_f:
            raise ValueError(f"Đường dẫn tệp không hợp lệ: {file!r}")
        if source_policy is not None and not source_policy.allows(norm_f):
            raise PermissionError(f"Nguồn bị loại bởi SourcePolicy: {norm_f}")
        target_file = norm_f

    run = store.last_completed_run()
    index_commit = run[1] if run else None
    current_rev = working_tree_revision or _git_head(root_path) or index_commit
    raw_entries: list[dict[str, Any]] = []
    limitations: list[dict[str, Any]] = []
    changed_files_unavailable = False
    try:
        changed_files = set(_disk_changed_paths(store, root_path))
    except OSError as exc:
        changed_files = set()
        changed_files_unavailable = True
        limitations.append({
            "origin": "parser",
            "available": False,
            "code": "changed_files_unavailable",
            "reason": f"changed_files_unavailable: Không đọc được trạng thái tệp trên đĩa ({exc}); không thể gán trạng thái current.",
        })

    def want(origin: str) -> bool:
        return allowed_origins is None or origin in allowed_origins

    if want("lsp"):
        if lsp_diagnostics is None:
            limitations.append({"origin": "lsp", "available": False, "reason": "Chưa có dữ liệu LSP từ editor."})
        else:
            raw_entries.extend(_normalize_external_items("lsp", lsp_diagnostics, root_path))
    if want("scip"):
        raw_entries.extend(_collect_scip_entries(
            store, root_path, scip_diagnostics, include_scip, source_policy, limitations,
        ))
    if want("parser"):
        if parser_diagnostics is not None:
            raw_entries.extend(_normalize_external_items("parser", parser_diagnostics, root_path))
        if include_parser:
            raw_entries.extend(_collect_parser_records(store, index_commit=index_commit))
    if want("ast_rule") and (include_ast_rules or ast_rules is not None):
        raw_entries.extend(_collect_ast_rule_entries(
            store, root_path, ast_rules, target_file, current_rev, source_policy, limitations,
        ))
    if want("sarif"):
        raw_entries.extend(_collect_sarif_entries(root_path, sarif_reports, source_policy, limitations))
    if want("lint"):
        if lint_diagnostics is None:
            limitations.append({"origin": "lint", "available": False, "reason": "Chưa có kết quả lint."})
        else:
            raw_entries.extend(_normalize_external_items("lint", lint_diagnostics, root_path))

    items = _merge_entries(
        store, raw_entries,
        scope=scope, target_file=target_file, allowed_sevs=allowed_sevs,
        current_rev=current_rev, changed_files=changed_files,
        changed_files_unavailable=changed_files_unavailable,
        include_stale=include_stale, source_policy=source_policy,
    )
    safe_limit = max(1, min(int(limit), 2000))
    truncated = len(items) > safe_limit
    shown = items[:safe_limit]

    origin_counts: Counter[str] = Counter()
    sev_counts: dict[str, int] = {s: 0 for s in ALL_DIAGNOSTIC_SEVERITIES}
    for it in shown:
        sev_counts[it["severity"]] = sev_counts.get(it["severity"], 0) + 1
        for orig in it["origins"]:
            origin_counts[orig] += 1

    return {
        "scope": scope,
        "revision": current_rev,
        "items": shown,
        "counts_by_origin": dict(origin_counts),
        "counts_by_severity": sev_counts,
        "adapter_limitations": limitations,
        "truncated": truncated,
    }
