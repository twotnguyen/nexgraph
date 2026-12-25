"""4-layer deterministic verification runner (< 5 s, zero LLM calls).

Layers:
1. Structural Delta (dangling callers/importers, signature changes, parse errors, cycle delta)
2. Compiler / LSP Diagnostics Bridge (accepts diagnostics forwarded from Desktop Monaco/LSP)
3. Architecture & Boundary Rules (import cycles + Architecture Delta new reverse/cycle links)
4. Targeted Test Selection (impacted tests from `TESTED_BY` + uncovered test gaps + 4-tier RiskSummary)
"""
from __future__ import annotations

import time
from collections.abc import Iterable
from pathlib import Path
from typing import Any, Literal

from nexgraph_engine.analysis.arch.cycles import import_cycles
from nexgraph_engine.analysis.arch.delta import arch_delta_for_project
from nexgraph_engine.analysis.arch.evidence import verify_claims_evidence
from nexgraph_engine.analysis.changes.model import ChangeSet, FileChange, read_changes
from nexgraph_engine.analysis.changes.structural_delta import (
    FileSnapshot,
    capture_file_snapshots,
    diff_snapshots,
    fallback_live_delta,
    get_last_delta,
)
from nexgraph_engine.analysis.impact.analyze import analyze
from nexgraph_engine.analysis.impact.risk import summarize_risk
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.json_v1 import node_json

LayerStatus = Literal["pass", "warn", "fail", "skipped"]


def _normalize_lsp_items(
    raw_items: Iterable[dict[str, Any]] | None,
    touched_set: set[str] | None,
) -> dict[str, Any]:
    if raw_items is None:
        return {"status": "skipped", "error_count": 0, "warning_count": 0, "items": []}
    cleaned: list[dict[str, Any]] = []
    errors = 0
    warnings = 0
    for item in raw_items:
        file_rel = str(item.get("file") or "").replace("\\", "/").lstrip("/")
        if touched_set and file_rel and file_rel not in touched_set:
            continue
        sev = str(item.get("severity") or "info").lower()
        if sev not in ("error", "warning", "info", "hint"):
            sev = "info"
        if sev == "error":
            errors += 1
        elif sev == "warning":
            warnings += 1
        raw_code = item.get("code")
        cleaned.append({
            "file": file_rel,
            "line": int(item.get("line") or 1),
            "column": item.get("column"),
            "end_line": item.get("end_line"),
            "severity": sev,
            "message": str(item.get("message") or "").strip(),
            "source": item.get("source"),
            "code": None if raw_code is None else str(raw_code),
        })
    status: LayerStatus = "fail" if errors > 0 else ("warn" if warnings > 0 else "pass")
    return {"status": status, "error_count": errors, "warning_count": warnings, "items": cleaned}


def run_verify(
    store: GraphStore,
    root: Path,
    *,
    files: list[str] | None = None,
    lsp_diagnostics: list[dict[str, Any]] | None = None,
    include_http: bool = True,
    before_snapshots: dict[str, FileSnapshot] | None = None,
    db_path: Path | None = None,
    claims: Iterable[dict[str, Any] | str] | None = None,
    source: SourcePolicy | None = None,
) -> dict[str, Any]:
    """Execute all 4 deterministic verification layers over the current graph and changes."""
    t0 = time.perf_counter()
    conn = store.conn

    if files is not None:
        norm_files = sorted({f.replace("\\", "/").lstrip("/") for f in files if f and f.strip()})
        cs = ChangeSet(
            base="git_head" if (Path(root) / ".git").exists() else "last_index",
            base_commit=None,
            files=[FileChange(path=p, status="M") for p in norm_files],
            truncated=False,
            note=None,
        )
    else:
        cs = read_changes(root, store)
        norm_files = [f.path for f in cs.files]

    touched_set = set(norm_files)

    # Layer 1: Structural Delta
    if before_snapshots is not None:
        after_snaps = capture_file_snapshots(conn, norm_files)
        delta_obj = diff_snapshots(
            before_snapshots,
            after_snaps,
            norm_files,
            after_conn=conn,
            root=root,
        )
        delta_dict = delta_obj.to_dict()
    else:
        cached = get_last_delta(db_path) if db_path is not None else None
        if cached is not None and (not touched_set or bool(touched_set & set(cached.get("touched_files", [])))):
            delta_dict = cached
        else:
            delta_dict = fallback_live_delta(conn, cs.files).to_dict()

    hard_structural = (
        len(delta_dict["parse_errors"])
        + len(delta_dict["dangling_callers"])
        + len(delta_dict["dangling_importers"])
        + len(delta_dict["new_import_cycles"])
    )
    soft_structural = len(delta_dict["signature_changes"]) + len(delta_dict["removed_symbols"])
    l1_status: LayerStatus = "fail" if hard_structural > 0 else ("warn" if soft_structural > 0 else "pass")
    layer_structural = {
        "status": l1_status,
        "issue_count": hard_structural + soft_structural,
        "data": delta_dict,
    }

    # Layer 2: Compiler / LSP Diagnostics Bridge
    layer_lsp = _normalize_lsp_items(lsp_diagnostics, touched_set if files is not None else None)

    # Layer 3: Architecture & Boundary Rules
    cyc_info = import_cycles(conn, limit=50)
    all_cycles = cyc_info["cycles"]
    arch_delta = arch_delta_for_project(store, root)
    new_reverse_links = list(arch_delta.get("new_reverse_links") or [])
    new_cycle_links = list(arch_delta.get("new_cycle_links") or [])
    touched_cycles = (
        [c for c in all_cycles if touched_set & set(c.get("files", []))]
        if touched_set
        else list(delta_dict.get("new_import_cycles") or [])
    )
    # Merge cycle detections cleanly without duplicates
    seen_cyc: set[frozenset[str]] = set()
    new_cycles: list[dict[str, Any]] = []
    for cyc in [*(delta_dict.get("new_import_cycles") or []), *touched_cycles]:
        key = frozenset(cyc.get("files", []))
        if key and key not in seen_cyc:
            seen_cyc.add(key)
            new_cycles.append({"files": list(cyc["files"]), "size": int(cyc.get("size", len(cyc["files"])))})

    if new_cycles or new_cycle_links:
        l3_status: LayerStatus = "fail"
    elif new_reverse_links:
        l3_status = "warn"
    else:
        l3_status = "pass"
    layer_arch = {
        "status": l3_status,
        "new_cycles": new_cycles,
        "new_reverse_links": new_reverse_links,
        "new_cycle_links": new_cycle_links,
        "total_cycles": int(cyc_info["total"]),
    }

    # Layer 4: Targeted Test Selection + Risk Summary
    impact_report = analyze(conn, cs, include_http=include_http)
    risk = summarize_risk(conn, impact_report, has_git=(cs.base == "git_head"))
    l4_status: LayerStatus = "warn" if impact_report.test_gaps else "pass"
    layer_tests = {
        "status": l4_status,
        "tests": [node_json(n) for n in impact_report.tests],
        "test_gaps": [node_json(n) for n in impact_report.test_gaps],
        "changed_count": len(impact_report.changed_nodes),
        "impacted_count": len(impact_report.impacted),
    }

    claim_report: dict[str, Any] | None = None
    if claims is not None:
        claim_report = verify_claims_evidence(store, claims, root=root, source=source)

    statuses = [l1_status, layer_lsp["status"], l3_status, l4_status]
    if claim_report is not None and claim_report["question_open"]:
        statuses.append("warn")
    overall: Literal["pass", "warn", "fail"]
    if "fail" in statuses:
        overall = "fail"
    elif "warn" in statuses:
        overall = "warn"
    else:
        overall = "pass"

    result: dict[str, Any] = {
        "ok": overall != "fail",
        "status": overall,
        "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 2),
        "structural_delta": layer_structural,
        "lsp_diagnostics": layer_lsp,
        "architecture_rules": layer_arch,
        "targeted_tests": layer_tests,
        "risk_summary": risk.to_dict(),
    }
    if claim_report is not None:
        result["claims"] = claim_report["claims"]
        result["claim_verification"] = claim_report
    return result
