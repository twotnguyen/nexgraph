"""HTTP routes for 4-layer deterministic post-edit verification (`POST`/`GET /verify`, `GET /doc-drift`)."""
from __future__ import annotations

from collections.abc import Sequence
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, Field, field_validator

from nexgraph_engine.analysis.changes.model import read_changes
from nexgraph_engine.analysis.changes.structural_delta import (
    collect_git_diff_hunks,
    is_safe_git_ref,
    resolve_git_sha,
)
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.analysis.verify.doc_drift import analyze_doc_drift
from nexgraph_engine.analysis.verify.runner import run_verify
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.interfaces.api.errors import ApiError
from nexgraph_engine.interfaces.api.routes_graph import for_model, model_payload, open_store

router = APIRouter(prefix="/v1/projects/{project_id}")

_MAX_VERIFY_FILES = 500
_MAX_VERIFY_CLAIMS = 200
_MAX_VERIFY_SECTIONS = 16


class LspDiagnosticBody(BaseModel):
    file: str = Field(min_length=1, max_length=2048)
    line: int = Field(ge=1)
    column: int | None = Field(default=None, ge=0)
    end_line: int | None = Field(default=None, ge=1)
    severity: Literal["error", "warning", "info", "hint"] = "error"
    message: str = Field(max_length=4000)
    source: str | None = Field(default=None, max_length=128)
    code: str | int | None = Field(default=None)

    @field_validator("code", mode="before")
    @classmethod
    def _normalize_code(cls, value: object) -> str | None:
        if value is None:
            return None
        if isinstance(value, bool) or not isinstance(value, (str, int)):
            raise ValueError("Input should be a valid string or integer")
        text = str(value)
        if len(text) > 128:
            raise ValueError("String should have at most 128 characters")
        return text


class VerifyBody(BaseModel):
    files: list[str] | None = Field(default=None, max_length=_MAX_VERIFY_FILES)
    lsp_diagnostics: list[LspDiagnosticBody] | None = Field(default=None, max_length=2000)
    include_http: bool = True
    include_hunks: bool = False
    claims: list[dict[str, Any] | str] | str | None = Field(default=None)
    sections: list[str] | str | None = Field(default=None)
    base: str | None = Field(default=None, max_length=256)
    head: str | None = Field(default=None, max_length=256)
    scope: str | None = Field(default=None, max_length=512)


def _expand_query_csv(raw_list: list[str] | None) -> list[str] | None:
    if raw_list is None:
        return None
    expanded = [part.strip() for entry in raw_list for part in entry.split(",") if part.strip()]
    return expanded


def _sanitize_rel_path(raw: str, label: str) -> str:
    if not isinstance(raw, str) or "\0" in raw or len(raw) > 2048:
        raise ApiError(400, "bad_param", f"{label} không hợp lệ")
    cleaned = raw.strip().replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    cleaned = cleaned.rstrip("/")
    if not cleaned or cleaned.startswith("/") or any(seg in ("..", ".") for seg in cleaned.split("/")):
        raise ApiError(400, "bad_param", f"{label} phải là đường dẫn tương đối hợp lệ")
    return cleaned


def _sanitize_verify_files(files: list[str] | None, source: SourcePolicy | None) -> list[str] | None:
    if files is None:
        return None
    if len(files) > _MAX_VERIFY_FILES:
        raise ApiError(400, "bad_param", "Danh sách tệp cần kiểm chứng quá dài")
    out: list[str] = []
    for raw in files:
        cleaned = _sanitize_rel_path(raw, "Đường dẫn tệp cần kiểm chứng")
        if source is not None and not source.allows(cleaned):
            raise protected_source()
        if cleaned not in out:
            out.append(cleaned)
    return out


def _sanitize_verify_ref(ref: str | None, label: str) -> str | None:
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
        raise ApiError(400, "invalid_ref", f"{label} không hợp lệ hoặc có ký tự bị cấm")
    return trimmed


def _sanitize_verify_sections(sections: list[str] | str | None) -> list[str] | None:
    if sections is None:
        return None
    if isinstance(sections, str):
        if "\0" in sections or len(sections) > 256:
            raise ApiError(400, "bad_param", "Tham số sections không hợp lệ")
        raw_items = [part.strip() for part in sections.split(",") if part.strip()]
    else:
        if len(sections) > _MAX_VERIFY_SECTIONS:
            raise ApiError(400, "bad_param", "Danh sách sections quá dài")
        raw_items = []
        for entry in sections:
            if not isinstance(entry, str) or "\0" in entry or len(entry) > 64:
                raise ApiError(400, "bad_param", "Phần tử sections không hợp lệ")
            if entry.strip():
                raw_items.append(entry.strip())
    if not raw_items:
        raise ApiError(400, "bad_param", "sections không được rỗng")
    mapped: list[str] = []
    for item in raw_items:
        norm = "caller_snapshots" if item == "callers" else item
        if norm not in mapped:
            mapped.append(norm)
    return mapped


def _sanitize_verify_claims(
    claims: Sequence[dict[str, Any] | str] | str | None,
) -> list[dict[str, Any] | str] | None:
    if claims is None:
        return None
    if isinstance(claims, str):
        cleaned = claims.strip()
        if not cleaned or "\0" in claims or len(cleaned) > 4000:
            raise ApiError(400, "bad_param", "Nội dung claim kiểm chứng không hợp lệ")
        return [cleaned]
    if len(claims) > _MAX_VERIFY_CLAIMS:
        raise ApiError(400, "bad_param", "Danh sách claims kiểm chứng quá dài")
    return list(claims)


def _sanitize_verify_scope(scope: str | None, source: SourcePolicy | None) -> str | None:
    if scope is None:
        return None
    trimmed = scope.strip()
    if not trimmed:
        return None
    if "\0" in trimmed or len(trimmed) > 512:
        raise ApiError(400, "bad_param", "Phạm vi kiểm chứng (scope) không hợp lệ")
    if trimmed in ("working", "session"):
        return trimmed
    cleaned = _sanitize_rel_path(trimmed, "scope")
    if source is not None and (not source.allows(cleaned) or not source.allows(cleaned, directory=True)):
        raise protected_source()
    return cleaned


def _matches_scope(rel_path: str, scope_prefix: str) -> bool:
    return rel_path == scope_prefix or rel_path.startswith(scope_prefix + "/")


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


def _filter_doc_drift_payload(doc_drift: dict[str, Any], source: SourcePolicy | None) -> dict[str, Any]:
    raw_items = list(doc_drift.get("items") or [])
    filtered_items: list[dict[str, Any]] = []
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        doc_file = item.get("doc_file")
        code_file = item.get("code_file")
        renamed_to = item.get("candidate_renamed_to")
        if source is not None:
            if isinstance(doc_file, str) and doc_file and not source.allows(doc_file):
                continue
            if isinstance(code_file, str) and code_file and not source.allows(code_file):
                continue
            if isinstance(renamed_to, str) and renamed_to and not source.allows(renamed_to):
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


def _caller_snapshot_allowed(item: Any, source: SourcePolicy, model: ModelGraph) -> bool:
    if not isinstance(item, dict):
        return False
    for fkey in ("file", "caller_file"):
        fval = item.get(fkey)
        if isinstance(fval, str) and fval and fval != EXTERNAL_FILE and not source.allows(fval):
            return False
    for nkey in ("symbol_id", "caller_id"):
        nval = item.get(nkey)
        if isinstance(nval, str) and nval and not model.allows_node(nval):
            return False
    return True


def _filter_signature_diff_items(items: list[Any], source: SourcePolicy, model: ModelGraph) -> list[dict[str, Any]]:
    kept: list[dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        fval = item.get("file")
        if isinstance(fval, str) and fval and fval != EXTERNAL_FILE and not source.allows(fval):
            continue
        nid = item.get("node_id")
        if isinstance(nid, str) and nid and not model.allows_node(nid):
            continue
        clean = dict(item)
        if isinstance(clean.get("affected_callers"), list):
            clean["affected_callers"] = [
                c for c in clean["affected_callers"] if _caller_snapshot_allowed(c, source, model)
            ]
        kept.append(clean)
    return kept


def _filter_taint_delta(td: dict[str, Any], source: SourcePolicy) -> dict[str, Any]:
    def _path_ok(p: Any) -> bool:
        if not isinstance(p, dict):
            return False
        steps = p.get("steps")
        if not isinstance(steps, list):
            return True
        return all(
            not st.get("file") or source.allows(str(st["file"]))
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
                if isinstance(it, dict) and (not it.get("file") or source.allows(str(it["file"])))
            ]
    return out


def _filter_structural_delta_block(
    sd: dict[str, Any],
    source: SourcePolicy,
    model: ModelGraph,
) -> dict[str, Any]:
    data = dict(sd["data"])
    data["touched_files"] = [f for f in data.get("touched_files") or [] if source.allows(str(f))]
    data["suppressed_files"] = [f for f in data.get("suppressed_files") or [] if source.allows(str(f))]
    if "pure_deletions" in data:
        data["pure_deletions"] = [f for f in data.get("pure_deletions") or [] if source.allows(str(f))]
    data["removed_symbols"] = [
        s for s in data.get("removed_symbols") or []
        if (not s.get("file") or source.allows(str(s["file"])))
        and (not s.get("node_id") or model.allows_node(str(s["node_id"])))
    ]
    data["renamed_symbols"] = [
        s for s in data.get("renamed_symbols") or []
        if (not s.get("file") or source.allows(str(s["file"])))
        and (not s.get("old_node_id") or model.allows_node(str(s["old_node_id"])))
        and (not s.get("new_node_id") or model.allows_node(str(s["new_node_id"])))
    ]
    data["new_import_cycles"] = [
        c for c in data.get("new_import_cycles") or []
        if all(source.allows(str(f)) for f in c.get("files") or [])
    ]
    data["dangling_callers"] = [
        item for item in data.get("dangling_callers") or []
        if (not item.get("caller_file") or source.allows(str(item["caller_file"])))
        and (not item.get("target_file") or source.allows(str(item["target_file"])))
        and (not item.get("caller_id") or model.allows_node(str(item["caller_id"])))
        and (not item.get("target_id") or model.allows_node(str(item["target_id"])))
    ]
    data["dangling_importers"] = [
        item for item in data.get("dangling_importers") or []
        if (not item.get("importer_file") or source.allows(str(item["importer_file"])))
        and (not item.get("target_file") or source.allows(str(item["target_file"])))
    ]
    data["signature_changes"] = [
        s for s in data.get("signature_changes") or []
        if (not s.get("file") or source.allows(str(s["file"])))
        and (not s.get("node_id") or model.allows_node(str(s["node_id"])))
    ]
    data["parse_errors"] = [
        e for e in data.get("parse_errors") or []
        if not e.get("file") or source.allows(str(e["file"]))
    ]
    if "hunks" in data:
        data["hunks"] = [
            h for h in data.get("hunks") or []
            if not isinstance(h, dict) or not h.get("file") or source.allows(str(h["file"]))
        ]
    if "caller_snapshots" in data:
        data["caller_snapshots"] = [
            c for c in data.get("caller_snapshots") or []
            if _caller_snapshot_allowed(c, source, model)
        ]
    if "signature_diff" in data:
        data["signature_diff"] = _filter_signature_diff_items(
            list(data.get("signature_diff") or []), source, model,
        )
    if "uncertain_contracts" in data:
        data["uncertain_contracts"] = [
            u for u in data.get("uncertain_contracts") or []
            if not isinstance(u, dict) or not u.get("file") or source.allows(str(u["file"]))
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
    return {**sd, "issue_count": hard_cnt + soft_cnt, "data": data}


def _arch_link_allowed(link: Any, source: SourcePolicy, model: ModelGraph) -> bool:
    if not isinstance(link, dict):
        return True
    for key in ("from", "to", "from_file", "to_file"):
        val = link.get(key)
        if isinstance(val, str) and val:
            if val.startswith(("file:", "dir:", "com:", "pkg:")):
                if not model._allows_block(val):
                    return False
            elif not source.allows(val):
                return False
    return True


def _filter_arch_rules_block(
    arch: dict[str, Any],
    source: SourcePolicy,
    model: ModelGraph,
) -> dict[str, Any]:
    new_cycles = [
        c for c in (arch.get("new_cycles") or [])
        if all(source.allows(str(p)) for p in (c.get("files") or []))
    ]
    new_rev = [lk for lk in (arch.get("new_reverse_links") or []) if _arch_link_allowed(lk, source, model)]
    new_cyc_links = [lk for lk in (arch.get("new_cycle_links") or []) if _arch_link_allowed(lk, source, model)]
    arch_out: dict[str, Any] = {**arch, "new_cycles": new_cycles}
    if "new_reverse_links" in arch:
        arch_out["new_reverse_links"] = new_rev
    if "new_cycle_links" in arch:
        arch_out["new_cycle_links"] = new_cyc_links
    if isinstance(arch.get("violations"), list):
        arch_out["violations"] = [v for v in arch["violations"] if _arch_link_allowed(v, source, model)]
    arch_fail = bool(new_cycles or new_cyc_links)
    arch_warn = bool(new_rev)
    if "status" in arch_out:
        arch_out["status"] = "fail" if arch_fail else ("warn" if arch_warn else "pass")
    return arch_out


def _filter_verify_payload(
    payload: dict[str, Any],
    source: SourcePolicy,
    model: ModelGraph,
) -> dict[str, Any]:
    out = dict(payload)
    sd = out.get("structural_delta")
    if isinstance(sd, dict) and isinstance(sd.get("data"), dict):
        out["structural_delta"] = _filter_structural_delta_block(sd, source, model)

    lsp = out.get("lsp_diagnostics")
    if isinstance(lsp, dict):
        filtered_lsp = [it for it in (lsp.get("items") or []) if not it.get("file") or source.allows(str(it["file"]))]
        lsp_err = sum(1 for it in filtered_lsp if it.get("severity") == "error")
        lsp_warn = sum(1 for it in filtered_lsp if it.get("severity") == "warning")
        out["lsp_diagnostics"] = {
            **lsp,
            "items": filtered_lsp,
            "error_count": lsp_err,
            "warning_count": lsp_warn,
            "status": "fail" if lsp_err > 0 else ("warn" if lsp_warn > 0 else "pass"),
        }

    arch = out.get("architecture_rules")
    if isinstance(arch, dict):
        out["architecture_rules"] = _filter_arch_rules_block(arch, source, model)

    if isinstance(out.get("targeted_tests"), dict):
        tt = out["targeted_tests"]
        tt_files = [str(f) for f in (tt.get("files") or []) if source.allows(str(f))]
        out["targeted_tests"] = {**tt, "files": tt_files, "count": len(tt_files)}

    if isinstance(out.get("risk_summary"), dict):
        rs = dict(out["risk_summary"])
        if isinstance(rs.get("top_impacted"), list):
            rs["top_impacted"] = [
                it for it in rs["top_impacted"]
                if not isinstance(it, dict) or not it.get("file") or source.allows(str(it["file"]))
            ]
        out["risk_summary"] = rs

    if isinstance(out.get("hunks"), list):
        out["hunks"] = [
            h for h in out["hunks"]
            if not isinstance(h, dict) or not h.get("file") or source.allows(str(h["file"]))
        ]
    if isinstance(out.get("caller_snapshots"), list):
        out["caller_snapshots"] = [
            c for c in out["caller_snapshots"] if _caller_snapshot_allowed(c, source, model)
        ]
    if isinstance(out.get("signature_diff"), list):
        out["signature_diff"] = _filter_signature_diff_items(out["signature_diff"], source, model)
    if isinstance(out.get("taint_delta"), dict):
        out["taint_delta"] = _filter_taint_delta(out["taint_delta"], source)
    if isinstance(out.get("doc_drift"), dict):
        out["doc_drift"] = _filter_doc_drift_payload(out["doc_drift"], source)

    # Tính lại status/ok cấp đầu từ các phần đã lọc để không lộ tín hiệu lỗi của tệp bị chặn.
    sub_statuses = [
        str(out[k].get("status"))
        for k in ("structural_delta", "lsp_diagnostics", "architecture_rules", "taint_delta", "doc_drift")
        if isinstance(out.get(k), dict) and out[k].get("status")
    ]
    if sub_statuses:
        if any(s == "fail" for s in sub_statuses):
            out["status"] = "fail"
            out["ok"] = False
        elif any(s == "warn" for s in sub_statuses):
            out["status"] = "warn"
            out["ok"] = True
        else:
            out["status"] = "pass"
            out["ok"] = True
    return out


def _execute_verify(
    project_id: str,
    request: Request,
    *,
    files: list[str] | None = None,
    lsp_diagnostics: list[dict[str, Any]] | None = None,
    include_http: bool = True,
    include_hunks: bool = False,
    claims: Sequence[dict[str, Any] | str] | str | None = None,
    sections: list[str] | str | None = None,
    base: str | None = None,
    head: str | None = None,
    scope: str | None = None,
) -> dict[str, Any]:
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        safe_files = _sanitize_verify_files(files, source)
        norm_claims = _sanitize_verify_claims(claims)
        norm_sections = _sanitize_verify_sections(sections)
        norm_base = _sanitize_verify_ref(base, "Mốc base")
        norm_head = _sanitize_verify_ref(head, "Mốc head")
        norm_scope = _sanitize_verify_scope(scope, source)

        eff_files = safe_files
        path_scoped = norm_scope is not None and norm_scope not in ("working", "session")
        if path_scoped:
            assert norm_scope is not None
            if eff_files is not None:
                eff_files = [f for f in eff_files if _matches_scope(f, norm_scope)]
            elif norm_base is None and norm_head is None:
                eff_files = [
                    fc.path
                    for fc in read_changes(info.path, store).files
                    if _matches_scope(fc.path, norm_scope) and (source is None or source.allows(fc.path))
                ]
            else:
                eff_base_sha = resolve_git_sha(info.path, norm_base or "HEAD")
                eff_head_sha = (
                    resolve_git_sha(info.path, norm_head)
                    if norm_head and norm_head not in ("working_tree", "worktree", "INDEX")
                    else None
                )
                if eff_base_sha is not None:
                    _, touched_hunks, _ = collect_git_diff_hunks(
                        info.path, eff_base_sha, eff_head_sha, source=source,
                    )
                    eff_files = sorted(f for f in touched_hunks if _matches_scope(f, norm_scope))

        try:
            payload = run_verify(
                store,
                info.path,
                files=eff_files,
                lsp_diagnostics=lsp_diagnostics,
                include_http=include_http,
                db_path=info.graph_db,
                claims=norm_claims,
                source=source,
                include_hunks=include_hunks,
                sections=norm_sections,
                base_ref=norm_base,
                head_ref=norm_head,
            )
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc

        if path_scoped and norm_scope is not None and norm_sections and (
            "doc_drift" in norm_sections or "all" in norm_sections
        ):
            if safe_files is None:
                full_dd = analyze_doc_drift(
                    store,
                    info.path,
                    files=None,
                    base_ref=norm_base,
                    head_ref=norm_head,
                    renamed_symbols=list(
                        (payload.get("structural_delta") or {}).get("data", {}).get("renamed_symbols") or []
                    ),
                    source=source,
                )
            else:
                full_dd = payload.get("doc_drift") or {}
            if isinstance(full_dd, dict):
                scoped_items = [
                    it for it in full_dd.get("items") or []
                    if isinstance(it, dict) and (
                        _matches_scope(str(it.get("doc_file") or ""), norm_scope)
                        or _matches_scope(str(it.get("code_file") or ""), norm_scope)
                    )
                ]
                payload["doc_drift"] = _filter_doc_drift_payload({**full_dd, "items": scoped_items}, source)

        if norm_scope is not None:
            payload["scope"] = norm_scope

        if isinstance(payload.get("doc_drift"), dict):
            payload["doc_drift"] = _filter_doc_drift_payload(payload["doc_drift"], source)

        if source is not None:
            model = ModelGraph(store, info.path, source=source)
            payload = _filter_verify_payload(payload, source, model)
        return model_payload(request, store, info, payload)


@router.post("/verify")
def verify_project(project_id: str, request: Request, body: VerifyBody | None = None) -> dict[str, Any]:
    req = body or VerifyBody()
    raw_lsp = [d.model_dump() for d in req.lsp_diagnostics] if req.lsp_diagnostics is not None else None
    return _execute_verify(
        project_id,
        request,
        files=req.files,
        lsp_diagnostics=raw_lsp,
        include_http=req.include_http,
        include_hunks=req.include_hunks,
        claims=req.claims,
        sections=req.sections,
        base=req.base,
        head=req.head,
        scope=req.scope,
    )


@router.get("/verify")
def verify_project_get(
    project_id: str,
    request: Request,
    files: Annotated[list[str] | None, Query()] = None,
    include_http: Annotated[bool, Query()] = True,
    include_hunks: Annotated[bool, Query()] = False,
    sections: Annotated[list[str] | None, Query()] = None,
    base: Annotated[str | None, Query(max_length=256)] = None,
    head: Annotated[str | None, Query(max_length=256)] = None,
    scope: Annotated[str | None, Query(max_length=512)] = None,
    claims: Annotated[list[str] | None, Query()] = None,
) -> dict[str, Any]:
    return _execute_verify(
        project_id,
        request,
        files=_expand_query_csv(files),
        lsp_diagnostics=None,
        include_http=include_http,
        include_hunks=include_hunks,
        claims=claims,
        sections=_expand_query_csv(sections) if sections is not None else None,
        base=base,
        head=head,
        scope=scope,
    )


@router.get("/doc-drift")
def get_doc_drift(
    project_id: str,
    request: Request,
    files: Annotated[list[str] | None, Query()] = None,
    base: Annotated[str | None, Query(max_length=256)] = None,
    head: Annotated[str | None, Query(max_length=256)] = None,
    scope: Annotated[str | None, Query(max_length=512)] = None,
    include_ok: Annotated[bool, Query()] = False,
) -> dict[str, Any]:
    """Đối chiếu sai lệch tài liệu / sơ đồ / khóa cấu hình YAML-JSON hai phía (0 lộ giá trị bí mật)."""
    with open_store(request, project_id) as (store, info):
        source = SourcePolicy(info.path, store.last_exclude()) if for_model(request) else None
        safe_files = _sanitize_verify_files(_expand_query_csv(files), source)
        norm_base = _sanitize_verify_ref(base, "Mốc base")
        norm_head = _sanitize_verify_ref(head, "Mốc head")
        norm_scope = _sanitize_verify_scope(scope, source)

        eff_files = safe_files
        path_scoped = norm_scope is not None and norm_scope not in ("working", "session")
        if path_scoped and eff_files is not None:
            assert norm_scope is not None
            eff_files = [f for f in eff_files if _matches_scope(f, norm_scope)]

        try:
            report = analyze_doc_drift(
                store,
                info.path,
                files=eff_files,
                base_ref=norm_base,
                head_ref=norm_head,
                source=source,
                include_ok=include_ok,
            )
        except ValueError as exc:
            raise ApiError(400, "bad_param", str(exc)) from exc
        if path_scoped and norm_scope is not None:
            scoped_items = [
                it for it in report.get("items") or []
                if isinstance(it, dict) and (
                    _matches_scope(str(it.get("doc_file") or ""), norm_scope)
                    or _matches_scope(str(it.get("code_file") or ""), norm_scope)
                )
            ]
            report = {**report, "items": scoped_items}

        filtered = _filter_doc_drift_payload(report, source)
        return model_payload(request, store, info, filtered)
