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
    analyze_contract_delta,
    capture_file_snapshots,
    diff_snapshots,
    fallback_live_delta,
    get_last_delta,
)
from nexgraph_engine.analysis.impact.analyze import analyze
from nexgraph_engine.analysis.impact.risk import summarize_risk
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.analysis.verify.doc_drift import analyze_doc_drift
from nexgraph_engine.analysis.verify.taint_delta import compute_taint_delta
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.json_v1 import node_json

LayerStatus = Literal["pass", "warn", "fail", "skipped"]
_VALID_SECTIONS = frozenset({
    "doc_drift",
    "taint_delta",
    "signature_diff",
    "caller_snapshots",
    "hunks",
    "contracts",
    "all",
})


def _parse_sections(sections: Iterable[str] | str | None) -> set[str]:
    if sections is None:
        return set()
    if isinstance(sections, str):
        raw = [part.strip() for part in sections.split(",") if part.strip()]
    else:
        raw = [str(part).strip() for part in sections if str(part).strip()]
    if not raw:
        raise ValueError("sections không được rỗng")
    invalid = [s for s in raw if s not in _VALID_SECTIONS]
    if invalid:
        raise ValueError(f"Mục kiểm chứng không hợp lệ: {', '.join(invalid)}")
    parsed = set(raw)
    if "all" in parsed:
        parsed.update({"doc_drift", "taint_delta", "signature_diff", "caller_snapshots", "hunks"})
    if "contracts" in parsed:
        parsed.update({"signature_diff", "caller_snapshots"})
    return parsed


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


def _resolve_layer1_delta(
    store: GraphStore,
    root: Path,
    cs: ChangeSet,
    norm_files: list[str],
    touched_set: set[str],
    *,
    files: list[str] | None,
    before_snapshots: dict[str, FileSnapshot] | None,
    db_path: Path | None,
    source: SourcePolicy | None,
    include_hunks: bool,
    requested_sections: set[str],
    base_ref: str | None,
    head_ref: str | None,
) -> tuple[dict[str, Any], dict[str, Any] | None, list[str], ChangeSet]:
    conn = store.conn
    contract_info: dict[str, Any] | None = None
    if before_snapshots is not None:
        after_snaps = capture_file_snapshots(conn, norm_files)
        delta_dict = diff_snapshots(
            before_snapshots, after_snaps, norm_files, after_conn=conn, root=root, source=source,
        ).to_dict()
        return delta_dict, None, norm_files, cs

    cached: dict[str, Any] | None = None
    if db_path is not None and base_ref is None and head_ref is None and not include_hunks and not requested_sections:
        cached = get_last_delta(db_path)
    if cached is not None and (not touched_set or bool(touched_set & set(cached.get("touched_files", [])))):
        return cached, None, norm_files, cs

    contract_info = analyze_contract_delta(
        conn, root, files=norm_files if files is not None else None,
        base_ref=base_ref, head_ref=head_ref, db_path=db_path, source=source,
    )
    if contract_info is None:
        return fallback_live_delta(conn, cs.files).to_dict(), None, norm_files, cs

    delta_dict = contract_info["delta"]
    if files is None and (base_ref is not None or head_ref is not None):
        extra_touched = list(delta_dict.get("touched_files") or [])
        if extra_touched:
            norm_files = sorted(set(norm_files) | set(extra_touched))
            cs = ChangeSet(
                base=cs.base,
                base_commit=contract_info.get("base_sha"),
                files=[FileChange(path=p, status="M") for p in norm_files],
                truncated=False,
                note=cs.note,
            )
    return delta_dict, contract_info, norm_files, cs


def _compute_layer3_arch(
    store: GraphStore,
    root: Path,
    delta_dict: dict[str, Any],
    touched_set: set[str],
) -> dict[str, Any]:
    cyc_info = import_cycles(store.conn, limit=50)
    all_cycles = cyc_info["cycles"]
    arch_delta = arch_delta_for_project(store, root)
    new_reverse_links = list(arch_delta.get("new_reverse_links") or [])
    new_cycle_links = list(arch_delta.get("new_cycle_links") or [])
    touched_cycles = (
        [c for c in all_cycles if touched_set & set(c.get("files", []))]
        if touched_set
        else list(delta_dict.get("new_import_cycles") or [])
    )
    seen_cyc: set[frozenset[str]] = set()
    new_cycles: list[dict[str, Any]] = []
    for cyc in [*(delta_dict.get("new_import_cycles") or []), *touched_cycles]:
        key = frozenset(cyc.get("files", []))
        if key and key not in seen_cyc:
            seen_cyc.add(key)
            new_cycles.append({"files": list(cyc["files"]), "size": int(cyc.get("size", len(cyc["files"])))})

    l3_status: LayerStatus = (
        "fail" if (new_cycles or new_cycle_links) else ("warn" if new_reverse_links else "pass")
    )
    return {
        "status": l3_status,
        "new_cycles": new_cycles,
        "new_reverse_links": new_reverse_links,
        "new_cycle_links": new_cycle_links,
        "total_cycles": int(cyc_info["total"]),
    }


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
    include_hunks: bool = False,
    sections: Iterable[str] | str | None = None,
    base_ref: str | None = None,
    head_ref: str | None = None,
    taint_spec: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Execute all 4 deterministic verification layers over the current graph and changes."""
    t0 = time.perf_counter()
    conn = store.conn
    requested_sections = _parse_sections(sections)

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

    delta_dict, contract_info, norm_files, cs = _resolve_layer1_delta(
        store, root, cs, norm_files, set(norm_files),
        files=files, before_snapshots=before_snapshots, db_path=db_path, source=source,
        include_hunks=include_hunks, requested_sections=requested_sections,
        base_ref=base_ref, head_ref=head_ref,
    )
    touched_set = set(norm_files)

    breaking_sigs = [
        item for item in (delta_dict.get("signature_diff") or [])
        if item.get("breaking_kind") in ("arity_required_added", "keyword_changed", "async_changed", "removed")
        and not item.get("fail_closed")
    ]
    uncertain_count = len(delta_dict.get("uncertain_contracts") or []) + sum(
        1 for item in (delta_dict.get("signature_diff") or []) if item.get("fail_closed")
    )
    hard_structural = (
        len(delta_dict["parse_errors"])
        + len(delta_dict["dangling_callers"])
        + len(delta_dict["dangling_importers"])
        + len(delta_dict["new_import_cycles"])
        + len(breaking_sigs)
    )
    soft_structural = len(delta_dict["signature_changes"]) + len(delta_dict["removed_symbols"]) + uncertain_count
    l1_status: LayerStatus = "fail" if hard_structural > 0 else ("warn" if soft_structural > 0 else "pass")
    if contract_info is not None and not contract_info.get("comparable", True) and l1_status == "pass":
        l1_status = "warn"
    layer_structural = {"status": l1_status, "issue_count": hard_structural + soft_structural, "data": delta_dict}

    layer_lsp = _normalize_lsp_items(lsp_diagnostics, touched_set if files is not None else None)
    layer_arch = _compute_layer3_arch(store, root, delta_dict, touched_set)

    impact_report = analyze(conn, cs, include_http=include_http, root=root, source=source)
    risk = summarize_risk(conn, impact_report, has_git=(cs.base == "git_head"))
    l4_status: LayerStatus = "warn" if impact_report.test_gaps else "pass"
    layer_tests = {
        "status": l4_status,
        "tests": [node_json(n) for n in impact_report.tests],
        "test_gaps": [node_json(n) for n in impact_report.test_gaps],
        "changed_count": len(impact_report.changed_nodes),
        "impacted_count": len(impact_report.impacted),
    }

    claim_report = verify_claims_evidence(store, claims, root=root, source=source) if claims is not None else None
    taint_report: dict[str, Any] | None = None
    if "taint_delta" in requested_sections or taint_spec is not None:
        spec_kwargs = dict(taint_spec or {})
        taint_report = compute_taint_delta(
            store, root,
            files=norm_files if files is not None else spec_kwargs.pop("files", None),
            base_ref=base_ref or spec_kwargs.pop("base_ref", None),
            head_ref=head_ref or spec_kwargs.pop("head_ref", None),
            source_policy=source,
            **spec_kwargs,
        )

    doc_drift_report: dict[str, Any] | None = None
    if "doc_drift" in requested_sections:
        doc_drift_report = analyze_doc_drift(
            store, root,
            files=norm_files if files is not None else None,
            base_ref=base_ref, head_ref=head_ref,
            renamed_symbols=list(delta_dict.get("renamed_symbols") or []),
            source=source,
        )

    statuses = [l1_status, layer_lsp["status"], layer_arch["status"], l4_status]
    if claim_report is not None and claim_report["question_open"]:
        statuses.append("warn")
    if taint_report is not None and (not taint_report.get("comparable", False) or taint_report.get("new_paths")):
        statuses.append("warn")
    if doc_drift_report is not None:
        dd_sum = doc_drift_report.get("summary") or {}
        if (not doc_drift_report.get("comparable", True)) or dd_sum.get("missing_target") or dd_sum.get("conflict"):
            statuses.append("warn")

    overall: Literal["pass", "warn", "fail"] = "fail" if "fail" in statuses else ("warn" if "warn" in statuses else "pass")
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

    want_contracts = include_hunks or bool(requested_sections & {"hunks", "signature_diff", "caller_snapshots"})
    if want_contracts:
        result["base_sha"] = contract_info.get("base_sha") if contract_info else None
        result["head_sha"] = contract_info.get("head_sha") if contract_info else None
        result["comparable"] = contract_info.get("comparable", True) if contract_info else True
        result["missing_sides_reason"] = contract_info.get("missing_sides_reason") if contract_info else None
    if include_hunks or "hunks" in requested_sections:
        result["hunks"] = list(delta_dict.get("hunks") or [])
    if include_hunks or "caller_snapshots" in requested_sections:
        result["caller_snapshots"] = list(delta_dict.get("caller_snapshots") or [])
    if include_hunks or "signature_diff" in requested_sections:
        result["signature_diff"] = list(delta_dict.get("signature_diff") or [])
    if taint_report is not None:
        result["taint_delta"] = taint_report
    if doc_drift_report is not None:
        result["doc_drift"] = doc_drift_report
    return result
