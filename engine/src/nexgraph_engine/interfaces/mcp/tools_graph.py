"""Nhóm tool MCP đồ thị, kiến trúc, luồng, ký ức, PR và 6 tài nguyên `nexgraph://`."""
from __future__ import annotations

import json
import logging
import re
import sqlite3
from collections.abc import Callable
from contextlib import closing
from pathlib import Path
from typing import Any, Literal

from mcp.server.fastmcp import FastMCP
from mcp.server.fastmcp.exceptions import ToolError

from nexgraph_engine.adapters.graphify.analysis import god_nodes as vendor_god_nodes
from nexgraph_engine.analysis import memory
from nexgraph_engine.analysis.arch.arch_rules import (
    check_arch_rules as eval_arch_rules,
    compare_with_baseline,
    compute_rule_set_hash,
    compute_scope_digest,
    normalize_scope,
)
from nexgraph_engine.analysis.arch.atlas import AtlasMode, build_atlas
from nexgraph_engine.analysis.arch.builder import (
    ARCH_VIEWS,
    UnknownBlock,
    _focus_to_canonical,
    build_architecture_projection,
)
from nexgraph_engine.analysis.arch.coupling_m3 import CouplingScope, compute_coupling_report
from nexgraph_engine.analysis.arch.delta import arch_delta_for_project
from nexgraph_engine.analysis.arch.cycles import analyze_cycles
from nexgraph_engine.analysis.arch.evidence import edge_evidence, evidence_for
from nexgraph_engine.analysis.arch.map import (
    build_community_guide,
    build_community_view,
    build_hyperedge_layer,
    paginate_neighbors_result,
)
from nexgraph_engine.analysis.arch.metrics_m3 import (
    DuplicateEdgePolicy,
    RoleGraphDirection,
    RoleMetricKind,
    RoleProjectionUnit,
    compute_role_metrics,
    simulate_hide_node,
)
from nexgraph_engine.analysis.arch.pattern import detect_arch_pattern
from nexgraph_engine.analysis.bridge.to_nx import Scope, build_nx
from nexgraph_engine.analysis.c4.builder import build_c4
from nexgraph_engine.analysis.changes.coupling import git_coupling_report
from nexgraph_engine.analysis.changes.model import read_changes
from nexgraph_engine.analysis.changes.structural_delta import (
    collect_git_diff_hunks,
    is_safe_git_ref,
    resolve_git_sha,
)
from nexgraph_engine.analysis.db.crud_matrix import get_crud_matrix
from nexgraph_engine.analysis.db.service import ProtectedTableError, get_table_usage
from nexgraph_engine.analysis.diagnostics.traceback import investigate_traceback
from nexgraph_engine.analysis.diagnostics.unify import unify_diagnostics
from nexgraph_engine.analysis.export.diagram_ir import build_architecture_story
from nexgraph_engine.analysis.flows.query import FlowView, flow_json, list_flows_json, trace_flow_data, trace_from_json
from nexgraph_engine.analysis.flows.twin import build_semantic_twin
from nexgraph_engine.analysis.history.hotspots import build_git_history
from nexgraph_engine.analysis.impact.analyze import (
    impact_for_anchor,
    tests_for as tests_for_node,
    tests_for_with_fallback,
)
from nexgraph_engine.analysis.impact.signature import incompatible_calls_for_pks
from nexgraph_engine.analysis.infra.scanner import build_deployment_view
from nexgraph_engine.analysis.overview.profile import build_overview
from nexgraph_engine.analysis.prs.gh import GhError
from nexgraph_engine.analysis.prs.listing import (
    MAX_LIST as MAX_PR_LIST,
    PrState,
    list_prs_json,
    triage_json,
    triage_prs as triage_prs_v4,
)
from nexgraph_engine.analysis.prs.review import pr_detail_json, review_status_json
from nexgraph_engine.analysis.query.affected import affected_query, parse_relation_filter
from nexgraph_engine.analysis.query.context import resolve_symbol_profile
from nexgraph_engine.analysis.query.contracts import (
    architecture_json,
    callers_json,
    changes_json,
    evidence_json,
    get_node_json,
    neighbors_json,
    node_json,
    parse_edge_types,
    partial_extraction_for_file,
    stats_json,
)
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.eval_summary import EvalReportError, build_eval_stats_section
from nexgraph_engine.analysis.query.paths import impact_of
from nexgraph_engine.analysis.query.project_files import read_source_text
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.analysis.report.build import audit_json, report_json, report_markdown
from nexgraph_engine.analysis.report.dead_code import detect_dead_code
from nexgraph_engine.analysis.report.health import compute_health
from nexgraph_engine.analysis.semantic_search.catalog import DEFAULT_MODEL, models_root
from nexgraph_engine.analysis.semantic_search.index import retrieval_health, vectors_db_path
from nexgraph_engine.indexing.cross_layer.implementation_resolver import implementation_neighbors_payload
from nexgraph_engine.indexing.preflight import run_preflight
from nexgraph_engine.indexing.scip import inspect_scip_node, inspect_scip_stats
from nexgraph_engine.analysis.routes.catalog import (
    list_routes as list_routes_catalog,
    route_sequence as build_route_sequence,
)
from nexgraph_engine.analysis.screens.builder import list_screens as list_screens_view
from nexgraph_engine.analysis.stack.analyzer import build_tech_stack
from nexgraph_engine.analysis.study.builder import build_feature_lessons
from nexgraph_engine.analysis.taint.cfg import slice_taint
from nexgraph_engine.analysis.taint.simulate import simulate_taint
from nexgraph_engine.analysis.taint.summary import trace_taint as trace_taint_flow
from nexgraph_engine.analysis.tour.build import build_feature_tour
from nexgraph_engine.analysis.verify.doc_drift import analyze_doc_drift
from nexgraph_engine.analysis.verify.runner import run_verify
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import UnsafeProjectPathError
from nexgraph_engine.core.schema.db import open_app_db, open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.interfaces.mcp.runtime import (
    READ_ONLY,
    WRITES_MEMORY,
    McpRuntime,
    community_json,
    offload,
)
from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore
from nexgraph_engine.storage.store.db_store import DbStore
from nexgraph_engine.storage.store.graph_store import GraphStore

logger = logging.getLogger(__name__)


def _estimate_tokens(obj: Any) -> int:
    return max(1, len(json.dumps(obj, ensure_ascii=False, separators=(",", ":"))) // 4)


def _trim_neighbors_to_budget(result: dict, root_node: str, token_budget: int) -> dict:
    if token_budget <= 0:
        return result
    nodes = list(result.get("nodes") or [])
    edges = list(result.get("edges") or [])
    if not nodes:
        return result
    kept_nodes: list[dict] = []
    spent = 0
    trimmed = False
    for node in nodes:
        cost = _estimate_tokens(node)
        if kept_nodes and node.get("id") != root_node and spent + cost > token_budget:
            trimmed = True
            break
        kept_nodes.append(node)
        spent += cost
    if not trimmed:
        return result
    kept_ids = {n["id"] for n in kept_nodes if "id" in n}
    kept_edges = [e for e in edges if e.get("source") in kept_ids and e.get("target") in kept_ids]
    return {**result, "nodes": kept_nodes, "edges": kept_edges, "truncated": True}


def _trim_community_to_budget(result: dict, token_budget: int) -> dict:
    if token_budget <= 0:
        return result
    nodes = list(result.get("nodes") or [])
    if not nodes:
        return result
    kept: list[dict] = []
    spent = _estimate_tokens(result.get("community") or {})
    trimmed = False
    for node in nodes:
        cost = _estimate_tokens(node)
        if kept and spent + cost > token_budget:
            trimmed = True
            break
        kept.append(node)
        spent += cost
    if not trimmed:
        return result
    return {**result, "nodes": kept, "truncated": True}


def _validate_token_budget(token_budget: int | None) -> int | None:
    if token_budget is None:
        return None
    if isinstance(token_budget, bool) or not isinstance(token_budget, int) or token_budget < 1:
        raise ToolError("token_budget phải là số nguyên >= 1")
    return token_budget


def _budget_exceeded_error(core_tokens: int, budget_tokens: int, narrow_hint: str) -> ToolError:
    return ToolError(
        json.dumps(
            {
                "error": "budget_exceeded",
                "core_tokens": core_tokens,
                "budget_tokens": budget_tokens,
                "narrow_hint": narrow_hint,
            },
            ensure_ascii=False,
        )
    )


def _enforce_affected_budget(result: dict[str, Any], token_budget: int) -> dict[str, Any]:
    if _estimate_tokens(result) <= token_budget:
        return result
    hits = list(result.get("hits") or [])
    core_hits = [h for h in hits if int(h.get("depth") or 1) <= 1]
    outer_hits = [h for h in hits if int(h.get("depth") or 1) >= 2]
    core_payload = {
        **result,
        "hits": core_hits,
        "total": len(core_hits),
        "truncated": True,
        "budget_trimmed": True,
    }
    core_tokens = _estimate_tokens(core_payload)
    if core_tokens > token_budget:
        raise _budget_exceeded_error(
            core_tokens,
            token_budget,
            "Thu hẹp phạm vi bằng depth=1, relation_filter='calls', chỉ định seed cụ thể hơn hoặc tăng token_budget.",
        )
    kept = list(core_hits)
    for hit in outer_hits:
        candidate_hits = [*kept, hit]
        candidate = {
            **result,
            "hits": candidate_hits,
            "total": len(candidate_hits),
            "truncated": True,
            "budget_trimmed": True,
        }
        if _estimate_tokens(candidate) <= token_budget:
            kept.append(hit)
        else:
            break
    return {
        **result,
        "hits": kept,
        "total": len(kept),
        "truncated": True,
        "budget_trimmed": True,
    }


def _enforce_impact_budget(result: dict[str, Any], token_budget: int) -> dict[str, Any]:
    if _estimate_tokens(result) <= token_budget:
        return result
    impacted = list(result.get("impacted") or [])
    core_impacted = [i for i in impacted if int(i.get("hops") or 1) <= 1]
    outer_impacted = [i for i in impacted if int(i.get("hops") or 1) >= 2]

    has_incompat = "incompatible_calls" in result
    incompat = list(result.get("incompatible_calls") or []) if has_incompat else []
    core_incompat = [c for c in incompat if c.get("compatibility_status") == "confirmed_break"]
    review_incompat = [c for c in incompat if c.get("compatibility_status") != "confirmed_break"]

    core_payload: dict[str, Any] = {
        **result,
        "impacted": core_impacted,
        "truncated": True,
        "budget_trimmed": True,
    }
    if "tests" in core_payload:
        core_payload["tests"] = []
    if "test_gaps" in core_payload:
        core_payload["test_gaps"] = []
    if "missing_partners" in core_payload:
        core_payload["missing_partners"] = []
    if "cochange" in core_payload and isinstance(core_payload["cochange"], dict):
        core_payload["cochange"] = {
            **core_payload["cochange"],
            "pairs": [],
            "missing_partners": [],
            "commits": [],
        }
    if has_incompat:
        core_payload["incompatible_calls"] = core_incompat

    core_tokens = _estimate_tokens(core_payload)
    if core_tokens > token_budget:
        raise _budget_exceeded_error(
            core_tokens,
            token_budget,
            "Thu hẹp phạm vi bằng node_id cụ thể, tắt include_http hoặc tăng token_budget.",
        )

    cur = dict(core_payload)
    if has_incompat:
        for item in review_incompat:
            cand = {**cur, "incompatible_calls": [*cur["incompatible_calls"], item]}
            if _estimate_tokens(cand) <= token_budget:
                cur = cand
            else:
                break
    for list_key in ("tests", "test_gaps", "missing_partners"):
        if list_key in result:
            for item in result.get(list_key) or []:
                cand = {**cur, list_key: [*cur[list_key], item]}
                if _estimate_tokens(cand) <= token_budget:
                    cur = cand
                else:
                    break
    if isinstance(result.get("cochange"), dict):
        cand_co = {**cur, "cochange": result["cochange"]}
        if _estimate_tokens(cand_co) <= token_budget:
            cur = cand_co
    for item in outer_impacted:
        cand = {**cur, "impacted": [*cur["impacted"], item]}
        if _estimate_tokens(cand) <= token_budget:
            cur = cand
        else:
            break
    return cur


def _sqlite_god_nodes(
    store: GraphStore,
    root: Any,
    top_n: int,
    exclude_hubs_percentile: float | None,
) -> list[dict]:
    bg = build_nx(store, Scope(limit=10**9), keep_file=SourcePolicy(root, store.last_exclude()).allows)
    raw = vendor_god_nodes(
        bg.G,
        top_n=max(top_n * 5, 50),
        exclude_hubs_percentile=float(exclude_hubs_percentile) if exclude_hubs_percentile is not None else None,
    )
    out: list[dict] = []
    for item in raw:
        attrs = bg.G.nodes[item["id"]]
        if attrs.get("is_test") or attrs.get("kind") == "file":
            continue
        node = store.get_node(item["id"])
        if node is not None:
            out.append({"node": node_json(node), "degree": item["degree"]})
        if len(out) >= top_n:
            break
    return out


def _trace_flow_by_id(
    store: GraphStore,
    flow_id: int,
    *,
    include_http: bool = True,
    root: Any = None,
    view: FlowView = "bfs",
    include_boundaries: bool = False,
    source: SourcePolicy | None = None,
    include_guards: bool = False,
    include_effects: bool = False,
    include_runtime: bool = False,
    run_id: str | None = None,
    run_ids: list[str] | None = None,
    compare: int | None = None,
) -> dict:
    if include_http:
        return flow_json(
            store,
            flow_id,
            root=root,
            view=view,
            include_boundaries=include_boundaries,
            source=source,
            include_guards=include_guards,
            include_effects=include_effects,
            include_runtime=include_runtime,
            run_id=run_id,
            run_ids=run_ids,
            compare=compare,
        )
    row = store.conn.execute(
        "SELECT ma_luong, ten, loai_vao, mo_ta_vao, ma_nut_vao FROM luong WHERE ma_luong = ?",
        (flow_id,),
    ).fetchone()
    if not row:
        raise ApiError(404, "unknown_flow", f"Không có luồng {flow_id}")
    entry_node = store.nodes_by_pk([row["ma_nut_vao"]])[0]
    traced = trace_from_json(
        store,
        entry_node.id,
        include_http=False,
        root=root,
        view=view,
        include_boundaries=include_boundaries,
        source=source,
        include_guards=include_guards,
        include_effects=include_effects,
        include_runtime=include_runtime,
        run_id=run_id,
        run_ids=run_ids,
        compare=compare,
    )
    traced["flow"] = {
        **traced["flow"],
        "id": row["ma_luong"],
        "name": row["ten"],
        "kind": row["loai_vao"],
        "detail": row["mo_ta_vao"],
    }
    return traced


def _caller_snapshot_allowed(item: Any, policy: SourcePolicy, model: ModelGraph | None) -> bool:
    if not isinstance(item, dict):
        return False
    for fkey in ("file", "caller_file"):
        fval = item.get(fkey)
        if isinstance(fval, str) and fval and fval != EXTERNAL_FILE and not policy.allows(fval):
            return False
    if model is not None:
        for nkey in ("symbol_id", "caller_id"):
            nval = item.get(nkey)
            if isinstance(nval, str) and nval and not model.allows_node(nval):
                return False
    return True


def _filter_signature_diff_items(
    items: list[Any],
    policy: SourcePolicy,
    model: ModelGraph | None,
) -> list[dict[str, Any]]:
    kept: list[dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        fval = item.get("file")
        if isinstance(fval, str) and fval and fval != EXTERNAL_FILE and not policy.allows(fval):
            continue
        nid = item.get("node_id")
        if model is not None and isinstance(nid, str) and nid and not model.allows_node(nid):
            continue
        clean = dict(item)
        if isinstance(clean.get("affected_callers"), list):
            clean["affected_callers"] = [
                c for c in clean["affected_callers"] if _caller_snapshot_allowed(c, policy, model)
            ]
        kept.append(clean)
    return kept


def _filter_taint_delta(td: dict[str, Any], policy: SourcePolicy) -> dict[str, Any]:
    def _path_ok(p: Any) -> bool:
        if not isinstance(p, dict):
            return False
        steps = p.get("steps")
        if not isinstance(steps, list):
            return True
        return all(
            not st.get("file") or policy.allows(str(st["file"]))
            for st in steps
            if isinstance(st, dict)
        )

    out = dict(td)
    for pkey in ("new_paths", "resolved_paths"):
        if isinstance(out.get(pkey), list):
            out[pkey] = [p for p in out[pkey] if _path_ok(p)]
    for fkey in ("removed_sanitizers", "added_sinks", "gaps"):
        if isinstance(out.get(fkey), list):
            out[fkey] = [
                it for it in out[fkey]
                if isinstance(it, dict) and (not it.get("file") or policy.allows(str(it["file"])))
            ]
    return out


def _sanitize_yaml_json_key_drift(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    key_path = raw.get("key_path")
    if not isinstance(key_path, str) or not key_path:
        return None
    out: dict[str, Any] = {
        "key_path": key_path,
        "change": str(raw.get("change") or "renamed"),
        "values_redacted": True,
    }
    if "old_key_path" in raw:
        out["old_key_path"] = raw["old_key_path"] if isinstance(raw["old_key_path"], str) else None
    if "new_key_path" in raw:
        out["new_key_path"] = raw["new_key_path"] if isinstance(raw["new_key_path"], str) else None
    return out


def _filter_doc_drift_payload(doc_drift: dict[str, Any], policy: SourcePolicy | None) -> dict[str, Any]:
    raw_items = list(doc_drift.get("items") or [])
    filtered_items: list[dict[str, Any]] = []
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        doc_file = item.get("doc_file")
        code_file = item.get("code_file")
        renamed_to = item.get("candidate_renamed_to")
        if policy is not None:
            if isinstance(doc_file, str) and doc_file and not policy.allows(doc_file):
                continue
            if isinstance(code_file, str) and code_file and not policy.allows(code_file):
                continue
            if isinstance(renamed_to, str) and renamed_to and not policy.allows(renamed_to):
                continue
        clean_item = dict(item)
        if clean_item.get("yaml_json_key_drift") is not None:
            clean_item["yaml_json_key_drift"] = _sanitize_yaml_json_key_drift(clean_item["yaml_json_key_drift"])
        filtered_items.append(clean_item)
    raw_summary = doc_drift.get("summary")
    old_summary: dict[str, Any] = raw_summary if isinstance(raw_summary, dict) else {}
    summary: dict[str, int] = {
        "missing_target": sum(1 for it in filtered_items if it.get("status") == "missing_target"),
        "renamed": sum(1 for it in filtered_items if it.get("status") == "renamed"),
        "unindexed": sum(1 for it in filtered_items if it.get("status") == "unindexed"),
        "conflict": sum(1 for it in filtered_items if it.get("status") == "conflict"),
        "yaml_json_key_drift": sum(
            1 for it in filtered_items
            if it.get("kind") == "yaml_json_key_drift" or bool(it.get("yaml_json_key_drift"))
        ),
    }
    if "ok" in old_summary:
        summary["ok"] = int(old_summary["ok"])
    return {**doc_drift, "items": filtered_items, "summary": summary}


def _filter_verify_result(result: dict[str, Any], policy: SourcePolicy, model: ModelGraph) -> dict[str, Any]:
    """Lọc mọi đường dẫn/chu trình thuộc nguồn bị loại khỏi báo cáo kiểm chứng 4 lớp."""
    out = dict(result)
    sd = out.get("structural_delta")
    if isinstance(sd, dict) and isinstance(sd.get("data"), dict):
        data = dict(sd["data"])
        data["touched_files"] = [f for f in data.get("touched_files") or [] if policy.allows(str(f))]
        data["suppressed_files"] = [f for f in data.get("suppressed_files") or [] if policy.allows(str(f))]
        if "pure_deletions" in data:
            data["pure_deletions"] = [f for f in data.get("pure_deletions") or [] if policy.allows(str(f))]
        data["removed_symbols"] = [
            s for s in data.get("removed_symbols") or []
            if (not s.get("file") or policy.allows(str(s["file"])))
            and (not s.get("node_id") or model.allows_node(str(s["node_id"])))
        ]
        data["renamed_symbols"] = [
            s for s in data.get("renamed_symbols") or []
            if (not s.get("file") or policy.allows(str(s["file"])))
            and (not s.get("old_node_id") or model.allows_node(str(s["old_node_id"])))
            and (not s.get("new_node_id") or model.allows_node(str(s["new_node_id"])))
        ]
        data["new_import_cycles"] = [
            c for c in data.get("new_import_cycles") or []
            if all(policy.allows(str(f)) for f in c.get("files") or [])
        ]
        data["dangling_callers"] = [
            item for item in data.get("dangling_callers") or []
            if (not item.get("caller_file") or policy.allows(str(item["caller_file"])))
            and (not item.get("target_file") or policy.allows(str(item["target_file"])))
            and (not item.get("caller_id") or model.allows_node(str(item["caller_id"])))
            and (not item.get("target_id") or model.allows_node(str(item["target_id"])))
        ]
        data["dangling_importers"] = [
            item for item in data.get("dangling_importers") or []
            if (not item.get("importer_file") or policy.allows(str(item["importer_file"])))
            and (not item.get("target_file") or policy.allows(str(item["target_file"])))
        ]
        data["signature_changes"] = [
            s for s in data.get("signature_changes") or []
            if (not s.get("file") or policy.allows(str(s["file"])))
            and (not s.get("node_id") or model.allows_node(str(s["node_id"])))
        ]
        data["parse_errors"] = [
            e for e in data.get("parse_errors") or []
            if not e.get("file") or policy.allows(str(e["file"]))
        ]
        if "hunks" in data:
            data["hunks"] = [
                h for h in data.get("hunks") or []
                if not isinstance(h, dict) or not h.get("file") or policy.allows(str(h["file"]))
            ]
        if "caller_snapshots" in data:
            data["caller_snapshots"] = [
                c for c in data.get("caller_snapshots") or []
                if _caller_snapshot_allowed(c, policy, model)
            ]
        if "signature_diff" in data:
            data["signature_diff"] = _filter_signature_diff_items(
                list(data.get("signature_diff") or []), policy, model,
            )
        if "uncertain_contracts" in data:
            data["uncertain_contracts"] = [
                u for u in data.get("uncertain_contracts") or []
                if not isinstance(u, dict) or not u.get("file") or policy.allows(str(u["file"]))
            ]
        breaking_sigs = [
            item for item in (data.get("signature_diff") or [])
            if item.get("breaking_kind") in ("arity_required_added", "keyword_changed", "async_changed", "removed")
            and not item.get("fail_closed")
        ]
        uncertain_cnt = len(data.get("uncertain_contracts") or []) + sum(
            1 for item in (data.get("signature_diff") or []) if item.get("fail_closed")
        )
        hard_cnt = (
            len(data["parse_errors"])
            + len(data["dangling_callers"])
            + len(data["dangling_importers"])
            + len(data["new_import_cycles"])
            + len(breaking_sigs)
        )
        soft_cnt = len(data["signature_changes"]) + len(data["removed_symbols"]) + uncertain_cnt
        out["structural_delta"] = {**sd, "issue_count": hard_cnt + soft_cnt, "data": data}
    lsp = out.get("lsp_diagnostics")
    if isinstance(lsp, dict) and isinstance(lsp.get("items"), list):
        kept_lsp = [
            it for it in lsp["items"]
            if not it.get("file") or policy.allows(str(it["file"]))
        ]
        out["lsp_diagnostics"] = {
            **lsp,
            "items": kept_lsp,
            "error_count": sum(1 for it in kept_lsp if it.get("severity") == "error"),
            "warning_count": sum(1 for it in kept_lsp if it.get("severity") == "warning"),
        }
    arch = out.get("architecture_rules")
    if isinstance(arch, dict):
        cycles = [
            c for c in arch.get("new_cycles") or []
            if all(policy.allows(str(f)) for f in c.get("files") or [])
        ]
        out["architecture_rules"] = {**arch, "new_cycles": cycles}
    if isinstance(out.get("hunks"), list):
        out["hunks"] = [
            h for h in out["hunks"]
            if not isinstance(h, dict) or not h.get("file") or policy.allows(str(h["file"]))
        ]
    if isinstance(out.get("caller_snapshots"), list):
        out["caller_snapshots"] = [
            c for c in out["caller_snapshots"]
            if _caller_snapshot_allowed(c, policy, model)
        ]
    if isinstance(out.get("signature_diff"), list):
        out["signature_diff"] = _filter_signature_diff_items(out["signature_diff"], policy, model)
    if isinstance(out.get("taint_delta"), dict):
        out["taint_delta"] = _filter_taint_delta(out["taint_delta"], policy)
    if isinstance(out.get("doc_drift"), dict):
        out["doc_drift"] = _filter_doc_drift_payload(out["doc_drift"], policy)
    return model.filter(out)


def _vendor_partial_extraction(
    rt: McpRuntime,
    raw: str,
    vendor_text: str | None = None,
) -> dict[str, Any] | None:
    """Tra thông tin `parse_partial` trong SQLite cho nhánh `vendor_text` của `get_node` (tôn trọng `SourcePolicy`)."""
    if not rt.graph_db.exists():
        return None
    try:
        conn = open_graph_db(rt.graph_db, read_only=True)
    except (sqlite3.Error, OSError):
        logger.warning("Không mở được graph.db để kiểm tra parse_partial tại %s", rt.graph_db, exc_info=True)
        return None
    try:
        partial_rows = conn.execute(
            "SELECT t.duong_dan_tuong_doi FROM loi_phan_tich l JOIN tep t ON t.ma_tep = l.ma_tep"
            " WHERE l.loai = 'parse_partial'"
        ).fetchall()
        if not partial_rows:
            return None
        partial_files = {str(r[0]) for r in partial_rows}
        store = GraphStore(conn)
        policy = SourcePolicy(rt.root, store.last_exclude())
        bare = raw.removesuffix("()")
        rows = conn.execute(
            "SELECT n.id_nut, n.id_graphify, t.duong_dan_tuong_doi"
            " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE n.id_nut IN (?, ?) OR n.id_graphify IN (?, ?) OR n.nhan IN (?, ?) OR n.ten_day_du IN (?, ?)"
            " LIMIT 10",
            (raw, bare, raw, bare, raw, bare, raw, bare),
        ).fetchall()
        rel_path: str | None = None
        for r in rows:
            if r[0] in (raw, bare) or r[1] in (raw, bare):
                rel_path = str(r[2])
                break
        if rel_path is None and len(rows) == 1:
            rel_path = str(rows[0][2])
        if rel_path is None and ("::" in raw or raw.endswith("#file")):
            candidate = raw.split("::", 1)[0].removesuffix("#file")
            if candidate in partial_files:
                rel_path = candidate
        if rel_path is None and vendor_text:
            for line in vendor_text.splitlines():
                if line.startswith("  Source: "):
                    rest = line[len("  Source: "):]
                    matched = [
                        p for p in partial_files
                        if rest == p or rest.startswith(p + " ")
                    ]
                    if matched:
                        rel_path = max(matched, key=len)
                    break
        if rel_path is None:
            return None
        return partial_extraction_for_file(store, rel_path, source=policy)
    except (sqlite3.Error, OSError):
        logger.warning("Không truy vấn được parse_partial cho %s từ %s", raw, rt.graph_db, exc_info=True)
        return None
    finally:
        conn.close()


_STATS_SECTIONS = frozenset({
    "coverage", "freshness", "health", "stats", "summary", "preflight", "index_runs", "scip", "retrieval_health", "eval",
})


def _parse_stats_sections(sections: list[str] | str) -> list[str]:
    if isinstance(sections, str):
        raw_items = [part.strip() for part in sections.split(",") if part.strip()]
    else:
        raw_items = [str(part).strip() for part in sections if str(part).strip()]
    if not raw_items:
        raise ToolError(
            "sections không được rỗng; chọn trong: coverage, freshness, health, stats, preflight, index_runs, scip, retrieval_health, eval"
        )
    invalid = [item for item in raw_items if item not in _STATS_SECTIONS]
    if invalid:
        raise ToolError(f"Mục thống kê không hợp lệ: {', '.join(invalid)}")
    return list(dict.fromkeys(raw_items))


def _select_stats_sections(
    store: GraphStore,
    rt: McpRuntime,
    policy: SourcePolicy,
    full: dict[str, Any],
    requested: list[str],
) -> dict[str, Any]:
    out: dict[str, Any] = {"sections": requested}
    for sec in requested:
        if sec == "coverage":
            out["coverage"] = full["coverage"]
            out["parse_errors"] = full["parse_errors"]
            out["unmapped_files"] = full["unmapped_files"]
        elif sec == "freshness":
            out["freshness"] = {
                key: full[key]
                for key in (
                    "indexed_at",
                    "index_commit",
                    "head_commit",
                    "changed_files",
                    "changed_file_paths",
                    "stale",
                    "pipeline_mismatch",
                    "resolution_config_changed",
                    "stale_reasons",
                )
            }
        elif sec == "health":
            health = compute_health(store.conn, root=rt.root, source=policy)
            health_filtered = {
                **health,
                "anti_patterns": [
                    ap for ap in health.get("anti_patterns") or []
                    if (not ap.get("file") or policy.allows(str(ap["file"])))
                    and (not ap.get("files") or all(policy.allows(str(p)) for p in ap["files"]))
                ],
            }
            out["health"] = {
                **health_filtered,
                "stale": full["stale"],
                "stale_reasons": full["stale_reasons"],
                "pipeline_mismatch": full["pipeline_mismatch"],
                "resolution_config_changed": full["resolution_config_changed"],
                "call_resolution_rate": full["call_resolution_rate"],
                "unresolved_ref_count": full["unresolved_ref_count"],
                "parse_error_count": full["parse_errors"]["total"],
                "coverage_pct": full["coverage"]["coverage_pct"],
            }
        elif sec in ("stats", "summary"):
            out[sec] = {
                "files": full["files"],
                "nodes_by_kind": full["nodes_by_kind"],
                "edges_by_type": full["edges_by_type"],
                "languages": full["languages"],
                "generic_languages": full["generic_languages"],
                "unresolved": full["unresolved"],
                "unresolved_ref_count": full["unresolved_ref_count"],
                "call_resolution_rate": full["call_resolution_rate"],
                "hyperedge_count": full["hyperedge_count"],
            }
        elif sec == "preflight":
            docs, media = store.last_doc_flags()
            excludes = store.last_exclude()
            pf = run_preflight(
                rt.root,
                subdir=store.last_scope(),
                exclude=excludes or None,
                policy_exclude=excludes or None,
                include_docs=docs,
                include_media=media,
                include_config=store.last_config_flag(),
                include_images=store.last_image_flag(),
            ).to_dict()
            pf["excluded_samples"] = {}
            out["preflight"] = pf
        elif sec == "index_runs":
            rows = store.conn.execute(
                "SELECT ma_lan, loai, trang_thai, bat_dau_luc, ket_thuc_luc, so_tep_tong, so_tep_xu_ly,"
                " commit_sha, thu_muc_con FROM lan_lap_chi_muc ORDER BY ma_lan DESC LIMIT 20"
            ).fetchall()
            out["index_runs"] = {
                "runs": [
                    {
                        "run_id": int(r[0]),
                        "kind": str(r[1]),
                        "status": str(r[2]),
                        "started_at": r[3],
                        "finished_at": r[4],
                        "files_total": r[5],
                        "files_done": r[6],
                        "commit_sha": r[7],
                        "subdir": r[8],
                    }
                    for r in rows
                ],
            }
        elif sec == "scip":
            out["scip"] = inspect_scip_stats(store, rt.root, source=policy)
        elif sec == "retrieval_health":
            pid = store.project_id() or rt.project_id()
            vdb = (
                vectors_db_path(rt.data_dir, pid)
                if rt.data_dir is not None and pid
                else Path(rt.graph_db).with_name("__no_vectors__.db")
            )
            mroot = models_root(rt.data_dir) if rt.data_dir is not None else Path(rt.graph_db).with_name("__no_models__")
            out["retrieval_health"] = retrieval_health(
                vdb,
                Path(rt.graph_db),
                DEFAULT_MODEL,
                mroot,
                source=policy,
            )
        elif sec == "eval":
            try:
                out["eval"] = build_eval_stats_section(
                    store,
                    rt.root,
                    data_dir=rt.data_dir,
                    source=policy,
                )
            except EvalReportError as exc:
                raise ToolError(str(exc)) from exc
    return ModelGraph(store, rt.root, source=policy).filter(out)


_NODE_SECTIONS = frozenset({"calls", "lesson", "scip", "twin", "profile"})


def _parse_node_sections(sections: list[str] | str) -> list[str]:
    if isinstance(sections, str):
        raw_items = [part.strip() for part in sections.split(",") if part.strip()]
    else:
        raw_items = [str(part).strip() for part in sections if str(part).strip()]
    if not raw_items:
        raise ToolError("sections không được rỗng; chọn trong: calls, lesson, scip, twin, profile")
    invalid = [item for item in raw_items if item not in _NODE_SECTIONS]
    if invalid:
        raise ToolError(f"Mục nút không hợp lệ: {', '.join(invalid)}")
    return list(dict.fromkeys(raw_items))


def _filter_call_edges(edges: list[dict[str, Any]], model: ModelGraph) -> list[dict[str, Any]]:
    kept: list[dict[str, Any]] = []
    for e in edges:
        src = str(e.get("source") or "")
        dst = str(e.get("target") or "")
        if not model.allows_node(src) or not model.allows_node(dst):
            continue
        ev = e.get("evidence")
        ev_file = ev.get("file") if isinstance(ev, dict) else None
        if isinstance(ev_file, str) and ev_file and ev_file != EXTERNAL_FILE and not model.source.allows(ev_file):
            continue
        kept.append(e)
    return kept


def _node_calls_section(store: GraphStore, model: ModelGraph, node_id: str) -> dict[str, Any]:
    call_types = {EdgeType.CALLS, EdgeType.HTTP_CALLS, EdgeType.HANDLES}
    in_hood = neighbors_json(store, node_id, call_types, "in", 1, 200, source=model.source)
    out_hood = neighbors_json(store, node_id, call_types, "out", 1, 200, source=model.source)
    in_edges = _filter_call_edges(list(in_hood.get("edges") or []), model)
    out_edges = _filter_call_edges(list(out_hood.get("edges") or []), model)
    has_self = any(e.get("source") == node_id and e.get("target") == node_id for e in in_edges + out_edges)

    callers_nodes = [
        n for n in (in_hood.get("nodes") or [])
        if model.allows_node(str(n.get("id") or "")) and (n.get("id") != node_id or has_self)
    ]
    callees_nodes = [
        n for n in (out_hood.get("nodes") or [])
        if model.allows_node(str(n.get("id") or "")) and (n.get("id") != node_id or has_self)
    ]
    caller_ids = {str(n["id"]) for n in callers_nodes if n.get("id")}
    callee_ids = {str(n["id"]) for n in callees_nodes if n.get("id")}
    bidirectional_ids = sorted((caller_ids & callee_ids) - {node_id})
    return {
        "callers": {
            "nodes": callers_nodes,
            "edges": in_edges,
            "total": len(callers_nodes),
            "truncated": bool(in_hood.get("truncated")),
        },
        "callees": {
            "nodes": callees_nodes,
            "edges": out_edges,
            "total": len(callees_nodes),
            "truncated": bool(out_hood.get("truncated")),
        },
        "bidirectional_ids": bidirectional_ids,
        "self_recursive": has_self,
    }


def _node_lessons_section(store: GraphStore, rt: McpRuntime, policy: SourcePolicy, node_id: str) -> list[dict[str, Any]]:
    lessons = build_feature_lessons(store, rt.root, keep_file=policy.allows)
    matching = [
        ls for ls in lessons
        if any(st.get("node_id") == node_id for st in (ls.get("steps") or []))
    ]
    if matching:
        return matching
    tour = build_feature_tour(store, entry_node_id=node_id, keep_file=policy.allows, root=rt.root)
    raw_steps = list(tour.get("steps") or [])
    if not raw_steps:
        return []
    fid = str(tour.get("feature_id") or f"entry:{node_id}")
    steps: list[dict[str, Any]] = []
    for idx, rs in enumerate(raw_steps, start=1):
        steps.append({
            "step": idx,
            "node_id": rs.get("node_id"),
            "label": rs.get("label"),
            "phase": rs.get("kind"),
            "kind": (rs.get("node") or {}).get("kind") or rs.get("kind"),
            "file": rs.get("file"),
            "line_start": rs.get("line_start"),
            "line_end": rs.get("line_end"),
            "purpose": rs.get("purpose") or rs.get("body"),
            "return_anchor": rs.get("return_anchor"),
        })
    node_obj = store.get_node(node_id)
    title = node_obj.label if node_obj is not None else node_id
    return [{
        "id": f"lesson:{fid}",
        "feature_id": fid,
        "flow_id": tour.get("flow_id"),
        "title": title,
        "goal": None,
        "rationale": f"Truy vết trực tiếp từ nút `{title}`",
        "ephemeral": True,
        "steps": steps,
    }]


def _get_node_sync(rt: McpRuntime, raw: str | None, project_path: str | None) -> str | dict:
    text = rt.vendor_text("get_node", {"label": raw}, project_path)
    if text is not None:
        if raw:
            partial = _vendor_partial_extraction(rt, raw, text)
            if partial is not None:
                return f"{text}\n  Partial extraction: {partial['warning']}"
        return text
    if not raw:
        raise ToolError("Cần label hoặc node_id")
    node: str = raw
    return rt.run_sync(
        "get_node",
        lambda s: get_node_json(s, node, source=SourcePolicy(rt.root, s.last_exclude())),
        (node,),
    )


def _get_node_with_sections_sync(
    rt: McpRuntime,
    raw: str | None,
    label: str | None,
    explicit_id: str | None,
    project_path: str | None,
    sections: list[str] | str | None,
    anchor: str | None = None,
) -> dict:
    rt.check_project_path(project_path)
    if not raw and not anchor:
        raise ToolError("Cần label, node_id hoặc anchor")
    requested = _parse_node_sections(sections) if sections is not None else ["profile"]
    if anchor is not None and "profile" not in requested:
        requested.append("profile")

    def body(s: GraphStore) -> dict:
        policy = SourcePolicy(rt.root, s.last_exclude())
        model = ModelGraph(s, rt.root, source=policy)
        resolved_id = raw
        profile_payload: dict[str, Any] | None = None
        if "profile" in requested or anchor is not None:
            profile_payload = resolve_symbol_profile(
                s,
                rt.root,
                node_id=explicit_id,
                label=label if not explicit_id else None,
                anchor=anchor,
                source=policy,
            )
            if profile_payload.get("ambiguous"):
                return model.filter({**profile_payload, "sections": requested})
            if isinstance(profile_payload.get("node"), dict) and profile_payload["node"].get("id"):
                resolved_id = str(profile_payload["node"]["id"])
        if not resolved_id:
            raise ToolError("Cần label hoặc node_id")
        if not model.allows_node(resolved_id):
            raise protected_source()
        out = get_node_json(s, resolved_id, source=policy)
        out["sections"] = requested
        if profile_payload is not None:
            out["profile"] = profile_payload
        if "calls" in requested:
            out["calls"] = _node_calls_section(s, model, resolved_id)
        if "lesson" in requested:
            lessons = _node_lessons_section(s, rt, policy, resolved_id)
            out["lessons"] = lessons
            out["lesson"] = lessons[0] if lessons else None
        if "scip" in requested:
            out["scip"] = inspect_scip_node(s, rt.root, resolved_id, source=policy)
        if "twin" in requested:
            out["twin"] = build_semantic_twin(s, resolved_id, root=rt.root, source=policy)
        return model.filter(out)

    check_ids = (raw,) if raw and not anchor else ()
    return rt.run_sync("get_node", body, check_ids)


def _paginate_neighbors_or_raise(payload: dict, *, cursor: str | None, limit: int) -> dict:
    if cursor is None:
        return payload
    try:
        return paginate_neighbors_result(payload, cursor=cursor, limit=limit)
    except ValueError as exc:
        raise ToolError(str(exc)) from exc


def _run_impl_neighbors_sync(
    rt: McpRuntime,
    node: str,
    token_budget: int,
    page_limit: int,
    cursor: str | None,
) -> dict:
    def impl_body(s: GraphStore) -> dict:
        policy = SourcePolicy(rt.root, s.last_exclude())
        model = ModelGraph(s, rt.root, source=policy)
        if not model.allows_node(node):
            raise protected_source()
        try:
            res = implementation_neighbors_payload(s, rt.root, node, source=policy)
        except KeyError as exc:
            raise ApiError(404, "unknown_node", f"Không có nút {node}") from exc
        except PermissionError as exc:
            raise protected_source() from exc
        filtered = _paginate_neighbors_or_raise(model.filter(res), cursor=cursor, limit=page_limit)
        return _trim_neighbors_to_budget(filtered, node, int(token_budget))

    return rt.run_sync("get_neighbors", impl_body, (node,))


def _database_neighbors_table_payload(
    s: GraphStore,
    rt: McpRuntime,
    policy: SourcePolicy,
    model: ModelGraph,
    node: str,
    table_id: str,
    *,
    depth: int,
    fetch_limit: int,
) -> dict:
    try:
        usage = get_table_usage(s, rt.root, table_id, keep_file=policy.allows)
    except ProtectedTableError as exc:
        raise protected_source() from exc
    if usage is None:
        raise ApiError(404, "unknown_node", f"Không có nút {node}")
    tbl_node_id = usage["table"].get("node_id")
    hood = (
        neighbors_json(s, tbl_node_id, {EdgeType.REFERENCES}, "in", depth, fetch_limit, source=policy)
        if tbl_node_id
        else {"nodes": [], "edges": [], "truncated": False, "total": 0}
    )
    return model.filter({**hood, "view": "database", "tables": [usage["table"]], "usage": usage})


def _database_neighbors_code_payload(
    s: GraphStore,
    rt: McpRuntime,
    policy: SourcePolicy,
    model: ModelGraph,
    node: str,
    found: Any,
    snap: Any,
    *,
    depth: int,
    fetch_limit: int,
) -> dict:
    raw_hood = neighbors_json(s, node, {EdgeType.REFERENCES}, "out", depth, fetch_limit, source=policy)
    table_nodes = [
        n for n in (raw_hood.get("nodes") or [])
        if n.get("id") == node or n.get("kind") == NodeKind.TABLE.value
    ]
    kept_ids = {n["id"] for n in table_nodes if n.get("id")}
    table_edges = [
        e for e in (raw_hood.get("edges") or [])
        if e.get("source") in kept_ids and e.get("target") in kept_ids
    ]
    group: Literal["file", "block", "function"] = "file" if found.kind == NodeKind.FILE else "function"
    matrix = get_crud_matrix(s, rt.root, keep_file=policy.allows, group=group)
    target_row_id = f"file:{found.file}" if found.kind == NodeKind.FILE and found.file else node
    row_obj = next((r for r in (matrix.get("rows") or []) if r.get("id") == target_row_id), None)
    row_cells = dict(row_obj.get("cells") or {}) if row_obj else {}
    touched_ids = set(row_cells) | {
        f"db:{t.full_name}"
        for t in snap.tables
        if t.node_id in kept_ids and (t.file is None or policy.allows(t.file))
    }
    touched_tables = [t for t in (matrix.get("tables") or []) if t.get("id") in touched_ids]
    for tbl in touched_tables:
        tnid = tbl.get("node_id")
        if tnid and tnid not in kept_ids:
            tnode = s.get_node(tnid)
            if tnode is not None and (tnode.file is None or policy.allows(tnode.file)):
                table_nodes.append(node_json(tnode))
                kept_ids.add(tnid)
    payload: dict[str, Any] = {
        "nodes": table_nodes,
        "edges": table_edges,
        "truncated": bool(raw_hood.get("truncated")),
        "total": len(table_nodes),
        "view": "database",
        "tables": touched_tables,
        "crud": row_cells,
    }
    if matrix.get("ddl_warnings"):
        payload["ddl_warnings"] = matrix["ddl_warnings"]
    if matrix.get("unresolved_dynamic_count"):
        payload["unresolved_dynamic_count"] = matrix["unresolved_dynamic_count"]
    return model.filter(payload)


def _run_database_neighbors_sync(
    rt: McpRuntime,
    node: str,
    token_budget: int,
    depth: int,
    page_limit: int,
    cursor: str | None,
) -> dict:
    def db_body(s: GraphStore) -> dict:
        policy = SourcePolicy(rt.root, s.last_exclude())
        model = ModelGraph(s, rt.root, source=policy)
        fetch_limit = 2000 if cursor is not None else page_limit
        snap = DbStore(s.conn).load_snapshot()
        found = None if node.startswith("db:") else s.get_node(node)
        if found is None and not node.startswith("db:"):
            raise ApiError(404, "unknown_node", f"Không có nút {node}")
        if found is not None and not model.allows_node(node):
            raise protected_source()
        if node.startswith("db:") or (found is not None and found.kind == NodeKind.TABLE):
            table_id = node
            if found is not None and found.kind == NodeKind.TABLE:
                matched = next((t for t in snap.tables if t.node_id == found.id), None)
                if matched is None:
                    raise ApiError(404, "unknown_node", f"Không có bảng cho nút {node}")
                table_id = f"db:{matched.full_name}"
            filtered = _database_neighbors_table_payload(
                s, rt, policy, model, node, table_id, depth=depth, fetch_limit=fetch_limit,
            )
        else:
            assert found is not None
            filtered = _database_neighbors_code_payload(
                s, rt, policy, model, node, found, snap, depth=depth, fetch_limit=fetch_limit,
            )
        paged = _paginate_neighbors_or_raise(filtered, cursor=cursor, limit=page_limit)
        return _trim_neighbors_to_budget(paged, node, int(token_budget))

    check_ids = () if node.startswith("db:") else (node,)
    return rt.run_sync("get_neighbors", db_body, check_ids)


def _run_get_neighbors_sync(
    rt: McpRuntime,
    raw: str | None,
    relation_filter: str,
    token_budget: int,
    types: list[str] | None,
    relations: list[str] | str | None,
    direction: Literal["in", "out", "both"],
    depth: int,
    limit: int,
    project_path: str | None,
    cursor: str | None = None,
    view: Literal["database"] | None = None,
) -> str | dict:
    if view is not None and view != "database":
        raise ToolError(f"Chế độ xem get_neighbors không hợp lệ: {view}")
    if relations is None and cursor is None and view is None:
        text = rt.vendor_text("get_neighbors", {
            "label": raw, "relation_filter": relation_filter, "token_budget": token_budget,
        }, project_path)
        if text is not None:
            return text
    else:
        rt.check_project_path(project_path)
    if not raw:
        raise ToolError("Cần label hoặc node_id")
    node: str = raw
    page_limit = max(1, min(limit, 2000))
    if view == "database":
        return _run_database_neighbors_sync(rt, node, token_budget, max(1, min(depth, 3)), page_limit, cursor)
    rel_list = (
        [p.strip().lower() for p in relations.split(",") if p.strip()]
        if isinstance(relations, str)
        else [str(p).strip().lower() for p in (relations or []) if str(p).strip()]
    )
    if "implementations" in rel_list:
        return _run_impl_neighbors_sync(rt, node, token_budget, page_limit, cursor)

    wanted = parse_edge_types(types) if types else None
    effective_rel = ",".join(rel_list) if rel_list else (relation_filter or "").strip()
    unmatched_rel = False
    if effective_rel:
        try:
            rel_types = set(parse_relation_filter(effective_rel))
        except ValueError:
            rel_types = set()
            unmatched_rel = True
        if not unmatched_rel:
            wanted = (wanted & rel_types) if wanted is not None else rel_types

    def body(s: GraphStore) -> dict:
        if unmatched_rel or (wanted is not None and not wanted):
            found = s.get_node(node)
            if found is None:
                raise ApiError(404, "unknown_node", f"Không có nút {node}")
            empty_hood = {"nodes": [node_json(found)], "edges": [], "truncated": False, "total": 1}
            return _paginate_neighbors_or_raise(empty_hood, cursor=cursor, limit=page_limit)
        policy = SourcePolicy(rt.root, s.last_exclude())
        fetch_limit = 2000 if cursor is not None else page_limit
        hood = neighbors_json(
            s, node, wanted, direction, max(1, min(depth, 3)), fetch_limit,
            source=policy,
        )
        filtered = _paginate_neighbors_or_raise(
            ModelGraph(s, rt.root, source=policy).filter(hood),
            cursor=cursor,
            limit=page_limit,
        )
        return _trim_neighbors_to_budget(filtered, node, int(token_budget))

    return rt.run_sync("get_neighbors", body, (node,))


def _register_node_and_neighbor_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def get_node(
        label: str | None = None,
        node_id: str | None = None,
        id: str | None = None,
        project_path: str | None = None,
        sections: list[str] | str | None = None,
        anchor: str | None = None,
    ) -> str | dict:
        """Get full details for a specific node by label or ID.

        `label`: nhãn hoặc id nút; `node_id`/`id` là tên thay thế cùng nghĩa. Khi `sections` và `anchor`
        đều là None và có `.nexgraph/graph.json`, trả văn bản như bản gốc (nguồn, loại, cộng đồng, bậc);
        truyền `sections` (`"calls"`, `"lesson"`, `"scip"`, `"twin"`, `"profile"`) hoặc `anchor`
        (`file:line` / `node_id`) sẽ bỏ qua `vendor_text`, lọc qua `SourcePolicy`/`ModelGraph`
        và giữ cảnh báo `partial_extraction`.
        """
        explicit_id = node_id or id
        raw = label or explicit_id
        if sections is None and anchor is None:
            return await offload("get_node", lambda: _get_node_sync(rt, raw, project_path))
        return await offload(
            "get_node",
            lambda: _get_node_with_sections_sync(rt, raw, label, explicit_id, project_path, sections, anchor),
        )

    @mcp.tool(annotations=READ_ONLY)
    async def get_neighbors(label: str | None = None, node_id: str | None = None, id: str | None = None,
                            relation_filter: str = "", token_budget: int = 2000,
                            types: list[str] | None = None,
                            relations: list[str] | str | None = None,
                            direction: Literal["in", "out", "both"] = "both", depth: int = 1,
                            limit: int = 200, project_path: str | None = None,
                            cursor: str | None = None,
                            view: Literal["database"] | None = None) -> str | dict:
        """Get all direct neighbors of a node with edge details.

        `label`/`node_id`/`id`: nhãn hoặc id nút (hoặc `db:<table_name>` khi `view="database"`).
        `relation_filter`: lọc theo loại quan hệ; `relations`: lọc theo tên quan hệ mở rộng
        (`"implementations"` để đối chiếu ứng viên triển khai kèm arity/SCIP/DI/barrel và bỏ qua `vendor_text`).
        `view="database"`: truy vấn ngữ cảnh bảng DB/CRUD và cạnh `REFERENCES` hai chiều (bỏ qua `vendor_text`).
        `cursor`: con trỏ phân trang (`"off:<n>"`) báo kèm `next_cursor`, `has_more`, `hidden_count` (luôn bỏ qua `vendor_text`).
        `token_budget`: ngân sách token đầu ra.
        `types`/`direction`/`depth`/`limit` là tham số của NexGraph, hoạt động trên cả nhánh SQLite mặc định.
        """
        raw = label or node_id or id
        return await offload(
            "get_neighbors",
            lambda: _run_get_neighbors_sync(
                rt, raw, relation_filter, token_budget, types, relations, direction, depth, limit, project_path, cursor, view
            ),
        )

    @mcp.tool(annotations=READ_ONLY)
    async def get_callers(node_id: str, depth: int = 1, limit: int = 200,
                          cross_check: bool = False) -> dict:
        """Ai gọi nút này (cạnh CALLS chiều vào), depth 1–3.
        Đặt `cross_check=True` để đối chiếu thêm grep/bí danh/tham chiếu chưa phân giải (tách riêng comment/chuỗi và chỉ hiện tên key cấu hình được phép)."""
        if not cross_check:
            return await rt.run("get_callers", lambda s: neighbors_json(
                s, node_id, {EdgeType.CALLS}, "in", max(1, min(depth, 3)), max(1, min(limit, 2000)),
                source=SourcePolicy(rt.root, s.last_exclude())), (node_id,))
        return await rt.run("get_callers", lambda s: callers_json(
            s, rt.root, node_id,
            depth=max(1, min(depth, 3)),
            limit=max(1, min(limit, 2000)),
            cross_check=True,
            source=SourcePolicy(rt.root, s.last_exclude()),
        ), (node_id,))

    @mcp.tool(annotations=READ_ONLY)
    async def tests_for(node_id: str, include_paths: bool = False) -> list[dict] | dict:
        """Test kiểm nút này: test gọi thẳng nút hoặc gọi một hàm gọi nó (tối đa 2 bước).
        Đặt `include_paths=True` để kèm phân loại bằng chứng (`direct`, `via_caller`, `import_only`, `text_match`), chuỗi cạnh, đường phụ và độ phủ chỉ mục test."""
        def body(s: GraphStore) -> list[dict] | dict:
            if s.get_node(node_id) is None:
                raise ToolError(f"Không có nút {node_id}")
            if not include_paths:
                return [node_json(n) for n in tests_for_node(s.conn, node_id)]
            return tests_for_with_fallback(
                s,
                rt.root,
                node_id,
                source=SourcePolicy(rt.root, s.last_exclude()),
                text_reader=read_source_text,
                include_paths=True,
            )

        return await rt.run("tests_for", body, (node_id,))


def _recompute_arch_delta_summary(payload: dict[str, Any]) -> dict[str, Any]:
    out = dict(payload)
    if isinstance(out.get("summary"), dict):
        summary_keys = (
            "added_blocks", "removed_blocks", "changed_blocks",
            "added_links", "removed_links", "changed_links",
            "new_reverse_links", "new_cycle_links",
        )
        out["summary"] = {k: len(out.get(k) or []) for k in summary_keys}
        out["new_cycle_link"] = len(out.get("new_cycle_links") or []) > 0
    return out


def _filter_arch_delta_result(
    res: dict[str, Any],
    policy: SourcePolicy,
    model: ModelGraph | None = None,
) -> dict[str, Any]:
    out = dict(res)
    if isinstance(out.get("renames"), list):
        out["renames"] = [
            r for r in out["renames"]
            if (not r.get("old_path") or policy.allows(str(r["old_path"])))
            and (not r.get("new_path") or policy.allows(str(r["new_path"])))
        ]
    if isinstance(out.get("symbol_changes"), list):
        out["symbol_changes"] = [
            item for item in out["symbol_changes"]
            if (not item.get("file") or policy.allows(str(item["file"])))
            and (not item.get("old_file") or policy.allows(str(item["old_file"])))
        ]
    if model is not None:
        out = model.filter(out)
    else:
        def _block_allowed(bid: object) -> bool:
            if not isinstance(bid, str) or not bid:
                return True
            kind, _, val = bid.partition(":")
            if kind in ("file", "dir"):
                return policy.allows(val, directory=kind == "dir")
            if kind == "more" and val:
                return _block_allowed(val)
            return True

        for bkey in ("added_blocks", "removed_blocks", "changed_blocks"):
            if isinstance(out.get(bkey), list):
                out[bkey] = [b for b in out[bkey] if not isinstance(b, dict) or _block_allowed(b.get("id"))]
        for lkey in ("added_links", "removed_links", "changed_links", "new_reverse_links", "new_cycle_links"):
            if isinstance(out.get(lkey), list):
                out[lkey] = [
                    lk for lk in out[lkey]
                    if not isinstance(lk, dict)
                    or (_block_allowed(lk.get("from")) and _block_allowed(lk.get("to")))
                ]
    return _recompute_arch_delta_summary(out)


def _safe_app_db_error_detail(exc: Exception) -> str:
    if isinstance(exc, ValueError):
        return "ValueError: dữ liệu cấu hình kiến trúc trong app.db không hợp lệ"
    if isinstance(exc, sqlite3.Error):
        return f"{type(exc).__name__}: lỗi SQLite khi đọc app.db"
    return f"{type(exc).__name__}: không thể mở hoặc đọc app.db"


def _load_app_arch_state(
    rt: McpRuntime,
    store: GraphStore,
    *,
    need_rules: bool,
    baseline_arg: dict[str, Any] | str | None,
) -> tuple[dict[str, Any] | None, dict[str, Any] | None, str | None]:
    inline_baseline = baseline_arg if isinstance(baseline_arg, dict) else None
    baseline_id = baseline_arg if isinstance(baseline_arg, str) and baseline_arg.strip() else None
    need_baseline = inline_baseline is None
    if not need_rules and not need_baseline:
        return None, inline_baseline, None
    pid = store.project_id() or rt.project_id()
    if not pid or rt.data_dir is None:
        return None, inline_baseline, None
    app_db_path = Path(rt.data_dir) / "app.db"
    if not app_db_path.is_file():
        return None, inline_baseline, None
    try:
        with closing(open_app_db(app_db_path, read_only=True)) as app_conn:
            prefs = AppPrefsStore(app_conn)
            loaded_rules = prefs.get_arch_rules(pid) if need_rules else None
            loaded_baseline = (
                prefs.get_arch_baseline(pid, baseline_id)
                if need_baseline
                else inline_baseline
            )
            return loaded_rules, loaded_baseline, None
    except (sqlite3.Error, ValueError, OSError) as exc:
        logger.warning("Không đọc được app.db cho check_arch_rules tại %s", app_db_path, exc_info=True)
        return None, inline_baseline, _safe_app_db_error_detail(exc)


def _arch_path_token_allowed(token: object, policy: SourcePolicy, model: ModelGraph) -> bool:
    if not isinstance(token, str) or not token.strip():
        return True
    s = token.strip()
    if s == EXTERNAL_FILE:
        return True
    if s.startswith(("file:", "dir:", "com:", "more:")):
        return model._allows_ref(s)
    if "/" in s or "." in s:
        return policy.allows(s)
    return True


def _filter_arch_edge(edge: dict[str, Any], policy: SourcePolicy, model: ModelGraph) -> bool:
    ev_file = edge.get("file")
    if isinstance(ev_file, str) and ev_file and ev_file != EXTERNAL_FILE and not policy.allows(ev_file):
        return False
    for k in ("from", "to"):
        if not _arch_path_token_allowed(edge.get(k), policy, model):
            return False
    return True


def _filter_arch_violation(
    v: dict[str, Any],
    policy: SourcePolicy,
    model: ModelGraph,
) -> dict[str, Any] | None:
    for fkey in ("from_file", "to_file"):
        fval = v.get(fkey)
        if isinstance(fval, str) and fval and fval != EXTERNAL_FILE and not policy.allows(fval):
            return None
    for dkey in ("from_folder", "to_folder"):
        dval = v.get(dkey)
        if isinstance(dval, str) and dval and dval != "." and not policy.allows(dval, directory=True):
            return None
    for rkey in ("from_id", "to_id"):
        rval = v.get(rkey)
        if isinstance(rval, str) and rval and not _arch_path_token_allowed(rval, policy, model):
            return None
    for item in v.get("evidence_path") or []:
        if not _arch_path_token_allowed(item, policy, model):
            return None
    raw_edges = v.get("evidence_edges")
    if isinstance(raw_edges, list) and raw_edges:
        kept_edges = [
            e for e in raw_edges
            if isinstance(e, dict) and _filter_arch_edge(e, policy, model)
        ]
        if not kept_edges:
            return None
        return {**v, "evidence_edges": kept_edges}
    return v


def _filter_arch_violation_list(
    items: list[dict[str, Any]],
    policy: SourcePolicy,
    model: ModelGraph,
) -> list[dict[str, Any]]:
    kept: list[dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        filtered = _filter_arch_violation(item, policy, model)
        if filtered is not None:
            kept.append(filtered)
    return kept


def _filter_arch_rules_result(
    result: dict[str, Any],
    policy: SourcePolicy,
    model: ModelGraph,
) -> dict[str, Any]:
    out = dict(result)
    if isinstance(out.get("scope"), dict) and isinstance(out["scope"].get("files"), list):
        out["scope"] = {
            **out["scope"],
            "files": [f for f in out["scope"]["files"] if policy.allows(str(f))],
        }
    violations = _filter_arch_violation_list(list(out.get("violations") or []), policy, model)
    out["violations"] = violations
    out["total_violations"] = len(violations)

    baseline = out.get("baseline")
    if isinstance(baseline, dict):
        out["baseline"] = {
            **baseline,
            "new": _filter_arch_violation_list(list(baseline.get("new") or []), policy, model),
            "existing": _filter_arch_violation_list(list(baseline.get("existing") or []), policy, model),
            "resolved": _filter_arch_violation_list(list(baseline.get("resolved") or []), policy, model),
        }

    regex_errors = list(out.get("regex_errors") or [])
    configured = bool(out.get("configured", True))
    out["configured"] = configured
    if out.get("status") == "error":
        out["status"] = "error"
        out["passed"] = False
    elif not configured:
        out["status"] = "unconfigured"
        out["passed"] = False
    elif regex_errors:
        out["status"] = "regex_error"
        out["passed"] = False
    else:
        out["status"] = "ok"
        out["passed"] = len(violations) == 0
    return model.filter(out)


def _run_check_arch_rules_body(
    s: GraphStore,
    rt: McpRuntime,
    *,
    scope: dict[str, Any] | None,
    rule_set: dict[str, Any] | list[dict[str, Any]] | None,
    baseline: dict[str, Any] | str | None,
) -> dict[str, Any]:
    policy = SourcePolicy(rt.root, s.last_exclude())
    model = ModelGraph(s, rt.root, source=policy)
    stored_rules, resolved_baseline, app_db_error = _load_app_arch_state(
        rt,
        s,
        need_rules=rule_set is None,
        baseline_arg=baseline,
    )
    if app_db_error is not None and (rule_set is None or isinstance(baseline, str)):
        try:
            norm_scope = normalize_scope(scope)
        except ValueError as exc:
            raise ToolError(str(exc)) from exc
        empty_hash = compute_rule_set_hash({"rules": []})
        s_digest = compute_scope_digest(norm_scope)
        return _filter_arch_rules_result(
            {
                "configured": False,
                "status": "error",
                "passed": False,
                "reason": "app_db_read_error",
                "error": app_db_error,
                "rule_set_hash": empty_hash,
                "scope_digest": s_digest,
                "scope": norm_scope,
                "violations": [],
                "baseline": None,
                "regex_errors": [],
                "filtered_by_policy": True,
            },
            policy,
            model,
        )

    effective_rules: dict[str, Any] | list[dict[str, Any]] | None = rule_set
    if effective_rules is None and stored_rules is not None:
        effective_rules = stored_rules.get("payload") or stored_rules

    if effective_rules is None:
        try:
            norm_scope = normalize_scope(scope)
        except ValueError as exc:
            raise ToolError(str(exc)) from exc
        empty_hash = compute_rule_set_hash({"rules": []})
        s_digest = compute_scope_digest(norm_scope)
        baseline_cmp = (
            compare_with_baseline(
                current_violations=[],
                rule_set_hash=empty_hash,
                scope_digest=s_digest,
                scope=norm_scope,
                baseline=resolved_baseline,
            )
            if resolved_baseline is not None or baseline is not None
            else None
        )
        return _filter_arch_rules_result(
            {
                "configured": False,
                "status": "unconfigured",
                "passed": False,
                "reason": "no_rules_configured",
                "rule_set_hash": empty_hash,
                "scope_digest": s_digest,
                "scope": norm_scope,
                "violations": [],
                "baseline": baseline_cmp,
                "regex_errors": [],
                "filtered_by_policy": True,
            },
            policy,
            model,
        )

    try:
        raw = eval_arch_rules(
            s.conn,
            effective_rules,
            scope=scope,
            baseline=resolved_baseline,
            compare_baseline=resolved_baseline is not None or baseline is not None,
            source=policy,
        )
    except ValueError as exc:
        raise ToolError(str(exc)) from exc
    return _filter_arch_rules_result({**raw, "configured": True}, policy, model)


def _register_arch_rules_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def check_arch_rules(
        scope: dict[str, Any] | None = None,
        rule_set: dict[str, Any] | list[dict[str, Any]] | None = None,
        baseline: dict[str, Any] | str | None = None,
    ) -> dict[str, Any]:
        """Kiểm tra luật kiến trúc khai báo (`allowed`, `forbidden`, `required`, `orphan`, `reachable`, ngưỡng)
        ở 3 cấp (`file`, `folder`, `block`) và đối chiếu baseline vi phạm. Chỉ đọc; fail-closed khi chưa cấu hình luật."""
        if baseline is not None and not isinstance(baseline, (dict, str)):
            raise ToolError("baseline phải là dict, chuỗi baseline_id hoặc None")

        return await rt.run(
            "check_arch_rules",
            lambda s: _run_check_arch_rules_body(
                s, rt, scope=scope, rule_set=rule_set, baseline=baseline,
            ),
        )


def _normalize_verify_sections_arg(sections: list[str] | str | None) -> list[str] | None:
    if sections is None:
        return None
    if isinstance(sections, str):
        raw_items = [part.strip() for part in sections.split(",") if part.strip()]
    else:
        raw_items = [str(part).strip() for part in sections if str(part).strip()]
    if not raw_items:
        raise ToolError("sections không được rỗng")
    mapped: list[str] = []
    for item in raw_items:
        norm = "caller_snapshots" if item == "callers" else item
        if norm not in mapped:
            mapped.append(norm)
    return mapped


def _validate_verify_ref(ref: str | None, label: str) -> str | None:
    if ref is None:
        return None
    trimmed = ref.strip()
    if not trimmed:
        return None
    if (
        not is_safe_git_ref(trimmed)
        or "//" in trimmed
        or "@{" in trimmed
        or trimmed.startswith("/")
        or trimmed.endswith(("/", ".", ".lock"))
    ):
        raise ToolError(f"{label} không hợp lệ: {ref!r}")
    return trimmed


def _sanitize_verify_rel_path(raw: str, label: str) -> str:
    if not isinstance(raw, str) or "\0" in raw or len(raw) > 2048:
        raise ToolError(f"{label} không hợp lệ")
    cleaned = raw.strip().replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    cleaned = cleaned.rstrip("/")
    if not cleaned or cleaned.startswith("/") or any(seg in ("..", ".") for seg in cleaned.split("/")):
        raise ToolError(f"{label} phải là đường dẫn tương đối hợp lệ")
    return cleaned


def _validate_verify_scope(scope: str | None, policy: SourcePolicy) -> str | None:
    if scope is None:
        return None
    trimmed = scope.strip()
    if not trimmed:
        return None
    if "\0" in trimmed or len(trimmed) > 512:
        raise ToolError("Phạm vi kiểm chứng (scope) không hợp lệ")
    if trimmed in ("working", "session"):
        return trimmed
    cleaned = _sanitize_verify_rel_path(trimmed, "scope")
    if not policy.allows(cleaned) or not policy.allows(cleaned, directory=True):
        raise protected_source()
    return cleaned


def _matches_verify_scope(rel_path: str, scope_prefix: str) -> bool:
    return rel_path == scope_prefix or rel_path.startswith(scope_prefix + "/")


def _normalize_verify_claims_arg(
    claims: list[dict[str, Any] | str] | str | None,
) -> list[dict[str, Any] | str] | None:
    if claims is None:
        return None
    if isinstance(claims, str):
        cleaned = claims.strip()
        if not cleaned or "\0" in claims or len(cleaned) > 4000:
            raise ToolError("claims không hợp lệ")
        return [cleaned]
    if len(claims) > 200:
        raise ToolError("Danh sách claims tối đa 200 mục")
    return claims


def _resolve_verify_files_for_scope(
    s: GraphStore,
    root: Path,
    policy: SourcePolicy,
    *,
    safe_files: list[str] | None,
    norm_scope: str | None,
    norm_base: str | None,
    norm_head: str | None,
) -> tuple[list[str] | None, bool]:
    path_scoped = norm_scope is not None and norm_scope not in ("working", "session")
    if not path_scoped or norm_scope is None:
        return safe_files, False
    if safe_files is not None:
        return [f for f in safe_files if _matches_verify_scope(f, norm_scope)], True
    if norm_base is None and norm_head is None:
        scoped = [
            fc.path
            for fc in read_changes(root, s).files
            if _matches_verify_scope(fc.path, norm_scope) and policy.allows(fc.path)
        ]
        return scoped, True
    eff_base_sha = resolve_git_sha(root, norm_base or "HEAD")
    eff_head_sha = (
        resolve_git_sha(root, norm_head)
        if norm_head and norm_head not in ("working_tree", "worktree", "INDEX")
        else None
    )
    if eff_base_sha is None:
        return None, True
    _, touched_hunks, _ = collect_git_diff_hunks(root, eff_base_sha, eff_head_sha, source=policy)
    return sorted(f for f in touched_hunks if _matches_verify_scope(f, norm_scope)), True


def _run_verify_changes_body(
    s: GraphStore,
    rt: McpRuntime,
    *,
    files: list[str] | None,
    include_http: bool,
    claims: list[dict[str, Any] | str] | str | None,
    include_hunks: bool,
    sections: list[str] | str | None,
    base: str | None,
    head: str | None,
    scope: str | None,
) -> dict[str, Any]:
    policy = SourcePolicy(rt.root, s.last_exclude())
    norm_claims = _normalize_verify_claims_arg(claims)
    norm_sections = _normalize_verify_sections_arg(sections)
    norm_base = _validate_verify_ref(base, "Mốc base")
    norm_head = _validate_verify_ref(head, "Mốc head")
    norm_scope = _validate_verify_scope(scope, policy)

    safe_files: list[str] | None = None
    if files is not None:
        safe_files = []
        for rel in files:
            cleaned = _sanitize_verify_rel_path(rel, "Đường dẫn tệp")
            if not policy.allows(cleaned):
                raise protected_source()
            if cleaned not in safe_files:
                safe_files.append(cleaned)

    eff_files, path_scoped = _resolve_verify_files_for_scope(
        s, rt.root, policy,
        safe_files=safe_files, norm_scope=norm_scope, norm_base=norm_base, norm_head=norm_head,
    )
    try:
        raw = run_verify(
            s,
            rt.root,
            files=eff_files,
            include_http=include_http,
            db_path=rt.graph_db,
            claims=norm_claims,
            source=policy,
            include_hunks=include_hunks,
            sections=norm_sections,
            base_ref=norm_base,
            head_ref=norm_head,
        )
    except ValueError as exc:
        raise ToolError(str(exc)) from exc

    if path_scoped and norm_scope is not None and norm_sections and (
        "doc_drift" in norm_sections or "all" in norm_sections
    ):
        full_dd: Any = (
            analyze_doc_drift(
                s,
                rt.root,
                files=None,
                base_ref=norm_base,
                head_ref=norm_head,
                renamed_symbols=list((raw.get("structural_delta") or {}).get("data", {}).get("renamed_symbols") or []),
                source=policy,
            )
            if files is None
            else (raw.get("doc_drift") or {})
        )
        if isinstance(full_dd, dict):
            scoped_items = [
                it for it in full_dd.get("items") or []
                if isinstance(it, dict) and (
                    _matches_verify_scope(str(it.get("doc_file") or ""), norm_scope)
                    or _matches_verify_scope(str(it.get("code_file") or ""), norm_scope)
                )
            ]
            raw["doc_drift"] = _filter_doc_drift_payload({**full_dd, "items": scoped_items}, policy)

    if norm_scope is not None:
        raw["scope"] = norm_scope

    return _filter_verify_result(raw, policy, ModelGraph(s, rt.root, source=policy))


def _register_verify_and_delta_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def get_architecture_delta(
        base: str | None = None,
        head: str | None = None,
        scope: str | None = None,
    ) -> dict:
        """So sánh chênh lệch kiến trúc (khối/liên kết thêm-xoá-đổi, mũi tên ngược chiều, chu trình mới)
        giữa hai bản chụp kiến trúc hoặc hai mốc Git (`base`, `head`, tuỳ chọn `scope`)."""
        def body(s: GraphStore) -> dict:
            policy = SourcePolicy(rt.root, s.last_exclude())
            raw = arch_delta_for_project(s, rt.root, base=base, head=head, scope=scope)
            return _filter_arch_delta_result(raw, policy, ModelGraph(s, rt.root, source=policy))

        return await rt.run("get_architecture_delta", body)

    @mcp.tool(annotations=READ_ONLY)
    async def verify_changes(
        files: list[str] | None = None,
        include_http: bool = True,
        claims: list[dict[str, Any] | str] | str | None = None,
        include_hunks: bool = False,
        sections: list[str] | str | None = None,
        base: str | None = None,
        head: str | None = None,
        scope: str | None = None,
    ) -> dict:
        """Chạy kiểm chứng tất định 4 lớp chỉ đọc (Structural Delta, LSP Diagnostics, quy tắc kiến trúc,
        test mục tiêu & điểm rủi ro 4 bậc) cho các tệp thay đổi hiện tại hoặc danh sách `files` chỉ định.
        Hỗ trợ `include_hunks=True`, `sections` (`doc_drift`, `taint_delta`, `signature_diff`,
        `caller_snapshots`/`callers`, `hunks`, `contracts`, `all`), `base`/`head`, `scope` (`working`|`session`|path)
        và `claims` để kiểm chứng nhận định."""
        return await rt.run(
            "verify_changes",
            lambda s: _run_verify_changes_body(
                s,
                rt,
                files=files,
                include_http=include_http,
                claims=claims,
                include_hunks=include_hunks,
                sections=sections,
                base=base,
                head=head,
                scope=scope,
            ),
        )


    @mcp.tool(annotations=READ_ONLY)
    async def get_diagnostics(
        scope: Literal["file", "changed", "project"] = "project",
        sources: list[str] | str | None = None,
        severities: list[str] | str | None = None,
        file: str | None = None,
        include_ast_rules: bool = True,
        include_parser: bool = True,
        include_scip: bool = True,
        include_stale: bool = True,
        limit: int = 200,
        view: Literal["unified", "traceback"] | None = None,
        traceback_text: str | None = None,
        selected_candidates: dict[str, str] | dict[int, str] | None = None,
    ) -> dict:
        """Hợp nhất chẩn đoán từ nhiều nguồn (SCIP, Parser, AST rules) kèm độ mới và lọc `SourcePolicy`.
        Đặt `view="traceback"` kèm `traceback_text` để điều tra dấu vết lỗi runtime: phân giải khung gọi,
        đối chiếu ứng viên đa hình và kiểm tra bằng chứng AST/chẩn đoán (G029)."""
        if view not in (None, "unified", "traceback"):
            raise ToolError(f"Chế độ xem get_diagnostics không hợp lệ: {view}")
        if view == "traceback" and (not traceback_text or not traceback_text.strip()):
            raise ToolError("Cần truyền traceback_text khi view='traceback'")

        def body(s: GraphStore) -> dict:
            policy = SourcePolicy(rt.root, s.last_exclude())
            if view == "traceback":
                assert traceback_text is not None
                parsed_candidates: dict[int, str] | None = None
                if selected_candidates is not None:
                    try:
                        parsed_candidates = {int(k): str(v) for k, v in selected_candidates.items()}
                    except (TypeError, ValueError) as exc:
                        raise ToolError(f"selected_candidates không hợp lệ: {exc}") from exc
                try:
                    res = investigate_traceback(
                        s,
                        rt.root,
                        traceback_text,
                        source_policy=policy,
                        selected_candidates=parsed_candidates,
                        include_ast_rules=include_ast_rules,
                    )
                except PermissionError as exc:
                    raise protected_source() from exc
                except ValueError as exc:
                    raise ToolError(str(exc)) from exc
                return ModelGraph(s, rt.root, source=policy).filter(res)

            req_sources = _parse_csv_list(sources)
            req_severities = _parse_csv_list(severities)
            try:
                res = unify_diagnostics(
                    s,
                    rt.root,
                    scope=scope,
                    sources=req_sources,
                    severities=req_severities,
                    file=file,
                    include_ast_rules=include_ast_rules,
                    include_parser=include_parser,
                    include_scip=include_scip,
                    include_stale=include_stale,
                    limit=max(1, min(limit, 500)),
                    source_policy=policy,
                )
            except PermissionError as exc:
                raise protected_source() from exc
            except ValueError as exc:
                raise ToolError(str(exc)) from exc
            return ModelGraph(s, rt.root, source=policy).filter(res)

        return await rt.run("get_diagnostics", body)


_ARCH_SECTIONS = frozenset({"coupling", "hyperedges"})


def _parse_csv_list(raw: list[str] | str | None) -> list[str] | None:
    if raw is None:
        return None
    if isinstance(raw, str):
        items = [part.strip() for part in raw.split(",") if part.strip()]
        return items or None
    items = [str(part).strip() for part in raw if str(part).strip()]
    return items or None


def _parse_arch_sections(sections: list[str] | str | None) -> list[str]:
    items = _parse_csv_list(sections)
    if not items:
        return []
    normalized = [item.lower() for item in items]
    invalid = [item for item in normalized if item not in _ARCH_SECTIONS]
    if invalid:
        raise ToolError(f"Mục kiến trúc không hợp lệ: {', '.join(invalid)}")
    return list(dict.fromkeys(normalized))


def _attach_arch_sections(
    payload: dict[str, Any],
    *,
    sections: list[str],
    store: GraphStore,
    root: Any,
    parent: str | None,
    scope: CouplingScope,
    policy: SourcePolicy,
) -> dict[str, Any]:
    if not sections:
        return payload
    out = dict(payload)
    if "coupling" in sections:
        out["coupling"] = compute_coupling_report(
            store.conn,
            scope=scope,
            parent=parent or None,
            root=root,
            source=policy,
        )
    if "hyperedges" in sections:
        out["hyperedges"] = build_hyperedge_layer(
            store.conn,
            projection="file",
            source=policy,
            keep_file=policy.allows,
        )
    return ModelGraph(store, root, source=policy).filter(out)


def _architecture_features_body(rt: McpRuntime, s: GraphStore, parent: str | None) -> dict:
    policy = SourcePolicy(rt.root, s.last_exclude())
    ov = build_overview(s, rt.root, keep_file=policy.allows)
    groups = list(ov.get("feature_groups") or [])
    if parent:
        groups = [g for g in groups if g.get("id") == parent or g.get("package") == parent]
    return {
        "view": "features",
        "parent": parent,
        "feature_groups": groups,
        "ungrouped_overview": ov.get("ungrouped_overview") if not parent else None,
        "evidence": ov.get("evidence") or [],
    }


def _parse_evidence_edge(edge: dict[str, Any] | None) -> tuple[str, str, int | None]:
    if not isinstance(edge, dict):
        raise ToolError("edge phải là dict chứa source_id, target_id và tuỳ chọn line")
    source_id = edge.get("source_id")
    target_id = edge.get("target_id")
    if (
        not isinstance(source_id, str)
        or not source_id.strip()
        or not isinstance(target_id, str)
        or not target_id.strip()
    ):
        raise ToolError("edge cần source_id và target_id hợp lệ")
    raw_line = edge.get("line")
    if raw_line is None:
        return source_id, target_id, None
    if isinstance(raw_line, bool) or not isinstance(raw_line, int) or raw_line < 1:
        raise ToolError("edge.line phải là số nguyên >= 1")
    return source_id, target_id, raw_line


async def _run_get_evidence(
    rt: McpRuntime,
    from_block: str | None,
    to_block: str | None,
    limit: int,
    edge: dict[str, Any] | None,
    claim: dict[str, Any] | str | None = None,
    view: Literal["diagram_diff"] | None = None,
    diagram_source: str | None = None,
    diagram_format: Literal["mermaid", "drawio", "excalidraw", "svg"] = "mermaid",
    scope_node_ids: list[str] | None = None,
) -> list[dict] | dict:
    has_from = bool(from_block and str(from_block).strip())
    has_to = bool(to_block and str(to_block).strip())
    has_blocks = has_from or has_to
    has_edge = edge is not None
    has_claim = claim is not None
    has_diff = view is not None or diagram_source is not None
    selected_count = int(has_blocks) + int(has_edge) + int(has_claim) + int(has_diff)
    if selected_count > 1:
        raise ToolError(
            json.dumps(
                {
                    "error": "evidence_selector_conflict",
                    "message": "Chỉ cung cấp đúng một trong bốn: (from_block, to_block), edge, claim hoặc view='diagram_diff'",
                },
                ensure_ascii=False,
            )
        )
    if selected_count == 0:
        raise ToolError(
            json.dumps(
                {
                    "error": "evidence_selector_missing",
                    "message": "Phải cung cấp đúng một trong bốn: (from_block và to_block), edge, claim hoặc view='diagram_diff'",
                },
                ensure_ascii=False,
            )
        )
    if has_diff:
        if view is not None and view != "diagram_diff":
            raise ToolError(f"Chế độ evidence không hợp lệ: {view}")
        if not diagram_source or not str(diagram_source).strip():
            raise ToolError("Cần diagram_source khi view='diagram_diff'")

        def diff_body(s: GraphStore) -> dict:
            policy = SourcePolicy(rt.root, s.last_exclude())
            model = ModelGraph(s, rt.root, source=policy)
            if scope_node_ids:
                for nid in scope_node_ids:
                    if not model.allows_node(nid):
                        raise protected_source()
            try:
                res = evidence_for(
                    s,
                    view="diagram_diff",
                    diagram_source=diagram_source,
                    diagram_format=diagram_format,
                    scope_node_ids=scope_node_ids,
                    source=policy,
                )
            except ValueError as exc:
                raise ToolError(str(exc)) from exc
            return model.filter(res)

        return await rt.run("get_evidence", diff_body)
    if has_blocks:
        if not (has_from and has_to):
            raise ToolError(
                json.dumps(
                    {
                        "error": "evidence_block_incomplete",
                        "message": "Cần cả from_block và to_block",
                    },
                    ensure_ascii=False,
                )
            )
        assert from_block is not None and to_block is not None
        return await rt.run(
            "get_evidence",
            lambda s: evidence_json(s.conn, from_block, to_block, max(1, min(limit, 200))),
        )
    if has_claim:
        if not isinstance(claim, (dict, str)):
            raise ToolError(
                json.dumps(
                    {
                        "error": "evidence_claim_invalid",
                        "message": "claim phải là dict hoặc chuỗi",
                    },
                    ensure_ascii=False,
                )
            )
        if isinstance(claim, str) and not claim.strip():
            raise ToolError(
                json.dumps(
                    {
                        "error": "evidence_claim_empty",
                        "message": "claim không được rỗng",
                    },
                    ensure_ascii=False,
                )
            )

        def claim_body(s: GraphStore) -> dict:
            try:
                return evidence_for(
                    s,
                    claim=claim,
                    limit=max(1, min(limit, 200)),
                    root=rt.root,
                    source=SourcePolicy(rt.root, s.last_exclude()),
                )
            except ValueError as exc:
                raise ToolError(str(exc)) from exc

        return await rt.run("get_evidence", claim_body)

    source_id, target_id, line_val = _parse_evidence_edge(edge)
    return await rt.run(
        "get_evidence",
        lambda s: edge_evidence(
            s,
            source_id=source_id,
            target_id=target_id,
            line=line_val,
            source=SourcePolicy(rt.root, s.last_exclude()),
        ),
        (source_id, target_id),
    )


def _parse_mcp_json_or_str(raw: str | None) -> str | dict[str, Any] | None:
    if raw is None:
        return None
    stripped = raw.strip()
    if stripped.startswith("{"):
        try:
            parsed = json.loads(stripped)
            if isinstance(parsed, dict):
                return parsed
        except ValueError:
            pass
    return raw


def _filter_cochange_payload(raw: dict[str, Any], policy: SourcePolicy) -> dict[str, Any]:
    pairs = [
        p for p in raw.get("pairs") or []
        if policy.allows(str(p.get("file_a") or "")) and policy.allows(str(p.get("file_b") or ""))
    ]
    missing_partners = [
        m for m in raw.get("missing_partners") or []
        if policy.allows(str(m.get("changed_file") or "")) and policy.allows(str(m.get("partner_file") or ""))
    ]
    commits = []
    for c in raw.get("commits") or []:
        c_files = [str(f) for f in c.get("files") or [] if policy.allows(str(f))]
        commits.append({**c, "files": c_files})
    return {
        **raw,
        "pairs": pairs,
        "missing_partners": missing_partners,
        "commits": commits,
        "coupling_max": pairs[0].get("coupling_max") if pairs else None,
    }


def _attach_cochange_to_impact(
    res: dict[str, Any],
    root: Path,
    policy: SourcePolicy,
    target_files: list[str],
) -> dict[str, Any]:
    safe_targets = [f for f in target_files if f and f != EXTERNAL_FILE and policy.allows(f)]
    raw_cochange = git_coupling_report(root, target_files=safe_targets)
    filtered = _filter_cochange_payload(raw_cochange, policy)
    return {
        **res,
        "cochange": filtered,
        "missing_partners": list(filtered["missing_partners"]),
    }


async def _run_get_impact(
    rt: McpRuntime,
    node_id: str | None,
    include_http: bool,
    incompatible_calls: bool,
    token_budget: int | None,
    anchor: str | None = None,
    diff_scope: str | None = None,
    include_cochange: bool = False,
) -> dict:
    budget = _validate_token_budget(token_budget)
    if anchor is not None or diff_scope is not None:
        def anchor_body(s: GraphStore) -> dict:
            policy = SourcePolicy(rt.root, s.last_exclude())
            res = impact_for_anchor(
                s,
                anchor=_parse_mcp_json_or_str(anchor),
                diff_scope=_parse_mcp_json_or_str(diff_scope),
                node_id=node_id,
                include_http=include_http,
                incompatible_calls=incompatible_calls,
                root=rt.root,
                db_path=rt.graph_db,
                source=policy,
            )
            if not include_cochange:
                return res
            targets: list[str] = []
            cur_file = (res.get("cursor") or {}).get("file") if isinstance(res.get("cursor"), dict) else None
            node_file = (res.get("node") or {}).get("file") if isinstance(res.get("node"), dict) else None
            for cand in (cur_file, node_file):
                if isinstance(cand, str) and cand and cand not in targets:
                    targets.append(cand)
            return _attach_cochange_to_impact(res, rt.root, policy, targets)

        guard = (node_id,) if node_id else ()
        res = await rt.run("get_impact", anchor_body, guard)
        return _enforce_impact_budget(res, budget) if budget is not None else res

    if node_id is None:
        def changes_body(s: GraphStore) -> dict:
            policy = SourcePolicy(rt.root, s.last_exclude())
            res = changes_json(s, rt.root, include_http=include_http, source=policy)
            if incompatible_calls:
                changed_pks = [
                    s.pk_of(n["id"])
                    for n in res.get("changed_nodes") or []
                    if s.get_node(n["id"]) is not None
                ]
                res["incompatible_calls"] = incompatible_calls_for_pks(
                    s,
                    changed_pks,
                    root=rt.root,
                    source=policy,
                    expand_containers=False,
                )
            if not include_cochange:
                return res
            targets = [str(f["path"]) for f in res.get("changed_files") or [] if isinstance(f, dict) and f.get("path")]
            return _attach_cochange_to_impact(res, rt.root, policy, targets)

        res = await rt.run("get_impact", changes_body)
        return _enforce_impact_budget(res, budget) if budget is not None else res

    def body(s: GraphStore) -> dict:
        policy = SourcePolicy(rt.root, s.last_exclude())
        try:
            res = impact_of(
                s,
                node_id,
                include_http=include_http,
                incompatible_calls=incompatible_calls,
                root=rt.root,
                source=policy,
            )
        except KeyError as exc:
            raise ToolError(f"Không có nút {node_id}") from exc
        if not include_cochange:
            return res
        nfile = (res.get("node") or {}).get("file") if isinstance(res.get("node"), dict) else None
        targets = [str(nfile)] if isinstance(nfile, str) and nfile else []
        return _attach_cochange_to_impact(res, rt.root, policy, targets)

    res = await rt.run("get_impact", body, (node_id,))
    return _enforce_impact_budget(res, budget) if budget is not None else res


async def _run_affected(
    rt: McpRuntime,
    seed: str | list[str],
    relation_filter: str,
    depth: int,
    exclude_hubs: bool,
    exclude_hubs_percentile: float | None,
    project_path: str | None,
    include_http: bool | None,
    token_budget: int | None,
) -> dict:
    budget = _validate_token_budget(token_budget)

    def work() -> dict:
        rt.check_project_path(project_path)

        def body(s: GraphStore) -> dict:
            try:
                return affected_query(
                    s,
                    seed,
                    root=rt.root,
                    relation_filter=relation_filter or None,
                    depth=depth,
                    exclude_hubs=exclude_hubs,
                    exclude_hubs_percentile=exclude_hubs_percentile,
                    source=SourcePolicy(rt.root, s.last_exclude()),
                    include_http=include_http,
                )
            except ValueError as exc:
                raise ToolError(str(exc)) from exc

        res = rt.run_sync("affected", body)
        return _enforce_affected_budget(res, budget) if budget is not None else res

    return await offload("affected", work)


async def _run_get_arch_pattern(
    rt: McpRuntime,
    lang: Literal["vi", "en"],
    sections: list[str] | str | None,
    exclude_edges: list[Any] | None,
    scope: Literal["file", "module", "symbol"],
) -> dict:
    requested_sections: set[str] | None = None
    if sections is not None:
        raw_list = [sections] if isinstance(sections, str) else list(sections)
        requested_sections = {
            part.strip().lower()
            for item in raw_list
            for part in str(item).split(",")
            if part.strip()
        }
        unknown = requested_sections - {"pattern", "cycles"}
        if unknown:
            raise ToolError(f"section không hợp lệ: {sorted(unknown)!r}")

    def body(s: GraphStore) -> dict:
        policy = SourcePolicy(rt.root, s.last_exclude())
        payload = detect_arch_pattern(
            s,
            rt.root,
            lang=lang,
            keep_file=policy.allows,
        )
        if requested_sections is not None and "cycles" in requested_sections:
            try:
                raw_cycles = analyze_cycles(
                    s.conn,
                    scope=scope,
                    exclude_edges=exclude_edges,
                    source=policy,
                    root=rt.root,
                )
            except ValueError as exc:
                raise ToolError(str(exc)) from exc
            model = ModelGraph(s, rt.root, source=policy)
            filtered_cycles = model.filter_cycles(raw_cycles)
            if scope != "file":
                filtered_cycles = model.filter(filtered_cycles)
            payload = {**payload, "cycles": filtered_cycles}
        return payload

    return await rt.run("get_arch_pattern", body)


def _run_shortest_path_sync(
    rt: McpRuntime,
    source: str,
    target: str,
    max_hops: int | None,
    undirected: bool,
    directed: bool | None,
    project_path: str | None,
    alternatives: int,
    relations: list[str] | str | None,
    direction: Literal["out", "in", "both"] | None,
) -> str | dict:
    has_ext = alternatives != 1 or relations is not None or direction is not None
    if has_ext:
        rt.check_project_path(project_path)
    else:
        text = rt.vendor_text("shortest_path", {
            "source": source, "target": target,
            "max_hops": 8 if max_hops is None else max_hops,
            "undirected": (not directed) if directed is not None else undirected,
        }, project_path)
        if text is not None:
            return text
    go_directed = directed if directed is not None else not undirected
    hops = max(1, min(4 if max_hops is None else max_hops, 8))

    def body(s: GraphStore) -> dict:
        try:
            if not has_ext:
                return rt.find_paths_fn(s, [source, target], hops, go_directed)
            policy = SourcePolicy(rt.root, s.last_exclude())
            return rt.find_paths_fn(
                s,
                [source, target],
                hops,
                go_directed,
                relations=relations,
                direction=direction,
                alternatives=alternatives,
                source=policy,
            )
        except KeyError as exc:
            raise ToolError(f"Không có nút {exc.args[0]}") from exc
        except ValueError as exc:
            raise ToolError(str(exc)) from exc

    return rt.run_sync("shortest_path", body, (source, target))


def _arch_deployment_body(
    s: GraphStore,
    rt: McpRuntime,
    *,
    req_sections: list[str],
    parent: str | None,
    scope: CouplingScope,
    lang: Literal["vi", "en"],
) -> dict:
    policy = SourcePolicy(rt.root, s.last_exclude())
    base = build_deployment_view(s, rt.root, keep_file=policy.allows, lang=lang)
    payload = _attach_arch_sections(
        base,
        sections=req_sections,
        store=s,
        root=rt.root,
        parent=parent,
        scope=scope,
        policy=policy,
    )
    return ModelGraph(s, rt.root, source=policy).filter(payload)


def _arch_c4_body(
    s: GraphStore,
    rt: McpRuntime,
    *,
    req_sections: list[str],
    parent: str | None,
    scope: CouplingScope,
    lang: Literal["vi", "en"],
    projection: Literal["structure", "sequence", "deployment"] | None,
    level: Literal["context", "container", "component"],
) -> dict:
    policy = SourcePolicy(rt.root, s.last_exclude())
    try:
        base = build_c4(
            s,
            rt.root,
            keep_file=policy.allows,
            lang=lang,
            projection=projection,
            level=level,
        )
    except ValueError as exc:
        raise ToolError(str(exc)) from exc
    payload = _attach_arch_sections(
        base,
        sections=req_sections,
        store=s,
        root=rt.root,
        parent=parent,
        scope=scope,
        policy=policy,
    )
    return ModelGraph(s, rt.root, source=policy).filter(payload)


def _arch_atlas_body(
    s: GraphStore,
    rt: McpRuntime,
    *,
    req_sections: list[str],
    parent: str | None,
    scope: CouplingScope,
    lang: Literal["vi", "en"],
    detail: int,
    mode: AtlasMode | None,
    webgl_available: bool,
    reduced_motion: bool,
    selected_id: str | None,
    scene_id: str | None,
    community_filter: list[str] | str | None,
    relation_filter: list[str] | str | None,
    search_query: str | None,
    evidence_only: bool,
) -> dict:
    policy = SourcePolicy(rt.root, s.last_exclude())
    comm_val: list[str] | str | None = (
        _parse_csv_list(community_filter) if isinstance(community_filter, str) else community_filter
    )
    rel_val: list[str] | str | None = (
        _parse_csv_list(relation_filter) if isinstance(relation_filter, str) else relation_filter
    )
    try:
        base = build_atlas(
            s.conn,
            parent=parent or None,
            detail=max(1, min(detail, 2000)),
            source=policy,
            keep_file=policy.allows,
            mode=mode,
            webgl_available=webgl_available,
            reduced_motion=reduced_motion,
            selected_id=selected_id,
            scene_id=scene_id,
            community_filter=comm_val,
            relation_filter=rel_val,
            search_query=search_query,
            evidence_only=evidence_only,
            locale=lang,
        )
    except UnknownBlock as exc:
        raise ApiError(404, "unknown_block", f"Không có khối {parent}") from exc
    except ValueError as exc:
        raise ToolError(str(exc)) from exc
    payload = _attach_arch_sections(
        base,
        sections=req_sections,
        store=s,
        root=rt.root,
        parent=parent,
        scope=scope,
        policy=policy,
    )
    return ModelGraph(s, rt.root, source=policy).filter(payload)


async def _run_get_architecture(
    rt: McpRuntime,
    parent: str | None,
    view: Literal["blocks", "features", "folder", "logic", "capability", "swimlane", "c4", "deployment", "story", "atlas"],
    focus: str | None,
    sections: list[str] | str | None,
    scope: CouplingScope,
    lang: Literal["vi", "en"],
    projection: Literal["structure", "sequence", "deployment"] | None = None,
    level: Literal["context", "container", "component"] = "container",
    *,
    detail: int = 400,
    mode: AtlasMode | None = None,
    webgl_available: bool = True,
    reduced_motion: bool = False,
    selected_id: str | None = None,
    scene_id: str | None = None,
    community_filter: list[str] | str | None = None,
    relation_filter: list[str] | str | None = None,
    search_query: str | None = None,
    evidence_only: bool = False,
) -> dict:
    if view not in ("features", "story", "deployment") and view not in ARCH_VIEWS:
        raise ToolError(f"Chế độ xem kiến trúc không hợp lệ: {view}")
    if projection is not None and view != "c4":
        raise ToolError("Tham số projection chỉ dùng cùng view='c4'")
    req_sections = _parse_arch_sections(sections)
    if view == "atlas":
        return await rt.run(
            "get_architecture",
            lambda s: _arch_atlas_body(
                s,
                rt,
                req_sections=req_sections,
                parent=parent,
                scope=scope,
                lang=lang,
                detail=detail,
                mode=mode,
                webgl_available=webgl_available,
                reduced_motion=reduced_motion,
                selected_id=selected_id,
                scene_id=scene_id,
                community_filter=community_filter,
                relation_filter=relation_filter,
                search_query=search_query,
                evidence_only=evidence_only,
            ),
        )
    if view == "deployment":
        return await rt.run(
            "get_architecture",
            lambda s: _arch_deployment_body(
                s, rt, req_sections=req_sections, parent=parent, scope=scope, lang=lang,
            ),
        )
    if view == "c4" and (projection is not None or level != "container"):
        return await rt.run(
            "get_architecture",
            lambda s: _arch_c4_body(
                s,
                rt,
                req_sections=req_sections,
                parent=parent,
                scope=scope,
                lang=lang,
                projection=projection,
                level=level,
            ),
        )
    if view == "story":
        return await rt.run(
            "get_architecture",
            lambda s: _arch_story_body(
                s, rt, req_sections=req_sections, parent=parent, focus=focus, scope=scope, lang=lang,
            ),
        )
    if view == "features":
        return await rt.run(
            "get_architecture",
            lambda s: _arch_features_body(s, rt, req_sections=req_sections, parent=parent, scope=scope),
        )
    if view == "blocks" and focus is None:
        return await rt.run(
            "get_architecture",
            lambda s: _arch_blocks_body(s, rt, req_sections=req_sections, parent=parent, scope=scope),
        )
    return await rt.run(
        "get_architecture",
        lambda s: _arch_proj_body(s, rt, view=view, req_sections=req_sections, parent=parent, focus=focus, scope=scope),
    )


def _arch_story_body(
    s: GraphStore,
    rt: McpRuntime,
    *,
    req_sections: list[str],
    parent: str | None,
    focus: str | None,
    scope: CouplingScope,
    lang: Literal["vi", "en"],
) -> dict:
    policy = SourcePolicy(rt.root, s.last_exclude())
    model = ModelGraph(s, rt.root, source=policy)
    if focus is not None and (not model.allows_node(focus) or not model._allows_ref(_focus_to_canonical(focus))):
        raise protected_source()
    try:
        story = build_architecture_story(
            s,
            project_id=s.project_id() or rt.project_id(),
            parent_block=parent or None,
            focus_node_ids=[focus] if focus else None,
            lang=lang,
            source=policy,
            root=rt.root,
        )
    except ValueError as exc:
        raise ToolError(str(exc)) from exc
    except UnknownBlock as exc:
        raise ApiError(404, "unknown_block", f"Không có khối {parent}") from exc
    payload = _attach_arch_sections(
        story,
        sections=req_sections,
        store=s,
        root=rt.root,
        parent=parent,
        scope=scope,
        policy=policy,
    )
    return model.filter(payload)


def _arch_features_body(
    s: GraphStore,
    rt: McpRuntime,
    *,
    req_sections: list[str],
    parent: str | None,
    scope: CouplingScope,
) -> dict:
    base = _architecture_features_body(rt, s, parent)
    if not req_sections:
        return base
    policy = SourcePolicy(rt.root, s.last_exclude())
    return _attach_arch_sections(
        base,
        sections=req_sections,
        store=s,
        root=rt.root,
        parent=parent,
        scope=scope,
        policy=policy,
    )


def _arch_blocks_body(
    s: GraphStore,
    rt: McpRuntime,
    *,
    req_sections: list[str],
    parent: str | None,
    scope: CouplingScope,
) -> dict:
    base = architecture_json(s.conn, parent)
    if not req_sections:
        return base
    policy = SourcePolicy(rt.root, s.last_exclude())
    return _attach_arch_sections(
        base,
        sections=req_sections,
        store=s,
        root=rt.root,
        parent=parent,
        scope=scope,
        policy=policy,
    )


def _arch_proj_body(
    s: GraphStore,
    rt: McpRuntime,
    *,
    view: str,
    req_sections: list[str],
    parent: str | None,
    focus: str | None,
    scope: CouplingScope,
) -> dict:
    policy = SourcePolicy(rt.root, s.last_exclude())
    if focus is not None:
        model = ModelGraph(s, rt.root, source=policy)
        if not model._allows_ref(_focus_to_canonical(focus)):
            raise protected_source()
    try:
        base = build_architecture_projection(
            s.conn,
            view=view,
            parent=parent or None,
            focus=focus,
            root=rt.root,
            keep_file=policy.allows,
        )
    except UnknownBlock as exc:
        raise ApiError(404, "unknown_block", f"Không có khối {parent}") from exc
    return _attach_arch_sections(
        base,
        sections=req_sections,
        store=s,
        root=rt.root,
        parent=parent,
        scope=scope,
        policy=policy,
    )


def _register_path_and_arch_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def get_architecture(
        parent: str | None = None,
        view: Literal["blocks", "features", "folder", "logic", "capability", "swimlane", "c4", "deployment", "story", "atlas"] = "blocks",
        focus: str | None = None,
        sections: list[str] | str | None = None,
        scope: CouplingScope = "module",
        lang: Literal["vi", "en"] = "vi",
        projection: Literal["structure", "sequence", "deployment"] | None = None,
        level: Literal["context", "container", "component"] = "container",
        detail: int = 400,
        mode: AtlasMode | None = None,
        webgl_available: bool = True,
        reduced_motion: bool = False,
        selected_id: str | None = None,
        scene_id: str | None = None,
        community_filter: list[str] | str | None = None,
        relation_filter: list[str] | str | None = None,
        search_query: str | None = None,
        evidence_only: bool = False,
    ) -> dict:
        """Bản đồ kiến trúc: mặc định `view="blocks"` (tối đa 12 khối và mũi tên đếm IMPORTS/CALLS; `parent` = id khối).
        Hỗ trợ phép chiếu `folder`, `logic`, `capability`, `swimlane`, `c4` (kèm `projection="structure"|"sequence"|"deployment"`,
        `level="context"|"container"|"component"` hoặc `focus`), `view="deployment"` (hạ tầng/mạng/CI-CD),
        `view="features"` (`feature_groups`), `view="story"`, `view="atlas"` (Architecture Atlas 2D/danh sách với marker bằng chứng),
        và `sections` (`"coupling"`, `"hyperedges"`) đã lọc qua `SourcePolicy`."""
        return await _run_get_architecture(
            rt,
            parent,
            view,
            focus,
            sections,
            scope,
            lang,
            projection,
            level,
            detail=detail,
            mode=mode,
            webgl_available=webgl_available,
            reduced_motion=reduced_motion,
            selected_id=selected_id,
            scene_id=scene_id,
            community_filter=community_filter,
            relation_filter=relation_filter,
            search_query=search_query,
            evidence_only=evidence_only,
        )

    @mcp.tool(annotations=READ_ONLY)
    async def get_evidence(
        from_block: str | None = None,
        to_block: str | None = None,
        limit: int = 50,
        edge: dict[str, Any] | None = None,
        claim: dict[str, Any] | str | None = None,
        view: Literal["diagram_diff"] | None = None,
        diagram_source: str | None = None,
        diagram_format: Literal["mermaid", "drawio", "excalidraw", "svg"] = "mermaid",
        scope_node_ids: list[str] | None = None,
    ) -> list[dict] | dict:
        """Bằng chứng tệp:dòng cho mũi tên giữa hai khối (`from_block`, `to_block`), chuỗi phân giải của một cạnh
        (`edge={"source_id": ..., "target_id": ..., "line": ...}`), đối chiếu nhận định (`claim`),
        hoặc đối chiếu sơ đồ kiến trúc với đồ thị hiện tại (`view="diagram_diff"`, `diagram_source`).
        Bắt buộc truyền đúng một trong bốn dạng (XOR)."""
        return await _run_get_evidence(
            rt,
            from_block,
            to_block,
            limit,
            edge,
            claim,
            view=view,
            diagram_source=diagram_source,
            diagram_format=diagram_format,
            scope_node_ids=scope_node_ids,
        )

    @mcp.tool(annotations=READ_ONLY)
    async def get_arch_pattern(
        lang: Literal["vi", "en"] = "vi",
        sections: list[str] | str | None = None,
        exclude_edges: list[Any] | None = None,
        scope: Literal["file", "module", "symbol"] = "file",
    ) -> dict:
        """Nhận diện mô hình kiến trúc mã nguồn (Clean, Layered, MVC, MVVM, Feature-based...), các tầng thực tế, luồng phụ thuộc và vi phạm tầng.

        Khi `sections` có `"cycles"`, phân tích thêm thành phần liên thông mạnh / chu trình (hỗ trợ `scope` = `file`|`module`|`symbol`, `exclude_edges` để mô phỏng cắt cạnh) đã lọc `SourcePolicy` và giữ cảnh báo `partial_scan`.
        """
        return await _run_get_arch_pattern(rt, lang, sections, exclude_edges, scope)

    @mcp.tool(annotations=READ_ONLY)
    async def get_impact(
        node_id: str | None = None,
        include_http: bool = True,
        incompatible_calls: bool = False,
        token_budget: int | None = None,
        anchor: str | None = None,
        diff_scope: str | None = None,
        include_cochange: bool = False,
    ) -> dict:
        """Vùng ảnh hưởng. Không tham số: thay đổi chưa commit (hoặc so với lần lập chỉ mục nếu không có Git),
        vùng ảnh hưởng, test liên quan và hàm đổi chưa có test. Có `node_id` hoặc `anchor` + `diff_scope`:
        vùng ảnh hưởng của riêng tệp/symbol hoặc con trỏ diff (`file:line:left|right`) kèm test đã phân loại bằng chứng.
        `include_http=True` (mặc định) lan truyền cả xuyên tuyến `HTTP_CALLS`/`HANDLES`.
        `incompatible_calls=True` gắn thêm danh sách lời gọi trực tiếp không tương thích hoặc cần rà soát chữ ký.
        `include_cochange=True` ghép thêm `cochange` và `missing_partners` từ lịch sử đồng thay đổi Git.
        `token_budget`: nếu vượt ngân sách ở phần cốt lõi (`changed` + `d=1` + `confirmed_break`), trả lỗi fail-closed.
        Dựa trên đồ thị đã lập chỉ mục; không tự lập chỉ mục lại."""
        return await _run_get_impact(
            rt,
            node_id,
            include_http,
            incompatible_calls,
            token_budget,
            anchor,
            diff_scope,
            include_cochange=include_cochange,
        )

    @mcp.tool(annotations=READ_ONLY)
    async def affected(
        seed: str | list[str],
        relation_filter: str = "",
        depth: int = 2,
        exclude_hubs: bool = False,
        exclude_hubs_percentile: float | None = None,
        project_path: str | None = None,
        include_http: bool | None = None,
        token_budget: int | None = None,
    ) -> dict:
        """Truy vết ảnh hưởng ngược từ một hoặc nhiều hạt giống (nút/tệp) trên SQLite (tool #12 khớp Graphify).

        Hỗ trợ lọc quan hệ (`relation_filter`, vd. "calls,imports"), độ sâu `depth` (1–6),
        bỏ nút hub (`exclude_hubs` / `exclude_hubs_percentile`), lan truyền xuyên HTTP (`include_http`),
        đối chiếu chữ ký (`compatibility_status`) và kiểm soát ngân sách fail-closed (`token_budget`).
        """
        return await _run_affected(
            rt,
            seed,
            relation_filter,
            depth,
            exclude_hubs,
            exclude_hubs_percentile,
            project_path,
            include_http,
            token_budget,
        )

    @mcp.tool(annotations=READ_ONLY)
    async def shortest_path(
        source: str,
        target: str,
        max_hops: int | None = None,
        undirected: bool = False,
        directed: bool | None = None,
        project_path: str | None = None,
        alternatives: int = 1,
        relations: list[str] | str | None = None,
        direction: Literal["out", "in", "both"] | None = None,
    ) -> str | dict:
        """Find the shortest path between two concepts in the knowledge graph. Follows stored edge
        direction by default; set `undirected=true` to ignore it. Ends with the path's confidence.

        `source`/`target`: nhãn hoặc id nút. `max_hops`: số bước tối đa (1–8) — bỏ trống thì 8 khi có
        `.nexgraph/graph.json`, 4 khi chưa có (như NexGraph trước đây). `directed` là tên cũ
        (nghịch đảo của `undirected`), vẫn nhận. Hỗ trợ `alternatives` (1–5 đường thay thế), `relations`
        và `direction` (`out`|`in`|`both`) — khi dùng các tham số mở rộng sẽ bỏ qua `vendor_text` và lọc `SourcePolicy`.
        """
        return await offload(
            "shortest_path",
            lambda: _run_shortest_path_sync(
                rt, source, target, max_hops, undirected, directed, project_path, alternatives, relations, direction
            ),
        )


def _run_get_community_sync(
    rt: McpRuntime,
    community_id: int | str,
    limit: int,
    token_budget: int,
    project_path: str | None,
    include_boundary: bool,
    sections: list[str] | str | None = None,
) -> str | dict:
    raw = str(community_id)
    candidate = raw[4:] if raw.startswith("com:") else raw
    try:
        cid: int | str = int(candidate)
    except ValueError:
        cid = community_id  # không phải số: để vendor báo lỗi như bản gốc
    requested_sections: set[str] | None = None
    if sections is not None:
        raw_list = [sections] if isinstance(sections, str) else list(sections)
        requested_sections = {
            part.strip().lower()
            for item in raw_list
            for part in str(item).split(",")
            if part.strip()
        }
        unknown = requested_sections - {"community", "boundary", "guide", "hyperedges"}
        if unknown:
            raise ToolError(f"section không hợp lệ: {sorted(unknown)!r}")
    want_guide = bool(requested_sections and "guide" in requested_sections)
    want_boundary = include_boundary or bool(requested_sections and "boundary" in requested_sections)
    want_hyperedges = bool(requested_sections and "hyperedges" in requested_sections)
    if not want_boundary and not want_guide and not want_hyperedges:
        text = rt.vendor_text("get_community", {
            "community_id": cid, "token_budget": token_budget,
        }, project_path)
        if text is not None:
            return text
        return rt.run_sync("get_community", lambda s: _trim_community_to_budget(
            community_json(s, f"com:{cid}" if isinstance(cid, int) else raw, max(1, min(limit, 2000))),
            int(token_budget),
        ))
    rt.check_project_path(project_path)
    cid_arg = f"com:{cid}" if isinstance(cid, int) else raw

    def boundary_body(s: GraphStore) -> dict:
        policy = SourcePolicy(rt.root, s.last_exclude())
        model = ModelGraph(s, rt.root, source=policy)
        try:
            cv = build_community_view(
                s.conn,
                cid_arg,
                limit=max(1, min(limit, 2000)),
                include_boundary=want_boundary,
                keep_file=policy.allows,
            )
            guide = (
                build_community_guide(
                    s.conn,
                    cid_arg,
                    root=rt.root,
                    limit=max(1, min(limit, 2000)),
                    keep_file=policy.allows,
                )
                if want_guide
                else None
            )
            hyper = (
                build_hyperedge_layer(
                    s.conn,
                    projection="community",
                    community_id=cid_arg,
                    source=policy,
                    keep_file=policy.allows,
                )
                if want_hyperedges
                else None
            )
        except UnknownBlock as exc:
            raise ToolError(f"Không có cộng đồng {community_id}") from exc
        trimmed = _trim_community_to_budget(model.filter(cv), int(token_budget))
        if guide is not None:
            trimmed = {**trimmed, "guide": model.filter(guide)}
        if hyper is not None:
            trimmed = {**trimmed, "hyperedges": model.filter(hyper)}
        return trimmed

    return rt.run_sync("get_community", boundary_body)


def _run_god_nodes_sync(
    rt: McpRuntime,
    top_n: int,
    exclude_hubs_percentile: float | None,
    top: int | None,
    project_path: str | None,
    metric: RoleMetricKind | None,
    scope: RoleProjectionUnit,
    graph_direction: RoleGraphDirection | None,
    duplicate_edge_policy: DuplicateEdgePolicy,
    relations: list[str] | str | None,
    simulate_hide: list[str] | str | None,
) -> str | list[dict] | dict:
    if metric is not None and simulate_hide is not None:
        raise ToolError("Chỉ chọn một trong hai: metric hoặc simulate_hide")
    if metric is None and simulate_hide is None:
        text = rt.vendor_text("god_nodes", {
            "top_n": top if top is not None else top_n,
            "exclude_hubs_percentile": exclude_hubs_percentile,
        }, project_path)
        if text is not None:
            return text
        n = max(1, min(top if top is not None else top_n, 100))
        return rt.run_sync("god_nodes", lambda s: _sqlite_god_nodes(s, rt.root, n, exclude_hubs_percentile))
    rt.check_project_path(project_path)
    rels = _parse_csv_list(relations)

    def m3_body(s: GraphStore) -> dict:
        policy = SourcePolicy(rt.root, s.last_exclude())
        model = ModelGraph(s, rt.root, source=policy)
        if simulate_hide is not None:
            if graph_direction == "directed":
                raise ToolError("Mô phỏng ẩn nút chỉ xác định trên đồ thị vô hướng")
            hidden_ids = _parse_csv_list(simulate_hide) or []
            try:
                res = simulate_hide_node(
                    s.conn,
                    hidden_ids,
                    scope=scope,
                    duplicate_edge_policy=duplicate_edge_policy,
                    relations=rels,
                    source=policy,
                )
            except ValueError as exc:
                raise ToolError(str(exc)) from exc
            return model.filter(res)
        assert metric is not None
        limit_val = max(1, min(top if top is not None else top_n, 2000))
        try:
            res = compute_role_metrics(
                s.conn,
                metric=metric,
                scope=scope,
                graph_direction=graph_direction,
                duplicate_edge_policy=duplicate_edge_policy,
                relations=rels,
                source=policy,
                exclude_hubs_percentile=exclude_hubs_percentile,
                limit=limit_val,
            )
        except ValueError as exc:
            raise ToolError(str(exc)) from exc
        return model.filter(res)

    return rt.run_sync("god_nodes", m3_body)


async def _run_trace_flow(
    rt: McpRuntime,
    *,
    flow_id: int | None,
    entry: str | None,
    include_http: bool,
    view: FlowView,
    include_boundaries: bool,
    include_guards: bool,
    include_effects: bool,
    include_runtime: bool,
    run_id: list[str] | str | None,
    compare: int | None,
) -> dict:
    req_run_ids = _parse_csv_list(run_id)
    single_run_id = req_run_ids[0] if req_run_ids and len(req_run_ids) == 1 else None
    if view in ("cross_service", "motifs", "runtime_diff"):
        if flow_id is not None and entry is not None:
            raise ToolError("Chỉ truyền tối đa một trong hai tham số: flow_id hoặc entry")

        def special_body(s: GraphStore) -> dict:
            policy = SourcePolicy(rt.root, s.last_exclude())
            model = ModelGraph(s, rt.root, source=policy)
            if entry is not None and not model.allows_node(entry):
                raise protected_source()
            res = trace_flow_data(
                s,
                flow_id=flow_id,
                entry=entry,
                include_http=include_http,
                root=rt.root,
                view=view,
                include_boundaries=include_boundaries,
                source=policy,
                include_guards=include_guards,
                include_effects=include_effects,
                include_runtime=include_runtime,
                run_id=single_run_id,
                run_ids=req_run_ids,
                compare=compare,
            )
            return model.filter(res)

        check_ids = (entry,) if entry is not None else ()
        return await rt.run("trace_flow", special_body, check_ids)

    if (flow_id is None and entry is None) or (flow_id is not None and entry is not None):
        raise ToolError("Phải cung cấp đúng một trong hai tham số: flow_id hoặc entry")
    if flow_id is not None:
        def by_id_body(s: GraphStore) -> dict:
            policy = SourcePolicy(rt.root, s.last_exclude())
            res = _trace_flow_by_id(
                s,
                flow_id,
                include_http=include_http,
                root=rt.root,
                view=view,
                include_boundaries=include_boundaries,
                source=policy,
                include_guards=include_guards,
                include_effects=include_effects,
                include_runtime=include_runtime,
                run_id=single_run_id,
                run_ids=req_run_ids,
                compare=compare,
            )
            return ModelGraph(s, rt.root, source=policy).filter(res)

        return await rt.run("trace_flow", by_id_body)
    assert entry is not None

    def by_entry_body(s: GraphStore) -> dict:
        policy = SourcePolicy(rt.root, s.last_exclude())
        model = ModelGraph(s, rt.root, source=policy)
        if not model.allows_node(entry):
            raise protected_source()
        res = trace_from_json(
            s,
            entry,
            include_http=include_http,
            root=rt.root,
            view=view,
            include_boundaries=include_boundaries,
            source=policy,
            include_guards=include_guards,
            include_effects=include_effects,
            include_runtime=include_runtime,
            run_id=single_run_id,
            run_ids=req_run_ids,
            compare=compare,
        )
        return model.filter(res)

    return await rt.run("trace_flow", by_entry_body, (entry,))


def _run_trace_taint_body(
    s: GraphStore,
    rt: McpRuntime,
    *,
    sources: list[str] | str | None,
    sinks: list[str] | str | None,
    sanitizers: list[str] | str | None,
    mode: Literal["trace", "slice", "simulate"],
    scope: Literal["project", "file", "function"],
    files: list[str] | str | None,
    entry: str | None,
    file: str | None,
    line: int | None,
    col: int | None,
    direction: Literal["backward", "forward", "both"],
    anchor_binding: str | None,
    rules: list[dict[str, Any]] | None,
    max_depth: int,
    max_paths: int,
    max_iterations: int,
) -> dict:
    policy = SourcePolicy(rt.root, s.last_exclude())
    model = ModelGraph(s, rt.root, source=policy)
    if entry is not None and ("::" in entry or "#" in entry) and not model.allows_node(entry):
        raise protected_source()
    file_list = _parse_csv_list(files)
    try:
        if mode == "slice":
            if not file or line is None:
                raise ToolError("mode='slice' yêu cầu cả file và line")
            res = slice_taint(
                s,
                rt.root,
                file=file,
                line=line,
                col=col,
                direction=direction,
                anchor_binding=anchor_binding,
                source_policy=policy,
            )
            return model.filter(res)

        req_sources = _parse_csv_list(sources) or []
        req_sinks = _parse_csv_list(sinks) or []
        req_sanitizers = _parse_csv_list(sanitizers) or []
        clamped_depth = max(1, min(int(max_depth), 32))
        clamped_paths = max(1, min(int(max_paths), 500))
        clamped_iter = max(4, min(int(max_iterations), 500))
        if mode == "simulate":
            res = simulate_taint(
                s,
                rt.root,
                sources=req_sources,
                sinks=req_sinks,
                sanitizers=req_sanitizers,
                rules=rules or [],
                scope=scope,
                files=file_list,
                entry=entry,
                max_depth=clamped_depth,
                max_paths=clamped_paths,
                max_iterations=clamped_iter,
                source_policy=policy,
            )
            return model.filter(res)

        res = trace_taint_flow(
            s,
            rt.root,
            sources=req_sources,
            sinks=req_sinks,
            sanitizers=req_sanitizers,
            scope=scope,
            files=file_list,
            entry=entry,
            max_depth=clamped_depth,
            max_paths=clamped_paths,
            max_iterations=clamped_iter,
            source_policy=policy,
        )
        return model.filter(res)
    except PermissionError as exc:
        raise protected_source() from exc
    except FileNotFoundError as exc:
        raise ApiError(404, "file_not_found", str(exc)) from exc
    except (ValueError, UnsafeProjectPathError) as exc:
        raise ToolError(str(exc)) from exc


def _register_taint_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def trace_taint(
        sources: list[str] | str | None = None,
        sinks: list[str] | str | None = None,
        sanitizers: list[str] | str | None = None,
        mode: Literal["trace", "slice", "simulate"] = "trace",
        scope: Literal["project", "file", "function"] = "project",
        files: list[str] | str | None = None,
        entry: str | None = None,
        file: str | None = None,
        line: int | None = None,
        col: int | None = None,
        direction: Literal["backward", "forward", "both"] = "both",
        anchor_binding: str | None = None,
        rules: list[dict[str, Any]] | None = None,
        max_depth: int = 8,
        max_paths: int = 50,
        max_iterations: int = 64,
    ) -> dict:
        """Truy vết dòng dữ liệu `source -> sink` liên hàm (`mode="trace"`), cắt CFG hai chiều quanh neo `file:line` (`mode="slice"`),
        hoặc mô phỏng what-if quy tắc làm sạch tạm thời không sửa đĩa/CSDL (`mode="simulate"`). Luôn tôn trọng `SourcePolicy`."""
        return await rt.run(
            "trace_taint",
            lambda s: _run_trace_taint_body(
                s,
                rt,
                sources=sources,
                sinks=sinks,
                sanitizers=sanitizers,
                mode=mode,
                scope=scope,
                files=files,
                entry=entry,
                file=file,
                line=line,
                col=col,
                direction=direction,
                anchor_binding=anchor_binding,
                rules=rules,
                max_depth=max_depth,
                max_paths=max_paths,
                max_iterations=max_iterations,
            ),
        )


def _register_summary_and_flow_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def god_nodes(
        top_n: int = 10,
        exclude_hubs_percentile: float | None = None,
        top: int | None = None,
        project_path: str | None = None,
        metric: RoleMetricKind | None = None,
        scope: RoleProjectionUnit = "file",
        graph_direction: RoleGraphDirection | None = None,
        duplicate_edge_policy: DuplicateEdgePolicy = "sum_weight",
        relations: list[str] | str | None = None,
        simulate_hide: list[str] | str | None = None,
    ) -> str | list[dict] | dict:
        """Return the most connected nodes - the core abstractions of the knowledge graph.

        `top_n`: số nút (mặc định 10, tối đa 100). `exclude_hubs_percentile` (0–100): bỏ nút có bậc vượt
        phân vị này. `top` là tên cũ của `top_n`, vẫn nhận. Hỗ trợ `metric` (pagerank/hits/betweenness/...)
        và `simulate_hide` (mô phỏng ẩn nút đo đứt gãy) đã lọc `SourcePolicy`.
        """
        return await offload(
            "god_nodes",
            lambda: _run_god_nodes_sync(
                rt,
                top_n,
                exclude_hubs_percentile,
                top,
                project_path,
                metric,
                scope,
                graph_direction,
                duplicate_edge_policy,
                relations,
                simulate_hide,
            ),
        )

    @mcp.tool(annotations=READ_ONLY)
    async def graph_stats(
        project_path: str | None = None,
        sections: list[str] | str | None = None,
    ) -> str | dict:
        """Return summary statistics: node count, edge count, communities, confidence breakdown.

        Có `.nexgraph/graph.json` và `sections=None` → văn bản như bản gốc (kèm commit dựng đồ thị);
        khi truyền `sections` (`"coverage"`, `"freshness"`, `"health"`, `"stats"`, `"preflight"`,
        `"index_runs"`, `"scip"`, `"retrieval_health"`, `"eval"`) hoặc chưa có `graph.json` → JSON của NexGraph đã lọc qua
        `SourcePolicy`/`ModelGraph`.
        """
        def work() -> str | dict:
            if sections is not None:
                rt.check_project_path(project_path)
                requested = _parse_stats_sections(sections)

                def sec_body(s: GraphStore) -> dict:
                    policy = SourcePolicy(rt.root, s.last_exclude())
                    full = stats_json(
                        s,
                        rt.root,
                        rt.src(s),
                        out_dir=rt.storage_dir,
                        source=policy,
                    )
                    return _select_stats_sections(s, rt, policy, full, requested)

                return rt.run_sync("graph_stats", sec_body)
            text = rt.vendor_text("graph_stats", {}, project_path)
            if text is not None:
                return text
            return rt.run_sync(
                "graph_stats",
                lambda s: stats_json(
                    s,
                    rt.root,
                    rt.src(s),
                    out_dir=rt.storage_dir,
                    source=SourcePolicy(rt.root, s.last_exclude()),
                ),
            )

        return await offload("graph_stats", work)

    @mcp.tool(annotations=READ_ONLY)
    async def get_community(
        community_id: int | str,
        limit: int = 200,
        token_budget: int = 2000,
        project_path: str | None = None,
        include_boundary: bool = False,
        sections: list[str] | str | None = None,
    ) -> str | dict:
        """Get all nodes in a community by community ID.

        `community_id`: số nguyên (0-indexed theo kích thước); dạng cũ `com:<số>` vẫn nhận.
        `token_budget`: ngân sách token đầu ra. Đặt `include_boundary=True` hoặc `sections=['guide']`
        để bỏ qua `vendor_text` và trả kèm ranh giới liên cụm (`boundary`) hoặc cẩm nang tự động offline (`guide`) đã lọc `SourcePolicy`.
        """
        return await offload(
            "get_community",
            lambda: _run_get_community_sync(rt, community_id, limit, token_budget, project_path, include_boundary, sections),
        )

    @mcp.tool(annotations=READ_ONLY)
    async def list_flows(query: str | None = None, kind: str | None = None, limit: int = 20) -> dict:
        """Danh sách các luồng thực thi (chức năng/route) từ các điểm vào của hệ thống."""
        return await rt.run("list_flows", lambda s: list_flows_json(s, q=query, kind=kind, limit=max(1, min(limit, 200))))

    @mcp.tool(annotations=READ_ONLY)
    async def trace_flow(
        flow_id: int | None = None,
        entry: str | None = None,
        include_http: bool = True,
        view: FlowView = "bfs",
        include_boundaries: bool = False,
        include_guards: bool = False,
        include_effects: bool = False,
        include_runtime: bool = False,
        run_id: list[str] | str | None = None,
        compare: int | None = None,
    ) -> dict:
        """Truy vết chi tiết luồng thực thi: các bước từ điểm vào tới nơi kết thúc kèm tệp:dòng.
        `include_http=True` (mặc định) nối cả bước xuyên tuyến `HTTP_CALLS -> route <- HANDLES`.
        `view="code_order"` trả thêm `call_sites`; `view="cross_service"` liên kết kênh giữa dịch vụ/tầng;
        `view="motifs"` tìm và so sánh motif luồng (`compare` là `flow_id` đối chiếu);
        `view="runtime_diff"` đối chiếu đồ thị tĩnh với trace runtime (`run_id` một hoặc nhiều run).
        `include_runtime=True` đính kèm độ phủ/tần suất runtime lên bước luồng; `include_boundaries`/`include_guards`/`include_effects` gắn biên, điều kiện rẽ nhánh và tác dụng phụ."""
        return await _run_trace_flow(
            rt,
            flow_id=flow_id,
            entry=entry,
            include_http=include_http,
            view=view,
            include_boundaries=include_boundaries,
            include_guards=include_guards,
            include_effects=include_effects,
            include_runtime=include_runtime,
            run_id=run_id,
            compare=compare,
        )


def _register_route_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def list_routes(
        method: str | None = None,
        module: str | None = None,
        query: str | None = None,
        limit: int = 100,
        drift: bool = False,
        view: Literal["observed_diff"] | None = None,
        run_id: str | None = None,
    ) -> dict:
        """Danh mục các HTTP endpoint của dự án kèm handler, middleware, DTO, bảng DB chạm tới, client gọi tới, kiểm tra `drift` và đối chiếu `view='observed_diff'` với `run_id`."""
        clean_run_id: str | None = None
        if run_id is not None:
            stripped = run_id.strip()
            if (
                not stripped
                or stripped.startswith("-")
                or ".." in stripped
                or not re.match(r"^[A-Za-z0-9._:@+-]{1,128}$", stripped)
            ):
                raise ToolError(f"run_id không hợp lệ: {run_id!r}")
            clean_run_id = stripped

        def work() -> dict:
            try:
                conn = open_graph_db(rt.graph_db, read_only=True)
            except (sqlite3.Error, OSError) as exc:
                raise ToolError(f"Không mở được dữ liệu đồ thị: {exc}") from exc
            try:
                store = GraphStore(conn)
                if not store.has_published_graph():
                    raise ToolError("Dự án chưa được lập chỉ mục xong")
                policy = SourcePolicy(rt.root, store.last_exclude())
                result = list_routes_catalog(
                    store,
                    rt.root,
                    keep_file=policy.allows,
                    method=method,
                    module=module,
                    q=query,
                    limit=max(1, min(limit, 2000)),
                    drift=drift,
                    view=view,
                    run_id=clean_run_id,
                )
                rt.guard_state["consulted"] = True
                return result
            except ApiError as exc:
                raise ToolError(exc.message) from exc
            finally:
                conn.close()

        return await offload("list_routes", work)

    @mcp.tool(annotations=READ_ONLY)
    async def route_sequence(route_id: str, full: bool = False, include_contract: bool = False) -> dict:
        """Sơ đồ tuần tự end-to-end của một HTTP endpoint (`Client -> Route -> Handler -> Service -> Repo -> DB`), hỗ trợ cả route chạm 0 bảng DB và kèm `include_contract=True`."""
        def work() -> dict:
            try:
                conn = open_graph_db(rt.graph_db, read_only=True)
            except (sqlite3.Error, OSError) as exc:
                raise ToolError(f"Không mở được dữ liệu đồ thị: {exc}") from exc
            try:
                store = GraphStore(conn)
                if not store.has_published_graph():
                    raise ToolError("Dự án chưa được lập chỉ mục xong")
                policy = SourcePolicy(rt.root, store.last_exclude())
                node = store.get_node(route_id)
                if node is not None and node.file != EXTERNAL_FILE and not ModelGraph(store, rt.root, source=policy).allows_node(route_id):
                    raise protected_source()
                detail = build_route_sequence(
                    store,
                    rt.root,
                    route_id,
                    full=full,
                    keep_file=policy.allows,
                    include_contract=include_contract,
                )
                if detail is None:
                    raise ToolError(f"Không có route {route_id}")
                rt.guard_state["consulted"] = True
                return detail
            except ApiError as exc:
                raise ToolError(exc.message) from exc
            finally:
                conn.close()

        return await offload("route_sequence", work)


def _register_stack_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def tech_stack(
        lang: Literal["vi", "en"] = "vi",
        sections: list[str] | str | None = None,
    ) -> dict:
        """Danh mục Tech Stack, manifest/lockfile, phụ thuộc (phiên bản, giấy phép, số tệp import, cờ `unused_declared`) và vòng Tech Radar.
        Hỗ trợ `sections=['usage', 'deprecations', 'release_manifest']` để xem nơi gọi chi tiết, API lỗi thời và Release Manifests / Source Maps / ASAR."""
        def work() -> dict:
            try:
                conn = open_graph_db(rt.graph_db, read_only=True)
            except (sqlite3.Error, OSError) as exc:
                raise ToolError(f"Không mở được dữ liệu đồ thị: {exc}") from exc
            try:
                store = GraphStore(conn)
                if not store.has_published_graph():
                    raise ToolError("Dự án chưa được lập chỉ mục xong")
                policy = SourcePolicy(rt.root, store.last_exclude())
                result = build_tech_stack(
                    store,
                    rt.root,
                    keep_file=policy.allows,
                    lang=lang,
                    sections=sections,
                )
                rt.guard_state["consulted"] = True
                return ModelGraph(store, rt.root, source=policy).filter(result)
            except ValueError as exc:
                raise ToolError(str(exc)) from exc
            except ApiError as exc:
                raise ToolError(exc.message) from exc
            finally:
                conn.close()

        return await offload("tech_stack", work)


def _register_screen_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def list_screens(
        lang: Literal["vi", "en"] = "vi",
        sections: list[str] | str | None = None,
        include_events: bool = False,
    ) -> dict:
        """Storyboard màn hình UI, route path, tham số, API gọi tới, state sử dụng, props (`sections="props"`), design tokens (`sections="design_tokens"`) và luồng sự kiện (`include_events=True`)."""
        def work() -> dict:
            try:
                conn = open_graph_db(rt.graph_db, read_only=True)
            except (sqlite3.Error, OSError) as exc:
                raise ToolError(f"Không mở được dữ liệu đồ thị: {exc}") from exc
            try:
                store = GraphStore(conn)
                if not store.has_published_graph():
                    raise ToolError("Dự án chưa được lập chỉ mục xong")
                policy = SourcePolicy(rt.root, store.last_exclude())
                req_sections = _parse_csv_list(sections)
                result = list_screens_view(
                    store,
                    rt.root,
                    keep_file=policy.allows,
                    lang=lang,
                    sections=req_sections,
                    include_events=include_events,
                )
                rt.guard_state["consulted"] = True
                return result
            except ValueError as exc:
                raise ToolError(str(exc)) from exc
            except ApiError as exc:
                raise ToolError(exc.message) from exc
            finally:
                conn.close()

        return await offload("list_screens", work)


def _register_history_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def git_hotspots(
        max_commits: int = 200,
        lang: Literal["vi", "en"] = "vi",
        scope: str | None = None,
        window: str | None = None,
    ) -> dict:
        """Lịch sử commit Git, điểm nóng thay đổi (tần suất × độ phức tạp), Bus Factor, Change Coupling và ảnh chụp kiến trúc."""
        def work() -> dict:
            try:
                conn = open_graph_db(rt.graph_db, read_only=True)
            except (sqlite3.Error, OSError) as exc:
                raise ToolError(f"Không mở được dữ liệu đồ thị: {exc}") from exc
            try:
                store = GraphStore(conn)
                if not store.has_published_graph():
                    raise ToolError("Dự án chưa được lập chỉ mục xong")
                policy = SourcePolicy(rt.root, store.last_exclude())
                result = build_git_history(
                    store,
                    rt.root,
                    keep_file=policy.allows,
                    max_commits=max(1, min(int(max_commits), 1000)),
                    lang=lang,
                    scope=scope,
                    window=window,
                )
                rt.guard_state["consulted"] = True
                return result
            except ApiError as exc:
                raise ToolError(exc.message) from exc
            finally:
                conn.close()

        return await offload("git_hotspots", work)


def _register_report_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def dead_code(
        mode: Literal["summary", "full"] = "summary",
        include_exempted: bool = True,
        include_clones: bool = True,
        limit: int = 200,
    ) -> dict[str, Any]:
        """Rà soát 5 lượt ứng viên mã ít dùng kèm danh sách miễn trừ có lý do (`include_exempted`)
        và cụm mã trùng cấu trúc AST (`include_clones`), luôn lọc qua `SourcePolicy`."""
        if mode not in ("summary", "full"):
            raise ToolError(f"mode không hợp lệ: {mode!r}")
        cap = max(1, min(int(limit), 500))

        def body(s: GraphStore) -> dict[str, Any]:
            policy = SourcePolicy(rt.root, s.last_exclude())
            raw = detect_dead_code(
                s.conn,
                limit=cap,
                root=rt.root,
                source=policy,
                mode=mode,
                include_exempted=include_exempted,
                include_clones=include_clones,
            )
            filtered = ModelGraph(s, rt.root, source=policy).filter(raw)
            filtered["items"] = list(filtered.get("items") or [])
            filtered["candidates"] = list(filtered.get("candidates") or filtered["items"])
            if len(filtered["items"]) != len(raw.get("items") or []):
                filtered["total"] = len(filtered["items"])
            return filtered

        return await rt.run("dead_code", body)


def _pr_call(work: Callable[[], Any]) -> Any:
    try:
        return work()
    except GhError as exc:
        raise ToolError(exc.api_error(for_model=True).message) from None
    except ValueError as exc:
        raise ToolError(str(exc)) from exc


def _validate_pr_optional_ref(val: str | None, label: str) -> str | None:
    if val is None:
        return None
    trimmed = val.strip()
    if not trimmed:
        return None
    if (
        not is_safe_git_ref(trimmed)
        or "//" in trimmed
        or "@{" in trimmed
        or trimmed.startswith("/")
        or trimmed.endswith(("/", ".", ".lock"))
    ):
        raise ToolError(f"{label} không hợp lệ: {val!r}")
    return trimmed


def _validate_pr_repo_key(val: str | None) -> str | None:
    if val is None:
        return None
    trimmed = val.strip()
    if not trimmed or len(trimmed) > 255 or ".." in trimmed or "\0" in trimmed or "\r" in trimmed or "\n" in trimmed:
        raise ToolError("repo_key không hợp lệ")
    return trimmed


def _parse_triage_sections(sections: list[str] | str | None) -> list[str] | None:
    if sections is None:
        return None
    if isinstance(sections, str):
        raw_items = [p.strip().lower() for p in sections.split(",") if p.strip()]
    else:
        raw_items = [str(p).strip().lower() for p in sections if str(p).strip()]
    if not raw_items:
        raise ToolError("sections không được rỗng; chọn trong: risk, conflicts, conflict_matrix, all")
    valid = {"risk", "risk_breakdown", "conflicts", "conflict_matrix", "all"}
    invalid = [s for s in raw_items if s not in valid]
    if invalid:
        raise ToolError(f"Mục triage PR không hợp lệ: {', '.join(invalid)}")
    return raw_items


def _run_get_pr_impact_sync(
    s: GraphStore,
    rt: McpRuntime,
    *,
    pr_number: int,
    repo: str | None,
    sections: list[str] | str | None,
    view: Literal["default", "review_first"] | None,
    goal: Literal["impact", "correctness", "security", "tests"] | None,
    include_hidden: bool,
    base_sha: str | None,
    head_sha: str | None,
    repo_key: str | None,
) -> dict:
    detail = pr_detail_json(
        s,
        rt.root_resolved,
        pr_number,
        repo=repo,
        model=ModelGraph(s, rt.root_resolved),
        data_dir=rt.data_dir,
        sections=sections,
        view=view,
        goal=goal,
        include_hidden=include_hidden,
        base_sha=base_sha,
        head_sha=head_sha,
        repo_key=repo_key,
    )
    if isinstance(detail.get("risk"), dict):
        detail["risk_breakdown"] = detail["risk"]["risk_breakdown"]
        detail["unmeasured_factors"] = detail["risk"]["unmeasured_factors"]
        detail["arch_rule_violations"] = detail["risk"]["arch_rule_violations"]
    return detail


def _run_triage_prs_sync(
    s: GraphStore,
    rt: McpRuntime,
    *,
    base: str | None,
    repo: str | None,
    state: PrState,
    wrong_base: bool | None,
    limit: int,
    fetch_diffs: bool,
    use_extended: bool,
) -> dict:
    model = ModelGraph(s, rt.root_resolved)
    if not use_extended:
        return triage_json(list_prs_json(s, rt.root_resolved, base=base, repo=repo, model=model))
    out = triage_prs_v4(
        s,
        rt.root_resolved,
        limit=max(1, min(int(limit), MAX_PR_LIST)),
        base=base,
        state=state,
        wrong_base=wrong_base,
        repo=repo,
        model=model,
        fetch_diffs=fetch_diffs,
        data_dir=rt.data_dir,
        allow_degraded_availability=False,
    )
    return model.filter(out)


def _register_memory_and_pr_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=WRITES_MEMORY)
    async def remember(kind: Literal["lesson", "decision", "incident", "owner"], text: str,
                       node_ids: list[str] | None = None,
                       supersedes_id: int | None = None) -> dict:
        """Ghi một bài học / quyết định / sự cố / người phụ trách, neo vào các nút (id). Chỉ ghi bộ nhớ của NexGraph.
        Trùng nội dung (không phân biệt hoa thường, dấu câu) và cùng tập nút thì trả bản đã có (created=false).
        Truyền `supersedes_id` để thay thế bản cũ theo hai trục thời gian (đánh dấu bản cũ `het_hieu_luc`)."""
        def work() -> dict:
            try:
                with memory.writer(rt.graph_db) as conn:
                    store = GraphStore(conn)
                    allows = memory.source_filter(SourcePolicy(rt.root, store.last_exclude()), conn)
                    return memory.remember(
                        conn,
                        kind,
                        text,
                        node_ids or [],
                        "mcp",
                        allows=allows,
                        root=rt.root,
                        supersedes_id=supersedes_id,
                    )
            except ApiError as exc:
                raise ToolError(exc.message) from exc
            except (memory.MemoryBusy, ValueError) as exc:
                raise ToolError(str(exc)) from exc
            except (sqlite3.Error, OSError) as exc:  # không đưa câu lỗi SQLite cho agent
                raise ToolError("Không ghi được bộ nhớ của dự án") from exc

        return await offload("remember", work)

    @mcp.tool(annotations=READ_ONLY)
    async def recall(query: str | None = None, node_id: str | None = None, limit: int = 20,
                     include_history: bool = False, scope: str | None = None,
                     as_of: int | float | str | None = None,
                     known_at: int | float | str | None = None) -> dict:
        """Ký ức đã ghi (bài học, quyết định, sự cố, người phụ trách, đánh giá câu trả lời), sổ điều tra (`scope="investigation"`),
        ghi chú neo chia sẻ (`scope="annotations"`, chỉ `shared=1` và lọc `SourcePolicy`), bài học (`scope="lessons"`) hoặc tất cả (`scope="all"`).
        Hỗ trợ truy vấn hai trục thời gian nửa mở bằng `as_of` (`valid_at`) và `known_at` (mặc định chỉ trả bản đang hiệu lực/cần rà lại;
        `include_history=True` trả cả chuỗi đã hết hiệu lực). Theo nút kèm `lesson` và `node_exists`."""
        def body(s: GraphStore) -> dict:
            policy = SourcePolicy(rt.root, s.last_exclude())
            try:
                return memory.recall(
                    s.conn,
                    query=query,
                    node_id=node_id,
                    limit=max(1, min(limit, 200)),
                    allows=memory.source_filter(policy, s.conn),
                    include_history=include_history,
                    scope=scope,
                    data_dir=rt.data_dir,
                    project_id=s.project_id() or rt.project_id(),
                    source=policy,
                    include_private=False,
                    as_of=as_of,
                    known_at=known_at,
                )
            except ValueError as exc:
                raise ToolError(str(exc)) from exc

        return await rt.run("recall", body)

    @mcp.tool(annotations=READ_ONLY)
    async def list_prs(base: str | None = None, repo: str | None = None, limit: int = 50,
                       project_path: str | None = None) -> dict:
        """List open GitHub PRs with CI status, review state, conflicts, and graph impact.

        Luôn đi qua `analysis/prs/` cho cả hai đường lập chỉ mục (H-03): chạy `gh` với `cwd=root`,
        chỉ chấp nhận `repo` khớp remote của dự án đang mở.
        """
        def work() -> dict:
            rt.check_project_path(project_path)
            return rt.run_sync("list_prs", lambda s: _pr_call(lambda: list_prs_json(
                s, rt.root_resolved, max(1, min(limit, 100)), base=base, repo=repo,
                model=ModelGraph(s, rt.root_resolved))))

        return await offload("list_prs", work)

    @mcp.tool(annotations=READ_ONLY)
    async def get_pr_impact(
        pr_number: int,
        repo: str | None = None,
        project_path: str | None = None,
        sections: list[str] | str | None = None,
        view: Literal["default", "review_first"] | None = None,
        goal: Literal["impact", "correctness", "security", "tests"] | None = None,
        include_hidden: bool = False,
        base_sha: str | None = None,
        head_sha: str | None = None,
        repo_key: str | None = None,
    ) -> dict:
        """Get detailed graph impact for a specific PR: changed files, changed nodes, impacted nodes, and tests.

        Hỗ trợ mở rộng `sections='risk'|'tour'|'hunks'|'all'`, `view='review_first'`, `goal`
        (`impact`|`correctness`|`security`|`tests`), `include_hidden`, `base_sha`, `head_sha`, `repo_key`
        (khi không truyền tham số mới giữ nguyên tập key mặc định).
        Luôn đi qua `analysis/prs/` cho cả hai đường lập chỉ mục (H-03): chạy `gh` với `cwd=root`,
        khoá `repo` khớp remote dự án và chèn `--` trước số PR.
        """
        safe_base_sha = _validate_pr_optional_ref(base_sha, "base_sha")
        safe_head_sha = _validate_pr_optional_ref(head_sha, "head_sha")
        safe_repo_key = _validate_pr_repo_key(repo_key)

        def work() -> dict:
            rt.check_project_path(project_path)
            return rt.run_sync(
                "get_pr_impact",
                lambda s: _pr_call(
                    lambda: _run_get_pr_impact_sync(
                        s, rt,
                        pr_number=pr_number, repo=repo, sections=sections, view=view,
                        goal=goal, include_hidden=include_hidden,
                        base_sha=safe_base_sha, head_sha=safe_head_sha, repo_key=safe_repo_key,
                    )
                ),
            )

        return await offload("get_pr_impact", work)

    @mcp.tool(annotations=READ_ONLY)
    async def triage_prs(
        base: str | None = None,
        repo: str | None = None,
        project_path: str | None = None,
        sections: list[str] | str | None = None,
        state: PrState = "open",
        wrong_base: bool | None = None,
        limit: int = 50,
        fetch_diffs: bool = False,
    ) -> dict:
        """Return actionable open PRs ranked by review priority and graph impact.

        Khi không truyền tham số mới, trả dạng mặc định (`ranked`, `method`, `skipped`, `base`).
        Khi truyền `sections='risk'|'conflicts'|'all'` hoặc bộ lọc (`state`, `wrong_base`, `limit`, `fetch_diffs`),
        trả `risk_breakdown`, `conflict_matrix` (`sameCluster` vs `sharedHunks`) và đọc `luat_kien_truc` từ `app.db`.
        Fail-closed khi thiếu `gh` hoặc sai remote.
        """
        parsed_sections = _parse_triage_sections(sections)
        use_extended = (
            parsed_sections is not None
            or state != "open"
            or wrong_base is not None
            or limit != 50
            or fetch_diffs
        )

        def work() -> dict:
            rt.check_project_path(project_path)
            return rt.run_sync(
                "triage_prs",
                lambda s: _pr_call(
                    lambda: _run_triage_prs_sync(
                        s, rt,
                        base=base, repo=repo, state=state, wrong_base=wrong_base,
                        limit=limit, fetch_diffs=fetch_diffs, use_extended=use_extended,
                    )
                ),
            )

        return await offload("triage_prs", work)

    @mcp.tool(annotations=READ_ONLY)
    async def review_status(pr_number: int) -> dict:
        """Tóm tắt review cục bộ của một PR: gate pass|advisory, số phát hiện, các phát hiện đầu và test nên chạy.
        Không đăng gì lên GitHub."""
        return await rt.run("review_status", lambda s: _pr_call(lambda: review_status_json(
            pr_detail_json(s, rt.root, pr_number, model=ModelGraph(s, rt.root), data_dir=rt.data_dir))))


def register_graph_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    _register_node_and_neighbor_tools(mcp, rt)
    _register_path_and_arch_tools(mcp, rt)
    _register_arch_rules_tools(mcp, rt)
    _register_verify_and_delta_tools(mcp, rt)
    _register_summary_and_flow_tools(mcp, rt)
    _register_taint_tools(mcp, rt)
    _register_route_tools(mcp, rt)
    _register_stack_tools(mcp, rt)
    _register_screen_tools(mcp, rt)
    _register_history_tools(mcp, rt)
    _register_report_tools(mcp, rt)
    _register_memory_and_pr_tools(mcp, rt)


def register_resources(mcp: FastMCP, rt: McpRuntime) -> None:
    def resource_json(uri: str, body: Callable[[GraphStore], Any], doc: str) -> None:
        async def read() -> str:
            return json.dumps(await rt.run(uri, body), ensure_ascii=False)

        mcp.resource(uri, name=uri.removeprefix("nexgraph://"), description=doc, mime_type="application/json")(read)

    @mcp.resource("nexgraph://report", name="report", mime_type="text/markdown",
                  description="Báo cáo đồ thị dạng Markdown: nút trung tâm, cộng đồng, kết nối bất ngờ, câu hỏi gợi ý.")
    async def report_resource() -> str:
        return await rt.run("nexgraph://report", lambda s: report_markdown(
            s, rt.root.name, SourcePolicy(rt.root, s.last_exclude())))

    resource_json(
        "nexgraph://stats",
        lambda s: stats_json(s, rt.root, rt.src(s), out_dir=rt.storage_dir, source=SourcePolicy(rt.root, s.last_exclude())),
        "Số liệu tổng và độ mới của graph.",
    )
    resource_json("nexgraph://god-nodes", lambda s: report_json(
        s, rt.root, SourcePolicy(rt.root, s.last_exclude()), rt.src(s), out_dir=rt.storage_dir)["god_nodes"],
        "Các nút có nhiều liên kết nhất.")
    resource_json("nexgraph://surprises", lambda s: report_json(
        s, rt.root, SourcePolicy(rt.root, s.last_exclude()), rt.src(s), out_dir=rt.storage_dir)["surprising"],
        "Kết nối bất ngờ giữa các cộng đồng.")
    resource_json("nexgraph://questions", lambda s: report_json(
        s, rt.root, SourcePolicy(rt.root, s.last_exclude()), rt.src(s), out_dir=rt.storage_dir)["questions"],
        "Câu hỏi gợi ý để khám phá graph.")
    resource_json(
        "nexgraph://audit",
        audit_json,
        "Tỉ lệ cạnh EXTRACTED/INFERRED/AMBIGUOUS, lỗi phân tích và chẩn đoán đa cạnh multigraph_diagnostics.",
    )
